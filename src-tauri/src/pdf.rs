//! PDF engine commands: open/save with annotation layer, page operations,
//! merging and slip-sheeting, built on lopdf.

use crate::annotate::{add_image_xobject, pdf_date, FontSet, Painter};
use crate::doccache::{DocCache, CACHE_MISS};
use crate::model::{pdf_text, SavePayload};
use base64::Engine;
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream, StringFormat};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Write;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::ipc::Response;

/// Prefix for resolving an open PDFium document's in-memory bytes directly in
/// Rust without shipping them back over IPC.
pub(crate) const MEM_DOC_PREFIX: &str = "foenix-mem://";
/// Prefix for one-shot raw binary payloads staged via `stage_binary`.
pub(crate) const STAGE_DOC_PREFIX: &str = "foenix-stage://";

static STAGED: OnceLock<Mutex<HashMap<String, Vec<u8>>>> = OnceLock::new();
static STAGE_SEQ: AtomicU64 = AtomicU64::new(1);

fn staged_map() -> &'static Mutex<HashMap<String, Vec<u8>>> {
    STAGED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn percent_decode_utf8(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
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

/// Receive a raw binary PDF buffer over Tauri's binary IPC body (zero JSON
/// array serialisation) and return a one-shot `foenix-stage://<id>` token for
/// any engine command's `input_path`/`path` argument.
#[tauri::command]
pub fn stage_binary(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => return Err("stage_binary expects raw binary body".into()),
    };
    let id = STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let token = format!("{STAGE_DOC_PREFIX}{id}");
    let mut map = staged_map().lock().map_err(|_| "stage lock poisoned".to_string())?;
    // Cap stale unconsumed entries so aborted calls can never leak unbounded RAM.
    if map.len() >= 16 {
        map.clear();
    }
    map.insert(token.clone(), data);
    Ok(token)
}

/// Write raw binary bytes straight to disk without JSON integer-array overhead.
/// Target path is passed in the percent-encoded UTF-8 `x-path` header.
#[tauri::command]
pub fn write_file_bytes_raw(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let raw_hdr = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing x-path header".to_string())?;
    let path = percent_decode_utf8(raw_hdr);
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.as_slice(),
        _ => return Err("write_file_bytes_raw expects raw binary body".into()),
    };
    std::fs::write(&path, data).map_err(|e| format!("write {path}: {e}"))
}

pub(crate) fn load_input(bytes: &Option<Vec<u8>>, path: &Option<String>) -> Result<Vec<u8>, String> {
    if let Some(b) = bytes {
        return Ok(b.clone());
    }
    if let Some(p) = path {
        if let Some(key) = p.strip_prefix(MEM_DOC_PREFIX) {
            return crate::render::doc_bytes_blocking(key).map(|arc| (*arc).clone());
        }
        if let Some(vid) = p.strip_prefix(crate::vault::VAULT_DOC_PREFIX) {
            return crate::vault::get(vid)
                .map(|arc| (*arc).clone())
                .ok_or_else(|| format!("vault entry {p} not found or already released"));
        }
        if p.starts_with(STAGE_DOC_PREFIX) {
            let mut map = staged_map().lock().map_err(|_| "stage lock poisoned".to_string())?;
            return map
                .remove(p)
                .ok_or_else(|| format!("staged binary {p} expired or already consumed"));
        }
        return std::fs::read(p).map_err(|e| format!("read {p}: {e}"));
    }
    Err("no input (path or bytes required)".into())
}

/// Parse a PDF from bytes, recovering streams that lopdf's strict `endstream`
/// check silently demoted to bare dictionaries.
///
/// lopdf 0.36's stream parser reads `/Length` bytes, skips at most one EOL,
/// and then requires `endstream` immediately; when that fails it backtracks to
/// the dictionary parser and drops the stream payload altogether without error.
/// Real PDF writers — notably external AEC PDF Library 18, which writes `\n\n`
/// before `endstream` on image XObjects — trigger this on valid files, turning
/// image/form streams into dataless dictionaries so snapshots capture empty
/// boxes and saves strip those images out of the file.
pub fn load_pdf_mem(data: &[u8]) -> Result<Document, lopdf::Error> {
    let mut doc = Document::load_mem(data)?;
    repair_dropped_streams(&mut doc, data);
    Ok(doc)
}

fn is_pdf_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | 0x0C | 0x00)
}

fn is_pdf_delim(b: u8) -> bool {
    matches!(b, b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%')
}

fn skip_ws_and_comments(data: &[u8], mut i: usize) -> usize {
    while i < data.len() {
        if is_pdf_ws(data[i]) {
            i += 1;
        } else if data[i] == b'%' {
            i += 1;
            while i < data.len() && data[i] != b'\n' && data[i] != b'\r' {
                i += 1;
            }
        } else {
            break;
        }
    }
    i
}

fn matches_keyword(data: &[u8], pos: usize, kw: &[u8]) -> bool {
    let Some(tail) = data.get(pos..) else {
        return false;
    };
    if !tail.starts_with(kw) {
        return false;
    }
    match tail.get(kw.len()) {
        None => true,
        Some(&b) => is_pdf_ws(b) || is_pdf_delim(b),
    }
}

fn parse_ascii_u64(data: &[u8], start: usize) -> Option<(u64, usize)> {
    let mut i = start;
    while i < data.len() && data[i].is_ascii_digit() {
        i += 1;
    }
    if i == start {
        return None;
    }
    let s = std::str::from_utf8(&data[start..i]).ok()?;
    Some((s.parse::<u64>().ok()?, i))
}

/// Walk from the opening `<<` of a PDF dictionary to the byte immediately after
/// its matching `>>`, respecting nested dictionaries, literal strings, hex
/// strings and comments.
fn skip_pdf_dict(data: &[u8], start: usize) -> Option<usize> {
    if !data.get(start..).is_some_and(|s| s.starts_with(b"<<")) {
        return None;
    }
    let mut i = start + 2;
    let mut depth: usize = 1;
    while i < data.len() {
        match data[i] {
            b'%' => {
                i += 1;
                while i < data.len() && data[i] != b'\n' && data[i] != b'\r' {
                    i += 1;
                }
            }
            b'(' => {
                i += 1;
                let mut pdepth: usize = 1;
                while i < data.len() && pdepth > 0 {
                    match data[i] {
                        b'\\' => i = (i + 2).min(data.len()),
                        b'(' => {
                            pdepth += 1;
                            i += 1;
                        }
                        b')' => {
                            pdepth -= 1;
                            i += 1;
                        }
                        _ => i += 1,
                    }
                }
            }
            b'<' => {
                if data.get(i + 1) == Some(&b'<') {
                    depth += 1;
                    i += 2;
                } else {
                    // hex string `<...>`
                    i += 1;
                    while i < data.len() && data[i] != b'>' {
                        i += 1;
                    }
                    if i < data.len() {
                        i += 1;
                    }
                }
            }
            b'>' if data.get(i + 1) == Some(&b'>') => {
                depth -= 1;
                i += 2;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => i += 1,
        }
    }
    None
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Given an indirect object at `offset` in `data` that lopdf parsed as a bare
/// dictionary, recover its raw stream bytes if `>>` is actually followed by
/// `stream <eol> ... endstream`.
fn recover_stream_bytes(data: &[u8], offset: usize, id: ObjectId, declared_len: Option<usize>) -> Option<Vec<u8>> {
    if offset >= data.len() {
        return None;
    }
    let mut i = skip_ws_and_comments(data, offset);
    let (obj_num, next) = parse_ascii_u64(data, i)?;
    if obj_num != id.0 as u64 {
        return None;
    }
    i = skip_ws_and_comments(data, next);
    let (gen_num, next) = parse_ascii_u64(data, i)?;
    if gen_num != id.1 as u64 {
        return None;
    }
    i = skip_ws_and_comments(data, next);
    if !matches_keyword(data, i, b"obj") {
        return None;
    }
    i = skip_ws_and_comments(data, i + 3);
    i = skip_pdf_dict(data, i)?;
    i = skip_ws_and_comments(data, i);
    if !data.get(i..).is_some_and(|s| s.starts_with(b"stream")) {
        return None;
    }
    i += 6;
    while i < data.len() && (data[i] == b' ' || data[i] == b'\t') {
        i += 1;
    }
    if data.get(i..).is_some_and(|s| s.starts_with(b"\r\n")) {
        i += 2;
    } else if matches!(data.get(i), Some(b'\n' | b'\r')) {
        i += 1;
    } else {
        return None;
    }
    let s_start = i;

    // Primary path: `/Length` lands on ASCII whitespace/EOL(s) followed by
    // `endstream`. Only space/tab/CR/LF are skipped (never NUL, which can be
    // binary stream payload).
    if let Some(len) = declared_len {
        if let Some(end) = s_start.checked_add(len) {
            if end <= data.len() {
                let mut after = end;
                while after < data.len() && matches!(data[after], b' ' | b'\t' | b'\r' | b'\n') {
                    after += 1;
                }
                if matches_keyword(data, after, b"endstream") {
                    return Some(data[s_start..end].to_vec());
                }
            }
        }
    }

    // Fallback when `/Length` itself is inaccurate or missing: locate
    // `endstream` followed by `endobj` and trim the single EOL before it.
    let mut search = s_start;
    while let Some(rel) = find_subslice(&data[search..], b"endstream") {
        let es = search + rel;
        if matches_keyword(data, es, b"endstream") {
            let after_es = skip_ws_and_comments(data, es + 9);
            if matches_keyword(data, after_es, b"endobj") {
                let mut end = es;
                if end >= s_start + 2 && &data[end - 2..end] == b"\r\n" {
                    end -= 2;
                } else if end > s_start && (data[end - 1] == b'\n' || data[end - 1] == b'\r') {
                    end -= 1;
                }
                return Some(data[s_start..end].to_vec());
            }
        }
        search = es + 1;
    }
    None
}

fn could_be_dropped_stream(dict: &Dictionary) -> bool {
    if dict.has(b"Length") || dict.has(b"Filter") {
        return true;
    }
    let subtype = dict.get(b"Subtype").ok().and_then(|o| o.as_name().ok());
    subtype == Some(b"Image".as_slice()) || subtype == Some(b"Form".as_slice())
}

fn repair_dropped_streams(doc: &mut Document, data: &[u8]) {
    // Raw stream bytes in an encrypted file are still ciphertext; do not splice
    // them into an unencrypted Stream object.
    if doc.trailer.has(b"Encrypt") || doc.encryption_state.is_some() {
        return;
    }
    let mut repaired: Vec<(ObjectId, Stream)> = Vec::new();
    for (&id, obj) in &doc.objects {
        let Object::Dictionary(dict) = obj else { continue };
        if !could_be_dropped_stream(dict) {
            continue;
        }
        let Some(lopdf::xref::XrefEntry::Normal { offset, generation }) = doc.reference_table.entries.get(&id.0) else {
            continue;
        };
        if *generation != id.1 {
            continue;
        }
        let declared = match dict.get(b"Length") {
            Ok(Object::Integer(n)) if *n >= 0 => Some(*n as usize),
            Ok(Object::Reference(rid)) => match doc.get_object(*rid) {
                Ok(Object::Integer(n)) if *n >= 0 => Some(*n as usize),
                _ => None,
            },
            _ => None,
        };
        if let Some(content) = recover_stream_bytes(data, *offset as usize, id, declared) {
            let mut d = dict.clone();
            d.set("Length", Object::Integer(content.len() as i64));
            repaired.push((id, Stream::new(d, content)));
        }
    }
    for (id, stream) in repaired {
        doc.objects.insert(id, Object::Stream(stream));
    }
}

/// The document an interactive content command should work on.
///
/// Tries the cache first: a hit is the fast path the content tools exist on,
/// because it means the frontend sent a key instead of the whole file and
/// nothing had to be parsed. A miss with no bytes and no path is answered with
/// [`CACHE_MISS`], which the frontend retries with the bytes attached.
///
/// The bytes are read straight into `load_mem` rather than through
/// [`load_input`], which clones them — on the files this is used with that clone
/// is tens of megabytes for nothing.
/// Run a CPU/IO-heavy closure on Tokio's blocking worker pool so Tauri's main
/// UI/IPC thread never stalls during PDF parsing, writing, flattening, or search.
pub(crate) async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("worker task failed: {e}"))?
}

/// Pack a JSON metadata header + raw binary PDF payload into a single binary
/// `tauri::ipc::Response` (`[header_len: u32 LE][header JSON][body bytes]`),
/// avoiding multi-hundred-MB JSON integer arrays over IPC.
pub(crate) fn framed_binary_response<T: serde::Serialize>(header: &T, body: &[u8]) -> Result<Response, String> {
    let hdr = serde_json::to_vec(header).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(4 + hdr.len() + body.len());
    out.extend_from_slice(&(hdr.len() as u32).to_le_bytes());
    out.extend_from_slice(&hdr);
    out.extend_from_slice(body);
    Ok(Response::new(out))
}

/// Resolve a `Document` inside a blocking worker from an optional pre-fetched
/// cache entry, RAM PDFium bytes, raw bytes, or disk path.
pub(crate) fn take_doc_from(
    cached: Option<Document>,
    doc_key: &Option<String>,
    bytes: &Option<Vec<u8>>,
    path: &Option<String>,
) -> Result<Document, String> {
    if let Some(d) = cached {
        return Ok(d);
    }
    if let Some(k) = doc_key {
        // Zero-copy RAM fallback: PDFium already holds the exact document bytes in Rust!
        if bytes.is_none() && path.is_none() {
            if let Ok(arc) = crate::render::doc_bytes_blocking(k) {
                return load_pdf_mem(&arc).map_err(|e| format!("parse pdf: {e}"));
            }
        }
    }
    if let Some(b) = bytes {
        return load_pdf_mem(b).map_err(|e| format!("parse pdf: {e}"));
    }
    if let Some(p) = path {
        if let Some(key) = p.strip_prefix(MEM_DOC_PREFIX) {
            let arc = crate::render::doc_bytes_blocking(key)?;
            return load_pdf_mem(&arc).map_err(|e| format!("parse pdf: {e}"));
        }
        if let Some(vid) = p.strip_prefix(crate::vault::VAULT_DOC_PREFIX) {
            let arc = crate::vault::get(vid)
                .ok_or_else(|| format!("vault entry {p} not found or already released"))?;
            return load_pdf_mem(&arc).map_err(|e| format!("parse pdf: {e}"));
        }
        if p.starts_with(STAGE_DOC_PREFIX) {
            let data = load_input(&None, path)?;
            return load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"));
        }
        let data = std::fs::read(p).map_err(|e| format!("read {p}: {e}"))?;
        return load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"));
    }
    Err(CACHE_MISS.into())
}

pub(crate) fn take_doc(
    cache: &DocCache,
    doc_key: &Option<String>,
    bytes: &Option<Vec<u8>>,
    path: &Option<String>,
) -> Result<Document, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    take_doc_from(cached, doc_key, bytes, path)
}

/// Strip our own annotations and serialise `doc` inside a blocking worker,
/// returning `(bytes, doc)` so the async command can store `doc` in `DocCache`.
fn finish_bytes(mut doc: Document) -> Result<(Vec<u8>, Document), String> {
    // Content and page rewrites hand their bytes straight to pdf.js, so they go
    // out without our annotations for the same reason `strip_for_view` exists —
    // and for free here, since the document is being serialised anyway.
    let pages = doc.get_pages();
    if drop_our_annots(&mut doc, &pages, &BTreeSet::new()) > 0 {
        prune_unreachable(&mut doc);
    }
    let out = doc_to_bytes(&mut doc)?;
    Ok((out, doc))
}

pub(crate) fn doc_to_bytes(doc: &mut Document) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    doc.save_to(&mut out).map_err(|e| format!("save: {e}"))?;
    Ok(out)
}

/// Drop every object that nothing reachable from the trailer refers to.
///
/// lopdf writes out every object it holds, wanted or not, and a rewrite leaves
/// plenty behind: the annotations and appearance streams `drop_our_annots`
/// unhooks, the fonts those streams embedded — a subset of an installed face is
/// tens of KB, and every save embedded fresh ones — and the previous XMP packet
/// and `/Info`. All of it was written out again by every save after, so a file
/// grew by that much each time it was saved, edits or none.
///
/// A plain walk, not lopdf's `prune_objects`, whose `Vec::contains` makes it
/// quadratic in the object count of a drawing set. Object numbers are kept, so
/// a cached parse of the same document stays valid. Stream contents are not
/// read: a content stream names its resources, it never refers to an object.
pub(crate) fn prune_unreachable(doc: &mut Document) {
    use std::collections::HashSet;
    fn walk(o: &Object, seen: &mut HashSet<ObjectId>, todo: &mut Vec<ObjectId>) {
        match o {
            Object::Reference(id) => {
                if seen.insert(*id) {
                    todo.push(*id);
                }
            }
            Object::Array(a) => a.iter().for_each(|x| walk(x, seen, todo)),
            Object::Dictionary(d) => d.iter().for_each(|(_, v)| walk(v, seen, todo)),
            Object::Stream(s) => s.dict.iter().for_each(|(_, v)| walk(v, seen, todo)),
            _ => {}
        }
    }
    // with no catalog to start from there is no telling what is in use
    match doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        Ok(root) if doc.objects.contains_key(&root) => {}
        _ => return,
    }
    let mut seen = HashSet::new();
    let mut todo = Vec::new();
    for (_, v) in doc.trailer.iter() {
        walk(v, &mut seen, &mut todo);
    }
    while let Some(id) = todo.pop() {
        if let Some(o) = doc.objects.get(&id) {
            walk(o, &mut seen, &mut todo);
        }
    }
    doc.objects.retain(|id, _| seen.contains(id));
}

/// A page content stream, Flate-compressed.
///
/// Every rewrite of a page's content goes through here. Operator text is highly
/// repetitive and compresses several times over — on the files this was built
/// against, page 1 of the sample CAD sheet is 348KB stored against 1.36MB decoded, and page
/// 1 of a 296-page CAD drawing set is 29KB against 280KB. Storing the rewrite raw
/// does not just make one file bigger: the inflated stream is parsed, saved,
/// shipped over IPC and re-read by pdf.js on every operation after it, so a
/// second erase on the same page starts from an already-bloated page and the
/// tool gets steadily slower the more it is used.
///
/// Deliberately not `Stream::compress`, which is hard-wired to
/// `Compression::best`. On that 1.36MB stream, level 9 takes 200ms and lands on
/// 345,500 bytes while the default level takes 58ms and lands on 345,312 — the
/// top level is three and a half times the work for nothing, and this runs
/// inside a gesture the user is waiting on.
pub(crate) fn content_stream(content: Vec<u8>) -> Stream {
    use std::io::Write as _;
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    // An uncompressed stream is still a valid one, and so is one that compressed
    // to no gain, so either failure just stores the operators as they are.
    let packed = enc.write_all(&content).and_then(|_| enc.finish()).ok().filter(|z| z.len() < content.len());
    match packed {
        Some(z) => Stream::new(dictionary! { "Filter" => "FlateDecode" }, z),
        None => Stream::new(dictionary! {}, content),
    }
}

/// Result of [`open_pdf_file`]: single-pass disk-direct open into PDFium + DocCache.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPdfResult {
    pub locked: bool,
    pub byte_length: usize,
    pub doc_info: Option<crate::render_query::NativeDocInfo>,
    pub payload: Option<SavePayload>,
    pub imported_markups: Vec<crate::model::Markup>,
    pub imported_annot_nms: Vec<String>,
    pub imported_scales: Vec<serde_json::Value>,
    pub form_fields: Vec<crate::forms::PdfFormField>,
    pub stripped: bool,
}

/// Core single-pass file open: reads `path` ONCE, parses ONCE with `lopdf`,
/// checks encryption, extracts XMP + external markups + AcroForm fields + page
/// rotations/OCGs, strips adopted annotations ONCE, opens cleaned bytes directly
/// into PDFium under `key` (zero IPC byte copy), and returns the parsed `Document`
/// for `DocCache`.
pub(crate) fn open_pdf_file_inner(key: &str, path: &str) -> Result<(OpenPdfResult, Option<Document>), String> {
    if !crate::render::is_available() {
        return Err("PDFium unavailable".into());
    }
    let raw_bytes = std::fs::read(path).map_err(|e| format!("read {path}: {e}"))?;
    let byte_length = raw_bytes.len();
    let mut doc = load_pdf_mem(&raw_bytes).map_err(|e| format!("parse pdf: {e}"))?;

    if doc.is_encrypted() {
        let empty_ok = doc.authenticate_password("").is_ok();
        if !empty_ok {
            return Ok((
                OpenPdfResult {
                    locked: true,
                    byte_length,
                    doc_info: None,
                    payload: None,
                    imported_markups: Vec::new(),
                    imported_annot_nms: Vec::new(),
                    imported_scales: Vec::new(),
                    form_fields: Vec::new(),
                    stripped: false,
                },
                None,
            ));
        }
    }

    let encrypted = doc.is_encrypted();
    let (payload, imported_markups, imported_annot_nms, imported_scales, form_fields, rots, ocgs, stripped, cleaned_bytes) =
        if encrypted {
            (None, Vec::new(), Vec::new(), Vec::new(), Vec::new(), None, Vec::new(), false, raw_bytes)
        } else {
            let payload = read_xmp(&doc).map(|(p, _)| p);
            let existing_ids: BTreeSet<String> = payload
                .as_ref()
                .map(|p| p.markups.iter().map(|m| m.id.clone()).collect())
                .unwrap_or_default();
            let ext = crate::import_annots::import_external_markups_from_doc(&doc, &existing_ids);
            let form_fields = crate::forms::extract_form_fields(&doc);
            let (rots, ocgs) = crate::render_query::extract_rotations_and_ocgs_from_doc(&doc);

            let pages = doc.get_pages();
            let removed_ours = drop_our_annots(&mut doc, &pages, &BTreeSet::new());
            let removed_ext = if !ext.markups.is_empty() {
                crate::import_annots::strip_external_markup_annots_in_doc(&mut doc)
            } else {
                0
            };
            let stripped = removed_ours > 0 || removed_ext > 0;
            let cleaned_bytes = if stripped {
                if removed_ours > 0 && removed_ext == 0 {
                    prune_unreachable(&mut doc);
                }
                doc_to_bytes(&mut doc)?
            } else {
                raw_bytes
            };
            (
                payload,
                ext.markups,
                ext.imported_nms,
                ext.scales,
                form_fields,
                rots,
                ocgs,
                stripped,
                cleaned_bytes,
            )
        };

    let _num_pages = crate::render::open_blocking(key.to_string(), cleaned_bytes)?;
    let doc_info = match crate::render::doc_info_pre_blocking(key.to_string(), rots, ocgs) {
        Ok(info) => info,
        Err(e) => {
            crate::render::close_blocking(key.to_string());
            return Err(e);
        }
    };

    Ok((
        OpenPdfResult {
            locked: false,
            byte_length,
            doc_info: Some(doc_info),
            payload,
            imported_markups,
            imported_annot_nms,
            imported_scales,
            form_fields,
            stripped,
        },
        if encrypted { None } else { Some(doc) },
    ))
}

/// Result of [`open_pdf_fast`]: instant PDFium-only open (0 `lopdf` parse).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPdfFastResult {
    pub locked: bool,
    pub byte_length: usize,
    pub doc_info: Option<crate::render_query::NativeDocInfo>,
}

/// Result of [`hydrate_pdf_file`]: deferred background `lopdf` inspection
/// (XMP markups, external PDF markups, AcroForm fields, rotations, OCGs, and
/// in-place view-copy annotation stripping).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HydratePdfResult {
    pub payload: Option<SavePayload>,
    pub imported_markups: Vec<crate::model::Markup>,
    pub imported_annot_nms: Vec<String>,
    pub imported_scales: Vec<serde_json::Value>,
    pub form_fields: Vec<crate::forms::PdfFormField>,
    pub page_rotations: Option<Vec<i32>>,
    pub ocgs: Vec<crate::render_query::NativeOcg>,
    pub outline: Option<Vec<crate::render_query::NativeBookmark>>,
    pub stripped: bool,
    pub stripped_pages: Vec<u32>,
}

/// Instant lazy PDFium-first open: opens `path` directly via
/// `FPDF_LoadCustomDocument` (reads ONLY trailer/xref/page 0 — 0 full-file read,
/// 0 `lopdf` parse), pre-warms page 0, optionally starts rasterising Page 0
/// speculatively while React mounts, and returns `NativeDocInfo`.
pub(crate) fn open_pdf_fast_inner(
    key: &str,
    path: &str,
    prefetch: Option<crate::render::OpenPrefetchHint>,
) -> Result<OpenPdfFastResult, String> {
    if !crate::render::is_available() {
        return Err("PDFium unavailable".into());
    }
    match crate::render::open_fast_path_blocking(key.to_string(), std::path::PathBuf::from(path), prefetch)? {
        crate::render::OpenFastOutcome::Locked { byte_length } => Ok(OpenPdfFastResult {
            locked: true,
            byte_length,
            doc_info: None,
        }),
        crate::render::OpenFastOutcome::Opened { info, byte_length } => Ok(OpenPdfFastResult {
            locked: false,
            byte_length,
            doc_info: Some(info),
        }),
    }
}

/// Background hydration after [`open_pdf_fast`]: borrows the bytes PDFium
/// already holds in RAM (zero second disk read), parses once with `lopdf`,
/// extracts XMP + external markups + forms + exact rotations/OCGs, strips
/// adopted annotations in-place via `render::swap_bytes_blocking` if any were
/// present, and returns the parsed `Document` for `DocCache`.
pub(crate) fn hydrate_pdf_file_inner(key: &str) -> Result<(HydratePdfResult, Option<Document>), String> {
    let raw_bytes = crate::render::doc_bytes_blocking(key)?;
    let mut doc = load_pdf_mem(&raw_bytes).map_err(|e| format!("parse pdf: {e}"))?;

    if doc.is_encrypted() && doc.authenticate_password("").is_err() {
        return Ok((
            HydratePdfResult {
                payload: None,
                imported_markups: Vec::new(),
                imported_annot_nms: Vec::new(),
                imported_scales: Vec::new(),
                form_fields: Vec::new(),
                page_rotations: None,
                ocgs: Vec::new(),
                outline: None,
                stripped: false,
                stripped_pages: Vec::new(),
            },
            None,
        ));
    }

    if doc.is_encrypted() {
        return Ok((
            HydratePdfResult {
                payload: None,
                imported_markups: Vec::new(),
                imported_annot_nms: Vec::new(),
                imported_scales: Vec::new(),
                form_fields: Vec::new(),
                page_rotations: None,
                ocgs: Vec::new(),
                outline: None,
                stripped: false,
                stripped_pages: Vec::new(),
            },
            None,
        ));
    }

    let payload = read_xmp(&doc).map(|(p, _)| p);
    let existing_ids: BTreeSet<String> = payload
        .as_ref()
        .map(|p| p.markups.iter().map(|m| m.id.clone()).collect())
        .unwrap_or_default();
    let ext = crate::import_annots::import_external_markups_from_doc(&doc, &existing_ids);
    let form_fields = crate::forms::extract_form_fields(&doc);
    let (rots, ocgs) = crate::render_query::extract_rotations_and_ocgs_from_doc(&doc);

    let pages = doc.get_pages();
    let id_to_idx: HashMap<ObjectId, u32> = pages
        .iter()
        .filter_map(|(&pnum, &pid)| pnum.checked_sub(1).map(|idx| (pid, idx)))
        .collect();
    let (removed_ours, touched_ours) = drop_our_annots_except(
        &mut doc,
        &pages,
        &BTreeSet::new(),
        &std::collections::HashSet::new(),
    );
    let (removed_ext, touched_ext) = if !ext.markups.is_empty() {
        crate::import_annots::strip_external_markup_annots_in_doc_pages(&mut doc)
    } else {
        (0, Vec::new())
    };
    let mut stripped_set: BTreeSet<u32> = BTreeSet::new();
    for pid in touched_ours {
        if let Some(&idx) = id_to_idx.get(&pid) {
            stripped_set.insert(idx);
        }
    }
    for idx in touched_ext {
        stripped_set.insert(idx);
    }
    let stripped_pages: Vec<u32> = stripped_set.into_iter().collect();
    let stripped = removed_ours > 0 || removed_ext > 0;
    let mut clean_outline = None;
    if stripped {
        if removed_ours > 0 && removed_ext == 0 {
            prune_unreachable(&mut doc);
        }
        let cleaned_bytes = doc_to_bytes(&mut doc)?;
        // Swap PDFium's in-memory view copy cleanly (no-op if tab closed already)
        // and read back the cleaned PDF outline (with our /FxBookmark entries stripped).
        clean_outline = crate::render::swap_bytes_blocking(key.to_string(), cleaned_bytes)?;
    } else {
        // Attach the full RAM bytes so PDFium closes the lazy `std::fs::File` handle
        // (avoiding Windows file-save sharing locks) and kicks off the async display optimiser.
        let _ = crate::render::attach_bytes_blocking(key.to_string(), raw_bytes)?;
    }

    Ok((
        HydratePdfResult {
            payload,
            imported_markups: ext.markups,
            imported_annot_nms: ext.imported_nms,
            imported_scales: ext.scales,
            form_fields,
            page_rotations: rots,
            ocgs,
            outline: clean_outline,
            stripped,
            stripped_pages,
        },
        Some(doc),
    ))
}

/// Instant PDFium-first file open: opens lazily from disk, optionally starts a
/// speculative Page 0 render, and returns metadata in milliseconds before `lopdf`.
#[tauri::command]
pub async fn open_pdf_fast(
    key: String,
    path: String,
    prefetch: Option<crate::render::OpenPrefetchHint>,
) -> Result<OpenPdfFastResult, String> {
    tauri::async_runtime::spawn_blocking(move || open_pdf_fast_inner(&key, &path, prefetch))
        .await
        .map_err(|e| format!("open_pdf_fast task failed: {e}"))?
}

/// Background metadata hydration paired with [`open_pdf_fast`]: populates
/// `DocCache`, returns XMP/external markups/forms/OCGs/rotations, and swaps
/// PDFium's view bytes in-place if any annotations were adopted.
#[tauri::command]
pub async fn hydrate_pdf_file(
    cache: tauri::State<'_, DocCache>,
    key: String,
    engine_key: String,
) -> Result<HydratePdfResult, String> {
    let (res, parsed) = tauri::async_runtime::spawn_blocking(move || hydrate_pdf_file_inner(&key))
        .await
        .map_err(|e| format!("hydrate_pdf_file task failed: {e}"))??;
    if let Some(doc) = parsed {
        cache.put(&engine_key, doc);
    }
    Ok(res)
}

/// Disk-direct single-pass PDF open: reads, inspects, strips adopted markups,
/// loads into PDFium, caches the parsed `Document`, and returns compact metadata
/// without shipping a single byte of the PDF to JavaScript.
#[tauri::command]
pub async fn open_pdf_file(
    cache: tauri::State<'_, DocCache>,
    key: String,
    engine_key: String,
    path: String,
) -> Result<OpenPdfResult, String> {
    let (res, parsed) = tauri::async_runtime::spawn_blocking(move || open_pdf_file_inner(&key, &path))
        .await
        .map_err(|e| format!("open_pdf_file task failed: {e}"))??;
    if let Some(doc) = parsed {
        cache.put(&engine_key, doc);
    }
    Ok(res)
}

/// Read a PDF for viewing — with this app's own annotations taken out.
///
/// See [`strip_for_view`]. Doing it here means the overwhelmingly common way a
/// file is opened costs nothing extra: the bytes were being shipped anyway, and
/// a file with none of our annotations is passed through untouched.
#[tauri::command]
pub async fn read_file_bytes(path: String) -> Result<Response, String> {
    run_blocking(move || {
        let data = std::fs::read(&path).map_err(|e| format!("read {path}: {e}"))?;
        let cleaned = load_pdf_mem(&data).ok().and_then(|mut d| strip_for_view(&mut d));
        Ok(Response::new(cleaned.unwrap_or(data)))
    })
    .await
}

#[tauri::command]
pub async fn write_file_bytes(path: String, bytes: Vec<u8>) -> Result<(), String> {
    run_blocking(move || std::fs::write(&path, bytes).map_err(|e| format!("write {path}: {e}"))).await
}

// ---------------- foenix data (XMP) ----------------

/// What `<foenix:Version>` says, so a file can be read the way the version that
/// wrote it meant. 2 is 0.2.2: a text box's `calloutBoxed` became its "Box
/// border" switch, where before it meant nothing — see `read_xmp_data`.
const XMP_VERSION: u32 = 2;

/// Catalog dictionary mapping 128-bit content hashes to indirect Flate-compressed
/// blob streams for heavy markup payloads (`imageData`, captures, attachments).
const FXBLOBS_KEY: &[u8] = b"FxBlobs";
const FXBLOB_PREFIX: &str = "fxblob:";
const FXBLOB_MIN_LEN: usize = 4096;

/// Deterministic 128-bit content hash (32 lowercase hex chars) for blob dedup & diff saves.
pub(crate) fn fxblob_hash(bytes: &[u8]) -> String {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325 ^ (bytes.len() as u64);
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4 ^ ((bytes.len() as u64).rotate_left(32));
    for (i, &b) in bytes.iter().enumerate() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
        h2 ^= (b as u64).wrapping_add((i as u64).wrapping_mul(0x9e37_79b1));
        h2 = h2.wrapping_mul(0x9e37_79b1_85eb_ca87).rotate_left(13);
    }
    h1 ^= h1 >> 33;
    h1 = h1.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h2 ^= h2 >> 33;
    h2 = h2.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    format!("{h1:016x}{h2:016x}")
}

