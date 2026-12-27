import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Calibration, ColorProcess, Markup, PdfFormField, RecentFile, SavePayload, ToolSet } from "../types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Tauri binary responses arrive as ArrayBuffer/Uint8Array; JSON fallbacks as number[]. */
function toArrayBuffer(res: unknown): ArrayBuffer {
  if (res instanceof ArrayBuffer) return res;
  if (res instanceof Uint8Array) return res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength) as ArrayBuffer;
  if (Array.isArray(res)) return new Uint8Array(res).buffer;
  throw new Error("unexpected binary response");
}

/** Unpack Rust `framed_binary_response` (`[hdr_len: u32 LE][UTF-8 JSON][raw body]`). */
function unpackFramedBinary<T>(raw: unknown): { header: T; body: ArrayBuffer } {
  const buf = toArrayBuffer(raw);
  const view = new DataView(buf);
  const headerLen = view.getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, headerLen))) as T;
  return { header, body: buf.slice(4 + headerLen) };
}

/**
 * Where a command should read its document from.
 *
 * `key` names a document the engine may already have parsed and be holding (see
 * `doccache.rs`); `path`/`bytes` are what to fall back on if it is not. See
 * `docStore.docSource`.
 */
export interface DocSource {
  key?: string;
  /** Document id held in Rust PDFium RAM (`foenix-mem://<memKey>`). */
  memKey?: string;
  path?: string;
  bytes?: ArrayBuffer;
}

/** The engine's answer when a key is not cached and nothing else was sent. */
const CACHE_MISS = "__doc_cache_miss__";

/**
 * Run an engine call against `source`, trying the cached document first.
 *
 * **The point of the two attempts is that the fallback is ruinously expensive.**
 * Tauri serialises command arguments as JSON, so `bytes` has to go over as an
 * array of numbers: the 42MB drawing set this was built against becomes a
 * 42-million-element JS array and roughly 150MB of JSON text, allocated on the
 * render thread, parsed back into a `Vec<u8>`, and then parsed again as a PDF —
 * every gesture. Worse, it was unavoidable after the first edit, because that
 * sets `bytesDiverged` and takes the cheap `path` route away.
 *
 * So the first attempt sends the key alone and nothing crosses the boundary. The
 * engine answers a key it is not holding with a sentinel rather than an error,
 * and only then is the file actually shipped — which also warms the cache, so
 * the miss is paid once rather than per gesture.
 */
/** Document keys currently held in Rust RAM by PDFium (`render::doc_bytes_blocking`). */
const rustMemDocs = new Set<string>();
export function markDocInRustMem(key: string, loaded: boolean): void {
  if (loaded) rustMemDocs.add(key);
  else rustMemDocs.delete(key);
}

/** Ship raw binary bytes over Tauri's raw IPC body (0 JSON array overhead) and return a one-shot token. */
export async function stageBinary(bytes: ArrayBuffer): Promise<string> {
  return invoke<string>("stage_binary", new Uint8Array(bytes));
}

/**
 * Resolve a `DocSource` into a path/token Rust's `load_input`/`take_doc` reads
 * without EVER serialising a PDF as a JSON integer array:
 *  1. `source.path` on disk,
 *  2. `foenix-mem://<key>` when PDFium already holds this doc in Rust RAM (0 IPC bytes!),
 *  3. `foenix-stage://<token>` via raw binary IPC body (`stage_binary`).
 */
async function resolveInputRef(source: DocSource): Promise<string | undefined> {
  if (source.path) return source.path;
  if (source.memKey && rustMemDocs.has(source.memKey)) return `foenix-mem://${source.memKey}`;
  if (source.key && rustMemDocs.has(source.key)) return `foenix-mem://${source.key}`;
  if (source.bytes) return stageBinary(source.bytes);
  return undefined;
}

async function withSource<T>(source: DocSource, extra: Record<string, unknown>, run: (args: Record<string, unknown>) => Promise<T>): Promise<T> {
  if (source.key) {
    try {
      return await run({ ...extra, docKey: source.key });
    } catch (e) {
      if (!String(e).includes(CACHE_MISS)) throw e;
    }
  }
  const ref = await resolveInputRef(source);
  if (!ref) {
    throw new Error("that document is no longer loaded — reopen it and try again");
  }
  const args: Record<string, unknown> = { ...extra, inputPath: ref };
  if (source.key) args.docKey = source.key;
  return run(args);
}

/**
 * Let go of a document the engine is holding. Called when a tab closes; a parsed
 * drawing set is hundreds of megabytes and nothing else would reclaim it.
 */
export async function releaseDoc(key: string): Promise<void> {
  if (!isTauri) return;
  await invoke("release_doc", { docKey: key });
}

// ---- PDF engine (Rust / lopdf) ----

export interface OpenPdfFileResult {
  locked: boolean;
  byteLength: number;
  docInfo: {
    numPages: number;
    pageSizes: { w: number; h: number }[];
    pageRotations: number[];
    pageLabels: string[];
    outline: { title: string; page: number; children: { title: string; page: number; children: unknown[] }[] }[];
    meta: { title: string; author: string; subject: string; keywords: string; creator: string; producer: string };
    ocgs: { id: string; name: string; visible: boolean }[];
  } | null;
  payload: SavePayload | null;
  importedMarkups: Markup[];
  importedAnnotNms: string[];
  importedScales: Calibration[];
  formFields: PdfFormField[];
  stripped: boolean;
}

export interface OpenPdfFastResult {
  locked: boolean;
  byteLength: number;
  docInfo: OpenPdfFileResult["docInfo"];
}

export interface HydratePdfResult {
  payload: SavePayload | null;
  importedMarkups: Markup[];
  importedAnnotNms: string[];
  importedScales: Calibration[];
  formFields: PdfFormField[];
  pageRotations: number[] | null;
  ocgs: { id: string; name: string; visible: boolean }[];
  outline: { title: string; page: number; children: { title: string; page: number; children: unknown[] }[] }[] | null;
  stripped: boolean;
  strippedPages: number[];
}

/**
 * Single-pass disk-direct PDF open: reads, inspects, strips adopted annotations,
 * loads directly into Rust PDFium + DocCache, and returns compact metadata with
 * ZERO PDF bytes transferred over IPC.
 */
export async function openPdfFile(key: string, engineKey: string, path: string): Promise<OpenPdfFileResult> {
  return invoke<OpenPdfFileResult>("open_pdf_file", { key, engineKey, path });
}

export interface OpenPrefetchHint {
  availW: number;
  availH: number;
  dpr: number;
  sharpen: boolean;
}

/**
 * Instant PDFium-first open: opens lazily from disk via `FPDF_LoadCustomDocument`
 * (0 full-file read, 0 `lopdf` parse), optionally starts rasterising Page 0
 * speculatively while React mounts, and returns metadata in milliseconds.
 * Pair with {@link hydratePdfFile} in the background.
 */
export async function openPdfFast(key: string, path: string, prefetch?: OpenPrefetchHint): Promise<OpenPdfFastResult> {
  return invoke<OpenPdfFastResult>("open_pdf_fast", { key, path, prefetch: prefetch ?? null });
}

