/**
 * Viewport tiles rendered by PDFium in the Rust backend (`render.rs`).
 *
 * pdf.js renders on the web view's main thread and re-runs a page's whole
 * content stream for every tile, so on a dense sheet each tile is a stall the
 * window cannot answer input through — on WebKitGTK, unusably so. PDFium runs
 * natively on a thread of its own and culls by region; this module is the
 * frontend's half of that.
 *
 * pdf.js still loads every document: the text layer, search, snapping and
 * thumbnails all read from it. Only the viewport's tiles come from here, and
 * any document PDFium cannot take — the library missing, a parse failure, a
 * page count that disagrees, layers toggled (PDFium cannot follow pdf.js's
 * optional-content state) — is quietly drawn by pdf.js as before.
 */
import { invoke } from "@tauri-apps/api/core";
import { isTauri, markDocInRustMem } from "./commands";

let available: Promise<boolean> | null = null;

/** Whether PDFium loaded. Asked once; the answer cannot change while the app runs. */
export function nativeAvailable(): Promise<boolean> {
  if (!available) {
    available = !isTauri
      ? Promise.resolve(false)
      : invoke("render_status").then(
          () => true,
          (e) => {
            console.warn("PDFium unavailable, rendering with pdf.js:", e);
            return false;
          },
        );
  }
  return available;
}

/** Per document: resolves true once PDFium holds it, false if it never will. */
const ready = new Map<string, Promise<boolean>>();
/** The same answers once known, so the tile queue can decide without awaiting. */
const settled = new Map<string, boolean>();
/** Documents PDFium must not draw for the rest of their life. */
const pdfjsOnly = new Set<string>();
/** Cached native metadata per open document (avoids duplicate IPC from LayersPanel etc.). */
const docInfoCache = new Map<string, Promise<NativeDocInfo | null>>();
/** Listeners notified when background hydration enriches a document's `NativeDocInfo` (e.g. OCGs). */
const docInfoListeners = new Set<(docId: string) => void>();
/** Cached per-page PDF user-space CropBox/MediaBox + `/Rotate` for `pageSpace`. */
const pageBoxCache = new Map<string, Promise<NativePageBox | null>>();

export interface NativePageBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  rotate: number;
}

export interface NativePageSize {
  w: number;
  h: number;
}
export interface NativeBookmark {
  title: string;
  page: number;
  children: NativeBookmark[];
}
export interface NativeDocMeta {
  title: string;
  author: string;
  subject: string;
  keywords: string;
  creator: string;
  producer: string;
}
export interface NativeOcg {
  id: string;
  name: string;
  visible: boolean;
}
export interface NativeDocInfo {
  numPages: number;
  pageSizes: NativePageSize[];
  pageRotations: number[];
  pageLabels: string[];
  outline: NativeBookmark[];
  meta: NativeDocMeta;
  ocgs: NativeOcg[];
}
export interface NativeLinkBox {
  x: number;
  y: number;
  w: number;
  h: number;
  url?: string;
  destPage?: number;
}
export interface NativeTextBox {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  charX: number[];
}
export interface NativeSearchHit {
  page: number;
  snippet: string;
  rect: { x: number; y: number; w: number; h: number };
}

/**
 * Hand a newly opened document to PDFium. Fire-and-forget: tiles wait on the
 * answer, nothing else does. If `pages` is supplied, PDFium's page count must
 * match it — the two disagreeing about the file means they would draw different
 * pages under the same index.
 */
export function nativeOpen(docId: string, bytes: ArrayBuffer, pages?: number): Promise<boolean> {
  if (!isTauri) return Promise.resolve(false);
  const p = nativeAvailable().then(async (ok) => {
    if (!ok) return false;
    try {
      // raw body: a JSON argument would turn the file into a number array
      const n = await invoke<number>("render_open", new Uint8Array(bytes), { headers: { "x-doc-key": docId } });
      if (pages !== undefined && n !== pages) {
        console.warn(`PDFium sees ${n} pages, pdf.js ${pages}; rendering ${docId} with pdf.js`);
        void invoke("render_close", { key: docId }).catch(() => void 0);
        return false;
      }
      return true;
    } catch (e) {
      console.warn("PDFium could not open the document, rendering with pdf.js:", e);
      return false;
    }
  });
  ready.set(docId, p);
  void p.then((ok) => {
    if (ready.get(docId) === p) {
      settled.set(docId, ok);
      markDocInRustMem(docId, ok);
    }
  });
  return p;
}

