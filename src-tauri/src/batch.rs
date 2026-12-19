//! Batch operations over multiple PDFs:
//! - stamp (with dynamic tokens `&[Date]`, `&[File]`, `&[Page]`, `&[Pages]`)
//! - flatten (permanent or recoverable)
//! - unflatten (recover previously flattened markups)
//! - exportSummary (CSV / XML / JSON / formatted PDF Summary)
//! - headerFooter (Headers, Footers & continuous Bates numbering across files)
//! - colorProcess (Grayscale, B&W, Colorize, Luminosity, Saturation, Hue)
//! - rotate / crop pages
//! - reduceSize (stream compression, dedup, image optimization)
//! - encrypt (Password & Permissions security)
//! - sign (Visual / Self-Signed / PKCS#7 Digital Signature)
//! - exportPdfa (Archival PDF/A-2b)
//! - print (Batch Vector Print to OS spooler)

use crate::color::ColorOptions;
use crate::headers::{apply_to_bytes, Bates, HeaderFooter};
use crate::model::{Markup, Pt, RectBox, SavePayload};
use crate::optimize::{export_pdfa_bytes, reduce_doc_size, ReduceSizeOptions};
use crate::pdf::{
    apply_payload_and_save, build_print_pdf_bytes, doc_to_bytes, load_pdf_mem, page_box, unflatten_doc_markups,
    with_dict, PrintJobOptions,
};
use crate::security::{encrypt_pdf_bytes, sign_pdf_bytes, EncryptRequest, SignRequest};
use crate::summary::{build_summary_pdf_bytes, PdfSummaryRequest, SummaryMarkupItem};
use lopdf::Object;
use serde::Deserialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchJob {
    pub kind: String,
    pub files: Vec<String>,
    pub stamp_text: Option<String>,
    pub output_dir: Option<String>,
    pub format: Option<String>,
    /// Recoverable flatten flag (for `flatten`).
    pub recoverable: Option<bool>,
    /// Rotation angle clockwise 90/180/270 (for `rotate`).
    pub rotate_angle: Option<i64>,
    /// Crop margin in PDF points (for `crop`).
    pub crop_margin: Option<f64>,
    /// Color processing mode: "grayscale" | "blackAndWhite" | "colorize" (for `colorProcess`).
    pub color_mode: Option<String>,
    /// Header/Footer & Bates spec (for `headerFooter`).
    pub header_text: Option<String>,
    pub footer_text: Option<String>,
    pub bates_prefix: Option<String>,
    pub bates_start: Option<u64>,
    /// Security passwords (for `encrypt`).
    pub user_password: Option<String>,
    pub owner_password: Option<String>,
    /// Signer metadata (for `sign`).
    pub signer_name: Option<String>,
    pub sign_reason: Option<String>,
    pub cert_path: Option<String>,
    pub cert_password: Option<String>,
    /// Printer name (for `print`).
    pub printer_name: Option<String>,
    pub include_markups: Option<bool>,
}

fn out_path(src: &str, dir: &Option<String>, suffix: &str, ext: &str) -> String {
    let p = Path::new(src);
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "doc".into());
    let parent = dir
        .clone()
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| p.parent().map(|x| x.to_path_buf()).unwrap_or_default());
    if !parent.as_os_str().is_empty() {
        let _ = std::fs::create_dir_all(&parent);
    }
    parent.join(format!("{stem}{suffix}.{ext}")).to_string_lossy().to_string()
}