/**
 * Background hydration paired with {@link openPdfFast}: parses once with `lopdf`
 * from PDFium's RAM buffer (zero second disk read), populates `DocCache`,
 * extracts XMP/external markups/forms/OCGs/rotations, and swaps PDFium's view
 * copy in-place if annotations were stripped.
 */
export async function hydratePdfFile(key: string, engineKey: string): Promise<HydratePdfResult> {
  return invoke<HydratePdfResult>("hydrate_pdf_file", { key, engineKey });
}

/** Snapshot an open PDFium document into the Rust `Arc<Vec<u8>>` vault (0 ms, 0 bytes copied). */
export async function vaultSnapshotDoc(docKey: string): Promise<string> {
  return invoke<string>("vault_snapshot_doc", { docKey });
}

/** Open a Rust vault entry straight into PDFium under `newDocKey` with 0 PDF bytes crossing IPC. */
export async function vaultOpenDoc(
  vaultId: string,
  newDocKey: string,
  needDocInfo = true,
): Promise<{ numPages: number; byteLength: number; docInfo: OpenPdfFileResult["docInfo"] }> {
  return invoke("vault_open_doc", { vaultId, newDocKey, needDocInfo });
}

/** Release obsolete Rust vault handles immediately (undo stack trim, tab close, handoff done). */
export async function vaultRelease(ids: string[]): Promise<number> {
  if (!isTauri || ids.length === 0) return 0;
  return invoke<number>("vault_release", { ids });
}

export async function readFileBytes(path: string): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("read_file_bytes", { path }));
}

/** Office documents (Word, Excel, PowerPoint), converted by LibreOffice or Microsoft Office (convert.rs `OFFICE`). */
export const OFFICE_EXTENSIONS = [
  "docx", "doc", "rtf", "odt", "docm", "dotx", "dot", "wpd",
  "xlsx", "xls", "xlsm", "ods", "csv",
  "pptx", "ppt", "pptm", "odp",
];
/**
 * Everything the engine converts to PDF — must match convert.rs `convertible()`:
 * Office documents, Images (PNG/JPG), CAD (DXF), Markdown, plain text and HTML.
 */
export const CONVERTIBLE_EXTENSIONS = [
  ...OFFICE_EXTENSIONS,
  "png", "jpg", "jpeg",
  "dxf",
  "md", "markdown", "mdown", "mkd", "mkdn",
  "txt", "text", "log",
  "html", "htm", "xhtml",
];

export function isConvertible(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return path.includes(".") && CONVERTIBLE_EXTENSIONS.includes(ext);
}

/** A file this app can open: a PDF, or a document it converts to one. */
export function isOpenable(path: string): boolean {
  return path.toLowerCase().endsWith(".pdf") || isConvertible(path);
}

/** Convert a document (Word, Markdown, text, HTML) to PDF — see convert.rs. */
export async function convertToPdf(path: string): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("convert_to_pdf", { path }));
}

/**
 * Install (or refresh) or remove "Convert to PDF" in the OS file manager's
 * right-click menu (shell_menu.rs). `auto` is the start-up refresh, which a
 * debug build skips so the entry never points into `target/debug`.
 */
export async function setConvertMenu(enabled: boolean, auto: boolean): Promise<string> {
  return invoke("set_convert_menu", { enabled, auto });
}

export async function writeFileBytes(path: string, bytes: ArrayBuffer): Promise<void> {
  await invoke("write_file_bytes_raw", new Uint8Array(bytes), {
    headers: { "x-path": encodeURIComponent(path) },
  });
}

/**
 * The document with **this app's own** annotations removed, for viewing.
 *
 * pdf.js paints `/Annots` onto the page canvas, and the app paints the same
 * markups again in its SVG overlay — so every saved markup was drawn twice, and
 * a markup moved or deleted left the canvas copy behind until the file was saved
 * and reopened. That ghost is in the Markups List for nothing (it is not there)
 * and out of reach of Colour Processing and Erase (it is not page content).
 *
 * Only ours go: a link, a form field or a consultant's AEC PDF comments are
 * often the reason the drawing was opened at all, and they render as before.
 *
 * Returns `null` when the file held none of ours, so an unaffected document is
 * never reserialised or shipped back — which on a 42MB drawing set is the entire
 * cost of the call.
 */
/**
 * Strip this app's annotations for viewing (see `pdf::strip_for_view`).
 *
 * **Pass `path` only when the bytes *are* that file.** A path wins over bytes,
 * and after an edit (Flatten, a page operation, undo of either) the file on disk
 * is the version *before* the edit — reading it back silently threw the edit
 * away whenever the file carried any of our annotations. Bytes go up as a raw
 * request body, never as a JSON number array.
 */
export async function stripMarkupAnnots(source: { path?: string; bytes?: ArrayBuffer }): Promise<ArrayBuffer | null> {
  if (!isTauri) return null;
  let out: ArrayBuffer;
  if (source.path) out = toArrayBuffer(await invoke("strip_markup_annots", { inputPath: source.path }));
  else if (source.bytes) out = toArrayBuffer(await invoke("strip_markup_annots_raw", new Uint8Array(source.bytes)));
  else return null;
  return out.byteLength ? out : null;
}

/** Read the embedded markup layer. As with `stripMarkupAnnots`, pass `path` only when the bytes are that file. */
export async function extractFoenixData(source: DocSource): Promise<SavePayload | null> {
  const path = await resolveInputRef(source);
  return invoke("extract_foenix_data", path ? { path } : {});
}

export async function savePdf(
  source: DocSource,
  outputPath: string,
  payload: SavePayload,
  flatten: boolean,
): Promise<void> {
  const inputPath = await resolveInputRef(source);
  await invoke("save_pdf", { inputPath, outputPath, payload, flatten });
}

export async function getPdfMeta(bytes: ArrayBuffer): Promise<Record<string, string>> {
  const path = await stageBinary(bytes);
  return invoke("get_pdf_meta", { path });
}

export type PageOp =
  | { kind: "delete"; pages: number[] }
  | { kind: "extract"; pages: number[] }
  | { kind: "rotate"; pages: number[]; angle: number }
  | { kind: "insertBlank"; at: number; count: number; width: number; height: number; before?: boolean }
  | { kind: "crop"; pages: number[]; box: [number, number, number, number] }
  /** New page order as 0-based indices — a full permutation, every page once. */
  | { kind: "reorder"; order: number[] };

export async function pageOp(source: DocSource, op: PageOp): Promise<ArrayBuffer> {
  const inputPath = await resolveInputRef(source);
  return toArrayBuffer(await invoke("page_op", { inputPath, op }));
}

export async function pdfProbePageSize(
  source: DocSource,
  page = 0,
): Promise<{ numPages: number; width: number; height: number }> {
  const inputPath = await resolveInputRef(source);
  return invoke("pdf_probe_page_size", { inputPath, page });
}

export async function insertPagesFromPath(
  source: DocSource,
  sourcePath: string,
  pages: number[],
  at: number,
): Promise<ArrayBuffer> {
  const inputPath = await resolveInputRef(source);
  return toArrayBuffer(await invoke("insert_pages", { inputPath, sourcePath, pages, at }));
}

