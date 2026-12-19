//! Colour processing: rewrite the colours a page is *painted in*, in place.
//!
//! This is AEC PDF Document → Color Processing. It is not a view filter and
//! not a markup: it rewrites the page's own content stream, so the result is
//! what every other viewer, every print and every downstream tool sees. A
//! greyscale conversion done here survives being emailed.
//!
//! ## Why it works at the operator level
//!
//! A drawing set is vector. Rasterising a page to recolour it would throw away
//! the text, the line work and the file size — the same argument that makes
//! `content.rs` operator-based. So the walker below tracks the graphics state
//! and rewrites the *colour operators* (`g`/`rg`/`k`/`sc`/`scn` and their stroke
//! twins), leaving every path, glyph and matrix exactly as it was.
//!
//! ## Every rewritten colour comes out as a device colour
//!
//! `sc`/`scn` mean nothing without knowing the colour space in force, and the
//! spaces a real drawing uses run from `/DeviceRGB` to ICCBased to Indexed
//! palettes to Separation inks with a tint transform. Rather than try to write a
//! processed colour *back* into whatever space it came from — which for a
//! Separation is not even well defined — the walker resolves the colour to RGB,
//! maps it, and emits a plain `rg`/`RG`. That is legal anywhere and needs no
//! resource of its own.
//!
//! The catch is that emitting `rg` also *changes the current colour space*, so a
//! later `scn` that the walker could **not** resolve would be read against the
//! wrong space. `out_ok` tracks exactly that: whenever a colour the walker had
//! to leave alone follows one it rewrote, the original `cs`/`CS` is re-asserted
//! first. Getting this wrong does not fail loudly — it silently paints part of a
//! sheet in a colour nobody chose.
//!
//! ## Images are opt-in, and lossless where they can be
//!
//! Vector is always processed; raster only when the caller asks (AEC PDF
//! "Process Images" checkbox), because on a scanned sheet it is the slow half by
//! orders of magnitude. CCITT Group 3/4 scans and CMYK/YCCK JPEGs are decoded
//! in pure Rust; only JPX and JBIG2 are counted and reported rather than mangled. **Mask Images never touches the
//! samples at all**: it adds an `/SMask` that is 0 where the pixel matched, so
//! the original image data is still in the file, bit for bit.
//!
//! Coordinates never come into it; this module is the one part of the content
//! machinery that does not care where anything is.

use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

// ---------------------------------------------------------------- options ---

/// One `from → to` substitution of Modify Colors.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorPair {
    pub from: String,
    pub to: String,
}

/// What to do to every colour on the page. Mirrors `ColorProcess` in `types.ts`;
/// the two are one wire format and must stay in step.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorOptions {
    /// `modify` | `modifyImages` | `colorize` | `grayscale` | `blackAndWhite` |
    /// `luminosity` | `saturation` | `hue` | `mask`
    pub mode: String,
    /// Modify Colors: the substitutions, in order — first match wins.
    #[serde(default)]
    pub pairs: Vec<ColorPair>,
    /// Mask Images: the colour that becomes transparent.
    #[serde(default)]
    pub mask_color: Option<String>,
    /// How far from an exact match still counts, 0..1 of the RGB cube's diagonal.
    #[serde(default)]
    pub tolerance: f64,
    /// Colorize: the dark end of the ramp.
    #[serde(default)]
    pub from_color: Option<String>,
    /// Colorize: the light end of the ramp, and the single colour when
    /// `scale_color` is off.
    #[serde(default)]
    pub to_color: Option<String>,
    /// Colorize: spread the ramp by luminance. Off flattens everything onto
    /// `to_color`.
    #[serde(default = "yes")]
    pub scale_color: bool,
    /// Black and White: the luminance a pixel has to clear to come out white.
    #[serde(default)]
    pub threshold: Option<f64>,
    /// Luminosity/Saturation: -1..1. Hue: degrees, -180..180.
    #[serde(default)]
    pub amount: f64,
    /// Process raster images as well as vector art.
    #[serde(default)]
    pub process_images: bool,
}

fn yes() -> bool {
    true
}

/// What a colour becomes.
///
/// `Clear` is Modify Colors' "no colour": not a colour at all, but an
/// instruction to stop painting. It is handled where the *paint* operators are,
/// not where the colour operators are — see `Ctx::walk`.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Mapped {
    To([f64; 3]),
    Clear,
}

impl ColorOptions {
    /// Modify Colors is vector-only by definition (AEC PDF says so, and a
    /// palette substitution over a photograph is not what anyone means); Mask
    /// Images is the mirror image of that.
    ///
    /// `modifyImages` is the experimental third position: the same substitution
    /// list, run over the *pixels* as well as the operators. It is a separate
    /// mode rather than a tick on Modify Colors because the two cannot promise
    /// the same thing — an operator match is exact and total, a pixel match is a
    /// tolerance over samples that anti-aliasing and JPEG have already blurred,
    /// so it leaves fringes at every edge. Keeping them apart is what lets
    /// Modify Colors stay the one that always does exactly what it says.
    fn does_vectors(&self) -> bool {
        self.mode != "mask"
    }
    fn does_images(&self) -> bool {
        if self.mode == "mask" {
            return true;
        }
        self.process_images && self.mode != "modify"
    }
    fn tol(&self) -> f64 {
        // The UI hands over 0..1 as a fraction of the cube's diagonal, which is
        // what a "tolerance" slider means to a user; distances here are plain
        // Euclidean in RGB.
        (self.tolerance.clamp(0.0, 1.0)) * 3f64.sqrt()
    }

    /// The new colour for `c`, or `None` to leave it exactly as it was.
    ///
    /// `None` matters beyond saving work: an untouched colour keeps its original
    /// operator, so a Separation ink that Modify Colors did not name stays a
    /// Separation ink instead of being flattened to RGB.
    fn map(&self, c: [f64; 3]) -> Option<Mapped> {
        match self.mode.as_str() {
            "grayscale" => {
                let l = lum(c);
                Some(Mapped::To([l, l, l]))
            }
            "blackAndWhite" => {
                let v = if lum(c) > self.threshold.unwrap_or(0.5) { 1.0 } else { 0.0 };
                Some(Mapped::To([v, v, v]))
            }
            "colorize" => {
                let to = hex_rgb(self.to_color.as_deref().unwrap_or("#000000"));
                if !self.scale_color {
                    return Some(Mapped::To(to));
                }
                let from = hex_rgb(self.from_color.as_deref().unwrap_or("#ffffff"));
                let t = lum(c);
                Some(Mapped::To([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t]))
            }
            "luminosity" => {
                let (h, s, l) = to_hsl(c);
                Some(Mapped::To(from_hsl(h, s, (l + self.amount).clamp(0.0, 1.0))))
            }
            "saturation" => {
                let (h, s, l) = to_hsl(c);
                Some(Mapped::To(from_hsl(h, (s * (1.0 + self.amount)).clamp(0.0, 1.0), l)))
            }
            "hue" => {
                let (h, s, l) = to_hsl(c);
                Some(Mapped::To(from_hsl((h + self.amount).rem_euclid(360.0), s, l)))
            }
            "modify" | "modifyImages" => {
                let tol = self.tol();
                for p in &self.pairs {
                    if dist(c, hex_rgb(&p.from)) <= tol {
                        // An empty `to` is "no colour" — the marks drawn in this
                        // colour stop being drawn at all. Same convention the
                        // app uses for a markup with no fill.
                        return Some(if p.to.trim().is_empty() { Mapped::Clear } else { Mapped::To(hex_rgb(&p.to)) });
                    }
                }
                None
            }
            // Mask makes pixels transparent; it never changes a colour.
            _ => None,
        }
    }

    /// Mask Images: does this pixel become transparent?
    fn masks(&self, c: [f64; 3]) -> bool {
        self.mode == "mask" && dist(c, hex_rgb(self.mask_color.as_deref().unwrap_or("#ffffff"))) <= self.tol()
    }
}

// ------------------------------------------------------------ colour maths ---

/// Rec. 601 luma — the weighting every "convert to greyscale" in print uses, and
/// what makes red and blue of the same nominal darkness come out different, as
/// the eye says they should.
fn lum(c: [f64; 3]) -> f64 {
    (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]).clamp(0.0, 1.0)
}

fn dist(a: [f64; 3], b: [f64; 3]) -> f64 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
}

/// `#rrggbb` (or `rrggbb`) → 0..1 triple. Anything unparseable reads as black,
/// which is the least surprising thing a malformed colour can do.
pub fn hex_rgb(s: &str) -> [f64; 3] {
    let h = s.trim().trim_start_matches('#');
    if h.len() < 6 {
        return [0.0, 0.0, 0.0];
    }
    let p = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).unwrap_or(0) as f64 / 255.0;
    [p(0), p(2), p(4)]
}

pub fn rgb_hex(c: [f64; 3]) -> String {
    let b = |v: f64| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
    format!("#{:02x}{:02x}{:02x}", b(c[0]), b(c[1]), b(c[2]))
}

/// The naive CMYK → RGB every PDF tool falls back on without a profile.
fn cmyk_rgb(v: &[f64]) -> [f64; 3] {
    let (c, m, y, k) = (v[0], v[1], v[2], v[3]);
    [(1.0 - c) * (1.0 - k), (1.0 - m) * (1.0 - k), (1.0 - y) * (1.0 - k)]
}

fn to_hsl(c: [f64; 3]) -> (f64, f64, f64) {
    let (r, g, b) = (c[0], c[1], c[2]);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    if (max - min).abs() < 1e-9 {
        return (0.0, 0.0, l);
    }
    let d = max - min;
    let s = if l > 0.5 { d / (2.0 - max - min) } else { d / (max + min) };
    let h = if max == r {
        60.0 * (((g - b) / d) % 6.0)
    } else if max == g {
        60.0 * ((b - r) / d + 2.0)
    } else {
        60.0 * ((r - g) / d + 4.0)
    };
    (h.rem_euclid(360.0), s, l)
}

fn from_hsl(h: f64, s: f64, l: f64) -> [f64; 3] {
    if s <= 1e-9 {
        return [l, l, l];
    }
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
    let m = l - c / 2.0;
    let (r, g, b) = match (h / 60.0) as i32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    [(r + m).clamp(0.0, 1.0), (g + m).clamp(0.0, 1.0), (b + m).clamp(0.0, 1.0)]
}

// ---------------------------------------------------------- colour spaces ---

/// A colour space, reduced to what is needed to turn operands into RGB.
#[derive(Debug, Clone, PartialEq)]
enum Cs {
    Gray,
    Rgb,
    Cmyk,
    Lab,
    /// Palette lookup: the base space and its decoded table.
    Indexed(Box<Cs>, Vec<u8>),
    /// One tint driving a function into an alternate space.
    Separation(Box<Cs>, Option<Func>),
    Pattern,
    /// Resolvable in name only — operands are meaningless to us.
    Unknown,
}

impl Cs {
    fn comps(&self) -> usize {
        match self {
            Cs::Gray => 1,
            Cs::Rgb | Cs::Lab => 3,
            Cs::Cmyk => 4,
            Cs::Indexed(..) => 1,
            Cs::Separation(..) => 1,
            _ => 0,
        }
    }

