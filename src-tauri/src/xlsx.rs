//! Excel `.xlsx` takeoff export & bidirectional Quantity Link cell updater.
//!
//! Built directly on `zip` (already in the dependency tree) using standard
//! OpenXML SpreadsheetML so exported workbooks open cleanly in Excel, Numbers,
//! LibreOffice Calc and Google Sheets with real `=SUM(...)` formulas — and
//! Quantity Link updates existing `.xlsx` estimating templates in place without
//! destroying their formatting, styles, or other formulas.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Cursor, Read, Write};

fn xml_esc(s: &str) -> String {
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

fn col_letters(mut idx: usize) -> String {
    let mut out = String::new();
    loop {
        out.insert(0, (b'A' + (idx % 26) as u8) as char);
        if idx < 26 {
            break;
        }
        idx = idx / 26 - 1;
    }
    out
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxExportRow {
    pub page: String,
    pub label: String,
    pub subject: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub space: String,
    pub author: String,
    pub status: String,
    pub layer: String,
    pub count: f64,
    pub length: f64,
    pub area: f64,
    pub volume: f64,
    pub wall_area: f64,
    pub measurement: String,
    pub comment: String,
    #[serde(default)]
    pub custom: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxExportRequest {
    pub document_name: String,
    pub length_unit: String,
    pub area_unit: String,
    pub volume_unit: String,
    pub custom_columns: Vec<String>,
    pub rows: Vec<XlsxExportRow>,
}

fn cell_str(col: usize, row: usize, v: &str, style: usize) -> String {
    let r = format!("{}{}", col_letters(col), row);
    format!("<c r=\"{r}\" t=\"inlineStr\" s=\"{style}\"><is><t>{}</t></is></c>", xml_esc(v))
}

fn cell_num(col: usize, row: usize, v: f64, style: usize) -> String {
    let r = format!("{}{}", col_letters(col), row);
    format!("<c r=\"{r}\" s=\"{style}\"><v>{v:.6}</v></c>")
}

fn cell_formula(col: usize, row: usize, formula: &str, cached: f64, style: usize) -> String {
    let r = format!("{}{}", col_letters(col), row);
    format!("<c r=\"{r}\" s=\"{style}\"><f>{}</f><v>{cached:.6}</v></c>", xml_esc(formula))
}

fn build_summary_sheet(req: &XlsxExportRequest) -> String {
    // Group by Subject
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, (usize, f64, f64, f64, f64, f64)> = HashMap::new();
    for r in &req.rows {
        let key = if r.subject.trim().is_empty() { r.kind.clone() } else { r.subject.clone() };
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        let e = groups.entry(key).or_insert((0, 0.0, 0.0, 0.0, 0.0, 0.0));
        e.0 += 1;
        e.1 += r.count;
        e.2 += r.length;
        e.3 += r.area;
        e.4 += r.volume;
        e.5 += r.wall_area;
    }

    let mut rows_xml = String::new();
    // Title row
    rows_xml.push_str(&format!(
        "<row r=\"1\">{}</row>",
        cell_str(0, 1, &format!("{} — Quantity Takeoff Summary", req.document_name), 1)
    ));
    // Header row
    let headers = [
        "Subject",
        "Items",
        "Count",
        &format!("Length ({})", req.length_unit),
        &format!("Area ({})", req.area_unit),
        &format!("Volume ({})", req.volume_unit),
        &format!("Wall Area ({})", req.area_unit),
    ];
    rows_xml.push_str("<row r=\"3\">");
    for (c, h) in headers.iter().enumerate() {
        rows_xml.push_str(&cell_str(c, 3, h, 1));
    }
    rows_xml.push_str("</row>");

    let mut tot = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for (i, subj) in order.iter().enumerate() {
        let r_idx = 4 + i;
        let (items, cnt, len, area, vol, wall) = groups[subj];
        tot.0 += items as f64;
        tot.1 += cnt;
        tot.2 += len;
        tot.3 += area;
        tot.4 += vol;
        tot.5 += wall;
        rows_xml.push_str(&format!("<row r=\"{r_idx}\">"));
        rows_xml.push_str(&cell_str(0, r_idx, subj, 0));
        rows_xml.push_str(&cell_num(1, r_idx, items as f64, 0));
        rows_xml.push_str(&cell_num(2, r_idx, cnt, 0));
        rows_xml.push_str(&cell_num(3, r_idx, len, 2));
        rows_xml.push_str(&cell_num(4, r_idx, area, 2));
        rows_xml.push_str(&cell_num(5, r_idx, vol, 2));
        rows_xml.push_str(&cell_num(6, r_idx, wall, 2));
        rows_xml.push_str("</row>");
    }

    let total_row = 4 + order.len();
    let last_data = total_row.saturating_sub(1);
    rows_xml.push_str(&format!("<row r=\"{total_row}\">"));
    rows_xml.push_str(&cell_str(0, total_row, "GRAND TOTAL", 1));
    if !order.is_empty() {
        let totals = [tot.0, tot.1, tot.2, tot.3, tot.4, tot.5];
        for (idx, val) in totals.iter().enumerate() {
            let col = idx + 1;
            let cl = col_letters(col);
            rows_xml.push_str(&cell_formula(
                col,
                total_row,
                &format!("SUM({cl}4:{cl}{last_data})"),
                *val,
                1,
            ));
        }
    }
    rows_xml.push_str("</row>");

    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">\
         <sheetData>{rows_xml}</sheetData></worksheet>"
    )
}

fn build_detail_sheet(req: &XlsxExportRequest) -> String {
    let mut headers: Vec<String> = vec![
        "Page".into(),
        "Label".into(),
        "Subject".into(),
        "Type".into(),
        "Space".into(),
        "Author".into(),
        "Status".into(),
        "Layer".into(),
        "Measurement".into(),
        "Count".into(),
        format!("Length ({})", req.length_unit),
        format!("Area ({})", req.area_unit),
        format!("Volume ({})", req.volume_unit),
        format!("Wall Area ({})", req.area_unit),
        "Comment".into(),
    ];
    headers.extend(req.custom_columns.clone());

    let mut rows_xml = String::from("<row r=\"1\">");
    for (c, h) in headers.iter().enumerate() {
        rows_xml.push_str(&cell_str(c, 1, h, 1));
    }
    rows_xml.push_str("</row>");

    for (i, r) in req.rows.iter().enumerate() {
        let row_num = 2 + i;
        rows_xml.push_str(&format!("<row r=\"{row_num}\">"));
        rows_xml.push_str(&cell_str(0, row_num, &r.page, 0));
        rows_xml.push_str(&cell_str(1, row_num, &r.label, 0));
        rows_xml.push_str(&cell_str(2, row_num, &r.subject, 0));
        rows_xml.push_str(&cell_str(3, row_num, &r.kind, 0));
        rows_xml.push_str(&cell_str(4, row_num, &r.space, 0));
        rows_xml.push_str(&cell_str(5, row_num, &r.author, 0));
        rows_xml.push_str(&cell_str(6, row_num, &r.status, 0));
        rows_xml.push_str(&cell_str(7, row_num, &r.layer, 0));
        rows_xml.push_str(&cell_str(8, row_num, &r.measurement, 0));
        rows_xml.push_str(&cell_num(9, row_num, r.count, 0));
        rows_xml.push_str(&cell_num(10, row_num, r.length, 2));
        rows_xml.push_str(&cell_num(11, row_num, r.area, 2));
        rows_xml.push_str(&cell_num(12, row_num, r.volume, 2));
        rows_xml.push_str(&cell_num(13, row_num, r.wall_area, 2));
        rows_xml.push_str(&cell_str(14, row_num, &r.comment, 0));
        for (ci, cname) in req.custom_columns.iter().enumerate() {
            let val = r.custom.get(cname).map(|s| s.as_str()).unwrap_or("");
            if let Ok(num) = val.trim().trim_start_matches('$').replace(',', "").parse::<f64>() {
                rows_xml.push_str(&cell_num(15 + ci, row_num, num, 2));
            } else {
                rows_xml.push_str(&cell_str(15 + ci, row_num, val, 0));
            }
        }
        rows_xml.push_str("</row>");
    }

    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">\
         <sheetData>{rows_xml}</sheetData></worksheet>"
    )
}

fn build_space_sheet(req: &XlsxExportRequest) -> String {
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, (usize, f64, f64, f64, f64)> = HashMap::new();
    for r in &req.rows {
        let key = if r.space.trim().is_empty() { "(Unassigned)".into() } else { r.space.clone() };
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        let e = groups.entry(key).or_insert((0, 0.0, 0.0, 0.0, 0.0));
        e.0 += 1;
        e.1 += r.count;
        e.2 += r.length;
        e.3 += r.area;
        e.4 += r.volume;
    }

    let headers = [
        "Space",
        "Markups",
        "Count",
        &format!("Length ({})", req.length_unit),
        &format!("Area ({})", req.area_unit),
        &format!("Volume ({})", req.volume_unit),
    ];
    let mut rows_xml = String::from("<row r=\"1\">");
    for (c, h) in headers.iter().enumerate() {
        rows_xml.push_str(&cell_str(c, 1, h, 1));
    }
    rows_xml.push_str("</row>");

    for (i, sp) in order.iter().enumerate() {
        let rn = 2 + i;
        let (items, cnt, len, area, vol) = groups[sp];
        rows_xml.push_str(&format!("<row r=\"{rn}\">"));
        rows_xml.push_str(&cell_str(0, rn, sp, 0));
        rows_xml.push_str(&cell_num(1, rn, items as f64, 0));
        rows_xml.push_str(&cell_num(2, rn, cnt, 0));
        rows_xml.push_str(&cell_num(3, rn, len, 2));
        rows_xml.push_str(&cell_num(4, rn, area, 2));
        rows_xml.push_str(&cell_num(5, rn, vol, 2));
        rows_xml.push_str("</row>");
    }

    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">\
         <sheetData>{rows_xml}</sheetData></worksheet>"
    )
}

