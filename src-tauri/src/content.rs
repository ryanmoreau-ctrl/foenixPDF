//! Content-stream editing: parse a page's operator stream, track the CTM, and
//! keep, clip or drop the marking operations that fall in a region.
//!
//! This is the shared foundation for Snapshot (keep what is inside, as a Form
//! XObject), Erase Content (drop what is inside) and Cut Content (both). Working
//! at the operator level is what preserves vector and text fidelity — a
//! rasterised crop would throw away everything that makes the result useful.
//!
//! ## A marking is not all-or-nothing
//!
//! This used to decide each marking by its **bounding box**, whole: a path whose
//! box met the region was dropped entirely. On a drawing that is exactly the
//! wrong unit to work in — a grid line runs the width of the sheet, a wall runs
//! the length of the building, a dimension string runs past both — so erasing a
//! small square took out lines and words a long way outside it: "it erases
//! pieces of the PDF outside the selection area". Two things fix that, and both
//! are what the tool is measured against:
//!
//! * **Geometry decides, not the box.** Curves are flattened and segments are
//!   clipped against the region, so a diagonal whose box covers the region but
//!   whose line never enters it stays. A fill counts only when the region is
//!   really inside the filled area.
//! * **A marking that straddles the edge is split.** Text is split glyph by
//!   glyph — the words inside go, the rest of the line stays, and the advance is
//!   preserved so nothing after it shifts. A path, form or image cannot be split
//!   without redrawing it, so it is wrapped in a clip that excludes the region:
//!   what is inside stops painting, what is outside is untouched, pixel for
//!   pixel.
//!
//! Content **fully inside** the region is still deleted outright, operator and
//! all — the promise that Erase is a removal and not a hide holds for everything
//! the user actually selected. A marking that straddles the edge keeps its
//! geometry in the file behind the clip, because the alternative is redrawing
//! someone's drawing; the text inside such a run is genuinely gone either way,
//! since text is split rather than clipped.
//!
//! Coordinates here are PDF user space (origin bottom-left, y up). Callers
//! working in the app's top-left/y-down space convert at the boundary.

use crate::content_edit::FontInfo;
use lopdf::content::{Content, Operation};
use lopdf::{Document, Object, ObjectId, StringFormat};
use std::collections::HashSet;
use std::rc::Rc;

/// A rectangle in PDF user space.
#[derive(Debug, Clone, Copy)]
pub struct Rect {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

impl Rect {
    pub fn normalised(self) -> Rect {
        Rect {
            x0: self.x0.min(self.x1),
            y0: self.y0.min(self.y1),
            x1: self.x0.max(self.x1),
            y1: self.y0.max(self.y1),
        }
    }
    /// Any overlap at all, which is what decides whether a marking is affected.
    pub fn intersects(&self, o: &Rect) -> bool {
        !(o.x1 < self.x0 || o.x0 > self.x1 || o.y1 < self.y0 || o.y0 > self.y1)
    }
    pub fn contains_point(&self, x: f64, y: f64) -> bool {
        x >= self.x0 && x <= self.x1 && y >= self.y0 && y <= self.y1
    }
    fn corners(&self) -> [(f64, f64); 4] {
        [(self.x0, self.y0), (self.x1, self.y0), (self.x1, self.y1), (self.x0, self.y1)]
    }
    fn union(&self, o: &Rect) -> Rect {
        Rect { x0: self.x0.min(o.x0), y0: self.y0.min(o.y0), x1: self.x1.max(o.x1), y1: self.y1.max(o.y1) }
    }
    fn inflated(&self, by: f64) -> Rect {
        Rect { x0: self.x0 - by, y0: self.y0 - by, x1: self.x1 + by, y1: self.y1 + by }
    }
}

/// A region in PDF user space: either an axis-aligned rectangle or a closed
/// polygon (at least three vertices).
#[derive(Debug, Clone)]
pub enum Region {
    Rect(Rect),
    Polygon { pts: Vec<(f64, f64)>, bbox: Rect },
}

impl Region {
    pub fn rect(r: Rect) -> Self {
        Region::Rect(r.normalised())
    }

    pub fn polygon(pts: Vec<(f64, f64)>) -> Option<Self> {
        if pts.len() < 3 {
            return None;
        }
        let mut x0 = f64::INFINITY;
        let mut y0 = f64::INFINITY;
        let mut x1 = f64::NEG_INFINITY;
        let mut y1 = f64::NEG_INFINITY;
        for &(x, y) in &pts {
            x0 = x0.min(x);
            y0 = y0.min(y);
            x1 = x1.max(x);
            y1 = y1.max(y);
        }
        Some(Region::Polygon { pts, bbox: Rect { x0, y0, x1, y1 } })
    }

    pub fn bounds(&self) -> Rect {
        match self {
            Region::Rect(r) => *r,
            Region::Polygon { bbox, .. } => *bbox,
        }
    }

    pub fn contains_point(&self, x: f64, y: f64) -> bool {
        match self {
            Region::Rect(r) => r.contains_point(x, y),
            Region::Polygon { pts, bbox } => bbox.contains_point(x, y) && poly_contains_point(pts, (x, y)),
        }
    }

    fn seg_hits(&self, a: (f64, f64), b: (f64, f64)) -> bool {
        match self {
            Region::Rect(r) => seg_hits(a, b, r),
            Region::Polygon { pts, bbox } => {
                if !seg_hits(a, b, bbox) {
                    return false;
                }
                if self.contains_point(a.0, a.1) || self.contains_point(b.0, b.1) {
                    return true;
                }
                let n = pts.len();
                for i in 0..n {
                    if segs_intersect(a, b, pts[i], pts[(i + 1) % n]) {
                        return true;
                    }
                }
                false
            }
        }
    }

    /// True if segment `a`→`b` crosses or touches the boundary of the region.
    fn seg_crosses_boundary(&self, a: (f64, f64), b: (f64, f64)) -> bool {
        match self {
            Region::Rect(_) => false, // convex: all vertices inside implies no boundary crossing
            Region::Polygon { pts, .. } => {
                let n = pts.len();
                for i in 0..n {
                    if segs_intersect(a, b, pts[i], pts[(i + 1) % n]) {
                        return true;
                    }
                }
                false
            }
        }
    }