    /// Operands → RGB, or `None` when this space cannot say.
    fn to_rgb(&self, v: &[f64]) -> Option<[f64; 3]> {
        match self {
            Cs::Gray if !v.is_empty() => Some([v[0], v[0], v[0]]),
            Cs::Rgb if v.len() >= 3 => Some([v[0], v[1], v[2]]),
            Cs::Cmyk if v.len() >= 4 => Some(cmyk_rgb(v)),
            Cs::Lab if v.len() >= 3 => Some(lab_rgb(v[0], v[1], v[2])),
            Cs::Indexed(base, table) if !v.is_empty() => {
                let n = base.comps();
                if n == 0 {
                    return None;
                }
                let i = v[0].max(0.0) as usize * n;
                if i + n > table.len() {
                    return None;
                }
                let comps: Vec<f64> = table[i..i + n].iter().map(|b| *b as f64 / 255.0).collect();
                base.to_rgb(&comps)
            }
            Cs::Separation(alt, f) if !v.is_empty() => {
                let out = f.as_ref()?.eval(v[0])?;
                alt.to_rgb(&out)
            }
            _ => None,
        }
    }
}

/// CIE L*a*b* → sRGB, D50. Only ever reached by a `/Lab` space, which turns up
/// in scanner output; close enough that a greyscale of it looks right.
fn lab_rgb(l: f64, a: f64, b: f64) -> [f64; 3] {
    let fy = (l + 16.0) / 116.0;
    let fx = fy + a / 500.0;
    let fz = fy - b / 200.0;
    let g = |t: f64| if t > 6.0 / 29.0 { t * t * t } else { 3.0 * (6.0f64 / 29.0).powi(2) * (t - 4.0 / 29.0) };
    let (xn, yn, zn) = (0.9642, 1.0, 0.8249);
    let (x, y, z) = (xn * g(fx), yn * g(fy), zn * g(fz));
    let lin = [
        3.1338561 * x - 1.6168667 * y - 0.4906146 * z,
        -0.9787684 * x + 1.9161415 * y + 0.0334540 * z,
        0.0719453 * x - 0.2289914 * y + 1.4052427 * z,
    ];
    let enc = |c: f64| {
        let c = c.clamp(0.0, 1.0);
        if c <= 0.0031308 { 12.92 * c } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 }
    };
    [enc(lin[0]), enc(lin[1]), enc(lin[2])]
}

/// A PDF function, to the extent a tint transform needs one.
///
/// Types 2 and 3 are what authoring tools actually write for Separation inks and
/// for the gradients in `/Shading` dictionaries. Type 0 (sampled) and type 4
/// (a PostScript calculator) are left unevaluated — the colour they would have
/// produced is then simply not processed, which is the safe direction to fail.
#[derive(Debug, Clone, PartialEq)]
enum Func {
    /// `C0 + t^n · (C1 − C0)`
    Exponential { c0: Vec<f64>, c1: Vec<f64>, n: f64 },
    /// Sub-functions over subdomains.
    Stitching { funcs: Vec<Func>, bounds: Vec<f64>, encode: Vec<f64>, domain: [f64; 2] },
}

impl Func {
    fn eval(&self, t: f64) -> Option<Vec<f64>> {
        match self {
            Func::Exponential { c0, c1, n } => {
                let k = if *n == 1.0 { t } else { t.max(0.0).powf(*n) };
                Some(c0.iter().zip(c1).map(|(a, b)| a + k * (b - a)).collect())
            }
            Func::Stitching { funcs, bounds, encode, domain } => {
                let t = t.clamp(domain[0], domain[1]);
                let mut i = 0;
                while i < bounds.len() && t >= bounds[i] {
                    i += 1;
                }
                let lo = if i == 0 { domain[0] } else { bounds[i - 1] };
                let hi = if i == bounds.len() { domain[1] } else { bounds[i] };
                let (e0, e1) = (*encode.get(2 * i)?, *encode.get(2 * i + 1)?);
                let u = if (hi - lo).abs() < 1e-12 { e0 } else { e0 + (t - lo) / (hi - lo) * (e1 - e0) };
                funcs.get(i)?.eval(u)
            }
        }
    }
}

// ------------------------------------------------------------- doc helpers ---

fn resolve<'a>(doc: &'a Document, o: &'a Object) -> Option<&'a Object> {
    match o {
        Object::Reference(id) => doc.get_object(*id).ok(),
        other => Some(other),
    }
}

fn dget<'a>(doc: &'a Document, d: &'a Dictionary, key: &[u8]) -> Option<&'a Object> {
    d.get(key).ok().and_then(|o| resolve(doc, o))
}

fn nums(doc: &Document, o: Option<&Object>) -> Option<Vec<f64>> {
    match o? {
        Object::Array(a) => Some(a.iter().filter_map(|x| resolve(doc, x)).filter_map(as_num).collect()),
        _ => None,
    }
}

fn as_num(o: &Object) -> Option<f64> {
    match o {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(r) => Some(*r as f64),
        _ => None,
    }
}

fn real(v: f64) -> Object {
    // Five places is finer than any device and keeps the stream from growing on
    // a rewrite; `0.5` must not become `0.5000000000000001` on a whole sheet.
    Object::Real(((v * 100000.0).round() / 100000.0) as f32)
}

fn parse_func(doc: &Document, o: &Object) -> Option<Func> {
    let obj = resolve(doc, o)?;
    let d = match obj {
        Object::Dictionary(d) => d,
        Object::Stream(s) => &s.dict,
        _ => return None,
    };
    match dget(doc, d, b"FunctionType").and_then(as_num)? as i64 {
        2 => {
            let c0 = nums(doc, dget(doc, d, b"C0")).unwrap_or_else(|| vec![0.0]);
            let c1 = nums(doc, dget(doc, d, b"C1")).unwrap_or_else(|| vec![1.0]);
            let n = dget(doc, d, b"N").and_then(as_num).unwrap_or(1.0);
            Some(Func::Exponential { c0, c1, n })
        }
        3 => {
            let arr = match dget(doc, d, b"Functions")? {
                Object::Array(a) => a.clone(),
                _ => return None,
            };
            let funcs: Vec<Func> = arr.iter().filter_map(|f| parse_func(doc, f)).collect();
            if funcs.len() != arr.len() {
                return None;
            }
            let dom = nums(doc, dget(doc, d, b"Domain")).unwrap_or_else(|| vec![0.0, 1.0]);
            Some(Func::Stitching {
                funcs,
                bounds: nums(doc, dget(doc, d, b"Bounds")).unwrap_or_default(),
                encode: nums(doc, dget(doc, d, b"Encode")).unwrap_or_default(),
                domain: [*dom.first().unwrap_or(&0.0), *dom.get(1).unwrap_or(&1.0)],
            })
        }
        _ => None,
    }
}

/// Read a colour space object (a name, or the array form) into [`Cs`].
fn parse_cs(doc: &Document, o: &Object, res: &Dictionary, depth: u32) -> Cs {
    if depth > 8 {
        return Cs::Unknown;
    }
    let Some(obj) = resolve(doc, o) else { return Cs::Unknown };
    match obj {
        Object::Name(n) => match n.as_slice() {
            b"DeviceGray" | b"G" | b"CalGray" => Cs::Gray,
            b"DeviceRGB" | b"RGB" | b"CalRGB" => Cs::Rgb,
            b"DeviceCMYK" | b"CMYK" => Cs::Cmyk,
            b"Pattern" => Cs::Pattern,
            // A resource name — look it up in this stream's /ColorSpace.
            other => match dget(doc, res, b"ColorSpace") {
                Some(Object::Dictionary(csd)) => match csd.get(other) {
                    Ok(entry) => parse_cs(doc, &entry.clone(), res, depth + 1),
                    Err(_) => Cs::Unknown,
                },
                _ => Cs::Unknown,
            },
        },
        Object::Array(a) if !a.is_empty() => {
            let family = match resolve(doc, &a[0]) {
                Some(Object::Name(n)) => n.clone(),
                _ => return Cs::Unknown,
            };
            match family.as_slice() {
                b"ICCBased" => match a.get(1).and_then(|s| resolve(doc, s)) {
                    Some(Object::Stream(s)) => match dget(doc, &s.dict, b"N").and_then(as_num).unwrap_or(0.0) as i64 {
                        1 => Cs::Gray,
                        3 => Cs::Rgb,
                        4 => Cs::Cmyk,
                        // No /N and no /Alternate is a broken stream; guessing
                        // would paint it the wrong colour, so it stays alone.
                        _ => a.get(1).map(|_| Cs::Unknown).unwrap_or(Cs::Unknown),
                    },
                    _ => Cs::Unknown,
                },
                b"CalRGB" => Cs::Rgb,
                b"CalGray" => Cs::Gray,
                b"Lab" => Cs::Lab,
                b"Indexed" | b"I" => {
                    let base = a.get(1).map(|b| parse_cs(doc, b, res, depth + 1)).unwrap_or(Cs::Unknown);
                    let table = match a.get(3).and_then(|t| resolve(doc, t)) {
                        Some(Object::String(b, _)) => b.clone(),
                        Some(Object::Stream(s)) => s.get_plain_content().unwrap_or_default(),
                        _ => Vec::new(),
                    };
                    Cs::Indexed(Box::new(base), table)
                }
                b"Separation" => {
                    let alt = a.get(2).map(|b| parse_cs(doc, b, res, depth + 1)).unwrap_or(Cs::Unknown);
                    Cs::Separation(Box::new(alt), a.get(3).and_then(|f| parse_func(doc, f)))
                }
                b"DeviceN" => {
                    // One ink behaves like a Separation; more than one needs a
                    // multi-input function, which `Func` deliberately is not.
                    let names = match a.get(1).and_then(|n| resolve(doc, n)) {
                        Some(Object::Array(n)) => n.len(),
                        _ => 0,
                    };
                    if names == 1 {
                        let alt = a.get(2).map(|b| parse_cs(doc, b, res, depth + 1)).unwrap_or(Cs::Unknown);
                        Cs::Separation(Box::new(alt), a.get(3).and_then(|f| parse_func(doc, f)))
                    } else {
                        Cs::Unknown
                    }
                }
                b"Pattern" => Cs::Pattern,
                b"DeviceGray" => Cs::Gray,
                b"DeviceRGB" => Cs::Rgb,
                b"DeviceCMYK" => Cs::Cmyk,
                _ => Cs::Unknown,
            }
        }
        _ => Cs::Unknown,
    }
}

// ------------------------------------------------------------- the walker ---

/// Object rewrites the walk has decided on, applied once it lets go of `&Document`.
///
/// The walk reads the document all the way down — forms inside forms, patterns,
/// tint transforms — and `lopdf` cannot hand out `&Document` and `&mut Document`
/// at the same time, so nothing is written until the reading is over.
#[derive(Default)]
struct Pending {
    /// Whole objects to swap in (form/pattern content streams, shading dicts).
    objects: Vec<(ObjectId, Object)>,
    /// Image XObjects to replace outright.
    images: Vec<(ObjectId, Stream)>,
    /// Image XObjects that only gain an `/SMask` — Mask Images.
    smasks: Vec<(ObjectId, Stream)>,
}

/// What a run over a page did, for the status line.
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorStats {
    /// Colour operators rewritten.
    pub colors: usize,
    /// Images processed.
    pub images: usize,
    /// Images whose encoding this cannot decode (JPX, JBIG2, CCITT, CMYK JPEG).
    pub images_skipped: usize,
    /// Marks dropped by a colour mapped to "no colour".
    pub removed: usize,
}

struct Ctx<'a> {
    doc: &'a Document,
    o: &'a ColorOptions,
    pend: Pending,
    /// Forms, patterns and images reached more than once — a title block form is
    /// on every sheet — must be rewritten once, or the transform compounds.
    seen: HashSet<ObjectId>,
    stats: ColorStats,
}

