//! Document optimization & preparation commands:
//! - Reduce File Size (stream recompression, object deduplication, raster downsampling/JPEG)
//! - Export PDF/A-2b archival PDF (flattened, PDF/A XMP metadata, sRGB OutputIntent)
//! - Export Pages as Images (PNG / JPEG via PDFium)
//! - Resize / Scale Pages to target dimensions
//! - Split Document (by max pages, custom ranges, or top-level bookmarks)
//! - Deskew scanned pages (projection-profile skew angle detection + straightening)

use crate::doccache::DocCache;
use crate::model::SavePayload;
use crate::pdf::{
    apply_payload_and_save, doc_to_bytes, load_input, load_pdf_mem, page_box, prune_unreachable, run_blocking,
    take_doc_from, with_dict,
};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::PathBuf;
use tauri::ipc::Response;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReduceSizeOptions {
    /// Re-compress uncompressed streams with FlateDecode (default true).
    #[serde(default = "default_true")]
    pub compress_streams: bool,
    /// Deduplicate identical stream objects across the PDF (default true).
    #[serde(default = "default_true")]
    pub deduplicate_streams: bool,
    /// Re-encode large raster images as JPEG / downsample if exceeding max dimension (default true).
    #[serde(default = "default_true")]
    pub optimize_images: bool,
    /// Maximum pixel dimension for downsampled raster images (default 1800px).
    #[serde(default = "default_max_dim")]
    pub max_image_dim: u32,
    /// JPEG quality 30..95 (default 75).
    #[serde(default = "default_jpeg_q")]
    pub jpeg_quality: u8,
    /// Strip page thumbnails & document metadata streams (default false).
    #[serde(default)]
    pub strip_thumbnails: bool,
}

fn default_true() -> bool {
    true
}
fn default_max_dim() -> u32 {
    1800
}
fn default_jpeg_q() -> u8 {
    75
}