export async function replacePages(
  source: DocSource,
  sourcePath: string,
  targetPages: number[],
  sourcePages?: number[],
): Promise<ArrayBuffer> {
  const inputPath = await resolveInputRef(source);
  return toArrayBuffer(await invoke("replace_pages", { inputPath, sourcePath, targetPages, sourcePages }));
}

/**
 * Splice `pages` (0-based, source order) out of `sourceBytes` into the target
 * document at index `at`. Backs page copy/paste between open documents.
 */
export async function insertPages(
  source: DocSource,
  sourceBytes: ArrayBuffer,
  pages: number[],
  at: number,
): Promise<ArrayBuffer> {
  const [inputPath, sourcePath] = await Promise.all([resolveInputRef(source), stageBinary(sourceBytes)]);
  return toArrayBuffer(await invoke("insert_pages", { inputPath, sourcePath, pages, at }));
}

/** A captured region: a standalone one-page PDF, vector and text intact. */
export interface SnapshotOut {
  pdf: Uint8Array;
  width: number;
  height: number;
  ops: number;
}

/** Layers a capture takes besides the page's own content. */
export interface SnapshotInclude {
  /** Markups painted over the captured content (already filtered to the region). */
  markups?: Markup[];
  /** Page scales, so a captured measurement label reads the same as on screen. */
  calibrations?: Calibration[];
  /** Paint the appearance of annotations already in the PDF. */
  annotations?: boolean;
}

/**
 * Capture everything drawn inside `rect` — or inside `polygon`, when given —
 * in PDF user space.
 */
export async function snapshotRegion(
  source: DocSource,
  page: number,
  rect: [number, number, number, number],
  include?: SnapshotInclude,
  polygon?: [number, number][],
): Promise<SnapshotOut> {
  const extra: Record<string, unknown> = { page, rect };
  if (polygon) extra.polygon = polygon;
  if (include) extra.include = { markups: [], calibrations: [], annotations: false, ...include };
  const raw = await withSource(source, extra, (args) => invoke("snapshot_region", args));
  const { header, body } = unpackFramedBinary<{ width: number; height: number; ops: number }>(raw);
  return { pdf: new Uint8Array(body), ...header };
}

/**
 * Permanently remove everything drawn inside `rect` from the page content.
 *
 * `nextKey` is the key the rewritten document will be opened under, so the
 * engine can keep the parse it just mutated instead of throwing it away and
 * re-reading the file on the next erase. The caller mints it and must open the
 * returned bytes under exactly that key — see `doccache.rs` on why a rewrite
 * moves to a new key rather than mutating the old one in place.
 */
export async function eraseRegion(
  source: DocSource,
  page: number,
  rect: [number, number, number, number],
  nextKey?: string,
): Promise<ArrayBuffer> {
  const extra: Record<string, unknown> = { page, rect };
  if (nextKey) extra.nextKey = nextKey;
  return toArrayBuffer(await withSource(source, extra, (args) => invoke("erase_region", args)));
}

/**
 * The page's own editable content, as the engine enumerates it.
 *
 * Coordinates are **PDF user space** in both directions — the engine assigns the
 * `index`, and the frontend converts to view space with pdf.js's viewport
 * transform. See `content_edit.rs` for why the index has to come from there.
 *
 * `rect` filters to a region, which is what makes this usable at all: page 1 of
 * a six-sheet A3 set holds 44,480 path runs.
 */
export interface RawContentPath {
  kind: "path";
  index: number;
  subpaths: { points: [number, number][]; closed: boolean }[];
  bbox: [number, number, number, number];
  clips: boolean;
  editable: boolean;
  note: string | null;
}
/**
 * A text run, described as the quad it draws in.
 *
 * `origin`→`end` is the baseline and `up`/`down` are the ascent and descent as
 * vectors off it, all in user space. A box of four numbers cannot say where
 * rotated text is, and the vertical labels down the side of a title block are
 * text like any other — the editor is placed from these and turns with the run.
 */
export interface RawContentText {
  kind: "text";
  index: number;
  text: string;
  origin: [number, number];
  end: [number, number];
  up: [number, number];
  down: [number, number];
  /** One em as a vector — the drawn type size, which `fontSize` alone is not. */
  em: [number, number];
  bbox: [number, number, number, number];
  fontSize: number;
  fontRes: string;
  fontName: string;
  bold: boolean;
  italic: boolean;
  serif: boolean;
  fixed: boolean;
  /** `#rrggbb` — the ink the run is painted in. */
  color: string;
  encoding: "reuse" | "substitute";
  editable: boolean;
  note: string | null;
}
export type RawContentItem = RawContentPath | RawContentText;

export async function contentItems(
  source: DocSource,
  page: number,
  opts: { rect?: [number, number, number, number]; text?: boolean; paths?: boolean; index?: number } = {},
): Promise<RawContentItem[]> {
  const extra: Record<string, unknown> = { page, text: opts.text ?? true, paths: opts.paths ?? true };
  if (opts.rect) extra.rect = opts.rect;
  if (opts.index !== undefined) extra.index = opts.index;
  return withSource(source, extra, (args) => invoke<RawContentItem[]>("content_items", args));
}

/** One edit to the page's own content. Coordinates are PDF user space. */
export type ContentEditOp =
  | { op: "movePath"; index: number; dx: number; dy: number }
  | { op: "moveNode"; index: number; subpath: number; anchor: number; x: number; y: number }
  | { op: "deleteItem"; index: number }
  | { op: "setText"; index: number; text: string }
  /**
   * Several runs in one rewrite. A line of page text is usually several show
   * operators and the editor presents them as the one text box they look like,
   * so committing that box has to write them together — separately, each would
   * rewrite and reopen the whole file.
   */
  | { op: "setTexts"; edits: { index: number; text: string }[] };

/** `nextKey` as in {@link eraseRegion}: the key the rewrite will be opened under. */
export async function editContent(
  source: DocSource,
  page: number,
  edit: ContentEditOp,
  nextKey?: string,
): Promise<ArrayBuffer> {
  const extra: Record<string, unknown> = { page, edit };
  if (nextKey) extra.nextKey = nextKey;
  return toArrayBuffer(await withSource(source, extra, (args) => invoke("edit_content", args)));
}

/**
 * Paint `payload.markups` into the page content and hand back the rewritten PDF.
 *
 * Only the markups in the payload are flattened — pass the selection, keep the
 * rest. The page's own annotations and the XMP are left alone (see the Rust
 * side); the caller swaps the bytes in and the document stays dirty.
 */
export async function flattenSelection(
  source: DocSource,
  payload: SavePayload,
): Promise<ArrayBuffer> {
  const inputPath = await resolveInputRef(source);
  return toArrayBuffer(await invoke("flatten_selection", { inputPath, payload }));
}

/** What the engine needs to put headers and footers on a document — see src-tauri/src/headers.rs. */
export interface HeaderFooterSpec {
  /** The dialog's settings as JSON, kept in the file for the next edit. */
  settings: string;
  /** Header left, centre, right; footer left, centre, right — page tokens still in. */
  boxes: string[];
  fontFamily: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  color: string;
  /** Top, bottom, left, right, in points. */
  margins: number[];
  pages: number[];
  startNumber: number;
  labels: string[];
  bates: { prefix: string; suffix: string; digits: number; start: number };
}