/// The tracked half of the graphics state: which space each of the two colours
/// was set in, and whether what has been *emitted* still leaves that space in force.
#[derive(Clone)]
struct ColorState {
    cs: Cs,
    /// The operand of the `cs`/`CS` that selected it, so it can be re-asserted.
    name: Option<Object>,
    out_ok: bool,
    /// This colour was mapped to "no colour": marks painted in it are dropped.
    cleared: bool,
}

impl Default for ColorState {
    fn default() -> Self {
        // PDF starts every content stream in DeviceGray, black.
        ColorState { cs: Cs::Gray, name: None, out_ok: true, cleared: false }
    }
}

impl ColorState {
    /// The operator that puts this space back in force in the emitted stream.
    fn restore(&self, stroke: bool) -> Operation {
        let name = self.name.clone().unwrap_or_else(|| {
            Object::Name(
                match self.cs {
                    Cs::Rgb => "DeviceRGB",
                    Cs::Cmyk => "DeviceCMYK",
                    _ => "DeviceGray",
                }
                .into(),
            )
        });
        Operation::new(if stroke { "CS" } else { "cs" }, vec![name])
    }
}

impl<'a> Ctx<'a> {
    /// Rewrite one stream's operators. `res` is the resource dictionary in force
    /// (the form's own, or the page's inherited).
    fn walk(&mut self, ops: &[Operation], res: &Dictionary, depth: u32) -> Vec<Operation> {
        let mut out: Vec<Operation> = Vec::with_capacity(ops.len());
        let mut fill = ColorState::default();
        let mut stroke = ColorState::default();
        // Text rendering mode is graphics state like the colours, and is the
        // only way to stop a glyph painting without deleting the run.
        let mut src_tr: i64 = 0;
        let mut out_tr: i64 = 0;
        let mut stack: Vec<(ColorState, ColorState, i64, i64)> = Vec::new();

        for op in ops {
            match op.operator.as_str() {
                "q" => {
                    stack.push((fill.clone(), stroke.clone(), src_tr, out_tr));
                    out.push(op.clone());
                }
                "Q" => {
                    if let Some((f, s, st, ot)) = stack.pop() {
                        fill = f;
                        stroke = s;
                        src_tr = st;
                        out_tr = ot;
                    }
                    out.push(op.clone());
                }
                "cs" | "CS" => {
                    let is_stroke = op.operator == "CS";
                    let st = if is_stroke { &mut stroke } else { &mut fill };
                    if let Some(o) = op.operands.first() {
                        st.cs = parse_cs(self.doc, o, res, 0);
                        st.name = Some(o.clone());
                    }
                    st.out_ok = true;
                    out.push(op.clone());
                }
                "g" | "G" | "rg" | "RG" | "k" | "K" => {
                    let is_stroke = op.operator.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                    let space = match op.operator.to_ascii_lowercase().as_str() {
                        "g" => Cs::Gray,
                        "rg" => Cs::Rgb,
                        _ => Cs::Cmyk,
                    };
                    let v: Vec<f64> = op.operands.iter().filter_map(as_num).collect();
                    let st = if is_stroke { &mut stroke } else { &mut fill };
                    st.cs = space.clone();
                    st.name = None;
                    let mapped = if self.o.does_vectors() { space.to_rgb(&v).and_then(|c| self.o.map(c)) } else { None };
                    match mapped {
                        Some(Mapped::To(c)) => {
                            out.push(device_rgb(c, is_stroke));
                            st.out_ok = space == Cs::Rgb;
                            st.cleared = false;
                            self.stats.colors += 1;
                        }
                        Some(Mapped::Clear) => {
                            // The colour itself is left as it was; what changes
                            // is that nothing painted with it will be painted.
                            out.push(op.clone());
                            st.out_ok = true;
                            st.cleared = true;
                        }
                        None => {
                            out.push(op.clone());
                            st.out_ok = true;
                            st.cleared = false;
                        }
                    }
                }
                "sc" | "scn" | "SC" | "SCN" => {
                    let is_stroke = op.operator.starts_with('S');
                    let v: Vec<f64> = op.operands.iter().filter_map(as_num).collect();
                    let pattern = op.operands.iter().any(|o| matches!(o, Object::Name(_)));
                    let st = if is_stroke { &mut stroke } else { &mut fill };
                    let mapped = if self.o.does_vectors() && !pattern {
                        st.cs.to_rgb(&v).and_then(|c| self.o.map(c))
                    } else {
                        None
                    };
                    match mapped {
                        Some(Mapped::To(c)) => {
                            out.push(device_rgb(c, is_stroke));
                            st.out_ok = false;
                            st.cleared = false;
                            self.stats.colors += 1;
                        }
                        Some(Mapped::Clear) => {
                            if !st.out_ok {
                                out.push(st.restore(is_stroke));
                                st.out_ok = true;
                            }
                            out.push(op.clone());
                            st.cleared = true;
                        }
                        None => {
                            st.cleared = false;
                            // Left as it was — so the space it reads against has
                            // to be the one the original stream had here.
                            if !st.out_ok {
                                out.push(st.restore(is_stroke));
                                st.out_ok = true;
                            }
                            if pattern {
                                if let Some(Object::Name(n)) = op.operands.iter().find(|o| matches!(o, Object::Name(_))) {
                                    self.pattern(n, res, depth);
                                }
                            }
                            out.push(op.clone());
                        }
                    }
                }
                "sh" => {
                    if let Some(Object::Name(n)) = op.operands.first() {
                        if self.o.does_vectors() {
                            if let Some(id) = res_ref(self.doc, res, b"Shading", n) {
                                self.shading(id);
                            }
                        }
                    }
                    out.push(op.clone());
                }
                "Do" => {
                    if let Some(Object::Name(n)) = op.operands.first() {
                        self.xobject(n, res, depth);
                    }
                    out.push(op.clone());
                }
                "BI" => out.push(self.inline_image(op)),
                // Modify Colors → "no colour": the marks drawn in it stop being
                // drawn. Done at the *paint* operator rather than by making the
                // colour transparent, because an alpha of zero needs an
                // `/ExtGState` in every resource dictionary the walk reaches —
                // page, form and pattern, some of them inherited and shared —
                // and leaves the geometry painting nothing at full cost.
                "f" | "F" | "f*" | "S" | "s" | "B" | "B*" | "b" | "b*" => {
                    match reduced_paint(&op.operator, fill.cleared, stroke.cleared) {
                        Some(replacement) => {
                            for o in replacement {
                                out.push(Operation::new(o, vec![]));
                            }
                            self.stats.removed += 1;
                        }
                        None => out.push(op.clone()),
                    }
                }
                "Tr" => {
                    src_tr = op.operands.first().and_then(as_num).unwrap_or(0.0) as i64;
                    out.push(op.clone());
                    out_tr = src_tr;
                }
                // A glyph is painted in the fill colour, the stroke colour or
                // both, depending on the render mode — so which of the two was
                // cleared decides whether the run goes entirely (mode 3) or
                // merely loses one of its two inks.
                "Tj" | "TJ" | "'" | "\"" => {
                    let want = wanted_tr(src_tr, fill.cleared, stroke.cleared);
                    if want != out_tr {
                        out.push(Operation::new("Tr", vec![Object::Integer(want)]));
                        out_tr = want;
                        if want == 3 {
                            self.stats.removed += 1;
                        }
                    }
                    out.push(op.clone());
                }
                _ => out.push(op.clone()),
            }
        }
        out
    }

    /// Follow a `Do` into a Form (recurse) or an Image (process the samples).
    fn xobject(&mut self, name: &[u8], res: &Dictionary, depth: u32) {
        if depth > 12 {
            return;
        }
        let Some(id) = res_ref(self.doc, res, b"XObject", name) else { return };
        if !self.seen.insert(id) {
            return;
        }
        let Ok(Object::Stream(s)) = self.doc.get_object(id) else { return };
        let subtype = s.dict.get(b"Subtype").and_then(Object::as_name).unwrap_or(b"");
        if subtype == b"Image" {
            // An image's own /SMask and /Mask are alpha, not a picture. They are
            // ordinary image XObjects and a drawing that also lists one under a
            // resource name would otherwise have its transparency run through
            // the colour map — Colorize would turn a soft mask into a ramp and
            // punch a gradient hole through the image it belongs to.
            for key in [b"SMask".as_slice(), b"Mask".as_slice()] {
                if let Ok(Object::Reference(mid)) = s.dict.get(key) {
                    self.seen.insert(*mid);
                }
            }
            if self.o.does_images() {
                self.image(id, &s.dict, &s.content);
            }
            return;
        }
        if subtype != b"Form" {
            return;
        }
        let inner = match dget(self.doc, &s.dict, b"Resources") {
            Some(Object::Dictionary(d)) => d.clone(),
            // A form with no /Resources inherits the page's, per ISO 32000.
            _ => res.clone(),
        };
        let Ok(data) = s.get_plain_content() else { return };
        let Ok(content) = Content::decode(&data) else { return };
        let ops = self.walk(&content.operations, &inner, depth + 1);
        if let Ok(bytes) = crate::content::encode(ops) {
            let mut ns = s.clone();
            ns.set_plain_content(bytes);
            let _ = ns.compress();
            self.pend.objects.push((id, Object::Stream(ns)));
        }
    }

    /// A pattern named by `scn`: tiling patterns hold content, shading patterns
    /// hold a gradient.
    fn pattern(&mut self, name: &[u8], res: &Dictionary, depth: u32) {
        if depth > 12 || !self.o.does_vectors() {
            return;
        }
        let Some(id) = res_ref(self.doc, res, b"Pattern", name) else { return };
        if !self.seen.insert(id) {
            return;
        }
        match self.doc.get_object(id) {
            Ok(Object::Stream(s)) => {
                let inner = match dget(self.doc, &s.dict, b"Resources") {
                    Some(Object::Dictionary(d)) => d.clone(),
                    _ => res.clone(),
                };
                let Ok(data) = s.get_plain_content() else { return };
                let Ok(content) = Content::decode(&data) else { return };
                let ops = self.walk(&content.operations, &inner, depth + 1);
                if let Ok(bytes) = crate::content::encode(ops) {
                    let mut ns = s.clone();
                    ns.set_plain_content(bytes);
                    let _ = ns.compress();
                    self.pend.objects.push((id, Object::Stream(ns)));
                }
            }
            Ok(Object::Dictionary(d)) => {
                if let Some(Object::Reference(sid)) = d.get(b"Shading").ok() {
                    self.shading(*sid);
                }
            }
            _ => {}
        }
    }

    /// Recolour a gradient by rewriting the colours its function interpolates
    /// between, and declaring the result `/DeviceRGB`.
    ///
    /// The colour space has to change with the function: a `/C0` written as
    /// three RGB numbers under a `/DeviceCMYK` shading is not a darker blue, it
    /// is a parse error waiting to be rendered as nonsense.
    fn shading(&mut self, id: ObjectId) {
        if !self.seen.insert(id) {
            return;
        }
        let Ok(obj) = self.doc.get_object(id) else { return };
        let d = match obj {
            Object::Dictionary(d) => d.clone(),
            Object::Stream(s) => s.dict.clone(),
            _ => return,
        };
        let Some(cs_obj) = d.get(b"ColorSpace").ok().cloned() else { return };
        let cs = parse_cs(self.doc, &cs_obj, &Dictionary::new(), 0);
        if cs.to_rgb(&vec![0.0; cs.comps()]).is_none() {
            return;
        }
        let Some(fn_obj) = d.get(b"Function").ok().cloned() else { return };
        let mut rewritten = 0usize;
        let new_fn = self.recolour_function(&fn_obj, &cs, &mut rewritten);
        if rewritten == 0 {
            return;
        }
        let mut nd = d.clone();
        nd.set("Function", new_fn);
        nd.set("ColorSpace", Object::Name(b"DeviceRGB".to_vec()));
        if let Some(bg) = nums(self.doc, dget(self.doc, &d, b"Background")) {
            // A gradient stop cannot be "no colour"; Clear is left to the paint
            // operators, which is where a cleared shading's `sh` would be caught.
            if let Some(Mapped::To(c)) = cs.to_rgb(&bg).and_then(|c| self.o.map(c)) {
                nd.set("Background", Object::Array(c.iter().map(|v| real(*v)).collect()));
            }
        }
        self.stats.colors += rewritten;
        let replacement = match self.doc.get_object(id) {
            Ok(Object::Stream(s)) => {
                let mut ns = s.clone();
                ns.dict = nd;
                Object::Stream(ns)
            }
            _ => Object::Dictionary(nd),
        };
        self.pend.objects.push((id, replacement));
    }

