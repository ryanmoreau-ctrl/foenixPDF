/**
 * On-screen preview for snapshot markups.
 *
 * The markup itself stores the captured region as a PDF — vector and text, which
 * is what gets written back out on save. SVG cannot draw a PDF, so for display we
 * rasterise it and reuse the bitmap.
 *
 * **The raster follows the zoom.** A single fixed-resolution preview is the
 * reason a pasted snapshot looked softer than the page it was cut from: the page
 * itself re-renders at every zoom level, so at 8x the snapshot was an upscaled
 * 3x bitmap sitting next to crisp vector content. Each preview is rendered at
 * the device scale the view actually needs, quantised to power-of-two steps so
 * the work happens a handful of times across the whole zoom range rather than on
 * every wheel notch, and the previous bitmap keeps showing until the sharper one
 * is ready.
 *
 * The background is left transparent, because that is what the saved Form
 * XObject is — a white-filled preview would show a box on screen that is not in
 * the file.
 */
import { nativeSnapshotPreview } from "./nativeRender";
import { closingPdf, loadPdf, renderPageFrame } from "./pdfjs";

interface Preview {
  /** Device px per point this bitmap was rendered at. */
  level: number;
  /** True when the pixel budget, not the request, decided `level` — nothing sharper is coming. */
  capped: boolean;
  src: string;
}

/** Rendered previews, keyed by the markup's data URL. Insertion order = LRU. */
const cache = new Map<string, Preview>();
/** Scale currently being rendered per data URL, so one request does not start several. */
const pending = new Map<string, number>();
/**
 * Everyone waiting on a preview, per data URL.
 *
 * A set, not the one callback that happened to ask first: the same snapshot is
 * drawn by the page *and* by its thumbnail, and the thumbnail asks for the same
 * scale. With a single callback the first caller claimed the in-flight render
 * and the second was told "one is coming" with no way to hear about it — so
 * whichever component lost the race sat on its placeholder until something else
 * re-rendered it. Observed: paste a capture with the Thumbnails panel open and
 * the page keeps showing the dashed box.
 */
const waiters = new Map<string, Set<() => void>>();

/** Floor for the preview scale — enough to stay readable at fit-page zoom. */
const MIN_PREVIEW_SCALE = 2;
/** Ceiling, so a deep zoom on a big capture does not try to hold a poster in memory. */
const MAX_PREVIEW_SCALE = 16;
/** Per-preview pixel budget. A PNG data URL of this is already tens of MB. */
const MAX_PREVIEW_PIXELS = 8_000_000;
/** How many previews to keep. Covers multi-page drawing sets with unique dynamic AEC PDF stamps. */
const MAX_CACHED = 128;
/** Serial render queue — pdf.js shares one worker port across the app, so concurrent
 *  `loadPdf` + `destroy` calls from multiple stamps on one page would otherwise race on
 *  `_pendingDestroy` (just like `core/filePreview.ts`). */
let renderQueue: Promise<unknown> = Promise.resolve();
/**
 * Grace period before a replaced preview's object URL is released. The `<image>`
 * still points at it until React has re-rendered with the new one, and a URL
 * revoked out from under a live element shows as a broken image.
 */
const REVOKE_DELAY_MS = 60_000;

/**
 * The raster scale a view at `viewScale` (CSS px per point) needs, in device px
 * per point. Quantised to powers of two: consumers put this in their render
 * context, so a value that moved with every zoom step would re-render every
 * markup on the page along with it.
 */
export function previewScaleFor(viewScale: number): number {
  const want = Math.max(MIN_PREVIEW_SCALE, viewScale * (window.devicePixelRatio || 1));
  return Math.min(MAX_PREVIEW_SCALE, 2 ** Math.ceil(Math.log2(want)));
}

/**
 * The preview bitmap for a snapshot's PDF, or `null` until the first one exists.
 * Returns the best bitmap rendered so far and quietly upgrades it when `want`
 * asks for more resolution than the cached one has; `onReady` fires when a
 * sharper bitmap has landed.
 */