fn read_existing_fxblobs(doc: &Document) -> HashMap<String, ObjectId> {
    let mut out = HashMap::new();
    let Ok(cat) = doc.catalog() else { return out };
    let Ok(blobs_obj) = cat.get(FXBLOBS_KEY) else { return out };
    let dict = match blobs_obj {
        Object::Dictionary(d) => Some(d),
        Object::Reference(id) => doc.get_dictionary(*id).ok(),
        _ => None,
    };
    let Some(dict) = dict else { return out };
    for (k, v) in dict.iter() {
        if let Object::Reference(id) = v {
            if matches!(doc.get_object(*id), Ok(Object::Stream(_))) {
                if let Ok(key_str) = std::str::from_utf8(k) {
                    out.insert(key_str.to_string(), *id);
                }
            }
        }
    }
    out
}

fn intern_fxblob_str(
    doc: &mut Document,
    existing: &HashMap<String, ObjectId>,
    active: &mut BTreeMap<String, ObjectId>,
    s: &mut String,
) {
    if s.len() < FXBLOB_MIN_LEN || s.starts_with(FXBLOB_PREFIX) {
        return;
    }
    let hash = fxblob_hash(s.as_bytes());
    if !active.contains_key(&hash) {
        if let Some(&old_id) = existing.get(&hash) {
            // Reuse the existing indirect PDF stream untouched so incremental saves
            // append 0 bytes for unchanged image/snapshot/capture payloads!
            active.insert(hash.clone(), old_id);
        } else {
            let mut st = content_stream(s.as_bytes().to_vec());
            st.dict.set("FxBlob", true);
            let id = doc.add_object(Object::Stream(st));
            active.insert(hash.clone(), id);
        }
    }
    *s = format!("{FXBLOB_PREFIX}{hash}");
}

fn intern_fxblob_json(
    doc: &mut Document,
    existing: &HashMap<String, ObjectId>,
    active: &mut BTreeMap<String, ObjectId>,
    val: &mut serde_json::Value,
) {
    match val {
        serde_json::Value::String(s) => intern_fxblob_str(doc, existing, active, s),
        serde_json::Value::Array(arr) => {
            for item in arr {
                intern_fxblob_json(doc, existing, active, item);
            }
        }
        serde_json::Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                intern_fxblob_json(doc, existing, active, v);
            }
        }
        _ => {}
    }
}

fn hydrate_fxblob_str(
    doc: &Document,
    blobs: &HashMap<String, ObjectId>,
    cache: &mut HashMap<String, String>,
    s: &mut String,
) {
    let Some(hash) = s.strip_prefix(FXBLOB_PREFIX) else { return };
    if let Some(cached) = cache.get(hash) {
        *s = cached.clone();
        return;
    }
    let Some(&id) = blobs.get(hash) else { return };
    let Ok(Object::Stream(st)) = doc.get_object(id) else { return };
    let raw = st.decompressed_content().unwrap_or_else(|_| st.content.clone());
    if let Ok(decoded) = String::from_utf8(raw) {
        cache.insert(hash.to_string(), decoded.clone());
        *s = decoded;
    }
}

fn hydrate_fxblob_json(
    doc: &Document,
    blobs: &HashMap<String, ObjectId>,
    cache: &mut HashMap<String, String>,
    val: &mut serde_json::Value,
) {
    match val {
        serde_json::Value::String(s) => hydrate_fxblob_str(doc, blobs, cache, s),
        serde_json::Value::Array(arr) => {
            for item in arr {
                hydrate_fxblob_json(doc, blobs, cache, item);
            }
        }
        serde_json::Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                hydrate_fxblob_json(doc, blobs, cache, v);
            }
        }
        _ => {}
    }
}

fn build_xmp(payload: &SavePayload) -> Vec<u8> {
    let json = serde_json::to_vec(payload).unwrap_or_default();
    // Gzip-compress `<foenix:Data>` when it shrinks the payload (typically 5–8×
    // smaller on markup-heavy drawing sets); `read_xmp` auto-detects the 1F 8B
    // gzip magic bytes while keeping full backwards compatibility with plain JSON.
    let encoded_bytes = {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        match enc.write_all(&json).and_then(|_| enc.finish()) {
            Ok(gz) if gz.len() < json.len() => gz,
            _ => json,
        }
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(encoded_bytes);
    let packet = format!(
        "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
         <x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
         <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
         <rdf:Description rdf:about=\"\" xmlns:foenix=\"https://foenixpdf.io/ns/\">\n\
         <foenix:Version>{}</foenix:Version>\n\
         <foenix:Data>{}</foenix:Data>\n\
         </rdf:Description>\n\
         </rdf:RDF>\n\
         </x:xmpmeta>\n\
         <?xpacket end=\"w\"?>",
        XMP_VERSION, b64
    );
    packet.into_bytes()
}

fn read_xmp_data(doc: &Document) -> Option<SavePayload> {
    read_xmp(doc).map(|(payload, _)| payload)
}

/// The file's foenix payload and the `<foenix:Version>` that wrote it (1 when
/// it does not say), read the way that version meant it.
pub(crate) fn read_xmp(doc: &Document) -> Option<(SavePayload, u32)> {
    let catalog = doc.catalog().ok()?;
    let meta_obj = catalog.get(b"Metadata").ok()?;
    let stream = match meta_obj {
        Object::Reference(id) => match doc.get_object(*id).ok()? {
            Object::Stream(s) => s.clone(),
            _ => return None,
        },
        Object::Stream(s) => s.clone(),
        _ => return None,
    };
    let content = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
    let text = String::from_utf8_lossy(&content);
    let start = text.find("<foenix:Data>")? + "<foenix:Data>".len();
    let end = text.find("</foenix:Data>")?;
    let b64 = text[start..end].trim();
    let raw = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let json = if raw.len() >= 2 && raw[0] == 0x1F && raw[1] == 0x8B {
        use std::io::Read as _;
        let mut dec = flate2::read::GzDecoder::new(raw.as_slice());
        let mut out = Vec::with_capacity(raw.len().saturating_mul(4));
        dec.read_to_end(&mut out).ok()?;
        out
    } else {
        raw
    };
    let mut payload: SavePayload = serde_json::from_slice(&json).ok()?;
    // Hydrate any deduplicated `/FxBlobs` stream references back into markup fields.
    let blobs = read_existing_fxblobs(doc);
    if !blobs.is_empty() {
        let mut cache: HashMap<String, String> = HashMap::new();
        for m in &mut payload.markups {
            if let Some(img) = m.image_data.as_mut() {
                hydrate_fxblob_str(doc, &blobs, &mut cache, img);
            }
            if let Some(att) = m.attachment.as_mut() {
                hydrate_fxblob_str(doc, &blobs, &mut cache, &mut att.data_base64);
            }
            if let Some(cap) = m.captures.as_mut() {
                hydrate_fxblob_json(doc, &blobs, &mut cache, cap);
            }
            if let Some(cs) = m.color_source.as_mut() {
                hydrate_fxblob_json(doc, &blobs, &mut cache, cs);
            }
        }
    }
    let version = xmp_tag(&text, "foenix:Version").and_then(|v| v.trim().parse::<u32>().ok()).unwrap_or(1);
    if version < 2 {
        // Before 0.2.2 a text box always had its border and backing, and
        // `calloutBoxed` meant nothing on one — but Match Properties from an
        // unboxed callout, or a mixed selection's "Boxed" box, could still
        // leave `false` there. Read now, that would take the border away.
        for m in payload.markups.iter_mut().filter(|m| m.kind == "textbox") {
            m.callout_boxed = None;
        }
    }
    Some((payload, version))
}

/// The text of the first `<tag>…</tag>` in an XMP packet.
fn xmp_tag<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let start = text.find(&open)? + open.len();
    let len = text[start..].find(&format!("</{tag}>"))?;
    Some(&text[start..start + len])
}

#[tauri::command]
pub async fn extract_foenix_data(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Option<SavePayload>, String> {
    run_blocking(move || extract_foenix_data_impl(path, bytes)).await
}

pub fn extract_foenix_data_impl(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Option<SavePayload>, String> {
    let data = load_input(&bytes, &path)?;
    let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    Ok(read_xmp_data(&doc))
}

// ---------------- metadata ----------------

#[tauri::command]
pub async fn get_pdf_meta(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<HashMap<String, String>, String> {
    run_blocking(move || {
        let data = load_input(&bytes, &path)?;
        let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
        let mut out = HashMap::new();
        if let Ok(info_obj) = doc.trailer.get(b"Info") {
            let dict = match info_obj {
                Object::Reference(id) => doc.get_dictionary(*id).ok().cloned(),
                Object::Dictionary(d) => Some(d.clone()),
                _ => None,
            };
            if let Some(d) = dict {
                for (k, v) in d.iter() {
                    if let Object::String(s, _) = v {
                        out.insert(String::from_utf8_lossy(k).to_string(), String::from_utf8_lossy(s).to_string());
                    }
                }
            }
        }
        Ok(out)
    })
    .await
}

fn set_info(doc: &mut Document, meta: &crate::model::DocMeta) {
    let dict = dictionary! {
        "Title" => pdf_text(&meta.title),
        "Author" => pdf_text(&meta.author),
        "Subject" => pdf_text(&meta.subject),
        "Keywords" => pdf_text(&meta.keywords),
        "Creator" => pdf_text(if meta.creator.is_empty() { "foenixPDF" } else { &meta.creator }),
        "Producer" => pdf_text(if meta.producer.is_empty() { "foenixPDF" } else { &meta.producer }),
        "ModDate" => pdf_text(&pdf_date(chrono_now_ms())),
    };
    let info_id = doc.add_object(Object::Dictionary(dict));
    doc.trailer.set("Info", Object::Reference(info_id));
}

fn chrono_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------- page dict helpers ----------------

pub(crate) fn with_dict<F: FnOnce(&mut Dictionary)>(doc: &mut Document, id: ObjectId, f: F) {
    if let Ok(Object::Dictionary(d)) = doc.get_object(id) {
        let mut d2 = d.clone();
        f(&mut d2);
        doc.objects.insert(id, Object::Dictionary(d2));
    }
}

/// Test-visible wrapper for the page size helper.
pub fn page_media_size_pub(doc: &Document, page_id: ObjectId) -> (f64, f64) {
    page_media_size(doc, page_id)
}

/// Test-visible wrappers, so a test can build the odd page shapes this module
/// has to survive — an offset box, a crop box — without a second copy of the
/// dictionary plumbing.
pub fn with_dict_pub<F: FnOnce(&mut Dictionary)>(doc: &mut Document, id: ObjectId, f: F) {
    with_dict(doc, id, f)
}

pub fn as_f64_pub(o: &Object) -> f64 {
    as_f64(o)
}

/// The box the app's view space is anchored to: the `/CropBox` narrowed to the
/// `/MediaBox`, or the media box where there is no crop.
///
/// **This, not [`page_media_size`], is what converts a markup's coordinates.**
/// pdf.js displays this box — `getViewport` measures from its corner — so the
/// app's points are measured from it too, and anything mapping them back has to
/// start from the same corner. A size alone cannot: it says nothing about where
/// the corner is, and CAD-exported sheets with a centred MediaBox put it at
/// (-1191.97, -841.89).
pub(crate) fn page_box(doc: &Document, page_id: ObjectId) -> crate::annotate::PageBox {
    let read = |key: &[u8]| -> Option<[f64; 4]> {
        let mut cur = Some(page_id);
        while let Some(id) = cur {
            let Ok(Object::Dictionary(d)) = doc.get_object(id) else { break };
            if let Some(Object::Array(v)) = d.get(key).ok().and_then(|o| match o {
                Object::Reference(r) => doc.get_object(*r).ok(),
                other => Some(other),
            }) {
                if v.len() == 4 {
                    let n: Vec<f64> = v.iter().map(as_f64).collect();
                    return Some([n[0].min(n[2]), n[1].min(n[3]), n[0].max(n[2]), n[1].max(n[3])]);
                }
            }
            cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
        }
        None
    };
    let media = read(b"MediaBox").unwrap_or([0.0, 0.0, 612.0, 792.0]);
    // ISO 32000 14.11.2: a crop box outside the media box is clamped to it
    let b = match read(b"CropBox") {
        Some(c) => [c[0].max(media[0]), c[1].max(media[1]), c[2].min(media[2]), c[3].min(media[3])],
        None => media,
    };
    // a degenerate crop is not one pdf.js would honour either
    let b = if b[2] - b[0] < 1.0 || b[3] - b[1] < 1.0 { media } else { b };
    crate::annotate::PageBox { x0: b[0], y0: b[1], x1: b[2], y1: b[3] }
}

fn page_media_size(doc: &Document, page_id: ObjectId) -> (f64, f64) {
    // walk up for inherited MediaBox
    let mut cur = Some(page_id);
    while let Some(id) = cur {
        if let Ok(Object::Dictionary(d)) = doc.get_object(id) {
            if let Ok(Object::Array(mb)) = d.get(b"MediaBox") {
                if mb.len() == 4 {
                    let v: Vec<f64> = mb.iter().map(|o| as_f64(o)).collect();
                    return (v[2] - v[0], v[3] - v[1]);
                }
            }
            cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
        } else {
            break;
        }
    }
    (612.0, 792.0)
}

pub(crate) fn page_rotation(doc: &Document, page_id: ObjectId) -> i64 {
    let mut cur = Some(page_id);
    while let Some(id) = cur {
        if let Ok(Object::Dictionary(d)) = doc.get_object(id) {
            if let Ok(Object::Integer(r)) = d.get(b"Rotate") {
                return *r;
            }
            cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
        } else {
            break;
        }
    }
    0
}

fn as_f64(o: &Object) -> f64 {
    match o {
        Object::Integer(i) => *i as f64,
        Object::Real(r) => *r as f64,
        _ => 0.0,
    }
}

/// The key that marks an annotation as one this app wrote.
///
/// A private key in an annotation dictionary is ignored by every other reader,
/// which is what makes it safe: it says "this is ours to replace" without
/// changing what the annotation *is*.
pub(crate) const OURS_KEY: &[u8] = b"FxMarkup";
/// Content digest stamped on every `/FxMarkup` annotation dict so incremental
/// saves reuse unchanged annotations & appearance streams untouched.
pub(crate) const FXHASH_KEY: &[u8] = b"FxHash";

/// Deterministic digest covering every field that affects an annotation dict,
/// its `/AP` appearance stream, and its `/IRT` reply children.
fn markup_annot_hash(m: &crate::model::Markup, rot: i64, pbox: crate::annotate::PageBox, label: &str) -> String {
    // `serde_json::Value` orders map keys in a BTreeMap, eliminating HashMap seed jitter.
    let val = serde_json::to_value(m).unwrap_or(serde_json::Value::Null);
    let envelope = serde_json::json!([
        "fxhash-v1",
        rot,
        pbox.x0,
        pbox.y0,
        pbox.x1,
        pbox.y1,
        label,
        val,
    ]);
    let bytes = serde_json::to_vec(&envelope).unwrap_or_default();
    fxblob_hash(&bytes)
}

/// Verify an existing annotation's `/AP` stream(s) still exist in `doc.objects`.
fn annot_ap_is_live(doc: &Document, d: &Dictionary) -> bool {
    let Ok(ap_obj) = d.get(b"AP") else { return true };
    let ap_dict = match ap_obj {
        Object::Dictionary(ap) => Some(ap),
        Object::Reference(id) => doc.get_dictionary(*id).ok(),
        _ => None,
    };
    let Some(ap_dict) = ap_dict else { return false };
    match ap_dict.get(b"N") {
        Ok(Object::Reference(n_id)) => doc.objects.contains_key(n_id),
        Ok(Object::Dictionary(sub)) => sub.iter().all(|(_, v)| match v {
            Object::Reference(id) => doc.objects.contains_key(id),
            _ => true,
        }),
        Ok(_) => true,
        Err(_) => true,
    }
}

/// Take out the annotations this app wrote last time, before writing them again.
///
/// **A save used to only ever append.** `push_annots` pushed onto whatever
/// `/Annots` already held, so every save left another complete copy of every
/// markup's annotation in the file: save three times and the same line is in
/// there three times, at the same coordinates, in the same colour. Worse, the
/// XMP is rewritten wholesale from app state, so **deleting a markup and saving
/// left its annotation behind for good** — gone from the Markups List, so not
/// selectable, and not page content, so colour processing and erase would not
/// touch it either. It was visible in every viewer and there was no way left to
/// remove it. That is what the sample CAD sheet's page 2 has: one markup in the XMP, three
/// copies of its `/PolyLine` on the page.
///
/// Ours is identified three ways, because a file may predate the marker:
/// * the private `/FxMarkup` key, on anything written since this was fixed;
/// * an `/NM` matching a markup in the payload about to be written — the
///   ordinary re-save case;
/// * an `/NM` matching a markup in the file's **incoming** XMP, which is how a
///   markup that has since been *deleted* is recognised in a legacy file.
///
/// Nothing else is touched. A link, a form field or another tool's comment has
/// no `/NM` of ours and no marker, so it survives untouched — deleting those is
/// not this app's business.
pub(crate) fn drop_our_annots(doc: &mut Document, pages: &BTreeMap<u32, ObjectId>, also: &BTreeSet<Vec<u8>>) -> usize {
    let keep = std::collections::HashSet::new();
    drop_our_annots_except(doc, pages, also, &keep).0
}

/// Drop our annotations except `keep_ids`, returning `(removed_count, pages_touched)`.
fn drop_our_annots_except(
    doc: &mut Document,
    pages: &BTreeMap<u32, ObjectId>,
    also: &BTreeSet<Vec<u8>>,
    keep_ids: &std::collections::HashSet<ObjectId>,
) -> (usize, std::collections::HashSet<ObjectId>) {
    let mut ours: BTreeSet<Vec<u8>> = also.clone();
    let prev = read_xmp(doc);
    if let Some((prev, _)) = &prev {
        ours.extend(prev.markups.iter().map(|m| m.id.clone().into_bytes()));
        if let Some(nms) = &prev.imported_annot_nms {
            ours.extend(nms.iter().map(|s| s.clone().into_bytes()));
        }
    }
    let drop_adopted_external = ours.contains(b"__fx_adopted_external__".as_slice());
    let ours_decoded: BTreeSet<String> = ours
        .iter()
        .map(|b| crate::import_annots::decode_pdf_string(b))
        .collect();
    // the bookmarks we wrote into the outline come out with the annotations
    let outlines = drop_our_outlines(doc, pages, legacy_bookmarks(&prev));

    let is_ours_dict = |d: &Dictionary| -> bool {
        if d.get(OURS_KEY).and_then(|o| o.as_bool()).unwrap_or(false) {
            return true;
        }
        if let Ok(nm) = d.get(b"NM").and_then(|o| o.as_str()) {
            if ours.contains(nm) || ours_decoded.contains(&crate::import_annots::decode_pdf_string(nm)) {
                return true;
            }
        }
        if drop_adopted_external {
            if let Ok(sub) = d.get(b"Subtype").and_then(|o| o.as_name()) {
                let s = String::from_utf8_lossy(sub);
                if crate::import_annots::is_markup_subtype(&s) || s == "Popup" {
                    return true;
                }
            }
        }
        false
    };

    let mut dead: Vec<ObjectId> = Vec::new();
    let mut dead_inline = 0usize;
    let mut touched_pages: std::collections::HashSet<ObjectId> = std::collections::HashSet::new();
    for page_id in pages.values().copied() {
        let existing = match doc.get_object(page_id).ok().and_then(|o| o.as_dict().ok()).and_then(|d| d.get(b"Annots").ok().cloned()) {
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
        // First identify dropped references on this page so linked /Popup annots can also be dropped
        let mut page_dead: std::collections::HashSet<ObjectId> = std::collections::HashSet::new();
        for o in &arr {
            if let Object::Reference(id) = o {
                if keep_ids.contains(id) {
                    continue;
                }
                if let Ok(d) = doc.get_object(*id).and_then(|x| x.as_dict()) {
                    if is_ours_dict(d) {
                        page_dead.insert(*id);
                    }
                }
            }
        }
        // Also drop any /Popup whose /Parent is being dropped
        for o in &arr {
            if let Object::Reference(id) = o {
                if keep_ids.contains(id) {
                    continue;
                }
                if let Ok(d) = doc.get_object(*id).and_then(|x| x.as_dict()) {
                    if d.get(b"Subtype").ok().and_then(|x| x.as_name().ok()) == Some(b"Popup".as_slice()) {
                        if let Ok(Object::Reference(pid)) = d.get(b"Parent") {
                            if page_dead.contains(pid) {
                                page_dead.insert(*id);
                            }
                        }
                    }
                }
            }
        }
        let mut page_dropped_any = !page_dead.is_empty();
        if !page_dropped_any {
            for o in &arr {
                if let Object::Dictionary(d) = o {
                    if is_ours_dict(d) {
                        page_dropped_any = true;
                        break;
                    }
                }
            }
        }
        if !page_dropped_any {
            continue;
        }
        touched_pages.insert(page_id);
        let kept: Vec<Object> = arr
            .into_iter()
            .filter(|o| match o {
                Object::Reference(id) => {
                    if page_dead.contains(id) {
                        dead.push(*id);
                        false
                    } else {
                        true
                    }
                }
                Object::Dictionary(d) => {
                    if is_ours_dict(d) {
                        dead_inline += 1;
                        false
                    } else {
                        true
                    }
                }
                _ => true,
            })
            .collect();
        match arr_id {
            Some(id) => {
                doc.objects.insert(id, Object::Array(kept));
            }
            None => with_dict(doc, page_id, |d| d.set("Annots", Object::Array(kept))),
        }
    }
    // The dictionaries themselves go too, and their appearance streams with
    // them: left behind they are unreachable but still written out by every
    // save, which is the other half of why these files grew without bound.
    let removed = dead.len() + dead_inline + outlines;
    for id in dead {
        let ap = doc
            .get_object(id)
            .ok()
            .and_then(|o| o.as_dict().ok())
            .and_then(|d| d.get(b"AP").ok())
            .and_then(|o| o.as_dict().ok())
            .and_then(|d| d.get(b"N").ok())
            .and_then(|o| if let Object::Reference(r) = o { Some(*r) } else { None });
        doc.objects.remove(&id);
        if let Some(ap_id) = ap {
            doc.objects.remove(&ap_id);
        }
    }
    (removed, touched_pages)
}

/// Marks an outline item `write_outlines` made, as `OURS_KEY` marks an annotation.
const OUTLINE_KEY: &[u8] = b"FxBookmark";

/// The bookmarks a file written before `/FxBookmark` existed (`foenix:Version`
/// 1) may have left unmarked copies of in its outline; none for a newer file,
/// whose copies are all marked — there, an unmarked item is the file's own.
fn legacy_bookmarks(prev: &Option<(SavePayload, u32)>) -> &[crate::model::Bookmark] {
    match prev {
        Some((p, v)) if *v < 2 => &p.bookmarks,
        _ => &[],
    }
}

/// A title as 0.2.1 wrote it into the outline (its `pdf_escape`, which lopdf
/// then escaped again): Latin-1 bytes, `?` for anything past them, and `\`,
/// `(`, `)`, CR and LF backslash-escaped. Read back once, that is what is left.
fn legacy_title(title: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(title.len());
    for c in title.chars() {
        match c {
            '\\' => out.extend_from_slice(b"\\\\"),
            '(' => out.extend_from_slice(b"\\("),
            ')' => out.extend_from_slice(b"\\)"),
            '\r' => out.extend_from_slice(b"\\r"),
            '\n' => out.extend_from_slice(b"\\n"),
            c if (c as u32) < 256 => out.push(c as u8),
            _ => out.push(b'?'),
        }
    }
    out
}

/// Take out the bookmarks this app put in the outline last time, before
/// writing them again; returns how many top-level items went.
///
/// `write_outlines` puts the user's bookmarks into the PDF's own outline so
/// that other viewers show them — and used to **append** them on every save
/// without taking the last save's out, so a file saved five times carried five
/// copies of each. The app, reading the outline back as the file's own
/// bookmarks, then listed every copy beside the real one from the XMP.
///
/// Ours are marked `OUTLINE_KEY`. A file written before the mark passes its
/// XMP's bookmarks as `legacy` (`legacy_bookmarks`): a top-level item in
/// exactly the shape 0.2.1 wrote — no keys of its own beyond the outline's
/// links, its `/Dest` `[page /XYZ null null null]` or none — whose title and
/// page are one of them is one of those copies. Nothing else is touched: the
/// file's own outline is left as it was, and in a newer file only marked items
/// go.
fn drop_our_outlines(doc: &mut Document, pages: &BTreeMap<u32, ObjectId>, legacy: &[crate::model::Bookmark]) -> usize {
    let Ok(root) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) else { return 0 };
    let Some(Object::Reference(outlines)) = doc.get_dictionary(root).ok().and_then(|d| d.get(b"Outlines").ok().cloned()) else {
        return 0;
    };
    let next_of = |doc: &Document, id: ObjectId, key: &[u8]| {
        doc.get_dictionary(id).ok().and_then(|d| d.get(key).ok()).and_then(|o| o.as_reference().ok())
    };
    let mut top = Vec::new();
    let mut cur = next_of(doc, outlines, b"First");
    while let Some(id) = cur {
        if top.contains(&id) || top.len() > 100_000 {
            break; // a cycle, in a broken file
        }
        top.push(id);
        cur = next_of(doc, id, b"Next");
    }
    const LINKS: [&[u8]; 8] = [b"Title", b"Parent", b"Dest", b"Prev", b"Next", b"First", b"Last", b"Count"];
    let ours = |doc: &Document, id: ObjectId| -> bool {
        let Ok(d) = doc.get_dictionary(id) else { return false };
        if d.get(OUTLINE_KEY).and_then(|o| o.as_bool()).unwrap_or(false) {
            return true;
        }
        if legacy.is_empty() || !d.iter().all(|(k, _)| LINKS.contains(&k.as_slice())) {
            return false;
        }
        let dest = match d.get(b"Dest") {
            Err(_) => None,
            Ok(o) => match o.as_array().map(|a| a.as_slice()) {
                Ok([Object::Reference(p), Object::Name(xyz), Object::Null, Object::Null, Object::Null]) if xyz == b"XYZ" => Some(*p),
                _ => return false,
            },
        };
        let Ok(title) = d.get(b"Title").and_then(|o| o.as_str()) else { return false };
        legacy.iter().filter(|b| !b.is_pdf_outline).any(|b| {
            let page = if b.page >= 0 { pages.get(&(b.page as u32 + 1)).copied() } else { None };
            legacy_title(&b.title) == title && page == dest
        })
    };
    let kept: Vec<ObjectId> = top.iter().copied().filter(|id| !ours(doc, *id)).collect();
    let removed = top.len() - kept.len();
    if removed == 0 {
        return 0;
    }
    // relink what is left; what went is unreachable now (`prune_unreachable`)
    let mut visible = 0i64;
    for (i, id) in kept.iter().enumerate() {
        let open = doc.get_dictionary(*id).ok().and_then(|d| d.get(b"Count").ok()).and_then(|o| o.as_i64().ok()).unwrap_or(0);
        visible += 1 + open.max(0);
        let (prev_id, next_id) = (i.checked_sub(1).map(|j| kept[j]), kept.get(i + 1).copied());
        with_dict(doc, *id, |d| {
            match prev_id {
                Some(p) => d.set("Prev", Object::Reference(p)),
                None => {
                    d.remove(b"Prev");
                }
            }
            match next_id {
                Some(n) => d.set("Next", Object::Reference(n)),
                None => {
                    d.remove(b"Next");
                }
            }
        });
    }
    with_dict(doc, outlines, |d| {
        match (kept.first(), kept.last()) {
            (Some(f), Some(l)) => {
                d.set("First", Object::Reference(*f));
                d.set("Last", Object::Reference(*l));
            }
            _ => {
                d.remove(b"First");
                d.remove(b"Last");
            }
        }
        d.set("Count", visible);
    });
    removed
}

/// Take this app's own annotations out of a document that is about to be
/// **viewed**, so pdf.js does not paint them onto the page canvas underneath the
/// markup overlay that is already drawing them.
///
/// Every markup was being painted twice: once by pdf.js out of `/Annots`, once
/// by the app's SVG layer. Identical geometry hides most of it, but not all —
/// a 50% markup composites with itself to 75%, and, far worse, moving or
/// deleting a markup left the canvas copy behind until the file was saved and
/// reopened. That ghost is unselectable (it is not in the Markups List) and
/// untouchable (it is not page content), which is exactly "I cannot get rid of
/// the red". On page 2 of the sample CAD sheet the annotation layer accounts for 37,656 of
/// the 37,767 red pixels pdf.js renders.
///
/// **Only ours go.** A link, a form field, or a consultant's AEC PDF comments
/// are the reason someone opens a drawing in the first place; they have no
/// `/FxMarkup` and no `/NM` of ours, and they are left exactly as they were.
///
/// The document the app holds therefore never contains foenix annotations at
/// all: they exist only in saved files, regenerated from the XMP by
/// `apply_payload_and_save`. Returns `None` when there was nothing to take out,
/// so an unaffected file is never needlessly reserialised — or shipped back
/// over IPC, which for a 42MB drawing set is the whole cost of the operation.
pub(crate) fn strip_for_view(doc: &mut Document) -> Option<Vec<u8>> {
    let pages = doc.get_pages();
    if drop_our_annots(doc, &pages, &BTreeSet::new()) == 0 {
        return None;
    }
    prune_unreachable(doc);
    doc_to_bytes(doc).ok()
}

/// [`strip_for_view`] as a command. An empty body means "nothing was ours;
/// keep the bytes you have".
#[tauri::command]
pub async fn strip_markup_annots(input_path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Response, String> {
    run_blocking(move || {
        let mut doc = take_doc_from(None, &None, &bytes, &input_path)?;
        Ok(Response::new(strip_for_view(&mut doc).unwrap_or_default()))
    })
    .await
}

/// [`strip_markup_annots`] for bytes the frontend holds, sent as the raw
/// request body — an edited document has no file to read, and a JSON number
/// array of a drawing set is several times its size.
#[tauri::command]
pub async fn strip_markup_annots_raw(request: tauri::ipc::Request<'_>) -> Result<Response, String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => return Err("expected the PDF as a raw body".into()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut doc = load_pdf_mem(&bytes).map_err(|e| format!("parse pdf: {e}"))?;
        Ok(Response::new(strip_for_view(&mut doc).unwrap_or_default()))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------- save with markup layer ----------------

/// Replace our annotations on `page_id` while preserving foreign entries untouched.
fn set_page_our_annots(
    doc: &mut Document,
    page_id: ObjectId,
    keep_ids: &std::collections::HashSet<ObjectId>,
    our_ids: Vec<ObjectId>,
) {
    let existing_ref = doc
        .get_object(page_id)
        .ok()
        .and_then(|o| o.as_dict().ok().and_then(|d| d.get(b"Annots").ok().cloned()));
    let filter_foreign = |arr: Vec<Object>, ids: Vec<ObjectId>| -> Vec<Object> {
        let mut out: Vec<Object> = arr
            .into_iter()
            .filter(|o| !matches!(o, Object::Reference(id) if keep_ids.contains(id)))
            .collect();
        for id in ids {
            out.push(Object::Reference(id));
        }
        out
    };
    match existing_ref {
        Some(Object::Reference(arr_id)) => {
            if let Ok(Object::Array(arr)) = doc.get_object(arr_id) {
                let next = filter_foreign(arr.clone(), our_ids);
                doc.objects.insert(arr_id, Object::Array(next));
            }
        }
        Some(Object::Array(arr)) => {
            let next = filter_foreign(arr, our_ids);
            with_dict(doc, page_id, |d| d.set("Annots", Object::Array(next)));
        }
        _ => {
            if !our_ids.is_empty() {
                let a: Vec<Object> = our_ids.into_iter().map(Object::Reference).collect();
                with_dict(doc, page_id, |d| d.set("Annots", Object::Array(a)));
            }
        }
    }
}

/// Shared non-flatten payload writer used by both full saves (`apply_payload_and_save`)
/// and fast ISO 32000 incremental saves (`build_incremental_save_tail`).
///
/// Diff-aware: stamps `/FxHash` on every annotation we write and reuses
/// unchanged annotations (and their `/AP` streams, `/IRT` replies, embedded
/// fonts, and untouched `/Page` `/Annots` arrays) without rebuilding them.
fn apply_non_flatten_payload(doc: &mut Document, payload: &SavePayload) {
    let pages = doc.get_pages();

    // Group incoming markups by 0-based page preserving exact z-order.
    let mut by_page: BTreeMap<u32, Vec<&crate::model::Markup>> = BTreeMap::new();
    for m in &payload.markups {
        by_page.entry(m.page).or_default().push(m);
    }

    enum AnnotPlan<'a> {
        Reuse(ObjectId, Vec<ObjectId>),
        Build {
            markup: &'a crate::model::Markup,
            label: String,
            hash: String,
        },
    }
    struct PageAnnotPlan<'a> {
        page_id: ObjectId,
        rot: i64,
        pbox: crate::annotate::PageBox,
        items: Vec<AnnotPlan<'a>>,
        all_reused: bool,
        existing_our_order: Vec<ObjectId>,
    }

    let mut keep_ids: std::collections::HashSet<ObjectId> = std::collections::HashSet::new();
    let mut dirty_markups: Vec<crate::model::Markup> = Vec::new();
    let mut page_plans: Vec<PageAnnotPlan<'_>> = Vec::with_capacity(by_page.len());

    // Phase 1: Diff incoming markups against existing `/FxMarkup` + `/FxHash` annots per page.
    for (page_no, marks) in by_page {
        let page_no1 = page_no + 1;
        let Some(page_id) = pages.get(&page_no1).copied() else { continue };
        let pbox = page_box(doc, page_id);
        let rot = page_rotation(doc, page_id);

        let existing_arr: Vec<Object> = match doc
            .get_object(page_id)
            .ok()
            .and_then(|o| o.as_dict().ok())
            .and_then(|d| d.get(b"Annots").ok())
        {
            Some(Object::Reference(arr_id)) => match doc.get_object(*arr_id) {
                Ok(Object::Array(a)) => a.clone(),
                _ => Vec::new(),
            },
            Some(Object::Array(a)) => a.clone(),
            _ => Vec::new(),
        };

        let mut replies_by_parent: HashMap<ObjectId, Vec<ObjectId>> = HashMap::new();
        let mut existing_primary: HashMap<String, Option<(ObjectId, String)>> = HashMap::new();
        let mut existing_our_order: Vec<ObjectId> = Vec::new();
        for o in &existing_arr {
            let Object::Reference(aid) = o else { continue };
            let Ok(d) = doc.get_object(*aid).and_then(|x| x.as_dict()) else { continue };
            if !d.get(OURS_KEY).and_then(|x| x.as_bool()).unwrap_or(false) {
                continue;
            }
            existing_our_order.push(*aid);
            if let Ok(Object::Reference(parent_id)) = d.get(b"IRT") {
                replies_by_parent.entry(*parent_id).or_default().push(*aid);
                continue;
            }
            let Ok(nm_raw) = d.get(b"NM").and_then(|x| x.as_str()) else { continue };
            let nm = crate::import_annots::decode_pdf_string(nm_raw);
            let hash_opt = d
                .get(FXHASH_KEY)
                .and_then(|x| x.as_str())
                .ok()
                .and_then(|b| std::str::from_utf8(b).ok())
                .map(|s| s.to_string());
            if let Some(h) = hash_opt {
                if annot_ap_is_live(doc, d) {
                    existing_primary
                        .entry(nm)
                        .and_modify(|slot| *slot = None) // duplicate NM -> force clean rebuild
                        .or_insert(Some((*aid, h)));
                } else {
                    existing_primary.insert(nm, None);
                }
            } else {
                existing_primary.insert(nm, None);
            }
        }

        let mut items = Vec::with_capacity(marks.len());
        let mut all_reused = true;
        for m in marks {
            let label = compute_label(m, payload);
            let want_hash = markup_annot_hash(m, rot, pbox, &label);
            let want_replies = m.replies.as_ref().map_or(0, |r| r.len());
            let mut reused = false;
            if let Some(Some((aid, existing_hash))) = existing_primary.get(&m.id) {
                if existing_hash == &want_hash {
                    let r_ids = replies_by_parent.get(aid).cloned().unwrap_or_default();
                    if r_ids.len() == want_replies {
                        keep_ids.insert(*aid);
                        for &rid in &r_ids {
                            keep_ids.insert(rid);
                        }
                        items.push(AnnotPlan::Reuse(*aid, r_ids));
                        reused = true;
                    }
                }
            }
            if !reused {
                all_reused = false;
                dirty_markups.push(m.clone());
                items.push(AnnotPlan::Build {
                    markup: m,
                    label,
                    hash: want_hash,
                });
            }
        }

        page_plans.push(PageAnnotPlan {
            page_id,
            rot,
            pbox,
            items,
            all_reused,
            existing_our_order,
        });
    }

    // Phase 2: Embed font subsets ONLY for newly created or modified markups!
    let fonts = prepared_fonts(doc, &dirty_markups);

    // Phase 3: Drop only obsolete/deleted/modified annotations (and adopted externals).
    let mut ids: BTreeSet<Vec<u8>> = payload.markups.iter().map(|m| m.id.clone().into_bytes()).collect();
    if let Some(imported) = &payload.imported_annot_nms {
        for nm in imported {
            ids.insert(nm.clone().into_bytes());
        }
    }
    for m in &payload.markups {
        if let Some(nm) = &m.external_nm {
            ids.insert(nm.clone().into_bytes());
        }
        if let Some(replies) = &m.replies {
            for r in replies {
                ids.insert(r.id.clone().into_bytes());
            }
        }
    }
    let (_, touched_pages) = drop_our_annots_except(doc, &pages, &ids, &keep_ids);

    // Phase 4: Build ONLY dirty annotations and leave completely unchanged pages untouched.
    for plan in page_plans {
        if plan.all_reused && !touched_pages.contains(&plan.page_id) {
            let mut desired_order: Vec<ObjectId> = Vec::with_capacity(plan.existing_our_order.len());
            for item in &plan.items {
                if let AnnotPlan::Reuse(aid, r_ids) = item {
                    desired_order.push(*aid);
                    desired_order.extend_from_slice(r_ids);
                }
            }
            if desired_order == plan.existing_our_order {
                continue;
            }
            set_page_our_annots(doc, plan.page_id, &keep_ids, desired_order);
            continue;
        }

        let mut final_our_ids: Vec<ObjectId> = Vec::with_capacity(plan.items.len());
        for item in plan.items {
            match item {
                AnnotPlan::Reuse(aid, r_ids) => {
                    final_our_ids.push(aid);
                    final_our_ids.extend(r_ids);
                }
                AnnotPlan::Build { markup, label, hash } => {
                    match crate::annotate::build_annotation(doc, markup, plan.rot, plan.pbox, &fonts, &label) {
                        Ok(mut annot) => {
                            let mut rect = [0.0_f64; 4];
                            if let Object::Dictionary(d) = &mut annot {
                                d.set("P", Object::Reference(plan.page_id));
                                d.set(FXHASH_KEY, Object::String(hash.into_bytes(), StringFormat::Literal));
                                if let Ok(Object::Array(r)) = d.get(b"Rect") {
                                    if r.len() == 4 {
                                        for i in 0..4 {
                                            rect[i] = as_f64(&r[i]);
                                        }
                                    }
                                }
                            }
                            let aid = doc.add_object(annot);
                            final_our_ids.push(aid);
                            let reply_ids = crate::annotate::build_reply_annotations(doc, markup, aid, plan.page_id, rect);
                            final_our_ids.extend(reply_ids);
                        }
                        Err(e) => eprintln!("skip markup {}: {e}", markup.id),
                    }
                }
            }
        }
        set_page_our_annots(doc, plan.page_id, &keep_ids, final_our_ids);
    }

    // Page labels (/PageLabels number tree) when custom labels are provided
    if let Some(labels) = &payload.page_labels {
        write_page_labels(doc, labels);
    }
    // Interactive AcroForm fields when present in payload
    if let Some(ff_val) = &payload.form_fields {
        if let Ok(fields) = serde_json::from_value::<Vec<crate::forms::PdfFormField>>(ff_val.clone()) {
            if !fields.is_empty() {
                let _ = crate::forms::apply_form_fields_to_doc(doc, &fields);
            }
        }
    }
    // ISO 32000-1 /VP + /Measure page scales & viewports (AEC PDF / external PDF viewers compatible)
    crate::scales::write_page_scales(doc, &pages, &payload.calibrations, true);
    // bookmarks + XMP + info
    write_outlines(doc, payload, true);
    write_xmp(doc, payload);
    set_info(doc, &payload.meta);
}

pub(crate) fn apply_payload_and_save(
    mut doc: Document,
    output_path: &str,
    payload: &SavePayload,
    flatten: bool,
) -> Result<(), String> {
    // Full save compacts the PDF and resets the incremental update counter.
    if let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        with_dict(&mut doc, root_id, |d| {
            d.remove(INCR_COUNT_KEY);
        });
    }

    if flatten {
        let pages = doc.get_pages();
        let fonts = prepared_fonts(&mut doc, &payload.markups);
        // The user's bookmarks go into the flattened copy as they are now. The
        // bytes of a document edited since it was saved hold none (they are
        // taken out with our annotations), so a copy flattened from them had
        // lost the lot; and they go in unmarked, as the file's own outline —
        // with the XMP gone, nothing would ever put marked ones back.
        let prev = read_xmp(&doc);
        drop_our_outlines(&mut doc, &pages, legacy_bookmarks(&prev));
        flatten_markups(&mut doc, &pages, payload, &fonts, true)?;
        if let Some(labels) = &payload.page_labels {
            write_page_labels(&mut doc, labels);
        }
        crate::scales::write_page_scales(&mut doc, &pages, &payload.calibrations, false);
        write_outlines(&mut doc, payload, false);
        set_info(&mut doc, &payload.meta);
    } else {
        apply_non_flatten_payload(&mut doc, payload);
    }

    // what the last save wrote and this one replaced — see `prune_unreachable`
    prune_unreachable(&mut doc);

    let mut file = std::fs::File::create(output_path).map_err(|e| format!("create {output_path}: {e}"))?;
    let bytes = doc_to_bytes(&mut doc)?;
    file.write_all(&bytes).map_err(|e| format!("write: {e}"))?;
    Ok(())
}

/// Minimal measurement label computation (mirror of frontend; uncalibrated fallback).
fn compute_label(m: &crate::model::Markup, payload: &SavePayload) -> String {
    compute_label_for(m, &payload.calibrations)
}

/// The same, from the calibrations alone — a snapshot that captures markups has
/// no `SavePayload` to hand, only the page scales it was told about.
pub(crate) fn compute_label_for(m: &crate::model::Markup, calibrations: &serde_json::Value) -> String {
    if let Some(label) = &m.layout_label {
        return label.clone();
    }
    if m.kind == "dimension" {
        if let Some(txt) = m.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return txt.to_string();
        }
    }
    let (sx, sy) = find_calibration(calibrations, m.page, m.scale_id.as_deref(), m.points.first().map(|p| (p.x, p.y)))
        .unwrap_or((1.0, 1.0));
    let fmt_len = |inches: f64| -> String { format!("{:.2}'", inches / 12.0) };
    match m.kind.as_str() {
        "measure-length" | "measure-polylength" | "measure-perimeter" | "dimension" => {
            let mut len_in = 0.0;
            for i in 1..m.points.len() {
                len_in += ((m.points[i].x - m.points[i - 1].x) * sx).hypot((m.points[i].y - m.points[i - 1].y) * sy);
            }
            if m.kind == "measure-perimeter" && m.points.len() > 2 {
                let a = &m.points[0];
                let b = &m.points[m.points.len() - 1];
                len_in += ((b.x - a.x) * sx).hypot((b.y - a.y) * sy);
            }
            fmt_len(len_in)
        }
        "measure-area" | "dynamic-fill" => {
            let mut area = 0.0;
            for i in 0..m.points.len() {
                let a = &m.points[i];
                let b = &m.points[(i + 1) % m.points.len()];
                area += a.x * b.y - b.x * a.y;
            }
            format!("{:.2} ft²", area.abs() / 2.0 * sx * sy / 144.0)
        }
        "measure-volume" => {
            let mut area = 0.0;
            for i in 0..m.points.len() {
                let a = &m.points[i];
                let b = &m.points[(i + 1) % m.points.len()];
                area += a.x * b.y - b.x * a.y;
            }
            let cuft = area.abs() / 2.0 * sx * sy * (m.depth.unwrap_or(0.0) * 12.0) / 1728.0;
            format!("{cuft:.2} ft³")
        }
        "measure-count" => format!("#{}", m.count_index.unwrap_or(1)),
        "measure-angle" => {
            if m.points.len() < 3 {
                return String::new();
            }
            let (a, b, c) = (&m.points[0], &m.points[1], &m.points[2]);
            let v1 = (a.x - b.x, a.y - b.y);
            let v2 = (c.x - b.x, c.y - b.y);
            let dot = v1.0 * v2.0 + v1.1 * v2.1;
            let m1 = v1.0.hypot(v1.1);
            let m2 = v2.0.hypot(v2.1);
            if m1 == 0.0 || m2 == 0.0 {
                return String::new();
            }
            let cos = (dot / (m1 * m2)).clamp(-1.0, 1.0);
            format!("{:.1}°", cos.acos().to_degrees())
        }
        "measure-radius" => {
            if m.points.len() < 2 {
                return String::new();
            }
            let rx = (m.points[1].x - m.points[0].x).abs() / 2.0;
            let ry = (m.points[1].y - m.points[0].y).abs() / 2.0;
            format!("R {}", fmt_len((rx * sx).max(ry * sy)))
        }
        _ => String::new(),
    }
}

fn unit_to_inches(u: &str) -> f64 {
    match u {
        "ft" | "ft-in" => 12.0,
        "mm" => 1.0 / 25.4,
        "cm" => 10.0 / 25.4,
        "m" => 1000.0 / 25.4,
        _ => 1.0,
    }
}

/// The scale a markup measures in — the frontend's `calibrationForMarkup`: its
/// own pinned scale, else the smallest viewport its first point is in, else the
/// page's scale, else the document's. Returns `(in_per_pt_x, in_per_pt_y)`,
/// where `yScale` provides an independent vertical scale when set.
fn find_calibration(cals: &serde_json::Value, page: u32, scale_id: Option<&str>, at: Option<(f64, f64)>) -> Option<(f64, f64)> {
    let arr = cals.as_array()?;
    let axis_in_per_pt = |obj: &serde_json::Value| -> Option<f64> {
        let pdf_d = obj.get("pdfDistance").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let real_d = obj.get("realDistance").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let unit = obj.get("unit").and_then(|v| v.as_str()).unwrap_or("in");
        (pdf_d > 0.0 && real_d > 0.0).then_some(real_d * unit_to_inches(unit) / pdf_d)
    };
    let scale_of = |c: &serde_json::Value| -> Option<(f64, f64)> {
        let sx = axis_in_per_pt(c)?;
        let sy = c.get("yScale").and_then(axis_in_per_pt).unwrap_or(sx);
        Some((sx, sy))
    };
    if let Some(sid) = scale_id {
        if let Some(c) = arr.iter().find(|c| c.get("id").and_then(|v| v.as_str()) == Some(sid)) {
            if let Some(s) = scale_of(c) {
                return Some(s);
            }
        }
    }
    if let Some((x, y)) = at {
        let mut best: Option<(f64, &serde_json::Value)> = None;
        for c in arr {
            let Some(v) = c.get("viewport") else { continue };
            if c.get("page").and_then(|v| v.as_i64()) != Some(page as i64) {
                continue;
            }
            let f = |k: &str| v.get(k).and_then(|n| n.as_f64()).unwrap_or(0.0);
            let (vx, vy, vw, vh) = (f("x"), f("y"), f("w"), f("h"));
            if x < vx || x > vx + vw || y < vy || y > vy + vh {
                continue;
            }
            if best.map_or(true, |(a, _)| vw * vh <= a) {
                best = Some((vw * vh, c));
            }
        }
        if let Some(s) = best.and_then(|(_, c)| scale_of(c)) {
            return Some(s);
        }
    }
    let mut global: Option<(f64, f64)> = None;
    for c in arr {
        if c.get("viewport").is_some() {
            continue;
        }
        let Some(s) = scale_of(c) else { continue };
        let cp = c.get("page").and_then(|v| v.as_i64()).unwrap_or(-1);
        if cp >= 0 && cp as u32 == page {
            return Some(s);
        }
        if cp == -1 {
            global = Some(s);
        }
    }
    global
}

/// Paint `payload.markups` into the pages' own content streams.
///
/// `whole_document` distinguishes the two callers. Export-flattened saves paint
/// every markup and then drop each page's `/Annots` and the foenix XMP, because
/// nothing is left to describe. Flattening a *selection* must do neither: the
/// page's own annotations (links, form fields, another tool's comments) are not
/// ours to delete, and the XMP is rewritten from the app's state on the next
/// save anyway.
fn flatten_markups(
    doc: &mut Document,
    pages: &BTreeMap<u32, ObjectId>,
    payload: &SavePayload,
    fonts: &FontSet,
    whole_document: bool,
) -> Result<(), String> {
    let mut by_page: BTreeMap<u32, Vec<&crate::model::Markup>> = BTreeMap::new();
    for m in &payload.markups {
        by_page.entry(m.page).or_default().push(m);
    }
    for (page_no, marks) in by_page {
        let page_no1 = page_no + 1;
        let Some(page_id) = pages.get(&page_no1).copied() else { continue };
        let pbox = page_box(doc, page_id);
        let rot = page_rotation(doc, page_id);

        let mut painter = Painter::new();
        let mut xobjects: Vec<(String, ObjectId)> = Vec::new();
        // Names already on the page, so this flatten cannot overwrite one. The
        // counter used to restart at 1 per call, which was harmless while
        // flattening happened once on the way out of the door — but a per-markup
        // flatten runs repeatedly on a live document, so the second snapshot
        // claimed `/FxSn1` from the first and the first then drew the second's
        // artwork. Silent, and saved that way.
        let mut taken = resource_names(doc, page_id, b"XObject");
        // The same rule for graphics states: a page of its own may well have a
        // /GS0, and the alpha we merge in must not be the one it reads.
        let mut gs_taken = resource_names(doc, page_id, b"ExtGState");
        let mut extgstates: Vec<(String, lopdf::Dictionary)> = Vec::new();
        for m in &marks {
            // Wrap each flattened markup in marked content `/FxFlat << /FxId (...) >> BDC ... EMC`
            // so Unflatten can later remove it surgically without touching any surrounding page content.
            let esc_id = m.id.replace('\\', "\\\\").replace('(', "\\(").replace(')', "\\)");
            painter.op(&format!("/FxFlat << /FxId ({esc_id}) >> BDC"));
            // Placed pictures go on the page as XObjects — the painter cannot
            // draw either one. Snapshots were missing here, so flattening threw
            // every captured region away silently: `paint_markup` has no arm for
            // them, and the annotation carrying the artwork is dropped below.
            let is_pdf_artwork = m.kind == "snapshot"
                || m.image_data.as_deref().map_or(false, |u| u.starts_with("data:application/pdf"));
            if m.kind == "image" || m.kind == "snapshot" || (m.kind == "stamp" && m.image_data.is_some()) {
                let imported = match (&m.image_data, is_pdf_artwork) {
                    (Some(url), true) => import_snapshot_form(doc, url)?,
                    (Some(url), false) => add_image_xobject(doc, url)?.map(|(id, _)| id),
                    (None, _) => None,
                };
                if let (Some(xid), Some(pt)) = (imported, m.points.first()) {
                    let name = next_free_name(&mut taken, if is_pdf_artwork { "FxSn" } else { "FxIm" });
                    let (base, _, states) =
                        crate::annotate::alpha_states(m).named(|prefix| next_free_name(&mut gs_taken, prefix));
                    extgstates.extend(states);
                    painter.save_state();
                    if let Some(gs) = &base {
                        painter.gs(gs);
                    }
                    // A picture is turned like anything else. This arm bypasses
                    // `paint_public`, so it has to apply the markup's own
                    // rotation itself — inside the same q/Q as the placement.
                    if let Some(cm) = crate::annotate::rotation_cm(m, rot, pbox) {
                        painter.op(&cm);
                    }
                    let (dw, dh) = if m.kind == "stamp" { (110.0, 34.0) } else { (100.0, 80.0) };
                    painter.op(&crate::annotate::place_unit_box(pt, m.width.unwrap_or(dw), m.height.unwrap_or(dh), rot, pbox));
                    painter.op(&format!("/{name} Do"));
                    painter.restore_state();
                    xobjects.push((name, xid));
                    painter.op("EMC");
                    continue;
                }
            }
            let geom_ok = !m.points.is_empty();
            if geom_ok {
                // paint via the same code path as AP generation by building a temporary annotation-less painter
                let label = compute_label(m, payload);
                let (base, scopes, states) =
                    crate::annotate::alpha_states(m).named(|prefix| next_free_name(&mut gs_taken, prefix));
                extgstates.extend(states);
                if let Some(name) = &base {
                    painter.save_state();
                    painter.gs(name);
                }
                paint_for_flatten(doc, m, rot, pbox, &mut painter, &label, fonts, &scopes);
                if base.is_some() {
                    painter.restore_state();
                }
            }
            painter.op("EMC");
        }

        // wrap in q/Q and append as new content stream
        let mut content = b"\nq\n".to_vec();
        content.extend_from_slice(&painter.finish());
        content.extend_from_slice(b"\nQ\n");
        let mut stream = Stream::new(dictionary! {}, content);
        stream.compress().map_err(|e| e.to_string())?;
        let stream_id = doc.add_object(Object::Stream(stream));

        // append to page Contents
        append_contents(doc, page_id, stream_id);
        // merge font + xobject + graphics-state resources
        merge_resources(doc, page_id, fonts, xobjects, extgstates);
        if whole_document {
            // drop all annotations on this page
            with_dict(doc, page_id, |d| {
                d.remove(b"Annots");
            });
        }
    }
    if whole_document {
        // remove foenix XMP & blob table (flatten is one-way)
        if let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
            with_dict(doc, root_id, |d| {
                d.remove(b"Metadata");
                d.remove(FXBLOBS_KEY);
            });
        }
    }
    Ok(())
}