    /// Rebuild a tint-transform tree with its endpoint colours mapped into RGB.
    /// Returns the new function object *inline* — the original may be shared,
    /// and a shading whose colour space we changed must not repoint at it.
    fn recolour_function(&mut self, o: &Object, cs: &Cs, count: &mut usize) -> Object {
        let Some(obj) = resolve(self.doc, o) else { return o.clone() };
        match obj {
            Object::Array(a) => Object::Array(a.iter().map(|f| self.recolour_function(f, cs, count)).collect()),
            Object::Dictionary(d) | Object::Stream(Stream { dict: d, .. }) => {
                let ty = dget(self.doc, d, b"FunctionType").and_then(as_num).unwrap_or(-1.0) as i64;
                let mut nd = d.clone();
                match ty {
                    2 => {
                        for key in [b"C0".as_slice(), b"C1".as_slice()] {
                            let default = if key == b"C0" { 0.0 } else { 1.0 };
                            let v = nums(self.doc, dget(self.doc, d, key)).unwrap_or_else(|| vec![default; cs.comps().max(1)]);
                            let Some(rgb) = cs.to_rgb(&v) else { continue };
                            let mapped = match self.o.map(rgb) {
                                Some(Mapped::To(m)) => m,
                                _ => rgb,
                            };
                            nd.set(key.to_vec(), Object::Array(mapped.iter().map(|x| real(*x)).collect()));
                            *count += 1;
                        }
                        nd.set("Range", Object::Array(vec![real(0.0), real(1.0), real(0.0), real(1.0), real(0.0), real(1.0)]));
                        Object::Dictionary(nd)
                    }
                    3 => {
                        if let Ok(fs) = d.get(b"Functions") {
                            let fs = fs.clone();
                            nd.set("Functions", self.recolour_function(&fs, cs, count));
                        }
                        nd.set("Range", Object::Array(vec![real(0.0), real(1.0), real(0.0), real(1.0), real(0.0), real(1.0)]));
                        Object::Dictionary(nd)
                    }
                    // Sampled and PostScript functions are left as they are, and
                    // the caller's `count` stays at zero so the shading is not
                    // touched either — better an unprocessed gradient than one
                    // whose samples say CMYK and whose space says RGB.
                    _ => o.clone(),
                }
            }
            _ => o.clone(),
        }
    }
}

/// What a path-painting operator becomes when one or both of its inks has been
/// cleared. `None` means "leave it alone".
///
/// `n` ends the path without painting it, and is also what a clip-only
/// (`W n`) sequence uses — so a path that both clipped and filled keeps its clip
/// when its fill goes, which is exactly right: the clip is not a mark.
fn reduced_paint(op: &str, fill_cleared: bool, stroke_cleared: bool) -> Option<Vec<&'static str>> {
    let (fills, strokes, closes) = match op {
        "f" | "F" => (true, false, false),
        "f*" => (true, false, false),
        "S" => (false, true, false),
        "s" => (false, true, true),
        "B" | "B*" => (true, true, false),
        "b" | "b*" => (true, true, true),
        _ => return None,
    };
    let even_odd = op.ends_with('*');
    let keep_fill = fills && !fill_cleared;
    let keep_stroke = strokes && !stroke_cleared;
    if keep_fill == fills && keep_stroke == strokes {
        return None;
    }
    Some(match (keep_fill, keep_stroke) {
        (false, false) => vec!["n"],
        (true, false) => {
            let f = if even_odd { "f*" } else { "f" };
            if closes { vec!["h", f] } else { vec![f] }
        }
        (false, true) => vec![if closes { "s" } else { "S" }],
        // handled by the early return
        (true, true) => return None,
    })
}

/// The text rendering mode a run should be drawn in once its inks are known.
///
/// Modes 4–7 add "and clip"; the clip half is not a mark and is preserved by
/// staying inside that block (7 is clip-only). Mode 3 is invisible.
fn wanted_tr(src: i64, fill_cleared: bool, stroke_cleared: bool) -> i64 {
    let clip = src >= 4;
    let base = src % 4;
    let (fills, strokes) = match base {
        0 => (true, false),
        1 => (false, true),
        2 => (true, true),
        _ => return src,
    };
    let keep_fill = fills && !fill_cleared;
    let keep_stroke = strokes && !stroke_cleared;
    let out = match (keep_fill, keep_stroke) {
        (true, true) => 2,
        (true, false) => 0,
        (false, true) => 1,
        (false, false) => 3,
    };
    if out == base {
        return src;
    }
    // An invisible-and-clipping run stays 7; anything else keeps its clip flag.
    if clip {
        if out == 3 { 7 } else { out + 4 }
    } else {
        out
    }
}

fn device_rgb(c: [f64; 3], stroke: bool) -> Operation {
    Operation::new(if stroke { "RG" } else { "rg" }, vec![real(c[0]), real(c[1]), real(c[2])])
}

/// The object id a resource name points at, when it is an indirect reference.
///
/// Direct (inline) resources are left alone deliberately: they have no id, so
/// they cannot be swapped in `Pending`, and rewriting the resource dictionary
/// that holds them would mean rewriting every page that shares it.
fn res_ref(doc: &Document, res: &Dictionary, category: &[u8], name: &[u8]) -> Option<ObjectId> {
    match dget(doc, res, category)? {
        Object::Dictionary(d) => match d.get(name).ok()? {
            Object::Reference(id) => Some(*id),
            _ => None,
        },
        _ => None,
    }
}

// ------------------------------------------------------------------ images ---

/// A decoded image, as 8-bit RGB plus the shape it came in.
struct Raster {
    w: u32,
    h: u32,
    rgb: Vec<u8>,
    /// The source was a JPEG, so re-encoding as one keeps the file the size it was.
    jpeg: bool,
}

impl<'a> Ctx<'a> {
    fn image(&mut self, id: ObjectId, dict: &Dictionary, content: &[u8]) {
        // A stencil mask has no colour of its own — it is painted in the current
        // fill colour, which the vector pass has already dealt with.
        if dget(self.doc, dict, b"ImageMask").and_then(|o| o.as_bool().ok()).unwrap_or(false) {
            return;
        }
        let Some(src) = self.decode_image(dict, content) else {
            self.stats.images_skipped += 1;
            return;
        };
        if self.o.mode == "mask" {
            if let Some(sm) = self.build_smask(dict, &src) {
                self.pend.smasks.push((id, sm));
                self.stats.images += 1;
            }
            return;
        }
        let (out, alpha) = self.map_pixels(&src.rgb);
        let Some(stream) = encode_image(dict, &src, &out, &self.o.mode) else {
            self.stats.images_skipped += 1;
            return;
        };
        self.pend.images.push((id, stream));
        // `process` writes `images` before `smasks`, so the /SMask lands on the
        // stream just substituted in rather than on the one it replaced.
        if let Some(a) = alpha {
            if let Some(sm) = self.smask_stream(dict, src.w, src.h, a) {
                self.pend.smasks.push((id, sm));
            }
        }
        self.stats.images += 1;
    }

    /// The colour map over 8-bit RGB samples, plus the alpha channel the map
    /// asked for — `None` when every pixel kept its opacity.
    ///
    /// A colour space has no alpha, so `Mapped::Clear` cannot be written into
    /// the samples; it becomes an 8-bit `/SMask` beside them, which is the same
    /// machinery Mask Images uses. Only the experimental `modifyImages` reaches
    /// this with a `Clear` at all — plain Modify Colors is vector-only.
    fn map_pixels(&self, rgb: &[u8]) -> (Vec<u8>, Option<Vec<u8>>) {
        let mut out = rgb.to_vec();
        let mut alpha: Option<Vec<u8>> = None;
        for (i, px) in out.chunks_exact_mut(3).enumerate() {
            let c = [px[0] as f64 / 255.0, px[1] as f64 / 255.0, px[2] as f64 / 255.0];
            match self.o.map(c) {
                Some(Mapped::To(m)) => {
                    px[0] = (m[0].clamp(0.0, 1.0) * 255.0).round() as u8;
                    px[1] = (m[1].clamp(0.0, 1.0) * 255.0).round() as u8;
                    px[2] = (m[2].clamp(0.0, 1.0) * 255.0).round() as u8;
                }
                Some(Mapped::Clear) => {
                    // Allocated on the first cleared pixel, so an image with no
                    // "no colour" rule against it costs nothing extra.
                    alpha.get_or_insert_with(|| vec![255u8; rgb.len() / 3])[i] = 0;
                }
                None => {}
            }
        }
        (out, alpha)
    }

    /// Mask Images: an 8-bit `/SMask`, 0 wherever the pixel matched.
    ///
    /// The samples are never rewritten — only alpha is added — so the mask can
    /// be lifted later by deleting one dictionary entry, and a JPEG is not
    /// re-compressed for the privilege.
    fn build_smask(&self, dict: &Dictionary, src: &Raster) -> Option<Stream> {
        let mut alpha: Vec<u8> = Vec::with_capacity((src.w * src.h) as usize);
        for px in src.rgb.chunks_exact(3) {
            let c = [px[0] as f64 / 255.0, px[1] as f64 / 255.0, px[2] as f64 / 255.0];
            alpha.push(if self.o.masks(c) { 0 } else { 255 });
        }
        self.smask_stream(dict, src.w, src.h, alpha)
    }