/// Run a batch job across `job.files`, parallelising independent file operations
/// across CPU cores while keeping sequential ordering for continuous Bates
/// numbering (`headerFooter`) and physical print spooling (`print`).
pub(crate) fn run_batch_sync(job: BatchJob) -> Result<String, String> {
    let total = job.files.len();
    let parallel_ok = total > 1 && job.kind != "headerFooter" && job.kind != "print";

    let results: Vec<Result<String, String>> = if parallel_ok {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let n_threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(1, 6))
            .unwrap_or(2)
            .min(total);
        let next_idx = AtomicUsize::new(0);
        let mut indexed: Vec<(usize, Result<String, String>)> = std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(n_threads);
            for _ in 0..n_threads {
                let job_ref = &job;
                let idx_ref = &next_idx;
                handles.push(s.spawn(move || {
                    let mut local = Vec::new();
                    let mut dummy_bates = job_ref.bates_start.unwrap_or(1);
                    loop {
                        let i = idx_ref.fetch_add(1, Ordering::Relaxed);
                        if i >= job_ref.files.len() {
                            break;
                        }
                        let r = run_one(job_ref, &job_ref.files[i], &mut dummy_bates);
                        local.push((i, r));
                    }
                    local
                }));
            }
            let mut combined = Vec::with_capacity(total);
            for h in handles {
                if let Ok(part) = h.join() {
                    combined.extend(part);
                }
            }
            combined
        });
        indexed.sort_by_key(|(i, _)| *i);
        indexed.into_iter().map(|(_, r)| r).collect()
    } else {
        let mut bates_counter = job.bates_start.unwrap_or(1);
        job.files
            .iter()
            .map(|file| run_one(&job, file, &mut bates_counter))
            .collect()
    };

    let mut log = String::new();
    let mut ok = 0usize;
    for (i, (file, res)) in job.files.iter().zip(results.into_iter()).enumerate() {
        log.push_str(&format!("[{}/{}] {} … ", i + 1, total, file));
        match res {
            Ok(msg) => {
                log.push_str(&format!("OK {msg}\n"));
                ok += 1;
            }
            Err(e) => log.push_str(&format!("FAILED: {e}\n")),
        }
    }
    log.push_str(&format!("\nDone: {ok}/{total} succeeded."));
    Ok(log)
}

#[tauri::command]
pub async fn run_batch(job: BatchJob) -> Result<String, String> {
    crate::pdf::run_blocking(move || run_batch_sync(job)).await
}

fn expand_stamp_tokens(template: &str, file: &str, page: u32, total_pages: usize) -> String {
    let fname = Path::new(file)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let date = crate::annotate::pdf_date(now_ms());
    let ymd = if date.len() >= 10 {
        format!("{}-{}-{}", &date[2..6], &date[6..8], &date[8..10])
    } else {
        date
    };
    template
        .replace("&[Date]", &ymd)
        .replace("&[File]", &fname)
        .replace("&[Page]", &page.to_string())
        .replace("&[Pages]", &total_pages.to_string())
}

