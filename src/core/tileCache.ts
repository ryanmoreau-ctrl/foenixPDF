/**
 * Tile pyramid and cache for rendered page content.
 *
 * WHY THIS EXISTS
 * The straightforward way to draw a PDF page is to render it at exactly the
 * current zoom into a canvas the size of the page. That is what this app did,
 * and it cannot be made smooth:
 *
 *   - every distinct zoom is a cache miss by construction, so a gesture costs a
 *     fresh pdf.js render (~200ms on a large sheet) and costs it again on the
 *     way back out;
 *   - while that render is outstanding something has to be on screen, and the
 *     only thing available was one low-resolution copy of the whole page — at
 *     deep zoom that stand-in is stretched 8x to 64x, so the moment the sharp
 *     copy lands the picture visibly *snaps* rather than sharpens;
 *   - and the canvas being drawn into is the same canvas being displayed, so
 *     every render is a chance to show the wrong thing.
 *
 * What viewers that zoom smoothly do instead, and what this module implements:
 *
 *   1. Render only at **quantised levels** (half-octaves, `levelScale`), never
 *      at the live zoom. Levels are shared between zooms, so they cache.
 *   2. Cut each level into fixed **tiles** and keep them in an LRU. Zooming in,
 *      out, and back in is then free — the tiles are already there.
 *   3. Draw by **compositing cached tiles**, coarsest first, finest last
 *      (`compositePage`). A level that has not arrived simply leaves the level
 *      below it showing, and consecutive levels are only sqrt(2) apart, so a
 *      gap reads as slightly soft rather than as a flash.
 *   4. pdf.js only ever *adds tiles to the cache*. It never touches the canvas
 *      on screen, which is what makes the whole class of "the page showed the
 *      wrong region for a frame" bugs impossible to express.
 *   5. Once the view stops moving, add an **exact level** (`exactLevel`) rendered
 *      at the zoom itself, so the picture that stays on screen is not a resample.
 *
 * Coordinates: "page space" is PDF points in the page's rotated view space —
 * the same space `PageView` uses. A level's scale is device px per point.
 */
import { renderPageFrame, type PDFPageProxy, type RenderHandle } from "./pdfjs";
import { isNativeCancelled, nativeCancelPage, nativeFor, renderTileNative } from "./nativeRender";
import { invalidateThumbDoc, invalidateThumbPage, setThumbPrewarmYieldCheck } from "./thumbCache";
import { notifyGlTileReleased, renderPageGl, resolveRenderBackend, type GlDrawOp } from "./glCompositor";
import { DEFAULT_PREFERENCES } from "../types";

/**
 * Tile edge in device px.
 *
 * Far bigger than a texture atlas would want, because the cost of a tile here is
 * almost none of it pixels: pdf.js re-executes the page's whole content stream
 * for every tile and lets the rasteriser clip the result, so what a tile costs is
 * one pass over the operator list however much of the page it covers.
 *
 * Measured on the sample CAD sheet at 8x, which is the sort of sheet this has to stay smooth
 * on: a 1024px tile takes 33ms, a 2048px tile — four times the area — takes
 * 37ms, and a 4096x1024 strip, also four times the area, takes 34ms. Area is
 * within noise; the ~33ms is the operator pass. So the only thing that decides
 * how long the picture takes to settle is how many tiles a screen needs, and
 * halving that count nearly halves the wait. Going 1024 -> 2048 took the 95th
 * percentile frame during a zoom on a 296-page set from 50ms to 33ms.
 *
 * The ceiling is {@link cacheMaxPx}, a pixel budget: bigger tiles do not cache
 * less area, they just make eviction chunkier. Past 2048 that granularity starts
 * to bite before the render saving pays for it — and the budget has to scale with
 * the display, or a screenful of tiles this size no longer fits inside it.
 */
export const TILE = 2048;

/**
 * Levels are half-octaves: level k is `2^(k/2)` device px per point.
 *
 * Octaves (2x) would be the obvious choice but they cost up to 4x the pixels of
 * what is displayed, because a level is always chosen at or above the zoom so
 * that tiles are scaled *down* (crisp) rather than up (soft). Half-octaves cap
 * that overhead at 2x and halve the visible jump between levels.
 */
export const levelScale = (level: number): number => Math.pow(2, level / 2);

/**
 * The finest level at or above `dppp` device px per point.
 *
 * Next-finest rather than nearest, so tiles are only ever scaled *down*.
 *
 * This used to round to nearest, on the reasoning that a level is at most
 * sqrt(2) away either side and the resulting 1.19x resample is "a softness
 * nobody can see". That holds at dpr 2, where the blur is spread over pixels
 * too small to resolve. It does not hold at dpr 1 — a 4K panel at its native
 * resolution — where a tile upscaled 19% and filtered with
 * `imageSmoothingQuality = "high"` puts visible fuzz on every stem and hairline,
 * which is exactly what the display reports back to the eye.
 *
 * Downscaling is not symmetric with upscaling here: shrinking a rendered glyph
 * resolves detail the target grid can hold, while stretching one invents pixels
 * that were never drawn. So the cost — up to 2x the pixels of the nearest level
 * — buys the thing being asked for, and is bounded: the tile budget in
 * `cacheMaxPx` is modelled on a screenful and was measured with a great deal of
 * headroom above it.
 *
 * The epsilon keeps a scale that sits a floating-point hair above an exact level
 * from jumping a whole half-octave for nothing.
 */
export const levelForScale = (dppp: number): number => Math.ceil(2 * Math.log2(Math.max(1e-6, dppp)) - 0.02);

/** Page-space rectangle, in PDF points. */
export interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DevRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The level that draws one device pixel per tile pixel at this zoom, or undefined
 * when there is no use for one.
 */
export function exactLevel(
  docId: string,
  page: number,
  ptW: number,
  ptH: number,
  dppp: number,
  level: number,
  area: Area,
  exactRect?: DevRect,
): number | undefined {
  const exact = 2 * Math.log2(Math.max(1e-6, dppp));
  // With a viewport-tight `exactRect`, still use the exact-slice path even when
  // `dppp` lands right on a half-octave (100%, 200%, 400%) so we get tight
  // sharp-first rendering and 100% cache hits against exact prefetched slices.
  if (!exactRect && Math.abs(level - exact) < 1e-4) return undefined;
  const needPx = exactRect ? exactRect.w * exactRect.h : workingSetPx(ptW, ptH, exact, area);
  return needPx <= pageBudget(docId, page) ? exact : undefined;
}

/** Coarsest useful level: the whole page on a single tile. Always kept as the bottom layer. */
export const baseLevel = (ptW: number, ptH: number): number =>
  Math.floor(2 * Math.log2(TILE / Math.max(1, Math.max(ptW, ptH))));

/**
 * Cache ceiling in device pixels.
 *
 * Modelled on the window rather than fixed, because what it has to hold is one
 * screenful of tiles, and that varies sixfold across the displays this runs on. A
 * flat 32,000,000 (~128MB of RGBA) was measured against a ~8M device px screen —
 * a 4K panel at dpr 1, or a Retina laptop, which come to much the same thing. A
 * 5K Studio Display is 14.7M device px and a 6K XDR is 20.4M, and at {@link TILE}
 * a screenful on those is 50M px on its own.
 *
 * Under that figure the cache does not simply hold less: `evict` starts dropping
 * tiles belonging to the screen being painted, each of which costs a whole
 * content-stream pass to draw again, so the picture never settles. The budget has
 * to be a function of the viewport for the same reason the tile grid is.
 *
 * A partial tile costs a whole one, so the grid can overhang the viewport by a
 * full tile on each axis and the worst case is the aligned case plus a row and a
 * column — on a 3840x2160 screen at a 2048 tile that is nine tiles rather than
 * four, 37.7M px against 16.8M, swinging with nothing but scroll position. The
 * 1.6 covers the coarser level held underneath during a zoom (a half-octave down
 * is half the pixels) and the whole-page base level, which is one tile at most.
 *
 * The cap was there to stop a large display asking WebKit for more than it will
 * hand back — it answers an allocation it cannot satisfy with a silently blank
 * canvas, which is unrecoverable rather than merely slow. That wall has now been
 * looked for on WKWebView and not found. On an M2 Pro MacBook Pro, 16GB, macOS
 * 26.5.1, driving a 3840x2160 display at dpr 1 in a 1480x908 window, the sample CAD sheet
 * was panned at 16x until the cache held 233M px — 57 tiles, 933MB of RGBA — and
 * every tile read back opaque with its ink, no blank canvas among them and none
 * on the composited page. A bare probe holding 2048px canvases, filling each and
 * reading it back, reached 604M px (2.4GB) still handing back every one, and was
 * stopped there rather than by any failure. WebKit gives up at least 7x what the
 * old 80M cap allowed.
 *
 * So the cap no longer holds WebKit off; it only keeps one absurd viewport from
 * taking the machine's memory with it. 160M px is 640MB of RGBA — above the 134M
 * an 8K screenful would model, so no display that exists is clipped by it, and
 * well under the least figure anything was seen to survive.
 */
