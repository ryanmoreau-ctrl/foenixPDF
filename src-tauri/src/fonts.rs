//! The fonts markup text is drawn in, in a saved or flattened PDF.
//!
//! Two kinds, because a PDF has two ways of naming a font:
//!
//! * **Helvetica, Times and Courier** are standard-14 fonts. Every viewer can
//!   draw them without being handed the font, so they are referenced by name
//!   and cost the file nothing. They are what the app offered for years and
//!   what every file written before this module exists uses.
//! * **Any other family** is an installed font, found the way the web view
//!   finds it (`fontdb`, which reads the same directories — and on Linux the
//!   same fontconfig setup — that WebKit draws the screen with), and embedded:
//!   subset to the glyphs the document actually uses (`subsetter`) and written
//!   as a Type0/Identity-H font with a `/ToUnicode` map, so the text is still
//!   text — searchable, selectable, copyable — in every other viewer.
//!
//! Before this, the font list offered Arial, Verdana and Georgia and the file
//! quietly drew all three in Helvetica or Times, and `pdf.rs` built its font set
//! from `"Helvetica"` on every path, so even Times and Courier markups came out
//! in Helvetica.
//!
//! **A family that is not installed falls back to the closest standard font**
//! (`fallback_family`), never to a missing glyph: a file opened on a machine
//! without the font the markup was written in still saves legibly.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, OnceLock};

use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream, StringFormat};

use crate::model::Markup;

/// The three standard-14 families the app draws text in without embedding.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Std14 {
    Helvetica,
    Times,
    Courier,
}

impl Std14 {
    pub fn base_font(self, bold: bool, italic: bool) -> &'static str {
        use Std14::*;
        match (self, bold, italic) {
            (Helvetica, false, false) => "Helvetica",
            (Helvetica, true, false) => "Helvetica-Bold",
            (Helvetica, false, true) => "Helvetica-Oblique",
            (Helvetica, true, true) => "Helvetica-BoldOblique",
            (Times, false, false) => "Times-Roman",
            (Times, true, false) => "Times-Bold",
            (Times, false, true) => "Times-Italic",
            (Times, true, true) => "Times-BoldItalic",
            (Courier, false, false) => "Courier",
            (Courier, true, false) => "Courier-Bold",
            (Courier, false, true) => "Courier-Oblique",
            (Courier, true, true) => "Courier-BoldOblique",
        }
    }

    /// Advance width of `s` at `size`, from the face's AFM widths — what a
    /// viewer draws it with, character for character, since the text is shown
    /// with a plain `Tj` (no kerning). It is what a stamp's lettering and a
    /// measurement label are centred by, and what lines break at when the
    /// frontend has not already said where (`Markup::layout_lines`). Bold used to
    /// be the regular widths scaled by 1.06, which put a stamp's lettering up to
    /// 5pt left of where the screen centres it.
    pub fn width(self, s: &str, size: f64, bold: bool, italic: bool) -> f64 {
        let table: &[u16; 224] = match (self, bold, italic) {
            (Std14::Courier, ..) => return s.chars().count() as f64 * 0.6 * size,
            // the obliques are the upright faces' widths, slanted
            (Std14::Helvetica, false, _) => &HELVETICA_W,
            (Std14::Helvetica, true, _) => &HELVETICA_BOLD_W,
            (Std14::Times, false, false) => &TIMES_W,
            (Std14::Times, true, false) => &TIMES_BOLD_W,
            (Std14::Times, false, true) => &TIMES_ITALIC_W,
            (Std14::Times, true, true) => &TIMES_BOLD_ITALIC_W,
        };
        // measured as `TextFace::encode` writes it: anything WinAnsi lacks is a `?`
        let em: f64 = s.chars().map(|c| table[(win_ansi(c).unwrap_or(b'?') as usize).max(32) - 32] as f64).sum();
        em / 1000.0 * size
    }

    /// Adobe AFM CapHeight in thousandths of an em — used to match visual size
    /// when a Standard-14 face stands in for an unembedded font.
    pub(crate) fn cap_height_1000(self, bold: bool, italic: bool) -> f64 {
        match (self, bold, italic) {
            (Std14::Helvetica, ..) => 718.0,
            (Std14::Times, false, false) => 662.0,
            (Std14::Times, true, false) => 676.0,
            (Std14::Times, false, true) => 653.0,
            (Std14::Times, true, true) => 669.0,
            (Std14::Courier, ..) => 562.0,
        }
    }

    /// Advance width of one character in thousandths of an em, or `None` when
    /// WinAnsi has no slot for it.
    pub(crate) fn char_width_1000(self, c: char, bold: bool, italic: bool) -> Option<f64> {
        let b = win_ansi(c)?;
        if b < 32 {
            return None;
        }
        if self == Std14::Courier {
            return Some(600.0);
        }
        let table: &[u16; 224] = match (self, bold, italic) {
            (Std14::Helvetica, false, _) => &HELVETICA_W,
            (Std14::Helvetica, true, _) => &HELVETICA_BOLD_W,
            (Std14::Times, false, false) => &TIMES_W,
            (Std14::Times, true, false) => &TIMES_BOLD_W,
            (Std14::Times, false, true) => &TIMES_ITALIC_W,
            (Std14::Times, true, true) => &TIMES_BOLD_ITALIC_W,
            (Std14::Courier, ..) => unreachable!(),
        };
        let w = table[(b - 32) as usize];
        (w > 0).then_some(w as f64)
    }
}

// Advance widths by WinAnsi code, 32..=255, from Adobe's AFMs for the base-14
// faces (0 for the five codes WinAnsi leaves unassigned). The first 95 are also
// what the content editor measures a standard font that gave no `/Widths` by.
/// Helvetica
pub(crate) const HELVETICA_W: [u16; 224] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
    556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556,
    556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, 0,
    556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 222, 222, 333, 333, 350, 556, 1000,
    333, 1000, 500, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333,
    400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722,
    667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
    556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556, 556, 556, 556, 556, 556, 584,
    611, 556, 556, 556, 556, 500, 556, 500,
];

