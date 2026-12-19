import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";

export type { PDFDocumentProxy, PDFPageProxy };

type PdfjsModule = typeof import("pdfjs-dist");
let pdfjsPromise: Promise<PdfjsModule> | null = null;
let pdfjsLoaded: PdfjsModule | null = null;

/**
 * Lazily load `pdfjs-dist` and its dedicated Web Worker on first actual use.
 * Under Tauri + PDFium, normal document viewing, zoom/pan, search, thumbnails,
 * text selection, links, OCG layers, and previews never pay the 334 KB parser +
 * 1.3 MB worker startup cost.
 */
export function getPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?worker"),
    ]).then(([mod, workerMod]) => {
      const WorkerCtor = workerMod.default;
      mod.GlobalWorkerOptions.workerPort = new WorkerCtor();
      pdfjsLoaded = mod;
      return mod;
    });
  }
  return pdfjsPromise;
}

/** Return the already-loaded `pdfjs-dist` module if initialised, else `null`. */
export function peekPdfjs(): PdfjsModule | null {
  return pdfjsLoaded;
}

/** Multiply two 2D affine PDF transform matrices `[a, b, c, d, e, f]` (identical to `pdfjs.Util.transform`). */
function mulTransform(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/**
 * Documents being torn down, which the next open has to wait behind.
 *
 * pdf.js is handed **one worker port for the whole app** (above), and closing a
 * document walks that port through a window — `_pendingDestroy`, set before the
 * transport teardown is awaited and cleared only after it finishes — in which
 * *any* `getDocument` throws "PDFWorker.fromPort - the worker is being
 * destroyed". Closing is fire-and-forget, so nothing stopped the next open from
 * landing inside that window.
 *
 * It was survivable only by accident: every reopen follows an engine call that
 * used to take seconds, which was more than enough for the teardown to finish.
 * Now that an erase is tens of milliseconds, two in a row land inside it and the
 * second one fails with a pdf.js error about awaiting `destroy()` — so this
 * awaits it, which is what that message asks for.
 */
let teardown: Promise<unknown> = Promise.resolve();

/** Register a document teardown for [`loadPdf`] to wait behind. */
export function closingPdf(done: Promise<unknown>): void {
  teardown = teardown.then(() => done).catch(() => void 0);
}

export async function loadPdf(data: ArrayBuffer): Promise<PDFDocumentProxy> {
  const [pdfjs] = await Promise.all([getPdfjs(), teardown]);
  const task = pdfjs.getDocument({ data: data.slice(0), isEvalSupported: false });
  return task.promise;
}

/**
 * Browsers cap the total area of a canvas. WebKit — which is what Tauri uses on
 * Linux and macOS — is the tightest at 16.7M pixels, and past the cap the
 * canvas silently fails to allocate: the page just goes blank, which is what
 * "it stops rendering when I zoom right in" looks like. Rather than let that
 * happen we render at the largest scale that still fits and let the browser
 * upscale the result, so a deep zoom is soft rather than empty. Tiled rendering
 * (`clip`) is what keeps it sharp — the cap is the backstop.
 */
export const MAX_CANVAS_PIXELS = 16_777_216;

/** A render in flight. Cancel it before starting another on the same canvas. */
export interface RenderHandle {
  /**
   * The finished frame, or `null` if the render was cancelled.
   *
   * The frame is handed back rather than painted for the caller on purpose:
   * `cancel()` only stops a render that is still running, so a render that had
   * already finished when its caller gave up on it would otherwise paint itself
   * onto the visible canvas anyway. The caller has since moved on — it skips the
   * bookkeeping that says where those pixels belong — and the canvas is left
   * showing one region of the page positioned as another. Handing the frame back
   * lets the caller drop it, and lets the pixels and their placement be
   * committed together.
   */
  done: Promise<HTMLCanvasElement | null>;
  cancel: () => void;
}

/**
 * Show a finished frame on a visible canvas. Sizing a canvas wipes it, so this
 * has to stay one synchronous step — anything between the two leaves a blank.
 *
 * **Consumes the frame**: its buffer is released here rather than left to the
 * collector. A deep-zoom tile is tens of megabytes, a zoom gesture produces
 * several a second, and WebKit answers an allocation it cannot satisfy with a
 * silently blank canvas — so the copy is dropped the moment it has been handed
 * over instead of waiting for GC to notice.
 */
export function commitFrame(canvas: HTMLCanvasElement, frame: HTMLCanvasElement): void {
  canvas.width = frame.width;
  canvas.height = frame.height;
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(frame, 0, 0);
  frame.width = 0;
  frame.height = 0;
}

export interface RenderOpts {
  scale: number;
  /** Device-pixel multiplier from preferences (render quality). */
  quality?: number;
  /**
   * Render only this rectangle of the page, in CSS px at `scale`, into a canvas
   * of that size. Lets a deep zoom draw just the visible strip at full
   * resolution instead of allocating the whole page.
   */
  clip?: { x: number; y: number; w: number; h: number };
  /**
   * What to paint under the page. A PDF has no background of its own, so pages
   * get white; `"transparent"` leaves the alpha channel alone, which is what a
   * snapshot preview wants — its saved form is a Form XObject that shows
   * whatever it is placed over.
   */
  background?: string;
}

/**
 * Render a page (or a clipped region of it) to an offscreen frame.
 *
 * Returns a handle rather than a bare promise because pdf.js forbids two
 * renders running against one canvas: the second interleaves with the first and
 * the page comes out garbled — mirrored text, half-drawn glyphs. Callers must
 * `cancel()` the previous handle before starting the next, which is exactly
 * what a fast zoom or scroll produces. Pass the resolved frame to `commitFrame`
 * to put it on screen.
 */
export function renderPageFrame(page: PDFPageProxy, opts: RenderOpts): RenderHandle {
  const { scale, quality = 1, clip, background = "#ffffff" } = opts;
  const dpr = (window.devicePixelRatio || 1) * quality;

  // Area to fill, in CSS px at `scale`
  const full = page.getViewport({ scale });
  const w = clip ? clip.w : full.width;
  const h = clip ? clip.h : full.height;

  // Shrink the device scale until the canvas fits inside the cap
  let dev = dpr;
  const area = (d: number) => Math.floor(w * d) * Math.floor(h * d);
  if (area(dev) > MAX_CANVAS_PIXELS) dev = Math.max(0.1, Math.sqrt(MAX_CANVAS_PIXELS / (w * h)));

  const viewport = page.getViewport({ scale: scale * dev });
  const pxW = Math.max(1, Math.floor(w * dev));
  const pxH = Math.max(1, Math.floor(h * dev));

  // Always offscreen. Assigning to `canvas.width` wipes the canvas instantly,
  // so rendering straight into a visible one leaves it white for the whole
  // render — the flash you used to see on every zoom step.
  const off = document.createElement("canvas");
  off.width = pxW;
  off.height = pxH;
  const octx = off.getContext("2d")!;
  if (background !== "transparent") {
    octx.fillStyle = background;
    octx.fillRect(0, 0, pxW, pxH);
  }

  // Shift the page so the clipped region lands at the canvas origin
  const transform = clip ? [1, 0, 0, 1, -clip.x * dev, -clip.y * dev] : undefined;
  // pdf.js fills the canvas itself before drawing — opaque white unless told
  // otherwise — so clearing our own fill above is not enough to get an alpha
  // channel out. `rgba(0,0,0,0)` is what makes it leave the canvas alone.
  const task = page.render({
    canvasContext: octx,
    viewport,
    transform,
    ...(background === "transparent" ? { background: "rgba(0,0,0,0)" } : {}),
  });
  return {
    done: task.promise.then(
      () => off,
      // a cancelled render rejects with RenderingCancelledException — expected,
      // and there is simply no frame to show
      (e: unknown) => {
        if ((e as { name?: string })?.name !== "RenderingCancelledException") throw e;
        return null;
      },
    ),
    cancel: () => task.cancel(),
  };
}

/** Render a whole page onto a canvas and wait for it. Prefer `renderPageFrame` where a render can be superseded. */
export async function renderPage(page: PDFPageProxy, canvas: HTMLCanvasElement, scale: number, quality = 1): Promise<void> {
  const frame = await renderPageFrame(page, { scale, quality }).done;
  if (frame) commitFrame(canvas, frame);
}

/**
 * Convert a desired canvas pixel density (`targetPxPerPt`, canvas pixels per
 * PDF point) into the CSS `scale` argument for `renderPage(..., scale, 1)`.
 * Because `renderPage` multiplies `scale` by `window.devicePixelRatio || 1`,
 * dividing by DPR keeps offscreen rasterizers (VisualSearch, Compare, Overlay,
 * PDF Summary thumbnails) at the intended pixel density on Retina/HiDPI screens.
 */
export function cssScaleForPixelDensity(targetPxPerPt: number, dpr?: number): number {
  const ratio = dpr ?? (typeof window !== "undefined" ? window.devicePixelRatio : 1);
  const safeDpr = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  return targetPxPerPt / safeDpr;
}

/**
 * Largest uniform pixel density (`px/pt`) that fits a page of size
 * `viewportAt1` inside `MAX_CANVAS_PIXELS`, capped at `desiredPxPerPt`.
 */
export function clampedPixelDensity(
  viewportAt1: { width: number; height: number },
  desiredPxPerPt: number,
  maxPixels = MAX_CANVAS_PIXELS,
): number {
  const areaAt1 = viewportAt1.width * viewportAt1.height;
  if (!(areaAt1 > 0)) return desiredPxPerPt;
  if (Math.floor(viewportAt1.width * desiredPxPerPt) * Math.floor(viewportAt1.height * desiredPxPerPt) <= maxPixels) {
    return desiredPxPerPt;
  }
  return Math.max(0.1, Math.min(desiredPxPerPt, Math.sqrt(maxPixels / areaAt1)));
}

/**
 * Actual rendered canvas pixel density (`px/pt`) relative to the page's 1:1
 * rotated viewport (`page.getViewport({ scale: 1 })`).
 * Always use this instead of the requested `scale`, because `renderPage`
 * multiplies by `devicePixelRatio`, floors dimensions, and may clamp large
 * sheets at `MAX_CANVAS_PIXELS`.
 */
export function actualCanvasScale(
  canvas: { width: number; height: number },
  viewportAt1: { width: number; height: number },
): { pxPerPt: number; scaleX: number; scaleY: number } {
  const scaleX = viewportAt1.width > 0 ? canvas.width / viewportAt1.width : 1;
  const scaleY = viewportAt1.height > 0 ? canvas.height / viewportAt1.height : scaleX;
  return { pxPerPt: scaleX, scaleX, scaleY };
}

/**
 * Render `page` into `canvas` targeting `targetPxPerPt` canvas pixels per PDF
 * point (independent of display DPR), and return the actual achieved pixel
 * density (`pxPerPt`, `scaleX`, `scaleY`) and 1:1 rotated viewport dimensions.
 */
export async function renderPageAtPixelDensity(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  targetPxPerPt: number,
): Promise<{ pxPerPt: number; scaleX: number; scaleY: number; widthPt: number; heightPt: number }> {
  await renderPage(page, canvas, cssScaleForPixelDensity(targetPxPerPt), 1);
  const vp = page.getViewport({ scale: 1 });
  const { pxPerPt, scaleX, scaleY } = actualCanvasScale(canvas, vp);
  return { pxPerPt, scaleX, scaleY, widthPt: vp.width, heightPt: vp.height };
}

export interface TextItemBox {
  str: string;
  x: number; // css px relative to page box at scale
  y: number;
  w: number;
  h: number;
  /**
   * Where each character of `str` starts, in css px from the run's left edge —
   * `charX.length === str.length + 1`, so `charX[i]..charX[j]` spans `[i, j)`.
   * What lets a search highlight cover the matched word rather than the whole
   * run (`core/textSearch.ts`); nothing else needs it.
   */
  charX: number[];
}

/**
 * One canvas, reused, purely to measure text. Creating one per page turns a
 * search on a long document into hundreds of throwaway contexts.
 */
let measureCtx: CanvasRenderingContext2D | null = null;
/** Per-font character widths — the same glyphs recur constantly within a page. */
const charWidthCache = new Map<string, Map<string, number>>();

function measurer(font: string): ((ch: string) => number) | null {
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  const ctx = measureCtx;
  if (!ctx) return null;
  let cache = charWidthCache.get(font);
  if (!cache) {
    cache = new Map();
    // Unbounded growth would be a leak on a long session; fonts per document
    // are few, so dropping the whole table is cheap and rare.
    if (charWidthCache.size > 64) charWidthCache.clear();
    charWidthCache.set(font, cache);
  }
  const table = cache;
  return (ch: string) => {
    let w = table.get(ch);
    if (w === undefined) {
      ctx.font = font;
      w = ctx.measureText(ch).width;
      table.set(ch, w);
    }
    return w;
  };
}

/**
 * Character offsets within one run, scaled so the last one lands exactly on the
 * run's own width. The font here is the *fallback* family pdf.js reports, not
 * the embedded one, so the raw measurements are the wrong size — normalising
 * them against `totalW` is what makes them usable, and is the same correction
 * pdf.js's text layer applies to squeeze its spans onto the glyphs.
 */
function charOffsets(str: string, font: string, totalW: number): number[] {
  const offs = new Array<number>(str.length + 1);
  offs[0] = 0;
  const width = measurer(font);
  let sum = 0;
  if (width) {
    // By code point: measuring half a surrogate pair returns a width for a
    // glyph that was never drawn. The trailing unit gets a zero-width step so
    // the array stays indexable by the string offsets a match reports.
    let i = 0;
    while (i < str.length) {
      const cp = String.fromCodePoint(str.codePointAt(i) as number);
      sum += width(cp);
      for (let k = 1; k <= cp.length; k++) offs[i + k] = sum;
      i += cp.length;
    }
  }
  if (sum > 0) {
    const k = totalW / sum;
    for (let i = 1; i <= str.length; i++) offs[i] *= k;
  } else {
    // No canvas (or a run of zero-width glyphs): spread the width evenly, which
    // is still far closer than highlighting the whole run.
    for (let i = 1; i <= str.length; i++) offs[i] = (totalW * i) / str.length;
  }
  return offs;
}

/** Extract text items with positions in top-left origin CSS px (at given scale). */
export async function getTextBoxes(page: PDFPageProxy, scale: number): Promise<TextItemBox[]> {
  const viewport = page.getViewport({ scale });
  const tc = await page.getTextContent();
  const boxes: TextItemBox[] = [];
  for (const item of tc.items) {
    if (!("str" in item) || !item.str) continue;
    const tx = mulTransform(viewport.transform, item.transform);
    const fontH = Math.hypot(tx[2], tx[3]);
    const x = tx[4];
    const y = tx[5] - fontH;
    const w = Math.max(1, (item.width ?? 0) * scale);
    const family = tc.styles?.[item.fontName]?.fontFamily || "sans-serif";
    boxes.push({ str: item.str, x, y, w, h: fontH * 1.05, charX: charOffsets(item.str, `${fontH}px ${family}`, w) });
  }
  return boxes;
}

export interface LinkBox {
  x: number;
  y: number;
  w: number;
  h: number;
  url?: string;
  dest?: string | unknown[];
  destPage?: number;
}

/** Extract link annotations (positions in CSS px at given scale). */
export async function getLinkBoxes(page: PDFPageProxy, scale: number): Promise<LinkBox[]> {
  const viewport = page.getViewport({ scale });
  const annots = await page.getAnnotations();
  const links: LinkBox[] = [];
  for (const a of annots) {
    if (a.subtype !== "Link") continue;
    const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(a.rect);
    links.push({
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      w: Math.abs(x2 - x1),
      h: Math.abs(y2 - y1),
      url: a.url,
      dest: a.dest,
    });
  }
  return links;
}

export interface OutlineNode {
  title: string;
  dest: string | unknown[] | null;
  items: OutlineNode[];
}

export async function getOutline(doc: PDFDocumentProxy): Promise<OutlineNode[]> {
  try {
    const outline = await doc.getOutline();
    return (outline ?? []) as OutlineNode[];
  } catch {
    return [];
  }
}

/** Resolve a destination to a 0-based page index. */
export async function resolveDestPage(doc: PDFDocumentProxy, dest: string | unknown[] | null): Promise<number> {
  if (!dest) return -1;
  try {
    let arr: unknown[] | null = null;
    if (typeof dest === "string") arr = await doc.getDestination(dest);
    else arr = dest as unknown[];
    if (!arr || arr.length === 0) return -1;
    const ref = arr[0];
    if (typeof ref === "object" && ref !== null) return await doc.getPageIndex(ref as never);
    if (typeof ref === "number") return ref;
  } catch {
    /* ignore */
  }
  return -1;
}

export interface OcgGroup {
  id: string;
  name: string;
  visible: boolean;
}

export async function getOptionalContentGroups(doc: PDFDocumentProxy): Promise<OcgGroup[]> {
  try {
    const cfg = await doc.getOptionalContentConfig();
    if (!cfg) return [];
    const groups = cfg.getGroups() as Record<string, { name?: string }> | null;
    if (!groups) return [];
    return Object.entries(groups).map(([id, g]) => ({
      id,
      name: g.name || id,
      visible: cfg.isVisible({ id }),
    }));
  } catch {
    return [];
  }
}

export async function setOcgVisibility(doc: PDFDocumentProxy, id: string, visible: boolean): Promise<void> {
  const cfg = await doc.getOptionalContentConfig();
  if (!cfg) return;
  const group = { id } as never;
  const currently = cfg.isVisible(group);
  if (currently !== visible) cfg.setVisibility(group, visible);
}