async function sourceArgs(source: DocSource): Promise<Record<string, unknown>> {
  const inputPath = await resolveInputRef(source);
  return inputPath ? { inputPath } : {};
}

/** Add or replace the document's headers and footers. */
export async function applyHeaderFooter(source: DocSource, spec: HeaderFooterSpec): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("apply_header_footer", { ...(await sourceArgs(source)), spec }));
}

/** Take every header and footer foenixPDF put on the document out. */
export async function removeHeaderFooter(source: DocSource): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("remove_header_footer", await sourceArgs(source)));
}

/** One word of an OCR layer, in view space (points, top-left origin, y down). */
export interface OcrWordSpec {
  text: string;
  x0: number;
  x1: number;
  baseline: number;
  fontSize: number;
}

/** Write (or replace) the invisible OCR text on the pages given (`ocr.rs`). */
export async function applyOcrLayer(source: DocSource, pages: { page: number; words: OcrWordSpec[] }[]): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("apply_ocr_layer", { ...(await sourceArgs(source)), pages }));
}

/** Take every OCR layer foenixPDF wrote out of the document. */
export async function removeOcrLayer(source: DocSource): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("remove_ocr_layer", await sourceArgs(source)));
}

/** The pages (0-based) that already carry an OCR layer of ours. */
export async function ocrLayerPages(source: DocSource): Promise<number[]> {
  return invoke("ocr_layer_pages", await sourceArgs(source));
}

/** The settings the document's headers and footers were applied with, if any. */
export async function readHeaderFooter(source: DocSource): Promise<string | null> {
  return invoke("read_header_footer", await sourceArgs(source));
}

/** What one colour-processing pass did, for the status line. */
export interface ColorStats {
  colors: number;
  images: number;
  imagesSkipped: number;
  /** Marks dropped by a colour mapped to "no colour". */
  removed: number;
}

/**
 * Rewrite the colours `pages` (0-based) are painted in.
 *
 * The response is the statistics JSON length, the JSON, then the PDF — one body
 * rather than a JSON envelope with the file base64'd inside it, which on the
 * drawing sets this is used with would be tens of megabytes of text for the sake
 * of three integers. `nextKey` is as in {@link eraseRegion}.
 */
export async function colorProcess(
  source: DocSource,
  pages: number[],
  opts: ColorProcess,
  nextKey?: string,
): Promise<{ bytes: ArrayBuffer; stats: ColorStats }> {
  const extra: Record<string, unknown> = { pages, opts };
  if (nextKey) extra.nextKey = nextKey;
  const { header: stats, body: bytes } = unpackFramedBinary<ColorStats>(
    await withSource(source, extra, (args) => invoke("color_process", args)),
  );
  return { bytes, stats };
}

/**
 * Colour-process a standalone PDF held as a dataURL — a snapshot markup, whose
 * `imageData` is the captured page itself.
 */
export async function colorProcessPdf(data: string, opts: ColorProcess): Promise<string> {
  return invoke<string>("color_process_pdf", { data, opts });
}

/** One colour a page paints in, how much of the page uses it, and what for. */
export interface ColorUse {
  color: string;
  count: number;
  /** "fill", "line", "fill and line", "gradient". */
  usage: string;
}

/** What a page is painted with — see `color.rs`. */
export interface Inventory {
  colors: ColorUse[];
  /**
   * Raster images drawn on the page. Their colours are not in `colors` — that
   * list is read from the content stream, where an image has none — and this
   * count is what tells a user why the red they can see is not in it.
   */
  images: number;
  /**
   * The commonest colours *inside* those images, and only when asked for:
   * filling it decodes every raster on the sheet. Experimental Modify Colors is
   * the one caller, because it is the one mode that can act on them.
   */
  imageColors?: ColorUse[];
}

/**
 * The colours a page actually uses, commonest first — what Modify Colors offers
 * instead of a colour picker, so you pick the grey the draughtsman used rather
 * than the grey you think they used.
 */
export async function colorInventory(source: DocSource, page: number, limit = 200, imageColors = false): Promise<Inventory> {
  return withSource(source, { page, limit, imageColors }, (args) => invoke<Inventory>("color_inventory", args));
}

export async function mergePdfs(paths: string[], outputPath?: string): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("merge_pdfs", { inputs: paths, outputPath: outputPath ?? "" }));
}

/** Create a blank PDF (width/height in points). Falls back to a JS generator in browser dev. */
export async function createPdf(width: number, height: number, pages: number): Promise<ArrayBuffer> {
  if (!isTauri) {
    const { blankPdf } = await import("./blankPdf");
    return blankPdf(width, height, pages);
  }
  return toArrayBuffer(await invoke("create_pdf", { width, height, pages }));
}

export async function slipSheet(
  basePath: string,
  replPath: string,
  pageMap: Record<number, number>, // base page (0-based) -> repl page (0-based)
): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("slip_sheet", { base: basePath, repl: replPath, pageMap }));
}

export async function slipSheetSmartAuto(opts: {
  basePath: string;
  baseKey?: string;
  baseLabels: string[];
  replPath: string;
  matchMode: "index" | "label" | "region";
  region?: { x: number; y: number; w: number; h: number } | null;
  stampSuperseded: boolean;
  appendUnmatchedRevised: boolean;
}): Promise<{ matched: number; lines: string[]; bytes: ArrayBuffer }> {
  const raw = await invoke("slip_sheet_smart_auto", {
    basePath: opts.basePath,
    baseKey: opts.baseKey,
    baseLabels: opts.baseLabels,
    replPath: opts.replPath,
    matchMode: opts.matchMode,
    region: opts.region ?? undefined,
    stampSuperseded: opts.stampSuperseded,
    appendUnmatchedRevised: opts.appendUnmatchedRevised,
  });
  const { header, body } = unpackFramedBinary<{ matched: number; lines: string[] }>(raw);
  return { matched: header.matched, lines: header.lines, bytes: body };
}

export async function slipSheetSmart(
  basePath: string,
  replPath: string,
  pageMap: Record<number, number>,
  stampSuperseded: boolean,
  appendUnmatchedRevised: boolean,
): Promise<ArrayBuffer> {
  return toArrayBuffer(
    await invoke("slip_sheet_smart", {
      basePath,
      replPath,
      pageMap,
      stampSuperseded,
      appendUnmatchedRevised,
    }),
  );
}

// ---- Batch ----

export interface BatchJob {
  kind:
    | "stamp"
    | "flatten"
    | "unflatten"
    | "exportSummary"
    | "headerFooter"
    | "colorProcess"
    | "rotate"
    | "crop"
    | "reduceSize"
    | "encrypt"
    | "sign"
    | "exportPdfa"
    | "print";
  files: string[];
  stampText?: string;
  outputDir?: string;
  format?: string; // csv/xml/json/pdf for exportSummary
  recoverable?: boolean;
  rotateAngle?: number;
  cropMargin?: number;
  colorMode?: string;
  headerText?: string;
  footerText?: string;
  batesPrefix?: string;
  batesStart?: number;
  userPassword?: string;
  ownerPassword?: string;
  signerName?: string;
  signReason?: string;
  certPath?: string;
  certPassword?: string;
  printerName?: string;
  includeMarkups?: boolean;
}