/// Helvetica-Bold
pub(crate) const HELVETICA_BOLD_W: [u16; 224] = [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
    556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611,
    611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584, 0,
    556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 278, 278, 500, 500, 350, 556, 1000,
    333, 1000, 556, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556, 584, 333, 737, 333,
    400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611, 722, 722, 722, 722, 722, 722, 1000, 722,
    667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
    556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611, 611, 611, 611, 611, 611, 584,
    611, 611, 611, 611, 611, 556, 611, 556,
];

/// Times-Roman
pub(crate) const TIMES_W: [u16; 224] = [
    250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500,
    500, 500, 278, 278, 564, 564, 564, 444, 921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
    556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500, 333, 444, 500, 444, 500, 444, 333, 500,
    500, 278, 278, 500, 278, 778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541, 0,
    500, 0, 333, 500, 444, 1000, 500, 500, 333, 1000, 556, 333, 889, 0, 611, 0, 0, 333, 333, 444, 444, 350, 500, 1000,
    333, 980, 389, 333, 722, 0, 444, 722, 250, 333, 500, 500, 500, 500, 200, 500, 333, 760, 276, 500, 564, 333, 760, 333,
    400, 564, 300, 300, 333, 500, 453, 250, 333, 300, 310, 500, 750, 750, 750, 444, 722, 722, 722, 722, 722, 722, 889, 667,
    611, 611, 611, 611, 333, 333, 333, 333, 722, 722, 722, 722, 722, 722, 722, 564, 722, 722, 722, 722, 722, 722, 556, 500,
    444, 444, 444, 444, 444, 444, 667, 444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 500, 500, 500, 500, 500, 500, 564,
    500, 500, 500, 500, 500, 500, 500, 500,
];

/// Times-Bold
pub(crate) const TIMES_BOLD_W: [u16; 224] = [
    250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500,
    500, 500, 333, 333, 570, 570, 570, 500, 930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
    611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500, 333, 500, 556, 444, 556, 444, 333, 500,
    556, 278, 333, 556, 278, 833, 556, 500, 556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520, 0,
    500, 0, 333, 500, 500, 1000, 500, 500, 333, 1000, 556, 333, 1000, 0, 667, 0, 0, 333, 333, 500, 500, 350, 500, 1000,
    333, 1000, 389, 333, 722, 0, 444, 722, 250, 333, 500, 500, 500, 500, 220, 500, 333, 747, 300, 500, 570, 333, 747, 333,
    400, 570, 300, 300, 333, 556, 540, 250, 333, 300, 330, 500, 750, 750, 750, 500, 722, 722, 722, 722, 722, 722, 1000, 722,
    667, 667, 667, 667, 389, 389, 389, 389, 722, 722, 778, 778, 778, 778, 778, 570, 778, 722, 722, 722, 722, 722, 611, 556,
    500, 500, 500, 500, 500, 500, 722, 444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 556, 500, 500, 500, 500, 500, 570,
    500, 556, 556, 556, 556, 500, 556, 500,
];

/// Times-Italic
pub(crate) const TIMES_ITALIC_W: [u16; 224] = [
    250, 333, 420, 500, 500, 833, 778, 214, 333, 333, 500, 675, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500,
    500, 500, 333, 333, 675, 675, 675, 500, 920, 611, 611, 667, 722, 611, 611, 722, 722, 333, 444, 667, 556, 833, 667, 722,
    611, 722, 611, 500, 556, 722, 611, 833, 611, 556, 556, 389, 278, 389, 422, 500, 333, 500, 500, 444, 500, 444, 278, 500,
    500, 278, 278, 444, 278, 722, 500, 500, 500, 500, 389, 389, 278, 500, 444, 667, 444, 444, 389, 400, 275, 400, 541, 0,
    500, 0, 333, 500, 556, 889, 500, 500, 333, 1000, 500, 333, 944, 0, 556, 0, 0, 333, 333, 556, 556, 350, 500, 889,
    333, 980, 389, 333, 667, 0, 389, 556, 250, 389, 500, 500, 500, 500, 275, 500, 333, 760, 276, 500, 675, 333, 760, 333,
    400, 675, 300, 300, 333, 500, 523, 250, 333, 300, 310, 500, 750, 750, 750, 500, 611, 611, 611, 611, 611, 611, 889, 667,
    611, 611, 611, 611, 333, 333, 333, 333, 722, 667, 722, 722, 722, 722, 722, 675, 722, 722, 722, 722, 722, 556, 611, 500,
    500, 500, 500, 500, 500, 500, 667, 444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 500, 500, 500, 500, 500, 500, 675,
    500, 500, 500, 500, 500, 444, 500, 444,
];

/// Times-BoldItalic
pub(crate) const TIMES_BOLD_ITALIC_W: [u16; 224] = [
    250, 389, 555, 500, 500, 833, 778, 278, 333, 333, 500, 570, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500,
    500, 500, 333, 333, 570, 570, 570, 500, 832, 667, 667, 667, 722, 667, 667, 722, 778, 389, 500, 667, 611, 889, 722, 722,
    611, 722, 667, 556, 611, 722, 667, 889, 667, 611, 611, 333, 278, 333, 570, 500, 333, 500, 500, 444, 500, 444, 333, 500,
    556, 278, 278, 500, 278, 778, 556, 500, 500, 500, 389, 389, 278, 556, 444, 667, 500, 444, 389, 348, 220, 348, 570, 0,
    500, 0, 333, 500, 500, 1000, 500, 500, 333, 1000, 556, 333, 944, 0, 611, 0, 0, 333, 333, 500, 500, 350, 500, 1000,
    333, 1000, 389, 333, 722, 0, 389, 611, 250, 389, 500, 500, 500, 500, 220, 500, 333, 747, 266, 500, 606, 333, 747, 333,
    400, 570, 300, 300, 333, 576, 500, 250, 333, 300, 300, 500, 750, 750, 750, 500, 667, 667, 667, 667, 667, 667, 944, 667,
    667, 667, 667, 667, 389, 389, 389, 389, 722, 722, 722, 722, 722, 722, 722, 570, 722, 722, 722, 722, 722, 611, 611, 500,
    500, 500, 500, 500, 500, 500, 722, 444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 556, 500, 500, 500, 500, 500, 570,
    500, 556, 556, 556, 556, 444, 500, 444,
];

