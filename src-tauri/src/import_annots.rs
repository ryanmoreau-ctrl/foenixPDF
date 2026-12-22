//! ISO 32000 external PDF annotation importer (AEC PDF / external PDF viewers /
//! external PDF viewers / Preview compatibility) plus `/3D` annotation inspection.
//!
//! Reads standard PDF `/Annots` that were NOT written by foenixPDF (i.e. lacking
//! `/FxMarkup` and not listed in `<foenix:Data>`), converts them into editable
//! [`Markup`] objects including threaded `/IRT` replies and `/State` status
//! changes, and exposes `parse_cos_annot_dict` for AEC PDF `.btx` `<Raw>`
//! annotation payloads.

use crate::annotate::PageBox;
use crate::doccache::DocCache;
use crate::model::{FileAttachmentData, Hatch, Markup, MarkupReply, PatLine, Pt, RedactionData};
use crate::pdf::{load_pdf_mem, page_box, page_rotation, OURS_KEY};
use base64::Engine;
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use tauri::ipc::Response;

/// Exact inverse of `annotate::to_pdf`: convert PDF user-space `(px, py)` into
/// view-space `Pt` (top-left origin, y-down, in the rotated view).
pub fn from_pdf(px: f64, py: f64, rotation: i64, b: PageBox) -> Pt {
    let (w, h) = (b.w(), b.h());
    let ux = px - b.x0;
    let uy = b.y1 - py;
    match rotation.rem_euclid(360) {
        90 => Pt { x: h - uy, y: ux },
        180 => Pt { x: w - ux, y: h - uy },
        270 => Pt { x: uy, y: w - ux },
        _ => Pt { x: ux, y: uy },
    }
}

/// Decode a PDF text string (UTF-16BE with BOM, UTF-8, or PDFDocEncoding/Latin-1).
pub fn decode_pdf_string(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => bytes.iter().map(|&b| b as char).collect(),
    }
}

fn dict_str(doc: Option<&Document>, d: &Dictionary, key: &[u8]) -> Option<String> {
    let obj = d.get(key).ok()?;
    let resolved = match (obj, doc) {
        (Object::Reference(id), Some(doc)) => doc.get_object(*id).ok()?,
        _ => obj,
    };
    match resolved {
        Object::String(b, _) => Some(decode_pdf_string(b)),
        Object::Name(n) => Some(String::from_utf8_lossy(n).into_owned()),
        _ => None,
    }
}

fn dict_name(d: &Dictionary, key: &[u8]) -> Option<String> {
    d.get(key)
        .ok()
        .and_then(|o| o.as_name().ok())
        .map(|n| String::from_utf8_lossy(n).into_owned())
}

fn obj_f64(o: &Object) -> Option<f64> {
    match o {
        Object::Real(r) => Some(*r as f64),
        Object::Integer(i) => Some(*i as f64),
        _ => None,
    }
}

fn dict_f64(d: &Dictionary, key: &[u8]) -> Option<f64> {
    d.get(key).ok().and_then(obj_f64)
}

fn dict_nums(doc: Option<&Document>, d: &Dictionary, key: &[u8]) -> Option<Vec<f64>> {
    let obj = d.get(key).ok()?;
    let resolved = match (obj, doc) {
        (Object::Reference(id), Some(doc)) => doc.get_object(*id).ok()?,
        _ => obj,
    };
    let arr = resolved.as_array().ok()?;
    Some(
        arr.iter()
            .filter_map(|item| {
                let r = match (item, doc) {
                    (Object::Reference(id), Some(doc)) => doc.get_object(*id).ok()?,
                    _ => item,
                };
                obj_f64(r)
            })
            .collect(),
    )
}

fn deref_obj<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Object> {
    match obj {
        Object::Reference(id) => doc.get_object(*id).ok(),
        other => Some(other),
    }
}

/// Decode PDF name `#XX` hex escapes (ISO 32000-1 §7.3.5) if still present.
pub(crate) fn decode_pdf_name_escapes(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'#' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex_str, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Format a PDF `/Stamp` `/Name` (e.g. `#23Approved`, `SBApproved`, `For#20Construction`,
/// `NotForPublicRelease`) into a human-readable label for fallback display & Markups List.
pub(crate) fn format_stamp_label(raw_name: &str) -> String {
    let decoded = decode_pdf_name_escapes(raw_name);
    let mut s = decoded.trim().trim_start_matches('#').trim();
    // Strip standard external PDF viewers / AEC PDF prefix markers when followed by an uppercase letter
    for prefix in ["SB", "SH", "D"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            if rest.chars().next().is_some_and(|c| c.is_ascii_uppercase()) && rest.len() >= 3 {
                s = rest;
                break;
            }
        }
    }
    // Strip trailing ".pdf" if the stamp name came from a AEC PDF stamp filename
    if let Some(stem) = s.strip_suffix(".pdf").or_else(|| s.strip_suffix(".PDF")) {
        s = stem;
    }
    let s = s.replace('_', " ");
    // Split CamelCase (`NotApproved` -> `Not Approved`) while keeping ALL-CAPS acronyms intact
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len() + 4);
    for (i, &c) in chars.iter().enumerate() {
        if i > 0 && c.is_ascii_uppercase() {
            let prev = chars[i - 1];
            let next_lower = chars.get(i + 1).is_some_and(|nc| nc.is_ascii_lowercase());
            if prev.is_ascii_lowercase() || (prev.is_ascii_uppercase() && next_lower) {
                out.push(' ');
            }
        }
        out.push(c);
    }
    let cleaned = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        "STAMP".into()
    } else {
        cleaned
    }
}

/// Sensible default stamp color when a bare `/Stamp` (without `/AP /N` or `/C`)
/// specifies only a standard `/Name`.
fn default_stamp_color_for_name(label: &str) -> &'static str {
    let up = label.to_ascii_uppercase();
    if up.contains("NOT APPROVED")
        || up.contains("REJECT")
        || up.contains("VOID")
        || up.contains("CONFIDENTIAL")
        || up.contains("EXPIRED")
        || up.contains("TOP SECRET")
        || up.contains("SUPERSEDED")
    {
        "#dc2626"
    } else if up.contains("APPROVED") || up.contains("FINAL") || up.contains("ACCEPTED") || up.contains("COMPLETED") {
        "#15803d"
    } else if up.contains("DRAFT") || up.contains("PRELIMINARY") || up.contains("FOR COMMENT") || up.contains("REVIEW") {
        "#1d4ed8"
    } else {
        "#e5484d"
    }
}

/// Resolve an annotation's `/AP /N` normal appearance stream (either a direct/indirect
/// Form XObject stream, or a state sub-dictionary resolved via `/AS`).
fn resolve_ap_n_stream<'a>(doc: &'a Document, annot: &'a Dictionary) -> Option<&'a lopdf::Stream> {
    let ap = dict_sub(Some(doc), annot, b"AP")?;
    let n = ap.get(b"N").ok()?;
    let pick_from_states = |states: &'a Dictionary| -> Option<&'a lopdf::Stream> {
        if let Some(as_name) = dict_name(annot, b"AS") {
            if let Some(Object::Stream(s)) = states.get(as_name.as_bytes()).ok().and_then(|o| deref_obj(doc, o)) {
                return Some(s);
            }
        }
        for preferred in [b"On".as_slice(), b"Normal".as_slice(), b"Yes".as_slice()] {
            if let Some(Object::Stream(s)) = states.get(preferred).ok().and_then(|o| deref_obj(doc, o)) {
                return Some(s);
            }
        }
        for (_, v) in states.iter() {
            if let Some(Object::Stream(s)) = deref_obj(doc, v) {
                return Some(s);
            }
        }
        None
    };
    match deref_obj(doc, n)? {
        Object::Stream(s) => Some(s),
        Object::Dictionary(states) => pick_from_states(states),
        _ => None,
    }
}

fn pdf_bm_to_css(name: &[u8]) -> Option<&'static str> {
    match name {
        b"Multiply" => Some("multiply"),
        b"Screen" => Some("screen"),
        b"Overlay" => Some("overlay"),
        b"Darken" => Some("darken"),
        b"Lighten" => Some("lighten"),
        b"ColorDodge" => Some("color-dodge"),
        b"ColorBurn" => Some("color-burn"),
        b"HardLight" => Some("hard-light"),
        b"SoftLight" => Some("soft-light"),
        b"Difference" => Some("difference"),
        b"Exclusion" => Some("exclusion"),
        _ => None,
    }
}