export async function runBatch(job: BatchJob): Promise<string> {
  return invoke("run_batch", { job });
}

// ---- Storage (SQLite via Rust) ----

/**
 * Browser-dev fallback store for the recents list. The Tauri build keeps this in
 * SQLite; without a backend it lives in localStorage so the File Access panel is
 * still exercisable in `vite dev`.
 */
function localRecents(): RecentFile[] {
  try {
    const raw = JSON.parse(localStorage.getItem("foenix.recents") || "[]") as Partial<RecentFile>[];
    // Entries written before pinning existed carry none of these fields.
    return raw.map((r) => ({
      path: r.path ?? "",
      name: r.name ?? "",
      openedAt: r.openedAt ?? 0,
      pinned: !!r.pinned,
      hits: r.hits ?? 1,
      category: r.category ?? "",
      ord: r.ord ?? 0,
    }));
  } catch {
    return [];
  }
}

function putLocalRecents(list: RecentFile[]): void {
  localStorage.setItem("foenix.recents", JSON.stringify(list));
}

/** Update one entry in the dev-mode list, if it is there. */
function patchLocalRecent(path: string, patch: Partial<RecentFile>): void {
  putLocalRecents(localRecents().map((r) => (r.path === path ? { ...r, ...patch } : r)));
}

export async function listRecents(): Promise<RecentFile[]> {
  if (!isTauri) return localRecents();
  return invoke("list_recents");
}

export async function addRecent(path: string, name: string): Promise<void> {
  if (!isTauri) {
    const list = localRecents();
    const prev = list.find((x) => x.path === path);
    const entry: RecentFile = {
      path,
      name,
      openedAt: Date.now(),
      pinned: prev?.pinned ?? false,
      hits: (prev?.hits ?? 0) + 1,
      category: prev?.category ?? "",
      ord: prev?.ord ?? 0,
    };
    const rest = list.filter((x) => x.path !== path);
    // Pinned entries survive the trim; only the unpinned tail is dropped.
    const pinned = rest.filter((x) => x.pinned);
    const recent = rest.filter((x) => !x.pinned).slice(0, 59);
    putLocalRecents([entry, ...pinned, ...recent]);
    return;
  }
  return invoke("add_recent", { path, name });
}

export async function removeRecent(path: string): Promise<void> {
  if (!isTauri) {
    putLocalRecents(localRecents().filter((x) => x.path !== path));
    return;
  }
  return invoke("remove_recent", { path });
}

/** Pin or unpin a file. Unpinning drops its category — categories hold pinned files. */
export async function setRecentPinned(path: string, pinned: boolean): Promise<void> {
  if (!isTauri) {
    patchLocalRecent(path, pinned ? { pinned: true } : { pinned: false, category: "" });
    return;
  }
  return invoke("set_recent_pinned", { path, pinned });
}

/** File a pinned entry under `category`; "" puts it back in plain Pinned. Filing pins it. */
export async function setRecentCategory(path: string, category: string): Promise<void> {
  if (!isTauri) {
    patchLocalRecent(path, category ? { category, pinned: true } : { category: "" });
    return;
  }
  return invoke("set_recent_category", { path, category });
}

export async function renameRecentCategory(from: string, to: string): Promise<void> {
  if (!isTauri) {
    putLocalRecents(localRecents().map((r) => (r.category === from ? { ...r, category: to } : r)));
    return;
  }
  return invoke("rename_recent_category", { from, to });
}

/**
 * Empty one part of the list. Clearing the recents leaves pinned files alone;
 * clearing Pinned unpins rather than deletes, so no history is lost either way.
 */
export async function clearRecents(pinned: boolean): Promise<void> {
  if (!isTauri) {
    if (pinned) putLocalRecents(localRecents().map((r) => ({ ...r, pinned: false, category: "" })));
    else putLocalRecents(localRecents().filter((r) => r.pinned));
    return;
  }
  return invoke("clear_recents", { pinned });
}

/**
 * Record a hand-arranged order: `paths` in the order they are to appear. Only
 * the listed files are renumbered — each list in the File Access panel arranges
 * itself, and the lists are disjoint.
 */
export async function setRecentOrder(paths: string[]): Promise<void> {
  if (!isTauri) {
    const at = new Map(paths.map((p, i) => [p, i + 1]));
    putLocalRecents(localRecents().map((r) => (at.has(r.path) ? { ...r, ord: at.get(r.path)! } : r)));
    return;
  }
  return invoke("set_recent_order", { paths });
}

export interface FileStamp {
  exists: boolean;
  size: number;
  /** Modification time in ms since the epoch; 0 where the platform withholds it. */
  modified: number;
}

/**
 * Stat a batch of paths. A recents entry outlives the file it names, so the File
 * Access panel greys out the ones that have gone; size and mtime together are
 * what tell a cached preview whether it is still of the current file.
 */
export async function fileStamps(paths: string[]): Promise<FileStamp[]> {
  if (!isTauri) return paths.map(() => ({ exists: true, size: 0, modified: 0 }));
  return invoke("file_stamps", { paths });
}

/** Show a file in Finder / Explorer, selected. */
export async function revealPath(path: string): Promise<void> {
  if (!isTauri) return;
  return invoke("reveal_path", { path });
}

export async function loadToolSets(): Promise<ToolSet[]> {
  if (!isTauri) return JSON.parse(localStorage.getItem("foenix.toolsets") || "[]");
  return invoke("load_toolsets");
}

export async function saveToolSets(sets: ToolSet[]): Promise<void> {
  if (!isTauri) {
    localStorage.setItem("foenix.toolsets", JSON.stringify(sets));
    return;
  }
  await invoke("save_toolsets", { sets });
  announceShared("toolsets");
}

/** Event: a window has just rewritten something every window reads. */
export const SHARED_CHANGED = "foenix:shared-changed";
export interface SharedChange {
  what: "settings" | "toolsets";
  from: string;
}

/**
 * Tell the other windows to read `what` again. Settings and tool sets are saved
 * whole, so a window left holding its old copy would put it back the next time it
 * saved anything, and lose whatever had been changed elsewhere. See `windows.ts`.
 */
export function announceShared(what: SharedChange["what"]): void {
  if (!isTauri) return;
  const change: SharedChange = { what, from: getCurrentWindow().label };
  void emit(SHARED_CHANGED, change).catch(() => void 0);
}

