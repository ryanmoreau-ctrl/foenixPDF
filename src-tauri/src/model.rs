use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A stretch of a text box's or callout's text in its own style — `TextRun`
/// in src/types.ts. A missing key is the box's own setting.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(default)]
pub struct TextRun {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub underline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strikethrough: Option<bool>,
}

/// A piece of a laid-out line with every flag stated — `StyledSeg`.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(default)]
pub struct StyledSeg {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strikethrough: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Pt {
    pub x: f64,
    #[serde(default)]
    pub y: f64,
}

/// One line family of an CAD-style hatch pattern. Mirrors `PatLine` in
/// src/types.ts — the definition travels with the markup so the backend never
/// needs its own copy of the pattern library.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct PatLine {
    pub angle: f64,
    pub x: f64,
    pub y: f64,
    pub dx: f64,
    pub dy: f64,
    pub dash: Vec<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Hatch {
    pub name: String,
    pub solid: bool,
    pub scale: f64,
    pub angle: f64,
    pub color: Option<String>,
    pub line_width: Option<f64>,
    pub lines: Vec<PatLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Markup {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub page: u32,
    pub points: Vec<Pt>,
    pub text: Option<String>,
    pub subject: String,
    pub author: String,
    pub created_at: i64,
    pub modified_at: i64,
    pub color: String,
    pub fill_color: Option<String>,
    pub hatch: Option<Hatch>,
    pub opacity: f64,
    /// The fill's own alpha. `None` means solid — a document written before
    /// fills had an alpha of their own has none, and the outline's opacity was
    /// never a statement about the colour inside it. Mirrors `fillAlpha` in
    /// src/types.ts, which resolves the same absence the same way.
    pub fill_opacity: Option<f64>,
    pub line_width: f64,
    pub line_style: String,
    pub font_size: f64,
    pub font_family: String,
    pub bold: bool,
    pub italic: bool,
    pub align: String,
    pub rotation: f64,
    pub layer: String,
    pub status: String,
    pub locked: bool,
    pub group_id: Option<String>,
    pub label: String,
    pub depth: Option<f64>,
    pub custom: HashMap<String, String>,
    pub image_data: Option<String>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub arrow_start: bool,
    pub arrow_end: bool,
    pub line_start: Option<String>,
    pub line_end: Option<String>,
    /// Fill colour for filled line endings; written as the annotation's /IC.
    pub ending_fill: Option<String>,
    /// Text box and callout: draw the box's border, and the white backing an
    /// unfilled box sits on (defaults to true when absent). The name is the
    /// callout's, which had it first; a text box reads the same field rather
    /// than adding a second one meaning the same thing.
    pub callout_boxed: Option<bool>,
    /// Text box / callout: inner margin (padding) in PDF points between the box
    /// border and the text on all four sides (`textMargin` in src/types.ts).
    /// Absent keeps the built-in default inset so older files stay identical.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_margin: Option<f64>,
    /// Text box: its outline — `rect` (or absent), `circle`, `hexagon`,
    /// `triangle`. `boxShape` in src/types.ts; laid out by `annotate::box_layout`.
    pub box_shape: Option<String>,
    /// Text box / callout: `left`, `center`, `right`, `justify`; absent is the
    /// box's default (`annotate::text_align_of`). `textAlign` in src/types.ts.
    pub text_align: Option<String>,
    pub underline: Option<bool>,
    pub strikethrough: Option<bool>,
    /// Text box / callout lettering colour; absent is `color` (the border's).
    /// `textColor` in src/types.ts; read through `annotate::text_color_of`.
    pub text_color: Option<String>,
    /// Text box / callout: each paragraph's list — `bullet`, `number`, or `""`
    /// for plain — one per paragraph of `text`. `paraLists` in src/types.ts;
    /// read through `annotate::paragraph_lists`.
    pub para_lists: Option<Vec<String>>,
    /// The list a box starts with before it has per-paragraph lists (a box
    /// written before them: every paragraph with text is an item).
    pub list_style: Option<String>,
    /// Text box / callout: the text in styled stretches; joined they are `text`
    /// exactly, or they are stale (`annotate::valid_runs`).
    pub runs: Option<Vec<TextRun>>,
    /// Callout: leader line weight, independent of the box's.
    pub leader_width: Option<f64>,
    /// Callout: extra leaders beyond the one held in `points`.
    pub leaders: Option<Vec<Vec<Pt>>>,
    pub scale_id: Option<String>,
    pub measured_value: Option<f64>,
    pub count_index: Option<i64>,
    pub note_icon: Option<String>,
    /// Negative cutout polygons subtracted from measure-area / measure-volume / dynamic-fill.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cutouts: Option<Vec<Vec<Pt>>>,
    /// Curved edge control points: edge index -> quadratic Bezier control point in view space.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub curves: Option<HashMap<String, Pt>>,
    /// Slope / pitch value (with `slope_mode`: "rise-run" | "percent" | "degrees").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slope: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slope_mode: Option<String>,
    /// Grouped count symbol shape: "circle" | "check" | "square" | "triangle" | "diamond" | "star" | "cross".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count_symbol: Option<String>,
    /// Detached measurement label position (in view space, with leader to anchor).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label_pos: Option<Pt>,
    /// Whether per-segment lengths are drawn along polyline/area edges.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_segments: Option<bool>,
    /// Threaded replies (round-trips as ISO 32000 /IRT reply annotations).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replies: Option<Vec<MarkupReply>>,
    /// Timestamped status audit history (carried opaquely).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_history: Option<serde_json::Value>,
    /// Attached site photos (AEC PDF Capture, carried opaquely).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub captures: Option<serde_json::Value>,
    /// Hyperlink target when kind == "hyperlink".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hyperlink: Option<HyperlinkTarget>,
    /// Embedded file attachment when kind == "file-attachment".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachment: Option<FileAttachmentData>,
    /// Redaction overlay / exemption metadata when kind == "redact".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redaction: Option<RedactionData>,
    /// Dynamic Legend configuration (carried opaquely).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legend_config: Option<serde_json::Value>,
    /// Cloud+ attached callout text box in view space.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callout_box: Option<RectBox>,
    /// Original PDF `/NM` when imported from an external PDF editor (external AEC / external PDF viewers).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_nm: Option<String>,
    /// Original PDF `/Name` of an imported `/Stamp` annotation (e.g. `SBApproved`,
    /// `#SubmittalReview`), preserved on save so AEC PDF keeps its identity.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stamp_name: Option<String>,
    /// ID of the foenixPDF `StampTemplate` that placed this stamp (carried opaquely).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stamp_template_id: Option<String>,
    /// Optional compositing blend mode (e.g. `"multiply"`, `"darken"`, `"screen"`)
    /// carried by an imported AEC PDF stamp's `/AP /N` so screen display matches
    /// the PDF's `/BM` compositing over the drawing canvas.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blend_mode: Option<String>,
    /// Colour processing applied to this markup, and the appearance it had
    /// before — see `core/colorProcess.ts`.
    ///
    /// Carried opaquely, and deliberately so. The *result* of processing is
    /// already in `color`, `fill_color` and `image_data`, which is what the
    /// painter and the annotation writer read; these two exist only so the
    /// Properties panel can still say what was applied and still lift it after
    /// the file has been saved and reopened. Typing them here would mean
    /// mirroring a shape this side never looks at, and every field added to it
    /// in TypeScript would silently vanish on the next save until someone
    /// remembered to add it here too.
    pub color_process: Option<serde_json::Value>,
    pub color_source: Option<serde_json::Value>,
    /// A text box's or callout's text as the screen broke it into lines.
    ///
    /// Sent by the frontend with every save, flatten and capture, and never
    /// written back out (`skip_serializing`): it is a property of how the text
    /// was *laid out* on the machine that drew it, not of the markup. The web
    /// view wraps with the real metrics of the font it draws in, and breaking
    /// the lines again here would put the breaks somewhere slightly different —
    /// which is exactly the "three lines on screen, one line in the file"
    /// failure this exists to end. `annotate::text_paragraphs` only wraps for itself
    /// when this is absent (a batch flatten, which has no screen).
    #[serde(skip_serializing)]
    pub layout_lines: Option<Vec<String>>,
    /// Which of `layout_lines` end a paragraph (a justified one is set ragged).
    /// Sent with them and never written back, like them.
    #[serde(skip_serializing)]
    pub layout_para_ends: Option<Vec<bool>>,
    /// Each of `layout_lines` as styled pieces, when the box has runs. Sent
    /// and never written back, like them.
    #[serde(skip_serializing)]
    pub layout_runs: Option<Vec<Vec<StyledSeg>>>,
    /// A measurement's label as the screen letters it — the user's units and
    /// precision, which this side has no way of knowing. Sent and never written
    /// back, like `layout_lines`; `pdf::compute_label_for` only makes its own
    /// (decimal feet) when this is absent (a batch job, which has no screen).
    #[serde(skip_serializing)]
    pub layout_label: Option<String>,
    /// Linked Flag pennant direction ("right" default or "left").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flag_direction: Option<String>,
    /// Pre-rendered Legend table rows sent by the frontend for PDF appearance/flatten. Never stored.
    #[serde(skip_serializing)]
    pub layout_legend_rows: Option<Vec<LegendRow>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct RectBox {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct MarkupReply {
    pub id: String,
    pub author: String,
    pub text: String,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct HyperlinkTarget {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rect: Option<RectBox>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zoom: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct FileAttachmentData {
    pub name: String,
    pub mime: String,
    pub data_base64: String,
    pub size: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct RedactionData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overlay_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exemption_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct LegendRow {
    pub label: String,
    pub color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub count: usize,
    pub length: String,
    pub area: String,
    pub volume: String,
}

impl Default for Markup {
    fn default() -> Self {
        Self {
            id: String::new(),
            kind: String::new(),
            page: 0,
            points: Vec::new(),
            text: None,
            subject: String::new(),
            author: String::new(),
            created_at: 0,
            modified_at: 0,
            color: "#e5484d".into(),
            fill_color: None,
            hatch: None,
            opacity: 1.0,
            fill_opacity: None,
            line_width: 2.0,
            line_style: "solid".into(),
            font_size: 12.0,
            font_family: "Helvetica".into(),
            bold: false,
            italic: false,
            align: "left".into(),
            rotation: 0.0,
            layer: String::new(),
            status: String::new(),
            locked: false,
            group_id: None,
            label: String::new(),
            depth: None,
            custom: HashMap::new(),
            image_data: None,
            width: None,
            height: None,
            arrow_start: false,
            arrow_end: false,
            line_start: None,
            line_end: None,
            ending_fill: None,
            callout_boxed: None,
            text_margin: None,
            box_shape: None,
            text_align: None,
            underline: None,
            strikethrough: None,
            text_color: None,
            para_lists: None,
            list_style: None,
            runs: None,
            leader_width: None,
            leaders: None,
            scale_id: None,
            measured_value: None,
            count_index: None,
            note_icon: None,
            cutouts: None,
            curves: None,
            slope: None,
            slope_mode: None,
            count_symbol: None,
            label_pos: None,
            show_segments: None,
            replies: None,
            status_history: None,
            captures: None,
            hyperlink: None,
            attachment: None,
            redaction: None,
            legend_config: None,
            callout_box: None,
            external_nm: None,
            stamp_name: None,
            stamp_template_id: None,
            blend_mode: None,
            color_process: None,
            color_source: None,
            layout_lines: None,
            layout_para_ends: None,
            layout_runs: None,
            layout_label: None,
            flag_direction: None,
            layout_legend_rows: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Bookmark {
    pub id: String,
    pub title: String,
    pub page: i32,
    #[serde(default)]
    pub children: Vec<Bookmark>,
    #[serde(default)]
    pub is_pdf_outline: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct DocMeta {
    pub title: String,
    pub author: String,
    pub subject: String,
    pub keywords: String,
    pub creator: String,
    pub producer: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct SavePayload {
    pub markups: Vec<Markup>,
    pub calibrations: serde_json::Value,
    pub bookmarks: Vec<Bookmark>,
    pub meta: DocMeta,
    pub custom_columns: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_column_defs: Option<serde_json::Value>,
    pub layers: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spaces: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_labels: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported_annot_nms: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_sets: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantity_links: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub form_fields: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flags: Option<serde_json::Value>,
}

/// A PDF *text string* object (ISO 32000 7.9.2.2) — what `/Contents`, `/T`,
/// `/Subj`, an outline's `/Title` and the Info dictionary hold.
///
/// The bytes go in **unescaped**: lopdf escapes a literal string as it writes
/// it. Running them through `pdf_escape` first, as every one of these used to,
/// escaped them twice — a text box reading `C100-15(2)` arrived in AEC PDF as
/// `C100-15\(2\)`, and a line break as a literal `\n`. Anything outside
/// printable ASCII is written as UTF-16BE with a byte-order mark rather than
/// guessed into PDFDocEncoding, so a degree sign or a curly quote survives.
pub fn pdf_text(s: &str) -> lopdf::Object {
    if s.chars().all(|c| (' '..='~').contains(&c) || c == '\n' || c == '\r' || c == '\t') {
        lopdf::Object::String(s.as_bytes().to_vec(), lopdf::StringFormat::Literal)
    } else {
        let mut bytes = vec![0xfe, 0xff];
        for u in s.encode_utf16() {
            bytes.extend_from_slice(&u.to_be_bytes());
        }
        lopdf::Object::String(bytes, lopdf::StringFormat::Hexadecimal)
    }
}

/// Parse "#rrggbb" to RGB 0..1.
pub fn hex_rgb(hex: &str) -> (f64, f64, f64) {
    let h = hex.trim_start_matches('#');
    let h = if h.len() == 3 {
        h.chars().map(|c| format!("{c}{c}")).collect::<String>()
    } else {
        h.to_string()
    };
    let n = u32::from_str_radix(&h, 16).unwrap_or(0);
    (
        ((n >> 16) & 255) as f64 / 255.0,
        ((n >> 8) & 255) as f64 / 255.0,
        (n & 255) as f64 / 255.0,
    )
}