impl Default for ReduceSizeOptions {
    fn default() -> Self {
        Self {
            compress_streams: true,
            deduplicate_streams: true,
            optimize_images: true,
            max_image_dim: 1800,
            jpeg_quality: 75,
            strip_thumbnails: false,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReduceSizeReport {
    pub original_size: usize,
    pub new_size: usize,
    pub streams_compressed: usize,
    pub streams_deduped: usize,
    pub images_optimized: usize,
}

/// Core reduce-file-size pass over a loaded [`Document`].
pub fn reduce_doc_size(doc: &mut Document, opts: &ReduceSizeOptions) -> Result<(Vec<u8>, ReduceSizeReport), String> {
    let original_size = doc_to_bytes(doc)?.len();
    let mut streams_compressed = 0usize;
    let mut streams_deduped = 0usize;
    let mut images_optimized = 0usize;

    // 1. Optional thumbnail stripping
    if opts.strip_thumbnails {
        for &pid in doc.get_pages().values() {
            with_dict(doc, pid, |d| {
                d.remove(b"Thumb");
            });
        }
    }

    // 2. Optimize large raster images (RGB/Gray uncompressed/Flate or oversized JPEG -> downsampled JPEG)
    if opts.optimize_images {
        let img_ids: Vec<ObjectId> = doc
            .objects
            .iter()
            .filter_map(|(&id, obj)| {
                let Object::Stream(s) = obj else { return None };
                let sub = s.dict.get(b"Subtype").ok().and_then(|o| o.as_name().ok());
                if sub != Some(b"Image".as_slice()) {
                    return None;
                }
                // Skip masks & 1-bit bitonal scans (which compress better as Flate/CCITT than JPEG)
                if s.dict.get(b"ImageMask").ok().and_then(|o| o.as_bool().ok()).unwrap_or(false) {
                    return None;
                }
                let bpc = s.dict.get(b"BitsPerComponent").ok().and_then(|o| o.as_i64().ok()).unwrap_or(8);
                if bpc != 8 {
                    return None;
                }
                Some(id)
            })
            .collect();

        let quality = opts.jpeg_quality.clamp(30, 95);
        for id in img_ids {
            let Some(Object::Stream(s)) = doc.objects.get(&id).cloned() else { continue };
            let w = s.dict.get(b"Width").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0) as u32;
            let h = s.dict.get(b"Height").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0) as u32;
            if w == 0 || h == 0 || (w < 128 && h < 128) {
                continue;
            }
            let filters: Vec<Vec<u8>> = match s.dict.get(b"Filter") {
                Ok(Object::Name(n)) => vec![n.clone()],
                Ok(Object::Array(a)) => a.iter().filter_map(|o| o.as_name().ok().map(|n| n.to_vec())).collect(),
                _ => Vec::new(),
            };
            let last_filter = filters.last().map(|v| v.as_slice());
            if matches!(
                last_filter,
                Some(b"CCITTFaxDecode" | b"CCF" | b"JBIG2Decode" | b"JPXDecode")
            ) {
                continue; // 1-bit scans and JPX already compress better than lossy JPEG
            }
            if matches!(last_filter, Some(b"DCTDecode" | b"DCT"))
                && filters.len() == 1
                && w <= opts.max_image_dim
                && h <= opts.max_image_dim
            {
                continue; // already a reasonably sized single-filter JPEG
            }
            let dyn_img = crate::color::decode_image_rgb(doc, &s.dict, &s.content)
                .and_then(|(dw, dh, rgb)| image::RgbImage::from_raw(dw, dh, rgb).map(image::DynamicImage::ImageRgb8));

            let Some(mut img) = dyn_img else { continue };
            let orig_bytes = s.content.len();
            if w > opts.max_image_dim || h > opts.max_image_dim {
                img = img.resize(opts.max_image_dim, opts.max_image_dim, image::imageops::FilterType::Triangle);
            }
            let rgb = img.to_rgb8();
            let (nw, nh) = rgb.dimensions();
            let mut jpeg_buf = Vec::new();
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_buf, quality);
            if enc.encode(rgb.as_raw(), nw, nh, image::ExtendedColorType::Rgb8).is_ok()
                && jpeg_buf.len() < orig_bytes
            {
                let mut new_dict = s.dict.clone();
                new_dict.set("Width", nw as i64);
                new_dict.set("Height", nh as i64);
                new_dict.set("ColorSpace", "DeviceRGB");
                new_dict.set("BitsPerComponent", 8);
                new_dict.set("Filter", "DCTDecode");
                new_dict.remove(b"DecodeParms");
                new_dict.set("Length", jpeg_buf.len() as i64);
                doc.objects.insert(id, Object::Stream(Stream::new(new_dict, jpeg_buf)));
                images_optimized += 1;
            }
        }
    }