    /// An alpha channel as an image XObject, ready to hang off `/SMask`.
    ///
    /// `None` when nothing is actually transparent — an all-opaque soft mask is
    /// a megabyte of nothing, and adding one would make an untouched image look
    /// processed.
    fn smask_stream(&self, dict: &Dictionary, w: u32, h: u32, mut alpha: Vec<u8>) -> Option<Stream> {
        if alpha.iter().all(|a| *a == 255) {
            return None;
        }
        // An /SMask already on the image is honoured rather than thrown away:
        // clearing a colour must not also un-mask what was transparent before.
        if let Some(Object::Stream(prev)) = dget(self.doc, dict, b"SMask") {
            if let Some(old) = decode_gray(self.doc, prev) {
                if old.len() == alpha.len() {
                    for (a, o) in alpha.iter_mut().zip(old) {
                        *a = ((*a as u16 * o as u16) / 255) as u8;
                    }
                }
            }
        }
        let mut s = Stream::new(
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
        let _ = s.compress();
        Some(s)
    }

    /// Samples → 8-bit RGB. A thin forward so the walk reads as it did; the work
    /// is a free function because the inventory decodes images too, and it has
    /// no `Ctx` and no options to decode against.
    fn decode_image(&self, dict: &Dictionary, content: &[u8]) -> Option<Raster> {
        decode_image(self.doc, dict, content)
    }
}

/// Decode an image XObject stream into 8-bit sRGB pixels (`(width, height, rgb)`).
/// Shared with `optimize.rs` so multi-filter chains and CMYK/YCCK JPEGs share one decoder.
pub(crate) fn decode_image_rgb(doc: &Document, dict: &Dictionary, content: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let r = decode_image(doc, dict, content)?;
    Some((r.w, r.h, r.rgb))
}

/// Samples → 8-bit RGB, for the encodings that can be read back.
fn decode_image(doc: &Document, dict: &Dictionary, content: &[u8]) -> Option<Raster> {
    let w = dget(doc, dict, b"Width").and_then(as_num)? as u32;
    let h = dget(doc, dict, b"Height").and_then(as_num)? as u32;
    if w == 0 || h == 0 || (w as u64 * h as u64) > 80_000_000 {
        return None;
    }
    // `/Filter` is a *chain*, in decoding order, and the image codec is the
    // last link. Real drawings ship `[/FlateDecode /DCTDecode]` and
    // `[/FlateDecode /ASCII85Decode]` all the time — a JPEG that has been
    // Flate-wrapped on the way in. Handing the still-compressed bytes to a
    // JPEG decoder fails, and the image is then counted as an encoding we
    // cannot read when in fact we can: on the sample drawing set, every
    // single raster on the sheet.
    let filters = filter_chain(dict);
    let (codec, pre) = match filters.split_last() {
        Some((c, p)) => (c.as_slice(), p),
        None => (&b""[..], &[] as &[Vec<u8>]),
    };
    if matches!(codec, b"JPXDecode" | b"JBIG2Decode") {
        return None;
    }
    if matches!(codec, b"CCITTFaxDecode" | b"CCF") {
        let raw = decode_byte_filters(dict, content, pre)?;
        let parms = dict.get(b"DecodeParms").or_else(|_| dict.get(b"DP")).ok();
        let ccitt_parm = parm_at(parms, filters.len() - 1);
        return decode_ccitt_fax(doc, dict, &raw, w, h, ccitt_parm.as_ref());
    }
    if matches!(codec, b"DCTDecode" | b"DCT") {
        let raw = decode_byte_filters(dict, content, pre)?;
        let parms = dict.get(b"DecodeParms").or_else(|_| dict.get(b"DP")).ok();
        let dct_parm = parm_at(parms, filters.len() - 1);
        return decode_jpeg_raster(doc, dict, &raw, dct_parm.as_ref());
    }
    let data = decode_byte_filters(dict, content, &filters)?;

    let bpc = dget(doc, dict, b"BitsPerComponent").and_then(as_num).unwrap_or(8.0) as u32;
    let cs_obj = dict.get(b"ColorSpace").ok()?.clone();
    let cs = parse_cs(doc, &cs_obj, &Dictionary::new(), 0);
    let n = cs.comps();
    if n == 0 {
        return None;
    }
    if n > 1 && bpc != 8 {
        return None;
    }
    if !matches!(bpc, 1 | 2 | 4 | 8) {
        return None;
    }
    // /Decode reversing a single-channel image is the one form common enough
    // to matter (1-bit scans written black-is-one).
    let invert = nums(doc, dget(doc, dict, b"Decode"))
        .map(|d| d.len() >= 2 && d[0] > d[1])
        .unwrap_or(false);

    let max = ((1u32 << bpc) - 1) as f64;
    let row_bits = w as usize * n * bpc as usize;
    let stride = (row_bits + 7) / 8;
    if data.len() < stride * h as usize {
        return None;
    }
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    let mut comps = vec![0f64; n];
    for y in 0..h as usize {
        let row = &data[y * stride..];
        for x in 0..w as usize {
            for (ci, comp) in comps.iter_mut().enumerate() {
                let idx = x * n + ci;
                let raw = read_sample(row, idx, bpc) as f64;
                let raw = if invert { max - raw } else { raw };
                // An Indexed space wants the palette index itself, not a
                // fraction of it; everything else wants 0..1.
                *comp = if matches!(cs, Cs::Indexed(..)) { raw } else { raw / max };
            }
            let c = cs.to_rgb(&comps).unwrap_or([0.0, 0.0, 0.0]);
            rgb.push((c[0].clamp(0.0, 1.0) * 255.0).round() as u8);
            rgb.push((c[1].clamp(0.0, 1.0) * 255.0).round() as u8);
            rgb.push((c[2].clamp(0.0, 1.0) * 255.0).round() as u8);
        }
    }
    Some(Raster { w, h, rgb, jpeg: false })
}

/// Check if a JPEG byte stream already includes an Adobe APP14 (`FF EE ... "Adobe"`) marker.
fn jpeg_has_adobe_app14(bytes: &[u8]) -> bool {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return false;
    }
    let mut i = 2usize;
    while i + 3 < bytes.len() {
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        // Start of Scan or End of Image — no more metadata headers follow.
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        // Standalone markers without a length field
        if matches!(marker, 0x00 | 0x01 | 0xD0..=0xD8) {
            continue;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }
        if marker == 0xEE && seg_len >= 14 && &bytes[i + 2..i + 7] == b"Adobe" {
            return true;
        }
        i += seg_len;
    }
    false
}

/// Decode a `DCTDecode` JPEG stream — including 4-component CMYK/YCCK JPEGs
/// (injecting an Adobe APP14 header when a PDF `/DeviceCMYK` JPEG omits it)
/// and honouring `/Decode` inversion on Gray/RGB JPEGs.
fn decode_jpeg_raster(
    doc: &Document,
    dict: &Dictionary,
    raw: &[u8],
    parm_obj: Option<&Object>,
) -> Option<Raster> {
    let is_cmyk = dict
        .get(b"ColorSpace")
        .ok()
        .map(|o| matches!(parse_cs(doc, o, &Dictionary::new(), 0), Cs::Cmyk))
        .unwrap_or(false);

    let patched: Option<Vec<u8>> = if is_cmyk && raw.len() >= 2 && raw[0] == 0xFF && raw[1] == 0xD8 && !jpeg_has_adobe_app14(raw) {
        let parm_dict = parm_obj.and_then(|o| match o {
            Object::Dictionary(d) => Some(d),
            Object::Reference(id) => doc.get_object(*id).ok().and_then(|x| x.as_dict().ok()),
            _ => None,
        });
        // ISO 32000 Table 13: default ColorTransform is 0 (raw CMYK) for 4-component streams.
        let ct = parm_dict
            .and_then(|d| dget(doc, d, b"ColorTransform").and_then(as_num))
            .map(|n| n as i32)
            .unwrap_or(0);
        // Adobe APP14 transform: 0 = CMYK, 2 = YCCK.
        let adobe_transform: u8 = if ct != 0 { 2 } else { 0 };
        let mut buf = Vec::with_capacity(raw.len() + 16);
        buf.extend_from_slice(&raw[..2]);
        buf.extend_from_slice(&[
            0xFF, 0xEE, 0x00, 0x0E, b'A', b'd', b'o', b'b', b'e', 0x00, 0x64, 0x00, 0x00, 0x00, 0x00,
            adobe_transform,
        ]);
        buf.extend_from_slice(&raw[2..]);
        Some(buf)
    } else {
        None
    };

    let bytes = patched.as_deref().unwrap_or(raw);
    let img = image::load_from_memory_with_format(bytes, image::ImageFormat::Jpeg).ok()?;
    let rgb_img = img.to_rgb8();
    let (w, h) = (rgb_img.width(), rgb_img.height());
    let mut rgb = rgb_img.into_raw();

    let decode_invert = nums(doc, dget(doc, dict, b"Decode"))
        .map(|d| d.len() >= 2 && d[0] > d[1])
        .unwrap_or(false);
    // Note: Adobe CMYK/YCCK JPEGs in PDF carry `/Decode [1 0 1 0 1 0 1 0]` to
    // match inverted CMYK convention, which `zune-jpeg` already applies.
    if !is_cmyk && decode_invert {
        for b in &mut rgb {
            *b = 255 - *b;
        }
    }
    Some(Raster { w, h, rgb, jpeg: true })
}

/// Pure-Rust CCITT Group 3 (1D) and Group 4 (2D) fax decoder for 1-bit scanned
/// engineering drawings (`/Filter /CCITTFaxDecode` / `/CCF`).
fn decode_ccitt_fax(
    doc: &Document,
    dict: &Dictionary,
    raw: &[u8],
    w: u32,
    h: u32,
    parm_obj: Option<&Object>,
) -> Option<Raster> {
    use fax::{maps, BitReader, ByteReader, Color};

    let parm_dict = parm_obj.and_then(|o| match o {
        Object::Dictionary(d) => Some(d),
        Object::Reference(id) => doc.get_object(*id).ok().and_then(|x| x.as_dict().ok()),
        _ => None,
    });
    let k = parm_dict
        .and_then(|d| dget(doc, d, b"K").and_then(as_num))
        .map(|n| n as i32)
        .unwrap_or(0);
    let cols = parm_dict
        .and_then(|d| dget(doc, d, b"Columns").and_then(as_num))
        .map(|n| n as u32)
        .unwrap_or(w);
    let black_is_1 = parm_dict
        .and_then(|d| dget(doc, d, b"BlackIs1").and_then(|o| o.as_bool().ok()))
        .unwrap_or(false);
    let end_of_line = parm_dict
        .and_then(|d| dget(doc, d, b"EndOfLine").and_then(|o| o.as_bool().ok()))
        .unwrap_or(false);
    let byte_align = parm_dict
        .and_then(|d| dget(doc, d, b"EncodedByteAlign").and_then(|o| o.as_bool().ok()))
        .unwrap_or(false);

    if cols == 0 || cols > u16::MAX as u32 || h > u16::MAX as u32 {
        return None;
    }
    let decode_invert = nums(doc, dget(doc, dict, b"Decode"))
        .map(|d| d.len() >= 2 && d[0] > d[1])
        .unwrap_or(false);
    // In PDF ISO 32000 Table 11, BlackIs1=false means White->1 (255) & Black->0 (0).
    let invert = black_is_1 ^ decode_invert;
    let bg = if invert { 0u8 } else { 255u8 };

    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    let mut rows_decoded = 0usize;

    let mut push_transitions = |transitions: &[u16]| {
        if rows_decoded >= h as usize {
            return;
        }
        let mut emitted = 0usize;
        for c in fax::decoder::pels(transitions, cols as u16).take(w as usize) {
            let v = if matches!(c, Color::White) ^ invert { 255u8 } else { 0u8 };
            rgb.push(v);
            rgb.push(v);
            rgb.push(v);
            emitted += 1;
        }
        while emitted < w as usize {
            rgb.push(bg);
            rgb.push(bg);
            rgb.push(bg);
            emitted += 1;
        }
        rows_decoded += 1;
    };

    if k < 0 {
        // Group 4 (pure 2D) — standard encoding for 1-bit scanned engineering sheets.
        fax::decoder::decode_g4(raw.iter().copied(), cols as u16, Some(h as u16), |line| {
            push_transitions(line);
        })?;
    } else if k == 0 {
        // Group 3 1D: either EOL-delimited (`EndOfLine: true` / leading EOL) or bare PDF rows.
        let starts_with_eol = raw.len() >= 2 && (u16::from_be_bytes([raw[0], raw[1]]) >> 7) == 0;
        if end_of_line || starts_with_eol {
            let _ = fax::decoder::decode_g3(raw.iter().copied(), |line| {
                push_transitions(line);
            });
        } else {
            let mut reader = ByteReader::new(raw.iter().copied().map(Ok::<u8, std::convert::Infallible>)).ok()?;
            let mut transitions: Vec<u16> = Vec::with_capacity(64);
            for _ in 0..h {
                transitions.clear();
                let mut x = 0u16;
                let mut color = Color::White;
                while x < cols as u16 {
                    let mut run = 0u16;
                    loop {
                        let part = match color {
                            Color::White => maps::white::decode(&mut reader),
                            Color::Black => maps::black::decode(&mut reader),
                        };
                        let Some(n) = part else { break };
                        run = run.saturating_add(n);
                        if n < 64 {
                            break;
                        }
                    }
                    x = x.saturating_add(run).min(cols as u16);
                    transitions.push(x);
                    color = !color;
                }
                if byte_align {
                    let rem = reader.bits_to_byte_boundary();
                    if rem > 0 {
                        let _ = reader.consume(rem);
                    }
                }
                push_transitions(&transitions);
            }
        }
    } else {
        // Mixed 1D/2D Group 3 (K > 0) — rare legacy fax; leave untouched.
        return None;
    }

    if rows_decoded == 0 {
        return None;
    }
    while rows_decoded < h as usize {
        for _ in 0..w {
            rgb.push(bg);
            rgb.push(bg);
            rgb.push(bg);
        }
        rows_decoded += 1;
    }
    Some(Raster { w, h, rgb, jpeg: false })
}