/// Inspect a stamp's `/AP /N` `/ExtGState` tree (up to depth 3 for AEC PDF wrapper
/// Form XObjects) and return a CSS `mix-blend-mode` ONLY when every `/BM` encountered
/// agrees on a single non-Normal blend mode (e.g. AEC PDF Multiply blend mode on
/// white-backed stamps or scanned signatures).
fn detect_stamp_blend_mode(doc: &Document, s: &lopdf::Stream) -> Option<String> {
    fn collect(
        doc: &Document,
        dict: &Dictionary,
        depth: usize,
        found: &mut Vec<Option<&'static str>>,
    ) {
        if depth > 3 {
            return;
        }
        let Some(res) = dict_sub(Some(doc), dict, b"Resources") else { return };
        if let Some(egs) = dict_sub(Some(doc), res, b"ExtGState") {
            for (_, v) in egs.iter() {
                if let Some(Object::Dictionary(gs)) = deref_obj(doc, v) {
                    if let Ok(bm) = gs.get(b"BM") {
                        let bm_resolved = deref_obj(doc, bm).unwrap_or(bm);
                        match bm_resolved {
                            Object::Name(n) => found.push(pdf_bm_to_css(n)),
                            Object::Array(arr) => {
                                let first_name = arr.iter().find_map(|x| deref_obj(doc, x)?.as_name().ok());
                                if let Some(n) = first_name {
                                    found.push(pdf_bm_to_css(n));
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        if found.is_empty() {
            if let Some(xobjs) = dict_sub(Some(doc), res, b"XObject") {
                for (_, v) in xobjs.iter() {
                    if let Some(Object::Stream(sub)) = deref_obj(doc, v) {
                        if dict_name(&sub.dict, b"Subtype").as_deref() == Some("Form") {
                            collect(doc, &sub.dict, depth + 1, found);
                        }
                    }
                }
            }
        }
    }
    let mut found = Vec::new();
    collect(doc, &s.dict, 0, &mut found);
    if found.is_empty() || found.iter().any(|x| x.is_none()) {
        return None;
    }
    let first = found[0]?;
    if found.iter().all(|&x| x == Some(first)) {
        Some(first.to_string())
    } else {
        None
    }
}

/// Extract a `/Stamp` annotation's `/AP /N` Form XObject as a lossless, self-contained
/// 1-page vector PDF data URL (`data:application/pdf;base64,...`) mapped onto `/Rect`
/// per ISO 32000-1 §12.5.5, plus any uniform non-Normal blend mode.
///
/// This preserves every AEC PDF stamp faithfully: custom submittal blocks,
/// engineering seals, dynamic stamps with baked text fields, logos, signatures,
/// images (`/IT /StampImage`), and pasted snapshots (`/IT /StampSnapshot`).
fn extract_stamp_ap_pdf(
    doc: &Document,
    annot: &Dictionary,
    rect: &[f64],
    page_rot: i64,
    no_rotate: bool,
) -> Option<(String, Option<String>)> {
    if rect.len() < 4 {
        return None;
    }
    let ap_stream = resolve_ap_n_stream(doc, annot)?;
    let raw_decoded = ap_stream
        .decompressed_content()
        .unwrap_or_else(|_| ap_stream.content.clone());
    if raw_decoded.iter().all(|b| b.is_ascii_whitespace()) {
        return None;
    }

    let ax0 = rect[0].min(rect[2]);
    let ax1 = rect[0].max(rect[2]);
    let ay0 = rect[1].min(rect[3]);
    let ay1 = rect[1].max(rect[3]);
    let rw = ax1 - ax0;
    let rh = ay1 - ay0;
    if !(rw.is_finite() && rh.is_finite() && rw > 1e-4 && rh > 1e-4) {
        return None;
    }

    // ISO 32000-1 §12.5.5: transform `/BBox` corners by `/Matrix`, then fit onto `/Rect`.
    let bbox = dict_nums(Some(doc), &ap_stream.dict, b"BBox")
        .filter(|v| v.len() >= 4)
        .unwrap_or_else(|| vec![0.0, 0.0, rw, rh]);
    let matrix = dict_nums(Some(doc), &ap_stream.dict, b"Matrix")
        .filter(|v| v.len() >= 6)
        .unwrap_or_else(|| vec![1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
    let corners = [
        (bbox[0], bbox[1]),
        (bbox[2], bbox[1]),
        (bbox[2], bbox[3]),
        (bbox[0], bbox[3]),
    ];
    let mapped: Vec<(f64, f64)> = corners
        .iter()
        .map(|(x, y)| (matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]))
        .collect();

    // AEC PDF stamps (especially in `.btx` Tool Sets) carry `/Rotation` (degrees CW)
    // as the desired orientation inside `/Rect`, and sometimes leave `/Matrix` at its old angle
    // instead of baking the rotation into `/Matrix`. Compute the missing delta rotation so
    // the artwork fits `/Rect` upright without aspect-ratio squashing.
    let delta_cw = if let Some(annot_rot) = dict_f64(annot, b"Rotation") {
        let mat_rot_cw = (-matrix[1]).atan2(matrix[0]).to_degrees().rem_euclid(360.0);
        let d = (annot_rot - mat_rot_cw).rem_euclid(360.0);
        if d > 0.5 && d < 359.5 { d } else { 0.0 }
    } else {
        0.0
    };
    let rad = (-delta_cw).to_radians();
    let (cos_r, sin_r) = (rad.cos(), rad.sin());
    let oriented: Vec<(f64, f64)> = if delta_cw > 0.0 {
        mapped.iter().map(|&(x, y)| (cos_r * x - sin_r * y, sin_r * x + cos_r * y)).collect()
    } else {
        mapped
    };
    let bx0 = oriented.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
    let bx1 = oriented.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max);
    let by0 = oriented.iter().map(|p| p.1).fold(f64::INFINITY, f64::min);
    let by1 = oriented.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);
    let bw = bx1 - bx0;
    let bh = by1 - by0;
    if !(bw.is_finite() && bh.is_finite() && bw > 1e-6 && bh > 1e-6) {
        return None;
    }
    let sx = rw / bw;
    let sy = rh / bh;
    let tx = -bx0 * sx;
    let ty = -by0 * sy;

    let blend_mode = detect_stamp_blend_mode(doc, ap_stream);

    // Build a standalone 1-page PDF carrying `/FmAP` intact (all fonts, images, SMasks,
    // nested Form XObjects, shadings, patterns, ICC profiles, ExtGStates preserved).
    let mut out = Document::with_version("1.5");
    let imported = crate::pdf::import_object_isolated(&mut out, doc, Object::Stream(ap_stream.clone()));
    let Object::Stream(mut copied_ap) = imported else { return None };
    copied_ap.dict.set("Type", "XObject");
    copied_ap.dict.set("Subtype", "Form");
    copied_ap.dict.set("FormType", 1i64);
    if !copied_ap.dict.has(b"BBox") {
        copied_ap.dict.set(
            "BBox",
            vec![0.into(), 0.into(), Object::Real(rw as f32), Object::Real(rh as f32)],
        );
    }
    // Layer visibility is owned by `Markup.layer`; drop dangling OCG reference on top-level form.
    copied_ap.dict.remove(b"OC");
    // Compress large uncompressed vector appearance streams to keep XMP/IPC compact.
    if !copied_ap.dict.has(b"Filter") && copied_ap.content.len() > 128 {
        use std::io::Write as _;
        let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        if let Ok(packed) = enc.write_all(&copied_ap.content).and_then(|_| enc.finish()) {
            if packed.len() < copied_ap.content.len() {
                copied_ap.dict.set("Filter", "FlateDecode");
                copied_ap.content = packed;
            }
        }
    }
    // Always write exact direct `/Length` (lopdf's writer uses `dict["Length"]` verbatim;
    // removing it or leaving a stale/indirect length causes streams to read back empty!).
    copied_ap.dict.set("Length", copied_ap.content.len() as i64);
    // Fallback: if the appearance stream omitted `/Resources`, inherit `/AcroForm /DR` if present.
    if !copied_ap.dict.has(b"Resources") {
        if let Ok(cat) = doc.catalog() {
            if let Some(acro) = dict_sub(Some(doc), cat, b"AcroForm") {
                if let Ok(dr) = acro.get(b"DR") {
                    let dr_copy = crate::pdf::import_object_isolated(&mut out, doc, dr.clone());
                    copied_ap.dict.set("Resources", dr_copy);
                }
            }
        }
    }
    let ap_form_id = out.add_object(Object::Stream(copied_ap));

    let ops = if delta_cw > 0.0 {
        format!(
            "q {} {} {} {} {} {} cm /FmAP Do Q\n",
            crate::annotate::Painter::num(sx * cos_r),
            crate::annotate::Painter::num(sy * sin_r),
            crate::annotate::Painter::num(-sx * sin_r),
            crate::annotate::Painter::num(sy * cos_r),
            crate::annotate::Painter::num(tx),
            crate::annotate::Painter::num(ty),
        )
    } else {
        format!(
            "q {} 0 0 {} {} {} cm /FmAP Do Q\n",
            crate::annotate::Painter::num(sx),
            crate::annotate::Painter::num(sy),
            crate::annotate::Painter::num(tx),
            crate::annotate::Painter::num(ty),
        )
    };
    let content_id = out.add_object(Object::Stream(crate::pdf::content_stream(ops.into_bytes())));
    let pages_id = out.new_object_id();
    let mut page_dict = lopdf::dictionary! {
        "Type" => "Page",
        "Parent" => Object::Reference(pages_id),
        "MediaBox" => vec![0.into(), 0.into(), Object::Real(rw as f32), Object::Real(rh as f32)],
        "Resources" => lopdf::dictionary! {
            "XObject" => lopdf::dictionary! {
                "FmAP" => Object::Reference(ap_form_id),
            },
        },
        "Contents" => Object::Reference(content_id),
        // Non-isolated RGB transparency group: preserves alpha and `/BM /Multiply` compositing.
        "Group" => lopdf::dictionary! {
            "Type" => "Group",
            "S" => "Transparency",
            "CS" => "DeviceRGB",
        },
    };
    let rot_norm = page_rot.rem_euclid(360);
    if !no_rotate && rot_norm != 0 {
        page_dict.set("Rotate", Object::Integer(rot_norm));
    }
    let page_ref = out.add_object(Object::Dictionary(page_dict));
    out.objects.insert(
        pages_id,
        Object::Dictionary(lopdf::dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(page_ref)],
            "Count" => 1i64,
        }),
    );
    let catalog = out.add_object(lopdf::dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    });
    out.trailer.set("Root", Object::Reference(catalog));
    out.max_id = out.objects.keys().map(|k| k.0).max().unwrap_or(out.max_id);

    let pdf_bytes = crate::pdf::doc_to_bytes(&mut out).ok()?;
    let data_url = format!(
        "data:application/pdf;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(pdf_bytes)
    );
    Some((data_url, blend_mode))
}

/// Extract a AEC PDF `AnnotationBBImage` (`/Subtype /Square` with `/Image` pointing to an
/// Image XObject stream, optionally with `/SMask`) into a lossless 1-page PDF data URL so
/// every PDF filter/predictor/color space renders identically on screen, save, and flatten.
fn extract_bb_image_pdf(doc: &Document, annot: &Dictionary, rect: &[f64]) -> Option<String> {
    if rect.len() < 4 {
        return None;
    }
    let img_obj = annot.get(b"Image").ok()?;
    let Object::Stream(img_stream) = deref_obj(doc, img_obj)? else {
        return None;
    };
    let rw = (rect[2] - rect[0]).abs();
    let rh = (rect[3] - rect[1]).abs();
    if !(rw.is_finite() && rh.is_finite() && rw > 1e-4 && rh > 1e-4) {
        return None;
    }

    let mut out = Document::with_version("1.5");
    let imported = crate::pdf::import_object_isolated(&mut out, doc, Object::Stream(img_stream.clone()));
    let Object::Stream(mut copied_img) = imported else { return None };
    copied_img.dict.set("Length", copied_img.content.len() as i64);
    let img_id = out.add_object(Object::Stream(copied_img));

    let ops = format!(
        "q {} 0 0 {} 0 0 cm /Im0 Do Q\n",
        crate::annotate::Painter::num(rw),
        crate::annotate::Painter::num(rh),
    );
    let content_id = out.add_object(Object::Stream(crate::pdf::content_stream(ops.into_bytes())));
    let pages_id = out.new_object_id();
    let page_dict = lopdf::dictionary! {
        "Type" => "Page",
        "Parent" => Object::Reference(pages_id),
        "MediaBox" => vec![0.into(), 0.into(), Object::Real(rw as f32), Object::Real(rh as f32)],
        "Resources" => lopdf::dictionary! {
            "XObject" => lopdf::dictionary! {
                "Im0" => Object::Reference(img_id),
            },
        },
        "Contents" => Object::Reference(content_id),
        "Group" => lopdf::dictionary! {
            "Type" => "Group",
            "S" => "Transparency",
            "CS" => "DeviceRGB",
        },
    };
    let page_ref = out.add_object(Object::Dictionary(page_dict));
    out.objects.insert(
        pages_id,
        Object::Dictionary(lopdf::dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(page_ref)],
            "Count" => 1i64,
        }),
    );
    let catalog = out.add_object(lopdf::dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    });
    out.trailer.set("Root", Object::Reference(catalog));
    out.max_id = out.objects.keys().map(|k| k.0).max().unwrap_or(out.max_id);

    let pdf_bytes = crate::pdf::doc_to_bytes(&mut out).ok()?;
    Some(format!(
        "data:application/pdf;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(pdf_bytes)
    ))
}

