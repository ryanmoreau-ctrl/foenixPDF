//! The OCR text layer: the words Tesseract read off a scanned page, written
//! into the page as **invisible text** (render mode 3) laid exactly over the
//! pixels they were read from — what external PDF viewers' and AEC PDF OCR produce.
//!
//! That one choice is what makes OCR worth having: the words are then the
//! page's own text, so every viewer can search them, the Select Text tool can
//! select and copy them, and they are kept by an ordinary save. Before this the
//! text lived in memory as one string per page, was lost on close, and a search
//! hit could only flag the page.
//!
//! Each word is placed on its own, at its own baseline, with `Tz` stretching
//! Helvetica's advance to the width of the word on the scan — so a selection
//! covers the word that is drawn, whatever face the scan was printed in. The
//! words go straight into one content stream per page rather than into a form,
//! so Erase, Cut and Snapshot treat them glyph by glyph like any other text.
//! That stream is marked [`STREAM_KEY`], and running OCR on a page again
//! replaces it rather than stacking a second copy of every word.
//!
//! Positions arrive in **view space** (points, top-left origin, y down, the page
//! as displayed) — the same space markups use — and are drawn in the
//! `view_frame_cm` frame, which is what keeps a `/Rotate`d or offset-box sheet
//! right without any rotation maths here.

use crate::annotate::{view_frame_cm, Painter};
use crate::fonts::FontSet;
use crate::pdf::{append_contents, doc_to_bytes, drop_our_annots, inherited_attr, load_input, load_pdf_mem, page_box, page_rotation, prune_unreachable};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use tauri::ipc::Response;

/// Marks the content stream holding a page's OCR text.
const STREAM_KEY: &[u8] = b"FxOcr";
/// The OCR font's name in the page's `/Font` resources.
const FONT_NAME: &str = "FxOcrF1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrWord {
    pub text: String,
    /// The word's box on the page, view space.
    pub x0: f64,
    pub x1: f64,
    /// Its baseline, view space (y down).
    pub baseline: f64,
    /// The size that puts Helvetica's ascent at the top of the line.
    pub font_size: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrPage {
    /// 0-based.
    pub page: u32,
    pub words: Vec<OcrWord>,
}

fn resolve(doc: &Document, o: Option<Object>) -> Dictionary {
    match o {
        Some(Object::Dictionary(d)) => d,
        Some(Object::Reference(id)) => doc.get_dictionary(id).cloned().unwrap_or_default(),
        _ => Dictionary::new(),
    }
}

/// Point the page's `/Font` resource [`FONT_NAME`] at `font`, or take it out,
/// writing the resources back onto the page itself (as `headers::set_form`).
fn set_font(doc: &mut Document, page_id: ObjectId, font: Option<ObjectId>) {
    let mut res = resolve(doc, inherited_attr(doc, page_id, b"Resources"));
    let mut fonts = resolve(doc, res.get(b"Font").ok().cloned());
    match font {
        Some(id) => fonts.set(FONT_NAME, Object::Reference(id)),
        None if !fonts.has(FONT_NAME.as_bytes()) => return,
        None => {
            fonts.remove(FONT_NAME.as_bytes());
        }
    }
    res.set("Font", Object::Dictionary(fonts));
    if let Ok(d) = doc.get_dictionary_mut(page_id) {
        d.set("Resources", Object::Dictionary(res));
    }
}

/// Take the OCR layer off one page. Returns whether it had one.
fn remove_page(doc: &mut Document, page_id: ObjectId) -> bool {
    let Ok(contents) = doc.get_dictionary(page_id).and_then(|d| d.get(b"Contents")).cloned() else { return false };
    let ours = |doc: &Document, o: &Object| {
        o.as_reference().ok().and_then(|id| doc.get_object(id).ok()).and_then(|o| o.as_stream().ok()).is_some_and(|s| s.dict.has(STREAM_KEY))
    };
    let had = match contents {
        Object::Array(list) => {
            let keep: Vec<Object> = list.iter().filter(|o| !ours(doc, o)).cloned().collect();
            let had = keep.len() != list.len();
            if had {
                if let Ok(d) = doc.get_dictionary_mut(page_id) {
                    d.set("Contents", Object::Array(keep));
                }
            }
            had
        }
        o @ Object::Reference(_) if ours(doc, &o) => {
            if let Ok(d) = doc.get_dictionary_mut(page_id) {
                d.set("Contents", Object::Array(Vec::new()));
            }
            true
        }
        _ => false,
    };
    set_font(doc, page_id, None);
    had
}