/// `/Filter` as a list, however it was written.
fn filter_chain(dict: &Dictionary) -> Vec<Vec<u8>> {
    match dict.get(b"Filter") {
        Ok(Object::Name(n)) => vec![n.clone()],
        Ok(Object::Array(a)) => a.iter().filter_map(|o| o.as_name().ok().map(|n| n.to_vec())).collect(),
        _ => Vec::new(),
    }
}

/// Run a run of *byte* filters, in decoding order.
///
/// Not `Stream::get_plain_content`, which walks the whole `/Filter` array and
/// gives up the moment it meets an image codec — and which reads `/DecodeParms`
/// only in its dictionary form, so a chain's per-filter parameters (the Flate
/// predictor among them) are lost.
fn decode_byte_filters(dict: &Dictionary, content: &[u8], filters: &[Vec<u8>]) -> Option<Vec<u8>> {
    let mut data = content.to_vec();
    let parms = dict.get(b"DecodeParms").or_else(|_| dict.get(b"DP")).ok();
    for (i, f) in filters.iter().enumerate() {
        data = match f.as_slice() {
            b"FlateDecode" | b"Fl" | b"LZWDecode" | b"LZW" | b"ASCII85Decode" | b"A85" => {
                let mut d = Dictionary::new();
                d.set("Filter", Object::Name(expand_filter_name(f)));
                if let Some(p) = parm_at(parms, i) {
                    d.set("DecodeParms", p);
                }
                Stream::new(d, data).decompressed_content().ok()?
            }
            b"ASCIIHexDecode" | b"AHx" => hex_decode(&data),
            b"RunLengthDecode" | b"RL" => rle_decode(&data),
            _ => return None,
        };
    }
    Some(data)
}

fn expand_filter_name(f: &[u8]) -> Vec<u8> {
    match f {
        b"Fl" => b"FlateDecode".to_vec(),
        b"LZW" => b"LZWDecode".to_vec(),
        b"A85" => b"ASCII85Decode".to_vec(),
        other => other.to_vec(),
    }
}

/// The `/DecodeParms` entry belonging to filter `i` — one dictionary for a
/// single filter, an array parallel to `/Filter` for a chain.
fn parm_at(parms: Option<&Object>, i: usize) -> Option<Object> {
    match parms? {
        Object::Dictionary(d) if i == 0 => Some(Object::Dictionary(d.clone())),
        Object::Array(a) => match a.get(i) {
            Some(Object::Dictionary(d)) => Some(Object::Dictionary(d.clone())),
            _ => None,
        },
        _ => None,
    }
}

fn hex_decode(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() / 2);
    let mut hi: Option<u8> = None;
    for b in data {
        if *b == b'>' {
            break;
        }
        let v = match b {
            b'0'..=b'9' => b - b'0',
            b'a'..=b'f' => b - b'a' + 10,
            b'A'..=b'F' => b - b'A' + 10,
            _ => continue,
        };
        match hi.take() {
            Some(h) => out.push(h << 4 | v),
            None => hi = Some(v),
        }
    }
    // An odd number of digits is padded with a trailing zero, per ISO 32000.
    if let Some(h) = hi {
        out.push(h << 4);
    }
    out
}

fn rle_decode(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() * 2);
    let mut i = 0;
    while i < data.len() {
        let n = data[i] as usize;
        i += 1;
        if n == 128 {
            break;
        }
        if n < 128 {
            let end = (i + n + 1).min(data.len());
            out.extend_from_slice(&data[i..end]);
            i = end;
        } else if i < data.len() {
            out.extend(std::iter::repeat(data[i]).take(257 - n));
            i += 1;
        }
    }
    out
}

/// One sample out of a packed row.
fn read_sample(row: &[u8], index: usize, bpc: u32) -> u32 {
    match bpc {
        8 => row.get(index).copied().unwrap_or(0) as u32,
        1 | 2 | 4 => {
            let per = 8 / bpc as usize;
            let byte = row.get(index / per).copied().unwrap_or(0) as u32;
            let shift = 8 - bpc as usize * (index % per + 1);
            (byte >> shift) & ((1 << bpc) - 1)
        }
        _ => 0,
    }
}

/// An existing `/SMask`'s alpha, so masking can be combined with it.
fn decode_gray(doc: &Document, s: &Stream) -> Option<Vec<u8>> {
    let w = dget(doc, &s.dict, b"Width").and_then(as_num)? as usize;
    let h = dget(doc, &s.dict, b"Height").and_then(as_num)? as usize;
    let bpc = dget(doc, &s.dict, b"BitsPerComponent").and_then(as_num).unwrap_or(8.0) as u32;
    let data = decode_byte_filters(&s.dict, &s.content, &filter_chain(&s.dict))?;
    let stride = (w * bpc as usize + 7) / 8;
    if data.len() < stride * h {
        return None;
    }
    let max = ((1u32 << bpc) - 1) as f64;
    let mut out = Vec::with_capacity(w * h);
    for y in 0..h {
        let row = &data[y * stride..];
        for x in 0..w {
            out.push(((read_sample(row, x, bpc) as f64 / max) * 255.0).round() as u8);
        }
    }
    Some(out)
}

/// Re-encode processed pixels, picking the smallest honest representation.
///
/// Black and White comes back as 1 bit per pixel — a scanned A1 sheet is 25MB as
/// RGB and a few hundred KB as a bitonal — and greyscale as one channel. A JPEG
/// source is re-encoded as a JPEG, because turning a 400KB photograph into a
/// 12MB Flate raster to change its hue is not a trade anyone would take.
fn encode_image(dict: &Dictionary, src: &Raster, rgb: &[u8], mode: &str) -> Option<Stream> {
    let mut nd = dict.clone();
    for k in [b"Filter".as_slice(), b"DecodeParms".as_slice(), b"Decode".as_slice(), b"ColorSpace".as_slice()] {
        nd.remove(k);
    }
    nd.set("Type", Object::Name(b"XObject".to_vec()));
    nd.set("Subtype", Object::Name(b"Image".to_vec()));
    nd.set("Width", src.w as i64);
    nd.set("Height", src.h as i64);

    let gray = mode == "grayscale" || mode == "blackAndWhite";

    if mode == "blackAndWhite" {
        // One bit each, packed; the pixels are already 0 or 255.
        let stride = (src.w as usize + 7) / 8;
        let mut bits = vec![0u8; stride * src.h as usize];
        for y in 0..src.h as usize {
            for x in 0..src.w as usize {
                if rgb[(y * src.w as usize + x) * 3] >= 128 {
                    bits[y * stride + x / 8] |= 0x80 >> (x % 8);
                }
            }
        }
        nd.set("ColorSpace", Object::Name(b"DeviceGray".to_vec()));
        nd.set("BitsPerComponent", 1i64);
        let mut s = Stream::new(nd, bits);
        let _ = s.compress();
        return Some(s);
    }

    let samples: Vec<u8> = if gray { rgb.iter().step_by(3).copied().collect() } else { rgb.to_vec() };
    nd.set("ColorSpace", Object::Name(if gray { b"DeviceGray".to_vec() } else { b"DeviceRGB".to_vec() }));
    nd.set("BitsPerComponent", 8i64);

    if src.jpeg {
        use image::ImageEncoder;
        let mut buf: Vec<u8> = Vec::new();
        // A substitution replaces a colour with an exact one, and a second
        // generation of JPEG at 88 puts a ring of near-misses back around every
        // edge it just cleaned up — the very thing that makes matching pixels
        // hard. The other modes move every colour anyway, so 88 costs them
        // nothing visible.
        let q = if mode == "modifyImages" { 95 } else { 88 };
        let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, q);
        let kind = if gray { image::ExtendedColorType::L8 } else { image::ExtendedColorType::Rgb8 };
        if enc.write_image(&samples, src.w, src.h, kind).is_ok() {
            nd.set("Filter", Object::Name(b"DCTDecode".to_vec()));
            nd.set("Length", buf.len() as i64);
            return Some(Stream::new(nd, buf));
        }
    }
    let mut s = Stream::new(nd, samples);
    let _ = s.compress();
    Some(s)
}

impl<'a> Ctx<'a> {
    /// An inline image (`BI … ID … EI`). Same treatment, in miniature: they are
    /// small by construction, so they are always decoded raw.
    fn inline_image(&mut self, op: &Operation) -> Operation {
        if !self.o.does_images() {
            return op.clone();
        }
        let Some(Object::Stream(s)) = op.operands.first() else { return op.clone() };
        let dict = expand_inline_keys(&s.dict);
        let Some(src) = self.decode_image(&dict, &s.content) else {
            self.stats.images_skipped += 1;
            return op.clone();
        };
        if self.o.mode == "mask" {
            // An inline image has nowhere to hang an /SMask.
            self.stats.images_skipped += 1;
            return op.clone();
        }
        // The alpha half is dropped: an inline image cannot carry an /SMask
        // (ISO 32000 §8.9.7), so "no colour" has nowhere to go and those pixels
        // keep the colour they had rather than being guessed at. Inline images
        // are thumbnail-sized by construction, so this is a corner of a corner.
        let (out, cleared) = self.map_pixels(&src.rgb);
        if cleared.is_some() {
            self.stats.images_skipped += 1;
        }
        let Some(mut ns) = encode_image(&dict, &Raster { jpeg: false, ..src }, &out, &self.o.mode) else {
            self.stats.images_skipped += 1;
            return op.clone();
        };
        // Back to the abbreviations an inline image dictionary uses.
        ns.dict = contract_inline_keys(&ns.dict);
        self.stats.images += 1;
        Operation::new("BI", vec![Object::Stream(ns)])
    }
}

/// Inline-image abbreviations (`/W`, `/H`, `/BPC`, …) spelled out, so one
/// decoder serves both forms.
fn expand_inline_keys(d: &Dictionary) -> Dictionary {
    const MAP: [(&[u8], &str); 7] = [
        (b"W", "Width"),
        (b"H", "Height"),
        (b"BPC", "BitsPerComponent"),
        (b"CS", "ColorSpace"),
        (b"F", "Filter"),
        (b"D", "Decode"),
        (b"DP", "DecodeParms"),
    ];
    let mut out = Dictionary::new();
    for (k, v) in d.iter() {
        let long = MAP.iter().find(|(a, _)| *a == k.as_slice()).map(|(_, b)| b.as_bytes().to_vec());
        out.set(long.unwrap_or_else(|| k.clone()), expand_inline_value(v));
    }
    out
}

