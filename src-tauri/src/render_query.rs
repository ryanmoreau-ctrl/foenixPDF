//! Native PDFium document inspection, search, links, OCG layer switching, and
//! off-thread preview rendering.
//!
//! All functions taking `&dyn PdfiumLibraryBindings` MUST run on the dedicated
//! PDFium thread in `render.rs` (PDFium is single-threaded per process). Pure
//! `lopdf` helpers (`extract_ocgs`, `rewrite_ocg_visibility`,
//! `extract_page_rotations`) are thread-safe and never touch PDFium.

use crate::pdf::{doc_to_bytes, load_pdf_mem};
use crate::render::PdfFormEnv;
use lopdf::{Dictionary, Document, Object, ObjectId};
use pdfium_render::prelude::{
    PdfiumLibraryBindings, FPDF_ACTION, FPDF_BOOKMARK, FPDF_DEST, FPDF_DOCUMENT, FPDF_LINK,
    FPDF_PAGE, FS_MATRIX, FS_RECTF, FS_SIZEF,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::c_void;

const FPDF_ANNOT: i32 = 0x01;
const FPDF_REVERSE_BYTE_ORDER: i32 = 0x10;
const FPDF_BITMAP_BGRA: i32 = 4;
const PDFACTION_GOTO: u64 = 1;
const PDFACTION_URI: u64 = 3;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePageBox {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    pub rotate: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePageSize {
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBookmark {
    pub title: String,
    pub page: i32,
    pub children: Vec<NativeBookmark>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NativeDocMeta {
    pub title: String,
    pub author: String,
    pub subject: String,
    pub keywords: String,
    pub creator: String,
    pub producer: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeOcg {
    pub id: String,
    pub name: String,
    pub visible: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDocInfo {
    pub num_pages: u32,
    pub page_sizes: Vec<NativePageSize>,
    pub page_rotations: Vec<i32>,
    pub page_labels: Vec<String>,
    pub outline: Vec<NativeBookmark>,
    pub meta: NativeDocMeta,
    pub ocgs: Vec<NativeOcg>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLinkBox {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dest_page: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTextBox {
    #[serde(rename = "str")]
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(rename = "charX")]
    pub char_x: Vec<f64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBatchLinkTarget {
    pub term: String,
    pub page: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBatchLinkMatch {
    pub source_page: i32,
    pub target_page: i32,
    pub term: String,
    pub rect: NativeRect,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSearchHit {
    pub page: i32,
    pub snippet: String,
    pub rect: NativeRect,
}

// ------------------------------------------------------------------ UTF-16 & PDF string decoding

fn decode_utf16le(bytes: &[u8]) -> String {
    let mut u16s: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    while u16s.last() == Some(&0) {
        u16s.pop();
    }
    String::from_utf16_lossy(&u16s)
}

fn decode_pdf_string(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s).trim_end_matches('\0').to_string();
    }
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        return decode_utf16le(&bytes[2..]);
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.trim_end_matches('\0').to_string();
    }
    bytes.iter().map(|&b| b as char).collect::<String>().trim_end_matches('\0').to_string()
}

fn meta_text(lib: &dyn PdfiumLibraryBindings, doc: FPDF_DOCUMENT, tag: &str) -> String {
    unsafe {
        let len = lib.FPDF_GetMetaText(doc, tag, std::ptr::null_mut(), 0) as usize;
        if len <= 2 {
            return String::new();
        }
        let mut buf = vec![0u8; len];
        lib.FPDF_GetMetaText(doc, tag, buf.as_mut_ptr() as *mut c_void, len as _);
        decode_utf16le(&buf)
    }
}

fn page_label(lib: &dyn PdfiumLibraryBindings, doc: FPDF_DOCUMENT, index: i32) -> String {
    unsafe {
        let len = lib.FPDF_GetPageLabel(doc, index, std::ptr::null_mut(), 0) as usize;
        if len <= 2 {
            return format!("{}", index + 1);
        }
        let mut buf = vec![0u8; len];
        lib.FPDF_GetPageLabel(doc, index, buf.as_mut_ptr() as *mut c_void, len as _);
        let s = decode_utf16le(&buf);
        if s.is_empty() {
            format!("{}", index + 1)
        } else {
            s
        }
    }
}

// ------------------------------------------------------------------ coordinate conversion

#[derive(Clone, Copy)]
struct UserBox {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

impl UserBox {
    fn w(self) -> f64 {
        (self.x1 - self.x0).abs().max(1.0)
    }
    fn h(self) -> f64 {
        (self.y1 - self.y0).abs().max(1.0)
    }
}

/// Page CropBox (or MediaBox fallback) in PDF user space, plus `/Rotate` in degrees.
fn page_box_and_rot(lib: &dyn PdfiumLibraryBindings, doc: FPDF_DOCUMENT, page: FPDF_PAGE, index: i32) -> (UserBox, i32) {
    let rot = unsafe { (lib.FPDFPage_GetRotation(page).rem_euclid(4)) * 90 };
    let (mut l, mut b, mut r, mut t) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    let ok = unsafe {
        lib.FPDFPage_GetCropBox(page, &mut l, &mut b, &mut r, &mut t) != 0
            || lib.FPDFPage_GetMediaBox(page, &mut l, &mut b, &mut r, &mut t) != 0
    };
    if ok && (r - l).abs() > 0.1 && (t - b).abs() > 0.1 {
        let x0 = (l.min(r)) as f64;
        let x1 = (l.max(r)) as f64;
        let y0 = (b.min(t)) as f64;
        let y1 = (b.max(t)) as f64;
        return (UserBox { x0, y0, x1, y1 }, rot);
    }
    let mut sz = FS_SIZEF { width: 612.0, height: 792.0 };
    unsafe {
        let _ = lib.FPDF_GetPageSizeByIndexF(doc, index, &mut sz);
    }
    let (w, h) = if rot == 90 || rot == 270 {
        (sz.height as f64, sz.width as f64)
    } else {
        (sz.width as f64, sz.height as f64)
    };
    (UserBox { x0: 0.0, y0: 0.0, x1: w, y1: h }, rot)
}

/// Extract a page's PDF user-space CropBox (or MediaBox fallback) and `/Rotate`
/// in degrees, matching `annotate::to_pdf` / `pdf_pt_to_view`.
pub fn extract_page_box(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    index: i32,
) -> NativePageBox {
    let (bx, rotate) = page_box_and_rot(lib, doc, page, index);
    NativePageBox { x0: bx.x0, y0: bx.y0, x1: bx.x1, y1: bx.y1, rotate }
}

/// Exact inverse of `annotate::to_pdf`: PDF user space (y-up) → displayed view space (top-left, y-down).
#[inline]
fn pdf_pt_to_view(px: f64, py: f64, rot: i32, b: UserBox) -> (f64, f64) {
    let (w, h) = (b.w(), b.h());
    let ux = px - b.x0;
    let uy = b.y1 - py;
    match rot.rem_euclid(360) {
        90 => (h - uy, ux),
        180 => (w - ux, h - uy),
        270 => (uy, w - ux),
        _ => (ux, uy),
    }
}

#[inline]
fn pdf_rect_to_view(l: f64, b_y: f64, r: f64, t_y: f64, rot: i32, bx: UserBox) -> NativeRect {
    let (x0, y0) = pdf_pt_to_view(l, b_y, rot, bx);
    let (x1, y1) = pdf_pt_to_view(r, t_y, rot, bx);
    let min_x = x0.min(x1);
    let min_y = y0.min(y1);
    NativeRect {
        x: min_x,
        y: min_y,
        w: (x0 - x1).abs(),
        h: (y0 - y1).abs(),
    }
}

// ------------------------------------------------------------------ Document metadata, outline & OCGs

fn deref<'a>(doc: &'a Document, obj: &'a Object) -> &'a Object {
    match obj {
        Object::Reference(id) => doc.objects.get(id).unwrap_or(obj),
        _ => obj,
    }
}

fn inherited_rotate(doc: &Document, page_id: ObjectId) -> i32 {
    let mut cur = Some(page_id);
    for _ in 0..32 {
        let Some(id) = cur else { break };
        let Ok(d) = doc.get_dictionary(id) else { break };
        if let Ok(r) = d.get(b"Rotate").and_then(|o| deref(doc, o).as_i64()) {
            return (r.rem_euclid(360)) as i32;
        }
        cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    0
}

/// Extract per-page `/Rotate` degrees and `/OCProperties` OCG list from an
/// already-parsed `lopdf::Document` without re-parsing the file.
pub fn extract_rotations_and_ocgs_from_doc(doc: &Document) -> (Option<Vec<i32>>, Vec<NativeOcg>) {
    if doc.is_encrypted() {
        return (None, Vec::new());
    }
    let pages = doc.get_pages();
    let rots = if !pages.is_empty() {
        let max_p = pages.keys().copied().max().unwrap_or(0) as usize;
        if max_p == pages.len() {
            let mut out = vec![0i32; max_p];
            for (pnum, pid) in pages {
                if pnum >= 1 && (pnum as usize) <= max_p {
                    out[pnum as usize - 1] = inherited_rotate(doc, pid);
                }
            }
            Some(out)
        } else {
            None
        }
    } else {
        None
    };
    let ocgs = extract_ocgs_from_doc(doc);
    (rots, ocgs)
}

/// Read per-page `/Rotate` degrees and `/OCProperties` OCG list without parsing
/// any page content streams. Returns `(rotations, ocgs)` when the PDF parses cleanly.
fn lopdf_rotations_and_ocgs(bytes: &[u8], expected_pages: usize) -> (Option<Vec<i32>>, Vec<NativeOcg>) {
    let Ok(doc) = load_pdf_mem(bytes) else {
        return (None, Vec::new());
    };
    let (rots, ocgs) = extract_rotations_and_ocgs_from_doc(&doc);
    let rots = rots.filter(|r| r.len() == expected_pages);
    (rots, ocgs)
}

fn ocg_id_str(id: ObjectId) -> String {
    format!("{}R", id.0)
}

/// Extract Optional Content Groups (`/OCProperties /OCGs` + default `/D` state)
/// in the exact `{ id: "<num>R", name, visible }` format pdf.js produces.
pub fn extract_ocgs_from_doc(doc: &Document) -> Vec<NativeOcg> {
    let Ok(cat_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) else {
        return Vec::new();
    };
    let Ok(cat) = doc.get_dictionary(cat_id) else { return Vec::new() };
    let Ok(ocp_obj) = cat.get(b"OCProperties") else { return Vec::new() };
    let Ok(ocp) = deref(doc, ocp_obj).as_dict() else { return Vec::new() };
    let Ok(ocgs_arr) = ocp.get(b"OCGs").and_then(|o| deref(doc, o).as_array()) else {
        return Vec::new();
    };

    let mut base_off = false;
    let mut on_set: HashSet<ObjectId> = HashSet::new();
    let mut off_set: HashSet<ObjectId> = HashSet::new();
    if let Ok(d_dict) = ocp.get(b"D").and_then(|o| deref(doc, o).as_dict()) {
        if let Ok(bs) = d_dict.get(b"BaseState").and_then(|o| deref(doc, o).as_name()) {
            base_off = bs == b"OFF";
        }
        if let Ok(arr) = d_dict.get(b"ON").and_then(|o| deref(doc, o).as_array()) {
            for item in arr {
                if let Ok(r) = item.as_reference() {
                    on_set.insert(r);
                }
            }
        }
        if let Ok(arr) = d_dict.get(b"OFF").and_then(|o| deref(doc, o).as_array()) {
            for item in arr {
                if let Ok(r) = item.as_reference() {
                    off_set.insert(r);
                }
            }
        }
    }

    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut out = Vec::new();
    for item in ocgs_arr {
        let Ok(oid) = item.as_reference() else { continue };
        if !seen.insert(oid) {
            continue;
        }
        let Ok(d) = doc.get_dictionary(oid) else { continue };
        let name = d
            .get(b"Name")
            .ok()
            .and_then(|o| deref(doc, o).as_str().ok())
            .map(decode_pdf_string)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ocg_id_str(oid));
        let visible = if base_off {
            on_set.contains(&oid)
        } else {
            !off_set.contains(&oid)
        };
        out.push(NativeOcg {
            id: ocg_id_str(oid),
            name,
            visible,
        });
    }
    out
}

/// Produce a display-only copy of `orig_bytes` with `/OCProperties /D` updated
/// so every OCG whose id (`"<num>R"`) is in `hidden_ids` is placed in `/OFF`
/// and all other OCGs are placed in `/ON`.
pub fn rewrite_ocg_visibility(orig_bytes: &[u8], hidden_ids: &[String]) -> Result<Vec<u8>, String> {
    let mut doc = load_pdf_mem(orig_bytes).map_err(|e| format!("parse pdf for OCG: {e}"))?;
    if doc.is_encrypted() {
        return Err("cannot rewrite OCG visibility on encrypted PDF".into());
    }
    let hidden: HashSet<&str> = hidden_ids.iter().map(|s| s.as_str()).collect();
    let cat_id = doc
        .trailer
        .get(b"Root")
        .and_then(|o| o.as_reference())
        .map_err(|_| "missing /Root")?;
    let ocp_ref_or_inline = {
        let cat = doc.get_dictionary(cat_id).map_err(|_| "missing catalog")?;
        cat.get(b"OCProperties").cloned().map_err(|_| "no /OCProperties")?
    };

    let (ocp_id_opt, mut ocp_dict) = match ocp_ref_or_inline {
        Object::Reference(id) => (Some(id), doc.get_dictionary(id).map_err(|_| "bad /OCProperties")?.clone()),
        Object::Dictionary(d) => (None, d),
        _ => return Err("invalid /OCProperties".into()),
    };

    let ocgs_arr = ocp_dict
        .get(b"OCGs")
        .and_then(|o| deref(&doc, o).as_array())
        .map_err(|_| "missing /OCGs")?
        .clone();

    let mut on_refs: Vec<Object> = Vec::new();
    let mut off_refs: Vec<Object> = Vec::new();
    for item in &ocgs_arr {
        if let Ok(oid) = item.as_reference() {
            if hidden.contains(ocg_id_str(oid).as_str()) {
                off_refs.push(Object::Reference(oid));
            } else {
                on_refs.push(Object::Reference(oid));
            }
        }
    }

    let d_entry = ocp_dict.get(b"D").cloned().ok();
    let (d_id_opt, mut d_dict) = match d_entry {
        Some(Object::Reference(id)) => (
            Some(id),
            doc.get_dictionary(id).cloned().unwrap_or_else(|_| Dictionary::new()),
        ),
        Some(Object::Dictionary(d)) => (None, d),
        _ => (None, Dictionary::new()),
    };
    d_dict.set("BaseState", Object::Name(b"ON".to_vec()));
    d_dict.set("ON", Object::Array(on_refs));
    d_dict.set("OFF", Object::Array(off_refs));
    // Clear /AS usage application events that could override /OFF during view rendering.
    d_dict.remove(b"AS");

    if let Some(did) = d_id_opt {
        doc.objects.insert(did, Object::Dictionary(d_dict));
    } else {
        ocp_dict.set("D", Object::Dictionary(d_dict));
    }

    if let Some(oid) = ocp_id_opt {
        doc.objects.insert(oid, Object::Dictionary(ocp_dict));
    } else if let Ok(cat) = doc.get_dictionary_mut(cat_id) {
        cat.set("OCProperties", Object::Dictionary(ocp_dict));
    }

    doc_to_bytes(&mut doc)
}

pub(crate) fn read_bookmarks(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    parent: FPDF_BOOKMARK,
    depth: usize,
    budget: &mut usize,
) -> Vec<NativeBookmark> {
    if depth > 32 || *budget == 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut cur = unsafe { lib.FPDFBookmark_GetFirstChild(doc, parent) };
    while !cur.is_null() && *budget > 0 {
        *budget -= 1;
        let title = unsafe {
            let len = lib.FPDFBookmark_GetTitle(cur, std::ptr::null_mut(), 0) as usize;
            if len <= 2 {
                String::new()
            } else {
                let mut buf = vec![0u8; len];
                lib.FPDFBookmark_GetTitle(cur, buf.as_mut_ptr() as *mut c_void, len as _);
                decode_utf16le(&buf)
            }
        };
        let page = unsafe {
            let mut dest: FPDF_DEST = lib.FPDFBookmark_GetDest(doc, cur);
            if dest.is_null() {
                let act: FPDF_ACTION = lib.FPDFBookmark_GetAction(cur);
                if !act.is_null() && lib.FPDFAction_GetType(act) as u64 == PDFACTION_GOTO {
                    dest = lib.FPDFAction_GetDest(doc, act);
                }
            }
            if dest.is_null() {
                -1
            } else {
                lib.FPDFDest_GetDestPageIndex(doc, dest)
            }
        };
        let children = read_bookmarks(lib, doc, cur, depth + 1, budget);
        out.push(NativeBookmark { title, page, children });
        cur = unsafe { lib.FPDFBookmark_GetNextSibling(doc, cur) };
    }
    out
}

/// Fast metadata extraction using PDFium only (zero `lopdf` parse, zero multi-page
/// content-stream loads). `page0_rot` is read from an already-loaded page 0 so
/// page 0 is exact and warm in PDFium's page cache; pages `1..n` temporarily carry
/// displayed sizes with `rot = 0` (exact displayed geometry) until background
/// hydration supplies exact `/Rotate` values and OCGs.
pub fn extract_doc_info_fast(
    lib: &dyn PdfiumLibraryBindings,
    handle: FPDF_DOCUMENT,
    num_pages: u32,
    page0_rot: i32,
) -> NativeDocInfo {
    let n = num_pages as usize;
    let mut page_rotations = Vec::with_capacity(n);
    let mut page_sizes = Vec::with_capacity(n);
    let mut page_labels = Vec::with_capacity(n);

    for i in 0..n {
        let idx = i as i32;
        let rot = if i == 0 { page0_rot } else { 0 };
        let mut sz = FS_SIZEF { width: 612.0, height: 792.0 };
        unsafe {
            let _ = lib.FPDF_GetPageSizeByIndexF(handle, idx, &mut sz);
        }
        let (w, h) = if rot == 90 || rot == 270 {
            (sz.height as f64, sz.width as f64)
        } else {
            (sz.width as f64, sz.height as f64)
        };
        page_sizes.push(NativePageSize { w: w.max(1.0), h: h.max(1.0) });
        page_rotations.push(rot);
        page_labels.push(page_label(lib, handle, idx));
    }

    let mut budget = 10_000usize;
    let outline = read_bookmarks(lib, handle, std::ptr::null_mut(), 0, &mut budget);

    let meta = NativeDocMeta {
        title: meta_text(lib, handle, "Title"),
        author: meta_text(lib, handle, "Author"),
        subject: meta_text(lib, handle, "Subject"),
        keywords: meta_text(lib, handle, "Keywords"),
        creator: meta_text(lib, handle, "Creator"),
        producer: meta_text(lib, handle, "Producer"),
    };

    NativeDocInfo {
        num_pages,
        page_sizes,
        page_rotations,
        page_labels,
        outline,
        meta,
        ocgs: Vec::new(),
    }
}

/// Extract complete document metadata (unrotated page sizes, rotations, labels,
/// outline tree, Info dict, OCG layers) in a single fast PDFium + lopdf pass.
pub fn extract_doc_info(
    lib: &dyn PdfiumLibraryBindings,
    handle: FPDF_DOCUMENT,
    num_pages: u32,
    orig_bytes: &[u8],
) -> NativeDocInfo {
    let n = num_pages as usize;
    let (lopdf_rots, ocgs) = lopdf_rotations_and_ocgs(orig_bytes, n);
    extract_doc_info_parts(lib, handle, num_pages, lopdf_rots, ocgs)
}

/// Same as [`extract_doc_info`] when the caller has already parsed the PDF with
/// `lopdf` and extracted rotations + OCGs (avoids a duplicate parse on file open).
pub fn extract_doc_info_parts(
    lib: &dyn PdfiumLibraryBindings,
    handle: FPDF_DOCUMENT,
    num_pages: u32,
    lopdf_rots: Option<Vec<i32>>,
    ocgs: Vec<NativeOcg>,
) -> NativeDocInfo {
    let n = num_pages as usize;
    let lopdf_rots = lopdf_rots.filter(|r| r.len() == n);

    let mut page_rotations = Vec::with_capacity(n);
    let mut page_sizes = Vec::with_capacity(n);
    let mut page_labels = Vec::with_capacity(n);

    for i in 0..n {
        let idx = i as i32;
        let rot = if let Some(ref rots) = lopdf_rots {
            rots[i]
        } else if n <= 64 {
            unsafe {
                let p = lib.FPDF_LoadPage(handle, idx);
                if p.is_null() {
                    0
                } else {
                    let r = (lib.FPDFPage_GetRotation(p).rem_euclid(4)) * 90;
                    lib.FPDF_ClosePage(p);
                    r
                }
            }
        } else {
            0
        };
        let mut sz = FS_SIZEF { width: 612.0, height: 792.0 };
        unsafe {
            let _ = lib.FPDF_GetPageSizeByIndexF(handle, idx, &mut sz);
        }
        // `FPDF_GetPageSizeByIndexF` returns displayed (rotated) dimensions;
        // `doc.pageSizes` stores unrotated dimensions (matching pdf.js `rotation: 0`).
        let (w, h) = if rot == 90 || rot == 270 {
            (sz.height as f64, sz.width as f64)
        } else {
            (sz.width as f64, sz.height as f64)
        };
        page_sizes.push(NativePageSize { w: w.max(1.0), h: h.max(1.0) });
        page_rotations.push(rot);
        page_labels.push(page_label(lib, handle, idx));
    }

    let mut budget = 10_000usize;
    let outline = read_bookmarks(lib, handle, std::ptr::null_mut(), 0, &mut budget);

    let meta = NativeDocMeta {
        title: meta_text(lib, handle, "Title"),
        author: meta_text(lib, handle, "Author"),
        subject: meta_text(lib, handle, "Subject"),
        keywords: meta_text(lib, handle, "Keywords"),
        creator: meta_text(lib, handle, "Creator"),
        producer: meta_text(lib, handle, "Producer"),
    };

    NativeDocInfo {
        num_pages,
        page_sizes,
        page_rotations,
        page_labels,
        outline,
        meta,
        ocgs,
    }
}

// ------------------------------------------------------------------ Links

pub fn extract_page_links(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    index: i32,
) -> Vec<NativeLinkBox> {
    let (bx, rot) = page_box_and_rot(lib, doc, page, index);
    let mut out = Vec::new();
    let mut pos: i32 = 0;
    let mut link: FPDF_LINK = std::ptr::null_mut();
    unsafe {
        while lib.FPDFLink_Enumerate(page, &mut pos, &mut link) != 0 {
            if link.is_null() {
                continue;
            }
            let mut rf = FS_RECTF { left: 0.0, top: 0.0, right: 0.0, bottom: 0.0 };
            if lib.FPDFLink_GetAnnotRect(link, &mut rf) == 0 {
                continue;
            }
            let r = pdf_rect_to_view(rf.left as f64, rf.bottom as f64, rf.right as f64, rf.top as f64, rot, bx);
            if r.w <= 0.1 || r.h <= 0.1 {
                continue;
            }

            let mut url: Option<String> = None;
            let mut dest_page: Option<i32> = None;

            let direct_dest = lib.FPDFLink_GetDest(doc, link);
            if !direct_dest.is_null() {
                let p = lib.FPDFDest_GetDestPageIndex(doc, direct_dest);
                if p >= 0 {
                    dest_page = Some(p);
                }
            }
            let act = lib.FPDFLink_GetAction(link);
            if !act.is_null() {
                match lib.FPDFAction_GetType(act) as u64 {
                    PDFACTION_URI => {
                        let len = lib.FPDFAction_GetURIPath(doc, act, std::ptr::null_mut(), 0) as usize;
                        if len > 1 {
                            let mut buf = vec![0u8; len];
                            lib.FPDFAction_GetURIPath(doc, act, buf.as_mut_ptr() as *mut c_void, len as _);
                            while buf.last() == Some(&0) {
                                buf.pop();
                            }
                            let s = String::from_utf8_lossy(&buf).into_owned();
                            if !s.is_empty() {
                                url = Some(s);
                            }
                        }
                    }
                    PDFACTION_GOTO => {
                        let d = lib.FPDFAction_GetDest(doc, act);
                        if !d.is_null() {
                            let p = lib.FPDFDest_GetDestPageIndex(doc, d);
                            if p >= 0 {
                                dest_page = Some(p);
                            }
                        }
                    }
                    _ => {}
                }
            }
            if url.is_some() || dest_page.is_some() {
                out.push(NativeLinkBox {
                    x: r.x,
                    y: r.y,
                    w: r.w,
                    h: r.h,
                    url,
                    dest_page,
                });
            }
        }
    }
    out
}

// ------------------------------------------------------------------ Text boxes & Native full-doc search

/// Map a character's PDFium text-to-user matrix (`FS_MATRIX`) into its
/// normalized view-space baseline reading vector `(ux, uy)` after page `/Rotate`.
/// The glyph's +x baseline advances along `(mat.a, mat.b)` in PDF user space.
fn view_unit_from_pdf_matrix(mat: FS_MATRIX, rot: i32) -> Option<(f64, f64)> {
    let dpx = mat.a as f64;
    let dpy = mat.b as f64;
    if !dpx.is_finite() || !dpy.is_finite() {
        return None;
    }
    // Exact Jacobian of `pdf_pt_to_view(px, py, rot, bx)`:
    //   0°:   ( dpx, -dpy)
    //   90°:  ( dpy,  dpx)
    //   180°: (-dpx,  dpy)
    //   270°: (-dpy, -dpx)
    let (dvx, dvy) = match rot.rem_euclid(360) {
        90 => (dpy, dpx),
        180 => (-dpx, dpy),
        270 => (-dpy, -dpx),
        _ => (dpx, -dpy),
    };
    let len = dvx.hypot(dvy);
    if !len.is_finite() || len < 1e-6 {
        return None;
    }
    Some((dvx / len, dvy / len))
}

fn default_view_unit_for_rot(rot: i32) -> (f64, f64) {
    match rot.rem_euclid(360) {
        90 => (0.0, 1.0),
        180 => (-1.0, 0.0),
        270 => (0.0, -1.0),
        _ => (1.0, 0.0),
    }
}

/// Project a view-space rectangle onto baseline axis `(ux, uy)` and its
/// perpendicular `(-uy, ux)`, returning `(along_min, along_max, perp_min, perp_max)`.
#[inline]
fn project_rect(r: NativeRect, ux: f64, uy: f64) -> (f64, f64, f64, f64) {
    let corners = [
        (r.x, r.y),
        (r.x + r.w, r.y),
        (r.x, r.y + r.h),
        (r.x + r.w, r.y + r.h),
    ];
    let mut a_min = f64::INFINITY;
    let mut a_max = f64::NEG_INFINITY;
    let mut p_min = f64::INFINITY;
    let mut p_max = f64::NEG_INFINITY;
    for (cx, cy) in corners {
        let a = cx * ux + cy * uy;
        let p = -cx * uy + cy * ux;
        a_min = a_min.min(a);
        a_max = a_max.max(a);
        p_min = p_min.min(p);
        p_max = p_max.max(p);
    }
    (a_min, a_max, p_min, p_max)
}

#[inline]
fn cross_axis_span(r: NativeRect, ux: f64, uy: f64) -> f64 {
    if ux.abs() > 0.98 {
        r.h
    } else if uy.abs() > 0.98 {
        r.w
    } else {
        // Diagonal AABB: min(w, h) tracks em-height rather than inflating by sqrt(2)
        r.w.min(r.h).max(r.w.max(r.h) * 0.5)
    }
}

struct ActiveTextRun {
    text: String,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    ux: f64,
    uy: f64,
    line_h: f64,
    origin: Option<(f64, f64)>,
    prev_origin: Option<(f64, f64)>,
    prev_a1: f64,
    cross_mid: f64,
    char_x: Vec<f64>, // absolute x starts/ends for Right-reading runs; relativised on flush
    pending_ws_char_x_from: Option<usize>,
}

impl ActiveTextRun {
    fn new() -> Self {
        Self {
            text: String::new(),
            x0: f64::INFINITY,
            y0: f64::INFINITY,
            x1: f64::NEG_INFINITY,
            y1: f64::NEG_INFINITY,
            ux: 1.0,
            uy: 0.0,
            line_h: 0.0,
            origin: None,
            prev_origin: None,
            prev_a1: 0.0,
            cross_mid: 0.0,
            char_x: Vec::new(),
            pending_ws_char_x_from: None,
        }
    }

    fn reset(&mut self) {
        self.text.clear();
        self.x0 = f64::INFINITY;
        self.y0 = f64::INFINITY;
        self.x1 = f64::NEG_INFINITY;
        self.y1 = f64::NEG_INFINITY;
        self.ux = 1.0;
        self.uy = 0.0;
        self.line_h = 0.0;
        self.origin = None;
        self.prev_origin = None;
        self.prev_a1 = 0.0;
        self.cross_mid = 0.0;
        self.char_x.clear();
        self.pending_ws_char_x_from = None;
    }

    fn is_right(&self) -> bool {
        self.ux > 0.98 && self.uy.abs() < 0.2
    }

    fn flush_into(&mut self, out: &mut Vec<NativeTextBox>) {
        // Trim trailing whitespace (PDFium often inserts a synthetic space before a line break)
        // so it never inflates the bounding box or leaves stray trailing spaces.
        while let Some(last) = self.text.chars().next_back() {
            if !last.is_whitespace() {
                break;
            }
            self.text.pop();
            let u16s = last.len_utf16();
            for _ in 0..u16s {
                if self.char_x.len() > 1 {
                    self.char_x.pop();
                }
            }
        }
        if self.text.is_empty() || !self.x0.is_finite() {
            self.reset();
            return;
        }
        let w = (self.x1 - self.x0).max(1.0);
        let h = (self.y1 - self.y0).max(1.0);
        let text = std::mem::take(&mut self.text);
        let char_x = if self.is_right() && self.char_x.len() == text.encode_utf16().count() + 1 {
            let mut cx = Vec::with_capacity(self.char_x.len());
            for &ax in &self.char_x {
                cx.push((ax - self.x0).clamp(0.0, w));
            }
            cx
        } else {
            let n = text.encode_utf16().count();
            let mut cx = Vec::with_capacity(n + 1);
            for k in 0..=n {
                cx.push(if n == 0 { 0.0 } else { w * (k as f64) / (n as f64) });
            }
            cx
        };
        out.push(NativeTextBox {
            text,
            x: self.x0,
            y: self.y0,
            w,
            h,
            char_x,
        });
        self.reset();
    }

    fn same_line(
        &self,
        rect: NativeRect,
        loose_rect: NativeRect,
        char_dir: Option<(f64, f64)>,
        char_origin: Option<(f64, f64)>,
        char_line_h: f64,
    ) -> bool {
        if let Some((cx, cy)) = char_dir {
            if cx * self.ux + cy * self.uy < 0.94 {
                return false;
            }
        }
        let max_h = self.line_h.max(char_line_h).max(4.0);
        let min_h = self.line_h.min(char_line_h).max(2.0);
        if max_h > min_h * 2.4 {
            return false;
        }

        // Cross-axis (perpendicular to baseline) alignment:
        // Prefer exact PDFium baseline origins so punctuation (' - . " _) on the
        // same baseline always has ~0 perp error and never shatters a run.
        let perp_ok = match (self.origin, char_origin) {
            (Some((rox, roy)), Some((ox, oy))) => {
                let perp = ((ox - rox) * (-self.uy) + (oy - roy) * self.ux).abs();
                perp <= max_h * 0.55
            }
            _ => {
                let (_, _, p0, p1) = project_rect(loose_rect, self.ux, self.uy);
                ((p0 + p1) * 0.5 - self.cross_mid).abs() <= max_h * 0.65
            }
        };
        if !perp_ok {
            return false;
        }

        // Along-axis (reading direction) continuity:
        // Axis-aligned runs compare tight glyph gaps; diagonal runs compare
        // baseline-origin steps (AABB projections inflate diagonally by sqrt(2)).
        let axis_aligned = self.ux.abs() > 0.98 || self.uy.abs() > 0.98;
        if axis_aligned {
            let (cur_a0, _, _, _) = project_rect(rect, self.ux, self.uy);
            let gap = cur_a0 - self.prev_a1;
            gap >= -max_h * 0.5 && gap <= max_h * 2.5
        } else if let (Some((pox, poy)), Some((ox, oy))) = (self.prev_origin, char_origin) {
            let step = (ox - pox) * self.ux + (oy - poy) * self.uy;
            step >= -max_h * 0.25 && step <= max_h * 2.8
        } else {
            let (cur_a0, _, _, _) = project_rect(rect, self.ux, self.uy);
            let gap = cur_a0 - self.prev_a1;
            gap >= -max_h * 0.9 && gap <= max_h * 2.5
        }
    }
}

/// Extract text runs with exact per-character x offsets in view space (points, scale 1).
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub fn extract_page_text_boxes(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    index: i32,
) -> Vec<NativeTextBox> {
    let (bx, rot) = page_box_and_rot(lib, doc, page, index);
    let tp = unsafe { lib.FPDFText_LoadPage(page) };
    if tp.is_null() {
        return Vec::new();
    }
    let count = unsafe { lib.FPDFText_CountChars(tp) }.max(0) as usize;
    let mut out = Vec::new();
    let mut run = ActiveTextRun::new();

    for i in 0..count {
        let u = unsafe { lib.FPDFText_GetUnicode(tp, i as i32) };
        let Some(ch) = char::from_u32(u) else { continue };
        if ch == '\r' || ch == '\n' || ch == '\0' {
            run.flush_into(&mut out);
            continue;
        }

        let is_ws = ch.is_whitespace();
        if is_ws {
            if run.text.is_empty() {
                continue;
            }
            // Tentatively append whitespace without mutating bbox, baseline anchor,
            // or prev glyph position — if the next real glyph breaks to a new line
            // or column, `flush_into` trims trailing whitespace cleanly.
            if run.pending_ws_char_x_from.is_none() {
                run.pending_ws_char_x_from = Some(run.char_x.len());
            }
            let (mut l, mut r, mut b, mut t) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
            let has_box = unsafe { lib.FPDFText_GetCharBox(tp, i as i32, &mut l, &mut r, &mut b, &mut t) != 0 };
            let prev_x = run.char_x.last().copied().unwrap_or(run.x1);
            let ws_end_x = if has_box && run.is_right() {
                let raw = pdf_rect_to_view(l, b, r, t, rot, bx);
                if raw.w >= 0.05 && (raw.x - prev_x).abs() <= run.line_h.max(4.0) * 3.0 {
                    raw.x + raw.w
                } else {
                    prev_x + (run.line_h * 0.35).max(1.0)
                }
            } else {
                prev_x + (run.line_h * 0.35).max(1.0)
            };
            run.text.push(ch);
            for _ in 0..ch.len_utf16() {
                run.char_x.push(ws_end_x);
            }
            continue;
        }

        let (mut l, mut r, mut b, mut t) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
        let has_box = unsafe { lib.FPDFText_GetCharBox(tp, i as i32, &mut l, &mut r, &mut b, &mut t) != 0 };
        if !has_box {
            continue;
        }
        let rect = pdf_rect_to_view(l, b, r, t, rot, bx);

        let is_generated = unsafe { lib.FPDFText_IsGenerated(tp, i as i32) == 1 };
        let mut mat = FS_MATRIX { a: 0.0, b: 0.0, c: 0.0, d: 0.0, e: 0.0, f: 0.0 };
        let has_mat = !is_generated && unsafe { lib.FPDFText_GetMatrix(tp, i as i32, &mut mat) != 0 };
        let char_dir = if has_mat {
            view_unit_from_pdf_matrix(mat, rot)
        } else {
            None
        };
        let eff_dir = char_dir.unwrap_or_else(|| {
            if !run.text.is_empty() {
                (run.ux, run.uy)
            } else {
                default_view_unit_for_rot(rot)
            }
        });

        let mut opx = 0.0f64;
        let mut opy = 0.0f64;
        let char_origin = if !is_generated
            && unsafe { lib.FPDFText_GetCharOrigin(tp, i as i32, &mut opx, &mut opy) != 0 }
            && opx.is_finite()
            && opy.is_finite()
        {
            Some(pdf_pt_to_view(opx, opy, rot, bx))
        } else {
            None
        };

        let mut loose = FS_RECTF { left: 0.0, top: 0.0, right: 0.0, bottom: 0.0 };
        let loose_rect = if !is_generated
            && unsafe { lib.FPDFText_GetLooseCharBox(tp, i as i32, &mut loose) != 0 }
            && loose.left.is_finite()
            && loose.right.is_finite()
            && loose.bottom.is_finite()
            && loose.top.is_finite()
        {
            let lr = pdf_rect_to_view(
                loose.left as f64,
                loose.bottom as f64,
                loose.right as f64,
                loose.top as f64,
                rot,
                bx,
            );
            if lr.w > 0.05 || lr.h > 0.05 { lr } else { rect }
        } else {
            rect
        };
        let char_line_h = cross_axis_span(loose_rect, eff_dir.0, eff_dir.1)
            .max(cross_axis_span(rect, eff_dir.0, eff_dir.1))
            .max(4.0);

        let continues = !run.text.is_empty()
            && run.same_line(rect, loose_rect, char_dir, char_origin, char_line_h);
        if !continues && !run.text.is_empty() {
            run.flush_into(&mut out);
        }

        if run.text.is_empty() {
            let (ux, uy) = char_dir.unwrap_or_else(|| default_view_unit_for_rot(rot));
            let (_, a1, _, _) = project_rect(rect, ux, uy);
            let (_, _, p0, p1) = project_rect(loose_rect, ux, uy);
            run.x0 = rect.x;
            run.y0 = rect.y;
            run.x1 = rect.x + rect.w;
            run.y1 = rect.y + rect.h;
            run.ux = ux;
            run.uy = uy;
            run.line_h = char_line_h;
            run.origin = char_origin;
            run.prev_origin = char_origin;
            run.prev_a1 = a1;
            run.cross_mid = (p0 + p1) * 0.5;
            run.char_x.push(rect.x);
        } else {
            // If synthetic whitespace preceded this glyph on a Right-reading run,
            // snap the whitespace's end offset to this glyph's exact left edge.
            if let Some(ws_idx) = run.pending_ws_char_x_from.take() {
                if run.is_right() && ws_idx < run.char_x.len() {
                    let ws_start = run.char_x.get(ws_idx.saturating_sub(1)).copied().unwrap_or(rect.x);
                    let count_ws = run.char_x.len() - ws_idx;
                    for (k, slot) in run.char_x[ws_idx..].iter_mut().enumerate() {
                        *slot = ws_start + (rect.x - ws_start) * ((k + 1) as f64) / (count_ws as f64);
                    }
                }
            }
            let (_, a1, _, _) = project_rect(rect, run.ux, run.uy);
            run.x0 = run.x0.min(rect.x);
            run.y0 = run.y0.min(rect.y);
            run.x1 = run.x1.max(rect.x + rect.w);
            run.y1 = run.y1.max(rect.y + rect.h);
            run.line_h = run.line_h.max(char_line_h);
            if run.origin.is_none() {
                run.origin = char_origin;
            }
            if char_origin.is_some() {
                run.prev_origin = char_origin;
            }
            run.prev_a1 = a1;
        }

        run.text.push(ch);
        let end_x = rect.x + rect.w;
        for _ in 0..ch.len_utf16() {
            run.char_x.push(end_x);
        }
    }

    run.flush_into(&mut out);
    unsafe { lib.FPDFText_ClosePage(tp) };
    out
}

#[inline]
fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Fast native full-document text search across all pages using PDFium.
/// Supports both literal substring search and full regular expressions (`regex_mode`),
/// skipping non-matching pages without querying any character bounding boxes.
pub fn search_document(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    num_pages: u32,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    max_hits: usize,
) -> Vec<NativeSearchHit> {
    search_document_ex(lib, doc, num_pages, query, case_sensitive, whole_word, false, max_hits)
}

#[allow(clippy::too_many_arguments)]
pub fn search_document_ex(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    num_pages: u32,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    regex_mode: bool,
    max_hits: usize,
) -> Vec<NativeSearchHit> {
    search_document_pages(
        lib,
        doc,
        num_pages,
        None,
        query,
        case_sensitive,
        whole_word,
        regex_mode,
        max_hits,
    )
}

#[allow(clippy::too_many_arguments, clippy::not_unsafe_ptr_arg_deref)]
pub fn search_document_pages(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    num_pages: u32,
    page_filter: Option<u32>,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    regex_mode: bool,
    max_hits: usize,
) -> Vec<NativeSearchHit> {
    let q = query.trim();
    if q.is_empty() || max_hits == 0 {
        return Vec::new();
    }

    let compiled_re = if regex_mode {
        let pat = if whole_word { format!(r"\b(?:{q})\b") } else { q.to_string() };
        match regex::RegexBuilder::new(&pat).case_insensitive(!case_sensitive).build() {
            Ok(re) => Some(re),
            Err(_) => return Vec::new(),
        }
    } else {
        None
    };

    let needle_chars: Vec<char> = if regex_mode {
        Vec::new()
    } else if case_sensitive {
        q.chars().collect()
    } else {
        q.chars().flat_map(|c| c.to_lowercase()).collect()
    };
    let nlen = needle_chars.len();
    if !regex_mode && nlen == 0 {
        return Vec::new();
    }

    let page_range = match page_filter {
        Some(p) if p < num_pages => (p as i32)..(p as i32 + 1),
        Some(_) => return Vec::new(),
        None => 0..(num_pages as i32),
    };

    let mut hits = Vec::new();
    for pi in page_range {
        if hits.len() >= max_hits {
            break;
        }
        let page = unsafe { lib.FPDF_LoadPage(doc, pi) };
        if page.is_null() {
            continue;
        }
        let tp = unsafe { lib.FPDFText_LoadPage(page) };
        if tp.is_null() {
            unsafe { lib.FPDF_ClosePage(page) };
            continue;
        }
        let count = unsafe { lib.FPDFText_CountChars(tp) }.max(0) as usize;
        if count == 0 || (!regex_mode && count < nlen) {
            unsafe {
                lib.FPDFText_ClosePage(tp);
                lib.FPDF_ClosePage(page);
            }
            continue;
        }

        let mut page_box_cache: Option<(UserBox, i32)> = None;
        let emit_hit = |hits: &mut Vec<NativeSearchHit>,
                        page_box_cache: &mut Option<(UserBox, i32)>,
                        raw_chars: &[char],
                        idx0: usize,
                        idx1: usize| {
            let (bx, rot) = *page_box_cache.get_or_insert_with(|| page_box_and_rot(lib, doc, page, pi));
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for ci in idx0..=idx1 {
                let (mut l, mut r, mut b, mut t) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
                if unsafe { lib.FPDFText_GetCharBox(tp, ci as i32, &mut l, &mut r, &mut b, &mut t) != 0 } {
                    let cr = pdf_rect_to_view(l, b, r, t, rot, bx);
                    min_x = min_x.min(cr.x);
                    min_y = min_y.min(cr.y);
                    max_x = max_x.max(cr.x + cr.w);
                    max_y = max_y.max(cr.y + cr.h);
                }
            }
            let rect = if min_x.is_finite() {
                NativeRect {
                    x: min_x,
                    y: min_y,
                    w: (max_x - min_x).max(6.0),
                    h: (max_y - min_y).max(8.0),
                }
            } else {
                NativeRect { x: 0.0, y: 0.0, w: 12.0, h: 12.0 }
            };
            let s0 = idx0.saturating_sub(24);
            let s1 = (idx1 + 25).min(raw_chars.len());
            let snippet: String = raw_chars[s0..s1].iter().collect::<String>().trim().to_string();
            hits.push(NativeSearchHit { page: pi, snippet, rect });
        };

        if let Some(ref re) = compiled_re {
            let mut raw_chars: Vec<char> = Vec::with_capacity(count);
            let mut text = String::with_capacity(count);
            let mut byte_to_char: Vec<usize> = Vec::with_capacity(count);
            for i in 0..count {
                let u = unsafe { lib.FPDFText_GetUnicode(tp, i as i32) };
                let ch = char::from_u32(u).unwrap_or(' ');
                let clean = if ch == '\r' || ch == '\n' || ch == '\0' { ' ' } else { ch };
                raw_chars.push(clean);
                let blen = clean.len_utf8();
                text.push(clean);
                for _ in 0..blen {
                    byte_to_char.push(i);
                }
            }
            for m in re.find_iter(&text) {
                if hits.len() >= max_hits {
                    break;
                }
                if m.start() >= m.end() || m.end() > byte_to_char.len() {
                    continue;
                }
                let idx0 = byte_to_char[m.start()];
                let idx1 = byte_to_char[m.end() - 1];
                emit_hit(&mut hits, &mut page_box_cache, &raw_chars, idx0, idx1);
            }
        } else {
            let mut raw_chars: Vec<char> = Vec::with_capacity(count);
            let mut norm_chars: Vec<char> = Vec::with_capacity(count);
            let mut norm_to_idx: Vec<usize> = Vec::with_capacity(count);
            for i in 0..count {
                let u = unsafe { lib.FPDFText_GetUnicode(tp, i as i32) };
                let ch = char::from_u32(u).unwrap_or(' ');
                let clean = if ch == '\r' || ch == '\n' || ch == '\0' { ' ' } else { ch };
                raw_chars.push(clean);
                if case_sensitive {
                    norm_chars.push(clean);
                    norm_to_idx.push(i);
                } else {
                    for lc in clean.to_lowercase() {
                        norm_chars.push(lc);
                        norm_to_idx.push(i);
                    }
                }
            }

            let first = needle_chars[0];
            let mut pos = 0usize;
            while pos + nlen <= norm_chars.len() && hits.len() < max_hits {
                if norm_chars[pos] != first {
                    pos += 1;
                    continue;
                }
                if &norm_chars[pos..pos + nlen] != needle_chars.as_slice() {
                    pos += 1;
                    continue;
                }
                if whole_word {
                    let left_ok = pos == 0 || !is_word_char(norm_chars[pos - 1]);
                    let right_ok = pos + nlen >= norm_chars.len() || !is_word_char(norm_chars[pos + nlen]);
                    if !left_ok || !right_ok {
                        pos += 1;
                        continue;
                    }
                }
                let idx0 = norm_to_idx[pos];
                let idx1 = norm_to_idx[pos + nlen - 1];
                emit_hit(&mut hits, &mut page_box_cache, &raw_chars, idx0, idx1);
                pos += nlen;
            }
        }

        unsafe {
            lib.FPDFText_ClosePage(tp);
            lib.FPDF_ClosePage(page);
        }
    }
    hits
}

/// Extract concatenated text inside one view-space rectangle from a list of text boxes.
pub fn text_in_region(boxes: &[NativeTextBox], rect: &NativeRect) -> String {
    let mut hits: Vec<&NativeTextBox> = boxes
        .iter()
        .filter(|b| {
            let cx = b.x + b.w * 0.5;
            let cy = b.y + b.h * 0.5;
            cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h
        })
        .collect();
    hits.sort_by(|a, b| {
        if (a.y - b.y).abs() > 4.0 {
            a.y.total_cmp(&b.y)
        } else {
            a.x.total_cmp(&b.x)
        }
    });
    let joined = hits
        .into_iter()
        .map(|b| b.text.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    joined.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Single-call AutoMark region text extraction across `pages` in PDFium.
pub fn automark_regions_doc(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    num_pages: u32,
    pages: &[u32],
    regions: &[NativeRect],
) -> Vec<(u32, Vec<String>)> {
    let mut out = Vec::with_capacity(pages.len());
    for &p in pages {
        if p >= num_pages {
            continue;
        }
        let page = unsafe { lib.FPDF_LoadPage(doc, p as i32) };
        if page.is_null() {
            continue;
        }
        let boxes = extract_page_text_boxes(lib, doc, page, p as i32);
        unsafe { lib.FPDF_ClosePage(page) };
        let parts: Vec<String> = regions.iter().map(|r| text_in_region(&boxes, r)).collect();
        out.push((p, parts));
    }
    out
}

/// Single-call Batch Link scan across all pages in PDFium, matching `batchLink.ts`
/// word-boundary + longest-first semantics exactly.
pub fn batch_link_scan_doc(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    num_pages: u32,
    targets: &[NativeBatchLinkTarget],
    skip_self_page: bool,
    max_links: usize,
) -> Vec<NativeBatchLinkMatch> {
    if targets.is_empty() || max_links == 0 {
        return Vec::new();
    }
    let mut upper_targets: Vec<(&NativeBatchLinkTarget, String)> = targets
        .iter()
        .map(|t| (t, t.term.to_uppercase()))
        .collect();
    upper_targets.sort_by(|a, b| b.1.len().cmp(&a.1.len()));

    let mut matches = Vec::new();
    for pi in 0..num_pages as i32 {
        if matches.len() >= max_links {
            break;
        }
        let page = unsafe { lib.FPDF_LoadPage(doc, pi) };
        if page.is_null() {
            continue;
        }
        let boxes = extract_page_text_boxes(lib, doc, page, pi);
        unsafe { lib.FPDF_ClosePage(page) };
        for b in &boxes {
            if matches.len() >= max_links {
                break;
            }
            let upper = b.text.to_uppercase();
            for &(t, ref u_term) in &upper_targets {
                if skip_self_page && t.page == pi {
                    continue;
                }
                let Some(idx) = upper.find(u_term.as_str()) else { continue };
                let before = upper[..idx].chars().next_back().unwrap_or(' ');
                let after = upper[idx + u_term.len()..].chars().next().unwrap_or(' ');
                if before.is_ascii_alphanumeric() || after.is_ascii_alphanumeric() {
                    continue;
                }
                matches.push(NativeBatchLinkMatch {
                    source_page: pi,
                    target_page: t.page,
                    term: t.term.clone(),
                    rect: NativeRect {
                        x: b.x - 1.0,
                        y: b.y - 1.0,
                        w: (b.w + 2.0).max(8.0),
                        h: (b.h + 2.0).max(8.0),
                    },
                });
                break;
            }
        }
    }
    matches
}

/// Fast non-whitespace character count per page inside one PDFium control call (used by OCR `skip_text`).
pub fn page_text_char_counts_doc(
    lib: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    num_pages: u32,
    pages: &[u32],
) -> Vec<(u32, usize)> {
    let mut out = Vec::with_capacity(pages.len());
    for &p in pages {
        if p >= num_pages {
            continue;
        }
        let page = unsafe { lib.FPDF_LoadPage(doc, p as i32) };
        if page.is_null() {
            out.push((p, 0));
            continue;
        }
        let tp = unsafe { lib.FPDFText_LoadPage(page) };
        let mut chars = 0usize;
        if !tp.is_null() {
            let count = unsafe { lib.FPDFText_CountChars(tp) }.max(0) as usize;
            for i in 0..count {
                let u = unsafe { lib.FPDFText_GetUnicode(tp, i as i32) };
                if let Some(ch) = char::from_u32(u) {
                    if !ch.is_whitespace() && ch != '\0' {
                        chars += 1;
                    }
                }
            }
            unsafe { lib.FPDFText_ClosePage(tp) };
        }
        unsafe { lib.FPDF_ClosePage(page) };
        out.push((p, chars));
    }
    out
}

// ------------------------------------------------------------------ Off-thread File & Snapshot previews

/// Render page 0 of a PDF file on disk into an RGBA thumbnail fitting `(max_w, max_h)`.
pub fn render_file_preview_rgba(
    lib: &dyn PdfiumLibraryBindings,
    bytes: &[u8],
    max_w: u32,
    max_h: u32,
) -> Result<(u32, u32, Vec<u8>), String> {
    let doc = unsafe { lib.FPDF_LoadMemDocument64(bytes, None) };
    if doc.is_null() {
        return Err("PDFium could not open file for preview".into());
    }
    let form = PdfFormEnv::new(lib, doc);
    let page = unsafe { lib.FPDF_LoadPage(doc, 0) };
    if page.is_null() {
        if let Some(f) = form {
            f.close(lib);
        }
        unsafe { lib.FPDF_CloseDocument(doc) };
        return Err("PDFium could not load page 0 for preview".into());
    }
    if let Some(ref f) = form {
        f.on_after_load_page(lib, page);
    }
    let mut sz = FS_SIZEF { width: 612.0, height: 792.0 };
    unsafe {
        let _ = lib.FPDF_GetPageSizeByIndexF(doc, 0, &mut sz);
    }
    let pw = sz.width.max(1.0);
    let ph = sz.height.max(1.0);
    let scale = (max_w.max(1) as f32 / pw).min(max_h.max(1) as f32 / ph).max(1e-3);
    let w = ((pw * scale).round() as u32).clamp(1, max_w.max(1));
    let h = ((ph * scale).round() as u32).clamp(1, max_h.max(1));
    let stride = w as usize * 4;
    let mut buf = vec![255u8; stride * h as usize];
    unsafe {
        let bmp = lib.FPDFBitmap_CreateEx(w as i32, h as i32, FPDF_BITMAP_BGRA, buf.as_mut_ptr() as *mut c_void, stride as i32);
        if !bmp.is_null() {
            let m = FS_MATRIX { a: scale, b: 0.0, c: 0.0, d: scale, e: 0.0, f: 0.0 };
            let clip = FS_RECTF { left: 0.0, top: 0.0, right: w as f32, bottom: h as f32 };
            lib.FPDF_RenderPageBitmapWithMatrix(bmp, page, &m, &clip, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
            if let Some(ref f) = form {
                f.draw(lib, bmp, page, scale, 0.0, 0.0);
            }
            lib.FPDFBitmap_Destroy(bmp);
        }
        if let Some(ref f) = form {
            f.on_before_close_page(lib, page);
        }
        lib.FPDF_ClosePage(page);
        if let Some(f) = form {
            f.close(lib);
        }
        lib.FPDF_CloseDocument(doc);
    }
    Ok((w, h, buf))
}

/// Render page 0 of an embedded snapshot PDF with a **transparent** background
/// (`RGBA(0,0,0,0)`), returning `(w, h, rgba)`.
pub fn render_snapshot_preview_rgba(
    lib: &dyn PdfiumLibraryBindings,
    bytes: &[u8],
    scale: f32,
    max_dim: u32,
) -> Result<(u32, u32, Vec<u8>), String> {
    let doc = unsafe { lib.FPDF_LoadMemDocument64(bytes, None) };
    if doc.is_null() {
        return Err("PDFium could not open snapshot PDF".into());
    }
    let form = PdfFormEnv::new(lib, doc);
    let page = unsafe { lib.FPDF_LoadPage(doc, 0) };
    if page.is_null() {
        if let Some(f) = form {
            f.close(lib);
        }
        unsafe { lib.FPDF_CloseDocument(doc) };
        return Err("PDFium could not load snapshot page".into());
    }
    if let Some(ref f) = form {
        f.on_after_load_page(lib, page);
    }
    let mut sz = FS_SIZEF { width: 100.0, height: 100.0 };
    unsafe {
        let _ = lib.FPDF_GetPageSizeByIndexF(doc, 0, &mut sz);
    }
    let pw = sz.width.max(1.0);
    let ph = sz.height.max(1.0);
    let cap = max_dim.clamp(16, 4096) as f32;
    let eff = scale.clamp(0.1, 32.0).min(cap / pw.max(ph));
    let w = ((pw * eff).ceil() as u32).clamp(1, max_dim.clamp(16, 4096));
    let h = ((ph * eff).ceil() as u32).clamp(1, max_dim.clamp(16, 4096));
    let stride = w as usize * 4;
    // Transparent canvas: snapshot overlays must never paint an opaque white box.
    let mut buf = vec![0u8; stride * h as usize];
    unsafe {
        let bmp = lib.FPDFBitmap_CreateEx(w as i32, h as i32, FPDF_BITMAP_BGRA, buf.as_mut_ptr() as *mut c_void, stride as i32);
        if !bmp.is_null() {
            let m = FS_MATRIX { a: eff, b: 0.0, c: 0.0, d: eff, e: 0.0, f: 0.0 };
            let clip = FS_RECTF { left: 0.0, top: 0.0, right: w as f32, bottom: h as f32 };
            lib.FPDF_RenderPageBitmapWithMatrix(bmp, page, &m, &clip, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
            if let Some(ref f) = form {
                f.draw(lib, bmp, page, eff, 0.0, 0.0);
            }
            lib.FPDFBitmap_Destroy(bmp);
        }
        if let Some(ref f) = form {
            f.on_before_close_page(lib, page);
        }
        lib.FPDF_ClosePage(page);
        if let Some(f) = form {
            f.close(lib);
        }
        lib.FPDF_CloseDocument(doc);
    }
    Ok((w, h, buf))
}

/// Encode RGBA bytes into a compact RGB JPEG for File Access thumbnails.
pub fn encode_rgba_jpeg(w: u32, h: u32, rgba: &[u8], quality: u8) -> Result<Vec<u8>, String> {
    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in rgba.chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    let mut out = Vec::new();
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality);
    enc.encode(&rgb, w, h, image::ExtendedColorType::Rgb8)
        .map_err(|e| format!("jpeg encode: {e}"))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::render;
    use lopdf::{content::{Content, Operation}, dictionary, Stream};

    /// Build a small 2-page PDF containing:
    /// - Page 0 (400x300, rot 0): text "Hello Foenix World", an OCG-guarded black rect,
    ///   an external URI link and an internal GoTo link to page 1.
    /// - Page 1 (200x500, rot 90): text "Rotated Target" and a link.
    /// - Catalog /Outlines with 2 bookmarks, /Info with Title/Author, and /OCProperties with 2 layers.
    fn make_rich_test_pdf() -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();

        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });

        let ocg_a = doc.add_object(dictionary! {
            "Type" => "OCG",
            "Name" => Object::string_literal("LayerA"),
        });
        let ocg_b = doc.add_object(dictionary! {
            "Type" => "OCG",
            "Name" => Object::string_literal("LayerB"),
        });

        // Page 0 content: text + black box inside OCG LayerA
        let ops0 = Content {
            operations: vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 18.into()]),
                Operation::new("Td", vec![40.into(), 250.into()]),
                Operation::new("Tj", vec![Object::string_literal("Hello Foenix World")]),
                Operation::new("ET", vec![]),
                Operation::new("BDC", vec!["OC".into(), "OC1".into()]),
                Operation::new("rg", vec![0.into(), 0.into(), 0.into()]),
                Operation::new("re", vec![100.into(), 50.into(), 120.into(), 80.into()]),
                Operation::new("f", vec![]),
                Operation::new("EMC", vec![]),
            ],
        };
        let content0 = doc.add_object(Stream::new(dictionary! {}, ops0.encode().unwrap()));

        let ops1 = Content {
            operations: vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 14.into()]),
                Operation::new("Td", vec![20.into(), 400.into()]),
                Operation::new("Tj", vec![Object::string_literal("Rotated Target Page")]),
                Operation::new("ET", vec![]),
            ],
        };
        let content1 = doc.add_object(Stream::new(dictionary! {}, ops1.encode().unwrap()));

        let page0_id = doc.new_object_id();
        let page1_id = doc.new_object_id();

        let link_uri = doc.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Link",
            "Rect" => vec![10.into(), 200.into(), 110.into(), 230.into()],
            "A" => dictionary! {
                "S" => "URI",
                "URI" => Object::string_literal("https://foenix.example/spec"),
            },
        });
        let link_goto = doc.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Link",
            "Rect" => vec![150.into(), 200.into(), 250.into(), 230.into()],
            "Dest" => vec![page1_id.into(), "Fit".into()],
        });

        doc.objects.insert(
            page0_id,
            Object::Dictionary(dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 400.into(), 300.into()],
                "Contents" => content0,
                "Resources" => dictionary! {
                    "Font" => dictionary! { "F1" => font_id },
                    "Properties" => dictionary! { "OC1" => ocg_a },
                },
                "Annots" => vec![link_uri.into(), link_goto.into()],
            }),
        );
        doc.objects.insert(
            page1_id,
            Object::Dictionary(dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 200.into(), 500.into()],
                "Rotate" => 90,
                "Contents" => content1,
                "Resources" => dictionary! {
                    "Font" => dictionary! { "F1" => font_id },
                },
            }),
        );

        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![page0_id.into(), page1_id.into()],
                "Count" => 2,
            }),
        );

        let outlines_id = doc.new_object_id();
        let bm0_id = doc.new_object_id();
        let bm1_id = doc.new_object_id();
        doc.objects.insert(
            bm0_id,
            Object::Dictionary(dictionary! {
                "Title" => Object::string_literal("Cover"),
                "Parent" => outlines_id,
                "Next" => bm1_id,
                "Dest" => vec![page0_id.into(), "Fit".into()],
            }),
        );
        doc.objects.insert(
            bm1_id,
            Object::Dictionary(dictionary! {
                "Title" => Object::string_literal("Detail Sheet"),
                "Parent" => outlines_id,
                "Prev" => bm0_id,
                "Dest" => vec![page1_id.into(), "Fit".into()],
            }),
        );
        doc.objects.insert(
            outlines_id,
            Object::Dictionary(dictionary! {
                "Type" => "Outlines",
                "First" => bm0_id,
                "Last" => bm1_id,
                "Count" => 2,
            }),
        );

        let info_id = doc.add_object(dictionary! {
            "Title" => Object::string_literal("Structural Set"),
            "Author" => Object::string_literal("Foenix Engineer"),
        });

        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
            "Outlines" => outlines_id,
            "OCProperties" => dictionary! {
                "OCGs" => vec![ocg_a.into(), ocg_b.into()],
                "D" => dictionary! {
                    "BaseState" => "ON",
                    "ON" => vec![ocg_a.into()],
                    "OFF" => vec![ocg_b.into()],
                },
            },
        });
        doc.trailer.set("Root", catalog_id);
        doc.trailer.set("Info", info_id);
        doc_to_bytes(&mut doc).unwrap()
    }

    #[test]
    fn doc_info_links_text_search_and_ocg_toggle_work_end_to_end() {
        render::init(None);
        let bytes = make_rich_test_pdf();
        let key = "rq_test_doc".to_string();
        let n = render::open_blocking(key.clone(), bytes.clone()).expect("PDFium open");
        assert_eq!(n, 2);

        // 1. Metadata, unrotated sizes, rotations, outline, OCGs
        let info = render::doc_info_blocking(key.clone()).expect("doc_info");
        assert_eq!(info.num_pages, 2);
        assert!((info.page_sizes[0].w - 400.0).abs() < 0.5);
        assert!((info.page_sizes[0].h - 300.0).abs() < 0.5);
        // Page 1 is unrotated 200x500 with /Rotate 90
        assert!((info.page_sizes[1].w - 200.0).abs() < 0.5);
        assert!((info.page_sizes[1].h - 500.0).abs() < 0.5);
        assert_eq!(info.page_rotations, vec![0, 90]);
        assert_eq!(info.meta.title, "Structural Set");
        assert_eq!(info.meta.author, "Foenix Engineer");
        assert_eq!(info.outline.len(), 2);
        assert_eq!(info.outline[0].title, "Cover");
        assert_eq!(info.outline[0].page, 0);
        assert_eq!(info.outline[1].title, "Detail Sheet");
        assert_eq!(info.outline[1].page, 1);
        assert_eq!(info.ocgs.len(), 2);
        assert_eq!(info.ocgs[0].name, "LayerA");
        assert!(info.ocgs[0].visible);
        assert_eq!(info.ocgs[1].name, "LayerB");
        assert!(!info.ocgs[1].visible);

        // 2. Links (URI + internal GoTo)
        let links = render::page_links_blocking(key.clone(), 0).expect("links");
        assert_eq!(links.len(), 2);
        let uri_l = links.iter().find(|l| l.url.is_some()).expect("uri link");
        assert_eq!(uri_l.url.as_deref(), Some("https://foenix.example/spec"));
        // PDF [10, 200, 110, 230] on 400x300 rot 0 => view x=10, y=300-230=70, w=100, h=30
        assert!((uri_l.x - 10.0).abs() < 0.5);
        assert!((uri_l.y - 70.0).abs() < 0.5);
        assert!((uri_l.w - 100.0).abs() < 0.5);
        assert!((uri_l.h - 30.0).abs() < 0.5);
        let goto_l = links.iter().find(|l| l.dest_page == Some(1)).expect("goto link");
        assert!((goto_l.x - 150.0).abs() < 0.5);

        // 3. Text boxes + full-doc search
        let boxes0 = render::page_text_boxes_blocking(key.clone(), 0).expect("text boxes");
        let combined0: String = boxes0.iter().map(|b| b.text.as_str()).collect::<Vec<_>>().join(" ");
        assert!(combined0.contains("Foenix"), "expected Foenix in {combined0:?}");
        for b in &boxes0 {
            assert_eq!(b.char_x.len(), b.text.encode_utf16().count() + 1);
        }

        let hits = render::search_doc_blocking(key.clone(), "foenix".into(), false, true, 50).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].page, 0);
        assert!(hits[0].snippet.contains("Foenix"));
        assert!(hits[0].rect.w > 10.0 && hits[0].rect.h > 5.0);

        let hits_case = render::search_doc_blocking(key.clone(), "foenix".into(), true, false, 50).expect("search case");
        assert!(hits_case.is_empty());

        let hits_p1 = render::search_doc_blocking(key.clone(), "Rotated".into(), false, true, 50).expect("search p1");
        assert_eq!(hits_p1.len(), 1);
        assert_eq!(hits_p1[0].page, 1);

        // 4. OCG toggle actually hides LayerA's black box in rendered pixels!
        let px_on = render::tile_blocking(key.clone(), 0, 1.0, 100.0, 170.0, 120, 80, false).expect("tile on");
        let dark_on = px_on.chunks_exact(4).filter(|p| p[0] < 32 && p[1] < 32 && p[2] < 32).count();
        assert!(dark_on > 5000, "LayerA box should be visible, got {dark_on} dark pixels");

        render::set_ocgs_blocking(key.clone(), vec![info.ocgs[0].id.clone(), info.ocgs[1].id.clone()]).expect("hide LayerA");
        let px_off = render::tile_blocking(key.clone(), 0, 1.0, 100.0, 170.0, 120, 80, false).expect("tile off");
        let dark_off = px_off.chunks_exact(4).filter(|p| p[0] < 32 && p[1] < 32 && p[2] < 32).count();
        assert_eq!(dark_off, 0, "LayerA box should disappear when hidden");

        // 5. File preview JPEG & transparent snapshot preview
        let (pw, ph, rgba) = render::file_preview_blocking(bytes.clone(), 200, 200).expect("file preview");
        assert_eq!(pw, 200);
        assert_eq!(ph, 150);
        let jpg = encode_rgba_jpeg(pw, ph, &rgba, 80).expect("jpeg");
        assert_eq!(&jpg[..2], &[0xFF, 0xD8]);

        let (sw, sh, srgba) = render::snapshot_preview_blocking(bytes, 1.0, 512).expect("snapshot preview");
        assert_eq!(sw, 400);
        assert_eq!(sh, 300);
        // Corner (0,0) has no drawing -> must be transparent (alpha == 0)
        assert_eq!(srgba[3], 0, "snapshot empty background must have alpha 0");
        // Inside the black rect (x=150, y=200 in top-down view) -> opaque black (alpha == 255)
        let idx = (200 * sw as usize + 150) * 4;
        assert_eq!(srgba[idx + 3], 255, "snapshot drawn rect must be opaque");
        assert_eq!(srgba[idx], 0, "snapshot drawn rect must be black");

        render::close_blocking(key);
    }

    /// Build a 6-page test PDF covering all 4 `/Rotate` values (0/90/180/270),
    /// AutoCAD-style content-rotated text on rotated sheets, CropBox + Rotate,
    /// and a vertical column of single-digit upright numbers on a 0° page.
    fn make_rotated_text_pdf() -> Vec<u8> {
        use lopdf::{dictionary, Stream};

        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let res_id = doc.add_object(dictionary! {
            "Font" => dictionary! { "F1" => font_id },
        });

        let specs: Vec<(i64, Option<[i64; 4]>, &str)> = vec![
            // Page 0: rot 0, two lines + AEC punctuation + 45° diagonal + vertical column of single upright digits
            (
                0,
                None,
                "BT /F1 12 Tf 40 500 Td (HELLO WORLD ZERO) Tj 0 -24 Td (SECOND LINE HERE) Tj ET\n\
                 BT /F1 12 Tf 40 430 Td (12'-6\" TYP. WALL) Tj 0 -24 Td (A_1 / B_2) Tj ET\n\
                 BT /F1 12 Tf 40 370 Td (NOTE: \"VERIFY.\") Tj ET\n\
                 BT /F1 12 Tf 0.707 0.707 -0.707 0.707 80 120 Tm (DIAGONAL 45 LABEL) Tj ET\n\
                 BT /F1 10 Tf 300 400 Td (1) Tj 0 -14 Td (2) Tj 0 -14 Td (3) Tj ET\n",
            ),
            // Page 1: rot 90, standard horizontal PDF text (reads top-to-bottom in view space)
            //         PLUS AutoCAD-style 90deg-CCW text (reads left-to-right in view space!)
            //         PLUS AEC punctuation + 45° diagonal label
            (
                90,
                None,
                "BT /F1 12 Tf 40 500 Td (ROTATED NINETY DEGREES) Tj 0 -24 Td (NEXT LINE NINETY) Tj ET\n\
                 BT /F1 12 Tf 40 430 Td (12'-6\" ROT90) Tj 0 -24 Td (A_1 / B_2) Tj ET\n\
                 BT /F1 12 Tf 0 1 -1 0 180 80 Tm (UPRIGHT CAD LABEL) Tj ET\n\
                 BT /F1 12 Tf 0.707 0.707 -0.707 0.707 260 120 Tm (DIAGONAL 90 LABEL) Tj ET\n",
            ),
            // Page 2: rot 180, standard horizontal PDF text (reads right-to-left in view space)
            (
                180,
                None,
                "BT /F1 12 Tf 40 500 Td (ROTATED ONE EIGHTY) Tj 0 -24 Td (SECOND LINE 180) Tj ET\n\
                 BT /F1 12 Tf 40 430 Td (12'-6\" ROT180) Tj ET\n",
            ),
            // Page 3: rot 270, standard horizontal PDF text (reads bottom-to-top in view space)
            //         PLUS AutoCAD-style 270deg-CCW text (reads left-to-right in view space!)
            (
                270,
                None,
                "BT /F1 12 Tf 40 500 Td (ROTATED TWO SEVENTY) Tj 0 -24 Td (SECOND LINE 270) Tj ET\n\
                 BT /F1 12 Tf 40 430 Td (12'-6\" ROT270) Tj ET\n\
                 BT /F1 12 Tf 0 -1 1 0 180 520 Tm (UPRIGHT CAD 270) Tj ET\n",
            ),
            // Page 4: rot 90 + non-zero CropBox [50, 60, 450, 560]
            (
                90,
                Some([50, 60, 450, 560]),
                "BT /F1 12 Tf 100 400 Td (CROPPED ROT90 TEXT) Tj ET\n",
            ),
        ];

        let mut kids = Vec::new();
        for (rot, crop, stream_str) in specs {
            let content_id = doc.add_object(Stream::new(dictionary! {}, stream_str.as_bytes().to_vec()));
            let mut pd = dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 500.into(), 600.into()],
                "Rotate" => rot,
                "Resources" => res_id,
                "Contents" => content_id,
            };
            if let Some([x0, y0, x1, y1]) = crop {
                pd.set("CropBox", vec![x0.into(), y0.into(), x1.into(), y1.into()]);
            }
            kids.push(Object::Reference(doc.add_object(pd)));
        }

        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => kids.clone(),
                "Count" => kids.len() as i64,
            }),
        );
        let cat_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", cat_id);
        doc_to_bytes(&mut doc).unwrap()
    }

    #[test]
    fn rotated_pages_coalesce_text_runs_with_accurate_merged_bboxes() {
        render::init(None);
        let bytes = make_rotated_text_pdf();
        let key = "rq_rot_text_test".to_string();
        let n = render::open_blocking(key.clone(), bytes).expect("PDFium open");
        assert_eq!(n, 5);

        let check_phrase = |page: i32, expected: &str| {
            let boxes = render::page_text_boxes_blocking(key.clone(), page).expect("text boxes");
            for b in &boxes {
                assert_eq!(
                    b.char_x.len(),
                    b.text.encode_utf16().count() + 1,
                    "char_x invariant failed on p.{page}: {b:?}"
                );
            }
            let matched = boxes
                .iter()
                .find(|b| b.text.trim() == expected)
                .unwrap_or_else(|| {
                    panic!(
                        "p.{page}: expected coalesced run {expected:?}, got boxes: {:?}",
                        boxes.iter().map(|b| (&b.text, b.x, b.y, b.w, b.h)).collect::<Vec<_>>()
                    )
                });
            // Compare merged run bbox against native PDFium per-char search bbox (within 2pt)
            let hits = render::search_page_blocking(key.clone(), page as u32, expected.into(), true, 5)
                .expect("search");
            assert_eq!(hits.len(), 1, "p.{page}: search hit for {expected:?}");
            let hr = hits[0].rect;
            assert!(
                (matched.x - hr.x).abs() < 2.5
                    && (matched.y - hr.y).abs() < 2.5
                    && (matched.w - hr.w).abs() < 3.0
                    && (matched.h - hr.h).abs() < 3.0,
                "p.{page} {expected:?} bbox mismatch: box=({:.1},{:.1},{:.1}x{:.1}) vs search=({:.1},{:.1},{:.1}x{:.1})",
                matched.x, matched.y, matched.w, matched.h, hr.x, hr.y, hr.w, hr.h
            );
        };

        // 0° page: coalesced lines, AEC punctuation, 45° diagonal, AND stacked digits stay separate
        check_phrase(0, "HELLO WORLD ZERO");
        check_phrase(0, "SECOND LINE HERE");
        check_phrase(0, "12\u{2019}-6\" TYP. WALL");
        check_phrase(0, "A_1 / B_2");
        check_phrase(0, "NOTE: \"VERIFY.\"");
        check_phrase(0, "DIAGONAL 45 LABEL");
        let boxes0 = render::page_text_boxes_blocking(key.clone(), 0).unwrap();
        assert!(
            !boxes0.iter().any(|b| b.text.contains("123")),
            "vertical stack of upright digits must not merge into 123: {boxes0:?}"
        );
        assert!(boxes0.iter().any(|b| b.text.trim() == "1"));
        assert!(boxes0.iter().any(|b| b.text.trim() == "2"));
        assert!(boxes0.iter().any(|b| b.text.trim() == "3"));

        // 90° page: top-to-bottom PDF text, upright CAD text, AEC punctuation, and 45° diagonal
        check_phrase(1, "ROTATED NINETY DEGREES");
        check_phrase(1, "NEXT LINE NINETY");
        check_phrase(1, "12\u{2019}-6\" ROT90");
        check_phrase(1, "A_1 / B_2");
        check_phrase(1, "UPRIGHT CAD LABEL");
        check_phrase(1, "DIAGONAL 90 LABEL");

        // 180° page: right-to-left horizontal-PDF text + punctuation coalesce cleanly
        check_phrase(2, "ROTATED ONE EIGHTY");
        check_phrase(2, "SECOND LINE 180");
        check_phrase(2, "12\u{2019}-6\" ROT180");

        // 270° page: bottom-to-top PDF text, upright CAD text, and punctuation coalesce cleanly
        check_phrase(3, "ROTATED TWO SEVENTY");
        check_phrase(3, "SECOND LINE 270");
        check_phrase(3, "12\u{2019}-6\" ROT270");
        check_phrase(3, "UPRIGHT CAD 270");

        // 90° + non-zero CropBox: exact cropped view-space coords & coalescing
        check_phrase(4, "CROPPED ROT90 TEXT");

        render::close_blocking(key);
    }
}