/**
 * Register a document that Rust ALREADY opened directly into PDFium (via
 * `open_pdf_file` / `open_pdf_fast`) without transferring PDF bytes through JavaScript.
 */
export function registerNativeOpen(docId: string, info?: NativeDocInfo): void {
  ready.set(docId, Promise.resolve(true));
  settled.set(docId, true);
  markDocInRustMem(docId, true);
  if (info) docInfoCache.set(docId, Promise.resolve(info));
}

/** Merge hydrated metadata (OCGs, rotations, sizes, cleaned outline) into `docInfoCache` and notify listeners. */
export function updateNativeDocInfo(docId: string, patch: Partial<NativeDocInfo>): void {
  const prev = docInfoCache.get(docId);
  if (!prev) return;
  const next = prev.then((cur) => (cur ? { ...cur, ...patch } : null));
  docInfoCache.set(docId, next);
  void next.then((info) => {
    if (info) docInfoListeners.forEach((cb) => cb(docId));
  });
}

/** Subscribe to updates of cached `NativeDocInfo` (e.g., OCGs arriving from background hydration). */
export function onDocInfoUpdated(cb: (docId: string) => void): () => void {
  docInfoListeners.add(cb);
  return () => docInfoListeners.delete(cb);
}

export function nativeClose(docId: string): void {
  markDocInRustMem(docId, false);
  pdfjsOnly.delete(docId);
  docInfoCache.delete(docId);
  const prefix = `${docId}:`;
  for (const k of pageBoxCache.keys()) {
    if (k.startsWith(prefix)) pageBoxCache.delete(k);
  }
  const r = ready.get(docId);
  ready.delete(docId);
  settled.delete(docId);
  if (r) void r.then((ok) => ok && invoke("render_close", { key: docId })).catch(() => void 0);
}

/** Fetch a page's PDF user-space CropBox/MediaBox and `/Rotate` degrees natively via PDFium. */
export function nativePageBox(docId: string, page: number): Promise<NativePageBox | null> {
  const k = `${docId}:${page}`;
  const cached = pageBoxCache.get(k);
  if (cached) return cached;
  const p = ensureNative(docId).then(async (ok) => {
    if (!ok) return null;
    try {
      return await invoke<NativePageBox>("render_page_box", { key: docId, page });
    } catch {
      return null;
    }
  });
  pageBoxCache.set(k, p);
  return p;
}

/** Retrieve the raw PDF bytes held in Rust RAM for `docId` (lazy fallback for JS-only features). */
export async function nativeGetBytes(docId: string): Promise<ArrayBuffer> {
  const res = await invoke<ArrayBuffer | Uint8Array | number[]>("render_get_bytes", { key: docId });
  if (res instanceof ArrayBuffer) return res;
  if (res instanceof Uint8Array) return res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength) as ArrayBuffer;
  return new Uint8Array(res).buffer;
}

/** Wait until PDFium is ready for `docId` and return true if it can handle queries/renders. */
async function ensureNative(docId: string): Promise<boolean> {
  const n = nativeFor(docId);
  return n instanceof Promise ? await n : n;
}

/** Fetch full native document metadata (sizes, rotations, labels, outline, meta, OCGs) once per open doc. */
export function nativeDocInfo(docId: string): Promise<NativeDocInfo | null> {
  const cached = docInfoCache.get(docId);
  if (cached) return cached;
  const p = ensureNative(docId).then(async (ok) => {
    if (!ok) return null;
    try {
      return await invoke<NativeDocInfo>("render_doc_info", { key: docId });
    } catch {
      return null;
    }
  });
  docInfoCache.set(docId, p);
  return p;
}

export async function nativePageLinks(docId: string, page: number): Promise<NativeLinkBox[] | null> {
  if (!(await ensureNative(docId))) return null;
  try {
    return await invoke<NativeLinkBox[]>("render_page_links", { key: docId, page });
  } catch {
    return null;
  }
}