export const CACHE_MIN_PX = 32_000_000;
export const CACHE_CAP_PX = 240_000_000;

/**
 * The most the live view is allowed to need, so that {@link cacheMaxPx} can
 * always be raised to hold it: the ceiling has to sit a factor of 1.6 above the
 * live set (see below), and it can never exceed {@link CACHE_CAP_PX}.
 * {@link fitLevel} gives up a half-octave rather than ask for more than this.
 */
export const LIVE_SET_CAP_PX = Math.round(CACHE_CAP_PX / 1.6);

/**
 * What each visible page's current view needs, keyed `docId|page`, refreshed on
 * every {@link requestTiles}. Entries are dropped once stale so a page scrolled
 * out of view stops holding the ceiling up.
 */
const liveSets = new Map<string, { px: number; at: number }>();
const LIVE_SET_TTL_MS = 1500;

/** Live pixels across the visible pages, optionally excluding one of them. */
function liveSetPx(except?: string): number {
  const now = performance.now();
  let total = 0;
  for (const [k, v] of liveSets) {
    if (now - v.at > LIVE_SET_TTL_MS) liveSets.delete(k);
    else if (k !== except) total += v.px;
  }
  return total;
}

export function cacheMaxPx(): number {
  const dpr = window.devicePixelRatio || 1;
  const cols = Math.ceil((window.innerWidth * dpr) / TILE) + 1;
  const rows = Math.ceil((window.innerHeight * dpr) / TILE) + 1;
  const screenful = cols * rows * TILE * TILE;
  // The screenful above is a *display*-resolution model, and the tiles being
  // drawn are not at display resolution: `renderScale` ("Render quality") lifts
  // the level by two half-octaves at Ultra, so the tiles covering the view hold
  // four times the view's own pixels, and the ceil in `levelForScale` can add
  // another half-octave. Sized on the display alone, the ceiling lands *below*
  // the live set at Ultra, and that is the one unrecoverable case: `evict`
  // drains to 80% of the ceiling by dropping the least-recently-drawn tiles,
  // which during a fill are the ones already landed for the screen being
  // painted. They are re-requested, dropped again, and the page strobes between
  // the fine level and whatever coarse fallback survives instead of settling.
  //
  // So the ceiling is the larger of the two, and the 1.6 that covered the
  // grid-overhang and the coarser fallback level now has to clear the 0.8 drain
  // as well — which it does, with 1.28x of the live set left standing.
  const need = Math.round(Math.max(screenful, liveSetPx()) * 1.6);
  return Math.max(CACHE_MIN_PX, Math.min(CACHE_CAP_PX, need));
}

interface Tile {
  /** A pdf.js render, or a PDFium one (see `nativeRender.ts`). */
  canvas: HTMLCanvasElement | ImageBitmap;
  px: number;
  /** Monotonic stamp for LRU. */
  used: number;
  /**
   * Carried over from the document this one replaced, on a page whose content
   * then changed: drawn as a stand-in, but treated as missing — re-requested,
   * and never counted as covering — until a fresh render replaces it.
   */
  stale?: boolean;
  /** True when Rust PDFium already baked CPU unsharp-masking into this tile's pixels. */
  bakedSharp?: boolean;
}

/** A tile that is in the cache and current. */
const fresh = (t: Tile | undefined): t is Tile => !!t && !t.stale && !!t.canvas.width;

/** "docId|page|level" -> "tx|ty" -> tile. Indexed by level so compositing never scans the whole cache. */
const levels = new Map<string, Map<string, Tile>>();

/**
 * Viewport-tight exact slices for PDFium (`native === true`).
 *
 * Instead of snapping a settled viewport to the global 2048px tile grid (which
 * commonly over-renders 3x–8x pixels across tile boundaries), each settled view
 * is rendered at exact 1:1 device pixels in a minimal balanced partition
 * (`ceil(w/TILE) × ceil(h/TILE)` sub-tiles, each at most `TILE×TILE`).
 */
interface ExactSubTile {
  x: number;
  y: number;
  w: number;
  h: number;
  tile?: Tile;
}
interface ExactSlice {
  id: string;
  level: number;
  scale: number;
  x: number;
  y: number;
  w: number;
  h: number;
  subs: ExactSubTile[];
  used: number;
}
const MAX_EXACT_SLICES_PER_PAGE = 4;
const exactSlices = new Map<string, ExactSlice[]>();

/**
 * Partition a tight device-pixel rect into balanced sub-tiles of at most `TILE`
 * per side. When `parallel` is true (native multi-process PDFium pool), large
 * single-tile or 2-tile views are split into 2 or 4 parallel strips so multiple
 * PDFium cores rasterise the visible page simultaneously (~1.7×–2.5× faster on
 * dense CAD sheets with zero seams).
 */
export function partitionExactRect(r: DevRect, parallel = false): { x: number; y: number; w: number; h: number }[] {
  const w = Math.max(1, Math.round(r.w));
  const h = Math.max(1, Math.round(r.h));
  const x0 = Math.round(r.x);
  const y0 = Math.round(r.y);
  let cols = Math.max(1, Math.ceil(w / TILE));
  let rows = Math.max(1, Math.ceil(h / TILE));
  if (parallel) {
    const px = w * h;
    if (cols * rows === 1 && px >= 1_200_000) {
      if (w >= h) cols = 2;
      else rows = 2;
    } else if (cols * rows === 2 && px >= 3_800_000) {
      cols = 2;
      rows = 2;
    }
  }
  const cw = Math.ceil(w / cols);
  const ch = Math.ceil(h / rows);
  const out: { x: number; y: number; w: number; h: number }[] = [];
  for (let ry = 0; ry < rows; ry++) {
    const sy = y0 + ry * ch;
    const sh = Math.min(ch, y0 + h - sy);
    if (sh <= 0) continue;
    for (let rx = 0; rx < cols; rx++) {
      const sx = x0 + rx * cw;
      const sw = Math.min(cw, x0 + w - sx);
      if (sw > 0) out.push({ x: sx, y: sy, w: sw, h: sh });
    }
  }
  return out;
}

function releaseSlice(s: ExactSlice): void {
  for (const sub of s.subs) {
    if (sub.tile) {
      cachedPx -= sub.tile.px;
      release(sub.tile.canvas);
      sub.tile = undefined;
    }
  }
}

function sliceCovers(s: ExactSlice, r: DevRect, freshOnly = true): boolean {
  if (s.x > r.x || s.y > r.y || s.x + s.w < r.x + r.w || s.y + s.h < r.y + r.h) return false;
  for (const sub of s.subs) {
    if (sub.x + sub.w <= r.x || sub.y + sub.h <= r.y || sub.x >= r.x + r.w || sub.y >= r.y + r.h) continue;
    const t = sub.tile;
    if (!t || !t.canvas.width || (freshOnly && t.stale)) return false;
  }
  return true;
}

let cachedPx = 0;
let clock = 0;

/** Free a tile's pixels now rather than waiting for GC. A released tile reads as width 0. */
function release(img: HTMLCanvasElement | ImageBitmap): void {
  notifyGlTileReleased(img);
  if (img instanceof HTMLCanvasElement) {
    img.width = 0;
    img.height = 0;
  } else img.close();
}

const levelKey = (docId: string, page: number, level: number) => `${docId}|${page}|${level}`;

const listeners = new Set<() => void>();
/** Notified whenever a tile lands, so the view can repaint. */
export function onTilesChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
const notify = () => listeners.forEach((l) => l());

const idleListeners = new Set<() => void>();
/** Notified the instant all foreground (non-prefetch) tiles finish rendering. */
export function onForegroundIdle(cb: () => void): () => void {
  idleListeners.add(cb);
  return () => idleListeners.delete(cb);
}
export function isForegroundBusy(): boolean {
  return fgActive > 0 || queue.some((r) => !r.prefetch);
}

