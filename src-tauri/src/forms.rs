//! Interactive PDF Forms (ISO 32000 AcroForm) reader, filler and author.
//!
//! - Reads `/Widget` annotations across every page (`/Tx` text, `/Btn`
//!   checkbox/radio, `/Ch` dropdown/listbox, `/Sig` signature), inheriting
//!   `/FT`, `/T`, `/V`, `/Opt`, `/Ff` from parent field dictionaries.
//! - Saves filled values back to `/V`, `/AS` AND regenerates `/AP /N`
//!   appearance streams so every PDF viewer displays the filled values cleanly.
//! - Authors new form fields (`/Tx`, `/Btn`, `/Ch`, `/Sig`) directly into the
//!   catalog's `/AcroForm /Fields` and page `/Annots`.

use crate::annotate::{to_pdf, FontSet, Painter};
use crate::doccache::DocCache;
use crate::import_annots::{decode_pdf_string, from_pdf};
use crate::model::{pdf_text, Pt, RectBox};
use crate::pdf::{doc_to_bytes, load_input, load_pdf_mem, page_box, page_rotation, with_dict};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tauri::ipc::Response;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfFormField {
    pub id: String,
    pub name: String,
    /// "text" | "checkbox" | "radio" | "dropdown" | "listbox" | "signature"
    pub kind: String,
    pub page: u32, // 0-based
    pub rect: RectBox,
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub export_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub multiline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_align: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_new: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified: Option<bool>,
}

fn acroform_dict(doc: &Document) -> Option<&Dictionary> {
    let root_id = doc.trailer.get(b"Root").ok()?.as_reference().ok()?;
    let root = doc.get_dictionary(root_id).ok()?;
    match root.get(b"AcroForm").ok()? {
        Object::Reference(r) => doc.get_dictionary(*r).ok(),
        Object::Dictionary(d) => Some(d),
        _ => None,
    }
}

/// Parse the font size from a PDF Default Appearance (`/DA`) string such as
/// `"0 g /Helv 9.5 Tf"` or `"/Calibri 0 Tf 0 g"`. Returns `Some(0.0)` for
/// PDF's auto-fit font size (`0 Tf`).
pub(crate) fn parse_da_font_size(da: &str) -> Option<f64> {
    let tokens: Vec<&str> = da.split_whitespace().collect();
    for i in 1..tokens.len() {
        if tokens[i] == "Tf" {
            if let Ok(sz) = tokens[i - 1].parse::<f64>() {
                if sz.is_finite() && sz >= 0.0 && sz <= 144.0 {
                    return Some(sz);
                }
            }
        }
    }
    None
}

fn extract_widget_font_size(doc: &Document, oid: ObjectId) -> Option<f64> {
    let da_obj = inherited(doc, oid, b"DA").or_else(|| {
        acroform_dict(doc).and_then(|ad| {
            ad.get(b"DA").ok().map(|v| match v {
                Object::Reference(r) => doc.get_object(*r).unwrap_or(v),
                other => other,
            })
        })
    });
    match da_obj {
        Some(Object::String(b, _)) => parse_da_font_size(&decode_pdf_string(b)),
        _ => None,
    }
}

fn extract_widget_align(doc: &Document, oid: ObjectId) -> Option<String> {
    let q_obj = inherited(doc, oid, b"Q").or_else(|| {
        acroform_dict(doc).and_then(|ad| {
            ad.get(b"Q").ok().map(|v| match v {
                Object::Reference(r) => doc.get_object(*r).unwrap_or(v),
                other => other,
            })
        })
    });
    match q_obj.and_then(|o| o.as_i64().ok()) {
        Some(1) => Some("center".into()),
        Some(2) => Some("right".into()),
        _ => None,
    }
}

fn widget_mk_flags(doc: &Document, oid: ObjectId) -> (bool, bool) {
    let mk = doc.get_dictionary(oid).ok().and_then(|d| {
        d.get(b"MK").ok().and_then(|o| match o {
            Object::Reference(r) => doc.get_dictionary(*r).ok(),
            Object::Dictionary(dd) => Some(dd),
            _ => None,
        })
    });
    let Some(mk) = mk else { return (false, false) };
    let has_bg = mk.get(b"BG").ok().and_then(|o| o.as_array().ok()).is_some_and(|a| !a.is_empty());
    let has_bc = mk.get(b"BC").ok().and_then(|o| o.as_array().ok()).is_some_and(|a| !a.is_empty());
    (has_bg, has_bc)
}