/// Generate a complete, valid `.xlsx` workbook in memory.
pub fn build_xlsx_bytes(req: &XlsxExportRequest) -> Result<Vec<u8>, String> {
    let mut buf = Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(&mut buf);
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let mut add = |name: &str, body: &str| -> Result<(), String> {
        zip.start_file(name, opts).map_err(|e| e.to_string())?;
        zip.write_all(body.as_bytes()).map_err(|e| e.to_string())
    };

    add(
        "[Content_Types].xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
    )?;

    add(
        "_rels/.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
    )?;

    add(
        "xl/workbook.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Takeoff Summary" sheetId="1" r:id="rId1"/>
    <sheet name="Markups Detail" sheetId="2" r:id="rId2"/>
    <sheet name="By Space" sheetId="3" r:id="rId3"/>
  </sheets>
</workbook>"#,
    )?;

    add(
        "xl/_rels/workbook.xml.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#,
    )?;

    // Style 0 = general, Style 1 = bold header/total, Style 2 = 2-decimal number
    add(
        "xl/styles.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
    <xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>"#,
    )?;

    add("xl/worksheets/sheet1.xml", &build_summary_sheet(req))?;
    add("xl/worksheets/sheet2.xml", &build_detail_sheet(req))?;
    add("xl/worksheets/sheet3.xml", &build_space_sheet(req))?;

    zip.finish().map_err(|e| e.to_string())?;
    Ok(buf.into_inner())
}

