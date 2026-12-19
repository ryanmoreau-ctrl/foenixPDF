// Snapping engine: collects snap targets from markups (vertices/midpoints/centers)
// and from the flattened PDF page content (vector path anchor points), and finds
// the nearest one to a cursor position.
//
// All coordinates are PDF points in the same (possibly rotated) view space used
// by markups — i.e. `page.getViewport({ scale: 1 })` space, top-left origin, y-down.

import type { Markup, Point } from "../types";
import { rotatePoint, rotationCenter } from "./geometry";
import { flagBoxSize } from "./flags";

export type SnapKind = "vertex" | "midpoint" | "center" | "content" | "intersection";
export type SnapSource = "markup" | "content";

export interface SnapCandidate {
  x: number;
  y: number;
  kind: SnapKind;
  id: string; // owning markup id
}

export interface SnapHit {
  point: Point;
  kind: SnapKind;
  source: SnapSource;
}

/** Snap radius in screen pixels (converted to points using the zoom scale). */
export const SNAP_RADIUS_PX = 9;

/** Markup targets are preferred over content targets by this distance factor. */
export const MARKUP_SNAP_PRIORITY = 0.75;

/**
 * Crossings outrank plain points by this factor. An intersection is a more
 * deliberate thing to aim at than a nearby vertex, so it wins ties.
 */
export const INTERSECTION_PRIORITY = 0.6;

// ---------------------------------------------------------------- markup targets

// "snapshot" belongs here for the same reason as "image": a placed capture is a
// box, and lining one up against the drawing under it is exactly what snapping
// is for. Without it only its anchor point was a target.
const BOX_TYPES = new Set(["textbox", "image", "snapshot", "stamp", "note"]);
const TWO_POINT_BOX_TYPES = new Set(["rectangle", "ellipse", "highlight", "measure-radius"]);
const CLOSED_TYPES = new Set([
  "polygon",
  "cloud",
  "cloudplus",
  "measure-area",
  "measure-perimeter",
  "measure-volume",
  "dynamic-fill",
]);

/**
 * Snap targets contributed by a single markup.
 *
 * Derived from the markup's stored (unrotated) geometry and turned by its
 * `rotation` on the way out, so a turned rectangle offers its corners where they
 * are drawn rather than where they are held.
 */
export function markupSnapPoints(m: Markup): SnapCandidate[] {
  const out: SnapCandidate[] = [];
  const c = m.rotation ? rotationCenter(m) : null;
  const push = (x: number, y: number, kind: SnapKind) => {
    const p = c ? rotatePoint({ x, y }, c, m.rotation) : { x, y };
    out.push({ x: p.x, y: p.y, kind, id: m.id });
  };
  if (m.points.length === 0) return out;

  if (m.type === "flag") {
    const p = m.points[0];
    const { w, h } = flagBoxSize(m);
    const poleX = m.flagDirection === "left" ? p.x + w - 1 : p.x + 1;
    // Flagpole base pin and top cap
    push(poleX, p.y + h, "vertex");
    push(poleX, p.y, "vertex");
    return out;
  }

  if (BOX_TYPES.has(m.type) && m.width && m.height) {
    const p = m.points[0];
    const w = m.width;
    const h = m.height;
    push(p.x, p.y, "vertex");
    push(p.x + w, p.y, "vertex");
    push(p.x + w, p.y + h, "vertex");
    push(p.x, p.y + h, "vertex");
    push(p.x + w / 2, p.y + h / 2, "center");
    return out;
  }

  if (TWO_POINT_BOX_TYPES.has(m.type) && m.points.length >= 2) {
    const x1 = Math.min(m.points[0].x, m.points[1].x);
    const x2 = Math.max(m.points[0].x, m.points[1].x);
    const y1 = Math.min(m.points[0].y, m.points[1].y);
    const y2 = Math.max(m.points[0].y, m.points[1].y);
    push(x1, y1, "vertex");
    push(x2, y1, "vertex");
    push(x2, y2, "vertex");
    push(x1, y2, "vertex");
    push((x1 + x2) / 2, y1, "midpoint");
    push((x1 + x2) / 2, y2, "midpoint");
    push(x1, (y1 + y2) / 2, "midpoint");
    push(x2, (y1 + y2) / 2, "midpoint");
    push((x1 + x2) / 2, (y1 + y2) / 2, "center");
    return out;
  }

  // Freehand ink contributes its two ends and nothing else. Its "vertices" are
  // wherever the pointer happened to be sampled — hundreds of them, none
  // meaningful to line something up against, and every one would go into the
  // point index and be offered as a target.
  if (m.type === "pen" || m.type === "highlighter") {
    push(m.points[0].x, m.points[0].y, "vertex");
    const last = m.points[m.points.length - 1];
    push(last.x, last.y, "vertex");
    return out;
  }

  // Polylines / polygons / lines: every vertex plus each segment midpoint.
  for (const p of m.points) push(p.x, p.y, "vertex");
  const closed = CLOSED_TYPES.has(m.type);
  const segCount = closed ? m.points.length : m.points.length - 1;
  for (let i = 0; i < segCount; i++) {
    const a = m.points[i];
    const b = m.points[(i + 1) % m.points.length];
    push((a.x + b.x) / 2, (a.y + b.y) / 2, "midpoint");
  }
  return out;
}