/// `/CS /RGB` and friends — the colour-space names have short forms too.
fn expand_inline_value(o: &Object) -> Object {
    match o {
        Object::Name(n) => Object::Name(
            match n.as_slice() {
                b"G" => b"DeviceGray".to_vec(),
                b"RGB" => b"DeviceRGB".to_vec(),
                b"CMYK" => b"DeviceCMYK".to_vec(),
                b"I" => b"Indexed".to_vec(),
                b"AHx" => b"ASCIIHexDecode".to_vec(),
                b"A85" => b"ASCII85Decode".to_vec(),
                b"LZW" => b"LZWDecode".to_vec(),
                b"Fl" => b"FlateDecode".to_vec(),
                b"RL" => b"RunLengthDecode".to_vec(),
                b"CCF" => b"CCITTFaxDecode".to_vec(),
                b"DCT" => b"DCTDecode".to_vec(),
                other => other.to_vec(),
            },
        ),
        other => other.clone(),
    }
}

fn contract_inline_keys(d: &Dictionary) -> Dictionary {
    const MAP: [(&[u8], &str); 7] = [
        (b"Width", "W"),
        (b"Height", "H"),
        (b"BitsPerComponent", "BPC"),
        (b"ColorSpace", "CS"),
        (b"Filter", "F"),
        (b"Decode", "D"),
        (b"DecodeParms", "DP"),
    ];
    let mut out = Dictionary::new();
    for (k, v) in d.iter() {
        // /Type, /Subtype and /Length have no place in an inline dictionary.
        if matches!(k.as_slice(), b"Type" | b"Subtype" | b"Length") {
            continue;
        }
        let short = MAP.iter().find(|(a, _)| *a == k.as_slice()).map(|(_, b)| b.as_bytes().to_vec());
        out.set(short.unwrap_or_else(|| k.clone()), v.clone());
    }
    out
}

// ------------------------------------------------------------------- entry ---

fn page_ids(doc: &Document, pages: &[u32]) -> Vec<ObjectId> {
    let map: BTreeMap<u32, ObjectId> = doc.get_pages();
    pages.iter().filter_map(|p| map.get(&(p + 1)).copied()).collect()
}

/// Run `opts` over `pages` (0-based) of `doc`, in place.
pub fn process(doc: &mut Document, pages: &[u32], opts: &ColorOptions) -> Result<ColorStats, String> {
    let ids = page_ids(doc, pages);
    if ids.is_empty() {
        return Err("no such page".into());
    }
    let mut stats = ColorStats::default();
    // One `seen` set across every page: a title block form or a company logo is
    // shared by the whole set, and processing it once per page would apply the
    // transform 296 times over.
    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut rewrites: Vec<(ObjectId, Vec<u8>)> = Vec::new();
    let mut pend = Pending::default();

    for page_id in &ids {
        let res = crate::content_edit::page_resources(doc, *page_id).unwrap_or_default();
        let ops = crate::content::page_operations(doc, *page_id)?;
        let mut ctx = Ctx { doc, o: opts, pend: std::mem::take(&mut pend), seen: std::mem::take(&mut seen), stats: std::mem::take(&mut stats) };
        let out = ctx.walk(&ops, &res, 0);
        pend = ctx.pend;
        seen = ctx.seen;
        stats = ctx.stats;
        rewrites.push((*page_id, crate::content::encode(out)?));
    }

    for (id, obj) in pend.objects {
        doc.objects.insert(id, obj);
    }
    for (id, stream) in pend.images {
        doc.objects.insert(id, Object::Stream(stream));
    }
    for (id, smask) in pend.smasks {
        let sid = doc.add_object(Object::Stream(smask));
        doc.max_id = doc.max_id.max(sid.0);
        if let Ok(Object::Stream(s)) = doc.get_object_mut(id) {
            s.dict.set("SMask", Object::Reference(sid));
        }
    }
    for (page_id, content) in rewrites {
        crate::pdf::replace_page_content(doc, page_id, content);
    }
    Ok(stats)
}

// ----------------------------------------------------------- the inventory ---

/// One colour the page paints in, how often, and what it is used for.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorUse {
    pub color: String,
    pub count: usize,
    /// "fill", "line", "fill and line", "gradient" — so a colour can be told
    /// apart from the others in a list rather than guessed at from a swatch.
    pub usage: String,
}

/// What a page is painted with, as Modify Colors needs to describe it.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Inventory {
    pub colors: Vec<ColorUse>,
    /// Raster images drawn on the page. Their colours are not in `colors` —
    /// `colors` is read from the content stream, and an image has none there.
    /// The count is the answer to "the red I can see is not in this list".
    pub images: usize,
    /// The commonest colours *inside* those images, and only when the caller
    /// asked: filling this means decoding every raster on the sheet, which on a
    /// set of 18-megapixel scans is seconds, not milliseconds. Plain Modify
    /// Colors never asks — it cannot change a pixel, so offering pixel colours
    /// would be offering rules that do nothing. Experimental Modify Colors
    /// cannot work without it, since a colour you cannot name is a colour you
    /// cannot replace.
    #[serde(default)]
    pub image_colors: Vec<ColorUse>,
}

/// Every distinct colour a page's vector content uses, commonest first.
///
/// Modify Colors offers this list rather than a colour picker, which is the
/// whole reason it is usable: you pick the grey the draughtsman used, not the
/// grey you think they used. It is read from the **content stream**, never from
/// the rendered page — on screen an anti-aliased or translucent edge is a blend
/// of colours that were never in the file, and picking one of those matches
/// nothing.
///
/// Follows forms, tiling patterns and shadings, because a colour that is only
/// reachable through one of those is exactly the colour a user cannot find by
/// any other means.
pub fn inventory(doc: &Document, page: u32, limit: usize, image_colors: bool) -> Result<Inventory, String> {
    let ids = page_ids(doc, &[page]);
    let page_id = *ids.first().ok_or("no such page")?;
    let res = crate::content_edit::page_resources(doc, page_id).unwrap_or_default();
    let ops = crate::content::page_operations(doc, page_id)?;
    let mut acc = Acc::default();
    let mut seen: HashSet<ObjectId> = HashSet::new();
    collect(doc, &ops, &res, &mut acc, &mut seen, 0);
    let palette = if image_colors { image_palette(doc, &acc, IMAGE_COLOR_LIMIT) } else { Vec::new() };
    let mut found: Vec<Found> = acc.found;
    found.sort_by(|a, b| b.count.cmp(&a.count));
    found.truncate(limit.max(1));
    Ok(Inventory {
        image_colors: palette,
        colors: found
            .into_iter()
            .map(|f| ColorUse {
                color: f.color,
                count: f.count,
                usage: match (f.fill, f.stroke, f.other) {
                    (_, _, Some(o)) => o.to_string(),
                    (true, true, _) => "fill and line".into(),
                    (false, true, _) => "line".into(),
                    _ => "fill".into(),
                },
            })
            .collect(),
        images: acc.images,
    })
}

struct Found {
    color: String,
    count: usize,
    fill: bool,
    stroke: bool,
    other: Option<&'static str>,
}

#[derive(Default)]
struct Acc {
    found: Vec<Found>,
    images: usize,
    /// The distinct image XObjects behind those placements — a logo drawn four
    /// times is four `images` but one thing to decode.
    image_ids: Vec<ObjectId>,
    /// Inline images, which have no id to dedupe by, already expanded out of
    /// their abbreviated keys.
    inline_images: Vec<(Dictionary, Vec<u8>)>,
}

impl Acc {
    fn note(&mut self, c: [f64; 3], is_stroke: bool, other: Option<&'static str>) {
        let hex = rgb_hex(c);
        match self.found.iter_mut().find(|f| f.color == hex) {
            Some(f) => {
                f.count += 1;
                if is_stroke {
                    f.stroke = true;
                } else {
                    f.fill = true;
                }
                if f.other.is_none() {
                    f.other = other;
                }
            }
            None => self.found.push(Found { color: hex, count: 1, fill: !is_stroke, stroke: is_stroke, other }),
        }
    }
}

