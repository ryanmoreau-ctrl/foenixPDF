//! Headers and footers: lines of text at the top and bottom of each page, as
//! AEC PDF Document → Headers & Footers puts them there.
//!
//! They are **page content**, not annotations — a header is part of the sheet,
//! prints with it and cannot be selected and dragged off it. Each page gets a
//! Form XObject holding them, with its own fonts, drawn by one content stream
//! of its own — marked in its dictionary ([`STREAM_KEY`]) — and named
//! [`XOBJECT_NAME`] in the page's resources. A later edit or removal takes out
//! exactly those two and nothing of the page's own, and the fonts go with the
//! form, so applying again and again does not grow the file. Inside, the text
//! is `/Artifact` marked content of type `/Pagination` (ISO 32000 14.8.2.2.2),
//! which is what tells a screen reader or a text extractor that it is running
//! furniture, not body text.
//!
//! The settings that made them go in the catalog ([`CATALOG_KEY`]), as the
//! dialog's own JSON — which this side never reads — so that opening the dialog
//! on the file again shows what was applied and Apply replaces it. Everything
//! the dialog can resolve itself (the date, the file name, the author) arrives
//! here already resolved; what is left are the tokens that differ page by page:
//! `{page}`, `{pages}`, `{label}` and `{bates}`.

use crate::annotate::{view_frame_cm, Painter};
use crate::fonts::FontSet;
use crate::model::Markup;
use crate::pdf::{append_contents, doc_to_bytes, drop_our_annots, inherited_attr, load_input, load_pdf_mem, page_box, page_rotation, prune_unreachable};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream, StringFormat};
use serde::Deserialize;
use std::collections::BTreeSet;
use tauri::ipc::Response;

/// Marks the content streams this module wrote.
const STREAM_KEY: &[u8] = b"FxHeaderFooter";
/// The form's name in each page's `/XObject` resources.
const XOBJECT_NAME: &str = "FxHeaderFooter";
/// Where the dialog's settings are kept, in the document catalog.
const CATALOG_KEY: &[u8] = b"FxHeaderFooter";

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Bates {
    pub prefix: String,
    pub suffix: String,
    pub digits: u32,
    pub start: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HeaderFooter {
    /// The dialog's settings, kept verbatim in the file for the next edit.
    pub settings: String,
    /// Header left, centre, right; footer left, centre, right. A box may hold
    /// several lines.
    pub boxes: [String; 6],
    pub font_family: String,
    pub font_size: f64,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub color: String,
    /// Top, bottom, left, right, in points: from the edge of the page as
    /// displayed to the nearest edge of the text.
    pub margins: [f64; 4],
    /// 0-based pages to put them on.
    pub pages: Vec<u32>,
    /// What `{page}` reads on the first page of the document.
    pub start_number: i64,
    /// Each page's label, for `{label}` — the sheet number a drawing set shows.
    pub labels: Vec<String>,
    pub bates: Bates,
}

impl Default for HeaderFooter {
    fn default() -> Self {
        Self {
            settings: String::new(),
            boxes: Default::default(),
            font_family: "Helvetica".into(),
            font_size: 10.0,
            bold: false,
            italic: false,
            underline: false,
            color: "#000000".into(),
            margins: [36.0, 36.0, 36.0, 36.0],
            pages: Vec::new(),
            start_number: 1,
            labels: Vec::new(),
            bates: Bates { digits: 6, start: 1, ..Default::default() },
        }
    }
}

/// The per-page values the tokens stand for.
struct PageValues {
    page: String,
    pages: String,
    label: String,
    bates: String,
}

fn fill(template: &str, v: &PageValues) -> String {
    template.replace("{page}", &v.page).replace("{pages}", &v.pages).replace("{label}", &v.label).replace("{bates}", &v.bates)
}

/// Point the page's `/XObject` resource [`XOBJECT_NAME`] at `form`, or take it
/// out. The resources are written back onto the page itself, resolved from
/// wherever they were — a reference, or a parent in the page tree.
fn set_form(doc: &mut Document, page_id: ObjectId, form: Option<ObjectId>) {
    let resolve = |doc: &Document, o: Option<Object>| -> Dictionary {
        match o {
            Some(Object::Dictionary(d)) => d,
            Some(Object::Reference(id)) => doc.get_dictionary(id).cloned().unwrap_or_default(),
            _ => Dictionary::new(),
        }
    };
    let mut res = resolve(doc, inherited_attr(doc, page_id, b"Resources"));
    let mut xo = resolve(doc, res.get(b"XObject").ok().cloned());
    match form {
        Some(id) => xo.set(XOBJECT_NAME, Object::Reference(id)),
        // a page that never had one is left exactly as it was
        None if !xo.has(XOBJECT_NAME.as_bytes()) => return,
        None => {
            xo.remove(XOBJECT_NAME.as_bytes());
        }
    }
    res.set("XObject", Object::Dictionary(xo));
    if let Ok(d) = doc.get_dictionary_mut(page_id) {
        d.set("Resources", Object::Dictionary(res));
    }
}

/// Take out every header and footer this module put in, and the settings.
/// Returns how many pages had one.
fn remove(doc: &mut Document) -> usize {
    let mut pages_touched = 0;
    for (_, page_id) in doc.get_pages() {
        let Ok(contents) = doc.get_dictionary(page_id).and_then(|d| d.get(b"Contents")).cloned() else { continue };
        let ours = |doc: &Document, o: &Object| {
            o.as_reference().ok().and_then(|id| doc.get_object(id).ok()).and_then(|o| o.as_stream().ok()).is_some_and(|s| s.dict.has(STREAM_KEY))
        };
        match contents {
            Object::Array(list) => {
                let keep: Vec<Object> = list.iter().filter(|o| !ours(doc, o)).cloned().collect();
                if keep.len() != list.len() {
                    pages_touched += 1;
                    if let Ok(d) = doc.get_dictionary_mut(page_id) {
                        d.set("Contents", Object::Array(keep));
                    }
                }
            }
            o @ Object::Reference(_) if ours(doc, &o) => {
                pages_touched += 1;
                if let Ok(d) = doc.get_dictionary_mut(page_id) {
                    d.set("Contents", Object::Array(Vec::new()));
                }
            }
            _ => {}
        }
        set_form(doc, page_id, None);
    }
    if let Ok(root) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        if let Ok(d) = doc.get_dictionary_mut(root) {
            d.remove(CATALOG_KEY);
        }
    }
    pages_touched
}

