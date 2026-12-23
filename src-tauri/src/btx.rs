//! Tool chest (`.btx`) import/export with native AEC PDF XML `.btx`
//! compatibility AND backward compatibility with foenixPDF's legacy zipped
//! `toolset.json` format and plain JSON.
//!
//! External XML `.btx` toolsets are XML documents (`<ToolSet>` / legacy XML root)
//! holding `<ToolChestItem>` entries. Each item may carry a `<Raw>` hex-encoded
//! (or zlib-compressed) PDF COS annotation dictionary plus XML metadata tags.

use crate::annotate::PageBox;
use crate::import_annots::parse_cos_annot_dict;
use crate::model::{hex_rgb, Markup};
use base64::Engine;
use flate2::read::ZlibDecoder;
use lopdf::{Dictionary, Object};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn decode_xml_bytes(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    let slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    String::from_utf8_lossy(slice).into_owned()
}

/// Extract text content of the first `<Tag>...</Tag>` (case-insensitive tag name).
fn xml_tag(xml: &str, tag: &str) -> Option<String> {
    let lower = xml.to_ascii_lowercase();
    let needle_open = format!("<{}", tag.to_ascii_lowercase());
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find(&needle_open) {
        let start = pos + rel;
        let after_name = start + needle_open.len();
        let next_ch = lower.as_bytes().get(after_name).copied();
        if matches!(next_ch, Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r') | Some(b'/')) {
            let gt = xml[after_name..].find('>')? + after_name;
            if xml.as_bytes().get(gt.saturating_sub(1)) == Some(&b'/') {
                return Some(String::new());
            }
            let content_start = gt + 1;
            let close_needle = format!("</{}>", tag.to_ascii_lowercase());
            let close_rel = lower[content_start..].find(&close_needle)?;
            let raw = &xml[content_start..content_start + close_rel];
            let trimmed = raw.trim();
            if let Some(cdata) = trimmed.strip_prefix("<![CDATA[").and_then(|s| s.strip_suffix("]]>")) {
                return Some(cdata.to_string());
            }
            return Some(xml_unescape(trimmed));
        }
        pos = after_name;
    }
    None
}

/// Find all top-level `<Tag ...>...</Tag>` (and self-closing `<Tag .../>`) spans in `xml`.
/// Returns `(open_start, body_start, body_end, close_end)` where `body_start == body_end`
/// for self-closing tags, properly tracking nested tags of the same name in O(N).
fn find_xml_block_spans(xml: &str, tag: &str) -> Vec<(usize, usize, usize, usize)> {
    let lower = xml.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let tag_lower = tag.to_ascii_lowercase();
    let open = format!("<{tag_lower}");
    let close = format!("</{tag_lower}>");
    let mut out = Vec::new();
    let mut pos = 0usize;

    while let Some(rel) = lower[pos..].find(&open) {
        let start = pos + rel;
        let after = start + open.len();
        let next_ch = bytes.get(after).copied();
        if !matches!(next_ch, Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r') | Some(b'/')) {
            pos = after;
            continue;
        }
        let Some(gt_rel) = xml[after..].find('>') else { break };
        let gt = after + gt_rel;
        if xml.as_bytes().get(gt.saturating_sub(1)) == Some(&b'/') {
            out.push((start, gt + 1, gt + 1, gt + 1));
            pos = gt + 1;
            continue;
        }
        let body_start = gt + 1;
        // Scan forward tracking nested `<tag ...>` vs `</tag>`
        let mut depth = 1i32;
        let mut scan = body_start;
        let mut body_end = None;
        while scan < lower.len() {
            let next_open = lower[scan..].find(&open).map(|r| scan + r);
            let next_close = lower[scan..].find(&close).map(|r| scan + r);
            match (next_open, next_close) {
                (Some(o), Some(c)) if o < c => {
                    let oa = o + open.len();
                    let nc = bytes.get(oa).copied();
                    if matches!(nc, Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r') | Some(b'/')) {
                        if let Some(ogr) = xml[oa..].find('>') {
                            let ogt = oa + ogr;
                            if xml.as_bytes().get(ogt.saturating_sub(1)) != Some(&b'/') {
                                depth += 1;
                            }
                            scan = ogt + 1;
                            continue;
                        }
                    }
                    scan = oa;
                }
                (_, Some(c)) => {
                    depth -= 1;
                    if depth == 0 {
                        body_end = Some(c);
                        break;
                    }
                    scan = c + close.len();
                }
                _ => break,
            }
        }
        let Some(be) = body_end else { break };
        let close_end = be + close.len();
        out.push((start, body_start, be, close_end));
        pos = close_end;
    }
    out
}

/// Extract all non-self-closing blocks matching `<Tag ...>...</Tag>`.
fn xml_blocks<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    find_xml_block_spans(xml, tag)
        .into_iter()
        .filter(|&(_, bs, be, ce)| bs < ce || bs != be)
        .map(|(_, bs, be, _)| &xml[bs..be])
        .collect()
}

/// Remove all `<Tag ...>...</Tag>` (and `<Tag .../>`) blocks for any tag in `tags` (case-insensitive),
/// in linear time per tag, used to isolate a container's own fields from child blocks.
fn strip_xml_blocks(xml: &str, tags: &[&str]) -> String {
    let mut cur = xml.to_string();
    for tag in tags {
        let spans = find_xml_block_spans(&cur, tag);
        if spans.is_empty() {
            continue;
        }
        let mut next = String::with_capacity(cur.len());
        let mut cursor = 0usize;
        for (s, _, _, e) in spans {
            if s > cursor {
                next.push_str(&cur[cursor..s]);
            }
            cursor = e.max(cursor);
        }
        if cursor < cur.len() {
            next.push_str(&cur[cursor..]);
        }
        cur = next;
    }
    cur
}

fn slugify_btx_id(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut last_dash = true;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "set".into()
    } else {
        out
    }
}

/// Decode a AEC PDF hex-encoded zlib field (`789c...` / `7801...` / `78da...`) into raw bytes.
/// Returns `None` if the input is not a valid hex-zlib blob.
fn decode_hex_zlib(s: &str) -> Option<Vec<u8>> {
    let trimmed = s.trim();
    if trimmed.len() < 8 {
        return None;
    }
    let decoded = hex_decode(trimmed)?;
    // Standard RFC 1950 zlib headers: CMF=0x78 (deflate, 32K window), (CMF*256 + FLG) % 31 == 0
    if decoded.len() < 6 || decoded[0] != 0x78 || ((decoded[0] as u16) * 256 + decoded[1] as u16) % 31 != 0 {
        return None;
    }
    let mut z = ZlibDecoder::new(decoded.as_slice());
    let mut out = Vec::new();
    z.read_to_end(&mut out).ok()?;
    Some(out)
}

/// Decode a BTX XML text field that may be hex-zlib compressed.
/// or plain UTF-8 text (foenixPDF / generic XML `.btx`).
fn decode_btx_string(s: &str) -> String {
    if let Some(bytes) = decode_hex_zlib(s) {
        if let Ok(utf8) = String::from_utf8(bytes.clone()) {
            return utf8;
        }
        return String::from_utf8_lossy(&bytes).into_owned();
    }
    s.to_string()
}

/// Decode a `<Resources><Data>` payload (hex-zlib, raw hex, or plain bytes) preserving binary bytes verbatim.
fn decode_btx_bytes(s: &str) -> Vec<u8> {
    if let Some(bytes) = decode_hex_zlib(s) {
        return bytes;
    }
    let trimmed = s.trim();
    if !trimmed.contains("<<") && !trimmed.contains('/') {
        if let Some(raw) = hex_decode(trimmed) {
            return raw;
        }
    }
    trimmed.as_bytes().to_vec()
}

/// Parse a numeric token supporting plain decimals (`10`), fractions (`1/4`),
/// mixed numbers (`1 1/2`), and optional trailing quote (`1/4"`).
fn parse_scale_num(raw: &str) -> Option<f64> {
    let s = raw.trim().trim_end_matches('"').trim_end_matches('\'').trim();
    if s.is_empty() {
        return None;
    }
    // Mixed number: "1 1/2"
    if let Some((w, f)) = s.split_once(' ') {
        if f.contains('/') {
            let whole = w.trim().parse::<f64>().ok()?;
            let frac = parse_scale_num(f)?;
            let v = whole + frac;
            return (v.is_finite() && v > 0.0).then_some(v);
        }
    }
    // Simple fraction: "1/4"
    if let Some((n, d)) = s.split_once('/') {
        let num = n.trim().parse::<f64>().ok()?;
        let den = d.trim().parse::<f64>().ok()?;
        if den > 0.0 && num > 0.0 && num.is_finite() && den.is_finite() {
            return Some(num / den);
        }
        return None;
    }
    let v = s.parse::<f64>().ok()?;
    (v.is_finite() && v > 0.0).then_some(v)
}

