/**
 * Bounded LRU thumbnail bitmap cache & low-priority background pre-warmer.
 *
 * Eliminates blank thumbnail flashes when scrolling through 300+ page drawing
 * sets, resizing the thumbnail panel, reopening the Thumbnails tab, or
 * switching document tabs — while yielding immediately to foreground viewport
 * tile renders and freeing GPU `ImageBitmap` memory on eviction or doc close.
 */
import { isNativeCancelled, nativeFor, renderTileNative } from "./nativeRender";
import { resolveThumbCanvasPx, viewPageSize } from "./thumbnails";

/** Minimal bitmap contract so the cache can also be unit-tested in Node without DOM ImageBitmap. */
export interface CachedThumbBitmap {
  readonly width: number;
  readonly height: number;
  close(): void;
}

interface CacheEntry {
  key: string;
  docId: string;
  page: number;
  rot: number;
  tick: number;
  px: number;
  bmp: CachedThumbBitmap;
}

/** ~64 MB RGBA budget — holds ~600–800 crisp Retina page thumbnails in RAM. */
const DEFAULT_MAX_PIXELS = 16_000_000;
const DEFAULT_MAX_ENTRIES = 1024;

export class ThumbBitmapCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<CachedThumbBitmap | null>>();
  private totalPx = 0;
  private readonly maxPx: number;
  private readonly maxEntries: number;

  constructor(maxPx = DEFAULT_MAX_PIXELS, maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxPx = maxPx;
    this.maxEntries = maxEntries;
  }

  static key(docId: string, page: number, rot: number, pxW: number, pxH: number, tick: number): string {
    return `${docId}|${page}|${rot}|${pxW}x${pxH}|${tick}`;
  }

  get size(): number {
    return this.entries.size;
  }

  get cachedPixels(): number {
    return this.totalPx;
  }

  /** Synchronous exact cache lookup (promotes entry to MRU). */
  get(docId: string, page: number, rot: number, pxW: number, pxH: number, tick: number): CachedThumbBitmap | null {
    const k = ThumbBitmapCache.key(docId, page, rot, pxW, pxH, tick);
    const e = this.entries.get(k);
    if (!e) return null;
    // Refresh LRU order
    this.entries.delete(k);
    this.entries.set(k, e);
    return e.bmp;
  }

  /**
   * Find any cached thumbnail for the same `(docId, page, rot, tick)` at a
   * different pixel size — keeps slider resizing flicker-free while the new
   * resolution rasterises.
   */
  getFallback(docId: string, page: number, rot: number, tick: number): CachedThumbBitmap | null {
    let best: CacheEntry | null = null;
    for (const e of this.entries.values()) {
      if (e.docId === docId && e.page === page && e.rot === rot && e.tick === tick) {
        if (!best || e.px > best.px) best = e;
      }
    }
    return best ? best.bmp : null;
  }

  put(docId: string, page: number, rot: number, pxW: number, pxH: number, tick: number, bmp: CachedThumbBitmap): void {
    const k = ThumbBitmapCache.key(docId, page, rot, pxW, pxH, tick);
    const prev = this.entries.get(k);
    if (prev) {
      this.totalPx -= prev.px;
      if (prev.bmp !== bmp) {
        try {
          prev.bmp.close();
        } catch {
          /* ignore */
        }
      }
      this.entries.delete(k);
    }
    const px = Math.max(1, bmp.width * bmp.height);
    this.entries.set(k, { key: k, docId, page, rot, tick, px, bmp });
    this.totalPx += px;
    this.evict();
  }

  /** Deduplicated async fetch: coalesces concurrent renders of the same thumbnail key. */
  getOrFetch(
    docId: string,
    page: number,
    rot: number,
    pxW: number,
    pxH: number,
    tick: number,
    fetcher: () => Promise<CachedThumbBitmap | null>,
  ): Promise<CachedThumbBitmap | null> {
    const hit = this.get(docId, page, rot, pxW, pxH, tick);
    if (hit) return Promise.resolve(hit);
    const k = ThumbBitmapCache.key(docId, page, rot, pxW, pxH, tick);
    const pending = this.inFlight.get(k);
    if (pending) return pending;

    const p = fetcher()
      .then((bmp) => {
        if (bmp) {
          this.put(docId, page, rot, pxW, pxH, tick, bmp);
        }
        return bmp;
      })
      .finally(() => {
        if (this.inFlight.get(k) === p) this.inFlight.delete(k);
      });
    this.inFlight.set(k, p);
    return p;
  }

  invalidatePage(docId: string, page: number): void {
    for (const [k, e] of [...this.entries.entries()]) {
      if (e.docId === docId && e.page === page) {
        this.totalPx -= e.px;
        try {
          e.bmp.close();
        } catch {
          /* ignore */
        }
        this.entries.delete(k);
      }
    }
  }

  invalidateDoc(docId: string): void {
    for (const [k, e] of [...this.entries.entries()]) {
      if (e.docId === docId) {
        this.totalPx -= e.px;
        try {
          e.bmp.close();
        } catch {
          /* ignore */
        }
        this.entries.delete(k);
      }
    }
  }

  clear(): void {
    for (const e of this.entries.values()) {
      try {
        e.bmp.close();
      } catch {
        /* ignore */
      }
    }
    this.entries.clear();
    this.inFlight.clear();
    this.totalPx = 0;
  }

  private evict(): void {
    while ((this.totalPx > this.maxPx || this.entries.size > this.maxEntries) && this.entries.size > 1) {
      const oldest = this.entries.values().next().value as CacheEntry | undefined;
      if (!oldest) break;
      this.entries.delete(oldest.key);
      this.totalPx -= oldest.px;
      try {
        oldest.bmp.close();
      } catch {
        /* ignore */
      }
    }
  }
}