/// The families drawn in a standard font rather than an embedded one — the
/// three built in, plus the CSS generics the screen would resolve the same way.
pub fn builtin_family(name: &str) -> Option<Std14> {
    match name.trim().to_ascii_lowercase().as_str() {
        "" | "helvetica" | "sans-serif" => Some(Std14::Helvetica),
        "times" | "times-roman" | "serif" => Some(Std14::Times),
        "courier" | "monospace" => Some(Std14::Courier),
        _ => None,
    }
}

/// Families offered by their usual name even where only a metric twin is
/// installed: Arial Narrow is Monotype's and seldom on Linux, but Liberation
/// Sans Narrow and Nimbus Sans Narrow (gsfonts, which Ghostscript pulls in)
/// set text to the same widths. The real one wins whenever it is there; the
/// file embeds whichever face was used, under that face's own name.
const ALIASES: &[(&str, &[&str])] = &[("arial narrow", &["Arial Narrow", "Liberation Sans Narrow", "Nimbus Sans Narrow"])];

/// The installed families a family name may be drawn in, best first.
fn candidates(family: &str) -> Vec<&str> {
    let key = family.trim().to_ascii_lowercase();
    match ALIASES.iter().find(|(k, _)| *k == key) {
        Some((_, list)) => list.to_vec(),
        None => vec![family],
    }
}

/// The standard font standing in for a family this machine does not have.
pub fn fallback_family(name: &str) -> Std14 {
    let n = name.to_ascii_lowercase();
    let has = |k: &str| n.contains(k);
    if has("mono") || has("courier") || has("consol") || has("code") || has("typewriter") {
        Std14::Courier
    } else if (has("serif") && !has("sans"))
        || has("times")
        || has("roman")
        || has("georgia")
        || has("garamond")
        || has("cambria")
        || has("palatino")
        || has("book")
    {
        Std14::Times
    } else {
        Std14::Helvetica
    }
}

/// WinAnsiEncoding, the encoding our standard-14 fonts are declared with.
/// Latin-1 maps straight across apart from the 0x80–0x9F block, which holds the
/// typographic punctuation a word processor produces — curly quotes and dashes
/// pasted in from an email used to come out as `?`.
pub fn win_ansi(c: char) -> Option<u8> {
    let code = c as u32;
    if (0x20..=0x7e).contains(&code) || (0xa0..=0xff).contains(&code) {
        return Some(code as u8);
    }
    Some(match c {
        '€' => 0x80,
        '‚' => 0x82,
        'ƒ' => 0x83,
        '„' => 0x84,
        '…' => 0x85,
        '†' => 0x86,
        '‡' => 0x87,
        'ˆ' => 0x88,
        '‰' => 0x89,
        'Š' => 0x8a,
        '‹' => 0x8b,
        'Œ' => 0x8c,
        'Ž' => 0x8e,
        '‘' => 0x91,
        '’' => 0x92,
        '“' => 0x93,
        '”' => 0x94,
        '•' => 0x95,
        '–' => 0x96,
        '—' => 0x97,
        '˜' => 0x98,
        '™' => 0x99,
        'š' => 0x9a,
        '›' => 0x9b,
        'œ' => 0x9c,
        'ž' => 0x9e,
        'Ÿ' => 0x9f,
        '\t' => b' ',
        _ => return None,
    })
}

// ---------------------------------------------------------------- installed fonts

/// Whether a face's licence lets it be embedded the way this module embeds it:
/// as a subset, in a document someone else will open. A font's `OS/2` table
/// says so (`fsType`): "restricted" forbids embedding outright, and a separate
/// bit forbids subsetting. Such a face is left out of the list rather than
/// embedded against its licence or swapped for Helvetica behind the user's back.
fn embeddable(f: &ttf_parser::Face) -> bool {
    f.permissions() != Some(ttf_parser::Permissions::Restricted) && f.is_subsetting_allowed()
}

static DATABASE: OnceLock<fontdb::Database> = OnceLock::new();

/// Every font installed on this machine. Scanning takes a moment on a machine
/// with a lot of fonts, so `warm_up` starts it at launch and the first save or
/// font list does not wait for it.
fn database() -> &'static fontdb::Database {
    DATABASE.get_or_init(|| {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        db
    })
}

/// Start the font scan in the background.
pub fn warm_up() {
    std::thread::spawn(|| {
        let _ = installed_families();
    });
}

/// One installed family, as the font picker lists it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontFamily {
    pub name: String,
    pub monospace: bool,
}

static FAMILIES: OnceLock<Vec<FontFamily>> = OnceLock::new();

/// The installed families text can be drawn in: ones with real outlines and the
/// Latin alphabet whose licence allows embedding (`embeddable`), so icon, emoji
/// and single-script fonts stay out of the list
/// (a markup in Font Awesome would draw nothing but `.notdef` boxes). The three
/// built-ins are listed by the frontend itself and left out here.
pub fn installed_families() -> &'static [FontFamily] {
    FAMILIES.get_or_init(|| {
        let db = database();
        let mut out: BTreeMap<String, FontFamily> = BTreeMap::new();
        for face in db.faces() {
            let Some((name, _)) = face.families.first() else { continue };
            let key = name.to_lowercase();
            // macOS keeps its UI fonts behind a leading dot; they are not for documents
            if name.starts_with('.') || builtin_family(name).is_some() || out.contains_key(&key) {
                continue;
            }
            let usable = db
                .with_face_data(face.id, |data, index| {
                    ttf_parser::Face::parse(data, index)
                        .map(|f| {
                            let t = f.tables();
                            (t.glyf.is_some() || t.cff.is_some())
                                && embeddable(&f)
                                && f.glyph_index('A').is_some()
                                && f.glyph_index('a').is_some()
                                && f.glyph_index('0').is_some()
                        })
                        .unwrap_or(false)
                })
                .unwrap_or(false);
            if usable {
                out.insert(key, FontFamily { name: name.clone(), monospace: face.monospaced });
            }
        }
        for (key, list) in ALIASES {
            if !out.contains_key(*key) && list.iter().any(|n| out.contains_key(&n.to_lowercase())) {
                out.insert(key.to_string(), FontFamily { name: list[0].to_string(), monospace: false });
            }
        }
        let mut list: Vec<FontFamily> = out.into_values().collect();
        list.sort_by_key(|f| f.name.to_lowercase());
        list
    })
}