fn dict_sub<'a>(doc: Option<&'a Document>, d: &'a Dictionary, key: &[u8]) -> Option<&'a Dictionary> {
    let obj = d.get(key).ok()?;
    let resolved = match (obj, doc) {
        (Object::Reference(id), Some(doc)) => doc.get_object(*id).ok()?,
        _ => obj,
    };
    resolved.as_dict().ok()
}

/// Convert a PDF color array (1=Gray, 3=RGB, 4=CMYK) into `#rrggbb`.
pub fn pdf_color_to_hex(nums: &[f64]) -> Option<String> {
    let clamp = |v: f64| -> u8 { (v.clamp(0.0, 1.0) * 255.0).round() as u8 };
    let (r, g, b) = match nums.len() {
        1 => {
            let v = clamp(nums[0]);
            (v, v, v)
        }
        3 => (clamp(nums[0]), clamp(nums[1]), clamp(nums[2])),
        4 => {
            let (c, m, y, k) = (nums[0], nums[1], nums[2], nums[3]);
            (
                clamp((1.0 - c) * (1.0 - k)),
                clamp((1.0 - m) * (1.0 - k)),
                clamp((1.0 - y) * (1.0 - k)),
            )
        }
        _ => return None,
    };
    Some(format!("#{r:02x}{g:02x}{b:02x}"))
}

/// Parse ISO 32000 date `D:YYYYMMDDHHmmSS...` to Unix epoch ms (approximate UTC).
pub fn parse_pdf_date(s: &str) -> i64 {
    let s = s.trim().strip_prefix("D:").unwrap_or(s.trim());
    let dig = |a: usize, b: usize| -> i64 {
        s.get(a..b).and_then(|x| x.parse::<i64>().ok()).unwrap_or(0)
    };
    let year = dig(0, 4);
    if !(1970..=2200).contains(&year) {
        return chrono_now_ms();
    }
    let month = dig(4, 6).clamp(1, 12);
    let day = dig(6, 8).clamp(1, 31);
    let hour = dig(8, 10).clamp(0, 23);
    let min = dig(10, 12).clamp(0, 59);
    let sec = dig(12, 14).clamp(0, 59);
    // Civil date to days since 1970-01-01 (Howard Hinnant algorithm).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = month;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    ((days * 86400 + hour * 3600 + min * 60 + sec) * 1000).max(0)
}

fn chrono_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn map_line_ending(name: &str, filled_hint: bool) -> String {
    match name {
        "ClosedArrow" | "RClosedArrow" => "arrow".into(),
        "OpenArrow" | "ROpenArrow" => "openArrow".into(),
        "Slash" => "slash".into(),
        "Butt" => "butt".into(),
        "Circle" => if filled_hint { "circleFilled" } else { "circle" }.into(),
        "Square" => if filled_hint { "squareFilled" } else { "square" }.into(),
        "Diamond" => if filled_hint { "diamond" } else { "diamondOpen" }.into(),
        _ => "none".into(),
    }
}

fn map_dash_style(bs_style: Option<&str>, dash: Option<&[f64]>) -> String {
    if let Some(d) = dash {
        if d.is_empty() {
            return "solid".into();
        }
        if d.len() == 1 || (d.len() == 2 && d[0] <= 2.5) {
            return "dotted".into();
        }
        if d.len() == 4 {
            return "dashdot".into();
        }
        if d.len() >= 6 {
            return "dashdotdot".into();
        }
        return if d[0] >= 8.0 { "longdash".into() } else { "dashed".into() };
    }
    match bs_style {
        Some("D") => "dashed".into(),
        _ => "solid".into(),
    }
}

/// Extract font family, font size, text color, bold, and italic from a `/DA` string.
fn parse_da(da: &str) -> (Option<String>, Option<f64>, Option<String>, bool, bool) {
    let tokens: Vec<&str> = da.split_whitespace().collect();
    let mut font: Option<String> = None;
    let mut size: Option<f64> = None;
    let mut color: Option<String> = None;
    let mut bold = false;
    let mut italic = false;
    for i in 0..tokens.len() {
        match tokens[i] {
            "Tf" if i >= 2 => {
                let raw_font = tokens[i - 2].trim_start_matches('/');
                let lower = raw_font.to_ascii_lowercase();
                if lower.contains("bold") {
                    bold = true;
                }
                if lower.contains("italic") || lower.contains("oblique") {
                    italic = true;
                }
                font = Some(match raw_font {
                    _ if lower.starts_with("arialnarrow") || lower.starts_with("arial-narrow") => "Arial Narrow".into(),
                    f if f.starts_with("Helv") || f.starts_with("Arial") || f.starts_with("F1") => "Helvetica".into(),
                    f if f.starts_with("Ti") || f.starts_with("Times") => "Times".into(),
                    f if f.starts_with("Cour") => "Courier".into(),
                    other => other.to_string(),
                });
                if let Ok(sz) = tokens[i - 1].parse::<f64>() {
                    if sz > 0.0 {
                        size = Some(sz);
                    }
                }
            }
            "rg" | "RG" if i >= 3 => {
                if let (Ok(r), Ok(g), Ok(b)) = (
                    tokens[i - 3].parse::<f64>(),
                    tokens[i - 2].parse::<f64>(),
                    tokens[i - 1].parse::<f64>(),
                ) {
                    color = pdf_color_to_hex(&[r, g, b]);
                }
            }
            "g" | "G" if i >= 1 => {
                if let Ok(g) = tokens[i - 1].parse::<f64>() {
                    color = pdf_color_to_hex(&[g]);
                }
            }
            "k" | "K" if i >= 4 => {
                if let (Ok(c), Ok(m), Ok(y), Ok(k)) = (
                    tokens[i - 4].parse::<f64>(),
                    tokens[i - 3].parse::<f64>(),
                    tokens[i - 2].parse::<f64>(),
                    tokens[i - 1].parse::<f64>(),
                ) {
                    color = pdf_color_to_hex(&[c, m, y, k]);
                }
            }
            _ => {}
        }
    }
    (font, size, color, bold, italic)
}

/// Extract CSS defaults from a AEC PDF/external PDF viewers `/DS` default style string
/// (e.g. `font: bold 'Arial Narrow' 12pt; text-align:center; color:#000000`).
fn parse_ds_css(ds: &str) -> (Option<String>, Option<f64>, Option<String>, Option<String>, bool, bool) {
    let mut font: Option<String> = None;
    let mut size: Option<f64> = None;
    let mut color: Option<String> = None;
    let mut align: Option<String> = None;
    let mut bold = false;
    let mut italic = false;
    for decl in ds.split(';') {
        let Some((k, v)) = decl.split_once(':') else { continue };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        match key.as_str() {
            "font" => {
                let low = val.to_ascii_lowercase();
                if low.contains("bold") {
                    bold = true;
                }
                if low.contains("italic") || low.contains("oblique") {
                    italic = true;
                }
                // Look for `<num>pt`
                for tok in val.split_whitespace() {
                    let t = tok.trim_end_matches(';');
                    if let Some(num_s) = t.strip_suffix("pt") {
                        if let Ok(sz) = num_s.parse::<f64>() {
                            if sz > 0.0 {
                                size = Some(sz);
                            }
                        }
                    }
                }
                // Quoted font family ('Arial Narrow') or first non-keyword token
                if let Some(q0) = val.find('\'') {
                    if let Some(q1) = val[q0 + 1..].find('\'') {
                        let fam = val[q0 + 1..q0 + 1 + q1].trim();
                        if !fam.is_empty() {
                            font = Some(fam.to_string());
                        }
                    }
                } else {
                    for tok in val.split_whitespace() {
                        let tl = tok.to_ascii_lowercase();
                        if matches!(tl.as_str(), "bold" | "italic" | "oblique" | "normal") || tl.ends_with("pt") {
                            continue;
                        }
                        font = Some(tok.trim_matches('"').to_string());
                        break;
                    }
                }
            }
            "font-weight" if val.eq_ignore_ascii_case("bold") => bold = true,
            "font-style" if val.eq_ignore_ascii_case("italic") || val.eq_ignore_ascii_case("oblique") => italic = true,
            "font-size" => {
                if let Ok(sz) = val.trim_end_matches("pt").trim().parse::<f64>() {
                    if sz > 0.0 {
                        size = Some(sz);
                    }
                }
            }
            "text-align" => match val.to_ascii_lowercase().as_str() {
                "center" | "left" | "right" | "justify" => align = Some(val.to_ascii_lowercase()),
                _ => {}
            },
            "color" => {
                let c = val.trim();
                if c.starts_with('#') && (c.len() == 7 || c.len() == 4) {
                    color = Some(c.to_ascii_lowercase());
                }
            }
            _ => {}
        }
    }
    (font, size, color, align, bold, italic)
}

/// Strip XHTML tags from a PDF `/RC` rich-content string into plain newline-separated text.
fn strip_rc_html(rc: &str) -> String {
    let mut s = rc.replace("</p><p", "</p>\n<p");
    s = s.replace("<br/>", "\n").replace("<br />", "\n").replace("<br>", "\n");
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#13;", "\n")
        .replace("&#10;", "\n")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .trim()
        .to_string()
}