/// The content stream for one page's words.
fn layer_ops(words: &[OcrWord], rot: i64, pbox: crate::annotate::PageBox, fonts: &FontSet) -> Vec<u8> {
    let face = fonts.helvetica(false, false);
    let mut body = Painter::new();
    body.op("BT 3 Tr");
    let mut last_size = f64::NAN;
    for w in words {
        let text = w.text.trim();
        if text.is_empty() {
            continue;
        }
        let size = w.font_size.clamp(1.0, 500.0);
        if size != last_size {
            body.op(&format!("/{FONT_NAME} {} Tf", Painter::num(size)));
            last_size = size;
        }
        let natural = face.width(text, size);
        if natural <= 0.0 {
            continue;
        }
        let stretch = ((w.x1 - w.x0).max(0.1) / natural * 100.0).clamp(1.0, 2000.0);
        // a trailing space, unstretched past the word, is what lets a viewer
        // read two words as two words when it joins the runs back up
        body.op(&format!("{} Tz 1 0 0 1 {} {} Tm", Painter::num(stretch), Painter::num(w.x0), Painter::num(-w.baseline)));
        let mut enc = face.encode(&format!("{text} "));
        enc.extend_from_slice(b" Tj");
        body.op(std::str::from_utf8(&enc).unwrap_or("() Tj"));
    }
    body.op("ET");
    let mut p = Painter::new();
    p.save_state();
    p.op(&view_frame_cm(rot, pbox));
    p.op(std::str::from_utf8(&body.finish()).unwrap_or_default());
    p.restore_state();
    let mut ops = b"\n".to_vec();
    ops.extend(p.finish());
    ops.push(b'\n');
    ops
}

/// Put each page's words on it, replacing any OCR layer it already had.
pub(crate) fn apply(doc: &mut Document, pages: &[OcrPage]) -> usize {
    let all = doc.get_pages();
    let mut fonts: Option<FontSet> = None;
    let mut written = 0;
    for pg in pages {
        let Some(&page_id) = all.get(&(pg.page + 1)) else { continue };
        remove_page(doc, page_id);
        if pg.words.iter().all(|w| w.text.trim().is_empty()) {
            continue;
        }
        // Helvetica is standard-14: named, never embedded, so the layer costs
        // only its operators
        let fs = fonts.get_or_insert_with(|| FontSet::add(doc, "Helvetica"));
        let font_id = match fs.resource_dict().get(crate::fonts::FONT_RES[0].as_bytes()) {
            Ok(Object::Reference(id)) => *id,
            _ => continue,
        };
        let ops = layer_ops(&pg.words, page_rotation(doc, page_id), page_box(doc, page_id), fs);
        let mut stream = Stream::new(dictionary! { STREAM_KEY => true }, ops);
        let _ = stream.compress();
        let id = doc.add_object(Object::Stream(stream));
        set_font(doc, page_id, Some(font_id));
        append_contents(doc, page_id, id);
        written += 1;
    }
    written
}

fn for_view(mut doc: Document) -> Result<Vec<u8>, String> {
    let pages = doc.get_pages();
    drop_our_annots(&mut doc, &pages, &BTreeSet::new());
    prune_unreachable(&mut doc);
    doc_to_bytes(&mut doc)
}

/// Write (or replace) the OCR text layer on the pages given. Bytes in, bytes
/// out: the caller swaps them in as one undoable step.
#[tauri::command]
pub async fn apply_ocr_layer(input_path: Option<String>, bytes: Option<Vec<u8>>, pages: Vec<OcrPage>) -> Result<Response, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        Ok(Response::new(apply_to_bytes(&data, &pages)?))
    })
    .await
}