/// The installed font families, for the font picker.
#[tauri::command]
pub async fn list_fonts() -> Vec<FontFamily> {
    tauri::async_runtime::spawn_blocking(|| installed_families().to_vec()).await.unwrap_or_default()
}

/// An installed face, read into memory with the metrics a PDF font descriptor
/// needs.
pub struct LoadedFace {
    data: Vec<u8>,
    index: u32,
    ps_name: String,
    upem: f64,
    ascent: f64,
    descent: f64,
    cap_height: f64,
    bbox: [f64; 4],
    italic_angle: f64,
    fixed: bool,
    cff: bool,
    /// The family has no bold face, so bold is drawn by stroking the glyph
    /// outline as well as filling it — what the web view does on screen.
    pub synthetic_bold: bool,
    /// Likewise for italic: a shear, as the web view's synthetic oblique.
    pub synthetic_italic: bool,
    /// Where on a *variable* font's axes this face sits — `wght` 700 for bold,
    /// `ital` 1 for italic — when the family's only file is a variable one
    /// (Adwaita Sans). The web view draws that instance, so it is the one that
    /// is measured and embedded; it used to be the default instance, faked.
    coords: Vec<([u8; 4], f32)>,
}

impl LoadedFace {
    fn face(&self) -> Option<ttf_parser::Face<'_>> {
        let mut f = ttf_parser::Face::parse(&self.data, self.index).ok()?;
        for (tag, v) in &self.coords {
            f.set_variation(ttf_parser::Tag::from_bytes(tag), *v);
        }
        Some(f)
    }

    /// Advance width of `s` at `size`, in points.
    pub fn width(&self, s: &str, size: f64) -> f64 {
        let Some(f) = self.face() else { return s.chars().count() as f64 * size * 0.55 };
        let units: f64 = s
            .chars()
            .map(|c| {
                // drawn as a space (`TextFace::encode`), so measured as one
                let c = if c == '\t' { ' ' } else { c };
                let g = f.glyph_index(c).unwrap_or(ttf_parser::GlyphId(0));
                f.glyph_hor_advance(g).unwrap_or(0) as f64
            })
            .sum();
        units / self.upem * size
    }

    pub(crate) fn ps_name(&self) -> &str {
        &self.ps_name
    }

    /// Cap height in thousandths of an em (PDF glyph-space units).
    pub(crate) fn cap_height_1000(&self) -> f64 {
        self.cap_height * 1000.0 / self.upem
    }

    /// True when this face has a real glyph for every character in `s`.
    pub(crate) fn supports_text(&self, s: &str) -> bool {
        let Some(f) = self.face() else { return false };
        s.chars().all(|c| {
            let c = if c == '\t' { ' ' } else { c };
            f.glyph_index(c).is_some()
        })
    }
}

type FaceKey = (String, bool, bool);
static FACES: OnceLock<Mutex<HashMap<FaceKey, Option<Arc<LoadedFace>>>>> = OnceLock::new();

/// The installed face a family/weight/style resolves to, or `None` when the
/// family is one of the built-ins or is not installed here.
pub fn installed_face(family: &str, bold: bool, italic: bool) -> Option<Arc<LoadedFace>> {
    if builtin_family(family).is_some() {
        return None;
    }
    let key = (family.to_string(), bold, italic);
    let cache = FACES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache.lock().ok().and_then(|c| c.get(&key).cloned()) {
        return hit;
    }
    let loaded = load_face(family, bold, italic).map(Arc::new);
    if let Ok(mut c) = cache.lock() {
        c.insert(key, loaded.clone());
    }
    loaded
}

fn load_face(family: &str, bold: bool, italic: bool) -> Option<LoadedFace> {
    let db = database();
    let families: Vec<fontdb::Family> = candidates(family).into_iter().map(fontdb::Family::Name).collect();
    let id = db.query(&fontdb::Query {
        families: &families,
        weight: if bold { fontdb::Weight::BOLD } else { fontdb::Weight::NORMAL },
        stretch: fontdb::Stretch::Normal,
        style: if italic { fontdb::Style::Italic } else { fontdb::Style::Normal },
    })?;
    let info = db.face(id)?;
    let (data, index) = db.with_face_data(id, |d, i| (d.to_vec(), i))?;
    let (cff, upem, ascent, descent, cap_height, bbox, italic_angle, coords) = {
        let f = ttf_parser::Face::parse(&data, index).ok()?;
        let tables = f.tables();
        if (tables.glyf.is_none() && tables.cff.is_none()) || !embeddable(&f) {
            return None;
        }
        // A variable font is one file for every weight, so fontdb hands back
        // its default (regular) instance for bold too; the real bold is a
        // point on its axes.
        let axis = |tag: &[u8; 4], want: f32| {
            f.variation_axes()
                .into_iter()
                .find(|a| a.tag == ttf_parser::Tag::from_bytes(tag) && a.max_value >= want)
                .map(|a| (*tag, want.max(a.min_value)))
        };
        let mut coords = Vec::new();
        if bold && info.weight.0 < 600 {
            coords.extend(axis(b"wght", 700.0));
        }
        if italic && info.style == fontdb::Style::Normal {
            coords.extend(axis(b"ital", 1.0));
        }
        let bb = f.global_bounding_box();
        let ascent = f.ascender() as f64;
        (
            tables.glyf.is_none(),
            f.units_per_em().max(1) as f64,
            ascent,
            f.descender() as f64,
            f.capital_height().map(|v| v as f64).unwrap_or(ascent * 0.7),
            [bb.x_min as f64, bb.y_min as f64, bb.x_max as f64, bb.y_max as f64],
            f.italic_angle() as f64,
            coords,
        )
    };
    let varied = |tag: &[u8; 4]| coords.iter().any(|(t, _)| t == tag);
    let mut ps_name = sanitize_ps_name(&info.post_script_name, family);
    if !coords.is_empty() {
        // its own name: two instances of one file under one /BaseFont, and a
        // viewer that caches fonts by name draws both with whichever came first
        let style = match (varied(b"wght"), varied(b"ital")) {
            (true, true) => "BoldItalic",
            (true, false) => "Bold",
            _ => "Italic",
        };
        let stem = ps_name.strip_suffix("-Regular").unwrap_or(&ps_name).to_string();
        ps_name = format!("{stem}-{style}");
    }
    Some(LoadedFace {
        ps_name,
        upem,
        ascent,
        descent,
        cap_height,
        bbox,
        italic_angle,
        fixed: info.monospaced,
        cff,
        synthetic_bold: bold && info.weight.0 < 600 && !varied(b"wght"),
        synthetic_italic: italic && info.style == fontdb::Style::Normal && !varied(b"ital"),
        coords,
        data,
        index,
    })
}