export async function nativePageTextBoxes(docId: string, page: number): Promise<NativeTextBox[] | null> {
  if (!(await ensureNative(docId))) return null;
  try {
    return await invoke<NativeTextBox[]>("render_page_text_boxes", { key: docId, page });
  } catch {
    return null;
  }
}

export async function nativeSearchDoc(
  docId: string,
  query: string,
  opts?: { caseSensitive?: boolean; wholeWord?: boolean; regexMode?: boolean; maxHits?: number },
): Promise<NativeSearchHit[] | null> {
  if (!(await ensureNative(docId))) return null;
  try {
    return await invoke<NativeSearchHit[]>("render_search_doc", {
      key: docId,
      query,
      caseSensitive: opts?.caseSensitive ?? false,
      wholeWord: opts?.wholeWord ?? false,
      regexMode: opts?.regexMode ?? false,
      maxHits: opts?.maxHits ?? 500,
    });
  } catch {
    return null;
  }
}

export async function nativeAutomarkRegions(
  docId: string,
  pages: number[],
  regions: { x: number; y: number; w: number; h: number }[],
): Promise<[number, string[]][] | null> {
  if (!(await ensureNative(docId))) return null;
  try {
    return await invoke<[number, string[]][]>("render_automark_regions", { key: docId, pages, regions });
  } catch {
    return null;
  }
}

export async function nativeBatchLinkScan(
  docId: string,
  targets: { term: string; page: number }[],
  skipSelfPage = true,
  maxLinks = 1000,
): Promise<{ sourcePage: number; targetPage: number; term: string; rect: { x: number; y: number; w: number; h: number } }[] | null> {
  if (!(await ensureNative(docId))) return null;
  try {
    return await invoke("render_batch_link_scan", { key: docId, targets, skipSelfPage, maxLinks });
  } catch {
    return null;
  }
}

/** Toggle PDF OCG layers directly inside PDFium's display copy, keeping full native speed. */
export async function nativeSetOcgVisibility(docId: string, hiddenIds: string[]): Promise<boolean> {
  if (!(await ensureNative(docId))) return false;
  try {
    await invoke("render_set_ocgs", { key: docId, hiddenIds });
    return true;
  } catch {
    return false;
  }
}

/** Render a file's page 0 into a JPEG Blob off-thread in Rust PDFium (disk-cached in ~/.foenixPDF/cache/file-previews). */
export async function nativeFilePreviewBlob(path: string, maxW = 160, maxH = 200): Promise<Blob | null> {
  if (!isTauri || !(await nativeAvailable())) return null;
  try {
    const res = await invoke<ArrayBuffer | Uint8Array | number[]>("render_file_preview", { path, maxW, maxH });
    const buf: ArrayBuffer =
      res instanceof ArrayBuffer
        ? res
        : res instanceof Uint8Array
          ? (res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength) as ArrayBuffer)
          : new Uint8Array(res).buffer;
    if (buf.byteLength < 32) return null;
    return new Blob([buf], { type: "image/jpeg" });
  } catch {
    return null;
  }
}

/** Render a file's page 0 into a JPEG data URL off-thread in Rust PDFium (File Access panel). */
export async function nativeFilePreviewJpeg(path: string, maxW = 160, maxH = 200): Promise<string | null> {
  if (!isTauri || !(await nativeAvailable())) return null;
  try {
    const res = await invoke<ArrayBuffer | Uint8Array | number[]>("render_file_preview", { path, maxW, maxH });
    const u8 =
      res instanceof ArrayBuffer
        ? new Uint8Array(res)
        : res instanceof Uint8Array
          ? res
          : new Uint8Array(res);
    if (u8.byteLength < 32) return null;
    let bin = "";
    const CHUNK = 8192;
    for (let i = 0; i < u8.length; i += CHUNK) {
      bin += String.fromCharCode(...u8.subarray(i, i + CHUNK));
    }
    return `data:image/jpeg;base64,${btoa(bin)}`;
  } catch {
    return null;
  }
}