fn estimate_helvetica_width(s: &str, font_size: f64) -> f64 {
    let mut units = 0.0;
    for ch in s.chars() {
        units += match ch {
            'i' | 'l' | 'I' | '|' | '!' | '.' | ',' | ':' | ';' | '\'' | '`' => 0.28,
            'j' | 'f' | 'r' | 't' | '(' | ')' | '[' | ']' | '-' | '/' | '\\' => 0.34,
            ' ' => 0.28,
            'm' | 'w' | 'M' | 'W' | '@' | '%' => 0.84,
            'A'..='Z' => 0.67,
            '0'..='9' => 0.56,
            _ => 0.54,
        };
    }
    units * font_size
}

fn wrap_lines_for_width(text: &str, max_w: f64, font_size: f64) -> Vec<String> {
    let limit = max_w.max(font_size * 2.0);
    let mut out = Vec::new();
    for para in text.split('\n') {
        let para = para.trim_end_matches('\r');
        if para.is_empty() {
            out.push(String::new());
            continue;
        }
        let mut cur = String::new();
        for word in para.split(' ') {
            if cur.is_empty() {
                cur.push_str(word);
            } else {
                let candidate = format!("{cur} {word}");
                if estimate_helvetica_width(&candidate, font_size) <= limit {
                    cur = candidate;
                } else {
                    out.push(cur);
                    cur = word.to_string();
                }
            }
        }
        if !cur.is_empty() {
            out.push(cur);
        }
    }
    out
}

fn inherited<'a>(doc: &'a Document, id: ObjectId, key: &[u8]) -> Option<&'a Object> {
    let mut cur = Some(id);
    let mut depth = 0;
    while let Some(oid) = cur {
        if depth > 16 {
            break;
        }
        depth += 1;
        let Ok(d) = doc.get_dictionary(oid) else { break };
        if let Ok(v) = d.get(key) {
            return Some(match v {
                Object::Reference(r) => doc.get_object(*r).unwrap_or(v),
                other => other,
            });
        }
        cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    None
}