/// Parse one side of a AEC PDF `<BaselineScale>` equation (e.g. `1 mm`, `1/4"`, `1'-0"`, `20 ft`, `1 cm`).
/// Returns `(value, unit_str)` where `unit_str` is one of `"mm" | "cm" | "m" | "in" | "ft" | "ft-in" | "pt"`.
fn parse_scale_side(raw: &str) -> Option<(f64, &'static str)> {
    let s = raw
        .trim()
        .replace('\u{2018}', "'")
        .replace('\u{2019}', "'")
        .replace('\u{2032}', "'")
        .replace('\u{201c}', "\"")
        .replace('\u{201d}', "\"")
        .replace('\u{2033}', "\"");
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    // Feet-inches like `1'-0"`, `10'-6"`, `1'-6 1/2"`
    if let Some((ft_part, rest)) = s.split_once('\'') {
        let ft = parse_scale_num(ft_part).unwrap_or(0.0);
        let rest_clean = rest.trim().trim_start_matches('-').trim();
        let inches = if rest_clean.is_empty() || rest_clean == "\"" {
            0.0
        } else {
            let inc_s = rest_clean.trim_end_matches('"').trim();
            if inc_s == "0" || inc_s == "0.0" {
                0.0
            } else {
                parse_scale_num(inc_s)?
            }
        };
        let total_ft = ft + inches / 12.0;
        if total_ft > 0.0 {
            let unit = if rest.contains('"') { "ft-in" } else { "ft" };
            return Some((total_ft, unit));
        }
        return None;
    }
    if s.ends_with('"') {
        let v = parse_scale_num(s)?;
        return Some((v, "in"));
    }
    // `<number> <unit>` or `<number><unit>`
    let lower = s.to_ascii_lowercase();
    let unit_suffixes: &[(&str, &str)] = &[
        ("inches", "in"),
        ("inch", "in"),
        ("feet", "ft"),
        ("foot", "ft"),
        ("yards", "yd"),
        ("yard", "yd"),
        ("miles", "mi"),
        ("mile", "mi"),
        ("mm", "mm"),
        ("cm", "cm"),
        ("km", "km"),
        ("pt", "pt"),
        ("in", "in"),
        ("ft", "ft"),
        ("yd", "yd"),
        ("mi", "mi"),
        ("m", "m"),
    ];
    for &(suf, canon) in unit_suffixes {
        if let Some(num_part) = lower.strip_suffix(suf) {
            let prev = num_part.as_bytes().last().copied();
            if prev.map_or(false, |b| b.is_ascii_digit() || b.is_ascii_whitespace()) {
                if let Some(v) = parse_scale_num(num_part) {
                    return Some((v, canon));
                }
            }
        }
    }
    None
}

fn pt_per_unit(unit: &str) -> f64 {
    match unit {
        "mm" => 72.0 / 25.4,
        "cm" => 720.0 / 25.4,
        "m" => 72000.0 / 25.4,
        "km" => 72_000_000.0 / 25.4,
        "in" => 72.0,
        "ft" | "ft-in" => 72.0 * 12.0,
        "yd" => 72.0 * 36.0,
        "mi" => 72.0 * 63360.0,
        "pt" => 1.0,
        _ => 72.0 / 25.4,
    }
}

fn mm_per_unit(unit: &str) -> Option<f64> {
    match unit {
        "mm" => Some(1.0),
        "cm" => Some(10.0),
        "m" => Some(1000.0),
        "km" => Some(1_000_000.0),
        _ => None,
    }
}

/// Parse a AEC PDF `<BaselineScale>` string (e.g. `"1 mm = 20 mm"`, `"1 cm = 1 m"`,
/// `"1/4\" = 1'-0\""`, `"1:100"`) into a foenixPDF `ToolScale` JSON object.
pub fn parse_baseline_scale(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Simple ratio form `1:20` or `2:1`
    if !trimmed.contains('=') {
        if let Some((lhs, rhs)) = trimmed.split_once(':') {
            let a = parse_scale_num(lhs)?;
            let b = parse_scale_num(rhs)?;
            let pt_mm = 72.0 / 25.4;
            let label = format!("{}:{}", trim_num(a), trim_num(b));
            return Some(json!({
                "label": label,
                "pdfDistance": a * pt_mm,
                "realDistance": b,
                "unit": "mm",
            }));
        }
        return None;
    }

    let (lhs, rhs) = trimmed.split_once('=')?;
    let (paper_val, paper_unit) = parse_scale_side(lhs)?;
    let (real_val, real_unit) = parse_scale_side(rhs)?;
    let pdf_distance = paper_val * pt_per_unit(paper_unit);
    if !(pdf_distance > 0.0 && pdf_distance.is_finite()) {
        return None;
    }
    let stored_unit = match real_unit {
        "pt" => "in",
        other => other,
    };
    let stored_real = if real_unit == "pt" { real_val / 72.0 } else { real_val };

    let label = if let (Some(pm), Some(rm)) = (mm_per_unit(paper_unit), mm_per_unit(real_unit)) {
        let ratio = (real_val * rm) / (paper_val * pm);
        if ratio >= 1.0 {
            if (ratio - ratio.round()).abs() < 1e-4 {
                format!("1:{}", ratio.round() as i64)
            } else {
                format!("1:{}", trim_num((ratio * 100.0).round() / 100.0))
            }
        } else {
            let inv = 1.0 / ratio;
            if (inv - inv.round()).abs() < 1e-4 {
                format!("{}:1", inv.round() as i64)
            } else {
                format!("{}:1", trim_num((inv * 100.0).round() / 100.0))
            }
        }
    } else {
        trimmed.to_string()
    };

    Some(json!({
        "label": label,
        "pdfDistance": pdf_distance,
        "realDistance": stored_real,
        "unit": stored_unit,
    }))
}