export function snapshotPreview(dataUrl: string, want: number, onReady: () => void): string | null {
  const hit = cache.get(dataUrl);
  if (hit) {
    // touch: keep the freshly used entry at the young end of the LRU
    cache.delete(dataUrl);
    cache.set(dataUrl, hit);
    if (hit.capped || hit.level >= want) return hit.src;
  }
  // whatever happens below, this caller is waiting on a bitmap it has not got
  let queue = waiters.get(dataUrl);
  if (!queue) waiters.set(dataUrl, (queue = new Set()));
  queue.add(onReady);

  const inFlight = pending.get(dataUrl);
  if (inFlight != null && inFlight >= want) return hit?.src ?? null;
  pending.set(dataUrl, want);
  renderQueue = renderQueue.then(() => render(dataUrl, want)).catch(() => void 0);
  return hit?.src ?? null;
}

/** Wake everyone waiting on this preview. */
function notify(dataUrl: string): void {
  const queue = waiters.get(dataUrl);
  if (!queue) return;
  waiters.delete(dataUrl);
  for (const fn of queue) fn();
}

function bytesOf(dataUrl: string): Uint8Array {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Encode off the main thread. `toDataURL` is synchronous, and these bitmaps are large. */
function encode(frame: HTMLCanvasElement): Promise<string | null> {
  return new Promise((resolve) => {
    frame.toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : null), "image/png");
  });
}

function release(src: string): void {
  window.setTimeout(() => URL.revokeObjectURL(src), REVOKE_DELAY_MS);
}

async function render(dataUrl: string, want: number): Promise<void> {
  // Another queued render for the same URL may already have landed at >= want.
  const existing = cache.get(dataUrl);
  if (existing && (existing.capped || existing.level >= want)) {
    if (pending.get(dataUrl) === want) pending.delete(dataUrl);
    notify(dataUrl);
    return;
  }
  let pdf: Awaited<ReturnType<typeof loadPdf>> | null = null;
  try {
    const rawBytes = bytesOf(dataUrl);
    // Fast path: render transparent snapshot off-thread in Rust PDFium without
    // spawning a throwaway pdf.js document per stamp/capture.
    const maxDim = Math.round(Math.sqrt(MAX_PREVIEW_PIXELS));
    const native = await nativeSnapshotPreview(rawBytes, want, maxDim);
    let level = want;
    let capped = false;
    let src: string | null = null;
    if (native) {
      src = URL.createObjectURL(native.png);
      capped = native.w >= maxDim || native.h >= maxDim;
    } else {
      pdf = await loadPdf(rawBytes.buffer);
      const page = await pdf.getPage(1);
      const vp = page.getViewport({ scale: 1 });
      const budget = Math.sqrt(MAX_PREVIEW_PIXELS / Math.max(1, vp.width * vp.height));
      level = Math.max(0.5, Math.min(want, budget));
      capped = level < want;
      const frame = await renderPageFrame(page, { scale: level, quality: 1, background: "transparent" }).done;
      if (!frame) return;
      src = await encode(frame);
      // the pixels live in the blob now; a deep-zoom frame is worth releasing early
      frame.width = 0;
      frame.height = 0;
    }
    if (!src) return;
    const cur = cache.get(dataUrl);
    if (cur && cur.level >= level) {
      release(src); // a sharper render landed first — this one is redundant
      return;
    }
    if (cur) release(cur.src);
    cache.set(dataUrl, { level, capped, src });
    while (cache.size > MAX_CACHED) {
      const oldest = cache.keys().next().value as string;
      const dropped = cache.get(oldest);
      cache.delete(oldest);
      if (dropped) release(dropped.src);
    }
    notify(dataUrl);
  } catch (err) {
    console.warn("snapshotPreview render failed", err);
  } finally {
    if (pdf) {
      const done = pdf.destroy().catch(() => void 0);
      closingPdf(done);
      await done;
    }
    if (pending.get(dataUrl) === want) pending.delete(dataUrl);
  }
}