/// Rotate a PDF user-space point `(x, y)` clockwise by `deg_cw` degrees around `(cx, cy)`.
/// In PDF y-up space, clockwise rotation by `deg_cw` is CCW rotation by `-deg_cw`.
fn rotate_pdf_pt_cw(x: f64, y: f64, cx: f64, cy: f64, deg_cw: f64) -> (f64, f64) {
    let rad = (-deg_cw).to_radians();
    let (c, s) = (rad.cos(), rad.sin());
    let (dx, dy) = (x - cx, y - cy);
    (cx + dx * c - dy * s, cy + dx * s + dy * c)
}

/// Returns true for ISO 32000 annotation subtypes that represent user markups
/// (as opposed to `/Link`, `/Widget`, `/Popup`, `/PrinterMark`, `/TrapNet`, `/3D`).
pub fn is_markup_subtype(subtype: &str) -> bool {
    matches!(
        subtype,
        "Line"
            | "PolyLine"
            | "Polygon"
            | "Square"
            | "Circle"
            | "FreeText"
            | "Text"
            | "Highlight"
            | "Underline"
            | "StrikeOut"
            | "Squiggly"
            | "Ink"
            | "Stamp"
            | "Caret"
            | "FileAttachment"
            | "Redact"
    )
}

/// Map a AEC PDF `/PatternName` into a representative set of CAD `.pat`
/// line families so hatches authored in AEC PDF render cleanly in foenixPDF.
fn named_hatch_pattern_lines(name: &str) -> Vec<PatLine> {
    let l = |angle: f64, x: f64, y: f64, dx: f64, dy: f64, dash: &[f64]| PatLine {
        angle,
        x,
        y,
        dx,
        dy,
        dash: dash.to_vec(),
    };
    let lower = name.trim().to_ascii_lowercase();
    match lower.as_str() {
        "horizontal" | "line" => vec![l(0.0, 0.0, 0.0, 0.0, 0.125, &[])],
        "vertical" => vec![l(90.0, 0.0, 0.0, 0.0, 0.125, &[])],
        "diagonal up" | "ansi31" | "diagonal" => vec![l(45.0, 0.0, 0.0, 0.0, 0.125, &[])],
        "diagonal down" => vec![l(135.0, 0.0, 0.0, 0.0, 0.125, &[])],
        "crosshatch" | "cross hatch" | "ansi37" => {
            vec![l(45.0, 0.0, 0.0, 0.0, 0.125, &[]), l(135.0, 0.0, 0.0, 0.0, 0.125, &[])]
        }
        "grid" | "net" => vec![l(0.0, 0.0, 0.0, 0.0, 0.125, &[]), l(90.0, 0.0, 0.0, 0.0, 0.125, &[])],
        "cross" => vec![
            l(0.0, 0.0, 0.0, 0.25, 0.25, &[0.125, -0.375]),
            l(90.0, 0.0625, -0.0625, 0.25, 0.25, &[0.125, -0.375]),
        ],
        "brick" => vec![
            l(0.0, 0.0, 0.0, 0.0, 0.25, &[]),
            l(90.0, 0.0, 0.0, 0.25, 0.25, &[0.25, -0.25]),
        ],
        "dots" | "sand" => vec![
            l(0.0, 0.0, 0.0, 0.075, 0.055, &[0.0, -0.075]),
            l(0.0, 0.027, 0.021, 0.085, 0.055, &[0.0, -0.085]),
            l(90.0, 0.015, 0.011, 0.08, 0.06, &[0.0, -0.08]),
        ],
        "gravel" => vec![
            l(0.0, 0.0, 0.0, 0.16, 0.12, &[0.0, -0.16]),
            l(0.0, 0.078, 0.06, 0.16, 0.12, &[0.045, -0.115]),
            l(60.0, 0.04, 0.03, 0.19, 0.16, &[0.055, -0.135]),
        ],
        "weave" | "earth" => vec![
            l(0.0, 0.0, 0.0, 0.125, 0.125, &[0.125, -0.125]),
            l(0.0, 0.0, 0.0417, 0.125, 0.125, &[0.125, -0.125]),
            l(90.0, 0.0, 0.125, 0.125, 0.125, &[0.125, -0.125]),
            l(90.0, 0.0417, 0.125, 0.125, 0.125, &[0.125, -0.125]),
        ],
        "concrete" | "ar-conc" => {
            let k = 1.0 / 12.0;
            let sl = |a: f64, x: f64, y: f64, dx: f64, dy: f64, d: &[f64]| {
                l(a, x * k, y * k, dx * k, dy * k, &d.iter().map(|v| v * k).collect::<Vec<_>>())
            };
            vec![
                sl(50.0, 0.0, 0.0, 4.12975, -5.89789, &[0.75, -8.25]),
                sl(355.0, 0.0, 0.0, -2.03781, 7.37237, &[0.6, -6.6]),
                sl(100.4514, 0.59772, -0.05229, 5.73059, -6.93977, &[0.63740, -7.01142]),
                sl(37.5, 0.0, 0.0, 2.123, 2.567, &[0.0, -6.52, 0.0, -6.7, 0.0, -6.625]),
                sl(7.5, 0.0, 0.0, 3.123, 3.567, &[0.0, -3.82, 0.0, -6.37, 0.0, -2.525]),
            ]
        }
        "timber" | "wood" => vec![
            l(0.0, 0.0, 0.0, 0.0, 0.0625, &[0.75, -0.1]),
            l(0.0, 0.4, 0.03125, 0.0, 0.0625, &[0.5, -0.35]),
        ],
        "steel" | "ansi32" => vec![
            l(45.0, 0.0, 0.0, 0.0, 0.375, &[]),
            l(45.0, 0.17678, 0.0, 0.0, 0.375, &[]),
        ],
        "insulation" | "insul" => vec![
            l(45.0, 0.0, 0.0, 0.088, 0.088, &[0.125, -0.05]),
            l(135.0, 0.0, 0.0, 0.088, 0.088, &[0.125, -0.05]),
        ],
        _ => vec![l(45.0, 0.0, 0.0, 0.0, 0.125, &[])],
    }
}

