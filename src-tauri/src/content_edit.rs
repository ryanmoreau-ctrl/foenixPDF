//! Editing the page's *own* content: the text and vector geometry that live in
//! the content stream, as opposed to the markup layer laid over the page.
//!
//! `content.rs` next door reads the same stream but only ever decides whether a
//! marking survives — keep it, or paint nothing. This module changes one. That
//! difference is why the two are separate files: a filter can afford to be
//! approximate about geometry (a bounding box is enough to answer "is it in the
//! region?"), while an edit has to reproduce the operators exactly or the page
//! comes back subtly wrong.
//!
//! ## Indices are assigned here and nowhere else
//!
//! Every marking in the stream gets an ordinal from [`scan`], and that ordinal
//! is the only thing the frontend is ever given to name an item. The frontend
//! sees the page through pdf.js's operator list, which does not correspond
//! one-for-one with lopdf's — pdf.js merges consecutive construction into a
//! single `constructPath` and inlines form XObjects — so any attempt to match an
//! item back up by geometry is a guess, and a wrong guess edits the wrong part
//! of someone's drawing. [`scan`] is called by both the listing and the editing
//! paths, so the two cannot drift.
//!
//! ## Coordinates
//!
//! Everything crossing the boundary is PDF user space (origin bottom-left, y
//! up), the same convention as `content.rs`. The frontend maps to view space
//! with pdf.js's own viewport transform, which is what gets page `/Rotate`
//! right without this module knowing anything about it.

use lopdf::content::Operation;
use lopdf::{Dictionary, Document, Object, ObjectId};
use std::collections::{HashMap, HashSet};

use crate::content::{apply, mat_from, mul, num, Mat, IDENTITY};

// ---------------------------------------------------------------- geometry

#[derive(Default, Clone, Copy, Debug)]
pub struct Bounds {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    pub any: bool,
}

impl Bounds {
    fn add(&mut self, x: f64, y: f64) {
        if !self.any {
            self.x0 = x;
            self.y0 = y;
            self.x1 = x;
            self.y1 = y;
            self.any = true;
        } else {
            self.x0 = self.x0.min(x);
            self.y0 = self.y0.min(y);
            self.x1 = self.x1.max(x);
            self.y1 = self.y1.max(y);
        }
    }
    fn arr(&self) -> [f64; 4] {
        [self.x0, self.y0, self.x1, self.y1]
    }
}

/// Invert an affine matrix. `None` when it is degenerate — a zero-scale `cm`
/// collapses the path to a line or a point, and there is then no user-space
/// delta that maps back to a path-space one.
pub fn invert(m: Mat) -> Option<Mat> {
    let det = m[0] * m[3] - m[1] * m[2];
    if det.abs() < 1e-12 {
        return None;
    }
    let id = 1.0 / det;
    Some([
        m[3] * id,
        -m[1] * id,
        -m[2] * id,
        m[0] * id,
        (m[2] * m[5] - m[3] * m[4]) * id,
        (m[1] * m[4] - m[0] * m[5]) * id,
    ])
}

/// Map a *vector* (not a point) through a matrix — translation is excluded, so a
/// drag delta converts between spaces without picking up the origin shift.
fn apply_vec(m: Mat, x: f64, y: f64) -> (f64, f64) {
    (m[0] * x + m[2] * y, m[1] * x + m[3] * y)
}

// ---------------------------------------------------------------- scanning

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Path,
    Text,
    /// An image or form placement. Enumerated so indices stay stable, but not
    /// offered for editing — neither toggle claims to move a picture.
    XObject,
}

/// The text state a show operator painted under.
///
/// Everything after `bytes` is what a text *box* needs and a bounding box did
/// not: the run's real extent cannot be worked out from the string alone, and
/// the editor drawn over the run has to match its size, slant and colour or it
/// reads as a form field sitting on the drawing rather than the drawing's own
/// text.
#[derive(Debug, Clone)]
pub struct TextInfo {
    pub tm: Mat,
    pub font_size: f64,
    pub font_res: Vec<u8>,
    /// The bytes the operator shows, concatenated across a `TJ` array.
    pub bytes: Vec<u8>,
    /// `Tc`, added after every glyph.
    pub char_spacing: f64,
    /// `Tw`, added after every single-byte code 32.
    pub word_spacing: f64,
    /// `Tz` as a fraction — 100 in the file is 1.0 here.
    pub h_scale: f64,
    /// `Ts`, the baseline shift.
    pub rise: f64,
    /// The `TJ` array's kerning numbers, summed, in thousandths of text space.
    pub kern: f64,
    /// The colour the run is painted in, `#rrggbb` — the stroke colour when the
    /// render mode strokes rather than fills.
    pub fill: [f64; 3],
}

/// One marking in the stream, and where its operators are.
#[derive(Debug, Clone)]
pub struct Marking {
    pub index: usize,
    pub kind: Kind,
    /// First operator of the run. For a path that is its first construction
    /// operator; for text and XObjects it is the marking operator itself.
    pub start: usize,
    /// The operator that marks the page (the paint op, the show op, the `Do`).
    pub paint: usize,
    pub ctm: Mat,
    pub bounds: Bounds,
    /// The run also sets the clip (`W`/`W*`).
    pub clips: bool,
    pub text: Option<TextInfo>,
}

const PAINT_OPS: [&str; 12] = ["S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n", "W", "W*"];
const TEXT_OPS: [&str; 4] = ["Tj", "TJ", "'", "\""];
const PATH_OPS: [&str; 7] = ["m", "l", "c", "v", "y", "h", "re"];

/// Everything `q`/`Q` saves and restores that this module reads.
///
/// The scanner used to stack the CTM alone. Font, size, spacing and colour are
/// graphics state too, and a page that selects a 6pt condensed grey font inside
/// a `q`…`Q` used to leave that state applied to every run after it — which put
/// the editor's box in the wrong place and drew it the wrong colour for the rest
/// of the sheet.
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
    render_mode: i64,
    fill: [f64; 3],
    stroke: [f64; 3],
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
            render_mode: 0,
            fill: [0.0, 0.0, 0.0],
            stroke: [0.0, 0.0, 0.0],
        }
    }
}

/// CMYK → RGB, the naive conversion. Exact enough to colour an editor's text
/// with; nothing here is written back to the file.
fn cmyk_rgb(c: f64, m: f64, y: f64, k: f64) -> [f64; 3] {
    [(1.0 - c) * (1.0 - k), (1.0 - m) * (1.0 - k), (1.0 - y) * (1.0 - k)]
}

/// Read a colour off a colour operator's operands by their count, which is what
/// `sc`/`scn` leave us with when the colour space is not tracked: 1 is grey, 3
/// RGB, 4 CMYK. A pattern `scn` (a name operand) keeps the previous colour.
fn colour_from(a: &[Object]) -> Option<[f64; 3]> {
    let nums: Vec<f64> = a.iter().filter(|o| matches!(o, Object::Integer(_) | Object::Real(_))).map(num).collect();
    match nums.len() {
        1 => Some([nums[0], nums[0], nums[0]]),
        3 => Some([nums[0], nums[1], nums[2]]),
        4 => Some(cmyk_rgb(nums[0], nums[1], nums[2], nums[3])),
        _ => None,
    }
}

/// Pull the shown bytes out of a text operator, ignoring `TJ`'s kerning numbers.
fn show_bytes(op: &Operation) -> Vec<u8> {
    let mut out = Vec::new();
    let mut push = |o: &Object| {
        if let Object::String(b, _) = o {
            out.extend_from_slice(b);
        }
    };
    match op.operator.as_str() {
        "Tj" | "'" => {
            if let Some(o) = op.operands.first() {
                push(o);
            }
        }
        "\"" => {
            if let Some(o) = op.operands.get(2) {
                push(o);
            }
        }
        "TJ" => {
            if let Some(Object::Array(items)) = op.operands.first() {
                for it in items {
                    push(it);
                }
            }
        }
        _ => {}
    }
    out
}

/// Sum a `TJ` array's kerning numbers. They are thousandths of a text-space
/// unit and *subtract* from the advance, so a run of tightly kerned text is
/// narrower than its glyph widths say.
fn kern_total(op: &Operation) -> f64 {
    if op.operator != "TJ" {
        return 0.0;
    }
    match op.operands.first() {
        Some(Object::Array(items)) => items.iter().filter(|o| matches!(o, Object::Integer(_) | Object::Real(_))).map(num).sum(),
        _ => 0.0,
    }
}

/// How wide a run is, in text space, when nothing knows the font.
///
/// Half an em a byte. Only ever a placeholder: [`list_items`] rescans with the
/// real widths, and nothing may be *picked* against a box measured this way.
fn rough_advance(t: &TextInfo) -> f64 {
    t.font_size * 0.5 * t.bytes.len() as f64 * t.h_scale
}

/// Walk a page's operators and enumerate every marking, in stream order.
///
/// The state tracked here (CTM stack, text matrices, current font) mirrors
/// `content::filter_operations`; the two must agree about what counts as a
/// marking or an index from one would name a different thing in the other.
pub fn scan(ops: &[Operation]) -> Vec<Marking> {
    scan_with(ops, &rough_advance)
}

