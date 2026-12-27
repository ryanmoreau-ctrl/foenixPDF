//! Converts foenix markups into ISO 32000 annotation dictionaries with
//! generated appearance streams, and can also paint markups directly into
//! page content (flattening).

pub use crate::fonts::{FontSet, FONT_RES};
use crate::fonts::TextFace;
use crate::model::{hex_rgb, pdf_text, Markup, Pt, StyledSeg, TextRun};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};

/// Simple content-stream painter in PDF user space (bottom-left origin, y-up).
pub struct Painter {
    ops: Vec<u8>,
}

impl Painter {
    pub fn new() -> Self {
        Self { ops: Vec::new() }
    }
    pub(crate) fn num(v: f64) -> String {
        if (v.fract()).abs() < 1e-9 {
            format!("{}", v as i64)
        } else {
            format!("{:.3}", v)
        }
    }
    pub fn op(&mut self, s: &str) {
        self.ops.extend_from_slice(s.as_bytes());
        self.ops.push(b'\n');
    }
    pub fn stroke_color(&mut self, hex: &str) {
        let (r, g, b) = hex_rgb(hex);
        self.op(&format!("{} {} {} RG", Self::num(r), Self::num(g), Self::num(b)));
    }
    pub fn fill_color(&mut self, hex: &str) {
        let (r, g, b) = hex_rgb(hex);
        self.op(&format!("{} {} {} rg", Self::num(r), Self::num(g), Self::num(b)));
    }
    pub fn line_width(&mut self, w: f64) {
        self.op(&format!("{} w", Self::num(w)));
    }
    /// Select a graphics state from the resource dictionary (`/name gs`). The
    /// caller must have put `name` in the `/ExtGState` the stream can see.
    pub fn gs(&mut self, name: &str) {
        self.op(&format!("/{name} gs"));
    }
    /// Set the dash for `style` at width `w`, allowing for the round caps
    /// every outline but the highlighter's is stroked with.
    pub fn dash(&mut self, style: &str, w: f64) {
        self.dash_capped(style, w, true);
    }
    pub fn dash_capped(&mut self, style: &str, w: f64, round_cap: bool) {
        let d = match dash_pattern(style, w, round_cap) {
            Some(d) => format!("[{}] 0 d", d.iter().map(|v| Self::num(*v)).collect::<Vec<_>>().join(" ")),
            None => "[] 0 d".to_string(),
        };
        self.op(&d);
    }
    pub fn moveto(&mut self, x: f64, y: f64) {
        self.op(&format!("{} {} m", Self::num(x), Self::num(y)));
    }
    pub fn lineto(&mut self, x: f64, y: f64) {
        self.op(&format!("{} {} l", Self::num(x), Self::num(y)));
    }
    pub fn curveto(&mut self, x1: f64, y1: f64, x2: f64, y2: f64, x3: f64, y3: f64) {
        self.op(&format!(
            "{} {} {} {} {} {} c",
            Self::num(x1),
            Self::num(y1),
            Self::num(x2),
            Self::num(y2),
            Self::num(x3),
            Self::num(y3)
        ));
    }
    pub fn rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        self.op(&format!("{} {} {} {} re", Self::num(x), Self::num(y), Self::num(w), Self::num(h)));
    }
    pub fn close(&mut self) {
        self.op("h");
    }
    pub fn stroke(&mut self) {
        self.op("S");
    }
    pub fn fill(&mut self) {
        self.op("f");
    }
    pub fn fill_stroke(&mut self) {
        self.op("B");
    }
    /// Turn the current path into a clipping path (non-zero winding) and discard it.
    pub fn clip(&mut self) {
        self.op("W n");
    }
    pub fn save_state(&mut self) {
        self.op("q");
    }
    pub fn restore_state(&mut self) {
        self.op("Q");
    }
    /// One line of text in `face`, its baseline starting at (x, y), filled in
    /// `color`. A face standing in for a bold or italic the family does not
    /// have is drawn the way the web view fakes one: stroked as well as filled
    /// for bold, sheared for italic.
    pub fn text(&mut self, face: &TextFace, size: f64, x: f64, y: f64, text: &str, color: &str) {
        if text.is_empty() {
            return;
        }
        let fake_bold = face.synthetic_bold();
        if fake_bold {
            self.save_state();
            self.stroke_color(color);
            self.line_width(size * 0.03);
        }
        self.fill_color(color);
        let at = if face.synthetic_italic() {
            format!("1 0 0.2126 1 {} {} Tm", Self::num(x), Self::num(y))
        } else {
            format!("{} {} Td", Self::num(x), Self::num(y))
        };
        self.op(&format!("BT /{} {} Tf {}{}", face.res, Self::num(size), at, if fake_bold { " 2 Tr" } else { "" }));
        self.ops.extend_from_slice(&face.encode(text));
        self.ops.extend_from_slice(b" Tj\nET\n");
        if fake_bold {
            self.restore_state();
        }
    }
    /// One line of text placed by `tm` (a whole `Tm` operator) and moved `dx`
    /// along its own baseline, filled in `color` over a white outline `halo`
    /// wide — SVG's `stroke="#fff"` under `paint-order: stroke`, which is how the
    /// screen sets a measurement label off the drawing under it.
    pub fn halo_text(&mut self, face: &TextFace, size: f64, tm: &str, dx: f64, text: &str, color: &str, halo: f64) {
        if text.is_empty() {
            return;
        }
        let enc = face.encode(text);
        let start = format!("BT /{} {} Tf {} {} 0 Td", face.res, Self::num(size), tm, Self::num(dx));
        self.save_state();
        self.stroke_color("#ffffff");
        self.line_width(halo);
        self.op("1 j");
        self.op(&format!("{start} 1 Tr"));
        self.ops.extend_from_slice(&enc);
        self.ops.extend_from_slice(b" Tj\nET\n");
        self.restore_state();
        self.fill_color(color);
        self.op(&start);
        self.ops.extend_from_slice(&enc);
        self.ops.extend_from_slice(b" Tj\nET\n");
    }
    pub fn ellipse_path(&mut self, cx: f64, cy: f64, rx: f64, ry: f64) {
        // 4-bezier circle approximation
        let k = 0.552_284_749_8;
        self.moveto(cx + rx, cy);
        self.curveto(cx + rx, cy + ry * k, cx + rx * k, cy + ry, cx, cy + ry);
        self.curveto(cx - rx * k, cy + ry, cx - rx, cy + ry * k, cx - rx, cy);
        self.curveto(cx - rx, cy - ry * k, cx - rx * k, cy - ry, cx, cy - ry);
        self.curveto(cx + rx * k, cy - ry, cx + rx, cy - ry * k, cx + rx, cy);
        self.close();
    }
    pub fn polyline(&mut self, pts: &[(f64, f64)], close: bool) {
        if pts.is_empty() {
            return;
        }
        self.moveto(pts[0].0, pts[0].1);
        for p in &pts[1..] {
            self.lineto(p.0, p.1);
        }
        if close {
            self.close();
        }
    }
    /// Polyline/polygon where individual edges `i -> i+1` may carry a quadratic
    /// Bezier control point (`curves["i"]`), emitted as exact cubic Bezier `c`.
    pub fn curved_polyline(
        &mut self,
        pts: &[(f64, f64)],
        curves: Option<&std::collections::HashMap<usize, (f64, f64)>>,
        close: bool,
    ) {
        if pts.is_empty() {
            return;
        }
        let Some(cmap) = curves.filter(|c| !c.is_empty()) else {
            self.polyline(pts, close);
            return;
        };
        self.moveto(pts[0].0, pts[0].1);
        let n = pts.len();
        let edges = if close && n > 2 { n } else { n.saturating_sub(1) };
        for i in 0..edges {
            let a = pts[i];
            let b = pts[(i + 1) % n];
            if let Some(&ctrl) = cmap.get(&i) {
                let c1 = (a.0 + 2.0 / 3.0 * (ctrl.0 - a.0), a.1 + 2.0 / 3.0 * (ctrl.1 - a.1));
                let c2 = (b.0 + 2.0 / 3.0 * (ctrl.0 - b.0), b.1 + 2.0 / 3.0 * (ctrl.1 - b.1));
                self.curveto(c1.0, c1.1, c2.0, c2.1, b.0, b.1);
            } else {
                self.lineto(b.0, b.1);
            }
        }
        if close {
            self.close();
        }
    }
    /// Freehand ink: a quadratic through the midpoint of each pair of captured
    /// points, with the shared point as the control.
    ///
    /// This must stay the same curve `core/ink.ts` draws on screen, or a stroke
    /// changes shape the moment the file is saved and opened elsewhere. PDF has
    /// no quadratic operator, so each one is written as its equal cubic: the
    /// control points sit two thirds of the way from each end toward the
    /// quadratic's own control.
    pub fn smooth_path(&mut self, pts: &[(f64, f64)]) {
        match pts.len() {
            0 => return,
            // a tap is a zero-length line; the round cap makes it a dot
            1 => {
                self.moveto(pts[0].0, pts[0].1);
                self.lineto(pts[0].0, pts[0].1);
                return;
            }
            2 => {
                self.moveto(pts[0].0, pts[0].1);
                self.lineto(pts[1].0, pts[1].1);
                return;
            }
            _ => {}
        }
        self.moveto(pts[0].0, pts[0].1);
        let mut from = pts[0];
        for i in 1..pts.len() - 1 {
            let ctrl = pts[i];
            let to = ((ctrl.0 + pts[i + 1].0) / 2.0, (ctrl.1 + pts[i + 1].1) / 2.0);
            let c1 = (from.0 + 2.0 / 3.0 * (ctrl.0 - from.0), from.1 + 2.0 / 3.0 * (ctrl.1 - from.1));
            let c2 = (to.0 + 2.0 / 3.0 * (ctrl.0 - to.0), to.1 + 2.0 / 3.0 * (ctrl.1 - to.1));
            self.curveto(c1.0, c1.1, c2.0, c2.1, to.0, to.1);
            from = to;
        }
        let last = *pts.last().unwrap();
        self.lineto(last.0, last.1);
    }
    pub fn cloud_path(&mut self, pts: &[(f64, f64)], close: bool) {
        if pts.len() < 2 {
            return;
        }
        let mut all = pts.to_vec();
        if close {
            all.push(pts[0]);
        }
        self.moveto(all[0].0, all[0].1);
        for w in all.windows(2) {
            let ((ax, ay), (bx, by)) = (w[0], w[1]);
            let len = (bx - ax).hypot(by - ay);
            if len < 0.01 {
                continue;
            }
            let (arcs, seg) = cloud_arcs(len);
            // along the edge, and the side its bumps stand out on (left of travel)
            let (dx, dy) = ((bx - ax) / len, (by - ay) / len);
            let (nx, ny) = (-dy, dx);
            // MarkupSvg's arc — `A r r 0 0 1` with r the chord / 1.6, a 106°
            // arc standing a quarter of its chord off the edge — as one cubic.
            // It was a half-sine 1.6 times as tall, so a cloud came out of
            // Flatten and every other viewer much bumpier than it was drawn.
            let (u, v) = (seg * 0.25, seg / 3.0);
            for k in 0..arcs {
                let t0 = k as f64 / arcs as f64;
                let t1 = (k + 1) as f64 / arcs as f64;
                let (sx, sy) = (ax + (bx - ax) * t0, ay + (by - ay) * t0);
                let (ex, ey) = (ax + (bx - ax) * t1, ay + (by - ay) * t1);
                self.curveto(sx + dx * u + nx * v, sy + dy * u + ny * v, ex - dx * u + nx * v, ey - dy * u + ny * v, ex, ey);
            }
        }
        if close {
            self.close();
        }
    }
    pub fn finish(self) -> Vec<u8> {
        self.ops
    }
}

/// How a revision cloud splits an edge `len` long into bumps — `cloudPath` in
/// MarkupSvg: how many, and each one's chord.
fn cloud_arcs(len: f64) -> (usize, f64) {
    let r = (len / 3.0).clamp(3.0, 14.0);
    let arcs = (len / (r * 1.6)).round().max(1.0) as usize;
    (arcs, len / arcs as f64)
}

/// How far a cloud's bumps stand off its outline: a quarter of the widest
/// bump's chord, which can be 7pt — past the padding `/Rect` was given, so the
/// outer half of every bump was clipped away in the saved annotation.
fn cloud_bulge(m: &Markup) -> f64 {
    if !matches!(m.kind.as_str(), "cloud" | "cloudplus") || m.points.len() < 2 {
        return 0.0;
    }
    let n = m.points.len();
    (0..n)
        .map(|i| {
            let (a, b) = (&m.points[i], &m.points[(i + 1) % n]);
            cloud_arcs((b.x - a.x).hypot(b.y - a.y)).1 * 0.25
        })
        .fold(0.0, f64::max)
}

/// The page box the app's coordinates are measured from.
///
/// **Not the same thing as the page's size**, and the difference is not
/// theoretical. A `/MediaBox` need not start at the origin — many CAD-exported
/// drawings use a centred box like `[-1191.97 -841.89 1191.97 841.89]` — and
/// where a `/CropBox` narrows the
/// media box, the crop box is what pdf.js displays and therefore what view
/// space is anchored to. Carrying only a width and a height threw both facts
/// away: on that file every markup was written a full half-page from where it
/// was drawn, visible in any other viewer and baked in by Flatten.
#[derive(Clone, Copy, Debug)]
pub struct PageBox {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

impl PageBox {
    /// A box at the origin — for pages we generate ourselves, and for tests.
    pub fn size(w: f64, h: f64) -> Self {
        PageBox { x0: 0.0, y0: 0.0, x1: w, y1: h }
    }
    pub fn w(&self) -> f64 {
        self.x1 - self.x0
    }
    pub fn h(&self) -> f64 {
        self.y1 - self.y0
    }
}

/// Convert a model-space point (top-left origin, y-down, possibly rotated view)
/// into page PDF user space (bottom-left origin, y-up, unrotated).
pub fn to_pdf(p: &Pt, rotation: i64, b: PageBox) -> (f64, f64) {
    let (w, h) = (b.w(), b.h());
    // first: undo the view rotation (display coords -> unrotated top-left coords)
    let (ux, uy) = match rotation.rem_euclid(360) {
        90 => (p.y, h - p.x),
        180 => (w - p.x, h - p.y),
        270 => (w - p.y, p.x),
        _ => (p.x, p.y),
    };
    // then: off the box's own top-left corner, which is only (0,0) when the
    // page says it is
    (b.x0 + ux, b.y1 - uy)
}

/// The `cm` operands that place a unit-square XObject — a snapshot's Form, or an
/// image — over the box a markup occupies in *view* space.
///
/// Derived from where the box's own corners land rather than by cases: the
/// matrix maps the unit square's (0,1)/(1,1)/(0,0) onto the box's top-left,
/// top-right and bottom-left, so whatever `to_pdf` does to the page — including
/// a `/Rotate` the appearance stream knows nothing about — the picture follows
/// it. On an unrotated page this reduces exactly to `bw 0 0 bh x y cm`.
pub fn place_unit_box(pt: &Pt, bw: f64, bh: f64, rotation: i64, b: PageBox) -> String {
    let tl = to_pdf(pt, rotation, b);
    let tr = to_pdf(&Pt { x: pt.x + bw, y: pt.y }, rotation, b);
    let bl = to_pdf(&Pt { x: pt.x, y: pt.y + bh }, rotation, b);
    let (a, b) = (tr.0 - tl.0, tr.1 - tl.1);
    let (c, d) = (tl.0 - bl.0, tl.1 - bl.1);
    format!(
        "{} {} {} {} {} {} cm",
        Painter::num(a),
        Painter::num(b),
        Painter::num(c),
        Painter::num(d),
        Painter::num(bl.0),
        Painter::num(bl.1),
    )
}

/// Markups held as a box rather than a real vertex list. Mirrors `BOX_SHAPES` in
/// core/geometry.ts, which `outlinePoints` — and therefore `rotationCenter` —
/// reads the same way.
const BOX_KINDS: [&str; 11] = [
    "rectangle", "ellipse", "highlight", "textbox", "image", "snapshot", "stamp", "note", "measure-radius", "callout", "flag",
];

/// Mirror of `flagBoxSize` in `src/core/flags.ts`: `(w, h, pennant_h)` in view points.
fn flag_box_size(m: &Markup) -> (f64, f64, f64) {
    let fs = if m.font_size > 0.0 { m.font_size.clamp(8.0, 24.0) } else { 10.0 };
    let title = m.text.as_deref().unwrap_or("").trim();
    let char_w = fs * if m.bold { 0.62 } else { 0.56 };
    let pennant_h = (fs * 1.75).max(18.0);
    let pole_h = (pennant_h + 10.0).max(26.0);
    let auto_w = (title.chars().count() as f64 * char_w + 22.0).clamp(44.0, 260.0);
    let w = m.width.unwrap_or(auto_w).max(36.0);
    let h = m.height.unwrap_or(pole_h).max(pole_h);
    (w, h, pennant_h.min(h - 6.0))
}

/// Mirror of `flagInkColor` in `src/core/flags.ts`: high-contrast text color for a flag pennant.
fn flag_ink_color(bg_hex: &str) -> &'static str {
    let (r, g, b) = hex_rgb(bg_hex);
    let lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if lum > 0.58 { "#0f172a" } else { "#ffffff" }
}

/// The point a markup's own `rotation` turns it about, in view space.
///
/// **Must agree with `rotationCenter` in core/geometry.ts.** Rotation is a
/// render transform on both sides — the geometry is stored unturned — so a
/// pivot that differs by so much as a point moves every rotated markup between
/// the screen and the saved file.
fn rotation_center(m: &Markup) -> Pt {
    let mut pts: Vec<Pt> = m.points.clone();
    if m.kind == "flag" && m.points.len() == 1 {
        if let Some(p) = m.points.first() {
            let (w, h, _) = flag_box_size(m);
            pts.push(Pt { x: p.x + w, y: p.y + h });
        }
    } else if BOX_KINDS.contains(&m.kind.as_str()) && m.points.len() == 1 {
        if let (Some(p), Some(w), Some(h)) = (m.points.first(), m.width, m.height) {
            pts.push(Pt { x: p.x + w, y: p.y + h });
        }
    } else if BOX_KINDS.contains(&m.kind.as_str()) && m.points.len() > 2 {
        // a two-corner box that carries extra points (a callout's leader) is
        // bounded by its first two, as `outlinePoints` bounds it
        pts.truncate(2);
    }
    if pts.is_empty() {
        return Pt { x: 0.0, y: 0.0 };
    }
    let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for p in &pts {
        x0 = x0.min(p.x);
        y0 = y0.min(p.y);
        x1 = x1.max(p.x);
        y1 = y1.max(p.y);
    }
    Pt { x: (x0 + x1) / 2.0, y: (y0 + y1) / 2.0 }
}

/// A view-space point turned by `deg` about `c`, y-down — the same turn
/// `rotatePoint` makes in core/geometry.ts.
fn rotate_view(p: &Pt, c: &Pt, deg: f64) -> Pt {
    let r = deg.to_radians();
    let (cos, sin) = (r.cos(), r.sin());
    let (dx, dy) = (p.x - c.x, p.y - c.y);
    Pt { x: c.x + dx * cos - dy * sin, y: c.y + dx * sin + dy * cos }
}

/// The `cm` that turns a markup by its own `rotation`, in PDF user space, or
/// `None` when it is not turned.
///
/// Applied as a matrix rather than by turning the points, for the same reason
/// the frontend turns a `<g>`: a rectangle is two corners and an ellipse two
/// radii, and neither survives having its points rotated — the first would come
/// back as the upright box of its own diagonal. It also carries the arms the
/// painter cannot express as points at all: text, a stamp, a placed picture.
///
/// Derived from where three view-space points land under `to_pdf` rather than
/// written out by cases, exactly as `place_unit_box` is: `to_pdf` folds in the
/// page's own `/Rotate` and the flip to y-up, and a matrix built from its own
/// output cannot disagree with it about either.
///
/// **Rotation used to be dropped entirely on the way out** — the screen turned
/// the shape and nothing else did, so a turned markup saved, flattened and
/// printed upright, and reopening the file put it back the way it was drawn.
pub fn rotation_cm(m: &Markup, rotation: i64, b: PageBox) -> Option<String> {
    if m.rotation.abs() < 1e-9 || m.points.is_empty() {
        return None;
    }
    let c = rotation_center(m);
    let e1 = Pt { x: c.x + 1.0, y: c.y };
    let e2 = Pt { x: c.x, y: c.y + 1.0 };
    let p0 = to_pdf(&c, rotation, b);
    // the view basis as PDF sees it (orthonormal — `to_pdf` is rigid) …
    let u = sub(to_pdf(&e1, rotation, b), p0);
    let v = sub(to_pdf(&e2, rotation, b), p0);
    // … and where the turn sends it
    let q1 = sub(to_pdf(&rotate_view(&e1, &c, m.rotation), rotation, b), p0);
    let q2 = sub(to_pdf(&rotate_view(&e2, &c, m.rotation), rotation, b), p0);
    // A = [q1 q2] · [u v]⁻¹, and [u v] being orthonormal its inverse is its transpose
    let a = q1.0 * u.0 + q2.0 * v.0;
    let c_ = q1.0 * u.1 + q2.0 * v.1;
    let bb = q1.1 * u.0 + q2.1 * v.0;
    let d = q1.1 * u.1 + q2.1 * v.1;
    // fix the centre: it is the one point the turn leaves where it is
    let e = p0.0 - (a * p0.0 + c_ * p0.1);
    let f = p0.1 - (bb * p0.0 + d * p0.1);
    Some(format!(
        "{} {} {} {} {} {} cm",
        Painter::num(a),
        Painter::num(bb),
        Painter::num(c_),
        Painter::num(d),
        Painter::num(e),
        Painter::num(f),
    ))
}

fn sub(p: (f64, f64), q: (f64, f64)) -> (f64, f64) {
    (p.0 - q.0, p.1 - q.1)
}

struct Geom {
    /// The markup's points in PDF space, **unturned** — what the painter draws
    /// from, since the turn is applied to the whole body as a matrix.
    pdf_pts: Vec<(f64, f64)>,
    /// The same points where they actually land, `rotation` included. What the
    /// annotation dictionary's own geometry (`/Vertices`, `/L`, `/InkList`)
    /// quotes, since that describes the mark rather than how it is drawn.
    /// Identical to `pdf_pts` on anything that is not turned.
    rot_pts: Vec<(f64, f64)>,
    rect: [f64; 4], // x1 y1 x2 y2 in PDF user space, rotation included
    /// The `cm` from the page *as displayed* — x right, **y up**, origin at the
    /// displayed top-left corner — to PDF user space. The box markups (a text
    /// box, a callout, a stamp, a note, a count) are drawn in it: each is a box
    /// in view space whose text has to read upright as displayed, which on a
    /// `/Rotate`d page is not upright in user space. They used to be drawn
    /// straight in user space, so on a turned sheet the text ran up the page.
    /// A view point `(x, y)` is `up(p)` = `(x, -y)` in this frame; the frame is
    /// rigid and keeps orientation, so arrowheads and text come out right.
    view_cm: String,
    /// A text box's or callout's layout, in view space.
    layout: Option<BoxLayout>,
}

