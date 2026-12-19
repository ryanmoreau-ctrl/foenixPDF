//! ISO 32000-1 Section 12.9 Viewport (`/VP`) & Rectilinear Measure (`/Measure`
//! `/Subtype /RL`) read/write support for Page Scales and multi-scale Viewports.
//!
//! Writes page-wide scales and sub-page viewports onto each `/Page` dictionary's
//! `/VP` array so AEC PDF, external PDF viewers, and other CAD/PDF tools open
//! calibrated drawings with the exact scale intact, and reads standard `/VP`
//! dictionaries back when opening drawings calibrated in AEC PDF or CAD tools.

use crate::annotate::{to_pdf, PageBox};
use crate::import_annots::{decode_pdf_string, from_pdf};
use crate::model::{pdf_text, Pt};
use crate::pdf::{as_f64_pub, page_box, page_rotation, with_dict};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Private key marking `/Viewport` entries written by foenixPDF so re-saves
/// replace them cleanly without touching foreign (e.g. geospatial / 3D) `/VP`s.
pub(crate) const SCALE_KEY: &[u8] = b"FxScale";
const SCALE_HASH_KEY: &[u8] = b"FxScaleHash";

fn page_scales_hash(
    page_scale: Option<&CalSpec>,
    sub_vps: &[(&CalSpec, [f64; 4], f64)],
    pbox: PageBox,
    rot: i64,
) -> String {
    let mut s = format!("v1|{rot}|{:.4},{:.4},{:.4},{:.4}|", pbox.x0, pbox.y0, pbox.x1, pbox.y1);
    let push_spec = |buf: &mut String, c: &CalSpec| {
        buf.push_str(&format!(
            "{}|{:.8}|{:.8}|{}|{:?}|{:?}|{:?}|",
            c.label, c.pdf_distance, c.real_distance, c.unit, c.precision, c.fraction_precision, c.name
        ));
        if let Some(ref y) = c.y_scale {
            buf.push_str(&format!("Y:{:.8}:{:.8}:{}|", y.pdf_distance, y.real_distance, y.unit));
        }
    };
    if let Some(ps) = page_scale {
        s.push_str("P:");
        push_spec(&mut s, ps);
    }
    for (c, bb, _) in sub_vps {
        s.push_str(&format!("S:{:.4},{:.4},{:.4},{:.4}:", bb[0], bb[1], bb[2], bb[3]));
        push_spec(&mut s, c);
    }
    crate::pdf::fxblob_hash(s.as_bytes())
}

const PT_PER_MM: f64 = 72.0 / 25.4;

fn unit_to_inches(u: &str) -> f64 {
    match u {
        "ft" | "ft-in" => 12.0,
        "mm" => 1.0 / 25.4,
        "cm" => 10.0 / 25.4,
        "m" => 1000.0 / 25.4,
        _ => 1.0,
    }
}

#[derive(Clone, Debug)]
struct YScaleSpec {
    pdf_distance: f64,
    real_distance: f64,
    unit: String,
}

#[derive(Clone, Debug)]
struct ViewportRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Clone, Debug)]
struct CalSpec {
    page: i64,
    label: String,
    pdf_distance: f64,
    real_distance: f64,
    unit: String,
    y_scale: Option<YScaleSpec>,
    precision: Option<u32>,
    fraction_precision: Option<u32>,
    viewport: Option<ViewportRect>,
    name: Option<String>,
}