function put(
  docId: string,
  page: number,
  level: number,
  tx: number,
  ty: number,
  canvas: HTMLCanvasElement | ImageBitmap,
  bakedSharp = false,
): void {
  const lk = levelKey(docId, page, level);
  let m = levels.get(lk);
  if (!m) levels.set(lk, (m = new Map()));
  const px = canvas.width * canvas.height;
  const prev = m.get(`${tx}|${ty}`);
  if (prev) {
    cachedPx -= prev.px;
    release(prev.canvas);
  }
  m.set(`${tx}|${ty}`, { canvas, px, used: ++clock, bakedSharp });
  cachedPx += px;
  evict();
}

/** Drop least-recently-used tiles until back under the ceiling. */
function evict(): void {
  // read once: the ceiling depends on the window, which a resize or a drag onto
  // another display can change between calls
  const max = cacheMaxPx();
  if (cachedPx <= max) return;
  type EvictItem =
    | { kind: "grid"; lk: string; tk: string; t: Tile; used: number }
    | { kind: "slice"; pk: string; slice: ExactSlice; used: number };
  const all: EvictItem[] = [];
  for (const [lk, m] of levels) for (const [tk, t] of m) all.push({ kind: "grid", lk, tk, t, used: t.used });
  for (const [pk, list] of exactSlices) for (const slice of list) all.push({ kind: "slice", pk, slice, used: slice.used });
  all.sort((a, b) => a.used - b.used);
  for (const e of all) {
    if (cachedPx <= max * 0.8) break;
    if (e.kind === "grid") {
      const m = levels.get(e.lk);
      if (!m) continue;
      m.delete(e.tk);
      cachedPx -= e.t.px;
      release(e.t.canvas);
      if (!m.size) levels.delete(e.lk);
    } else {
      const list = exactSlices.get(e.pk);
      if (!list) continue;
      const idx = list.indexOf(e.slice);
      if (idx >= 0) list.splice(idx, 1);
      releaseSlice(e.slice);
      if (!list.length) exactSlices.delete(e.pk);
    }
  }
}

/**
 * Hand a document's tiles to the document that replaces it.
 *
 * A byte-level edit (Erase, Cut, Flatten, a content edit, colour processing)
 * reopens the file under a new id, and the pyramid used to go with the old one:
 * every page was drawn again from nothing, a blank page for half a second after
 * each edit. Only content-only rewrites may carry — the page geometry is the
 * same, so every tile is still in the right place. Pages in `changed` (all
 * pages when omitted) keep theirs as stale stand-ins, shown until fresh tiles
 * land; the others are simply still correct.
 */
export function carryTiles(fromDoc: string, toDoc: string, changed?: number[]): void {
  const changedSet = changed ? new Set(changed) : null;
  for (const lk of [...levels.keys()]) {
    if (!lk.startsWith(`${fromDoc}|`)) continue;
    const [, pageStr, level] = lk.split("|");
    const page = Number(pageStr);
    const m = levels.get(lk)!;
    levels.delete(lk);
    if (!changedSet || changedSet.has(page)) for (const t of m.values()) t.stale = true;
    levels.set(`${toDoc}|${page}|${level}`, m);
  }
  for (const [pk, lvs] of [...exactLevels.entries()]) {
    if (!pk.startsWith(`${fromDoc}|`)) continue;
    const page = pk.slice(fromDoc.length + 1);
    exactLevels.delete(pk);
    exactLevels.set(`${toDoc}|${page}`, lvs);
  }
  for (const [pk, list] of [...exactSlices.entries()]) {
    if (!pk.startsWith(`${fromDoc}|`)) continue;
    const page = Number(pk.slice(fromDoc.length + 1));
    exactSlices.delete(pk);
    if (!changedSet || changedSet.has(page)) {
      for (const s of list) for (const sub of s.subs) if (sub.tile) sub.tile.stale = true;
    }
    exactSlices.set(`${toDoc}|${page}`, list);
  }
  for (const k of [...liveSets.keys()]) if (k.startsWith(`${fromDoc}|`)) liveSets.delete(k);
  queue = queue.filter((r) => r.docId !== fromDoc);
  bumpGen(fromDoc);
}

/**
 * Whether Rust PDFium should bake CPU unsharp-masking into rendered tiles.
 * When WebGL2 GPU compositing is active, sharpening runs in a <0.2 ms GPU
 * fragment shader over the stitched framebuffer, so this stays `false` (zero
 * CPU sharpen pass, zero 2px tile margin in PDFium).
 */
let sharpenTiles = resolveRenderBackend(DEFAULT_PREFERENCES.renderBackend) !== "gpu" && DEFAULT_PREFERENCES.sharpen;

/**
 * Follow a change to CPU tile sharpening (either toggling "Sharpen page" in CPU
 * mode, or switching between GPU and CPU rendering while "Sharpen page" is on).
 * Every tile becomes a stale stand-in rather than going blank while fresh tiles
 * render the new way.
 */
export function setTileSharpening(on: boolean): void {
  if (on === sharpenTiles) return;
  sharpenTiles = on;
  for (const m of levels.values()) for (const t of m.values()) t.stale = true;
  for (const list of exactSlices.values()) for (const s of list) for (const sub of s.subs) if (sub.tile) sub.tile.stale = true;
  queue = [];
  notify();
}

/**
 * Mark tiles on `pages` (or all pages of `docId` when omitted) as stale
 * stand-ins rather than dropping them. Used when background hydration strips
 * adopted annotations in-place: the page stays visible with zero blank flash
 * while PDFium renders the clean annotation-free replacement pixels.
 */
export function markPagesStale(docId: string, pages?: number[]): void {
  const pageSet = pages && pages.length > 0 ? new Set(pages) : null;
  for (const [lk, m] of levels) {
    if (!lk.startsWith(`${docId}|`)) continue;
    const page = Number(lk.split("|")[1]);
    if (pageSet && !pageSet.has(page)) continue;
    for (const t of m.values()) t.stale = true;
  }
  for (const [pk, list] of exactSlices) {
    if (!pk.startsWith(`${docId}|`)) continue;
    const page = Number(pk.slice(docId.length + 1));
    if (pageSet && !pageSet.has(page)) continue;
    for (const s of list) for (const sub of s.subs) if (sub.tile) sub.tile.stale = true;
  }
  queue = queue.filter((r) => !(r.docId === docId && (!pageSet || pageSet.has(r.page))));
  if (pageSet) {
    for (const p of pageSet) {
      bumpGen(docId, p);
      nativeCancelPage(docId, p, nextNativeGen(docId, p));
      invalidateThumbPage(docId, p);
    }
  } else {
    bumpGen(docId);
    invalidateThumbDoc(docId);
  }
  notify();
}

/** Forget a page's tiles — its content changed (layer toggle, edit). */
export function invalidatePage(docId: string, page: number): void {
  for (const lk of [...levels.keys()]) {
    if (!lk.startsWith(`${docId}|${page}|`)) continue;
    const m = levels.get(lk)!;
    for (const t of m.values()) {
      cachedPx -= t.px;
      release(t.canvas);
    }
    levels.delete(lk);
  }
  const pk = `${docId}|${page}`;
  const sl = exactSlices.get(pk);
  if (sl) {
    for (const s of sl) releaseSlice(s);
    exactSlices.delete(pk);
  }
  liveSets.delete(pk);
  exactLevels.delete(pk);
  queue = queue.filter((r) => !(r.docId === docId && r.page === page));
  bumpGen(docId, page);
  nativeCancelPage(docId, page, nextNativeGen(docId, page));
  invalidateThumbPage(docId, page);
}

/** Drop pending requests and live-set claim for a page that scrolled off screen. */
export function cancelPageRequests(docId: string, page: number): void {
  queue = queue.filter((r) => !(r.docId === docId && r.page === page));
  liveSets.delete(`${docId}|${page}`);
  nativeCancelPage(docId, page, nextNativeGen(docId, page));
}