/** Snap targets for a whole page worth of markups. */
export function buildMarkupSnapPoints(markups: Markup[]): SnapCandidate[] {
  const out: SnapCandidate[] = [];
  for (const m of markups) {
    if (m.type === "highlight" || m.type === "underline" || m.type === "strikeout" || m.type === "squiggly") continue;
    for (const c of markupSnapPoints(m)) out.push(c);
  }
  return out;
}

/** Nearest markup snap target to `p` within `tol` points, skipping `exclude`d markups. */
export function nearestMarkupPoint(cands: SnapCandidate[], p: Point, tol: number, exclude: Set<string>): SnapCandidate | null {
  let best: SnapCandidate | null = null;
  let bestD = tol;
  for (const c of cands) {
    if (exclude.has(c.id)) continue;
    const d = Math.hypot(c.x - p.x, c.y - p.y);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

/**
 * Uniform-grid spatial index over markup snap candidates (`vertex`/`midpoint`/`center`),
 * keeping `findSnap` O(1) on sheets with thousands of markups.
 */
export class SnapCandidateIndex {
  readonly count: number;
  private cands: SnapCandidate[];
  private cell: number;
  private grid = new Map<number, number[]>();

  constructor(cands: SnapCandidate[], cell = 24) {
    this.cands = cands;
    this.cell = cell;
    this.count = cands.length;
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      if (!isFinite(c.x) || !isFinite(c.y)) continue;
      const k = gridKey(Math.floor(c.x / cell), Math.floor(c.y / cell));
      const bucket = this.grid.get(k);
      if (bucket) bucket.push(i);
      else this.grid.set(k, [i]);
    }
  }

  nearest(p: Point, tol: number, exclude: Set<string>): SnapCandidate | null {
    if (this.count === 0) return null;
    const r = Math.max(1, Math.ceil(tol / this.cell));
    const cx = Math.floor(p.x / this.cell);
    const cy = Math.floor(p.y / this.cell);
    // If tol covers a massive cell grid (e.g. extreme zoom out), fall back cleanly.
    if ((2 * r + 1) * (2 * r + 1) > 1024) {
      return nearestMarkupPoint(this.cands, p, tol, exclude);
    }
    let best: SnapCandidate | null = null;
    let bestD = tol;
    for (let ix = cx - r; ix <= cx + r; ix++) {
      for (let iy = cy - r; iy <= cy + r; iy++) {
        const bucket = this.grid.get(gridKey(ix, iy));
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const c = this.cands[bucket[b]];
          if (exclude.has(c.id)) continue;
          const d = Math.hypot(c.x - p.x, c.y - p.y);
          if (d < bestD) {
            bestD = d;
            best = c;
          }
        }
      }
    }
    return best;
  }
}

// ---------------------------------------------------------------- intersections

/** A straight edge of some geometry, in view space. `id` is "" for page content. */
export interface Seg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  id: string;
}