/// A text box or callout laid out the way the screen lays it out — every
/// number here is one MarkupSvg's `textbox` and `callout` arms compute, in view
/// space, and the two must stay in step. Before this the file drew the callout
/// box at its stored height while the screen grew it to fit the text, hung the
/// leader off a different point, ran it straight where the screen bends it, and
/// never broke the text into lines at all.
struct BoxLayout {
    /// The box's top-left corner.
    tl: Pt,
    w: f64,
    /// The box as drawn: a callout's grows to fit its text.
    h: f64,
    lines: Vec<String>,
    /// Each line's words where they are drawn, by the markup's alignment —
    /// `place_lines`. Its extent is also what `/Rect` must cover, so text
    /// running past a narrow box (on either side) is not clipped away.
    placed: Vec<PlacedLine>,
    /// Each line's list marker, if it has one, and its paragraph's gutter —
    /// `lineMarkers` / `paragraphIndents`.
    markers: Vec<Option<String>>,
    gutters: Vec<f64>,
    first_baseline: f64,
    leading: f64,
    /// Callout leaders, each tip → knees → where it meets the box.
    leaders: Vec<Vec<Pt>>,
}

/// A piece of a line as drawn — `PlacedPiece`: its text and style, where it
/// starts and how wide it is.
struct PlacedPiece {
    seg: StyledSeg,
    x: f64,
    w: f64,
}

/// One line as drawn — `PlacedLine` in core/textLayout.ts.
struct PlacedLine {
    pieces: Vec<PlacedPiece>,
    x0: f64,
    x1: f64,
}

/// The alignment a text box or callout is drawn with — `textAlignOf`:
/// its own, or centred in a shape and left otherwise.
/// A text box's or callout's lettering colour: its own, else the border's —
/// `textColorOf` in core/textLayout.ts.
fn text_color_of(m: &Markup) -> &str {
    m.text_color.as_deref().filter(|c| !c.is_empty()).unwrap_or(&m.color)
}

/// Each paragraph's list — `paragraphLists` in core/textLayout.ts: `paraLists`
/// when the box has them; otherwise `listStyle` on every paragraph with text,
/// or on the first of a box with no text yet.
fn paragraph_lists(m: &Markup) -> Vec<Option<&'static str>> {
    let text = m.text.as_deref().unwrap_or("");
    let paras: Vec<&str> = text.split('\n').collect();
    let style = |s: &str| match s {
        "bullet" => Some("bullet"),
        "number" => Some("number"),
        _ => None,
    };
    if let Some(lists) = &m.para_lists {
        return (0..paras.len()).map(|i| lists.get(i).and_then(|l| style(l))).collect();
    }
    let Some(ls) = m.list_style.as_deref().and_then(style) else {
        return vec![None; paras.len()];
    };
    if paras.iter().all(|p| p.is_empty()) {
        return (0..paras.len()).map(|i| if i == 0 { Some(ls) } else { None }).collect();
    }
    paras.iter().map(|p| if p.is_empty() { None } else { Some(ls) }).collect()
}

/// Each paragraph's marker — `paragraphMarkers`: numbers count a run of
/// numbered paragraphs, carrying on over blank plain ones; any other paragraph
/// with text starts the count again.
fn paragraph_markers(m: &Markup) -> Vec<Option<String>> {
    let text = m.text.as_deref().unwrap_or("");
    let paras: Vec<&str> = text.split('\n').collect();
    let mut n = 0;
    paragraph_lists(m)
        .into_iter()
        .enumerate()
        .map(|(i, ls)| match ls {
            Some("number") => {
                n += 1;
                Some(format!("{n}."))
            }
            Some(_) => {
                n = 0;
                Some("•".to_string())
            }
            None => {
                if !paras[i].is_empty() {
                    n = 0;
                }
                None
            }
        })
        .collect()
}

/// Each paragraph's list gutter — `paragraphIndents`: a bullet's fixed, a
/// number's wide enough for the box's longest number.
fn paragraph_indents(m: &Markup) -> Vec<f64> {
    let digits = paragraph_markers(m)
        .iter()
        .flatten()
        .filter(|mk| mk.as_str() != "•")
        .map(|mk| mk.len() - 1)
        .max()
        .unwrap_or(1)
        .max(1);
    paragraph_lists(m)
        .into_iter()
        .map(|ls| match ls {
            Some("bullet") => m.font_size * 1.1,
            Some(_) => m.font_size * (0.6 * digits as f64 + 0.9),
            None => 0.0,
        })
        .collect()
}

/// Which paragraph each line belongs to, read off where paragraphs end.
fn line_paras(ends: &[bool]) -> Vec<usize> {
    let mut p = 0;
    ends.iter()
        .map(|e| {
            let at = p;
            if *e {
                p += 1;
            }
            at
        })
        .collect()
}

/// Each line's marker — `lineMarkers`: its paragraph's, on the paragraph's first line.
fn line_markers(m: &Markup, ends: &[bool]) -> Vec<Option<String>> {
    let mk = paragraph_markers(m);
    let paras = line_paras(ends);
    paras
        .iter()
        .enumerate()
        .map(|(i, p)| if i == 0 || paras[i - 1] != *p { mk.get(*p).cloned().flatten() } else { None })
        .collect()
}

/// Each line's paragraph gutter.
fn line_gutters(m: &Markup, ends: &[bool]) -> Vec<f64> {
    let ind = paragraph_indents(m);
    line_paras(ends).iter().map(|p| ind.get(*p).copied().unwrap_or(0.0)).collect()
}

/// Each line's column — `lineColumns`: the box's, less its paragraph's gutter on the left.
fn line_columns(m: &Markup, box_x: f64, box_w: f64, ends: &[bool]) -> Vec<(f64, f64)> {
    let (left, width) = text_column(m, box_x, box_w);
    line_gutters(m, ends).into_iter().map(|d| (left + d, (width - d).max(0.0))).collect()
}

fn text_align_of(m: &Markup) -> &str {
    match m.text_align.as_deref() {
        Some(a @ ("left" | "center" | "right" | "justify")) => a,
        _ if box_shape(m).is_some() => "center",
        _ => "left",
    }
}

/// Explicit inner margin in PDF points, or `None` for legacy defaults —
/// `explicitTextMargin` in core/textLayout.ts.
fn explicit_text_margin(m: &Markup) -> Option<f64> {
    m.text_margin.filter(|v| v.is_finite()).map(|v| v.max(0.0))
}

/// Total vertical padding (top + bottom) inside a text box or callout —
/// `boxVerticalPad` in core/textLayout.ts.
fn box_vertical_pad(m: &Markup) -> f64 {
    if let Some(pad) = explicit_text_margin(m) {
        return pad * 2.0;
    }
    if m.kind == "callout" { 8.0 } else { 6.0 }
}

/// Distance from the top of the box to the first line's baseline (before any
/// shaped-box vertical centring `shape_text_dy`) — `boxFirstBaselineOffset`.
fn box_first_baseline_offset(m: &Markup) -> f64 {
    if let Some(pad) = explicit_text_margin(m) {
        return pad + m.font_size * 0.95;
    }
    m.font_size * if m.kind == "callout" { 1.15 } else { 1.1 }
}

/// Usable text column width inside a text box or callout — `textColumnWidth`.
fn text_column_width(m: &Markup, box_w: f64) -> f64 {
    let pad = explicit_text_margin(m);
    if box_shape(m).is_some() {
        let span = shape_wrap_width(m, box_w);
        let inset = pad.map_or(8.0, |p| p * 2.0);
        return (span - inset).max(0.0);
    }
    if let Some(p) = pad {
        return (box_w - p * 2.0).max(0.0);
    }
    (if m.kind == "callout" { box_w - 16.0 } else { box_w - 8.0 }).max(0.0)
}

/// The column the lines are set in — `textColumn`: the width they were
/// wrapped to, inset from the left by `textMargin` (4pt default), or centred
/// across a shaped box.
fn text_column(m: &Markup, box_x: f64, box_w: f64) -> (f64, f64) {
    let width = text_column_width(m, box_w);
    if box_shape(m).is_some() {
        (box_x + box_w / 2.0 - width / 2.0, width)
    } else {
        (box_x + explicit_text_margin(m).unwrap_or(4.0), width)
    }
}

/// Where each line's words go — `placeLines`, rule for rule: left, centre and
/// right move the line; justify spreads its words over the column except on a
/// paragraph's last line and a line of one word; nothing is ever squeezed.
fn place_lines(lines: &[Vec<StyledSeg>], para_ends: &[bool], align: &str, cols: &[(f64, f64)], measure: &dyn Fn(&StyledSeg) -> f64) -> Vec<PlacedLine> {
    lines
        .iter()
        .enumerate()
        .map(|(i, segs)| {
            let (left, cw) = cols.get(i).copied().unwrap_or((0.0, 0.0));
            let lw: f64 = segs.iter().map(measure).sum();
            // the line's words, each as its pieces, split at every space
            let mut words: Vec<Vec<StyledSeg>> = vec![Vec::new()];
            for seg in segs {
                for (k, piece) in seg.text.split(' ').enumerate() {
                    if k > 0 {
                        words.push(Vec::new());
                    }
                    push_seg(words.last_mut().unwrap(), StyledSeg { text: piece.to_string(), ..seg.clone() });
                }
            }
            let run = |pieces: &[StyledSeg], mut x: f64, out: &mut Vec<PlacedPiece>| {
                for p in pieces {
                    let w = measure(p);
                    out.push(PlacedPiece { seg: p.clone(), x, w });
                    x += w;
                }
                x
            };
            if align == "justify" && words.len() > 1 && para_ends.get(i) == Some(&false) && lw < cw {
                let total: f64 = words.iter().flatten().map(measure).sum();
                let gap = (cw - total) / (words.len() - 1) as f64;
                let mut pieces = Vec::new();
                let mut x = left;
                for w in &words {
                    x = run(w, x, &mut pieces) + gap;
                }
                return PlacedLine { pieces, x0: left, x1: left + cw };
            }
            let x = match align {
                "center" => left + (cw - lw) / 2.0,
                "right" => left + cw - lw,
                _ => left,
            };
            let mut pieces = Vec::new();
            run(segs, x, &mut pieces);
            PlacedLine { pieces, x0: x, x1: x + lw }
        })
        .collect()
}

/// The box's own style, which a run's missing keys fall back to.
fn box_style(m: &Markup, text: &str) -> StyledSeg {
    StyledSeg {
        text: text.to_string(),
        bold: m.bold,
        italic: m.italic,
        underline: m.underline == Some(true),
        strikethrough: m.strikethrough == Some(true),
    }
}

/// `m.runs` if they still spell `m.text` exactly — `validRuns`.
fn valid_runs(m: &Markup) -> Option<&[TextRun]> {
    let runs = m.runs.as_deref().filter(|r| !r.is_empty())?;
    let joined: String = runs.iter().map(|r| r.text.as_str()).collect();
    (joined == m.text.as_deref().unwrap_or("")).then_some(runs)
}

fn resolve_run(r: &TextRun, b: &StyledSeg) -> StyledSeg {
    StyledSeg {
        text: r.text.clone(),
        bold: r.bold.unwrap_or(b.bold),
        italic: r.italic.unwrap_or(b.italic),
        underline: r.underline.unwrap_or(b.underline),
        strikethrough: r.strikethrough.unwrap_or(b.strikethrough),
    }
}

fn same_style(a: &StyledSeg, b: &StyledSeg) -> bool {
    a.bold == b.bold && a.italic == b.italic && a.underline == b.underline && a.strikethrough == b.strikethrough
}

/// Append a piece, joining it to the last when the style is the same — `pushSeg`.
fn push_seg(out: &mut Vec<StyledSeg>, seg: StyledSeg) {
    if seg.text.is_empty() {
        return;
    }
    match out.last_mut() {
        Some(last) if same_style(last, &seg) => last.text.push_str(&seg.text),
        _ => out.push(seg),
    }
}

/// A box with any part of its text styled apart from the rest — `isRichText`.
fn is_rich_text(m: &Markup) -> bool {
    let b = box_style(m, "");
    valid_runs(m).is_some_and(|runs| runs.iter().any(|r| !r.text.is_empty() && !same_style(&resolve_run(r, &b), &b)))
}

/// Each paragraph of the text as styled pieces — `paragraphSegs`.
fn paragraph_segs(m: &Markup) -> Vec<Vec<StyledSeg>> {
    let b = box_style(m, "");
    let whole = [TextRun { text: m.text.clone().unwrap_or_default(), ..Default::default() }];
    let runs = valid_runs(m).unwrap_or(&whole);
    let mut out: Vec<Vec<StyledSeg>> = vec![Vec::new()];
    for r in runs {
        let st = resolve_run(r, &b);
        for (k, piece) in r.text.split('\n').enumerate() {
            if k > 0 {
                out.push(Vec::new());
            }
            push_seg(out.last_mut().unwrap(), StyledSeg { text: piece.to_string(), ..st.clone() });
        }
    }
    out
}

/// A stand-in markup for each weight and slant a styled box draws in, holding
/// the text it draws that way — what `pdf::prepared_fonts` hands
/// `FontSet::prepare`, so every face a box uses is embedded and can spell it.
pub fn style_variants(m: &Markup) -> Vec<Markup> {
    if !is_rich_text(m) {
        return Vec::new();
    }
    let mut by: Vec<((bool, bool), String)> = Vec::new();
    for seg in paragraph_segs(m).into_iter().flatten() {
        match by.iter_mut().find(|(k, _)| *k == (seg.bold, seg.italic)) {
            Some((_, t)) => t.push_str(&seg.text),
            None => by.push(((seg.bold, seg.italic), seg.text)),
        }
    }
    by.into_iter()
        .map(|((bold, italic), text)| Markup { bold, italic, text: Some(text), runs: None, ..m.clone() })
        .collect()
}

/// Greedy wrap of styled paragraphs — `wrapStyled`: `wrap_text`'s breaks, each
/// piece measured in its own face.
fn wrap_styled(paras: &[Vec<StyledSeg>], widths: &[f64], measure: &dyn Fn(&StyledSeg) -> f64) -> (Vec<Vec<StyledSeg>>, Vec<bool>) {
    let mut lines = Vec::new();
    let mut ends = Vec::new();
    let width = |segs: &[StyledSeg]| segs.iter().map(measure).sum::<f64>();
    for (pi, segs) in paras.iter().enumerate() {
        let max = widths.get(pi).or(widths.first()).copied().unwrap_or(0.0);
        let mut words: Vec<Vec<StyledSeg>> = vec![Vec::new()];
        let mut spaces: Vec<StyledSeg> = Vec::new();
        for seg in segs {
            for (k, piece) in seg.text.split(' ').enumerate() {
                if k > 0 {
                    spaces.push(StyledSeg { text: " ".into(), ..seg.clone() });
                    words.push(Vec::new());
                }
                push_seg(words.last_mut().unwrap(), StyledSeg { text: piece.to_string(), ..seg.clone() });
            }
        }
        let mut line: Vec<StyledSeg> = Vec::new();
        let mut line_w = 0.0;
        for (wi, word) in words.iter().enumerate() {
            let ww = width(word);
            let sp = if wi > 0 { spaces.get(wi - 1) } else { None };
            let has = line.iter().any(|x| !x.text.is_empty());
            let cand_w = match (has, sp) {
                (true, Some(sp)) => line_w + measure(sp) + ww,
                _ => ww,
            };
            if cand_w > max - 8.0 && has {
                lines.push(std::mem::replace(&mut line, word.clone()));
                ends.push(false);
                line_w = ww;
            } else {
                match (has, sp) {
                    (true, Some(sp)) => {
                        push_seg(&mut line, sp.clone());
                        for x in word {
                            push_seg(&mut line, x.clone());
                        }
                    }
                    _ => line = word.clone(),
                }
                line_w = cand_w;
            }
        }
        lines.push(line);
        ends.push(true);
    }
    (lines, ends)
}

/// The CSS `text-decoration` value `/DS` and `/RC` carry, if any.
fn text_decoration(m: &Markup) -> Option<&'static str> {
    match (m.underline == Some(true), m.strikethrough == Some(true)) {
        (true, true) => Some("underline line-through"),
        (true, false) => Some("underline"),
        (false, true) => Some("line-through"),
        _ => None,
    }
}

/// Underline and strikethrough as (offset below the baseline, weight) —
/// `decorationRules` in core/textLayout.ts.
fn decoration_rules(fs: f64, line: &PlacedLine) -> Vec<(f64, f64, f64, f64)> {
    let weight = (fs * 0.06).max(0.4);
    let mut out = Vec::new();
    let kinds: [(fn(&StyledSeg) -> bool, f64); 2] = [(|s| s.underline, fs * 0.12), (|s| s.strikethrough, -fs * 0.3)];
    for (has, dy) in kinds {
        let mut cur: Option<(f64, f64)> = None;
        for p in &line.pieces {
            if has(&p.seg) && p.w > 0.0 {
                cur = Some(match cur {
                    Some((x0, _)) => (x0, p.x + p.w),
                    None => (p.x, p.x + p.w),
                });
            } else if !has(&p.seg) && !p.seg.text.is_empty() {
                if let Some((x0, x1)) = cur.take() {
                    out.push((x0, x1, dy, weight));
                }
            }
        }
        if let Some((x0, x1)) = cur {
            out.push((x0, x1, dy, weight));
        }
    }
    out
}

/// A text box's outline, when it is not the plain rectangle (`boxShape`).
fn box_shape(m: &Markup) -> Option<&str> {
    if m.kind != "textbox" {
        return None;
    }
    m.box_shape.as_deref().filter(|s| matches!(*s, "circle" | "hexagon" | "triangle"))
}

/// The fraction of a shaped box's width its text wraps to —
/// `shapeWidthFactor` in core/textLayout.ts.
fn shape_width_factor(m: &Markup) -> f64 {
    match box_shape(m) {
        Some("circle") => 0.72,
        Some("hexagon") => 0.78,
        Some("triangle") => 0.55,
        _ => 1.0,
    }
}

/// A shape's height over its width — `shapeAspect` in core/textLayout.ts:
/// a circle 1, an equilateral triangle and a regular hexagon √3/2.
fn shape_aspect(shape: &str) -> f64 {
    if shape == "circle" {
        1.0
    } else {
        3f64.sqrt() / 2.0
    }
}

/// The largest shape of its own proportions that fits the box, centred —
/// `shapeFrame`. A circle stays a circle however the box was stretched.
fn shape_frame(shape: &str, x: f64, y: f64, w: f64, h: f64) -> (f64, f64, f64, f64) {
    let a = shape_aspect(shape);
    let sw = w.min(h / a);
    let sh = sw * a;
    (x + (w - sw) / 2.0, y + (h - sh) / 2.0, sw, sh)
}

/// The width a shaped box's text wraps to — `wrapWidthFor`: a fraction of the
/// shape's own width, measured off the box as stored.
fn shape_wrap_width(m: &Markup, w: f64) -> f64 {
    match box_shape(m) {
        Some(shape) => {
            let h = m.height.unwrap_or(w * shape_aspect(shape));
            shape_frame(shape, 0.0, 0.0, w, h).2 * shape_width_factor(m)
        }
        None => w,
    }
}

/// How far a shaped box's text is moved down — `shapeTextDy`.
fn shape_text_dy(m: &Markup, box_w: f64, box_h: f64, line_count: usize) -> f64 {
    let Some(shape) = box_shape(m) else { return 0.0 };
    let (_, fy, _, fh) = shape_frame(shape, 0.0, 0.0, box_w, box_h);
    let block = line_count as f64 * m.font_size * 1.25 + box_vertical_pad(m);
    let room = (fh - block).max(0.0);
    let dy = if shape == "triangle" { fh * 2.0 / 3.0 - block / 2.0 } else { room / 2.0 };
    fy + dy.max(0.0).min(room)
}

/// A hexagon's or triangle's outline in view space, in the box's
/// `shape_frame` — `shapePolygon`.
fn shape_polygon(shape: &str, bx: f64, by: f64, bw: f64, bh: f64) -> Vec<Pt> {
    let (x, y, w, h) = shape_frame(shape, bx, by, bw, bh);
    let p = |x: f64, y: f64| Pt { x, y };
    match shape {
        "hexagon" => {
            let dx = w * 0.25;
            vec![p(x + dx, y), p(x + w - dx, y), p(x + w, y + h / 2.0), p(x + w - dx, y + h), p(x + dx, y + h), p(x, y + h / 2.0)]
        }
        _ => vec![p(x + w / 2.0, y), p(x + w, y + h), p(x, y + h)],
    }
}

/// A view-space point in the `view_cm` frame.
fn up(p: &Pt) -> (f64, f64) {
    (p.x, -p.y)
}

/// See `Geom::view_cm`. Derived from where view-space points land under
/// `to_pdf`, as `place_unit_box` and `rotation_cm` are, so it cannot disagree
/// with them about the page's `/Rotate` or its box origin.
pub(crate) fn view_frame_cm(rotation: i64, b: PageBox) -> String {
    let o = to_pdf(&Pt { x: 0.0, y: 0.0 }, rotation, b);
    let ex = sub(to_pdf(&Pt { x: 1.0, y: 0.0 }, rotation, b), o);
    let ey = sub(to_pdf(&Pt { x: 0.0, y: -1.0 }, rotation, b), o);
    format!(
        "{} {} {} {} {} {} cm",
        Painter::num(ex.0),
        Painter::num(ex.1),
        Painter::num(ey.0),
        Painter::num(ey.1),
        Painter::num(o.0),
        Painter::num(o.1)
    )
}

/// Whether a text box's or callout's box is drawn: its border, and the white
/// backing an unfilled box sits on. Absent means boxed — `calloutBoxed` in
/// src/types.ts, which a text box reads too.
pub fn boxed(m: &Markup) -> bool {
    m.callout_boxed != Some(false)
}

fn has_fill(m: &Markup) -> bool {
    m.fill_color.as_deref().map(|s| !s.is_empty()).unwrap_or(false)
}

pub(crate) fn is_text_box(m: &Markup) -> bool {
    matches!(m.kind.as_str(), "textbox" | "callout")
}

/// A text box's or callout's text broken into the lines the screen showed:
/// `layout_lines` when the frontend sent them, which is every save, flatten and
/// capture made from the app. `max_width` is what MarkupSvg hands `wrapText` —
/// the box width for a text box, eight less for a callout.
///
/// Also which of them end a paragraph (`layout_para_ends`, or
/// worked out by the wrap when the screen's lines are absent). Lines sent
/// without their ends — a payload from before justification — count every
/// line as one, so nothing is spread that the screen did not spread.
fn text_paragraphs(m: &Markup, fonts: &FontSet, max_width: f64) -> (Vec<String>, Vec<bool>, Vec<Vec<StyledSeg>>) {
    let measure = |seg: &StyledSeg| fonts.face_styled(&m.font_family, seg.bold, seg.italic).width(&seg.text, m.font_size);
    if let Some(lines) = m.layout_lines.as_ref().filter(|l| !l.is_empty()) {
        let ends = match &m.layout_para_ends {
            Some(e) if e.len() == lines.len() => e.clone(),
            _ => vec![true; lines.len()],
        };
        // the screen's styled pieces, when they are the same lines
        let segs = match &m.layout_runs {
            Some(r) if r.len() == lines.len() && r.iter().zip(lines).all(|(segs, l)| segs.iter().map(|x| x.text.as_str()).collect::<String>() == *l) => r.clone(),
            _ => lines.iter().map(|l| if l.is_empty() { Vec::new() } else { vec![box_style(m, l)] }).collect(),
        };
        return (lines.clone(), ends, segs);
    }
    let indents = paragraph_indents(m);
    let widths: Vec<f64> = indents.iter().map(|d| max_width - d).collect();
    if is_rich_text(m) {
        let (segs, ends) = wrap_styled(&paragraph_segs(m), &widths, &measure);
        let lines = segs.iter().map(|l| l.iter().map(|x| x.text.as_str()).collect()).collect();
        return (lines, ends, segs);
    }
    let face = fonts.face(m);
    let text = m.text.as_deref().unwrap_or("");
    let mut lines = Vec::new();
    let mut ends = Vec::new();
    for (pi, para) in text.split('\n').enumerate() {
        // a list paragraph wraps short of the others by its gutter
        let wrapped = wrap_text(para, widths.get(pi).copied().unwrap_or(max_width), m.font_size, &face);
        let n = wrapped.len();
        lines.extend(wrapped);
        ends.extend((0..n).map(|i| i + 1 == n));
    }
    let segs = lines.iter().map(|l: &String| if l.is_empty() { Vec::new() } else { vec![box_style(m, l)] }).collect();
    (lines, ends, segs)
}