/// A PostScript name a PDF `/BaseFont` can carry: no spaces, nothing exotic.
fn sanitize_ps_name(ps: &str, family: &str) -> String {
    let src = if ps.trim().is_empty() { family } else { ps };
    let s: String = src.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    if s.is_empty() {
        "Font".into()
    } else {
        s
    }
}

// ---------------------------------------------------------------- per-document font set

/// Resource names for the four Helvetica faces every markup stream can use.
///
/// Deliberately not `F1`..`F4`. An appearance stream carries its own
/// `/Resources` and could use any name, but *flattening* merges these into the
/// page's own `/Resources`, and `/F1` is the commonest font name there is — the
/// page's existing text references it, so plain names silently repoint that text
/// at Helvetica. Prefixed names cannot collide with the document's own.
pub const FONT_RES: [&str; 4] = ["FxF1", "FxF2", "FxF3", "FxF4"];

/// How one prepared face turns text into the bytes of a show-text operand.
enum Encoding {
    /// A standard-14 font, WinAnsi-encoded.
    WinAnsi(Std14),
    /// An embedded face: two-byte CIDs, one per glyph, from the subset.
    Cid { face: Arc<LoadedFace>, cids: HashMap<char, u16> },
}

struct Prepared {
    res: String,
    enc: Encoding,
    bold: bool,
    italic: bool,
}

/// The fonts one save, flatten or capture draws markup text with.
///
/// The four Helvetica faces exist from the start (`add`) — they are what every
/// path used before installed fonts existed, and what anything unprepared falls
/// back to. Anything else is added by `prepare`, which has to see every markup
/// *and every string it will draw* before painting starts: an embedded face is
/// a subset, and it can only contain the glyphs it was told about.
pub struct FontSet {
    pub regular: ObjectId,
    pub bold: ObjectId,
    pub italic: ObjectId,
    pub bold_italic: ObjectId,
    faces: Vec<(Prepared, ObjectId)>,
    by_key: HashMap<FaceKey, usize>,
    /// Makes this set's resource names its own. A flatten merges them into the
    /// page's `/Resources`, and a second flatten onto the same page must not
    /// repoint the first one's text at a different font.
    tag: String,
}

/// Which face a markup's text is drawn in, and how to spell text in it.
pub struct TextFace<'a> {
    pub res: &'a str,
    enc: FaceEnc<'a>,
    bold: bool,
    italic: bool,
}

enum FaceEnc<'a> {
    WinAnsi(Std14),
    Cid(&'a LoadedFace, &'a HashMap<char, u16>),
}

impl<'a> TextFace<'a> {
    /// Advance width of `s` at `size`, in points.
    pub fn width(&self, s: &str, size: f64) -> f64 {
        match &self.enc {
            FaceEnc::WinAnsi(f) => f.width(s, size, self.bold, self.italic),
            FaceEnc::Cid(face, _) => face.width(s, size),
        }
    }

    /// The show-text operand for `s`: a literal string for a standard font, a
    /// hex string of CIDs for an embedded one. Characters the face cannot draw
    /// become `?` rather than vanishing.
    pub fn encode(&self, s: &str) -> Vec<u8> {
        match &self.enc {
            FaceEnc::WinAnsi(_) => {
                let mut out = vec![b'('];
                for c in s.chars() {
                    let b = win_ansi(c).unwrap_or(b'?');
                    match b {
                        b'\\' | b'(' | b')' => {
                            out.push(b'\\');
                            out.push(b);
                        }
                        _ => out.push(b),
                    }
                }
                out.push(b')');
                out
            }
            FaceEnc::Cid(_, cids) => {
                let fallback = cids.get(&'?').copied().unwrap_or(0);
                let mut out = vec![b'<'];
                for c in s.chars() {
                    // a tab is the space the screen shows, as `win_ansi` makes it
                    let c = if c == '\t' { ' ' } else { c };
                    let cid = cids.get(&c).copied().unwrap_or(fallback);
                    out.extend_from_slice(format!("{cid:04X}").as_bytes());
                }
                out.push(b'>');
                out
            }
        }
    }

    pub fn synthetic_bold(&self) -> bool {
        matches!(&self.enc, FaceEnc::Cid(f, _) if f.synthetic_bold)
    }

    pub fn synthetic_italic(&self) -> bool {
        matches!(&self.enc, FaceEnc::Cid(f, _) if f.synthetic_italic)
    }
}

fn std14_object(doc: &mut Document, base: &str) -> ObjectId {
    doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => base.to_string(),
        "Encoding" => "WinAnsiEncoding",
    }))
}