/// The names already in one of a page's resource sub-dictionaries (`/XObject`,
/// `/ExtGState`, …), so a name merged in cannot take one of them over.
fn resource_names(doc: &Document, page_id: ObjectId, key: &[u8]) -> std::collections::HashSet<Vec<u8>> {
    let mut out = std::collections::HashSet::new();
    let Some(res) = doc.get_dictionary(page_id).ok().and_then(|d| d.get(b"Resources").ok()).and_then(|o| deref(doc, o)) else {
        return out;
    };
    let Some(sub) = res.as_dict().ok().and_then(|d| d.get(key).ok()).and_then(|o| deref(doc, o)).and_then(|o| o.as_dict().ok()) else {
        return out;
    };
    for (k, _) in sub.iter() {
        out.insert(k.clone());
    }
    out
}

/// `prefix1`, `prefix2`, … — the first that is not taken. Claims it, so repeated
/// calls within one flatten do not collide either.
fn next_free_name(taken: &mut std::collections::HashSet<Vec<u8>>, prefix: &str) -> String {
    let mut n = 1;
    loop {
        let cand = format!("{prefix}{n}");
        if taken.insert(cand.clone().into_bytes()) {
            return cand;
        }
        n += 1;
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_for_flatten(
    _doc: &mut Document,
    m: &crate::model::Markup,
    rot: i64,
    b: crate::annotate::PageBox,
    painter: &mut Painter,
    label: &str,
    fonts: &FontSet,
    scopes: &crate::annotate::Scopes,
) {
    crate::annotate::paint_public(m, painter, rot, b, label, fonts, scopes);
}

/// The fonts a set of markups draws its text in, prepared — see
/// `FontSet::prepare`, which has to see every string before anything is
/// painted, because an embedded face is a subset of the glyphs it was told about.
fn prepared_fonts(doc: &mut Document, markups: &[crate::model::Markup]) -> FontSet {
    let mut fonts = FontSet::add(doc, "Helvetica");
    // Text boxes, callouts, and measurement labels are lettered in the markup's
    // own family/weight/slant; stamps and counts stay Helvetica.
    let variants: Vec<crate::model::Markup> = markups
        .iter()
        .filter(|m| crate::annotate::is_text_box(m))
        .flat_map(crate::annotate::style_variants)
        .collect();
    let texts: Vec<(&crate::model::Markup, String)> = markups
        .iter()
        .filter(|m| crate::annotate::is_text_box(m))
        .map(|m| (m, crate::annotate::drawn_text(m)))
        .chain(
            markups
                .iter()
                .filter(|m| crate::annotate::uses_label_font(m))
                .map(|m| (m, crate::annotate::label_font_text(m))),
        )
        .chain(variants.iter().map(|v| (v, v.text.clone().unwrap_or_default())))
        .collect();
    fonts.prepare(doc, &texts);
    fonts
}

/// Marks the opening stream of a page whose own content we have isolated, so a
/// second flatten onto the same page appends rather than wrapping again.
const WRAP_KEY: &[u8] = b"FxWrap";

/// How many `q` the page's own content leaves open at its end.
fn unclosed_saves(doc: &Document, page_id: ObjectId) -> usize {
    let Ok(bytes) = doc.get_page_content(page_id) else { return 0 };
    let Ok(content) = lopdf::content::Content::decode(&bytes) else { return 0 };
    let mut depth: i64 = 0;
    for op in &content.operations {
        match op.operator.as_str() {
            "q" => depth += 1,
            "Q" => depth = (depth - 1).max(0),
            _ => {}
        }
    }
    depth as usize
}

/// Append `stream_id` to the page's content, drawn in the page's *default*
/// coordinate system.
///
/// A page's own content is free to change the graphics state at its top level
/// and leave it changed — CAD output routinely opens with `0.06 0 0 0.06 0 0 cm`
/// and never restores it (the sample CAD sheet does exactly this) — and may leave `q`
/// unclosed. Anything appended after it inherits that state: a flattened
/// markup painted at 6% of its size in the corner of the sheet, which reads as
/// the markup vanishing. So the first time, the existing streams are wrapped
/// as `q … Q` (with a `Q` for every save they leave open), and what we append
/// starts from the default state. The opening stream carries `WRAP_KEY`; once
/// it is there the page ends balanced and further appends need no wrapping, so
/// repeated flattens do not nest ever deeper.
pub(crate) fn append_contents(doc: &mut Document, page_id: ObjectId, stream_id: ObjectId) {
    let existing: Vec<Object> = match doc
        .get_object(page_id)
        .ok()
        .and_then(|o| o.as_dict().ok().and_then(|d| d.get(b"Contents").ok().cloned()))
    {
        // `/Contents 30 0 R` may name an array of streams rather than a stream
        // (the PS1 sample does): nested inside our array it was a non-stream
        // entry, which qpdf warns about and a stricter reader drops the page for
        Some(Object::Reference(id)) => match doc.get_object(id) {
            Ok(Object::Array(ids)) => ids.clone(),
            _ => vec![Object::Reference(id)],
        },
        Some(Object::Array(ids)) => ids,
        Some(Object::Stream(s)) => vec![Object::Reference(doc.add_object(Object::Stream(s)))],
        _ => Vec::new(),
    };
    if existing.is_empty() {
        with_dict(doc, page_id, |d| d.set("Contents", Object::Reference(stream_id)));
        return;
    }
    let wrapped = existing
        .first()
        .and_then(|o| o.as_reference().ok())
        .and_then(|id| doc.get_object(id).ok())
        .and_then(|o| o.as_stream().ok())
        .is_some_and(|s| s.dict.has(WRAP_KEY));
    let mut ids = Vec::with_capacity(existing.len() + 3);
    if wrapped {
        ids.extend(existing);
    } else {
        let open_saves = unclosed_saves(doc, page_id);
        let open = doc.add_object(Object::Stream(Stream::new(dictionary! { WRAP_KEY => true }, b"q\n".to_vec())));
        // newline-terminated, like every stream we add: a reader that joins
        // streams without a separator otherwise reads "Q" + "q" as one
        // unknown operator "Qq", and the restore is silently lost
        let mut tail = b"\nQ".repeat(1 + open_saves);
        tail.push(b'\n');
        let close = doc.add_object(Object::Stream(Stream::new(dictionary! {}, tail)));
        ids.push(Object::Reference(open));
        ids.extend(existing);
        ids.push(Object::Reference(close));
    }
    ids.push(Object::Reference(stream_id));
    with_dict(doc, page_id, |d| d.set("Contents", Object::Array(ids)));
}

pub(crate) fn merge_resources(
    doc: &mut Document,
    page_id: ObjectId,
    fonts: &FontSet,
    xobjects: Vec<(String, ObjectId)>,
    extgstates: Vec<(String, Dictionary)>,
) {
    // ensure page /Resources is a direct dict containing our fonts/xobjects
    let res_obj = doc
        .get_object(page_id)
        .ok()
        .and_then(|o| o.as_dict().ok().and_then(|d| d.get(b"Resources").ok().cloned()));
    let mut res_dict: Dictionary = match res_obj {
        Some(Object::Dictionary(d)) => d,
        Some(Object::Reference(id)) => match doc.get_object(id).ok() {
            Some(Object::Dictionary(d)) => d.clone(),
            _ => Dictionary::new(),
        },
        _ => Dictionary::new(),
    };
    // merge fonts
    let mut font_dict: Dictionary = match res_dict.get(b"Font") {
        Ok(Object::Dictionary(d)) => d.clone(),
        Ok(Object::Reference(id)) => match doc.get_object(*id).ok() {
            Some(Object::Dictionary(d)) => d.clone(),
            _ => Dictionary::new(),
        },
        _ => Dictionary::new(),
    };
    // prefixed names, so merging into a page that has its own /F1 leaves it alone
    for (name, font) in fonts.resource_dict().iter() {
        font_dict.set(name.clone(), font.clone());
    }
    res_dict.set("Font", Object::Dictionary(font_dict));
    if !xobjects.is_empty() {
        let mut xd: Dictionary = match res_dict.get(b"XObject") {
            Ok(Object::Dictionary(d)) => d.clone(),
            // An indirect /XObject is as legal as a direct one, and the /Font
            // branch above already resolves it. Falling through to an empty
            // dictionary here dropped every image the page already had.
            Ok(Object::Reference(id)) => doc.get_object(*id).ok().and_then(|o| o.as_dict().ok()).cloned().unwrap_or_default(),
            _ => Dictionary::new(),
        };
        for (name, id) in xobjects {
            xd.set(name, Object::Reference(id));
        }
        res_dict.set("XObject", Object::Dictionary(xd));
    }
    if !extgstates.is_empty() {
        // resolved the same way as /Font and /XObject above — an indirect
        // /ExtGState is as legal as a direct one, and replacing it wholesale
        // would drop the alpha the page's own content already relies on
        let mut gd: Dictionary = match res_dict.get(b"ExtGState") {
            Ok(Object::Dictionary(d)) => d.clone(),
            Ok(Object::Reference(id)) => doc.get_object(*id).ok().and_then(|o| o.as_dict().ok()).cloned().unwrap_or_default(),
            _ => Dictionary::new(),
        };
        for (name, dict) in extgstates {
            gd.set(name, Object::Dictionary(dict));
        }
        res_dict.set("ExtGState", Object::Dictionary(gd));
    }
    with_dict(doc, page_id, |d| d.set("Resources", Object::Dictionary(res_dict)));
}

fn write_xmp(doc: &mut Document, payload: &SavePayload) {
    // Hoist large inline payloads (`imageData`, captures, attachments, colorSource)
    // out of XMP into content-addressed `/FxBlobs` indirect PDF streams so identical
    // stamps/images deduplicate and unchanged blobs cost 0 bytes on incremental saves.
    let existing_blobs = read_existing_fxblobs(doc);
    let mut active_blobs: BTreeMap<String, ObjectId> = BTreeMap::new();
    let has_heavy_blob = payload.markups.iter().any(|m| {
        m.image_data.as_ref().is_some_and(|s| s.len() >= FXBLOB_MIN_LEN)
            || m.attachment.as_ref().is_some_and(|a| a.data_base64.len() >= FXBLOB_MIN_LEN)
            || m.captures.is_some()
            || m.color_source.is_some()
    });

    let xmp_bytes = if has_heavy_blob {
        let mut slim = payload.clone();
        for m in &mut slim.markups {
            if let Some(img) = m.image_data.as_mut() {
                intern_fxblob_str(doc, &existing_blobs, &mut active_blobs, img);
            }
            if let Some(att) = m.attachment.as_mut() {
                intern_fxblob_str(doc, &existing_blobs, &mut active_blobs, &mut att.data_base64);
            }
            if let Some(cap) = m.captures.as_mut() {
                intern_fxblob_json(doc, &existing_blobs, &mut active_blobs, cap);
            }
            if let Some(cs) = m.color_source.as_mut() {
                intern_fxblob_json(doc, &existing_blobs, &mut active_blobs, cs);
            }
        }
        build_xmp(&slim)
    } else {
        build_xmp(payload)
    };

    let stream = Stream::new(
        dictionary! {
            "Type" => "Metadata",
            "Subtype" => "XML",
        },
        xmp_bytes,
    );
    let id = doc.add_object(Object::Stream(stream));
    if let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        with_dict(doc, root_id, |d| {
            d.set("Metadata", Object::Reference(id));
            if active_blobs.is_empty() {
                d.remove(FXBLOBS_KEY);
            } else {
                let mut bd = Dictionary::new();
                for (k, oid) in &active_blobs {
                    bd.set(k.as_bytes().to_vec(), Object::Reference(*oid));
                }
                d.set(FXBLOBS_KEY, Object::Dictionary(bd));
            }
        });
    }
}

// ---------------- bookmarks / outlines ----------------

/// The user's bookmarks, into the PDF's own outline so every viewer has them;
/// `mark` tags them as ours (`OUTLINE_KEY`) for the next save to replace.
fn write_outlines(doc: &mut Document, payload: &SavePayload, mark: bool) {
    let user_bms: Vec<&crate::model::Bookmark> = payload.bookmarks.iter().filter(|b| !b.is_pdf_outline).collect();
    if user_bms.is_empty() {
        return;
    }
    let pages = doc.get_pages();
    // find or create Outlines root
    let catalog_id = match doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        Ok(id) => id,
        Err(_) => return,
    };
    let outlines_ref = doc
        .get_object(catalog_id)
        .ok()
        .and_then(|o| o.as_dict().ok().and_then(|d| d.get(b"Outlines").ok().cloned()));
    let outlines_id = match outlines_ref {
        Some(Object::Reference(id)) => id,
        _ => {
            let id = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Outlines", "Count" => 0 }));
            with_dict(doc, catalog_id, |d| d.set("Outlines", Object::Reference(id)));
            id
        }
    };

    // build items; track created top-level ids
    fn build_items(
        doc: &mut Document,
        bm: &crate::model::Bookmark,
        parent: ObjectId,
        pages: &BTreeMap<u32, ObjectId>,
        mark: bool,
    ) -> Vec<ObjectId> {
        let mut item = dictionary! {
            "Title" => pdf_text(&bm.title),
            "Parent" => Object::Reference(parent),
        };
        if mark {
            // ours to replace next time — see `drop_our_outlines`
            item.set(OUTLINE_KEY, true);
        }
        if bm.page >= 0 {
            if let Some(pid) = pages.get(&(bm.page as u32 + 1)) {
                item.set("Dest", Object::Array(vec![Object::Reference(*pid), Object::Name(b"XYZ".to_vec()), Object::Null, Object::Null, Object::Null]));
            }
        }
        let id = doc.add_object(Object::Dictionary(item));
        let kids: Vec<ObjectId> = bm.children.iter().flat_map(|c| build_items(doc, c, id, pages, mark)).collect();
        if !kids.is_empty() {
            // link children
            for (i, kid) in kids.iter().enumerate() {
                with_dict(doc, *kid, |d| {
                    if i > 0 {
                        d.set("Prev", Object::Reference(kids[i - 1]));
                    }
                    if i + 1 < kids.len() {
                        d.set("Next", Object::Reference(kids[i + 1]));
                    }
                });
            }
            with_dict(doc, id, |d| {
                d.set("First", Object::Reference(kids[0]));
                d.set("Last", Object::Reference(*kids.last().unwrap()));
                d.set("Count", kids.len() as i64);
            });
        }
        vec![id]
    }

    let top: Vec<ObjectId> = user_bms.iter().flat_map(|b| build_items(doc, b, outlines_id, &pages, mark)).collect();
    if top.is_empty() {
        return;
    }
    for (i, id) in top.iter().enumerate() {
        with_dict(doc, *id, |d| {
            if i > 0 {
                d.set("Prev", Object::Reference(top[i - 1]));
            }
            if i + 1 < top.len() {
                d.set("Next", Object::Reference(top[i + 1]));
            }
        });
    }
    // append to existing outline list if present, else set as first
    let (first, last, count) = doc
        .get_object(outlines_id)
        .ok()
        .and_then(|o| o.as_dict().ok().map(|d| {
            (
                d.get(b"First").ok().and_then(|o| o.as_reference().ok()),
                d.get(b"Last").ok().and_then(|o| o.as_reference().ok()),
                d.get(b"Count").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0),
            )
        }))
        .unwrap_or((None, None, 0));
    match (first, last) {
        (Some(_f), Some(l)) => {
            with_dict(doc, l, |d| d.set("Next", Object::Reference(top[0])));
            with_dict(doc, top[0], |d| d.set("Prev", Object::Reference(l)));
            with_dict(doc, outlines_id, |d| {
                d.set("Last", Object::Reference(*top.last().unwrap()));
                d.set("Count", count + top.len() as i64);
            });
        }
        _ => {
            with_dict(doc, outlines_id, |d| {
                d.set("First", Object::Reference(top[0]));
                d.set("Last", Object::Reference(*top.last().unwrap()));
                d.set("Count", top.len() as i64);
            });
        }
    }
}