/// The settings the last Apply stored, if this file has any.
fn stored(doc: &Document) -> Option<String> {
    let root = doc.trailer.get(b"Root").and_then(|o| o.as_reference()).ok()?;
    let s = doc.get_dictionary(root).ok()?.get(CATALOG_KEY).ok()?.as_str().ok()?;
    String::from_utf8(s.to_vec()).ok()
}

/// Put `hf` on its pages, replacing whatever headers and footers were there.
fn apply(doc: &mut Document, hf: &HeaderFooter) -> Result<(), String> {
    remove(doc);
    let pages = doc.get_pages();
    let total = pages.len() as i64;
    let face_of = Markup { font_family: hf.font_family.clone(), bold: hf.bold, italic: hf.italic, ..Default::default() };
    let size = hf.font_size.clamp(1.0, 200.0);
    let wanted: BTreeSet<u32> = hf.pages.iter().copied().collect();

    // Every page's text resolved first: an embedded font can only spell what
    // it was told about before it was cut down.
    let mut per_page: Vec<(ObjectId, [String; 6])> = Vec::new();
    for (k, &p) in wanted.iter().enumerate() {
        let Some(&page_id) = pages.get(&(p + 1)) else { continue };
        let b = &hf.bates;
        let v = PageValues {
            page: (p as i64 + hf.start_number).to_string(),
            pages: (total + hf.start_number - 1).to_string(),
            label: hf.labels.get(p as usize).cloned().unwrap_or_else(|| (p + 1).to_string()),
            bates: format!("{}{:0width$}{}", b.prefix, b.start + k as u64, b.suffix, width = b.digits.min(20) as usize),
        };
        per_page.push((page_id, hf.boxes.clone().map(|t| fill(&t, &v))));
    }
    if per_page.iter().all(|(_, boxes)| boxes.iter().all(|t| t.trim().is_empty())) {
        return Ok(());
    }
    let all_text: String = per_page.iter().flat_map(|(_, b)| b.iter().map(String::as_str)).collect();
    let mut fonts = FontSet::add(doc, "Helvetica");
    fonts.prepare(doc, &[(&face_of, all_text)]);

    for (page_id, boxes) in per_page {
        let pbox = page_box(doc, page_id);
        let rot = page_rotation(doc, page_id);
        let (vw, vh) = if rot.rem_euclid(180) == 90 { (pbox.h(), pbox.w()) } else { (pbox.w(), pbox.h()) };
        let face = fonts.face(&face_of);
        let [top, bottom, left, right] = hf.margins;
        let line_h = size * 1.2;
        let (ascent, descent) = (size * 0.8, size * 0.2);

        let mut p = Painter::new();
        for (part, subtype) in [(0usize, "Header"), (3, "Footer")] {
            let mut body = Painter::new();
            for col in 0..3 {
                let lines: Vec<&str> = boxes[part + col].split('\n').map(|l| l.trim_end_matches('\r')).collect();
                if lines.iter().all(|l| l.is_empty()) {
                    continue;
                }
                let n = lines.len() as f64;
                for (i, line) in lines.iter().enumerate() {
                    // view space: y down from the top of the page as displayed
                    let baseline = if part == 0 { top + ascent + i as f64 * line_h } else { vh - bottom - descent - (n - 1.0 - i as f64) * line_h };
                    let w = face.width(line, size);
                    let x = match col {
                        0 => left,
                        1 => (vw - w) / 2.0,
                        _ => vw - right - w,
                    };
                    // the view frame (`view_frame_cm`) is y-up off the top-left corner
                    body.text(&face, size, x, -baseline, line, &hf.color);
                    if hf.underline && !line.is_empty() {
                        body.stroke_color(&hf.color);
                        body.line_width((size * 0.06).max(0.3));
                        body.moveto(x, -(baseline + size * 0.12));
                        body.lineto(x + w, -(baseline + size * 0.12));
                        body.stroke();
                    }
                }
            }
            let ops = body.finish();
            if ops.is_empty() {
                continue;
            }
            p.op(&format!("/Artifact <</Type /Pagination /Subtype /{subtype}>> BDC"));
            p.save_state();
            p.op(&view_frame_cm(rot, pbox));
            p.op(std::str::from_utf8(&ops).unwrap_or_default());
            p.restore_state();
            p.op("EMC");
        }
        let bbox = [pbox.x0, pbox.y0, pbox.x1, pbox.y1];
        let mut form = Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "BBox" => Object::Array(bbox.into_iter().map(|v: f64| Object::Real(v as f32)).collect()),
                "Resources" => dictionary! { "Font" => fonts.resource_dict() },
            },
            p.finish(),
        );
        let _ = form.compress();
        let form_id = doc.add_object(Object::Stream(form));
        set_form(doc, page_id, Some(form_id));
        let draw = Stream::new(dictionary! { STREAM_KEY => true }, format!("\nq /{XOBJECT_NAME} Do Q\n").into_bytes());
        let id = doc.add_object(Object::Stream(draw));
        append_contents(doc, page_id, id);
    }

    if let Ok(root) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        if let Ok(d) = doc.get_dictionary_mut(root) {
            d.set(CATALOG_KEY, Object::String(hf.settings.clone().into_bytes(), StringFormat::Literal));
        }
    }
    Ok(())
}