/// Greedy word wrap — `wrapText` in core/textLayout.ts, line for line, eight
/// points of inset and all. Only reached without the screen's own breaks.
pub fn wrap_text(text: &str, max_width: f64, size: f64, face: &TextFace) -> Vec<String> {
    let mut out = Vec::new();
    for para in text.split('\n') {
        if para.is_empty() {
            out.push(String::new());
            continue;
        }
        let mut line = String::new();
        for word in para.split(' ') {
            let cand = if line.is_empty() { word.to_string() } else { format!("{line} {word}") };
            if face.width(&cand, size) > max_width - 8.0 && !line.is_empty() {
                out.push(std::mem::replace(&mut line, word.to_string()));
            } else {
                line = cand;
            }
        }
        out.push(line);
    }
    out
}

fn box_layout(m: &Markup, fonts: &FontSet) -> Option<BoxLayout> {
    let measure = |seg: &StyledSeg| fonts.face_styled(&m.font_family, seg.bold, seg.italic).width(&seg.text, m.font_size);
    let fs = m.font_size;
    let align = text_align_of(m);
    match m.kind.as_str() {
        "textbox" => {
            let tl = m.points.first()?.clone();
            let w = m.width.unwrap_or(120.0);
            let (lines, ends, segs) = text_paragraphs(m, fonts, text_column_width(m, w) + 8.0);
            // at least as tall as its lines, as MarkupSvg draws it
            let h = m.height.unwrap_or(0.0).max(lines.len() as f64 * fs * 1.25 + box_vertical_pad(m));
            Some(BoxLayout {
                markers: line_markers(m, &ends),
                gutters: line_gutters(m, &ends),
                placed: place_lines(&segs, &ends, align, &line_columns(m, tl.x, w, &ends), &measure),
                first_baseline: tl.y + shape_text_dy(m, w, h, lines.len()) + box_first_baseline_offset(m),
                leading: fs * 1.25,
                tl,
                w,
                h,
                lines,
                leaders: Vec::new(),
            })
        }
        "callout" => {
            if m.points.len() < 2 {
                return None;
            }
            let tl = m.points.last()?.clone();
            let w = m.width.unwrap_or(120.0);
            let (lines, ends, segs) = text_paragraphs(m, fonts, text_column_width(m, w) + 8.0);
            let h = m.height.unwrap_or(40.0).max(lines.len() as f64 * fs * 1.25 + box_vertical_pad(m));
            // the primary leader is every point but the last (tip, then knees);
            // the extras are their own polylines, tip first
            let mut legs: Vec<Vec<Pt>> = vec![m.points[..m.points.len() - 1].to_vec()];
            legs.extend(m.leaders.iter().flatten().cloned());
            let leaders = legs
                .into_iter()
                .filter(|l| !l.is_empty())
                .map(|leg| {
                    let tip = leg[0].clone();
                    // meet the box on whichever side the tip is on, half-way down
                    let anchor = Pt { x: tl.x + if tip.x < tl.x { 0.0 } else { w }, y: tl.y + h / 2.0 };
                    let mut path = vec![tip.clone()];
                    if leg.len() > 1 {
                        path.extend(leg[1..].iter().cloned());
                    } else {
                        // no knee of its own: the screen bends it level with the anchor
                        path.push(Pt { x: (tip.x + anchor.x) / 2.0, y: anchor.y });
                    }
                    path.push(anchor);
                    path
                })
                .collect();
            Some(BoxLayout {
                markers: line_markers(m, &ends),
                gutters: line_gutters(m, &ends),
                placed: place_lines(&segs, &ends, align, &line_columns(m, tl.x, w, &ends), &measure),
                first_baseline: tl.y + box_first_baseline_offset(m),
                leading: fs * 1.25,
                tl,
                w,
                h,
                lines,
                leaders,
            })
        }
        _ => None,
    }
}

/// Kinds that can carry a line ending, whose arrowhead reaches past the points.
fn has_endings(m: &Markup) -> bool {
    matches!(
        m.kind.as_str(),
        "line" | "polyline" | "measure-length" | "measure-polylength" | "leader" | "dimension" | "callout"
    )
}

fn geometry(m: &Markup, rotation: i64, b: PageBox, fonts: &FontSet, label: &str) -> Geom {
    let pts: Vec<(f64, f64)> = m.points.iter().map(|p| to_pdf(p, rotation, b)).collect();
    let layout = box_layout(m, fonts);

    // Everything the annotation has to enclose, in view space and turned by the
    // markup's own rotation first: /Rect and the appearance BBox bound the mark
    // where it *lands*, and a turned shape reaches past the box it was drawn in.
    let c = rotation_center(m);
    let turn = |p: &Pt| if m.rotation.abs() < 1e-9 { p.clone() } else { rotate_view(p, &c, m.rotation) };
    let mut bound: Vec<Pt> = m.points.clone();
    // every point of every extra callout leader — knees included, or a bent
    // leader is clipped where it bends
    for l in m.leaders.iter().flatten() {
        bound.extend(l.iter().cloned());
    }
    if let Some(l) = &layout {
        // The box as drawn, and the text even where it runs past it. A callout
        // used to add nothing here at all, so its /Rect was the leader alone and
        // every other viewer — AEC PDF included — clipped the box and its text
        // away, leaving an arrow pointing at nothing.
        let last_baseline = l.first_baseline + (l.lines.len().max(1) - 1) as f64 * l.leading;
        let bottom = (l.tl.y + l.h).max(last_baseline + m.font_size * 0.3);
        let right = l.placed.iter().map(|p| p.x1).fold(l.tl.x + l.w, f64::max);
        // centred or right-set text overrunning the box runs out of its left side too
        let left = l.placed.iter().map(|p| p.x0).fold(l.tl.x, f64::min);
        bound.push(Pt { x: left, y: l.tl.y });
        bound.push(l.tl.clone());
        bound.push(Pt { x: right, y: l.tl.y });
        bound.push(Pt { x: l.tl.x, y: bottom });
        bound.push(Pt { x: right, y: bottom });
        for leg in &l.leaders {
            bound.extend(leg.iter().cloned());
        }
    } else if m.kind == "legend" {
        if let Some((lx, ly, lw, lh, _, _, _)) = legend_box(m) {
            bound.push(Pt { x: lx, y: ly });
            bound.push(Pt { x: lx + lw, y: ly });
            bound.push(Pt { x: lx, y: ly + lh });
            bound.push(Pt { x: lx + lw, y: ly + lh });
        }
    } else if m.points.len() == 1 && m.kind == "flag" {
        let (w, h, _) = flag_box_size(m);
        let p0 = &m.points[0];
        bound.push(Pt { x: p0.x + w, y: p0.y });
        bound.push(Pt { x: p0.x, y: p0.y + h });
        bound.push(Pt { x: p0.x + w, y: p0.y + h });
    } else if m.points.len() == 1 && matches!(m.kind.as_str(), "image" | "snapshot" | "stamp" | "note" | "file-attachment") {
        // Box extents for the one-anchor box markups.
        let (dw, dh) = match m.kind.as_str() {
            "stamp" => (110.0, 34.0),
            "note" | "file-attachment" => (16.0, 16.0),
            _ => (100.0, 100.0),
        };
        let (w, h) = if m.kind == "note" { (dw, dh) } else { (m.width.unwrap_or(dw), m.height.unwrap_or(dh)) };
        let p0 = &m.points[0];
        bound.push(Pt { x: p0.x + w, y: p0.y });
        bound.push(Pt { x: p0.x, y: p0.y + h });
        bound.push(Pt { x: p0.x + w, y: p0.y + h });
    } else if m.kind == "measure-count" && !m.points.is_empty() {
        // a count (single or grouped) has circles/symbols round every point
        let r = (m.font_size * 0.8).max(8.0);
        for p0 in &m.points {
            bound.push(Pt { x: p0.x - r, y: p0.y - r });
            bound.push(Pt { x: p0.x + r, y: p0.y + r });
        }
    }
    // Include 3-point dimension offset line endpoints & witness overruns in bounds
    if m.kind == "dimension" && m.points.len() >= 3 {
        let (da, db, _, ea1, _, eb1) = witness_dimension_pdf(
            (m.points[0].x, m.points[0].y),
            (m.points[1].x, m.points[1].y),
            (m.points[2].x, m.points[2].y),
        );
        for (px, py) in [da, db, ea1, eb1] {
            bound.push(Pt { x: px, y: py });
        }
    }
    // Include Cloud+ attached callout box in bounds
    if m.kind == "cloudplus" {
        if let Some(cb) = &m.callout_box {
            bound.push(Pt { x: cb.x, y: cb.y });
            bound.push(Pt { x: cb.x + cb.w, y: cb.y });
            bound.push(Pt { x: cb.x, y: cb.y + cb.h });
            bound.push(Pt { x: cb.x + cb.w, y: cb.y + cb.h });
        }
    }
    // Include curved edge control points & cutouts in bounds
    if let Some(curves) = &m.curves {
        for cp in curves.values() {
            bound.push(cp.clone());
        }
    }
    if let Some(cutouts) = &m.cutouts {
        for hole in cutouts {
            bound.extend(hole.iter().cloned());
        }
    }
    if let Some(lp) = &m.label_pos {
        bound.push(lp.clone());
    }
    // The measurement label, where `paint_label` puts it — outside the points,
    // so /Rect and the BBox used to cut it away, whole or down to the lower
    // half of its letters.
    if draws_label(m, label) {
        bound.extend(label_corners(m, label, fonts));
    }
    // A two-corner box — a rectangle, an ellipse — is stored as its diagonal,
    // and a diagonal does not bound a *turned* box: the other two corners swing
    // outside it. Upright they are inside the diagonal's own box and add
    // nothing, so this only ever grows the rect where it has to.
    if BOX_KINDS.contains(&m.kind.as_str()) && m.kind != "callout" && m.points.len() >= 2 {
        let (a, b2) = (&m.points[0], &m.points[1]);
        bound.push(Pt { x: a.x, y: b2.y });
        bound.push(Pt { x: b2.x, y: a.y });
    }

    // Geometric shapes (/Square, /Circle, /Polygon) must have a tight /Rect that
    // hugs the actual drawn stroke (lw/2) instead of adding 6pt of dead margin on
    // every side: without /RD or with a bloated /Rect, AEC PDF reads/resizes
    // Sketch-to-Scale shapes to the padded box (turning 90x140mm into 517x567mm!).
    let pad = match m.kind.as_str() {
        "image" | "snapshot" => 0.0,
        "stamp" if m.image_data.is_some() => 0.0,
        "rectangle" | "ellipse" | "measure-radius" | "highlight" => {
            let stroke_pad = if m.line_width > 0.0 { m.line_width.max(0.05) / 2.0 } else { 0.0 };
            if draws_label(m, label) { stroke_pad.max(2.0) } else { stroke_pad }
        }
        "polygon" | "measure-area" | "measure-perimeter" | "measure-volume" | "dynamic-fill" | "space" => {
            let stroke_pad = if m.line_width > 0.0 { m.line_width.max(0.05) / 2.0 } else { 0.0 };
            if draws_label(m, label) { stroke_pad.max(2.0) } else { stroke_pad }
        }
        "cloud" | "cloudplus" => {
            let stroke_pad = if m.line_width > 0.0 { m.line_width.max(0.05) / 2.0 } else { 0.0 };
            stroke_pad + 2.0 + cloud_bulge(m)
        }
        _ => m.line_width / 2.0 + 6.0 + cloud_bulge(m),
    };
    // an arrowhead reaches past the point it sits on by its own size
    let ends = if has_endings(m) { 4.0 + m.line_width.max(m.leader_width.unwrap_or(0.0)) * 2.5 } else { 0.0 };
    let mut rect = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for p in &bound {
        let (x, y) = to_pdf(&turn(p), rotation, b);
        rect[0] = rect[0].min(x);
        rect[1] = rect[1].min(y);
        rect[2] = rect[2].max(x);
        rect[3] = rect[3].max(y);
    }
    let grow = pad + ends;
    Geom {
        rot_pts: m.points.iter().map(|p| to_pdf(&turn(p), rotation, b)).collect(),
        pdf_pts: pts,
        rect: [rect[0] - grow, rect[1] - grow, rect[2] + grow, rect[3] + grow],
        view_cm: view_frame_cm(rotation, b),
        layout,
    }
}

fn arrow(p: &mut Painter, tip: (f64, f64), from: (f64, f64), size: f64) {
    let ang = (tip.1 - from.1).atan2(tip.0 - from.0);
    let a1 = ang + std::f64::consts::PI * 0.82;
    let a2 = ang - std::f64::consts::PI * 0.82;
    let p1 = (tip.0 + size * a1.cos(), tip.1 + size * a1.sin());
    let p2 = (tip.0 + size * a2.cos(), tip.1 + size * a2.sin());
    p.moveto(tip.0, tip.1);
    p.lineto(p1.0, p1.1);
    p.lineto(p2.0, p2.1);
    p.close();
    p.fill();
}

/// Resolve the effective line ending style ("none"|"arrow"|"openArrow"|"slash"|"butt"|"circle"|"square"|"diamond").
fn line_ending(m: &Markup, start: bool) -> String {
    let explicit = if start { &m.line_start } else { &m.line_end };
    if let Some(s) = explicit {
        return s.clone();
    }
    let legacy = if start { m.arrow_start } else { m.arrow_end };
    if legacy {
        "arrow".into()
    } else {
        "none".into()
    }
}

/// ISO 32000 line-ending name for the /LE array. The spec has no separate
/// filled/open variants — whether a Circle/Square/Diamond is solid is carried by
/// the annotation's /IC interior colour, so both map to the same name.
fn le_name(style: &str) -> &'static [u8] {
    match style {
        "arrow" => b"ClosedArrow",
        "openArrow" => b"OpenArrow",
        "slash" => b"Slash",
        "butt" => b"Butt",
        "circle" | "circleFilled" => b"Circle",
        "square" | "squareFilled" => b"Square",
        "diamond" | "diamondOpen" => b"Diamond",
        _ => b"None",
    }
}

/// Whether an ending is painted as a solid shape.
fn ending_is_filled(style: &str) -> bool {
    matches!(style, "arrow" | "circleFilled" | "squareFilled" | "diamond")
}

/// Paint a line ending adornment at `tip`, pointing away from `from`.
fn ending(p: &mut Painter, tip: (f64, f64), from: (f64, f64), size: f64, style: &str, sw: f64, fill_hex: &str) {
    use std::f64::consts::PI;
    let ang = (tip.1 - from.1).atan2(tip.0 - from.0);
    if style == "none" || style.is_empty() {
        return;
    }
    p.save_state();
    if ending_is_filled(style) {
        p.fill_color(fill_hex);
    }
    match style {
        "none" | "" => {}
        "arrow" => arrow(p, tip, from, size),
        "openArrow" => {
            let a1 = ang + PI * 0.82;
            let a2 = ang - PI * 0.82;
            p.dash("solid", sw);
            p.moveto(tip.0 + size * a1.cos(), tip.1 + size * a1.sin());
            p.lineto(tip.0, tip.1);
            p.lineto(tip.0 + size * a2.cos(), tip.1 + size * a2.sin());
            p.stroke();
        }
        "slash" | "butt" => {
            let a = ang + if style == "slash" { PI / 4.0 } else { PI / 2.0 };
            let d = size * 0.75;
            p.dash("solid", sw);
            p.moveto(tip.0 - d * a.cos(), tip.1 - d * a.sin());
            p.lineto(tip.0 + d * a.cos(), tip.1 + d * a.sin());
            p.stroke();
        }
        "circle" | "circleFilled" => {
            let r = size * 0.45;
            p.dash("solid", sw);
            p.ellipse_path(tip.0 - r * ang.cos(), tip.1 - r * ang.sin(), r, r);
            if style == "circleFilled" {
                p.fill_stroke();
            } else {
                p.stroke();
            }
        }
        "square" | "squareFilled" => {
            let s = size * 0.85;
            let cx = tip.0 - (s / 2.0) * ang.cos();
            let cy = tip.1 - (s / 2.0) * ang.sin();
            let r = s / 2f64.sqrt();
            let pts: Vec<(f64, f64)> = (0..4)
                .map(|k| {
                    let a = ang + PI / 4.0 + k as f64 * PI / 2.0;
                    (cx + r * a.cos(), cy + r * a.sin())
                })
                .collect();
            p.dash("solid", sw);
            p.polyline(&pts, true);
            if style == "squareFilled" {
                p.fill_stroke();
            } else {
                p.stroke();
            }
        }
        "diamond" | "diamondOpen" => {
            let r = size * 0.55;
            let cx = tip.0 - r * ang.cos();
            let cy = tip.1 - r * ang.sin();
            let pts: Vec<(f64, f64)> = (0..4)
                .map(|k| {
                    let a = ang + k as f64 * PI / 2.0;
                    (cx + r * a.cos(), cy + r * a.sin())
                })
                .collect();
            p.dash("solid", sw);
            p.polyline(&pts, true);
            if style == "diamond" {
                p.fill_stroke();
            } else {
                p.stroke();
            }
        }
        _ => {}
    }
    p.restore_state();
}

/// The closed shape a hatch is clipped to, so the path can be re-emitted as a clip.
enum HatchPath<'a> {
    CurvedPoly(
        &'a [(f64, f64)],
        Option<&'a std::collections::HashMap<usize, (f64, f64)>>,
        &'a [Vec<(f64, f64)>],
    ),
    Cloud(&'a [(f64, f64)]),
    Rect(f64, f64, f64, f64),
    Ellipse(f64, f64, f64, f64),
}

impl<'a> HatchPath<'a> {
    fn emit(&self, p: &mut Painter) {
        match self {
            HatchPath::CurvedPoly(pts, curves, cutouts) => {
                p.curved_polyline(pts, *curves, true);
                for hole in *cutouts {
                    p.polyline(hole, true);
                }
            }
            HatchPath::Cloud(pts) => p.cloud_path(pts, true),
            HatchPath::Rect(x, y, w, h) => p.rect(*x, *y, *w, *h),
            HatchPath::Ellipse(cx, cy, rx, ry) => p.ellipse_path(*cx, *cy, *rx, *ry),
        }
    }
    fn even_odd(&self) -> bool {
        matches!(self, HatchPath::CurvedPoly(_, _, cutouts) if !cutouts.is_empty())
    }
    fn bbox(&self) -> (f64, f64, f64, f64) {
        match self {
            HatchPath::Cloud(pts) => {
                let mut b = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
                for (x, y) in pts.iter() {
                    b.0 = b.0.min(*x);
                    b.1 = b.1.min(*y);
                    b.2 = b.2.max(*x);
                    b.3 = b.3.max(*y);
                }
                // clouds bulge outside their vertices
                (b.0 - 16.0, b.1 - 16.0, b.2 + 16.0, b.3 + 16.0)
            }
            HatchPath::CurvedPoly(pts, curves, _) => {
                let mut b = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
                for (x, y) in pts.iter() {
                    b.0 = b.0.min(*x);
                    b.1 = b.1.min(*y);
                    b.2 = b.2.max(*x);
                    b.3 = b.3.max(*y);
                }
                if let Some(cm) = curves {
                    for (x, y) in cm.values() {
                        b.0 = b.0.min(*x);
                        b.1 = b.1.min(*y);
                        b.2 = b.2.max(*x);
                        b.3 = b.3.max(*y);
                    }
                }
                b
            }
            HatchPath::Rect(x, y, w, h) => (*x, *y, x + w, y + h),
            HatchPath::Ellipse(cx, cy, rx, ry) => (cx - rx, cy - ry, cx + rx, cy + ry),
        }
    }
}

/// Clip `p + s*d` to the box, returning the [s0, s1] span it covers.
fn clip_to_box(p: (f64, f64), d: (f64, f64), b: (f64, f64, f64, f64)) -> Option<(f64, f64)> {
    let mut s0 = f64::NEG_INFINITY;
    let mut s1 = f64::INFINITY;
    for (den, num) in [(-d.0, p.0 - b.0), (d.0, b.2 - p.0), (-d.1, p.1 - b.1), (d.1, b.3 - p.1)] {
        if den.abs() < 1e-12 {
            if num < 0.0 {
                return None;
            }
            continue;
        }
        let t = num / den;
        if den < 0.0 {
            s0 = s0.max(t);
        } else {
            s1 = s1.min(t);
        }
    }
    if s1 > s0 {
        Some((s0, s1))
    } else {
        None
    }
}

const MAX_HATCH_SEGMENTS: usize = 6000;

/// Approximate least common multiple of two positive periods (in PDF points),
/// returning `None` if no small multiple within `max_tile` aligns them closely.
fn approx_lcm(a: f64, b: f64, max_tile: f64) -> Option<f64> {
    if a <= 1e-4 {
        return Some(b);
    }
    if b <= 1e-4 {
        return Some(a);
    }
    let (big, small) = if a >= b { (a, b) } else { (b, a) };
    let mut k = 1usize;
    while (k as f64) * big <= max_tile + 1e-3 && k <= 24 {
        let cand = (k as f64) * big;
        let ratio = cand / small;
        if (ratio - ratio.round()).abs() < 0.03 * ratio.max(1.0) {
            return Some(cand);
        }
        k += 1;
    }
    None
}