/** Render an embedded snapshot PDF with a transparent background off-thread in Rust PDFium as a PNG blob. */
export async function nativeSnapshotPreview(
  bytes: Uint8Array,
  scale: number,
  maxDim = 2048,
): Promise<{ w: number; h: number; png: Blob } | null> {
  if (!isTauri || !(await nativeAvailable())) return null;
  try {
    const res = await invoke<ArrayBuffer | Uint8Array | number[]>("render_snapshot_preview", bytes, {
      headers: { "x-scale": String(scale), "x-max-dim": String(maxDim) },
    });
    const buf: ArrayBuffer =
      res instanceof ArrayBuffer
        ? res
        : res instanceof Uint8Array
          ? (res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength) as ArrayBuffer)
          : new Uint8Array(res).buffer;
    if (buf.byteLength <= 8) return null;
    const dv = new DataView(buf);
    const w = dv.getUint32(0, true);
    const h = dv.getUint32(4, true);
    if (!w || !h) return null;
    return { w, h, png: new Blob([new Uint8Array(buf, 8)], { type: "image/png" }) };
  } catch {
    return null;
  }
}

/**
 * Stop drawing a document with PDFium. Used when the user toggles an optional
 * content layer: that state lives in pdf.js, and PDFium would keep drawing the
 * layer that was just hidden.
 */
export function useJsRenderer(docId: string): void {
  pdfjsOnly.add(docId);
}

/**
 * Whether this document's tiles should come from PDFium: true or false, or a
 * promise while the document is still being opened there — the caller waits
 * on it rather than drawing a page twice, once with each renderer.
 */
export function nativeFor(docId: string): boolean | Promise<boolean> {
  if (pdfjsOnly.has(docId)) return false;
  const known = settled.get(docId);
  if (known !== undefined) return known;
  return ready.get(docId) ?? false;
}

/** Error string returned by `render.rs` when a queued tile was superseded by a newer zoom/scroll. */
export const NATIVE_CANCELLED = "cancelled";

export function isNativeCancelled(err: unknown): boolean {
  return err === NATIVE_CANCELLED || String(err).includes(NATIVE_CANCELLED);
}

/**
 * Drop still-queued tiles for `(docId, page)` older than `minGen` in Rust so
 * PDFium never wastes time finishing tiles from a zoom the user already left.
 */
export function nativeCancelPage(docId: string, page: number, minGen = 0): void {
  if (!isTauri || settled.get(docId) !== true || pdfjsOnly.has(docId)) return;
  void invoke("render_cancel", { key: docId, page, minGen }).catch(() => void 0);
}

/**
 * One tile: the `w`×`h` device-px window at (`x`, `y`) of the page drawn at
 * `scale` device px per point, in the page's displayed orientation — the same
 * request `tileCache` makes of pdf.js.
 */
export async function renderTileNative(
  docId: string,
  page: number,
  scale: number,
  x: number,
  y: number,
  w: number,
  h: number,
  sharpen = false,
  gen = 0,
  priority = 0,
): Promise<ImageBitmap> {
  const res = await invoke<ArrayBuffer | Uint8Array | number[]>("render_tile", {
    key: docId,
    page,
    scale,
    x,
    y,
    w,
    h,
    sharpen,
    gen,
    priority,
  });
  const px =
    res instanceof ArrayBuffer
      ? new Uint8ClampedArray(res)
      : res instanceof Uint8Array
        ? new Uint8ClampedArray(res.buffer, res.byteOffset, res.byteLength)
        : new Uint8ClampedArray(res);
  if (px.length !== w * h * 4) throw new Error(`tile came back ${px.length} bytes, expected ${w * h * 4}`);
  return createImageBitmap(new ImageData(px, w, h));
}

/**
 * Render an entire page natively through Rust PDFium into an `ImageData` buffer
 * without touching `pdf.js`. Returns `null` when PDFium is unavailable for `docId`.
 */