/** Forget a whole document — it was closed, or rebuilt under a new id. */
export function invalidateDoc(docId: string): void {
  for (const lk of [...levels.keys()]) {
    if (!lk.startsWith(`${docId}|`)) continue;
    const m = levels.get(lk)!;
    for (const t of m.values()) {
      cachedPx -= t.px;
      release(t.canvas);
    }
    levels.delete(lk);
  }
  for (const [pk, sl] of [...exactSlices.entries()]) {
    if (!pk.startsWith(`${docId}|`)) continue;
    for (const s of sl) releaseSlice(s);
    exactSlices.delete(pk);
  }
  for (const k of [...liveSets.keys()]) if (k.startsWith(`${docId}|`)) liveSets.delete(k);
  for (const k of [...exactLevels.keys()]) if (k.startsWith(`${docId}|`)) exactLevels.delete(k);
  for (const k of [...nativeGens.keys()]) if (k.startsWith(`${docId}|`)) nativeGens.delete(k);
  waitingExact.delete(docId);
  queue = queue.filter((r) => r.docId !== docId);
  bumpGen(docId);
  invalidateThumbDoc(docId);
}

// ---------------------------------------------------------------- rendering

interface Req {
  docId: string;
  page: number;
  level: number;
  /** Whether it is to be sharpened: a tile rendered under the other setting is not kept. */
  sharp: boolean;
  /** Per-(docId, page) native cancellation generation (`0` = uncancellable base tile). */
  nativeGen: number;
  /** Grid tile indices when `slice` is unset. */
  tx: number;
  ty: number;
  /** Exact pixel origin in page device space (defaults to `tx * TILE`, `ty * TILE`). */
  pxX: number;
  pxY: number;
  w: number;
  h: number;
  /** When set, stores into a viewport-tight exact slice sub-tile instead of the grid. */
  slice?: { ref: ExactSlice; subIdx: number };
  getPage: () => Promise<PDFPageProxy>;
  /** Lower is sooner. Distance from the centre of what is being looked at. */
  cost: number;
  /** Low-priority background prefetch for adjacent pages (yields to foreground tiles). */
  prefetch?: boolean;
}

/** Monotonic cancellation tokens per `(docId, page)` sent to `render.rs`. */
const nativeGens = new Map<string, number>();
function nextNativeGen(docId: string, page: number): number {
  const k = `${docId}|${page}`;
  const g = (nativeGens.get(k) ?? 0) + 1;
  nativeGens.set(k, g);
  return g;
}

/**
 * Pending work. Replaced wholesale on each request, never appended to: during a
 * fast zoom the levels passed through are obsolete before they could be drawn,
 * and rendering them would put the level actually being looked at behind a
 * queue of pictures nobody will ever see.
 */
let queue: Req[] = [];
let active = 0;
let fgActive = 0;
setThumbPrewarmYieldCheck(() => active > 0 || queue.some((r) => !r.prefetch));
/**
 * Requests in flight at once. Rust runs a multi-process PDFium worker pool
 * alongside the primary PDFium thread (2–4 parallel engines), so 4 keeps every
 * engine fed during 4K exact-slice and multi-page bursts while `jsActive` still
 * holds the pdf.js fallback to one at a time.
 */
const MAX_CONCURRENT = 4;
let jsActive = 0;
const inFlight = new Map<string, RenderHandle | null>();

/** Set while the queue is waiting to learn which renderer a document gets. */
let awaitingRenderer = false;

function pump(): void {
  while (active < MAX_CONCURRENT && queue.length && !awaitingRenderer) {
    const r = queue[0];
    const lk = levelKey(r.docId, r.page, r.level);
    const tk = `${r.tx}|${r.ty}`;
    const id = r.slice ? `slice|${r.docId}|${r.page}|${r.slice.ref.id}|${r.slice.subIdx}` : `${lk}|${tk}`;
    const alreadyHave = r.slice ? fresh(r.slice.ref.subs[r.slice.subIdx]?.tile) : fresh(levels.get(lk)?.get(tk));
    if (alreadyHave || inFlight.has(id)) {
      queue.shift();
      continue;
    }
    const native = nativeFor(r.docId);
    if (native instanceof Promise) {
      // PDFium is still parsing this document: wait for it rather than draw
      // the first screen with pdf.js and then again with PDFium
      awaitingRenderer = true;
      void native.finally(() => {
        awaitingRenderer = false;
        pump();
      });
      return;
    }
    // pdf.js renders on this thread: one at a time, and the one in flight
    // calls pump() again when it finishes
    if (!native && jsActive > 0) return;
    // Background adjacent-page prefetches yield one concurrency slot to foreground
    // renders and never boot pdf.js.
    if (r.prefetch && (!native || active >= Math.max(1, MAX_CONCURRENT - 1))) return;
    queue.shift();
    active++;
    if (!r.prefetch) fgActive++;
    inFlight.set(id, null);
    if (!native) jsActive++;
    void (async () => {
      const t0 = performance.now();
      let js = !native;
      let cancelled = false;
      try {
        const ls = r.slice ? r.slice.ref.scale : levelScale(r.level);
        let frame: HTMLCanvasElement | ImageBitmap | null = null;
        if (native) {
          try {
            frame = await renderTileNative(
              r.docId,
              r.page,
              ls,
              r.pxX,
              r.pxY,
              r.w,
              r.h,
              r.sharp,
              r.nativeGen,
              r.cost,
            );
          } catch (e) {
            if (isNativeCancelled(e)) {
              cancelled = true;
            } else {
              // one failed tile falls back to pdf.js rather than leaving a hole
              console.warn("PDFium tile failed, using pdf.js", e);
              js = true;
              jsActive++;
            }
          }
        }
        if (!frame && !cancelled) {
          const page = await r.getPage();
          const handle = renderPageFrame(page, {
            scale: ls,
            // the level already carries the device resolution
            quality: 1 / (window.devicePixelRatio || 1),
            clip: { x: r.pxX, y: r.pxY, w: r.w, h: r.h },
          });
          inFlight.set(id, handle);
          frame = await handle.done;
        }
        if (frame && !queueDropped(r) && r.sharp === sharpenTiles) {
          const bakedSharp = !js && r.sharp;
          if (r.slice) {
            const pk = `${r.docId}|${r.page}`;
            const activeList = exactSlices.get(pk);
            if (activeList && activeList.includes(r.slice.ref)) {
              const sub = r.slice.ref.subs[r.slice.subIdx];
              const px = frame.width * frame.height;
              if (sub.tile) {
                cachedPx -= sub.tile.px;
                release(sub.tile.canvas);
              }
              sub.tile = { canvas: frame, px, used: ++clock, bakedSharp };
              r.slice.ref.used = clock;
              cachedPx += px;
              evict();
            } else {
              release(frame);
            }
          } else {
            put(r.docId, r.page, r.level, r.tx, r.ty, frame, bakedSharp);
          }
          timings.push({ ms: Math.round(performance.now() - t0), level: r.level, at: Math.round(performance.now()), native: !js });
          if (timings.length > 60) timings.shift();
          notify();
        } else if (frame) {
          release(frame);
          // the view may be waiting on this tile; let it look again and re-ask
          notify();
        }
      } catch (e) {
        console.error("tile render failed", e);
      } finally {
        if (js) jsActive--;
        if (!r.prefetch) fgActive = Math.max(0, fgActive - 1);
        inFlight.delete(id);
        active--;
        pump();
        if (!r.prefetch && fgActive === 0 && !queue.some((q) => !q.prefetch)) {
          idleListeners.forEach((cb) => cb());
        }
      }
    })();
  }
}

/**
 * Documents invalidated since a request was made — a tile that lands after its
 * document was closed or its page changed must not be cached under that key.
 */
const generation = new Map<string, number>();
const genKey = (docId: string, page: number) => `${docId}|${page}`;
const reqGen = new WeakMap<Req, number>();
function bumpGen(docId: string, page?: number): void {
  if (page === undefined) {
    for (const k of [...generation.keys()]) if (k.startsWith(`${docId}|`)) generation.set(k, (generation.get(k) ?? 0) + 1);
    generation.set(`${docId}|*`, (generation.get(`${docId}|*`) ?? 0) + 1);
  } else generation.set(genKey(docId, page), (generation.get(genKey(docId, page)) ?? 0) + 1);
}
const genOf = (docId: string, page: number) => (generation.get(genKey(docId, page)) ?? 0) + (generation.get(`${docId}|*`) ?? 0);
function queueDropped(r: Req): boolean {
  return (reqGen.get(r) ?? 0) !== genOf(r.docId, r.page);
}

/**
 * The inclusive tile index range covering `area` at `level`.
 *
 * Shared by the request side and the drawing side on purpose: if the two
 * disagreed about which tiles an area needs, "have we got them all" could answer
 * yes about tiles nobody ever asked for.
 */