fn full_field_name(doc: &Document, id: ObjectId) -> String {
    let mut parts = Vec::new();
    let mut cur = Some(id);
    let mut depth = 0;
    while let Some(oid) = cur {
        if depth > 16 {
            break;
        }
        depth += 1;
        let Ok(d) = doc.get_dictionary(oid) else { break };
        if let Ok(Object::String(b, _)) = d.get(b"T") {
            parts.push(decode_pdf_string(b));
        }
        cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    parts.reverse();
    parts.join(".")
}

fn as_f64(o: &Object) -> Option<f64> {
    match o {
        Object::Real(r) => Some(*r as f64),
        Object::Integer(i) => Some(*i as f64),
        _ => None,
    }
}

/// Extract all AcroForm widget fields from `doc`.
pub fn extract_form_fields(doc: &Document) -> Vec<PdfFormField> {
    let mut out = Vec::new();
    let pages = doc.get_pages();

    for (&page_no1, &page_id) in &pages {
        let page0 = page_no1 - 1;
        let pbox = page_box(doc, page_id);
        let rot = page_rotation(doc, page_id);

        let annots_obj = match doc.get_dictionary(page_id).ok().and_then(|d| d.get(b"Annots").ok()) {
            Some(Object::Reference(id)) => doc.get_object(*id).ok(),
            Some(other) => Some(other),
            None => None,
        };
        let Some(Object::Array(annots)) = annots_obj else { continue };

        for item in annots {
            let Object::Reference(oid) = item else { continue };
            let Ok(d) = doc.get_dictionary(*oid) else { continue };
            if d.get(b"Subtype").ok().and_then(|o| o.as_name().ok()) != Some(b"Widget".as_slice()) {
                continue;
            }
            let Some(rect_arr) = d.get(b"Rect").ok().and_then(|o| o.as_array().ok()) else { continue };
            let nums: Vec<f64> = rect_arr.iter().filter_map(as_f64).collect();
            if nums.len() != 4 {
                continue;
            }
            let p0 = from_pdf(nums[0].min(nums[2]), nums[1].max(nums[3]), rot, pbox);
            let p1 = from_pdf(nums[0].max(nums[2]), nums[1].min(nums[3]), rot, pbox);
            let rect = RectBox {
                x: p0.x.min(p1.x),
                y: p0.y.min(p1.y),
                w: (p1.x - p0.x).abs().max(4.0),
                h: (p1.y - p0.y).abs().max(4.0),
            };

            let ft = inherited(doc, *oid, b"FT")
                .and_then(|o| o.as_name().ok())
                .map(|n| String::from_utf8_lossy(n).into_owned())
                .unwrap_or_else(|| "Tx".into());
            let ff = inherited(doc, *oid, b"Ff")
                .and_then(|o| o.as_i64().ok())
                .unwrap_or(0);
            let read_only = (ff & 1) != 0;
            let required = (ff & 2) != 0;
            let multiline = (ff & (1 << 12)) != 0;
            let is_radio = (ff & (1 << 15)) != 0;
            let is_pushbutton = (ff & (1 << 16)) != 0;
            let is_combo = (ff & (1 << 17)) != 0;

            if ft == "Btn" && is_pushbutton {
                continue; // skip non-value pushbuttons
            }

            let kind = match ft.as_str() {
                "Tx" => "text",
                "Btn" => if is_radio { "radio" } else { "checkbox" },
                "Ch" => if is_combo { "dropdown" } else { "listbox" },
                "Sig" => "signature",
                _ => "text",
            };

            let name = full_field_name(doc, *oid);
            let field_name = if name.is_empty() {
                format!("field_{}_{}", oid.0, oid.1)
            } else {
                name
            };

            let val_str = match inherited(doc, *oid, b"V") {
                Some(Object::String(b, _)) => decode_pdf_string(b),
                Some(Object::Name(n)) => String::from_utf8_lossy(n).into_owned(),
                _ => String::new(),
            };

            // Determine export value for checkboxes/radios from /AP /N dictionary keys
            let export_val = d
                .get(b"AP")
                .ok()
                .and_then(|o| o.as_dict().ok())
                .and_then(|ap| ap.get(b"N").ok())
                .and_then(|n| match n {
                    Object::Reference(r) => doc.get_dictionary(*r).ok(),
                    Object::Dictionary(dd) => Some(dd),
                    _ => None,
                })
                .and_then(|nd| {
                    nd.iter()
                        .map(|(k, _)| String::from_utf8_lossy(k).into_owned())
                        .find(|k| k != "Off")
                })
                .unwrap_or_else(|| "Yes".into());

            let checked = if kind == "checkbox" || kind == "radio" {
                let as_name = d
                    .get(b"AS")
                    .ok()
                    .and_then(|o| o.as_name().ok())
                    .map(|n| String::from_utf8_lossy(n).into_owned());
                let active = as_name.unwrap_or_else(|| val_str.clone());
                Some(!active.is_empty() && active != "Off")
            } else {
                None
            };

            let options = if kind == "dropdown" || kind == "listbox" {
                inherited(doc, *oid, b"Opt").and_then(|o| o.as_array().ok()).map(|arr| {
                    arr.iter()
                        .filter_map(|it| match it {
                            Object::String(b, _) => Some(decode_pdf_string(b)),
                            Object::Array(pair) => pair.last().and_then(|x| match x {
                                Object::String(b, _) => Some(decode_pdf_string(b)),
                                _ => None,
                            }),
                            _ => None,
                        })
                        .collect()
                })
            } else {
                None
            };

            let font_size = extract_widget_font_size(doc, *oid);
            let text_align = extract_widget_align(doc, *oid);

            out.push(PdfFormField {
                id: format!("widget-{}-{}", oid.0, oid.1),
                name: field_name,
                kind: kind.into(),
                page: page0,
                rect,
                value: val_str,
                checked,
                options,
                export_value: if kind == "checkbox" || kind == "radio" {
                    Some(export_val)
                } else {
                    None
                },
                read_only: if read_only { Some(true) } else { None },
                required: if required { Some(true) } else { None },
                multiline: if multiline { Some(true) } else { None },
                font_size,
                text_align,
                is_new: None,
                modified: None,
            });
        }
    }
    out
}

struct WidgetApSpec<'a> {
    kind: &'a str,
    w: f64,
    h: f64,
    value: &'a str,
    export_val: &'a str,
    font_size: f64,
    multiline: bool,
    text_align: Option<&'a str>,
    is_new: bool,
    draw_bg: bool,
    draw_border: bool,
}