/// Walk a stream, attributing each colour to the marks **actually painted** with it.
///
/// Deliberately not counted at the colour operator. `1 0 0 rg` says what the next
/// mark *would* be painted in, not that anything is painted at all — and a page
/// can set a colour thousands of times and paint nothing with it. Page 2 of the
/// sample drawing set is exactly that: a scan, over which sits an invisible
/// vector layer of 8,837 paths that are built and then discarded with `n`, plus
/// an OCR text layer in render mode 3. Counting colour operators offered a red
/// that cannot be seen, cannot be selected and cannot be changed, while the red
/// the user could actually see — inside the raster — was not in the list at all.
/// That is the worst thing a "pick the colour that is there" list can do.
fn collect(doc: &Document, ops: &[Operation], res: &Dictionary, acc: &mut Acc, seen: &mut HashSet<ObjectId>, depth: u32) {
    if depth > 8 {
        return;
    }
    let mut fill = ColorState::default();
    let mut stroke = ColorState::default();
    let mut fill_rgb: Option<[f64; 3]> = Some([0.0, 0.0, 0.0]);
    let mut stroke_rgb: Option<[f64; 3]> = Some([0.0, 0.0, 0.0]);
    let mut tr: i64 = 0;
    let mut stack: Vec<(ColorState, ColorState, Option<[f64; 3]>, Option<[f64; 3]>, i64)> = Vec::new();
    for op in ops {
        match op.operator.as_str() {
            "q" => stack.push((fill.clone(), stroke.clone(), fill_rgb, stroke_rgb, tr)),
            "Q" => {
                if let Some((f, s, fr, sr, t)) = stack.pop() {
                    fill = f;
                    stroke = s;
                    fill_rgb = fr;
                    stroke_rgb = sr;
                    tr = t;
                }
            }
            "cs" | "CS" => {
                let is_stroke = op.operator == "CS";
                let st = if is_stroke { &mut stroke } else { &mut fill };
                if let Some(o) = op.operands.first() {
                    st.cs = parse_cs(doc, o, res, 0);
                }
                // A colour space change leaves the colour undefined until the
                // next `sc`/`scn`, which is what the spec says and what stops a
                // stale colour being attributed to the next mark.
                if is_stroke {
                    stroke_rgb = None;
                } else {
                    fill_rgb = None;
                }
            }
            "g" | "G" | "rg" | "RG" | "k" | "K" => {
                let is_stroke = op.operator.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                let space = match op.operator.to_ascii_lowercase().as_str() {
                    "g" => Cs::Gray,
                    "rg" => Cs::Rgb,
                    _ => Cs::Cmyk,
                };
                let v: Vec<f64> = op.operands.iter().filter_map(as_num).collect();
                let c = space.to_rgb(&v);
                if is_stroke {
                    stroke.cs = space;
                    stroke_rgb = c;
                } else {
                    fill.cs = space;
                    fill_rgb = c;
                }
            }
            "sc" | "scn" | "SC" | "SCN" => {
                let is_stroke = op.operator.starts_with('S');
                let v: Vec<f64> = op.operands.iter().filter_map(as_num).collect();
                let st = if is_stroke { &stroke } else { &fill };
                let c = st.cs.to_rgb(&v);
                if c.is_none() {
                    if let Some(Object::Name(n)) = op.operands.iter().find(|o| matches!(o, Object::Name(_))) {
                        // A pattern colour: its own content or gradient is where
                        // the colours actually are.
                        collect_pattern(doc, n, res, acc, seen, depth);
                    }
                }
                if is_stroke {
                    stroke_rgb = c;
                } else {
                    fill_rgb = c;
                }
            }
            "Tr" => tr = op.operands.first().and_then(as_num).unwrap_or(0.0) as i64,
            "f" | "F" | "f*" => {
                if let Some(c) = fill_rgb {
                    acc.note(c, false, None);
                }
            }
            "S" | "s" => {
                if let Some(c) = stroke_rgb {
                    acc.note(c, true, None);
                }
            }
            "B" | "B*" | "b" | "b*" => {
                if let Some(c) = fill_rgb {
                    acc.note(c, false, None);
                }
                if let Some(c) = stroke_rgb {
                    acc.note(c, true, None);
                }
            }
            // Mode 3 and 7 paint nothing; 0/4 fill, 1/5 stroke, 2/6 both.
            "Tj" | "TJ" | "'" | "\"" => match tr % 4 {
                0 => {
                    if let Some(c) = fill_rgb {
                        acc.note(c, false, None);
                    }
                }
                1 => {
                    if let Some(c) = stroke_rgb {
                        acc.note(c, true, None);
                    }
                }
                2 => {
                    if let Some(c) = fill_rgb {
                        acc.note(c, false, None);
                    }
                    if let Some(c) = stroke_rgb {
                        acc.note(c, true, None);
                    }
                }
                _ => {}
            },
            "sh" => {
                if let Some(Object::Name(n)) = op.operands.first() {
                    if let Some(id) = res_ref(doc, res, b"Shading", n) {
                        collect_shading(doc, id, acc, seen);
                    }
                }
            }
            "BI" => {
                acc.images += 1;
                if let Some(Object::Stream(st)) = op.operands.first() {
                    if acc.inline_images.len() < MAX_IMAGES_SAMPLED {
                        acc.inline_images.push((expand_inline_keys(&st.dict), st.content.clone()));
                    }
                }
            }
            "Do" => {
                if let Some(Object::Name(n)) = op.operands.first() {
                    let Some(id) = res_ref(doc, res, b"XObject", n) else { continue };
                    let Ok(Object::Stream(s)) = doc.get_object(id) else { continue };
                    let subtype = s.dict.get(b"Subtype").and_then(Object::as_name).unwrap_or(b"");
                    if subtype == b"Image" {
                        // A stencil mask is painted in the current fill colour,
                        // so it is a mark like any other; a real image is not.
                        if s.dict.get(b"ImageMask").ok().and_then(|o| o.as_bool().ok()).unwrap_or(false) {
                            if let Some(c) = fill_rgb {
                                acc.note(c, false, None);
                            }
                        } else {
                            // Counted per *placement*: the same logo drawn four
                            // times is four images as far as "why can I see a red
                            // that is not in this list" goes.
                            acc.images += 1;
                            if !acc.image_ids.contains(&id) {
                                acc.image_ids.push(id);
                            }
                        }
                        continue;
                    }
                    if subtype != b"Form" || !seen.insert(id) {
                        continue;
                    }
                    let inner = match dget(doc, &s.dict, b"Resources") {
                        Some(Object::Dictionary(d)) => d.clone(),
                        _ => res.clone(),
                    };
                    if let Ok(data) = s.get_plain_content() {
                        if let Ok(c) = Content::decode(&data) {
                            collect(doc, &c.operations, &inner, acc, seen, depth + 1);
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

// ------------------------------------------------------- the image palette ---

/// How many distinct rasters to decode for the palette. A drawing sheet has one
/// scan and a title-block logo; a photo album has forty, and decoding forty is a
/// wait with nothing new at the end of it.
const MAX_IMAGES_SAMPLED: usize = 12;
/// Pixels read across all of them. Enough that a colour covering a thousandth of
/// the sheet still lands in a bucket, small enough to stay well under a second.
const SAMPLE_BUDGET: usize = 400_000;
/// How many colours the palette offers. It is a list to pick from, not a census.
const IMAGE_COLOR_LIMIT: usize = 24;
/// Buckets are 32 levels a channel. Finer and JPEG noise splits one ink across
/// a dozen entries; coarser and two greys a draughtsman chose apart merge.
const BUCKET_SHIFT: u32 = 3;
/// Two centroids nearer than this in RGB are the same ink seen through
/// compression, and are merged into the commoner of them.
const MERGE_DIST: f64 = 0.08;
/// How many clusters to carry while merging. Every bucket is compared against
/// each of them, so this is what keeps a 32,768-bucket histogram from turning
/// into a billion distance calculations; the tail it cuts is lighter than
/// anything the floor below would have kept anyway.
const MAX_CLUSTERS: usize = 256;

/// The commonest colours inside the page's rasters, commonest first.
///
/// This is the missing half of "pick the colour that is there". The vector
/// inventory reads operands, which is exact; a raster has no operands, so its
/// colours have to be *measured* — and measured off the samples in the file, not
/// off a rendered page, for the same reason as ever: what a viewer composites is
/// a blend of things that were never in the image.
///
/// Sampled rather than counted. A full census of an 18-megapixel scan is fifty
/// million comparisons to produce a list of eight colours, and every one of those
/// eight is already decided by the first four hundred thousand pixels.
///
/// Reported as bucket **centroids**, so a JPEG's smear of near-identical reds
/// comes back as the one red the draughtsman drew in — which is the value that
/// has to go in the `from` box for the substitution to catch the whole line.
fn image_palette(doc: &Document, acc: &Acc, limit: usize) -> Vec<ColorUse> {
    let mut rasters: Vec<Raster> = Vec::new();
    for id in acc.image_ids.iter().take(MAX_IMAGES_SAMPLED) {
        let Ok(Object::Stream(st)) = doc.get_object(*id) else { continue };
        // A stencil mask paints in the current fill colour, which is already in
        // the vector list; its own samples are a shape, not a colour.
        if st.dict.get(b"ImageMask").ok().and_then(|o| o.as_bool().ok()).unwrap_or(false) {
            continue;
        }
        if let Some(r) = decode_image(doc, &st.dict, &st.content) {
            rasters.push(r);
        }
    }
    for (dict, content) in acc.inline_images.iter().take(MAX_IMAGES_SAMPLED.saturating_sub(rasters.len())) {
        if let Some(r) = decode_image(doc, dict, content) {
            rasters.push(r);
        }
    }
    if rasters.is_empty() {
        return Vec::new();
    }

    let per_image = (SAMPLE_BUDGET / rasters.len()).max(1);
    let mut buckets: HashMap<u32, ([f64; 3], usize, usize)> = HashMap::new();
    let mut sampled = 0usize;
    // Pixels the samples stand for, which is the unit the weights are in — the
    // floor below has to be a share of *this*, not of the sample count.
    let mut covered = 0usize;
    for r in &rasters {
        let px = r.rgb.len() / 3;
        if px == 0 {
            continue;
        }
        // A stride rather than the first N pixels: the top band of a drawing is
        // margin, and reading only that would report a page painted entirely white.
        let stride = (px / per_image).max(1);
        for (i, p) in r.rgb.chunks_exact(3).enumerate() {
            if i % stride != 0 {
                continue;
            }
            let key = ((p[0] as u32) >> BUCKET_SHIFT) << 16 | ((p[1] as u32) >> BUCKET_SHIFT) << 8 | ((p[2] as u32) >> BUCKET_SHIFT);
            let e = buckets.entry(key).or_insert(([0.0; 3], 0, 0));
            e.0[0] += p[0] as f64;
            e.0[1] += p[1] as f64;
            e.0[2] += p[2] as f64;
            e.1 += 1;
            // The share of the whole image each sample stands for, so a thin red
            // line in a big scan is not outranked by a small logo's background.
            e.2 += stride;
            covered += stride;
            sampled += 1;
        }
    }
    if sampled == 0 {
        return Vec::new();
    }

    let mut found: Vec<([f64; 3], usize)> = buckets
        .values()
        .map(|(sum, n, weight)| ([sum[0] / *n as f64 / 255.0, sum[1] / *n as f64 / 255.0, sum[2] / *n as f64 / 255.0], *weight))
        .collect();
    found.sort_by(|a, b| b.1.cmp(&a.1));

    // Clustered *before* anything is dropped. A floor applied to raw buckets
    // throws away the seed of a cluster that is collectively large — an ink
    // spread thinly over a dozen neighbouring buckets by compression is exactly
    // the shape this list exists to recover, and cutting it bucket by bucket
    // leaves its blurred edge standing in for it.
    let mut out: Vec<([f64; 3], usize)> = Vec::new();
    for (c, weight) in found {
        if let Some(e) = out.iter_mut().find(|e| dist(e.0, c) <= MERGE_DIST) {
            // Merged into the *commoner* centroid rather than averaged: the
            // bigger bucket is the ink, the smaller one is its blurred edge, and
            // an average of the two names a colour that is in neither.
            e.1 += weight;
            continue;
        }
        // `found` is heaviest first, so anything arriving after the working set
        // is full is lighter than everything already in it, and would not have
        // survived the floor either.
        if out.len() < MAX_CLUSTERS {
            out.push((c, weight));
        }
    }

    // Below this a cluster is anti-aliasing on the way between two real colours,
    // not an ink of its own. Deliberately a very low bar — one part in twenty
    // thousand of an A1 scan is still a line inches long, and a thin accent is
    // exactly what people come here to recolour. Erring generous shows a few
    // grey blends at the bottom of the list; erring the other way hides the
    // colour they are hunting.
    let floor = (covered / 20_000).max(1);
    out.retain(|(_, weight)| *weight >= floor);
    out.sort_by(|a, b| b.1.cmp(&a.1));
    out.truncate(limit);
    out.into_iter().map(|(c, weight)| ColorUse { color: rgb_hex(c), count: weight, usage: "image".into() }).collect()
}

fn collect_pattern(doc: &Document, name: &[u8], res: &Dictionary, acc: &mut Acc, seen: &mut HashSet<ObjectId>, depth: u32) {
    let Some(id) = res_ref(doc, res, b"Pattern", name) else { return };
    if !seen.insert(id) {
        return;
    }
    match doc.get_object(id) {
        Ok(Object::Stream(s)) => {
            let inner = match dget(doc, &s.dict, b"Resources") {
                Some(Object::Dictionary(d)) => d.clone(),
                _ => res.clone(),
            };
            if let Ok(data) = s.get_plain_content() {
                if let Ok(c) = Content::decode(&data) {
                    collect(doc, &c.operations, &inner, acc, seen, depth + 1);
                }
            }
        }
        Ok(Object::Dictionary(d)) => {
            if let Ok(Object::Reference(sid)) = d.get(b"Shading") {
                collect_shading(doc, *sid, acc, seen);
            }
        }
        _ => {}
    }
}

/// A gradient's colours, sampled along it — the endpoints and the middle, which
/// is what a stitching function's stops sit between.
fn collect_shading(doc: &Document, id: ObjectId, acc: &mut Acc, seen: &mut HashSet<ObjectId>) {
    if !seen.insert(id) {
        return;
    }
    let Ok(obj) = doc.get_object(id) else { return };
    let d = match obj {
        Object::Dictionary(d) => d.clone(),
        Object::Stream(s) => s.dict.clone(),
        _ => return,
    };
    let Some(cs_obj) = d.get(b"ColorSpace").ok().cloned() else { return };
    let cs = parse_cs(doc, &cs_obj, &Dictionary::new(), 0);
    let Some(f) = d.get(b"Function").ok().and_then(|f| parse_func(doc, f)) else { return };
    for step in 0..=4 {
        let t = step as f64 / 4.0;
        if let Some(v) = f.eval(t) {
            if let Some(c) = cs.to_rgb(&v) {
                acc.note(c, false, Some("gradient"));
            }
        }
    }
}
