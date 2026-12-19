//! Native Rust PDF page vector/image inspection:
//!
//! 1. **Content snapping (`extract_content_snap`)**: walks a page's PDF content
//!    stream (and nested Form XObjects) to collect vector anchor points and edges
//!    in displayed view space, returning a compact binary `Float32Array` buffer
//!    for zero-overhead JS spatial indexing.
//! 2. **Workspace Dark Mode photo quads (`extract_photo_quads`)**: walks a page's
//!    image placements in view space so photographs stay natural-coloured in
//!    Workspace Dark Mode, while skipping 1-bit stencil masks, hairline spacers,
//!    and uniform solid-colour CAD/BIM background tiles.

use crate::doccache::DocCache;
use crate::pdf::load_pdf_mem;
use crate::render;
use image::ImageFormat;
use lopdf::content::Content;
use lopdf::{Dictionary, Document, Object, ObjectId};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::Read;

const MAX_CONTENT_POINTS: usize = 250_000;
const MAX_CONTENT_SEGMENTS: usize = 120_000;
const QUANT: f64 = 10.0; // 0.1 pt dedupe grid (matches snapContent.ts)
const MAX_FORM_DEPTH: usize = 16;

// ------------------------------------------------------------------ Geometry & PDF helpers

fn deref<'a>(doc: &'a Document, obj: &'a Object) -> &'a Object {
    match obj {
        Object::Reference(id) => doc.objects.get(id).unwrap_or(obj),
        _ => obj,
    }
}

fn as_num(obj: &Object) -> Option<f64> {
    match obj {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(f) => Some(*f as f64),
        _ => None,
    }
}

fn read_rect(doc: &Document, obj: &Object) -> Option<[f64; 4]> {
    let arr = deref(doc, obj).as_array().ok()?;
    if arr.len() < 4 {
        return None;
    }
    let x0 = as_num(deref(doc, &arr[0]))?;
    let y0 = as_num(deref(doc, &arr[1]))?;
    let x1 = as_num(deref(doc, &arr[2]))?;
    let y1 = as_num(deref(doc, &arr[3]))?;
    Some([x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)])
}