    /// One point belonging to the region, used once boundary disjointness is
    /// established to ask whether a filled shape wholly surrounds it.
    fn sample_point(&self) -> (f64, f64) {
        match self {
            Region::Rect(r) => ((r.x0 + r.x1) / 2.0, (r.y0 + r.y1) / 2.0),
            Region::Polygon { pts, .. } => pts[0],
        }
    }

    /// Whether an axis-aligned rectangle overlaps this region at all.
    pub fn intersects_rect(&self, rect: &Rect) -> bool {
        let r = rect.normalised();
        match self {
            Region::Rect(me) => me.intersects(&r),
            Region::Polygon { bbox, .. } => {
                if !bbox.intersects(&r) {
                    return false;
                }
                let quad = placed_quad(&r, IDENTITY);
                classify(&quad, self, true, false) != Hit::Clear
            }
        }
    }
}

/// What to do with the markings that land inside the region.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Mode {
    /// Snapshot: keep only what is inside.
    KeepInside,
    /// Erase: keep everything except what is inside.
    DropInside,
}

/// How much of one marking the region covers.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Hit {
    /// Nothing of it is in the region.
    Clear,
    /// Some of it is, and some of it is not.
    Partial,
    /// All of it is.
    Whole,
}

pub(crate) type Mat = [f64; 6];
pub(crate) const IDENTITY: Mat = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

/// `a` then `b` (PDF matrices are row-vector convention: p · a · b).
pub(crate) fn mul(a: Mat, b: Mat) -> Mat {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

pub(crate) fn apply(m: Mat, x: f64, y: f64) -> (f64, f64) {
    (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])
}

pub(crate) fn num(o: &Object) -> f64 {
    match o {
        Object::Integer(i) => *i as f64,
        Object::Real(r) => *r as f64,
        _ => 0.0,
    }
}

pub(crate) fn mat_from(ops: &[Object]) -> Mat {
    if ops.len() < 6 {
        return IDENTITY;
    }
    [num(&ops[0]), num(&ops[1]), num(&ops[2]), num(&ops[3]), num(&ops[4]), num(&ops[5])]
}

fn real(v: f64) -> Object {
    Object::Real(v as f32)
}

/// What the filter can learn about the page it is filtering.
///
/// Both answers need the document, which the operator stream does not carry, and
/// both change what the filter is *able* to do rather than merely how well it
/// does it: without widths a text run can only be kept or dropped whole, and
/// without a form's `/BBox` a placement is measured as the unit square, which is
/// right for an image and wrong for every form — a sheet drawn entirely inside
/// one form measures as a 1×1 box at the origin, so an erase anywhere on it used
/// to decide the form was nowhere near the region and leave the page untouched.
pub trait PageInfo {
    /// Advance widths for a `/Font` resource name.
    fn font(&self, _res: &[u8]) -> Option<Rc<FontInfo>> {
        None
    }
    /// An `/XObject`'s drawing box in the space `Do` is invoked in — a form's
    /// `/BBox` through its `/Matrix`. `None` means "the unit square", which is
    /// what an image is.
    fn xobject_box(&self, _res: &[u8]) -> Option<Rect> {
        None
    }
}

/// Operators that paint the current path.
const PAINT_OPS: [&str; 12] = ["S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n", "W", "W*"];
/// Operators that show text.
const TEXT_OPS: [&str; 4] = ["Tj", "TJ", "'", "\""];
/// Path-construction operators: they build the current path and mark nothing.
const PATH_OPS: [&str; 7] = ["m", "l", "c", "v", "y", "h", "re"];

/// Whether a marking inside/outside the region survives, per mode.
fn survives(mode: Mode, inside: bool) -> bool {
    match mode {
        Mode::KeepInside => inside,
        Mode::DropInside => !inside,
    }
}

// ------------------------------------------------------------------ geometry

/// One subpath, flattened to a polyline in **user space**.
struct Sub {
    pts: Vec<(f64, f64)>,
    closed: bool,
}

/// The current path, as geometry rather than as a box.
#[derive(Default)]
struct Shape {
    subs: Vec<Sub>,
    cur: (f64, f64),
}

/// How finely a Bézier is flattened for the region test.
///
/// The control points alone are not good enough: a handle can sit a long way off
/// the curve it steers, so bounding a curve by its handles pulls arcs into the
/// region that never come near it — the same over-reach as the bounding box, one
/// level down.
const CURVE_STEPS: usize = 16;

impl Shape {
    fn move_to(&mut self, p: (f64, f64)) {
        self.subs.push(Sub { pts: vec![p], closed: false });
        self.cur = p;
    }
    fn line_to(&mut self, p: (f64, f64)) {
        match self.subs.last_mut() {
            Some(s) => s.pts.push(p),
            None => self.subs.push(Sub { pts: vec![self.cur, p], closed: false }),
        }
        self.cur = p;
    }
    fn curve_to(&mut self, c1: (f64, f64), c2: (f64, f64), p3: (f64, f64)) {
        let p0 = self.cur;
        for i in 1..=CURVE_STEPS {
            let t = i as f64 / CURVE_STEPS as f64;
            let u = 1.0 - t;
            let x = u * u * u * p0.0 + 3.0 * u * u * t * c1.0 + 3.0 * u * t * t * c2.0 + t * t * t * p3.0;
            let y = u * u * u * p0.1 + 3.0 * u * u * t * c1.1 + 3.0 * u * t * t * c2.1 + t * t * t * p3.1;
            self.line_to((x, y));
        }
        self.cur = p3;
    }
    fn rect(&mut self, corners: [(f64, f64); 4]) {
        self.subs.push(Sub { pts: corners.to_vec(), closed: true });
        self.cur = corners[0];
    }
    fn close(&mut self) {
        if let Some(s) = self.subs.last_mut() {
            s.closed = true;
            if let Some(p) = s.pts.first() {
                self.cur = *p;
            }
        }
    }
    fn bounds(&self) -> Option<Rect> {
        let mut out: Option<Rect> = None;
        for s in &self.subs {
            for p in &s.pts {
                out = Some(match out {
                    None => Rect { x0: p.0, y0: p.1, x1: p.0, y1: p.1 },
                    Some(r) => Rect { x0: r.x0.min(p.0), y0: r.y0.min(p.1), x1: r.x1.max(p.0), y1: r.y1.max(p.1) },
                });
            }
        }
        out
    }
}