function tileRange(ptW: number, ptH: number, level: number, area: Area): { x0: number; y0: number; x1: number; y1: number } {
  const ls = levelScale(level);
  const pxW = Math.ceil(ptW * ls);
  const pxH = Math.ceil(ptH * ls);
  return {
    x0: Math.max(0, Math.floor((area.x * ls) / TILE)),
    y0: Math.max(0, Math.floor((area.y * ls) / TILE)),
    x1: Math.min(Math.ceil(pxW / TILE) - 1, Math.floor(((area.x + area.w) * ls) / TILE)),
    y1: Math.min(Math.ceil(pxH / TILE) - 1, Math.floor(((area.y + area.h) * ls) / TILE)),
  };
}

/** Actual pixels the tiles covering `area` at `level` occupy (clipped at the page edges). */
function workingSetPx(ptW: number, ptH: number, level: number, area: Area): number {
  const ls = levelScale(level);
  const pxW = Math.ceil(ptW * ls);
  const pxH = Math.ceil(ptH * ls);
  const r = tileRange(ptW, ptH, level, area);
  let total = 0;
  for (let ty = r.y0; ty <= r.y1; ty++) {
    const h = Math.min(TILE, pxH - ty * TILE);
    if (h <= 0) continue;
    for (let tx = r.x0; tx <= r.x1; tx++) {
      const w = Math.min(TILE, pxW - tx * TILE);
      if (w > 0) total += w * h;
    }
  }
  return total;
}

/** Pixel budget available to one visible page after accounting for the other visible pages. */
function pageBudget(docId: string, page: number): number {
  return Math.max(TILE * TILE, LIVE_SET_CAP_PX - liveSetPx(`${docId}|${page}`));
}

/**
 * The finest level at or below `level` whose working set the cache can hold.
 *
 * Asking for a level that does not fit does not buy a sharper picture, it buys a
 * flashing one — see the thrash described in {@link cacheMaxPx}. Stepping down a
 * half-octave is a visible but *stable* loss, and stability is the thing worth
 * having: a strobing page is unusable in a way a slightly softer one is not.
 *
 * Budgeted against what the other visible pages already claim, so a continuous
 * scroll showing three pages does not have each of them independently decide it
 * may have the whole cache.
 *
 * This only bites on a large window at a high render quality — Ultra on a 4K
 * panel is the case it exists for. At Standard it never fires.
 */
export function fitLevel(docId: string, page: number, ptW: number, ptH: number, level: number, area: Area): number {
  const budget = pageBudget(docId, page);
  const base = baseLevel(ptW, ptH);
  let lv = level;
  while (lv > base && workingSetPx(ptW, ptH, lv, area) > budget) lv--;
  return lv;
}

/** Whether every tile `area` needs at `level` is already cached. */
function covers(docId: string, page: number, ptW: number, ptH: number, level: number, area: Area): boolean {
  const m = levels.get(levelKey(docId, page, level));
  if (!m) return false;
  const r = tileRange(ptW, ptH, level, area);
  for (let ty = r.y0; ty <= r.y1; ty++) {
    for (let tx = r.x0; tx <= r.x1; tx++) {
      if (!fresh(m.get(`${tx}|${ty}`))) return false;
    }
  }
  return true;
}

export interface TileRequest {
  docId: string;
  page: number;
  ptW: number;
  ptH: number;
  /** Visible slice of the page, in page points. */
  rect: Area;
  level: number;
  /**
   * Also render this {@link exactLevel}, after everything else. Only passed once
   * the view has held still, and only taken up for a document PDFium is drawing:
   * pdf.js would do the work on the main thread, which is the wrong trade here.
   */
  exact?: number;
  /**
   * Optional viewport-tight exact device-pixel rect at `exactScale` (avoiding
   * 3x–8x overdraw from global 2048px tile-grid overhang).
   */
  exactRect?: DevRect;
  /** Exact visible rect (no padding) in device px, used to check whether a cached slice already covers the view. */
  exactSeen?: DevRect;
  getPage: () => Promise<PDFPageProxy>;
}

/** Recent exact levels kept per page so zooming back and forth hits the cache. */
const MAX_EXACT_PER_PAGE = 4;
const exactLevels = new Map<string, number[]>();
/** Documents waiting for PDFium to finish opening so an exact level can be requested. */
const waitingExact = new Set<string>();

/** Free one level's tiles. */
function dropLevel(lk: string): void {
  const m = levels.get(lk);
  if (!m) return;
  for (const t of m.values()) {
    cachedPx -= t.px;
    release(t.canvas);
  }
  levels.delete(lk);
}

/**
 * Ask for the tiles needed to draw `rect` at `level` (or directly at `exact`
 * once settled on PDFium), plus the single base-level tile that guarantees
 * there is always *something* to fall back to.
 */