fn inherited_page_box(doc: &Document, page_id: ObjectId) -> [f64; 4] {
    let mut cur = Some(page_id);
    for _ in 0..32 {
        let Some(id) = cur else { break };
        let Ok(d) = doc.get_dictionary(id) else { break };
        if let Ok(obj) = d.get(b"CropBox") {
            if let Some(r) = read_rect(doc, obj) {
                return r;
            }
        }
        cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    let mut cur = Some(page_id);
    for _ in 0..32 {
        let Some(id) = cur else { break };
        let Ok(d) = doc.get_dictionary(id) else { break };
        if let Ok(obj) = d.get(b"MediaBox") {
            if let Some(r) = read_rect(doc, obj) {
                return r;
            }
        }
        cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    [0.0, 0.0, 612.0, 792.0]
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

fn inherited_resources(doc: &Document, page_id: ObjectId) -> Option<Dictionary> {
    let mut cur = Some(page_id);
    for _ in 0..32 {
        let Some(id) = cur else { break };
        let Ok(d) = doc.get_dictionary(id) else { break };
        if let Ok(res) = d.get(b"Resources") {
            if let Ok(rd) = deref(doc, res).as_dict() {
                return Some(rd.clone());
            }
        }
        cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    None
}

/// Exact PDF user-space (y-up) → view-space (top-left, y-down, `/Rotate` applied)
/// affine transform matrix matching `pdf.js`'s `page.getViewport({ scale: 1 }).transform`.
fn view_transform(bx: [f64; 4], rot: i32) -> [f64; 6] {
    let [x0, y0, x1, y1] = bx;
    match rot.rem_euclid(360) {
        90 => [0.0, 1.0, 1.0, 0.0, -y0, -x0],
        180 => [-1.0, 0.0, 0.0, 1.0, x1, -y0],
        270 => [0.0, -1.0, -1.0, 0.0, y1, x1],
        _ => [1.0, 0.0, 0.0, -1.0, -x0, y1],
    }
}

#[inline]
fn mul(m1: [f64; 6], m2: [f64; 6]) -> [f64; 6] {
    [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ]
}

#[inline]
fn apply(m: [f64; 6], x: f64, y: f64) -> (f64, f64) {
    (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])
}

fn lookup_xobject(doc: &Document, res: &Dictionary, name: &[u8]) -> Option<ObjectId> {
    let xobjs = res.get(b"XObject").ok().and_then(|o| deref(doc, o).as_dict().ok())?;
    xobjs.get(name).ok().and_then(|o| o.as_reference().ok())
}

fn form_matrix(doc: &Document, dict: &Dictionary) -> Option<[f64; 6]> {
    let arr = dict.get(b"Matrix").ok().and_then(|o| deref(doc, o).as_array().ok())?;
    if arr.len() < 6 {
        return None;
    }
    Some([
        as_num(deref(doc, &arr[0]))?,
        as_num(deref(doc, &arr[1]))?,
        as_num(deref(doc, &arr[2]))?,
        as_num(deref(doc, &arr[3]))?,
        as_num(deref(doc, &arr[4]))?,
        as_num(deref(doc, &arr[5]))?,
    ])
}

fn page_id_at(doc: &Document, page_index: u32) -> Result<ObjectId, String> {
    let pages = doc.get_pages();
    pages
        .get(&(page_index + 1))
        .copied()
        .ok_or_else(|| format!("page {} out of range ({} pages)", page_index, pages.len()))
}

/// Run `f` against the cached or freshly parsed `lopdf::Document` off the async
/// executor (`spawn_blocking`), sharing `DocCache` with content/erase/snapshot tools.
async fn with_document_async<T, F>(
    cache: &DocCache,
    doc_key: &str,
    f: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&Document) -> Result<T, String> + Send + 'static,
{
    let cached = cache.take(doc_key);
    let key_owned = doc_key.to_string();
    let (doc_opt, res) = tauri::async_runtime::spawn_blocking(move || {
        let doc = match cached {
            Some(d) => d,
            None => {
                let bytes = match render::doc_bytes_blocking(&key_owned) {
                    Ok(b) => b,
                    Err(e) => return (None, Err(e)),
                };
                match load_pdf_mem(&bytes) {
                    Ok(d) if !d.is_encrypted() => d,
                    Ok(_) => return (None, Err("encrypted PDF requires pdf.js fallback".into())),
                    Err(e) => return (None, Err(format!("parse pdf: {e}"))),
                }
            }
        };
        let out = f(&doc);
        (Some(doc), out)
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Some(doc) = doc_opt {
        cache.put(doc_key, doc);
    }
    res
}

// ------------------------------------------------------------------ 1. Content Snapping

struct SnapCollector {
    pts: Vec<f32>,
    segs: Vec<f32>,
    seen: HashSet<i64>,
    pts_trunc: bool,
    segs_trunc: bool,
    // Pending path buffer: only flushed on paint operators (`S/s/f/F/f*/B/B*/b/b*`),
    // discarded on clipping-only `n` so invisible clip boxes never become snap targets.
    pend_pts: Vec<(f64, f64)>,
    pend_segs: Vec<(f64, f64, f64, f64)>,
    cur: Option<(f64, f64)>,
    sub: Option<(f64, f64)>,
}

impl SnapCollector {
    fn new() -> Self {
        Self {
            pts: Vec::with_capacity(4096),
            segs: Vec::with_capacity(4096),
            seen: HashSet::with_capacity(2048),
            pts_trunc: false,
            segs_trunc: false,
            pend_pts: Vec::with_capacity(64),
            pend_segs: Vec::with_capacity(64),
            cur: None,
            sub: None,
        }
    }

    #[inline]
    fn push_pt(&mut self, px: f64, py: f64) {
        if !px.is_finite() || !py.is_finite() {
            return;
        }
        self.pend_pts.push((px, py));
    }

    #[inline]
    fn push_edge(&mut self, a: Option<(f64, f64)>, b: (f64, f64)) {
        let Some((ax, ay)) = a else { return };
        if !ax.is_finite() || !ay.is_finite() || !b.0.is_finite() || !b.1.is_finite() {
            return;
        }
        if (ax - b.0).abs() < 1e-6 && (ay - b.1).abs() < 1e-6 {
            return;
        }
        self.pend_segs.push((ax, ay, b.0, b.1));
    }

    fn flush_paint(&mut self, close_first: bool) {
        if close_first {
            if let (Some(c), Some(s)) = (self.cur, self.sub) {
                self.push_edge(Some(c), s);
            }
        }
        for &(px, py) in &self.pend_pts {
            if self.pts_trunc {
                break;
            }
            let qx = (px * QUANT).round() as i64;
            let qy = (py * QUANT).round() as i64;
            let key = qx.wrapping_mul(4_000_000).wrapping_add(qy);
            if self.seen.insert(key) {
                self.pts.push(px as f32);
                self.pts.push(py as f32);
                if self.pts.len() >= MAX_CONTENT_POINTS * 2 {
                    self.pts_trunc = true;
                }
            }
        }
        for &(ax, ay, bx, by) in &self.pend_segs {
            if self.segs_trunc {
                break;
            }
            self.segs.push(ax as f32);
            self.segs.push(ay as f32);
            self.segs.push(bx as f32);
            self.segs.push(by as f32);
            if self.segs.len() >= MAX_CONTENT_SEGMENTS * 4 {
                self.segs_trunc = true;
            }
        }
        self.clear_path();
    }

    fn clear_path(&mut self) {
        self.pend_pts.clear();
        self.pend_segs.clear();
        self.cur = None;
        self.sub = None;
    }

    fn walk_stream(
        &mut self,
        doc: &Document,
        stream_bytes: &[u8],
        res: Option<&Dictionary>,
        mut ctm: [f64; 6],
        depth: usize,
    ) {
        if depth > MAX_FORM_DEPTH || (self.pts_trunc && self.segs_trunc) {
            return;
        }
        let Ok(content) = Content::decode(stream_bytes) else {
            return;
        };
        let mut stack: Vec<[f64; 6]> = Vec::new();

        for op in &content.operations {
            if self.pts_trunc && self.segs_trunc {
                break;
            }
            match op.operator.as_str() {
                "q" => stack.push(ctm),
                "Q" => {
                    if let Some(prev) = stack.pop() {
                        ctm = prev;
                    }
                }
                "cm" if op.operands.len() >= 6 => {
                    if let (Some(a), Some(b), Some(c), Some(d), Some(e), Some(f)) = (
                        as_num(&op.operands[0]),
                        as_num(&op.operands[1]),
                        as_num(&op.operands[2]),
                        as_num(&op.operands[3]),
                        as_num(&op.operands[4]),
                        as_num(&op.operands[5]),
                    ) {
                        ctm = mul(ctm, [a, b, c, d, e, f]);
                    }
                }
                "m" if op.operands.len() >= 2 => {
                    if let (Some(x), Some(y)) = (as_num(&op.operands[0]), as_num(&op.operands[1])) {
                        let p = apply(ctm, x, y);
                        self.push_pt(p.0, p.1);
                        self.cur = Some(p);
                        self.sub = Some(p);
                    }
                }
                "l" if op.operands.len() >= 2 => {
                    if let (Some(x), Some(y)) = (as_num(&op.operands[0]), as_num(&op.operands[1])) {
                        let to = apply(ctm, x, y);
                        self.push_pt(to.0, to.1);
                        self.push_edge(self.cur, to);
                        self.cur = Some(to);
                    }
                }
                "c" if op.operands.len() >= 6 => {
                    if let (Some(x), Some(y)) = (as_num(&op.operands[4]), as_num(&op.operands[5])) {
                        let to = apply(ctm, x, y);
                        self.push_pt(to.0, to.1);
                        self.push_edge(self.cur, to);
                        self.cur = Some(to);
                    }
                }
                "v" | "y" if op.operands.len() >= 4 => {
                    if let (Some(x), Some(y)) = (as_num(&op.operands[2]), as_num(&op.operands[3])) {
                        let to = apply(ctm, x, y);
                        self.push_pt(to.0, to.1);
                        self.push_edge(self.cur, to);
                        self.cur = Some(to);
                    }
                }
                "h" => {
                    if let (Some(c), Some(s)) = (self.cur, self.sub) {
                        self.push_edge(Some(c), s);
                        self.cur = Some(s);
                    }
                }
                "re" if op.operands.len() >= 4 => {
                    if let (Some(x), Some(y), Some(w), Some(h)) = (
                        as_num(&op.operands[0]),
                        as_num(&op.operands[1]),
                        as_num(&op.operands[2]),
                        as_num(&op.operands[3]),
                    ) {
                        let c0 = apply(ctm, x, y);
                        let c1 = apply(ctm, x + w, y);
                        let c2 = apply(ctm, x + w, y + h);
                        let c3 = apply(ctm, x, y + h);
                        self.push_pt(c0.0, c0.1);
                        self.push_pt(c1.0, c1.1);
                        self.push_pt(c2.0, c2.1);
                        self.push_pt(c3.0, c3.1);
                        self.push_edge(Some(c0), c1);
                        self.push_edge(Some(c1), c2);
                        self.push_edge(Some(c2), c3);
                        self.push_edge(Some(c3), c0);
                        self.cur = None;
                        self.sub = None;
                    }
                }
                "S" | "f" | "F" | "f*" | "B" | "B*" => self.flush_paint(false),
                "s" | "b" | "b*" => self.flush_paint(true),
                "n" => self.clear_path(),
                "Do" if !op.operands.is_empty() => {
                    let Some(rdict) = res else { continue };
                    let Ok(name) = op.operands[0].as_name() else { continue };
                    let Some(xid) = lookup_xobject(doc, rdict, name) else { continue };
                    let Ok(stream) = doc.get_object(xid).and_then(|o| o.as_stream()) else { continue };
                    let is_form = stream
                        .dict
                        .get(b"Subtype")
                        .ok()
                        .and_then(|o| deref(doc, o).as_name().ok())
                        == Some(b"Form");
                    if !is_form {
                        continue;
                    }
                    let form_ctm = match form_matrix(doc, &stream.dict) {
                        Some(fm) => mul(ctm, fm),
                        None => ctm,
                    };
                    let form_res = stream
                        .dict
                        .get(b"Resources")
                        .ok()
                        .and_then(|o| deref(doc, o).as_dict().ok())
                        .or(res);
                    let decoded = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
                    let saved_cur = self.cur;
                    let saved_sub = self.sub;
                    self.clear_path();
                    self.walk_stream(doc, &decoded, form_res, form_ctm, depth + 1);
                    self.clear_path();
                    self.cur = saved_cur;
                    self.sub = saved_sub;
                }
                _ => {}
            }
        }
    }

    /// Encode as compact binary payload:
    /// `[num_pts: u32 LE][num_segs: u32 LE][pts_trunc: u8][segs_trunc: u8][0, 0][pts: f32*2*N][segs: f32*4*M]`
    fn into_binary(self) -> Vec<u8> {
        let num_pts = (self.pts.len() / 2) as u32;
        let num_segs = (self.segs.len() / 4) as u32;
        let mut out = Vec::with_capacity(12 + (self.pts.len() + self.segs.len()) * 4);
        out.extend_from_slice(&num_pts.to_le_bytes());
        out.extend_from_slice(&num_segs.to_le_bytes());
        out.push(u8::from(self.pts_trunc));
        out.push(u8::from(self.segs_trunc));
        out.push(0);
        out.push(0);
        for v in self.pts {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for v in self.segs {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    }
}

pub fn extract_content_snap_from_doc(doc: &Document, page_index: u32) -> Result<Vec<u8>, String> {
    let pid = page_id_at(doc, page_index)?;
    let bx = inherited_page_box(doc, pid);
    let rot = inherited_rotate(doc, pid);
    let res = inherited_resources(doc, pid);
    let stream_bytes = doc.get_page_content(pid).unwrap_or_default();

    let mut collector = SnapCollector::new();
    collector.walk_stream(doc, &stream_bytes, res.as_ref(), view_transform(bx, rot), 0);
    Ok(collector.into_binary())
}

// ------------------------------------------------------------------ 2. Dark Mode Photo Quads

#[derive(Debug, Clone, Copy, Serialize)]
pub struct NativePoint {
    pub x: f64,
    pub y: f64,
}

pub type NativePhotoQuad = [NativePoint; 4];

/// Returns true if an image XObject is a uniform constant-colour rectangle
/// (e.g. BIM's hundreds of solid-white `RGB(254,254,254)` background tiles).
/// Such tiles must NOT be preserved in Workspace Dark Mode or they punch bright
/// white rectangles through the dark page background.
fn is_uniform_solid_image(doc: &Document, img_id: ObjectId) -> bool {
    let Ok(stream) = doc.get_object(img_id).and_then(|o| o.as_stream()) else {
        return false;
    };
    let d = &stream.dict;
    let bpc = d.get(b"BitsPerComponent").ok().and_then(|o| deref(doc, o).as_i64().ok()).unwrap_or(8);
    if bpc != 8 {
        return false;
    }
    let cs = d.get(b"ColorSpace").ok().and_then(|o| deref(doc, o).as_name().ok());
    let spp = match cs {
        Some(b"DeviceRGB") => 3usize,
        Some(b"DeviceGray") => 1usize,
        _ => return false,
    };

    // Fast filter classification (handle raw, Flate, DCT).
    let filter_name = match d.get(b"Filter").ok().map(|o| deref(doc, o)) {
        None => None,
        Some(Object::Name(n)) => Some(n.as_slice()),
        Some(Object::Array(a)) if a.len() == 1 => deref(doc, &a[0]).as_name().ok(),
        _ => return false,
    };

    let raw_storage: Vec<u8>;
    let pixels: &[u8] = match filter_name {
        None => &stream.content,
        Some(b"FlateDecode") => {
            // Skip huge Flate photos (> 24MB compressed) quickly.
            if stream.content.len() > 24 * 1024 * 1024 {
                return false;
            }
            let mut dec = flate2::read::ZlibDecoder::new(stream.content.as_slice());
            let mut buf = Vec::new();
            if dec.read_to_end(&mut buf).is_err() {
                return false;
            }
            raw_storage = buf;
            &raw_storage
        }
        Some(b"DCTDecode") => {
            // Solid JPEGs compress to just a few KB even at multi-thousand pixels;
            // skip textured photo/3D-render JPEGs immediately without decoding!
            if stream.content.len() > 28 * 1024 {
                return false;
            }
            let Ok(img) = image::load_from_memory_with_format(&stream.content, ImageFormat::Jpeg) else {
                return false;
            };
            raw_storage = if spp == 1 {
                img.to_luma8().into_raw()
            } else {
                img.to_rgb8().into_raw()
            };
            &raw_storage
        }
        _ => return false,
    };

    if pixels.len() < spp {
        return false;
    }
    let first = &pixels[..spp];
    // Sample stride for huge images, then full check only if sample matches.
    let n_px = pixels.len() / spp;
    let step = (n_px / 512).max(1);
    for idx in (0..n_px).step_by(step) {
        let p = &pixels[idx * spp..(idx + 1) * spp];
        for c in 0..spp {
            if p[c].abs_diff(first[c]) > 2 {
                return false;
            }
        }
    }
    for p in pixels.chunks_exact(spp) {
        for c in 0..spp {
            if p[c].abs_diff(first[c]) > 2 {
                return false;
            }
        }
    }
    true
}

struct PhotoWalker<'a> {
    quads: Vec<NativePhotoQuad>,
    /// Cache per image ObjectId: `true` = keep as photo, `false` = skip (mask or uniform solid).
    img_keep_cache: HashMap<ObjectId, bool>,
    /// Pre-classified solid/non-solid image IDs shared from `render.rs` (zero re-decode!).
    solid_cache: Option<&'a crate::render::ImageSolidCache>,
}

impl<'a> PhotoWalker<'a> {
    fn new(solid_cache: Option<&'a crate::render::ImageSolidCache>) -> Self {
        Self {
            quads: Vec::new(),
            img_keep_cache: HashMap::new(),
            solid_cache,
        }
    }

    fn push_unit_quad(&mut self, ctm: [f64; 6]) {
        let (x0, y0) = apply(ctm, 0.0, 0.0);
        let (x1, y1) = apply(ctm, 1.0, 0.0);
        let (x2, y2) = apply(ctm, 1.0, 1.0);
        let (x3, y3) = apply(ctm, 0.0, 1.0);
        if ![x0, y0, x1, y1, x2, y2, x3, y3].iter().all(|v| v.is_finite()) {
            return;
        }
        let w = (x1 - x0).hypot(y1 - y0);
        let h = (x3 - x0).hypot(y3 - y0);
        if w < 6.0 || h < 6.0 {
            return;
        }
        self.quads.push([
            NativePoint { x: x0, y: y0 },
            NativePoint { x: x1, y: y1 },
            NativePoint { x: x2, y: y2 },
            NativePoint { x: x3, y: y3 },
        ]);
    }

    fn walk_stream(
        &mut self,
        doc: &Document,
        stream_bytes: &[u8],
        res: Option<&Dictionary>,
        mut ctm: [f64; 6],
        depth: usize,
    ) {
        if depth > MAX_FORM_DEPTH {
            return;
        }
        let Ok(content) = Content::decode(stream_bytes) else {
            return;
        };
        let mut stack: Vec<[f64; 6]> = Vec::new();
        for op in &content.operations {
            match op.operator.as_str() {
                "q" => stack.push(ctm),
                "Q" => {
                    if let Some(prev) = stack.pop() {
                        ctm = prev;
                    }
                }
                "cm" if op.operands.len() >= 6 => {
                    if let (Some(a), Some(b), Some(c), Some(d), Some(e), Some(f)) = (
                        as_num(&op.operands[0]),
                        as_num(&op.operands[1]),
                        as_num(&op.operands[2]),
                        as_num(&op.operands[3]),
                        as_num(&op.operands[4]),
                        as_num(&op.operands[5]),
                    ) {
                        ctm = mul(ctm, [a, b, c, d, e, f]);
                    }
                }
                "Do" if !op.operands.is_empty() => {
                    let Some(rdict) = res else { continue };
                    let Ok(name) = op.operands[0].as_name() else { continue };
                    let Some(xid) = lookup_xobject(doc, rdict, name) else { continue };
                    let Ok(stream) = doc.get_object(xid).and_then(|o| o.as_stream()) else { continue };
                    let subtype = stream
                        .dict
                        .get(b"Subtype")
                        .ok()
                        .and_then(|o| deref(doc, o).as_name().ok());
                    match subtype {
                        Some(b"Form") => {
                            let form_ctm = match form_matrix(doc, &stream.dict) {
                                Some(fm) => mul(ctm, fm),
                                None => ctm,
                            };
                            let form_res = stream
                                .dict
                                .get(b"Resources")
                                .ok()
                                .and_then(|o| deref(doc, o).as_dict().ok())
                                .or(res);
                            let decoded = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
                            self.walk_stream(doc, &decoded, form_res, form_ctm, depth + 1);
                        }
                        Some(b"Image") => {
                            let solid_cache = self.solid_cache;
                            let keep = *self.img_keep_cache.entry(xid).or_insert_with(|| {
                                let is_mask = stream
                                    .dict
                                    .get(b"ImageMask")
                                    .ok()
                                    .and_then(|o| deref(doc, o).as_bool().ok())
                                    .unwrap_or(false);
                                if is_mask {
                                    return false;
                                }
                                if let Some(sc) = solid_cache {
                                    if sc.solid_ids.contains(&xid) {
                                        return false;
                                    }
                                    if sc.non_solid_ids.contains(&xid) {
                                        return true;
                                    }
                                }
                                !is_uniform_solid_image(doc, xid)
                            });
                            if keep {
                                self.push_unit_quad(ctm);
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
    }
}

pub fn extract_photo_quads_from_doc(doc: &Document, page_index: u32) -> Result<Vec<NativePhotoQuad>, String> {
    extract_photo_quads_from_doc_with_cache(doc, page_index, None)
}

pub fn extract_photo_quads_from_doc_with_cache(
    doc: &Document,
    page_index: u32,
    solid_cache: Option<&crate::render::ImageSolidCache>,
) -> Result<Vec<NativePhotoQuad>, String> {
    let pid = page_id_at(doc, page_index)?;
    let bx = inherited_page_box(doc, pid);
    let rot = inherited_rotate(doc, pid);
    let res = inherited_resources(doc, pid);
    let stream_bytes = doc.get_page_content(pid).unwrap_or_default();

    let mut walker = PhotoWalker::new(solid_cache);
    walker.walk_stream(doc, &stream_bytes, res.as_ref(), view_transform(bx, rot), 0);
    Ok(walker.quads)
}

// ------------------------------------------------------------------ Tauri commands

/// Extract vector snap anchor points & edges for `page` in displayed view space.
/// Returns compact binary: `[num_pts: u32][num_segs: u32][pts_trunc: u8][segs_trunc: u8][0, 0][pts: f32*2*N][segs: f32*4*M]`.
#[tauri::command]
pub async fn extract_content_snap(
    cache: tauri::State<'_, DocCache>,
    key: String,
    page: u32,
) -> Result<tauri::ipc::Response, String> {
    let bytes = with_document_async(&cache, &key, move |doc| extract_content_snap_from_doc(doc, page)).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Extract view-space photo quads for Workspace Dark Mode ("preserve photographs"),
/// excluding 1-bit stencil masks, tiny spacers, and uniform solid-colour CAD background tiles.
#[tauri::command]
pub async fn extract_photo_quads(
    cache: tauri::State<'_, DocCache>,
    key: String,
    page: u32,
) -> Result<Vec<NativePhotoQuad>, String> {
    let solid_cache = crate::render::image_solid_cache_for(&key);
    with_document_async(&cache, &key, move |doc| {
        extract_photo_quads_from_doc_with_cache(doc, page, solid_cache.as_deref())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::content::Operation;
    use lopdf::{dictionary, Stream};

    #[test]
    fn content_snap_extracts_rotated_form_and_skips_clip_rects() {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();

        // Form XObject drawing a line (0,0) -> (50,0) translated by (10,20)
        let form_ops = Content {
            operations: vec![
                Operation::new("m", vec![0.into(), 0.into()]),
                Operation::new("l", vec![50.into(), 0.into()]),
                Operation::new("S", vec![]),
            ],
        };
        let form_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "BBox" => vec![0.into(), 0.into(), 100.into(), 100.into()],
                "Matrix" => vec![1.into(), 0.into(), 0.into(), 1.into(), 10.into(), 20.into()],
            },
            form_ops.encode().unwrap(),
        ));

        // Page 0: 400x300, rot 0. Has a clipping rect (must be skipped!), a stroked rect, and the Form XObject.
        let ops = Content {
            operations: vec![
                // Clipping path (ends with W n -> NOT painted!)
                Operation::new("re", vec![0.into(), 0.into(), 400.into(), 300.into()]),
                Operation::new("W", vec![]),
                Operation::new("n", vec![]),
                // Painted rect [100, 50, +80, +40] -> PDF corners (100,50)..(180,90) -> view (100,210)..(180,250)
                Operation::new("re", vec![100.into(), 50.into(), 80.into(), 40.into()]),
                Operation::new("S", vec![]),
                // Form XObject -> PDF (10,20)-(60,20) -> view (10,280)-(60,280)
                Operation::new("Do", vec!["Fm1".into()]),
            ],
        };
        let c_id = doc.add_object(Stream::new(dictionary! {}, ops.encode().unwrap()));
        let p0 = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 400.into(), 300.into()],
            "Contents" => c_id,
            "Resources" => dictionary! {
                "XObject" => dictionary! { "Fm1" => form_id },
            },
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![p0.into()],
                "Count" => 1,
            }),
        );
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);

        let bin = extract_content_snap_from_doc(&doc, 0).expect("snap");
        let n_pts = u32::from_le_bytes(bin[0..4].try_into().unwrap()) as usize;
        let n_segs = u32::from_le_bytes(bin[4..8].try_into().unwrap()) as usize;
        // 4 rect corners + 2 form endpoints = 6 points (clip rect corners excluded!)
        assert_eq!(n_pts, 6, "expected 6 snap points (clip rect excluded)");
        // 4 rect edges + 1 form edge = 5 segments
        assert_eq!(n_segs, 5, "expected 5 snap edges");
        let mut pts = Vec::new();
        for i in 0..n_pts {
            let off = 12 + i * 8;
            let x = f32::from_le_bytes(bin[off..off + 4].try_into().unwrap());
            let y = f32::from_le_bytes(bin[off + 4..off + 8].try_into().unwrap());
            pts.push((x, y));
        }
        assert!(pts.iter().any(|&(x, y)| (x - 100.0).abs() < 0.1 && (y - 210.0).abs() < 0.1));
        assert!(pts.iter().any(|&(x, y)| (x - 10.0).abs() < 0.1 && (y - 280.0).abs() < 0.1));
        assert!(pts.iter().any(|&(x, y)| (x - 60.0).abs() < 0.1 && (y - 280.0).abs() < 0.1));
        // Clip corner (0, 0) must NOT be present
        assert!(!pts.iter().any(|&(x, y)| x.abs() < 0.1 && y.abs() < 0.1));
    }

    #[test]
    fn photo_quads_keeps_real_photos_and_excludes_solid_bim_tiles_and_masks() {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();

        // 1. Solid white 4x4 RGB image (like BIM background tile) -> MUST BE SKIPPED
        let solid_img = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 4,
                "Height" => 4,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8,
            },
            vec![254u8; 4 * 4 * 3],
        ));
        // 2. Real patterned 4x4 RGB photo -> MUST BE KEPT
        let mut photo_px = Vec::with_capacity(4 * 4 * 3);
        for i in 0..16u8 {
            photo_px.extend_from_slice(&[i * 16, 255 - i * 16, 80]);
        }
        let real_img = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 4,
                "Height" => 4,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8,
            },
            photo_px,
        ));
        // 3. 1-bit stencil ImageMask -> MUST BE SKIPPED
        let mask_img = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 8,
                "Height" => 8,
                "ImageMask" => true,
                "BitsPerComponent" => 1,
            },
            vec![0xAAu8; 8],
        ));

        let ops = Content {
            operations: vec![
                Operation::new("q", vec![]),
                Operation::new("cm", vec![200.into(), 0.into(), 0.into(), 150.into(), 0.into(), 0.into()]),
                Operation::new("Do", vec!["ImSolid".into()]),
                Operation::new("Q", vec![]),
                Operation::new("q", vec![]),
                Operation::new("cm", vec![100.into(), 0.into(), 0.into(), 80.into(), 50.into(), 20.into()]),
                Operation::new("Do", vec!["ImPhoto".into()]),
                Operation::new("Q", vec![]),
                Operation::new("q", vec![]),
                Operation::new("cm", vec![100.into(), 0.into(), 0.into(), 80.into(), 200.into(), 20.into()]),
                Operation::new("Do", vec!["ImMask".into()]),
                Operation::new("Q", vec![]),
            ],
        };
        let c_id = doc.add_object(Stream::new(dictionary! {}, ops.encode().unwrap()));
        let p0 = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 400.into(), 300.into()],
            "Contents" => c_id,
            "Resources" => dictionary! {
                "XObject" => dictionary! {
                    "ImSolid" => solid_img,
                    "ImPhoto" => real_img,
                    "ImMask" => mask_img,
                },
            },
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![p0.into()],
                "Count" => 1,
            }),
        );
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);

        let quads = extract_photo_quads_from_doc(&doc, 0).expect("photo quads");
        assert_eq!(quads.len(), 1, "only real photo should remain");
        // PDF rect [50..150, 20..100] on 400x300 rot 0 -> view x in [50..150], y in [200..280]
        let xs: Vec<f64> = quads[0].iter().map(|p| p.x).collect();
        let ys: Vec<f64> = quads[0].iter().map(|p| p.y).collect();
        assert!((xs.iter().copied().fold(f64::INFINITY, f64::min) - 50.0).abs() < 0.1);
        assert!((xs.iter().copied().fold(f64::NEG_INFINITY, f64::max) - 150.0).abs() < 0.1);
        assert!((ys.iter().copied().fold(f64::INFINITY, f64::min) - 200.0).abs() < 0.1);
        assert!((ys.iter().copied().fold(f64::NEG_INFINITY, f64::max) - 280.0).abs() < 0.1);
    }
}
