//! Formatted PDF Markup Summary Report generator.
//!
//! Creates a clean, multi-page PDF Summary Report with:
//! - Document cover header, status breakdown & quantity totals
//! - Per-markup rows with optional cropped thumbnail images (JPEG/PNG data URLs)
//! - Full metadata (Page, Label, Subject, Type, Space, Author, Date, Status,
//!   Measurement, Comment, Replies, Custom Columns)
//! - Clickable PDF `/Link` annotations:
//!   - Internal `/GoTo` links when appended directly to the source PDF
//!   - Cross-document `/GoToR` links when exported as a standalone PDF report

use crate::annotate::{add_image_xobject, FontSet, Painter};
use crate::model::pdf_text;
use crate::pdf::{doc_to_bytes, load_input, load_pdf_mem, page_box, prune_unreachable, with_dict};
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryMarkupItem {
    pub id: String,
    pub page: u32, // 0-based
    pub page_label: String,
    pub label: String,
    pub subject: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub space: String,
    pub author: String,
    pub date: String,
    pub status: String,
    pub layer: String,
    pub color: String,
    pub measurement: String,
    pub comment: String,
    #[serde(default)]
    pub replies: Vec<String>,
    #[serde(default)]
    pub custom: HashMap<String, String>,
    /// Optional cropped PNG/JPEG data URL thumbnail of the markup on its page.
    pub thumbnail_data_url: Option<String>,
    /// Optional view-space bounding box `[minX, minY, maxX, maxY]` in PDF points
    /// so Rust can render tight cropped thumbnails natively via PDFium with zero JS canvases.
    #[serde(default)]
    pub view_bbox: Option<[f64; 4]>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfSummaryRequest {
    pub title: String,
    pub source_file_name: String,
    pub generated_at: String,
    pub total_markups: usize,
    pub totals_line: String,
    pub status_breakdown: Vec<(String, usize)>,
    pub items: Vec<SummaryMarkupItem>,
    /// When true, append summary pages to the source PDF with live internal `/GoTo` links.
    pub append_to_source: bool,
    /// When true, render missing item thumbnails directly from PDFium in Rust.
    #[serde(default)]
    pub include_thumbnails: bool,
    /// Open PDFium document key to crop thumbnails from without re-parsing the source file.
    #[serde(default)]
    pub doc_key: Option<String>,
}

fn parse_hex_color(hex: &str) -> (u8, u8, u8) {
    let h = hex.trim().trim_start_matches('#');
    if h.len() < 6 {
        return (229, 72, 77);
    }
    let r = u8::from_str_radix(&h[0..2], 16).unwrap_or(229);
    let g = u8::from_str_radix(&h[2..4], 16).unwrap_or(72);
    let b = u8::from_str_radix(&h[4..6], 16).unwrap_or(77);
    (r, g, b)
}

fn draw_rect_outline_rgba(buf: &mut [u8], w: usize, h: usize, rx: f64, ry: f64, rw: f64, rh: f64, rgb: (u8, u8, u8)) {
    let x0 = (rx.round() as isize).clamp(0, w.saturating_sub(1) as isize) as usize;
    let y0 = (ry.round() as isize).clamp(0, h.saturating_sub(1) as isize) as usize;
    let x1 = ((rx + rw).round() as isize).clamp(0, w.saturating_sub(1) as isize) as usize;
    let y1 = ((ry + rh).round() as isize).clamp(0, h.saturating_sub(1) as isize) as usize;
    let mut set_px = |x: usize, y: usize| {
        if x < w && y < h {
            let o = (y * w + x) * 4;
            buf[o] = rgb.0;
            buf[o + 1] = rgb.1;
            buf[o + 2] = rgb.2;
            buf[o + 3] = 255;
        }
    };
    for t in 0..2usize {
        for x in x0..=x1 {
            set_px(x, (y0 + t).min(h.saturating_sub(1)));
            set_px(x, y1.saturating_sub(t));
        }
        for y in y0..=y1 {
            set_px((x0 + t).min(w.saturating_sub(1)), y);
            set_px(x1.saturating_sub(t), y);
        }
    }
}

/// Crop a single markup thumbnail directly from PDFium in Rust (returns JPEG bytes + `(w, h)`).
fn render_native_summary_thumb(
    pdfium_key: &str,
    page: u32,
    bbox: [f64; 4],
    color_hex: &str,
) -> Option<(u32, u32, Vec<u8>)> {
    let (pw, ph) = crate::render::page_display_size_blocking(pdfium_key, page as i32).ok()?;
    let pad = 28.0_f64;
    let cx0 = (bbox[0] - pad).max(0.0);
    let cy0 = (bbox[1] - pad).max(0.0);
    let cx1 = (bbox[2] + pad).min(pw as f64).max(cx0 + 16.0);
    let cy1 = (bbox[3] + pad).min(ph as f64).max(cy0 + 16.0);
    let crop_w = (cx1 - cx0).max(16.0);
    let crop_h = (cy1 - cy0).max(16.0);

    let tw = 160u32;
    let th = ((tw as f64 * crop_h / crop_w).round() as u32).clamp(60, 120);
    let scale = (tw as f64 / crop_w).min(th as f64 / crop_h).clamp(0.25, 6.0) as f32;
    let rw = ((crop_w * scale as f64).round() as u32).clamp(16, 240);
    let rh = ((crop_h * scale as f64).round() as u32).clamp(16, 180);
    let mut rgba = crate::render::tile_blocking(
        pdfium_key.to_string(),
        page as i32,
        scale,
        (cx0 * scale as f64).floor() as f32,
        (cy0 * scale as f64).floor() as f32,
        rw,
        rh,
        false,
    )
    .ok()?;

    let rx = (bbox[0] - cx0) * scale as f64;
    let ry = (bbox[1] - cy0) * scale as f64;
    let rbw = ((bbox[2] - bbox[0]) * scale as f64).max(4.0);
    let rbh = ((bbox[3] - bbox[1]) * scale as f64).max(4.0);
    draw_rect_outline_rgba(&mut rgba, rw as usize, rh as usize, rx, ry, rbw, rbh, parse_hex_color(color_hex));
    let jpg = crate::render_query::encode_rgba_jpeg(rw, rh, &rgba, 84).ok()?;
    Some((rw, rh, jpg))
}

fn add_jpeg_xobject(doc: &mut Document, w: u32, h: u32, jpg: Vec<u8>) -> ObjectId {
    doc.add_object(Object::Stream(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => w as i64,
            "Height" => h as i64,
            "ColorSpace" => "DeviceRGB",
            "BitsPerComponent" => 8,
            "Filter" => "DCTDecode",
            "Length" => jpg.len() as i64,
        },
        jpg,
    )))
}