export async function exportBtx(set: ToolSet, path: string, format?: "xml" | "legacy-zip"): Promise<void> {
  if (!isTauri) {
    const blob = new Blob([JSON.stringify(set, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${set.name}.btx.json`;
    a.click();
    return;
  }
  return invoke("export_btx", { set, path, format });
}

export async function importBtx(path: string): Promise<ToolSet> {
  return invoke("import_btx", { path });
}

// ---- External ISO 32000 Annotation Import & 3D Inspection ----

export interface ImportedAnnotsResult {
  markups: Markup[];
  importedNms: string[];
  scales?: Calibration[];
}

export async function importExternalAnnots(
  source: DocSource,
  existingIds: string[] = [],
): Promise<ImportedAnnotsResult> {
  if (!isTauri) return { markups: [], importedNms: [], scales: [] };
  const path = await resolveInputRef(source);
  return invoke("import_external_annots", { existingIds, path });
}

export async function stripImportedAnnots(source: DocSource): Promise<ArrayBuffer | null> {
  if (!isTauri) return null;
  const out = toArrayBuffer(await withSource(source, {}, (args) => invoke("strip_imported_annots", args)));
  return out.byteLength ? out : null;
}

export interface ThreeDAnnotInfo {
  page: number;
  name: string;
  subtype: string;
  byteSize: number;
  objectId: [number, number];
}

export async function list3dAnnots(source: DocSource): Promise<ThreeDAnnotInfo[]> {
  if (!isTauri) return [];
  const path = await resolveInputRef(source);
  return invoke("list_3d_annots", path ? { path } : {});
}

export async function extract3dStream(
  source: DocSource,
  objectId: [number, number],
  outputPath: string,
): Promise<number> {
  const path = await resolveInputRef(source);
  return invoke("extract_3d_stream", { path, objectId, outputPath });
}

// ---- Recoverable Flatten & Unflatten ----

export async function savePdfFlattened(
  source: DocSource,
  outputPath: string,
  payload: SavePayload,
  recoverable: boolean,
): Promise<void> {
  const inputPath = await resolveInputRef(source);
  await invoke("save_pdf_flattened", { inputPath, outputPath, payload, recoverable });
}

export async function listFlattenedMarkups(source: DocSource): Promise<Markup[]> {
  if (!isTauri) return [];
  const path = await resolveInputRef(source);
  return invoke("list_flattened_markups", path ? { path } : {});
}

export async function unflattenMarkups(
  source: DocSource,
  opts?: { ids?: string[]; pages?: number[] },
): Promise<{ markups: Markup[]; bytes: ArrayBuffer; remaining: number }> {
  const raw = await withSource(source, { ids: opts?.ids, pages: opts?.pages }, (args) =>
    invoke("unflatten_markups", args),
  );
  const { header, body } = unpackFramedBinary<{ markups: Markup[]; remaining: number }>(raw);
  return {
    markups: header.markups,
    bytes: body,
    remaining: header.remaining,
  };
}

// ---- Permanent Redactions ----

export interface RedactionBoxSpec {
  page: number;
  viewRect: [number, number, number, number];
  fillColor?: string;
  textColor?: string;
  overlayText?: string;
  exemptionCode?: string;
}

export async function applyRedactions(
  source: DocSource,
  boxes: RedactionBoxSpec[],
  scrubMetadata = false,
): Promise<ArrayBuffer> {
  return toArrayBuffer(
    await withSource(source, { boxes, scrubMetadata }, (args) => invoke("apply_redactions", args)),
  );
}

// ---- Production Printing ----

export interface PrintJobOptions {
  markupMode: "with_markups" | "document_only" | "markups_only";
  pages: number[];
  scaleMode: "actual" | "fit" | "custom" | "poster";
  scaleFactor?: number;
  paperSize?: [number, number];
  tileOverlap?: number;
  tileMarks?: boolean;
  cropViewRect?: [number, number, number, number];
  payload?: SavePayload;
}

export async function preparePrintPdf(
  source: DocSource,
  options: PrintJobOptions,
  outputPath?: string,
): Promise<ArrayBuffer> {
  const inputPath = await resolveInputRef(source);
  return toArrayBuffer(await invoke("prepare_print_pdf", { inputPath, options, outputPath }));
}

export async function printPdfFile(
  source: DocSource,
  options: PrintJobOptions,
  printerName?: string,
  copies?: number,
): Promise<string> {
  const inputPath = await resolveInputRef(source);
  return invoke("print_pdf_file", { inputPath, options, printerName, copies });
}

export async function listPrinters(): Promise<string[]> {
  if (!isTauri) return [];
  return invoke("list_printers");
}

// ---- PDF Markup Summary, Excel .xlsx & Quantity Link ----

export interface SummaryMarkupItem {
  id: string;
  page: number;
  pageLabel: string;
  label: string;
  subject: string;
  type: string;
  space: string;
  author: string;
  date: string;
  status: string;
  layer: string;
  color: string;
  measurement: string;
  comment: string;
  replies: string[];
  custom: Record<string, string>;
  thumbnailDataUrl?: string;
  /** View-space bounding box `[minX, minY, maxX, maxY]` so Rust can crop thumbnails natively. */
  viewBbox?: [number, number, number, number];
}

export interface PdfSummaryRequest {
  title: string;
  sourceFileName: string;
  generatedAt: string;
  totalMarkups: number;
  totalsLine: string;
  statusBreakdown: [string, number][];
  items: SummaryMarkupItem[];
  appendToSource: boolean;
  includeThumbnails?: boolean;
  docKey?: string;
}

export async function exportPdfSummary(
  source: DocSource | null,
  req: PdfSummaryRequest,
  outputPath: string,
): Promise<number> {
  const inputPath = source ? await resolveInputRef(source) : undefined;
  return invoke("export_pdf_summary", { inputPath, req, outputPath });
}

export async function exportXlsx(req: unknown, outputPath: string): Promise<number> {
  return invoke("export_xlsx", { req, outputPath });
}

export async function inspectXlsx(path: string): Promise<{ sheets: string[] }> {
  return invoke("inspect_xlsx", { path });
}

export async function syncQuantityLink(
  xlsxPath: string,
  updates: { sheet: string; cell: string; value: number }[],
): Promise<number> {
  return invoke("sync_quantity_link", { xlsxPath, updates });
}

// ---- Document Optimization, Prep, Overlay, Folder Search & Images ----

export async function reduceFileSize(
  source: DocSource,
  options?: { compressStreams?: boolean; deduplicateStreams?: boolean; optimizeImages?: boolean; maxImageDim?: number; jpegQuality?: number; stripThumbnails?: boolean },
  outputPath?: string,
): Promise<{ report: { originalSize: number; newSize: number; streamsCompressed: number; streamsDeduped: number; imagesOptimized: number }; bytes?: ArrayBuffer; savedPath?: string }> {
  const raw = await withSource(source, { options, outputPath }, (args) => invoke("reduce_file_size", args));
  const { header, body } = unpackFramedBinary<{
    report: { originalSize: number; newSize: number; streamsCompressed: number; streamsDeduped: number; imagesOptimized: number };
    savedPath?: string;
  }>(raw);
  return {
    report: header.report,
    savedPath: header.savedPath,
    bytes: body.byteLength ? body : undefined,
  };
}

export async function resizePages(
  source: DocSource,
  pages: number[],
  width: number,
  height: number,
  fitContent = true,
): Promise<ArrayBuffer> {
  return toArrayBuffer(
    await withSource(source, { pages, width, height, fitContent }, (args) => invoke("resize_pages", args)),
  );
}

export async function splitPdf(
  source: DocSource,
  spec: { mode: string; maxPages?: number; chunks?: { name: string; pages: number[] }[]; outputDir: string; baseName: string },
): Promise<string[]> {
  const inputPath = await resolveInputRef(source);
  return invoke("split_pdf", { inputPath, spec });
}

export async function exportPdfa(
  source: DocSource,
  payload: SavePayload,
  outputPath: string,
): Promise<number> {
  const inputPath = await resolveInputRef(source);
  return invoke("export_pdfa", { inputPath, payload, outputPath });
}

export async function deskewPages(source: DocSource, angles: Record<number, number>): Promise<ArrayBuffer> {
  return toArrayBuffer(await withSource(source, { angles }, (args) => invoke("deskew_pages", args)));
}

export async function saveExportedImages(images: [string, string][], outputDir: string): Promise<string[]> {
  return invoke("save_exported_images", { images, outputDir });
}

export async function exportPagesAsImagesNative(
  key: string,
  pages: number[],
  scale: number,
  format: "png" | "jpeg",
  outputDir: string,
  baseName: string,
  quality = 92,
): Promise<string[]> {
  return invoke("export_pages_as_images", { key, pages, scale, format, quality, outputDir, baseName });
}

export interface BatchOcrFileResult {
  engine: string;
  pages: number;
  words: number;
  outputPath: string;
}

export async function ocrBatchFileNative(
  inputPath: string,
  lang: string,
  outputPath: string,
): Promise<BatchOcrFileResult> {
  return invoke("ocr_batch_file", { inputPath, lang, outputPath });
}

export async function imagesToPdf(paths: string[]): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("images_to_pdf", { paths }));
}

export async function createOverlayPdf(
  pages: { widthPt: number; heightPt: number; layers: { layerName: string; pngDataUrl: string; widthPt: number; heightPt: number }[] }[],
): Promise<ArrayBuffer> {
  return toArrayBuffer(await invoke("create_overlay_pdf", { pages }));
}

export interface FolderSearchHit {
  path: string;
  fileName: string;
  page: number;
  snippet: string;
}

export async function searchFolder(
  folder: string,
  query: string,
  opts?: { caseSensitive?: boolean; wholeWord?: boolean; regexMode?: boolean; recursive?: boolean },
): Promise<FolderSearchHit[]> {
  if (!isTauri) return [];
  return invoke("search_folder", {
    folder,
    query,
    caseSensitive: opts?.caseSensitive,
    wholeWord: opts?.wholeWord,
    regexMode: opts?.regexMode,
    recursive: opts?.recursive,
  });
}

// ---- Interactive AcroForms ----

export async function readFormFields(source: DocSource): Promise<PdfFormField[]> {
  if (!isTauri) return [];
  const path = await resolveInputRef(source);
  return invoke("read_form_fields", path ? { path } : {});
}

export async function saveFormFields(source: DocSource, fields: PdfFormField[]): Promise<ArrayBuffer> {
  return toArrayBuffer(await withSource(source, { fields }, (args) => invoke("save_form_fields", args)));
}

// ---- Security (Encryption/Decryption) & Digital Signatures ----

export interface SecurityInfo {
  encrypted: boolean;
  requiresUserPassword: boolean;
  canPrint: boolean;
  canModify: boolean;
  canCopy: boolean;
  canAnnotate: boolean;
  canFillForms: boolean;
  encryptionVersion: number;
}

export async function checkPdfSecurity(source: DocSource): Promise<SecurityInfo> {
  if (!isTauri) {
    return { encrypted: false, requiresUserPassword: false, canPrint: true, canModify: true, canCopy: true, canAnnotate: true, canFillForms: true, encryptionVersion: 0 };
  }
  const path = await resolveInputRef(source);
  return invoke("check_pdf_security", path ? { path } : {});
}

export async function unlockPdf(source: DocSource, password: string): Promise<ArrayBuffer> {
  const path = await resolveInputRef(source);
  return toArrayBuffer(await invoke("unlock_pdf", { path, password }));
}

export async function encryptPdf(
  source: DocSource,
  req: { userPassword: string; ownerPassword: string; allowPrint: boolean; allowModify: boolean; allowCopy: boolean; allowAnnotate: boolean; allowFillForms: boolean },
  outputPath?: string,
): Promise<ArrayBuffer> {
  const inputPath = await resolveInputRef(source);
  return toArrayBuffer(await invoke("encrypt_pdf", { inputPath, req, outputPath }));
}

export interface SignatureInfo {
  fieldName: string;
  page: number;
  signerName: string;
  reason: string;
  location: string;
  signingTime: string;
  subFilter: string;
  hasByteRange: boolean;
  validCrypto: boolean | null;
  verifyDetail: string;
}

export async function listSignatures(source: DocSource): Promise<SignatureInfo[]> {
  if (!isTauri) return [];
  const path = await resolveInputRef(source);
  return invoke("list_signatures", path ? { path } : {});
}

export async function signPdf(
  source: DocSource,
  req: {
    page: number;
    rect: { x: number; y: number; w: number; h: number };
    signerName: string;
    reason: string;
    location: string;
    appearanceImage?: string;
    certPath?: string;
    keyPath?: string;
    certPassword?: string;
    selfSigned?: boolean;
  },
  outputPath?: string,
): Promise<ArrayBuffer> {
  const inputPath = await resolveInputRef(source);
  return toArrayBuffer(await invoke("sign_pdf", { inputPath, req, outputPath }));
}

// ---- Local / LAN Studio Collaboration Sessions & Local Automation API ----

export interface StudioStatus {
  hosting: boolean;
  url: string | null;
  sessionId: string | null;
  token: string | null;
  revision: number;
  participants: string[];
  markupCount: number;
  activity: { id: string; author: string; action: string; timestamp: number }[];
}

export async function hostStudioSession(opts: {
  name: string;
  documentName: string;
  author: string;
  port?: number;
  bindLan?: boolean;
  initialMarkups: Markup[];
}): Promise<StudioStatus> {
  return invoke("host_studio_session", opts);
}

export async function stopStudioSession(): Promise<void> {
  return invoke("stop_studio_session");
}

export async function studioStatus(): Promise<StudioStatus> {
  return invoke("studio_status");
}

export async function syncStudioSession(opts: {
  url: string;
  token: string;
  author: string;
  markups: Markup[];
  deletedIds: string[];
  message?: string;
}): Promise<{
  sessionId: string;
  name: string;
  documentName: string;
  revision: number;
  markups: Markup[];
  deletedIds: string[];
  participants: string[];
  activity: { id: string; author: string; action: string; timestamp: number }[];
}> {
  return invoke("sync_studio_session", opts);
}

export async function startLocalApi(port?: number): Promise<{ running: boolean; url?: string; token?: string }> {
  return invoke("start_local_api", { port });
}

export async function stopLocalApi(): Promise<void> {
  return invoke("stop_local_api");
}

export async function localApiStatus(): Promise<{ running: boolean; url?: string; token?: string }> {
  return invoke("local_api_status");
}

// ---- AI Agent Bridge (Direct API Providers, Local Subscription CLIs, MCP & Skills) ----

export interface AgentImagePart {
  mimeType: string;
  dataBase64: string;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface AgentTurnMessage {
  role: "user" | "assistant" | "tool";
  text: string;
  images?: AgentImagePart[];
  toolCalls?: AgentToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface AgentProviderConfig {
  provider: "google" | "anthropic" | "openai" | "grok" | "openrouter" | "custom";
  apiKey: string;
  baseUrl?: string;
  model: string;
}

export interface AgentLlmResponse {
  text: string;
  toolCalls: AgentToolCall[];
  stopReason?: string;
}

export interface DetectedCli {
  id: string;
  label: string;
  subscriptionHint: string;
  binaryName: string;
  detectedPath: string | null;
  available: boolean;
  supportsMcp: boolean;
}

export interface AgentGuideInfo {
  guide: string;
  tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
  exePath: string;
  mcpConfig: Record<string, unknown>;
}

export interface AgentRenderResult {
  page: number;
  pageNumber: number;
  mimeType: string;
  imageWidthPx: number;
  imageHeightPx: number;
  pageSizePt: { w: number; h: number };
  regionPt: { x: number; y: number; w: number; h: number };
  scalePxPerPt: number;
  grid: boolean;
  imageBase64: string;
}

export async function agentRenderOpenPage(opts: {
  renderKey: string;
  page: number;
  rect?: { x: number; y: number; w: number; h: number };
  maxDim?: number;
  grid?: boolean;
  format?: "png" | "jpeg";
}): Promise<AgentRenderResult> {
  return invoke("agent_render_open_page", opts);
}

export async function agentOpenPageText(opts: {
  renderKey: string;
  page: number;
  rect?: { x: number; y: number; w: number; h: number };
}): Promise<{
  page: number;
  pageNumber: number;
  pageSize: { w: number; h: number };
  region?: { x: number; y: number; w: number; h: number };
  itemCount: number;
  totalItems: number;
  truncated: boolean;
  hint?: string | null;
  fullText: string;
  items: { text: string; x: number; y: number; w: number; h: number }[];
}> {
  return invoke("agent_open_page_text", opts);
}

export async function agentOpenSearchText(opts: {
  renderKey: string;
  query: string;
  page?: number;
  caseSensitive?: boolean;
}): Promise<{
  query: string;
  hitCount: number;
  hits: {
    page: number;
    pageNumber: number;
    snippet: string;
    bbox: { x: number; y: number; w: number; h: number };
    rect: { x: number; y: number; w: number; h: number };
  }[];
}> {
  return invoke("agent_open_search_text", opts);
}

export async function agentGetGuideInfo(): Promise<AgentGuideInfo> {
  return invoke("agent_get_guide_info");
}

export async function agentInstallSkills(target?: string): Promise<{
  installed: { target: string; path: string }[];
  exePath: string;
  mcpConfig: Record<string, unknown>;
}> {
  return invoke("agent_install_skills", { target });
}

export async function agentLlmTurn(request: {
  config: AgentProviderConfig;
  systemPrompt: string;
  messages: AgentTurnMessage[];
  tools: Record<string, unknown>[];
}): Promise<AgentLlmResponse> {
  return invoke("agent_llm_turn", { request });
}

export async function agentTestProvider(config: AgentProviderConfig): Promise<{
  ok: boolean;
  provider: string;
  model: string;
  reply: string;
}> {
  return invoke("agent_test_provider", { config });
}

export interface ProviderModelOption {
  id: string;
  label: string;
}

export async function agentListModels(config: AgentProviderConfig): Promise<ProviderModelOption[]> {
  return invoke("agent_list_models", { config });
}

export async function agentDetectClis(): Promise<DetectedCli[]> {
  return invoke("agent_detect_clis");
}

export async function agentRunCli(req: {
  runId: string;
  cliKind: string;
  binaryPath?: string;
  model?: string;
  extraArgs?: string;
  prompt: string;
  docName: string;
  currentPage: number;
  allowEdits: boolean;
  author: string;
  defaultLayer: string;
  renderKey?: string;
  docPath?: string;
  payload: SavePayload;
}): Promise<{
  text: string;
  stderr: string;
  exitCode: number;
  markups: Markup[];
  layers: unknown;
  markupsChanged: boolean;
}> {
  return invoke("agent_run_cli", { req });
}

export async function agentCancelCli(runId: string): Promise<boolean> {
  return invoke("agent_cancel_cli", { runId });
}

// ---- Interactive 3D PDF Model Decoding (U3D / PRC) ----

export interface ThreeDMesh {
  name: string;
  vertices: [number, number, number][];
  faces: [number, number, number][];
  edges: [number, number][];
  color: string;
}

export interface ThreeDNode {
  name: string;
  kind: string;
  parent: string;
  matrix: number[];
}

export interface ParsedThreeDModel {
  format: string;
  version: string;
  meshes: ThreeDMesh[];
  nodes: ThreeDNode[];
  bounds: [number, number, number, number, number, number];
  blockCount: number;
  totalVertices: number;
  totalFaces: number;
  compressedFallback: boolean;
  notes: string;
}

export async function parse3dModel(
  source: DocSource,
  objectId: [number, number],
): Promise<ParsedThreeDModel> {
  const path = await resolveInputRef(source);
  return invoke("parse_3d_model", { path, objectId });
}

export async function export3dObj(
  source: DocSource,
  objectId: [number, number],
  outputPath: string,
): Promise<number> {
  const path = await resolveInputRef(source);
  return invoke("export_3d_obj", { path, objectId, outputPath });
}

// ---- Generic JSON settings files (~/.foenixPDF) ----

export async function readAppFile(name: string): Promise<string | null> {
  if (!isTauri) return localStorage.getItem(`foenix.file.${name}`);
  return invoke("read_app_file", { name });
}

export async function writeAppFile(
  name: string,
  contents: string,
  opts?: { private?: boolean },
): Promise<void> {
  if (!isTauri) {
    localStorage.setItem(`foenix.file.${name}`, contents);
    return;
  }
  return invoke("write_app_file", {
    name,
    contents,
    ...(opts?.private !== undefined ? { private: opts.private } : {}),
  });
}

// ---- OS clipboard ----
// Read natively because the web view will not do it: WebKitGTK only delivers
// `paste` events to an editable target, so Ctrl+V over the page never produces
// one. See `src-tauri/src/clipboard.rs`.

export interface OsClipboardContents {
  text: string | null;
  /** base64 PNG when the clipboard holds an image. */
  imagePng: string | null;
}

export async function clipboardRead(): Promise<OsClipboardContents> {
  return invoke("clipboard_read");
}

export async function clipboardWriteText(text: string): Promise<void> {
  return invoke("clipboard_write_text", { text });
}

/** Leave a copy where any window can fetch it — see `osClipboard.ts`. Opaque to Rust. */
export async function clipPublish(clip: string): Promise<void> {
  return invoke("clip_publish", { clip });
}

export async function clipFetch(): Promise<string | null> {
  return invoke("clip_fetch");
}

// ---- Native screen eyedropper ----

/**
 * Sample a pixel anywhere on screen using the platform's native colour sampler
 * (`NSColorSampler` on macOS). Returns `"#rrggbb"`, `null` if the user
 * cancelled, or `"unsupported"` when the platform delegates to the web
 * `EyeDropper` API or the in-app loupe instead.
 */
export async function pickScreenColor(): Promise<string | null | "unsupported"> {
  if (!isTauri) return "unsupported";
  try {
    return await invoke<string | null>("pick_screen_color");
  } catch (e) {
    if (String(e).includes("unsupported")) return "unsupported";
    throw e;
  }
}