export const thumbCache = new ThumbBitmapCache();

// ------------------------------------------------------------------ Native fetch & background pre-warmer

/** Optional callback wired by `tileCache` so background prewarming yields to foreground viewport tiles. */
let foregroundBusyCheck: (() => boolean) | null = null;
export function setThumbPrewarmYieldCheck(fn: () => boolean): void {
  foregroundBusyCheck = fn;
}

/**
 * Fetch (or return cached) native PDFium thumbnail `ImageBitmap` for a single page.
 * Ownership of the returned `ImageBitmap` remains with `thumbCache` — callers MUST NOT `.close()` it.
 */
export function fetchNativeThumb(
  docId: string,
  page: number,
  ptW: number,
  rot: number,
  pxW: number,
  pxH: number,
  tick: number,
  cost = 400,
): Promise<ImageBitmap | null> {
  return thumbCache.getOrFetch(docId, page, rot, pxW, pxH, tick, async () => {
    const nf = nativeFor(docId);
    const useNative = nf instanceof Promise ? await nf : nf;
    if (!useNative) return null;
    try {
      return await renderTileNative(docId, page, pxW / Math.max(1, ptW), 0, 0, pxW, pxH, false, 0, cost);
    } catch (e) {
      if (isNativeCancelled(e)) return null;
      return null;
    }
  }) as Promise<ImageBitmap | null>;
}

interface PrewarmJob {
  docId: string;
  page: number;
  ptW: number;
  rot: number;
  pxW: number;
  pxH: number;
  tick: number;
}

const PREWARM_CONCURRENCY = 2;
const PREWARM_YIELD_MS = 180;
let prewarmQueue: PrewarmJob[] = [];
let prewarmActive = 0;
let prewarmTimer: number | null = null;
let prewarmGen = 0;

function clearPrewarmTimer(): void {
  if (prewarmTimer !== null) {
    if (typeof window !== "undefined") window.clearTimeout(prewarmTimer);
    else clearTimeout(prewarmTimer);
    prewarmTimer = null;
  }
}

function pumpPrewarm(gen: number): void {
  if (gen !== prewarmGen || prewarmQueue.length === 0) return;
  if (foregroundBusyCheck?.()) {
    // Foreground viewport tiles are actively rendering — yield politely and retry once settled.
    clearPrewarmTimer();
    const sched = typeof window !== "undefined" ? window.setTimeout : setTimeout;
    prewarmTimer = sched(() => {
      prewarmTimer = null;
      pumpPrewarm(gen);
    }, PREWARM_YIELD_MS) as unknown as number;
    return;
  }
  while (prewarmActive < PREWARM_CONCURRENCY && prewarmQueue.length > 0 && gen === prewarmGen) {
    const job = prewarmQueue.shift()!;
    if (thumbCache.get(job.docId, job.page, job.rot, job.pxW, job.pxH, job.tick)) continue;
    prewarmActive++;
    void fetchNativeThumb(job.docId, job.page, job.ptW, job.rot, job.pxW, job.pxH, job.tick, 800).finally(() => {
      prewarmActive--;
      if (gen === prewarmGen) pumpPrewarm(gen);
    });
  }
}