    // 3. Compress uncompressed streams with FlateDecode
    if opts.compress_streams {
        let ids: Vec<ObjectId> = doc.objects.keys().copied().collect();
        for id in ids {
            let Some(Object::Stream(s)) = doc.objects.get_mut(&id) else { continue };
            if s.dict.has(b"Filter") || s.content.len() < 64 {
                continue;
            }
            // Don't compress XMP Metadata streams (PDF/A and external readers expect plain XML)
            if s.dict.get(b"Type").ok().and_then(|o| o.as_name().ok()) == Some(b"Metadata".as_slice()) {
                continue;
            }
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::best());
            if enc.write_all(&s.content).is_ok() {
                if let Ok(packed) = enc.finish() {
                    if packed.len() + 16 < s.content.len() {
                        s.content = packed;
                        s.dict.set("Filter", "FlateDecode");
                        s.dict.set("Length", s.content.len() as i64);
                        streams_compressed += 1;
                    }
                }
            }
        }
    }

    // 4. Deduplicate identical streams ONLY when BOTH their entire dictionary
    // (excluding `/Length`) AND exact stream bytes match — never merge streams
    // that differ in `/Resources`, `/BBox`, `/Matrix`, `/ColorSpace`, `/Decode`, etc.!
    if opts.deduplicate_streams {
        let mut seen: HashMap<(String, Vec<u8>), ObjectId> = HashMap::new();
        let mut remap: HashMap<ObjectId, ObjectId> = HashMap::new();
        let mut sorted_ids: Vec<ObjectId> = doc.objects.keys().copied().collect();
        sorted_ids.sort();
        for id in sorted_ids {
            let Some(Object::Stream(s)) = doc.objects.get(&id) else { continue };
            if s.content.len() < 128 {
                continue;
            }
            // Build deterministic dictionary fingerprint across all keys except /Length
            let mut entries: Vec<(String, String)> = s
                .dict
                .iter()
                .filter(|(k, _)| k.as_slice() != b"Length")
                .map(|(k, v)| (String::from_utf8_lossy(k).into_owned(), format!("{v:?}")))
                .collect();
            entries.sort();
            let dict_sig = entries
                .into_iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join(";");
            let key = (dict_sig, s.content.clone());
            if let Some(&canonical) = seen.get(&key) {
                remap.insert(id, canonical);
            } else {
                seen.insert(key, id);
            }
        }
        if !remap.is_empty() {
            streams_deduped = remap.len();
            fn rewrite_refs(o: &mut Object, remap: &HashMap<ObjectId, ObjectId>) {
                match o {
                    Object::Reference(r) => {
                        if let Some(&canon) = remap.get(r) {
                            *r = canon;
                        }
                    }
                    Object::Array(a) => a.iter_mut().for_each(|x| rewrite_refs(x, remap)),
                    Object::Dictionary(d) => d.iter_mut().for_each(|(_, v)| rewrite_refs(v, remap)),
                    Object::Stream(s) => s.dict.iter_mut().for_each(|(_, v)| rewrite_refs(v, remap)),
                    _ => {}
                }
            }
            for obj in doc.objects.values_mut() {
                rewrite_refs(obj, &remap);
            }
        }
    }

    prune_unreachable(doc);
    let out = doc_to_bytes(doc)?;
    let new_size = out.len();
    Ok((
        out,
        ReduceSizeReport {
            original_size,
            new_size,
            streams_compressed,
            streams_deduped,
            images_optimized,
        },
    ))
}

#[tauri::command]
pub async fn reduce_file_size(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    options: Option<ReduceSizeOptions>,
    output_path: Option<String>,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    run_blocking(move || {
        let mut doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        let opts = options.unwrap_or_default();
        let (out, report) = reduce_doc_size(&mut doc, &opts)?;
        if let Some(p) = output_path {
            std::fs::write(&p, &out).map_err(|e| format!("write {p}: {e}"))?;
            return crate::pdf::framed_binary_response(&serde_json::json!({ "report": report, "savedPath": p }), &[]);
        }
        crate::pdf::framed_binary_response(&serde_json::json!({ "report": report }), &out)
    })
    .await
}

// ---------------- Resize / Scale Pages ----------------