/** The edges of a markup's outline, for intersection snapping. */
export function markupSegments(m: Markup): Seg[] {
  const out: Seg[] = [];
  const push = (a: Point, b: Point) => {
    if (Math.abs(a.x - b.x) > 1e-6 || Math.abs(a.y - b.y) > 1e-6) out.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y, id: m.id });
  };
  if (m.points.length === 0) return out;

  if (m.type === "flag") {
    const p = m.points[0];
    const { w, h } = flagBoxSize(m);
    const poleX = m.flagDirection === "left" ? p.x + w - 1 : p.x + 1;
    // Flagpole vertical shaft for intersection snapping
    push({ x: poleX, y: p.y }, { x: poleX, y: p.y + h });
    return out;
  }

  if (BOX_TYPES.has(m.type) && m.width && m.height) {
    const { x, y } = m.points[0];
    const c = [
      { x, y },
      { x: x + m.width, y },
      { x: x + m.width, y: y + m.height },
      { x, y: y + m.height },
    ];
    for (let i = 0; i < 4; i++) push(c[i], c[(i + 1) % 4]);
    return out;
  }
  if (TWO_POINT_BOX_TYPES.has(m.type) && m.points.length >= 2) {
    const x1 = Math.min(m.points[0].x, m.points[1].x);
    const x2 = Math.max(m.points[0].x, m.points[1].x);
    const y1 = Math.min(m.points[0].y, m.points[1].y);
    const y2 = Math.max(m.points[0].y, m.points[1].y);
    const c = [
      { x: x1, y: y1 },
      { x: x2, y: y1 },
      { x: x2, y: y2 },
      { x: x1, y: y2 },
    ];
    // an ellipse is approximated by its box here; exact conic intersection is
    // not worth the complexity for a snap target
    for (let i = 0; i < 4; i++) push(c[i], c[(i + 1) % 4]);
    return out;
  }
  const closed = CLOSED_TYPES.has(m.type);
  const segCount = closed ? m.points.length : m.points.length - 1;
  for (let i = 0; i < segCount; i++) push(m.points[i], m.points[(i + 1) % m.points.length]);
  return out;
}

export function buildMarkupSegments(markups: Markup[]): Seg[] {
  const out: Seg[] = [];
  for (const m of markups) {
    if (m.type === "highlight") continue;
    for (const s of markupSegments(m)) out.push(s);
  }
  return out;
}

/** Where two segments cross, or null if they don't (parallel or disjoint). */
export function segmentCross(s: Seg, t: Seg): Point | null {
  const rx = s.bx - s.ax;
  const ry = s.by - s.ay;
  const ux = t.bx - t.ax;
  const uy = t.by - t.ay;
  const den = rx * uy - ry * ux;
  if (Math.abs(den) < 1e-9) return null; // parallel or degenerate
  const qpx = t.ax - s.ax;
  const qpy = t.ay - s.ay;
  const a = (qpx * uy - qpy * ux) / den;
  const b = (qpx * ry - qpy * rx) / den;
  if (a < 0 || a > 1 || b < 0 || b > 1) return null;
  return { x: s.ax + a * rx, y: s.ay + a * ry };
}

/** Uniform-grid index over segments, for finding the few edges near the cursor. */
export class SegmentIndex {
  readonly count: number;
  readonly truncated: boolean;
  private segs: Seg[];
  private cell: number;
  private grid = new Map<number, number[]>();
  private overflow: number[] = [];