fn parse_cal_specs(calibrations: &Value) -> Vec<CalSpec> {
    let Some(arr) = calibrations.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let pdf_distance = item.get("pdfDistance").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let real_distance = item.get("realDistance").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if !(pdf_distance > 0.0 && real_distance > 0.0 && pdf_distance.is_finite() && real_distance.is_finite()) {
            continue;
        }
        let page = item.get("page").and_then(|v| v.as_i64()).unwrap_or(-1);
        let label = item.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let unit = item.get("unit").and_then(|v| v.as_str()).unwrap_or("in").to_string();
        let precision = item.get("precision").and_then(|v| v.as_u64()).map(|n| n.min(4) as u32);
        let fraction_precision = item
            .get("fractionPrecision")
            .and_then(|v| v.as_u64())
            .filter(|&n| (1..=256).contains(&n))
            .map(|n| n as u32);
        let y_scale = item.get("yScale").and_then(|y| {
            let yp = y.get("pdfDistance").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let yr = y.get("realDistance").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if yp > 0.0 && yr > 0.0 && yp.is_finite() && yr.is_finite() {
                Some(YScaleSpec {
                    pdf_distance: yp,
                    real_distance: yr,
                    unit: y.get("unit").and_then(|v| v.as_str()).unwrap_or(&unit).to_string(),
                })
            } else {
                None
            }
        });
        let viewport = item.get("viewport").and_then(|v| {
            let x = v.get("x")?.as_f64()?;
            let y = v.get("y")?.as_f64()?;
            let w = v.get("w")?.as_f64()?;
            let h = v.get("h")?.as_f64()?;
            (w > 0.0 && h > 0.0).then_some(ViewportRect { x, y, w, h })
        });
        let name = item.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
        out.push(CalSpec {
            page,
            label,
            pdf_distance,
            real_distance,
            unit,
            y_scale,
            precision,
            fraction_precision,
            viewport,
            name,
        });
    }
    out
}

/// Build an ISO 32000-1 Table 263 NumberFormat dictionary.
fn number_format_dict(unit: &str, c: f64, format: &str, denom: i64) -> Object {
    Object::Dictionary(dictionary! {
        "Type" => "NumberFormat",
        "U" => pdf_text(unit),
        "C" => Object::Real(c as f32),
        "F" => format,
        "D" => denom,
        "FD" => false,
        "RD" => pdf_text("."),
        "RT" => pdf_text(","),
        "PS" => pdf_text(" "),
        "SS" => pdf_text(" "),
        "O" => "S",
    })
}

/// Build a NumberFormat array for an axis or distance measurement.
fn axis_formats(unit: &str, c_largest: f64, precision: Option<u32>, fraction_precision: Option<u32>) -> Vec<Object> {
    if unit == "ft-in" {
        let frac = fraction_precision.unwrap_or(16) as i64;
        vec![
            number_format_dict("ft", c_largest, "T", 1),
            number_format_dict("in", 12.0, "F", frac),
        ]
    } else {
        let d = 10i64.pow(precision.unwrap_or(2).min(4));
        let pdf_unit = match unit {
            "mm" | "cm" | "m" | "in" | "ft" => unit,
            _ => "in",
        };
        vec![number_format_dict(pdf_unit, c_largest, "D", d)]
    }
}

/// Build an area NumberFormat array whose first conversion factor converts from
/// square largest-X-units into the area display unit (ISO 32000-1 Table 262 `/A`).
fn area_formats(x_unit: &str) -> Vec<Object> {
    let (u, c) = match x_unit {
        "mm" => ("sq m", 1e-6_f64),
        "cm" => ("sq m", 1e-4_f64),
        "m" => ("sq m", 1.0_f64),
        "ft" | "ft-in" => ("sq ft", 1.0_f64),
        _ => ("sq in", 1.0_f64),
    };
    vec![number_format_dict(u, c, "D", 100)]
}