/// Choose a clean base tiling cell `(tile_w, tile_h)` in PDF points (at hatch
/// `scale = 1.0`, `angle = 0.0`) for an CAD `.pat` pattern.
///
/// Regular 0°/90°/45°/135° patterns (LINE, NET, GRID, BRICK, CROSS, ANSI31..38,
/// STEEL, etc.) get their exact seamless lattice repeat; aperiodic aggregate
/// patterns (CONCRETE, AR-CONC, SAND, GRAVEL, etc.) get a clean square tile
/// sized from the median family spacing so stones and dots tile richly.
fn compute_hatch_tile_size(lines: &[crate::model::PatLine]) -> (f64, f64) {
    const U: f64 = 72.0;
    const MAX_TILE: f64 = 144.0;
    const SQRT2: f64 = std::f64::consts::SQRT_2;

    let mut per_x: Option<f64> = None;
    let mut per_y: Option<f64> = None;
    let mut periodic = !lines.is_empty();
    let mut spacings: Vec<f64> = Vec::new();

    for fam in lines {
        let sp = fam.dy.abs() * U;
        if sp < 0.1 {
            continue;
        }
        spacings.push(sp);
        if !periodic {
            continue;
        }
        let ang = fam.angle.rem_euclid(180.0);
        let cyc_in: f64 = fam.dash.iter().map(|d| d.abs()).sum();
        let cyc = cyc_in * U;
        let is_dashed = !fam.dash.is_empty() && cyc > 1e-4;

        let stagger_rows = |dx: f64, cyc_in: f64| -> Option<usize> {
            if dx.abs() < 1e-6 {
                return Some(1);
            }
            for k in 1..=16 {
                let r = (k as f64) * dx / cyc_in;
                if (r - r.round()).abs() < 0.02 {
                    return Some(k);
                }
            }
            None
        };

        let (fx, fy) = if ang < 0.5 || ang > 179.5 {
            if !is_dashed {
                (None, Some(sp))
            } else if let Some(k) = stagger_rows(fam.dx, cyc_in) {
                (Some(cyc), Some((k as f64) * sp))
            } else {
                periodic = false;
                continue;
            }
        } else if (ang - 90.0).abs() < 0.5 {
            if !is_dashed {
                (Some(sp), None)
            } else if let Some(k) = stagger_rows(fam.dx, cyc_in) {
                (Some((k as f64) * sp), Some(cyc))
            } else {
                periodic = false;
                continue;
            }
        } else if (ang - 45.0).abs() < 0.5 || (ang - 135.0).abs() < 0.5 {
            let s_axis = sp * SQRT2;
            if !is_dashed {
                (Some(s_axis), Some(s_axis))
            } else {
                let d_axis = cyc / SQRT2;
                let Some(k) = stagger_rows(fam.dx, cyc_in) else {
                    periodic = false;
                    continue;
                };
                match approx_lcm((k as f64) * s_axis, d_axis, MAX_TILE) {
                    Some(t) => (Some(t), Some(t)),
                    None => {
                        periodic = false;
                        continue;
                    }
                }
            }
        } else {
            periodic = false;
            continue;
        };

        if let Some(x) = fx {
            per_x = match per_x {
                None => Some(x),
                Some(prev) => match approx_lcm(prev, x, MAX_TILE) {
                    Some(v) => Some(v),
                    None => {
                        periodic = false;
                        None
                    }
                },
            };
        }
        if let Some(y) = fy {
            per_y = match per_y {
                None => Some(y),
                Some(prev) => match approx_lcm(prev, y, MAX_TILE) {
                    Some(v) => Some(v),
                    None => {
                        periodic = false;
                        None
                    }
                },
            };
        }
    }

    if periodic {
        match (per_x, per_y) {
            (Some(w), Some(h)) if (1.0..=MAX_TILE).contains(&w) && (1.0..=MAX_TILE).contains(&h) => return (w, h),
            (Some(w), None) if (1.0..=MAX_TILE).contains(&w) => return (w, w.clamp(12.0, 36.0)),
            (None, Some(h)) if (1.0..=MAX_TILE).contains(&h) => return (h.clamp(12.0, 36.0), h),
            _ => {}
        }
    }

    // Aperiodic / aggregate pattern (e.g. CONCRETE, AR-CONC, SAND, GRAVEL).
    // Sheet-scale patterns (med <= 60pt, e.g. CONCRETE ~42pt) get a ~3x tile
    // capped at 108pt; architectural full-size patterns (e.g. AR-CONC, med
    // ~500pt, typically drawn at tiny scales like 0.08) grow up to 720pt so
    // complete aggregate stones fit inside one tile.
    spacings.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let med = spacings.get(spacings.len() / 2).copied().unwrap_or(18.0);
    let tile = if med > 60.0 {
        (med * 1.5).clamp(108.0, 720.0)
    } else {
        (med * 3.0).clamp(36.0, 108.0)
    };
    (tile, tile)
}

/// Whether `m` is an enclosed shape that supports a tiling `/Pattern` hatch.
fn is_hatchable_shape(m: &Markup) -> bool {
    matches!(
        m.kind.as_str(),
        "rectangle"
            | "ellipse"
            | "measure-radius"
            | "polygon"
            | "measure-area"
            | "measure-perimeter"
            | "measure-volume"
            | "dynamic-fill"
            | "space"
            | "cloud"
            | "cloudplus"
    )
}

/// Build a self-contained ISO 32000-1 `/PatternType 1` tiling pattern stream
/// for a hatched markup, matching the exact `/Pattern` + `/PatternName` +
/// `/PatternColor` + `/PatternScale` structure AEC PDF embeds inside PDFs.
///
/// Because the full vector tile lives inside the PDF as a standard PDF Pattern
/// object, AEC PDF preserves the hatch whenever the shape is moved,
/// resized, or copied on any machine without requiring external `.pat`/`.bhx`
/// files to be installed.
fn build_hatch_pattern(doc: &mut Document, m: &Markup) -> Option<ObjectId> {
    if !is_hatchable_shape(m) {
        return None;
    }
    let h = m.hatch.as_ref()?;
    if h.solid || h.lines.is_empty() {
        return None;
    }

    let (tile_w, tile_h) = compute_hatch_tile_size(&h.lines);
    let scale = if h.scale > 0.0 && h.scale.is_finite() { h.scale } else { 1.0 };
    let hatch_color = h.color.as_deref().unwrap_or(&m.color);
    // Pattern space is scaled by `scale` via /Matrix, so divide line width by
    // `scale` to land on the exact target stroke width in page points.
    let lw_tile = (h.line_width.unwrap_or(0.5).max(0.05) / scale).clamp(0.05, 20.0);

    let mut p = Painter::new();
    // Optional solid interior fill painted behind the hatch lines inside the tile
    // (identical to AEC PDF's Concrete / Brick / Sand / Vertical patterns).
    if has_fill(m) {
        p.fill_color(m.fill_color.as_deref().unwrap_or_default());
        p.rect(0.0, 0.0, tile_w, tile_h);
        p.fill();
    }

    p.stroke_color(hatch_color);
    p.line_width(lw_tile);
    p.op("1 J");

    // Over-bleed the clip box slightly past [0, 0, tile_w, tile_h] so diagonal
    // strokes crossing tile edges connect seamlessly with zero corner notches.
    let bleed = (lw_tile * 1.5).max(1.0);
    let b = (-bleed, -bleed, tile_w + bleed, tile_h + bleed);
    const U: f64 = 72.0;
    let dot = (0.008 * U).max(0.25 / scale).min(4.0);
    let mut emitted = 0usize;
    const MAX_TILE_SEGS: usize = 3000;

    for fam in &h.lines {
        if emitted >= MAX_TILE_SEGS {
            break;
        }
        let spacing = fam.dy.abs() * U;
        if spacing < 0.05 {
            continue;
        }
        let th = fam.angle.to_radians();
        let dir = (th.cos(), th.sin());
        let perp = (-th.sin(), th.cos());
        let stagger = fam.dx * U;
        let base = (fam.x * U, fam.y * U);

        let mut n_min = f64::INFINITY;
        let mut n_max = f64::NEG_INFINITY;
        for c in [(b.0, b.1), (b.2, b.1), (b.0, b.3), (b.2, b.3)] {
            let t = ((c.0 - base.0) * perp.0 + (c.1 - base.1) * perp.1) / (fam.dy * U);
            n_min = n_min.min(t);
            n_max = n_max.max(t);
        }
        let from = n_min.floor() as i64 - 1;
        let to = n_max.ceil() as i64 + 1;
        if to - from > 4000 {
            continue;
        }

        let cycle: f64 = fam.dash.iter().map(|d| d.abs() * U).sum();
        for n in from..=to {
            if emitted >= MAX_TILE_SEGS {
                break;
            }
            let nf = n as f64;
            let lp = (
                base.0 + nf * fam.dy * U * perp.0 + nf * stagger * dir.0,
                base.1 + nf * fam.dy * U * perp.1 + nf * stagger * dir.1,
            );
            let Some((s0, s1)) = clip_to_box(lp, dir, b) else { continue };

            if fam.dash.is_empty() || cycle <= 1e-6 {
                p.moveto(lp.0 + s0 * dir.0, lp.1 + s0 * dir.1);
                p.lineto(lp.0 + s1 * dir.0, lp.1 + s1 * dir.1);
                emitted += 1;
                continue;
            }
            let mut s = (s0 / cycle).floor() * cycle;
            let mut i = 0usize;
            let mut guard = 0;
            while s < s1 && guard < 2000 && emitted < MAX_TILE_SEGS {
                guard += 1;
                let d = fam.dash[i % fam.dash.len()];
                let len = d.abs() * U;
                if d >= 0.0 {
                    let sa2 = s.max(s0);
                    let sb = (s + if d == 0.0 { dot } else { len }).min(s1);
                    if sb > sa2 {
                        p.moveto(lp.0 + sa2 * dir.0, lp.1 + sa2 * dir.1);
                        p.lineto(lp.0 + sb * dir.0, lp.1 + sb * dir.1);
                        emitted += 1;
                    }
                }
                s += if len > 1e-6 { len } else { dot };
                i += 1;
            }
        }
    }
    if emitted > 0 {
        p.stroke();
    }

    // Pattern /Matrix maps pattern space into the Form's initial coordinate space
    // (page user space), applying hatch scale + (hatch angle - markup rotation).
    let rad = (h.angle - m.rotation).to_radians();
    let (mc, ms) = (scale * rad.cos(), scale * rad.sin());
    let mut pat_stream = Stream::new(
        dictionary! {
            "Type" => "Pattern",
            "PatternType" => 1,
            "PaintType" => 1,
            "TilingType" => 1,
            "Resources" => Object::Dictionary(Dictionary::new()),
            "Matrix" => vec![
                Object::Real(mc as f32),
                Object::Real(ms as f32),
                Object::Real((-ms) as f32),
                Object::Real(mc as f32),
                0.into(),
                0.into(),
            ],
            "BBox" => vec![0.into(), 0.into(), Object::Real(tile_w as f32), Object::Real(tile_h as f32)],
            "XStep" => Object::Real(tile_w as f32),
            "YStep" => Object::Real(tile_h as f32),
        },
        p.finish(),
    );
    let _ = pat_stream.compress();
    Some(doc.add_object(Object::Stream(pat_stream)))
}

/// Paint a markup's hatch pattern, clipped to its own outline. Mirrors
/// `hatchSegments` in src/core/hatch.ts. PDF user space is y-up like a PAT
/// file, so here the pattern goes on unmirrored — a plain rotation — where the
/// viewer has to negate y for its y-down page.
fn paint_hatch(m: &Markup, p: &mut Painter, path: &HatchPath, gs: Option<&str>) {
    let Some(h) = &m.hatch else { return };
    let b = path.bbox();
    if !(b.0.is_finite() && b.3.is_finite()) {
        return;
    }
    p.save_state();
    // the hatch is part of the fill and paints at the fill's alpha — see `mark_alphas`
    if let Some(name) = gs {
        p.gs(name);
    }
    path.emit(p);
    if path.even_odd() {
        p.op("W* n");
    } else {
        p.clip();
    }

    let color = h.color.clone().unwrap_or_else(|| m.color.clone());
    if h.solid {
        p.fill_color(&color);
        p.rect(b.0, b.1, b.2 - b.0, b.3 - b.1);
        p.fill();
        p.restore_state();
        return;
    }

    p.stroke_color(&color);
    p.line_width(h.line_width.unwrap_or(0.5).max(0.05));
    p.op("[] 0 d 1 J"); // solid, round-capped so PAT dots render as dots
    let scale = if h.scale > 0.0 { h.scale } else { 1.0 };
    let u = scale * 72.0; // pattern units are inches; PDF user space is 72/inch
    let a = h.angle.to_radians();
    let (sa, ca) = (a.sin(), a.cos());
    // anchor at the top-left corner, matching the viewer
    let origin = (b.0, b.3);
    let mut emitted = 0usize;

    for fam in &h.lines {
        if emitted >= MAX_HATCH_SEGMENTS {
            break;
        }
        let spacing = fam.dy.abs() * u;
        if spacing < 0.05 {
            continue;
        }
        let th = (fam.angle + h.angle).to_radians();
        let dir = (th.cos(), th.sin());
        let perp = (-th.sin(), th.cos());
        let stagger = fam.dx * u;
        let (fx, fy) = (fam.x * u, fam.y * u);
        let base = (origin.0 + fx * ca - fy * sa, origin.1 + fx * sa + fy * ca);

        let mut n_min = f64::INFINITY;
        let mut n_max = f64::NEG_INFINITY;
        for c in [(b.0, b.1), (b.2, b.1), (b.0, b.3), (b.2, b.3)] {
            let t = ((c.0 - base.0) * perp.0 + (c.1 - base.1) * perp.1) / (fam.dy * u);
            n_min = n_min.min(t);
            n_max = n_max.max(t);
        }
        let from = n_min.floor() as i64 - 1;
        let to = n_max.ceil() as i64 + 1;
        if to - from > 20000 {
            continue;
        }

        let cycle: f64 = fam.dash.iter().map(|d| d.abs() * u).sum();
        for n in from..=to {
            if emitted >= MAX_HATCH_SEGMENTS {
                break;
            }
            let nf = n as f64;
            let lp = (
                base.0 + nf * fam.dy * u * perp.0 + nf * stagger * dir.0,
                base.1 + nf * fam.dy * u * perp.1 + nf * stagger * dir.1,
            );
            let Some((s0, s1)) = clip_to_box(lp, dir, b) else { continue };

            if fam.dash.is_empty() || cycle <= 1e-6 {
                p.moveto(lp.0 + s0 * dir.0, lp.1 + s0 * dir.1);
                p.lineto(lp.0 + s1 * dir.0, lp.1 + s1 * dir.1);
                p.stroke();
                emitted += 1;
                continue;
            }
            let mut s = (s0 / cycle).floor() * cycle;
            let mut i = 0usize;
            let mut guard = 0;
            // A 0 in the dash list is a dot; its length scales with the pattern
            // so it stays a visible mark at any hatch scale. Must match the
            // viewer's `dot` in core/hatch.ts, or the speckle patterns
            // (AR-CONC, SAND, GYPSUM-PLASTER…) print coarser or finer than
            // they draw on screen.
            let dot = (0.008 * u).max(0.25);
            while s < s1 && guard < 10000 && emitted < MAX_HATCH_SEGMENTS {
                guard += 1;
                let d = fam.dash[i % fam.dash.len()];
                let len = d.abs() * u;
                if d >= 0.0 {
                    let sa2 = s.max(s0);
                    let sb = (s + if d == 0.0 { dot } else { len }).min(s1);
                    if sb > sa2 {
                        p.moveto(lp.0 + sa2 * dir.0, lp.1 + sa2 * dir.1);
                        p.lineto(lp.0 + sb * dir.0, lp.1 + sb * dir.1);
                        p.stroke();
                        emitted += 1;
                    }
                }
                s += if len > 1e-6 { len } else { dot };
                i += 1;
            }
        }
    }
    p.restore_state();
}

/// Paint the path just built: fill it, stroke it, both, or neither — a line
/// width of zero means no outline, and a shape with neither still has to end
/// its path object.
fn paint_path(p: &mut Painter, fill: bool, stroke: bool) {
    p.op(match (fill, stroke) {
        (true, true) => "B",
        (true, false) => "f",
        (false, true) => "S",
        (false, false) => "n",
    });
}

/// Even-odd paint variant (`B*` / `f*`), used when a polygon/area carries negative cutout holes.
fn paint_path_eo(p: &mut Painter, fill: bool, stroke: bool) {
    p.op(match (fill, stroke) {
        (true, true) => "B*",
        (true, false) => "f*",
        (false, true) => "S",
        (false, false) => "n",
    });
}

/// Convert `m.curves` (view-space control points) into PDF user-space control points.
fn curves_to_pdf(m: &Markup, rotation: i64, b: PageBox) -> std::collections::HashMap<usize, (f64, f64)> {
    let mut out = std::collections::HashMap::new();
    if let Some(curves) = &m.curves {
        for (k, pt) in curves {
            if let Ok(idx) = k.parse::<usize>() {
                out.insert(idx, to_pdf(pt, rotation, b));
            }
        }
    }
    out
}

/// Compute view-space geometry for a dynamic Legend box matching `MarkupSvg.tsx`.
/// Returns `(x, y, w, h, header_h, col_header_h, row_h)`.
fn legend_box(m: &Markup) -> Option<(f64, f64, f64, f64, f64, f64, f64)> {
    let p0 = m.points.first()?;
    let fs = if m.font_size > 0.0 { m.font_size.clamp(8.0, 12.0) } else { 10.0 };
    let header_h = fs * 2.1;
    let col_header_h = fs * 1.65;
    let row_h = fs * 1.85;
    let row_count = m.layout_legend_rows.as_ref().map(|r| r.len()).unwrap_or(0).max(1);
    let min_h = header_h + col_header_h + row_count as f64 * row_h + 6.0;
    if let Some(p1) = m.points.get(1) {
        let x = p0.x.min(p1.x);
        let y = p0.y.min(p1.y);
        let w = (p1.x - p0.x).abs().max(160.0);
        let h = (p1.y - p0.y).abs().max(min_h);
        Some((x, y, w, h, header_h, col_header_h, row_h))
    } else {
        let w = m.width.unwrap_or(260.0).max(160.0);
        let h = m.height.unwrap_or(0.0).max(min_h);
        Some((p0.x, p0.y, w, h, header_h, col_header_h, row_h))
    }
}

/// Format a redaction markup's caption consistently across Save, Flatten and Apply Redactions.
fn redaction_caption(m: &Markup) -> String {
    match &m.redaction {
        Some(r) => {
            let ov = r.overlay_text.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let ex = r.exemption_code.as_deref().map(str::trim).filter(|s| !s.is_empty());
            match (ov, ex) {
                (Some(t), Some(c)) => format!("{t} [{c}]"),
                (Some(t), None) => t.to_string(),
                (None, Some(c)) => c.to_string(),
                (None, None) => "REDACTED".to_string(),
            }
        }
        None => "REDACTED".to_string(),
    }
}

/// Truncate a single-line string with `"..."` so its rendered width fits within `max_w`.
fn truncate_to_width(s: &str, max_w: f64, size: f64, face: &TextFace) -> String {
    let clean: String = s.chars().map(|c| if c == '\n' || c == '\r' { ' ' } else { c }).collect();
    if face.width(&clean, size) <= max_w {
        return clean;
    }
    let mut out = clean;
    while !out.is_empty() && face.width(&format!("{out}..."), size) > max_w {
        out.pop();
    }
    if out.is_empty() {
        out
    } else {
        format!("{out}...")
    }
}

/// Compute witness-line offset geometry for a 3-point dimension (`p0`, `p1`, offset point `p2`).
/// Returns `(dim_a, dim_b, ext_a0, ext_a1, ext_b0, ext_b1)`.
fn witness_dimension_pdf(p0: (f64, f64), p1: (f64, f64), p2: (f64, f64)) -> ((f64, f64), (f64, f64), (f64, f64), (f64, f64), (f64, f64), (f64, f64)) {
    let dx = p1.0 - p0.0;
    let dy = p1.1 - p0.1;
    let len = dx.hypot(dy).max(1e-6);
    // unit normal to p0->p1
    let (nx, ny) = (-dy / len, dx / len);
    let signed_off = (p2.0 - p0.0) * nx + (p2.1 - p0.1) * ny;
    let sgn = if signed_off >= 0.0 { 1.0 } else { -1.0 };
    let gap = 2.0 * sgn;
    let over = 4.0 * sgn;
    let dim_a = (p0.0 + nx * signed_off, p0.1 + ny * signed_off);
    let dim_b = (p1.0 + nx * signed_off, p1.1 + ny * signed_off);
    let ext_a0 = (p0.0 + nx * gap, p0.1 + ny * gap);
    let ext_a1 = (dim_a.0 + nx * over, dim_a.1 + ny * over);
    let ext_b0 = (p1.0 + nx * gap, p1.1 + ny * gap);
    let ext_b1 = (dim_b.0 + nx * over, dim_b.1 + ny * over);
    (dim_a, dim_b, ext_a0, ext_a1, ext_b0, ext_b1)
}

/// Run `f` under the graphics state `gs`, scoped so it cannot leak into what
/// follows; with no state, just run it. A pair of `q`/`Q` round the whole
/// thing because neither may appear *inside* a path object: the scope has to
/// open before the path is built and close after it is painted.
fn scoped(p: &mut Painter, gs: Option<&str>, f: impl FnOnce(&mut Painter)) {
    match gs {
        Some(name) => {
            p.save_state();
            p.gs(name);
            f(p);
            p.restore_state();
        }
        None => f(p),
    }
}