/// Catalog key tracking consecutive incremental saves so the 6th save compacts cleanly.
const INCR_COUNT_KEY: &[u8] = b"FxIncrCount";
/// Auto-compact via full `prune_unreachable` save after this many incremental appends.
const MAX_INCREMENTAL_SAVES: i64 = 5;
/// Only use incremental updates on files >= 2 MB (small files rewrite in < 3ms already).
const INCREMENTAL_MIN_BYTES: usize = 2 * 1024 * 1024;

fn hash_pdf_object<H: std::hash::Hasher>(obj: &Object, h: &mut H) {
    use std::hash::Hash;
    match obj {
        Object::Null => 0u8.hash(h),
        Object::Boolean(b) => {
            1u8.hash(h);
            b.hash(h);
        }
        Object::Integer(i) => {
            2u8.hash(h);
            i.hash(h);
        }
        Object::Real(r) => {
            3u8.hash(h);
            r.to_bits().hash(h);
        }
        Object::Name(n) => {
            4u8.hash(h);
            n.hash(h);
        }
        Object::String(s, f) => {
            5u8.hash(h);
            s.hash(h);
            matches!(f, StringFormat::Hexadecimal).hash(h);
        }
        Object::Array(a) => {
            6u8.hash(h);
            a.len().hash(h);
            for item in a {
                hash_pdf_object(item, h);
            }
        }
        Object::Dictionary(d) => {
            7u8.hash(h);
            d.len().hash(h);
            for (k, v) in d.iter() {
                k.hash(h);
                hash_pdf_object(v, h);
            }
        }
        Object::Reference(id) => {
            8u8.hash(h);
            id.hash(h);
        }
        Object::Stream(s) => {
            9u8.hash(h);
            s.dict.len().hash(h);
            for (k, v) in s.dict.iter() {
                k.hash(h);
                hash_pdf_object(v, h);
            }
            s.content.len().hash(h);
            // Hash full payload for small streams; for large image/content streams
            // hash length + head/tail slice in O(1) so we never scan 100MB of JPEGs.
            if s.content.len() <= 4096 {
                s.content.hash(h);
            } else {
                s.content[..64].hash(h);
                s.content[s.content.len() - 64..].hash(h);
            }
        }
    }
}

fn object_fingerprint(obj: &Object) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::Hasher;
    let mut hasher = DefaultHasher::new();
    hash_pdf_object(obj, &mut hasher);
    hasher.finish()
}

fn write_pdf_name(out: &mut Vec<u8>, name: &[u8]) {
    out.push(b'/');
    for &b in name {
        let needs_hex = !(0x21..=0x7E).contains(&b)
            || matches!(b, b'#' | b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%');
        if needs_hex {
            let _ = write!(out, "#{:02X}", b);
        } else {
            out.push(b);
        }
    }
}

fn write_pdf_object(out: &mut Vec<u8>, obj: &Object) {
    match obj {
        Object::Null => out.extend_from_slice(b"null"),
        Object::Boolean(true) => out.extend_from_slice(b"true"),
        Object::Boolean(false) => out.extend_from_slice(b"false"),
        Object::Integer(i) => {
            let _ = write!(out, "{i}");
        }
        Object::Real(r) => {
            if r.is_finite() {
                let mut s = format!("{:.6}", *r as f64);
                if s.contains('.') {
                    while s.ends_with('0') {
                        s.pop();
                    }
                    if s.ends_with('.') {
                        s.pop();
                    }
                }
                if s == "-0" || s.is_empty() {
                    out.push(b'0');
                } else {
                    out.extend_from_slice(s.as_bytes());
                }
            } else {
                out.push(b'0');
            }
        }
        Object::Name(n) => write_pdf_name(out, n),
        Object::String(bytes, StringFormat::Hexadecimal) => {
            out.push(b'<');
            for &b in bytes {
                let _ = write!(out, "{:02X}", b);
            }
            out.push(b'>');
        }
        Object::String(bytes, StringFormat::Literal) => {
            out.push(b'(');
            for &b in bytes {
                match b {
                    b'\\' => out.extend_from_slice(b"\\\\"),
                    b'(' => out.extend_from_slice(b"\\("),
                    b')' => out.extend_from_slice(b"\\)"),
                    b'\r' => out.extend_from_slice(b"\\r"),
                    b'\n' => out.extend_from_slice(b"\\n"),
                    _ => out.push(b),
                }
            }
            out.push(b')');
        }
        Object::Array(arr) => {
            out.push(b'[');
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(b' ');
                }
                write_pdf_object(out, item);
            }
            out.push(b']');
        }
        Object::Dictionary(dict) => {
            out.extend_from_slice(b"<<");
            for (k, v) in dict.iter() {
                out.push(b' ');
                write_pdf_name(out, k);
                out.push(b' ');
                write_pdf_object(out, v);
            }
            out.extend_from_slice(b" >>");
        }
        Object::Reference((id, gen)) => {
            let _ = write!(out, "{id} {gen} R");
        }
        Object::Stream(stream) => {
            let mut d = stream.dict.clone();
            d.set("Length", Object::Integer(stream.content.len() as i64));
            write_pdf_object(out, &Object::Dictionary(d));
            out.extend_from_slice(b"\nstream\n");
            out.extend_from_slice(&stream.content);
            out.extend_from_slice(b"\nendstream");
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum XrefKind {
    /// Classic ASCII `xref` table + `trailer` dict (ISO 32000-1 §7.5.4).
    Classic,
    /// PDF 1.5+ Cross-Reference Stream `/Type /XRef` (ISO 32000-1 §7.5.8).
    Stream,
}

/// Locate the final `startxref` offset of `data` and classify whether it points
/// to a classic ASCII `xref` table or a PDF 1.5+ Cross-Reference Stream.
fn find_startxref_kind(data: &[u8]) -> Option<(u64, XrefKind)> {
    let tail_start = data.len().saturating_sub(2048);
    let tail = &data[tail_start..];
    // Scan backward for the last occurrence of `startxref`.
    let mut pos = None;
    let needle = b"startxref";
    if tail.len() >= needle.len() {
        for i in (0..=tail.len() - needle.len()).rev() {
            if &tail[i..i + needle.len()] == needle {
                pos = Some(tail_start + i + needle.len());
                break;
            }
        }
    }
    let mut i = pos?;
    while i < data.len() && matches!(data[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    let (offset, _) = parse_ascii_u64(data, i)?;
    let mut x = offset as usize;
    while x < data.len() && matches!(data[x], b' ' | b'\t' | b'\r' | b'\n') {
        x += 1;
    }
    if data.get(x..x + 4) == Some(b"xref") {
        return Some((offset, XrefKind::Classic));
    }
    // Check for an indirect `/Type /XRef` stream object (`<num> <gen> obj << ... /XRef ... >>`).
    if data.get(x).is_some_and(|b| b.is_ascii_digit()) {
        let probe_end = (x + 512).min(data.len());
        let probe = &data[x..probe_end];
        if probe.windows(5).any(|w| w == b"/XRef") {
            return Some((offset, XrefKind::Stream));
        }
    }
    None
}

/// Build an ISO 32000-1 §7.5.6 incremental update tail (containing ONLY newly
/// created and modified objects + matching classic `xref` or `/Type /XRef`
/// stream with `/Prev` + `startxref` + `%%EOF`) to append onto `orig_bytes`.
///
/// Returns `Ok(None)` whenever a clean full rewrite + compaction is required
/// (file < `min_bytes`, encrypted PDF, hybrid `/XRefStm`, or
/// `/FxIncrCount >= MAX_INCREMENTAL_SAVES`).
pub(crate) fn build_incremental_save_tail(
    orig_bytes: &[u8],
    payload: &SavePayload,
    min_bytes: usize,
) -> Result<Option<Vec<u8>>, String> {
    if orig_bytes.len() < min_bytes {
        return Ok(None);
    }
    let Some((prev_xref, xref_kind)) = find_startxref_kind(orig_bytes) else {
        return Ok(None);
    };
    let mut doc = load_pdf_mem(orig_bytes).map_err(|e| format!("parse pdf: {e}"))?;
    if doc.is_encrypted() || doc.trailer.has(b"Encrypt") || doc.trailer.has(b"XRefStm") {
        return Ok(None);
    }
    let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) else {
        return Ok(None);
    };
    let prev_count = doc
        .get_dictionary(root_id)
        .ok()
        .and_then(|d| d.get(INCR_COUNT_KEY).ok())
        .and_then(|o| o.as_i64().ok())
        .unwrap_or(0);
    if prev_count >= MAX_INCREMENTAL_SAVES {
        return Ok(None);
    }

    // Snapshot pre-mutation object fingerprints (O(1) per large stream) so we
    // serialize ONLY objects that actually changed or were created.
    let orig_max_id = doc.max_id;
    let before_hashes: HashMap<ObjectId, u64> = doc
        .objects
        .iter()
        .map(|(&id, obj)| (id, object_fingerprint(obj)))
        .collect();

    apply_non_flatten_payload(&mut doc, payload);
    with_dict(&mut doc, root_id, |d| {
        d.set(INCR_COUNT_KEY, Object::Integer(prev_count + 1));
    });

    // Collect every new or modified object sorted by object number.
    let mut dirty: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter_map(|(&id, obj)| {
            if id.0 > orig_max_id {
                return Some(id);
            }
            match before_hashes.get(&id) {
                Some(&old_h) if old_h == object_fingerprint(obj) => None,
                _ => Some(id),
            }
        })
        .collect();
    dirty.sort_unstable_by_key(|id| id.0);
    if dirty.is_empty() {
        return Ok(None);
    }

    let base_offset = orig_bytes.len() as u64;
    let mut tail: Vec<u8> = Vec::with_capacity(16 * 1024);
    if !orig_bytes.ends_with(b"\n") {
        tail.push(b'\n');
    }

    let mut entries: Vec<(ObjectId, u64)> = Vec::with_capacity(dirty.len() + 1);
    for id in dirty {
        let Some(obj) = doc.objects.get(&id) else { continue };
        let offset = base_offset + tail.len() as u64;
        entries.push((id, offset));
        let _ = write!(tail, "{} {} obj\n", id.0, id.1);
        write_pdf_object(&mut tail, obj);
        tail.extend_from_slice(b"\nendobj\n");
    }

    let new_xref_offset = base_offset + tail.len() as u64;
    let prev_size = doc
        .trailer
        .get(b"Size")
        .ok()
        .and_then(|o| o.as_i64().ok())
        .unwrap_or(0)
        .max(0) as u32;
    let max_dirty = entries.last().map(|(id, _)| id.0).unwrap_or(0);
    let max_obj_num = prev_size.saturating_sub(1).max(doc.max_id).max(max_dirty);

    match xref_kind {
        XrefKind::Classic => {
            tail.extend_from_slice(b"xref\n");
            // Emit contiguous subsections (`start count` + exact 20-byte ISO 32000 entries).
            let mut i = 0;
            while i < entries.len() {
                let start_num = entries[i].0 .0;
                let mut end = i + 1;
                while end < entries.len() && entries[end].0 .0 == entries[end - 1].0 .0 + 1 {
                    end += 1;
                }
                let count = end - i;
                let _ = write!(tail, "{start_num} {count}\n");
                for &(id, off) in &entries[i..end] {
                    let _ = write!(tail, "{:010} {:05} n \n", off, id.1);
                }
                i = end;
            }

            let mut trailer = doc.trailer.clone();
            trailer.set("Size", Object::Integer(max_obj_num as i64 + 1));
            trailer.set("Prev", Object::Integer(prev_xref as i64));
            for strip_k in [b"XRefStm".as_slice(), b"W", b"Index", b"Filter", b"DecodeParms", b"Length", b"Type"] {
                trailer.remove(strip_k);
            }
            tail.extend_from_slice(b"trailer\n");
            write_pdf_object(&mut tail, &Object::Dictionary(trailer));
            let _ = write!(tail, "\nstartxref\n{new_xref_offset}\n%%EOF\n");
        }
        XrefKind::Stream => {
            // Allocate a fresh object id for the incremental `/Type /XRef` stream itself
            // and include its own entry in `/Index` + stream body per ISO 32000-1 §7.5.8.2.
            let xref_id: ObjectId = (max_obj_num + 1, 0);
            entries.push((xref_id, new_xref_offset));

            let wide_offset = new_xref_offset > u32::MAX as u64;
            let off_bytes: i64 = if wide_offset { 8 } else { 4 };
            let mut index_arr: Vec<Object> = Vec::new();
            let mut body: Vec<u8> = Vec::with_capacity(entries.len() * (1 + off_bytes as usize + 2));

            let mut i = 0;
            while i < entries.len() {
                let start_num = entries[i].0 .0;
                let mut end = i + 1;
                while end < entries.len() && entries[end].0 .0 == entries[end - 1].0 .0 + 1 {
                    end += 1;
                }
                let count = end - i;
                index_arr.push(Object::Integer(start_num as i64));
                index_arr.push(Object::Integer(count as i64));
                for &(id, off) in &entries[i..end] {
                    body.push(1u8); // type 1 = normal in-use uncompressed object
                    if wide_offset {
                        body.extend_from_slice(&off.to_be_bytes());
                    } else {
                        body.extend_from_slice(&(off as u32).to_be_bytes());
                    }
                    body.extend_from_slice(&id.1.to_be_bytes());
                }
                i = end;
            }

            let mut xref_dict = doc.trailer.clone();
            for strip_k in [b"XRefStm".as_slice(), b"Filter", b"DecodeParms"] {
                xref_dict.remove(strip_k);
            }
            xref_dict.set("Type", Object::Name(b"XRef".to_vec()));
            xref_dict.set("Size", Object::Integer(xref_id.0 as i64 + 1));
            xref_dict.set("Prev", Object::Integer(prev_xref as i64));
            xref_dict.set(
                "W",
                Object::Array(vec![Object::Integer(1), Object::Integer(off_bytes), Object::Integer(2)]),
            );
            xref_dict.set("Index", Object::Array(index_arr));
            xref_dict.set("Length", Object::Integer(body.len() as i64));

            let _ = write!(tail, "{} {} obj\n", xref_id.0, xref_id.1);
            write_pdf_object(&mut tail, &Object::Stream(Stream::new(xref_dict, body)));
            let _ = write!(tail, "\nendobj\nstartxref\n{new_xref_offset}\n%%EOF\n");
        }
    }

    Ok(Some(tail))
}

pub fn save_pdf_sync(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    output_path: String,
    payload: SavePayload,
    flatten: bool,
) -> Result<(), String> {
    // Fast ISO 32000 incremental update path for in-place saves on multi-MB PDFs:
    // appends ONLY dirty annotations/pages/XMP/outlines/xref (~10–40 KB) instead
    // of re-serialising & writing tens of megabytes of untouched drawings.
    let in_place = !flatten
        && bytes.is_none()
        && input_path.as_deref() == Some(output_path.as_str())
        && !output_path.starts_with(MEM_DOC_PREFIX)
        && !output_path.starts_with(crate::vault::VAULT_DOC_PREFIX)
        && !output_path.starts_with(STAGE_DOC_PREFIX);

    let data = load_input(&bytes, &input_path)?;
    if in_place {
        if let Ok(Some(tail)) = build_incremental_save_tail(&data, &payload, INCREMENTAL_MIN_BYTES) {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&output_path)
                .map_err(|e| format!("open {output_path} for append: {e}"))?;
            f.write_all(&tail).map_err(|e| format!("append incremental update: {e}"))?;
            f.flush().map_err(|e| format!("flush {output_path}: {e}"))?;
            return Ok(());
        }
    }

    let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    apply_payload_and_save(doc, &output_path, &payload, flatten)
}

#[tauri::command]
pub async fn save_pdf(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    output_path: String,
    payload: SavePayload,
    flatten: bool,
) -> Result<(), String> {
    run_blocking(move || save_pdf_sync(input_path, bytes, output_path, payload, flatten)).await
}

pub fn save_pdf_flattened_sync(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    output_path: String,
    payload: SavePayload,
    recoverable: bool,
) -> Result<(), String> {
    let data = load_input(&bytes, &input_path)?;
    let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    if !recoverable {
        return apply_payload_and_save(doc, &output_path, &payload, true);
    }
    let pages = doc.get_pages();
    let fonts = prepared_fonts(&mut doc, &payload.markups);
    let prev = read_xmp(&doc);
    drop_our_outlines(&mut doc, &pages, legacy_bookmarks(&prev));
    flatten_markups(&mut doc, &pages, &payload, &fonts, true)?;
    crate::scales::write_page_scales(&mut doc, &pages, &payload.calibrations, false);
    append_flattened_recovery(&mut doc, &payload.markups)?;
    write_outlines(&mut doc, &payload, false);
    set_info(&mut doc, &payload.meta);
    prune_unreachable(&mut doc);
    let out = doc_to_bytes(&mut doc)?;
    std::fs::write(&output_path, &out).map_err(|e| format!("write {output_path}: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn save_pdf_flattened(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    output_path: String,
    payload: SavePayload,
    recoverable: bool,
) -> Result<(), String> {
    run_blocking(move || save_pdf_flattened_sync(input_path, bytes, output_path, payload, recoverable)).await
}

pub fn flatten_selection_sync(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    payload: SavePayload,
) -> Result<Vec<u8>, String> {
    let data = load_input(&bytes, &input_path)?;
    let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    let pages = doc.get_pages();
    let fonts = prepared_fonts(&mut doc, &payload.markups);
    flatten_markups(&mut doc, &pages, &payload, &fonts, false)?;
    append_flattened_recovery(&mut doc, &payload.markups)?;
    prune_unreachable(&mut doc);
    doc_to_bytes(&mut doc)
}

/// Flatten just the markups in `payload`, returning the rewritten PDF.
///
/// When `recoverable` is true (default true for interactive flatten), the
/// flattened markup definitions are stored in a catalog `/FxFlattened` recovery
/// stream so `unflatten_markups` can restore them later — even after saving and
/// reopening the PDF.
#[tauri::command]
pub async fn flatten_selection(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    payload: SavePayload,
) -> Result<Response, String> {
    run_blocking(move || flatten_selection_sync(input_path, bytes, payload).map(Response::new)).await
}

// ---------------- page operations ----------------

#[derive(Debug, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PageOp {
    Delete { pages: Vec<u32> },
    Extract { pages: Vec<u32> },
    Rotate { pages: Vec<u32>, angle: i64 },
    #[serde(rename_all = "camelCase")]
    /// Blank sheets after page `at`, or before it when `before` is set — the
    /// only way to put one in front of the first page.
    InsertBlank { at: u32, count: u32, width: f64, height: f64, #[serde(default)] before: bool },
    Crop { pages: Vec<u32>, #[serde(rename = "box")] crop_box: [f64; 4] },
    /// New page order, as 0-based indices into the current order. Must list
    /// every page exactly once — this is a permutation, not a partial move.
    Reorder { order: Vec<u32> },
}

/// Attributes a page inherits from its ancestors in the page tree (ISO 32000
/// 7.7.3.4). Flattening the tree drops those ancestors, so these have to be
/// pushed onto the pages themselves first.
const INHERITABLE: [&[u8]; 4] = [b"Resources", b"MediaBox", b"CropBox", b"Rotate"];

pub(crate) fn inherited_attr(doc: &Document, page_id: ObjectId, key: &[u8]) -> Option<Object> {
    let mut cur = Some(page_id);
    while let Some(id) = cur {
        if let Ok(Object::Dictionary(d)) = doc.get_object(id) {
            if let Ok(v) = d.get(key) {
                return Some(v.clone());
            }
            cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
        } else {
            break;
        }
    }
    None
}

/// Rebuild the page tree as one flat Kids array in `order`. Reordering and
/// cross-document insertion both reduce to this: work out the page ids you
/// want and in what sequence, then rewrite the tree around them.
fn set_page_order(doc: &mut Document, order: &[ObjectId]) -> Result<(), String> {
    let catalog_id = doc.trailer.get(b"Root").and_then(|o| o.as_reference()).map_err(|e| e.to_string())?;
    let pages_id = doc
        .get_object(catalog_id)
        .ok()
        .and_then(|o| o.as_dict().ok().and_then(|d| d.get(b"Pages").ok().and_then(|p| p.as_reference().ok())))
        .ok_or("no pages root")?;

    for &page_id in order {
        for key in INHERITABLE {
            // resolved before the Parent chain is rewritten below
            if let Some(v) = inherited_attr(doc, page_id, key) {
                with_dict(doc, page_id, |d| d.set(key.to_vec(), v));
            }
        }
    }
    for &page_id in order {
        with_dict(doc, page_id, |d| d.set("Parent", Object::Reference(pages_id)));
    }
    let kids: Vec<Object> = order.iter().map(|id| Object::Reference(*id)).collect();
    let count = order.len() as i64;
    with_dict(doc, pages_id, |d| {
        d.set("Kids", Object::Array(kids));
        d.set("Count", count);
    });
    Ok(())
}

pub fn insert_pages_sync(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    source_path: Option<String>,
    source_bytes: Option<Vec<u8>>,
    pages: Vec<u32>,
    at: u32,
) -> Result<Response, String> {
    if pages.is_empty() {
        return Err("no pages to insert".into());
    }
    let data = load_input(&bytes, &input_path)?;
    let src_data = load_input(&source_bytes, &source_path)?;
    let mut base = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    let mut src = load_pdf_mem(&src_data).map_err(|e| format!("parse source pdf: {e}"))?;

    // reduce the source to just the wanted pages
    let keep: BTreeSet<u32> = pages.iter().map(|p| p + 1).collect();
    let all: BTreeSet<u32> = src.get_pages().keys().copied().collect();
    let remove: Vec<u32> = all.difference(&keep).copied().collect();
    if remove.len() == all.len() {
        return Err("source has none of those pages".into());
    }
    src.delete_pages(&remove);

    let before: Vec<ObjectId> = base.get_pages().values().copied().collect();
    merge_into(&mut base, src)?;
    let after: Vec<ObjectId> = base.get_pages().values().copied().collect();
    let existing: BTreeSet<ObjectId> = before.iter().copied().collect();
    let added: Vec<ObjectId> = after.into_iter().filter(|id| !existing.contains(id)).collect();

    let mut order = before;
    let at = (at as usize).min(order.len());
    for (i, id) in added.into_iter().enumerate() {
        order.insert(at + i, id);
    }
    set_page_order(&mut base, &order)?;
    Ok(Response::new(doc_to_bytes(&mut base)?))
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfProbeInfo {
    pub num_pages: usize,
    pub width: f64,
    pub height: f64,
}

/// Probe a PDF's page count and displayed page size (in view-space points,
/// accounting for `/CropBox` and `/Rotate`) without booting `pdf.js`.
#[tauri::command]
pub async fn pdf_probe_page_size(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    page: Option<u32>,
) -> Result<PdfProbeInfo, String> {
    run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
        let pages = doc.get_pages();
        let num_pages = pages.len();
        if num_pages == 0 {
            return Ok(PdfProbeInfo { num_pages: 0, width: 612.0, height: 792.0 });
        }
        let pno1 = page.unwrap_or(0).min(num_pages.saturating_sub(1) as u32) + 1;
        let Some(&pid) = pages.get(&pno1) else {
            return Ok(PdfProbeInfo { num_pages, width: 612.0, height: 792.0 });
        };
        let pb = page_box(&doc, pid);
        let rot = page_rotation(&doc, pid).rem_euclid(360);
        let (w, h) = if rot == 90 || rot == 270 {
            (pb.h(), pb.w())
        } else {
            (pb.w(), pb.h())
        };
        Ok(PdfProbeInfo { num_pages, width: w, height: h })
    })
    .await
}

/// Atomically replace `target_pages` (0-based) in the destination PDF with
/// `source_pages` (0-based; empty = all pages) from `source_path` in ONE pass.
#[tauri::command]
pub async fn replace_pages(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    source_path: Option<String>,
    source_bytes: Option<Vec<u8>>,
    target_pages: Vec<u32>,
    source_pages: Option<Vec<u32>>,
) -> Result<Response, String> {
    run_blocking(move || {
        if target_pages.is_empty() {
            return Err("no target pages to replace".into());
        }
        let data = load_input(&bytes, &input_path)?;
        let src_data = load_input(&source_bytes, &source_path)?;
        let mut base = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
        let mut src = load_pdf_mem(&src_data).map_err(|e| format!("parse source pdf: {e}"))?;

        let src_all: BTreeSet<u32> = src.get_pages().keys().copied().collect();
        if src_all.is_empty() {
            return Err("source PDF has no pages".into());
        }
        let keep_src: BTreeSet<u32> = match source_pages {
            Some(ref list) if !list.is_empty() => list.iter().map(|p| p + 1).collect(),
            _ => src_all.clone(),
        };
        let drop_src: Vec<u32> = src_all.difference(&keep_src).copied().collect();
        if drop_src.len() == src_all.len() {
            return Err("source has none of those pages".into());
        }
        if !drop_src.is_empty() {
            src.delete_pages(&drop_src);
        }

        let mut sorted_targets = target_pages.clone();
        sorted_targets.sort_unstable();
        sorted_targets.dedup();
        let insert_at = sorted_targets[0] as usize;
        let target_set: BTreeSet<usize> = sorted_targets.iter().map(|&p| p as usize).collect();

        let before: Vec<ObjectId> = base.get_pages().values().copied().collect();
        merge_into(&mut base, src)?;
        let after: Vec<ObjectId> = base.get_pages().values().copied().collect();
        let existing: BTreeSet<ObjectId> = before.iter().copied().collect();
        let added: Vec<ObjectId> = after.into_iter().filter(|id| !existing.contains(id)).collect();

        let mut final_order: Vec<ObjectId> = Vec::with_capacity(before.len() + added.len());
        let mut inserted = false;
        for (i, pid) in before.into_iter().enumerate() {
            if i == insert_at && !inserted {
                final_order.extend(added.iter().copied());
                inserted = true;
            }
            if !target_set.contains(&i) {
                final_order.push(pid);
            }
        }
        if !inserted {
            final_order.extend(added);
        }
        set_page_order(&mut base, &final_order)?;
        prune_unreachable(&mut base);
        Ok(Response::new(doc_to_bytes(&mut base)?))
    })
    .await
}

/// Copy `pages` (0-based, in source order) out of `source_bytes` and splice
/// them into the target at `at`. This is what page copy/paste between two open
/// documents runs on.
#[tauri::command]
pub async fn insert_pages(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    source_path: Option<String>,
    source_bytes: Option<Vec<u8>>,
    pages: Vec<u32>,
    at: u32,
) -> Result<Response, String> {
    run_blocking(move || insert_pages_sync(input_path, bytes, source_path, source_bytes, pages, at)).await
}

pub fn page_op_sync(input_path: Option<String>, bytes: Option<Vec<u8>>, op: PageOp) -> Result<Response, String> {
    let data = load_input(&bytes, &input_path)?;
    let mut doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    match op {
        PageOp::Delete { pages } => {
            let set: Vec<u32> = pages.into_iter().map(|p| p + 1).collect();
            let total = doc.get_pages().len() as u32;
            if set.len() >= total as usize {
                return Err("cannot delete all pages".into());
            }
            doc.delete_pages(&set);
            prune_unreachable(&mut doc);
        }
        PageOp::Extract { pages } => {
            let keep: BTreeSet<u32> = pages.into_iter().map(|p| p + 1).collect();
            let all: BTreeSet<u32> = doc.get_pages().keys().copied().collect();
            let remove: Vec<u32> = all.difference(&keep).copied().collect();
            if remove.len() == all.len() {
                return Err("no matching pages to extract".into());
            }
            doc.delete_pages(&remove);
            // Strip Foenix metadata/annots/outlines & stale /PageLabels from the extracted
            // subset so extracting never leaks out-of-range XMP markups or wrong page labels.
            let kept_pages = doc.get_pages();
            let prev = read_xmp(&doc);
            drop_our_annots(&mut doc, &kept_pages, &BTreeSet::new());
            drop_our_outlines(&mut doc, &kept_pages, legacy_bookmarks(&prev));
            if let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
                with_dict(&mut doc, root_id, |d| {
                    d.remove(b"PageLabels");
                    if prev.is_some() {
                        d.remove(b"Metadata");
                        d.remove(FXBLOBS_KEY);
                    }
                });
            }
            prune_unreachable(&mut doc);
        }
        PageOp::Rotate { pages, angle } => {
            let map = doc.get_pages();
            for p in pages {
                if let Some(id) = map.get(&(p + 1)).copied() {
                    let cur = page_rotation(&doc, id);
                    with_dict(&mut doc, id, |d| {
                        d.set("Rotate", Object::Integer((cur + angle).rem_euclid(360)));
                    });
                }
            }
        }
        PageOp::InsertBlank { at, count, width, height, before } => {
            insert_blank_pages(&mut doc, at, count, width, height, before)?;
        }
        PageOp::Crop { pages, crop_box } => {
            let map = doc.get_pages();
            for p in pages {
                if let Some(id) = map.get(&(p + 1)).copied() {
                    // the rect comes in view space, off the box the reader
                    // displays — which is not the origin on every page (see
                    // `page_box`), and is the crop box itself once cropped once
                    let b = page_box(&doc, id);
                    let [x1, y1, x2, y2] = crop_box;
                    let pdf_box = vec![
                        Object::Real((b.x0 + x1) as f32),
                        Object::Real((b.y1 - y2) as f32),
                        Object::Real((b.x0 + x2) as f32),
                        Object::Real((b.y1 - y1) as f32),
                    ];
                    with_dict(&mut doc, id, |d| d.set("CropBox", Object::Array(pdf_box)));
                }
            }
        }
        PageOp::Reorder { order } => {
            let map = doc.get_pages();
            if order.len() != map.len() {
                return Err(format!("reorder needs all {} pages, got {}", map.len(), order.len()));
            }
            let seen: BTreeSet<u32> = order.iter().copied().collect();
            if seen.len() != order.len() {
                return Err("reorder lists a page twice".into());
            }
            let ids: Vec<ObjectId> = order.iter().filter_map(|p| map.get(&(p + 1)).copied()).collect();
            if ids.len() != order.len() {
                return Err("reorder names a page that does not exist".into());
            }
            set_page_order(&mut doc, &ids)?;
        }
    }
    Ok(Response::new(doc_to_bytes(&mut doc)?))
}

#[tauri::command]
pub async fn page_op(input_path: Option<String>, bytes: Option<Vec<u8>>, op: PageOp) -> Result<Response, String> {
    run_blocking(move || page_op_sync(input_path, bytes, op)).await
}

fn insert_blank_pages(doc: &mut Document, at: u32, count: u32, width: f64, height: f64, before: bool) -> Result<(), String> {
    let catalog_id = doc.trailer.get(b"Root").and_then(|o| o.as_reference()).map_err(|e| e.to_string())?;
    let pages_id = doc
        .get_object(catalog_id)
        .ok()
        .and_then(|o| o.as_dict().ok().and_then(|d| d.get(b"Pages").ok().and_then(|p| p.as_reference().ok())))
        .ok_or("no pages root")?;

    let mut new_ids = Vec::new();
    for _ in 0..count {
        let content = Stream::new(dictionary! {}, Vec::new());
        let content_id = doc.add_object(Object::Stream(content));
        let page = dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(width as f32), Object::Real(height as f32)],
            "Resources" => Object::Dictionary(Dictionary::new()),
            "Contents" => Object::Reference(content_id),
        };
        new_ids.push(doc.add_object(Object::Dictionary(page)));
    }

    // The root's Kids array is the whole page list only in a flat tree. Anything
    // a CAD exporter produces is balanced into nested `Pages` nodes — a 299-sheet
    // drawing set here has five kids, two of them subtrees — and splicing into
    // that array by page index puts the blank sheet somewhere else entirely. The
    // old code recognised the nested case and appended, which made "insert blank
    // page after" look like it had done nothing at all on exactly the documents
    // it matters on: the page went to the end of the set.
    //
    // So take the same route `insert_pages` and `Reorder` take — work out the
    // page order you want and rewrite the tree around it. `get_pages` walks the
    // tree properly, and `set_page_order` flattens it while pushing inheritable
    // attributes onto the pages first.
    let mut order: Vec<ObjectId> = doc.get_pages().values().copied().collect();
    let pos = (at as usize + usize::from(!before)).min(order.len());
    for (i, id) in new_ids.into_iter().enumerate() {
        order.insert(pos + i, id);
    }
    set_page_order(doc, &order)
}

// ---------------- create new document ----------------

/// Create a blank PDF with `pages` empty pages of `width`×`height` points.
#[tauri::command]
pub fn create_pdf(width: f64, height: f64, pages: u32) -> Result<Response, String> {
    let pages = pages.max(1);
    if !(1.0..=14400.0).contains(&width) || !(1.0..=14400.0).contains(&height) {
        return Err("page size out of range (1–14400 pt)".into());
    }
    let mut doc = Document::with_version("1.7");
    let pages_id = doc.new_object_id();
    let mut kids = Vec::new();
    for _ in 0..pages {
        let content = Stream::new(dictionary! {}, Vec::new());
        let content_id = doc.add_object(Object::Stream(content));
        let page = dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(width as f32), Object::Real(height as f32)],
            "Resources" => Object::Dictionary(Dictionary::new()),
            "Contents" => Object::Reference(content_id),
        };
        kids.push(Object::Reference(doc.add_object(Object::Dictionary(page))));
    }
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => pages as i64,
        }),
    );
    let catalog_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    }));
    doc.trailer.set("Root", Object::Reference(catalog_id));
    let info_id = doc.add_object(Object::Dictionary(dictionary! {
        "Producer" => Object::String(b"foenixPDF".to_vec(), StringFormat::Literal),
        "Creator" => Object::String(b"foenixPDF".to_vec(), StringFormat::Literal),
        "CreationDate" => pdf_text(&pdf_date(chrono_now_ms())),
    }));
    doc.trailer.set("Info", Object::Reference(info_id));
    Ok(Response::new(doc_to_bytes(&mut doc)?))
}