export function requestTiles(req: TileRequest): void {
  const { docId, page, ptW, ptH, rect, level, getPage } = req;
  const next: Req[] = [];
  const native = nativeFor(docId);
  const exact = req.exact !== undefined && native === true ? req.exact : undefined;
  if (req.exact !== undefined && native instanceof Promise && !waitingExact.has(docId)) {
    waitingExact.add(docId);
    void native.finally(() => {
      waitingExact.delete(docId);
      if (nativeFor(docId) === true) notify();
    });
  }

  // Keep a small ring of recent exact levels per page rather than dropping the
  // previous one before the new one has landed — that way the last settled
  // zoom stays available as a crisp fallback while zooming in/out or retracing.
  if (exact !== undefined) {
    const pk = `${docId}|${page}`;
    const list = exactLevels.get(pk) ?? [];
    const idx = list.indexOf(exact);
    if (idx >= 0) list.splice(idx, 1);
    list.push(exact);
    while (list.length > MAX_EXACT_PER_PAGE) {
      const oldest = list.shift()!;
      dropLevel(levelKey(docId, page, oldest));
    }
    exactLevels.set(pk, list);
  }

  // When PDFium is active and `exact` is requested, render `exact` directly
  // instead of first burning 2x the pixels on the oversized quantised `level`
  // only to paint over every pixel of it moments later.
  const directExact = exact !== undefined;
  const tightRect = directExact ? req.exactRect : undefined;
  const livePx = tightRect
    ? tightRect.w * tightRect.h
    : directExact
      ? workingSetPx(ptW, ptH, exact, rect)
      : workingSetPx(ptW, ptH, level, rect);
  liveSets.set(`${docId}|${page}`, { px: livePx, at: performance.now() });

  // Bump the page's native generation so any stale queued tiles from an older
  // zoom are dropped in Rust before PDFium starts them. Base tiles use gen=0
  // because the single whole-page fallback is valid at every zoom.
  const nGen = nextNativeGen(docId, page);

  const want = (lv: number, area: Area, bias: number, tileGen: number) => {
    const ls = levelScale(lv);
    const pxW = Math.ceil(ptW * ls);
    const pxH = Math.ceil(ptH * ls);
    const { x0, y0, x1, y1 } = tileRange(ptW, ptH, lv, area);
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const lk = levelKey(docId, page, lv);
    const have = levels.get(lk);
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        if (fresh(have?.get(`${tx}|${ty}`))) continue;
        const r: Req = {
          docId,
          page,
          level: lv,
          tx,
          ty,
          pxX: tx * TILE,
          pxY: ty * TILE,
          w: Math.min(TILE, pxW - tx * TILE),
          h: Math.min(TILE, pxH - ty * TILE),
          sharp: sharpenTiles,
          nativeGen: tileGen,
          getPage,
          cost: bias + Math.hypot(tx - cx, ty - cy),
        };
        reqGen.set(r, genOf(docId, page));
        next.push(r);
      }
    }
  };

  // Sharp-first scheduling for native PDFium exact slices:
  // When the tight 1:1 viewport slice covers the entire page (fit-page / normal
  // viewing) or fits in <= 2 sub-tiles, render those exact pixels FIRST (cost 0)
  // so the VERY FIRST frame painted on screen is razor-sharp with zero blurry-
  // to-sharp flash — and skip the redundant whole-page base tile whenever the
  // exact slice already covers the full page (saving ~50% of first-paint work!).
  // On deep zooms (> 2 sub-tiles), keep the whole-page base tile first (cost 0)
  // so zooming across a huge sheet always has an immediate fallback pyramid.
  if (directExact && tightRect) {
    const pk = `${docId}|${page}`;
    const exactScale = levelScale(exact);
    const pageDevW = Math.max(1, Math.ceil(ptW * exactScale));
    const pageDevH = Math.max(1, Math.ceil(ptH * exactScale));
    const sliceCoversWholePage =
      tightRect.x <= 1 &&
      tightRect.y <= 1 &&
      tightRect.x + tightRect.w >= pageDevW - 1 &&
      tightRect.y + tightRect.h >= pageDevH - 1;
    const seenNeed = req.exactSeen ?? tightRect;
    let list = exactSlices.get(pk);
    if (!list) exactSlices.set(pk, (list = []));
    // Reuse an existing fresh slice at this exact scale if it already covers the visible rect.
    const existing = list.find((s) => Math.abs(s.scale - exactScale) < 1e-4 && sliceCovers(s, seenNeed, true));
    if (existing) {
      existing.used = ++clock;
    } else {
      const sliceId = `${exact.toFixed(6)}|${Math.round(tightRect.x)}|${Math.round(tightRect.y)}|${Math.round(tightRect.w)}|${Math.round(tightRect.h)}`;
      let slice = list.find((s) => s.id === sliceId);
      if (!slice) {
        const parts = partitionExactRect(tightRect, true);
        slice = {
          id: sliceId,
          level: exact,
          scale: exactScale,
          x: Math.round(tightRect.x),
          y: Math.round(tightRect.y),
          w: Math.round(tightRect.w),
          h: Math.round(tightRect.h),
          subs: parts.map((p) => ({ ...p })),
          used: ++clock,
        };
        list.push(slice);
        while (list.length > MAX_EXACT_SLICES_PER_PAGE) {
          const oldest = list.shift()!;
          releaseSlice(oldest);
        }
      } else {
        slice.used = ++clock;
      }
      const sharpFirst = sliceCoversWholePage || slice.subs.length <= 4;
      if (!sharpFirst) {
        // Deep zoom (> 2 sub-tiles): queue base fallback first so something paints quickly.
        want(baseLevel(ptW, ptH), { x: 0, y: 0, w: ptW, h: ptH }, 0, 0);
      }
      const cx = slice.x + slice.w / 2;
      const cy = slice.y + slice.h / 2;
      const sliceBias = sharpFirst ? 0 : 100;
      for (let i = 0; i < slice.subs.length; i++) {
        const sub = slice.subs[i];
        if (fresh(sub.tile)) continue;
        const r: Req = {
          docId,
          page,
          level: exact,
          tx: i,
          ty: 0,
          pxX: sub.x,
          pxY: sub.y,
          w: sub.w,
          h: sub.h,
          slice: { ref: slice, subIdx: i },
          sharp: sharpenTiles,
          nativeGen: nGen,
          getPage,
          cost: sliceBias + Math.hypot(sub.x + sub.w / 2 - cx, sub.y + sub.h / 2 - cy) / TILE,
        };
        reqGen.set(r, genOf(docId, page));
        next.push(r);
      }
      if (sharpFirst && !sliceCoversWholePage) {
        // Partial-page zoom: keep base fallback queued *behind* the sharp visible tiles
        // so zooming back out later never hits blank margins.
        want(baseLevel(ptW, ptH), { x: 0, y: 0, w: ptW, h: ptH }, 250, 0);
      }
    }
  } else if (directExact) {
    want(baseLevel(ptW, ptH), { x: 0, y: 0, w: ptW, h: ptH }, 0, 0);
    want(exact, rect, 100, nGen);
  } else {
    want(baseLevel(ptW, ptH), { x: 0, y: 0, w: ptW, h: ptH }, 0, 0);
    want(level, rect, 100, nGen);
  }

  if (next.length === 0) {
    // Nothing new needed — still cancel any obsolete pending native tiles for this page.
    nativeCancelPage(docId, page, nGen);
  }

  // Replace only this page's pending work: wiping the whole queue dropped
  // queued exact/fine tiles for sibling pages in Continuous, Facing and Split views.
  queue = queue
    .filter((r) => !(r.docId === docId && r.page === page))
    .concat(next)
    .sort((a, b) => a.cost - b.cost);
  pump();
}

export interface PrefetchPageTarget {
  page: number;
  ptW: number;
  ptH: number;
  /** Target CSS zoom scale (CSS px per PDF pt) for this page. */
  scale: number;
  /** Viewport width/height in CSS px so tall/zoomed pages prefetch their top visible slice. */
  viewportW?: number;
  viewportH?: number;
}

/**
 * Low-priority background prefetch for adjacent pages (`currentPage + 1, -1, +2`)
 * on off-thread PDFium. Pre-warms the **exact 1:1 device-pixel slice** so flipping
 * or scrolling to the next page is a 0 ms synchronous cache hit at native sharpness
 * (zero blurry-to-sharp pop, zero blank flash).
 */
export function prefetchPages(docId: string, targets: PrefetchPageTarget[]): void {
  if (nativeFor(docId) !== true) return;
  // Drop stale queued prefetches for this doc so fast page-flipping never piles up.
  queue = queue.filter((r) => !(r.docId === docId && r.prefetch));
  if (targets.length === 0) return;

  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const maxTilePx = cacheMaxPx() * 0.16;
  const next: Req[] = [];
  const dummyGetPage = () => Promise.reject(new Error("prefetch is native-only"));

  for (let ti = 0; ti < targets.length; ti++) {
    const { page, ptW, ptH, scale, viewportW, viewportH } = targets[ti];
    if (ptW <= 0 || ptH <= 0 || !Number.isFinite(scale) || scale <= 0) continue;
    const baseBias = 400 + ti * 40;
    const exactScale = scale * dpr;
    const exactLv = 2 * Math.log2(Math.max(1e-6, exactScale));
    const pageDevW = Math.max(1, Math.ceil(ptW * exactScale));
    const pageDevH = Math.max(1, Math.ceil(ptH * exactScale));

    // Decide the exact 1:1 slice to pre-warm: whole page when it fits in <= 2 tiles
    // (fit-page / normal view), otherwise the top viewport slice (where goToPage lands).
    const padDev = Math.round(64 * dpr);
    let targetRect: DevRect = { x: 0, y: 0, w: pageDevW, h: pageDevH };
    let coversWhole = true;
    const fullTiles = Math.ceil(pageDevW / TILE) * Math.ceil(pageDevH / TILE);
    if (fullTiles > 2 || pageDevW * pageDevH > maxTilePx) {
      if (viewportW && viewportH && viewportW > 0 && viewportH > 0) {
        const vw = Math.min(pageDevW, Math.ceil(viewportW * dpr) + padDev * 2);
        const vh = Math.min(pageDevH, Math.ceil(viewportH * dpr) + padDev * 2);
        targetRect = { x: 0, y: 0, w: Math.max(1, vw), h: Math.max(1, vh) };
        coversWhole = targetRect.w >= pageDevW - 1 && targetRect.h >= pageDevH - 1;
      } else {
        targetRect = { x: 0, y: 0, w: 0, h: 0 };
        coversWhole = false;
      }
    }

    let enqueuedExact = false;
    if (targetRect.w > 0 && targetRect.h > 0) {
      const parts = partitionExactRect(targetRect);
      if (parts.length <= 2 && targetRect.w * targetRect.h <= maxTilePx) {
        const pk = `${docId}|${page}`;
        let list = exactSlices.get(pk);
        if (!list) exactSlices.set(pk, (list = []));
        const existing = list.find((s) => Math.abs(s.scale - exactScale) < 1e-4 && sliceCovers(s, targetRect, true));
        if (existing) {
          existing.used = ++clock;
          enqueuedExact = true;
        } else {
          const sliceId = `${exactLv.toFixed(6)}|${targetRect.x}|${targetRect.y}|${targetRect.w}|${targetRect.h}`;
          let slice = list.find((s) => s.id === sliceId);
          if (!slice) {
            slice = {
              id: sliceId,
              level: exactLv,
              scale: exactScale,
              x: targetRect.x,
              y: targetRect.y,
              w: targetRect.w,
              h: targetRect.h,
              subs: parts.map((p) => ({ ...p })),
              used: ++clock,
            };
            list.push(slice);
            while (list.length > MAX_EXACT_SLICES_PER_PAGE) {
              const oldest = list.shift()!;
              releaseSlice(oldest);
            }
          } else {
            slice.used = ++clock;
          }
          const nGen = nextNativeGen(docId, page);
          for (let i = 0; i < slice.subs.length; i++) {
            const sub = slice.subs[i];
            if (fresh(sub.tile)) continue;
            const r: Req = {
              docId,
              page,
              level: exactLv,
              tx: i,
              ty: 0,
              pxX: sub.x,
              pxY: sub.y,
              w: sub.w,
              h: sub.h,
              slice: { ref: slice, subIdx: i },
              sharp: sharpenTiles,
              nativeGen: nGen,
              getPage: dummyGetPage,
              cost: baseBias + i,
              prefetch: true,
            };
            reqGen.set(r, genOf(docId, page));
            next.push(r);
          }
          enqueuedExact = true;
        }
      }
    }

    // If zoomed in past a whole-page exact slice (or exact slice didn't fit),
    // also warm the single whole-page base tile so panning/zooming never flashes white.
    if (!coversWhole || !enqueuedExact) {
      const baseLv = baseLevel(ptW, ptH);
      const ls = levelScale(baseLv);
      const pxW = Math.ceil(ptW * ls);
      const pxH = Math.ceil(ptH * ls);
      const cols = Math.ceil(pxW / TILE);
      const rows = Math.ceil(pxH / TILE);
      if (cols * rows <= 2 && pxW * pxH <= maxTilePx) {
        const lk = levelKey(docId, page, baseLv);
        const have = levels.get(lk);
        for (let ty = 0; ty < rows; ty++) {
          for (let tx = 0; tx < cols; tx++) {
            if (fresh(have?.get(`${tx}|${ty}`))) continue;
            const r: Req = {
              docId,
              page,
              level: baseLv,
              tx,
              ty,
              pxX: tx * TILE,
              pxY: ty * TILE,
              w: Math.min(TILE, pxW - tx * TILE),
              h: Math.min(TILE, pxH - ty * TILE),
              sharp: sharpenTiles,
              nativeGen: 0,
              getPage: dummyGetPage,
              cost: baseBias + 20 + ty * cols + tx,
              prefetch: true,
            };
            reqGen.set(r, genOf(docId, page));
            next.push(r);
          }
        }
      }
    }
  }

  if (next.length === 0) return;
  queue = queue.concat(next).sort((a, b) => a.cost - b.cost);
  pump();
}

