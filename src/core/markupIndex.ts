/**
 * Spatial indexing and WeakMap geometry caches for ultra-dense markup sheets
 * (thousands of markups on a single drawing).
 *
 * Pure TypeScript (zero DOM / React / pdf.js dependencies) so it can be unit
 * tested and benchmarked directly in Node.
 */
import type { Markup, Point } from "../types";
import { drawnBBox, markupBBox, type BBox } from "./geometry";

const markupBBoxCache = new WeakMap<Markup, BBox>();
const drawnBBoxCache = new WeakMap<Markup, BBox>();
const renderBBoxCache = new WeakMap<Markup, BBox>();

/** Fast WeakMap-cached `markupBBox(m)` (unrotated padded geometry bounds). */
export function cachedMarkupBBox(m: Markup): BBox {
  let bb = markupBBoxCache.get(m);
  if (!bb) {
    bb = markupBBox(m);
    markupBBoxCache.set(m, bb);
  }
  return bb;
}

/** Fast WeakMap-cached `drawnBBox(m)` (rotated world-space bounds). */
export function cachedDrawnBBox(m: Markup): BBox {
  let bb = drawnBBoxCache.get(m);
  if (!bb) {
    bb = drawnBBox(m);
    drawnBBoxCache.set(m, bb);
  }
  return bb;
}

/**
 * Conservative world-space visual bounds for viewport culling.
 *
 * Includes `drawnBBox(m)`, detached measurement labels (`labelPos`), extra
 * callout leaders, count/dimension text overhang, and stroke/arrow bleed so
 * viewport culling never clips a visible label or stroke at a slice edge.
 */
export function cachedRenderBBox(m: Markup): BBox {
  let bb = renderBBoxCache.get(m);
  if (bb) return bb;
  const d = cachedDrawnBBox(m);
  const isMeasure = m.type.startsWith("measure-") || m.type === "dimension";
  const labelPad = isMeasure
    ? Math.max(48, (m.fontSize || 12) * 5, (m.lineWidth || 1) * 4)
    : Math.max(24, (m.fontSize || 12) * 2.5, (m.lineWidth || 1) * 4);
  let minX = d.minX - labelPad;
  let minY = d.minY - labelPad;
  let maxX = d.maxX + labelPad;
  let maxY = d.maxY + labelPad;
  if (m.labelPos) {
    const lpPad = Math.max(80, (m.fontSize || 12) * 8);
    if (m.labelPos.x - lpPad < minX) minX = m.labelPos.x - lpPad;
    if (m.labelPos.y - lpPad < minY) minY = m.labelPos.y - lpPad;
    if (m.labelPos.x + lpPad > maxX) maxX = m.labelPos.x + lpPad;
    if (m.labelPos.y + lpPad > maxY) maxY = m.labelPos.y + lpPad;
  }
  if (m.leaders) {
    for (let i = 0; i < m.leaders.length; i++) {
      const l = m.leaders[i];
      for (let j = 0; j < l.length; j++) {
        const p = l[j];
        if (p.x - 16 < minX) minX = p.x - 16;
        if (p.y - 16 < minY) minY = p.y - 16;
        if (p.x + 16 > maxX) maxX = p.x + 16;
        if (p.y + 16 > maxY) maxY = p.y + 16;
      }
    }
  }
  if (m.type === "measure-count") {
    const r = Math.max(10, (m.fontSize || 12) * 1.1);
    const labelExtra = m.points.length > 1 ? 140 : 0;
    minX = Math.min(minX, d.minX - r);
    minY = Math.min(minY, d.minY - r);
    maxX = Math.max(maxX, d.maxX + r + labelExtra);
    maxY = Math.max(maxY, d.maxY + r);
  }
  bb = { minX, minY, maxX, maxY };
  renderBBoxCache.set(m, bb);
  return bb;
}