  constructor(segs: Seg[], cell = 24, truncated = false) {
    this.segs = segs;
    this.cell = cell;
    this.count = segs.length;
    this.truncated = truncated;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      // stamp the segment into every cell its bounding box touches
      const x0 = Math.floor(Math.min(s.ax, s.bx) / cell);
      const x1 = Math.floor(Math.max(s.ax, s.bx) / cell);
      const y0 = Math.floor(Math.min(s.ay, s.by) / cell);
      const y1 = Math.floor(Math.max(s.ay, s.by) / cell);
      if (!isFinite(x0) || !isFinite(y1)) continue;
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 128) {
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

  near(p: Point, r: number): Seg[] {
    if (this.count === 0) return [];
    const cr = Math.max(1, Math.ceil(r / this.cell));
    const cx = Math.floor(p.x / this.cell);
    const cy = Math.floor(p.y / this.cell);
    const seen = new Set<number>();
    const out: Seg[] = [];
    for (let ix = cx - cr; ix <= cx + cr; ix++) {
      for (let iy = cy - cr; iy <= cy + cr; iy++) {
        const bucket = this.grid.get(gridKey(ix, iy));
        if (!bucket) continue;
        for (const i of bucket) {
          if (seen.has(i)) continue;
          seen.add(i);
          out.push(this.segs[i]);
        }
      }
    }
    for (let o = 0; o < this.overflow.length; o++) {
      const i = this.overflow[o];
      const s = this.segs[i];
      if (
        Math.min(s.ax, s.bx) - r <= p.x &&
        p.x <= Math.max(s.ax, s.bx) + r &&
        Math.min(s.ay, s.by) - r <= p.y &&
        p.y <= Math.max(s.ay, s.by) + r
      ) {
        out.push(s);
      }
    }
    return out;
  }
}

/** Extend a segment past `b` by `by` points, so a crossing registers just before it is reached. */
function extend(a: Point, b: Point, by: number): Seg {
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  if (d < 1e-6) return { ax: a.x, ay: a.y, bx: b.x, by: b.y, id: "" };
  const ux = (b.x - a.x) / d;
  const uy = (b.y - a.y) / d;
  return { ax: a.x, ay: a.y, bx: b.x + ux * by, by: b.y + uy * by, id: "" };
}

/**
 * Nearest crossing to `p` within `tol`: both where two existing edges cross each
 * other, and — when `draftFrom` is given — where the line currently being drawn
 * crosses an existing edge. The latter is what lets a line land exactly on the
 * point where it cuts another object.
 */
export function nearestIntersection(
  segs: Seg[],
  p: Point,
  tol: number,
  exclude: Set<string>,
  draftFrom?: Point,
): Point | null {
  const live = exclude.size ? segs.filter((s) => !s.id || !exclude.has(s.id)) : segs;
  let best: Point | null = null;
  let bestD = tol;

  const consider = (q: Point | null) => {
    if (!q) return;
    const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d < bestD) {
      bestD = d;
      best = q;
    }
  };

  // crossings of the in-progress segment with existing edges
  if (draftFrom) {
    const draft = extend(draftFrom, p, tol);
    for (const s of live) consider(segmentCross(draft, s));
  }

  // crossings between existing edges (cap the pair scan; `live` is already local)
  const n = Math.min(live.length, 60);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (live[i].id && live[i].id === live[j].id) continue; // same markup's own corners
      consider(segmentCross(live[i], live[j]));
    }
  }
  return best;
}

// ---------------------------------------------------------------- content targets

const gridKey = (ix: number, iy: number) => (ix + 0x8000) * 0x10000 + (iy + 0x8000);

/** Uniform-grid index over a large, static point cloud. */
export class PointIndex {
  readonly count: number;
  readonly truncated: boolean;
  private xs: Float64Array;
  private ys: Float64Array;
  private cell: number;
  private grid = new Map<number, number[]>();

  constructor(coords: ArrayLike<number>, cell = 16, truncated = false) {
    const n = coords.length >> 1;
    this.count = n;
    this.truncated = truncated;
    this.cell = cell;
    this.xs = new Float64Array(n);
    this.ys = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const x = coords[i * 2];
      const y = coords[i * 2 + 1];
      this.xs[i] = x;
      this.ys[i] = y;
      const k = gridKey(Math.floor(x / cell), Math.floor(y / cell));
      const bucket = this.grid.get(k);
      if (bucket) bucket.push(i);
      else this.grid.set(k, [i]);
    }
  }

  nearest(p: Point, tol: number): Point | null {
    if (this.count === 0) return null;
    const r = Math.max(1, Math.ceil(tol / this.cell));
    const cx = Math.floor(p.x / this.cell);
    const cy = Math.floor(p.y / this.cell);
    let best: Point | null = null;
    let bestD = tol;
    for (let ix = cx - r; ix <= cx + r; ix++) {
      for (let iy = cy - r; iy <= cy + r; iy++) {
        const bucket = this.grid.get(gridKey(ix, iy));
        if (!bucket) continue;
        for (const i of bucket) {
          const d = Math.hypot(this.xs[i] - p.x, this.ys[i] - p.y);
          if (d < bestD) {
            bestD = d;
            best = { x: this.xs[i], y: this.ys[i] };
          }
        }
      }
    }
    return best;
  }
}