/**
 * Whether the cache already holds at least one fresh tile for `area` finer than
 * `afterScale` (device px/pt) and at or below `maxLevel`. Used mid-zoom so
 * zooming back into already-cached detail swaps in crisp tiles live instead of
 * stretching an old blurry canvas.
 */
export function hasFinerCachedTiles(
  docId: string,
  page: number,
  ptW: number,
  ptH: number,
  afterScale: number,
  maxLevel: number,
  area: Area,
): boolean {
  const prefix = `${docId}|${page}|`;
  const minLv = 2 * Math.log2(Math.max(1e-6, afterScale)) + 0.15;
  for (const [lk, m] of levels) {
    if (!lk.startsWith(prefix)) continue;
    const lv = Number(lk.slice(prefix.length));
    if (!Number.isFinite(lv) || lv < minLv || lv > maxLevel + 0.01) continue;
    const r = tileRange(ptW, ptH, lv, area);
    for (let ty = r.y0; ty <= r.y1; ty++) {
      for (let tx = r.x0; tx <= r.x1; tx++) {
        if (fresh(m.get(`${tx}|${ty}`))) return true;
      }
    }
  }
  const sl = exactSlices.get(`${docId}|${page}`);
  if (sl) {
    for (const s of sl) {
      if (s.level < minLv || s.level > maxLevel + 0.01) continue;
      const sx0 = s.x / s.scale;
      const sy0 = s.y / s.scale;
      const sx1 = (s.x + s.w) / s.scale;
      const sy1 = (s.y + s.h) / s.scale;
      if (sx1 <= area.x || sy1 <= area.y || sx0 >= area.x + area.w || sy0 >= area.y + area.h) continue;
      if (s.subs.some((sub) => fresh(sub.tile))) return true;
    }
  }
  return false;
}

// --------------------------------------------------------------- compositing

export interface CompositeOpts {
  docId: string;
  page: number;
  ptW: number;
  ptH: number;
  /** CSS px per point (the live zoom). */
  scale: number;
  /** Device px per CSS px for this canvas. */
  dpr: number;
  /** The slice of the page this canvas covers, in page CSS px. */
  clip: { x: number; y: number; w: number; h: number };
  /** What is actually on screen (without TILE_MARGIN), in page points. */
  seen?: Area;
  /** Finest level to draw. Anything finer is ignored; anything coarser is a fallback. */
  level: number;
  /** This zoom's {@link exactLevel}: what has landed of it is drawn over everything else. */
  exact?: number;
  /**
   * Cheap resampling, for a composite that is only standing in while a zoom is
   * moving. "high" smoothing is a multi-tap filter, CPU-bound under WebKitGTK,
   * and a frame mid-gesture is on screen too briefly to show the difference.
   */
  fast?: boolean;
  /** Use WebGL2 GPU compositing + shader sharpening instead of Canvas2D. */
  gpu?: boolean;
  /** Apply the GPU unsharp-mask shader (used when `gpu` is true). */
  sharpen?: boolean;
  /** Invoked if WebGL2 fails or loses its context so the caller can fall back to CPU Canvas2D. */
  onGpuLost?: () => void;
}

/**
 * Paint the visible slice of a page from whatever is in the cache.
 *
 * Coarsest level first so finer tiles land on top of it — a level that has not
 * arrived leaves the one below it showing rather than a hole. This is the whole
 * trick: it is a handful of `drawImage` calls, it cannot fail, and it does not
 * wait for anything.
 *
 * **It starts at the finest level that already covers the view, not at the
 * base.** Layering every level from the base up is only needed while the fine
 * tiles are still missing; once they have landed, every level under them is
 * drawn and then immediately painted over. That waste is not small — at 23x zoom
 * there are eleven levels between the base and the one being looked at, each one
 * a full-canvas `drawImage` of a hugely upscaled tile with high-quality
 * smoothing, and profiling a zoom gesture on a 296-page set put 24% of all
 * samples in this function. Skipping the covered ones collapses the settled case
 * to a single blit and changes nothing about what appears: a level that is fully
 * painted over contributes no pixels.
 *
 * Returns the finest level that actually contributed, so the caller can tell
 * whether what is on screen is final or still refining.
 */