/// Does the segment `a`→`b` meet `r`? Liang–Barsky, answering yes/no rather than
/// producing the clipped span.
fn seg_hits(a: (f64, f64), b: (f64, f64), r: &Rect) -> bool {
    let (mut t0, mut t1) = (0.0_f64, 1.0_f64);
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    for (p, q) in [(-dx, a.0 - r.x0), (dx, r.x1 - a.0), (-dy, a.1 - r.y0), (dy, r.y1 - a.1)] {
        if p == 0.0 {
            // parallel to this edge: outside it means outside the rect entirely
            if q < 0.0 {
                return false;
            }
        } else {
            let t = q / p;
            if p < 0.0 {
                if t > t1 {
                    return false;
                }
                t0 = t0.max(t);
            } else {
                if t < t0 {
                    return false;
                }
                t1 = t1.min(t);
            }
        }
    }
    true
}

/// Does `p` lie on segment `a`→`b` (within floating-point slack)?
fn point_on_segment(p: (f64, f64), a: (f64, f64), b: (f64, f64)) -> bool {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len2 = dx * dx + dy * dy;
    if len2 <= 1e-18 {
        return (p.0 - a.0).hypot(p.1 - a.1) <= 1e-9;
    }
    let cross = (p.0 - a.0) * dy - (p.1 - a.1) * dx;
    if cross * cross > 1e-18 * len2 {
        return false;
    }
    let tol = 1e-9 * len2.sqrt();
    let dot = (p.0 - a.0) * dx + (p.1 - a.1) * dy;
    dot >= -tol && dot <= len2 + tol
}

/// Do segments `a1`→`a2` and `b1`→`b2` intersect (including touching endpoints)?
fn segs_intersect(a1: (f64, f64), a2: (f64, f64), b1: (f64, f64), b2: (f64, f64)) -> bool {
    if a1.0.max(a2.0) < b1.0.min(b2.0) - 1e-9
        || b1.0.max(b2.0) < a1.0.min(a2.0) - 1e-9
        || a1.1.max(a2.1) < b1.1.min(b2.1) - 1e-9
        || b1.1.max(b2.1) < a1.1.min(a2.1) - 1e-9
    {
        return false;
    }
    let cross = |o: (f64, f64), p: (f64, f64), q: (f64, f64)| (p.0 - o.0) * (q.1 - o.1) - (p.1 - o.1) * (q.0 - o.0);
    let d1 = cross(b1, b2, a1);
    let d2 = cross(b1, b2, a2);
    let d3 = cross(a1, a2, b1);
    let d4 = cross(a1, a2, b2);
    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0)) && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0)) {
        return true;
    }
    point_on_segment(a1, b1, b2)
        || point_on_segment(a2, b1, b2)
        || point_on_segment(b1, a1, a2)
        || point_on_segment(b2, a1, a2)
}

/// Is `p` inside (or on the boundary of) polygon `pts`, using the even-odd rule?
/// Matches PDF's `W*` clip and SVG's `fillRule="evenodd"` so preview, filter and
/// clip agree even on self-intersecting polygons.
fn poly_contains_point(pts: &[(f64, f64)], p: (f64, f64)) -> bool {
    let n = pts.len();
    if n < 3 {
        return false;
    }
    let mut inside = false;
    for i in 0..n {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        if point_on_segment(p, a, b) {
            return true;
        }
        if (a.1 > p.1) != (b.1 > p.1) {
            let t = (p.1 - a.1) / (b.1 - a.1);
            if a.0 + t * (b.0 - a.0) > p.0 {
                inside = !inside;
            }
        }
    }
    inside
}

/// Is `p` inside the filled area? A fill closes every subpath implicitly, so the
/// closing edge counts whether or not the path said `h`.
fn point_inside(shape: &Shape, p: (f64, f64), even_odd: bool) -> bool {
    let mut crossings = 0_i32;
    let mut winding = 0_i32;
    for s in &shape.subs {
        let n = s.pts.len();
        if n < 2 {
            continue;
        }
        for i in 0..n {
            let a = s.pts[i];
            let b = s.pts[(i + 1) % n];
            if (a.1 > p.1) != (b.1 > p.1) {
                let t = (p.1 - a.1) / (b.1 - a.1);
                if a.0 + t * (b.0 - a.0) > p.0 {
                    crossings += 1;
                    winding += if b.1 > a.1 { 1 } else { -1 };
                }
            }
        }
    }
    if even_odd {
        crossings % 2 != 0
    } else {
        winding != 0
    }
}

/// How much of `shape` the region covers.
///
/// `fills` matters twice: a filled path closes its subpaths implicitly, and it
/// paints its interior — a background rectangle the size of the sheet has no
/// vertex and no edge anywhere near a small region in the middle of it, and is
/// still under every part of it.
fn classify(shape: &Shape, region: &Region, fills: bool, even_odd: bool) -> Hit {
    let Some(sb) = shape.bounds() else {
        return Hit::Clear;
    };
    if !sb.intersects(&region.bounds()) {
        return Hit::Clear;
    }
    let mut any_in = false;
    let mut all_in = true;
    for s in &shape.subs {
        for p in &s.pts {
            if region.contains_point(p.0, p.1) {
                any_in = true;
            } else {
                all_in = false;
            }
        }
    }
    if all_in {
        // A rectangle is convex, so all vertices inside implies the whole shape
        // is inside. A concave polygon can contain both ends of a segment while
        // the segment itself cuts across a concave indentation outside it.
        if matches!(region, Region::Polygon { .. }) {
            for s in &shape.subs {
                let n = s.pts.len();
                for i in 0..n.saturating_sub(1) {
                    if region.seg_crosses_boundary(s.pts[i], s.pts[i + 1]) {
                        return Hit::Partial;
                    }
                }
                if (s.closed || fills) && n > 1 && region.seg_crosses_boundary(s.pts[n - 1], s.pts[0]) {
                    return Hit::Partial;
                }
            }
        }
        return Hit::Whole;
    }
    if any_in {
        return Hit::Partial;
    }
    for s in &shape.subs {
        let n = s.pts.len();
        for i in 0..n.saturating_sub(1) {
            if region.seg_hits(s.pts[i], s.pts[i + 1]) {
                return Hit::Partial;
            }
        }
        if (s.closed || fills) && n > 1 && region.seg_hits(s.pts[n - 1], s.pts[0]) {
            return Hit::Partial;
        }
    }
    if fills {
        // no edge crosses the region, so the region is wholly in or wholly out of
        // the fill and one point answers for all of it
        if point_inside(shape, region.sample_point(), even_odd) {
            return Hit::Partial;
        }
    }
    Hit::Clear
}