/// [`scan`], with the caller supplying the width of a run.
///
/// Text advances the text matrix by its own width, so two `Tj`s on one line are
/// only positioned correctly if that width is known — and the width lives in the
/// font, which lives in the document, which the scanner does not have. Callers
/// that *do* have it (i.e. [`list_items`]) pass real metrics and get boxes a
/// click can be tested against; everyone else gets [`rough_advance`].
///
/// **The marking ordinals are identical either way** — the advance changes where
/// a run is, never how many there are — so an index from one scan still names
/// the same marking in the other. That is what lets the editing path keep using
/// the cheap scan.
pub fn scan_with(ops: &[Operation], advance: &dyn Fn(&TextInfo) -> f64) -> Vec<Marking> {
    let mut out: Vec<Marking> = Vec::new();
    let mut gs = GState::default();
    let mut stack: Vec<GState> = Vec::new();
    let mut tm: Mat = IDENTITY;
    let mut tlm: Mat = IDENTITY;

    // the path run being built
    let mut path = Bounds::default();
    let mut run_start: Option<usize> = None;
    let mut clipping = false;

    for (i, op) in ops.iter().enumerate() {
        let o = op.operator.as_str();
        let a = &op.operands;

        match o {
            "q" => {
                stack.push(gs.clone());
                continue;
            }
            "Q" => {
                if let Some(m) = stack.pop() {
                    gs = m;
                }
                continue;
            }
            "cm" => {
                gs.ctm = mul(mat_from(a), gs.ctm);
                continue;
            }
            "BT" => {
                tm = IDENTITY;
                tlm = IDENTITY;
                continue;
            }
            "Tf" => {
                if a.len() >= 2 {
                    if let Object::Name(n) = &a[0] {
                        gs.font_res = n.clone();
                    }
                    gs.font_size = num(&a[1]);
                }
                continue;
            }
            "Tc" => {
                gs.char_spacing = a.first().map(num).unwrap_or(0.0);
                continue;
            }
            "Tw" => {
                gs.word_spacing = a.first().map(num).unwrap_or(0.0);
                continue;
            }
            "Tz" => {
                // 100 in the file is unscaled; a zero would collapse the run,
                // so it is read as unscaled too rather than producing a box of
                // no width that nothing can be clicked on
                let v = a.first().map(num).unwrap_or(100.0) / 100.0;
                gs.h_scale = if v.abs() < 1e-6 { 1.0 } else { v };
                continue;
            }
            "Ts" => {
                gs.rise = a.first().map(num).unwrap_or(0.0);
                continue;
            }
            "TL" => {
                gs.leading = a.first().map(num).unwrap_or(0.0);
                continue;
            }
            "Tr" => {
                gs.render_mode = a.first().map(|o| num(o) as i64).unwrap_or(0);
                continue;
            }
            "g" | "rg" | "k" | "sc" | "scn" => {
                if let Some(c) = colour_from(a) {
                    gs.fill = c;
                }
                continue;
            }
            "G" | "RG" | "K" | "SC" | "SCN" => {
                if let Some(c) = colour_from(a) {
                    gs.stroke = c;
                }
                continue;
            }
            "Tm" => {
                tm = mat_from(a);
                tlm = tm;
                continue;
            }
            "Td" | "TD" => {
                if a.len() >= 2 {
                    // TD also sets the leading, to the negative of its own ty
                    if o == "TD" {
                        gs.leading = -num(&a[1]);
                    }
                    tlm = mul([1.0, 0.0, 0.0, 1.0, num(&a[0]), num(&a[1])], tlm);
                    tm = tlm;
                }
                continue;
            }
            "T*" => {
                tlm = mul([1.0, 0.0, 0.0, 1.0, 0.0, -gs.leading], tlm);
                tm = tlm;
                continue;
            }
            _ => {}
        }

        if PATH_OPS.contains(&o) {
            if run_start.is_none() {
                run_start = Some(i);
            }
            match o {
                "m" | "l" => {
                    if a.len() >= 2 {
                        let p = apply(gs.ctm, num(&a[0]), num(&a[1]));
                        path.add(p.0, p.1);
                    }
                }
                "c" | "v" | "y" => {
                    let mut k = 0;
                    while k + 1 < a.len() {
                        let p = apply(gs.ctm, num(&a[k]), num(&a[k + 1]));
                        path.add(p.0, p.1);
                        k += 2;
                    }
                }
                "re" => {
                    if a.len() >= 4 {
                        let (x, y, w, h) = (num(&a[0]), num(&a[1]), num(&a[2]), num(&a[3]));
                        for (px, py) in [(x, y), (x + w, y), (x + w, y + h), (x, y + h)] {
                            let p = apply(gs.ctm, px, py);
                            path.add(p.0, p.1);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }

        if PAINT_OPS.contains(&o) {
            if o == "W" || o == "W*" {
                // the clip is set by the path currently being built; the run
                // continues to its real paint operator
                clipping = true;
                continue;
            }
            if let Some(start) = run_start {
                out.push(Marking {
                    index: out.len(),
                    kind: Kind::Path,
                    start,
                    paint: i,
                    ctm: gs.ctm,
                    bounds: path,
                    clips: clipping,
                    text: None,
                });
            }
            path = Bounds::default();
            run_start = None;
            clipping = false;
            continue;
        }

        if TEXT_OPS.contains(&o) {
            // `"` carries its own word and character spacing, and they persist
            if o == "\"" && a.len() >= 2 {
                gs.word_spacing = num(&a[0]);
                gs.char_spacing = num(&a[1]);
            }
            // `'` and `"` are "next line, then show": the advance happens
            // *before* the glyphs are painted, so it has to happen before the
            // box is measured or the run is boxed a line above where it draws.
            if o == "'" || o == "\"" {
                tlm = mul([1.0, 0.0, 0.0, 1.0, 0.0, -gs.leading], tlm);
                tm = tlm;
            }

            // A box from the text-space origin, half an em per byte wide and a
            // font size tall. Deliberately rough: the widths that make it exact
            // live in the font, which needs the document, so [`list_items`]
            // recomputes it there. Nothing may be *picked* against this one.
            let bytes = show_bytes(op);
            let info = TextInfo {
                tm,
                font_size: gs.font_size,
                font_res: gs.font_res.clone(),
                bytes,
                char_spacing: gs.char_spacing,
                word_spacing: gs.word_spacing,
                h_scale: gs.h_scale,
                rise: gs.rise,
                kern: kern_total(op),
                fill: if gs.render_mode == 1 || gs.render_mode == 5 { gs.stroke } else { gs.fill },
            };
            let full = mul(tm, gs.ctm);
            let adv = advance(&info);
            let mut b = Bounds::default();
            for (tx, ty) in [(0.0, 0.0), (0.0, gs.font_size), (adv, 0.0), (adv, gs.font_size)] {
                let p = apply(full, tx, ty + gs.rise);
                b.add(p.0, p.1);
            }

            out.push(Marking {
                index: out.len(),
                kind: Kind::Text,
                start: i,
                paint: i,
                ctm: gs.ctm,
                bounds: b,
                clips: false,
                text: Some(info),
            });

            // the run leaves the text matrix at its own end, so the next show
            // on the same line starts where this one finished
            tm = mul([1.0, 0.0, 0.0, 1.0, adv, 0.0], tm);
            continue;
        }

        if o == "Do" {
            let mut b = Bounds::default();
            for (ux, uy) in [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)] {
                let p = apply(gs.ctm, ux, uy);
                b.add(p.0, p.1);
            }
            out.push(Marking {
                index: out.len(),
                kind: Kind::XObject,
                start: i,
                paint: i,
                ctm: gs.ctm,
                bounds: b,
                clips: false,
                text: None,
            });
            continue;
        }
    }
    out
}

// ------------------------------------------------------------ path geometry

/// One on-path anchor, and where the number that produced it lives.
#[derive(Debug, Clone, Copy)]
pub struct Anchor {
    /// Operator index in the page's operator vector.
    pub op: usize,
    /// Offset of this anchor's `x` operand within that operator.
    pub at: usize,
    /// Path space (i.e. before the CTM).
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone)]
pub struct Subpath {
    pub anchors: Vec<Anchor>,
    pub closed: bool,
    /// Set when the subpath came from a single `re`, whose four corners are not
    /// independently addressable — moving one has to expand it first.
    pub from_rect: Option<usize>,
}

/// The on-path anchors of a path run, in path space.
///
/// Curve control points are deliberately not anchors: they are not on the path,
/// there is nothing on screen to grab them by, and a node drag carries the ones
/// attached to it (see [`set_node`]).
pub fn path_geometry(ops: &[Operation], start: usize, paint: usize) -> Vec<Subpath> {
    let mut subs: Vec<Subpath> = Vec::new();
    let mut cur: Option<Subpath> = None;

    for i in start..=paint.min(ops.len().saturating_sub(1)) {
        let op = &ops[i];
        let a = &op.operands;
        let push = |sub: &mut Subpath, op_i: usize, at: usize, x: f64, y: f64| {
            sub.anchors.push(Anchor { op: op_i, at, x, y });
        };
        match op.operator.as_str() {
            "m" => {
                if let Some(s) = cur.take() {
                    subs.push(s);
                }
                if a.len() >= 2 {
                    let mut s = Subpath { anchors: Vec::new(), closed: false, from_rect: None };
                    push(&mut s, i, 0, num(&a[0]), num(&a[1]));
                    cur = Some(s);
                }
            }
            "l" => {
                if let (Some(s), true) = (cur.as_mut(), a.len() >= 2) {
                    push(s, i, 0, num(&a[0]), num(&a[1]));
                }
            }
            "c" => {
                if let (Some(s), true) = (cur.as_mut(), a.len() >= 6) {
                    push(s, i, 4, num(&a[4]), num(&a[5]));
                }
            }
            "v" | "y" => {
                if let (Some(s), true) = (cur.as_mut(), a.len() >= 4) {
                    push(s, i, 2, num(&a[2]), num(&a[3]));
                }
            }
            "h" => {
                if let Some(s) = cur.as_mut() {
                    s.closed = true;
                }
            }
            "re" => {
                if let Some(s) = cur.take() {
                    subs.push(s);
                }
                if a.len() >= 4 {
                    let (x, y, w, h) = (num(&a[0]), num(&a[1]), num(&a[2]), num(&a[3]));
                    let mut s = Subpath { anchors: Vec::new(), closed: true, from_rect: Some(i) };
                    for (k, (px, py)) in [(x, y), (x + w, y), (x + w, y + h), (x, y + h)].iter().enumerate() {
                        // `at` is meaningless for a rect corner; the expansion
                        // pass rewrites these before any of them is moved
                        s.anchors.push(Anchor { op: i, at: k * 2, x: *px, y: *py });
                    }
                    subs.push(s);
                }
            }
            _ => {}
        }
    }
    if let Some(s) = cur.take() {
        subs.push(s);
    }
    subs
}

/// Rewrite every `re` in a run as `m`/`l`/`l`/`l`/`h`.
///
/// A rectangle operator carries an origin and a size, so it can only ever draw a
/// rectangle: move one corner of it and the other three follow, which is not
/// what dragging a node means. Expanding first costs four operators and makes
/// every corner independent. Returns the run's new paint index, since the
/// operator vector has grown.
pub fn expand_rects(ops: &mut Vec<Operation>, start: usize, paint: usize) -> usize {
    let mut i = start;
    let mut end = paint;
    while i <= end && i < ops.len() {
        if ops[i].operator != "re" {
            i += 1;
            continue;
        }
        let a = &ops[i].operands;
        if a.len() < 4 {
            i += 1;
            continue;
        }
        let (x, y, w, h) = (num(&a[0]), num(&a[1]), num(&a[2]), num(&a[3]));
        let r = |v: f64| Object::Real(v as f32);
        let repl = vec![
            Operation::new("m", vec![r(x), r(y)]),
            Operation::new("l", vec![r(x + w), r(y)]),
            Operation::new("l", vec![r(x + w), r(y + h)]),
            Operation::new("l", vec![r(x), r(y + h)]),
            Operation::new("h", vec![]),
        ];
        let grew = repl.len() - 1;
        ops.splice(i..=i, repl);
        end += grew;
        i += 5;
    }
    end
}

// ---------------------------------------------------------------- path edits

/// Translate a whole path run by a user-space delta.
///
/// Every coordinate pair in the run moves, control points included — a curve
/// whose anchors moved but whose handles did not is a different curve.
pub fn translate_path(ops: &mut [Operation], m: &Marking, dx: f64, dy: f64) -> Result<(), String> {
    let inv = invert(m.ctm).ok_or("this path is drawn under a collapsed transform and cannot be moved")?;
    let (pdx, pdy) = apply_vec(inv, dx, dy);
    for i in m.start..=m.paint.min(ops.len().saturating_sub(1)) {
        let o = ops[i].operator.clone();
        if !PATH_OPS.contains(&o.as_str()) {
            continue;
        }
        let a = &mut ops[i].operands;
        match o.as_str() {
            // `re`'s width/height are a size, not a second point: only the origin shifts
            "re" => {
                if a.len() >= 4 {
                    let (x, y) = (num(&a[0]) + pdx, num(&a[1]) + pdy);
                    a[0] = Object::Real(x as f32);
                    a[1] = Object::Real(y as f32);
                }
            }
            "h" => {}
            _ => {
                let mut k = 0;
                while k + 1 < a.len() {
                    let (x, y) = (num(&a[k]) + pdx, num(&a[k + 1]) + pdy);
                    a[k] = Object::Real(x as f32);
                    a[k + 1] = Object::Real(y as f32);
                    k += 2;
                }
            }
        }
    }
    Ok(())
}

/// Move one anchor to a user-space point.
///
/// The control points that meet at the anchor travel with it — the second
/// control of the curve arriving and the first control of the curve leaving —
/// so the tangents either side keep their shape instead of snapping straight.
pub fn set_node(ops: &mut [Operation], m: &Marking, anchor: &Anchor, x: f64, y: f64) -> Result<(), String> {
    let inv = invert(m.ctm).ok_or("this path is drawn under a collapsed transform and cannot be reshaped")?;
    let (px, py) = apply(inv, x, y);
    let (odx, ody) = {
        let a = &ops[anchor.op].operands;
        (px - num(&a[anchor.at]), py - num(&a[anchor.at + 1]))
    };

    // the anchor itself
    {
        let a = &mut ops[anchor.op].operands;
        a[anchor.at] = Object::Real(px as f32);
        a[anchor.at + 1] = Object::Real(py as f32);
    }

    // the incoming curve's trailing control point shares this anchor's operator
    if ops[anchor.op].operator == "c" && anchor.at == 4 {
        let a = &mut ops[anchor.op].operands;
        let (cx, cy) = (num(&a[2]) + odx, num(&a[3]) + ody);
        a[2] = Object::Real(cx as f32);
        a[3] = Object::Real(cy as f32);
    }

    // the outgoing curve's leading control point is the next operator's first pair
    if anchor.op + 1 <= m.paint {
        if let Some(next) = ops.get_mut(anchor.op + 1) {
            if next.operator == "c" && next.operands.len() >= 6 {
                let a = &mut next.operands;
                let (cx, cy) = (num(&a[0]) + odx, num(&a[1]) + ody);
                a[0] = Object::Real(cx as f32);
                a[1] = Object::Real(cy as f32);
            }
        }
    }
    Ok(())
}

/// Remove a marking: the page stops drawing it, and its now-inert construction
/// is swept up by `content::drop_dead_paths`.
///
/// A run that sets the clip is refused rather than dropped — deleting it would
/// release the clip and let everything painted afterwards escape it, which shows
/// up as unrelated content appearing elsewhere on the sheet.
pub fn delete_marking(ops: &mut Vec<Operation>, m: &Marking) -> Result<(), String> {
    if m.clips {
        return Err("that path sets the clipping region for other content, so it cannot be deleted".into());
    }
    match m.kind {
        Kind::Path => ops[m.paint] = Operation::new("n", vec![]),
        Kind::Text => {
            // `'` and `"` also advance to the next line, which must still happen
            let o = ops[m.paint].operator.clone();
            ops[m.paint] = if o == "'" || o == "\"" { Operation::new("T*", vec![]) } else { Operation::new("n", vec![]) };
        }
        Kind::XObject => return Err("images cannot be removed with the vector tool".into()),
    }
    Ok(())
}

// ---------------------------------------------------------------- fonts
//
// Everything below exists to answer one question: can the page's own font draw
// the characters the user just typed? Getting that wrong in the optimistic
// direction is the worst failure this feature has — the edit reports success and
// the page shows blanks or the wrong glyphs, and the original text is gone.

/// How a non-composite font maps single-byte codes to characters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimpleEncoding {
    /// WinAnsiEncoding (or default simple font where WinAnsi applies).
    WinAnsi,
    /// MacRomanEncoding or StandardEncoding — safe for printable ASCII only.
    AsciiOnly,
    /// Custom `/Encoding` dictionary with `/Differences` or an unrecognised name.
    Custom,
}

/// What is known about the font a text run is drawn in.
pub struct FontInfo {
    pub base: String,
    /// `/FontDescriptor /FontFamily`, when supplied (e.g. `"Arial Narrow"`).
    pub family: String,
    /// `ABCDEF+Arial` — the producer embedded only the glyphs the original text
    /// used, so any character not already on the page is very likely missing.
    pub subset: bool,
    /// Type0: codes are CIDs through a CMap, and authoring new ones means
    /// inventing a mapping the embedded font may not honour.
    pub composite: bool,
    /// True when a Type0 font uses `/Encoding /Identity-H`.
    pub identity_h: bool,
    /// Encoding class for a non-composite font.
    pub simple_enc: SimpleEncoding,
    pub first_char: i64,
    pub last_char: i64,
    pub has_widths: bool,
    /// Code → text, from `/ToUnicode`. The only reliable way to read back what a
    /// run actually says.
    pub to_unicode: Option<HashMap<u32, String>>,
    /// Codes listed explicitly in `beginbfchar` or array `beginbfrange` blocks.
    pub bfchar_codes: HashSet<u32>,
    /// Deterministic reverse map (`char → code`) for codes proven present in
    /// this font's `/ToUnicode` + `/W` or `/Widths`.
    pub verified_encode: HashMap<char, u32>,
    /// Code → advance, in glyph-space units (thousandths of an em for standard
    /// fonts; scaled by `font_matrix_x` for Type3).
    pub widths: HashMap<u32, f64>,
    /// What a code not in `widths` advances by (`/MissingWidth`, or `/DW`).
    pub default_width: f64,
    /// `/FontDescriptor` ascent, descent and cap height in glyph-space units.
    pub ascent: f64,
    pub descent: f64,
    pub cap_height: f64,
    /// Glyph-space → text-space scale (`0.001` for Type1/TrueType/Type0; read
    /// from `/FontMatrix` for Type3).
    pub font_matrix_x: f64,
    pub font_matrix_y: f64,
    pub bold: bool,
    pub italic: bool,
    pub serif: bool,
    pub fixed: bool,
    pub condensed: bool,
}

fn resolve<'a>(doc: &'a Document, o: &'a Object) -> Option<&'a Object> {
    match o {
        Object::Reference(id) => doc.get_object(*id).ok(),
        other => Some(other),
    }
}

/// A page's `/Resources`, following `/Parent` for the inherited case.
pub fn page_resources(doc: &Document, page_id: ObjectId) -> Option<Dictionary> {
    let mut cur = Some(page_id);
    while let Some(id) = cur {
        let d = doc.get_dictionary(id).ok()?;
        if let Ok(r) = d.get(b"Resources") {
            if let Some(Object::Dictionary(rd)) = resolve(doc, r) {
                return Some(rd.clone());
            }
        }
        cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    None
}

fn font_dict(doc: &Document, page_id: ObjectId, res_name: &[u8]) -> Option<Dictionary> {
    let res = page_resources(doc, page_id)?;
    let fonts = resolve(doc, res.get(b"Font").ok()?)?;
    let Object::Dictionary(fd) = fonts else { return None };
    let f = resolve(doc, fd.get(res_name).ok()?)?;
    match f {
        Object::Dictionary(d) => Some(d.clone()),
        _ => None,
    }
}

// Helvetica's and Times-Roman's advance widths for codes 32..=126, from their
// AFMs. A standard-14 font is allowed to carry no `/Widths` at all — the viewer
// is expected to know them — and plenty of producers take that option. Without
// these tables those runs measure as half an em a character, which is what put
// the editor's box in the wrong place and made a click at the end of a word
// miss the word. They live in fonts.rs, which measures markup text with them.
use crate::fonts::{self, Std14, HELVETICA_W, TIMES_W};

/// The base-14 widths for a font that supplied none, by its `/BaseFont` name.
/// Courier is fixed-pitch at 600 and needs no table; anything unrecognised is
/// treated as Helvetica, which is what an unembedded sans font usually is.
fn builtin_widths(base: &str) -> HashMap<u32, f64> {
    let b = base.to_ascii_lowercase();
    let mut out = HashMap::new();
    if b.contains("courier") || b.contains("mono") {
        for c in 32u32..=255 {
            out.insert(c, 600.0);
        }
        return out;
    }
    let table = if b.contains("times") || b.contains("roman") || b.contains("georgia") || b.contains("garamond") {
        &TIMES_W
    } else {
        &HELVETICA_W
    };
    // ASCII only: above it a font with no `/Encoding` is in StandardEncoding,
    // whose codes are not the WinAnsi ones the tables run on in
    for (i, w) in table.iter().take(95).enumerate() {
        out.insert(32 + i as u32, *w as f64);
    }
    out
}

/// `ABCDEF+` — six capitals and a plus is how ISO 32000 marks a subset.
fn is_subset_name(base: &str) -> bool {
    let b = base.as_bytes();
    b.len() > 7 && b[6] == b'+' && b[..6].iter().all(|c| c.is_ascii_uppercase())
}

pub fn load_font_info(doc: &Document, page_id: ObjectId, res_name: &[u8]) -> FontInfo {
    let mut info = FontInfo {
        base: String::new(),
        family: String::new(),
        subset: false,
        composite: false,
        identity_h: false,
        simple_enc: SimpleEncoding::WinAnsi,
        first_char: 0,
        last_char: 255,
        has_widths: false,
        to_unicode: None,
        bfchar_codes: HashSet::new(),
        verified_encode: HashMap::new(),
        widths: HashMap::new(),
        default_width: 500.0,
        ascent: 750.0,
        descent: -220.0,
        cap_height: 0.0,
        font_matrix_x: 0.001,
        font_matrix_y: 0.001,
        bold: false,
        italic: false,
        serif: false,
        fixed: false,
        condensed: false,
    };
    let Some(fd) = font_dict(doc, page_id, res_name) else {
        info.widths = builtin_widths("Helvetica");
        return info;
    };

    if let Ok(Object::Name(n)) = fd.get(b"BaseFont") {
        info.base = String::from_utf8_lossy(n).to_string();
        info.subset = is_subset_name(&info.base);
    }
    let mut is_type3 = false;
    if let Ok(Object::Name(n)) = fd.get(b"Subtype") {
        info.composite = n == b"Type0";
        is_type3 = n == b"Type3";
    }
    if is_type3 {
        if let Some(Object::Array(fm)) = fd.get(b"FontMatrix").ok().and_then(|o| resolve(doc, o)) {
            if fm.len() >= 4 {
                let sx = num(&fm[0]).abs();
                let sy = num(&fm[3]).abs();
                if sx > 1e-9 {
                    info.font_matrix_x = sx;
                }
                if sy > 1e-9 {
                    info.font_matrix_y = sy;
                }
            }
        }
        if let Some(Object::Array(bb)) = fd.get(b"FontBBox").ok().and_then(|o| resolve(doc, o)) {
            if bb.len() >= 4 {
                let top = num(&bb[3]);
                let bot = num(&bb[1]);
                if top > 0.0 {
                    info.ascent = top;
                }
                if bot < 0.0 {
                    info.descent = bot;
                }
            }
        }
    }
    if info.composite {
        info.identity_h = matches!(
            fd.get(b"Encoding").ok().and_then(|o| resolve(doc, o)),
            Some(Object::Name(n)) if n == b"Identity-H"
        );
    } else {
        info.simple_enc = match fd.get(b"Encoding").ok().and_then(|o| resolve(doc, o)) {
            None => SimpleEncoding::WinAnsi,
            Some(Object::Name(n)) if n == b"WinAnsiEncoding" => SimpleEncoding::WinAnsi,
            Some(Object::Name(n)) if n == b"MacRomanEncoding" || n == b"StandardEncoding" => SimpleEncoding::AsciiOnly,
            Some(Object::Dictionary(ed)) => {
                if ed.get(b"Differences").is_ok() {
                    SimpleEncoding::Custom
                } else {
                    match ed.get(b"BaseEncoding").ok().and_then(|o| resolve(doc, o)) {
                        None => SimpleEncoding::WinAnsi,
                        Some(Object::Name(n)) if n == b"WinAnsiEncoding" => SimpleEncoding::WinAnsi,
                        Some(Object::Name(n)) if n == b"MacRomanEncoding" || n == b"StandardEncoding" => SimpleEncoding::AsciiOnly,
                        _ => SimpleEncoding::Custom,
                    }
                }
            }
            _ => SimpleEncoding::Custom,
        };
    }
    if let Ok(o) = fd.get(b"FirstChar") {
        info.first_char = num(o) as i64;
    }
    if let Ok(o) = fd.get(b"LastChar") {
        info.last_char = num(o) as i64;
    }
    info.has_widths = fd.get(b"Widths").is_ok();
    if let Ok(tu) = fd.get(b"ToUnicode") {
        if let Some(Object::Stream(s)) = resolve(doc, tu) {
            let raw = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
            if let Some((map, bfchar)) = parse_to_unicode(&raw) {
                info.to_unicode = Some(map);
                info.bfchar_codes = bfchar;
            }
        }
    }

    // the dictionary the metrics actually live in: a Type0's are on its
    // descendant, not on the font the page selected
    let metrics_dict = if info.composite {
        fd.get(b"DescendantFonts")
            .ok()
            .and_then(|o| resolve(doc, o))
            .and_then(|o| match o {
                Object::Array(a) => a.first().cloned(),
                _ => None,
            })
            .and_then(|o| resolve(doc, &o).cloned())
            .and_then(|o| match o {
                Object::Dictionary(d) => Some(d),
                _ => None,
            })
            .unwrap_or_else(|| fd.clone())
    } else {
        fd.clone()
    };

    if info.composite {
        info.default_width = metrics_dict.get(b"DW").ok().map(num).unwrap_or(1000.0);
        if let Some(Object::Array(w)) = metrics_dict.get(b"W").ok().and_then(|o| resolve(doc, o)) {
            load_cid_widths(doc, w, &mut info.widths);
        }
    } else if let Some(Object::Array(w)) = fd.get(b"Widths").ok().and_then(|o| resolve(doc, o)) {
        for (i, o) in w.iter().enumerate() {
            let width = resolve(doc, o).map(num).unwrap_or(0.0);
            // a zero in /Widths means "no glyph", not "no advance" for our
            // purposes — a box of no width cannot be clicked
            if width > 0.0 {
                info.widths.insert(info.first_char as u32 + i as u32, width);
            }
        }
    }

    if let Some(Object::Dictionary(desc)) = metrics_dict.get(b"FontDescriptor").ok().and_then(|o| resolve(doc, o)) {
        if let Some(fam) = desc.get(b"FontFamily").ok().and_then(|o| resolve(doc, o)) {
            match fam {
                Object::String(b, _) | Object::Name(b) => {
                    info.family = String::from_utf8_lossy(b).trim().to_string();
                }
                _ => {}
            }
        }
        if let Ok(o) = desc.get(b"Ascent") {
            let v = num(o);
            if v > 0.0 {
                info.ascent = v;
            }
        }
        if let Ok(o) = desc.get(b"Descent") {
            let v = num(o);
            if v < 0.0 {
                info.descent = v;
            }
        }
        if let Ok(o) = desc.get(b"CapHeight") {
            let v = num(o);
            if v > 0.0 {
                info.cap_height = v;
            }
        }
        if let Ok(o) = desc.get(b"MissingWidth") {
            let v = num(o);
            if v > 0.0 {
                info.default_width = v;
            }
        }
        if let Ok(o) = desc.get(b"Flags") {
            let f = num(o) as i64;
            info.fixed = f & 1 != 0;
            info.serif = f & 2 != 0;
            info.italic = f & 64 != 0;
            // bit 18 (1<<18, ForceBold)
            if f & (1 << 18) != 0 {
                info.bold = true;
            }
        }
        if let Ok(o) = desc.get(b"StemV") {
            if num(o) >= 120.0 {
                info.bold = true;
            }
        }
        if let Ok(o) = desc.get(b"FontWeight") {
            if num(o) >= 600.0 {
                info.bold = true;
            }
        }
        if let Ok(o) = desc.get(b"ItalicAngle") {
            if num(o).abs() > 0.1 {
                info.italic = true;
            }
        }
        if let Some(Object::Name(n)) = desc.get(b"FontStretch").ok().and_then(|o| resolve(doc, o)) {
            let stretch = String::from_utf8_lossy(n).to_ascii_lowercase();
            if stretch.contains("condensed") || stretch.contains("narrow") {
                info.condensed = true;
            }
        }
    }

    let lower = info.base.to_ascii_lowercase();
    let fam_lower = info.family.to_ascii_lowercase();
    info.bold = info.bold
        || lower.contains("bold")
        || lower.contains("black")
        || lower.contains("heavy")
        || lower.contains("semibold")
        || lower.contains("demi");
    info.italic = info.italic || lower.contains("italic") || lower.contains("oblique");
    info.serif = info.serif
        || lower.contains("times")
        || lower.contains("roman")
        || (lower.contains("serif") && !lower.contains("sans"))
        || lower.contains("georgia")
        || lower.contains("garamond")
        || lower.contains("cambria")
        || lower.contains("palatino");
    info.fixed = info.fixed || lower.contains("courier") || lower.contains("mono") || lower.contains("consol");
    info.condensed = info.condensed
        || lower.contains("narrow")
        || lower.contains("condensed")
        || fam_lower.contains("narrow")
        || fam_lower.contains("condensed");

    // Build a deterministic reverse map for fonts that carry `/ToUnicode` so
    // edits using characters already present in a Type0/subset font keep the
    // page's own font untouched.
    if let Some(tu) = &info.to_unicode {
        fn insert_verified(map: &mut HashMap<char, u32>, ch: char, code: u32) {
            map.entry(ch)
                .and_modify(|prev| {
                    if code < *prev {
                        *prev = code;
                    }
                })
                .or_insert(code);
        }
        if info.composite && info.identity_h {
            let has_w = !info.widths.is_empty();
            for (&code, s) in tu {
                if code == 0 || code > 0xFFFF {
                    continue;
                }
                let mut chars = s.chars();
                let (Some(ch), None) = (chars.next(), chars.next()) else { continue };
                if (has_w && info.widths.contains_key(&code)) || (!has_w && info.bfchar_codes.contains(&code)) {
                    insert_verified(&mut info.verified_encode, ch, code);
                }
            }
        } else if !info.composite && (info.subset || info.simple_enc == SimpleEncoding::Custom) {
            for (&code, s) in tu {
                if code > 0xFF {
                    continue;
                }
                let mut chars = s.chars();
                let (Some(ch), None) = (chars.next(), chars.next()) else { continue };
                let ok_subset = !info.subset || info.bfchar_codes.contains(&code);
                let ok_width = !info.has_widths || info.widths.contains_key(&code);
                if ok_subset && ok_width {
                    insert_verified(&mut info.verified_encode, ch, code);
                }
            }
        }
    }

    if info.widths.is_empty() && !info.composite && !is_type3 {
        info.widths = builtin_widths(&info.base);
    }
    info
}

/// `/W` for a composite font: `[ c [w1 w2 …] cFirst cLast w ]`, mixed freely.
fn load_cid_widths(doc: &Document, w: &[Object], out: &mut HashMap<u32, f64>) {
    let mut i = 0;
    while i < w.len() {
        let first = resolve(doc, &w[i]).map(num).unwrap_or(0.0) as u32;
        match w.get(i + 1).and_then(|o| resolve(doc, o)) {
            Some(Object::Array(list)) => {
                for (k, o) in list.iter().enumerate() {
                    out.insert(first + k as u32, resolve(doc, o).map(num).unwrap_or(0.0));
                }
                i += 2;
            }
            Some(_) => {
                let last = resolve(doc, &w[i + 1]).map(num).unwrap_or(0.0) as u32;
                let width = w.get(i + 2).and_then(|o| resolve(doc, o)).map(num).unwrap_or(0.0);
                // a malformed range must not spin here or hang the listing
                for c in first..=last.min(first.saturating_add(0xFFFF)) {
                    out.insert(c, width);
                }
                i += 3;
            }
            None => break,
        }
    }
}

/// The advance of one run, in text space — what its box is wide.
///
/// ISO 32000 9.4.4: `tx = ((w0 − Tj/1000) × Tfs + Tc + Tw) × Th`, summed over
/// the codes. `Tw` applies to single-byte code 32 only, which is why a composite
/// font's spaces are not padded here.
pub fn run_advance(bytes: &[u8], f: &FontInfo, t: &TextInfo) -> f64 {
    let width_of = |code: u32| f.widths.get(&code).copied().unwrap_or(f.default_width) * f.font_matrix_x;
    let mut total = 0.0;
    if f.composite {
        for c in bytes.chunks(2) {
            let code = if c.len() == 2 { ((c[0] as u32) << 8) | c[1] as u32 } else { c[0] as u32 };
            total += width_of(code) * t.font_size + t.char_spacing;
        }
    } else {
        for b in bytes {
            total += width_of(*b as u32) * t.font_size + t.char_spacing;
            if *b == 32 {
                total += t.word_spacing;
            }
        }
    }
    // TJ's numbers move the pen back, so they come out of the width
    (total - t.kern / 1000.0 * t.font_size) * t.h_scale
}

fn hex_val(b: u8) -> Option<u32> {
    match b {
        b'0'..=b'9' => Some((b - b'0') as u32),
        b'a'..=b'f' => Some((b - b'a' + 10) as u32),
        b'A'..=b'F' => Some((b - b'A' + 10) as u32),
        _ => None,
    }
}

/// UTF-16BE hex string → text, which is how `/ToUnicode` spells its values.
fn utf16be_hex(h: &str) -> String {
    let units: Vec<u16> = h
        .as_bytes()
        .chunks(4)
        .filter(|c| c.len() == 4)
        .filter_map(|c| {
            let mut v = 0u32;
            for b in c {
                v = v * 16 + hex_val(*b)?;
            }
            Some(v as u16)
        })
        .collect();
    String::from_utf16_lossy(&units)
}

/// Pull `beginbfchar`/`beginbfrange` mappings out of a `/ToUnicode` CMap.
///
/// A deliberately small parser: CMaps are PostScript, but the only thing here
/// that needs reading is the two mapping blocks, and every producer writes them
/// the same shape.
fn parse_to_unicode(data: &[u8]) -> Option<(HashMap<u32, String>, HashSet<u32>)> {
    let text = String::from_utf8_lossy(data);
    let mut map: HashMap<u32, String> = HashMap::new();
    let mut bfchar: HashSet<u32> = HashSet::new();

    // tokens are <hex> groups and [ ] array brackets
    let tokens = |s: &str| -> Vec<String> {
        let mut out = Vec::new();
        let b = s.as_bytes();
        let mut i = 0;
        while i < b.len() {
            match b[i] {
                b'<' => {
                    let start = i + 1;
                    let mut j = start;
                    while j < b.len() && b[j] != b'>' {
                        j += 1;
                    }
                    out.push(s[start..j.min(s.len())].to_string());
                    i = j + 1;
                }
                b'[' => {
                    out.push("[".into());
                    i += 1;
                }
                b']' => {
                    out.push("]".into());
                    i += 1;
                }
                _ => i += 1,
            }
        }
        out
    };

    let hex_u32 = |h: &str| -> Option<u32> {
        let mut v = 0u32;
        for b in h.as_bytes() {
            v = v.checked_mul(16)?.checked_add(hex_val(*b)?)?;
        }
        Some(v)
    };

    let mut cursor = text.as_ref();
    while let Some(p) = cursor.find("beginbfchar") {
        let rest = &cursor[p + "beginbfchar".len()..];
        let end = rest.find("endbfchar").unwrap_or(rest.len());
        let t = tokens(&rest[..end]);
        for pair in t.chunks(2) {
            if let [src, dst] = pair {
                if let Some(code) = hex_u32(src) {
                    map.insert(code, utf16be_hex(dst));
                    bfchar.insert(code);
                }
            }
        }
        cursor = &rest[end.min(rest.len())..];
    }

    let mut cursor = text.as_ref();
    while let Some(p) = cursor.find("beginbfrange") {
        let rest = &cursor[p + "beginbfrange".len()..];
        let end = rest.find("endbfrange").unwrap_or(rest.len());
        let t = tokens(&rest[..end]);
        let mut i = 0;
        while i + 2 < t.len() {
            let (lo, hi) = (hex_u32(&t[i]), hex_u32(&t[i + 1]));
            if t[i + 2] == "[" {
                // <lo> <hi> [ <d0> <d1> … ]
                let mut k = i + 3;
                let mut code = lo.unwrap_or(0);
                while k < t.len() && t[k] != "]" {
                    map.insert(code, utf16be_hex(&t[k]));
                    bfchar.insert(code);
                    code += 1;
                    k += 1;
                }
                i = k + 1;
            } else {
                if let (Some(lo), Some(hi)) = (lo, hi) {
                    let base = utf16be_hex(&t[i + 2]);
                    let first = base.chars().next();
                    for (n, code) in (lo..=hi.min(lo + 0xFFFF)).enumerate() {
                        // a range maps consecutively from its first character
                        match first {
                            Some(c) => {
                                let shifted = char::from_u32(c as u32 + n as u32).unwrap_or(c);
                                map.insert(code, shifted.to_string());
                            }
                            None => {
                                map.insert(code, base.clone());
                            }
                        }
                    }
                }
                i += 3;
            }
        }
        cursor = &rest[end.min(rest.len())..];
    }

    if map.is_empty() {
        None
    } else {
        Some((map, bfchar))
    }
}

/// Decode one WinAnsi byte (0x80–0x9F holds typographic punctuation rather than
/// C1 controls) so single-byte runs without `/ToUnicode` round-trip cleanly.
fn win_ansi_char(b: u8) -> char {
    match b {
        0x80 => '€',
        0x82 => '‚',
        0x83 => 'ƒ',
        0x84 => '„',
        0x85 => '…',
        0x86 => '†',
        0x87 => '‡',
        0x88 => 'ˆ',
        0x89 => '‰',
        0x8a => 'Š',
        0x8b => '‹',
        0x8c => 'Œ',
        0x8e => 'Ž',
        0x91 => '‘',
        0x92 => '’',
        0x93 => '“',
        0x94 => '”',
        0x95 => '•',
        0x96 => '–',
        0x97 => '—',
        0x98 => '˜',
        0x99 => '™',
        0x9a => 'š',
        0x9b => '›',
        0x9c => 'œ',
        0x9e => 'ž',
        0x9f => 'Ÿ',
        _ => b as char,
    }
}

/// Read back what a run says, so the editor opens on the real text.
pub fn decode_text(bytes: &[u8], f: &FontInfo) -> String {
    if f.composite {
        // two-byte codes; without a /ToUnicode there is nothing sound to show
        let mut s = String::new();
        for c in bytes.chunks(2) {
            let code = if c.len() == 2 { ((c[0] as u32) << 8) | c[1] as u32 } else { c[0] as u32 };
            match f.to_unicode.as_ref().and_then(|m| m.get(&code)) {
                Some(t) => s.push_str(t),
                None => s.push('\u{FFFD}'),
            }
        }
        return s;
    }
    let mut s = String::new();
    for b in bytes {
        match f.to_unicode.as_ref().and_then(|m| m.get(&(*b as u32))) {
            Some(t) => s.push_str(t),
            None => s.push(if f.simple_enc == SimpleEncoding::WinAnsi { win_ansi_char(*b) } else { *b as char }),
        }
    }
    s
}

/// Encode replacement text with the page's own font, returning the raw bytes
/// and whether to emit them as a literal or hexadecimal PDF string.
fn encode_text_with_format(s: &str, f: &FontInfo) -> Option<(Vec<u8>, lopdf::StringFormat)> {
    if f.composite {
        if !f.identity_h || f.verified_encode.is_empty() {
            return None;
        }
        let mut out = Vec::with_capacity(s.len() * 2);
        for c in s.chars() {
            let code = f
                .verified_encode
                .get(&c)
                .or_else(|| if c == ' ' { f.verified_encode.get(&'\u{00A0}') } else { None })
                .copied()?;
            out.push((code >> 8) as u8);
            out.push((code & 0xFF) as u8);
        }
        return Some((out, lopdf::StringFormat::Hexadecimal));
    }
    if f.subset || f.simple_enc == SimpleEncoding::Custom {
        if f.verified_encode.is_empty() {
            return None;
        }
        let mut out = Vec::with_capacity(s.len());
        for c in s.chars() {
            let code = f
                .verified_encode
                .get(&c)
                .or_else(|| if c == ' ' { f.verified_encode.get(&'\u{00A0}') } else { None })
                .copied()?;
            out.push(code as u8);
        }
        return Some((out, lopdf::StringFormat::Literal));
    }
    let mut out = Vec::with_capacity(s.len());
    for c in s.chars() {
        let code: u8 = match f.simple_enc {
            SimpleEncoding::WinAnsi => fonts::win_ansi(c)?,
            SimpleEncoding::AsciiOnly => {
                let cp = c as u32;
                if (0x20..=0x7E).contains(&cp) {
                    cp as u8
                } else {
                    return None;
                }
            }
            SimpleEncoding::Custom => unreachable!(),
        };
        if f.has_widths {
            if (code as i64) < f.first_char || (code as i64) > f.last_char || !f.widths.contains_key(&(code as u32)) {
                return None;
            }
        }
        out.push(code);
    }
    Some((out, lopdf::StringFormat::Literal))
}

/// Encode replacement text with the page's own font, or `None` when that cannot
/// be done safely — see [`FontInfo`] for what "safely" rules out.
pub fn encode_text(s: &str, f: &FontInfo) -> Option<Vec<u8>> {
    encode_text_with_format(s, f).map(|(b, _)| b)
}

/// Confirm every 2-byte CID in `bytes` resolves to a real glyph inside the
/// page's embedded `CIDFont` (not `.notdef`, and for `CIDFontType2` not a
/// zero-length placeholder glyph left behind by a subsetter).
fn verify_composite_cids(doc: &Document, page_id: ObjectId, res_name: &[u8], text: &str, bytes: &[u8]) -> bool {
    let Some(fd) = font_dict(doc, page_id, res_name) else { return false };
    let Some(desc_font) = fd
        .get(b"DescendantFonts")
        .ok()
        .and_then(|o| resolve(doc, o))
        .and_then(|o| match o {
            Object::Array(a) => a.first().cloned(),
            _ => None,
        })
        .and_then(|o| resolve(doc, &o).cloned())
        .and_then(|o| match o {
            Object::Dictionary(d) => Some(d),
            _ => None,
        })
    else {
        return false;
    };

    enum CidToGid {
        Identity,
        Stream(Vec<u8>),
    }
    let cid_map = match desc_font.get(b"CIDToGIDMap").ok().and_then(|o| resolve(doc, o)) {
        None => CidToGid::Identity,
        Some(Object::Name(n)) if n == b"Identity" => CidToGid::Identity,
        Some(Object::Stream(s)) => {
            let buf = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
            CidToGid::Stream(buf)
        }
        _ => return false,
    };

    let is_cid_type2 = matches!(
        desc_font.get(b"Subtype").ok().and_then(|o| resolve(doc, o)),
        Some(Object::Name(n)) if n == b"CIDFontType2"
    );
    let font_bytes: Option<Vec<u8>> = if is_cid_type2 {
        desc_font
            .get(b"FontDescriptor")
            .ok()
            .and_then(|o| resolve(doc, o))
            .and_then(|o| match o {
                Object::Dictionary(d) => Some(d),
                _ => None,
            })
            .and_then(|desc| {
                let stream_obj = desc.get(b"FontFile2").ok().or_else(|| desc.get(b"FontFile3").ok())?;
                let Object::Stream(s) = resolve(doc, stream_obj)? else { return None };
                Some(s.decompressed_content().unwrap_or_else(|_| s.content.clone()))
            })
    } else {
        None
    };
    let face = font_bytes.as_deref().and_then(|d| ttf_parser::Face::parse(d, 0).ok());

    for (ch, chunk) in text.chars().zip(bytes.chunks_exact(2)) {
        let cid = u16::from_be_bytes([chunk[0], chunk[1]]);
        if cid == 0 {
            return false;
        }
        let gid = match &cid_map {
            CidToGid::Identity => cid,
            CidToGid::Stream(buf) => {
                let off = (cid as usize) * 2;
                if off + 1 >= buf.len() {
                    return false;
                }
                let g = u16::from_be_bytes([buf[off], buf[off + 1]]);
                if g == 0 {
                    return false;
                }
                g
            }
        };
        if let Some(f) = &face {
            if gid >= f.number_of_glyphs() {
                return false;
            }
            if !ch.is_whitespace() && f.glyph_bounding_box(ttf_parser::GlyphId(gid)).is_none() {
                return false;
            }
        }
    }
    true
}

/// Which way a text edit had to be written.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TextEdit {
    /// Re-encoded in the page's own font — visually identical.
    Reuse,
    /// Redrawn in a matched installed font or style-matched Standard-14 face
    /// because the page's font could not spell the new characters.
    Substitute,
}

/// Insert spaces at CamelCase transitions (`ArialNarrow` → `Arial Narrow`,
/// `TimesNewRoman` → `Times New Roman`, `ComicSansMS` → `Comic Sans MS`,
/// `MVBoli` → `MV Boli`).
fn split_camel_case(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len() + 4);
    for (i, &c) in chars.iter().enumerate() {
        if i > 0 && c.is_ascii_uppercase() {
            let prev = chars[i - 1];
            let next_lower = chars.get(i + 1).is_some_and(|n| n.is_ascii_lowercase());
            if prev.is_ascii_lowercase() || (prev.is_ascii_uppercase() && next_lower) {
                out.push(' ');
            }
        }
        out.push(c);
    }
    out
}