// ---------------- content editing (snapshot / erase / cut) ----------------

/// Page geometry the frontend works in: top-left origin, y down, in points.
/// PDF user space is bottom-left/y-up, so the rect is flipped on the way in.
/// Normalise a region.
///
/// **The rect arrives in PDF user space**, and the frontend converts to it with
/// pdf.js's own `convertToPdfPoint` before calling. This used to flip a
/// view-space rect here with `h - y`, which quietly assumed three things about
/// the page that are not true in general: that its box starts at the origin,
/// that pdf.js renders the MediaBox rather than a CropBox inside it, and that
/// `/Rotate` is 0. Many CAD-exported sheets use an origin-centred `/MediaBox`
/// like `[-1191.97 -841.89 1191.97 841.89]`, so on such files every
/// capture and every erase landed a full half-page up and to the right of the
/// region the user had dragged: the tool "captured the wrong area", and pasting
/// it showed a corner of the drawing that was never selected. The conversion now
/// happens where the viewport lives, which is the same rule
/// `content_edit.rs` already follows and the reason it has never had this bug.
fn region_rect(r: [f64; 4]) -> crate::content::Rect {
    crate::content::Rect { x0: r[0].min(r[2]), y0: r[1].min(r[3]), x1: r[0].max(r[2]), y1: r[1].max(r[3]) }
}

/// What the region filter is allowed to ask about the page it is filtering:
/// advance widths, so a text run can be cut glyph by glyph rather than kept or
/// dropped whole, and a form's real drawing box.
///
/// Both are cached per resource name because a sheet is thousands of runs in a
/// handful of fonts, and parsing a `/ToUnicode` CMap per run is the whole cost of
/// the operation — the same reason `content_edit::list_items` caches them.
struct PageFacts<'a> {
    doc: &'a Document,
    page_id: ObjectId,
    fonts: std::cell::RefCell<HashMap<Vec<u8>, std::rc::Rc<crate::content_edit::FontInfo>>>,
    boxes: std::cell::RefCell<HashMap<Vec<u8>, Option<crate::content::Rect>>>,
}

impl<'a> PageFacts<'a> {
    fn new(doc: &'a Document, page_id: ObjectId) -> Self {
        PageFacts { doc, page_id, fonts: Default::default(), boxes: Default::default() }
    }

    /// A form's `/BBox` through its `/Matrix` — the box the placement covers in
    /// the space `Do` was called in. `None` for an image, whose box is the unit
    /// square the filter assumes by default.
    fn form_box(&self, res: &[u8]) -> Option<crate::content::Rect> {
        let resources = crate::content_edit::page_resources(self.doc, self.page_id)?;
        let xo = self.doc.dereference(resources.get(b"XObject").ok()?).ok()?.1.as_dict().ok()?;
        let form = self.doc.dereference(xo.get(res).ok()?).ok()?.1.as_stream().ok()?;
        if form.dict.get(b"Subtype").ok()?.as_name().ok()? != b"Form" {
            return None;
        }
        let b = self.doc.dereference(form.dict.get(b"BBox").ok()?).ok()?.1.as_array().ok()?;
        if b.len() < 4 {
            return None;
        }
        let v: Vec<f64> = b.iter().map(as_f64).collect();
        let m = match form.dict.get(b"Matrix").ok().and_then(|o| self.doc.dereference(o).ok()).map(|d| d.1) {
            Some(Object::Array(a)) if a.len() >= 6 => {
                let n: Vec<f64> = a.iter().map(as_f64).collect();
                [n[0], n[1], n[2], n[3], n[4], n[5]]
            }
            _ => crate::content::IDENTITY,
        };
        let mut out: Option<crate::content::Rect> = None;
        for (x, y) in [(v[0], v[1]), (v[2], v[1]), (v[2], v[3]), (v[0], v[3])] {
            let (px, py) = crate::content::apply(m, x, y);
            out = Some(match out {
                None => crate::content::Rect { x0: px, y0: py, x1: px, y1: py },
                Some(r) => crate::content::Rect { x0: r.x0.min(px), y0: r.y0.min(py), x1: r.x1.max(px), y1: r.y1.max(py) },
            });
        }
        out
    }
}

impl crate::content::PageInfo for PageFacts<'_> {
    fn font(&self, res: &[u8]) -> Option<std::rc::Rc<crate::content_edit::FontInfo>> {
        if let Some(f) = self.fonts.borrow().get(res) {
            return Some(f.clone());
        }
        let f = std::rc::Rc::new(crate::content_edit::load_font_info(self.doc, self.page_id, res));
        self.fonts.borrow_mut().insert(res.to_vec(), f.clone());
        Some(f)
    }

    fn xobject_box(&self, res: &[u8]) -> Option<crate::content::Rect> {
        if let Some(b) = self.boxes.borrow().get(res) {
            return *b;
        }
        let b = self.form_box(res);
        self.boxes.borrow_mut().insert(res.to_vec(), b);
        b
    }
}

fn page_id_at(doc: &Document, page: u32) -> Result<ObjectId, String> {
    doc.get_pages()
        .get(&(page + 1))
        .copied()
        .ok_or_else(|| format!("page {} does not exist", page + 1))
}

/// A snapshot: the region's own content, as a resizable Form XObject.
#[derive(serde::Serialize)]
pub struct SnapshotOut {
    /// A one-page PDF containing just the captured region, at its original size.
    pub pdf: Vec<u8>,
    pub width: f64,
    pub height: f64,
    /// How many marking operators the region actually contained.
    pub ops: usize,
}

/// What a capture should take besides the page's own content.
///
/// A snapshot of a drawing is usually wanted *as it looks* — the revision cloud
/// over the detail is part of the detail. Both layers are optional because the
/// other reading is just as legitimate: capture the drawing as published,
/// without anyone's markup on it.
#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInclude {
    /// foenixPDF markups to paint over the captured content, in view space.
    #[serde(default)]
    pub markups: Vec<crate::model::Markup>,
    /// Page calibrations, so measurement labels read the same as on screen.
    #[serde(default)]
    pub calibrations: serde_json::Value,
    /// Draw the appearance of annotations already in the PDF (other tools' comments).
    #[serde(default)]
    pub annotations: bool,
}

/// Whether `pts` forms a non-degenerate polygon with non-zero area (at least
/// three non-collinear vertices). Uses a collinearity check rather than signed
/// shoelace area so a self-intersecting polygon whose lobes cancel in signed
/// area (e.g. a symmetric figure-8) is still accepted.
fn polygon_has_area(pts: &[(f64, f64)]) -> bool {
    if pts.len() < 3 {
        return false;
    }
    let p0 = pts[0];
    let Some(p1) = pts[1..].iter().copied().find(|p| (p.0 - p0.0).hypot(p.1 - p0.1) > 1e-6) else {
        return false;
    };
    let (dx, dy) = (p1.0 - p0.0, p1.1 - p0.1);
    pts.iter().any(|p| ((p.0 - p0.0) * dy - (p.1 - p0.1) * dx).abs() > 1e-6)
}

/// Capture everything drawn inside `rect` — or inside `polygon`, when given —
/// on `page`, keeping it as vector/text rather than pixels. The result is a
/// one-page PDF the size of the region's bounding box, which the app can
/// render, place as a markup and resize without loss. When `polygon` is given,
/// the snapshot's content stream is clipped to the polygon (`W* n`) so anything
/// outside it stays transparent.
///
/// `rect` and `polygon` are in **PDF user space** — see [`region_rect`] — and
/// so are the coordinates of everything that comes back. `width`/`height`,
/// though, are the region *as it was seen*: a `/Rotate`d page is dragged or
/// clicked in the turned space, and the markup the capture is pasted into lives
/// in that space too.
#[tauri::command]
pub async fn snapshot_region(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    page: u32,
    rect: [f64; 4],
    polygon: Option<Vec<[f64; 2]>>,
    include: Option<SnapshotInclude>,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    let key_for_put = doc_key.clone();
    let (out, src_opt) = run_blocking(move || {
        let include = include.unwrap_or_default();
        let src = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        // Read-only, so the source goes back whether the capture succeeded or not.
        // Cut Content is a capture and then an erase over one drag, so the erase half
        // is about to ask for this same document — without the put-back it would find
        // the cache empty and re-read the whole file.
        let out = snapshot_from(&src, page, rect, polygon.as_deref(), include);
        Ok((out, Some(src)))
    })
    .await?;
    if let (Some(k), Some(src)) = (key_for_put, src_opt) {
        cache.put(&k, src);
    }
    let snap = out?;
    framed_binary_response(
        &serde_json::json!({ "width": snap.width, "height": snap.height, "ops": snap.ops }),
        &snap.pdf,
    )
}

/// [`snapshot_region`] read straight from bytes — the cache-free entry point the
/// tests and `examples/` use.
pub fn snapshot_region_bytes(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    page: u32,
    rect: [f64; 4],
    include: Option<SnapshotInclude>,
) -> Result<SnapshotOut, String> {
    let src = take_doc(&DocCache::default(), &None, &bytes, &input_path)?;
    snapshot_from(&src, page, rect, None, include.unwrap_or_default())
}

/// [`snapshot_region`] for a polygon region, read straight from bytes — the
/// cache-free entry point the tests and `examples/` use.
pub fn snapshot_polygon_bytes(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    page: u32,
    polygon: &[[f64; 2]],
    include: Option<SnapshotInclude>,
) -> Result<SnapshotOut, String> {
    let src = take_doc(&DocCache::default(), &None, &bytes, &input_path)?;
    snapshot_from(&src, page, [0.0; 4], Some(polygon), include.unwrap_or_default())
}

/// The capture itself, split out so [`snapshot_region`] can return the source
/// document to the cache on every path out of here.
fn snapshot_from(
    src: &Document,
    page: u32,
    rect: [f64; 4],
    polygon: Option<&[[f64; 2]]>,
    include: SnapshotInclude,
) -> Result<SnapshotOut, String> {
    let page_id = page_id_at(src, page)?;
    let region = match polygon {
        Some(pts) => {
            let verts: Vec<(f64, f64)> = pts.iter().map(|p| (p[0], p[1])).collect();
            if !polygon_has_area(&verts) {
                return Ok(SnapshotOut { pdf: Vec::new(), width: 0.0, height: 0.0, ops: 0 });
            }
            let Some(reg) = crate::content::Region::polygon(verts) else {
                return Ok(SnapshotOut { pdf: Vec::new(), width: 0.0, height: 0.0, ops: 0 });
            };
            reg
        }
        None => crate::content::Region::rect(region_rect(rect)),
    };
    let r = region.bounds();
    let w = (r.x1 - r.x0).abs();
    let h = (r.y1 - r.y0).abs();
    if w <= 1e-6 || h <= 1e-6 {
        return Ok(SnapshotOut { pdf: Vec::new(), width: 0.0, height: 0.0, ops: 0 });
    }

    let ops = crate::content::page_operations(src, page_id)?;
    let facts = PageFacts::new(src, page_id);
    let kept = crate::content::filter_operations_region(&ops, &region, crate::content::Mode::KeepInside, &facts);
    // Only the capture does this: it decides which fonts have to travel with it.
    // Erase leaves the page's own resources alone, so it has nothing to gain.
    let (kept, live_fonts) = crate::content::prune_dead_fonts(kept);
    let marking = kept
        .iter()
        .filter(|o| match o.operator.as_str() {
            "S" | "s" | "f" | "F" | "f*" | "B" | "B*" | "b" | "b*" | "Do" => true,
            // a show the filter emptied holds the pen's place and marks nothing
            "Tj" | "TJ" | "'" | "\"" => crate::content::shows_glyphs(o),
            _ => false,
        })
        .count();

    // Build a standalone page the size of the region. Translating by -x0/-y0
    // puts the captured area at the origin so the snapshot crops to its content
    // rather than carrying the whole sheet's empty margins.
    let mut out = Document::with_version("1.5");
    let resources = src
        .get_dictionary(page_id)
        .ok()
        .and_then(|d| d.get(b"Resources").ok().cloned())
        .unwrap_or(Object::Dictionary(Dictionary::new()));
    // Carry only the resources the kept operators actually name — see
    // `prune_resources`. Then bring those objects across; they live in `src`.
    let resources = prune_resources(src, &resources, &kept, &live_fonts);
    let resources = import_object(&mut out, src, resources);

    let ox = r.x0.min(r.x1);
    let oy = r.y0.min(r.y1);
    let mut body: Vec<lopdf::content::Operation> = Vec::new();
    // A polygon capture clips everything drawn in this snapshot (page content,
    // annotations and markups) to the polygon itself, in the snapshot's own
    // `[0..w, 0..h]` space so corners outside the polygon remain transparent.
    // Even-odd (`W*`) agrees with the operator filter and the on-screen preview.
    if let crate::content::Region::Polygon { pts, .. } = &region {
        for (i, (x, y)) in pts.iter().enumerate() {
            body.push(lopdf::content::Operation::new(
                if i == 0 { "m" } else { "l" },
                vec![Object::Real((*x - ox) as f32), Object::Real((*y - oy) as f32)],
            ));
        }
        body.push(lopdf::content::Operation::new("h", vec![]));
        body.push(lopdf::content::Operation::new("W*", vec![]));
        body.push(lopdf::content::Operation::new("n", vec![]));
    }
    body.push(lopdf::content::Operation::new(
        "cm",
        vec![1.into(), 0.into(), 0.into(), 1.into(), Object::Real(-ox as f32), Object::Real(-oy as f32)],
    ));
    // Wrap the page's own operators. Everything painted after them starts from a
    // known state — a sheet whose content leaves a `q` open would otherwise hand
    // its clip and colours to the markups drawn on top, and an unmatched `Q` is
    // dropped so it cannot pop our outer wrapper.
    body.push(lopdf::content::Operation::new("q", vec![]));
    let mut depth = 0_i32;
    for op in kept {
        match op.operator.as_str() {
            "q" => {
                depth += 1;
                body.push(op);
            }
            "Q" => {
                if depth > 0 {
                    depth -= 1;
                    body.push(op);
                }
            }
            _ => body.push(op),
        }
    }
    for _ in 0..depth {
        body.push(lopdf::content::Operation::new("Q", vec![]));
    }
    body.push(lopdf::content::Operation::new("Q", vec![]));

    // --- optional layers, in the order they stack on screen -------------------
    // Both go in as Form XObjects rather than inline operators, because the
    // captured page brings its own `/F1`, `/Fm0` and friends: anything painted
    // beside it needs its own resource namespace or the two collide and the
    // capture draws with the wrong font.
    let mut extra_marks = 0_usize;
    let mut added: Vec<(Vec<u8>, ObjectId)> = Vec::new();

    if include.annotations {
        // Our own markups are saved as annotations too, so a file that has been
        // saved and reopened would otherwise paint them twice — once from the
        // annotation, once from the markup layer below. /NM carries the id.
        let mine: std::collections::HashSet<&str> = include.markups.iter().map(|m| m.id.as_str()).collect();
        for (i, (ap_id, matrix)) in annotation_appearances(src, page_id, &region, &mine).into_iter().enumerate() {
            let Object::Reference(new_id) = import_object(&mut out, src, Object::Reference(ap_id)) else { continue };
            let name = format!("FxAn{}", i + 1).into_bytes();
            body.push(lopdf::content::Operation::new("q", vec![]));
            body.push(lopdf::content::Operation::new("cm", matrix.iter().map(|v| Object::Real(*v as f32)).collect()));
            body.push(lopdf::content::Operation::new("Do", vec![Object::Name(name.clone())]));
            body.push(lopdf::content::Operation::new("Q", vec![]));
            added.push((name, new_id));
            extra_marks += 1;
        }
    }

    if !include.markups.is_empty() {
        // Painted by the same code the flatten path uses, so a captured cloud is
        // the same cloud. `paint_public` works in page user space, which is what
        // the translation at the top of this stream is expressed in.
        let rot = page_rotation(src, page_id);
        let pbox = page_box(src, page_id);
        let fonts = prepared_fonts(&mut out, &include.markups);
        let mut painter = crate::annotate::Painter::new();
        // Same as the flatten path: painted straight into a stream, so opacity
        // has to be written as graphics states. The names are ours alone here —
        // this form carries its own /Resources — so a plain counter will do.
        let mut gstates = Dictionary::new();
        let mut markup_xobjs = Dictionary::new();
        let mut counter = 0usize;
        let mut xobj_counter = 0usize;
        for m in &include.markups {
            let label = compute_label_for(m, &include.calibrations);
            let (base, scopes, states) = crate::annotate::alpha_states(m).named(|prefix| {
                counter += 1;
                format!("{prefix}{counter}")
            });
            for (name, d) in states {
                gstates.set(name, Object::Dictionary(d));
            }
            let is_pdf_artwork = m.kind == "snapshot"
                || m.image_data.as_deref().map_or(false, |u| u.starts_with("data:application/pdf"));
            if m.kind == "image" || m.kind == "snapshot" || (m.kind == "stamp" && m.image_data.is_some()) {
                let imported = match (&m.image_data, is_pdf_artwork) {
                    (Some(url), true) => import_snapshot_form(&mut out, url)?,
                    (Some(url), false) => add_image_xobject(&mut out, url)?.map(|(id, _)| id),
                    (None, _) => None,
                };
                if let (Some(xid), Some(pt)) = (imported, m.points.first()) {
                    xobj_counter += 1;
                    let name = format!("FxMx{xobj_counter}");
                    painter.save_state();
                    if let Some(gs) = &base {
                        painter.gs(gs);
                    }
                    if let Some(cm) = crate::annotate::rotation_cm(m, rot, pbox) {
                        painter.op(&cm);
                    }
                    let (dw, dh) = if m.kind == "stamp" { (110.0, 34.0) } else { (100.0, 80.0) };
                    painter.op(&crate::annotate::place_unit_box(pt, m.width.unwrap_or(dw), m.height.unwrap_or(dh), rot, pbox));
                    painter.op(&format!("/{name} Do"));
                    painter.restore_state();
                    markup_xobjs.set(name, Object::Reference(xid));
                    extra_marks += 1;
                    continue;
                }
            }
            if let Some(name) = &base {
                painter.save_state();
                painter.gs(name);
            }
            crate::annotate::paint_public(m, &mut painter, rot, pbox, &label, &fonts, &scopes);
            if base.is_some() {
                painter.restore_state();
            }
            extra_marks += 1;
        }
        let mut form_res = dictionary! { "Font" => Object::Dictionary(fonts.resource_dict()) };
        if !gstates.is_empty() {
            form_res.set("ExtGState", Object::Dictionary(gstates));
        }
        if !markup_xobjs.is_empty() {
            form_res.set("XObject", Object::Dictionary(markup_xobjs));
        }
        let form = Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "FormType" => 1i64,
                // the page's own extent in user space — the markups inside are
                // painted in it, and it does not always start at the origin
                "BBox" => vec![
                    Object::Real(pbox.x0 as f32),
                    Object::Real(pbox.y0 as f32),
                    Object::Real(pbox.x1 as f32),
                    Object::Real(pbox.y1 as f32),
                ],
                "Resources" => Object::Dictionary(form_res),
            },
            painter.finish(),
        );
        let form_id = out.add_object(Object::Stream(form));
        out.max_id = out.max_id.max(form_id.0);
        body.push(lopdf::content::Operation::new("q", vec![]));
        body.push(lopdf::content::Operation::new("Do", vec![Object::Name(b"FxMarkups".to_vec())]));
        body.push(lopdf::content::Operation::new("Q", vec![]));
        added.push((b"FxMarkups".to_vec(), form_id));
    }

    let resources = add_xobjects(&mut out, resources, &added);
    let content = crate::content::encode(body)?;

    let pages_id = out.new_object_id();
    // Compressed like any other content rewrite, and it matters more here: this
    // stream is the bulk of a capture and the whole thing gets base64'd into the
    // markup JSON.
    let content_id = out.add_object(Object::Stream(content_stream(content)));
    // The capture carries the page's own rotation. Its content is in user space
    // and knows nothing about `/Rotate`, so without this a capture off a turned
    // sheet comes back on its side — and the box it is pasted into was dragged
    // in the turned space, so it would also be the wrong way round.
    let rot = page_rotation(src, page_id).rem_euclid(360);
    let mut page_dict = dictionary! {
        "Type" => "Page",
        "Parent" => Object::Reference(pages_id),
        "MediaBox" => vec![0.into(), 0.into(), Object::Real(w as f32), Object::Real(h as f32)],
        "Resources" => resources,
        "Contents" => Object::Reference(content_id),
    };
    if rot != 0 {
        page_dict.set("Rotate", Object::Integer(rot));
    }
    // …and the size it reports is the size it looks, which is the other way
    // round on a quarter turn
    let (w, h) = if rot % 180 == 90 { (h, w) } else { (w, h) };
    let page_ref = out.add_object(Object::Dictionary(page_dict));
    out.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_ref)], "Count" => 1i64 }),
    );
    let catalog = out.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
    out.trailer.set("Root", Object::Reference(catalog));
    out.max_id = out.objects.keys().map(|k| k.0).max().unwrap_or(out.max_id);

    Ok(SnapshotOut { pdf: doc_to_bytes(&mut out)?, width: w, height: h, ops: marking + extra_marks })
}

/// Add XObject entries to a capture's `/Resources`, resolving it to a direct
/// dictionary first — `import_object` may well have left it a reference.
fn add_xobjects(doc: &mut Document, resources: Object, entries: &[(Vec<u8>, ObjectId)]) -> Object {
    if entries.is_empty() {
        return resources;
    }
    let mut dict: Dictionary = match &resources {
        Object::Dictionary(d) => d.clone(),
        Object::Reference(id) => doc.get_object(*id).ok().and_then(|o| o.as_dict().ok()).cloned().unwrap_or_default(),
        _ => Dictionary::new(),
    };
    let mut xo: Dictionary = match dict.get(b"XObject") {
        Ok(Object::Dictionary(d)) => d.clone(),
        Ok(Object::Reference(id)) => doc.get_object(*id).ok().and_then(|o| o.as_dict().ok()).cloned().unwrap_or_default(),
        _ => Dictionary::new(),
    };
    for (name, id) in entries {
        xo.set(name.clone(), Object::Reference(*id));
    }
    dict.set("XObject", Object::Dictionary(xo));
    Object::Dictionary(dict)
}

/// The appearance streams of the page's annotations that fall in `region`, each
/// with the `cm` matrix that puts it where the annotation sits.
///
/// Per ISO 32000 12.5.5 an appearance is drawn by transforming its `/BBox` by
/// its `/Matrix`, then mapping the result onto the annotation's `/Rect` — the
/// form's own coordinates say nothing about where on the page it goes.
fn annotation_appearances(
    doc: &Document,
    page_id: ObjectId,
    region: &crate::content::Region,
    skip_ids: &std::collections::HashSet<&str>,
) -> Vec<(ObjectId, [f64; 6])> {
    let mut out = Vec::new();
    let annots = match doc.get_dictionary(page_id).ok().and_then(|d| d.get(b"Annots").ok()).and_then(|o| deref(doc, o)) {
        Some(Object::Array(a)) => a.clone(),
        _ => return out,
    };
    for entry in annots {
        let Some(Object::Dictionary(a)) = deref(doc, &entry) else { continue };
        let subtype = a.get(b"Subtype").ok().and_then(|o| o.as_name().ok()).unwrap_or(b"");
        // Links have no ink; a Popup is the note window, not the note
        if subtype == b"Link" || subtype == b"Popup" {
            continue;
        }
        // hidden or noview annotations are not on screen, so not in the capture
        let flags = a.get(b"F").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0);
        if flags & 2 != 0 || flags & 32 != 0 {
            continue;
        }
        if let Ok(Object::String(nm, _)) = a.get(b"NM") {
            if skip_ids.contains(String::from_utf8_lossy(nm).as_ref()) {
                continue;
            }
        }
        let Some(rc) = num_array(doc, a.get(b"Rect").ok()) else { continue };
        if rc.len() < 4 {
            continue;
        }
        let (ax0, ay0) = (rc[0].min(rc[2]), rc[1].min(rc[3]));
        let (ax1, ay1) = (rc[0].max(rc[2]), rc[1].max(rc[3]));
        if !region.intersects_rect(&crate::content::Rect { x0: ax0, y0: ay0, x1: ax1, y1: ay1 }) {
            continue;
        }
        // /AP /N is either a stream or a dictionary of appearance states
        let Some(ap) = a.get(b"AP").ok().and_then(|o| deref(doc, o)).and_then(|o| o.as_dict().ok()) else { continue };
        let Some(n) = ap.get(b"N").ok() else { continue };
        let stream_ref = match n {
            Object::Reference(id) => match doc.get_object(*id) {
                Ok(Object::Stream(_)) => Some(*id),
                Ok(Object::Dictionary(states)) => pick_state(doc, a, states),
                _ => None,
            },
            Object::Dictionary(states) => pick_state(doc, a, states),
            _ => None,
        };
        let Some(stream_ref) = stream_ref else { continue };
        let Ok(Object::Stream(s)) = doc.get_object(stream_ref) else { continue };

        // transform the form's BBox by its Matrix, then fit that onto /Rect
        let bbox = num_array(doc, s.dict.get(b"BBox").ok()).unwrap_or_else(|| vec![0.0, 0.0, 1.0, 1.0]);
        let m = num_array(doc, s.dict.get(b"Matrix").ok()).unwrap_or_else(|| vec![1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
        if bbox.len() < 4 || m.len() < 6 {
            continue;
        }
        let corners = [(bbox[0], bbox[1]), (bbox[2], bbox[1]), (bbox[2], bbox[3]), (bbox[0], bbox[3])];
        let mapped: Vec<(f64, f64)> = corners.iter().map(|(x, y)| (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])).collect();
        let bx0 = mapped.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
        let bx1 = mapped.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max);
        let by0 = mapped.iter().map(|p| p.1).fold(f64::INFINITY, f64::min);
        let by1 = mapped.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);
        let sx = if (bx1 - bx0).abs() > 1e-9 { (ax1 - ax0) / (bx1 - bx0) } else { 1.0 };
        let sy = if (by1 - by0).abs() > 1e-9 { (ay1 - ay0) / (by1 - by0) } else { 1.0 };
        out.push((stream_ref, [sx, 0.0, 0.0, sy, ax0 - bx0 * sx, ay0 - by0 * sy]));
    }
    out
}

/// The appearance stream for the annotation's current state (`/AS`), or the only
/// one there is.
fn pick_state(doc: &Document, annot: &Dictionary, states: &Dictionary) -> Option<ObjectId> {
    if let Ok(Object::Name(as_name)) = annot.get(b"AS") {
        if let Ok(Object::Reference(id)) = states.get(as_name) {
            return Some(*id);
        }
    }
    if states.len() == 1 {
        if let Some((_, Object::Reference(id))) = states.iter().next() {
            return Some(*id);
        }
    }
    let _ = doc;
    None
}

/// Resolve an array of numbers (each element may itself be a reference).
fn num_array(doc: &Document, obj: Option<&Object>) -> Option<Vec<f64>> {
    let Some(Object::Array(a)) = obj.and_then(|o| deref(doc, o)) else { return None };
    Some(
        a.iter()
            .map(|o| match deref(doc, o) {
                Some(Object::Real(v)) => *v as f64,
                Some(Object::Integer(v)) => *v as f64,
                _ => 0.0,
            })
            .collect(),
    )
}

/// Resolve an object through any chain of references.
fn deref<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Object> {
    let mut cur = obj;
    for _ in 0..16 {
        match cur {
            Object::Reference(id) => cur = doc.get_object(*id).ok()?,
            other => return Some(other),
        }
    }
    None
}