fn run_one(job: &BatchJob, file: &str, bates_counter: &mut u64) -> Result<String, String> {
    let data = std::fs::read(file).map_err(|e| format!("read: {e}"))?;
    match job.kind.as_str() {
        "stamp" => {
            let doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let pages = doc.get_pages();
            let tpl = job.stamp_text.clone().unwrap_or_else(|| "APPROVED".into());
            let mut markups = Vec::new();
            let total_pgs = pages.len();
            for &page_no in pages.keys() {
                let text = expand_stamp_tokens(&tpl, file, page_no, total_pgs);
                let w = (text.len() as f64 * 9.0 + 24.0).max(90.0);
                markups.push(Markup {
                    id: format!("batch-stamp-{}-{}", page_no, now_ms()),
                    kind: "stamp".into(),
                    page: page_no - 1,
                    points: vec![Pt { x: 36.0, y: 36.0 }],
                    text: Some(text),
                    width: Some(w),
                    height: Some(34.0),
                    color: "#c62828".into(),
                    font_size: 13.0,
                    author: "Batch".into(),
                    created_at: now_ms(),
                    modified_at: now_ms(),
                    ..Default::default()
                });
            }
            let mut payload = crate::pdf::read_xmp(&doc).map(|(p, _)| p).unwrap_or_default();
            payload.markups.extend(markups);
            let out = out_path(file, &job.output_dir, "-stamped", "pdf");
            apply_payload_and_save(doc, &out, &payload, false)?;
            Ok(format!("→ {out}"))
        }
        "flatten" => {
            let doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let payload = crate::pdf::read_xmp(&doc).map(|(p, _)| p).unwrap_or_default();
            let out = out_path(file, &job.output_dir, "-flattened", "pdf");
            crate::pdf::save_pdf_flattened_sync(None, Some(data), out.clone(), payload, job.recoverable.unwrap_or(false))?;
            Ok(format!("→ {out}"))
        }
        "unflatten" => {
            let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let (restored, _) = unflatten_doc_markups(&mut doc, None, None)?;
            if restored.is_empty() {
                return Ok("no recoverable flattened markups".into());
            }
            let mut payload = crate::pdf::read_xmp(&doc).map(|(p, _)| p).unwrap_or_default();
            let n = restored.len();
            payload.markups.extend(restored);
            let out = out_path(file, &job.output_dir, "-unflattened", "pdf");
            apply_payload_and_save(doc, &out, &payload, false)?;
            Ok(format!("restored {n} markups → {out}"))
        }
        "exportsummary" | "exportSummary" => {
            let doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let payload = crate::pdf::read_xmp(&doc).map(|(p, _)| p).unwrap_or_default();
            let fmt = job.format.clone().unwrap_or_else(|| "csv".into()).to_ascii_lowercase();
            if fmt == "pdf" {
                let fname = Path::new(file).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
                let items: Vec<SummaryMarkupItem> = payload
                    .markups
                    .iter()
                    .map(|m| SummaryMarkupItem {
                        id: m.id.clone(),
                        page: m.page,
                        page_label: (m.page + 1).to_string(),
                        label: m.label.clone(),
                        subject: m.subject.clone(),
                        kind: m.kind.clone(),
                        space: String::new(),
                        author: m.author.clone(),
                        date: crate::annotate::pdf_date(m.created_at),
                        status: m.status.clone(),
                        layer: m.layer.clone(),
                        color: m.color.clone(),
                        measurement: String::new(),
                        comment: m.text.clone().unwrap_or_default(),
                        replies: m.replies.as_ref().map(|rs| rs.iter().map(|r| format!("{}: {}", r.author, r.text)).collect()).unwrap_or_default(),
                        custom: m.custom.clone(),
                        thumbnail_data_url: None,
                        view_bbox: if !m.points.is_empty() {
                            let mut min_x = f64::INFINITY;
                            let mut min_y = f64::INFINITY;
                            let mut max_x = f64::NEG_INFINITY;
                            let mut max_y = f64::NEG_INFINITY;
                            for p in &m.points {
                                min_x = min_x.min(p.x);
                                min_y = min_y.min(p.y);
                                max_x = max_x.max(p.x);
                                max_y = max_y.max(p.y);
                            }
                            if min_x.is_finite() { Some([min_x, min_y, max_x, max_y]) } else { None }
                        } else {
                            None
                        },
                    })
                    .collect();
                let req = PdfSummaryRequest {
                    title: format!("Markup Summary — {fname}"),
                    source_file_name: fname,
                    generated_at: crate::annotate::pdf_date(now_ms()),
                    total_markups: items.len(),
                    totals_line: String::new(),
                    status_breakdown: Vec::new(),
                    items,
                    append_to_source: false,
                    include_thumbnails: false,
                    doc_key: None,
                };
                let pdf = build_summary_pdf_bytes(&req, None)?;
                let out = out_path(file, &job.output_dir, "-summary", "pdf");
                std::fs::write(&out, &pdf).map_err(|e| e.to_string())?;
                return Ok(format!("→ {out}"));
            }
            if payload.markups.is_empty() {
                return Err("no foenix markup data embedded".into());
            }
            let (content, ext) = match fmt.as_str() {
                "xml" => (summary_xml(&payload), "xml"),
                "json" => (serde_json::to_string_pretty(&payload.markups).map_err(|e| e.to_string())?, "json"),
                _ => (summary_csv(&payload), "csv"),
            };
            let out = out_path(file, &job.output_dir, "-markups", ext);
            std::fs::write(&out, content).map_err(|e| e.to_string())?;
            Ok(format!("→ {out}"))
        }
        "headerFooter" => {
            let doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let num_pages = doc.get_pages().len() as u64;
            let hdr = job.header_text.clone().unwrap_or_default();
            let ftr = job.footer_text.clone().unwrap_or_else(|| {
                if job.bates_prefix.is_some() {
                    "<<Bates>>".into()
                } else {
                    "Page <<1 of n>>".into()
                }
            });
            let spec = HeaderFooter {
                settings: "{}".into(),
                boxes: [
                    String::new(),
                    hdr,
                    String::new(),
                    String::new(),
                    String::new(),
                    ftr,
                ],
                font_family: "Helvetica".into(),
                font_size: 9.0,
                bold: false,
                italic: false,
                underline: false,
                color: "#1e293b".into(),
                margins: [24.0, 24.0, 36.0, 36.0],
                pages: Vec::new(),
                start_number: 1,
                labels: Vec::new(),
                bates: Bates {
                    prefix: job.bates_prefix.clone().unwrap_or_default(),
                    suffix: String::new(),
                    digits: 6,
                    start: *bates_counter,
                },
            };
            *bates_counter += num_pages;
            let out_bytes = apply_to_bytes(&data, &spec)?;
            let out = out_path(file, &job.output_dir, "-hf", "pdf");
            std::fs::write(&out, &out_bytes).map_err(|e| e.to_string())?;
            Ok(format!("→ {out}"))
        }
        "colorProcess" => {
            let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let pages: Vec<u32> = (0..doc.get_pages().len() as u32).collect();
            let mode = job.color_mode.clone().unwrap_or_else(|| "grayscale".into());
            let opts = ColorOptions {
                mode,
                pairs: Vec::new(),
                mask_color: Some("#ffffff".into()),
                tolerance: 0.05,
                from_color: Some("#ffffff".into()),
                to_color: Some("#1b4d8f".into()),
                scale_color: true,
                threshold: Some(0.5),
                amount: 0.0,
                process_images: true,
            };
            crate::color::process(&mut doc, &pages, &opts)?;
            let out = out_path(file, &job.output_dir, "-color", "pdf");
            std::fs::write(&out, doc_to_bytes(&mut doc)?).map_err(|e| e.to_string())?;
            Ok(format!("→ {out}"))
        }
        "rotate" => {
            let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let angle = job.rotate_angle.unwrap_or(90);
            for &pid in doc.get_pages().values() {
                let cur = crate::pdf::page_rotation(&doc, pid);
                with_dict(&mut doc, pid, |d| d.set("Rotate", (cur + angle).rem_euclid(360)));
            }
            let out = out_path(file, &job.output_dir, "-rotated", "pdf");
            std::fs::write(&out, doc_to_bytes(&mut doc)?).map_err(|e| e.to_string())?;
            Ok(format!("→ {out}"))
        }
        "crop" => {
            let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let m = job.crop_margin.unwrap_or(36.0).max(0.0);
            for &pid in doc.get_pages().values() {
                let pb = page_box(&doc, pid);
                if pb.w() > m * 2.0 + 10.0 && pb.h() > m * 2.0 + 10.0 {
                    let cb = vec![
                        Object::Real((pb.x0 + m) as f32),
                        Object::Real((pb.y0 + m) as f32),
                        Object::Real((pb.x1 - m) as f32),
                        Object::Real((pb.y1 - m) as f32),
                    ];
                    with_dict(&mut doc, pid, |d| d.set("CropBox", cb));
                }
            }
            let out = out_path(file, &job.output_dir, "-cropped", "pdf");
            std::fs::write(&out, doc_to_bytes(&mut doc)?).map_err(|e| e.to_string())?;
            Ok(format!("→ {out}"))
        }
        "reduceSize" => {
            let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let (out_bytes, rep) = reduce_doc_size(&mut doc, &ReduceSizeOptions::default())?;
            let out = out_path(file, &job.output_dir, "-optimized", "pdf");
            std::fs::write(&out, &out_bytes).map_err(|e| e.to_string())?;
            Ok(format!("{} KB → {} KB → {out}", rep.original_size / 1024, rep.new_size / 1024))
        }
        "encrypt" => {
            let req = EncryptRequest {
                user_password: job.user_password.clone().unwrap_or_default(),
                owner_password: job.owner_password.clone().unwrap_or_default(),
                allow_print: true,
                allow_modify: false,
                allow_copy: false,
                allow_annotate: false,
                allow_fill_forms: true,
            };
            let out_bytes = encrypt_pdf_bytes(&data, &req)?;
            let out = out_path(file, &job.output_dir, "-secured", "pdf");
            std::fs::write(&out, &out_bytes).map_err(|e| e.to_string())?;
            Ok(format!("→ {out}"))
        }
        "sign" => {
            let req = SignRequest {
                page: 0,
                rect: RectBox { x: 36.0, y: 36.0, w: 200.0, h: 52.0 },
                signer_name: job.signer_name.clone().unwrap_or_else(|| "Batch Signer".into()),
                reason: job.sign_reason.clone().unwrap_or_else(|| "Batch Approval".into()),
                location: String::new(),
                appearance_image: None,
                cert_path: job.cert_path.clone(),
                key_path: None,
                cert_password: job.cert_password.clone(),
                self_signed: job.cert_path.is_none(),
            };
            let out_bytes = sign_pdf_bytes(&data, &req)?;
            let out = out_path(file, &job.output_dir, "-signed", "pdf");
            std::fs::write(&out, &out_bytes).map_err(|e| e.to_string())?;
            Ok(format!("→ {out}"))
        }
        "exportPdfa" => {
            let doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let payload = crate::pdf::read_xmp(&doc).map(|(p, _)| p).unwrap_or_default();
            let title = Path::new(file).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "Document".into());
            let out_bytes = export_pdfa_bytes(&data, &payload, &title)?;
            let out = out_path(file, &job.output_dir, "-pdfa", "pdf");
            std::fs::write(&out, &out_bytes).map_err(|e| e.to_string())?;
            Ok(format!("→ {out}"))
        }
        "print" => {
            let doc = load_pdf_mem(&data).map_err(|e| format!("parse: {e}"))?;
            let payload = crate::pdf::read_xmp(&doc).map(|(p, _)| p);
            let popts = PrintJobOptions {
                markup_mode: if job.include_markups.unwrap_or(true) { "with_markups".into() } else { "document_only".into() },
                pages: Vec::new(),
                scale_mode: "actual".into(),
                scale_factor: Some(1.0),
                paper_size: None,
                tile_overlap: None,
                tile_marks: false,
                crop_view_rect: None,
                payload,
            };
            if let Some(dir) = job.output_dir.as_ref().filter(|d| !d.is_empty()) {
                let pdf = build_print_pdf_bytes(&data, &popts)?;
                let out = out_path(file, &Some(dir.clone()), "-print", "pdf");
                std::fs::write(&out, &pdf).map_err(|e| e.to_string())?;
                return Ok(format!("print PDF → {out}"));
            }
            crate::pdf::print_pdf_file_sync(None, Some(data), popts, job.printer_name.clone(), Some(1))
        }
        other => Err(format!("unknown batch kind: {other}")),
    }
}