/// Convert one ISO 32000 annotation dictionary into a foenixPDF [`Markup`].
/// `doc` may be `None` when parsing a standalone COS dictionary (e.g. from a AEC PDF `.btx` `<Raw>` entry).
pub fn parse_cos_annot_dict(
    doc: Option<&Document>,
    d: &Dictionary,
    page: u32,
    rotation: i64,
    pbox: PageBox,
    fallback_id: &str,
) -> Option<Markup> {
    let subtype = dict_name(d, b"Subtype")?;
    if !is_markup_subtype(&subtype) {
        return None;
    }

    let pt = |x: f64, y: f64| from_pdf(x, y, rotation, pbox);
    let rect = dict_nums(doc, d, b"Rect").filter(|r| r.len() == 4);
    let rect_box = |r: &[f64]| -> (Pt, Pt) {
        let p0 = pt(r[0].min(r[2]), r[1].max(r[3]));
        let p1 = pt(r[0].max(r[2]), r[1].min(r[3]));
        (
            Pt { x: p0.x.min(p1.x), y: p0.y.min(p1.y) },
            Pt { x: p0.x.max(p1.x), y: p0.y.max(p1.y) },
        )
    };

    let intent = dict_name(d, b"IT").unwrap_or_default();
    let is_cloudy = dict_sub(doc, d, b"BE")
        .and_then(|be| dict_name(be, b"S"))
        .map(|s| s == "C")
        .unwrap_or(false);

    let raw_c = dict_nums(doc, d, b"C");
    let c_arr_is_empty = matches!(raw_c.as_deref(), Some([]));
    let explicit_stroke_color = raw_c.and_then(|c| pdf_color_to_hex(&c));
    let stroke_color = explicit_stroke_color.clone().unwrap_or_else(|| "#e5484d".into());
    let ic_color = dict_nums(doc, d, b"IC").and_then(|c| pdf_color_to_hex(&c));
    let leic_color = dict_nums(doc, d, b"LEIC").and_then(|c| pdf_color_to_hex(&c));
    let annot_blend_mode = d
        .get(b"BM")
        .ok()
        .and_then(|o| o.as_name().ok())
        .and_then(pdf_bm_to_css)
        .map(str::to_string);

    // Border width & style from /BS or /Border
    let mut line_width = 1.5;
    let mut line_style = "solid".to_string();
    if let Some(bs) = dict_sub(doc, d, b"BS") {
        if let Some(w) = dict_f64(bs, b"W") {
            line_width = w;
        }
        let bs_s = dict_name(bs, b"S");
        let dash = dict_nums(doc, bs, b"D");
        line_style = map_dash_style(bs_s.as_deref(), dash.as_deref());
    } else if let Some(border) = dict_nums(doc, d, b"Border") {
        if border.len() >= 3 {
            line_width = border[2];
        }
    }
    if c_arr_is_empty && subtype != "FreeText" {
        // ISO 32000-1 Table 164: an empty `/C []` explicitly disables the border stroke.
        line_width = 0.0;
    }

    let opacity = dict_f64(d, b"CA").unwrap_or(1.0).clamp(0.05, 1.0);
    let explicit_fill_opacity = dict_f64(d, b"FillOpacity").map(|v| v.clamp(0.0, 1.0));
    let flags = d.get(b"F").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0);
    let locked = (flags & 128) != 0; // Bit 8 (1-indexed) = Locked
    let nm = dict_str(doc, d, b"NM");
    let author = dict_str(doc, d, b"T").unwrap_or_default();
    let subject = dict_str(doc, d, b"Subj")
        .or_else(|| dict_str(doc, d, b"BSISubject"))
        .unwrap_or_else(|| subtype.clone());
    // ISO 32000-1 `/Contents` uses CR (`\r`) or CRLF (`\r\n`) for line breaks; normalize to `\n`
    // so both `textLayout.ts` and `annotate.rs` break multiline AEC PDF callouts/notes cleanly.
    let contents = dict_str(doc, d, b"Contents").map(|s| s.replace("\r\n", "\n").replace('\r', "\n"));
    let created_at = dict_str(doc, d, b"CreationDate")
        .map(|s| parse_pdf_date(&s))
        .unwrap_or_else(chrono_now_ms);
    let modified_at = dict_str(doc, d, b"M")
        .map(|s| parse_pdf_date(&s))
        .unwrap_or(created_at);
    let bb_rotation = dict_f64(d, b"Rotation");
    let rotation_deg = dict_f64(d, b"Rotate").or(bb_rotation).unwrap_or(0.0);
    let has_bb_rotation = bb_rotation.is_some();
    let label = dict_str(doc, d, b"Label")
        .or_else(|| dict_str(doc, d, b"TempLabel"))
        .unwrap_or_default();

    // Optional Content Group (/OC) -> layer name (dict `/Name`, or AEC PDF string `/OC (Section)`)
    let layer = dict_sub(doc, d, b"OC")
        .and_then(|oc| dict_str(doc, oc, b"Name"))
        .or_else(|| dict_str(doc, d, b"OC"))
        .unwrap_or_default();

    // Line endings (/LE): ISO array `[start end]` or single Name (e.g. `/LE /ClosedArrow` on FreeTextCallout)
    let mut line_start: Option<String> = None;
    let mut line_end: Option<String> = None;
    let le_filled_hint = ic_color.is_some() || dict_nums(doc, d, b"LEIC").map_or(false, |v| !v.is_empty());
    match d.get(b"LE") {
        Ok(Object::Array(le)) => {
            if let Some(Object::Name(n)) = le.first() {
                let mapped = map_line_ending(&String::from_utf8_lossy(n), le_filled_hint);
                if mapped != "none" {
                    line_start = Some(mapped);
                }
            }
            if let Some(Object::Name(n)) = le.get(1) {
                let mapped = map_line_ending(&String::from_utf8_lossy(n), le_filled_hint);
                if mapped != "none" {
                    line_end = Some(mapped);
                }
            }
        }
        Ok(Object::Name(n)) => {
            let mapped = map_line_ending(&String::from_utf8_lossy(n), le_filled_hint);
            if mapped != "none" {
                line_start = Some(mapped);
            }
        }
        _ => {}
    }

    // Parse custom AEC PDF /BSIColumnData if present
    let mut custom: HashMap<String, String> = HashMap::new();
    if let Some(cols) = dict_sub(doc, d, b"BSIColumnData") {
        for (k, v) in cols.iter() {
            let key = String::from_utf8_lossy(k).into_owned();
            if let Object::String(b, _) = v {
                custom.insert(key, decode_pdf_string(b));
            }
        }
    }

    // Parse AEC PDF embedded hatch pattern metadata (/Pattern, /PatternName, /PatternColor, /PatternScale)
    let imported_hatch = if d.has(b"Pattern") || d.has(b"PatternName") {
        let pname = dict_str(doc, d, b"PatternName").unwrap_or_else(|| "Hatch".into());
        let pcolor = dict_nums(doc, d, b"PatternColor").and_then(|c| pdf_color_to_hex(&c));
        let pscale = dict_f64(d, b"PatternScale").filter(|&v| v > 0.0).unwrap_or(1.0);
        Some(Hatch {
            name: pname.clone(),
            solid: false,
            scale: pscale,
            angle: 0.0,
            color: pcolor.or_else(|| Some(stroke_color.clone())),
            line_width: Some(0.5),
            lines: named_hatch_pattern_lines(&pname),
        })
    } else {
        None
    };

    let mut m = Markup {
        id: nm.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| fallback_id.to_string()),
        page,
        subject,
        author,
        created_at,
        modified_at,
        color: stroke_color.clone(),
        fill_color: ic_color.clone(),
        hatch: imported_hatch,
        opacity,
        fill_opacity: explicit_fill_opacity.or_else(|| ic_color.as_ref().map(|_| opacity)),
        line_width,
        line_style,
        rotation: rotation_deg,
        layer,
        label,
        locked,
        text: contents.clone(),
        custom,
        arrow_start: line_start.as_deref() == Some("arrow"),
        arrow_end: line_end.as_deref() == Some("arrow"),
        line_start,
        line_end,
        ending_fill: leic_color.clone().or_else(|| ic_color.clone()),
        blend_mode: annot_blend_mode,
        external_nm: nm,
        ..Default::default()
    };

    let rect_center = rect.as_deref().map(|r| ((r[0] + r[2]) / 2.0, (r[1] + r[3]) / 2.0));
    let bb_rot_nonzero = has_bb_rotation && {
        let n = rotation_deg.rem_euclid(360.0);
        n > 1e-3 && n < 360.0 - 1e-3
    };
    let bake_bb_rot = |x: f64, y: f64| -> (f64, f64) {
        if bb_rot_nonzero {
            if let Some((cx, cy)) = rect_center {
                return rotate_pdf_pt_cw(x, y, cx, cy, rotation_deg);
            }
        }
        (x, y)
    };
    let temp_bbox = dict_nums(doc, d, b"TempBBox").filter(|r| r.len() == 4);

    match subtype.as_str() {
        "Line" => {
            m.kind = match intent.as_str() {
                "LineDimension" => "dimension".into(),
                _ => "line".into(),
            };
            if let Some(l) = dict_nums(doc, d, b"L").filter(|v| v.len() >= 4) {
                let (x0, y0) = bake_bb_rot(l[0], l[1]);
                let (x1, y1) = bake_bb_rot(l[2], l[3]);
                m.points = vec![pt(x0, y0), pt(x1, y1)];
                if bb_rot_nonzero {
                    m.rotation = 0.0;
                }
            } else if let Some(r) = &rect {
                let (tl, br) = rect_box(r);
                m.points = vec![tl, br];
            }
        }
        "PolyLine" => {
            let cap_on = d.get(b"Cap").and_then(|o| o.as_bool()).unwrap_or(false);
            m.kind = if intent == "PolyLineDimension" || (intent == "PolyLineSketchToScale" && cap_on) {
                "measure-polylength".into()
            } else {
                "polyline".into()
            };
            if let Some(verts) = dict_nums(doc, d, b"Vertices") {
                m.points = verts
                    .chunks_exact(2)
                    .map(|c| {
                        let (x, y) = bake_bb_rot(c[0], c[1]);
                        pt(x, y)
                    })
                    .collect();
                if bb_rot_nonzero {
                    m.rotation = 0.0;
                }
            } else if let Some(r) = &rect {
                let (tl, br) = rect_box(r);
                m.points = vec![tl, br];
            }
        }
        "Polygon" => {
            if intent == "EllipseSketchToScale" {
                m.kind = "ellipse".into();
                if let Some(verts) = dict_nums(doc, d, b"Vertices").filter(|v| v.len() >= 4) {
                    let mut min_x = f64::INFINITY;
                    let mut min_y = f64::INFINITY;
                    let mut max_x = f64::NEG_INFINITY;
                    let mut max_y = f64::NEG_INFINITY;
                    for c in verts.chunks_exact(2) {
                        min_x = min_x.min(c[0]);
                        min_y = min_y.min(c[1]);
                        max_x = max_x.max(c[0]);
                        max_y = max_y.max(c[1]);
                    }
                    let (tl, br) = rect_box(&[min_x, min_y, max_x, max_y]);
                    m.points = vec![tl, br];
                    m.rotation = rotation_deg.rem_euclid(360.0);
                } else if let Some(r) = &rect {
                    let (tl, br) = rect_box(r);
                    m.points = vec![tl, br];
                }
            } else {
                m.kind = if is_cloudy || intent == "PolygonCloud" {
                    "cloud".into()
                } else if intent == "PolygonDimension" {
                    "measure-area".into()
                } else {
                    "polygon".into()
                };
                if let Some(verts) = dict_nums(doc, d, b"Vertices") {
                    m.points = verts
                        .chunks_exact(2)
                        .map(|c| {
                            let (x, y) = bake_bb_rot(c[0], c[1]);
                            pt(x, y)
                        })
                        .collect();
                    if bb_rot_nonzero {
                        m.rotation = 0.0;
                    }
                } else if let Some(r) = &rect {
                    let (tl, br) = rect_box(r);
                    m.points = vec![
                        tl.clone(),
                        Pt { x: br.x, y: tl.y },
                        br.clone(),
                        Pt { x: tl.x, y: br.y },
                    ];
                }
            }
        }
        "Square" => {
            // AEC PDF AnnotationBBImage carries `/Image` referencing an Image XObject stream
            let extracted_img = doc
                .zip(rect.as_deref())
                .and_then(|(doc_ref, r)| extract_bb_image_pdf(doc_ref, d, r));
            if let Some(img_pdf_url) = extracted_img {
                let (tl, br) = rect.as_deref().map(rect_box).unwrap_or((Pt { x: 0.0, y: 0.0 }, Pt { x: 100.0, y: 60.0 }));
                m.kind = "stamp".into();
                m.points = vec![tl.clone()];
                m.width = Some((br.x - tl.x).max(1.0));
                m.height = Some((br.y - tl.y).max(1.0));
                m.image_data = Some(img_pdf_url);
                m.opacity = 1.0;
                m.rotation = 0.0;
            } else {
                let base_rect = if bb_rot_nonzero {
                    temp_bbox.as_deref().or(rect.as_deref())
                } else {
                    rect.as_deref()
                };
                let inset_rect = base_rect.map(|r| {
                    if let Some(rd) = dict_nums(doc, d, b"RD").filter(|v| v.len() == 4) {
                        let x0 = r[0].min(r[2]) + rd[0];
                        let y0 = r[1].min(r[3]) + rd[1];
                        let x1 = r[0].max(r[2]) - rd[2];
                        let y1 = r[1].max(r[3]) - rd[3];
                        if x1 > x0 && y1 > y0 {
                            return [x0, y0, x1, y1];
                        }
                    }
                    [r[0], r[1], r[2], r[3]]
                });
                let (tl, br) = inset_rect
                    .as_ref()
                    .map(|r| rect_box(r))
                    .unwrap_or((Pt { x: 0.0, y: 0.0 }, Pt { x: 100.0, y: 60.0 }));
                if is_cloudy {
                    m.kind = "cloud".into();
                    m.points = vec![
                        tl.clone(),
                        Pt { x: br.x, y: tl.y },
                        br.clone(),
                        Pt { x: tl.x, y: br.y },
                    ];
                } else {
                    m.kind = "rectangle".into();
                    m.points = vec![tl, br];
                }
                if bb_rot_nonzero {
                    m.rotation = rotation_deg.rem_euclid(360.0);
                }
            }
        }
        "Circle" => {
            let base_rect = if bb_rot_nonzero || dict_f64(d, b"Angle1").is_some() {
                temp_bbox.as_deref().or(rect.as_deref())
            } else {
                rect.as_deref()
            };
            let inset_rect = base_rect.map(|r| {
                if let Some(rd) = dict_nums(doc, d, b"RD").filter(|v| v.len() == 4) {
                    let x0 = r[0].min(r[2]) + rd[0];
                    let y0 = r[1].min(r[3]) + rd[1];
                    let x1 = r[0].max(r[2]) - rd[2];
                    let y1 = r[1].max(r[3]) - rd[3];
                    if x1 > x0 && y1 > y0 {
                        return [x0, y0, x1, y1];
                    }
                }
                [r[0], r[1], r[2], r[3]]
            });
            // AEC PDF AnnotationArc: `/Subtype /Circle` with `/Angle1` and `/Angle2`
            if let (Some(a1), Some(mut a2), Some(r)) = (dict_f64(d, b"Angle1"), dict_f64(d, b"Angle2"), inset_rect) {
                if a2 <= a1 {
                    a2 += 360.0;
                }
                let cx = (r[0] + r[2]) / 2.0;
                let cy = (r[1] + r[3]) / 2.0;
                let rx = ((r[2] - r[0]) / 2.0).abs();
                let ry = ((r[3] - r[1]) / 2.0).abs();
                let steps = 16usize;
                let mut arc_pts = Vec::with_capacity(steps + 1);
                for i in 0..=steps {
                    let t = i as f64 / steps as f64;
                    let deg = a1 + (a2 - a1) * t;
                    let rad = deg.to_radians();
                    let lx = cx + rx * rad.cos();
                    let ly = cy + ry * rad.sin();
                    let (px, py) = if bb_rot_nonzero {
                        rotate_pdf_pt_cw(lx, ly, cx, cy, rotation_deg)
                    } else {
                        (lx, ly)
                    };
                    arc_pts.push(pt(px, py));
                }
                m.kind = "polyline".into();
                m.points = arc_pts;
                m.fill_color = None;
                m.rotation = 0.0;
            } else {
                m.kind = "ellipse".into();
                let (tl, br) = inset_rect
                    .as_ref()
                    .map(|r| rect_box(r))
                    .unwrap_or((Pt { x: 0.0, y: 0.0 }, Pt { x: 100.0, y: 60.0 }));
                m.points = vec![tl, br];
                if bb_rot_nonzero {
                    m.rotation = rotation_deg.rem_euclid(360.0);
                }
            }
        }
        "FreeText" => {
            if let Some(da) = dict_str(doc, d, b"DA") {
                let (font, size, tc, bold, italic) = parse_da(&da);
                if let Some(f) = font {
                    m.font_family = f;
                }
                if let Some(sz) = size {
                    m.font_size = sz;
                }
                if let Some(c) = tc {
                    m.text_color = Some(c);
                }
                if bold {
                    m.bold = true;
                }
                if italic {
                    m.italic = true;
                }
            }
            if let Some(ds) = dict_str(doc, d, b"DS") {
                let (font, size, tc, align, bold, italic) = parse_ds_css(&ds);
                if let Some(f) = font {
                    m.font_family = f;
                }
                if let Some(sz) = size {
                    m.font_size = sz;
                }
                if let Some(c) = tc {
                    m.text_color = Some(c);
                }
                if let Some(a) = align {
                    m.text_align = Some(a);
                }
                if bold {
                    m.bold = true;
                }
                if italic {
                    m.italic = true;
                }
            }
            if let Ok(Object::Integer(q)) = d.get(b"Q") {
                m.text_align = Some(match *q {
                    1 => "center".into(),
                    2 => "right".into(),
                    _ => "left".into(),
                });
            }
            if m.text.as_deref().unwrap_or("").trim().is_empty() {
                if let Some(rc) = dict_str(doc, d, b"RC") {
                    let plain = strip_rc_html(&rc);
                    if !plain.is_empty() {
                        m.text = Some(plain);
                    }
                }
            }
            let (tl, br) = rect.as_deref().map(rect_box).unwrap_or((Pt { x: 0.0, y: 0.0 }, Pt { x: 160.0, y: 40.0 }));
            // Check for callout line /CL -> "callout"
            if let Some(cl) = dict_nums(doc, d, b"CL").filter(|v| v.len() >= 4) {
                m.kind = "callout".into();
                let tip = pt(cl[0], cl[1]);
                let box_pt = if let Some(rd) = dict_nums(doc, d, b"RD").filter(|v| v.len() == 4) {
                    // /RD insets from /Rect to get the inner text box
                    let bx0 = rect.as_ref().map(|r| r[0].min(r[2]) + rd[0]).unwrap_or(0.0);
                    let by0 = rect.as_ref().map(|r| r[1].min(r[3]) + rd[1]).unwrap_or(0.0);
                    let bx1 = rect.as_ref().map(|r| r[0].max(r[2]) - rd[2]).unwrap_or(160.0);
                    let by1 = rect.as_ref().map(|r| r[1].max(r[3]) - rd[3]).unwrap_or(40.0);
                    let (btl, bbr) = rect_box(&[bx0, by0, bx1, by1]);
                    m.width = Some((bbr.x - btl.x).max(8.0));
                    m.height = Some((bbr.y - btl.y).max(6.0));
                    btl
                } else {
                    m.width = Some((br.x - tl.x).max(20.0));
                    m.height = Some((br.y - tl.y).max(10.0));
                    tl.clone()
                };
                if cl.len() >= 6 {
                    let knee = pt(cl[2], cl[3]);
                    m.points = vec![tip, knee, box_pt];
                } else {
                    m.points = vec![tip, box_pt];
                }
                if m.line_start.is_none() {
                    m.line_start = Some("arrow".into());
                    m.arrow_start = true;
                }
                // AEC PDF callouts hide their text-box frame via `/BS << /W 0 >>` or empty `/C []`
                // while keeping the leader line & arrowhead visible (often with `/LES` width and `/LEIC` color).
                let les = dict_f64(d, b"LES").filter(|&v| v > 0.0);
                if c_arr_is_empty || line_width <= 0.01 {
                    m.callout_boxed = Some(false);
                    let leader_w = les.unwrap_or_else(|| if line_width > 0.01 { line_width } else { 0.5 });
                    m.leader_width = Some(leader_w);
                } else if let Some(lw) = les {
                    m.leader_width = Some(lw);
                }
                if c_arr_is_empty
                    || (line_width <= 0.01
                        && explicit_stroke_color.as_deref() == Some("#ffffff")
                        && ic_color.is_none())
                {
                    m.color = leic_color
                        .clone()
                        .or_else(|| m.text_color.clone())
                        .unwrap_or_else(|| "#000000".into());
                }
            } else {
                m.kind = "textbox".into();
                let base_r = if bb_rot_nonzero {
                    temp_bbox.as_deref().or(rect.as_deref())
                } else {
                    rect.as_deref()
                };
                let (btl, bbr) = if let (Some(r), Some(rd)) =
                    (base_r, dict_nums(doc, d, b"RD").filter(|v| v.len() == 4))
                {
                    let bx0 = r[0].min(r[2]) + rd[0];
                    let by0 = r[1].min(r[3]) + rd[1];
                    let bx1 = r[0].max(r[2]) - rd[2];
                    let by1 = r[1].max(r[3]) - rd[3];
                    if bx1 > bx0 && by1 > by0 {
                        rect_box(&[bx0, by0, bx1, by1])
                    } else {
                        rect_box(r)
                    }
                } else if let Some(r) = base_r {
                    rect_box(r)
                } else {
                    (tl.clone(), br.clone())
                };
                m.points = vec![btl.clone()];
                let min_w = if base_r.is_some() { 4.0 } else { 30.0 };
                let min_h = if base_r.is_some() { 4.0 } else { 18.0 };
                m.width = Some((bbr.x - btl.x).max(min_w));
                m.height = Some((bbr.y - btl.y).max(min_h));
                if bb_rot_nonzero {
                    m.rotation = rotation_deg.rem_euclid(360.0);
                }
                if c_arr_is_empty {
                    m.callout_boxed = Some(false);
                    m.line_width = 0.0;
                    if let Some(ref tc) = m.text_color {
                        m.color = tc.clone();
                    } else {
                        m.color = "#000000".into();
                    }
                } else if intent.eq_ignore_ascii_case("FreeTextTypeWriter")
                    || (line_width <= 0.01 && ic_color.is_none())
                {
                    m.callout_boxed = Some(false);
                }
            }
        }
        "Text" | "Caret" => {
            m.kind = "note".into();
            let (tl, _) = rect.as_deref().map(rect_box).unwrap_or((Pt { x: 0.0, y: 0.0 }, Pt { x: 24.0, y: 24.0 }));
            m.points = vec![tl];
            m.width = Some(24.0);
            m.height = Some(24.0);
            m.note_icon = dict_name(d, b"Name");
        }
        "Highlight" | "Underline" | "StrikeOut" | "Squiggly" => {
            m.kind = subtype.to_ascii_lowercase();
            let bounds = if let Some(qp) = dict_nums(doc, d, b"QuadPoints").filter(|v| v.len() >= 8) {
                let mut x0 = f64::INFINITY;
                let mut y0 = f64::INFINITY;
                let mut x1 = f64::NEG_INFINITY;
                let mut y1 = f64::NEG_INFINITY;
                for c in qp.chunks_exact(2) {
                    let p = pt(c[0], c[1]);
                    x0 = x0.min(p.x);
                    y0 = y0.min(p.y);
                    x1 = x1.max(p.x);
                    y1 = y1.max(p.y);
                }
                Some((x0, y0, x1, y1))
            } else {
                rect.as_deref().map(|r| {
                    let (tl, br) = rect_box(r);
                    (tl.x, tl.y, br.x, br.y)
                })
            };
            if let Some((x0, y0, x1, y1)) = bounds {
                if m.kind == "highlight" {
                    m.points = vec![Pt { x: x0, y: y0 }, Pt { x: x1, y: y1 }];
                    m.fill_color = Some(m.color.clone());
                    m.fill_opacity = Some(opacity.min(0.45));
                } else if m.kind == "strikeout" {
                    let ym = (y0 + y1) / 2.0;
                    m.points = vec![Pt { x: x0, y: ym }, Pt { x: x1, y: ym }];
                } else {
                    // Underline / Squiggly: horizontal line along the text baseline
                    m.points = vec![Pt { x: x0, y: y1 }, Pt { x: x1, y: y1 }];
                }
            }
        }
        "Ink" => {
            let is_highlighter = opacity < 0.85 && line_width >= 6.0;
            m.kind = if is_highlighter { "highlighter".into() } else { "pen".into() };
            if let Ok(Object::Array(ink_list)) = d.get(b"InkList") {
                // Take the first non-empty stroke here; multi-stroke /InkList splits
                // into grouped strokes in `import_external_markups_from_doc`.
                for stroke in ink_list {
                    if let Ok(arr) = stroke.as_array() {
                        let nums: Vec<f64> = arr.iter().filter_map(obj_f64).collect();
                        let pts: Vec<Pt> = nums.chunks_exact(2).map(|c| pt(c[0], c[1])).collect();
                        if !pts.is_empty() {
                            m.points = pts;
                            break;
                        }
                    }
                }
            }
            if m.points.is_empty() {
                if let Some(r) = &rect {
                    let (tl, br) = rect_box(r);
                    m.points = vec![tl, br];
                }
            }
        }
        "Stamp" => {
            m.kind = "stamp".into();
            let raw_name = dict_name(d, b"Name");
            m.stamp_name = raw_name.clone();
            let no_rotate = (flags & 16) != 0; // ISO 32000 Table 165 Bit 5 = NoRotate
            let extracted_ap = doc
                .zip(rect.as_deref())
                .and_then(|(doc_ref, r)| extract_stamp_ap_pdf(doc_ref, d, r, rotation, no_rotate));
            if let Some((ap_pdf_url, blend_mode)) = extracted_ap {
                let r = rect.as_deref().unwrap();
                let (ax0, ax1) = (r[0].min(r[2]), r[0].max(r[2]));
                let (ay0, ay1) = (r[1].min(r[3]), r[1].max(r[3]));
                if no_rotate && rotation.rem_euclid(360) != 0 {
                    // ISO 32000 §12.5.3: NoRotate pins the user-space upper-left corner
                    // and draws the stamp upright in view space at `(rw, rh)`.
                    m.points = vec![pt(ax0, ay1)];
                    m.width = Some((ax1 - ax0).max(1.0));
                    m.height = Some((ay1 - ay0).max(1.0));
                } else {
                    let (tl, br) = rect_box(r);
                    m.points = vec![tl];
                    m.width = Some((br.x - m.points[0].x).max(1.0));
                    m.height = Some((br.y - m.points[0].y).max(1.0));
                }
                m.image_data = Some(ap_pdf_url);
                m.blend_mode = blend_mode;
                // Per ISO 32000 §12.5.5 / §12.5.6.2, `/AP /N` already specifies its own
                // transparency and rotation within `/Rect` (viewers do not apply `/CA`
                // or `/Rotate` on top of `/AP /N`). Resetting both avoids double-fading
                // and double-rotating AEC PDF stamps; later edits in foenixPDF still apply cleanly.
                m.opacity = 1.0;
                m.rotation = 0.0;
                if m.text.as_deref().unwrap_or("").is_empty() {
                    m.text = raw_name
                        .as_deref()
                        .map(format_stamp_label)
                        .or_else(|| (!m.subject.is_empty()).then(|| m.subject.clone()));
                }
            } else {
                let (tl, br) = rect
                    .as_deref()
                    .map(rect_box)
                    .unwrap_or((Pt { x: 0.0, y: 0.0 }, Pt { x: 140.0, y: 40.0 }));
                m.points = vec![tl.clone()];
                m.width = Some((br.x - tl.x).max(12.0));
                m.height = Some((br.y - tl.y).max(12.0));
                let label = raw_name.as_deref().map(format_stamp_label);
                if m.text.as_deref().unwrap_or("").is_empty() {
                    m.text = label.clone().or_else(|| Some("STAMP".into()));
                }
                if explicit_stroke_color.is_none() {
                    if let Some(ref lbl) = m.text {
                        m.color = default_stamp_color_for_name(lbl).into();
                    }
                }
            }
        }
        "Redact" => {
            m.kind = "redact".into();
            let (tl, br) = rect.as_deref().map(rect_box).unwrap_or((Pt { x: 0.0, y: 0.0 }, Pt { x: 100.0, y: 20.0 }));
            m.points = vec![tl, br];
            m.redaction = Some(RedactionData {
                overlay_text: dict_str(doc, d, b"OverlayText"),
                exemption_code: dict_str(doc, d, b"Subj").filter(|s| s != "Redact"),
                fill_color: ic_color.or_else(|| Some("#000000".into())),
                text_color: Some("#ffffff".into()),
            });
        }
        "FileAttachment" => {
            m.kind = "file-attachment".into();
            let (tl, _) = rect.as_deref().map(rect_box).unwrap_or((Pt { x: 0.0, y: 0.0 }, Pt { x: 24.0, y: 24.0 }));
            m.points = vec![tl];
            m.width = Some(24.0);
            m.height = Some(24.0);
            if let Some(fs) = dict_sub(doc, d, b"FS") {
                let name = dict_str(doc, fs, b"UF")
                    .or_else(|| dict_str(doc, fs, b"F"))
                    .unwrap_or_else(|| "attachment.bin".into());
                let mut data_b64 = String::new();
                let mut size = 0usize;
                if let Some(ef) = dict_sub(doc, fs, b"EF") {
                    if let Some(doc_ref) = doc {
                        let stream_obj = ef.get(b"UF").or_else(|_| ef.get(b"F")).ok().and_then(|o| match o {
                            Object::Reference(id) => doc_ref.get_object(*id).ok(),
                            other => Some(other),
                        });
                        if let Some(Object::Stream(s)) = stream_obj {
                            let raw = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
                            size = raw.len();
                            data_b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
                        }
                    }
                }
                m.attachment = Some(FileAttachmentData {
                    name,
                    mime: "application/octet-stream".into(),
                    data_base64: data_b64,
                    size,
                });
            }
        }
        _ => return None,
    }

    if m.points.is_empty() {
        return None;
    }
    Some(m)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedAnnotsResult {
    pub markups: Vec<Markup>,
    /// `/NM` values (or object-id tags) of annotations that were imported.
    pub imported_nms: Vec<String>,
    /// ISO 32000-1 `/VP` + `/Measure` page scales & viewports found on the document.
    pub scales: Vec<serde_json::Value>,
}