/// Strip subset tag (`ABCDEF+`) and PostScript style/vendor suffixes from a
/// `/BaseFont` name (`HHWJRO+ArialNarrow-Bold` → `ArialNarrow`,
/// `TimesNewRomanPS-BoldItalicMT` → `TimesNewRoman`, `ArialMT` → `Arial`).
fn base_family_stem(base: &str) -> String {
    let mut s = if is_subset_name(base) { &base[7..] } else { base };
    if let Some((head, _)) = s.split_once(',') {
        s = head;
    }
    let style_tokens = [
        "bolditalicmt", "boldobliquemt", "bolditalic", "boldoblique",
        "semibolditalic", "demibolditalic", "lightitalic", "mediumitalic",
        "blackitalic", "heavyitalic", "italicmt", "obliquemt", "boldmt",
        "regularmt", "romanmt", "bold", "italic", "oblique", "regular",
        "roman", "medium", "semibold", "demibold", "demi", "light",
        "extralight", "ultralight", "thin", "black", "heavy", "book", "mt",
    ];
    let mut parts: Vec<&str> = s.split('-').collect();
    while parts.len() > 1 {
        let last = parts.last().unwrap().to_ascii_lowercase();
        if style_tokens.contains(&last.as_str()) {
            parts.pop();
        } else {
            break;
        }
    }
    let mut stem = parts.join(" ");
    for suffix in ["PSMT", "MT", "PS"] {
        if stem.len() > suffix.len() && stem.ends_with(suffix) {
            stem.truncate(stem.len() - suffix.len());
            break;
        }
    }
    stem.trim().to_string()
}