fn summary_csv(p: &SavePayload) -> String {
    let mut s = String::from("Page,Label,Subject,Type,Author,Date,Status,Layer,Comment\r\n");
    for m in &p.markups {
        let esc = |v: &str| -> String {
            if v.contains([',', '"', '\n']) {
                format!("\"{}\"", v.replace('"', "\"\""))
            } else {
                v.to_string()
            }
        };
        s.push_str(&format!(
            "{},{},{},{},{},{},{},{},{}\r\n",
            m.page + 1,
            esc(&m.label),
            esc(&m.subject),
            esc(&m.kind),
            esc(&m.author),
            esc(&crate::annotate::pdf_date(m.created_at)),
            esc(&m.status),
            esc(&m.layer),
            esc(&m.text.clone().unwrap_or_default()),
        ));
    }
    s
}

fn summary_xml(p: &SavePayload) -> String {
    let esc = |v: &str| {
        v.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
    };
    let mut s = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<MarkupsList>\n");
    for m in &p.markups {
        s.push_str(&format!(
            "  <Markup id=\"{}\">\n    <Page>{}</Page>\n    <Label>{}</Label>\n    <Subject>{}</Subject>\n    <Type>{}</Type>\n    <Author>{}</Author>\n    <Status>{}</Status>\n    <Layer>{}</Layer>\n    <Comment>{}</Comment>\n  </Markup>\n",
            esc(&m.id),
            m.page + 1,
            esc(&m.label),
            esc(&m.subject),
            esc(&m.kind),
            esc(&m.author),
            esc(&m.status),
            esc(&m.layer),
            esc(&m.text.clone().unwrap_or_default()),
        ));
    }
    s.push_str("</MarkupsList>\n");
    s
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