fn wrap_text(s: &str, max_chars: usize) -> Vec<String> {
    if s.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    for para in s.split('\n') {
        let mut cur = String::new();
        for word in para.split_whitespace() {
            if cur.is_empty() {
                cur.push_str(word);
            } else if cur.len() + 1 + word.len() <= max_chars {
                cur.push(' ');
                cur.push_str(word);
            } else {
                lines.push(cur);
                cur = word.to_string();
            }
        }
        if !cur.is_empty() || para.is_empty() {
            lines.push(cur);
        }
    }
    lines
}

/// Build the summary PDF pages inside `doc`, linking to `source_pages` (for internal `/GoTo`)
/// or using `/GoToR` to `source_file_name` for standalone summary files.
pub fn build_summary_pdf_bytes(
    req: &PdfSummaryRequest,
    source_bytes: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    let mut doc = if req.append_to_source {
        if let Some(sb) = source_bytes {
            load_pdf_mem(sb).map_err(|e| format!("parse source pdf: {e}"))?
        } else {
            new_empty_doc()
        }
    } else {
        new_empty_doc()
    };

    let source_pages = doc.get_pages(); // 1-based -> ObjectId
    let pages_root_id = doc
        .catalog()
        .ok()
        .and_then(|c| c.get(b"Pages").ok())
        .and_then(|o| o.as_reference().ok())
        .ok_or("missing /Pages catalog root")?;

    let fonts = FontSet::add(&mut doc, "Helvetica");
    let f_reg = fonts.helvetica(false, false);
    let f_bold = fonts.helvetica(true, false);

    // Letter page: 612 x 792 pt
    let page_w = 612.0_f64;
    let page_h = 792.0_f64;
    let margin = 36.0_f64;
    let usable_w = page_w - margin * 2.0;

    let mut summary_page_ids: Vec<ObjectId> = Vec::new();
    let mut page_idx = 0usize;

    let mut painter = Painter::new();
    let mut xobjects: Vec<(String, ObjectId)> = Vec::new();
    let mut page_links: Vec<([f64; 4], u32)> = Vec::new();
    let mut img_seq = 0usize;

    let draw_page_header = |p: &mut Painter, pg_num: usize| {
        // Top banner bar
        p.fill_color("#1e293b");
        p.rect(0.0, page_h - 52.0, page_w, 52.0);
        p.fill();
        p.text(&f_bold, 14.0, margin, page_h - 30.0, &req.title, "#ffffff");
        let sub = format!("{}  |  {}  |  Summary Page {}", req.source_file_name, req.generated_at, pg_num);
        p.text(&f_reg, 8.5, margin, page_h - 44.0, &sub, "#cbd5e1");
    };

    let flush_page = |doc: &mut Document,
                      painter: Painter,
                      xobjects: Vec<(String, ObjectId)>,
                      links: Vec<([f64; 4], u32)>,
                      summary_page_ids: &mut Vec<ObjectId>|
     -> Result<(), String> {
        let mut content = Stream::new(dictionary! {}, painter.finish());
        let _ = content.compress();
        let content_id = doc.add_object(Object::Stream(content));

        let mut res = dictionary! {
            "Font" => Object::Dictionary(fonts.resource_dict()),
        };
        if !xobjects.is_empty() {
            let mut xd = lopdf::Dictionary::new();
            for (name, id) in xobjects {
                xd.set(name, Object::Reference(id));
            }
            res.set("XObject", Object::Dictionary(xd));
        }

        let mut annot_refs = Vec::new();
        for (rect, target_page0) in links {
            let mut link_dict = dictionary! {
                "Type" => "Annot",
                "Subtype" => "Link",
                "Rect" => vec![
                    Object::Real(rect[0] as f32),
                    Object::Real(rect[1] as f32),
                    Object::Real(rect[2] as f32),
                    Object::Real(rect[3] as f32),
                ],
                "Border" => vec![0.into(), 0.into(), 0.into()],
            };
            if req.append_to_source {
                if let Some(&target_pid) = source_pages.get(&(target_page0 + 1)) {
                    let pb = page_box(doc, target_pid);
                    link_dict.set(
                        "Dest",
                        vec![
                            Object::Reference(target_pid),
                            Object::Name(b"XYZ".to_vec()),
                            Object::Real(pb.x0 as f32),
                            Object::Real(pb.y1 as f32),
                            Object::Null,
                        ],
                    );
                }
            } else {
                // Cross-document GoToR jump back to source PDF page
                link_dict.set(
                    "A",
                    Object::Dictionary(dictionary! {
                        "S" => "GoToR",
                        "F" => pdf_text(&req.source_file_name),
                        "D" => vec![Object::Integer(target_page0 as i64), Object::Name(b"Fit".to_vec())],
                        "NewWindow" => true,
                    }),
                );
            }
            let lid = doc.add_object(Object::Dictionary(link_dict));
            annot_refs.push(Object::Reference(lid));
        }

        let mut page_dict = dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_root_id),
            "MediaBox" => vec![0.into(), 0.into(), (page_w as i64).into(), (page_h as i64).into()],
            "Resources" => Object::Dictionary(res),
            "Contents" => Object::Reference(content_id),
        };
        if !annot_refs.is_empty() {
            page_dict.set("Annots", Object::Array(annot_refs));
        }
        let pid = doc.add_object(Object::Dictionary(page_dict));
        summary_page_ids.push(pid);
        Ok(())
    };

    page_idx += 1;
    draw_page_header(&mut painter, page_idx);
    let mut cursor_y = page_h - 72.0;

    // Overview box on page 1
    painter.fill_color("#f8fafc");
    painter.stroke_color("#cbd5e1");
    painter.line_width(0.75);
    painter.rect(margin, cursor_y - 44.0, usable_w, 44.0);
    painter.fill_stroke();

    painter.text(
        &f_bold,
        10.0,
        margin + 10.0,
        cursor_y - 16.0,
        &format!("Total Markups: {}   {}", req.total_markups, req.totals_line),
        "#0f172a",
    );
    let status_line: String = req
        .status_breakdown
        .iter()
        .map(|(k, n)| format!("{k}: {n}"))
        .collect::<Vec<_>>()
        .join("   |   ");
    painter.text(&f_reg, 8.5, margin + 10.0, cursor_y - 32.0, &status_line, "#475569");
    cursor_y -= 58.0;

    // Pre-render missing thumbnails in parallel via PDFium when `include_thumbnails` is requested.
    let mut temp_pdfium_key: Option<String> = None;
    let pdfium_key: Option<String> = if req.include_thumbnails && crate::render::is_available() {
        if let Some(ref k) = req.doc_key {
            Some(k.clone())
        } else if let Some(sb) = source_bytes {
            let tk = format!("sum_thumb_{}_{}", std::process::id(), req.items.len());
            if crate::render::open_blocking(tk.clone(), sb.to_vec()).is_ok() {
                temp_pdfium_key = Some(tk.clone());
                Some(tk)
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let native_thumbs: HashMap<usize, (u32, u32, Vec<u8>)> = if let Some(ref pk) = pdfium_key {
        let jobs: Vec<(usize, u32, [f64; 4], &str)> = req
            .items
            .iter()
            .enumerate()
            .filter_map(|(i, it)| {
                if it.thumbnail_data_url.as_deref().is_some_and(|s| !s.is_empty()) {
                    return None;
                }
                let bb = it.view_bbox?;
                Some((i, it.page, bb, it.color.as_str()))
            })
            .collect();
        if jobs.is_empty() {
            HashMap::new()
        } else {
            let n_threads = std::thread::available_parallelism()
                .map(|n| n.get().clamp(1, 4))
                .unwrap_or(2)
                .min(jobs.len());
            let next_i = std::sync::atomic::AtomicUsize::new(0);
            let parts: Vec<Vec<(usize, (u32, u32, Vec<u8>))>> = std::thread::scope(|scope| {
                let mut handles = Vec::with_capacity(n_threads);
                for _ in 0..n_threads {
                    let jobs_ref = &jobs;
                    let idx_ref = &next_i;
                    let pk_ref = pk.as_str();
                    handles.push(scope.spawn(move || {
                        let mut local = Vec::new();
                        loop {
                            let k = idx_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                            if k >= jobs_ref.len() {
                                break;
                            }
                            let (item_i, pg, bb, col) = jobs_ref[k];
                            if let Some(res) = render_native_summary_thumb(pk_ref, pg, bb, col) {
                                local.push((item_i, res));
                            }
                        }
                        local
                    }));
                }
                handles.into_iter().filter_map(|h| h.join().ok()).collect()
            });
            let mut map = HashMap::with_capacity(jobs.len());
            for part in parts {
                for (i, t) in part {
                    map.insert(i, t);
                }
            }
            map
        }
    } else {
        HashMap::new()
    };
    if let Some(tk) = temp_pdfium_key {
        crate::render::close_blocking(tk);
    }

    for (idx, item) in req.items.iter().enumerate() {
        let native_thumb = native_thumbs.get(&idx);
        let has_thumb = item.thumbnail_data_url.as_deref().is_some_and(|s| !s.is_empty()) || native_thumb.is_some();
        let thumb_w = if has_thumb { 86.0 } else { 0.0 };
        let text_x = margin + if has_thumb { thumb_w + 16.0 } else { 12.0 };
        let max_chars = if has_thumb { 64 } else { 82 };

        let comment_lines = wrap_text(&item.comment, max_chars);
        let custom_str: String = item
            .custom
            .iter()
            .filter(|(_, v)| !v.is_empty())
            .map(|(k, v)| format!("{k}: {v}"))
            .collect::<Vec<_>>()
            .join("  |  ");
        let custom_lines = wrap_text(&custom_str, max_chars);
        let reply_lines: Vec<String> = item
            .replies
            .iter()
            .flat_map(|r| wrap_text(&format!("Reply: {r}"), max_chars))
            .collect();

        let text_lines_count = 3 + comment_lines.len() + custom_lines.len() + reply_lines.len();
        let card_h = ((text_lines_count as f64) * 12.0 + 18.0).max(if has_thumb { 82.0 } else { 54.0 });

        if cursor_y - card_h < margin + 12.0 {
            flush_page(&mut doc, painter, xobjects, page_links, &mut summary_page_ids)?;
            painter = Painter::new();
            xobjects = Vec::new();
            page_links = Vec::new();
            page_idx += 1;
            draw_page_header(&mut painter, page_idx);
            cursor_y = page_h - 68.0;
        }

        let card_bottom = cursor_y - card_h;
        // Card background + color accent stripe
        painter.fill_color("#ffffff");
        painter.stroke_color("#e2e8f0");
        painter.line_width(0.6);
        painter.rect(margin, card_bottom, usable_w, card_h);
        painter.fill_stroke();

        painter.fill_color(if item.color.starts_with('#') { &item.color } else { "#2563eb" });
        painter.rect(margin, card_bottom, 4.0, card_h);
        painter.fill();

        // Thumbnail image (data URL or native PDFium crop)
        let thumb_obj: Option<(ObjectId, (u32, u32))> = if let Some(url) = &item.thumbnail_data_url {
            add_image_xobject(&mut doc, url).ok().flatten()
        } else if let Some((tw, th, jpg)) = native_thumb {
            Some((add_jpeg_xobject(&mut doc, *tw, *th, jpg.clone()), (*tw, *th)))
        } else {
            None
        };
        if let Some((xid, (iw, ih))) = thumb_obj {
            img_seq += 1;
            let name = format!("SumIm{img_seq}");
            let max_h = (card_h - 12.0).min(72.0);
            let aspect = if ih > 0 { iw as f64 / ih as f64 } else { 1.33 };
            let (dw, dh) = if thumb_w / aspect <= max_h {
                (thumb_w, thumb_w / aspect)
            } else {
                (max_h * aspect, max_h)
            };
            let ix = margin + 8.0 + (thumb_w - dw) / 2.0;
            let iy = card_bottom + (card_h - dh) / 2.0;
            painter.save_state();
            painter.op(&format!(
                "{} 0 0 {} {} {} cm /{name} Do",
                Painter::num(dw),
                Painter::num(dh),
                Painter::num(ix),
                Painter::num(iy)
            ));
            painter.restore_state();
            painter.stroke_color("#cbd5e1");
            painter.line_width(0.5);
            painter.rect(ix, iy, dw, dh);
            painter.stroke();
            xobjects.push((name, xid));
        }

        // Card header: #N [Page X] Subject (Type) — click jumps to page
        let mut ty = cursor_y - 14.0;
        let heading = format!(
            "#{}  Page {}  —  {} ({})",
            idx + 1,
            item.page_label,
            if item.subject.is_empty() { &item.kind } else { &item.subject },
            item.kind
        );
        painter.text(&f_bold, 9.5, text_x, ty, &heading, "#0f172a");
        if !item.measurement.is_empty() {
            painter.text(&f_bold, 9.5, page_w - margin - 110.0, ty, &item.measurement, "#1d4ed8");
        }
        // Make the entire card clickable to jump to the markup's page!
        page_links.push(([margin, card_bottom, margin + usable_w, cursor_y], item.page));

        ty -= 13.0;
        let mut meta_bits = Vec::new();
        if !item.label.is_empty() {
            meta_bits.push(format!("Label: {}", item.label));
        }
        if !item.space.is_empty() {
            meta_bits.push(format!("Space: {}", item.space));
        }
        if !item.author.is_empty() {
            meta_bits.push(format!("Author: {}", item.author));
        }
        if !item.status.is_empty() {
            meta_bits.push(format!("Status: {}", item.status));
        }
        if !item.layer.is_empty() {
            meta_bits.push(format!("Layer: {}", item.layer));
        }
        if !item.date.is_empty() {
            meta_bits.push(item.date.clone());
        }
        painter.text(&f_reg, 8.0, text_x, ty, &meta_bits.join("  |  "), "#475569");

        for line in &comment_lines {
            ty -= 12.0;
            painter.text(&f_reg, 8.5, text_x, ty, line, "#1e293b");
        }
        for line in &custom_lines {
            ty -= 12.0;
            painter.text(&f_reg, 8.0, text_x, ty, line, "#334155");
        }
        for line in &reply_lines {
            ty -= 12.0;
            painter.text(&f_reg, 8.0, text_x + 8.0, ty, line, "#0369a1");
        }

        cursor_y = card_bottom - 8.0;
    }

    flush_page(&mut doc, painter, xobjects, page_links, &mut summary_page_ids)?;

    // Attach newly built summary pages to /Pages /Kids & /Count.
    // Must add to the true total leaf page count (`source_pages.len()`), NOT `existing_kids.len()`,
    // because real drawing sets use nested /Pages trees where `existing_kids` holds intermediate nodes!
    let mut existing_kids = doc
        .get_dictionary(pages_root_id)
        .ok()
        .and_then(|d| d.get(b"Kids").ok())
        .and_then(|o| o.as_array().ok())
        .cloned()
        .unwrap_or_default();
    for pid in &summary_page_ids {
        existing_kids.push(Object::Reference(*pid));
    }
    let total_pages = (source_pages.len() + summary_page_ids.len()) as i64;
    with_dict(&mut doc, pages_root_id, |d| {
        d.set("Kids", Object::Array(existing_kids));
        d.set("Count", total_pages);
    });

    prune_unreachable(&mut doc);
    doc_to_bytes(&mut doc)
}

fn new_empty_doc() -> Document {
    let mut doc = Document::with_version("1.4");
    let pages_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Pages",
        "Kids" => Vec::<Object>::new(),
        "Count" => 0,
    }));
    let catalog_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    }));
    doc.trailer.set("Root", Object::Reference(catalog_id));
    doc
}

#[tauri::command]
pub async fn export_pdf_summary(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    req: PdfSummaryRequest,
    output_path: String,
) -> Result<usize, String> {
    crate::pdf::run_blocking(move || {
        let src = if req.append_to_source {
            Some(load_input(&bytes, &input_path)?)
        } else {
            None
        };
        let out = build_summary_pdf_bytes(&req, src.as_deref())?;
        std::fs::write(&output_path, &out).map_err(|e| format!("write {output_path}: {e}"))?;
        Ok(out.len())
    })
    .await
}