/// A `/Resources` dictionary holding only what `ops` actually names.
///
/// A capture of one detail keeps a handful of operators but inherited the whole
/// sheet's resource dictionary — every font and every form on the drawing — so
/// a snapshot of a title block carried megabytes of unrelated furniture, once
/// per capture, in the markup JSON *and* in every save.
///
/// Pruning has to be conservative in one specific way: a form XObject with no
/// `/Resources` of its own inherits the page's, so a name it uses is still live
/// even though no page-level operator mentions it. Nested forms are walked for
/// exactly that reason, and anything unexpected (a missing object, a resource
/// entry that is not a dictionary) keeps the original rather than pruning it.
fn prune_resources(
    src: &Document,
    resources: &Object,
    ops: &[lopdf::content::Operation],
    live_fonts: &std::collections::HashSet<Vec<u8>>,
) -> Object {
    let Some(Object::Dictionary(dict)) = deref(src, resources) else {
        return resources.clone();
    };

    let mut used = crate::content::UsedNames::default();
    crate::content::used_names(ops, &mut used);
    // `prune_dead_fonts` has already worked out which of the surviving `Tf`s
    // still select anything; the rest name fonts nothing draws with. Nested
    // forms add their own below.
    used.font = live_fonts.clone();

    // Walk into every form the operators draw, so names it inherits survive.
    let xobjects = dict.get(b"XObject").ok().and_then(|o| deref(src, o)).and_then(|o| o.as_dict().ok());
    if let Some(xd) = xobjects {
        let mut queue: Vec<Vec<u8>> = used.xobject.iter().cloned().collect();
        let mut seen: std::collections::HashSet<Vec<u8>> = queue.iter().cloned().collect();
        // bounded: a malformed file can make forms reference each other in a loop
        for _ in 0..64 {
            let Some(name) = queue.pop() else { break };
            let Some(Object::Stream(s)) = xd.get(&name).ok().and_then(|o| deref(src, o)) else { continue };
            if s.dict.get(b"Subtype").ok().and_then(|o| o.as_name().ok()) != Some(b"Form") {
                continue;
            }
            // an uncompressed stream has no filter to undo, and lopdf calls that an error
            let data = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
            let Ok(content) = lopdf::content::Content::decode(&data) else { continue };
            let before = used.xobject.clone();
            crate::content::used_names(&content.operations, &mut used);
            for n in used.xobject.difference(&before) {
                if seen.insert(n.clone()) {
                    queue.push(n.clone());
                }
            }
        }
    }

    let mut kept = Dictionary::new();
    for (key, value) in dict.iter() {
        let names = match key.as_slice() {
            b"XObject" => &used.xobject,
            b"Font" => &used.font,
            b"ExtGState" => &used.ext_g_state,
            b"ColorSpace" if !used.inline_image => &used.color_space,
            b"Pattern" => &used.pattern,
            b"Shading" => &used.shading,
            b"Properties" => &used.properties,
            // /ProcSet, /ColorSpace next to an inline image, anything unknown:
            // not worth reasoning about, and cheap to keep whole
            _ => {
                kept.set(key.clone(), value.clone());
                continue;
            }
        };
        let Some(sub) = deref(src, value).and_then(|o| o.as_dict().ok()) else {
            kept.set(key.clone(), value.clone());
            continue;
        };
        let mut pruned = Dictionary::new();
        for (k, v) in sub.iter() {
            if names.contains(k) {
                pruned.set(k.clone(), v.clone());
            }
        }
        if !pruned.is_empty() {
            kept.set(key.clone(), Object::Dictionary(pruned));
        }
    }
    Object::Dictionary(kept)
}

/// Deep-copy an object (and everything it references) from `src` into `dst`.
fn import_object(dst: &mut Document, src: &Document, obj: Object) -> Object {
    import_object_impl(dst, src, obj, false)
}

/// Deep-copy an isolated resource or appearance stream graph from `src` into `dst`,
/// refusing to follow back-references into the document's page tree or structure
/// tree (`/Page`, `/Pages`, `/Catalog`, `/StructTreeRoot`, `/StructElem`, `/Annot`)
/// so copying a stamp appearance can never accidentally drag an entire drawing set along.
pub(crate) fn import_object_isolated(dst: &mut Document, src: &Document, obj: Object) -> Object {
    import_object_impl(dst, src, obj, true)
}

fn is_document_level_object(obj: &Object) -> bool {
    let dict = match obj {
        Object::Dictionary(d) => d,
        Object::Stream(s) => &s.dict,
        _ => return false,
    };
    matches!(
        dict.get(b"Type").ok().and_then(|o| o.as_name().ok()),
        Some(b"Page" | b"Pages" | b"Catalog" | b"StructTreeRoot" | b"StructElem" | b"Annot")
    )
}

fn import_object_impl(dst: &mut Document, src: &Document, obj: Object, isolate: bool) -> Object {
    fn walk(
        dst: &mut Document,
        src: &Document,
        obj: &Object,
        seen: &mut HashMap<ObjectId, ObjectId>,
        isolate: bool,
    ) -> Object {
        match obj {
            Object::Reference(id) => {
                if let Some(new) = seen.get(id) {
                    return Object::Reference(*new);
                }
                if isolate {
                    if let Ok(resolved) = src.get_object(*id) {
                        if is_document_level_object(resolved) {
                            return Object::Null;
                        }
                    }
                }
                // reserve first so a cycle terminates
                let placeholder = dst.add_object(Object::Null);
                seen.insert(*id, placeholder);
                if let Ok(resolved) = src.get_object(*id) {
                    let copied = walk(dst, src, resolved, seen, isolate);
                    dst.objects.insert(placeholder, copied);
                }
                Object::Reference(placeholder)
            }
            Object::Array(a) => Object::Array(a.iter().map(|x| walk(dst, src, x, seen, isolate)).collect()),
            Object::Dictionary(d) => {
                let mut nd = Dictionary::new();
                for (k, v) in d.iter() {
                    if isolate && matches!(k.as_slice(), b"Parent" | b"P" | b"Popup" | b"IRT" | b"Annots") {
                        if let Object::Reference(rid) = v {
                            if src.get_object(*rid).ok().is_some_and(is_document_level_object) {
                                continue;
                            }
                        }
                    }
                    nd.set(k.clone(), walk(dst, src, v, seen, isolate));
                }
                Object::Dictionary(nd)
            }
            Object::Stream(s) => {
                let mut nd = Dictionary::new();
                for (k, v) in s.dict.iter() {
                    if isolate && matches!(k.as_slice(), b"Parent" | b"P" | b"Popup" | b"IRT" | b"Annots") {
                        if let Object::Reference(rid) = v {
                            if src.get_object(*rid).ok().is_some_and(is_document_level_object) {
                                continue;
                            }
                        }
                    }
                    nd.set(k.clone(), walk(dst, src, v, seen, isolate));
                }
                nd.set("Length", s.content.len() as i64);
                Object::Stream(Stream::new(nd, s.content.clone()))
            }
            other => other.clone(),
        }
    }
    let mut seen = HashMap::new();
    let out = walk(dst, src, &obj, &mut seen, isolate);
    dst.max_id = dst.objects.keys().map(|k| k.0).max().unwrap_or(dst.max_id);
    out
}

/// The content-stream objects a page's `/Contents` points at.
fn content_refs(doc: &Document, page_id: ObjectId) -> Vec<ObjectId> {
    let Ok(d) = doc.get_dictionary(page_id) else { return Vec::new() };
    match d.get(b"Contents") {
        Ok(Object::Reference(id)) => vec![*id],
        Ok(Object::Array(a)) => a.iter().filter_map(|o| if let Object::Reference(id) = o { Some(*id) } else { None }).collect(),
        _ => Vec::new(),
    }
}

/// Install `stream_id` as a page's whole content, deleting the streams it
/// replaces.
///
/// Without the delete the old stream stays in `doc.objects` forever, unreachable
/// but still written out by every save — so each erase on a page left another
/// full copy of that page's operators in the file, and a few passes over one
/// busy sheet grew it without bound. That cost is paid again on every following
/// parse and reload, which is a large part of why the tool felt slower the more
/// it was used.
///
/// A stream another page also points at is left alone: sharing one content
/// stream between pages is legal, and deleting it would blank the other page.
fn swap_page_content(doc: &mut Document, page_id: ObjectId, stream_id: ObjectId) {
    let old = content_refs(doc, page_id);
    with_dict(doc, page_id, |d| d.set("Contents", Object::Reference(stream_id)));
    if old.is_empty() {
        return;
    }
    let shared: std::collections::HashSet<ObjectId> = doc
        .get_pages()
        .values()
        .filter(|id| **id != page_id)
        .flat_map(|id| content_refs(doc, *id))
        .collect();
    for id in old {
        if !shared.contains(&id) {
            doc.objects.remove(&id);
        }
    }
}

/// Install already-encoded operator bytes as a page's whole content.
///
/// The same swap `set_page_content` does, for a caller that has encoded the
/// operators itself — colour processing rewrites several pages in one pass and
/// encodes each as it goes, so it has bytes rather than an operator list by the
/// time it can borrow the document mutably.
pub(crate) fn replace_page_content(doc: &mut Document, page_id: ObjectId, content: Vec<u8>) {
    let stream_id = doc.add_object(Object::Stream(content_stream(content)));
    doc.max_id = doc.max_id.max(stream_id.0);
    swap_page_content(doc, page_id, stream_id);
}

/// Replace a page's content with one rewritten operator stream.
fn set_page_content(doc: &mut Document, page_id: ObjectId, ops: Vec<lopdf::content::Operation>) -> Result<(), String> {
    let content = crate::content::encode(ops)?;
    let stream_id = doc.add_object(Object::Stream(content_stream(content)));
    doc.max_id = doc.max_id.max(stream_id.0);
    swap_page_content(doc, page_id, stream_id);
    Ok(())
}

/// List the editable content of a page — see `content_edit.rs`.
///
/// `rect` is in **PDF user space**, as are the coordinates that come back. The
/// frontend converts with pdf.js's own viewport transform rather than this side
/// reasoning about `/Rotate`, which is what keeps a rotated sheet correct.
/// Filtering matters: page 1 of the A3 set this was built against holds 44,480
/// path runs, and answering one click with all of them is megabytes of JSON.
#[tauri::command]
pub async fn content_items(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    page: u32,
    rect: Option<[f64; 4]>,
    text: bool,
    paths: bool,
    index: Option<usize>,
) -> Result<Vec<crate::content_edit::ItemOut>, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    let key_for_put = doc_key.clone();
    let (out, doc_opt) = run_blocking(move || {
        let doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        let out = page_id_at(&doc, page)
            .and_then(|page_id| crate::content_edit::list_items_filtered(&doc, page_id, rect, text, paths, index));
        Ok((out, Some(doc)))
    })
    .await?;
    // Read-only: the document goes back under the key it came from, so the next
    // click on the same page costs nothing. Put back even on failure — a bad page
    // number says nothing about the parse.
    if let (Some(k), Some(doc)) = (key_for_put, doc_opt) {
        cache.put(&k, doc);
    }
    out
}

/// One edit to a page's own content. All coordinates are PDF user space.
#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ContentEdit {
    /// Translate a whole path run.
    MovePath { index: usize, dx: f64, dy: f64 },
    /// Move one on-path anchor to a point.
    MoveNode { index: usize, subpath: usize, anchor: usize, x: f64, y: f64 },
    /// Stop the page drawing this marking.
    DeleteItem { index: usize },
    /// Replace the string a text run shows.
    SetText { index: usize, text: String },
    /// Replace several runs in one rewrite.
    ///
    /// A line of page text is often several show operators — one per word, or
    /// per kerning group — and the editor presents those as the single text box
    /// they look like. Committing that box therefore has to write the whole
    /// line at once: as separate calls each one would rewrite the file, reopen
    /// the document and renumber nothing but cost a full save per word.
    SetTexts { edits: Vec<TextSet> },
}

/// One run's new string, for [`ContentEdit::SetTexts`].
#[derive(serde::Deserialize)]
pub struct TextSet {
    pub index: usize,
    pub text: String,
}

/// Apply one edit to the page's own content and return the rewritten PDF.
///
/// `index` is an ordinal from `content_edit::scan`, which is also what
/// `content_items` reported — the two call the same scanner, so an index cannot
/// mean one marking to the listing and another to the edit.
///
/// Whether a text edit will keep the page's font or fall back to Helvetica is
/// already in the listing's `encoding` field, so it is not repeated here: the
/// frontend can warn *before* the edit rather than reporting it afterwards.
#[tauri::command]
pub async fn edit_content(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    next_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    page: u32,
    edit: ContentEdit,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    let (out, doc) = run_blocking(move || {
        let mut doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        edit_in_doc(&mut doc, page, edit)?;
        finish_bytes(doc)
    })
    .await?;
    if let Some(k) = &next_key {
        cache.put(k, doc);
    }
    Ok(Response::new(out))
}

/// [`edit_content`] against a document that is already parsed and read from
/// bytes — the entry point the tests and `examples/` use, where there is no
/// cache and no key to move the result to.
pub fn edit_content_bytes(input_path: Option<String>, bytes: Option<Vec<u8>>, page: u32, edit: ContentEdit) -> Result<Response, String> {
    let mut doc = take_doc(&DocCache::default(), &None, &bytes, &input_path)?;
    edit_in_doc(&mut doc, page, edit)?;
    Ok(Response::new(doc_to_bytes(&mut doc)?))
}

fn edit_in_doc(doc: &mut Document, page: u32, edit: ContentEdit) -> Result<(), String> {
    use crate::content_edit as ce;

    let page_id = page_id_at(doc, page)?;
    let mut ops = crate::content::page_operations(doc, page_id)?;

    let at = |ops: &[lopdf::content::Operation], i: usize| -> Result<ce::Marking, String> {
        ce::scan(ops).into_iter().nth(i).ok_or_else(|| format!("content item {i} is not on this page any more"))
    };

    // Several runs at once, which is how a multi-run line is committed. Applied
    // **highest index first**: a substitute splices two operators in around the
    // show, and doing the low indices first would shift every marking after
    // them out from under the indices still to be written.
    if let ContentEdit::SetTexts { mut edits } = edit {
        edits.sort_by(|a, b| b.index.cmp(&a.index));
        for e in edits {
            let m = at(&ops, e.index)?;
            if m.kind != ce::Kind::Text {
                return Err("that item is not text".into());
            }
            ce::set_text(doc, page_id, &mut ops, &m, &e.text)?;
        }
        set_page_content(doc, page_id, ops)?;
        return Ok(());
    }

    let index = match &edit {
        ContentEdit::MovePath { index, .. }
        | ContentEdit::MoveNode { index, .. }
        | ContentEdit::DeleteItem { index }
        | ContentEdit::SetText { index, .. } => *index,
        ContentEdit::SetTexts { .. } => unreachable!("handled above"),
    };
    let m = at(&ops, index)?;

    match edit {
        ContentEdit::MovePath { dx, dy, .. } => {
            if m.kind != ce::Kind::Path {
                return Err("that item is not a path".into());
            }
            ce::translate_path(&mut ops, &m, dx, dy)?;
        }
        ContentEdit::MoveNode { subpath, anchor, x, y, .. } => {
            if m.kind != ce::Kind::Path {
                return Err("that item is not a path".into());
            }
            // A rectangle's four corners are one operator and cannot move
            // independently, so the run is expanded to lines first. That only
            // inserts construction operators, which mark nothing — the marking
            // ordinals either side of it are unchanged, so `index` still holds.
            ce::expand_rects(&mut ops, m.start, m.paint);
            let m = at(&ops, index)?;
            let geo = ce::path_geometry(&ops, m.start, m.paint);
            let sub = geo.get(subpath).ok_or("that subpath is gone")?;
            let a = *sub.anchors.get(anchor).ok_or("that node is gone")?;
            ce::set_node(&mut ops, &m, &a, x, y)?;
        }
        ContentEdit::DeleteItem { .. } => {
            ce::delete_marking(&mut ops, &m)?;
            ops = crate::content::drop_dead_paths(ops);
        }
        ContentEdit::SetText { text, .. } => {
            if m.kind != ce::Kind::Text {
                return Err("that item is not text".into());
            }
            ce::set_text(doc, page_id, &mut ops, &m, &text)?;
        }
        ContentEdit::SetTexts { .. } => unreachable!("handled above"),
    }

    set_page_content(doc, page_id, ops)?;
    Ok(())
}

/// Erase Content: permanently remove everything drawn inside `rect` from the
/// page's content stream. Like a redaction, this is not a hide — the operators
/// are gone from the file, including content that was not visible (a hidden
/// layer inside the region goes too).
///
/// `rect` is in **PDF user space**, exactly as [`snapshot_region`] takes it —
/// Cut Content is the two of them in a row over one drag, so a difference of
/// opinion about what the rect means would capture one area and erase another.
#[tauri::command]
pub async fn erase_region(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    next_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    page: u32,
    rect: [f64; 4],
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    let (out, doc) = run_blocking(move || {
        let mut doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        erase_in_doc(&mut doc, page, rect)?;
        finish_bytes(doc)
    })
    .await?;
    if let Some(k) = &next_key {
        cache.put(k, doc);
    }
    Ok(Response::new(out))
}

/// [`erase_region`] read straight from bytes — the cache-free entry point the
/// tests and `examples/` use.
pub fn erase_region_bytes(input_path: Option<String>, bytes: Option<Vec<u8>>, page: u32, rect: [f64; 4]) -> Result<Response, String> {
    let mut doc = take_doc(&DocCache::default(), &None, &bytes, &input_path)?;
    erase_in_doc(&mut doc, page, rect)?;
    Ok(Response::new(doc_to_bytes(&mut doc)?))
}

pub(crate) fn erase_in_doc(doc: &mut Document, page: u32, rect: [f64; 4]) -> Result<(), String> {
    let page_id = page_id_at(doc, page)?;
    let r = region_rect(rect);

    let ops = crate::content::page_operations(doc, page_id)?;
    let facts = PageFacts::new(doc, page_id);
    let kept = crate::content::filter_operations(&ops, r, crate::content::Mode::DropInside, &facts);
    let content = crate::content::encode(kept)?;

    // Replace the page's content with the single rewritten stream.
    let stream_id = doc.add_object(Object::Stream(content_stream(content)));
    doc.max_id = doc.max_id.max(stream_id.0);
    swap_page_content(doc, page_id, stream_id);
    Ok(())
}

/// Resolve a page's `/Resources`, walking `/Parent` nodes for inherited resources
/// (common in AEC PDF `.pdf` stamp templates).
fn page_resources_object(src: &Document, page_id: ObjectId) -> Object {
    let mut cur = Some(page_id);
    let mut hops = 0;
    while let Some(id) = cur {
        hops += 1;
        if hops > 32 {
            break;
        }
        let Ok(d) = src.get_dictionary(id) else { break };
        if let Ok(res) = d.get(b"Resources") {
            return res.clone();
        }
        cur = d.get(b"Parent").ok().and_then(|p| p.as_reference().ok());
    }
    Object::Dictionary(Dictionary::new())
}

/// Import a snapshot's or PDF stamp's page 1 as a Form XObject, normalised to the
/// unit square so a `w 0 0 h x y cm /Sn1 Do` places it at any size without distortion.
///
/// Handles non-zero `/CropBox`/`/MediaBox` origins, inherited `/Resources`,
/// transparency `/Group`, page `/Rotate`, and visible page-1 `/Annots` appearances
/// (used by AEC PDF `.pdf` stamp templates).
pub fn import_snapshot_form(doc: &mut Document, data_url: &str) -> Result<Option<ObjectId>, String> {
    let b64 = match data_url.split(",").nth(1) {
        Some(b) => b,
        None => return Ok(None),
    };
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| format!("snapshot base64: {e}"))?;
    let src = load_pdf_mem(&bytes).map_err(|e| format!("parse snapshot: {e}"))?;
    let page_id = match src.get_pages().values().next().copied() {
        Some(id) => id,
        None => return Ok(None),
    };
    let pb = page_box(&src, page_id);
    let (w, h) = (pb.w(), pb.h());
    if w <= 0.0 || h <= 0.0 {
        return Ok(None);
    }
    // A capture or stamp off a `/Rotate`d sheet carries that rotation (see
    // `snapshot_region` and `import_annots::extract_stamp_ap_pdf`). A Form XObject
    // has no `/Rotate`, so it is baked into the matrix here — otherwise the preview
    // on screen (pdf.js, which honours `/Rotate`) and the saved file would disagree.
    let rot = page_rotation(&src, page_id).rem_euclid(360);
    let mut content = src.get_page_content(page_id).unwrap_or_default();
    let resources = page_resources_object(&src, page_id);
    let mut resources = import_object_isolated(doc, &src, resources);

    // AEC PDF `.pdf` stamp template files often place dynamic text or borders in
    // page-1 `/Annots` (FreeText/Widget/Shape). Include their visible appearance
    // streams alongside the page content so screen preview (pdf.js) and save/flatten agree.
    let page_region = crate::content::Region::rect(crate::content::Rect {
        x0: pb.x0,
        y0: pb.y0,
        x1: pb.x1,
        y1: pb.y1,
    });
    let skip_none = std::collections::HashSet::new();
    let page_annots = annotation_appearances(&src, page_id, &page_region, &skip_none);
    if !page_annots.is_empty() {
        let mut combined = Vec::with_capacity(content.len() + 128);
        if !content.is_empty() {
            combined.extend_from_slice(b"q\n");
            combined.extend_from_slice(&content);
            combined.extend_from_slice(b"\nQ\n");
        }
        let mut added_xobjs: Vec<(Vec<u8>, ObjectId)> = Vec::new();
        for (i, (ap_id, mat)) in page_annots.into_iter().enumerate() {
            let Object::Reference(new_id) = import_object_isolated(doc, &src, Object::Reference(ap_id)) else {
                continue;
            };
            // Ensure the imported annotation AP stream carries Form XObject keys for `Do`.
            if let Ok(Object::Stream(s)) = doc.get_object_mut(new_id) {
                s.dict.set("Type", "XObject");
                s.dict.set("Subtype", "Form");
                s.dict.set("FormType", 1i64);
            }
            let name = format!("FxStAn{}", i + 1);
            let op = format!(
                "q {} {} {} {} {} {} cm /{name} Do Q\n",
                crate::annotate::Painter::num(mat[0]),
                crate::annotate::Painter::num(mat[1]),
                crate::annotate::Painter::num(mat[2]),
                crate::annotate::Painter::num(mat[3]),
                crate::annotate::Painter::num(mat[4]),
                crate::annotate::Painter::num(mat[5]),
            );
            combined.extend_from_slice(op.as_bytes());
            added_xobjs.push((name.into_bytes(), new_id));
        }
        resources = add_xobjects(doc, resources, &added_xobjs);
        content = combined;
    }

    // Scale `[pb.x0..pb.x1] x [pb.y0..pb.y1]` down to the unit square `[0..1] x [0..1]`,
    // turning it as `/Rotate` says on the way.
    let m: [f64; 6] = match rot {
        90 => [0.0, -1.0 / w, 1.0 / h, 0.0, -pb.y0 / h, 1.0 + pb.x0 / w],
        180 => [-1.0 / w, 0.0, 0.0, -1.0 / h, 1.0 + pb.x0 / w, 1.0 + pb.y0 / h],
        270 => [0.0, 1.0 / w, -1.0 / h, 0.0, 1.0 + pb.y0 / h, -pb.x0 / w],
        _ => [1.0 / w, 0.0, 0.0, 1.0 / h, -pb.x0 / w, -pb.y0 / h],
    };
    let mut form_stream = content_stream(content);
    form_stream.dict.set("Type", "XObject");
    form_stream.dict.set("Subtype", "Form");
    form_stream.dict.set("FormType", 1i64);
    form_stream.dict.set(
        "BBox",
        vec![
            Object::Real(pb.x0 as f32),
            Object::Real(pb.y0 as f32),
            Object::Real(pb.x1 as f32),
            Object::Real(pb.y1 as f32),
        ],
    );
    form_stream.dict.set(
        "Matrix",
        m.iter().map(|v| Object::Real(*v as f32)).collect::<Vec<_>>(),
    );
    form_stream.dict.set("Resources", resources);
    if let Ok(grp) = src.get_dictionary(page_id).and_then(|d| d.get(b"Group")) {
        let imported_grp = import_object_isolated(doc, &src, grp.clone());
        form_stream.dict.set("Group", imported_grp);
    }
    let id = doc.add_object(Object::Stream(form_stream));
    doc.max_id = doc.max_id.max(id.0);
    Ok(Some(id))
}

// ---------------- merge ----------------

pub fn merge_pdfs_sync(inputs: Vec<String>, output_path: Option<String>) -> Result<Response, String> {
    if inputs.is_empty() {
        return Err("no inputs".into());
    }
    let first_data = std::fs::read(&inputs[0]).map_err(|e| e.to_string())?;
    let mut base = load_pdf_mem(&first_data).map_err(|e| format!("parse {}: {e}", inputs[0]))?;
    for path in &inputs[1..] {
        let data = std::fs::read(path).map_err(|e| e.to_string())?;
        let other = load_pdf_mem(&data).map_err(|e| format!("parse {path}: {e}"))?;
        merge_into(&mut base, other)?;
    }
    let out = doc_to_bytes(&mut base)?;
    if let Some(p) = output_path {
        if !p.is_empty() {
            std::fs::write(&p, &out).map_err(|e| e.to_string())?;
        }
    }
    Ok(Response::new(out))
}

#[tauri::command]
pub async fn merge_pdfs(inputs: Vec<String>, output_path: Option<String>) -> Result<Response, String> {
    run_blocking(move || merge_pdfs_sync(inputs, output_path)).await
}

/// Merge `other` into `base` by renumbering and grafting its page tree.
fn merge_into(base: &mut Document, other: Document) -> Result<(), String> {
    let offset: u32 = base.objects.keys().map(|k| k.0).max().unwrap_or(0);
    let remap = |id: ObjectId| (id.0 + offset, id.1);

    fn remap_obj(o: &Object, f: &dyn Fn(ObjectId) -> ObjectId) -> Object {
        match o {
            Object::Reference(id) => Object::Reference(f(*id)),
            Object::Array(a) => Object::Array(a.iter().map(|x| remap_obj(x, f)).collect()),
            Object::Dictionary(d) => {
                let mut nd = Dictionary::new();
                for (k, v) in d.iter() {
                    nd.set(k.clone(), remap_obj(v, f));
                }
                Object::Dictionary(nd)
            }
            Object::Stream(s) => {
                let mut nd = Dictionary::new();
                for (k, v) in s.dict.iter() {
                    nd.set(k.clone(), remap_obj(v, f));
                }
                Object::Stream(Stream::new(nd, s.content.clone()))
            }
            x => x.clone(),
        }
    }

    // figure out other's pages root id before moving objects
    let other_pages_id = other
        .catalog()
        .map_err(|e| e.to_string())?
        .get(b"Pages")
        .and_then(|p| p.as_reference())
        .map_err(|e| e.to_string())?;
    let other_pages_count = other
        .catalog()
        .ok()
        .and_then(|c| c.get(b"Pages").ok().and_then(|p| p.as_reference().ok()))
        .and_then(|pid| other.get_object(pid).ok())
        .and_then(|o| o.as_dict().ok())
        .and_then(|d| d.get(b"Count").ok().and_then(|o| o.as_i64().ok()))
        .unwrap_or(0);

    // insert remapped objects
    for (id, obj) in other.objects.iter() {
        base.objects.insert(remap(*id), remap_obj(obj, &remap));
    }
    // the writer only emits objects up to max_id — raise it past our grafted ids
    base.max_id = base.objects.keys().map(|k| k.0).max().unwrap_or(base.max_id);

    // graft page trees
    let base_catalog = base.trailer.get(b"Root").and_then(|o| o.as_reference()).map_err(|e| e.to_string())?;
    let base_pages_id = base
        .get_object(base_catalog)
        .ok()
        .and_then(|o| o.as_dict().ok().and_then(|d| d.get(b"Pages").ok().and_then(|p| p.as_reference().ok())))
        .ok_or("base has no pages root")?;

    let new_pages_id = remap(other_pages_id);
    // set other's pages-root Parent → base pages root
    with_dict(base, new_pages_id, |d| d.set("Parent", Object::Reference(base_pages_id)));
    // append to base kids + count
    if let Ok(Object::Dictionary(pd)) = base.get_object(base_pages_id) {
        let mut d = pd.clone();
        let mut kids: Vec<Object> = match d.get(b"Kids") {
            Ok(Object::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        kids.push(Object::Reference(new_pages_id));
        let old_count = d.get(b"Count").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0);
        d.set("Kids", Object::Array(kids));
        d.set("Count", old_count + other_pages_count);
        base.objects.insert(base_pages_id, Object::Dictionary(d));
    }
    Ok(())
}

// ---------------- slip-sheet ----------------

pub fn slip_sheet_sync(base: String, repl: String, page_map: HashMap<u32, u32>) -> Result<Response, String> {
    let base_data = std::fs::read(&base).map_err(|e| e.to_string())?;
    let mut base_doc = load_pdf_mem(&base_data).map_err(|e| format!("parse base: {e}"))?;
    let repl_data = std::fs::read(&repl).map_err(|e| e.to_string())?;
    let repl_doc = load_pdf_mem(&repl_data).map_err(|e| format!("parse repl: {e}"))?;

    let repl_pages_old = repl_doc.get_pages();
    let base_pages = base_doc.get_pages();

    // insert repl objects remapped (no tree graft)
    let offset: u32 = base_doc.objects.keys().map(|k| k.0).max().unwrap_or(0);
    let remap = |id: ObjectId| (id.0 + offset, id.1);
    fn remap_obj(o: &Object, f: &dyn Fn(ObjectId) -> ObjectId) -> Object {
        match o {
            Object::Reference(id) => Object::Reference(f(*id)),
            Object::Array(a) => Object::Array(a.iter().map(|x| remap_obj(x, f)).collect()),
            Object::Dictionary(d) => {
                let mut nd = Dictionary::new();
                for (k, v) in d.iter() {
                    nd.set(k.clone(), remap_obj(v, f));
                }
                Object::Dictionary(nd)
            }
            Object::Stream(s) => {
                let mut nd = Dictionary::new();
                for (k, v) in s.dict.iter() {
                    nd.set(k.clone(), remap_obj(v, f));
                }
                Object::Stream(Stream::new(nd, s.content.clone()))
            }
            x => x.clone(),
        }
    }
    for (id, obj) in repl_doc.objects.iter() {
        base_doc.objects.insert(remap(*id), remap_obj(obj, &remap));
    }
    // the writer only emits objects up to max_id — raise it past our grafted ids
    base_doc.max_id = base_doc.objects.keys().map(|k| k.0).max().unwrap_or(base_doc.max_id);

    for (base_page0, repl_page0) in page_map {
        let Some(base_id) = base_pages.get(&(base_page0 + 1)).copied() else { continue };
        let Some(repl_old_id) = repl_pages_old.get(&(repl_page0 + 1)).copied() else { continue };
        let repl_id = remap(repl_old_id);
        // copy Contents/Resources/MediaBox from repl page into base page, keep Annots
        let src = match base_doc.get_object(repl_id).ok().and_then(|o| o.as_dict().ok().cloned()) {
            Some(d) => d,
            None => continue,
        };
        let mut dst = match base_doc.get_object(base_id).ok().and_then(|o| o.as_dict().ok().cloned()) {
            Some(d) => d,
            None => continue,
        };
        for key in [b"Contents".to_vec(), b"Resources".to_vec(), b"MediaBox".to_vec(), b"CropBox".to_vec(), b"Rotate".to_vec()] {
            if let Ok(v) = src.get(&key) {
                dst.set(key.clone(), v.clone());
            } else {
                dst.remove(&key);
            }
        }
        base_doc.objects.insert(base_id, Object::Dictionary(dst));
    }

    Ok(Response::new(doc_to_bytes(&mut base_doc)?))
}

#[tauri::command]
pub async fn slip_sheet(base: String, repl: String, page_map: HashMap<u32, u32>) -> Result<Response, String> {
    run_blocking(move || slip_sheet_sync(base, repl, page_map)).await
}

// ------------------------------------------------------- colour processing ---

/// Rewrite the colours `pages` (0-based) are painted in — see `color.rs`.
///
/// `next_key` behaves as it does for the region tools: the key the rewritten
/// document will be reopened under, so the engine keeps the parse it just
/// produced instead of re-reading a 42MB drawing set for the next pass.
#[tauri::command]
pub async fn color_process(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    next_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    pages: Vec<u32>,
    opts: crate::color::ColorOptions,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    let (body, doc) = run_blocking(move || {
        let mut doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        let stats = crate::color::process(&mut doc, &pages, &opts)?;
        let out = doc_to_bytes(&mut doc)?;
        // The statistics ride in front of the PDF rather than in a JSON response,
        // because the bytes are the expensive part and shipping them twice — once as
        // a base64 field and once as a body — is what a JSON response would cost.
        let header = serde_json::to_vec(&stats).map_err(|e| e.to_string())?;
        let mut body = Vec::with_capacity(header.len() + out.len() + 5);
        body.extend_from_slice(&(header.len() as u32).to_le_bytes());
        body.extend_from_slice(&header);
        body.extend_from_slice(&out);
        Ok((body, doc))
    })
    .await?;
    if let Some(k) = &next_key {
        cache.put(k, doc);
    }
    Ok(Response::new(body))
}

/// [`color_process`] straight from bytes — for the markup path (a snapshot's
/// captured PDF) and for the tests, neither of which has a document cache.
pub fn color_process_bytes(bytes: Vec<u8>, pages: Vec<u32>, opts: &crate::color::ColorOptions) -> Result<Vec<u8>, String> {
    let mut doc = load_pdf_mem(&bytes).map_err(|e| format!("parse pdf: {e}"))?;
    crate::color::process(&mut doc, &pages, opts)?;
    doc_to_bytes(&mut doc)
}

/// Base64-in, base64-out colour processing of a standalone PDF — how a snapshot
/// markup, whose `imageData` *is* a one-page PDF, gets processed.
#[tauri::command]
pub async fn color_process_pdf(data: String, opts: crate::color::ColorOptions) -> Result<String, String> {
    run_blocking(move || {
        let raw = base64::engine::general_purpose::STANDARD
            .decode(data.split(',').next_back().unwrap_or_default())
            .map_err(|e| format!("bad pdf data: {e}"))?;
        let out = color_process_bytes(raw, vec![0], &opts)?;
        Ok(format!("data:application/pdf;base64,{}", base64::engine::general_purpose::STANDARD.encode(out)))
    })
    .await
}

/// The colours a page actually paints in, commonest first — the list Modify
/// Colors offers instead of a colour picker.
#[tauri::command]
pub async fn color_inventory(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    next_key: Option<String>,
    page: u32,
    limit: Option<usize>,
    image_colors: Option<bool>,
) -> Result<crate::color::Inventory, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    let put_key = next_key.or_else(|| doc_key.clone());
    let (out, doc) = run_blocking(move || {
        let doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        // Off unless asked for: filling it decodes every raster on the sheet, and
        // the dialog opens on a mode that has no use for the answer.
        let out = crate::color::inventory(&doc, page, limit.unwrap_or(200), image_colors.unwrap_or(false));
        Ok((out, doc))
    })
    .await?;
    // Reading does not rewrite anything, so the parse goes straight back under
    // whichever key the caller is using — losing it here would make opening the
    // dialog cost a full re-parse of the file.
    if let Some(k) = put_key {
        cache.put(&k, doc);
    }
    out
}