#[tauri::command]
pub async fn export_xlsx(req: XlsxExportRequest, output_path: String) -> Result<usize, String> {
    crate::pdf::run_blocking(move || {
        let bytes = build_xlsx_bytes(&req)?;
        std::fs::write(&output_path, &bytes).map_err(|e| format!("write {output_path}: {e}"))?;
        Ok(bytes.len())
    })
    .await
}

// ---------------- Quantity Link (Inspect & Update existing .xlsx) ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxInfo {
    pub sheets: Vec<String>,
}

/// Map worksheet display names -> zip entry paths (`xl/worksheets/sheet1.xml`, ...).
fn map_xlsx_sheets(zip: &mut zip::ZipArchive<Cursor<Vec<u8>>>) -> Result<Vec<(String, String)>, String> {
    let mut wb_xml = String::new();
    zip.by_name("xl/workbook.xml")
        .map_err(|e| format!("invalid xlsx (missing xl/workbook.xml): {e}"))?
        .read_to_string(&mut wb_xml)
        .map_err(|e| e.to_string())?;

    let mut rels_xml = String::new();
    if let Ok(mut f) = zip.by_name("xl/_rels/workbook.xml.rels") {
        let _ = f.read_to_string(&mut rels_xml);
    }

    // Parse Relationship Id -> Target (handles both "worksheets/sheet1.xml" and "/xl/worksheets/sheet1.xml")
    let mut rels: HashMap<String, String> = HashMap::new();
    for part in rels_xml.split("<Relationship ") {
        if let (Some(id), Some(target)) = (xml_attr(part, "Id"), xml_attr(part, "Target")) {
            let trimmed = target.trim_start_matches('/');
            let norm = if trimmed.starts_with("xl/") {
                trimmed.to_string()
            } else {
                format!("xl/{trimmed}")
            };
            rels.insert(id, norm);
        }
    }

    let mut out = Vec::new();
    for (idx, part) in wb_xml.split("<sheet ").skip(1).enumerate() {
        let Some(name) = xml_attr(part, "name") else { continue };
        let rid = xml_attr(part, "r:id").or_else(|| xml_attr(part, "id"));
        let target = rid
            .and_then(|r| rels.get(&r).cloned())
            .unwrap_or_else(|| format!("xl/worksheets/sheet{}.xml", idx + 1));
        out.push((name, target));
    }
    Ok(out)
}