/// Paint the vector/text body of a markup with the painter (used for AP and flatten).
///
/// `sc` names the graphics states the marks whose alpha differs from the
/// outline's are painted under — a `fill_color` fill, a hatch, a text box's
/// text and its white backing (`Scopes`). Everything else — lines, endings, a
/// note's icon — is the outline's alpha, which the state in force already says.
#[allow(clippy::too_many_arguments)]
fn paint_markup(
    m: &Markup,
    p: &mut Painter,
    geom: &Geom,
    fonts: &FontSet,
    sc: &Scopes,
    rotation: i64,
    page_box: PageBox,
    hatch_pat: Option<&str>,
) {
    // A line width of zero is "no line" — the outline, and with it a line's
    // endings, are not drawn at all. It used to be clamped to a quarter point.
    let stroke_on = m.line_width > 0.0;
    let sw = m.line_width.max(0.05);
    let arrow_sz = 4.0 + sw * 2.5;
    p.save_state();
    p.stroke_color(&m.color);
    p.line_width(sw);
    p.dash(&m.line_style, sw);
    p.op("1 J 1 j");
    let fill = has_fill(m);
    if fill {
        p.fill_color(m.fill_color.as_deref().unwrap_or_default());
    }
    // filled line endings default to the stroke colour unless given their own
    let efill = m.ending_fill.clone().unwrap_or_else(|| m.color.clone());
    let pts = &geom.pdf_pts;
    let fill_gs = sc.fill.as_deref().filter(|_| fill);
    let hatch_gs = sc.hatch.as_deref();
    let curves_pdf = curves_to_pdf(m, rotation, page_box);
    let curves_opt = (!curves_pdf.is_empty()).then_some(&curves_pdf);

    match m.kind.as_str() {
        "pen" | "highlighter" => {
            if stroke_on {
                if m.kind == "highlighter" {
                    p.op("0 J");
                    p.dash_capped(&m.line_style, sw, false);
                }
                p.smooth_path(pts);
                p.stroke();
            }
        }
        "line" => {
            if pts.len() >= 2 && stroke_on {
                p.polyline(pts, false);
                p.stroke();
                ending(p, pts[0], pts[1], arrow_sz, &line_ending(m, true), sw, &efill);
                ending(p, *pts.last().unwrap(), pts[pts.len() - 2], arrow_sz, &line_ending(m, false), sw, &efill);
            }
        }
        "polyline" | "measure-length" | "measure-polylength" | "leader" => {
            if pts.len() >= 2 && stroke_on {
                p.curved_polyline(pts, curves_opt, false);
                p.stroke();
                let end_style = if m.kind == "leader" && m.line_end.is_none() && !m.arrow_end {
                    "arrow".to_string()
                } else {
                    line_ending(m, false)
                };
                ending(p, *pts.last().unwrap(), pts[pts.len() - 2], arrow_sz, &end_style, sw, &efill);
                ending(p, pts[0], pts[1], arrow_sz, &line_ending(m, true), sw, &efill);
            }
        }
        "dimension" => {
            if pts.len() >= 2 && stroke_on {
                let start_style = if m.line_start.is_none() && !m.arrow_start { "arrow".to_string() } else { line_ending(m, true) };
                let end_style = if m.line_end.is_none() && !m.arrow_end { "arrow".to_string() } else { line_ending(m, false) };
                if pts.len() >= 3 {
                    let (da, db, ea0, ea1, eb0, eb1) = witness_dimension_pdf(pts[0], pts[1], pts[2]);
                    // Witness / extension lines (thinner solid hairlines)
                    p.save_state();
                    p.line_width((sw * 0.65).max(0.1));
                    p.op("[] 0 d");
                    p.moveto(ea0.0, ea0.1);
                    p.lineto(ea1.0, ea1.1);
                    p.moveto(eb0.0, eb0.1);
                    p.lineto(eb1.0, eb1.1);
                    p.stroke();
                    p.restore_state();
                    // Offset dimension line + endings
                    p.moveto(da.0, da.1);
                    p.lineto(db.0, db.1);
                    p.stroke();
                    ending(p, da, db, arrow_sz, &start_style, sw, &efill);
                    ending(p, db, da, arrow_sz, &end_style, sw, &efill);
                } else {
                    p.polyline(pts, false);
                    p.stroke();
                    ending(p, pts[0], pts[1], arrow_sz, &start_style, sw, &efill);
                    ending(p, pts[1], pts[0], arrow_sz, &end_style, sw, &efill);
                }
            }
        }
        "polygon" | "measure-area" | "measure-perimeter" | "measure-volume" | "dynamic-fill" | "space" => {
            if pts.len() >= 3 {
                let cutouts: Vec<Vec<(f64, f64)>> = m
                    .cutouts
                    .as_ref()
                    .map(|holes| {
                        holes
                            .iter()
                            .filter(|h| h.len() >= 3)
                            .map(|h| h.iter().map(|pt| to_pdf(pt, rotation, page_box)).collect())
                            .collect()
                    })
                    .unwrap_or_default();
                let has_holes = !cutouts.is_empty();
                if let Some(pat_name) = hatch_pat {
                    scoped(p, hatch_gs, |p| {
                        p.op(&format!("/Pattern cs /{pat_name} scn"));
                        p.curved_polyline(pts, curves_opt, true);
                        for hole in &cutouts {
                            p.polyline(hole, true);
                        }
                        if has_holes {
                            paint_path_eo(p, true, false);
                        } else {
                            paint_path(p, true, false);
                        }
                    });
                    if stroke_on {
                        p.curved_polyline(pts, curves_opt, true);
                        for hole in &cutouts {
                            p.polyline(hole, true);
                        }
                        p.stroke();
                    }
                } else {
                    scoped(p, fill_gs, |p| {
                        p.curved_polyline(pts, curves_opt, true);
                        for hole in &cutouts {
                            p.polyline(hole, true);
                        }
                        if has_holes {
                            paint_path_eo(p, fill, stroke_on);
                        } else {
                            paint_path(p, fill, stroke_on);
                        }
                    });
                    paint_hatch(m, p, &HatchPath::CurvedPoly(pts, curves_opt, &cutouts), hatch_gs);
                }
                if m.kind == "space" {
                    let name = m.text.as_deref().filter(|s| !s.is_empty()).unwrap_or(&m.subject);
                    if !name.is_empty() {
                        let cx = m.points.iter().map(|pt| pt.x).sum::<f64>() / m.points.len() as f64;
                        let cy = m.points.iter().map(|pt| pt.y).sum::<f64>() / m.points.len() as f64;
                        let face = fonts.helvetica(true, false);
                        let sz = m.font_size.max(10.0);
                        let tw = face.width(name, sz);
                        p.save_state();
                        p.op(&geom.view_cm);
                        p.text(&face, sz, cx - tw / 2.0, -cy, name, &m.color);
                        p.restore_state();
                    }
                }
            }
        }
        "cloud" | "cloudplus" => {
            if pts.len() >= 3 {
                if let Some(pat_name) = hatch_pat {
                    scoped(p, hatch_gs, |p| {
                        p.op(&format!("/Pattern cs /{pat_name} scn"));
                        p.cloud_path(pts, true);
                        p.fill();
                    });
                    if stroke_on {
                        p.cloud_path(pts, true);
                        p.stroke();
                    }
                } else {
                    scoped(p, fill_gs, |p| {
                        p.cloud_path(pts, true);
                        paint_path(p, fill, stroke_on);
                    });
                    paint_hatch(m, p, &HatchPath::Cloud(pts), hatch_gs);
                }
            }
            // True Cloud+: attached leader + callout box with text
            if m.kind == "cloudplus" {
                if let Some(cb) = &m.callout_box {
                    let cloud_cx = m.points.iter().map(|pt| pt.x).sum::<f64>() / m.points.len().max(1) as f64;
                    let cloud_cy = m.points.iter().map(|pt| pt.y).sum::<f64>() / m.points.len().max(1) as f64;
                    // Find closest cloud vertex to callout box center
                    let box_cx = cb.x + cb.w / 2.0;
                    let box_cy = cb.y + cb.h / 2.0;
                    let tip = m
                        .points
                        .iter()
                        .min_by(|a, b| {
                            let da = (a.x - box_cx).hypot(a.y - box_cy);
                            let db = (b.x - box_cx).hypot(b.y - box_cy);
                            da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
                        })
                        .cloned()
                        .unwrap_or(Pt { x: cloud_cx, y: cloud_cy });
                    let anchor_x = if tip.x < cb.x { cb.x } else if tip.x > cb.x + cb.w { cb.x + cb.w } else { box_cx };
                    let anchor = Pt { x: anchor_x, y: box_cy };
                    let knee = Pt { x: (tip.x + anchor.x) / 2.0, y: anchor.y };
                    p.save_state();
                    p.op(&geom.view_cm);
                    // Leader
                    if stroke_on {
                        p.polyline(&[up(&tip), up(&knee), up(&anchor)], false);
                        p.stroke();
                    }
                    // Callout box — fill only when fillColor is set; stroke only when boxed
                    let cb_border = boxed(m) && stroke_on;
                    if fill {
                        scoped(p, fill_gs, |p| {
                            p.rect(cb.x, -(cb.y + cb.h), cb.w, cb.h);
                            paint_path(p, true, cb_border);
                        });
                    } else if cb_border {
                        p.rect(cb.x, -(cb.y + cb.h), cb.w, cb.h);
                        paint_path(p, false, true);
                    }
                    let txt = m.text.as_deref().unwrap_or("");
                    if !txt.is_empty() {
                        let face = fonts.face(m);
                        let pad = explicit_text_margin(m);
                        let wrap_w = match pad {
                            Some(p) => (cb.w - p * 2.0).max(0.0) + 8.0,
                            None => cb.w - 4.0,
                        };
                        let left_x = cb.x + pad.unwrap_or(4.0);
                        let first_off = match pad {
                            Some(p) => p + m.font_size * 0.95,
                            None => m.font_size * 1.15,
                        };
                        let lines = wrap_text(txt, wrap_w, m.font_size, &face);
                        let ink = text_color_of(m);
                        for (i, ln) in lines.iter().enumerate() {
                            let base = cb.y + first_off + i as f64 * m.font_size * 1.25;
                            p.text(&face, m.font_size, left_x, -base, ln, ink);
                        }
                    }
                    p.restore_state();
                }
            }
        }
        "hyperlink" => {
            if pts.len() >= 2 {
                let x = pts[0].0.min(pts[1].0);
                let y = pts[0].1.min(pts[1].1);
                let w = (pts[1].0 - pts[0].0).abs();
                let h = (pts[1].1 - pts[0].1).abs();
                p.stroke_color(&m.color);
                p.line_width(sw.max(0.75));
                p.dash("dashed", sw);
                p.rect(x, y, w, h);
                p.stroke();
            }
        }
        "redact" => {
            if pts.len() >= 2 {
                let x = pts[0].0.min(pts[1].0);
                let y = pts[0].1.min(pts[1].1);
                let w = (pts[1].0 - pts[0].0).abs();
                let h = (pts[1].1 - pts[0].1).abs();
                p.stroke_color("#dc2626");
                p.fill_color(m.redaction.as_ref().and_then(|r| r.fill_color.as_deref()).unwrap_or("#000000"));
                p.line_width(1.2);
                p.rect(x, y, w, h);
                p.fill_stroke();
                let label = redaction_caption(m);
                if !label.is_empty() && m.points.len() >= 2 {
                    let vx0 = m.points[0].x.min(m.points[1].x);
                    let vy0 = m.points[0].y.min(m.points[1].y);
                    let vw = (m.points[1].x - m.points[0].x).abs().max(1.0);
                    let vh = (m.points[1].y - m.points[0].y).abs().max(1.0);
                    let face = fonts.helvetica(true, false);
                    let base_sz = (vh * 0.55).clamp(6.0, 12.0);
                    let raw_tw = face.width(&label, base_sz);
                    let avail = (vw - 6.0).max(8.0);
                    let sz = if raw_tw > avail && raw_tw > 0.0 {
                        (base_sz * avail / raw_tw).max(5.5)
                    } else {
                        base_sz
                    };
                    let fitted = truncate_to_width(&label, avail, sz, &face);
                    let tw = face.width(&fitted, sz);
                    let tc = m.redaction.as_ref().and_then(|r| r.text_color.as_deref()).unwrap_or("#ffffff");
                    p.save_state();
                    p.op(&geom.view_cm);
                    p.text(&face, sz, vx0 + (vw - tw) / 2.0, -(vy0 + (vh + sz * 0.72) / 2.0), &fitted, tc);
                    p.restore_state();
                }
            }
        }
        "rectangle" | "highlight" => {
            if pts.len() >= 2 {
                let x = pts[0].0.min(pts[1].0);
                let y = pts[0].1.min(pts[1].1);
                let w = (pts[1].0 - pts[0].0).abs();
                let h = (pts[1].1 - pts[0].1).abs();
                if m.kind == "highlight" {
                    p.fill_color(&m.color);
                    p.rect(x, y, w, h);
                    p.fill();
                } else if let Some(pat_name) = hatch_pat {
                    scoped(p, hatch_gs, |p| {
                        p.op(&format!("/Pattern cs /{pat_name} scn"));
                        p.rect(x, y, w, h);
                        p.fill();
                    });
                    if stroke_on {
                        p.rect(x, y, w, h);
                        p.stroke();
                    }
                } else {
                    scoped(p, fill_gs, |p| {
                        p.rect(x, y, w, h);
                        paint_path(p, fill, stroke_on);
                    });
                    paint_hatch(m, p, &HatchPath::Rect(x, y, w, h), hatch_gs);
                }
            }
        }
        "ellipse" | "measure-radius" => {
            if pts.len() >= 2 {
                let cx = (pts[0].0 + pts[1].0) / 2.0;
                let cy = (pts[0].1 + pts[1].1) / 2.0;
                let rx = (pts[1].0 - pts[0].0).abs() / 2.0;
                let ry = (pts[1].1 - pts[0].1).abs() / 2.0;
                if let Some(pat_name) = hatch_pat {
                    scoped(p, hatch_gs, |p| {
                        p.op(&format!("/Pattern cs /{pat_name} scn"));
                        p.ellipse_path(cx, cy, rx, ry);
                        p.fill();
                    });
                    if stroke_on {
                        p.ellipse_path(cx, cy, rx, ry);
                        p.stroke();
                    }
                } else {
                    scoped(p, fill_gs, |p| {
                        p.ellipse_path(cx, cy, rx, ry);
                        paint_path(p, fill, stroke_on);
                    });
                    paint_hatch(m, p, &HatchPath::Ellipse(cx, cy, rx, ry), hatch_gs);
                }
            }
        }
        "arc" => {
            if pts.len() >= 3 && stroke_on {
                // quadratic bezier through control point
                let (p1, pc, p3) = (pts[0], pts[1], pts[2]);
                p.moveto(p1.0, p1.1);
                let c1 = (p1.0 + 2.0 / 3.0 * (pc.0 - p1.0), p1.1 + 2.0 / 3.0 * (pc.1 - p1.1));
                let c2 = (p3.0 + 2.0 / 3.0 * (pc.0 - p3.0), p3.1 + 2.0 / 3.0 * (pc.1 - p3.1));
                p.curveto(c1.0, c1.1, c2.0, c2.1, p3.0, p3.1);
                p.stroke();
            }
        }
        "underline" | "strikeout" => {
            if pts.len() >= 2 && stroke_on {
                p.polyline(pts, false);
                p.stroke();
            }
        }
        "squiggly" => {
            if pts.len() >= 2 && stroke_on {
                let (a, b) = (pts[0], pts[1]);
                let len = ((b.0 - a.0).hypot(b.1 - a.1)).max(0.01);
                let ux = (b.0 - a.0) / len;
                let uy = (b.1 - a.1) / len;
                let nx = -uy;
                let ny = ux;
                let steps = (len / 5.0).round().max(2.0) as usize;
                p.moveto(a.0, a.1);
                for i in 1..=steps {
                    let t = i as f64 / steps as f64;
                    let off = if i % 2 == 0 { 2.2 } else { -2.2 };
                    p.lineto(a.0 + ux * len * t + nx * off, a.1 + uy * len * t + ny * off);
                }
                p.stroke();
            }
        }
        "textbox" | "stamp" | "measure-count" | "callout" | "note" | "file-attachment" | "legend" | "flag" => {
            paint_box_markup(m, p, geom, fonts, sc);
        }
        "image" => {
            // image body drawn via XObject in AP resources; here we draw a frame placeholder when flattening
            if m.image_data.is_none() && !m.points.is_empty() && stroke_on {
                let tl = pts[0];
                let w = m.width.unwrap_or(100.0);
                let h = m.height.unwrap_or(80.0);
                p.rect(tl.0, tl.1 - h, w, h);
                p.stroke();
            }
        }
        "measure-angle" => {
            if pts.len() >= 3 && stroke_on {
                let (a, v, b) = (pts[0], pts[1], pts[2]);
                p.polyline(&[a, v, b], false);
                p.stroke();
            }
        }
        _ => {
            if pts.len() >= 2 && stroke_on {
                p.polyline(pts, false);
                p.stroke();
            }
        }
    }
    p.restore_state();
}

/// The box markups, drawn in the page-as-displayed frame (`Geom::view_cm`) and
/// mirroring MarkupSvg's arms for each.
fn paint_box_markup(m: &Markup, p: &mut Painter, geom: &Geom, fonts: &FontSet, sc: &Scopes) {
    let Some(anchor) = m.points.first() else { return };
    let stroke_on = m.line_width > 0.0;
    let sw = m.line_width.max(0.05);
    let fill = has_fill(m);
    let fs = m.font_size;
    // filled leader tips default to the stroke colour unless given their own
    let efill = m.ending_fill.clone().unwrap_or_else(|| m.color.clone());

    p.save_state();
    p.op(&geom.view_cm);
    // A text box's and callout's border (and leaders) take the line style, as
    // on screen; a stamp's frame and a count's disc are solid whatever it says.
    if is_text_box(m) {
        p.dash(&m.line_style, sw);
    } else {
        p.op("[] 0 d");
    }
    match m.kind.as_str() {
        "textbox" | "callout" => {
            let Some(l) = &geom.layout else {
                p.restore_state();
                return;
            };
            let face = fonts.face(m);
            if m.kind == "callout" {
                // the leader's weight is its own, falling back to the box's
                let lw = m.leader_width.unwrap_or(m.line_width);
                if lw > 0.0 {
                    let lw = lw.max(0.25);
                    let tip_style = m.line_start.clone().unwrap_or_else(|| "arrow".into());
                    p.save_state();
                    p.line_width(lw);
                    p.dash(&m.line_style, lw);
                    for leg in &l.leaders {
                        let pts: Vec<(f64, f64)> = leg.iter().map(up).collect();
                        if pts.len() < 2 {
                            continue;
                        }
                        p.polyline(&pts, false);
                        p.stroke();
                        ending(p, pts[0], pts[1], 4.0 + lw * 2.5, &tip_style, lw, &efill);
                    }
                    p.restore_state();
                }
            }
            let (x, y) = (l.tl.x, -(l.tl.y + l.h));
            let border = boxed(m) && stroke_on;
            let shape = box_shape(m);
            // the box's outline: the rectangle, or the shape inscribed in it
            let outline = |p: &mut Painter| match shape {
                Some("circle") => {
                    // view space → the y-up frame: the circle's centre, flipped
                    let (fx, fy, fw, _) = shape_frame("circle", l.tl.x, l.tl.y, l.w, l.h);
                    let r = fw / 2.0;
                    p.ellipse_path(fx + r, -(fy + r), r, r)
                }
                Some(s) => {
                    let pts: Vec<(f64, f64)> = shape_polygon(s, l.tl.x, l.tl.y, l.w, l.h).iter().map(up).collect();
                    p.polyline(&pts, true);
                }
                None => p.rect(x, y, l.w, l.h),
            };
            if fill {
                scoped(p, sc.fill.as_deref(), |p| {
                    outline(p);
                    paint_path(p, true, border);
                });
            } else if border {
                // Unfilled boxed text box / callout: stroke the outline only — no hidden white fill.
                outline(p);
                paint_path(p, false, true);
            }
            let ink = text_color_of(m);
            scoped(p, sc.text.as_deref(), |p| {
                for (i, line) in l.placed.iter().enumerate() {
                    let base = l.first_baseline + i as f64 * l.leading;
                    // each piece in its own face: a bold word is drawn bold
                    for pc in &line.pieces {
                        if pc.seg.text.is_empty() {
                            continue;
                        }
                        let pf = fonts.face_styled(&m.font_family, pc.seg.bold, pc.seg.italic);
                        p.text(&pf, fs, pc.x, -base, &pc.seg.text, ink);
                    }
                    match l.markers.get(i).and_then(|mk| mk.as_deref()) {
                        // a dot, not a glyph, so every face has one
                        Some("•") => {
                            p.fill_color(ink);
                            p.ellipse_path(line.x0 - l.gutters.get(i).copied().unwrap_or(0.0) * 0.55, -(base - fs * 0.32), fs * 0.15, fs * 0.15);
                            p.op("f");
                        }
                        Some(num) => p.text(&face, fs, line.x0 - fs * 0.3 - face.width(num, fs), -base, num, ink),
                        None => {}
                    }
                    for (x0, x1, dy, weight) in decoration_rules(fs, line) {
                        p.save_state();
                        p.stroke_color(ink);
                        p.line_width(weight);
                        p.op("0 J [] 0 d");
                        p.polyline(&[(x0, -(base + dy)), (x1, -(base + dy))], false);
                        p.stroke();
                        p.restore_state();
                    }
                }
            });
        }
        "stamp" => {
            // Image stamps render strictly as their placed Image XObject (matching
            // MarkupSvg.tsx and flatten_markups); never paint a rubber-stamp border/text on top.
            if m.image_data.is_some() {
                p.restore_state();
                return;
            }
            let w = m.width.unwrap_or(110.0);
            let h = m.height.unwrap_or(34.0);
            let (x, y) = (anchor.x, -(anchor.y + h));
            p.line_width(sw.max(1.5));
            if fill {
                scoped(p, sc.fill.as_deref(), |p| {
                    p.rect(x, y, w, h);
                    paint_path(p, true, true);
                });
            } else {
                p.rect(x, y, w, h);
                p.stroke();
            }
            p.line_width((sw * 0.5).max(0.75));
            p.rect(x + 2.5, y + 2.5, w - 5.0, h - 5.0);
            p.stroke();
            let text = m.text.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| "STAMP".into());
            let norm = text.replace("\r\n", "\n").replace('\r', "\n");
            let lines: Vec<&str> = norm.split('\n').collect();
            let base_size = fs * 1.15;
            let face = fonts.helvetica(true, false);
            let avail_w = (w - 10.0).max(8.0);
            let avail_h = (h - 8.0).max(8.0);
            let max_w = lines.iter().map(|l| face.width(l, base_size)).fold(0.0_f64, f64::max);
            let total_h = if lines.len() <= 1 { base_size } else { base_size * 1.2 * lines.len() as f64 };
            let mut k = 1.0_f64;
            if max_w > avail_w {
                k = k.min(avail_w / max_w);
            }
            if total_h > avail_h {
                k = k.min(avail_h / total_h);
            }
            let size = (base_size * k).max(4.0);
            if lines.len() <= 1 {
                let line = lines.first().copied().unwrap_or("STAMP");
                let tw = face.width(line, size);
                let dy = if (k - 1.0).abs() < 1e-6 { fs * 0.36 } else { size * 0.32 };
                p.text(&face, size, anchor.x + w / 2.0 - tw / 2.0, -(anchor.y + h / 2.0 + dy), line, &m.color);
            } else {
                let step = size * 1.2;
                let top_y = anchor.y + (h - step * lines.len() as f64) / 2.0;
                for (i, line) in lines.iter().enumerate() {
                    if line.is_empty() {
                        continue;
                    }
                    let tw = face.width(line, size);
                    let base_y = top_y + (i as f64 + 0.5) * step + size * 0.32;
                    p.text(&face, size, anchor.x + w / 2.0 - tw / 2.0, -base_y, line, &m.color);
                }
            }
        }
        "measure-count" => {
            let r = (fs * 0.8).max(8.0);
            let sym = m.count_symbol.as_deref().unwrap_or("circle");
            let fill_hex = if fill { m.fill_color.clone().unwrap_or_default() } else { m.color.clone() };
            let face = fonts.helvetica(true, false);
            let is_grouped = m.points.len() > 1;
            for (idx, pt) in m.points.iter().enumerate() {
                let (cx, cy) = up(pt);
                scoped(p, sc.fill.as_deref().filter(|_| fill), |p| {
                    p.fill_color(&fill_hex);
                    match sym {
                        "square" => {
                            p.rect(cx - r, cy - r, r * 2.0, r * 2.0);
                            paint_path(p, true, stroke_on);
                        }
                        "triangle" => {
                            p.polyline(&[(cx, cy + r), (cx + r, cy - r * 0.8), (cx - r, cy - r * 0.8)], true);
                            paint_path(p, true, stroke_on);
                        }
                        "diamond" => {
                            p.polyline(&[(cx, cy + r), (cx + r, cy), (cx, cy - r), (cx - r, cy)], true);
                            paint_path(p, true, stroke_on);
                        }
                        "star" => {
                            let mut spts = Vec::with_capacity(10);
                            for k in 0..10 {
                                let rad = if k % 2 == 0 { r } else { r * 0.45 };
                                let a = std::f64::consts::FRAC_PI_2 + k as f64 * std::f64::consts::PI / 5.0;
                                spts.push((cx + rad * a.cos(), cy + rad * a.sin()));
                            }
                            p.polyline(&spts, true);
                            paint_path(p, true, stroke_on);
                        }
                        "check" => {
                            p.ellipse_path(cx, cy, r, r);
                            paint_path(p, true, stroke_on);
                            p.save_state();
                            p.stroke_color("#ffffff");
                            p.line_width((r * 0.22).max(1.2));
                            p.moveto(cx - r * 0.45, cy);
                            p.lineto(cx - r * 0.1, cy - r * 0.35);
                            p.lineto(cx + r * 0.48, cy + r * 0.38);
                            p.stroke();
                            p.restore_state();
                        }
                        "cross" => {
                            p.save_state();
                            p.stroke_color(&fill_hex);
                            p.line_width((r * 0.28).max(1.8));
                            p.moveto(cx - r * 0.7, cy - r * 0.7);
                            p.lineto(cx + r * 0.7, cy + r * 0.7);
                            p.moveto(cx - r * 0.7, cy + r * 0.7);
                            p.lineto(cx + r * 0.7, cy - r * 0.7);
                            p.stroke();
                            p.restore_state();
                        }
                        _ => {
                            p.ellipse_path(cx, cy, r, r);
                            paint_path(p, true, stroke_on);
                        }
                    }
                });
                if !matches!(sym, "check" | "cross") {
                    let text = if is_grouped {
                        (idx + 1).to_string()
                    } else {
                        m.count_index.map(|i| i.to_string()).or_else(|| m.text.clone()).unwrap_or_default()
                    };
                    let tw = face.width(&text, fs);
                    p.text(&face, fs, cx - tw / 2.0, -(pt.y + fs * 0.36), &text, "#ffffff");
                }
            }
        }
        "file-attachment" => {
            let (cx, cy) = up(anchor);
            p.fill_color("#eff6ff");
            p.stroke_color(&m.color);
            p.line_width(1.2);
            p.rect(cx, cy - 18.0, 18.0, 18.0);
            p.fill_stroke();
            let face = fonts.helvetica(true, false);
            p.text(&face, 10.0, cx + 4.0, cy - 13.0, "@", &m.color);
        }
        "legend" => {
            let Some((lx, ly, w, h, header_h, col_header_h, row_h)) = legend_box(m) else {
                p.restore_state();
                return;
            };
            let rows = m.layout_legend_rows.as_deref().unwrap_or(&[]);
            let fs = if m.font_size > 0.0 { m.font_size.clamp(8.0, 12.0) } else { 10.0 };
            let (x, y) = (lx, -(ly + h));
            let hdr_color = if m.color.trim().is_empty() { "#334155" } else { m.color.as_str() };
            let bg_color = m.fill_color.as_deref().filter(|s| !s.is_empty()).unwrap_or("#ffffff");
            p.fill_color(bg_color);
            p.stroke_color(hdr_color);
            p.line_width(sw.max(0.8));
            p.rect(x, y, w, h);
            p.fill_stroke();
            // Title bar
            p.fill_color(hdr_color);
            p.rect(x, -(ly + header_h), w, header_h);
            p.fill();
            let f_bold = fonts.helvetica(true, false);
            let f_reg = fonts.helvetica(false, false);
            let raw_title = m
                .legend_config
                .as_ref()
                .and_then(|v| v.get("title"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    m.text
                        .as_deref()
                        .and_then(|s| s.lines().map(str::trim).find(|l| !l.is_empty()))
                })
                .unwrap_or("Markup Legend");
            let title_sz = fs * 1.05;
            let title = truncate_to_width(raw_title, (w - 16.0).max(20.0), title_sz, &f_bold);
            p.text(&f_bold, title_sz, x + 8.0, -(ly + header_h * 0.68), &title, "#ffffff");
            // Column header band
            p.fill_color("#f1f5f9");
            p.rect(x + 0.5, -(ly + header_h + col_header_h), (w - 1.0).max(1.0), col_header_h);
            p.fill();
            let col_sz = fs * 0.85;
            let col_y = -(ly + header_h + col_header_h * 0.72);
            p.text(&f_bold, col_sz, x + 26.0, col_y, "Subject", "#334155");
            let qty_w = f_bold.width("Qty", col_sz);
            p.text(&f_bold, col_sz, x + w * 0.62 - qty_w, col_y, "Qty", "#334155");
            let meas_hdr_w = f_bold.width("Measurement", col_sz);
            p.text(&f_bold, col_sz, x + w - 8.0 - meas_hdr_w, col_y, "Measurement", "#334155");
            let row_sz = fs * 0.88;
            if rows.is_empty() {
                let empty = "No matching markups";
                let ew = f_reg.width(empty, col_sz);
                p.text(&f_reg, col_sz, x + (w - ew) / 2.0, -(ly + header_h + col_header_h + row_h * 0.7), empty, "#94a3b8");
            } else {
                let subj_max_w = (w * 0.54 - 28.0).max(24.0);
                let meas_max_w = (w * 0.36 - 10.0).max(24.0);
                for (i, r) in rows.iter().enumerate() {
                    let ry = ly + header_h + col_header_h + i as f64 * row_h;
                    if ry + row_h > ly + h + 0.5 {
                        break;
                    }
                    if i > 0 {
                        p.save_state();
                        p.stroke_color("#e2e8f0");
                        p.line_width(0.6);
                        p.moveto(x + 0.5, -ry);
                        p.lineto(x + w - 0.5, -ry);
                        p.stroke();
                        p.restore_state();
                    }
                    let sw_fill = r.fill_color.as_deref().filter(|s| !s.is_empty()).unwrap_or(&r.color);
                    p.fill_color(sw_fill);
                    p.stroke_color(&r.color);
                    p.line_width(1.0);
                    p.rect(x + 8.0, -(ry + row_h * 0.75), 10.0, row_h * 0.5);
                    p.fill_stroke();
                    let lbl = truncate_to_width(&r.label, subj_max_w, row_sz, &f_reg);
                    let ty = -(ry + row_h * 0.68);
                    p.text(&f_reg, row_sz, x + 26.0, ty, &lbl, "#0f172a");
                    let cnt = r.count.to_string();
                    let cw = f_reg.width(&cnt, row_sz);
                    p.text(&f_reg, row_sz, x + w * 0.62 - cw, ty, &cnt, "#0f172a");
                    let parts: Vec<&str> = [r.length.as_str(), r.area.as_str(), r.volume.as_str()]
                        .into_iter()
                        .filter(|s| !s.is_empty())
                        .collect();
                    let raw_meas = if parts.is_empty() { "-".to_string() } else { parts.join(" / ") };
                    let meas = truncate_to_width(&raw_meas, meas_max_w, row_sz, &f_reg);
                    let mw = f_reg.width(&meas, row_sz);
                    p.text(&f_reg, row_sz, x + w - 8.0 - mw, ty, &meas, "#334155");
                }
            }
        }
        "note" => {
            paint_note(m, p, sc, |dx, dy| up(&Pt { x: anchor.x + dx, y: anchor.y + dy }));
        }
        "flag" => {
            let (w, h, pennant_h) = flag_box_size(m);
            let fs = if m.font_size > 0.0 { m.font_size.clamp(8.0, 24.0) } else { 10.0 };
            let left = m.flag_direction.as_deref() == Some("left");
            let notch = 8.0_f64.min(w * 0.18).min(pennant_h * 0.45);
            let flag_color = if m.color.trim().is_empty() { "#eab308" } else { m.color.as_str() };
            let ink = flag_ink_color(flag_color);
            let raw_title = m
                .text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    let s = m.subject.trim();
                    (!s.is_empty()).then_some(s)
                })
                .unwrap_or("Flag");
            let pole_x = if left { anchor.x + w - 1.0 } else { anchor.x + 1.0 };
            let y0 = anchor.y;
            let pennant_view: [(f64, f64); 5] = if left {
                [
                    (pole_x, y0),
                    (anchor.x, y0),
                    (anchor.x + notch, y0 + pennant_h / 2.0),
                    (anchor.x, y0 + pennant_h),
                    (pole_x, y0 + pennant_h),
                ]
            } else {
                [
                    (pole_x, y0),
                    (anchor.x + w, y0),
                    (anchor.x + w - notch, y0 + pennant_h / 2.0),
                    (anchor.x + w, y0 + pennant_h),
                    (pole_x, y0 + pennant_h),
                ]
            };
            let pennant_up: Vec<(f64, f64)> = pennant_view.iter().map(|&(vx, vy)| (vx, -vy)).collect();
            // Fill & subtle border for notched pennant
            p.fill_color(flag_color);
            p.stroke_color("#1e293b");
            p.line_width(0.75);
            p.polyline(&pennant_up, true);
            p.fill_stroke();
            // Flagpole & anchor pin
            p.stroke_color("#1e293b");
            p.line_width(1.6);
            p.moveto(pole_x, -y0);
            p.lineto(pole_x, -(y0 + h));
            p.stroke();
            p.fill_color("#1e293b");
            p.ellipse_path(pole_x, -(y0 + h), 2.2, 2.2);
            p.fill();
            // Title text centered inside usable pennant span
            let face = fonts.helvetica(m.bold, m.italic);
            let avail_w = (w - notch - 7.0).max(12.0);
            let fitted = truncate_to_width(raw_title, avail_w, fs, &face);
            if !fitted.is_empty() {
                let tw = face.width(&fitted, fs);
                let text_cx = if left {
                    (anchor.x + notch + 2.0 + pole_x - 4.0) / 2.0
                } else {
                    (pole_x + 4.0 + anchor.x + w - notch - 2.0) / 2.0
                };
                p.text(&face, fs, text_cx - tw / 2.0, -(y0 + pennant_h / 2.0 + fs * 0.35), &fitted, ink);
            }
        }
        _ => {}
    }
    p.restore_state();
}