fn trim_num(v: f64) -> String {
    let s = format!("{v:.4}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s.is_empty() { "0".into() } else { s.to_string() }
}

fn ratio_string(cal: &CalSpec) -> String {
    let trimmed = cal.label.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    let c = cal.real_distance / cal.pdf_distance;
    match cal.unit.as_str() {
        "mm" | "cm" | "m" => {
            let per_mm = c * PT_PER_MM;
            format!("1 mm = {} {}", trim_num(per_mm), cal.unit)
        }
        "ft" | "ft-in" => {
            let per_in = c * 72.0;
            format!("1 in = {} ft", trim_num(per_in))
        }
        _ => {
            let per_in = c * 72.0;
            format!("1 in = {} {}", trim_num(per_in), cal.unit)
        }
    }
}

/// Build an ISO 32000-1 Table 261/262 Rectilinear Measure dictionary (`/Subtype /RL`).
fn build_measure_dict(doc: &mut Document, cal: &CalSpec, origin: [f64; 2]) -> ObjectId {
    let cx = cal.real_distance / cal.pdf_distance;
    let x_arr = axis_formats(&cal.unit, cx, cal.precision, cal.fraction_precision);
    // ISO 32000-1 Table 262: /D[0]/C converts from the largest unit of /X to /D.
    let d_arr = axis_formats(&cal.unit, 1.0, cal.precision, cal.fraction_precision);
    // ISO 32000-1 Table 262: /A[0]/C converts from square largest-X-units to /A.
    let a_arr = area_formats(&cal.unit);

    let mut measure = dictionary! {
        "Type" => "Measure",
        "Subtype" => "RL",
        "R" => pdf_text(&ratio_string(cal)),
        "X" => Object::Array(x_arr),
        "D" => Object::Array(d_arr),
        "A" => Object::Array(a_arr),
        "O" => vec![Object::Real(origin[0] as f32), Object::Real(origin[1] as f32)],
    };

    if let Some(ys) = &cal.y_scale {
        let cy = ys.real_distance / ys.pdf_distance;
        let differs = (cy - cx).abs() > 1e-6 * cx.max(1e-6) || ys.unit != cal.unit;
        if differs {
            let y_arr = axis_formats(&ys.unit, cy, cal.precision, cal.fraction_precision);
            // ISO 32000-1 Table 262: /CYX converts the largest Y unit to the largest X unit.
            let cyx = unit_to_inches(&ys.unit) / unit_to_inches(&cal.unit);
            measure.set("Y", Object::Array(y_arr));
            measure.set("CYX", Object::Real(cyx as f32));
        }
    }

    doc.add_object(Object::Dictionary(measure))
}

fn resolve_dict<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Dictionary> {
    match obj {
        Object::Dictionary(d) => Some(d),
        Object::Reference(id) => doc.get_object(*id).ok()?.as_dict().ok(),
        _ => None,
    }
}

fn resolve_array<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Vec<Object>> {
    match obj {
        Object::Array(a) => Some(a),
        Object::Reference(id) => doc.get_object(*id).ok()?.as_array().ok(),
        _ => None,
    }
}

fn dict_bbox(doc: &Document, d: &Dictionary) -> Option<[f64; 4]> {
    let arr = resolve_array(doc, d.get(b"BBox").ok()?)?;
    if arr.len() < 4 {
        return None;
    }
    let x0 = as_f64_pub(&arr[0]);
    let y0 = as_f64_pub(&arr[1]);
    let x1 = as_f64_pub(&arr[2]);
    let y1 = as_f64_pub(&arr[3]);
    Some([x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)])
}

fn is_rectilinear_vp(doc: &Document, d: &Dictionary) -> bool {
    let Some(m) = d.get(b"Measure").ok().and_then(|o| resolve_dict(doc, o)) else {
        return false;
    };
    matches!(m.get(b"Subtype").ok().and_then(|o| o.as_name().ok()), None | Some(b"RL"))
}

fn bbox_nearly_eq(a: [f64; 4], b: [f64; 4], tol: f64) -> bool {
    (a[0] - b[0]).abs() <= tol
        && (a[1] - b[1]).abs() <= tol
        && (a[2] - b[2]).abs() <= tol
        && (a[3] - b[3]).abs() <= tol
}

fn covers_full_page(bbox: [f64; 4], pbox: PageBox) -> bool {
    (bbox[2] - bbox[0]) >= pbox.w() * 0.98 && (bbox[3] - bbox[1]) >= pbox.h() * 0.98
}