export function bboxesOverlap(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

const gridKey = (ix: number, iy: number) => (ix + 0x8000) * 0x10000 + (iy + 0x8000);

/** Items spanning more than this many cells go to `overflow` so build stays O(N). */
const MAX_CELLS_PER_ITEM = 64;

/**
 * Uniform-grid spatial index over a page's markups.
 *
 * - Build is `O(N)` with zero duplicate-cell blowup on full-sheet lines/spaces.
 * - `queryRect` and `queryPointRev` use a generation-stamped `Uint32Array`
 *   (zero `Set` allocations per query) and return results in exact z-order.
 */
export class MarkupSpatialIndex {
  readonly markups: Markup[];
  private readonly boxes: BBox[];
  private readonly cell: number;
  private readonly grid = new Map<number, number[]>();
  private readonly overflow: number[] = [];
  private readonly seen: Uint32Array;
  private stamp = 0;

  constructor(markups: Markup[], cell = 96, useRenderBounds = true) {
    this.markups = markups;
    this.cell = cell;
    const n = markups.length;
    this.boxes = new Array<BBox>(n);
    this.seen = new Uint32Array(n);

    for (let i = 0; i < n; i++) {
      const bb = useRenderBounds ? cachedRenderBBox(markups[i]) : cachedDrawnBBox(markups[i]);
      this.boxes[i] = bb;
      const x0 = Math.floor(bb.minX / cell);
      const x1 = Math.floor(bb.maxX / cell);
      const y0 = Math.floor(bb.minY / cell);
      const y1 = Math.floor(bb.maxY / cell);
      if (!isFinite(x0) || !isFinite(y1) || (x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS_PER_ITEM) {
        this.overflow.push(i);
        continue;
      }
      for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
          const k = gridKey(ix, iy);
          const bucket = this.grid.get(k);
          if (bucket) bucket.push(i);
          else this.grid.set(k, [i]);
        }
      }
    }
  }

  private nextStamp(): number {
    this.stamp = (this.stamp + 1) >>> 0;
    if (this.stamp === 0) {
      this.seen.fill(0);
      this.stamp = 1;
    }
    return this.stamp;
  }

  /**
   * Collect all markups whose bounding box overlaps `rect`, in exact z-order
   * (`0 .. N-1`) or reverse z-order (`N-1 .. 0`).
   */
  private queryIndices(rect: BBox, reverse: boolean): Markup[] {
    const n = this.markups.length;
    if (n === 0) return [];
    const x0 = Math.floor(rect.minX / this.cell);
    const x1 = Math.floor(rect.maxX / this.cell);
    const y0 = Math.floor(rect.minY / this.cell);
    const y1 = Math.floor(rect.maxY / this.cell);

    // If the query itself covers a massive number of grid cells (e.g. whole sheet
    // zoomed far out), a tight linear bbox pass avoids iterating empty grid cells.
    if (!isFinite(x0) || !isFinite(y1) || (x1 - x0 + 1) * (y1 - y0 + 1) > 1024) {
      const out: Markup[] = [];
      if (reverse) {
        for (let i = n - 1; i >= 0; i--) {
          if (bboxesOverlap(this.boxes[i], rect)) out.push(this.markups[i]);
        }
      } else {
        for (let i = 0; i < n; i++) {
          if (bboxesOverlap(this.boxes[i], rect)) out.push(this.markups[i]);
        }
      }
      return out;
    }

    const mark = this.nextStamp();
    const hits: number[] = [];
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        const bucket = this.grid.get(gridKey(ix, iy));
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const idx = bucket[b];
          if (this.seen[idx] === mark) continue;
          this.seen[idx] = mark;
          if (bboxesOverlap(this.boxes[idx], rect)) hits.push(idx);
        }
      }
    }
    for (let o = 0; o < this.overflow.length; o++) {
      const idx = this.overflow[o];
      if (this.seen[idx] === mark) continue;
      this.seen[idx] = mark;
      if (bboxesOverlap(this.boxes[idx], rect)) hits.push(idx);
    }

    if (hits.length > 1) {
      if (reverse) hits.sort((a, b) => b - a);
      else hits.sort((a, b) => a - b);
    }
    const out = new Array<Markup>(hits.length);
    for (let i = 0; i < hits.length; i++) out[i] = this.markups[hits[i]];
    return out;
  }

  /** Markups overlapping `rect` in painter's z-order (bottom to top). */
  queryRect(rect: BBox): Markup[] {
    return this.queryIndices(rect, false);
  }

  /** Candidate markups near point `p` within `tol` pts, in reverse z-order (top to bottom). */
  queryPointRev(p: Point, tol: number): Markup[] {
    return this.queryIndices(
      { minX: p.x - tol, minY: p.y - tol, maxX: p.x + tol, maxY: p.y + tol },
      true,
    );
  }
}

/**
 * Lightweight incremental 2D bounding-box occupancy grid used by
 * `partitionMarkupsForCanvas` to check z-order overlap in `O(1)` average time
 * instead of an `O(N^2)` scan over all earlier SVG markups.
 */
export class BBoxGrid {
  private readonly cell: number;
  private readonly grid = new Map<number, BBox[]>();
  private readonly overflow: BBox[] = [];

  constructor(cell = 96) {
    this.cell = cell;
  }

  insert(bb: BBox): void {
    const x0 = Math.floor(bb.minX / this.cell);
    const x1 = Math.floor(bb.maxX / this.cell);
    const y0 = Math.floor(bb.minY / this.cell);
    const y1 = Math.floor(bb.maxY / this.cell);
    if (!isFinite(x0) || !isFinite(y1) || (x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS_PER_ITEM) {
      this.overflow.push(bb);
      return;
    }
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        const k = gridKey(ix, iy);
        const bucket = this.grid.get(k);
        if (bucket) bucket.push(bb);
        else this.grid.set(k, [bb]);
      }
    }
  }

  overlapsAny(bb: BBox): boolean {
    for (let i = 0; i < this.overflow.length; i++) {
      if (bboxesOverlap(bb, this.overflow[i])) return true;
    }
    const x0 = Math.floor(bb.minX / this.cell);
    const x1 = Math.floor(bb.maxX / this.cell);
    const y0 = Math.floor(bb.minY / this.cell);
    const y1 = Math.floor(bb.maxY / this.cell);
    if (!isFinite(x0) || !isFinite(y1) || (x1 - x0 + 1) * (y1 - y0 + 1) > 1024) {
      for (const bucket of this.grid.values()) {
        for (let i = 0; i < bucket.length; i++) {
          if (bboxesOverlap(bb, bucket[i])) return true;
        }
      }
      return false;
    }
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        const bucket = this.grid.get(gridKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          if (bboxesOverlap(bb, bucket[i])) return true;
        }
      }
    }
    return false;
  }
}