/// A note's icon, as view-space offsets from its top-left corner: the sheet
/// with its corner cut off, and the fold, as MarkupSvg's note path draws them.
const NOTE_OUTLINE: [(f64, f64); 5] = [(0.0, 0.0), (16.0, 0.0), (16.0, 11.0), (11.0, 16.0), (0.0, 16.0)];
const NOTE_FOLD: [(f64, f64); 3] = [(11.0, 11.0), (11.0, 16.0), (16.0, 16.0)];

fn note_line_width(m: &Markup) -> f64 {
    (m.line_width.max(0.25) * 0.75).max(1.0)
}

/// A note's icon, drawn through `at`, which takes a view-space offset from
/// the icon's top-left corner to wherever the icon is being drawn.
fn paint_note(m: &Markup, p: &mut Painter, sc: &Scopes, at: impl Fn(f64, f64) -> (f64, f64)) {
    p.line_width(note_line_width(m));
    // the icon is a fill, and follows the fill's alpha when one is set
    scoped(p, sc.fill.as_deref().filter(|_| has_fill(m)), |p| {
        p.fill_color(m.fill_color.as_deref().filter(|c| !c.is_empty()).unwrap_or("#ffd54f"));
        p.polyline(&NOTE_OUTLINE.map(|(x, y)| at(x, y)), true);
        // the fold is the same path, as on screen: stroked as it runs, and
        // filled as though closed
        p.polyline(&NOTE_FOLD.map(|(x, y)| at(x, y)), false);
        p.fill_stroke();
    });
}

/// Where a note's annotation goes.
///
/// A `/Text` annotation is NoRotate (ISO 32000 12.5.6.4) whatever its `/F`
/// says, and pdf.js, poppler and MuPDF all treat it so: it is shown upright,
/// turned about the upper-left corner of its `/Rect` to undo the page's
/// `/Rotate`. So the icon is drawn upright in a frame of its own, starting at
/// the origin, and `/Rect` hangs off the user-space point where the icon's
/// top-left corner shows. Drawn in the page-as-displayed frame like the other
/// box markups, on a turned sheet it came out turned and off its anchor — and
/// in MuPDF not at all. Flatten still paints it in that frame: page content is
/// never NoRotate.
struct NoteFrame {
    rect: [f64; 4],
    w: f64,
    h: f64,
    /// The view-space point at the frame's top-left corner.
    tl: Pt,
}

impl NoteFrame {
    /// A view-space point in the frame: upright, y up, origin bottom-left.
    fn local(&self, v: &Pt) -> (f64, f64) {
        (v.x - self.tl.x, self.h - (v.y - self.tl.y))
    }
}

/// A point of a note's icon in view space, turned with the markup as the
/// screen turns it.
fn note_point(m: &Markup, anchor: &Pt, dx: f64, dy: f64) -> Pt {
    let p = Pt { x: anchor.x + dx, y: anchor.y + dy };
    if m.rotation.abs() < 1e-9 {
        p
    } else {
        rotate_view(&p, &rotation_center(m), m.rotation)
    }
}

fn note_frame(m: &Markup, rotation: i64, b: PageBox) -> Option<NoteFrame> {
    let a = m.points.first()?;
    let e = note_line_width(m) / 2.0;
    let pts: Vec<Pt> = NOTE_OUTLINE.iter().map(|&(x, y)| note_point(m, a, x, y)).collect();
    let x0 = pts.iter().map(|p| p.x).fold(f64::INFINITY, f64::min) - e;
    let y0 = pts.iter().map(|p| p.y).fold(f64::INFINITY, f64::min) - e;
    let x1 = pts.iter().map(|p| p.x).fold(f64::NEG_INFINITY, f64::max) + e;
    let y1 = pts.iter().map(|p| p.y).fold(f64::NEG_INFINITY, f64::max) + e;
    let (w, h) = (x1 - x0, y1 - y0);
    let tl = Pt { x: x0, y: y0 };
    let (ux, uy) = to_pdf(&tl, rotation, b);
    Some(NoteFrame { rect: [ux, uy - h, ux + w, uy], w, h, tl })
}

/// Prefix for graphics-state resource names we add. Same reasoning as
/// `FONT_RES`: `/GS0`–`/GS9` are the commonest names in the wild, and writing
/// one into someone else's `/Resources` repoints their content at our alpha.
pub const GS_RES_PREFIX: &str = "FxGs";
/// Prefixes for the states the scoped marks are painted under, claimed against
/// the page's existing `/ExtGState` the same way `GS_RES_PREFIX` is.
pub const FILL_GS_PREFIX: &str = "FxGsFill";
pub const HATCH_GS_PREFIX: &str = "FxGsHatch";
pub const TEXT_GS_PREFIX: &str = "FxGsText";

/// The names those states take inside an appearance stream. Its resource
/// dictionary is one we build from nothing, so unlike the flatten path there is
/// no existing `/ExtGState` for any of them to collide with.
fn ap_gs_name(prefix: &'static str) -> String {
    match prefix {
        GS_RES_PREFIX => "FxGsAP",
        FILL_GS_PREFIX => "FxGsAPFill",
        HATCH_GS_PREFIX => "FxGsAPHatch",
        _ => "FxGsAPText",
    }
    .to_string()
}

/// A markup's outline alpha — and the alpha of everything else it paints that
/// `mark_alphas` does not give one of its own: its line endings, a note's icon,
/// a stamp's frame and lettering.
pub fn stroke_alpha(m: &Markup) -> f64 {
    m.opacity.clamp(0.0, 1.0)
}

/// A markup's fill alpha. Absent means solid — see `Markup::fill_opacity`.
pub fn fill_alpha(m: &Markup) -> f64 {
    m.fill_opacity.unwrap_or(1.0).clamp(0.0, 1.0)
}

fn alpha_dict(fill: f64, stroke: f64) -> Dictionary {
    dictionary! {
        "Type" => "ExtGState",
        "ca" => Object::Real(fill as f32),
        "CA" => Object::Real(stroke as f32),
    }
}

/// The alpha each kind of mark a markup makes is painted at — what MarkupSvg
/// paints it at, which is the definition.
///
/// * `stroke` — the outline, and everything not listed below.
/// * `fill` — a `fill_color` fill.
/// * `hatch` — a hatch pattern. It is the **fill's**, not the outline's: a
///   hatch is how an area is filled, and "Fill opacity" is the slider people
///   reach for to wash one back. It was the outline's, so fading the border
///   faded the hatch and fading the fill did nothing to it.
/// * `text` — a text box's or callout's lettering, which is always opaque: the
///   screen has never faded it, and "Line opacity" turned right down is how a
///   text box with no visible border used to be drawn. The file faded it with
///   the border, so those boxes were invisible everywhere but here.
/// * `backdrop` — the white an unfilled text box (85%) or callout (90%) sits on.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MarkAlphas {
    pub stroke: f64,
    pub fill: f64,
    pub hatch: f64,
    pub text: f64,
}

pub fn mark_alphas(m: &Markup) -> MarkAlphas {
    let (s, f) = (stroke_alpha(m), fill_alpha(m));
    let text_box = is_text_box(m);
    MarkAlphas {
        stroke: s,
        fill: f,
        hatch: f,
        text: if text_box { 1.0 } else { s },
    }
}

/// The alpha an annotation's own `/CA` says: the most opaque of the marks it
/// actually makes.
///
/// It is not what the appearance is drawn at. The readers that draw an
/// appearance stream — pdf.js, PDFium, poppler, MuPDF and Ghostscript were all
/// checked — ignore `/CA` there, as ISO 32000 says they shall ("the appearance
/// stream shall specify any transparency"), and pdf.js writes its own
/// annotations with the alpha in both places. So the stream states every alpha
/// itself, absolutely (`alpha_states`). `/CA` is for a viewer that throws the
/// appearance away and draws the markup again from the dictionary, as AEC PDF
/// does once it is edited there: one number, so the most opaque. It used to be
/// the only place an unfilled markup's alpha was written, and a 45% highlighter
/// was a solid yellow bar everywhere else.
pub fn annot_alpha(m: &Markup) -> f64 {
    let a = mark_alphas(m);
    let mut top = a.stroke;
    if has_fill(m) {
        top = top.max(a.fill);
    }
    if m.hatch.is_some() {
        top = top.max(a.hatch);
    }
    if is_text_box(m) {
        top = top.max(a.text);
    }
    top
}

/// The graphics states a markup's marks are painted under, each alpha stated
/// absolutely — the same in an appearance stream as straight into a page, since
/// no reader multiplies an appearance by the annotation's `/CA` (`annot_alpha`).
/// `None` is a state that would say what the base state already says.
///
/// Each carries both numbers because of the operator it is selected around: a
/// fill scope usually wraps `B`, which fills and strokes in one go and needs
/// each half to land at its own alpha.
#[derive(Default)]
pub struct AlphaStates {
    /// The outline's alpha, in force for the whole body.
    pub base: Option<Dictionary>,
    pub fill: Option<Dictionary>,
    pub hatch: Option<Dictionary>,
    pub text: Option<Dictionary>,
}

pub fn alpha_states(m: &Markup) -> AlphaStates {
    let a = mark_alphas(m);
    let r = |v: f64| v.clamp(0.0, 1.0);
    let s = r(a.stroke);
    let differs = |v: f64| (v - s).abs() > 1e-6;
    let bm = m.blend_mode.as_deref().and_then(|b| match b.to_ascii_lowercase().as_str() {
        "multiply" => Some("Multiply"),
        "darken" => Some("Darken"),
        "screen" => Some("Screen"),
        _ => None,
    });
    let base = (s < 1.0 - 1e-6 || bm.is_some()).then(|| {
        let mut d = alpha_dict(s, s);
        if let Some(mode) = bm {
            d.set("BM", Object::Name(mode.as_bytes().to_vec()));
        }
        d
    });
    AlphaStates {
        base,
        fill: (has_fill(m) && differs(r(a.fill))).then(|| alpha_dict(r(a.fill), s)),
        hatch: (m.hatch.is_some() && differs(r(a.hatch))).then(|| alpha_dict(r(a.hatch), r(a.hatch))),
        text: (is_text_box(m) && differs(r(a.text))).then(|| alpha_dict(r(a.text), r(a.text))),
    }
}

/// The names a painter selects the scoped states by. `None` means the state in
/// force already gives that kind of mark its alpha.
#[derive(Default, Clone, Debug)]
pub struct Scopes {
    pub fill: Option<String>,
    pub hatch: Option<String>,
    pub text: Option<String>,
}

impl AlphaStates {
    /// Name every state with `name(prefix)`. Returns the base state's name, the
    /// scopes to paint with, and each (name, state) pair for `/ExtGState`.
    pub fn named(self, mut name: impl FnMut(&'static str) -> String) -> (Option<String>, Scopes, Vec<(String, Dictionary)>) {
        let mut states = Vec::new();
        let mut claim = |d: Option<Dictionary>, prefix: &'static str| -> Option<String> {
            let d = d?;
            let n = name(prefix);
            states.push((n.clone(), d));
            Some(n)
        };
        let base = claim(self.base, GS_RES_PREFIX);
        let scopes = Scopes {
            fill: claim(self.fill, FILL_GS_PREFIX),
            hatch: claim(self.hatch, HATCH_GS_PREFIX),
            text: claim(self.text, TEXT_GS_PREFIX),
        };
        (base, scopes, states)
    }
}

/// Everything a markup draws in its own face — what `FontSet::prepare` has to
/// be told about before painting, since an embedded subset can only hold the
/// glyphs it was given. Only text boxes and callouts are drawn in the markup's
/// family; labels, stamps and counts are Helvetica, as on screen.
pub fn drawn_text(m: &Markup) -> String {
    let mut s = m.text.clone().unwrap_or_default();
    for l in m.layout_lines.iter().flatten() {
        s.push_str(l);
    }
    s
}

/// Whether a markup's measurement label draws in its own `font_family` / `bold` / `italic`
/// (and therefore needs its face prepared by `pdf::prepared_fonts`).
pub(crate) fn uses_label_font(m: &Markup) -> bool {
    m.kind != "measure-count"
        && (m.kind.starts_with("measure-") || m.kind == "dimension" || m.kind == "dynamic-fill")
}

/// Text whose glyphs must be subsetted for a measurement label font.
pub(crate) fn label_font_text(m: &Markup) -> String {
    if let Some(lbl) = &m.layout_label {
        if !lbl.is_empty() {
            return lbl.clone();
        }
    }
    if m.kind == "dimension" {
        if let Some(txt) = m.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return txt.to_string();
        }
    }
    "0123456789.,'\"-/° ()mftincmyardpt²³R#".into()
}

/// Whether a markup shows `label` beside it, as MarkupSvg does: the measures,
/// a dimension and a dynamic fill. Not a count — its number is in its disc, and
/// the screen puts nothing over it; the file used to add a "#N" there too.
fn draws_label(m: &Markup, label: &str) -> bool {
    !label.is_empty() && uses_label_font(m)
}

/// The size a measurement label is lettered at — matches `measurementLabelFontSize`.
fn label_size(m: &Markup) -> f64 {
    let raw = if m.font_size.is_finite() && m.font_size > 0.0 { m.font_size } else { 12.0 };
    raw.max(3.0)
}

/// White halo stroke width under a measurement label — matches `measurementLabelHalo`.
fn label_halo(size: f64) -> f64 {
    (size * 0.25).clamp(1.2, 3.0)
}