/// Ordered installed-font family names to try when matching a PDF font.
fn family_candidates(font: &FontInfo) -> Vec<String> {
    fn push(out: &mut Vec<String>, s: &str) {
        let t = s.trim();
        if !t.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(t)) {
            out.push(t.to_string());
        }
    }

    let mut out: Vec<String> = Vec::new();
    let fam_lower = font.family.to_ascii_lowercase();
    let fam_keeps_width = !font.condensed || fam_lower.contains("narrow") || fam_lower.contains("condensed");
    if !font.family.is_empty() && fam_keeps_width {
        if font.family.contains(' ') {
            push(&mut out, &font.family);
        } else {
            let split = split_camel_case(&font.family);
            push(&mut out, &split);
            push(&mut out, &font.family);
        }
    }
    if !font.base.is_empty() {
        let stem = base_family_stem(&font.base);
        let split = split_camel_case(&stem);
        push(&mut out, &split);
        push(&mut out, &stem);
    }
    if !font.family.is_empty() && !fam_keeps_width {
        push(&mut out, &font.family);
    }

    // Metric-compatible cross-platform twins (e.g. Liberation/Carlito on Linux
    // when Microsoft/Apple families are not installed).
    let twins: &[(&str, &[&str])] = &[
        ("arial narrow", &["Liberation Sans Narrow", "Nimbus Sans Narrow"]),
        ("arial", &["Liberation Sans", "Nimbus Sans"]),
        ("times new roman", &["Liberation Serif", "Nimbus Roman"]),
        ("courier new", &["Liberation Mono", "Nimbus Mono PS"]),
        ("calibri", &["Carlito"]),
        ("cambria", &["Caladea"]),
        ("georgia", &["Gelasio"]),
        ("dejavusans", &["DejaVu Sans"]),
        ("dejavuserif", &["DejaVu Serif"]),
        ("dejavusansmono", &["DejaVu Sans Mono"]),
    ];
    let snapshot = out.clone();
    for cand in &snapshot {
        let key = cand.to_ascii_lowercase();
        for (k, list) in twins {
            if key == *k {
                for &twin in *list {
                    push(&mut out, twin);
                }
            }
        }
    }
    out
}