/// Add a single Standard-14 face to `doc`, for content-stream text edits that
/// need only the one weight/style rather than a full four-face `FontSet`.
pub(crate) fn add_std14_font(doc: &mut Document, family: Std14, bold: bool, italic: bool) -> ObjectId {
    let id = std14_object(doc, family.base_font(bold, italic));
    doc.max_id = doc.max_id.max(id.0);
    id
}

impl FontSet {
    /// The base set: four faces of `family` (Helvetica unless told otherwise).
    pub fn add(doc: &mut Document, family: &str) -> FontSet {
        let base = builtin_family(family).unwrap_or(Std14::Helvetica);
        FontSet {
            regular: std14_object(doc, base.base_font(false, false)),
            bold: std14_object(doc, base.base_font(true, false)),
            italic: std14_object(doc, base.base_font(false, true)),
            bold_italic: std14_object(doc, base.base_font(true, true)),
            faces: Vec::new(),
            by_key: HashMap::new(),
            tag: session_tag(),
        }
    }

    /// Add every face `texts` needs. Each entry is a markup and everything it
    /// will draw in its own font (`annotate::drawn_text`) — only a text box or
    /// callout draws in one — because an embedded subset can only hold the
    /// glyphs it was told about.
    pub fn prepare(&mut self, doc: &mut Document, texts: &[(&Markup, String)]) {
        // what each embedded face has to be able to spell
        let mut wanted: BTreeMap<FaceKey, BTreeSet<char>> = BTreeMap::new();
        for (m, text) in texts {
            let key = (m.font_family.clone(), m.bold, m.italic);
            if self.by_key.contains_key(&key) {
                continue;
            }
            match builtin_family(&m.font_family) {
                Some(Std14::Helvetica) => continue,
                Some(f) => {
                    self.add_std14(doc, key, f, m.bold, m.italic);
                    continue;
                }
                None => {}
            }
            if installed_face(&m.font_family, m.bold, m.italic).is_some() {
                wanted.entry(key).or_default().extend(text.chars().filter(|c| !c.is_control()));
            } else {
                let f = fallback_family(&m.font_family);
                if f != Std14::Helvetica {
                    self.add_std14(doc, key, f, m.bold, m.italic);
                }
            }
        }
        for (key, mut chars) in wanted {
            // The printable ASCII range always goes in: it is a few hundred
            // bytes, and it means a label computed after this point (a measure
            // re-labelled, a count renumbered) can never draw `.notdef` boxes.
            chars.extend((0x20u8..=0x7e).map(|b| b as char));
            let Some(face) = installed_face(&key.0, key.1, key.2) else { continue };
            match embed(doc, &face, &chars, &self.tag) {
                Ok((id, cids)) => {
                    let res = format!("FxE{}{}", self.tag, self.faces.len() + 1);
                    self.by_key.insert(key.clone(), self.faces.len());
                    self.faces.push((Prepared { res, enc: Encoding::Cid { face, cids }, bold: key.1, italic: key.2 }, id));
                }
                Err(e) => {
                    eprintln!("embed {}: {e}", key.0);
                    let f = fallback_family(&key.0);
                    if f != Std14::Helvetica {
                        self.add_std14(doc, key.clone(), f, key.1, key.2);
                    }
                }
            }
        }
    }

    fn add_std14(&mut self, doc: &mut Document, key: FaceKey, f: Std14, bold: bool, italic: bool) {
        let id = std14_object(doc, f.base_font(bold, italic));
        let res = format!("FxS{}{}", self.tag, self.faces.len() + 1);
        self.by_key.insert(key, self.faces.len());
        self.faces.push((Prepared { res, enc: Encoding::WinAnsi(f), bold, italic }, id));
    }

    /// The face `m`'s text is drawn in. Anything `prepare` was not told about
    /// is drawn in Helvetica, which every viewer has.
    pub fn face(&self, m: &Markup) -> TextFace<'_> {
        self.face_styled(&m.font_family, m.bold, m.italic)
    }

    /// The face `family` is drawn in at this weight and slant — for a styled
    /// stretch of a text box, which can be bold where the box is not.
    pub fn face_styled(&self, family: &str, bold: bool, italic: bool) -> TextFace<'_> {
        let key = (family.to_string(), bold, italic);
        if let Some(&i) = self.by_key.get(&key) {
            let (p, _) = &self.faces[i];
            return TextFace {
                res: &p.res,
                enc: match &p.enc {
                    Encoding::WinAnsi(f) => FaceEnc::WinAnsi(*f),
                    Encoding::Cid { face, cids } => FaceEnc::Cid(face, cids),
                },
                bold: p.bold,
                italic: p.italic,
            };
        }
        self.helvetica(bold, italic)
    }

    /// Helvetica in the given style — what labels, stamps and counts are
    /// lettered in, whatever the markup's own family, as they are on screen.
    pub fn helvetica(&self, bold: bool, italic: bool) -> TextFace<'_> {
        let res = match (bold, italic) {
            (false, false) => FONT_RES[0],
            (true, false) => FONT_RES[1],
            (false, true) => FONT_RES[2],
            (true, true) => FONT_RES[3],
        };
        TextFace { res, enc: FaceEnc::WinAnsi(Std14::Helvetica), bold, italic }
    }

    /// Every face in the set, by resource name.
    pub fn resource_dict(&self) -> Dictionary {
        let mut d = dictionary! {
            FONT_RES[0] => Object::Reference(self.regular),
            FONT_RES[1] => Object::Reference(self.bold),
            FONT_RES[2] => Object::Reference(self.italic),
            FONT_RES[3] => Object::Reference(self.bold_italic),
        };
        for (p, id) in &self.faces {
            d.set(p.res.as_str(), Object::Reference(*id));
        }
        d
    }
}

/// A short token unique to one `FontSet`, for its resource names and subset
/// tags. Time plus a process-wide counter: two flattens in the same instant
/// still differ.
fn session_tag() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let mut h = t ^ n.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    let mut s = String::new();
    for _ in 0..4 {
        s.push((b'A' + (h % 26) as u8) as char);
        h /= 26;
    }
    s
}