fn vp_to_pdf_bbox(vp: &ViewportRect, rot: i64, pbox: PageBox) -> [f64; 4] {
    let corners = [
        to_pdf(&Pt { x: vp.x, y: vp.y }, rot, pbox),
        to_pdf(&Pt { x: vp.x + vp.w, y: vp.y }, rot, pbox),
        to_pdf(&Pt { x: vp.x, y: vp.y + vp.h }, rot, pbox),
        to_pdf(&Pt { x: vp.x + vp.w, y: vp.y + vp.h }, rot, pbox),
    ];
    let x0 = corners.iter().map(|c| c.0).fold(f64::INFINITY, f64::min);
    let y0 = corners.iter().map(|c| c.1).fold(f64::INFINITY, f64::min);
    let x1 = corners.iter().map(|c| c.0).fold(f64::NEG_INFINITY, f64::max);
    let y1 = corners.iter().map(|c| c.1).fold(f64::NEG_INFINITY, f64::max);
    [x0, y0, x1, y1]
}

/// Write ISO 32000-1 `/VP` + `/Measure` dictionaries onto every calibrated page.
///
/// - `mark == true` tags our `/Viewport` dicts with `/FxScale true` so re-saves
///   replace them cleanly without duplicating or dropping foreign `/VP` entries.
/// - `mark == false` writes unmarked viewports (used on flattened exports).
pub fn write_page_scales(
    doc: &mut Document,
    pages: &BTreeMap<u32, ObjectId>,
    calibrations: &Value,
    mark: bool,
) {
    let specs = parse_cal_specs(calibrations);
    let global_scale = specs.iter().find(|c| c.page == -1 && c.viewport.is_none());
    let mut wrote_any = false;

    for (&page_no1, &page_id) in pages {
        let page0 = (page_no1 - 1) as i64;
        let pbox = page_box(doc, page_id);
        let rot = page_rotation(doc, page_id);

        let page_scale = specs
            .iter()
            .find(|c| c.page == page0 && c.viewport.is_none())
            .or(global_scale);

        // Sub-page viewports sorted largest-area-first so per ISO 32000-1 12.9
        // the smallest enclosing viewport comes last and wins overlap checks.
        let mut sub_vps: Vec<(&CalSpec, [f64; 4], f64)> = specs
            .iter()
            .filter(|c| c.page == page0)
            .filter_map(|c| {
                let vp = c.viewport.as_ref()?;
                let bbox = vp_to_pdf_bbox(vp, rot, pbox);
                let area = (bbox[2] - bbox[0]).abs() * (bbox[3] - bbox[1]).abs();
                Some((c, bbox, area))
            })
            .collect();
        sub_vps.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));

        // Read any existing /VP entries on this page.
        let existing_vp_objs: Vec<Object> = doc
            .get_dictionary(page_id)
            .ok()
            .and_then(|d| d.get(b"VP").ok())
            .and_then(|o| resolve_array(doc, o))
            .cloned()
            .unwrap_or_default();

        let had_ours = existing_vp_objs.iter().any(|o| {
            resolve_dict(doc, o)
                .and_then(|d| d.get(SCALE_KEY).ok())
                .and_then(|v| v.as_bool().ok())
                .unwrap_or(false)
        });

        // Nothing to write and nothing previously ours -> leave page untouched.
        if page_scale.is_none() && sub_vps.is_empty() && !had_ours {
            continue;
        }

        let new_sub_bboxes: Vec<[f64; 4]> = sub_vps.iter().map(|(_, bb, _)| *bb).collect();
        let want_scale_hash = if mark && (page_scale.is_some() || !sub_vps.is_empty()) {
            Some(page_scales_hash(page_scale, &sub_vps, pbox, rot))
        } else {
            None
        };

        // Fast path for incremental saves: if this page already holds our exact
        // `/FxScale` viewports with live `/Measure` objects and no conflicting
        // foreign rectilinear viewports, leave the `/Page` dict untouched.
        if let Some(ref want_h) = want_scale_hash {
            if had_ours {
                let mut first_hash_matches = false;
                let mut all_measures_live = true;
                let mut foreign_conflict = false;
                let mut our_count = 0usize;
                for obj in &existing_vp_objs {
                    let Some(d) = resolve_dict(doc, obj) else { continue };
                    if d.get(SCALE_KEY).and_then(|v| v.as_bool()).unwrap_or(false) {
                        our_count += 1;
                        if our_count == 1 {
                            if let Ok(h_bytes) = d.get(SCALE_HASH_KEY).and_then(|v| v.as_str()) {
                                first_hash_matches = h_bytes == want_h.as_bytes();
                            }
                        }
                        if let Ok(Object::Reference(mid)) = d.get(b"Measure") {
                            if !doc.objects.contains_key(mid) {
                                all_measures_live = false;
                            }
                        } else if !d.has(b"Measure") {
                            all_measures_live = false;
                        }
                    } else if is_rectilinear_vp(doc, d) {
                        if let Some(bb) = dict_bbox(doc, d) {
                            if (page_scale.is_some() && covers_full_page(bb, pbox))
                                || new_sub_bboxes.iter().any(|nb| bbox_nearly_eq(*nb, bb, 1.5))
                            {
                                foreign_conflict = true;
                            }
                        }
                    }
                }
                let expected_count = usize::from(page_scale.is_some()) + sub_vps.len();
                if first_hash_matches && all_measures_live && !foreign_conflict && our_count == expected_count {
                    wrote_any = true;
                    continue;
                }
            }
        }

        // Keep foreign viewports that aren't superseded by the scales we are writing.
        let mut kept: Vec<Object> = Vec::new();
        for obj in existing_vp_objs {
            let Some(d) = resolve_dict(doc, &obj) else {
                kept.push(obj);
                continue;
            };
            if d.get(SCALE_KEY).and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            if is_rectilinear_vp(doc, d) {
                if let Some(bb) = dict_bbox(doc, d) {
                    if page_scale.is_some() && covers_full_page(bb, pbox) {
                        continue;
                    }
                    if new_sub_bboxes.iter().any(|nb| bbox_nearly_eq(*nb, bb, 1.5)) {
                        continue;
                    }
                }
            }
            kept.push(obj);
        }

        let mut stamped_hash = false;
        // Emit page-wide scale first (unnamed full-page /Viewport = AEC PDF & external PDF viewers Page Scale).
        if let Some(cal) = page_scale {
            let measure_id = build_measure_dict(doc, cal, [pbox.x0, pbox.y0]);
            let mut vp_dict = dictionary! {
                "Type" => "Viewport",
                "BBox" => vec![
                    Object::Real(pbox.x0 as f32),
                    Object::Real(pbox.y0 as f32),
                    Object::Real(pbox.x1 as f32),
                    Object::Real(pbox.y1 as f32),
                ],
                "Measure" => Object::Reference(measure_id),
            };
            if mark {
                vp_dict.set(SCALE_KEY, true);
                if let Some(ref h) = want_scale_hash {
                    if !stamped_hash {
                        vp_dict.set(SCALE_HASH_KEY, Object::String(h.as_bytes().to_vec(), lopdf::StringFormat::Literal));
                        stamped_hash = true;
                    }
                }
            }
            kept.push(Object::Dictionary(vp_dict));
            wrote_any = true;
        }

        // Emit sub-page viewports after page-wide scale so they take precedence.
        for (cal, bbox, _) in sub_vps {
            let measure_id = build_measure_dict(doc, cal, [bbox[0], bbox[1]]);
            let vp_name = cal
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Viewport");
            let mut vp_dict = dictionary! {
                "Type" => "Viewport",
                "Name" => pdf_text(vp_name),
                "BBox" => vec![
                    Object::Real(bbox[0] as f32),
                    Object::Real(bbox[1] as f32),
                    Object::Real(bbox[2] as f32),
                    Object::Real(bbox[3] as f32),
                ],
                "Measure" => Object::Reference(measure_id),
            };
            if mark {
                vp_dict.set(SCALE_KEY, true);
                if let Some(ref h) = want_scale_hash {
                    if !stamped_hash {
                        vp_dict.set(SCALE_HASH_KEY, Object::String(h.as_bytes().to_vec(), lopdf::StringFormat::Literal));
                        stamped_hash = true;
                    }
                }
            }
            kept.push(Object::Dictionary(vp_dict));
            wrote_any = true;
        }

        with_dict(doc, page_id, |d| {
            if kept.is_empty() {
                d.remove(b"VP");
            } else {
                d.set("VP", Object::Array(kept));
            }
        });
    }

    // /VP & /Measure require PDF 1.6+. Bump header version only if older.
    if wrote_any && doc.version.as_str() < "1.6" {
        doc.version = "1.6".to_string();
    }
}