// ---------------- Page Labels (/PageLabels number tree) ----------------

/// Write custom page labels (e.g. "A1.01", "S2.01") into the PDF catalog's
/// `/PageLabels` number tree (ISO 32000 12.4.2) so every viewer displays them.
pub(crate) fn write_page_labels(doc: &mut Document, labels: &[String]) {
    let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) else { return };
    if labels.is_empty()
        || labels
            .iter()
            .enumerate()
            .all(|(i, l)| l.trim().is_empty() || l.trim() == (i + 1).to_string())
    {
        with_dict(doc, root_id, |d| {
            d.remove(b"PageLabels");
        });
        return;
    }
    let mut nums: Vec<Object> = Vec::with_capacity(labels.len() * 2);
    for (idx, lbl) in labels.iter().enumerate() {
        let prefix = if lbl.trim().is_empty() { (idx + 1).to_string() } else { lbl.clone() };
        nums.push(Object::Integer(idx as i64));
        nums.push(Object::Dictionary(dictionary! { "P" => pdf_text(&prefix) }));
    }
    let pl_id = doc.add_object(Object::Dictionary(dictionary! {
        "Nums" => Object::Array(nums),
    }));
    with_dict(doc, root_id, |d| d.set("PageLabels", Object::Reference(pl_id)));
}

// ---------------- Recoverable Flatten & Unflatten ----------------

const FLATTENED_KEY: &[u8] = b"FxFlattened";

pub fn read_flattened_recovery(doc: &Document) -> Vec<crate::model::Markup> {
    let Ok(cat) = doc.catalog() else { return Vec::new() };
    let Ok(obj) = cat.get(FLATTENED_KEY) else { return Vec::new() };
    let stream = match obj {
        Object::Reference(id) => match doc.get_object(*id).ok() {
            Some(Object::Stream(s)) => s,
            _ => return Vec::new(),
        },
        Object::Stream(s) => s,
        _ => return Vec::new(),
    };
    let raw = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
    serde_json::from_slice(&raw).unwrap_or_default()
}

fn write_flattened_recovery(doc: &mut Document, list: &[crate::model::Markup]) -> Result<(), String> {
    let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) else {
        return Ok(());
    };
    if list.is_empty() {
        with_dict(doc, root_id, |d| {
            d.remove(FLATTENED_KEY);
        });
        return Ok(());
    }
    let json = serde_json::to_vec(list).map_err(|e| e.to_string())?;
    let mut s = Stream::new(dictionary! { "Type" => "FxFlattenedMarkups" }, json);
    let _ = s.compress();
    let sid = doc.add_object(Object::Stream(s));
    with_dict(doc, root_id, |d| d.set("FxFlattened", Object::Reference(sid)));
    Ok(())
}

pub(crate) fn append_flattened_recovery(doc: &mut Document, added: &[crate::model::Markup]) -> Result<(), String> {
    if added.is_empty() {
        return Ok(());
    }
    let mut existing = read_flattened_recovery(doc);
    let mut seen: BTreeSet<String> = existing.iter().map(|m| m.id.clone()).collect();
    for m in added {
        if seen.insert(m.id.clone()) {
            existing.push(m.clone());
        }
    }
    write_flattened_recovery(doc, &existing)
}

/// Remove `/FxFlat << /FxId (id) >> BDC ... EMC` sequences whose `FxId` is in `remove_ids`
/// from all content streams of `page_id`, keeping surrounding content and `q`/`Q` intact.
fn strip_fxflat_blocks_on_page(doc: &mut Document, page_id: ObjectId, remove_ids: &BTreeSet<String>) -> usize {
    let stream_ids: Vec<ObjectId> = match doc
        .get_dictionary(page_id)
        .ok()
        .and_then(|d| d.get(b"Contents").ok().cloned())
    {
        Some(Object::Reference(id)) => match doc.get_object(id) {
            Ok(Object::Array(arr)) => arr.iter().filter_map(|o| o.as_reference().ok()).collect(),
            _ => vec![id],
        },
        Some(Object::Array(arr)) => arr.iter().filter_map(|o| o.as_reference().ok()).collect(),
        _ => Vec::new(),
    };
    let mut stripped = 0usize;
    for sid in stream_ids {
        let Some(Object::Stream(s)) = doc.objects.get(&sid).cloned() else { continue };
        let raw = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
        let Ok(content) = lopdf::content::Content::decode(&raw) else { continue };
        let mut out_ops = Vec::with_capacity(content.operations.len());
        let mut skip_depth: usize = 0;
        let mut touched = false;

        for op in content.operations {
            if skip_depth > 0 {
                match op.operator.as_str() {
                    "BDC" | "BMC" => skip_depth += 1,
                    "EMC" => skip_depth -= 1,
                    _ => {}
                }
                continue;
            }
            if op.operator == "BDC" && op.operands.len() >= 2 {
                let is_fxflat = op.operands[0].as_name().ok() == Some(b"FxFlat".as_slice());
                let fx_id = op.operands[1]
                    .as_dict()
                    .ok()
                    .and_then(|d| d.get(b"FxId").ok())
                    .and_then(|o| o.as_str().ok())
                    .map(|b| String::from_utf8_lossy(b).into_owned());
                if is_fxflat {
                    if let Some(id) = fx_id {
                        if remove_ids.contains(&id) {
                            skip_depth = 1;
                            stripped += 1;
                            touched = true;
                            continue;
                        }
                    }
                }
            }
            out_ops.push(op);
        }

        if touched {
            let new_content = lopdf::content::Content { operations: out_ops };
            if let Ok(encoded) = new_content.encode() {
                let new_stream = content_stream(encoded);
                doc.objects.insert(sid, Object::Stream(new_stream));
            }
        }
    }
    stripped
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnflattenResult {
    pub markups: Vec<crate::model::Markup>,
    pub bytes: Vec<u8>,
    pub remaining: usize,
}

pub fn list_flattened_markups_sync(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Vec<crate::model::Markup>, String> {
    let data = load_input(&bytes, &path)?;
    let doc = load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    Ok(read_flattened_recovery(&doc))
}

#[tauri::command]
pub async fn list_flattened_markups(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Vec<crate::model::Markup>, String> {
    run_blocking(move || list_flattened_markups_sync(path, bytes)).await
}

pub fn unflatten_doc_markups(
    doc: &mut Document,
    ids: Option<&[String]>,
    pages_filter: Option<&[u32]>,
) -> Result<(Vec<crate::model::Markup>, usize), String> {
    let all = read_flattened_recovery(doc);
    if all.is_empty() {
        return Ok((Vec::new(), 0));
    }
    let id_set: Option<BTreeSet<&str>> = ids.map(|v| v.iter().map(|s| s.as_str()).collect());
    let page_set: Option<BTreeSet<u32>> = pages_filter.map(|v| v.iter().copied().collect());

    let mut restored = Vec::new();
    let mut kept = Vec::new();
    for m in all {
        let match_id = id_set.as_ref().map_or(true, |s| s.contains(m.id.as_str()));
        let match_page = page_set.as_ref().map_or(true, |s| s.contains(&m.page));
        if match_id && match_page {
            restored.push(m);
        } else {
            kept.push(m);
        }
    }
    if restored.is_empty() {
        return Ok((Vec::new(), kept.len()));
    }
    let remove_ids: BTreeSet<String> = restored.iter().map(|m| m.id.clone()).collect();
    let pages = doc.get_pages();
    let affected_pages: BTreeSet<u32> = restored.iter().map(|m| m.page).collect();
    for p0 in affected_pages {
        if let Some(&pid) = pages.get(&(p0 + 1)) {
            strip_fxflat_blocks_on_page(doc, pid, &remove_ids);
        }
    }
    write_flattened_recovery(doc, &kept)?;
    prune_unreachable(doc);
    Ok((restored, kept.len()))
}

#[tauri::command]
pub async fn unflatten_markups(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    ids: Option<Vec<String>>,
    pages: Option<Vec<u32>>,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    run_blocking(move || {
        let mut doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        let (markups, remaining) = unflatten_doc_markups(&mut doc, ids.as_deref(), pages.as_deref())?;
        let out = doc_to_bytes(&mut doc)?;
        framed_binary_response(
            &serde_json::json!({ "markups": markups, "remaining": remaining }),
            &out,
        )
    })
    .await
}

// ---------------- Permanent Redaction Workflow ----------------

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionBox {
    pub page: u32, // 0-based
    /// Rect in view space [x0, y0, x1, y1] (top-left origin, y-down).
    pub view_rect: [f64; 4],
    pub fill_color: Option<String>,
    pub text_color: Option<String>,
    pub overlay_text: Option<String>,
    pub exemption_code: Option<String>,
}

/// Permanently scrub underlying PDF text & vector geometry inside every redaction
/// box (via `content::erase_region`), remove overlapping annotations, optionally
/// strip `/Info` metadata, and paint opaque permanent redaction boxes + overlay text.
pub fn apply_redactions_to_doc(
    doc: &mut Document,
    boxes: &[RedactionBox],
    scrub_metadata: bool,
) -> Result<usize, String> {
    if boxes.is_empty() {
        return Ok(0);
    }
    let pages = doc.get_pages();
    let fonts = FontSet::add(doc, "Helvetica");
    let f_bold = fonts.helvetica(true, false);
    let mut by_page: BTreeMap<u32, Vec<&RedactionBox>> = BTreeMap::new();
    for b in boxes {
        by_page.entry(b.page).or_default().push(b);
    }

    let mut applied = 0usize;
    for (p0, list) in by_page {
        let Some(&page_id) = pages.get(&(p0 + 1)) else { continue };
        let pbox = page_box(doc, page_id);
        let rot = page_rotation(doc, page_id);

        // Convert each view-space redaction box into PDF user-space rect [x0, y0, x1, y1]
        let mut pdf_rects: Vec<([f64; 4], &RedactionBox)> = Vec::new();
        for rb in list {
            let p_a = crate::annotate::to_pdf(&crate::model::Pt { x: rb.view_rect[0], y: rb.view_rect[1] }, rot, pbox);
            let p_b = crate::annotate::to_pdf(&crate::model::Pt { x: rb.view_rect[2], y: rb.view_rect[3] }, rot, pbox);
            let r = [p_a.0.min(p_b.0), p_a.1.min(p_b.1), p_a.0.max(p_b.0), p_a.1.max(p_b.1)];
            // 1. Permanently erase underlying content stream vectors & text in this region!
            let _ = erase_in_doc(doc, p0, r);
            pdf_rects.push((r, rb));
        }

        // 2. Drop any existing annotations overlapping a redaction rect
        if let Some(existing) = doc
            .get_dictionary(page_id)
            .ok()
            .and_then(|d| d.get(b"Annots").ok().cloned())
        {
            let arr = match existing {
                Object::Reference(id) => doc.get_object(id).ok().and_then(|o| o.as_array().ok()).cloned(),
                Object::Array(a) => Some(a),
                _ => None,
            };
            if let Some(arr) = arr {
                let kept: Vec<Object> = arr
                    .into_iter()
                    .filter(|o| {
                        let rect = match o {
                            Object::Reference(id) => doc.get_dictionary(*id).ok().and_then(|d| d.get(b"Rect").ok()),
                            Object::Dictionary(d) => d.get(b"Rect").ok(),
                            _ => None,
                        }
                        .and_then(|r| r.as_array().ok())
                        .filter(|a| a.len() == 4)
                        .map(|a| {
                            let x0 = as_f64(&a[0]).min(as_f64(&a[2]));
                            let y0 = as_f64(&a[1]).min(as_f64(&a[3]));
                            let x1 = as_f64(&a[0]).max(as_f64(&a[2]));
                            let y1 = as_f64(&a[1]).max(as_f64(&a[3]));
                            [x0, y0, x1, y1]
                        });
                        match rect {
                            Some(ar) => !pdf_rects.iter().any(|(rr, _)| {
                                ar[0] < rr[2] && ar[2] > rr[0] && ar[1] < rr[3] && ar[3] > rr[1]
                            }),
                            None => true,
                        }
                    })
                    .collect();
                with_dict(doc, page_id, |d| d.set("Annots", Object::Array(kept)));
            }
        }

        // 3. Paint opaque permanent redaction boxes + upright view-space overlay text/exemption code
        let view_cm = crate::annotate::view_frame_cm(rot, pbox);
        let mut p = Painter::new();
        for (r, rb) in &pdf_rects {
            let (x, y, w, h) = (r[0], r[1], (r[2] - r[0]).max(1.0), (r[3] - r[1]).max(1.0));
            p.fill_color(rb.fill_color.as_deref().unwrap_or("#000000"));
            p.rect(x, y, w, h);
            p.fill();
            let caption = match (&rb.overlay_text, &rb.exemption_code) {
                (Some(t), Some(c)) if !t.is_empty() && !c.is_empty() => format!("{t} [{c}]"),
                (Some(t), _) if !t.is_empty() => t.clone(),
                (_, Some(c)) if !c.is_empty() => c.clone(),
                _ => String::new(),
            };
            if !caption.is_empty() {
                let vx0 = rb.view_rect[0].min(rb.view_rect[2]);
                let vy0 = rb.view_rect[1].min(rb.view_rect[3]);
                let vw = (rb.view_rect[2] - rb.view_rect[0]).abs().max(1.0);
                let vh = (rb.view_rect[3] - rb.view_rect[1]).abs().max(1.0);
                let sz = (vh * 0.52).clamp(6.0, 12.0);
                let tw = f_bold.width(&caption, sz);
                let tx = vx0 + ((vw - tw) / 2.0).max(2.0);
                let ty = -(vy0 + (vh + sz * 0.72) / 2.0);
                p.save_state();
                p.op(&view_cm);
                p.text(&f_bold, sz, tx, ty, &caption, rb.text_color.as_deref().unwrap_or("#ffffff"));
                p.restore_state();
            }
            applied += 1;
        }
        let mut s = Stream::new(dictionary! {}, [b"\nq\n".as_slice(), &p.finish(), b"\nQ\n"].concat());
        let _ = s.compress();
        let sid = doc.add_object(Object::Stream(s));
        append_contents(doc, page_id, sid);
        merge_resources(doc, page_id, &fonts, Vec::new(), Vec::new());
    }

    if scrub_metadata {
        doc.trailer.remove(b"Info");
        if let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
            with_dict(doc, root_id, |d| {
                d.remove(b"Metadata");
                d.remove(FXBLOBS_KEY);
            });
        }
    }
    prune_unreachable(doc);
    Ok(applied)
}

#[tauri::command]
pub async fn apply_redactions(
    cache: tauri::State<'_, DocCache>,
    doc_key: Option<String>,
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    boxes: Vec<RedactionBox>,
    scrub_metadata: Option<bool>,
) -> Result<Response, String> {
    let cached = doc_key.as_deref().and_then(|k| cache.take(k));
    run_blocking(move || {
        let mut doc = take_doc_from(cached, &doc_key, &bytes, &input_path)?;
        apply_redactions_to_doc(&mut doc, &boxes, scrub_metadata.unwrap_or(false))?;
        Ok(Response::new(doc_to_bytes(&mut doc)?))
    })
    .await
}

// ---------------- Production Vector Printing (Scale, Crop View, Poster/Tiled) ----------------

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintJobOptions {
    /// "with_markups" | "document_only" | "markups_only"
    pub markup_mode: String,
    /// 0-based page indices (empty = all pages).
    pub pages: Vec<u32>,
    /// "actual" (100%) | "fit" | "custom" | "poster"
    pub scale_mode: String,
    /// Custom scale factor (e.g. 1.0 = 100%, 0.5 = 50%, 2.0 = 200%).
    pub scale_factor: Option<f64>,
    /// Target paper size in PDF points [w, h] (used for "fit" and "poster").
    pub paper_size: Option<[f64; 2]>,
    /// Tile overlap in PDF points for poster/tiled printing (default 18pt = 0.25").
    pub tile_overlap: Option<f64>,
    /// Draw crop/cut marks and tile coordinates on poster tiles.
    #[serde(default)]
    pub tile_marks: bool,
    /// Optional view-space crop rect `[x0, y0, x1, y1]` (for "Print Current View / Selection").
    pub crop_view_rect: Option<[f64; 4]>,
    pub payload: Option<SavePayload>,
}

/// Build a production vector print-ready PDF matching exact scale, view crop, markup
/// mode (`with_markups` / `document_only` / `markups_only`), and Poster/Tiled splitting.
pub fn build_print_pdf_bytes(data: &[u8], opts: &PrintJobOptions) -> Result<Vec<u8>, String> {
    let mut doc = load_pdf_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    let all_pages = doc.get_pages();

    // 1. Handle markup mode
    match opts.markup_mode.as_str() {
        "document_only" => {
            drop_our_annots(&mut doc, &all_pages, &BTreeSet::new());
            crate::import_annots::strip_external_markup_annots_in_doc(&mut doc);
        }
        "markups_only" => {
            // Clear page content streams so only markups print
            for &pid in all_pages.values() {
                with_dict(&mut doc, pid, |d| {
                    d.remove(b"Contents");
                    d.remove(b"Annots");
                });
            }
            if let Some(payload) = &opts.payload {
                let fonts = prepared_fonts(&mut doc, &payload.markups);
                flatten_markups(&mut doc, &all_pages, payload, &fonts, false)?;
            }
        }
        _ => {
            // "with_markups": drop any already-saved copies of our/adopted annots first
            // so printing a saved file from disk never double-paints markups!
            if let Some(payload) = &opts.payload {
                let mut ids: BTreeSet<Vec<u8>> = payload.markups.iter().map(|m| m.id.clone().into_bytes()).collect();
                if let Some(imported) = &payload.imported_annot_nms {
                    for nm in imported {
                        ids.insert(nm.clone().into_bytes());
                    }
                }
                drop_our_annots(&mut doc, &all_pages, &ids);
                if !payload.markups.is_empty() {
                    let fonts = prepared_fonts(&mut doc, &payload.markups);
                    flatten_markups(&mut doc, &all_pages, payload, &fonts, false)?;
                }
            }
        }
    }

    // 2. Filter page range
    if !opts.pages.is_empty() {
        let keep: BTreeSet<u32> = opts.pages.iter().map(|p| p + 1).collect();
        let remove: Vec<u32> = doc.get_pages().keys().copied().filter(|k| !keep.contains(k)).collect();
        if remove.len() < doc.get_pages().len() && !remove.is_empty() {
            doc.delete_pages(&remove);
        }
    }

    // 3. Optional Current View / Selection Window crop (applied to first selected page or all)
    if let Some(vr) = opts.crop_view_rect {
        for &pid in doc.get_pages().values() {
            let pbox = page_box(&doc, pid);
            let rot = page_rotation(&doc, pid);
            let a = crate::annotate::to_pdf(&crate::model::Pt { x: vr[0], y: vr[1] }, rot, pbox);
            let b = crate::annotate::to_pdf(&crate::model::Pt { x: vr[2], y: vr[3] }, rot, pbox);
            let crop = vec![
                Object::Real(a.0.min(b.0) as f32),
                Object::Real(a.1.min(b.1) as f32),
                Object::Real(a.0.max(b.0) as f32),
                Object::Real(a.1.max(b.1) as f32),
            ];
            with_dict(&mut doc, pid, |d| {
                d.set("CropBox", crop.clone());
                d.set("MediaBox", crop);
            });
        }
    }

    // 4. Scaling or Poster / Tiled splitting
    let scale = opts.scale_factor.unwrap_or(1.0).clamp(0.05, 10.0);
    match opts.scale_mode.as_str() {
        "fit" => {
            if let Some([pw, ph]) = opts.paper_size {
                crate::optimize::resize_doc_pages(&mut doc, &[], pw, ph, true)?;
            }
        }
        "custom" => {
            if (scale - 1.0).abs() > 1e-4 {
                for &pid in doc.get_pages().values() {
                    let pb = page_box(&doc, pid);
                    let nw = (pb.w() * scale).max(18.0);
                    let nh = (pb.h() * scale).max(18.0);
                    let existing = doc.get_page_content(pid).unwrap_or_default();
                    let tx = -pb.x0 * scale;
                    let ty = -pb.y0 * scale;
                    let mut wrapped = format!("q\n{scale:.6} 0 0 {scale:.6} {tx:.3} {ty:.3} cm\n").into_bytes();
                    wrapped.extend_from_slice(&existing);
                    wrapped.extend_from_slice(b"\nQ\n");
                    let sid = doc.add_object(Object::Stream(content_stream(wrapped)));
                    with_dict(&mut doc, pid, |d| {
                        d.set("Contents", Object::Reference(sid));
                        let mb = vec![0.into(), 0.into(), Object::Real(nw as f32), Object::Real(nh as f32)];
                        d.set("MediaBox", mb.clone());
                        d.set("CropBox", mb);
                    });
                }
            }
        }
        "poster" => {
            let [tile_w, tile_h] = opts.paper_size.unwrap_or([612.0, 792.0]);
            let overlap = opts.tile_overlap.unwrap_or(18.0).clamp(0.0, tile_w.min(tile_h) * 0.4);
            let step_x = (tile_w - overlap).max(36.0);
            let step_y = (tile_h - overlap).max(36.0);
            let src_pages: Vec<ObjectId> = doc.get_pages().values().copied().collect();
            let fonts = FontSet::add(&mut doc, "Helvetica");
            let f_reg = fonts.helvetica(false, false);
            let mut tiled_pages: Vec<ObjectId> = Vec::new();

            for src_pid in src_pages {
                let pb = page_box(&doc, src_pid);
                let rot = page_rotation(&doc, src_pid).rem_euclid(360);
                // Display dimensions after honoring page /Rotate
                let (disp_w, disp_h) = if rot == 90 || rot == 270 {
                    (pb.h(), pb.w())
                } else {
                    (pb.w(), pb.h())
                };
                let full_w = disp_w * scale;
                let full_h = disp_h * scale;
                let cols = ((full_w - overlap).max(1.0) / step_x).ceil().max(1.0) as usize;
                let rows = ((full_h - overlap).max(1.0) / step_y).ceil().max(1.0) as usize;
                let raw_content = doc.get_page_content(src_pid).unwrap_or_default();
                let src_res = inherited_attr(&doc, src_pid, b"Resources");
                let parent_id = doc
                    .get_dictionary(src_pid)
                    .ok()
                    .and_then(|d| d.get(b"Parent").ok())
                    .and_then(|o| o.as_reference().ok())
                    .ok_or("missing page /Parent")?;

                // Wrap original page content in a Form XObject normalized to upright (0,0)-(disp_w,disp_h)
                // so rotated architectural/engineering sheets tile cleanly upright!
                let (ma, mb, mc, md, me, mf) = match rot {
                    90 => (0.0, -1.0, 1.0, 0.0, -pb.y0, pb.x1),
                    180 => (-1.0, 0.0, 0.0, -1.0, pb.x1, pb.y1),
                    270 => (0.0, 1.0, -1.0, 0.0, pb.y1, -pb.x0),
                    _ => (1.0, 0.0, 0.0, 1.0, -pb.x0, -pb.y0),
                };
                let mut form_dict = dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Form",
                    "BBox" => vec![
                        Object::Real(pb.x0 as f32),
                        Object::Real(pb.y0 as f32),
                        Object::Real(pb.x1 as f32),
                        Object::Real(pb.y1 as f32),
                    ],
                    "Matrix" => vec![
                        Object::Real(ma as f32),
                        Object::Real(mb as f32),
                        Object::Real(mc as f32),
                        Object::Real(md as f32),
                        Object::Real(me as f32),
                        Object::Real(mf as f32),
                    ],
                };
                if let Some(res) = src_res {
                    form_dict.set("Resources", res);
                }
                let form_id = doc.add_object(Object::Stream(Stream::new(form_dict, raw_content)));

                for r in 0..rows {
                    for c in 0..cols {
                        // Top-to-bottom row order for intuitive assembly
                        let off_x = -(c as f64) * step_x;
                        let top_from_bottom = full_h - (r as f64) * step_y - tile_h;
                        let off_y = -top_from_bottom;
                        let mut p = Painter::new();
                        p.save_state();
                        p.op(&format!("{scale:.6} 0 0 {scale:.6} {off_x:.3} {off_y:.3} cm /FxTile Do"));
                        p.restore_state();
                        if opts.tile_marks {
                            p.stroke_color("#64748b");
                            p.line_width(0.4);
                            let m = 10.0;
                            // Corner cut marks
                            for (cx, cy, dx, dy) in [
                                (m, m, 8.0, 8.0),
                                (tile_w - m, m, -8.0, 8.0),
                                (m, tile_h - m, 8.0, -8.0),
                                (tile_w - m, tile_h - m, -8.0, -8.0),
                            ] {
                                p.moveto(cx, cy);
                                p.lineto(cx + dx, cy);
                                p.moveto(cx, cy);
                                p.lineto(cx, cy + dy);
                                p.stroke();
                            }
                            p.text(
                                &f_reg,
                                7.0,
                                m + 12.0,
                                m,
                                &format!("Tile R{} C{} ({}x{} grid, {:.0}%)", r + 1, c + 1, rows, cols, scale * 100.0),
                                "#475569",
                            );
                        }
                        let cid = doc.add_object(Object::Stream(content_stream(p.finish())));
                        let tile_page = dictionary! {
                            "Type" => "Page",
                            "Parent" => Object::Reference(parent_id),
                            "MediaBox" => vec![0.into(), 0.into(), Object::Real(tile_w as f32), Object::Real(tile_h as f32)],
                            "Resources" => Object::Dictionary(dictionary! {
                                "XObject" => Object::Dictionary(dictionary! { "FxTile" => Object::Reference(form_id) }),
                                "Font" => Object::Dictionary(fonts.resource_dict()),
                            }),
                            "Contents" => Object::Reference(cid),
                        };
                        tiled_pages.push(doc.add_object(Object::Dictionary(tile_page)));
                    }
                }
            }
            set_page_order(&mut doc, &tiled_pages)?;
        }
        _ => {} // "actual" (100%): keep original page sizes intact
    }

    prune_unreachable(&mut doc);
    doc_to_bytes(&mut doc)
}

#[tauri::command]
pub async fn prepare_print_pdf(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    options: PrintJobOptions,
    output_path: Option<String>,
) -> Result<Response, String> {
    run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let out = build_print_pdf_bytes(&data, &options)?;
        if let Some(p) = output_path {
            std::fs::write(&p, &out).map_err(|e| format!("write {p}: {e}"))?;
        }
        Ok(Response::new(out))
    })
    .await
}

pub fn print_pdf_file_sync(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    options: PrintJobOptions,
    printer_name: Option<String>,
    copies: Option<u32>,
) -> Result<String, String> {
    let data = load_input(&bytes, &input_path)?;
    let pdf = build_print_pdf_bytes(&data, &options)?;
    let tmp = std::env::temp_dir().join(format!("foenix-print-{}.pdf", chrono_now_ms()));
    std::fs::write(&tmp, &pdf).map_err(|e| format!("write temp print pdf: {e}"))?;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let mut cmd = std::process::Command::new("lp");
        if let Some(p) = printer_name.filter(|s| !s.trim().is_empty()) {
            cmd.args(["-d", &p]);
        }
        let n = copies.unwrap_or(1).max(1);
        cmd.args(["-n", &n.to_string()]);
        if options.scale_mode == "fit" {
            cmd.args(["-o", "fit-to-page"]);
        } else {
            cmd.args(["-o", "scaling=100"]);
        }
        cmd.arg(&tmp);
        let out = cmd.output().map_err(|e| format!("could not launch lp: {e}"))?;
        if !out.status.success() {
            return Err(format!("lp failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(format!("Sent to printer: {}", String::from_utf8_lossy(&out.stdout).trim()))
    }
    #[cfg(target_os = "windows")]
    {
        let n_copies = copies.unwrap_or(1).max(1);
        if let Ok(msg) = windows_print_pdf_gdi(&pdf, printer_name.as_deref(), n_copies, options.scale_mode == "fit") {
            let _ = std::fs::remove_file(&tmp);
            return Ok(msg);
        }
        // Fallback: hand the temp PDF to the Windows print shell verb via ShellExecuteW
        use windows::core::PCWSTR;
        use windows::Win32::UI::Shell::ShellExecuteW;
        let to_wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
        let verb = to_wide("print");
        let file_w = to_wide(tmp.to_str().unwrap_or(""));
        let res = unsafe {
            ShellExecuteW(
                None,
                PCWSTR(verb.as_ptr()),
                PCWSTR(file_w.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                windows::Win32::UI::WindowsAndMessaging::SHOW_WINDOW_CMD(0),
            )
        };
        if (res.0 as isize) <= 32 {
            return Err("Windows print spooler failed to launch".into());
        }
        Ok(format!("Sent {} to Windows print spooler", tmp.display()))
    }
}

#[cfg(target_os = "windows")]
fn windows_print_pdf_gdi(
    pdf_bytes: &[u8],
    printer_name: Option<&str>,
    copies: u32,
    fit_to_page: bool,
) -> Result<String, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Graphics::Gdi::{
        CreateDCW, DeleteDC, GetDeviceCaps, StretchDIBits, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HORZRES, LOGPIXELSX, LOGPIXELSY, SRCCOPY, VERTRES,
    };
    use windows::Win32::Graphics::Printing::GetDefaultPrinterW;
    use windows::Win32::Storage::Xps::{EndDoc, EndPage, StartDocW, StartPage, DOCINFOW};

    if !crate::render::is_available() {
        return Err("PDFium unavailable for GDI print".into());
    }
    let target_printer = match printer_name.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(p) => p.to_string(),
        None => {
            let mut len = 0u32;
            unsafe {
                let _ = GetDefaultPrinterW(None, &mut len);
            }
            if len == 0 {
                return Err("no default Windows printer".into());
            }
            let mut buf = vec![0u16; len as usize];
            let ok = unsafe { GetDefaultPrinterW(Some(windows::core::PWSTR(buf.as_mut_ptr())), &mut len).as_bool() };
            if !ok {
                return Err("GetDefaultPrinterW failed".into());
            }
            let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            String::from_utf16_lossy(&buf[..end])
        }
    };

    let to_wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let driver_w = to_wide("WINSPOOL");
    let device_w = to_wide(&target_printer);
    let hdc = unsafe { CreateDCW(PCWSTR(driver_w.as_ptr()), PCWSTR(device_w.as_ptr()), PCWSTR::null(), None) };
    if hdc.is_invalid() {
        return Err(format!("CreateDCW failed for printer '{target_printer}'"));
    }

    let doc_name_w = to_wide("foenixPDF Print Job");
    let doc_info = DOCINFOW {
        cbSize: std::mem::size_of::<DOCINFOW>() as i32,
        lpszDocName: PCWSTR(doc_name_w.as_ptr()),
        lpszOutput: PCWSTR::null(),
        lpszDatatype: PCWSTR::null(),
        fwType: 0,
    };
    if unsafe { StartDocW(hdc, &doc_info) } <= 0 {
        unsafe {
            let _ = DeleteDC(hdc);
        }
        return Err("StartDocW failed".into());
    }

    let key = format!("win_print_{}_{}", std::process::id(), chrono_now_ms());
    let num_pages = match crate::render::open_blocking(key.clone(), pdf_bytes.to_vec()) {
        Ok(n) => n,
        Err(e) => {
            unsafe {
                let _ = EndDoc(hdc);
                let _ = DeleteDC(hdc);
            }
            return Err(e);
        }
    };

    let page_w_px = unsafe { GetDeviceCaps(Some(hdc), HORZRES) }.max(1);
    let page_h_px = unsafe { GetDeviceCaps(Some(hdc), VERTRES) }.max(1);
    let dpi_x = unsafe { GetDeviceCaps(Some(hdc), LOGPIXELSX) }.max(72) as f32;
    let dpi_y = unsafe { GetDeviceCaps(Some(hdc), LOGPIXELSY) }.max(72) as f32;
    let render_dpi = dpi_x.min(dpi_y).clamp(150.0, 300.0);

    let mut print_err: Option<String> = None;
    'copies: for _ in 0..copies {
        for p in 0..num_pages as i32 {
            let (pw, ph) = match crate::render::page_display_size_blocking(&key, p) {
                Ok(sz) => sz,
                Err(e) => {
                    print_err = Some(e);
                    break 'copies;
                }
            };
            let mut scale = render_dpi / 72.0;
            let max_dim = 6000.0f32;
            if pw * scale > max_dim || ph * scale > max_dim {
                scale = (max_dim / pw.max(ph).max(1.0)).max(0.5);
            }
            let rw = ((pw * scale).round() as u32).clamp(1, 6000);
            let rh = ((ph * scale).round() as u32).clamp(1, 6000);
            let mut rgba = match crate::render::tile_blocking(key.clone(), p, scale, 0.0, 0.0, rw, rh, false) {
                Ok(b) => b,
                Err(e) => {
                    print_err = Some(e);
                    break 'copies;
                }
            };
            // Convert RGBA -> BGRA for Windows 32-bpp DIB
            for px in rgba.chunks_exact_mut(4) {
                px.swap(0, 2);
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: rw as i32,
                    biHeight: -(rh as i32), // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: Default::default(),
            };
            let (dest_w, dest_h) = if fit_to_page {
                let s = (page_w_px as f32 / pw).min(page_h_px as f32 / ph);
                ((pw * s).round() as i32, (ph * s).round() as i32)
            } else {
                ((pw * dpi_x / 72.0).round() as i32, (ph * dpi_y / 72.0).round() as i32)
            };
            let dest_x = ((page_w_px - dest_w) / 2).max(0);
            let dest_y = ((page_h_px - dest_h) / 2).max(0);
            unsafe {
                if StartPage(hdc) > 0 {
                    let _ = StretchDIBits(
                        hdc,
                        dest_x,
                        dest_y,
                        dest_w.min(page_w_px),
                        dest_h.min(page_h_px),
                        0,
                        0,
                        rw as i32,
                        rh as i32,
                        Some(rgba.as_ptr() as *const std::ffi::c_void),
                        &bmi,
                        DIB_RGB_COLORS,
                        SRCCOPY,
                    );
                    let _ = EndPage(hdc);
                }
            }
        }
    }

    crate::render::close_blocking(key);
    unsafe {
        let _ = EndDoc(hdc);
        let _ = DeleteDC(hdc);
    }
    if let Some(e) = print_err {
        return Err(e);
    }
    Ok(format!("Printed {num_pages} page(s) ({copies} copy/copies) to {target_printer}"))
}