/// Build an ISO 32000 appearance stream (`/AP /N`) for a text, choice, or checkbox widget.
fn build_widget_ap(doc: &mut Document, fonts: &FontSet, spec: &WidgetApSpec<'_>, checked: bool) -> ObjectId {
    let WidgetApSpec {
        kind,
        w,
        h,
        value,
        font_size,
        multiline,
        text_align,
        is_new,
        draw_bg,
        draw_border,
        ..
    } = *spec;
    let mut p = Painter::new();
    let f = fonts.helvetica(false, false);

    if is_new {
        // Newly authored fields get a clean light backdrop & subtle border.
        p.fill_color("#f8fafc");
        p.stroke_color("#94a3b8");
        p.line_width(0.6);
        p.rect(0.3, 0.3, (w - 0.6).max(1.0), (h - 0.6).max(1.0));
        p.fill_stroke();
    } else {
        if draw_bg || kind == "dropdown" || kind == "listbox" {
            p.fill_color("#ffffff");
            p.rect(0.0, 0.0, w.max(1.0), h.max(1.0));
            p.fill();
        }
        if draw_border || kind == "checkbox" || kind == "radio" {
            p.stroke_color("#0f172a");
            p.line_width(0.75);
            p.rect(0.375, 0.375, (w - 0.75).max(1.0), (h - 0.75).max(1.0));
            p.stroke();
        }
    }

    match kind {
        "checkbox" | "radio" => {
            if checked {
                p.stroke_color("#0f172a");
                p.line_width((w.min(h) * 0.14).clamp(1.2, 3.0));
                if kind == "radio" {
                    p.fill_color("#0f172a");
                    p.ellipse_path(w / 2.0, h / 2.0, w * 0.28, h * 0.28);
                    p.fill();
                } else {
                    // crisp checkmark
                    p.moveto(w * 0.2, h * 0.5);
                    p.lineto(w * 0.42, h * 0.25);
                    p.lineto(w * 0.82, h * 0.78);
                    p.stroke();
                }
            }
        }
        _ => {
            if !value.is_empty() {
                let effective_multiline = multiline || (h > 22.0 && value.contains('\n'));
                let sz = if font_size > 0.0 {
                    if effective_multiline {
                        font_size.clamp(5.0, 36.0)
                    } else {
                        font_size.clamp(5.0, (h * 0.85).max(6.0))
                    }
                } else if effective_multiline {
                    9.5f64.min((h * 0.65).max(6.0))
                } else {
                    (h * 0.72).clamp(6.0, 12.0)
                };

                let lines = if effective_multiline {
                    wrap_lines_for_width(value, (w - 5.0).max(10.0), sz)
                } else {
                    vec![value.replace(['\r', '\n'], " ")]
                };

                let mut y = if effective_multiline {
                    let top = h - sz - 2.0;
                    if top < 1.5 { ((h - sz * 0.72) / 2.0).max(1.5) } else { top }
                } else {
                    ((h - sz * 0.72) / 2.0).max(1.5)
                };

                for line in &lines {
                    if y < 1.0 {
                        break;
                    }
                    let lw = estimate_helvetica_width(line, sz);
                    let x = match text_align {
                        Some("center") => ((w - lw) / 2.0).max(2.0),
                        Some("right") => (w - lw - 2.5).max(2.0),
                        _ => 2.5,
                    };
                    p.text(&f, sz, x, y, line, "#0f172a");
                    y -= sz * 1.18;
                }
            }
        }
    }

    let ap_stream = Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "BBox" => vec![0.into(), 0.into(), Object::Real(w as f32), Object::Real(h as f32)],
            "Resources" => Object::Dictionary(dictionary! {
                "Font" => Object::Dictionary(fonts.resource_dict()),
            }),
        },
        p.finish(),
    );
    doc.add_object(Object::Stream(ap_stream))
}