export interface ThumbPrewarmParams {
  docId: string;
  numPages: number;
  pageSizes: { w: number; h: number }[];
  pageRotations: number[];
  focusPage: number;
  renderWidth: number;
  tick: number;
  /** Number of pages to pre-warm around `focusPage` (default 24). */
  windowSize?: number;
}

/**
 * Quietly pre-warm native PDFium thumbnails around `focusPage` in spiral order
 * (`focus, +1, -1, +2, +3, ...`), yielding to foreground viewport renders and
 * never booting `pdf.js`.
 */
export function scheduleThumbPrewarm(params: ThumbPrewarmParams): void {
  const { docId, numPages, pageSizes, pageRotations, focusPage, renderWidth, tick, windowSize = 24 } = params;
  if (numPages <= 0 || renderWidth <= 0) return;
  const nf = nativeFor(docId);
  if (nf === false) return;

  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const clampedFocus = Math.max(0, Math.min(numPages - 1, focusPage));

  // Spiral outward from focusPage (biasing slightly forward: +1, +2, -1, +3, +4, -2, ...)
  const ordered: number[] = [clampedFocus];
  const seen = new Set<number>([clampedFocus]);
  let fwd = clampedFocus + 1;
  let bwd = clampedFocus - 1;
  while (ordered.length < Math.min(numPages, windowSize) && (fwd < numPages || bwd >= 0)) {
    for (let k = 0; k < 2 && fwd < numPages && ordered.length < windowSize; k++, fwd++) {
      if (!seen.has(fwd)) {
        seen.add(fwd);
        ordered.push(fwd);
      }
    }
    if (bwd >= 0 && ordered.length < windowSize) {
      if (!seen.has(bwd)) {
        seen.add(bwd);
        ordered.push(bwd);
      }
      bwd--;
    }
  }

  const jobs: PrewarmJob[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const p = ordered[i];
    const sz = pageSizes[p] ?? { w: 612, h: 792 };
    const rot = pageRotations[p] ?? 0;
    const { w: ptW, h: ptH } = viewPageSize(sz, rot);
    const renderH = Math.max(1, Math.round((renderWidth * ptH) / Math.max(1, ptW)));
    const px = resolveThumbCanvasPx(renderWidth, renderH, dpr);
    if (thumbCache.get(docId, p, rot, px.w, px.h, tick)) continue;
    jobs.push({ docId, page: p, ptW, rot, pxW: px.w, pxH: px.h, tick });
  }
  if (jobs.length === 0) return;

  prewarmGen++;
  const myGen = prewarmGen;
  prewarmQueue = jobs;
  clearPrewarmTimer();

  const kick = () => {
    if (myGen !== prewarmGen) return;
    if (nativeFor(docId) !== true) return;
    pumpPrewarm(myGen);
  };
  if (nf instanceof Promise) {
    void nf.then((ok) => {
      if (ok) kick();
    });
  } else {
    const sched = typeof window !== "undefined" ? window.setTimeout : setTimeout;
    prewarmTimer = sched(() => {
      prewarmTimer = null;
      kick();
    }, 140) as unknown as number;
  }
}

/** Cancel any pending pre-warm jobs for `docId` and drop its cached thumbnail bitmaps. */
export function invalidateThumbDoc(docId: string): void {
  prewarmQueue = prewarmQueue.filter((j) => j.docId !== docId);
  thumbCache.invalidateDoc(docId);
}

/** Drop cached thumbnail bitmaps for a single invalidated page. */
export function invalidateThumbPage(docId: string, page: number): void {
  prewarmQueue = prewarmQueue.filter((j) => !(j.docId === docId && j.page === page));
  thumbCache.invalidatePage(docId, page);
}