/// The ISO 32000 subset prefix: six capitals and a plus.
fn subset_prefix(tag: &str, face: &LoadedFace, chars: &BTreeSet<char>) -> String {
    // FNV-1a over what makes this subset what it is
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in tag.bytes().chain(face.ps_name.bytes()).chain(chars.iter().flat_map(|c| (*c as u32).to_le_bytes())) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    let mut s = String::new();
    for _ in 0..6 {
        s.push((b'A' + (h % 26) as u8) as char);
        h /= 26;
    }
    s
}

/// Write `face`, cut down to `chars`, into `doc` as a Type0 font. Returns the
/// font's object id and the CID each character is drawn with.
fn embed(doc: &mut Document, face: &LoadedFace, chars: &BTreeSet<char>, tag: &str) -> Result<(ObjectId, HashMap<char, u16>), String> {
    let f = face.face().ok_or("unreadable font")?;
    let mut remapper = subsetter::GlyphRemapper::new();
    let mut cids: HashMap<char, u16> = HashMap::new();
    let mut widths: BTreeMap<u16, f64> = BTreeMap::new();
    let mut unicode: BTreeMap<u16, char> = BTreeMap::new();
    let scale = 1000.0 / face.upem;
    // .notdef keeps its width too: an unmapped character still advances
    widths.insert(0, f.glyph_hor_advance(ttf_parser::GlyphId(0)).unwrap_or(0) as f64 * scale);
    for &c in chars {
        let Some(g) = f.glyph_index(c) else { continue };
        let cid = remapper.remap(g.0);
        cids.insert(c, cid);
        widths.insert(cid, f.glyph_hor_advance(g).unwrap_or(0) as f64 * scale);
        unicode.entry(cid).or_insert(c);
    }
    let data = if face.coords.is_empty() {
        subsetter::subset(&face.data, face.index, &remapper)
    } else {
        let coords: Vec<_> = face.coords.iter().map(|(t, v)| (subsetter::Tag::new(t), *v)).collect();
        subsetter::subset_with_variations(&face.data, face.index, &coords, &remapper)
    }
    .map_err(|e| format!("subset: {e}"))?;

    let prefix = subset_prefix(tag, face, chars);
    let base = format!("{prefix}+{}", face.ps_name);

    let mut file = if face.cff {
        Stream::new(dictionary! { "Subtype" => "OpenType" }, data)
    } else {
        let len = data.len() as i64;
        Stream::new(dictionary! { "Length1" => len }, data)
    };
    let _ = file.compress();
    let file_id = doc.add_object(Object::Stream(file));

    // Flags: nonsymbolic (32), plus fixed pitch (1) and italic (64) when they apply
    let mut flags = 32i64;
    if face.fixed {
        flags |= 1;
    }
    if face.italic_angle.abs() > 0.01 || face.synthetic_italic || face.coords.iter().any(|(t, _)| t == b"ital") {
        flags |= 64;
    }
    let s = |v: f64| Object::Real((v * scale) as f32);
    let descriptor = dictionary! {
        "Type" => "FontDescriptor",
        "FontName" => Object::Name(base.clone().into_bytes()),
        "Flags" => flags,
        "FontBBox" => vec![s(face.bbox[0]), s(face.bbox[1]), s(face.bbox[2]), s(face.bbox[3])],
        "ItalicAngle" => Object::Real(face.italic_angle as f32),
        "Ascent" => s(face.ascent),
        "Descent" => s(face.descent),
        "CapHeight" => s(face.cap_height),
        "StemV" => 80i64,
        (if face.cff { "FontFile3" } else { "FontFile2" }) => Object::Reference(file_id),
    };
    let descriptor_id = doc.add_object(Object::Dictionary(descriptor));

    let mut w: Vec<Object> = Vec::new();
    for (cid, width) in &widths {
        w.push(Object::Integer(*cid as i64));
        w.push(Object::Array(vec![Object::Real(*width as f32)]));
    }
    let mut cid_font = dictionary! {
        "Type" => "Font",
        "Subtype" => if face.cff { "CIDFontType0" } else { "CIDFontType2" },
        "BaseFont" => Object::Name(base.clone().into_bytes()),
        "CIDSystemInfo" => dictionary! {
            "Registry" => Object::String(b"Adobe".to_vec(), StringFormat::Literal),
            "Ordering" => Object::String(b"Identity".to_vec(), StringFormat::Literal),
            "Supplement" => 0i64,
        },
        "FontDescriptor" => Object::Reference(descriptor_id),
        "W" => Object::Array(w),
    };
    if !face.cff {
        // subsetter renumbers glyphs so that the new glyph id *is* the CID
        cid_font.set("CIDToGIDMap", "Identity");
    }
    let cid_id = doc.add_object(Object::Dictionary(cid_font));

    let mut to_unicode = Stream::new(dictionary! {}, to_unicode_cmap(&unicode).into_bytes());
    let _ = to_unicode.compress();
    let to_unicode_id = doc.add_object(Object::Stream(to_unicode));

    let font_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type0",
        "BaseFont" => Object::Name(base.into_bytes()),
        "Encoding" => "Identity-H",
        "DescendantFonts" => vec![Object::Reference(cid_id)],
        "ToUnicode" => Object::Reference(to_unicode_id),
    }));
    Ok((font_id, cids))
}

/// Embed an installed face for content-stream text editing: includes printable
/// ASCII plus every non-control character in `text`, so follow-up edits on the
/// same line can reuse this embedded font directly.
pub(crate) fn embed_face(doc: &mut Document, face: &LoadedFace, text: &str) -> Result<(ObjectId, HashMap<char, u16>), String> {
    let mut chars: BTreeSet<char> = (0x20u8..=0x7e).map(|b| b as char).collect();
    chars.extend(text.chars().filter(|c| !c.is_control()));
    let tag = session_tag();
    let res = embed(doc, face, &chars, &tag)?;
    doc.max_id = doc.max_id.max(res.0 .0);
    Ok(res)
}