/// `pathMidpoint` in MarkupSvg: the point half-way along a polyline, and the
/// direction of the segment it falls on.
fn path_midpoint(pts: &[Pt]) -> (Pt, f64) {
    if pts.len() < 2 {
        return (pts.first().cloned().unwrap_or_default(), 0.0);
    }
    let segs: Vec<f64> = pts.windows(2).map(|w| (w[1].x - w[0].x).hypot(w[1].y - w[0].y)).collect();
    let mut half = segs.iter().sum::<f64>() / 2.0;
    for (i, &len) in segs.iter().enumerate() {
        if half <= len || i == segs.len() - 1 {
            let (a, b) = (&pts[i], &pts[i + 1]);
            let t = if len > 0.001 { half / len } else { 0.0 };
            return (Pt { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, (b.y - a.y).atan2(b.x - a.x));
        }
        half -= len;
    }
    (pts[0].clone(), 0.0)
}

/// Where the screen sets a measurement label: the view-space point its
/// baseline is centred on, and its turn in degrees, as SVG's `rotate()` takes
/// them. A length's sits along its line just clear of it, never upside down
/// (`OnLineLabel`); a dimension's over its middle; the rest centred over the
/// points, above the highest (`labelEl`). The file used to start every one 20pt
/// left of the middle of its box, 9pt above it, and upright in user space —
/// sideways on a turned sheet.
fn label_place(m: &Markup) -> Option<(Pt, f64)> {
    if let Some(lp) = &m.label_pos {
        return Some((lp.clone(), 0.0));
    }
    let pts = &m.points;
    pts.first()?;
    match m.kind.as_str() {
        "measure-length" | "measure-polylength" => {
            let (mid, angle) = path_midpoint(pts);
            let mut deg = angle.to_degrees();
            if !(-90.0..=90.0).contains(&deg) {
                deg += 180.0;
            }
            let off = (label_size(m) * 0.45 + m.line_width.max(0.25)).max(4.0);
            let r = deg.to_radians();
            Some((Pt { x: mid.x + r.sin() * off, y: mid.y - r.cos() * off }, deg))
        }
        "dimension" => {
            let (a, b) = (pts.first()?, pts.get(1)?);
            let (mut da, mut db) = (a.clone(), b.clone());
            if let Some(off_pt) = pts.get(2) {
                let dx = b.x - a.x;
                let dy = b.y - a.y;
                let len = dx.hypot(dy);
                if len > 0.5 {
                    let (nx, ny) = (-dy / len, dx / len);
                    let signed = (off_pt.x - a.x) * nx + (off_pt.y - a.y) * ny;
                    if signed.abs() > 2.0 {
                        da = Pt { x: a.x + nx * signed, y: a.y + ny * signed };
                        db = Pt { x: b.x + nx * signed, y: b.y + ny * signed };
                    }
                }
            }
            let (mid, angle) = path_midpoint(&[da, db]);
            let mut deg = angle.to_degrees();
            if !(-90.0..=90.0).contains(&deg) {
                deg += 180.0;
            }
            let off = (label_size(m) * 0.45 + m.line_width.max(0.25)).max(4.0);
            let r = deg.to_radians();
            Some((Pt { x: mid.x + r.sin() * off, y: mid.y - r.cos() * off }, deg))
        }
        _ => {
            let x = pts.iter().map(|p| p.x).sum::<f64>() / pts.len() as f64;
            let top = pts.iter().map(|p| p.y).fold(f64::INFINITY, f64::min);
            Some((Pt { x, y: top - 4.0 }, 0.0))
        }
    }
}

/// A label's corners, halo and all, in view space — for the annotation's bounds.
fn label_corners(m: &Markup, label: &str, fonts: &FontSet) -> Vec<Pt> {
    let Some((at, deg)) = label_place(m) else { return Vec::new() };
    let size = label_size(m);
    let halo = label_halo(size);
    let half = fonts.face(m).width(label, size) / 2.0 + halo / 2.0;
    // FontBBox runs roughly from 0.225 below the baseline to 0.931 above
    let (top, bottom) = (-0.931 * size - halo / 2.0, 0.225 * size + halo / 2.0);
    [(-half, top), (half, top), (-half, bottom), (half, bottom)]
        .iter()
        .map(|&(dx, dy)| rotate_view(&Pt { x: at.x + dx, y: at.y + dy }, &at, deg))
        .collect()
}

/// The measurement label, where and as the screen draws it (`label_place`),
/// in the markup's own font family, weight, slant, and size on a white halo.
fn paint_label(m: &Markup, p: &mut Painter, geom: &Geom, fonts: &FontSet, label: &str) {
    if !draws_label(m, label) {
        return;
    }
    let Some((at, deg)) = label_place(m) else { return };
    let face = fonts.face(m);
    let size = label_size(m);
    let halo = label_halo(size);
    // the view frame is y-up, so a turn clockwise on screen is anticlockwise in it
    let (sin, cos) = (-deg).to_radians().sin_cos();
    let (x, y) = up(&at);
    let tm = format!(
        "{} {} {} {} {} {} Tm",
        Painter::num(cos),
        Painter::num(sin),
        Painter::num(-sin),
        Painter::num(cos),
        Painter::num(x),
        Painter::num(y)
    );
    p.save_state();
    p.op(&geom.view_cm);
    p.halo_text(&face, size, &tm, -face.width(label, size) / 2.0, label, &m.color, halo);
    p.restore_state();
}

/// Public paint helper used by the flatten path: paints a markup (and optional
/// measurement label) into a content stream in page user space. `sc` names the
/// scoped alpha states, already claimed in the stream's resources by the caller.
pub fn paint_public(m: &Markup, painter: &mut Painter, rotation: i64, b: PageBox, label: &str, fonts: &FontSet, sc: &Scopes) {
    let geom = geometry(m, rotation, b, fonts, label);
    // The markup's own turn, scoped: an unbalanced `cm` would carry into every
    // markup painted after it on the same page.
    let cm = rotation_cm(m, rotation, b);
    if let Some(cm) = &cm {
        painter.save_state();
        painter.op(cm);
    }
    paint_markup(m, painter, &geom, fonts, sc, rotation, b, None);
    paint_label(m, painter, &geom, fonts, label);
    if cm.is_some() {
        painter.restore_state();
    }
}

/// A line style's pattern as it shows on the page, in multiples of the dash
/// unit `max(width, 1)`; `DOT` is a round dot the line's own width across.
/// **The same table as `core/lineStyles.ts` `LINE_STYLES`** — keep them in step.
const DOT: f64 = 0.0;
fn line_style_pattern(style: &str) -> &'static [f64] {
    match style {
        "dashed" => &[4.0, 2.5],
        "shortdash" => &[2.0, 2.0],
        "longdash" => &[9.0, 3.0],
        "dotted" => &[DOT, 2.5],
        "dashdot" => &[6.0, 2.5, DOT, 2.5],
        "dashdotdot" => &[6.0, 2.5, DOT, 2.5, DOT, 2.5],
        "center" => &[12.0, 2.5, 3.0, 2.5],
        "phantom" => &[12.0, 2.5, 3.0, 2.5, 3.0, 2.5],
        _ => &[],
    }
}

/// The dash array for `style` at width `w` (`lineStyles.ts` `dashPattern`).
/// With round caps each dash is shortened and each gap widened by the width
/// the caps add — written as-is, a one-width gap closes and Dash-dot drew
/// solid. `None` is solid.
pub(crate) fn dash_pattern(style: &str, w: f64, round_cap: bool) -> Option<Vec<f64>> {
    let pat = line_style_pattern(style);
    if pat.is_empty() {
        return None;
    }
    let u = w.max(1.0);
    Some(
        pat.iter()
            .enumerate()
            .map(|(i, &v)| {
                let is_dash = i % 2 == 0;
                let len = if is_dash && v == DOT { w } else { v * u };
                if !round_cap {
                    len
                } else if is_dash {
                    (len - w).max(0.001)
                } else {
                    len + w
                }
            })
            .collect(),
    )
}

/// The `/BS` border style: the outline's width and dash, so a viewer that
/// regenerates the appearance — AEC PDF does, the moment a markup is edited
/// there — draws the line we drew. Width 0 is no border.
fn border_style(style: &str, width: f64) -> Dictionary {
    let w = width.max(0.0);
    let mut bs = dictionary! { "Type" => "Border", "W" => Object::Real(w as f32) };
    // a viewer redrawing from `/BS` strokes with butt caps: the visible lengths
    let dash = dash_pattern(style, w, false);
    match dash {
        Some(d) if w > 0.0 => {
            bs.set("S", "D");
            bs.set("D", Object::Array(d.into_iter().map(|v| Object::Real(v as f32)).collect()));
        }
        _ => bs.set("S", "S"),
    }
    bs
}

/// A font family as CSS names it in `/DS` and `/RC`: quoted unless it is a
/// single plain word — `'Noto Serif'`, as AEC PDF writes `'Arial Narrow'`. Read
/// unquoted, `font: Noto Serif 12pt` is the family "Noto".
fn css_family(name: &str) -> String {
    let n: String = name.chars().filter(|c| !matches!(c, '\'' | '"' | '\\')).collect();
    let n = n.trim();
    let plain = !n.is_empty()
        && !n.starts_with(|c: char| c.is_ascii_digit() || c == '-')
        && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if plain {
        n.to_string()
    } else {
        format!("'{n}'")
    }
}

fn css_hex(hex: &str) -> String {
    let (r, g, b) = hex_rgb(hex);
    format!("#{:02X}{:02X}{:02X}", (r * 255.0).round() as u8, (g * 255.0).round() as u8, (b * 255.0).round() as u8)
}

fn rgb_array(hex: &str) -> Object {
    let (r, g, b) = hex_rgb(hex);
    Object::Array(vec![Object::Real(r as f32), Object::Real(g as f32), Object::Real(b as f32)])
}

/// `/RC`: a text box's text as rich text (ISO 32000 12.7.3.4), which is what
/// external PDF viewers and AEC PDF read a free-text annotation's content and styling from.
/// Without it they fall back to `/Contents` drawn in the `/DA` — which said
/// black — so red text came out black the moment the markup was touched.
fn rich_text(m: &Markup) -> String {
    let esc = |s: &str| {
        let mut out = String::with_capacity(s.len());
        for c in s.chars() {
            match c {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\t' | '\r' => out.push(c),
                // XML allows no other control character, and one — a soft line
                // break pasted from PowerPoint or Word is U+000B — makes the whole
                // of /RC unreadable, so the text came back empty in external PDF viewers
                c if (c as u32) < 0x20 || c == '\u{FFFE}' || c == '\u{FFFF}' => out.push(' '),
                c => out.push(c),
            }
        }
        out
    };
    let style = format!(
        "font-size:{}pt;text-align:{};color:{};font-weight:{};font-style:{};font-family:{};font-stretch:normal{}",
        Painter::num(m.font_size),
        text_align_of(m),
        css_hex(text_color_of(m)),
        if m.bold { "bold" } else { "normal" },
        if m.italic { "italic" } else { "normal" },
        esc(&css_family(&m.font_family)),
        text_decoration(m).map(|d| format!(";text-decoration:{d}")).unwrap_or_default(),
    );
    let mut s = format!(
        "<?xml version=\"1.0\"?><body xmlns=\"http://www.w3.org/1999/xhtml\" xmlns:xfa=\"http://www.xfa.org/schema/xfa-data/1.0/\" xfa:spec=\"2.0.2\" style=\"{style}\">"
    );
    // a list's markers as text, for a viewer that redraws from the rich text
    let markers = paragraph_markers(m);
    let b = box_style(m, "");
    for (i, segs) in paragraph_segs(m).iter().enumerate() {
        let marker = markers.get(i).cloned().flatten().map(|mk| format!("{mk} ")).unwrap_or_default();
        // a stretch styled apart from the box is a span saying how
        let body: String = segs
            .iter()
            .map(|seg| {
                if same_style(seg, &b) {
                    return esc(&seg.text);
                }
                let mut st = format!(
                    "font-weight:{};font-style:{}",
                    if seg.bold { "bold" } else { "normal" },
                    if seg.italic { "italic" } else { "normal" }
                );
                let deco: Vec<&str> = [(seg.underline, "underline"), (seg.strikethrough, "line-through")].iter().filter(|(on, _)| *on).map(|(_, n)| *n).collect();
                st.push_str(&format!(";text-decoration:{}", if deco.is_empty() { "none".to_string() } else { deco.join(" ") }));
                format!("<span style=\"{st}\">{}</span>", esc(&seg.text))
            })
            .collect();
        s.push_str(&format!("<p dir=\"ltr\">{marker}{body}</p>"));
    }
    s.push_str("</body>");
    s
}

/// What AEC PDF calls each tool, for `/Subj` when the user gave no subject —
/// it is the name its Markups List groups and filters by.
fn default_subject(kind: &str) -> String {
    match kind {
        "rectangle" => "Rectangle",
        "ellipse" => "Ellipse",
        "polygon" => "Polygon",
        "polyline" => "Polyline",
        "line" => "Line",
        "arc" => "Arc",
        "cloud" | "cloudplus" => "Cloud",
        "textbox" => "Text Box",
        "callout" => "Callout",
        "note" => "Note",
        "flag" => "Flag",
        "stamp" => "Stamp",
        "image" => "Image",
        "snapshot" => "Snapshot",
        "pen" => "Pen",
        "highlighter" => "Highlighter",
        "highlight" => "Highlight",
        "underline" => "Underline",
        "strikeout" => "Strikeout",
        "squiggly" => "Squiggly",
        "leader" => "Arrow",
        "dimension" => "Dimension",
        "measure-length" => "Length",
        "measure-polylength" => "Polylength",
        "measure-area" => "Area",
        "measure-perimeter" => "Perimeter",
        "measure-volume" => "Volume",
        "measure-count" => "Count",
        "measure-angle" => "Angle",
        "measure-radius" => "Radius",
        "dynamic-fill" => "Dynamic Fill",
        other => other,
    }
    .to_string()
}

/// A view-space point where it lands in PDF space, the markup's own turn included.
fn landed(m: &Markup, p: &Pt, rotation: i64, b: PageBox) -> (f64, f64) {
    let p = if m.rotation.abs() < 1e-9 { p.clone() } else { rotate_view(p, &rotation_center(m), m.rotation) };
    to_pdf(&p, rotation, b)
}