fn trim_num(v: f64) -> String {
    if (v - v.round()).abs() < 1e-6 {
        format!("{}", v.round() as i64)
    } else {
        let s = format!("{v:.4}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

/// Format a foenixPDF `ToolScale` JSON object as a AEC PDF `<BaselineScale>` string.
fn format_baseline_scale(scale: &Value) -> Option<String> {
    let pdf_dist = scale.get("pdfDistance").and_then(|v| v.as_f64())?;
    let real_dist = scale.get("realDistance").and_then(|v| v.as_f64())?;
    let unit = scale.get("unit").and_then(|v| v.as_str()).unwrap_or("mm");
    if !(pdf_dist > 0.0 && real_dist > 0.0) {
        return None;
    }
    match unit {
        "mm" | "cm" | "m" | "km" => {
            let paper_mm = pdf_dist / (72.0 / 25.4);
            let real_mm = real_dist * mm_per_unit(unit).unwrap_or(1.0);
            let per_mm = real_mm / paper_mm;
            Some(format!("1 mm = {} mm", trim_num(per_mm)))
        }
        "ft" | "ft-in" => {
            let paper_in = pdf_dist / 72.0;
            Some(format!("{} in = {} ft", trim_num(paper_in), trim_num(real_dist)))
        }
        "in" => {
            let paper_in = pdf_dist / 72.0;
            Some(format!("{} in = {} in", trim_num(paper_in), trim_num(real_dist)))
        }
        "yd" => {
            let paper_in = pdf_dist / 72.0;
            Some(format!("{} in = {} yd", trim_num(paper_in), trim_num(real_dist)))
        }
        "mi" => {
            let paper_in = pdf_dist / 72.0;
            Some(format!("{} in = {} mi", trim_num(paper_in), trim_num(real_dist)))
        }
        _ => None,
    }
}
/// Build an ISO 32000 COS annotation dictionary string for a ToolPreset so AEC PDF
/// external AEC (or any PDF COS reader) can read the `<Raw>` payload.
fn preset_to_cos_hex(tool: &Value) -> String {
    let kind = tool.get("type").and_then(|v| v.as_str()).unwrap_or("rectangle");
    let defs = tool.get("defaults").unwrap_or(&Value::Null);
    let color = defs.get("color").and_then(|v| v.as_str()).unwrap_or("#e5484d");
    let fill = defs.get("fillColor").and_then(|v| v.as_str()).unwrap_or("");
    let lw = defs.get("lineWidth").and_then(|v| v.as_f64()).unwrap_or(2.0);
    let opacity = defs.get("opacity").and_then(|v| v.as_f64()).unwrap_or(1.0);
    let subject = defs
        .get("subject")
        .and_then(|v| v.as_str())
        .or_else(|| tool.get("name").and_then(|v| v.as_str()))
        .unwrap_or(kind);
    let text = defs.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let font_size = defs.get("fontSize").and_then(|v| v.as_f64()).unwrap_or(12.0);
    let (r, g, b) = hex_rgb(color);
    let (subtype, extra) = match kind {
        "line" | "dimension" | "measure-length" => ("Line", "/L [0 0 72 0]"),
        "polyline" | "measure-polylength" => ("PolyLine", "/Vertices [0 0 36 36 72 0]"),
        "polygon" | "measure-area" | "measure-perimeter" | "measure-volume" => {
            ("Polygon", "/Vertices [0 0 72 0 72 48 0 48]")
        }
        "cloud" | "cloudplus" => ("Polygon", "/BE << /S /C /I 2 >> /Vertices [0 0 72 0 72 48 0 48]"),
        "ellipse" | "measure-radius" => ("Circle", ""),
        "textbox" => ("FreeText", ""),
        "callout" => ("FreeText", "/IT /FreeTextCallout /CL [0 0 24 24 36 24]"),
        "note" => ("Text", "/Name /Comment"),
        "highlight" => ("Highlight", ""),
        "underline" => ("Underline", ""),
        "strikeout" => ("StrikeOut", ""),
        "squiggly" => ("Squiggly", ""),
        "pen" | "highlighter" => ("Ink", "/InkList [[0 0 36 18 72 0]]"),
        "stamp" => ("Stamp", "/Name /Draft"),
        "redact" => ("Redact", ""),
        _ => ("Square", ""),
    };
    let ic = if !fill.is_empty() {
        let (fr, fg, fb) = hex_rgb(fill);
        format!(" /IC [{fr:.3} {fg:.3} {fb:.3}]")
    } else {
        String::new()
    };
    let esc_pdf = |s: &str| s.replace('\\', "\\\\").replace('(', "\\(").replace(')', "\\)");
    let cos = format!(
        "<< /Type /Annot /Subtype /{subtype} /Rect [0 0 72 48] /C [{r:.3} {g:.3} {b:.3}]{ic} \
         /CA {opacity:.3} /BS << /W {lw:.2} /S /S >> /Subj ({}) /Contents ({}) /DA (/Helv {font_size:.1} Tf {r:.3} {g:.3} {b:.3} rg) {extra} >>",
        esc_pdf(subject),
        esc_pdf(text)
    );
    cos.as_bytes().iter().map(|byte| format!("{byte:02X}")).collect()
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let clean: Vec<u8> = s.bytes().filter(|b| b.is_ascii_hexdigit()).collect();
    if clean.len() < 4 || clean.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(clean.len() / 2);
    for chunk in clean.chunks_exact(2) {
        let h = std::str::from_utf8(chunk).ok()?;
        out.push(u8::from_str_radix(h, 16).ok()?);
    }
    Some(out)
}

/// Slice the balanced top-level `<< ... >>` dictionary starting at the first `<<`
/// (ignoring `<<`/`>>` inside PDF literal strings `(...)`), so multi-object external AEC
/// `<Raw>` COS graphs (`1 0 obj << ... >> endobj 2 0 obj ...`) isolate the annotation dict cleanly.
fn slice_balanced_cos_dict(bytes: &[u8]) -> Option<&[u8]> {
    let start = bytes.windows(2).position(|w| w == b"<<")?;
    let mut i = start;
    let mut depth = 0i32;
    let mut paren_depth = 0i32;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if paren_depth > 0 {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'(' {
                paren_depth += 1;
            } else if b == b')' {
                paren_depth -= 1;
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            paren_depth = 1;
            i += 1;
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'<' && bytes[i + 1] == b'<' {
            depth += 1;
            i += 2;
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'>' && bytes[i + 1] == b'>' {
            depth -= 1;
            i += 2;
            if depth == 0 {
                return Some(&bytes[start..i]);
            }
            continue;
        }
        i += 1;
    }
    Some(&bytes[start..])
}

/// Attempt to parse a full `%PDF-` blob or a multi-object COS graph
/// (`1 0 obj << /Type /Annot /Subtype /Stamp /AP << /N 2 0 R >> >> endobj 2 0 obj ... endobj`)
/// so AEC PDF `.btx` stamps keep their embedded `/AP /N` Form XObject artwork.
fn parse_multi_object_cos(bytes: &[u8], idx: usize) -> Option<Markup> {
    let pbox = PageBox::size(612.0, 792.0);
    let extract_annot = |doc: &lopdf::Document| -> Option<Markup> {
        let mut ids: Vec<lopdf::ObjectId> = doc.objects.keys().copied().collect();
        ids.sort();
        for oid in ids {
            if let Ok(Object::Dictionary(d)) = doc.get_object(oid) {
                if let Ok(Object::Name(sub)) = d.get(b"Subtype") {
                    let s = String::from_utf8_lossy(sub);
                    if crate::import_annots::is_markup_subtype(&s) {
                        if let Some(m) = parse_cos_annot_dict(Some(doc), d, 0, 0, pbox, &format!("btx-{idx}")) {
                            return Some(m);
                        }
                    }
                }
            }
        }
        None
    };

    // Case 1: full embedded PDF stream inside `<Raw>`
    if let Some(pdf_pos) = bytes.windows(5).position(|w| w == b"%PDF-") {
        if let Ok(doc) = crate::pdf::load_pdf_mem(&bytes[pdf_pos..]) {
            if let Some(m) = extract_annot(&doc) {
                return Some(m);
            }
        }
    }

    // Case 2: multi-object COS snippet (`<n> <g> obj ... endobj ...`) without header/xref
    let mut obj_offsets: Vec<(u32, u16, usize)> = Vec::new();
    let mut i = 0usize;
    let is_ws = |b: u8| matches!(b, b' ' | b'\t' | b'\r' | b'\n');
    while i < bytes.len() {
        // Skip stream payloads so binary data cannot mimic `N 0 obj`
        if bytes[i..].starts_with(b"stream")
            && (i == 0 || is_ws(bytes[i - 1]) || bytes[i - 1] == b'>')
            && bytes.get(i + 6).is_some_and(|&b| b == b'\r' || b == b'\n')
        {
            if let Some(rel_end) = bytes[i + 6..].windows(9).position(|w| w == b"endstream") {
                i = i + 6 + rel_end + 9;
                continue;
            } else {
                break;
            }
        }
        let at_boundary = i == 0 || is_ws(bytes[i - 1]);
        if at_boundary && bytes[i].is_ascii_digit() {
            let start = i;
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                j += 1;
            }
            if j > start && j < bytes.len() && is_ws(bytes[j]) {
                let num_s = std::str::from_utf8(&bytes[start..j]).ok();
                while j < bytes.len() && is_ws(bytes[j]) {
                    j += 1;
                }
                let gstart = j;
                while j < bytes.len() && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                if j > gstart && j < bytes.len() && is_ws(bytes[j]) {
                    let gen_s = std::str::from_utf8(&bytes[gstart..j]).ok();
                    while j < bytes.len() && is_ws(bytes[j]) {
                        j += 1;
                    }
                    if bytes[j..].starts_with(b"obj")
                        && bytes.get(j + 3).map_or(true, |&b| is_ws(b) || b == b'<' || b == b'[' || b == b'/')
                    {
                        if let (Some(Ok(num)), Some(Ok(gen))) = (num_s.map(str::parse::<u32>), gen_s.map(str::parse::<u16>)) {
                            if num > 0 && num < 100_000 {
                                obj_offsets.push((num, gen, start));
                                i = j + 3;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if obj_offsets.len() >= 2 {
        let max_num = obj_offsets.iter().map(|(n, _, _)| *n).max().unwrap_or(0);
        let cat_id = max_num + 1;
        let pages_id = max_num + 2;
        let header = b"%PDF-1.5\n";
        let base_off = header.len();
        let mut fake = Vec::with_capacity(bytes.len() + 512);
        fake.extend_from_slice(header);
        fake.extend_from_slice(bytes);
        if !fake.ends_with(b"\n") {
            fake.push(b'\n');
        }
        let cat_off = fake.len();
        fake.extend_from_slice(format!("{cat_id} 0 obj\n<< /Type /Catalog /Pages {pages_id} 0 R >>\nendobj\n").as_bytes());
        let pages_off = fake.len();
        fake.extend_from_slice(format!("{pages_id} 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n").as_bytes());
        let mut table: std::collections::HashMap<u32, (usize, u16)> = std::collections::HashMap::new();
        for (n, g, off) in obj_offsets {
            table.insert(n, (base_off + off, g));
        }
        table.insert(cat_id, (cat_off, 0));
        table.insert(pages_id, (pages_off, 0));
        let size = pages_id + 1;
        let xref_off = fake.len();
        fake.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
        for n in 1..size {
            if let Some(&(off, gen)) = table.get(&n) {
                fake.extend_from_slice(format!("{off:010} {gen:05} n \n").as_bytes());
            } else {
                fake.extend_from_slice(b"0000000000 65535 f \n");
            }
        }
        fake.extend_from_slice(
            format!("trailer\n<< /Size {size} /Root {cat_id} 0 R >>\nstartxref\n{xref_off}\n%%EOF\n").as_bytes(),
        );
        if let Ok(doc) = crate::pdf::load_pdf_mem(&fake) {
            if let Some(m) = extract_annot(&doc) {
                return Some(m);
            }
        }
    }
    None
}

/// Split a AEC PDF `<Resources><Data>` byte slice into its COS header (dictionary or non-stream object)
/// and any trailing binary `stream...endstream` tail, so `/BBObjPtr_` rewriting never touches binary data.
fn split_resource_header(bytes: &[u8]) -> (&[u8], &[u8]) {
    if let Some(dict) = slice_balanced_cos_dict(bytes) {
        let end = (dict.as_ptr() as usize - bytes.as_ptr() as usize) + dict.len();
        return (&bytes[..end], &bytes[end..]);
    }
    (bytes, &[])
}

const BB_PTR_PREFIX: &[u8] = b"/BBObjPtr_";

/// Collect every `ID` referenced via `/BBObjPtr_<ID>` in a COS header (ignoring PDF literal strings).
fn collect_bb_ptrs(header: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0usize;
    let mut paren = 0i32;
    let mut esc = false;
    while i < header.len() {
        let b = header[i];
        if paren > 0 {
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == b'(' {
                paren += 1;
            } else if b == b')' {
                paren -= 1;
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            paren = 1;
            i += 1;
            continue;
        }
        if header[i..].starts_with(BB_PTR_PREFIX) {
            let start = i + BB_PTR_PREFIX.len();
            let mut end = start;
            while end < header.len() && (header[end].is_ascii_alphanumeric() || header[end] == b'_') {
                end += 1;
            }
            if end > start {
                if let Ok(id) = std::str::from_utf8(&header[start..end]) {
                    out.push(id.to_string());
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    out
}

/// Rewrite every `/BBObjPtr_<ID>` in a COS header into ` {obj_num} 0 R ` (or ` null ` when unresolved),
/// preserving literal string contents verbatim.
fn rewrite_bb_ptrs(header: &[u8], id_map: &HashMap<String, u32>) -> Vec<u8> {
    let mut out = Vec::with_capacity(header.len() + 64);
    let mut i = 0usize;
    let mut paren = 0i32;
    let mut esc = false;
    while i < header.len() {
        let b = header[i];
        if paren > 0 {
            out.push(b);
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == b'(' {
                paren += 1;
            } else if b == b')' {
                paren -= 1;
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            paren = 1;
            out.push(b);
            i += 1;
            continue;
        }
        if header[i..].starts_with(BB_PTR_PREFIX) {
            let start = i + BB_PTR_PREFIX.len();
            let mut end = start;
            while end < header.len() && (header[end].is_ascii_alphanumeric() || header[end] == b'_') {
                end += 1;
            }
            if end > start {
                if let Ok(id) = std::str::from_utf8(&header[start..end]) {
                    if let Some(&obj_num) = id_map.get(id) {
                        out.extend_from_slice(format!(" {obj_num} 0 R ").as_bytes());
                    } else {
                        out.extend_from_slice(b" null ");
                    }
                    i = end;
                    continue;
                }
            }
        }
        out.push(b);
        i += 1;
    }
    out
}

/// Extract a AEC PDF `/TempGroupNesting [(GroupName) ...]` name from a raw COS dictionary, if present.
fn extract_temp_group_name(bytes: &[u8]) -> Option<String> {
    let needle = b"/TempGroupNesting";
    let pos = bytes.windows(needle.len()).position(|w| w == needle)?;
    let mut i = pos + needle.len();
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if bytes.get(i) != Some(&b'[') {
        return None;
    }
    i += 1;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if bytes.get(i) != Some(&b'(') {
        return None;
    }
    i += 1;
    let mut raw = Vec::new();
    let mut depth = 1i32;
    let mut esc = false;
    while i < bytes.len() {
        let b = bytes[i];
        if esc {
            raw.push(b);
            esc = false;
        } else if b == b'\\' {
            esc = true;
        } else if b == b'(' {
            depth += 1;
            raw.push(b);
        } else if b == b')' {
            depth -= 1;
            if depth == 0 {
                break;
            }
            raw.push(b);
        } else {
            raw.push(b);
        }
        i += 1;
    }
    let name = crate::import_annots::decode_pdf_string(&raw).trim().to_string();
    (!name.is_empty()).then_some(name)
}

/// Decode `<Raw>` into candidate COS byte buffers (plain ASCII, hex, hex+zlib, base64, base64+zlib).
fn decode_raw_candidates(raw: &str) -> Vec<Vec<u8>> {
    let trimmed = raw.trim();
    if trimmed.starts_with("<<") || trimmed.contains("<<") {
        vec![trimmed.as_bytes().to_vec()]
    } else if let Some(decoded) = hex_decode(trimmed) {
        let mut cands = Vec::new();
        // Try zlib inflate first (native external AEC `.btx` `<Raw>` is hex-encoded zlib)
        let mut z = ZlibDecoder::new(decoded.as_slice());
        let mut inflated = Vec::new();
        if z.read_to_end(&mut inflated).is_ok() && !inflated.is_empty() {
            cands.push(inflated);
        }
        if decoded.starts_with(b"<<")
            || decoded.starts_with(b"%PDF-")
            || decoded.windows(2).any(|w| w == b"<<")
        {
            cands.push(decoded);
        }
        cands
    } else if let Ok(b64) = base64::engine::general_purpose::STANDARD.decode(trimmed) {
        let mut cands = Vec::new();
        let mut z = ZlibDecoder::new(b64.as_slice());
        let mut inflated = Vec::new();
        if z.read_to_end(&mut inflated).is_ok() && !inflated.is_empty() {
            cands.push(inflated);
        }
        cands.push(b64);
        cands
    } else {
        Vec::new()
    }
}

/// Parse a AEC PDF `<Raw>` COS annotation dictionary together with its `<Resources>` pool
/// (resolving `/BBObjPtr_<ID>` references transitively into indirect PDF objects so stamps,
/// images, SMasks, fonts, and Form XObjects come through intact) into a [`Markup`].
fn parse_raw_cos_with_resources(
    raw: &str,
    res_pool: &HashMap<String, Vec<u8>>,
    idx: usize,
    pbox: PageBox,
) -> (Option<Markup>, Option<String>) {
    let candidates = decode_raw_candidates(raw);
    let mut group_name: Option<String> = None;

    for bytes in candidates {
        if group_name.is_none() {
            group_name = extract_temp_group_name(&bytes);
        }
        // First try full PDF / multi-object COS graph (`%PDF-` or `1 0 obj ... 2 0 obj ...`)
        if let Some(m) = parse_multi_object_cos(&bytes, idx) {
            return (Some(m), group_name);
        }
        let Some(dict_slice) = slice_balanced_cos_dict(&bytes) else { continue };

        // Collect transitive `/BBObjPtr_<ID>` closure from `<Resources>`
        let mut id_map: HashMap<String, u32> = HashMap::new();
        let mut ordered_res: Vec<(u32, String)> = Vec::new();
        let mut queue: VecDeque<String> = collect_bb_ptrs(dict_slice).into_iter().collect();
        let mut next_num = 2u32;
        while let Some(rid) = queue.pop_front() {
            if id_map.contains_key(&rid) {
                continue;
            }
            if let Some(rdata) = res_pool.get(&rid) {
                id_map.insert(rid.clone(), next_num);
                ordered_res.push((next_num, rid.clone()));
                next_num += 1;
                let (hdr, _) = split_resource_header(rdata);
                for dep in collect_bb_ptrs(hdr) {
                    if !id_map.contains_key(&dep) {
                        queue.push_back(dep);
                    }
                }
            }
        }

        let has_bb_ptrs = !id_map.is_empty() || dict_slice.windows(BB_PTR_PREFIX.len()).any(|w| w == BB_PTR_PREFIX);
        let root_dict = if has_bb_ptrs {
            rewrite_bb_ptrs(dict_slice, &id_map)
        } else {
            dict_slice.to_vec()
        };

        let cat_id = next_num;
        let pages_id = next_num + 1;
        let size = pages_id + 1;

        let mut fake_pdf = Vec::with_capacity(root_dict.len() + ordered_res.len() * 512 + 512);
        fake_pdf.extend_from_slice(b"%PDF-1.5\n%\xE2\xE3\xCF\xD3\n");
        let mut offsets: Vec<(u32, usize)> = Vec::with_capacity(size as usize);

        offsets.push((1, fake_pdf.len()));
        fake_pdf.extend_from_slice(b"1 0 obj\n");
        fake_pdf.extend_from_slice(&root_dict);
        fake_pdf.extend_from_slice(b"\nendobj\n");

        for (obj_num, rid) in &ordered_res {
            if let Some(rdata) = res_pool.get(rid) {
                offsets.push((*obj_num, fake_pdf.len()));
                fake_pdf.extend_from_slice(format!("{obj_num} 0 obj\n").as_bytes());
                let (hdr, tail) = split_resource_header(rdata);
                let rewritten_hdr = rewrite_bb_ptrs(hdr, &id_map);
                fake_pdf.extend_from_slice(&rewritten_hdr);
                fake_pdf.extend_from_slice(tail);
                if !fake_pdf.ends_with(b"\n") {
                    fake_pdf.push(b'\n');
                }
                fake_pdf.extend_from_slice(b"endobj\n");
            }
        }

        offsets.push((cat_id, fake_pdf.len()));
        fake_pdf.extend_from_slice(format!("{cat_id} 0 obj\n<< /Type /Catalog /Pages {pages_id} 0 R >>\nendobj\n").as_bytes());
        offsets.push((pages_id, fake_pdf.len()));
        fake_pdf.extend_from_slice(format!("{pages_id} 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n").as_bytes());

        let xref_off = fake_pdf.len();
        let off_map: HashMap<u32, usize> = offsets.into_iter().collect();
        fake_pdf.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
        for n in 1..size {
            if let Some(&off) = off_map.get(&n) {
                fake_pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
            } else {
                fake_pdf.extend_from_slice(b"0000000000 65535 f \n");
            }
        }
        fake_pdf.extend_from_slice(
            format!("trailer\n<< /Size {size} /Root {cat_id} 0 R >>\nstartxref\n{xref_off}\n%%EOF\n").as_bytes(),
        );

        if let Ok(doc) = crate::pdf::load_pdf_mem(&fake_pdf) {
            if let Ok(Object::Dictionary(d)) = doc.get_object((1, 0)) {
                if let Some(m) = parse_cos_annot_dict(Some(&doc), d, 0, 0, pbox, &format!("btx-{idx}")) {
                    return (Some(m), group_name);
                }
            }
        }
        // Lightweight fallback dictionary parser for key fields if lopdf rejected partial COS
        if let Some(dict) = parse_minimal_cos_dict(dict_slice) {
            if let Some(m) = parse_cos_annot_dict(None, &dict, 0, 0, pbox, &format!("btx-{idx}")) {
                return (Some(m), group_name);
            }
        }
    }
    (None, group_name)
}

fn parse_minimal_cos_dict(bytes: &[u8]) -> Option<Dictionary> {
    let text = String::from_utf8_lossy(bytes);
    let mut d = Dictionary::new();
    let find_name = |key: &str| -> Option<String> {
        let needle = format!("/{key}");
        let idx = text.find(&needle)?;
        let rest = text[idx + needle.len()..].trim_start();
        let rest = rest.strip_prefix('/')?;
        let end = rest.find(|c: char| c.is_whitespace() || "/<>[]()".contains(c)).unwrap_or(rest.len());
        Some(rest[..end].to_string())
    };
    let find_nums = |key: &str| -> Option<Vec<Object>> {
        let needle = format!("/{key}");
        let idx = text.find(&needle)?;
        let rest = text[idx + needle.len()..].trim_start();
        let rest = rest.strip_prefix('[')?;
        let end = rest.find(']')?;
        let nums: Vec<Object> = rest[..end]
            .split_whitespace()
            .filter_map(|t| t.parse::<f32>().ok().map(Object::Real))
            .collect();
        (!nums.is_empty()).then_some(nums)
    };
    let find_str = |key: &str| -> Option<String> {
        let needle = format!("/{key}");
        let idx = text.find(&needle)?;
        let rest = text[idx + needle.len()..].trim_start();
        let rest = rest.strip_prefix('(')?;
        let mut out = String::new();
        let mut depth = 1i32;
        let mut esc = false;
        for ch in rest.chars() {
            if esc {
                out.push(ch);
                esc = false;
            } else if ch == '\\' {
                esc = true;
            } else if ch == '(' {
                depth += 1;
                out.push(ch);
            } else if ch == ')' {
                depth -= 1;
                if depth == 0 {
                    break;
                }
                out.push(ch);
            } else {
                out.push(ch);
            }
        }
        Some(out)
    };
    let st = find_name("Subtype")?;
    d.set("Subtype", Object::Name(st.into_bytes()));
    if let Some(it) = find_name("IT") {
        d.set("IT", Object::Name(it.into_bytes()));
    }
    if let Some(c) = find_nums("C") {
        d.set("C", Object::Array(c));
    }
    if let Some(ic) = find_nums("IC") {
        d.set("IC", Object::Array(ic));
    }
    if let Some(v) = find_nums("Vertices") {
        d.set("Vertices", Object::Array(v));
    }
    if let Some(l) = find_nums("L") {
        d.set("L", Object::Array(l));
    }
    if let Some(subj) = find_str("Subj") {
        d.set("Subj", Object::String(subj.into_bytes(), lopdf::StringFormat::Literal));
    }
    if let Some(cnt) = find_str("Contents") {
        d.set("Contents", Object::String(cnt.into_bytes(), lopdf::StringFormat::Literal));
    }
    d.set("Rect", find_nums("Rect").unwrap_or_else(|| vec![0.into(), 0.into(), 72.into(), 48.into()]));
    Some(d)
}

fn normalize_color(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(h) = s.strip_prefix('#') {
        if h.len() == 8 {
            // ARGB (#AARRGGBB, common in .NET / AEC PDF XML) -> #RRGGBB
            return Some(format!("#{}", &h[2..8]).to_ascii_lowercase());
        }
        if h.len() == 6 || h.len() == 3 {
            return Some(s.to_ascii_lowercase());
        }
    }
    // Space-separated RGB floats "1 0 0" or ints "255 0 0"
    let nums: Vec<f64> = s
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter_map(|p| p.parse::<f64>().ok())
        .collect();
    if nums.len() == 3 {
        let scale = if nums.iter().any(|&v| v > 1.0) { 1.0 } else { 255.0 };
        let r = (nums[0] * scale).clamp(0.0, 255.0).round() as u8;
        let g = (nums[1] * scale).clamp(0.0, 255.0).round() as u8;
        let b = (nums[2] * scale).clamp(0.0, 255.0).round() as u8;
        return Some(format!("#{r:02x}{g:02x}{b:02x}"));
    }
    None
}

fn map_btx_type(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "line" => "line",
        "polyline" => "polyline",
        "polygon" => "polygon",
        "square" | "rectangle" | "rect" => "rectangle",
        "circle" | "ellipse" | "oval" => "ellipse",
        "cloud" | "polygoncloud" => "cloud",
        "cloud+" | "cloudplus" => "cloudplus",
        "arc" => "arc",
        "dimension" | "linedimension" => "dimension",
        "leader" => "leader",
        "freetext" | "textbox" | "typewriter" => "textbox",
        "callout" | "freetextcallout" => "callout",
        "text" | "note" | "stickynote" => "note",
        "highlight" => "highlight",
        "underline" => "underline",
        "strikeout" | "strikethrough" => "strikeout",
        "squiggly" => "squiggly",
        "ink" | "pen" | "freehand" => "pen",
        "highlighter" => "highlighter",
        "stamp" => "stamp",
        "image" => "image",
        "length" | "measure-length" => "measure-length",
        "polylength" | "measure-polylength" => "measure-polylength",
        "area" | "measure-area" => "measure-area",
        "perimeter" | "measure-perimeter" => "measure-perimeter",
        "volume" | "measure-volume" => "measure-volume",
        "count" | "measure-count" => "measure-count",
        "angle" | "measure-angle" => "measure-angle",
        "radius" | "diameter" | "measure-radius" => "measure-radius",
        "redact" | "redaction" => "redact",
        "hyperlink" | "link" => "hyperlink",
        _ => "rectangle",
    }
}

fn is_random_btx_id(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| b.is_ascii_uppercase())
}

fn is_generic_btx_name(s: &str) -> bool {
    matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "" | "group"
            | "polygon"
            | "polyline"
            | "rectangle"
            | "square"
            | "ellipse"
            | "circle"
            | "line"
            | "arc"
            | "text box"
            | "textbox"
            | "freetext"
            | "callout"
            | "snapshot"
            | "stamp"
            | "image"
            | "dimension"
            | "rectangle sketch to scale"
            | "polygon sketch to scale"
            | "polyline sketch to scale"
            | "ellipse sketch to scale"
    )
}

/// Convert a [`Markup`]'s visual styling into a foenixPDF `Appearance` JSON object (`src/types.ts`).
fn markup_to_appearance_json(m: &Markup) -> Value {
    let mut a = json!({
        "color": m.color,
        "fillColor": m.fill_color.clone().unwrap_or_default(),
        "opacity": m.opacity,
        "fillOpacity": m.fill_opacity.unwrap_or(1.0),
        "lineWidth": m.line_width,
        "lineStyle": m.line_style,
        "fontSize": m.font_size,
        "fontFamily": m.font_family,
        "bold": m.bold,
        "italic": m.italic,
        "arrowStart": m.arrow_start,
        "arrowEnd": m.arrow_end,
    });
    if let Some(ref h) = m.hatch {
        if let Ok(hv) = serde_json::to_value(h) {
            a["hatch"] = hv;
        }
    }
    if let Some(ref ls) = m.line_start {
        a["lineStart"] = json!(ls);
    }
    if let Some(ref le) = m.line_end {
        a["lineEnd"] = json!(le);
    }
    if let Some(ref ef) = m.ending_fill {
        a["endingFill"] = json!(ef);
    }
    if let Some(cb) = m.callout_boxed {
        a["calloutBoxed"] = json!(cb);
    }
    if let Some(tm) = m.text_margin {
        a["textMargin"] = json!(tm);
    }
    if let Some(ref bs) = m.box_shape {
        a["boxShape"] = json!(bs);
    }
    if let Some(lw) = m.leader_width {
        a["leaderWidth"] = json!(lw);
    }
    if let Some(ref ta) = m.text_align {
        a["textAlign"] = json!(ta);
    }
    if let Some(u) = m.underline {
        a["underline"] = json!(u);
    }
    if let Some(st) = m.strikethrough {
        a["strikethrough"] = json!(st);
    }
    if let Some(ref tc) = m.text_color {
        a["textColor"] = json!(tc);
    }
    if let Some(ref ls) = m.list_style {
        a["listStyle"] = json!(ls);
    }
    a
}

/// Convert one parsed [`Markup`] (already shifted into shared view space) into a `ToolShape` JSON object,
/// normalized against the tool's shared `(min_x, min_y)` origin.
fn markup_to_shape_json(m: &Markup, min_x: f64, min_y: f64, group_key: Option<&str>) -> Value {
    let norm_pts: Vec<Value> = m
        .points
        .iter()
        .map(|p| json!({ "x": p.x - min_x, "y": p.y - min_y }))
        .collect();
    let mut shape_obj = json!({
        "type": m.kind,
        "points": norm_pts,
        "appearance": markup_to_appearance_json(m),
    });
    if let Some(ref leaders) = m.leaders {
        let norm_leaders: Vec<Vec<Value>> = leaders
            .iter()
            .map(|leg| leg.iter().map(|p| json!({ "x": p.x - min_x, "y": p.y - min_y })).collect())
            .collect();
        shape_obj["leaders"] = json!(norm_leaders);
    }
    if let Some(w) = m.width {
        shape_obj["width"] = json!(w);
    }
    if let Some(h) = m.height {
        shape_obj["height"] = json!(h);
    }
    if m.rotation.abs() > 1e-4 {
        shape_obj["rotation"] = json!(m.rotation);
    }
    if let Some(ref text) = m.text {
        shape_obj["text"] = json!(text);
    }
    if let Some(ref img) = m.image_data {
        shape_obj["imageData"] = json!(img);
    }
    if let Some(ref sn) = m.stamp_name {
        shape_obj["stampName"] = json!(sn);
    }
    if let Some(ref bm) = m.blend_mode {
        shape_obj["blendMode"] = json!(bm);
    }
    if let Some(ref ni) = m.note_icon {
        shape_obj["noteIcon"] = json!(ni);
    }
    if !m.align.is_empty() && m.align != "left" {
        shape_obj["align"] = json!(m.align);
    }
    if let Some(d) = m.depth {
        shape_obj["depth"] = json!(d);
    }
    if !m.custom.is_empty() {
        shape_obj["custom"] = json!(m.custom);
    }
    if !m.subject.is_empty() {
        shape_obj["subject"] = json!(m.subject);
    }
    if !m.layer.is_empty() {
        shape_obj["layer"] = json!(m.layer);
    }
    if let Some(gk) = group_key {
        shape_obj["groupKey"] = json!(gk);
    }
    shape_obj
}

/// Convert a AEC PDF XML `.btx` string into a foenixPDF `ToolSet` JSON object.
pub fn parse_btx_xml(xml: &str, fallback_name: &str) -> Result<Value, String> {
    if !xml.contains('<') {
        return Err("not XML".into());
    }
    // Read toolset-level metadata from outside `<ToolChestItem>` / `<Tool>` / `<Item>` blocks so
    // child `<Name>` tags never shadow `<Title>` AND footer `<DoScale>` / `<BaselineScale>` tags are found.
    let top_level_xml = strip_xml_blocks(xml, &["ToolChestItem", "Tool", "Item"]);
    let set_name = xml_tag(&top_level_xml, "Title")
        .or_else(|| xml_tag(&top_level_xml, "Name"))
        .map(|s| decode_btx_string(&s).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_name.to_string());
    let set_slug = slugify_btx_id(&set_name);

    // Parse Tool Set Scale (`<FoenixScale>` lossless round-trip, or AEC PDF `<DoScale>` + `<BaselineScale>`).
    let mut set_scale: Option<Value> = None;
    let mut set_scale_enabled: Option<bool> = None;
    if let Some(fs) = xml_tag(&top_level_xml, "FoenixScale") {
        if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(fs.trim()) {
            if let Ok(v) = serde_json::from_slice::<Value>(&decoded) {
                if let Some(sc) = v.get("scale").filter(|s| s.is_object()) {
                    set_scale = Some(sc.clone());
                    set_scale_enabled = v.get("scaleEnabled").and_then(|b| b.as_bool()).or(Some(true));
                }
            }
        }
    }
    if set_scale.is_none() {
        if let Some(bs_raw) = xml_tag(&top_level_xml, "BaselineScale") {
            let bs_str = decode_btx_string(&bs_raw);
            if let Some(parsed_scale) = parse_baseline_scale(&bs_str) {
                set_scale = Some(parsed_scale);
                let do_scale = xml_tag(&top_level_xml, "DoScale")
                    .map(|s| !s.trim().eq_ignore_ascii_case("false") && s.trim() != "0")
                    .unwrap_or(true);
                set_scale_enabled = Some(do_scale);
            }
        }
    }

    let mut item_blocks = xml_blocks(xml, "ToolChestItem");
    if item_blocks.is_empty() {
        item_blocks = xml_blocks(xml, "Tool");
    }
    if item_blocks.is_empty() {
        item_blocks = xml_blocks(xml, "Item");
    }

    let ref_pbox = PageBox::size(1000.0, 1000.0);
    let mut tools: Vec<Value> = Vec::new();
    for (idx, block) in item_blocks.iter().enumerate() {
        // Lossless foenixPDF preset embedded inside native BTX XML
        if let Some(fp) = xml_tag(block, "FoenixPreset") {
            if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(fp.trim()) {
                if let Ok(preset) = serde_json::from_slice::<Value>(&decoded) {
                    tools.push(preset);
                    continue;
                }
            }
        }

        // Collect all `<Resources><ID>...</ID><Data>...</Data></Resources>` for this item
        let mut res_pool: HashMap<String, Vec<u8>> = HashMap::new();
        for res_block in xml_blocks(block, "Resources") {
            if let (Some(id_raw), Some(data_raw)) = (xml_tag(res_block, "ID"), xml_tag(res_block, "Data")) {
                let id = decode_btx_string(&id_raw).trim().to_string();
                if !id.is_empty() {
                    res_pool.insert(id, decode_btx_bytes(&data_raw));
                }
            }
        }

        // Strip `<Child>` and `<Resources>` blocks so parent tag reads never leak from children
        let parent_xml = strip_xml_blocks(block, &["Child", "Resources"]);
        let parent_x = xml_tag(&parent_xml, "X").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
        let parent_y = xml_tag(&parent_xml, "Y").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);

        let (parent_cos, mut group_name) = match xml_tag(&parent_xml, "Raw") {
            Some(raw) => parse_raw_cos_with_resources(&raw, &res_pool, idx, ref_pbox),
            None => (None, None),
        };

        // Parse any `<Child>` markups belonging to a grouped AEC PDF tool, ordered by `<Index>`
        let mut child_entries: Vec<(i64, usize, &str)> = xml_blocks(block, "Child")
            .into_iter()
            .enumerate()
            .map(|(ci, cb)| {
                let ord = xml_tag(cb, "Index")
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(ci as i64);
                (ord, ci, cb)
            })
            .collect();
        child_entries.sort_by_key(|&(ord, ci, _)| (ord, ci));

        // Assemble all positioned markups in shared group view space:
        // In AEC PDF BTX, `(X, Y)` is the group origin in each element's local PDF (y-up) space,
        // so shifting to shared PDF space is `(-X, -Y)` -> in view (y-down) space `(-X, +Y)`.
        let shift_markup = |mut m: Markup, ox: f64, oy: f64| -> Markup {
            for p in &mut m.points {
                p.x -= ox;
                p.y += oy;
            }
            if let Some(ref mut leaders) = m.leaders {
                for leg in leaders {
                    for p in leg {
                        p.x -= ox;
                        p.y += oy;
                    }
                }
            }
            m
        };

        let mut all_markups: Vec<Markup> = Vec::new();
        if let Some(pm) = parent_cos.clone() {
            all_markups.push(shift_markup(pm, parent_x, parent_y));
        }
        for (_, ci, cb) in child_entries {
            let cx = xml_tag(cb, "X").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
            let cy = xml_tag(cb, "Y").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
            if let Some(craw) = xml_tag(cb, "Raw") {
                let (cm, cgname) = parse_raw_cos_with_resources(&craw, &res_pool, idx * 1000 + ci + 1, ref_pbox);
                if group_name.as_deref().map_or(true, is_generic_btx_name) {
                    if let Some(gn) = cgname {
                        if !is_generic_btx_name(&gn) || group_name.is_none() {
                            group_name = Some(gn);
                        }
                    }
                }
                if let Some(m) = cm {
                    all_markups.push(shift_markup(m, cx, cy));
                }
            }
        }

        let cos_markup = parent_cos.as_ref().or_else(|| all_markups.first());
        let xml_type = xml_tag(&parent_xml, "Type")
            .or_else(|| xml_tag(&parent_xml, "ToolType"))
            .map(|s| decode_btx_string(&s));
        // Legacy `.NET` `<Type>` annotation class values in external BTX files
        // are coarse classes; prefer the exact COS-parsed kind whenever `<Raw>` succeeded.
        let xml_type_is_bb_class = xml_type.as_deref().map_or(false, |t| t.starts_with("Bluebeam."));
        let kind = if xml_type_is_bb_class || xml_type.is_none() {
            cos_markup
                .map(|m| map_btx_type(&m.kind))
                .or_else(|| xml_type.as_deref().map(map_btx_type))
                .unwrap_or("rectangle")
        } else {
            xml_type
                .as_deref()
                .map(map_btx_type)
                .or_else(|| cos_markup.map(|m| map_btx_type(&m.kind)))
                .unwrap_or("rectangle")
        };

        let subject = xml_tag(&parent_xml, "Subject")
            .map(|s| decode_btx_string(&s))
            .filter(|s| !s.is_empty())
            .or_else(|| cos_markup.map(|m| m.subject.clone()).filter(|s| !s.is_empty()))
            .unwrap_or_else(|| kind.to_string());
        let xml_name_clean = xml_tag(&parent_xml, "Name")
            .or_else(|| xml_tag(&parent_xml, "Label"))
            .map(|s| decode_btx_string(&s).trim().to_string())
            .filter(|s| !s.is_empty() && !is_random_btx_id(s));
        let cos_label = cos_markup.map(|m| m.label.trim().to_string()).filter(|s| !s.is_empty());
        let text = xml_tag(&parent_xml, "Comment")
            .or_else(|| xml_tag(&parent_xml, "Text"))
            .map(|s| decode_btx_string(&s))
            .or_else(|| cos_markup.and_then(|m| m.text.clone()));

        let text_snippet = if matches!(kind, "textbox" | "callout" | "note" | "stamp") {
            text.as_deref()
                .and_then(|t| t.lines().map(str::trim).find(|l| !l.is_empty()))
                .map(|l| {
                    let chars: Vec<char> = l.chars().collect();
                    if chars.len() > 40 {
                        format!("{}…", chars[..39].iter().collect::<String>())
                    } else {
                        l.to_string()
                    }
                })
        } else {
            None
        };

        // Pick the most descriptive human-readable name:
        // 1) non-generic group name (`/TempGroupNesting`), 2) non-generic `/Label`,
        // 3) non-generic `<Subject>`/`/Subj`, 4) human `<Name>` (ignoring 16-char external AEC IDs),
        // 5) text snippet for text/stamp tools, 6) fallback to subject / group / kind.
        let name = group_name
            .as_deref()
            .filter(|s| !is_generic_btx_name(s))
            .map(str::to_string)
            .or_else(|| cos_label.as_deref().filter(|s| !is_generic_btx_name(s)).map(str::to_string))
            .or_else(|| (!is_generic_btx_name(&subject)).then(|| subject.clone()))
            .or_else(|| xml_name_clean.clone())
            .or(text_snippet)
            .or_else(|| (!subject.is_empty()).then(|| subject.clone()))
            .or_else(|| group_name.clone())
            .unwrap_or_else(|| kind.to_string());

        let color = xml_tag(&parent_xml, "Color")
            .and_then(|c| normalize_color(&c))
            .or_else(|| cos_markup.map(|m| m.color.clone()))
            .unwrap_or_else(|| "#e5484d".into());
        let fill_color = xml_tag(&parent_xml, "FillColor")
            .and_then(|c| normalize_color(&c))
            .or_else(|| cos_markup.and_then(|m| m.fill_color.clone()))
            .unwrap_or_default();
        let line_width = xml_tag(&parent_xml, "LineWidth")
            .and_then(|s| s.parse::<f64>().ok())
            .or_else(|| cos_markup.map(|m| m.line_width))
            .unwrap_or(2.0);
        let opacity = xml_tag(&parent_xml, "Opacity")
            .and_then(|s| s.parse::<f64>().ok())
            .map(|v| if v > 1.0 { v / 100.0 } else { v })
            .or_else(|| cos_markup.map(|m| m.opacity))
            .unwrap_or(1.0)
            .clamp(0.05, 1.0);
        let fill_opacity = xml_tag(&parent_xml, "FillOpacity")
            .and_then(|s| s.parse::<f64>().ok())
            .map(|v| if v > 1.0 { v / 100.0 } else { v })
            .or_else(|| cos_markup.and_then(|m| m.fill_opacity))
            .unwrap_or(1.0)
            .clamp(0.0, 1.0);
        let font_size = xml_tag(&parent_xml, "FontSize")
            .and_then(|s| s.parse::<f64>().ok())
            .or_else(|| cos_markup.map(|m| m.font_size))
            .unwrap_or(12.0);
        let font_family = xml_tag(&parent_xml, "Font")
            .or_else(|| cos_markup.map(|m| m.font_family.clone()))
            .unwrap_or_else(|| "Helvetica".into());
        let line_style = xml_tag(&parent_xml, "LineStyle")
            .or_else(|| cos_markup.map(|m| m.line_style.clone()))
            .unwrap_or_else(|| "solid".into());
        let layer = xml_tag(&parent_xml, "Layer")
            .or_else(|| cos_markup.map(|m| m.layer.clone()))
            .unwrap_or_default();

        // Real AEC PDF XML encodes Drawing Mode as `<Mode>drawing</Mode>` or `<Mode>0</Mode>`.
        // Any stamp carrying extracted `/AP /N` artwork or multi-child group always behaves as drawing mode.
        let has_stamp_artwork = all_markups.iter().any(|m| m.image_data.is_some());
        let mode = if has_stamp_artwork || all_markups.len() > 1 {
            "drawing"
        } else {
            match xml_tag(&parent_xml, "Mode")
                .as_deref()
                .map(|s| s.trim().to_ascii_lowercase())
                .as_deref()
            {
                Some("drawing") | Some("0") | Some("symbol") => "drawing",
                _ => "properties",
            }
        };

        let mut defaults = json!({
            "color": color,
            "fillColor": fill_color,
            "opacity": opacity,
            "fillOpacity": fill_opacity,
            "lineWidth": line_width,
            "lineStyle": line_style,
            "fontSize": font_size,
            "fontFamily": font_family,
            "bold": cos_markup.map(|m| m.bold).unwrap_or(false),
            "italic": cos_markup.map(|m| m.italic).unwrap_or(false),
            "arrowStart": cos_markup.map(|m| m.arrow_start).unwrap_or(false),
            "arrowEnd": cos_markup.map(|m| m.arrow_end).unwrap_or(false),
            "lineStart": cos_markup.and_then(|m| m.line_start.clone()),
            "lineEnd": cos_markup.and_then(|m| m.line_end.clone()),
            "subject": subject,
            "layer": layer,
            "text": text,
        });
        if let Some(m) = cos_markup {
            if let Some(ref h) = m.hatch {
                if let Ok(hv) = serde_json::to_value(h) {
                    defaults["hatch"] = hv;
                }
            }
            if let Some(ref ef) = m.ending_fill {
                defaults["endingFill"] = json!(ef);
            }
            if let Some(cb) = m.callout_boxed {
                defaults["calloutBoxed"] = json!(cb);
            }
            if let Some(tm) = m.text_margin {
                defaults["textMargin"] = json!(tm);
            }
            if let Some(ref bs) = m.box_shape {
                defaults["boxShape"] = json!(bs);
            }
            if let Some(lw) = m.leader_width {
                defaults["leaderWidth"] = json!(lw);
            }
            if let Some(ref ta) = m.text_align {
                defaults["textAlign"] = json!(ta);
            }
            if let Some(u) = m.underline {
                defaults["underline"] = json!(u);
            }
            if let Some(st) = m.strikethrough {
                defaults["strikethrough"] = json!(st);
            }
            if let Some(ref tc) = m.text_color {
                defaults["textColor"] = json!(tc);
            }
            if let Some(ref ls) = m.list_style {
                defaults["listStyle"] = json!(ls);
            }
        }

        let mut preset = json!({
            "id": format!("btx-{set_slug}-t{idx}"),
            "name": name,
            "type": kind,
            "mode": mode,
            "version": 2,
            "defaults": defaults,
        });

        // Attach normalized shapes (parent + all children) whenever COS geometry came through.
        // Keeping shapes even in properties mode lets the user switch the tool to drawing mode later.
        let valid_markups: Vec<&Markup> = all_markups.iter().filter(|m| !m.points.is_empty()).collect();
        if !valid_markups.is_empty() {
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            for m in &valid_markups {
                for p in &m.points {
                    min_x = min_x.min(p.x);
                    min_y = min_y.min(p.y);
                }
                if let Some(ref leaders) = m.leaders {
                    for leg in leaders {
                        for p in leg {
                            min_x = min_x.min(p.x);
                            min_y = min_y.min(p.y);
                        }
                    }
                }
            }
            if !min_x.is_finite() {
                min_x = 0.0;
            }
            if !min_y.is_finite() {
                min_y = 0.0;
            }
            let gk = (valid_markups.len() > 1).then(|| format!("btx-{set_slug}-g{idx}"));
            let shapes: Vec<Value> = valid_markups
                .iter()
                .map(|m| markup_to_shape_json(m, min_x, min_y, gk.as_deref()))
                .collect();
            preset["shapes"] = json!(shapes);
        }
        tools.push(preset);
    }

    let mut set_obj = json!({
        "id": format!("btx-{set_slug}"),
        "name": set_name,
        "tools": tools,
    });
    if let Some(sc) = set_scale {
        set_obj["scale"] = sc;
        set_obj["scaleEnabled"] = json!(set_scale_enabled.unwrap_or(true));
    }
    Ok(set_obj)
}

/// Serialize a foenixPDF `ToolSet` JSON into native AEC PDF XML `.btx` format.
pub fn serialize_btx_xml(set: &Value) -> String {
    let name = set.get("name").and_then(|v| v.as_str()).unwrap_or("Tool Set");
    let tools = set.get("tools").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut xml = String::from("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n");
    xml.push_str("<RevuToolSet Version=\"1\" Generator=\"foenixPDF\">\n");
    xml.push_str(&format!("  <Name>{}</Name>\n", xml_escape(name)));
    if let Some(scale) = set.get("scale").filter(|s| s.is_object()) {
        let enabled = set.get("scaleEnabled").and_then(|v| v.as_bool()).unwrap_or(true);
        xml.push_str(&format!("  <DoScale>{enabled}</DoScale>\n"));
        if let Some(bs) = format_baseline_scale(scale) {
            xml.push_str(&format!("  <BaselineScale>{}</BaselineScale>\n", xml_escape(&bs)));
        }
        let scale_payload = json!({ "scale": scale, "scaleEnabled": enabled });
        let scale_b64 = base64::engine::general_purpose::STANDARD
            .encode(serde_json::to_vec(&scale_payload).unwrap_or_default());
        xml.push_str(&format!("  <FoenixScale>{scale_b64}</FoenixScale>\n"));
    }
    for tool in &tools {
        let tname = tool.get("name").and_then(|v| v.as_str()).unwrap_or("Tool");
        let kind = tool.get("type").and_then(|v| v.as_str()).unwrap_or("rectangle");
        let mode = tool.get("mode").and_then(|v| v.as_str()).unwrap_or("properties");
        let defs = tool.get("defaults").unwrap_or(&Value::Null);
        let color = defs.get("color").and_then(|v| v.as_str()).unwrap_or("#e5484d");
        let fill = defs.get("fillColor").and_then(|v| v.as_str()).unwrap_or("");
        let lw = defs.get("lineWidth").and_then(|v| v.as_f64()).unwrap_or(2.0);
        let opacity = defs.get("opacity").and_then(|v| v.as_f64()).unwrap_or(1.0);
        let fill_opacity = defs.get("fillOpacity").and_then(|v| v.as_f64()).unwrap_or(1.0);
        let font = defs.get("fontFamily").and_then(|v| v.as_str()).unwrap_or("Helvetica");
        let font_size = defs.get("fontSize").and_then(|v| v.as_f64()).unwrap_or(12.0);
        let line_style = defs.get("lineStyle").and_then(|v| v.as_str()).unwrap_or("solid");
        let subject = defs.get("subject").and_then(|v| v.as_str()).unwrap_or(tname);
        let layer = defs.get("layer").and_then(|v| v.as_str()).unwrap_or("");
        let text = defs.get("text").and_then(|v| v.as_str()).unwrap_or("");
        let cos_hex = preset_to_cos_hex(tool);
        let preset_b64 = base64::engine::general_purpose::STANDARD.encode(serde_json::to_vec(tool).unwrap_or_default());

        xml.push_str("  <ToolChestItem>\n");
        xml.push_str(&format!("    <Name>{}</Name>\n", xml_escape(tname)));
        xml.push_str(&format!("    <Subject>{}</Subject>\n", xml_escape(subject)));
        xml.push_str(&format!("    <Type>{}</Type>\n", xml_escape(kind)));
        xml.push_str(&format!("    <Mode>{}</Mode>\n", if mode == "drawing" { "Drawing" } else { "Properties" }));
        xml.push_str(&format!("    <Color>{}</Color>\n", xml_escape(color)));
        if !fill.is_empty() {
            xml.push_str(&format!("    <FillColor>{}</FillColor>\n", xml_escape(fill)));
        }
        xml.push_str(&format!("    <LineWidth>{lw}</LineWidth>\n"));
        xml.push_str(&format!("    <Opacity>{opacity}</Opacity>\n"));
        xml.push_str(&format!("    <FillOpacity>{fill_opacity}</FillOpacity>\n"));
        xml.push_str(&format!("    <LineStyle>{}</LineStyle>\n", xml_escape(line_style)));
        xml.push_str(&format!("    <Font>{}</Font>\n", xml_escape(font)));
        xml.push_str(&format!("    <FontSize>{font_size}</FontSize>\n"));
        if !layer.is_empty() {
            xml.push_str(&format!("    <Layer>{}</Layer>\n", xml_escape(layer)));
        }
        if !text.is_empty() {
            xml.push_str(&format!("    <Comment>{}</Comment>\n", xml_escape(text)));
        }
        xml.push_str(&format!("    <Raw>{cos_hex}</Raw>\n"));
        xml.push_str(&format!("    <FoenixPreset>{preset_b64}</FoenixPreset>\n"));
        xml.push_str("  </ToolChestItem>\n");
    }
    xml.push_str("</RevuToolSet>\n");
    xml
}

#[tauri::command]
pub async fn export_btx(set: Value, path: String, format: Option<String>) -> Result<(), String> {
    crate::pdf::run_blocking(move || {
        if format.as_deref() == Some("legacy-zip") {
            let json = serde_json::to_string_pretty(&set).map_err(|e| e.to_string())?;
            let file = std::fs::File::create(&path).map_err(|e| format!("create {path}: {e}"))?;
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            zip.start_file("toolset.json", opts).map_err(|e| e.to_string())?;
            zip.write_all(json.as_bytes()).map_err(|e| e.to_string())?;
            zip.finish().map_err(|e| e.to_string())?;
            return Ok(());
        }
        // Default: native AEC PDF XML `.btx` format (round-trips losslessly with foenixPDF AND opens in external AEC)
        let xml = serialize_btx_xml(&set);
        std::fs::write(&path, xml.as_bytes()).map_err(|e| format!("write {path}: {e}"))
    })
    .await
}

#[tauri::command]
pub async fn import_btx(path: String) -> Result<Value, String> {
    crate::pdf::run_blocking(move || {
        let raw_bytes = std::fs::read(&path).map_err(|e| format!("open {path}: {e}"))?;
        let fallback_name = std::path::Path::new(&path)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "Imported Tool Set".into());
        import_btx_bytes(&raw_bytes, &fallback_name)
    })
    .await
}

pub fn import_btx_bytes(raw_bytes: &[u8], fallback_name: &str) -> Result<Value, String> {
    // 1. Check ZIP container (legacy foenixPDF toolset.json OR zipped AEC PDF XML)
    if raw_bytes.starts_with(b"PK\x03\x04") {
        let cursor = std::io::Cursor::new(raw_bytes);
        if let Ok(mut zip) = zip::ZipArchive::new(cursor) {
            if let Ok(mut f) = zip.by_name("toolset.json") {
                let mut s = String::new();
                f.read_to_string(&mut s).map_err(|e| e.to_string())?;
                return serde_json::from_str(&s).map_err(|e| e.to_string());
            }
            // Look for XML or BTX inside the zip
            for i in 0..zip.len() {
                if let Ok(mut f) = zip.by_index(i) {
                    let fname = f.name().to_ascii_lowercase();
                    if fname.ends_with(".xml") || fname.ends_with(".btx") {
                        let mut buf = Vec::new();
                        if f.read_to_end(&mut buf).is_ok() {
                            let xml = decode_xml_bytes(&buf);
                            if let Ok(v) = parse_btx_xml(&xml, fallback_name) {
                                return Ok(v);
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Native AEC PDF XML `.btx`
    let text = decode_xml_bytes(raw_bytes);
    let trimmed = text.trim_start();
    if trimmed.starts_with('<') {
        return parse_btx_xml(&text, fallback_name);
    }

    // 3. Plain JSON tool set
    serde_json::from_str(&text).map_err(|e| format!("not a valid .btx or tool set: {e}"))
}