/// All `/Font` resource entries currently visible on `page_id` (including inherited).
fn page_font_dict(doc: &Document, page_id: ObjectId) -> Option<Dictionary> {
    let res = page_resources(doc, page_id)?;
    match res.get(b"Font").ok().and_then(|o| resolve(doc, o)) {
        Some(Object::Dictionary(fd)) => Some(fd.clone()),
        _ => None,
    }
}

/// Register `res_name => font_id` in `page_id`'s `/Resources /Font` without
/// clobbering any existing entry (resolving indirect `/Resources` and `/Font`).
fn add_page_font(doc: &mut Document, page_id: ObjectId, res_name: &str, font_id: ObjectId) -> Result<(), String> {
    let font_ref = Object::Reference(font_id);

    // The page's /Resources and its /Font may each be indirect; writing a fresh
    // direct dictionary over an indirect one drops every entry the page had.
    let res_obj = {
        let d = doc.get_dictionary(page_id).map_err(|e| format!("page dict: {e}"))?;
        d.get(b"Resources").ok().cloned()
    };
    let res_id: Option<ObjectId> = match &res_obj {
        Some(Object::Reference(id)) => Some(*id),
        _ => None,
    };

    let mut res: Dictionary = match &res_obj {
        Some(Object::Dictionary(d)) => d.clone(),
        Some(Object::Reference(id)) => match doc.get_object(*id) {
            Ok(Object::Dictionary(d)) => d.clone(),
            _ => Dictionary::new(),
        },
        _ => page_resources(doc, page_id).unwrap_or_default(),
    };

    let font_obj = res.get(b"Font").ok().cloned();
    match font_obj {
        Some(Object::Reference(fid)) => {
            if let Ok(Object::Dictionary(fd)) = doc.get_object(fid) {
                let mut fd = fd.clone();
                fd.set(res_name, font_ref);
                doc.set_object(fid, Object::Dictionary(fd));
            }
        }
        Some(Object::Dictionary(mut fd)) => {
            fd.set(res_name, font_ref);
            res.set("Font", Object::Dictionary(fd));
        }
        _ => {
            let mut fd = Dictionary::new();
            fd.set(res_name, font_ref);
            res.set("Font", Object::Dictionary(fd));
        }
    }

    match res_id {
        Some(id) => doc.set_object(id, Object::Dictionary(res)),
        None => {
            let d = doc.get_dictionary_mut(page_id).map_err(|e| format!("page dict: {e}"))?;
            d.set("Resources", Object::Dictionary(res));
        }
    }
    doc.max_id = doc.max_id.max(font_id.0);
    Ok(())
}