/// Scan every page of `doc` for external (non-foenixPDF) ISO 32000 markup
/// annotations, reconstruct threaded `/IRT` replies & `/State` status updates,
/// and return them as editable [`Markup`] items.
pub fn import_external_markups_from_doc(doc: &Document, existing_ids: &BTreeSet<String>) -> ImportedAnnotsResult {
    let pages = doc.get_pages();
    let mut result_markups: Vec<Markup> = Vec::new();
    let mut imported_nms: Vec<String> = Vec::new();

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

        // Pass 1: collect external annotation dictionaries by ObjectId
        let mut page_annots: Vec<(Option<ObjectId>, &Dictionary)> = Vec::new();
        for item in annots {
            match item {
                Object::Reference(id) => {
                    if let Ok(Object::Dictionary(d)) = doc.get_object(*id) {
                        page_annots.push((Some(*id), d));
                    }
                }
                Object::Dictionary(d) => page_annots.push((None, d)),
                _ => {}
            }
        }

        // Separate root markups from /IRT reply/status child annotations.
        // Note: ISO 32000 `/RT /Group` represents grouped markups (e.g. AEC PDF grouped symbols),
        // NOT replies — those must be imported as full markups linked by `group_id`.
        let mut by_obj_id: HashMap<ObjectId, usize> = HashMap::new();
        let mut irt_children: Vec<(Option<ObjectId>, ObjectId, &Dictionary)> = Vec::new();
        let mut irt_parent_of: HashMap<ObjectId, ObjectId> = HashMap::new();
        let mut group_links: Vec<(usize, ObjectId)> = Vec::new();
        let mut adopted_any_without_nm = false;

        for (idx, (oid, d)) in page_annots.iter().enumerate() {
            // Skip our own annotations (already loaded from <foenix:Data>)
            if d.get(OURS_KEY).and_then(|o| o.as_bool()).unwrap_or(false) {
                continue;
            }
            if let Some(nm) = dict_str(Some(doc), d, b"NM") {
                if existing_ids.contains(&nm) {
                    continue;
                }
            }
            let rt = dict_name(d, b"RT").unwrap_or_else(|| "R".into());
            if let Ok(Object::Reference(parent_id)) = d.get(b"IRT") {
                if rt != "Group" {
                    if let Some(cid) = *oid {
                        irt_parent_of.insert(cid, *parent_id);
                    }
                    irt_children.push((*oid, *parent_id, d));
                    if let Some(nm) = dict_str(Some(doc), d, b"NM") {
                        imported_nms.push(nm);
                    } else {
                        adopted_any_without_nm = true;
                    }
                    continue;
                }
            }
            let fallback_id = match oid {
                Some((num, gen)) => format!("ext-p{page0}-{num}-{gen}"),
                None => format!("ext-p{page0}-inline-{idx}"),
            };
            if let Some(mut m) = parse_cos_annot_dict(Some(doc), d, page0, rot, pbox, &fallback_id) {
                if let Some(nm) = &m.external_nm {
                    imported_nms.push(nm.clone());
                } else {
                    adopted_any_without_nm = true;
                }
                // Check for multi-stroke /InkList and split additional strokes cleanly into grouped markups
                let mut extra_ink_strokes: Vec<Vec<Pt>> = Vec::new();
                if dict_name(d, b"Subtype").as_deref() == Some("Ink") {
                    if let Ok(Object::Array(ink_list)) = d.get(b"InkList") {
                        let mut stroke_idx = 0usize;
                        for stroke in ink_list {
                            if let Ok(arr) = stroke.as_array() {
                                let nums: Vec<f64> = arr.iter().filter_map(obj_f64).collect();
                                let pts: Vec<Pt> = nums.chunks_exact(2).map(|c| from_pdf(c[0], c[1], rot, pbox)).collect();
                                if !pts.is_empty() {
                                    if stroke_idx > 0 {
                                        extra_ink_strokes.push(pts);
                                    }
                                    stroke_idx += 1;
                                }
                            }
                        }
                    }
                }
                let grp_id = if !extra_ink_strokes.is_empty() {
                    let g = format!("ext-ink-grp-{}", m.id);
                    m.group_id = Some(g.clone());
                    Some(g)
                } else {
                    None
                };

                let out_idx = result_markups.len();
                if let Some(id) = oid {
                    by_obj_id.insert(*id, out_idx);
                }
                if rt == "Group" {
                    if let Ok(Object::Reference(parent_id)) = d.get(b"IRT") {
                        group_links.push((out_idx, *parent_id));
                    }
                }
                let template = m.clone();
                result_markups.push(m);
                for (si, stroke_pts) in extra_ink_strokes.into_iter().enumerate() {
                    let mut sm = template.clone();
                    sm.id = format!("{}-s{}", template.id, si + 1);
                    sm.points = stroke_pts;
                    sm.group_id = grp_id.clone();
                    sm.external_nm = None;
                    result_markups.push(sm);
                }
            }
        }

        if adopted_any_without_nm && !imported_nms.iter().any(|s| s == "__fx_adopted_external__") {
            imported_nms.push("__fx_adopted_external__".into());
        }

        // Link `/RT /Group` children with their parent markup via shared `group_id`
        for (child_idx, parent_oid) in group_links {
            if let Some(&parent_idx) = by_obj_id.get(&parent_oid) {
                let gid = result_markups[parent_idx]
                    .group_id
                    .clone()
                    .unwrap_or_else(|| format!("ext-grp-{}", result_markups[parent_idx].id));
                result_markups[parent_idx].group_id = Some(gid.clone());
                result_markups[child_idx].group_id = Some(gid);
            }
        }

        // Pass 2: attach /IRT replies & /State status updates (resolving nested reply chains transitively!)
        for (_child_oid, parent_id, d) in irt_children {
            let mut cur = parent_id;
            let mut hops = 0;
            while !by_obj_id.contains_key(&cur) && hops < 16 {
                if let Some(&next) = irt_parent_of.get(&cur) {
                    cur = next;
                    hops += 1;
                } else {
                    break;
                }
            }
            let Some(&parent_idx) = by_obj_id.get(&cur) else { continue };
            let parent = &mut result_markups[parent_idx];
            let author = dict_str(Some(doc), d, b"T").unwrap_or_default();
            let text = dict_str(Some(doc), d, b"Contents").unwrap_or_default();
            let ts = dict_str(Some(doc), d, b"CreationDate")
                .or_else(|| dict_str(Some(doc), d, b"M"))
                .map(|s| parse_pdf_date(&s))
                .unwrap_or_else(chrono_now_ms);
            let state = dict_str(Some(doc), d, b"State");
            let state_model = dict_str(Some(doc), d, b"StateModel");

            if let Some(st) = state {
                if st != "None" && !st.is_empty() {
                    parent.status = st.clone();
                }
                let mut hist = parent
                    .status_history
                    .as_ref()
                    .and_then(|v| v.as_array().cloned())
                    .unwrap_or_default();
                hist.push(serde_json::json!({
                    "status": st,
                    "statusSet": state_model.unwrap_or_else(|| "Review".into()),
                    "author": author,
                    "timestamp": ts,
                }));
                parent.status_history = Some(serde_json::Value::Array(hist));
            } else if !text.is_empty() {
                let replies = parent.replies.get_or_insert_with(Vec::new);
                replies.push(MarkupReply {
                    id: dict_str(Some(doc), d, b"NM").unwrap_or_else(|| format!("reply-{}-{ts}", replies.len())),
                    author,
                    text,
                    created_at: ts,
                    status: None,
                });
            }
        }
    }

    ImportedAnnotsResult {
        markups: result_markups,
        imported_nms,
        scales: crate::scales::read_page_scales(doc),
    }
}