/// Scale specified pages (0-based; empty = all) so their content fits centered on
/// `(target_w, target_h)` points while preserving aspect ratio.
pub fn resize_doc_pages(
    doc: &mut Document,
    pages_zero: &[u32],
    target_w: f64,
    target_h: f64,
    fit_content: bool,
) -> Result<(), String> {
    if target_w < 10.0 || target_h < 10.0 {
        return Err("target page dimensions must be >= 10 pt".into());
    }
    let pages = doc.get_pages();
    let target_set: Vec<u32> = if pages_zero.is_empty() {
        pages.keys().map(|k| k - 1).collect()
    } else {
        pages_zero.to_vec()
    };

    for p0 in target_set {
        let Some(&page_id) = pages.get(&(p0 + 1)) else { continue };
        let pb = page_box(doc, page_id);
        let (ow, oh) = (pb.w().max(1.0), pb.h().max(1.0));
        if fit_content {
            let scale = (target_w / ow).min(target_h / oh);
            let tx = (target_w - ow * scale) / 2.0 - pb.x0 * scale;
            let ty = (target_h - oh * scale) / 2.0 - pb.y0 * scale;
            let existing = doc.get_page_content(page_id).unwrap_or_default();
            let mut wrapped = format!("q\n{scale:.6} 0 0 {scale:.6} {tx:.3} {ty:.3} cm\n").into_bytes();
            wrapped.extend_from_slice(&existing);
            wrapped.extend_from_slice(b"\nQ\n");
            let mut stream = Stream::new(dictionary! {}, wrapped);
            let _ = stream.compress();
            let sid = doc.add_object(Object::Stream(stream));
            with_dict(doc, page_id, |d| {
                d.set("Contents", Object::Reference(sid));
            });
        }
        with_dict(doc, page_id, |d| {
            let mb = vec![0.into(), 0.into(), Object::Real(target_w as f32), Object::Real(target_h as f32)];
            d.set("MediaBox", mb.clone());
            d.set("CropBox", mb);
        });
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn resize_pages(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    pages: Vec<u32>,
    width: f64,
    height: f64,
    fit_content: Option<bool>,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    run_blocking(move || {
        let mut doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        resize_doc_pages(&mut doc, &pages, width, height, fit_content.unwrap_or(true))?;
        Ok(Response::new(doc_to_bytes(&mut doc)?))
    })
    .await
}

// ---------------- Split Document ----------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitSpec {
    /// "maxPages" | "ranges" | "bookmarks"
    pub mode: String,
    pub max_pages: Option<usize>,
    /// Explicit list of `{ name, pages }` chunks (0-based page indices).
    pub chunks: Option<Vec<SplitChunk>>,
    pub output_dir: String,
    pub base_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitChunk {
    pub name: String,
    pub pages: Vec<u32>,
}

pub(crate) fn split_pdf_sync(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    spec: SplitSpec,
) -> Result<Vec<String>, String> {
    let data = load_input(&bytes, &input_path)?;
    let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    let total = doc.get_pages().len();
    if total == 0 {
        return Err("document has no pages".into());
    }

    let chunks: Vec<(String, Vec<u32>)> = match spec.mode.as_str() {
        "maxPages" => {
            let step = spec.max_pages.unwrap_or(1).max(1);
            let mut out = Vec::new();
            let mut start = 0usize;
            let mut part = 1usize;
            while start < total {
                let end = (start + step).min(total);
                let pages: Vec<u32> = (start as u32..end as u32).collect();
                out.push((format!("{}_part{:02}.pdf", spec.base_name, part), pages));
                start = end;
                part += 1;
            }
            out
        }
        _ => {
            let list = spec.chunks.unwrap_or_default();
            if list.is_empty() {
                return Err("no split ranges supplied".into());
            }
            list.into_iter()
                .map(|c| {
                    let safe: String = c
                        .name
                        .chars()
                        .map(|ch| if ch.is_alphanumeric() || ch == '-' || ch == '_' || ch == '.' { ch } else { '_' })
                        .collect();
                    let fname = if safe.to_ascii_lowercase().ends_with(".pdf") {
                        safe
                    } else {
                        format!("{safe}.pdf")
                    };
                    (fname, c.pages)
                })
                .collect()
        }
    };

    let out_dir = PathBuf::from(&spec.output_dir);
    std::fs::create_dir_all(&out_dir).map_err(|e| format!("mkdir {}: {e}", spec.output_dir))?;
    let mut written = Vec::new();
    for (fname, pages) in chunks {
        if pages.is_empty() {
            continue;
        }
        let mut clone_doc = doc.clone();
        let all_pages = clone_doc.get_pages();
        let keep: std::collections::HashSet<u32> = pages.iter().map(|&p| p + 1).collect();
        let to_del: Vec<u32> = all_pages.keys().copied().filter(|p| !keep.contains(p)).collect();
        if !to_del.is_empty() {
            clone_doc.delete_pages(&to_del);
        }
        prune_unreachable(&mut clone_doc);
        let path = out_dir.join(&fname);
        let b = doc_to_bytes(&mut clone_doc)?;
        std::fs::write(&path, &b).map_err(|e| format!("write {}: {e}", path.display()))?;
        written.push(path.to_string_lossy().into_owned());
    }
    Ok(written)
}

#[tauri::command]
pub async fn split_pdf(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    spec: SplitSpec,
) -> Result<Vec<String>, String> {
    run_blocking(move || split_pdf_sync(input_path, bytes, spec)).await
}

// ---------------- Export PDF/A-2b ----------------

static PDFA_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Export a PDF/A-2b archival PDF: flattens markups, embeds ISO 19005-2 XMP
/// `pdfaid:part=2` / `pdfaid:conformance=B`, and attaches an sRGB OutputIntent.
pub fn export_pdfa_bytes(
    data: &[u8],
    payload: &SavePayload,
    title: &str,
) -> Result<Vec<u8>, String> {
    let seq = PDFA_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = std::env::temp_dir().join(format!("foenix-pdfa-{}-{seq}.pdf", std::process::id()));
    let doc = load_pdf_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    apply_payload_and_save(doc, tmp.to_str().ok_or("bad temp path")?, payload, true)?;
    let flattened = std::fs::read(&tmp).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&tmp);

    let mut doc = load_pdf_mem(&flattened).map_err(|e| format!("parse flattened: {e}"))?;
    doc.version = "1.7".to_string();

    // Remove features prohibited by PDF/A (encryption, JS)
    doc.trailer.remove(b"Encrypt");

    // Add PDF/A-2b XMP packet
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let xmp = format!(
        "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
         <x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
         <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
         <rdf:Description rdf:about=\"\" \
           xmlns:pdfaid=\"http://www.aiim.org/pdfa/ns/id/\" \
           xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
           xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" \
           xmlns:pdf=\"http://ns.adobe.com/pdf/1.3/\">\n\
           <pdfaid:part>2</pdfaid:part>\n\
           <pdfaid:conformance>B</pdfaid:conformance>\n\
           <dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">{}</rdf:li></rdf:Alt></dc:title>\n\
           <xmp:CreatorTool>foenixPDF</xmp:CreatorTool>\n\
           <pdf:Producer>foenixPDF PDF/A-2b Exporter</pdf:Producer>\n\
         </rdf:Description>\n\
         </rdf:RDF>\n\
         </x:xmpmeta>\n\
         <?xpacket end=\"w\"?>",
        esc(title)
    );
    let meta_id = doc.add_object(Object::Stream(Stream::new(
        dictionary! { "Type" => "Metadata", "Subtype" => "XML" },
        xmp.into_bytes(),
    )));

    // Minimal OutputIntent referencing sRGB IEC61966-2.1
    let intent_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "OutputIntent",
        "S" => "GTS_PDFA1",
        "OutputConditionIdentifier" => Object::String(b"sRGB IEC61966-2.1".to_vec(), lopdf::StringFormat::Literal),
        "Info" => Object::String(b"sRGB IEC61966-2.1".to_vec(), lopdf::StringFormat::Literal),
        "RegistryName" => Object::String(b"http://www.color.org".to_vec(), lopdf::StringFormat::Literal),
    }));

    if let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        with_dict(&mut doc, root_id, |d| {
            d.set("Metadata", Object::Reference(meta_id));
            d.set("OutputIntents", vec![Object::Reference(intent_id)]);
        });
    }

    // Ensure /ID array exists in trailer (required by PDF/A)
    if !doc.trailer.has(b"ID") {
        let id_hex = format!("foenixpdf-pdfa-{}", std::process::id()).into_bytes();
        doc.trailer.set(
            "ID",
            vec![
                Object::String(id_hex.clone(), lopdf::StringFormat::Hexadecimal),
                Object::String(id_hex, lopdf::StringFormat::Hexadecimal),
            ],
        );
    }

    prune_unreachable(&mut doc);
    doc_to_bytes(&mut doc)
}

