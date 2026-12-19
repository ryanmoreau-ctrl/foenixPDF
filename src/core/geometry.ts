import type { Markup, Point } from "../types";
// textLayout reaches back here through measure; only functions cross, so the cycle is safe
import { boxLines, calloutBox, calloutLeaderEnds } from "./textLayout";
import { flagBoxSize } from "./flags";

export const dist = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

export function polylineLength(pts: Point[]): number {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]);
  return s;
}

/** Shoelace area of a closed polygon (absolute value). */
export function polygonArea(pts: Point[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s / 2);
}

export function centroid(pts: Point[]): Point {
  let x = 0,
    y = 0;
  for (const p of pts) {
    x += p.x;
    y += p.y;
  }
  return { x: x / pts.length, y: y / pts.length };
}

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function pointsBBox(pts: Point[]): BBox {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

/** Unpadded bounding box of a markup in its own unrotated space. */
export function rawMarkupBBox(m: Markup): BBox {
  if (m.points.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  let bb = pointsBBox(m.points);
  // Box markups: points[0] is top-left anchor, width/height define the box
  if (m.type === "flag") {
    const { w, h } = flagBoxSize(m);
    bb = { minX: m.points[0].x, minY: m.points[0].y, maxX: m.points[0].x + w, maxY: m.points[0].y + h };
  }
  if ((m.type === "textbox" || m.type === "image" || m.type === "snapshot" || m.type === "stamp" || m.type === "note" || m.type === "file-attachment" || m.type === "legend") && m.width && m.height) {
    const h = m.type === "textbox" ? Math.max(m.height, boxLines(m).length * m.fontSize * 1.25 + 6) : m.height;
    bb = { minX: m.points[0].x, minY: m.points[0].y, maxX: m.points[0].x + m.width, maxY: m.points[0].y + h };
  }
  if (m.type === "callout" && m.width && m.height && m.points.length >= 2) {
    const tl = m.points[m.points.length - 1];
    bb = pointsBBox([...m.points, ...(m.leaders ?? []).flat(), { x: tl.x + m.width, y: tl.y + m.height }]);
  }
  if (m.type === "cloudplus" && m.calloutBox) {
    const cb = m.calloutBox;
    bb = pointsBBox([...m.points, { x: cb.x, y: cb.y }, { x: cb.x + cb.w, y: cb.y + cb.h }]);
  }
  if (m.curves) {
    const cps = Object.values(m.curves);
    if (cps.length) {
      const cbb = pointsBBox(cps);
      bb = { minX: Math.min(bb.minX, cbb.minX), minY: Math.min(bb.minY, cbb.minY), maxX: Math.max(bb.maxX, cbb.maxX), maxY: Math.max(bb.maxY, cbb.maxY) };
    }
  }
  return bb;
}

/** Bounding box of a markup, accounting for box-type markups (textbox/image/note). */
export function markupBBox(m: Markup): BBox {
  if (m.points.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const bb = rawMarkupBBox(m);
  const pad = Math.max(2, m.lineWidth / 2) + (m.arrowEnd || m.arrowStart ? 6 : 0);
  return { minX: bb.minX - pad, minY: bb.minY - pad, maxX: bb.maxX + pad, maxY: bb.maxY + pad };
}

/**
 * Rotation is a *render* transform, not something baked into `points`.
 *
 * A markup's geometry is always stored unrotated and `rotation` turns it about
 * the centre of that geometry when it is drawn — which is the cheap way to keep
 * a rectangle a two-corner rectangle and an ellipse two numbers wide. The cost
 * is that every question asked in page coordinates ("is the pointer on it?",
 * "where does this handle go?") has to cross the same transform, and the three
 * places that did it each picked their own pivot: the renderer turned about the
 * centroid of the points, the rotate handle measured its angle about the centre
 * of the bounding box, and the selection chrome ignored rotation altogether. On
 * anything but a symmetric shape the first two disagree, so the shape crawled
 * away from the cursor as it was turned. The helpers below are the one answer;
 * nothing may re-derive it.
 */

/** A markup's own geometry, unpadded — the outline, or the box for box shapes. */
export function geometryBBox(m: Markup): BBox {
  const pts = outlinePoints(m);
  if (pts.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return pointsBBox(pts);
}

/** The point `rotation` turns a markup about: the centre of its geometry. */
export function rotationCenter(m: Markup): Point {
  const bb = geometryBBox(m);
  return { x: (bb.minX + bb.maxX) / 2, y: (bb.minY + bb.maxY) / 2 };
}

/** A page-space point in the markup's own unrotated space. */
export function toLocalPoint(m: Markup, p: Point): Point {
  return m.rotation ? rotatePoint(p, rotationCenter(m), -m.rotation) : p;
}

/** Points of the markup's own geometry, where they land on the page. */
export function toWorldPoints(m: Markup, pts: Point[]): Point[] {
  if (!m.rotation) return pts;
  const c = rotationCenter(m);
  return pts.map((p) => rotatePoint(p, c, m.rotation));
}

/**
 * A markup's outline where it lands on the page — `outlinePoints` turned by its
 * rotation. What anything *reporting* a markup's position wants; `outlinePoints`
 * itself stays the unturned geometry the shape is stored and edited as.
 */
export function drawnOutline(m: Markup): Point[] {
  return toWorldPoints(m, outlinePoints(m));
}

/**
 * The axis-aligned box the markup actually occupies on the page, rotation and
 * stroke padding included. `markupBBox` is the *unrotated* box the shape is
 * drawn from — right for placing selection handles, which are drawn inside the
 * same rotation, and wrong for anything asking what area the mark covers.
 */
export function drawnBBox(m: Markup): BBox {
  const bb = markupBBox(m);
  if (!m.rotation) return bb;
  const c = rotationCenter(m);
  return pointsBBox(
    [
      { x: bb.minX, y: bb.minY },
      { x: bb.maxX, y: bb.minY },
      { x: bb.maxX, y: bb.maxY },
      { x: bb.minX, y: bb.maxY },
    ].map((p) => rotatePoint(p, c, m.rotation)),
  );
}

/** Unpadded axis-aligned box the markup occupies on the page, rotation included. */
export function drawnGeomBBox(m: Markup): BBox {
  const bb = rawMarkupBBox(m);
  if (!m.rotation) return bb;
  const c = rotationCenter(m);
  return pointsBBox(
    [
      { x: bb.minX, y: bb.minY },
      { x: bb.maxX, y: bb.minY },
      { x: bb.maxX, y: bb.maxY },
      { x: bb.minX, y: bb.maxY },
    ].map((p) => rotatePoint(p, c, m.rotation)),
  );
}

export function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return dist(p, a);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return dist(p, { x: a.x + t * dx, y: a.y + t * dy });
}

/** Markups stored as a two-point bounding box rather than a real vertex list. */
const BOX_SHAPES = new Set([
  "rectangle", "ellipse", "highlight", "textbox", "image", "snapshot", "stamp", "note", "measure-radius", "callout",
  "hyperlink", "file-attachment", "legend", "redact", "flag",
]);
/** Markups whose outline encloses an area. */
const CLOSED_SHAPES = new Set([
  "rectangle", "ellipse", "polygon", "cloud", "cloudplus", "measure-area", "measure-perimeter",
  "measure-volume", "dynamic-fill", "highlight", "space", "redact", "hyperlink",
]);

/**
 * The vertex list describing a markup's outline, in page points. Shapes held as
 * a bounding-box pair are expanded to their four corners (clockwise from
 * top-left) so a consumer gets real geometry rather than an opaque pair.
 */
export function outlinePoints(m: Markup): Point[] {
  const pts = m.points;
  if (BOX_SHAPES.has(m.type)) {
    if (pts.length < 2) {
      // boxes sized by width/height rather than a second corner (note, stamp, image, flag)
      if (pts.length === 1 && m.type === "flag") {
        const { w, h } = flagBoxSize(m);
        const { x, y } = pts[0];
        return [
          { x, y },
          { x: x + w, y },
          { x: x + w, y: y + h },
          { x, y: y + h },
        ];
      }
      if (pts.length === 1 && m.width && m.height) {
        const { x, y } = pts[0];
        return [
          { x, y },
          { x: x + m.width, y },
          { x: x + m.width, y: y + m.height },
          { x, y: y + m.height },
        ];
      }
      return pts;
    }
    const x1 = Math.min(pts[0].x, pts[1].x);
    const y1 = Math.min(pts[0].y, pts[1].y);
    const x2 = Math.max(pts[0].x, pts[1].x);
    const y2 = Math.max(pts[0].y, pts[1].y);
    return [
      { x: x1, y: y1 },
      { x: x2, y: y1 },
      { x: x2, y: y2 },
      { x: x1, y: y2 },
    ];
  }
  return pts;
}

/** Whether a markup encloses an area worth reporting. */
export function enclosesArea(m: Markup): boolean {
  return CLOSED_SHAPES.has(m.type) && outlinePoints(m).length >= 3;
}

/**
 * Enclosed area in square page points. Ellipses use the true πab rather than the
 * polygon area of their bounding box.
 */
export function outlineArea(m: Markup): number {
  if (!enclosesArea(m)) return 0;
  const pts = outlinePoints(m);
  if (m.type === "ellipse") {
    const rx = (pts[1].x - pts[0].x) / 2;
    const ry = (pts[2].y - pts[1].y) / 2;
    return Math.PI * Math.abs(rx) * Math.abs(ry);
  }
  return polygonArea(pts);
}

/**
 * Constrain `p` to the nearest principal axis through `from` — the ortho lock
 * every drawing package binds to Shift. `square` instead forces equal run and
 * rise, which is what the same modifier means for box-shaped tools.
 */
export function constrainOrtho(from: Point, p: Point, square = false): Point {
  const dx = p.x - from.x;
  const dy = p.y - from.y;
  if (square) {
    const s = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: from.x + (dx < 0 ? -s : s), y: from.y + (dy < 0 ? -s : s) };
  }
  return Math.abs(dx) >= Math.abs(dy) ? { x: p.x, y: from.y } : { x: from.x, y: p.y };
}

/** Project point p onto segment a-b (clamped to the segment). */
export function projectOnSegment(p: Point, a: Point, b: Point): Point {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return { ...a };
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return { x: a.x + t * dx, y: a.y + t * dy };
}

export function pointInPolygon(p: Point, pts: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x,
      yi = pts[i].y;
    const xj = pts[j].x,
      yj = pts[j].y;
    const intersect = yi > p.y !== yj > p.y && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Do segments a1-a2 and b1-b2 cross? Touching counts. */
export function segmentsIntersect(a1: Point, a2: Point, b1: Point, b2: Point): boolean {
  const cross = (o: Point, p: Point, q: Point) => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
  const d1 = cross(b1, b2, a1);
  const d2 = cross(b1, b2, a2);
  const d3 = cross(a1, a2, b1);
  const d4 = cross(a1, a2, b2);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  // collinear-and-overlapping endpoints
  const on = (o: Point, p: Point, q: Point) =>
    Math.min(o.x, p.x) <= q.x && q.x <= Math.max(o.x, p.x) && Math.min(o.y, p.y) <= q.y && q.y <= Math.max(o.y, p.y);
  return (d1 === 0 && on(b1, b2, a1)) || (d2 === 0 && on(b1, b2, a2)) || (d3 === 0 && on(a1, a2, b1)) || (d4 === 0 && on(a1, a2, b2));
}

/**
 * Every point that defines where a markup sits: its outline, plus the leader
 * legs a callout hangs off. Selection reasons about these rather than the
 * bounding box, so a diagonal line is not caught by a marquee its box overlaps
 * but its stroke misses.
 */
export function selectionPoints(m: Markup): Point[] {
  const pts = outlinePoints(m);
  const leaders = (m.leaders ?? []).flat();
  return toWorldPoints(m, leaders.length ? [...pts, ...leaders] : pts);
}

/** The segments of a markup's outline, closing the loop for closed shapes. */
function selectionSegments(m: Markup): [Point, Point][] {
  const segs: [Point, Point][] = [];
  const push = (pts: Point[], close: boolean) => {
    for (let i = 1; i < pts.length; i++) segs.push([pts[i - 1], pts[i]]);
    if (close && pts.length > 2) segs.push([pts[pts.length - 1], pts[0]]);
  };
  push(toWorldPoints(m, outlinePoints(m)), CLOSED_SHAPES.has(m.type) || BOX_SHAPES.has(m.type));
  for (const leg of m.leaders ?? []) push(toWorldPoints(m, leg), false);
  return segs;
}

const inRect = (p: Point, r: BBox) => p.x >= r.minX && p.x <= r.maxX && p.y >= r.minY && p.y <= r.maxY;

const rectCorners = (r: BBox): Point[] => [
  { x: r.minX, y: r.minY },
  { x: r.maxX, y: r.minY },
  { x: r.maxX, y: r.maxY },
  { x: r.minX, y: r.maxY },
];

/**
 * Window selection: is the markup *entirely* inside the rectangle? This is the
 * strict left-to-right drag — nothing partly outside the box is picked up.
 */
export function rectContainsMarkup(m: Markup, r: BBox): boolean {
  const pts = selectionPoints(m);
  return pts.length > 0 && pts.every((p) => inRect(p, r));
}

/**
 * Crossing selection: does the markup touch the rectangle at all? True when it
 * is inside, when its outline crosses an edge, or when the rectangle is drawn
 * wholly within a closed shape.
 */
export function rectCrossesMarkup(m: Markup, r: BBox): boolean {
  const bb = drawnBBox(m);
  if (bb.maxX < r.minX || bb.minX > r.maxX || bb.maxY < r.minY || bb.minY > r.maxY) return false;

  const pts = selectionPoints(m);
  if (pts.some((p) => inRect(p, r))) return true;

  const corners = rectCorners(r);
  for (const [a, b] of selectionSegments(m)) {
    for (let i = 0; i < 4; i++) {
      if (segmentsIntersect(a, b, corners[i], corners[(i + 1) % 4])) return true;
    }
  }
  // marquee drawn entirely inside a closed shape
  if (CLOSED_SHAPES.has(m.type) && pts.length >= 3 && corners.every((c) => pointInPolygon(c, pts))) return true;
  return false;
}

/**
 * Whether `pts` encloses a non-degenerate area (at least three non-collinear
 * points spanning at least 0.5pt on both axes). Uses collinearity rather than
 * signed shoelace area so self-intersecting polygons (e.g. a symmetric figure-8)
 * are still accepted.
 */
export function polygonHasArea(pts: Point[]): boolean {
  if (pts.length < 3) return false;
  const bb = pointsBBox(pts);
  if (bb.maxX - bb.minX < 0.5 || bb.maxY - bb.minY < 0.5) return false;
  const p0 = pts[0];
  const p1 = pts.find((q) => dist(p0, q) > 0.5);
  if (!p1) return false;
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  return pts.some((q) => Math.abs((q.x - p0.x) * dy - (q.y - p0.y) * dx) > 0.5);
}

/** Whether an axis-aligned box `r` overlaps a closed polygon `poly` at all. */
export function rectIntersectsPoly(r: BBox, poly: Point[]): boolean {
  if (poly.length < 3) return false;
  const pbb = pointsBBox(poly);
  if (r.maxX < pbb.minX || r.minX > pbb.maxX || r.maxY < pbb.minY || r.minY > pbb.maxY) return false;
  if (poly.some((p) => inRect(p, r))) return true;
  const corners = rectCorners(r);
  if (corners.some((c) => pointInPolygon(c, poly))) return true;
  for (let i = 0; i < 4; i++) {
    const a1 = corners[i];
    const a2 = corners[(i + 1) % 4];
    for (let j = 0; j < poly.length; j++) {
      if (segmentsIntersect(a1, a2, poly[j], poly[(j + 1) % poly.length])) return true;
    }
  }
  return false;
}

const POLY_EXACT_TYPES = new Set<string>([
  "line", "polyline", "dimension", "leader", "measure-length", "measure-polylength", "measure-angle",
  "pen", "highlighter", "rectangle", "polygon", "measure-area", "measure-perimeter", "measure-volume",
  "dynamic-fill", "highlight",
]);

/**
 * Whether markup `m` overlaps a closed polygon `poly` — used by polygon
 * Snapshot to skip markups sitting in cutaway corners outside the polygon while
 * conservatively keeping anything whose stroke, arcs or box can paint inside it.
 */
export function polyCrossesMarkup(m: Markup, poly: Point[]): boolean {
  if (poly.length < 3) return false;
  const bb = drawnBBox(m);
  if (!rectIntersectsPoly(bb, poly)) return false;
  if (!POLY_EXACT_TYPES.has(m.type)) return true;

  const pts = selectionPoints(m);
  if (pts.some((p) => pointInPolygon(p, poly))) return true;

  const segs = selectionSegments(m);
  for (const [a, b] of segs) {
    for (let i = 0; i < poly.length; i++) {
      if (segmentsIntersect(a, b, poly[i], poly[(i + 1) % poly.length])) return true;
    }
  }
  if (CLOSED_SHAPES.has(m.type) && pts.length >= 3 && pointInPolygon(poly[0], pts)) return true;

  // Keep strokes/arrows whose width reaches inside the polygon even if their
  // centreline stays just outside.
  const pad = Math.max(2, m.lineWidth / 2) + (m.arrowStart || m.arrowEnd ? 8 : 0);
  for (const v of poly) {
    for (const [a, b] of segs) {
      if (distToSegment(v, a, b) <= pad) return true;
    }
  }
  for (const p of pts) {
    for (let i = 0; i < poly.length; i++) {
      if (distToSegment(p, poly[i], poly[(i + 1) % poly.length]) <= pad) return true;
    }
  }
  return false;
}

/** Hit-test a markup against a point (coords in PDF points). tol in points. */
/**
 * Whether `p0` hits the markup. With `linesOnly`, only its lines count — an
 * outline, a stroke, a leader — and not a filled interior or a box markup's
 * body, which is how a click on a line beats a fill drawn over it
 * (PageView's `hitMarkup`).
 */
/** Distance from point `p` to a quadratic Bezier curve `a -> ctrl -> b` (sampled). */
function distToQuadCurve(p: Point, a: Point, ctrl: Point, b: Point): number {
  const N = 16;
  let best = Infinity;
  let prev = a;
  for (let i = 1; i <= N; i++) {
    const t = i / N;
    const u = 1 - t;
    const cur = {
      x: u * u * a.x + 2 * u * t * ctrl.x + t * t * b.x,
      y: u * u * a.y + 2 * u * t * ctrl.y + t * t * b.y,
    };
    best = Math.min(best, distToSegment(p, prev, cur));
    prev = cur;
  }
  return best;
}

function pointInAnyHole(p: Point, cutouts?: Point[][]): boolean {
  if (!cutouts?.length) return false;
  return cutouts.some((h) => h.length >= 3 && pointInPolygon(p, h));
}

export function hitTest(m: Markup, p0: Point, tol = 4, linesOnly = false): boolean {
  const t = tol + m.lineWidth / 2;
  // Everything below reasons about the shape as it was *drawn*; `rotation` is
  // applied on render. Turning the probe backwards is the whole of what a
  // rotated shape needs to stay clickable — see `toLocalPoint`.
  const p = toLocalPoint(m, p0);
  const bb = markupBBox(m);
  if (p.x < bb.minX - t || p.x > bb.maxX + t || p.y < bb.minY - t || p.y > bb.maxY + t) return false;
  switch (m.type) {
    case "textbox":
    case "image":
    case "snapshot":
    case "stamp":
    case "note":
    case "file-attachment":
    case "legend":
    case "flag":
      return !linesOnly; // inside bbox
    case "measure-count": {
      // Hit-test each individual count marker (so a grouped count spanning the sheet
      // never swallows clicks in the empty space between its markers!)
      const r = Math.max(8, m.fontSize * 0.9) + tol;
      return m.points.some((pt) => dist(p, pt) <= r);
    }
    case "rectangle":
    case "measure-area":
    case "measure-perimeter":
    case "measure-volume":
    case "polygon":
    case "cloud":
    case "cloudplus":
    case "dynamic-fill":
    case "highlight":
    case "hyperlink":
    case "redact":
    case "space":
    {
      // Cloud+ also owns an attached callout box and leader line
      if (m.type === "cloudplus" && m.calloutBox) {
        const cb = m.calloutBox;
        if (!linesOnly && p.x >= cb.x && p.x <= cb.x + cb.w && p.y >= cb.y && p.y <= cb.y + cb.h) {
          return true;
        }
        const cbCorners = [
          { x: cb.x, y: cb.y },
          { x: cb.x + cb.w, y: cb.y },
          { x: cb.x + cb.w, y: cb.y + cb.h },
          { x: cb.x, y: cb.y + cb.h },
        ];
        if (cbCorners.some((a, i) => distToSegment(p, a, cbCorners[(i + 1) % 4]) <= t)) return true;
      }
      const ring = outlinePoints(m);
      if (
        !linesOnly &&
        (m.fillColor || isClosedMeasure(m) || m.type === "hyperlink" || m.type === "redact" || m.type === "space") &&
        ring.length >= 3 &&
        pointInPolygon(p, ring) &&
        !pointInAnyHole(p, m.cutouts)
      ) {
        return true;
      }
      // Check cutout hole perimeters so edges of cutouts can also be clicked
      if (m.cutouts?.some((h) => h.length >= 3 && h.some((a, i) => distToSegment(p, a, h[(i + 1) % h.length]) <= t))) {
        return true;
      }
      return ring.some((a, i) => {
        const b = ring[(i + 1) % ring.length];
        const ctrl = m.curves?.[String(i)];
        return ctrl ? distToQuadCurve(p, a, ctrl, b) <= t : distToSegment(p, a, b) <= t;
      });
    }
    case "ellipse":
    case "measure-radius": {
      const cx = (m.points[0].x + m.points[1].x) / 2;
      const cy = (m.points[0].y + m.points[1].y) / 2;
      const rx = Math.abs(m.points[1].x - m.points[0].x) / 2 || 1;
      const ry = Math.abs(m.points[1].y - m.points[0].y) / 2 || 1;
      const v = ((p.x - cx) ** 2) / (rx * rx) + ((p.y - cy) ** 2) / (ry * ry);
      if (!linesOnly && m.fillColor && v <= 1) return true;
      return Math.abs(v - 1) * Math.min(rx, ry) <= t * 1.5;
    }
    case "callout": {
      if (m.points.length < 2) return false;
      const box = calloutBox(m);
      if (linesOnly) {
        const corners = [
          { x: box.minX, y: box.minY },
          { x: box.maxX, y: box.minY },
          { x: box.maxX, y: box.maxY },
          { x: box.minX, y: box.maxY },
        ];
        for (let i = 0; i < 4; i++) {
          if (distToSegment(p, corners[i], corners[(i + 1) % 4]) <= t) return true;
        }
      } else if (p.x >= box.minX && p.x <= box.maxX && p.y >= box.minY && p.y <= box.maxY) {
        return true;
      }
      const primary = m.points.slice(0, -1);
      for (const leader of [primary, ...(m.leaders ?? [])]) {
        if (leader.length === 0) continue;
        const tip = leader[0];
        const knees = leader.slice(1);
        const { anchor, knee } = calloutLeaderEnds(m, tip);
        const path = [tip, ...(knees.length ? knees : [knee]), anchor];
        for (let i = 1; i < path.length; i++) {
          if (distToSegment(p, path[i - 1], path[i]) <= t) return true;
        }
      }
      return false;
    }
    case "dimension": {
      if (m.points.length < 2) return false;
      if (m.points.length >= 3) {
        const [a, b, off] = m.points;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        const signed = (off.x - a.x) * nx + (off.y - a.y) * ny;
        const da = { x: a.x + nx * signed, y: a.y + ny * signed };
        const db = { x: b.x + nx * signed, y: b.y + ny * signed };
        return (
          distToSegment(p, da, db) <= t ||
          distToSegment(p, a, da) <= t ||
          distToSegment(p, b, db) <= t
        );
      }
      return distToSegment(p, m.points[0], m.points[1]) <= t;
    }
    default: {
      // open shapes: line/polyline/leader/underline/etc. (supports curved edges too)
      if (m.points.length === 1) return dist(p, m.points[0]) <= t * 2;
      for (let i = 1; i < m.points.length; i++) {
        const ctrl = m.curves?.[String(i - 1)];
        const d = ctrl
          ? distToQuadCurve(p, m.points[i - 1], ctrl, m.points[i])
          : distToSegment(p, m.points[i - 1], m.points[i]);
        if (d <= t) return true;
      }
      return false;
    }
  }
}

function isClosedMeasure(m: Markup): boolean {
  return m.type === "measure-area" || m.type === "measure-volume" || m.type === "dynamic-fill";
}

/** Closed shapes whose interior can be grabbed even when they carry no fill. */
const INTERIOR_TYPES = new Set<string>([
  "polygon",
  "cloud",
  "cloudplus",
  "rectangle",
  "ellipse",
  "measure-area",
  "measure-perimeter",
  "measure-volume",
  "measure-radius",
  "dynamic-fill",
  "space",
  "redact",
  "hyperlink",
  "legend",
]);

/**
 * Is `p` inside the closed area of `m`, ignoring fill? Used as a second-pass
 * hit test so an unfilled polygon can still be grabbed by clicking inside it —
 * outline hits are tested first so shapes stacked underneath stay reachable.
 */
export function hitTestInterior(m: Markup, p0: Point): boolean {
  if (!INTERIOR_TYPES.has(m.type) || m.points.length < 2) return false;
  const p = toLocalPoint(m, p0);
  const bb = markupBBox(m);
  if (p.x < bb.minX || p.x > bb.maxX || p.y < bb.minY || p.y > bb.maxY) return false;
  if (m.type === "ellipse" || m.type === "measure-radius") {
    const cx = (m.points[0].x + m.points[1].x) / 2;
    const cy = (m.points[0].y + m.points[1].y) / 2;
    const rx = Math.abs(m.points[1].x - m.points[0].x) / 2 || 1;
    const ry = Math.abs(m.points[1].y - m.points[0].y) / 2 || 1;
    return ((p.x - cx) ** 2) / (rx * rx) + ((p.y - cy) ** 2) / (ry * ry) <= 1;
  }
  if (m.type === "rectangle" || m.type === "hyperlink" || m.type === "redact") {
    const x1 = Math.min(m.points[0].x, m.points[1].x);
    const x2 = Math.max(m.points[0].x, m.points[1].x);
    const y1 = Math.min(m.points[0].y, m.points[1].y);
    const y2 = Math.max(m.points[0].y, m.points[1].y);
    return p.x >= x1 && p.x <= x2 && p.y >= y1 && p.y <= y2;
  }
  if (m.type === "legend" && m.points.length >= 1) {
    return p.x >= bb.minX && p.x <= bb.maxX && p.y >= bb.minY && p.y <= bb.maxY;
  }
  return m.points.length >= 3 && pointInPolygon(p, m.points) && !pointInAnyHole(p, m.cutouts);
}

/**
 * Top-left corner for a `w`×`h` box centred on `at`, kept inside a `pw`×`ph`
 * page. A box bigger than the page starts at the corner.
 *
 * Everything pasted under the cursor goes through this: centring is what makes
 * the paste land where you are pointing, and the clamp is what stops a large
 * paste near an edge from ending up mostly — sometimes entirely — off the sheet,
 * where it is invisible and awkward to drag back.
 */
export function centreBoxIn(pw: number, ph: number, at: Point, w: number, h: number): Point {
  const clamp = (v: number, span: number, limit: number) => (span >= limit ? 0 : Math.min(Math.max(0, v), limit - span));
  return { x: clamp(at.x - w / 2, w, pw), y: clamp(at.y - h / 2, h, ph) };
}

/**
 * Markups that are mirrored by Flip Horizontal / Flip Vertical: everything
 * whose geometry is its points. Text, stamps, notes, pictures, counts and
 * callouts are left alone — mirrored lettering is never what anyone wants, and
 * a one-anchor box has nothing to mirror.
 */
const NOT_MIRRORABLE = new Set<string>(["textbox", "callout", "note", "stamp", "image", "snapshot", "measure-count", "flag"]);

export function canMirror(m: Markup): boolean {
  return !NOT_MIRRORABLE.has(m.type) && !m.locked && m.points.length > 0;
}

/**
 * Mirror a markup across a line on the page: `axis` "h" flips left↔right about
 * the vertical line x = `at`, "v" flips top↔bottom about y = `at`.
 *
 * Mirroring the stored points about the world axis and negating `rotation` is
 * exact for a turned markup too: the pivot (`rotationCenter`, the centre of
 * the geometry's box) mirrors with the points, and M·R(θ) = R(−θ)·M. A cloud's
 * bumps are arcs swept one fixed way round its points, so a mirrored cloud has
 * its points reversed as well, or every bump would turn inward.
 */
export function mirrorMarkup(m: Markup, axis: "h" | "v", at: number): Markup {
  const flip = (p: Point): Point => (axis === "h" ? { x: 2 * at - p.x, y: p.y } : { x: p.x, y: 2 * at - p.y });
  let points = m.points.map(flip);
  if (m.type === "cloud" || m.type === "cloudplus") points = points.reverse();
  const out: Markup = { ...m, points, rotation: m.rotation ? -m.rotation : m.rotation };
  if (m.cutouts) out.cutouts = m.cutouts.map((h) => h.map(flip));
  if (m.curves) {
    const c: Record<string, Point> = {};
    for (const [k, p] of Object.entries(m.curves)) c[k] = flip(p);
    out.curves = c;
  }
  if (m.calloutBox) {
    const cb = m.calloutBox;
    const tl = flip({ x: cb.x, y: cb.y });
    const br = flip({ x: cb.x + cb.w, y: cb.y + cb.h });
    out.calloutBox = {
      x: Math.min(tl.x, br.x),
      y: Math.min(tl.y, br.y),
      w: cb.w,
      h: cb.h,
    };
  }
  if (m.labelPos) out.labelPos = flip(m.labelPos);
  return out;
}

/** The line a selection is mirrored about: the middle of what it covers on the page. */
export function mirrorAxis(ms: Markup[], axis: "h" | "v"): number {
  const bb = pointsBBox(ms.flatMap((m) => drawnOutline(m)));
  return axis === "h" ? (bb.minX + bb.maxX) / 2 : (bb.minY + bb.maxY) / 2;
}

export function translateMarkup(m: Markup, dx: number, dy: number): Markup {
  const out: Markup = { ...m, points: m.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) };
  if (m.leaders) out.leaders = m.leaders.map((l) => l.map((p) => ({ x: p.x + dx, y: p.y + dy })));
  if (m.cutouts) out.cutouts = m.cutouts.map((h) => h.map((p) => ({ x: p.x + dx, y: p.y + dy })));
  if (m.curves) {
    const c: Record<string, Point> = {};
    for (const [k, p] of Object.entries(m.curves)) c[k] = { x: p.x + dx, y: p.y + dy };
    out.curves = c;
  }
  if (m.calloutBox) out.calloutBox = { ...m.calloutBox, x: m.calloutBox.x + dx, y: m.calloutBox.y + dy };
  if (m.labelPos) out.labelPos = { x: m.labelPos.x + dx, y: m.labelPos.y + dy };
  return out;
}

/**
 * Move only a callout's text box (`points[last]`), leaving every leader tip
 * (and any bent knee) pinned where it points on the drawing.
 */
export function translateCalloutBox(m: Markup, dx: number, dy: number): Markup {
  if (m.type !== "callout" || m.points.length < 2) return translateMarkup(m, dx, dy);
  const delta = m.rotation ? rotatePoint({ x: dx, y: dy }, { x: 0, y: 0 }, -m.rotation) : { x: dx, y: dy };
  const last = m.points.length - 1;
  return {
    ...m,
    points: m.points.map((p, i) => (i === last ? { x: p.x + delta.x, y: p.y + delta.y } : p)),
  };
}

/** Scale markup points so that oldBBox maps to newBBox (relative to anchor = opposite corner). */
export function scaleMarkup(m: Markup, from: BBox, to: BBox): Markup {
  const fw = from.maxX - from.minX || 1;
  const fh = from.maxY - from.minY || 1;
  const sx = (to.maxX - to.minX) / fw;
  const sy = (to.maxY - to.minY) / fh;
  const map = (p: Point): Point => ({
    x: to.minX + (p.x - from.minX) * sx,
    y: to.minY + (p.y - from.minY) * sy,
  });
  const out: Markup = { ...m, points: m.points.map(map) };
  if (m.leaders) out.leaders = m.leaders.map((l) => l.map(map));
  if (m.cutouts) out.cutouts = m.cutouts.map((h) => h.map(map));
  if (m.curves) {
    const c: Record<string, Point> = {};
    for (const [k, p] of Object.entries(m.curves)) c[k] = map(p);
    out.curves = c;
  }
  if (m.calloutBox) {
    const tl = map({ x: m.calloutBox.x, y: m.calloutBox.y });
    out.calloutBox = { x: tl.x, y: tl.y, w: Math.max(20, m.calloutBox.w * sx), h: Math.max(16, m.calloutBox.h * sy) };
  }
  if (m.labelPos) out.labelPos = map(m.labelPos);
  if (m.type === "flag") {
    const sz = flagBoxSize(m);
    out.width = Math.max(36, sz.w * sx);
    out.height = Math.max(26, sz.h * sy);
  } else {
    if (m.width != null) out.width = Math.max(4, m.width * sx);
    if (m.height != null) out.height = Math.max(4, m.height * sy);
  }
  return out;
}

export function rotatePoint(p: Point, c: Point, deg: number): Point {
  const r = (deg * Math.PI) / 180;
  const cos = Math.cos(r),
    sin = Math.sin(r);
  const dx = p.x - c.x,
    dy = p.y - c.y;
  return { x: c.x + dx * cos - dy * sin, y: c.y + dx * sin + dy * cos };
}

/** Angle (degrees) at vertex b formed by a-b-c. */
export function angleAt(a: Point, b: Point, c: Point): number {
  const v1 = { x: a.x - b.x, y: a.y - b.y };
  const v2 = { x: c.x - b.x, y: c.y - b.y };
  const dot = v1.x * v2.x + v1.y * v2.y;
  const m1 = Math.hypot(v1.x, v1.y);
  const m2 = Math.hypot(v2.x, v2.y);
  if (m1 === 0 || m2 === 0) return 0;
  const cos = Math.min(1, Math.max(-1, dot / (m1 * m2)));
  return (Math.acos(cos) * 180) / Math.PI;
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const v = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(v, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