fn normalize_unit(raw_u: &str, has_inch_sub: bool) -> Option<(&'static str, f64)> {
    let u = raw_u.trim().to_ascii_lowercase();
    match u.as_str() {
        "mm" | "millimeter" | "millimeters" | "millimetre" | "millimetres" => Some(("mm", 1.0)),
        "cm" | "centimeter" | "centimeters" | "centimetre" | "centimetres" => Some(("cm", 1.0)),
        "m" | "meter" | "meters" | "metre" | "metres" => Some(("m", 1.0)),
        "km" | "kilometer" | "kilometers" | "kilometre" | "kilometres" => Some(("m", 1000.0)),
        "in" | "\"" | "inch" | "inches" => Some(("in", 1.0)),
        "ft" | "'" | "foot" | "feet" => Some((if has_inch_sub { "ft-in" } else { "ft" }, 1.0)),
        "yd" | "yard" | "yards" => Some(("ft", 3.0)),
        _ => None,
    }
}

fn dict_str_resolved(doc: &Document, d: &Dictionary, key: &[u8]) -> Option<String> {
    let obj = d.get(key).ok()?;
    let resolved = match obj {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    match resolved {
        Object::String(b, _) => Some(decode_pdf_string(b)),
        Object::Name(n) => Some(String::from_utf8_lossy(n).into_owned()),
        _ => None,
    }
}

fn snap_clean(v: f64) -> f64 {
    let r = v.round();
    if r >= 1.0 && (v - r).abs() < 1e-3 * r.max(1.0) {
        return r;
    }
    let q = (v * 4.0).round() / 4.0;
    if q > 0.0 && (v - q).abs() < 1e-4 {
        return q;
    }
    v
}

struct ParsedAxis {
    unit: String,
    pdf_distance: f64,
    real_distance: f64,
    precision: Option<u32>,
    fraction_precision: Option<u32>,
}

fn parse_axis_scale(
    doc: &Document,
    measure: &Dictionary,
    axis_key: &[u8],
) -> Option<ParsedAxis> {
    let arr = resolve_array(doc, measure.get(axis_key).ok()?)?;
    let first = resolve_dict(doc, arr.first()?)?;
    let c = first.get(b"C").ok().map(as_f64_pub)?;
    if !(c > 0.0 && c.is_finite()) {
        return None;
    }
    let u_raw = dict_str_resolved(doc, first, b"U")?;
    let second_is_inch = arr
        .get(1)
        .and_then(|o| resolve_dict(doc, o))
        .and_then(|d| dict_str_resolved(doc, d, b"U"))
        .map(|s| {
            let l = s.trim().to_ascii_lowercase();
            matches!(l.as_str(), "in" | "\"" | "inch" | "inches")
        })
        .unwrap_or(false);
    // Also check /D[1] for compound ft-in when /X only carries [ft]
    let d_has_inch = if axis_key == b"X" && !second_is_inch {
        measure
            .get(b"D")
            .ok()
            .and_then(|o| resolve_array(doc, o))
            .and_then(|da| da.get(1))
            .and_then(|o| resolve_dict(doc, o))
            .and_then(|d| dict_str_resolved(doc, d, b"U"))
            .map(|s| {
                let l = s.trim().to_ascii_lowercase();
                matches!(l.as_str(), "in" | "\"" | "inch" | "inches")
            })
            .unwrap_or(false)
    } else {
        false
    };
    let (unit, unit_mul) = normalize_unit(&u_raw, second_is_inch || d_has_inch)?;
    let c_adj = c * unit_mul;

    let (pdf_distance, real_distance) = match unit {
        "mm" | "cm" | "m" => (PT_PER_MM, snap_clean(c_adj * PT_PER_MM)),
        _ => (72.0, snap_clean(c_adj * 72.0)),
    };

    // Read precision / fractionPrecision from /D (preferred) or this axis dict
    let fmt_dict = measure
        .get(b"D")
        .ok()
        .and_then(|o| resolve_array(doc, o))
        .and_then(|a| a.first())
        .and_then(|o| resolve_dict(doc, o))
        .unwrap_or(first);
    let f_mode = fmt_dict.get(b"F").ok().and_then(|o| o.as_name().ok());
    let d_num = fmt_dict.get(b"D").ok().map(as_f64_pub);
    let precision = if matches!(f_mode, None | Some(b"D")) {
        d_num.and_then(|d| {
            if d >= 1.0 {
                let p = d.log10().round();
                if (10f64.powf(p) - d).abs() < 0.5 && (0.0..=4.0).contains(&p) {
                    Some(p as u32)
                } else {
                    None
                }
            } else {
                None
            }
        })
    } else {
        None
    };

    let frac_dict = arr
        .get(1)
        .and_then(|o| resolve_dict(doc, o))
        .or_else(|| {
            measure
                .get(b"D")
                .ok()
                .and_then(|o| resolve_array(doc, o))
                .and_then(|a| a.get(1))
                .and_then(|o| resolve_dict(doc, o))
        });
    let fraction_precision = frac_dict.and_then(|fd| {
        if fd.get(b"F").ok().and_then(|o| o.as_name().ok()) == Some(b"F") {
            fd.get(b"D")
                .ok()
                .map(as_f64_pub)
                .filter(|&d| (1.0..=256.0).contains(&d))
                .map(|d| d.round() as u32)
        } else {
            None
        }
    });

    Some(ParsedAxis {
        unit: unit.to_string(),
        pdf_distance,
        real_distance,
        precision,
        fraction_precision,
    })
}

fn default_label(unit: &str, pdf_distance: f64, real_distance: f64) -> String {
    match unit {
        "mm" if (pdf_distance - PT_PER_MM).abs() < 1e-3 && (real_distance - real_distance.round()).abs() < 1e-3 => {
            format!("1:{}", real_distance.round() as i64)
        }
        "m" if (pdf_distance - PT_PER_MM).abs() < 1e-3 => {
            let r = real_distance * 1000.0;
            if (r - r.round()).abs() < 1e-2 {
                format!("1:{}", r.round() as i64)
            } else {
                format!("1 mm = {} m", trim_num(real_distance))
            }
        }
        "ft" | "ft-in" if (pdf_distance - 72.0).abs() < 1e-3 => {
            format!("1\" = {}'", trim_num(real_distance))
        }
        _ => format!("1 = {} {}", trim_num(real_distance), unit),
    }
}

/// Read standard ISO 32000-1 `/VP` + `/Measure` (`/Subtype /RL`) page scales
/// and sub-page viewports from every page of `doc`, returning JSON objects
/// matching `Calibration` in `src/types.ts`.
pub fn read_page_scales(doc: &Document) -> Vec<Value> {
    let mut out = Vec::new();
    for (&page_no1, &page_id) in &doc.get_pages() {
        let page0 = page_no1 - 1;
        let pbox = page_box(doc, page_id);
        let rot = page_rotation(doc, page_id);

        let Some(vp_arr) = doc
            .get_dictionary(page_id)
            .ok()
            .and_then(|d| d.get(b"VP").ok())
            .and_then(|o| resolve_array(doc, o))
        else {
            continue;
        };

        for (idx, item) in vp_arr.iter().enumerate() {
            let Some(vp_dict) = resolve_dict(doc, item) else {
                continue;
            };
            let Some(measure) = vp_dict.get(b"Measure").ok().and_then(|o| resolve_dict(doc, o)) else {
                continue;
            };
            // Only rectilinear (/RL or omitted default) measure dictionaries
            if let Some(sub) = measure.get(b"Subtype").ok().and_then(|o| o.as_name().ok()) {
                if sub != b"RL" {
                    continue;
                }
            }
            let Some(ParsedAxis {
                unit,
                pdf_distance: pdf_dist,
                real_distance: real_dist,
                precision,
                fraction_precision: frac_prec,
            }) = parse_axis_scale(doc, measure, b"X") else {
                continue;
            };
            let label = dict_str_resolved(doc, measure, b"R")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| default_label(&unit, pdf_dist, real_dist));

            let mut cal = json!({
                "id": format!("pdf-vp-p{page0}-{idx}"),
                "page": page0,
                "label": label,
                "pdfDistance": pdf_dist,
                "realDistance": real_dist,
                "unit": unit,
            });
            if let Some(p) = precision {
                cal["precision"] = json!(p);
            }
            if let Some(fp) = frac_prec {
                cal["fractionPrecision"] = json!(fp);
            }

            // Optional separate Y scale
            if let Some(ParsedAxis {
                unit: y_unit,
                pdf_distance: y_pdf,
                real_distance: y_real,
                ..
            }) = parse_axis_scale(doc, measure, b"Y") {
                let cx = real_dist / pdf_dist;
                let cy = y_real / y_pdf;
                if (cy - cx).abs() > 1e-5 * cx.max(1e-6) || y_unit != unit {
                    cal["yScale"] = json!({
                        "label": default_label(&y_unit, y_pdf, y_real),
                        "pdfDistance": y_pdf,
                        "realDistance": y_real,
                        "unit": y_unit,
                    });
                }
            }

            // Determine whether this is a full-page scale or a sub-page viewport
            let name = dict_str_resolved(doc, vp_dict, b"Name").map(|s| s.trim().to_string());
            if let Some(bb) = dict_bbox(doc, vp_dict) {
                let is_full = covers_full_page(bb, pbox)
                    && name
                        .as_deref()
                        .map(|n| n.is_empty() || n.eq_ignore_ascii_case("page scale"))
                        .unwrap_or(true);
                if !is_full && (bb[2] - bb[0]) > 1.0 && (bb[3] - bb[1]) > 1.0 {
                    let corners = [
                        from_pdf(bb[0], bb[1], rot, pbox),
                        from_pdf(bb[2], bb[1], rot, pbox),
                        from_pdf(bb[2], bb[3], rot, pbox),
                        from_pdf(bb[0], bb[3], rot, pbox),
                    ];
                    let vx0 = corners.iter().map(|p| p.x).fold(f64::INFINITY, f64::min);
                    let vy0 = corners.iter().map(|p| p.y).fold(f64::INFINITY, f64::min);
                    let vx1 = corners.iter().map(|p| p.x).fold(f64::NEG_INFINITY, f64::max);
                    let vy1 = corners.iter().map(|p| p.y).fold(f64::NEG_INFINITY, f64::max);
                    cal["viewport"] = json!({
                        "x": vx0,
                        "y": vy0,
                        "w": (vx1 - vx0).max(1.0),
                        "h": (vy1 - vy0).max(1.0),
                    });
                    if let Some(n) = name.filter(|s| !s.is_empty()) {
                        cal["name"] = json!(n);
                    }
                }
            }

            out.push(cal);
        }
    }
    out
}
