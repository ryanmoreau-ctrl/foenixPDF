/**
 * Freehand ink: thinning a pointer trail down to a stroke, and drawing it as a
 * smooth curve rather than the raw polyline it is stored as.
 *
 * Two rules make the pen behave, and both are here rather than in `PageView` so
 * the Rust appearance writer has one description to match (`annotate.rs`'s
 * `smooth_path`, which emits the cubic form of the same curve — a stroke that
 * curved on screen and came out faceted in every other PDF viewer would be the
 * obvious failure).
 *
 * 1. **Thin as you capture.** A pointer delivers events far faster than a hand
 *    can move, and every one of those points is carried in the markup JSON, in
 *    the XMP packet and in the appearance stream. Sampling by *screen* distance
 *    keeps the stroke as detailed as it looks — the same wobble drawn at 800%
 *    deserves more points than at 50%.
 * 2. **Draw through the midpoints.** Joining captured points directly shows
 *    every one of them as a corner. Running a quadratic through the midpoint of
 *    each pair, using the shared point as the control, is the standard
 *    whiteboard trick: C¹-continuous, no overshoot, and it needs nothing but the
 *    points themselves.
 */
import type { Point } from "../types";

/** Minimum travel between captured points, in CSS pixels on screen. */
export const INK_MIN_STEP_PX = 2;

/**
 * Should `p` be added to a stroke ending at `last`? `scale` is the view's
 * points-to-pixels factor, so the threshold is a constant on screen.
 */
export function inkShouldAppend(last: Point, p: Point, scale: number): boolean {
  const min = INK_MIN_STEP_PX / Math.max(scale, 0.01);
  return Math.hypot(p.x - last.x, p.y - last.y) >= min;
}

const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/**
 * SVG path for a stroke: a quadratic through the midpoints, with the captured
 * points as controls. A one-point stroke becomes a dot (a zero-length line,
 * which a round cap renders as a blob — that is what tapping the pen should
 * leave behind).
 */
export function inkPath(pts: Point[]): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y} L ${pts[0].x} ${pts[0].y}`;
  if (pts.length === 2) return `M ${pts[0].x} ${pts[0].y} L ${pts[1].x} ${pts[1].y}`;
  let d = `M ${pts[0].x} ${pts[0].y}`;
  // each interior point is a control; the curve passes through the midpoints
  for (let i = 1; i < pts.length - 1; i++) {
    const m = mid(pts[i], pts[i + 1]);
    d += ` Q ${pts[i].x} ${pts[i].y} ${m.x} ${m.y}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last.x} ${last.y}`;
  return d;
}