/// First free resource name `{prefix}1`, `{prefix}2`, … not already in the page's `/Font` dict.
fn next_free_font_name(doc: &Document, page_id: ObjectId, prefix: &str) -> String {
    let existing = page_font_dict(doc, page_id);
    for n in 1u32.. {
        let name = format!("{prefix}{n}");
        let taken = existing.as_ref().is_some_and(|fd| fd.get(name.as_bytes()).is_ok());
        if !taken {
            return name;
        }
    }
    unreachable!()
}

/// Reuse an `FxCE*` font already embedded on this page when it carries the
/// exact same installed face (`+{ps_name}`) and can encode `text`.
fn find_reusable_embedded(
    doc: &Document,
    page_id: ObjectId,
    ps_name: &str,
    text: &str,
) -> Option<(String, Vec<u8>, lopdf::StringFormat)> {
    let fd = page_font_dict(doc, page_id)?;
    let suffix = format!("+{ps_name}");
    let mut keys: Vec<Vec<u8>> = fd.iter().map(|(k, _)| k.clone()).filter(|k| k.starts_with(b"FxCE")).collect();
    keys.sort();
    for key in keys {
        let info = load_font_info(doc, page_id, &key);
        if info.base.ends_with(&suffix) {
            if let Some((bytes, fmt)) = encode_text_with_format(text, &info) {
                return Some((String::from_utf8_lossy(&key).into_owned(), bytes, fmt));
            }
        }
    }
    None
}