fn xml_attr(tag: &str, attr: &str) -> Option<String> {
    let needle = format!("{attr}=\"");
    let start = tag.find(&needle)? + needle.len();
    let end = tag[start..].find('"')? + start;
    Some(xml_unescape(&tag[start..end]))
}

#[tauri::command]
pub async fn inspect_xlsx(path: String) -> Result<XlsxInfo, String> {
    crate::pdf::run_blocking(move || {
        let data = std::fs::read(&path).map_err(|e| format!("read {path}: {e}"))?;
        let mut zip = zip::ZipArchive::new(Cursor::new(data)).map_err(|e| format!("open xlsx: {e}"))?;
        let sheets = map_xlsx_sheets(&mut zip)?.into_iter().map(|(name, _)| name).collect();
        Ok(XlsxInfo { sheets })
    })
    .await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellUpdate {
    pub sheet: String,
    pub cell: String, // e.g. "C12"
    pub value: f64,
}

fn parse_cell_ref(cell: &str) -> Option<(String, usize)> {
    let c = cell.trim().to_ascii_uppercase();
    let split = c.find(|ch: char| ch.is_ascii_digit())?;
    let col = &c[..split];
    let row: usize = c[split..].parse().ok()?;
    if col.is_empty() || !col.bytes().all(|b| b.is_ascii_uppercase()) || row == 0 {
        return None;
    }
    Some((col.to_string(), row))
}

fn col_index(col: &str) -> usize {
    let mut idx = 0usize;
    for b in col.bytes() {
        if b.is_ascii_uppercase() {
            idx = idx * 26 + ((b - b'A') as usize + 1);
        }
    }
    idx
}

/// Remove self-closing XML tags containing `needle` (e.g. calcChain overrides/relationships)
/// so stripping `xl/calcChain.xml` leaves no dangling references that trigger Excel repair prompts.
fn strip_xml_tags_containing(xml: &str, tag_open: &str, needle: &str) -> String {
    let mut out = String::with_capacity(xml.len());
    let mut pos = 0;
    while let Some(rel) = xml[pos..].find(tag_open) {
        let start = pos + rel;
        let Some(end_rel) = xml[start..].find("/>") else {
            out.push_str(&xml[pos..]);
            return out;
        };
        let end = start + end_rel + 2;
        let tag = &xml[start..end];
        out.push_str(&xml[pos..start]);
        if !tag.to_ascii_lowercase().contains(&needle.to_ascii_lowercase()) {
            out.push_str(tag);
        }
        pos = end;
    }
    out.push_str(&xml[pos..]);
    out
}

/// Replace or insert a numeric cell value inside a worksheet's XML while preserving
/// its existing style (`s="..."`), handling self-closing `<row .../>` elements,
/// and preserving OOXML ascending row & column ordering.
fn patch_worksheet_cell(xml: &str, cell_ref: &str, value: f64) -> Result<String, String> {
    let (col_str, row_num) = parse_cell_ref(cell_ref).ok_or_else(|| format!("invalid cell ref: {cell_ref}"))?;
    let target_col = col_index(&col_str);
    let full_ref = format!("{col_str}{row_num}");
    let clean_val = if value.is_finite() { if value == 0.0 { 0.0 } else { value } } else { 0.0 };
    let val_str = format!("{clean_val:.6}");
    let val_trimmed = val_str.trim_end_matches('0').trim_end_matches('.');

    // Case 1: existing `<c r="C12" ...>...</c>` or `<c r="C12" .../>` inside <sheetData>
    let sd_start = xml.find("<sheetData").ok_or("worksheet missing <sheetData>")?;
    let sd_end = xml.find("</sheetData>").ok_or("worksheet missing </sheetData>")?;
    let needle = format!("r=\"{full_ref}\"");
    if let Some(rel_attr) = xml[sd_start..sd_end].find(&needle) {
        let attr_pos = sd_start + rel_attr;
        if let Some(tag_start) = xml[sd_start..attr_pos].rfind("<c ").map(|p| sd_start + p) {
            let rest = &xml[tag_start..];
            let gt = rest.find('>').ok_or("malformed cell tag")?;
            let open_tag = &rest[..=gt];
            let style_attr = xml_attr(open_tag, "s")
                .map(|s| format!(" s=\"{s}\""))
                .unwrap_or_default();
            let replacement = format!("<c r=\"{full_ref}\"{style_attr}><v>{val_trimmed}</v></c>");
            let end_offset = if open_tag.ends_with("/>") {
                tag_start + gt + 1
            } else {
                let close = rest.find("</c>").ok_or("unclosed cell tag")?;
                tag_start + close + 4
            };
            let mut out = String::with_capacity(xml.len() + 32);
            out.push_str(&xml[..tag_start]);
            out.push_str(&replacement);
            out.push_str(&xml[end_offset..]);
            return Ok(out);
        }
    }

    let new_cell = format!("<c r=\"{full_ref}\"><v>{val_trimmed}</v></c>");

    // Case 2: row exists (`<row r="12" ...>...</row>` or self-closing `<row r="12" .../>`)
    let row_needle = format!("<row r=\"{row_num}\"");
    if let Some(rel_row) = xml[sd_start..sd_end].find(&row_needle) {
        let row_pos = sd_start + rel_row;
        let row_rest = &xml[row_pos..sd_end];
        let open_gt = row_rest.find('>').ok_or("malformed row tag")?;
        if row_rest[..=open_gt].ends_with("/>") {
            // Expand self-closing <row r="12" .../> into <row r="12" ...><c .../></row>
            let open_prefix = &row_rest[..open_gt - 1];
            let mut out = String::with_capacity(xml.len() + new_cell.len() + 16);
            out.push_str(&xml[..row_pos]);
            out.push_str(open_prefix);
            out.push('>');
            out.push_str(&new_cell);
            out.push_str("</row>");
            out.push_str(&xml[row_pos + open_gt + 1..]);
            return Ok(out);
        }
        let close_rel = row_rest.find("</row>").ok_or("unclosed row tag")?;
        let body_start = row_pos + open_gt + 1;
        let row_close = row_pos + close_rel;
        // Insert in ascending OOXML column order inside the row
        let mut insert_at = row_close;
        let mut scan = body_start;
        while let Some(c_rel) = xml[scan..row_close].find("<c ") {
            let c_pos = scan + c_rel;
            let Some(c_gt) = xml[c_pos..row_close].find('>') else { break };
            if let Some(existing_r) = xml_attr(&xml[c_pos..=c_pos + c_gt], "r") {
                if let Some((ec, _)) = parse_cell_ref(&existing_r) {
                    if col_index(&ec) > target_col {
                        insert_at = c_pos;
                        break;
                    }
                }
            }
            scan = c_pos + c_gt + 1;
        }
        let mut out = String::with_capacity(xml.len() + new_cell.len());
        out.push_str(&xml[..insert_at]);
        out.push_str(&new_cell);
        out.push_str(&xml[insert_at..]);
        return Ok(out);
    }

    // Case 3: insert a new `<row>` in ascending OOXML row order inside `<sheetData>`
    let mut insert_at = sd_end;
    let mut scan = sd_start;
    while let Some(r_rel) = xml[scan..sd_end].find("<row ") {
        let r_pos = scan + r_rel;
        let Some(r_gt) = xml[r_pos..sd_end].find('>') else { break };
        if let Some(rn_s) = xml_attr(&xml[r_pos..=r_pos + r_gt], "r") {
            if let Ok(rn) = rn_s.parse::<usize>() {
                if rn > row_num {
                    insert_at = r_pos;
                    break;
                }
            }
        }
        scan = r_pos + r_gt + 1;
    }
    let new_row = format!("<row r=\"{row_num}\">{new_cell}</row>");
    let mut out = String::with_capacity(xml.len() + new_row.len());
    out.push_str(&xml[..insert_at]);
    out.push_str(&new_row);
    out.push_str(&xml[insert_at..]);
    Ok(out)
}

/// Update linked cells in an existing `.xlsx` file on disk (Quantity Link sync).
pub fn sync_xlsx_bytes(data: Vec<u8>, updates: &[CellUpdate]) -> Result<(Vec<u8>, usize), String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(data)).map_err(|e| format!("open xlsx: {e}"))?;
    let sheet_map: HashMap<String, String> = map_xlsx_sheets(&mut archive)?.into_iter().collect();

    // Group updates by zip entry path
    let mut by_entry: HashMap<String, Vec<&CellUpdate>> = HashMap::new();
    for u in updates {
        let entry = sheet_map
            .get(&u.sheet)
            .ok_or_else(|| format!("worksheet '{}' not found in workbook", u.sheet))?
            .clone();
        by_entry.entry(entry).or_default().push(u);
    }

    let mut out_buf = Cursor::new(Vec::new());
    let mut writer = zip::ZipWriter::new(&mut out_buf);
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut updated_count = 0usize;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().to_string();
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes).map_err(|e| e.to_string())?;

        if let Some(cell_updates) = by_entry.get(&name) {
            let mut xml = String::from_utf8_lossy(&bytes).into_owned();
            for cu in cell_updates {
                xml = patch_worksheet_cell(&xml, &cu.cell, cu.value)?;
                updated_count += 1;
            }
            writer.start_file(&name, opts).map_err(|e| e.to_string())?;
            writer.write_all(xml.as_bytes()).map_err(|e| e.to_string())?;
        } else if name == "xl/calcChain.xml" {
            // Skip stale calcChain so Excel rebuilds formula dependency order cleanly
            continue;
        } else if name == "[Content_Types].xml" {
            let cleaned = strip_xml_tags_containing(&String::from_utf8_lossy(&bytes), "<Override ", "calcChain.xml");
            writer.start_file(&name, opts).map_err(|e| e.to_string())?;
            writer.write_all(cleaned.as_bytes()).map_err(|e| e.to_string())?;
        } else if name == "xl/_rels/workbook.xml.rels" {
            let cleaned = strip_xml_tags_containing(&String::from_utf8_lossy(&bytes), "<Relationship ", "calcChain.xml");
            writer.start_file(&name, opts).map_err(|e| e.to_string())?;
            writer.write_all(cleaned.as_bytes()).map_err(|e| e.to_string())?;
        } else {
            writer.start_file(&name, opts).map_err(|e| e.to_string())?;
            writer.write_all(&bytes).map_err(|e| e.to_string())?;
        }
    }

    writer.finish().map_err(|e| e.to_string())?;
    Ok((out_buf.into_inner(), updated_count))
}

#[tauri::command]
pub async fn sync_quantity_link(xlsx_path: String, updates: Vec<CellUpdate>) -> Result<usize, String> {
    crate::pdf::run_blocking(move || {
        let data = std::fs::read(&xlsx_path).map_err(|e| format!("read {xlsx_path}: {e}"))?;
        let (new_bytes, count) = sync_xlsx_bytes(data, &updates)?;
        std::fs::write(&xlsx_path, &new_bytes).map_err(|e| format!("write {xlsx_path}: {e}"))?;
        Ok(count)
    })
    .await
}