/// Build the `/AP` dictionary for a widget:
/// - For `/Btn` checkboxes and radio buttons, ISO 32000 12.7.4.2.3 REQUIRES `/AP /N`
///   to be a sub-dictionary mapping `/<export_value>` and `/Off` to separate Form XObjects!
/// - For text/choice/signature fields, `/AP /N` is a single Form XObject stream.
fn build_widget_ap_dict(doc: &mut Document, fonts: &FontSet, spec: &WidgetApSpec<'_>) -> Dictionary {
    if spec.kind == "checkbox" || spec.kind == "radio" {
        let on_id = build_widget_ap(doc, fonts, spec, true);
        let off_id = build_widget_ap(doc, fonts, spec, false);
        let mut states = Dictionary::new();
        states.set(spec.export_val.as_bytes().to_vec(), Object::Reference(on_id));
        states.set("Off", Object::Reference(off_id));
        dictionary! { "N" => Object::Dictionary(states) }
    } else {
        let ap_id = build_widget_ap(doc, fonts, spec, false);
        dictionary! { "N" => Object::Reference(ap_id) }
    }
}

/// Apply filled form values AND create any newly authored form fields inside `doc`.
pub fn apply_form_fields_to_doc(doc: &mut Document, fields: &[PdfFormField]) -> Result<usize, String> {
    if fields.is_empty() {
        return Ok(0);
    }
    let fonts = FontSet::add(doc, "Helvetica");
    let pages = doc.get_pages();

    // Index existing widget IDs by both `widget-{num}-{gen}` AND authored `/FxFieldId`
    // so re-saving newly authored form fields updates them in place instead of duplicating!
    let mut existing_by_id: HashMap<String, ObjectId> = HashMap::new();
    for (&_, &page_id) in &pages {
        let annots_obj = match doc.get_dictionary(page_id).ok().and_then(|d| d.get(b"Annots").ok()) {
            Some(Object::Reference(id)) => doc.get_object(*id).ok(),
            Some(other) => Some(other),
            None => None,
        };
        if let Some(Object::Array(annots)) = annots_obj {
            for item in annots {
                if let Object::Reference(oid) = item {
                    existing_by_id.insert(format!("widget-{}-{}", oid.0, oid.1), *oid);
                    if let Ok(d) = doc.get_dictionary(*oid) {
                        if let Ok(Object::String(b, _)) = d.get(b"FxFieldId") {
                            existing_by_id.insert(decode_pdf_string(b), *oid);
                        }
                    }
                }
            }
        }
    }

    let mut new_field_refs: Vec<Object> = Vec::new();
    let mut updated = 0usize;
    // Track radio/button parent values so an unchecked sibling never overwrites a checked sibling's `/V`!
    let mut parent_btn_vals: HashMap<ObjectId, Option<String>> = HashMap::new();

    for f in fields {
        if let Some(&oid) = existing_by_id.get(&f.id) {
            // Never overwrite a signature widget's appearance stream during form saving;
            // cryptographic signature appearances are authored by the signing flow.
            if f.kind == "signature" {
                continue;
            }
            let exp = f.export_value.as_deref().unwrap_or("Yes");
            let is_checked = f.checked.unwrap_or(false);
            let parent_id = doc
                .get_dictionary(oid)
                .ok()
                .and_then(|d| d.get(b"Parent").ok())
                .and_then(|o| o.as_reference().ok());

            // Preserve original widget `/AP` streams when the field value has not changed,
            // so saving markups onto an existing filled form (e.g. Adobe/Word PS4 forms)
            // never destroys its native typography or layout.
            let has_ap = doc
                .get_dictionary(oid)
                .ok()
                .is_some_and(|d| d.has(b"AP"));
            let existing_val = match inherited(doc, oid, b"V") {
                Some(Object::String(b, _)) => decode_pdf_string(b),
                Some(Object::Name(n)) => String::from_utf8_lossy(n).into_owned(),
                _ => String::new(),
            };
            let value_changed = if f.kind == "checkbox" || f.kind == "radio" {
                let as_name = doc
                    .get_dictionary(oid)
                    .ok()
                    .and_then(|d| d.get(b"AS").ok())
                    .and_then(|o| o.as_name().ok())
                    .map(|n| String::from_utf8_lossy(n).into_owned());
                let active = as_name.unwrap_or(existing_val);
                let existing_checked = !active.is_empty() && active != "Off";
                existing_checked != is_checked
            } else {
                existing_val != f.value
            };

            if f.kind == "checkbox" || f.kind == "radio" {
                if let Some(pid) = parent_id {
                    let entry = parent_btn_vals.entry(pid).or_insert(None);
                    if is_checked {
                        *entry = Some(exp.to_string());
                    }
                }
            }

            if f.modified != Some(true) && !value_changed && has_ap {
                continue;
            }

            let (draw_bg, draw_border) = widget_mk_flags(doc, oid);
            let da_size = f.font_size.or_else(|| extract_widget_font_size(doc, oid)).unwrap_or(0.0);
            let ap_dict = build_widget_ap_dict(
                doc,
                &fonts,
                &WidgetApSpec {
                    kind: &f.kind,
                    w: f.rect.w,
                    h: f.rect.h,
                    value: &f.value,
                    export_val: exp,
                    font_size: da_size,
                    multiline: f.multiline.unwrap_or(false),
                    text_align: f.text_align.as_deref(),
                    is_new: false,
                    draw_bg,
                    draw_border,
                },
            );

            if f.kind == "checkbox" || f.kind == "radio" {
                let state = if is_checked { exp } else { "Off" };
                with_dict(doc, oid, |d| {
                    if parent_id.is_none() {
                        d.set("V", Object::Name(state.as_bytes().to_vec()));
                    }
                    d.set("AS", Object::Name(state.as_bytes().to_vec()));
                    d.set("AP", Object::Dictionary(ap_dict));
                });
            } else {
                if let Some(pid) = parent_id {
                    with_dict(doc, pid, |d| d.set("V", pdf_text(&f.value)));
                }
                with_dict(doc, oid, |d| {
                    d.set("V", pdf_text(&f.value));
                    d.set("AP", Object::Dictionary(ap_dict));
                });
            }
            updated += 1;
        } else {
            // Author a brand-new ISO 32000 AcroForm Widget field on `f.page`
            let Some(&page_id) = pages.get(&(f.page + 1)) else { continue };
            let pbox = page_box(doc, page_id);
            let rot = page_rotation(doc, page_id);
            let tl = to_pdf(&Pt { x: f.rect.x, y: f.rect.y }, rot, pbox);
            let br = to_pdf(&Pt { x: f.rect.x + f.rect.w, y: f.rect.y + f.rect.h }, rot, pbox);
            let rx0 = tl.0.min(br.0);
            let ry0 = tl.1.min(br.1);
            let rx1 = tl.0.max(br.0);
            let ry1 = tl.1.max(br.1);

            let (ft, mut ff) = match f.kind.as_str() {
                "checkbox" => ("Btn", 0i64),
                "radio" => ("Btn", 1i64 << 15),
                "dropdown" => ("Ch", 1i64 << 17),
                "listbox" => ("Ch", 0i64),
                "signature" => ("Sig", 0i64),
                _ => ("Tx", 0i64),
            };
            if f.read_only.unwrap_or(false) {
                ff |= 1;
            }
            if f.required.unwrap_or(false) {
                ff |= 2;
            }
            if f.multiline.unwrap_or(false) {
                ff |= 1 << 12;
            }

            let is_checked = f.checked.unwrap_or(false);
            let exp = f.export_value.as_deref().unwrap_or("Yes");
            let ap_dict = build_widget_ap_dict(
                doc,
                &fonts,
                &WidgetApSpec {
                    kind: &f.kind,
                    w: (rx1 - rx0).max(4.0),
                    h: (ry1 - ry0).max(4.0),
                    value: &f.value,
                    export_val: exp,
                    font_size: f.font_size.unwrap_or(11.0),
                    multiline: f.multiline.unwrap_or(false),
                    text_align: f.text_align.as_deref(),
                    is_new: true,
                    draw_bg: true,
                    draw_border: true,
                },
            );

            let mut wdict = dictionary! {
                "Type" => "Annot",
                "Subtype" => "Widget",
                "FT" => ft,
                "T" => pdf_text(&f.name),
                "FxFieldId" => pdf_text(&f.id),
                "Rect" => vec![
                    Object::Real(rx0 as f32),
                    Object::Real(ry0 as f32),
                    Object::Real(rx1 as f32),
                    Object::Real(ry1 as f32),
                ],
                "F" => 4, // Print flag
                "Ff" => ff,
                "P" => Object::Reference(page_id),
                "DA" => pdf_text(&format!("/FxF1 {} Tf 0 g", f.font_size.unwrap_or(11.0))),
                "AP" => Object::Dictionary(ap_dict),
            };
            if ft == "Btn" {
                let st = if is_checked { exp } else { "Off" };
                wdict.set("V", Object::Name(st.as_bytes().to_vec()));
                wdict.set("AS", Object::Name(st.as_bytes().to_vec()));
            } else if ft != "Sig" {
                wdict.set("V", pdf_text(&f.value));
            }
            if let Some(opts) = &f.options {
                wdict.set("Opt", Object::Array(opts.iter().map(|s| pdf_text(s)).collect()));
            }

            let wid = doc.add_object(Object::Dictionary(wdict));
            new_field_refs.push(Object::Reference(wid));

            // Push onto page /Annots
            let existing_annots = doc
                .get_dictionary(page_id)
                .ok()
                .and_then(|d| d.get(b"Annots").ok().cloned());
            match existing_annots {
                Some(Object::Reference(aid)) => {
                    if let Ok(Object::Array(mut arr)) = doc.get_object(aid).cloned() {
                        arr.push(Object::Reference(wid));
                        doc.objects.insert(aid, Object::Array(arr));
                    }
                }
                Some(Object::Array(mut arr)) => {
                    arr.push(Object::Reference(wid));
                    with_dict(doc, page_id, |d| d.set("Annots", Object::Array(arr)));
                }
                _ => {
                    with_dict(doc, page_id, |d| d.set("Annots", vec![Object::Reference(wid)]));
                }
            }
            updated += 1;
        }
    }

    // Apply collected radio/checkbox group parent `/V` values once per parent
    for (pid, selected_opt) in parent_btn_vals {
        let state = selected_opt.unwrap_or_else(|| "Off".into());
        with_dict(doc, pid, |d| {
            d.set("V", Object::Name(state.as_bytes().to_vec()));
        });
    }

    // Only touch catalog `/AcroForm` if we authored new fields or updated appearances.
    if updated == 0 && new_field_refs.is_empty() {
        return Ok(0);
    }

    // Ensure catalog has /AcroForm with /Fields & /DR
    if let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        let acro_ref = doc
            .get_dictionary(root_id)
            .ok()
            .and_then(|d| d.get(b"AcroForm").ok().cloned());
        match acro_ref {
            Some(Object::Reference(aid)) => {
                let mut fields_arr = doc
                    .get_dictionary(aid)
                    .ok()
                    .and_then(|d| d.get(b"Fields").ok())
                    .and_then(|o| o.as_array().ok())
                    .cloned()
                    .unwrap_or_default();
                fields_arr.extend(new_field_refs);
                with_dict(doc, aid, |d| {
                    d.set("Fields", Object::Array(fields_arr));
                    d.set("NeedAppearances", false);
                });
            }
            Some(Object::Dictionary(mut ad)) => {
                let mut fields_arr = ad
                    .get(b"Fields")
                    .ok()
                    .and_then(|o| o.as_array().ok())
                    .cloned()
                    .unwrap_or_default();
                fields_arr.extend(new_field_refs);
                ad.set("Fields", Object::Array(fields_arr));
                ad.set("NeedAppearances", false);
                with_dict(doc, root_id, |d| d.set("AcroForm", Object::Dictionary(ad)));
            }
            _ => {
                let acro = dictionary! {
                    "Fields" => Object::Array(new_field_refs),
                    "NeedAppearances" => false,
                    "DR" => Object::Dictionary(dictionary! {
                        "Font" => Object::Dictionary(fonts.resource_dict()),
                    }),
                };
                let aid = doc.add_object(Object::Dictionary(acro));
                with_dict(doc, root_id, |d| d.set("AcroForm", Object::Reference(aid)));
            }
        }
    }

    Ok(updated)
}

#[tauri::command]
pub async fn read_form_fields(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Vec<PdfFormField>, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &path)?;
        let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
        Ok(extract_form_fields(&doc))
    })
    .await
}

#[tauri::command]
pub async fn save_form_fields(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    fields: Vec<PdfFormField>,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    crate::pdf::run_blocking(move || {
        let mut doc = crate::pdf::take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        apply_form_fields_to_doc(&mut doc, &fields)?;
        Ok(Response::new(doc_to_bytes(&mut doc)?))
    })
    .await
}