/// Resource name for a style-matched Standard-14 face (`FxF1`..`FxF4` for
/// Helvetica, matching `fonts::FONT_RES`, plus `FxT1`..`FxT4` / `FxC1`..`FxC4`).
fn std14_res_name(family: Std14, bold: bool, italic: bool) -> &'static str {
    let idx = (bold as usize) | ((italic as usize) << 1);
    match family {
        Std14::Helvetica => crate::annotate::FONT_RES[idx],
        Std14::Times => ["FxT1", "FxT2", "FxT3", "FxT4"][idx],
        Std14::Courier => ["FxC1", "FxC2", "FxC3", "FxC4"][idx],
    }
}

/// Horizontal scale factor (`Tz` multiplier) so a Standard-14 fallback matches
/// a condensed or expanded original font (e.g. `Arial Narrow` → `Helvetica` at ~82%).
fn fallback_tz_scale(font: &FontInfo, std14: Std14, size_ratio: f64) -> f64 {
    let mut orig_sum = 0.0;
    let mut std_sum = 0.0;
    let mut count = 0usize;
    let mut sample = |ch: char, code: u32| {
        if !ch.is_ascii_alphanumeric() {
            return;
        }
        let Some(&ow) = font.widths.get(&code) else { return };
        if ow <= 0.0 {
            return;
        }
        let Some(sw) = std14.char_width_1000(ch, font.bold, font.italic) else { return };
        orig_sum += ow * font.font_matrix_x;
        std_sum += sw * 0.001 * size_ratio;
        count += 1;
    };
    if let Some(tu) = &font.to_unicode {
        for (&code, s) in tu {
            let mut chars = s.chars();
            if let (Some(ch), None) = (chars.next(), chars.next()) {
                sample(ch, code);
            }
        }
    } else if !font.composite && font.has_widths {
        for b in b'0'..=b'z' {
            sample(b as char, b as u32);
        }
    }
    if count >= 4 && std_sum > 0.0 {
        let ratio = orig_sum / std_sum;
        if (ratio - 1.0).abs() > 0.08 {
            return ratio.clamp(0.6, 1.4);
        }
        return 1.0;
    }
    if font.condensed {
        return 0.82;
    }
    1.0
}

struct SubFont {
    res_name: String,
    bytes: Vec<u8>,
    format: lopdf::StringFormat,
    size: f64,
    tz_scale: f64,
}

/// Choose the closest font to redraw `new_text` when the page's own font lacks
/// a glyph: first an installed face matching the original family/weight/slant
/// (embedded as Type0 with printable ASCII so later edits reuse it), otherwise
/// a style- and metric-matched Standard-14 face.
fn prepare_substitute(
    doc: &mut Document,
    page_id: ObjectId,
    font: &FontInfo,
    info: &TextInfo,
    new_text: &str,
) -> Result<SubFont, String> {
    let base_size = info.font_size * (font.font_matrix_y / 0.001);
    let matrix_aspect = if font.font_matrix_y > 1e-9 {
        font.font_matrix_x / font.font_matrix_y
    } else {
        1.0
    };
    let candidates = family_candidates(font);
    let explicit_builtin = candidates.first().and_then(|c| fonts::builtin_family(c));

    // Tier 2: embed the matching installed system font (same family, bold, italic).
    if explicit_builtin.is_none() {
        for cand in &candidates {
            let Some(face) = fonts::installed_face(cand, font.bold, font.italic) else { continue };
            if !face.supports_text(new_text) {
                continue;
            }
            let mut sub_size = base_size;
            if font.cap_height > 200.0 {
                let sub_cap = face.cap_height_1000();
                if sub_cap > 200.0 {
                    let ratio = font.cap_height / sub_cap;
                    if (ratio - 1.0).abs() > 0.04 {
                        sub_size *= ratio.clamp(0.5, 2.0);
                    }
                }
            }
            let tz_scale = if (matrix_aspect - 1.0).abs() > 0.04 {
                matrix_aspect.clamp(0.5, 2.0)
            } else {
                1.0
            };
            if let Some((res_name, bytes, format)) = find_reusable_embedded(doc, page_id, face.ps_name(), new_text) {
                return Ok(SubFont { res_name, bytes, format, size: sub_size, tz_scale });
            }
            if let Ok((font_id, cids)) = fonts::embed_face(doc, &face, new_text) {
                let res_name = next_free_font_name(doc, page_id, "FxCE");
                add_page_font(doc, page_id, &res_name, font_id)?;
                let fallback = cids.get(&'?').copied().unwrap_or(0);
                let mut bytes = Vec::with_capacity(new_text.len() * 2);
                for c in new_text.chars() {
                    let c = if c == '\t' { ' ' } else { c };
                    let cid = cids.get(&c).copied().unwrap_or(fallback);
                    bytes.push((cid >> 8) as u8);
                    bytes.push((cid & 0xFF) as u8);
                }
                return Ok(SubFont {
                    res_name,
                    bytes,
                    format: lopdf::StringFormat::Hexadecimal,
                    size: sub_size,
                    tz_scale,
                });
            }
        }
    }

    // Tier 3: style- and metric-matched Standard-14 face.
    let std14 = explicit_builtin.unwrap_or_else(|| {
        if font.fixed {
            Std14::Courier
        } else if font.serif {
            Std14::Times
        } else {
            fonts::fallback_family(&font.base)
        }
    });
    let res_name = std14_res_name(std14, font.bold, font.italic);
    let already = page_font_dict(doc, page_id).is_some_and(|fd| fd.get(res_name.as_bytes()).is_ok());
    if !already {
        let font_id = fonts::add_std14_font(doc, std14, font.bold, font.italic);
        add_page_font(doc, page_id, res_name, font_id)?;
    }

    let mut sub_size = base_size;
    if font.cap_height > 200.0 {
        let std_cap = std14.cap_height_1000(font.bold, font.italic);
        let ratio = font.cap_height / std_cap;
        if (ratio - 1.0).abs() > 0.04 {
            sub_size *= ratio.clamp(0.5, 2.0);
        }
    }
    let size_ratio = if info.font_size.abs() > 1e-9 {
        (sub_size / info.font_size).abs()
    } else {
        1.0
    };
    let tz_scale = fallback_tz_scale(font, std14, size_ratio);
    let bytes: Vec<u8> = new_text.chars().map(|c| fonts::win_ansi(c).unwrap_or(b'?')).collect();
    Ok(SubFont {
        res_name: res_name.to_string(),
        bytes,
        format: lopdf::StringFormat::Literal,
        size: sub_size,
        tz_scale,
    })
}