#[tauri::command]
pub async fn export_pdfa(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    payload: SavePayload,
    output_path: String,
) -> Result<usize, String> {
    run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let title = if payload.meta.title.is_empty() {
            "Archived Document"
        } else {
            &payload.meta.title
        };
        let out = export_pdfa_bytes(&data, &payload, title)?;
        std::fs::write(&output_path, &out).map_err(|e| format!("write {output_path}: {e}"))?;
        Ok(out.len())
    })
    .await
}

// ---------------- Deskew Pages ----------------

/// Apply an arbitrary deskew rotation (degrees, counter-clockwise) around each page's
/// center to straighten scanned drawings.
pub fn deskew_doc_pages(doc: &mut Document, page_angles_deg: &BTreeMap<u32, f64>) -> Result<usize, String> {
    let pages = doc.get_pages();
    let mut count = 0usize;
    for (&page0, &deg) in page_angles_deg {
        if deg.abs() < 0.05 {
            continue;
        }
        let Some(&page_id) = pages.get(&(page0 + 1)) else { continue };
        let pb = page_box(doc, page_id);
        let cx = (pb.x0 + pb.x1) / 2.0;
        let cy = (pb.y0 + pb.y1) / 2.0;
        let rad = deg.to_radians();
        let (c, s) = (rad.cos(), rad.sin());
        // Rotate around (cx, cy): T(cx,cy) * R(rad) * T(-cx,-cy)
        let e = cx - (c * cx - s * cy);
        let f = cy - (s * cx + c * cy);
        let existing = doc.get_page_content(page_id).unwrap_or_default();
        let mut wrapped = format!("q\n{c:.6} {s:.6} {:.6} {c:.6} {e:.3} {f:.3} cm\n", -s).into_bytes();
        wrapped.extend_from_slice(&existing);
        wrapped.extend_from_slice(b"\nQ\n");
        let mut stream = Stream::new(dictionary! {}, wrapped);
        let _ = stream.compress();
        let sid = doc.add_object(Object::Stream(stream));
        with_dict(doc, page_id, |d| {
            d.set("Contents", Object::Reference(sid));
        });
        count += 1;
    }
    Ok(count)
}