/// Send a print-ready PDF directly to the OS print spooler (`lp` on macOS/Linux)
/// or save and open via system print handler on Windows.
#[tauri::command]
pub async fn print_pdf_file(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    options: PrintJobOptions,
    printer_name: Option<String>,
    copies: Option<u32>,
) -> Result<String, String> {
    run_blocking(move || print_pdf_file_sync(input_path, bytes, options, printer_name, copies)).await
}

/// List available OS printers (for Print Dialog).
#[tauri::command]
pub async fn list_printers() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            if let Ok(out) = std::process::Command::new("lpstat").arg("-a").output() {
                if out.status.success() {
                    return String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .filter_map(|l| l.split_whitespace().next().map(|s| s.to_string()))
                        .collect();
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            use windows::core::PCWSTR;
            use windows::Win32::Graphics::Printing::{
                EnumPrintersW, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL, PRINTER_INFO_2W,
            };
            let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
            let mut needed = 0u32;
            let mut returned = 0u32;
            unsafe {
                let _ = EnumPrintersW(flags, PCWSTR::null(), 2, None, &mut needed, &mut returned);
            }
            if needed > 0 {
                let mut buf = vec![0u8; needed as usize];
                let ok = unsafe {
                    EnumPrintersW(flags, PCWSTR::null(), 2, Some(&mut buf), &mut needed, &mut returned).is_ok()
                };
                if ok && returned > 0 {
                    let infos = unsafe {
                        std::slice::from_raw_parts(buf.as_ptr() as *const PRINTER_INFO_2W, returned as usize)
                    };
                    let mut names = Vec::with_capacity(infos.len());
                    for info in infos {
                        if !info.pPrinterName.is_null() {
                            if let Ok(s) = unsafe { info.pPrinterName.to_string() } {
                                if !s.trim().is_empty() {
                                    names.push(s);
                                }
                            }
                        }
                    }
                    return names;
                }
            }
        }
        Vec::new()
    })
    .await
    .unwrap_or_default()
}

// ---------------- Multi-Page Layered Overlay PDF Builder ----------------

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayLayerPage {
    pub layer_name: String,
    pub png_data_url: String,
    pub width_pt: f64,
    pub height_pt: f64,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPageSpec {
    pub width_pt: f64,
    pub height_pt: f64,
    pub layers: Vec<OverlayLayerPage>,
}

/// Build a multi-page layered Overlay PDF where each discipline sheet lives on
/// its own PDF Optional Content Group (OCG) layer with Multiply blend mode.
#[tauri::command]
pub async fn create_overlay_pdf(pages: Vec<OverlayPageSpec>) -> Result<Response, String> {
    run_blocking(move || create_overlay_pdf_sync(pages)).await
}

fn create_overlay_pdf_sync(pages: Vec<OverlayPageSpec>) -> Result<Response, String> {
    if pages.is_empty() {
        return Err("no overlay pages provided".into());
    }
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let mut kids = Vec::new();

    // Collect distinct layer names -> OCG dictionaries
    let mut ocg_map: BTreeMap<String, ObjectId> = BTreeMap::new();
    for pg in &pages {
        for lay in &pg.layers {
            ocg_map.entry(lay.layer_name.clone()).or_insert_with(|| {
                doc.add_object(Object::Dictionary(dictionary! {
                    "Type" => "OCG",
                    "Name" => pdf_text(&lay.layer_name),
                }))
            });
        }
    }

    let gs_mult = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "ExtGState",
        "BM" => "Multiply",
    }));

    for pg in &pages {
        let mut p = Painter::new();
        let mut xobjs = Dictionary::new();
        let mut props = Dictionary::new();
        for (i, lay) in pg.layers.iter().enumerate() {
            if let Ok(Some((xid, _))) = add_image_xobject(&mut doc, &lay.png_data_url) {
                let im_name = format!("OvIm{}", i + 1);
                let oc_name = format!("OvOc{}", i + 1);
                xobjs.set(im_name.clone(), Object::Reference(xid));
                if let Some(&oc_id) = ocg_map.get(&lay.layer_name) {
                    props.set(oc_name.clone(), Object::Reference(oc_id));
                    p.op(&format!("/OC /{oc_name} BDC"));
                }
                p.save_state();
                if i > 0 {
                    p.gs("OvMult");
                }
                p.op(&format!("{} 0 0 {} 0 0 cm /{im_name} Do", Painter::num(lay.width_pt), Painter::num(lay.height_pt)));
                p.restore_state();
                if ocg_map.contains_key(&lay.layer_name) {
                    p.op("EMC");
                }
            }
        }
        let cid = doc.add_object(Object::Stream(content_stream(p.finish())));
        let res = dictionary! {
            "XObject" => Object::Dictionary(xobjs),
            "Properties" => Object::Dictionary(props),
            "ExtGState" => Object::Dictionary(dictionary! { "OvMult" => Object::Reference(gs_mult) }),
        };
        let pid = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(pg.width_pt as f32), Object::Real(pg.height_pt as f32)],
            "Resources" => Object::Dictionary(res),
            "Contents" => Object::Reference(cid),
        }));
        kids.push(Object::Reference(pid));
    }

    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Count" => kids.len() as i64,
            "Kids" => kids,
        }),
    );

    let ocg_refs: Vec<Object> = ocg_map.values().map(|&id| Object::Reference(id)).collect();
    let cat_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
        "OCProperties" => Object::Dictionary(dictionary! {
            "OCGs" => Object::Array(ocg_refs.clone()),
            "D" => Object::Dictionary(dictionary! {
                "Name" => pdf_text("Default"),
                "ON" => Object::Array(ocg_refs),
            }),
        }),
    }));
    doc.trailer.set("Root", Object::Reference(cat_id));
    Ok(Response::new(doc_to_bytes(&mut doc)?))
}

// ---------------- Smart Slip-Sheet (with SUPERSEDED stamp & unmatched pages) ----------------

/// End-to-end native Smart Slip-Sheet: inspects `repl_path` (labels or title-block
/// region via PDFium) and matches against the open base document completely inside
/// Rust with ZERO `pdf.js` boot and ZERO file bytes shipped to JS!
///
/// Returns `[hdr_len: u32 LE][JSON { matched, lines }][slip-sheeted PDF bytes]`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn slip_sheet_smart_auto(
    base_path: String,
    base_key: Option<String>,
    base_labels: Vec<String>,
    repl_path: String,
    match_mode: String,
    region: Option<crate::render_query::NativeRect>,
    stamp_superseded: bool,
    append_unmatched_revised: bool,
) -> Result<Response, String> {
    run_blocking(move || {
        let base_bytes = std::fs::read(&base_path).map_err(|e| format!("read base: {e}"))?;
        let repl_bytes = std::fs::read(&repl_path).map_err(|e| format!("read repl: {e}"))?;
        let base_doc_meta = load_pdf_mem(&base_bytes).map_err(|e| format!("parse base: {e}"))?;
        let repl_doc_meta = load_pdf_mem(&repl_bytes).map_err(|e| format!("parse repl: {e}"))?;
        let base_n = base_doc_meta.get_pages().len() as u32;
        let repl_n = repl_doc_meta.get_pages().len() as u32;
        drop(base_doc_meta);
        drop(repl_doc_meta);

        let mut page_map: HashMap<u32, u32> = HashMap::new();
        let mut lines: Vec<String> = Vec::new();

        match match_mode.as_str() {
            "index" => {
                for i in 0..base_n.min(repl_n) {
                    page_map.insert(i, i);
                    lines.push(format!("Page {} ← Revised Page {}", i + 1, i + 1));
                }
            }
            "label" => {
                // Extract revised PDF page labels via PDFium when available (instant & exact), else 1..N.
                let repl_labels: Vec<String> = if crate::render::is_available() {
                    let tk = format!("slip_repl_{}_{}", std::process::id(), repl_n);
                    let lbls = if crate::render::open_blocking(tk.clone(), repl_bytes.clone()).is_ok() {
                        let info = crate::render::doc_info_blocking(tk.clone()).ok();
                        crate::render::close_blocking(tk);
                        info.map(|i| i.page_labels).unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    if lbls.len() == repl_n as usize {
                        lbls
                    } else {
                        (0..repl_n).map(|i| (i + 1).to_string()).collect()
                    }
                } else {
                    (0..repl_n).map(|i| (i + 1).to_string()).collect()
                };
                let mut by_repl: HashMap<String, u32> = HashMap::new();
                for (idx, lbl) in repl_labels.iter().enumerate() {
                    let k = if lbl.trim().is_empty() {
                        (idx + 1).to_string()
                    } else {
                        lbl.trim().to_uppercase()
                    };
                    by_repl.entry(k).or_insert(idx as u32);
                }
                for i in 0..base_n {
                    let raw_lbl = base_labels.get(i as usize).map(|s| s.as_str()).unwrap_or("");
                    let k = if raw_lbl.trim().is_empty() {
                        (i + 1).to_string()
                    } else {
                        raw_lbl.trim().to_uppercase()
                    };
                    if let Some(&hit) = by_repl.get(&k) {
                        page_map.insert(i, hit);
                        lines.push(format!("Matched \"{k}\": Base p.{} ← Revised p.{}", i + 1, hit + 1));
                    } else {
                        lines.push(format!("Unmatched Base p.{} (\"{k}\") — kept as-is", i + 1));
                    }
                }
            }
            "region" => {
                let rect = region.ok_or_else(|| "missing title-block region for region match".to_string())?;
                if !crate::render::is_available() {
                    return Err("PDFium renderer unavailable for native region matching".into());
                }
                let repl_tk = format!("slip_repl_reg_{}_{}", std::process::id(), repl_n);
                crate::render::open_blocking(repl_tk.clone(), repl_bytes.clone())?;
                let repl_pages: Vec<u32> = (0..repl_n).collect();
                let repl_extract = crate::render::automark_regions_blocking(repl_tk.clone(), repl_pages, vec![rect]);
                crate::render::close_blocking(repl_tk);
                let repl_rows = repl_extract?;

                let mut repl_keys: HashMap<String, u32> = HashMap::new();
                for (rp, parts) in repl_rows {
                    if let Some(txt) = parts.first() {
                        let k = txt.trim().to_uppercase();
                        if !k.is_empty() {
                            repl_keys.entry(k).or_insert(rp);
                        }
                    }
                }

                let base_pages: Vec<u32> = (0..base_n).collect();
                let base_rows = if let Some(ref bk) = base_key {
                    match crate::render::automark_regions_blocking(bk.clone(), base_pages.clone(), vec![rect]) {
                        Ok(rows) => rows,
                        Err(_) => {
                            let btk = format!("slip_base_reg_{}_{}", std::process::id(), base_n);
                            crate::render::open_blocking(btk.clone(), base_bytes.clone())?;
                            let r = crate::render::automark_regions_blocking(btk.clone(), base_pages, vec![rect]);
                            crate::render::close_blocking(btk);
                            r?
                        }
                    }
                } else {
                    let btk = format!("slip_base_reg_{}_{}", std::process::id(), base_n);
                    crate::render::open_blocking(btk.clone(), base_bytes.clone())?;
                    let r = crate::render::automark_regions_blocking(btk.clone(), base_pages, vec![rect]);
                    crate::render::close_blocking(btk);
                    r?
                };

                for (bp, parts) in base_rows {
                    let k = parts.first().map(|s| s.trim().to_uppercase()).unwrap_or_default();
                    if !k.is_empty() {
                        if let Some(&hit) = repl_keys.get(&k) {
                            page_map.insert(bp, hit);
                            lines.push(format!("Matched Region \"{k}\": Base p.{} ← Revised p.{}", bp + 1, hit + 1));
                            continue;
                        }
                    }
                    let shown = if k.is_empty() { "?" } else { k.as_str() };
                    lines.push(format!("Unmatched Base p.{} (\"{shown}\") — kept", bp + 1));
                }
            }
            other => return Err(format!("unknown match mode: {other}")),
        }

        let matched = page_map.len();
        let pdf_bytes = slip_sheet_smart_bytes(
            &base_bytes,
            &repl_bytes,
            &page_map,
            stamp_superseded,
            append_unmatched_revised,
        )?;
        framed_binary_response(&serde_json::json!({ "matched": matched, "lines": lines }), &pdf_bytes)
    })
    .await
}

#[tauri::command]
pub async fn slip_sheet_smart(
    base_path: String,
    repl_path: String,
    page_map: HashMap<u32, u32>,
    stamp_superseded: bool,
    append_unmatched_revised: bool,
) -> Result<Response, String> {
    run_blocking(move || slip_sheet_smart_sync(base_path, repl_path, page_map, stamp_superseded, append_unmatched_revised)).await
}

pub(crate) fn slip_sheet_smart_sync(
    base_path: String,
    repl_path: String,
    page_map: HashMap<u32, u32>,
    stamp_superseded: bool,
    append_unmatched_revised: bool,
) -> Result<Response, String> {
    let base_bytes = std::fs::read(&base_path).map_err(|e| format!("read base: {e}"))?;
    let repl_bytes = std::fs::read(&repl_path).map_err(|e| format!("read repl: {e}"))?;
    let out = slip_sheet_smart_bytes(&base_bytes, &repl_bytes, &page_map, stamp_superseded, append_unmatched_revised)?;
    Ok(Response::new(out))
}

fn slip_sheet_smart_bytes(
    base_bytes: &[u8],
    repl_bytes: &[u8],
    page_map: &HashMap<u32, u32>,
    stamp_superseded: bool,
    append_unmatched_revised: bool,
) -> Result<Vec<u8>, String> {
    let mut base_doc = load_pdf_mem(base_bytes).map_err(|e| format!("parse base: {e}"))?;
    let repl_doc = load_pdf_mem(repl_bytes).map_err(|e| format!("parse repl: {e}"))?;

    let base_pages = base_doc.get_pages();
    let repl_pages_old = repl_doc.get_pages();
    let offset = base_doc.max_id + 10;
    let remap = |id: ObjectId| -> ObjectId { (id.0 + offset, id.1) };
    fn remap_obj(obj: &Object, f: &dyn Fn(ObjectId) -> ObjectId) -> Object {
        match obj {
            Object::Reference(id) => Object::Reference(f(*id)),
            Object::Array(a) => Object::Array(a.iter().map(|x| remap_obj(x, f)).collect()),
            Object::Dictionary(d) => {
                let mut nd = Dictionary::new();
                for (k, v) in d.iter() {
                    nd.set(k.clone(), remap_obj(v, f));
                }
                Object::Dictionary(nd)
            }
            Object::Stream(s) => {
                let mut nd = Dictionary::new();
                for (k, v) in s.dict.iter() {
                    nd.set(k.clone(), remap_obj(v, f));
                }
                Object::Stream(Stream::new(nd, s.content.clone()))
            }
            x => x.clone(),
        }
    }
    for (id, obj) in repl_doc.objects.iter() {
        base_doc.objects.insert(remap(*id), remap_obj(obj, &remap));
    }
    base_doc.max_id = base_doc.objects.keys().map(|k| k.0).max().unwrap_or(base_doc.max_id);

    let fonts = FontSet::add(&mut base_doc, "Helvetica");
    let f_bold = fonts.helvetica(true, false);
    let mut final_order: Vec<ObjectId> = Vec::new();
    let mut superseded_copies: Vec<ObjectId> = Vec::new();
    let used_repl: BTreeSet<u32> = page_map.values().copied().collect();

    for (&base_no1, &base_id) in &base_pages {
        let base_p0 = base_no1 - 1;
        if let Some(&repl_p0) = page_map.get(&base_p0) {
            if let Some(&repl_old_id) = repl_pages_old.get(&(repl_p0 + 1)) {
                let repl_id = remap(repl_old_id);
                // If stamp_superseded is requested, clone the old sheet stamped SUPERSEDED
                // and append it at the END so base page indices 0..N-1 stay unchanged and all markups stay on the right sheets!
                if stamp_superseded {
                    if let Ok(Object::Dictionary(mut old_d)) = base_doc.get_object(base_id).cloned() {
                        // Materialize any inherited MediaBox/Resources/Rotate on the clone
                        for key in [b"Resources".as_slice(), b"MediaBox".as_slice(), b"CropBox".as_slice(), b"Rotate".as_slice()] {
                            if !old_d.has(key) {
                                if let Some(v) = inherited_attr(&base_doc, base_id, key) {
                                    old_d.set(key.to_vec(), v);
                                }
                            }
                        }
                        let cid = base_doc.add_object(Object::Dictionary(old_d));
                        let pb = page_box(&base_doc, cid);
                        let rot = page_rotation(&base_doc, cid);
                        let (dw, dh) = if rot.rem_euclid(180) != 0 { (pb.h(), pb.w()) } else { (pb.w(), pb.h()) };
                        let view_cm = crate::annotate::view_frame_cm(rot, pb);
                        let mut p = Painter::new();
                        let diag_sz = (dw.min(dh) * 0.1).clamp(32.0, 96.0);
                        let cx = dw / 2.0;
                        let cy = -dh / 2.0;
                        let tw = f_bold.width("SUPERSEDED", diag_sz);
                        let ang = 35f64.to_radians();
                        let (s, c) = ang.sin_cos();
                        p.save_state();
                        p.op(&view_cm);
                        p.op(&format!("{c:.4} {s:.4} {:.4} {c:.4} {cx:.2} {cy:.2} cm", -s));
                        p.text(&f_bold, diag_sz, -tw / 2.0, -diag_sz * 0.3, "SUPERSEDED", "#dc2626");
                        p.restore_state();
                        let sid = base_doc.add_object(Object::Stream(content_stream(p.finish())));
                        append_contents(&mut base_doc, cid, sid);
                        merge_resources(&mut base_doc, cid, &fonts, Vec::new(), Vec::new());
                        superseded_copies.push(cid);
                    }
                }
                // Replace base page artwork with revised sheet (including inherited MediaBox/Resources/Rotate)
                // while keeping base Annots intact
                if let (Ok(Object::Dictionary(src)), Ok(Object::Dictionary(mut dst))) = (
                    base_doc.get_object(repl_id).cloned(),
                    base_doc.get_object(base_id).cloned(),
                ) {
                    if let Ok(v) = src.get(b"Contents") {
                        dst.set("Contents", v.clone());
                    } else {
                        dst.remove(b"Contents");
                    }
                    for key in [b"Resources".as_slice(), b"MediaBox".as_slice(), b"CropBox".as_slice(), b"Rotate".as_slice()] {
                        if let Ok(v) = src.get(key) {
                            dst.set(key.to_vec(), v.clone());
                        } else if let Some(inh) = inherited_attr(&repl_doc, repl_old_id, key) {
                            dst.set(key.to_vec(), remap_obj(&inh, &remap));
                        } else {
                            dst.remove(key);
                        }
                    }
                    base_doc.objects.insert(base_id, Object::Dictionary(dst));
                }
                final_order.push(base_id);
                continue;
            }
        }
        final_order.push(base_id);
    }

    if append_unmatched_revised {
        for (&repl_no1, &repl_old_id) in &repl_pages_old {
            let rp0 = repl_no1 - 1;
            if !used_repl.contains(&rp0) {
                let rid = remap(repl_old_id);
                // Materialize any inherited MediaBox/Resources/Rotate before reparenting into base_doc
                let mut patch: Vec<(Vec<u8>, Object)> = Vec::new();
                if let Ok(d) = base_doc.get_dictionary(rid) {
                    for key in [b"Resources".as_slice(), b"MediaBox".as_slice(), b"CropBox".as_slice(), b"Rotate".as_slice()] {
                        if !d.has(key) {
                            if let Some(inh) = inherited_attr(&repl_doc, repl_old_id, key) {
                                patch.push((key.to_vec(), remap_obj(&inh, &remap)));
                            }
                        }
                    }
                }
                if !patch.is_empty() {
                    with_dict(&mut base_doc, rid, |d| {
                        for (k, v) in patch {
                            d.set(k, v);
                        }
                    });
                }
                final_order.push(rid);
            }
        }
    }

    // Archive superseded old sheets at the end of the document
    final_order.extend(superseded_copies);

    set_page_order(&mut base_doc, &final_order)?;
    prune_unreachable(&mut base_doc);
    doc_to_bytes(&mut base_doc)
}

// ---------------- Search in Folders (unopened PDFs on disk) ----------------

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSearchHit {
    pub path: String,
    pub file_name: String,
    pub page: u32,
    pub snippet: String,
}

fn collect_pdfs(dir: &std::path::Path, recursive: bool, out: &mut Vec<std::path::PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() && recursive {
            collect_pdfs(&p, true, out);
        } else if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("pdf")) {
            out.push(p);
        }
    }
}

/// Extract printable text runs from nested Form XObjects that `content_edit::list_items`
/// skips (CAD title blocks, BIM symbols, and stamped templates commonly live inside Forms).
fn collect_form_xobject_text(
    doc: &Document,
    res_obj: Option<&Object>,
    visited: &mut std::collections::HashSet<ObjectId>,
    depth: usize,
    out: &mut String,
) {
    if depth >= 8 {
        return;
    }
    let Some(res_obj) = res_obj else { return };
    let res_dict = match res_obj {
        Object::Dictionary(d) => Some(d),
        Object::Reference(id) => doc.get_dictionary(*id).ok(),
        _ => None,
    };
    let Some(res_dict) = res_dict else { return };
    let Ok(xo_obj) = res_dict.get(b"XObject") else { return };
    let xo_dict = match xo_obj {
        Object::Dictionary(d) => Some(d),
        Object::Reference(id) => doc.get_dictionary(*id).ok(),
        _ => None,
    };
    let Some(xo_dict) = xo_dict else { return };
    for (_, v) in xo_dict.iter() {
        let Ok(fid) = v.as_reference() else { continue };
        if !visited.insert(fid) {
            continue;
        }
        let Ok(Object::Stream(st)) = doc.get_object(fid) else { continue };
        let is_form = st
            .dict
            .get(b"Subtype")
            .ok()
            .and_then(|o| o.as_name().ok())
            == Some(b"Form".as_slice());
        if !is_form {
            continue;
        }
        if let Ok(raw) = st.decompressed_content() {
            if let Ok(content) = lopdf::content::Content::decode(&raw) {
                for op in &content.operations {
                    match op.operator.as_str() {
                        "Tj" | "'" => {
                            if let Some(Object::String(b, _)) = op.operands.first() {
                                let s = crate::import_annots::decode_pdf_string(b);
                                if !s.trim().is_empty() {
                                    out.push_str(&s);
                                }
                            }
                        }
                        "\"" => {
                            if let Some(Object::String(b, _)) = op.operands.get(2) {
                                let s = crate::import_annots::decode_pdf_string(b);
                                if !s.trim().is_empty() {
                                    out.push_str(&s);
                                }
                            }
                        }
                        "TJ" => {
                            if let Some(Object::Array(arr)) = op.operands.first() {
                                for item in arr {
                                    match item {
                                        Object::String(b, _) => {
                                            out.push_str(&crate::import_annots::decode_pdf_string(b));
                                        }
                                        Object::Integer(n) if *n < -180 => out.push(' '),
                                        Object::Real(n) if *n < -180.0 => out.push(' '),
                                        _ => {}
                                    }
                                }
                            }
                        }
                        "Td" | "TD" | "T*" | "Tm" | "ET" => {
                            if !out.ends_with(' ') && !out.is_empty() {
                                out.push(' ');
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        let child_res = st.dict.get(b"Resources").ok();
        collect_form_xobject_text(doc, child_res, visited, depth + 1, out);
    }
}

/// Build searchable page text: joins adjacent single-glyph CAD runs on the same
/// baseline without spurious spaces, AND walks nested Form XObjects.
fn page_searchable_text(doc: &Document, page_id: ObjectId) -> String {
    let items = crate::content_edit::list_items(doc, page_id, None, true, false).unwrap_or_default();
    let mut joined = String::new();
    let mut prev_end: Option<[f64; 2]> = None;
    let mut prev_em = 10.0f64;
    for it in &items {
        if let crate::content_edit::ItemOut::Text { text, origin, end, em, .. } = it {
            let em_len = em[0].hypot(em[1]).max(2.0);
            if !joined.is_empty() {
                let contiguous = prev_end.is_some_and(|pe| {
                    let dx = origin[0] - pe[0];
                    let dy = origin[1] - pe[1];
                    dx.hypot(dy) <= prev_em.max(em_len) * 0.28
                });
                if !contiguous && !joined.ends_with(' ') && !text.starts_with(' ') {
                    joined.push(' ');
                }
            }
            joined.push_str(text);
            prev_end = Some(*end);
            prev_em = em_len;
        }
    }
    if let Ok(pd) = doc.get_dictionary(page_id) {
        let mut visited = std::collections::HashSet::new();
        let mut form_txt = String::new();
        collect_form_xobject_text(doc, pd.get(b"Resources").ok(), &mut visited, 0, &mut form_txt);
        let trimmed = form_txt.trim();
        if !trimmed.is_empty() {
            if !joined.is_empty() {
                joined.push(' ');
            }
            joined.push_str(trimmed);
        }
    }
    joined
}

fn search_one_pdf(
    path: &std::path::Path,
    needle: &str,
    compiled_re: Option<&regex::Regex>,
    cs: bool,
    ww: bool,
    shared_hits: &AtomicUsize,
) -> Vec<FolderSearchHit> {
    const MAX_HITS: usize = 500;
    if shared_hits.load(Ordering::Relaxed) >= MAX_HITS {
        return Vec::new();
    }
    let Ok(bytes) = std::fs::read(path) else { return Vec::new() };
    let Ok(doc) = load_pdf_mem(&bytes) else { return Vec::new() };
    let fname = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let path_str = path.to_string_lossy().into_owned();
    let mut hits = Vec::new();
    for (&page_no1, &page_id) in &doc.get_pages() {
        if shared_hits.load(Ordering::Relaxed) >= MAX_HITS {
            break;
        }
        let joined = page_searchable_text(&doc, page_id);
        if joined.is_empty() {
            continue;
        }
        if let Some(re) = compiled_re {
            for m in re.find_iter(&joined) {
                if m.start() >= m.end() {
                    continue;
                }
                let mut s_start = m.start().saturating_sub(45).min(joined.len());
                while s_start > 0 && !joined.is_char_boundary(s_start) {
                    s_start -= 1;
                }
                let mut s_end = (m.end() + 45).min(joined.len());
                while s_end < joined.len() && !joined.is_char_boundary(s_end) {
                    s_end += 1;
                }
                hits.push(FolderSearchHit {
                    path: path_str.clone(),
                    file_name: fname.clone(),
                    page: page_no1 - 1,
                    snippet: joined[s_start..s_end].trim().to_string(),
                });
                if shared_hits.fetch_add(1, Ordering::Relaxed) + 1 >= MAX_HITS {
                    return hits;
                }
            }
            continue;
        }

        let hay = if cs { joined.clone() } else { joined.to_lowercase() };
        let mut from = 0;
        while let Some(rel) = hay[from..].find(needle) {
            let pos = from + rel;
            let end = pos + needle.len();
            let word_ok = if !ww {
                true
            } else {
                let prev_ok = hay[..pos].chars().next_back().map_or(true, |c| !c.is_alphanumeric() && c != '_');
                let next_ok = hay[end..].chars().next().map_or(true, |c| !c.is_alphanumeric() && c != '_');
                prev_ok && next_ok
            };
            if word_ok {
                let src_for_snip = if hay.len() == joined.len() && joined.is_char_boundary(pos) && joined.is_char_boundary(end) {
                    &joined
                } else {
                    &hay
                };
                let mut s_start = pos.saturating_sub(45).min(src_for_snip.len());
                while s_start > 0 && !src_for_snip.is_char_boundary(s_start) {
                    s_start -= 1;
                }
                let mut s_end = (end + 45).min(src_for_snip.len());
                while s_end < src_for_snip.len() && !src_for_snip.is_char_boundary(s_end) {
                    s_end += 1;
                }
                hits.push(FolderSearchHit {
                    path: path_str.clone(),
                    file_name: fname.clone(),
                    page: page_no1 - 1,
                    snippet: src_for_snip[s_start..s_end].trim().to_string(),
                });
                if shared_hits.fetch_add(1, Ordering::Relaxed) + 1 >= MAX_HITS {
                    return hits;
                }
            }
            from = end.max(pos + 1);
            while from < hay.len() && !hay.is_char_boundary(from) {
                from += 1;
            }
            if from >= hay.len() {
                break;
            }
        }
    }
    hits
}

/// Multi-core folder search over unopened PDFs on disk, returning deterministic
/// sorted-path + page order while fanning work across up to 6 CPU threads.
pub fn search_folder_sync(
    folder: String,
    query: String,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    recursive: Option<bool>,
) -> Result<Vec<FolderSearchHit>, String> {
    search_folder_sync_ex(folder, query, case_sensitive, whole_word, None, recursive)
}

pub fn search_folder_sync_ex(
    folder: String,
    query: String,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex_mode: Option<bool>,
    recursive: Option<bool>,
) -> Result<Vec<FolderSearchHit>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let cs = case_sensitive.unwrap_or(false);
    let ww = whole_word.unwrap_or(false);
    let use_re = regex_mode.unwrap_or(false);
    let compiled_re = if use_re {
        let pat = if ww { format!(r"\b(?:{q})\b") } else { q.to_string() };
        Some(
            regex::RegexBuilder::new(&pat)
                .case_insensitive(!cs)
                .build()
                .map_err(|e| format!("invalid regex: {e}"))?,
        )
    } else {
        None
    };
    let needle = if cs { q.to_string() } else { q.to_lowercase() };

    let mut pdfs = Vec::new();
    collect_pdfs(std::path::Path::new(&folder), recursive.unwrap_or(true), &mut pdfs);
    pdfs.sort();
    if pdfs.is_empty() {
        return Ok(Vec::new());
    }

    let shared_hits = AtomicUsize::new(0);
    if pdfs.len() == 1 {
        let mut hits = search_one_pdf(&pdfs[0], &needle, compiled_re.as_ref(), cs, ww, &shared_hits);
        hits.truncate(500);
        return Ok(hits);
    }

    let n_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 6))
        .unwrap_or(2)
        .min(pdfs.len());
    let next_idx = AtomicUsize::new(0);
    let re_ref = compiled_re.as_ref();
    let mut by_file: Vec<(usize, Vec<FolderSearchHit>)> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(n_threads);
        for _ in 0..n_threads {
            let pdfs_ref = &pdfs;
            let needle_ref = &needle;
            let idx_ref = &next_idx;
            let hits_ref = &shared_hits;
            handles.push(s.spawn(move || {
                let mut local = Vec::new();
                loop {
                    if hits_ref.load(Ordering::Relaxed) >= 500 {
                        break;
                    }
                    let i = idx_ref.fetch_add(1, Ordering::Relaxed);
                    if i >= pdfs_ref.len() {
                        break;
                    }
                    let file_hits = search_one_pdf(&pdfs_ref[i], needle_ref, re_ref, cs, ww, hits_ref);
                    if !file_hits.is_empty() {
                        local.push((i, file_hits));
                    }
                }
                local
            }));
        }
        let mut merged = Vec::new();
        for h in handles {
            if let Ok(part) = h.join() {
                merged.extend(part);
            }
        }
        merged
    });
    by_file.sort_by_key(|(idx, _)| *idx);
    let mut hits = Vec::new();
    for (_, file_hits) in by_file {
        for hit in file_hits {
            hits.push(hit);
            if hits.len() >= 500 {
                return Ok(hits);
            }
        }
    }
    Ok(hits)
}

#[tauri::command]
pub async fn search_folder(
    folder: String,
    query: String,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex_mode: Option<bool>,
    recursive: Option<bool>,
) -> Result<Vec<FolderSearchHit>, String> {
    run_blocking(move || search_folder_sync_ex(folder, query, case_sensitive, whole_word, regex_mode, recursive)).await
}