/// Replace the string a text run shows.
///
/// Reuses the page's own font whenever every character in `new_text` is already
/// present in its encoding (including embedded Type0/`Identity-H` and subset
/// fonts with verified glyphs). When a character is missing, embeds the closest
/// installed system face — or falls back to a style- and metric-matched
/// Standard-14 face — and restores the page's own font (and horizontal scale)
/// immediately afterwards so nothing following this run is affected.
pub fn set_text(
    doc: &mut Document,
    page_id: ObjectId,
    ops: &mut Vec<Operation>,
    m: &Marking,
    new_text: &str,
) -> Result<TextEdit, String> {
    let info = m.text.clone().ok_or("that item is not text")?;
    let op_name = ops[m.paint].operator.clone();

    // Showing nothing needs no font at all. Worth its own arm because it is not
    // a rare case: a line rejoined into its first run empties every other run it
    // was made of, and routing those through the substitute path below would add
    // a substitute font to the page's resources to draw an empty string with.
    if new_text.is_empty() {
        // `'` and `"` also advance to the next line, which must still happen
        ops[m.paint] = if op_name == "'" || op_name == "\"" {
            Operation::new("T*", vec![])
        } else {
            Operation::new("Tj", vec![Object::String(Vec::new(), lopdf::StringFormat::Literal)])
        };
        return Ok(TextEdit::Reuse);
    }

    let font = load_font_info(doc, page_id, &info.font_res);

    if let Some((bytes, fmt)) = encode_text_with_format(new_text, &font) {
        let verified = !font.composite || verify_composite_cids(doc, page_id, &info.font_res, new_text, &bytes);
        if verified {
            let str_obj = Object::String(bytes, fmt);
            let operands = &mut ops[m.paint].operands;
            match op_name.as_str() {
                "Tj" | "'" => {
                    if operands.is_empty() {
                        operands.push(str_obj);
                    } else {
                        operands[0] = str_obj;
                    }
                }
                "\"" => {
                    while operands.len() < 3 {
                        operands.push(Object::Integer(0));
                    }
                    operands[2] = str_obj;
                }
                // a TJ's kerning array is meaningless once the string changes
                "TJ" => {
                    ops[m.paint] = Operation::new("Tj", vec![str_obj]);
                }
                _ => return Err(format!("unexpected text operator {op_name}")),
            }
            return Ok(TextEdit::Reuse);
        }
    }

    // Substitute: select the matched font (and optional horizontal scale), show,
    // then put the page's own font and scaling back so nothing drawn after this
    // run is affected.
    let sub = prepare_substitute(doc, page_id, &font, &info, new_text)?;
    let show = Object::String(sub.bytes, sub.format);

    let mut repl = Vec::with_capacity(6);
    if op_name == "\"" && ops[m.paint].operands.len() >= 2 {
        let aw = ops[m.paint].operands[0].clone();
        let ac = ops[m.paint].operands[1].clone();
        repl.push(Operation::new("Tw", vec![aw]));
        repl.push(Operation::new("Tc", vec![ac]));
    }
    repl.push(Operation::new(
        "Tf",
        vec![Object::Name(sub.res_name.into_bytes()), Object::Real(sub.size as f32)],
    ));
    let adjust_tz = (sub.tz_scale - 1.0).abs() > 1e-3;
    if adjust_tz {
        repl.push(Operation::new(
            "Tz",
            vec![Object::Real((info.h_scale * 100.0 * sub.tz_scale) as f32)],
        ));
    }
    repl.push(Operation::new(if op_name == "'" || op_name == "\"" { "'" } else { "Tj" }, vec![show]));
    if adjust_tz {
        repl.push(Operation::new("Tz", vec![Object::Real((info.h_scale * 100.0) as f32)]));
    }
    if !info.font_res.is_empty() {
        repl.push(Operation::new(
            "Tf",
            vec![Object::Name(info.font_res.clone()), Object::Real(info.font_size as f32)],
        ));
    }
    ops.splice(m.paint..=m.paint, repl);
    Ok(TextEdit::Substitute)
}

// ---------------------------------------------------------------- listing

#[derive(serde::Serialize)]
pub struct SubpathOut {
    pub points: Vec<[f64; 2]>,
    pub closed: bool,
}

/// One editable item, in PDF user space, as the frontend receives it.
#[derive(serde::Serialize)]
#[serde(tag = "kind")]
pub enum ItemOut {
    #[serde(rename = "path")]
    Path {
        index: usize,
        subpaths: Vec<SubpathOut>,
        bbox: [f64; 4],
        clips: bool,
        editable: bool,
        note: Option<String>,
    },
    /// A text run, described as the *quad it draws in* rather than as a box.
    ///
    /// `origin`→`end` is the baseline, `up` and `down` are the ascent and
    /// descent as vectors off it. Four numbers of axis-aligned box cannot say
    /// where rotated text is, and a title block's vertical labels are text like
    /// any other — so the editor is placed from these and rotates with the run.
    #[serde(rename = "text")]
    Text {
        index: usize,
        text: String,
        origin: [f64; 2],
        end: [f64; 2],
        up: [f64; 2],
        down: [f64; 2],
        /// One em as a vector, so the editor can set a type size in the page's
        /// own terms. `fontSize` alone cannot: a CAD producer writes `1 Tf` and
        /// puts the size in the text matrix, and an editor that believed the
        /// operand drew the run at one point tall.
        em: [f64; 2],
        bbox: [f64; 4],
        #[serde(rename = "fontSize")]
        font_size: f64,
        #[serde(rename = "fontRes")]
        font_res: String,
        #[serde(rename = "fontName")]
        font_name: String,
        bold: bool,
        italic: bool,
        serif: bool,
        fixed: bool,
        /// `#rrggbb`, so the editor draws in the run's own ink.
        color: String,
        encoding: &'static str,
        editable: bool,
        note: Option<String>,
    },
}

fn hits(b: &Bounds, filter: Option<[f64; 4]>) -> bool {
    let Some(r) = filter else { return true };
    if !b.any {
        return false;
    }
    // any overlap — a hairline has no area, so a point query is given a radius
    !(r[2] < b.x0 || r[0] > b.x1 || r[3] < b.y0 || r[1] > b.y1)
}

/// Enumerate the page's editable content, optionally only what meets `filter`
/// (a rect in PDF user space).
///
/// The filter is what makes this usable on a real drawing: page 1 of a six-sheet
/// A3 set holds 44,480 path runs, and shipping all of them to answer one click
/// is several megabytes of JSON for one item's worth of information.
pub fn list_items(doc: &Document, page_id: ObjectId, filter: Option<[f64; 4]>, want_text: bool, want_paths: bool) -> Result<Vec<ItemOut>, String> {
    list_items_filtered(doc, page_id, filter, want_text, want_paths, None)
}

pub fn list_items_filtered(
    doc: &Document,
    page_id: ObjectId,
    filter: Option<[f64; 4]>,
    want_text: bool,
    want_paths: bool,
    only_index: Option<usize>,
) -> Result<Vec<ItemOut>, String> {
    let ops = crate::content::page_operations(doc, page_id)?;

    // One FontInfo per resource name, not per run: a title block is hundreds of
    // runs in three fonts, and parsing a /ToUnicode CMap per run is the whole
    // cost of listing a page.
    let fonts: std::cell::RefCell<HashMap<Vec<u8>, std::rc::Rc<FontInfo>>> = std::cell::RefCell::new(HashMap::new());
    let font_for = |res: &[u8]| -> std::rc::Rc<FontInfo> {
        if let Some(f) = fonts.borrow().get(res) {
            return f.clone();
        }
        let f = std::rc::Rc::new(load_font_info(doc, page_id, res));
        fonts.borrow_mut().insert(res.to_vec(), f.clone());
        f
    };

    // Scanned with the real widths, so a run's box is where its glyphs are and
    // two shows on one line do not stack on top of each other.
    let marks = scan_with(&ops, &|t: &TextInfo| run_advance(&t.bytes, &font_for(&t.font_res), t));
    let mut out = Vec::new();

    for m in &marks {
        if let Some(want) = only_index {
            if m.index != want {
                continue;
            }
        }
        // Text is filtered against its refined box below — the scanned one is
        // built from ascent-less guesses and would drop runs a click did hit.
        if m.kind != Kind::Text && !hits(&m.bounds, filter) {
            continue;
        }
        match m.kind {
            Kind::Path if want_paths => {
                let geo = path_geometry(&ops, m.start, m.paint);
                let subpaths: Vec<SubpathOut> = geo
                    .iter()
                    .map(|s| SubpathOut {
                        points: s.anchors.iter().map(|a| { let (x, y) = apply(m.ctm, a.x, a.y); [x, y] }).collect(),
                        closed: s.closed,
                    })
                    .filter(|s| !s.points.is_empty())
                    .collect();
                if subpaths.is_empty() {
                    continue;
                }
                let degenerate = invert(m.ctm).is_none();
                let note = if m.clips {
                    Some("this path also sets the clipping region for other content".to_string())
                } else if degenerate {
                    Some("this path is drawn under a collapsed transform".to_string())
                } else {
                    None
                };
                out.push(ItemOut::Path {
                    index: m.index,
                    subpaths,
                    bbox: m.bounds.arr(),
                    clips: m.clips,
                    editable: !m.clips && !degenerate,
                    note,
                });
            }
            Kind::Text if want_text => {
                let Some(info) = &m.text else { continue };
                let font = font_for(&info.font_res);

                // the quad the run draws in: baseline from origin to end, hung
                // between the font's ascent and descent
                let full = mul(info.tm, m.ctm);
                let adv = run_advance(&info.bytes, &font, info);
                let asc = font.ascent * font.font_matrix_y * info.font_size;
                let desc = font.descent * font.font_matrix_y * info.font_size;
                let (ox, oy) = apply(full, 0.0, info.rise);
                let (ex, ey) = apply(full, adv, info.rise);
                let up = apply_vec(full, 0.0, asc);
                let down = apply_vec(full, 0.0, desc);
                let mut b = Bounds::default();
                for (px, py) in [(ox, oy), (ex, ey)] {
                    for (vx, vy) in [up, down] {
                        b.add(px + vx, py + vy);
                    }
                }
                if !hits(&b, filter) {
                    continue;
                }

                let text = decode_text(&info.bytes, &font);
                let can_reuse = encode_text(&text, &font).is_some();
                let (encoding, note) = if can_reuse {
                    ("reuse", None)
                } else if font.composite {
                    ("substitute", Some(format!("{} is a composite font — edits will use a matching font", font.base)))
                } else if font.subset {
                    ("substitute", Some(format!("{} is embedded as a subset — edits will use a matching font", font.base)))
                } else {
                    ("substitute", Some("this font cannot encode new characters — edits will use a matching font".to_string()))
                };
                let c = |v: f64| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
                out.push(ItemOut::Text {
                    index: m.index,
                    text,
                    origin: [ox, oy],
                    end: [ex, ey],
                    up: [up.0, up.1],
                    down: [down.0, down.1],
                    em: {
                        let e = apply_vec(full, 0.0, info.font_size * (font.font_matrix_y / 0.001));
                        [e.0, e.1]
                    },
                    bbox: b.arr(),
                    font_size: info.font_size,
                    font_res: String::from_utf8_lossy(&info.font_res).to_string(),
                    font_name: family_candidates(&font).into_iter().next().unwrap_or_else(|| font.base.clone()),
                    bold: font.bold,
                    italic: font.italic,
                    serif: font.serif,
                    fixed: font.fixed,
                    color: format!("#{:02x}{:02x}{:02x}", c(info.fill[0]), c(info.fill[1]), c(info.fill[2])),
                    encoding,
                    editable: true,
                    note,
                });
            }
            _ => {}
        }
    }
    Ok(out)
}