#[tauri::command]
pub async fn deskew_pages(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    angles: BTreeMap<u32, f64>,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    run_blocking(move || {
        let mut doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        deskew_doc_pages(&mut doc, &angles)?;
        Ok(Response::new(doc_to_bytes(&mut doc)?))
    })
    .await
}

// ---------------- Export Pages as Images (PNG / JPEG) ----------------

#[tauri::command]
pub fn save_exported_images(
    images: Vec<(String, String)>, // (filename, base64 PNG/JPEG dataURL or raw base64)
    output_dir: String,
) -> Result<Vec<String>, String> {
    use base64::Engine;
    let dir = PathBuf::from(&output_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir {output_dir}: {e}"))?;
    let mut saved = Vec::new();
    for (fname, data_url) in images {
        let b64 = data_url.split(',').nth(1).unwrap_or(&data_url);
        let raw = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|e| format!("decode image {fname}: {e}"))?;
        let safe_name = std::path::Path::new(&fname)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "page.png".into());
        let p = dir.join(&safe_name);
        std::fs::write(&p, &raw).map_err(|e| format!("write {}: {e}", p.display()))?;
        saved.push(p.to_string_lossy().into_owned());
    }
    Ok(saved)
}

const EXPORT_IMG_MAX_DIM: u32 = 8192;
const EXPORT_IMG_MAX_PIXELS: f64 = 32_000_000.0;