/// The quad a unit-square-ish box maps to under `m`, as a shape to test.
fn placed_quad(b: &Rect, m: Mat) -> Shape {
    let mut s = Shape::default();
    let c = b.corners();
    s.rect([apply(m, c[0].0, c[0].1), apply(m, c[1].0, c[1].1), apply(m, c[2].0, c[2].1), apply(m, c[3].0, c[3].1)]);
    s
}

/// The clip that keeps everything except `hole`: an outer boundary and the hole
/// inside it, filled even-odd, so the hole falls *outside* the clipping region.
///
/// Emitted in the space the marking's own operators are written in — the
/// operators that follow are not transformed, so the region has to come back
/// through the CTM to meet them. `None` when the CTM is degenerate (a zero-scale
/// `cm`), where there is no such space to come back to.
fn hole_clip(hole: &Region, cover: &Rect, ctm: Mat) -> Option<Vec<Operation>> {
    let inv = crate::content_edit::invert(ctm)?;
    let emit_ring = |pts: &[(f64, f64)], out: &mut Vec<Operation>| {
        for (i, (x, y)) in pts.iter().enumerate() {
            let (px, py) = apply(inv, *x, *y);
            out.push(Operation::new(if i == 0 { "m" } else { "l" }, vec![real(px), real(py)]));
        }
        out.push(Operation::new("h", vec![]));
    };
    let mut out = vec![Operation::new("q", vec![])];
    emit_ring(&cover.corners(), &mut out);
    match hole {
        Region::Rect(r) => emit_ring(&r.corners(), &mut out),
        Region::Polygon { pts, .. } => emit_ring(pts, &mut out),
    }
    out.push(Operation::new("W*", vec![]));
    out.push(Operation::new("n", vec![]));
    Some(out)
}

/// The outer boundary of a hole clip: anything that contains everything the
/// marking paints will do, and being generous costs nothing — the region is
/// subtracted from it either way, and a stroke reaches past its own geometry by
/// half a line width.
fn cover_for(marking: Option<Rect>, region: &Rect) -> Rect {
    let b = marking.unwrap_or(*region).union(region);
    let pad = (b.x1 - b.x0).abs() + (b.y1 - b.y0).abs() + 1000.0;
    b.inflated(pad)
}

// -------------------------------------------------------------- graphics state

/// The part of the graphics state this filter reads. Saved and restored by
/// `q`/`Q` like the real thing — text state used to be tracked outside the
/// stack, so a font selected inside a `q`…`Q` stayed selected after it and every
/// run that followed was measured at the wrong size.
#[derive(Clone)]
struct GState {
    ctm: Mat,
    font_size: f64,
    font_res: Vec<u8>,
    char_spacing: f64,
    word_spacing: f64,
    h_scale: f64,
    rise: f64,
    leading: f64,
}

impl Default for GState {
    fn default() -> Self {
        GState {
            ctm: IDENTITY,
            font_size: 12.0,
            font_res: Vec::new(),
            char_spacing: 0.0,
            word_spacing: 0.0,
            h_scale: 1.0,
            rise: 0.0,
            leading: 0.0,
        }
    }
}

// ------------------------------------------------------------------- the text

/// A show operator taken apart: the strings it paints and the kerning numbers
/// between them, in order.
enum Item {
    Glyphs(Vec<u8>, StringFormat),
    /// A `TJ` number, in thousandths of a text-space unit.
    Kern(f64),
}