pub fn apply_to_bytes(data: &[u8], pages: &[OcrPage]) -> Result<Vec<u8>, String> {
    let mut doc = load_pdf_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    apply(&mut doc, pages);
    for_view(doc)
}

/// Take every OCR layer foenixPDF wrote out of the document.
#[tauri::command]
pub async fn remove_ocr_layer(input_path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Response, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
        for (_, page_id) in doc.get_pages() {
            remove_page(&mut doc, page_id);
        }
        Ok(Response::new(for_view(doc)?))
    })
    .await
}

/// Which pages (0-based) already carry an OCR layer of ours — so the dialog
/// can tell a page whose only text is our own last run from one that has text
/// of its own, and re-OCR the first while skipping the second.
#[tauri::command]
pub async fn ocr_layer_pages(input_path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Vec<u32>, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
        let mut out = Vec::new();
        for (n, page_id) in doc.get_pages() {
            let Ok(contents) = doc.get_dictionary(page_id).and_then(|d| d.get(b"Contents")) else { continue };
            let refs: Vec<&Object> = match contents {
                Object::Array(a) => a.iter().collect(),
                o => vec![o],
            };
            let has = refs.iter().any(|o| {
                o.as_reference().ok().and_then(|id| doc.get_object(id).ok()).and_then(|o| o.as_stream().ok()).is_some_and(|s| s.dict.has(STREAM_KEY))
            });
            if has {
                out.push(n - 1);
            }
        }
        Ok(out)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one_page(rotate: i64) -> Vec<u8> {
        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();
        let content = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"0.06 0 0 0.06 0 0 cm 0 0 m 10 10 l S".to_vec())));
        let page = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content, "Rotate" => rotate,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        });
        doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 }));
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn words() -> Vec<OcrPage> {
        let w = |text: &str, x0: f64, x1: f64, baseline: f64| OcrWord { text: text.into(), x0, x1, baseline, font_size: 12.0 };
        vec![OcrPage { page: 0, words: vec![w("GENERAL", 100.0, 160.0, 200.0), w("NOTES", 166.0, 205.0, 200.0), w("C100-15(2)", 100.0, 170.0, 220.0)] }]
    }

    fn text_of(data: &[u8]) -> String {
        let doc = Document::load_mem(data).unwrap();
        doc.extract_text(&[1]).unwrap_or_default()
    }

    /// The words go in as text, invisible, and a second run replaces the first.
    /// `FOENIX_OCR_OUT` keeps the file (and a turned page's beside it) so the
    /// placement can be read back with pdf.js.
    #[test]
    fn the_layer_is_invisible_text_and_replaces_itself() {
        let once = apply_to_bytes(&one_page(0), &words()).unwrap();
        let t = text_of(&once);
        assert!(t.contains("GENERAL") && t.contains("C100-15(2)"), "{t}");
        let doc = Document::load_mem(&once).unwrap();
        let ops = String::from_utf8_lossy(&doc.get_page_content(doc.get_pages()[&1]).unwrap()).into_owned();
        assert!(ops.contains("3 Tr"), "invisible");
        let twice = apply_to_bytes(&once, &words()).unwrap();
        assert_eq!(text_of(&twice).matches("GENERAL").count(), 1, "re-running replaces, never stacks");
        let doc = Document::load_mem(&twice).unwrap();
        let mut d = doc;
        for (_, id) in d.get_pages() {
            remove_page(&mut d, id);
        }
        let mut out = Vec::new();
        d.save_to(&mut out).unwrap();
        assert!(!text_of(&out).contains("GENERAL"), "removal takes it out");
        if let Ok(dir) = std::env::var("FOENIX_OCR_OUT") {
            std::fs::write(format!("{dir}/ocr0.pdf"), &once).unwrap();
            std::fs::write(format!("{dir}/ocr90.pdf"), apply_to_bytes(&one_page(90), &words()).unwrap()).unwrap();
        }
    }
}