/// Remove external markup annotations from a document's pages (keeping `/Link`,
/// `/Widget`, `/3D`, etc. untouched) so that once adopted into the live SVG
/// markup layer they are not double-painted by pdf.js / PDFium.
pub fn strip_external_markup_annots_in_doc(doc: &mut Document) -> usize {
    strip_external_markup_annots_in_doc_pages(doc).0
}

/// Same as [`strip_external_markup_annots_in_doc`], also returning the 0-based
/// page indices whose `/Annots` actually had external markups removed.
pub fn strip_external_markup_annots_in_doc_pages(doc: &mut Document) -> (usize, Vec<u32>) {
    let pages = doc.get_pages();
    let mut removed = 0usize;
    let mut touched_pages: Vec<u32> = Vec::new();
    for (pnum, page_id) in pages {
        let existing = match doc
            .get_dictionary(page_id)
            .ok()
            .and_then(|d| d.get(b"Annots").ok().cloned())
        {
            Some(o) => o,
            None => continue,
        };
        let (arr_id, arr) = match existing {
            Object::Reference(id) => match doc.get_object(id) {
                Ok(Object::Array(a)) => (Some(id), a.clone()),
                _ => continue,
            },
            Object::Array(a) => (None, a),
            _ => continue,
        };
        let mut kept = Vec::with_capacity(arr.len());
        let before_removed = removed;
        for obj in arr {
            let should_drop = match &obj {
                Object::Reference(id) => doc
                    .get_dictionary(*id)
                    .ok()
                    .and_then(|d| dict_name(d, b"Subtype"))
                    .map(|s| is_markup_subtype(&s) || s == "Popup")
                    .unwrap_or(false),
                Object::Dictionary(d) => dict_name(d, b"Subtype")
                    .map(|s| is_markup_subtype(&s) || s == "Popup")
                    .unwrap_or(false),
                _ => false,
            };
            if should_drop {
                removed += 1;
            } else {
                kept.push(obj);
            }
        }
        if removed > before_removed && pnum >= 1 {
            touched_pages.push(pnum - 1);
        }
        match arr_id {
            Some(id) => {
                doc.objects.insert(id, Object::Array(kept));
            }
            None => {
                if let Ok(Object::Dictionary(d)) = doc.get_object_mut(page_id) {
                    d.set("Annots", Object::Array(kept));
                }
            }
        }
    }
    if removed > 0 {
        crate::pdf::prune_unreachable(doc);
    }
    (removed, touched_pages)
}