fn show_items(op: &Operation) -> Vec<Item> {
    let one = |o: Option<&Object>| -> Vec<Item> {
        match o {
            Some(Object::String(b, f)) => vec![Item::Glyphs(b.clone(), *f)],
            _ => Vec::new(),
        }
    };
    match op.operator.as_str() {
        "Tj" | "'" => one(op.operands.first()),
        "\"" => one(op.operands.get(2)),
        "TJ" => match op.operands.first() {
            Some(Object::Array(items)) => items
                .iter()
                .filter_map(|o| match o {
                    Object::String(b, f) => Some(Item::Glyphs(b.clone(), *f)),
                    Object::Integer(_) | Object::Real(_) => Some(Item::Kern(num(o))),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

/// The codes in a run and how many bytes each took: two for a composite font's
/// CIDs, one otherwise.
fn codes(bytes: &[u8], f: &FontInfo) -> Vec<(u32, usize)> {
    if f.composite {
        bytes
            .chunks(2)
            .map(|c| (if c.len() == 2 { ((c[0] as u32) << 8) | c[1] as u32 } else { c[0] as u32 }, c.len()))
            .collect()
    } else {
        bytes.iter().map(|b| (*b as u32, 1)).collect()
    }
}

/// What one code advances the text matrix by, in text space. ISO 32000 9.4.4,
/// the same formula [`crate::content_edit::run_advance`] sums over a whole run.
fn glyph_advance(code: u32, f: &FontInfo, gs: &GState) -> f64 {
    let w = f.widths.get(&code).copied().unwrap_or(f.default_width) * f.font_matrix_x;
    let mut adv = w * gs.font_size + gs.char_spacing;
    if !f.composite && code == 32 {
        adv += gs.word_spacing;
    }
    adv * gs.h_scale
}

/// Split a show operator so only the glyphs the region agrees with are painted.
///
/// A line of text is one operator, and a dimension string or a note easily runs
/// several times the width of the region someone dragged over one word of it —
/// keeping or dropping the operator whole is why erasing a word took the
/// sentence. Every glyph is measured in turn and dropped on its own; the ones
/// that go are replaced by a `TJ` kerning number worth exactly their advance, so
/// the text matrix ends where it always did and anything drawn after the run —
/// the next `Tj` on the same line, most often — does not shift.
///
/// The bytes of a dropped glyph are *gone*, not covered: this is the one kind of
/// marking that can be cut in half and still be a removal.
///
/// `None` when the run cannot be measured, which leaves it to the whole-run test.
fn split_show(op: &Operation, gs: &GState, tm: Mat, region: &Region, mode: Mode, font: &FontInfo) -> Option<Vec<Operation>> {
    let (fs, th) = (gs.font_size, gs.h_scale);
    if fs == 0.0 || th == 0.0 {
        return None;
    }
    let items = show_items(op);
    if items.is_empty() {
        return None;
    }
    let full = mul(tm, gs.ctm);
    // A glyph belongs to the region when its *centre* does: half way along its
    // advance, and a third of an em above the baseline — the middle of the ink of
    // a capital or a lower-case letter, not of the font's whole ascent-to-descent
    // box. Testing that box for any overlap took letters that were only near the
    // region: the line above lost its descenders' worth, the line below its
    // ascenders', the letter beside the edge went with the one inside it, and a
    // turned label — whose box, made axis-aligned, is far larger than its letters
    // — lost glyphs that were nowhere near. A glyph cut by the edge goes with its
    // greater half, which is what the eye says was selected.
    let mid_y = fs / 3.0 + gs.rise;

    let mut arr: Vec<Object> = Vec::new();
    let mut run: Vec<u8> = Vec::new();
    let mut run_fmt = StringFormat::Literal;
    let mut kern = 0.0_f64; // pending, in TJ units
    let mut x = 0.0_f64; // text-space offset from the start of the run
    let mut kept_any = false;
    let mut dropped_any = false;

    for item in &items {
        match item {
            Item::Kern(k) => {
                if !run.is_empty() {
                    arr.push(Object::String(std::mem::take(&mut run), run_fmt));
                }
                kern += k;
                x += -k / 1000.0 * fs * th;
            }
            Item::Glyphs(bytes, fmt) => {
                let mut at = 0_usize;
                for (code, len) in codes(bytes, font) {
                    let adv = glyph_advance(code, font, gs);
                    let (cx, cy) = apply(full, x + adv / 2.0, mid_y);
                    let inside = region.contains_point(cx, cy);
                    if survives(mode, inside) {
                        if kern != 0.0 {
                            arr.push(real(kern));
                            kern = 0.0;
                        }
                        if run.is_empty() {
                            run_fmt = *fmt;
                        }
                        run.extend_from_slice(&bytes[at..(at + len).min(bytes.len())]);
                        kept_any = true;
                    } else {
                        if !run.is_empty() {
                            arr.push(Object::String(std::mem::take(&mut run), run_fmt));
                        }
                        // a number worth the glyph's advance, so the pen lands
                        // where the glyph would have left it
                        kern += -adv * 1000.0 / (fs * th);
                        dropped_any = true;
                    }
                    x += adv;
                    at += len;
                }
            }
        }
    }
    if !dropped_any {
        return None; // nothing to rewrite — the original operator stands
    }
    if !run.is_empty() {
        arr.push(Object::String(run, run_fmt));
    }
    if kern != 0.0 {
        arr.push(real(kern));
    }

    // A capture wants no trace of a run it did not take: an empty show would
    // keep the font it names alive in the capture's resources for nothing, and
    // count as a marking in a region that has none.
    if !kept_any && mode == Mode::KeepInside {
        return Some(Vec::new());
    }

    // `'` and `"` are "next line, then show", and `"` also sets the two spacings.
    // Both survive the rewrite as their own operators, since the rewritten show
    // is a plain `TJ`.
    let mut out: Vec<Operation> = Vec::new();
    if op.operator == "\"" && op.operands.len() >= 2 {
        out.push(Operation::new("Tw", vec![op.operands[0].clone()]));
        out.push(Operation::new("Tc", vec![op.operands[1].clone()]));
    }
    if op.operator == "'" || op.operator == "\"" {
        out.push(Operation::new("T*", vec![]));
    }
    out.push(Operation::new("TJ", vec![Object::Array(arr)]));
    Some(out)
}

/// Does this show operator paint any glyphs at all? A run the filter emptied is
/// still an operator — it holds the pen's place — but it marks nothing, and
/// anything counting or pruning by marking has to see it that way.
pub fn shows_glyphs(op: &Operation) -> bool {
    show_items(op).iter().any(|i| matches!(i, Item::Glyphs(b, _) if !b.is_empty()))
}

// ----------------------------------------------------------------- the filter

/// The operator stream of a page, concatenated and decoded.
pub fn page_operations(doc: &Document, page_id: ObjectId) -> Result<Vec<Operation>, String> {
    let data = doc.get_page_content(page_id).map_err(|e| format!("read content: {e}"))?;
    Ok(Content::decode(&data).map_err(|e| format!("parse content: {e}"))?.operations)
}

/// Filter a page's operators against `rect`.
///
/// Graphics state (q/Q/cm, colours, line widths, font selection) is always kept
/// so the surviving markings still paint exactly as they did. Only the markings
/// themselves change: one that is wholly inside the region is dropped (its paint
/// operator becomes `n`, and the dead geometry goes with `drop_dead_paths`), one
/// wholly outside is untouched, and one that straddles the edge is split — glyph
/// by glyph for text, and behind a clip that excludes the region for a path,
/// form or image.
pub fn filter_operations(ops: &[Operation], rect: Rect, mode: Mode, info: &dyn PageInfo) -> Vec<Operation> {
    filter_operations_region(ops, &Region::rect(rect), mode, info)
}

/// Filter a page's operators against `region` (either a rectangle or a polygon).
pub fn filter_operations_region(ops: &[Operation], region: &Region, mode: Mode, info: &dyn PageInfo) -> Vec<Operation> {
    let bounds = region.bounds();
    let mut out: Vec<Operation> = Vec::with_capacity(ops.len());

    let mut gs = GState::default();
    let mut stack: Vec<GState> = Vec::new();
    let mut tm: Mat = IDENTITY;
    let mut tlm: Mat = IDENTITY;

    let mut shape = Shape::default();
    // Where in `out` the current path run started, so it can be wrapped in a
    // clip after the fact — the paint operator is the first thing that says
    // whether the run needed one.
    let mut run_start: Option<usize> = None;
    // Nothing but construction operators between the start of the run and its
    // paint. A run that sets state half way through cannot be wrapped, because
    // the `Q` that closes the wrapper would take that state back with it.
    let mut run_clean = true;
    let mut clipping = false;

    for op in ops {
        let o = op.operator.as_str();
        let a = &op.operands;

        // ---- path construction: track the geometry, always keep the operators
        if PATH_OPS.contains(&o) {
            if run_start.is_none() {
                run_start = Some(out.len());
                run_clean = true;
            }
            match o {
                "m" => {
                    if a.len() >= 2 {
                        shape.move_to(apply(gs.ctm, num(&a[0]), num(&a[1])));
                    }
                }
                "l" => {
                    if a.len() >= 2 {
                        shape.line_to(apply(gs.ctm, num(&a[0]), num(&a[1])));
                    }
                }
                "c" | "v" | "y" => {
                    let p = |i: usize| apply(gs.ctm, num(&a[i]), num(&a[i + 1]));
                    match (o, a.len()) {
                        ("c", n) if n >= 6 => shape.curve_to(p(0), p(2), p(4)),
                        // `v` takes the current point as its first control point
                        ("v", n) if n >= 4 => {
                            let c1 = shape.cur;
                            shape.curve_to(c1, p(0), p(2))
                        }
                        // `y`'s second control point is its end point
                        ("y", n) if n >= 4 => {
                            let end = p(2);
                            shape.curve_to(p(0), end, end)
                        }
                        _ => {}
                    }
                }
                "re" => {
                    if a.len() >= 4 {
                        let (x, y, w, h) = (num(&a[0]), num(&a[1]), num(&a[2]), num(&a[3]));
                        let c = |px: f64, py: f64| apply(gs.ctm, px, py);
                        shape.rect([c(x, y), c(x + w, y), c(x + w, y + h), c(x, y + h)]);
                    }
                }
                "h" => shape.close(),
                _ => {}
            }
            out.push(op.clone());
            continue;
        }

        // ---- painting the path
        if PAINT_OPS.contains(&o) {
            // Clipping operators change the state rather than mark the page, so
            // they always survive; dropping one would let content escape its clip.
            if o == "W" || o == "W*" {
                clipping = true;
                out.push(op.clone());
                continue;
            }
            let fills = matches!(o, "f" | "F" | "f*" | "B" | "B*" | "b" | "b*");
            let even_odd = matches!(o, "f*" | "B*" | "b*");
            let hit = classify(&shape, region, fills, even_odd);

            // A run that also sets the clip is structural, and `n` marks nothing:
            // either way the operators stay where they are — wrapping a clip run
            // in `q`…`Q` would take the clip back at the `Q`, and the run after it
            // would draw over content it was meant to be held inside. Such a run
            // can still stop *painting*, which is all the region has to say about
            // it.
            if clipping || o == "n" {
                let stop = matches!((mode, hit), (Mode::DropInside, Hit::Whole) | (Mode::KeepInside, Hit::Clear));
                out.push(if stop && o != "n" { Operation::new("n", vec![]) } else { op.clone() });
                shape = Shape::default();
                run_start = None;
                clipping = false;
                continue;
            }

            match (mode, hit) {
                // untouched, either because it marks nothing or because the
                // region has nothing to do with it
                (Mode::DropInside, Hit::Clear) | (Mode::KeepInside, Hit::Whole) | (Mode::KeepInside, Hit::Partial) => {
                    out.push(op.clone())
                }
                // gone: keep the path, paint nothing
                (Mode::DropInside, Hit::Whole) | (Mode::KeepInside, Hit::Clear) => out.push(Operation::new("n", vec![])),
                (Mode::DropInside, Hit::Partial) => {
                    let clip = match (run_start, run_clean) {
                        (Some(start), true) => hole_clip(region, &cover_for(shape.bounds(), &bounds), gs.ctm).map(|c| (start, c)),
                        _ => None,
                    };
                    match clip {
                        Some((start, prefix)) => {
                            out.splice(start..start, prefix);
                            out.push(op.clone());
                            out.push(Operation::new("Q", vec![]));
                        }
                        // No space to write the clip in (a collapsed `cm`) or a
                        // run that would take state with it. Erase is a removal,
                        // so the ambiguous case removes.
                        None => out.push(Operation::new("n", vec![])),
                    }
                }
            }
            shape = Shape::default();
            run_start = None;
            clipping = false;
            continue;
        }

        if run_start.is_some() {
            // state (or anything else) in the middle of a path run
            run_clean = false;
        }

        // ---- text
        match o {
            "q" => {
                stack.push(gs.clone());
                out.push(op.clone());
                continue;
            }
            "Q" => {
                if let Some(g) = stack.pop() {
                    gs = g;
                }
                out.push(op.clone());
                continue;
            }
            "cm" => {
                gs.ctm = mul(mat_from(a), gs.ctm);
                out.push(op.clone());
                continue;
            }
            "BT" => {
                tm = IDENTITY;
                tlm = IDENTITY;
                out.push(op.clone());
                continue;
            }
            "Tf" => {
                if a.len() >= 2 {
                    if let Some(Object::Name(n)) = a.first() {
                        gs.font_res = n.clone();
                    }
                    gs.font_size = num(&a[1]);
                }
                out.push(op.clone());
                continue;
            }
            "Tc" | "Tw" | "Tz" | "TL" | "Ts" => {
                if let Some(v) = a.first() {
                    let v = num(v);
                    match o {
                        "Tc" => gs.char_spacing = v,
                        "Tw" => gs.word_spacing = v,
                        "Tz" => gs.h_scale = v / 100.0,
                        "TL" => gs.leading = v,
                        _ => gs.rise = v,
                    }
                }
                out.push(op.clone());
                continue;
            }
            "Tm" => {
                tm = mat_from(a);
                tlm = tm;
                out.push(op.clone());
                continue;
            }
            "Td" | "TD" => {
                if a.len() >= 2 {
                    // `TD` also sets the leading, to the move it just made
                    if o == "TD" {
                        gs.leading = -num(&a[1]);
                    }
                    tlm = mul([1.0, 0.0, 0.0, 1.0, num(&a[0]), num(&a[1])], tlm);
                    tm = tlm;
                }
                out.push(op.clone());
                continue;
            }
            "T*" => {
                tlm = mul([1.0, 0.0, 0.0, 1.0, 0.0, -gs.leading], tlm);
                tm = tlm;
                out.push(op.clone());
                continue;
            }
            _ => {}
        }

        if TEXT_OPS.contains(&o) {
            // `"` carries its own word and character spacing, and they persist
            if o == "\"" && a.len() >= 2 {
                gs.word_spacing = num(&a[0]);
                gs.char_spacing = num(&a[1]);
            }
            // `'` and `"` are "next line, then show": the move happens *before*
            // the glyphs are painted, so it has to happen before they are
            // measured or the run is tested a line above where it draws.
            if o == "'" || o == "\"" {
                tlm = mul([1.0, 0.0, 0.0, 1.0, 0.0, -gs.leading], tlm);
                tm = tlm;
            }

            let font = info.font(&gs.font_res);
            let split = font.as_ref().and_then(|f| split_show(op, &gs, tm, region, mode, f));
            let advance = match &font {
                Some(f) => {
                    let items = show_items(op);
                    let mut adv = 0.0;
                    for it in &items {
                        match it {
                            Item::Kern(k) => adv += -k / 1000.0 * gs.font_size * gs.h_scale,
                            Item::Glyphs(b, _) => {
                                for (code, _) in codes(b, f) {
                                    adv += glyph_advance(code, f, &gs);
                                }
                            }
                        }
                    }
                    adv
                }
                // half an em a byte, the same stand-in `content_edit::scan` uses
                None => gs.font_size * 0.5 * show_items(op).iter().map(|i| match i {
                    Item::Glyphs(b, _) => b.len(),
                    Item::Kern(_) => 0,
                }).sum::<usize>() as f64 * gs.h_scale,
            };

            match split {
                Some(ops) => out.extend(ops),
                None => {
                    // Whole-run test, by the same rule as a glyph: the run is
                    // the region's when its middle is.
                    let full = mul(tm, gs.ctm);
                    let (cx, cy) = apply(full, advance / 2.0, gs.font_size / 3.0 + gs.rise);
                    let inside = region.contains_point(cx, cy);
                    if survives(mode, inside) {
                        out.push(op.clone());
                    } else if o == "'" || o == "\"" {
                        // the line move must still happen, show or no show
                        if o == "\"" && a.len() >= 2 {
                            out.push(Operation::new("Tw", vec![a[0].clone()]));
                            out.push(Operation::new("Tc", vec![a[1].clone()]));
                        }
                        out.push(Operation::new("T*", vec![]));
                    }
                }
            }

            // the run leaves the text matrix at its own end, so the next show on
            // the same line starts where this one finished
            tm = mul([1.0, 0.0, 0.0, 1.0, advance, 0.0], tm);
            continue;
        }

        // ---- images and forms
        if o == "Do" || o == "BI" {
            let name = match a.first() {
                Some(Object::Name(n)) => Some(n.clone()),
                _ => None,
            };
            // An image is the unit square; a form is its `/BBox` through its
            // `/Matrix`, which only a caller with the document can answer.
            let unit = Rect { x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0 };
            let bx = name.as_deref().and_then(|n| info.xobject_box(n)).unwrap_or(unit);
            let quad = placed_quad(&bx, gs.ctm);
            let hit = classify(&quad, region, true, false);
            match (mode, hit) {
                (Mode::DropInside, Hit::Clear) | (Mode::KeepInside, Hit::Whole) | (Mode::KeepInside, Hit::Partial) => {
                    out.push(op.clone())
                }
                (Mode::DropInside, Hit::Whole) | (Mode::KeepInside, Hit::Clear) => {}
                (Mode::DropInside, Hit::Partial) => match hole_clip(region, &cover_for(quad.bounds(), &bounds), gs.ctm) {
                    Some(prefix) => {
                        out.extend(prefix);
                        out.push(op.clone());
                        out.push(Operation::new("Q", vec![]));
                    }
                    None => {}
                },
            }
            continue;
        }

        // everything else is graphics state — always preserved
        out.push(op.clone());
    }

    // The marks are decided; now drop the geometry that no longer paints anything.
    drop_dead_paths(out)
}

/// Drop path constructions that end in `n` — geometry that is built and then
/// deliberately not painted.
///
/// `filter_operations` rewrites a dropped mark's paint operator to `n` and keeps
/// its construction, because rewriting geometry is how you get subtly wrong
/// output. That is the right default, but it means a capture of one detail off a
/// 145,000-operator sheet carries all 145,000 of them, most now inert: the
/// snapshot of a title block was 1.9MB of which almost all was dead geometry,
/// and it rode along base64-encoded in the markup JSON and in every save after.
///
/// Removing them is safe because path construction has no effect beyond the
/// current path — *except* when the path is a clip. A run containing `W`/`W*` is
/// therefore kept whole, and so is anything else between construction and paint.
pub fn drop_dead_paths(ops: Vec<Operation>) -> Vec<Operation> {
    let mut out: Vec<Operation> = Vec::with_capacity(ops.len());
    let mut pending: Vec<Operation> = Vec::new();
    let mut clipping = false;

    for op in ops {
        let o = op.operator.as_str();
        if PATH_OPS.contains(&o) {
            pending.push(op);
            continue;
        }
        if o == "W" || o == "W*" {
            // this path becomes the clip: it stays, whatever paints it
            clipping = true;
            pending.push(op);
            continue;
        }
        if PAINT_OPS.contains(&o) {
            if o == "n" && !clipping {
                pending.clear(); // the whole run marked nothing and clipped nothing
            } else {
                out.append(&mut pending);
                out.push(op);
            }
            pending.clear();
            clipping = false;
            continue;
        }
        // anything else (state, text, XObjects) — an unterminated path run stays
        out.append(&mut pending);
        out.push(op);
    }
    out.append(&mut pending);
    out
}

/// Drop `Tf` operators no surviving text depends on, and report the fonts that
/// are still in use.
///
/// Font selection is graphics state, so a region capture keeps every `Tf` on the
/// sheet even when every string they selected was dropped — and each one names a
/// font the capture then has to carry. Embedded font programs were the single
/// biggest thing left in a capture once the dead geometry went: half a megabyte
/// of typefaces for a detail that draws six lines and no text at all.
///
/// The font in effect is saved and restored by `q`/`Q` like the rest of the
/// graphics state, so this tracks a stack rather than a single value: a `Tf`
/// inside a `q`…`Q` does not reach the text after it. Both results come from one
/// analysis so they cannot disagree — a font is kept exactly when the `Tf` that
/// selects it is kept.
pub fn prune_dead_fonts(ops: Vec<Operation>) -> (Vec<Operation>, HashSet<Vec<u8>>) {
    let mut cur: Option<usize> = None;
    let mut stack: Vec<Option<usize>> = Vec::new();
    let mut live_idx: HashSet<usize> = HashSet::new();
    let mut live_names: HashSet<Vec<u8>> = HashSet::new();

    for (i, op) in ops.iter().enumerate() {
        match op.operator.as_str() {
            "q" => stack.push(cur),
            "Q" => cur = stack.pop().unwrap_or(None),
            "Tf" => cur = Some(i),
            // a show the filter emptied paints nothing and needs no font
            o if TEXT_OPS.contains(&o) && shows_glyphs(op) => {
                if let Some(sel) = cur {
                    live_idx.insert(sel);
                    if let Some(Object::Name(n)) = ops[sel].operands.first() {
                        live_names.insert(n.clone());
                    }
                }
            }
            _ => {}
        }
    }

    let out = ops
        .into_iter()
        .enumerate()
        .filter(|(i, op)| op.operator != "Tf" || live_idx.contains(i))
        .map(|(_, op)| op)
        .collect();
    (out, live_names)
}

/// Encode operators back into a content stream.
pub fn encode(ops: Vec<Operation>) -> Result<Vec<u8>, String> {
    // Inline images have to be written by hand. `Content::decode` turns
    // `BI … ID … EI` into an operation whose single operand is a `Stream`, and
    // lopdf's writer has no idea it is inside a content stream: it emits the
    // stream the way an *indirect object* is written — `<<…>> stream … endstream`
    // — which is not inline-image syntax and not valid operator text either. A
    // page carrying one came back corrupted from every rewrite that went through
    // here, this module's own Erase and Cut included, so the fix belongs here
    // rather than beside the one caller that noticed.
    if !ops.iter().any(|o| o.operator == "BI") {
        return Content { operations: ops }.encode().map_err(|e| format!("encode content: {e}"));
    }
    let mut out: Vec<u8> = Vec::new();
    let mut run: Vec<Operation> = Vec::new();
    let flush = |run: &mut Vec<Operation>, out: &mut Vec<u8>| -> Result<(), String> {
        if run.is_empty() {
            return Ok(());
        }
        if !out.is_empty() {
            out.push(b'\n');
        }
        let bytes = Content { operations: std::mem::take(run) }.encode().map_err(|e| format!("encode content: {e}"))?;
        out.extend_from_slice(&bytes);
        Ok(())
    };
    for op in ops {
        if op.operator != "BI" {
            run.push(op);
            continue;
        }
        flush(&mut run, &mut out)?;
        let Some(Object::Stream(s)) = op.operands.first() else { continue };
        if !out.is_empty() {
            out.push(b'\n');
        }
        out.extend_from_slice(b"BI ");
        // An operation with an empty operator writes its operands and nothing
        // else — exactly the `/Key value` run an inline image dictionary is.
        let pairs: Vec<Object> = s.dict.iter().flat_map(|(k, v)| [Object::Name(k.clone()), v.clone()]).collect();
        let head = Content { operations: vec![Operation::new("", pairs)] }.encode().map_err(|e| format!("encode content: {e}"))?;
        out.extend_from_slice(&head);
        out.extend_from_slice(b"\nID ");
        out.extend_from_slice(&s.content);
        out.extend_from_slice(b"\nEI");
    }
    flush(&mut run, &mut out)?;
    Ok(out)
}

/// The resource names a run of operators refers to, per `/Resources` category.
///
/// A snapshot of one detail off a busy sheet keeps a handful of operators but
/// used to inherit the whole page's resource dictionary — every font, every form
/// on the drawing — so ten captures meant ten copies of the sheet's furniture.
/// This is what lets the capture carry only what it actually draws with.
#[derive(Default, Debug)]
pub struct UsedNames {
    pub xobject: HashSet<Vec<u8>>,
    pub font: HashSet<Vec<u8>>,
    pub ext_g_state: HashSet<Vec<u8>>,
    pub color_space: HashSet<Vec<u8>>,
    pub pattern: HashSet<Vec<u8>>,
    pub shading: HashSet<Vec<u8>>,
    pub properties: HashSet<Vec<u8>>,
    /// An inline image can name a colour space, so all of them have to be kept.
    pub inline_image: bool,
}

/// Collect the resource names `ops` uses into `into`.
pub fn used_names(ops: &[Operation], into: &mut UsedNames) {
    let name_at = |op: &Operation, i: usize| -> Option<Vec<u8>> {
        match op.operands.get(i) {
            Some(Object::Name(n)) => Some(n.clone()),
            _ => None,
        }
    };
    for op in ops {
        match op.operator.as_str() {
            "Do" => name_at(op, 0).map(|n| into.xobject.insert(n)),
            "Tf" => name_at(op, 0).map(|n| into.font.insert(n)),
            "gs" => name_at(op, 0).map(|n| into.ext_g_state.insert(n)),
            "cs" | "CS" => name_at(op, 0).map(|n| into.color_space.insert(n)),
            // a pattern is named as the last operand of scn/SCN
            "scn" | "SCN" => op.operands.last().and_then(|o| match o {
                Object::Name(n) => Some(into.pattern.insert(n.clone())),
                _ => None,
            }),
            "sh" => name_at(op, 0).map(|n| into.shading.insert(n)),
            // /Tag /Name BDC — the properties entry is the second operand
            "BDC" | "DP" => name_at(op, 1).map(|n| into.properties.insert(n)),
            "BI" => {
                into.inline_image = true;
                None
            }
            _ => None,
        };
    }
}