/// Build annotation dictionary + appearance stream for one markup.
pub fn build_annotation(
    doc: &mut Document,
    m: &Markup,
    rotation: i64,
    page_box: PageBox,
    fonts: &FontSet,
    measurement_label: &str,
) -> Result<Object, String> {
    let geom = geometry(m, rotation, page_box, fonts, measurement_label);
    if geom.pdf_pts.is_empty() {
        return Err("no points".into());
    }

    // paint body
    //
    // Several alphas, not one, and all of them in the stream: the base state
    // gives the outline its own, and the scoped states give a fill, a hatch, a
    // text box's lettering and its backing theirs (`mark_alphas`). `/CA` below
    // repeats the most opaque for viewers that redraw from the dictionary.
    let ca = annot_alpha(m);
    let (base_gs, scopes, states) = alpha_states(m).named(ap_gs_name);
    let note = if m.kind == "note" { note_frame(m, rotation, page_box) } else { None };
    let hatch_pat_id = build_hatch_pattern(doc, m);
    let hatch_pat_name = hatch_pat_id.map(|_| "BBP");
    let mut painter = Painter::new();
    match (&note, m.points.first()) {
        (Some(f), Some(a)) => {
            painter.save_state();
            painter.stroke_color(&m.color);
            painter.op("1 J 1 j");
            paint_note(m, &mut painter, &scopes, |dx, dy| f.local(&note_point(m, a, dx, dy)));
            painter.restore_state();
        }
        _ => {
            paint_markup(m, &mut painter, &geom, fonts, &scopes, rotation, page_box, hatch_pat_name);
            paint_label(m, &mut painter, &geom, fonts, measurement_label);
        }
    }
    // a note's frame already has its turn in it
    let (rect, bbox) = match &note {
        Some(f) => (f.rect, [0.0, 0.0, f.w, f.h]),
        None => (geom.rect, geom.rect),
    };

    let mut resources_wrapped = dictionary! {
        "ProcSet" => vec!["PDF".into(), "Text".into(), "ImageB".into(), "ImageC".into(), "ImageI".into()],
    };
    // Placed pictures & vector PDF stamps. Snapshots and imported AEC PDF stamps
    // carry a standalone PDF, so page 1 is imported as a Form XObject — rasterising
    // it here would throw away crisp vectors and fonts. Raster images/stamps go
    // through `add_image_xobject`.
    let is_pdf_artwork = m.kind == "snapshot"
        || m.image_data.as_deref().map_or(false, |u| u.starts_with("data:application/pdf"));
    if m.kind == "snapshot" || m.kind == "image" || (m.kind == "stamp" && m.image_data.is_some()) {
        let imported = match (&m.image_data, is_pdf_artwork) {
            (Some(url), true) => crate::pdf::import_snapshot_form(doc, url)?.map(|id| ("Sn1", id)),
            (Some(url), false) => add_image_xobject(doc, url)?.map(|(id, _)| ("Im1", id)),
            (None, _) => None,
        };
        if let (Some((name, xid)), Some(pt)) = (imported, m.points.first()) {
            resources_wrapped.set("XObject", Object::Dictionary(dictionary! { name => Object::Reference(xid) }));
            let mut ip = Painter::new();
            ip.save_state();
            let (dw, dh) = if m.kind == "stamp" { (110.0, 34.0) } else { (100.0, 80.0) };
            ip.op(&place_unit_box(pt, m.width.unwrap_or(dw), m.height.unwrap_or(dh), rotation, page_box));
            ip.op(&format!("/{name} Do"));
            ip.restore_state();
            let mut combined = ip.finish();
            combined.extend_from_slice(&painter.finish());
            painter = Painter::new();
            painter.ops = combined;
        }
    }

    // The two things the appearance stream has to carry that the annotation
    // dictionary cannot say for it: the alphas (readers draw an appearance
    // as it stands, `/CA` or not) and the markup's own rotation. One `q`/`Q`
    // around the lot — an unscoped `gs` or `cm` leaks into whatever is drawn
    // after it.
    let rot_cm = if note.is_some() { None } else { rotation_cm(m, rotation, page_box) };
    let mut body = painter.finish();
    if base_gs.is_some() || rot_cm.is_some() {
        let mut pre = Painter::new();
        pre.save_state();
        if let Some(name) = &base_gs {
            pre.gs(name);
        }
        if let Some(cm) = &rot_cm {
            pre.op(cm);
        }
        let mut ops = pre.finish();
        ops.append(&mut body);
        ops.extend_from_slice(b"Q\n");
        body = ops;
    }
    if body.windows(3).any(|w| w == b" Tf") {
        resources_wrapped.set("Font", Object::Dictionary(fonts.resource_dict()));
    }
    if let Some(pid) = hatch_pat_id {
        resources_wrapped.set("Pattern", Object::Dictionary(dictionary! { "BBP" => Object::Reference(pid) }));
    }
    let mut gstates = Dictionary::new();
    for (name, d) in states {
        // When the hatch is painted via a Pattern fill, FxGsAPFill is unused; omit it
        // cleanly so /ExtGState only lists states referenced by the stream.
        if hatch_pat_id.is_some() && name == "FxGsAPFill" {
            continue;
        }
        gstates.set(name, Object::Dictionary(d));
    }
    if !gstates.is_empty() {
        resources_wrapped.set("ExtGState", Object::Dictionary(gstates));
    }

    // Standard ISO 32000-1 12.5.5 Form XObject: FormType 1 + Matrix translating
    // BBox's lower-left to the origin (note_frame is already [0, 0, w, h]).
    // This ensures external PDF viewers, AEC PDF, PDFKit and PDFium map /AP cleanly to
    // /Rect without discarding or regenerating custom appearances such as hatches.
    let ap_matrix = match &note {
        Some(_) => vec![1.into(), 0.into(), 0.into(), 1.into(), 0.into(), 0.into()],
        None => vec![
            1.into(),
            0.into(),
            0.into(),
            1.into(),
            Object::Real((-bbox[0]) as f32),
            Object::Real((-bbox[1]) as f32),
        ],
    };
    let mut ap_dict = dictionary! {
        "Type" => "XObject",
        "Subtype" => "Form",
        "FormType" => 1,
        "BBox" => vec![bbox[0].into(), bbox[1].into(), bbox[2].into(), bbox[3].into()],
        "Matrix" => ap_matrix,
        "Resources" => Object::Dictionary(resources_wrapped),
    };
    let ap_bytes = if body.len() >= 128 {
        use std::io::Write as _;
        let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        match enc.write_all(&body).and_then(|_| enc.finish()) {
            Ok(z) if z.len() + 24 < body.len() => {
                ap_dict.set("Filter", "FlateDecode");
                z
            }
            _ => body,
        }
    } else {
        body
    };
    let ap_stream = Stream::new(ap_dict, ap_bytes);
    let ap_id = doc.add_object(Object::Stream(ap_stream));

    let subtype = annot_subtype(m);
    // A line break is a CR in a text annotation's /Contents, as external PDF viewers writes
    // it; a measurement with no comment of its own carries its value there,
    // which is where AEC PDF Markups List looks for it.
    let mut contents = m.text.clone().unwrap_or_default().replace("\r\n", "\n").replace('\n', "\r");
    if contents.is_empty() && !measurement_label.is_empty() {
        contents = measurement_label.to_string();
    }
    let subject = if m.subject.is_empty() { default_subject(&m.kind) } else { m.subject.clone() };

    let mut annot = dictionary! {
        "Type" => "Annot",
        "Subtype" => subtype,
        "Rect" => vec![rect[0].into(), rect[1].into(), rect[2].into(), rect[3].into()],
        // print; a note is NoZoom and NoRotate as well, as external PDF viewers and MuPDF
        // make theirs — PDFium only keeps it upright when told so
        "F" => if note.is_some() { 28 } else { 4 },
        // the most opaque of what the markup draws, for a viewer that redraws
        // it; the stream carries every alpha itself (`annot_alpha`)
        "CA" => Object::Real(ca as f32),
        "C" => rgb_array(&m.color),
        "T" => pdf_text(&m.author),
        "Subj" => pdf_text(&subject),
        "Contents" => pdf_text(&contents),
        "NM" => pdf_text(&m.id),
        "M" => pdf_text(&pdf_date(m.modified_at)),
        "CreationDate" => pdf_text(&pdf_date(m.created_at)),
        "AP" => dictionary! { "N" => Object::Reference(ap_id) },
        // Marks this as ours, so the next save replaces it instead of adding a
        // second copy beside it — see `pdf::drop_our_annots`. Private keys are
        // ignored by every other reader.
        "FxMarkup" => true,
    };
    // The outline's width and dash, for anything with one. A viewer that
    // regenerates the appearance from the dictionary draws a 1pt solid border
    // when there is none.
    if !matches!(m.kind.as_str(), "image" | "snapshot" | "note" | "flag" | "highlight" | "underline" | "strikeout" | "squiggly")
        && !(m.kind == "stamp" && m.image_data.is_some())
    {
        let w = if is_text_box(m) && !boxed(m) { 0.0 } else { m.line_width };
        // A stamp's frame and a count's disc are solid whatever the line style
        // says, on screen and in the appearance (`paint_box_markup`); told it
        // was dashed, a viewer that redraws it dashed it. A text box's and a
        // callout's border take the style.
        let style = if matches!(m.kind.as_str(), "stamp" | "measure-count") { "solid" } else { m.line_style.as_str() };
        annot.set("BS", Object::Dictionary(border_style(style, w)));
    }

    // subtype-specific entries
    let pts_flat: Vec<Object> = geom.rot_pts.iter().flat_map(|(x, y)| [Object::Real(*x as f32), Object::Real(*y as f32)]).collect();
    match m.kind.as_str() {
        "line" | "dimension" => {
            if geom.rot_pts.len() >= 2 {
                // ISO 32000 Table 175 mandates /L has exactly 4 numbers [x1 y1 x2 y2].
                // For a 3-point witness-line dimension, express the offset via /LL, /LLE, /LLO
                // and /IT /LineDimension so strict viewers (Apple Preview/PDFKit, external PDF viewers, external AEC)
                // accept and render the annotation instead of dropping it.
                let l_arr = vec![
                    Object::Real(geom.rot_pts[0].0 as f32),
                    Object::Real(geom.rot_pts[0].1 as f32),
                    Object::Real(geom.rot_pts[1].0 as f32),
                    Object::Real(geom.rot_pts[1].1 as f32),
                ];
                annot.set("L", Object::Array(l_arr));
                if m.kind == "dimension" {
                    annot.set("IT", "LineDimension");
                    if geom.rot_pts.len() >= 3 {
                        let (p0, p1, p2) = (geom.rot_pts[0], geom.rot_pts[1], geom.rot_pts[2]);
                        let dx = p1.0 - p0.0;
                        let dy = p1.1 - p0.1;
                        let len = dx.hypot(dy).max(1e-6);
                        let (nx, ny) = (-dy / len, dx / len);
                        let ll = (p2.0 - p0.0) * nx + (p2.1 - p0.1) * ny;
                        annot.set("LL", Object::Real(ll as f32));
                        annot.set("LLE", Object::Real(4.0));
                        annot.set("LLO", Object::Real(2.0));
                    }
                }
                let start_style = if m.kind == "dimension" && m.line_start.is_none() && !m.arrow_start {
                    "arrow".to_string()
                } else {
                    line_ending(m, true)
                };
                let end_style = if m.kind == "dimension" && m.line_end.is_none() && !m.arrow_end {
                    "arrow".to_string()
                } else {
                    line_ending(m, false)
                };
                annot.set(
                    "LE",
                    Object::Array(vec![
                        Object::Name(le_name(&start_style).to_vec()),
                        Object::Name(le_name(&end_style).to_vec()),
                    ]),
                );
                // /IC is what makes a Circle/Square/Diamond ending solid in other viewers
                if ending_is_filled(&start_style) || ending_is_filled(&end_style) {
                    annot.set("IC", rgb_array(m.ending_fill.as_deref().unwrap_or(&m.color)));
                }
            }
        }
        "pen" | "highlighter" => {
            // /InkList is an array *of* strokes, each a flat x y x y … list
            // (ISO 32000 12.5.6.13). One markup is one stroke, so it is a single
            // inner array — not the flat list /Vertices takes.
            annot.set("InkList", Object::Array(vec![Object::Array(pts_flat)]));
        }
        "polyline" | "measure-length" | "measure-polylength" | "leader" => {
            annot.set("Subtype", "PolyLine");
            annot.set("Vertices", Object::Array(pts_flat));
            let start_style = line_ending(m, true);
            let end_style = if m.kind == "leader" && m.line_end.is_none() && !m.arrow_end {
                "arrow".to_string()
            } else {
                line_ending(m, false)
            };
            annot.set(
                "LE",
                Object::Array(vec![
                    Object::Name(le_name(&start_style).to_vec()),
                    Object::Name(le_name(&end_style).to_vec()),
                ]),
            );
            if ending_is_filled(&start_style) || ending_is_filled(&end_style) {
                annot.set("IC", rgb_array(m.ending_fill.as_deref().unwrap_or(&m.color)));
            }
        }
        "polygon" | "measure-area" | "measure-perimeter" | "measure-volume" | "dynamic-fill" => {
            annot.set("Vertices", Object::Array(pts_flat));
            if has_fill(m) {
                annot.set("IC", rgb_array(m.fill_color.as_deref().unwrap_or_default()));
            }
            if has_fill(m) || m.hatch.is_some() {
                let fa = fill_alpha(m);
                if fa < 0.999 || (fa - ca).abs() > 1e-4 {
                    annot.set("FillOpacity", Object::Real(fa as f32));
                }
            }
        }
        "cloud" | "cloudplus" => {
            annot.set("Vertices", Object::Array(pts_flat));
            annot.set("BE", Object::Dictionary(dictionary! { "S" => "C", "I" => 2 }));
            if has_fill(m) {
                annot.set("IC", rgb_array(m.fill_color.as_deref().unwrap_or_default()));
            }
            if has_fill(m) || m.hatch.is_some() {
                let fa = fill_alpha(m);
                if fa < 0.999 || (fa - ca).abs() > 1e-4 {
                    annot.set("FillOpacity", Object::Real(fa as f32));
                }
            }
            if m.kind == "cloud" && !geom.rot_pts.is_empty() {
                let vx0 = geom.rot_pts.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
                let vy0 = geom.rot_pts.iter().map(|p| p.1).fold(f64::INFINITY, f64::min);
                let vx1 = geom.rot_pts.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max);
                let vy1 = geom.rot_pts.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);
                let rd = [
                    (vx0 - rect[0]).max(0.0),
                    (vy0 - rect[1]).max(0.0),
                    (rect[2] - vx1).max(0.0),
                    (rect[3] - vy1).max(0.0),
                ];
                if rd.iter().any(|&v| v > 1e-4) {
                    annot.set("RD", Object::Array(rd.iter().map(|v| Object::Real(*v as f32)).collect()));
                }
            }
        }
        "rectangle" | "highlight" => {
            if m.kind == "highlight" {
                annot.set("Subtype", "Highlight");
                annot.set("QuadPoints", Object::Array(quad_for_rect(&geom.rot_pts)));
            } else {
                if has_fill(m) {
                    annot.set("IC", rgb_array(m.fill_color.as_deref().unwrap_or_default()));
                }
                if has_fill(m) || m.hatch.is_some() {
                    let fa = fill_alpha(m);
                    if fa < 0.999 || (fa - ca).abs() > 1e-4 {
                        annot.set("FillOpacity", Object::Real(fa as f32));
                    }
                }
                // ISO 32000-1 Table 177 /RD: exact inset from /Rect to the inner
                // /Square boundaries so AEC PDF & external PDF viewers preserve Sketch-to-Scale
                // dimensions to sub-millimetre precision.
                if m.points.len() >= 2 {
                    let (a, b2) = (&m.points[0], &m.points[1]);
                    let corners = [
                        landed(m, a, rotation, page_box),
                        landed(m, b2, rotation, page_box),
                        landed(m, &Pt { x: a.x, y: b2.y }, rotation, page_box),
                        landed(m, &Pt { x: b2.x, y: a.y }, rotation, page_box),
                    ];
                    let ix0 = corners.iter().map(|c| c.0).fold(f64::INFINITY, f64::min);
                    let iy0 = corners.iter().map(|c| c.1).fold(f64::INFINITY, f64::min);
                    let ix1 = corners.iter().map(|c| c.0).fold(f64::NEG_INFINITY, f64::max);
                    let iy1 = corners.iter().map(|c| c.1).fold(f64::NEG_INFINITY, f64::max);
                    let rd = [
                        (ix0 - rect[0]).max(0.0),
                        (iy0 - rect[1]).max(0.0),
                        (rect[2] - ix1).max(0.0),
                        (rect[3] - iy1).max(0.0),
                    ];
                    if rd.iter().any(|&v| v > 1e-4) {
                        annot.set("RD", Object::Array(rd.iter().map(|v| Object::Real(*v as f32)).collect()));
                    }
                }
            }
        }
        "ellipse" | "measure-radius" => {
            annot.set("Subtype", "Circle");
            if has_fill(m) {
                annot.set("IC", rgb_array(m.fill_color.as_deref().unwrap_or_default()));
            }
            if has_fill(m) || m.hatch.is_some() {
                let fa = fill_alpha(m);
                if fa < 0.999 || (fa - ca).abs() > 1e-4 {
                    annot.set("FillOpacity", Object::Real(fa as f32));
                }
            }
            // ISO 32000-1 Table 177 /RD: exact inset from /Rect to the inner /Circle
            // (essential both for Sketch-to-Scale circles and measure-radius labels).
            if m.points.len() >= 2 {
                let (a, b2) = (&m.points[0], &m.points[1]);
                let corners = [
                    landed(m, a, rotation, page_box),
                    landed(m, b2, rotation, page_box),
                    landed(m, &Pt { x: a.x, y: b2.y }, rotation, page_box),
                    landed(m, &Pt { x: b2.x, y: a.y }, rotation, page_box),
                ];
                let ix0 = corners.iter().map(|c| c.0).fold(f64::INFINITY, f64::min);
                let iy0 = corners.iter().map(|c| c.1).fold(f64::INFINITY, f64::min);
                let ix1 = corners.iter().map(|c| c.0).fold(f64::NEG_INFINITY, f64::max);
                let iy1 = corners.iter().map(|c| c.1).fold(f64::NEG_INFINITY, f64::max);
                let rd = [
                    (ix0 - rect[0]).max(0.0),
                    (iy0 - rect[1]).max(0.0),
                    (rect[2] - ix1).max(0.0),
                    (rect[3] - iy1).max(0.0),
                ];
                if rd.iter().any(|&v| v > 1e-4) {
                    annot.set("RD", Object::Array(rd.iter().map(|v| Object::Real(*v as f32)).collect()));
                }
            }
        }
        "underline" | "strikeout" | "squiggly" => {
            let st = match m.kind.as_str() {
                "underline" => "Underline",
                "strikeout" => "StrikeOut",
                _ => "Squiggly",
            };
            annot.set("Subtype", st);
            annot.set("QuadPoints", Object::Array(quad_for_line(&geom.rot_pts)));
        }
        "textbox" | "callout" => {
            // What a free-text annotation is made of, for a viewer that reads
            // it rather than only showing our appearance — AEC PDF own text
            // boxes and callouts read the same way: the border's colour and the
            // size (`/DA`), the text's font, colour and styling (`/DS`, `/RC`),
            // its alignment (`/Q`), and the box's background as `/C`. `/DA` used
            // to say black whatever the colour, and there was no `/RC` at all.
            let (r, g, b) = hex_rgb(&m.color);
            annot.set(
                "DA",
                pdf_text(&format!(
                    "{} {} {} rg /Helv {} Tf",
                    Painter::num(r),
                    Painter::num(g),
                    Painter::num(b),
                    Painter::num(m.font_size)
                )),
            );
            let mut ds = format!(
                "font: {} {}pt; text-align:{}; color:{}",
                css_family(&m.font_family),
                Painter::num(m.font_size),
                text_align_of(m),
                css_hex(text_color_of(m))
            );
            if let Some(d) = text_decoration(m) {
                ds.push_str(&format!("; text-decoration:{d}"));
            }
            if m.bold {
                ds.push_str("; font-weight:bold");
            }
            if m.italic {
                ds.push_str("; font-style:italic");
            }
            annot.set("DS", pdf_text(&ds));
            annot.set("RC", pdf_text(&rich_text(m)));
            // quadding has no "justify"; a viewer that redraws sets it left
            annot.set("Q", match text_align_of(m) { "center" => 1, "right" => 2, _ => 0 });
            // A free text's `/C` is its background, not its colour (FreeText
            // has no `/IC`): `[]` for none, as AEC PDF writes it. It was the
            // text colour, so a red callout came back from an edit in AEC PDF
            // as a solid red box, and a filled one lost its fill.
            let background = if has_fill(m) {
                rgb_array(m.fill_color.as_deref().unwrap_or_default())
            } else {
                Object::Array(vec![])
            };
            annot.set("C", background);
            if let Some(l) = &geom.layout {
                // How far the box sits inside `/Rect` (`/RD`) — a text box's as
                // much as a callout's, or a viewer that redraws it takes the
                // whole padded `/Rect` for the box.
                let corners = [
                    landed(m, &l.tl, rotation, page_box),
                    landed(m, &Pt { x: l.tl.x + l.w, y: l.tl.y }, rotation, page_box),
                    landed(m, &Pt { x: l.tl.x, y: l.tl.y + l.h }, rotation, page_box),
                    landed(m, &Pt { x: l.tl.x + l.w, y: l.tl.y + l.h }, rotation, page_box),
                ];
                let bx0 = corners.iter().map(|c| c.0).fold(f64::INFINITY, f64::min);
                let by0 = corners.iter().map(|c| c.1).fold(f64::INFINITY, f64::min);
                let bx1 = corners.iter().map(|c| c.0).fold(f64::NEG_INFINITY, f64::max);
                let by1 = corners.iter().map(|c| c.1).fold(f64::NEG_INFINITY, f64::max);
                let rd = [bx0 - geom.rect[0], by0 - geom.rect[1], geom.rect[2] - bx1, geom.rect[3] - by1];
                annot.set("RD", Object::Array(rd.iter().map(|v| Object::Real(v.max(0.0) as f32)).collect()));
                // A callout's leader, when one is drawn: tip, knee, and where it
                // meets the box (`/CL`), and the tip's ending (`/LE`). With its
                // width at 0 there is none, and a viewer told it is a callout
                // draws one back.
                let leader = m.kind == "callout" && m.leader_width.unwrap_or(m.line_width) > 0.0;
                match l.leaders.first().filter(|_| leader) {
                    Some(leg) => {
                        annot.set("IT", "FreeTextCallout");
                        let tip = landed(m, &leg[0], rotation, page_box);
                        let knee = landed(m, &leg[1.min(leg.len() - 1)], rotation, page_box);
                        let end = landed(m, leg.last().unwrap(), rotation, page_box);
                        annot.set("CL", Object::Array([tip.0, tip.1, knee.0, knee.1, end.0, end.1].iter().map(|v| Object::Real(*v as f32)).collect()));
                        let tip_style = m.line_start.clone().unwrap_or_else(|| "arrow".into());
                        annot.set("LE", Object::Name(le_name(&tip_style).to_vec()));
                    }
                    // no box: what external PDF viewers and AEC PDF both call a typewriter
                    None if !boxed(m) => annot.set("IT", "FreeTextTypeWriter"),
                    None => {}
                }
            }
        }
        "note" => {
            annot.set("Name", "Comment");
        }
        "flag" => {
            annot.set("Name", "Flag");
        }
        "stamp" => {
            if let Some(raw_name) = m.stamp_name.as_deref().filter(|s| !s.is_empty()) {
                annot.set("Name", Object::Name(raw_name.as_bytes().to_vec()));
            } else {
                let name = stamp_name(&m.text.clone().unwrap_or_default());
                annot.set("Name", name);
            }
        }
        "measure-count" => {
            annot.set("Subtype", "FreeText");
            annot.set("DA", pdf_text(&format!("1 1 1 rg /Helv {} Tf", Painter::num(m.font_size))));
            // a free text's /C is its background: the disc's colour
            annot.set("C", rgb_array(m.fill_color.as_deref().filter(|c| !c.is_empty()).unwrap_or(&m.color)));
        }
        "image" => {
            annot.set("Subtype", "Stamp");
        }
        "hyperlink" => {
            annot.set("Subtype", "Link");
            annot.set("Border", vec![0.into(), 0.into(), 0.into()]);
            if let Some(hl) = &m.hyperlink {
                match hl.kind.as_str() {
                    "url" => {
                        if let Some(url) = &hl.url {
                            annot.set("A", Object::Dictionary(dictionary! { "S" => "URI", "URI" => pdf_text(url) }));
                        }
                    }
                    "file" => {
                        if let Some(p) = &hl.path {
                            annot.set("A", Object::Dictionary(dictionary! { "S" => "Launch", "F" => pdf_text(p) }));
                        }
                    }
                    "page" | "view" => {
                        if let Some(pg0) = hl.page.filter(|&p| p >= 0) {
                            let pages = doc.get_pages();
                            if let Some(&pid) = pages.get(&(pg0 as u32 + 1)) {
                                annot.set("Dest", vec![Object::Reference(pid), Object::Name(b"Fit".to_vec())]);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        "file-attachment" => {
            annot.set("Subtype", "FileAttachment");
            annot.set("Name", "Paperclip");
            if let Some(att) = &m.attachment {
                use base64::Engine;
                let raw = base64::engine::general_purpose::STANDARD.decode(&att.data_base64).unwrap_or_default();
                let mut ef_stream = Stream::new(dictionary! { "Type" => "EmbeddedFile" }, raw);
                let _ = ef_stream.compress();
                let ef_id = doc.add_object(Object::Stream(ef_stream));
                let fs_id = doc.add_object(Object::Dictionary(dictionary! {
                    "Type" => "Filespec",
                    "F" => pdf_text(&att.name),
                    "UF" => pdf_text(&att.name),
                    "EF" => Object::Dictionary(dictionary! { "F" => Object::Reference(ef_id), "UF" => Object::Reference(ef_id) }),
                }));
                annot.set("FS", Object::Reference(fs_id));
            }
        }
        "redact" => {
            annot.set("Subtype", "Redact");
            let cap = redaction_caption(m);
            if !cap.is_empty() {
                annot.set("OverlayText", pdf_text(&cap));
            }
            let fc = m.redaction.as_ref().and_then(|r| r.fill_color.as_deref()).unwrap_or("#000000");
            annot.set("IC", rgb_array(fc));
            let tc = m.redaction.as_ref().and_then(|r| r.text_color.as_deref()).unwrap_or("#ffffff");
            let (tr, tg, tb) = hex_rgb(tc);
            annot.set(
                "DA",
                pdf_text(&format!("{} {} {} rg /Helv 10 Tf", Painter::num(tr), Painter::num(tg), Painter::num(tb))),
            );
            annot.set("Q", 1);
            annot.set("Repeat", false);
        }
        _ => {}
    }

    // Embed self-contained AEC PDF hatch pattern references on the annotation
    // dictionary (/Pattern, /PatternName, /PatternColor, /PatternScale) so moving or
    // resizing the shape in AEC PDF keeps the hatch on any computer without
    // relying on locally installed .pat/.bhx libraries.
    if let (Some(pid), Some(h)) = (hatch_pat_id, m.hatch.as_ref()) {
        annot.set("Pattern", Object::Reference(pid));
        let pname = if h.name.trim().is_empty() { "Hatch" } else { h.name.trim() };
        annot.set("PatternName", pdf_text(pname));
        annot.set("PatternColor", rgb_array(h.color.as_deref().unwrap_or(&m.color)));
        let s = if h.scale > 0.0 && h.scale.is_finite() { h.scale } else { 1.0 };
        if (s - 1.0).abs() > 1e-4 {
            annot.set("PatternScale", Object::Real(s as f32));
        }
    } else if let Some(h) = m.hatch.as_ref().filter(|h| h.solid) {
        if is_hatchable_shape(m) && !annot.has(b"IC") {
            annot.set("IC", rgb_array(h.color.as_deref().unwrap_or(&m.color)));
        }
    }

    Ok(Object::Dictionary(annot))
}

/// Build ISO 32000 `/IRT` (In-Reply-To) child `/Text` annotations for any
/// threaded replies on `m`, so external PDF viewers and AEC PDF show the full
/// conversation thread.
pub fn build_reply_annotations(
    doc: &mut Document,
    m: &Markup,
    parent_id: ObjectId,
    page_id: ObjectId,
    rect: [f64; 4],
) -> Vec<ObjectId> {
    let Some(replies) = m.replies.as_ref().filter(|r| !r.is_empty()) else {
        return Vec::new();
    };
    let mut ids = Vec::with_capacity(replies.len());
    for r in replies {
        let mut dict = dictionary! {
            "Type" => "Annot",
            "Subtype" => "Text",
            "Rect" => vec![rect[0].into(), rect[1].into(), (rect[0] + 16.0).into(), (rect[1] + 16.0).into()],
            "F" => 28,
            "IRT" => Object::Reference(parent_id),
            "RT" => "R",
            "P" => Object::Reference(page_id),
            "T" => pdf_text(&r.author),
            "Contents" => pdf_text(&r.text),
            "NM" => pdf_text(&r.id),
            "CreationDate" => pdf_text(&pdf_date(r.created_at)),
            "M" => pdf_text(&pdf_date(r.created_at)),
            "FxMarkup" => true,
        };
        if let Some(st) = &r.status {
            if !st.is_empty() {
                dict.set("State", pdf_text(st));
                dict.set("StateModel", pdf_text("Review"));
            }
        }
        ids.push(doc.add_object(Object::Dictionary(dict)));
    }
    ids
}

fn annot_subtype(m: &Markup) -> &'static str {
    match m.kind.as_str() {
        "pen" | "highlighter" => "Ink",
        "line" | "dimension" => "Line",
        "polyline" | "measure-length" | "measure-polylength" | "leader" => "PolyLine",
        "polygon" | "measure-area" | "measure-perimeter" | "measure-volume" | "dynamic-fill" | "cloud" | "cloudplus" => "Polygon",
        "rectangle" | "highlight" => "Square",
        "ellipse" | "measure-radius" => "Circle",
        "arc" => "Line",
        "textbox" | "callout" | "measure-count" => "FreeText",
        "note" => "Text",
        // A snapshot is a placed picture, like the other two. It fell through to
        // the FreeText default, which invites a viewer to regenerate the
        // appearance from /DA and throw the captured artwork away.
        "stamp" | "image" | "snapshot" | "flag" => "Stamp",
        "underline" => "Underline",
        "strikeout" => "StrikeOut",
        "squiggly" => "Squiggly",
        "measure-angle" => "Line",
        "hyperlink" => "Link",
        "file-attachment" => "FileAttachment",
        "redact" => "Redact",
        "space" => "Polygon",
        "legend" => "Square",
        _ => "FreeText",
    }
}

fn stamp_name(text: &str) -> &'static str {
    match text.to_uppercase().as_str() {
        "APPROVED" => "Approved",
        "REJECTED" | "NOT APPROVED" => "NotApproved",
        "CONFIDENTIAL" => "Confidential",
        "DRAFT" => "Draft",
        "FINAL" => "Final",
        "VOID" | "EXPIRED" => "Expired",
        "FOR COMMENT" | "REVIEWED" => "ForComment",
        _ => "Draft",
    }
}

fn quad_for_rect(pts: &[(f64, f64)]) -> Vec<Object> {
    if pts.len() < 2 {
        return vec![];
    }
    let x1 = pts[0].0.min(pts[1].0);
    let y1 = pts[0].1.min(pts[1].1);
    let x2 = pts[0].0.max(pts[1].0);
    let y2 = pts[0].1.max(pts[1].1);
    // quads: top-left, top-right, bottom-left, bottom-right (PDF order)
    [ (x1, y2), (x2, y2), (x1, y1), (x2, y1) ]
        .iter()
        .flat_map(|(x, y)| [Object::Real(*x as f32), Object::Real(*y as f32)])
        .collect()
}

fn quad_for_line(pts: &[(f64, f64)]) -> Vec<Object> {
    if pts.len() < 2 {
        return vec![];
    }
    let pad = 2.0;
    let (a, b) = (pts[0], pts[1]);
    let y1 = a.1.min(b.1) - pad;
    let y2 = a.1.max(b.1) + pad;
    let x1 = a.0.min(b.0);
    let x2 = a.0.max(b.0);
    [ (x1, y2), (x2, y2), (x1, y1), (x2, y1) ]
        .iter()
        .flat_map(|(x, y)| [Object::Real(*x as f32), Object::Real(*y as f32)])
        .collect()
}

/// Decode a data URL and add an image XObject; returns (object id, (w, h)).
pub fn add_image_xobject(doc: &mut Document, data_url: &str) -> Result<Option<(ObjectId, (u32, u32))>, String> {
    let comma = match data_url.find(',') {
        Some(i) => i,
        None => return Ok(None),
    };
    let meta = &data_url[..comma];
    let data = &data_url[comma + 1..];
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("bad image data: {e}"))?;

    // JPEG passthrough
    if meta.contains("jpeg") || meta.contains("jpg") {
        let img = image::load_from_memory(&bytes).map_err(|e| e.to_string())?;
        let (w, h) = (img.width(), img.height());
        let stream = Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => w as i64,
                "Height" => h as i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8,
                "Filter" => "DCTDecode",
            },
            bytes,
        );
        return Ok(Some((doc.add_object(Object::Stream(stream)), (w, h))));
    }

    // Decode anything else to RGB + flate, with its transparency as an /SMask.
    // The alpha used to be thrown away (`to_rgb8`), and a PNG's transparent
    // pixels are very often stored as black: a signature on a transparent
    // background saved, and flattened, as a solid black box with the ink lost
    // inside it.
    let img = image::load_from_memory(&bytes).map_err(|e| format!("decode image: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let smask = if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        let alpha: Vec<u8> = rgba.pixels().map(|p| p.0[3]).collect();
        if alpha.iter().any(|&a| a < 255) {
            let mut m = Stream::new(
                dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Image",
                    "Width" => w as i64,
                    "Height" => h as i64,
                    "ColorSpace" => "DeviceGray",
                    "BitsPerComponent" => 8,
                },
                alpha,
            );
            m.compress().map_err(|e| e.to_string())?;
            Some(doc.add_object(Object::Stream(m)))
        } else {
            None
        }
    } else {
        None
    };
    let mut dict = dictionary! {
        "Type" => "XObject",
        "Subtype" => "Image",
        "Width" => w as i64,
        "Height" => h as i64,
        "ColorSpace" => "DeviceRGB",
        "BitsPerComponent" => 8,
    };
    if let Some(id) = smask {
        dict.set("SMask", Object::Reference(id));
    }
    let mut stream = Stream::new(dict, img.to_rgb8().into_raw());
    stream.compress().map_err(|e| e.to_string())?;
    Ok(Some((doc.add_object(Object::Stream(stream)), (w, h))))
}

pub fn pdf_date(epoch_ms: i64) -> String {
    let secs = (epoch_ms / 1000).max(0) as u64;
    // days since epoch → y/m/d (civil from days algorithm)
    let days = (secs / 86400) as i64;
    let secs_of_day = secs % 86400;
    let (h, mi, s) = (secs_of_day / 3600, (secs_of_day % 3600) / 60, secs_of_day % 60);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mth = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = if mth <= 2 { y + 1 } else { y };
    format!("D:{yr:04}{mth:02}{d:02}{h:02}{mi:02}{s:02}Z")
}