/// The rewritten document as the viewer gets it: without our annotations, as
/// `pdf::finish` hands back every rewrite — the app draws those itself, and the
/// reload that follows (`contentOnly`) does not strip them again.
fn for_view(mut doc: Document) -> Result<Vec<u8>, String> {
    let pages = doc.get_pages();
    drop_our_annots(&mut doc, &pages, &BTreeSet::new());
    prune_unreachable(&mut doc);
    doc_to_bytes(&mut doc)
}

/// Add (or replace) the headers and footers. Bytes in, bytes out, as a page
/// operation: the caller swaps them in as an undoable step.
#[tauri::command]
pub async fn apply_header_footer(input_path: Option<String>, bytes: Option<Vec<u8>>, spec: HeaderFooter) -> Result<Response, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        Ok(Response::new(apply_to_bytes(&data, &spec)?))
    })
    .await
}

/// [`apply_header_footer`] on bytes in hand — for the examples and tests.
pub fn apply_to_bytes(data: &[u8], spec: &HeaderFooter) -> Result<Vec<u8>, String> {
    let mut doc = load_pdf_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    apply(&mut doc, spec)?;
    for_view(doc)
}

/// Take every header and footer out.
#[tauri::command]
pub async fn remove_header_footer(input_path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Response, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
        remove(&mut doc);
        Ok(Response::new(for_view(doc)?))
    })
    .await
}