pub fn import_external_annots_sync(
    path: Option<String>,
    bytes: Option<Vec<u8>>,
    existing_ids: Option<Vec<String>>,
) -> Result<ImportedAnnotsResult, String> {
    let data = crate::pdf::load_input(&bytes, &path)?;
    let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    let set: BTreeSet<String> = existing_ids.unwrap_or_default().into_iter().collect();
    Ok(import_external_markups_from_doc(&doc, &set))
}

#[tauri::command]
pub async fn import_external_annots(
    path: Option<String>,
    bytes: Option<Vec<u8>>,
    existing_ids: Option<Vec<String>>,
) -> Result<ImportedAnnotsResult, String> {
    crate::pdf::run_blocking(move || import_external_annots_sync(path, bytes, existing_ids)).await
}

#[tauri::command]
pub async fn strip_imported_annots(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    crate::pdf::run_blocking(move || {
        let mut doc = crate::pdf::take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        if strip_external_markup_annots_in_doc(&mut doc) == 0 {
            return Ok(Response::new(Vec::new()));
        }
        let out = crate::pdf::doc_to_bytes(&mut doc)?;
        Ok(Response::new(out))
    })
    .await
}

// ---------------- /3D Annotation Inspection (U3D / PRC) ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreeDAnnotInfo {
    pub page: u32,
    pub name: String,
    pub subtype: String, // "U3D" | "PRC" | unknown
    pub byte_size: usize,
    pub object_id: [u32; 2],
}

pub fn list_3d_annots_sync(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Vec<ThreeDAnnotInfo>, String> {
    let data = crate::pdf::load_input(&bytes, &path)?;
    let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    let mut out = Vec::new();
    for (&page_no1, &page_id) in &doc.get_pages() {
        let annots_obj = match doc.get_dictionary(page_id).ok().and_then(|d| d.get(b"Annots").ok()) {
            Some(Object::Reference(id)) => doc.get_object(*id).ok(),
            Some(other) => Some(other),
            None => None,
        };
        let Some(Object::Array(annots)) = annots_obj else { continue };
        for item in annots {
            let Object::Reference(oid) = item else { continue };
            let Ok(d) = doc.get_dictionary(*oid) else { continue };
            if dict_name(d, b"Subtype").as_deref() != Some("3D") {
                continue;
            }
            let name = dict_str(Some(&doc), d, b"T")
                .or_else(|| dict_str(Some(&doc), d, b"Contents"))
                .unwrap_or_else(|| format!("3D Model (p.{page_no1})"));
            let (st, sz, stream_id) = match d.get(b"3DD").ok() {
                Some(Object::Reference(sid)) => match doc.get_object(*sid).ok() {
                    Some(Object::Stream(s)) => {
                        let sub = dict_name(&s.dict, b"Subtype").unwrap_or_else(|| "U3D".into());
                        let raw = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
                        (sub, raw.len(), *sid)
                    }
                    _ => ("Unknown".into(), 0, *oid),
                },
                _ => ("Unknown".into(), 0, *oid),
            };
            out.push(ThreeDAnnotInfo {
                page: page_no1 - 1,
                name,
                subtype: st,
                byte_size: sz,
                object_id: [stream_id.0, stream_id.1 as u32],
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn list_3d_annots(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Vec<ThreeDAnnotInfo>, String> {
    crate::pdf::run_blocking(move || list_3d_annots_sync(path, bytes)).await
}

pub fn extract_3d_stream_sync(
    path: Option<String>,
    bytes: Option<Vec<u8>>,
    object_id: [u32; 2],
    output_path: String,
) -> Result<usize, String> {
    let data = crate::pdf::load_input(&bytes, &path)?;
    let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    let oid: ObjectId = (object_id[0], object_id[1] as u16);
    let stream = doc
        .get_object(oid)
        .map_err(|e| format!("3D stream not found: {e}"))?
        .as_stream()
        .map_err(|_| "object is not a 3D stream".to_string())?;
    let raw = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
    std::fs::write(&output_path, &raw).map_err(|e| format!("write {output_path}: {e}"))?;
    Ok(raw.len())
}

#[tauri::command]
pub async fn extract_3d_stream(
    path: Option<String>,
    bytes: Option<Vec<u8>>,
    object_id: [u32; 2],
    output_path: String,
) -> Result<usize, String> {
    crate::pdf::run_blocking(move || extract_3d_stream_sync(path, bytes, object_id, output_path)).await
}