/// The CID → Unicode map that keeps embedded text searchable and copyable.
fn to_unicode_cmap(map: &BTreeMap<u16, char>) -> String {
    let mut s = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    let entries: Vec<(&u16, &char)> = map.iter().collect();
    for chunk in entries.chunks(100) {
        s.push_str(&format!("{} beginbfchar\n", chunk.len()));
        for (cid, c) in chunk {
            let mut buf = [0u16; 2];
            let units: String = c.encode_utf16(&mut buf).iter().map(|u| format!("{u:04X}")).collect();
            s.push_str(&format!("<{:04X}> <{units}>\n", cid));
        }
        s.push_str("endbfchar\n");
    }
    s.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn win_ansi_maps_typographic_punctuation() {
        assert_eq!(win_ansi('A'), Some(b'A'));
        assert_eq!(win_ansi('é'), Some(0xe9));
        assert_eq!(win_ansi('’'), Some(0x92));
        assert_eq!(win_ansi('—'), Some(0x97));
        assert_eq!(win_ansi('€'), Some(0x80));
        assert_eq!(win_ansi('漢'), None);
    }

    #[test]
    fn builtins_and_fallbacks() {
        assert_eq!(builtin_family("Helvetica"), Some(Std14::Helvetica));
        assert_eq!(builtin_family("Times"), Some(Std14::Times));
        assert_eq!(builtin_family("Courier"), Some(Std14::Courier));
        assert_eq!(builtin_family("Verdana"), None);
        assert_eq!(fallback_family("Georgia"), Std14::Times);
        assert_eq!(fallback_family("Noto Serif"), Std14::Times);
        assert_eq!(fallback_family("Noto Sans"), Std14::Helvetica);
        assert_eq!(fallback_family("Liberation Mono"), Std14::Courier);
    }

    #[test]
    fn std14_text_is_escaped_once() {
        let m = Markup::default();
        let mut doc = Document::with_version("1.7");
        let set = FontSet::add(&mut doc, "Helvetica");
        let face = set.face(&m);
        assert_eq!(face.encode("C100-15(2)"), b"(C100-15\\(2\\))".to_vec());
        assert_eq!(face.encode("a\\b"), b"(a\\\\b)".to_vec());
    }

    /// An installed face, when this machine has one, embeds as a Type0 font a
    /// viewer can draw and a reader can extract the text from.
    #[test]
    fn embeds_an_installed_face_when_there_is_one() {
        let Some(fam) = installed_families().iter().find(|f| !f.monospace) else { return };
        let m = Markup { font_family: fam.name.clone(), ..Default::default() };
        let mut doc = Document::with_version("1.7");
        let mut set = FontSet::add(&mut doc, "Helvetica");
        set.prepare(&mut doc, &[(&m, "Hello (world)".to_string())]);
        let face = set.face(&m);
        assert!(face.res.starts_with("FxE"), "{} should embed, got {}", fam.name, face.res);
        let enc = face.encode("Hi");
        assert_eq!(enc.first(), Some(&b'<'));
        assert_eq!(enc.len(), 2 + 8);
        assert!(face.width("Hello", 12.0) > 10.0);
        // a tab is the space the screen shows, never the `?` of a missing glyph
        assert_eq!(face.encode("a\tb"), face.encode("a b"));
        assert_eq!(face.width("a\tb", 12.0), face.width("a b", 12.0));
    }

    /// Bold is measured with its own widths: a stamp is centred by them.
    /// A variable font's bold is its own instance — wider, embedded under its
    /// own name and drawn as it is — not the regular one stroked.
    #[test]
    fn arial_narrow_is_drawn_in_a_narrow_twin() {
        let Some(face) = installed_face("Arial Narrow", false, false) else { return }; // none of the twins here
        assert!(face.ps_name.contains("Narrow"), "{}", face.ps_name);
        assert!(installed_families().iter().any(|f| f.name == "Arial Narrow"));
        // narrower than the full-width face it is a cut of
        let wide = installed_face("Liberation Sans", false, false).or_else(|| installed_face("Nimbus Sans", false, false));
        if let Some(wide) = wide {
            assert!(face.width("Narrow text", 10.0) < wide.width("Narrow text", 10.0) * 0.9);
        }
    }

    #[test]
    fn a_variable_font_s_bold_is_the_real_one() {
        let Some(fam) = installed_families().iter().find(|f| {
            installed_face(&f.name, false, false).is_some_and(|l| l.face().is_some_and(|f| f.variation_axes().into_iter().any(|a| a.tag == ttf_parser::Tag::from_bytes(b"wght") && a.max_value >= 700.0)))
        }) else {
            return;
        };
        let regular = installed_face(&fam.name, false, false).unwrap();
        let bold = installed_face(&fam.name, true, false).unwrap();
        if !bold.coords.is_empty() {
            assert!(!bold.synthetic_bold, "{}", fam.name);
            assert_ne!(bold.ps_name, regular.ps_name);
            assert!(bold.width("Hamburgefonstiv", 12.0) > regular.width("Hamburgefonstiv", 12.0), "{}", fam.name);
            let mut doc = Document::with_version("1.7");
            let chars: BTreeSet<char> = "Hello".chars().collect();
            let (_, cids) = embed(&mut doc, &bold, &chars, "T").expect("instanced subset");
            assert_eq!(cids.len(), 4);
        }
    }

    #[test]
    fn standard_faces_measure_with_their_own_widths() {
        // A P P R O V E D in Helvetica-Bold
        let em = [722, 667, 667, 722, 778, 667, 667, 722].iter().sum::<u32>() as f64;
        assert!((Std14::Helvetica.width("APPROVED", 10.0, true, false) - em / 100.0).abs() < 1e-9);
        assert!(Std14::Times.width("fit", 10.0, false, true) < Std14::Times.width("fit", 10.0, true, false));
        // the typographic punctuation a word processor pastes in
        assert_eq!(Std14::Helvetica.width("\u{2014}", 1000.0, false, false), 1000.0);
        assert_eq!(Std14::Courier.width("abc", 10.0, true, true), 18.0);
    }
}