export function compositePage(canvas: HTMLCanvasElement, o: CompositeOpts): number {
  const w = Math.max(1, Math.round(o.clip.w * o.dpr));
  const h = Math.max(1, Math.round(o.clip.h * o.dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  // device px on this canvas per PDF point
  const k = o.scale * o.dpr;
  let finest = -Infinity;

  // the slice this canvas shows, in page points — what "covered" is asked about
  const area: Area = { x: o.clip.x / o.scale, y: o.clip.y / o.scale, w: o.clip.w / o.scale, h: o.clip.h / o.scale };
  const base = baseLevel(o.ptW, o.ptH);
  // `o.level` can sit below the base on a page too big to zoom out of; the base
  // is still the right thing to draw, and drawing nothing would be a white page
  const top = Math.max(o.level, base);

  const ops: GlDrawOp[] = [];
  let allBakedSharp = true;

  const pushOp = (t: Tile, dx: number, dy: number, dw: number, dh: number, oneToOne: boolean) => {
    ops.push({ img: t.canvas, dx, dy, dw, dh, oneToOne });
    if (!t.bakedSharp) allBakedSharp = false;
  };

  const flushOps = (clearWhite: boolean): boolean => {
    if (o.gpu) {
      const applyGpuSharpen = !!o.sharpen && !(ops.length > 0 && allBakedSharp);
      const ok = renderPageGl(canvas, w, h, ops, clearWhite, applyGpuSharpen, !!o.fast, o.onGpuLost);
      if (!ok) {
        o.onGpuLost?.();
        return false;
      }
      return true;
    }
    const ctx = canvas.getContext("2d", { alpha: false }) ?? canvas.getContext("2d");
    if (!ctx) return false;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (clearWhite || ops.length === 0) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
    }
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      ctx.imageSmoothingEnabled = !op.oneToOne;
      if (!op.oneToOne) ctx.imageSmoothingQuality = o.fast ? "low" : "high";
      if (op.oneToOne) {
        ctx.drawImage(op.img, op.dx, op.dy);
      } else {
        ctx.drawImage(op.img, 0, 0, op.img.width, op.img.height, op.dx, op.dy, op.dw, op.dh);
      }
    }
    return true;
  };

  /** Collect what is cached of one level. True if it queued any tiles. */
  const collectLevel = (lv: number, freshOnly = false): boolean => {
    const m = levels.get(levelKey(o.docId, o.page, lv));
    if (!m) return false;
    let drew = false;
    const ls = levelScale(lv);
    // only the tiles this canvas can actually show — the level may hold a whole
    // sheet's worth from panning around, and scanning them all was per-frame work
    const r = tileRange(o.ptW, o.ptH, lv, area);
    for (let ty = r.y0; ty <= r.y1; ty++) {
      for (let tx = r.x0; tx <= r.x1; tx++) {
        const t = m.get(`${tx}|${ty}`);
        if (!t || !t.canvas.width || (freshOnly && t.stale)) continue;
        // tile position and size in page points
        const px = (tx * TILE) / ls;
        const py = (ty * TILE) / ls;
        const pw = t.canvas.width / ls;
        const ph = t.canvas.height / ls;
        // ...and on this canvas, in device px. Rounding both edges (rather than
        // the origin and the size) keeps neighbouring tiles sharing an edge
        // exactly, so no hairline seam appears between them.
        const x0 = Math.round(px * k - o.clip.x * o.dpr);
        const y0 = Math.round(py * k - o.clip.y * o.dpr);
        const x1 = Math.round((px + pw) * k - o.clip.x * o.dpr);
        const y1 = Math.round((py + ph) * k - o.clip.y * o.dpr);
        if (x1 <= 0 || y1 <= 0 || x0 >= w || y0 >= h) continue;
        t.used = ++clock;
        const dw = x1 - x0;
        const dh = y1 - y0;
        pushOp(t, x0, y0, dw, dh, dw === t.canvas.width && dh === t.canvas.height);
        drew = true;
      }
    }
    return drew;
  };

  /** Collect one viewport-tight exact slice onto this canvas. */
  const collectSlice = (s: ExactSlice, freshOnly = false): boolean => {
    let drew = false;
    const isExactScale = Math.abs(s.scale - k) < 1e-4;
    const clipDevX = Math.round(o.clip.x * o.dpr);
    const clipDevY = Math.round(o.clip.y * o.dpr);
    for (const sub of s.subs) {
      const t = sub.tile;
      if (!t || !t.canvas.width || (freshOnly && t.stale)) continue;
      if (isExactScale) {
        const dx = sub.x - clipDevX;
        const dy = sub.y - clipDevY;
        if (dx + t.canvas.width <= 0 || dy + t.canvas.height <= 0 || dx >= w || dy >= h) continue;
        t.used = ++clock;
        s.used = clock;
        pushOp(t, dx, dy, t.canvas.width, t.canvas.height, true);
        drew = true;
      } else {
        const px = sub.x / s.scale;
        const py = sub.y / s.scale;
        const pw = t.canvas.width / s.scale;
        const ph = t.canvas.height / s.scale;
        const x0 = Math.round(px * k - o.clip.x * o.dpr);
        const y0 = Math.round(py * k - o.clip.y * o.dpr);
        const x1 = Math.round((px + pw) * k - o.clip.x * o.dpr);
        const y1 = Math.round((py + ph) * k - o.clip.y * o.dpr);
        if (x1 <= 0 || y1 <= 0 || x0 >= w || y0 >= h) continue;
        t.used = ++clock;
        s.used = clock;
        const dw = x1 - x0;
        const dh = y1 - y0;
        pushOp(t, x0, y0, dw, dh, dw === t.canvas.width && dh === t.canvas.height);
        drew = true;
      }
    }
    return drew;
  };

  const pageSlices = exactSlices.get(`${o.docId}|${o.page}`);
  const clipDev: DevRect = {
    x: Math.round(o.clip.x * o.dpr),
    y: Math.round(o.clip.y * o.dpr),
    w,
    h,
  };
  const seenDev: DevRect | undefined = o.seen
    ? (() => {
        const sx0 = Math.max(clipDev.x, Math.floor(o.seen.x * k));
        const sy0 = Math.max(clipDev.y, Math.floor(o.seen.y * k));
        const sx1 = Math.min(clipDev.x + w, Math.ceil((o.seen.x + o.seen.w) * k));
        const sy1 = Math.min(clipDev.y + h, Math.ceil((o.seen.y + o.seen.h) * k));
        return { x: sx0, y: sy0, w: Math.max(1, sx1 - sx0), h: Math.max(1, sy1 - sy0) };
      })()
    : undefined;

  // Fast settled path: a fresh exact slice covers the entire canvas — 1:1 blit,
  // zero overdraw, and NO redundant white clear beforehand!
  if (o.exact !== undefined && pageSlices) {
    const fullSlice = pageSlices.find((s) => Math.abs(s.scale - k) < 1e-4 && sliceCovers(s, clipDev, true));
    if (fullSlice) {
      collectSlice(fullSlice, true);
      return flushOps(false) ? top : -Infinity;
    }
  }

  // The settled case (grid exact): the exact level has all of it, and nothing under it shows.
  if (o.exact !== undefined && covers(o.docId, o.page, o.ptW, o.ptH, o.exact, area)) {
    collectLevel(o.exact);
    return flushOps(false) ? top : -Infinity;
  }

  // Gather every cached level (grid + exact slices) up to `top + 0.5`, sorted coarsest to finest.
  const prefix = `${o.docId}|${o.page}|`;
  const avail: number[] = [];
  for (const lk of levels.keys()) {
    if (!lk.startsWith(prefix)) continue;
    const lv = Number(lk.slice(prefix.length));
    if (!Number.isFinite(lv) || lv < base || lv > top + 0.5) continue;
    if (o.exact !== undefined && lv === o.exact) continue;
    avail.push(lv);
  }
  avail.sort((a, b) => a - b);

  // Start at the finest cached grid level that already covers `area` so nothing
  // hidden underneath is drawn and immediately painted over.
  let startIdx = 0;
  for (let i = avail.length - 1; i >= 0; i--) {
    if (covers(o.docId, o.page, o.ptW, o.ptH, avail[i], area)) {
      startIdx = i;
      break;
    }
  }

  for (let i = startIdx; i < avail.length; i++) {
    const lv = avail[i];
    if (collectLevel(lv)) finest = Math.max(finest, lv);
  }
  // Layer any cached exact slices from recent zooms (coarsest to finest) as crisp stand-ins.
  // Allow slices below `base` too (e.g. a fit-page exact slice on a 1x display) so
  // skipping the redundant base tile on fit-page still gives a full-page stand-in when zooming in.
  if (pageSlices) {
    const sorted = pageSlices
      .filter((s) => s.level <= top + 0.5 && (o.exact === undefined || Math.abs(s.scale - k) >= 1e-4))
      .sort((a, b) => a.level - b.level);
    for (const s of sorted) {
      if (collectSlice(s)) finest = Math.max(finest, s.level);
    }
  }
  // As far as the active exact level / exact slice has got (fresh tiles only so
  // erased content from stale stand-ins never hides newly landed fresh base tiles).
  if (o.exact !== undefined) {
    collectLevel(o.exact, true);
    if (o.seen && covers(o.docId, o.page, o.ptW, o.ptH, o.exact, o.seen)) finest = Math.max(finest, top);
    if (pageSlices) {
      for (const s of pageSlices) {
        if (Math.abs(s.scale - k) < 1e-4) {
          collectSlice(s, true);
          if (seenDev && sliceCovers(s, seenDev, true)) finest = Math.max(finest, top);
        }
      }
    }
  }
  // Partial or fallback composition: paint opaque white backdrop first so uncovered
  // margins never show stale pixels.
  return flushOps(true) ? finest : -Infinity;
}

/** Recent tile render costs, for diagnosing how long the picture takes to settle. */
const timings: { ms: number; level: number; at: number; native: boolean }[] = [];
export const renderTimings = () => timings.slice();

/** Diagnostics: what the cache is holding. */
export function cacheStats(): { tiles: number; stale: number; px: number; levels: number; queued: number; active: number; jsActive: number; awaitingRenderer: boolean } {
  let tiles = 0;
  let stale = 0;
  for (const m of levels.values()) for (const t of m.values()) (tiles++, t.stale && stale++);
  for (const list of exactSlices.values()) {
    for (const s of list) {
      for (const sub of s.subs) {
        if (sub.tile) (tiles++, sub.tile.stale && stale++);
      }
    }
  }
  return { tiles, stale, px: cachedPx, levels: levels.size + exactSlices.size, queued: queue.length, active, jsActive, awaitingRenderer };
}