export async function nativeRenderPageRgba(
  docId: string,
  page: number,
  opts: { maxWidth?: number; pxPerPt?: number; maxDim?: number; maxPixels?: number } = {},
): Promise<{ width: number; height: number; widthPt: number; heightPt: number; scaleX: number; scaleY: number; imageData: ImageData } | null> {
  if (!(await ensureNative(docId))) return null;
  const info = await nativeDocInfo(docId);
  const sz = info?.pageSizes[page];
  if (!sz || sz.w <= 0 || sz.h <= 0) return null;
  const maxDim = opts.maxDim ?? 4096;
  const maxPixels = opts.maxPixels ?? 16_000_000;
  let scale = opts.maxWidth ? opts.maxWidth / Math.max(1, sz.w) : (opts.pxPerPt ?? 1.5);
  const dimScale = Math.min(maxDim / Math.max(1, sz.w), maxDim / Math.max(1, sz.h));
  const areaScale = Math.sqrt(maxPixels / Math.max(1, sz.w * sz.h));
  scale = Math.max(0.05, Math.min(scale, dimScale, areaScale));
  const w = Math.max(1, Math.round(sz.w * scale));
  const h = Math.max(1, Math.round(sz.h * scale));
  try {
    const res = await invoke<ArrayBuffer | Uint8Array | number[]>("render_tile", {
      key: docId,
      page,
      scale,
      x: 0,
      y: 0,
      w,
      h,
      sharpen: false,
      gen: 0,
      priority: 0,
    });
    const px =
      res instanceof ArrayBuffer
        ? new Uint8ClampedArray(res)
        : new Uint8ClampedArray(res instanceof Uint8Array ? res : res);
    if (px.length !== w * h * 4) return null;
    return {
      width: w,
      height: h,
      widthPt: sz.w,
      heightPt: sz.h,
      scaleX: w / sz.w,
      scaleY: h / sz.h,
      imageData: new ImageData(px, w, h),
    };
  } catch {
    return null;
  }
}

/**
 * Render an entire page into `canvas` via native PDFium. Returns page metrics or
 * `null` so callers can cleanly fall back to `pdf.js`.
 */
export async function nativeRenderPageToCanvas(
  docId: string,
  page: number,
  canvas: HTMLCanvasElement,
  opts: { maxWidth?: number; pxPerPt?: number; maxDim?: number; maxPixels?: number } = {},
): Promise<{ widthPt: number; heightPt: number; scaleX: number; scaleY: number } | null> {
  const rendered = await nativeRenderPageRgba(docId, page, opts);
  if (!rendered) return null;
  canvas.width = rendered.width;
  canvas.height = rendered.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.putImageData(rendered.imageData, 0, 0);
  return {
    widthPt: rendered.widthPt,
    heightPt: rendered.heightPt,
    scaleX: rendered.scaleX,
    scaleY: rendered.scaleY,
  };
}

/**
 * Render ONLY a tight view-space rectangle via native PDFium into a PNG data URL
 * (e.g., VisualSearch symbol thumbnail) — avoids rendering the entire sheet or booting `pdf.js`.
 */
export async function nativeRenderRectDataUrl(
  docId: string,
  page: number,
  rect: { x: number; y: number; w: number; h: number },
  pxPerPt = 1.5,
): Promise<string | null> {
  if (!(await ensureNative(docId))) return null;
  const info = await nativeDocInfo(docId);
  const sz = info?.pageSizes[page];
  if (!sz || sz.w <= 0 || sz.h <= 0) return null;
  const pageW = Math.max(1, Math.round(sz.w * pxPerPt));
  const pageH = Math.max(1, Math.round(sz.h * pxPerPt));
  const sx = Math.max(0, Math.min(pageW - 1, Math.round(rect.x * pxPerPt)));
  const sy = Math.max(0, Math.min(pageH - 1, Math.round(rect.y * pxPerPt)));
  const sw = Math.max(1, Math.min(pageW - sx, Math.round(rect.w * pxPerPt)));
  const sh = Math.max(1, Math.min(pageH - sy, Math.round(rect.h * pxPerPt)));
  try {
    const bmp = await renderTileNative(docId, page, pxPerPt, sx, sy, sw, sh, false, 0, 0);
    const t = document.createElement("canvas");
    try {
      t.width = Math.max(12, sw);
      t.height = Math.max(12, sh);
      const ctx = t.getContext("2d");
      ctx?.drawImage(bmp, 0, 0, sw, sh, 0, 0, t.width, t.height);
      return t.toDataURL("image/png");
    } finally {
      bmp.close();
      t.width = 0;
      t.height = 0;
    }
  } catch {
    return null;
  }
}