/// The settings the file's headers and footers were made with, if it has any.
#[tauri::command]
pub async fn read_header_footer(input_path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Option<String>, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
        Ok(stored(&doc))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one_page(rotate: i64) -> Document {
        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();
        let content = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"0 0 m 10 10 l S".to_vec())));
        let page = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content, "Rotate" => rotate,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        });
        doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 }));
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        doc
    }

    fn spec(boxes: [&str; 6]) -> HeaderFooter {
        HeaderFooter { settings: "{\"x\":1}".into(), boxes: boxes.map(String::from), pages: vec![0], ..Default::default() }
    }

    /// The page's own content, then the header form's if it has one.
    fn page_text(doc: &Document) -> String {
        let page = doc.get_pages()[&1];
        let mut text = String::from_utf8_lossy(&doc.get_page_content(page).unwrap()).into_owned();
        let form = doc
            .get_dictionary(page)
            .and_then(|d| d.get(b"Resources"))
            .and_then(|r| r.as_dict())
            .and_then(|r| r.get(b"XObject"))
            .and_then(|x| x.as_dict())
            .and_then(|x| x.get(XOBJECT_NAME.as_bytes()))
            .and_then(|f| f.as_reference());
        if let Ok(id) = form {
            let mut s = doc.get_object(id).unwrap().as_stream().unwrap().clone();
            let _ = s.decompress();
            text.push_str(&String::from_utf8_lossy(&s.content));
        }
        text
    }

    /// The tokens are filled in per page, the text lands in a marked stream of
    /// its own, and applying again replaces it rather than adding a second.
    #[test]
    fn a_header_is_written_once_and_replaced() {
        let mut doc = one_page(0);
        let mut hf = spec(["{page} of {pages}", "", "", "", "{bates}", ""]);
        hf.bates = Bates { prefix: "JOB-".into(), suffix: "".into(), digits: 4, start: 7 };
        apply(&mut doc, &hf).unwrap();
        let text = page_text(&doc);
        assert!(text.contains("(1 of 1) Tj"), "{text}");
        assert!(text.contains("(JOB-0007) Tj"), "{text}");
        assert!(text.contains("/Subtype /Header") && text.contains("/Subtype /Footer"), "{text}");
        assert_eq!(stored(&doc).as_deref(), Some("{\"x\":1}"));
        apply(&mut doc, &spec(["Rev B", "", "", "", "", ""])).unwrap();
        let text = page_text(&doc);
        assert!(text.contains("(Rev B) Tj") && !text.contains("of 1"), "{text}");
        assert_eq!(remove(&mut doc), 1);
        let text = page_text(&doc);
        assert!(!text.contains("Tj") && !text.contains("Do") && text.contains("10 10 l"), "the page's own content stays: {text}");
        assert_eq!(stored(&doc), None);
    }

    /// On a turned page the header is at the top of the page as it is seen,
    /// which is the frame `view_frame_cm` sets up.
    /// A page whose `/Contents` names an array object keeps a flat list of
    /// streams — nested, the array was an entry no reader can draw.
    #[test]
    fn contents_held_in_an_array_object_stay_streams() {
        let mut doc = one_page(0);
        let page = doc.get_pages()[&1];
        let own = doc.get_dictionary(page).unwrap().get(b"Contents").unwrap().clone();
        let arr = doc.add_object(Object::Array(vec![own]));
        doc.get_dictionary_mut(page).unwrap().set("Contents", arr);
        apply(&mut doc, &spec(["x", "", "", "", "", ""])).unwrap();
        let list = doc.get_dictionary(page).unwrap().get(b"Contents").unwrap().as_array().unwrap().clone();
        for o in &list {
            assert!(doc.get_object(o.as_reference().unwrap()).unwrap().as_stream().is_ok(), "{list:?}");
        }
        assert!(page_text(&doc).contains("10 10 l") && page_text(&doc).contains("(x) Tj"));
    }

    /// Applying again and again leaves the file the size it was: the old form
    /// and its fonts go when the new one goes in.
    #[test]
    fn reapplying_does_not_grow_the_file() {
        let mut doc = one_page(0);
        let mut sizes = Vec::new();
        for _ in 0..3 {
            apply(&mut doc, &spec(["{page}", "Title", "", "", "", "x"])).unwrap();
            prune_unreachable(&mut doc);
            sizes.push(doc.objects.len());
        }
        assert_eq!(sizes[1], sizes[2], "{sizes:?}");
        assert_eq!(sizes[0], sizes[1], "{sizes:?}");
    }

    #[test]
    fn a_header_follows_the_page_as_displayed() {
        let mut doc = one_page(90);
        apply(&mut doc, &spec(["", "", "", "", "", "x"])).unwrap();
        let text = page_text(&doc);
        assert!(text.contains(&view_frame_cm(90, crate::annotate::PageBox::size(612.0, 792.0))), "{text}");
    }
}