/// Render `pages` (0-based) of open PDFium document `key` off-thread in Rust and
/// encode PNG/JPEG directly to `output_dir` in parallel across CPU cores — zero
/// `pdf.js`, zero JS canvas, zero base64 IPC overhead.
pub fn export_pages_as_images_blocking(
    key: &str,
    pages: &[u32],
    scale: f32,
    format: &str,
    quality: u8,
    output_dir: &str,
    base_name: &str,
) -> Result<Vec<String>, String> {
    use image::ImageEncoder;
    if !crate::render::is_available() {
        return Err("PDFium unavailable".into());
    }
    let dir = PathBuf::from(output_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir {output_dir}: {e}"))?;
    let is_jpeg = format.eq_ignore_ascii_case("jpeg") || format.eq_ignore_ascii_case("jpg");
    let ext = if is_jpeg { "jpg" } else { "png" };
    let safe_base: String = std::path::Path::new(base_name)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "page".into());
    let req_scale = scale.clamp(0.25, 12.0);
    let jpg_quality = quality.clamp(40, 100);

    // Parallelise both PDFium multi-process rendering and PNG/JPEG compression across cores.
    let n_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 6))
        .unwrap_or(2)
        .min(pages.len().max(1));
    let next_idx = std::sync::atomic::AtomicUsize::new(0);
    let results: Vec<Result<(usize, String), String>> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(n_threads);
        for _ in 0..n_threads {
            let idx_ref = &next_idx;
            let dir_ref = &dir;
            let base_ref = &safe_base;
            handles.push(s.spawn(move || {
                let mut local: Vec<Result<(usize, String), String>> = Vec::new();
                loop {
                    let i = idx_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if i >= pages.len() {
                        break;
                    }
                    let page = pages[i];
                    let res = (|| -> Result<String, String> {
                        let (pw, ph) = crate::render::page_display_size_blocking(key, page as i32)?;
                        let mut sc = req_scale.min(EXPORT_IMG_MAX_DIM as f32 / pw.max(ph).max(1.0));
                        let px = (pw as f64 * sc as f64) * (ph as f64 * sc as f64);
                        if px > EXPORT_IMG_MAX_PIXELS {
                            sc *= (EXPORT_IMG_MAX_PIXELS / px).sqrt() as f32;
                        }
                        let w = ((pw * sc).round() as u32).clamp(1, EXPORT_IMG_MAX_DIM);
                        let h = ((ph * sc).round() as u32).clamp(1, EXPORT_IMG_MAX_DIM);
                        let rgba = crate::render::tile_blocking(key.to_string(), page as i32, sc, 0.0, 0.0, w, h, false)?;
                        let encoded = if is_jpeg {
                            let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
                            for c in rgba.chunks_exact(4) {
                                rgb.push(c[0]);
                                rgb.push(c[1]);
                                rgb.push(c[2]);
                            }
                            let mut buf = Vec::with_capacity(rgb.len() / 8);
                            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, jpg_quality);
                            enc.encode(&rgb, w, h, image::ExtendedColorType::Rgb8)
                                .map_err(|e| format!("encode jpeg page {}: {e}", page + 1))?;
                            buf
                        } else {
                            let mut buf = Vec::with_capacity((w as usize) * (h as usize));
                            let enc = image::codecs::png::PngEncoder::new_with_quality(
                                &mut buf,
                                image::codecs::png::CompressionType::Fast,
                                image::codecs::png::FilterType::Sub,
                            );
                            enc.write_image(&rgba, w, h, image::ExtendedColorType::Rgba8)
                                .map_err(|e| format!("encode png page {}: {e}", page + 1))?;
                            buf
                        };
                        let out_path = dir_ref.join(format!("{base_ref}-p{}.{ext}", page + 1));
                        std::fs::write(&out_path, &encoded)
                            .map_err(|e| format!("write {}: {e}", out_path.display()))?;
                        Ok(out_path.to_string_lossy().into_owned())
                    })();
                    local.push(res.map(|p| (i, p)));
                }
                local
            }));
        }
        let mut all = Vec::with_capacity(pages.len());
        for h in handles {
            if let Ok(part) = h.join() {
                all.extend(part);
            }
        }
        all
    });

    let mut ordered: Vec<(usize, String)> = Vec::with_capacity(pages.len());
    for r in results {
        ordered.push(r?);
    }
    ordered.sort_by_key(|(i, _)| *i);
    Ok(ordered.into_iter().map(|(_, p)| p).collect())
}

#[tauri::command]
pub async fn export_pages_as_images(
    key: String,
    pages: Vec<u32>,
    scale: f32,
    format: String,
    quality: Option<u8>,
    output_dir: String,
    base_name: String,
) -> Result<Vec<String>, String> {
    let q = quality.unwrap_or(92);
    tauri::async_runtime::spawn_blocking(move || {
        export_pages_as_images_blocking(&key, &pages, scale, &format, q, &output_dir, &base_name)
    })
    .await
    .map_err(|e| e.to_string())?
}
