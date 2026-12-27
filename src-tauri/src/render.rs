//! Page rasterisation with PDFium, off the web view's main thread.
//!
//! The viewport used to draw every tile with pdf.js, which renders on the web
//! view's main thread — the same thread that handles input, layout and React.
//! pdf.js also cannot cull: each tile re-executes the page's whole content
//! stream and clips the result, so a screenful of tiles on a dense drawing is
//! a screenful of full-page passes, during which the window cannot respond.
//! On WebKitGTK, whose JavaScript and canvas are the slowest of the three
//! engines, that is what made the app unusable on Linux.
//!
//! PDFium (the engine inside Chrome) is native, skips objects whose bounds
//! miss the region being drawn, and runs here on a thread of its own, so the
//! window stays responsive however long a tile takes.
//!
//! # Threading & Cancellation
//!
//! PDFium is **not thread-safe**: one process may run one PDFium call at a time.
//! Everything that touches it — the library handle, every open document, every
//! loaded page — therefore lives on one dedicated thread and is reached through
//! a shared priority queue (`QueueState` + `Condvar`). Control messages
//! (`Open`, `Close`, `AttachOpt`) always run ahead of tiles, tiles drain lowest
//! priority first (base fallback → center visible tiles → outer tiles), and
//! every tile carries a per-`(doc, page)` generation token so zooming or
//! panning away drops superseded queued tiles before PDFium ever touches them.
//!
//! # Display-Only Raster Accelerator
//!
//! CAD / BIM exporters (notably BIM sheets containing shaded 3D views) often
//! rasterise an entire A1 sheet into hundreds of 600-DPI JPEGs — most of them
//! solid near-white background tiles — and attach a full-resolution JPEG
//! `/SMask` to every single one, plus multi-thousand-pixel logos. PDFium
//! decodes and CPU-resamples every intersecting image + `/SMask` on every tile
//! render, turning a ~15ms render into a ~1,000ms stall.
//!
//! Strictly inside this module's in-memory display copy (never touching saved,
//! exported, flattened or printed bytes), a background worker analyses heavy
//! image documents once on open and builds up to two accelerated `FPDF_DOCUMENT`
//! handles:
//!
//! 1. **Full-res optimised**: collapses uniform constant-colour images to 1×1
//!    raw pixels (mathematically identical at any zoom) and drops/collapses
//!    uniform constant `/SMask`s. Non-uniform images keep 100% native pixels.
//! 2. **Mipmap proxy** (used at scales `<= MIP_MAX_SCALE`): pre-downsamples
//!    heavily oversampled images (e.g. 600–833 DPI rasters) once with a proper
//!    anti-aliased filter to `MIP_DENSITY` px/pt (`3.0` px/pt = 216 DPI) and
//!    stores them as uncompressed raw pixels in RAM (capped at `MIP_MEM_BUDGET`).
//!    Vectors and text stay 100% vector, low/medium zooms get cleaner
//!    anti-aliasing and 20×–60× faster renders, and deep zooms seamlessly switch
//!    to the full-res handle.
//!
//! # Coordinates
//!
//! A tile is asked for exactly as `tileCache.ts` asks pdf.js for one: the page
//! as displayed (CropBox, `/Rotate` applied, top-left origin, y down, one unit
//! per point), scaled by `scale` device px per point, and the `w`×`h` px
//! window of that starting at (`x`, `y`). `FPDF_RenderPageBitmapWithMatrix`
//! starts from exactly that space — PDFium's display matrix for the page,
//! which already accounts for the box origin and the rotation — so the matrix
//! passed is only the scale and the offset. Nothing here converts by hand.
//!
//! # When PDFium is missing
//!
//! The library is a separate shared object shipped beside the app. If it
//! cannot be found or loaded, `render_status` says so and the frontend keeps
//! rendering with pdf.js — slower, never broken.

use crate::pdf::{doc_to_bytes, load_pdf_mem};
use crate::render_pool::{open_lazy_file_doc, LazyFileBacking, SharedDoc, WorkerClient};
use crate::render_query::{
    automark_regions_doc, batch_link_scan_doc, encode_rgba_jpeg, extract_doc_info, extract_doc_info_fast,
    extract_doc_info_parts, extract_page_box, extract_page_links, extract_page_text_boxes, page_text_char_counts_doc,
    read_bookmarks, render_file_preview_rgba, render_snapshot_preview_rgba, rewrite_ocg_visibility,
    search_document_pages,
    NativeBatchLinkMatch, NativeBatchLinkTarget, NativeBookmark, NativeDocInfo, NativeLinkBox, NativeOcg,
    NativePageBox, NativeRect, NativeSearchHit, NativeTextBox,
};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use image::imageops::FilterType;
use image::ImageFormat;
use lopdf::content::Content;
use lopdf::{Dictionary, Document, Object, ObjectId, Stream};
use pdfium_render::prelude::{
    Pdfium, PdfiumLibraryBindings, FPDF_BITMAP, FPDF_DOCUMENT, FPDF_FORMFILLINFO, FPDF_FORMHANDLE,
    FPDF_PAGE, FS_MATRIX, FS_RECTF, FS_SIZEF,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::c_void;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

// fpdfview.h — not re-exported by pdfium-render's prelude
const FPDF_ANNOT: i32 = 0x01;
const FPDF_REVERSE_BYTE_ORDER: i32 = 0x10;
const FPDF_BITMAP_BGRA: i32 = 4;
const FPDF_ERR_PASSWORD: u64 = 4;

/// Sentinel error returned when a queued tile was superseded by a newer zoom/scroll.
pub const CANCELLED_ERR: &str = "cancelled";

/// Loaded pages kept per `FPDF_DOCUMENT`. Loading a page parses its content
/// stream, which on a dense CAD sheet is most of the cost of a tile; keeping 8
/// pages hot makes flipping back and forth across nearby sheets instant.
const PAGES_PER_DOC: usize = 8;

/// Largest tile accepted, per side. The frontend asks for 2048; anything far
/// beyond that is a bug, and a bitmap that size is a quarter-gigabyte.
const MAX_TILE_PX: u32 = 8192;

/// Target pixel density (device px per PDF point) for the display mipmap proxy.
/// 3.0 px/pt (= 216 DPI) keeps >= 1.05x source oversampling up to `MIP_MAX_SCALE`.
const MIP_DENSITY: f64 = 3.0;

/// Scales at or below this (device px per PDF point) route to the mipmap proxy
/// when available (covers up to 285% zoom at 1x DPR and 142% at 2x Retina).
const MIP_MAX_SCALE: f32 = 2.85;

/// Cap on raw uncompressed mipmap pixel storage per document (bytes in RAM).
/// Images beyond this budget are fast-Flate compressed so huge scanned sets
/// never blow up memory.
const MIP_RAW_BUDGET: usize = 64 * 1024 * 1024;

/// Maximum disk space used by cached display-optimised PDFs (`~/.foenixPDF/cache/display-opt`).
const DISPLAY_OPT_CACHE_MAX_BYTES: u64 = 256 * 1024 * 1024;
/// Minimum source PDF byte size to persist in the on-disk display cache.
const DISPLAY_OPT_CACHE_MIN_INPUT: usize = 512 * 1024;
/// Binary header magic for cached display-optimised bundles (bump to invalidate old caches).
const DISPLAY_OPT_CACHE_MAGIC: &[u8; 8] = b"FXOPT002";

/// Skip display-PDF optimisation on files larger than this.
const OPT_MAX_INPUT_BYTES: usize = 96 * 1024 * 1024;

/// Cap when a warm `.fxopt` disk cache entry already exists (~5–15 ms read) so
/// Tile 1 lands straight on the optimised handle with negligible wait.
const OPT_CACHE_HIT_WAIT: Duration = Duration::from_millis(45);

/// Cap when a cold document shows clear BIM-style raster explosion (dozens of
/// JPEGs / many soft masks) and is small enough for `lopdf` to finish inside
/// this window. All other PDFs render Tile 1 with 0 ms wait while the optimiser
/// runs asynchronously in the background.
const OPT_COLD_HEAVY_WAIT: Duration = Duration::from_millis(160);
const OPT_COLD_WAIT_MAX_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPrefetchHint {
    pub avail_w: f32,
    pub avail_h: f32,
    pub dpr: f32,
    pub sharpen: bool,
}

pub enum OpenFastOutcome {
    Opened { info: NativeDocInfo, byte_length: usize },
    Locked { byte_length: usize },
}

enum DocBytesReply {
    Mem(Arc<Vec<u8>>),
    Disk(PathBuf),
}

struct RenderedTile {
    px: Vec<u8>,
    already_sharpened: bool,
}

/// In-flight or completed speculative Page 0 render launched inside
/// `open_pdf_fast` so Page 0 rasterises in parallel while React mounts.
struct SpecSlot {
    scale: f32,
    w: u32,
    h: u32,
    sharpen: bool,
    created: Instant,
    state: Mutex<Option<Result<Vec<u8>, String>>>,
    cv: Condvar,
}

impl SpecSlot {
    fn new(scale: f32, w: u32, h: u32, sharpen: bool) -> Arc<Self> {
        Arc::new(Self {
            scale,
            w,
            h,
            sharpen,
            created: Instant::now(),
            state: Mutex::new(None),
            cv: Condvar::new(),
        })
    }

    fn finish(&self, res: Result<Vec<u8>, String>) {
        if let Ok(mut g) = self.state.lock() {
            *g = Some(res);
            self.cv.notify_all();
        }
    }

    fn wait_and_crop(&self, rx: u32, ry: u32, rw: u32, rh: u32) -> Option<Result<Vec<u8>, String>> {
        let mut g = self.state.lock().ok()?;
        while g.is_none() {
            let (ng, timed_out) = self.cv.wait_timeout(g, Duration::from_secs(5)).ok()?;
            g = ng;
            if timed_out.timed_out() {
                return None;
            }
        }
        match g.as_ref()? {
            Ok(full) => {
                let sw = self.w as usize;
                if rx == 0 && ry == 0 && rw == self.w && rh == self.h && full.len() == sw * self.h as usize * 4 {
                    return Some(Ok(full.clone()));
                }
                if (rx + rw) > self.w || (ry + rh) > self.h || full.len() < sw * self.h as usize * 4 {
                    return None;
                }
                let row_bytes = rw as usize * 4;
                let mut out = Vec::with_capacity(row_bytes * rh as usize);
                for row in 0..rh as usize {
                    let src_off = ((ry as usize + row) * sw + rx as usize) * 4;
                    out.extend_from_slice(&full[src_off..src_off + row_bytes]);
                }
                Some(Ok(out))
            }
            Err(e) => Some(Err(e.clone())),
        }
    }
}

enum ControlJob {
    Open {
        key: String,
        bytes: Arc<Vec<u8>>,
        reply: mpsc::Sender<Result<u32, String>>,
    },
    OpenFastPath {
        key: String,
        path: PathBuf,
        prefetch: Option<OpenPrefetchHint>,
        reply: mpsc::Sender<Result<OpenFastOutcome, String>>,
    },
    AttachBytes {
        key: String,
        bytes: Arc<Vec<u8>>,
        reply: mpsc::Sender<Result<bool, String>>,
    },
    SwapBytes {
        key: String,
        bytes: Arc<Vec<u8>>,
        reply: mpsc::Sender<Result<Option<Vec<NativeBookmark>>, String>>,
    },
    Close {
        key: String,
    },
    AttachOpt {
        key: String,
        doc_gen: u64,
        full_opt: Option<Vec<u8>>,
        mipmap: Option<Vec<u8>>,
    },
    DocInfo {
        key: String,
        reply: mpsc::Sender<Result<NativeDocInfo, String>>,
    },
    DocInfoPre {
        key: String,
        rots: Option<Vec<i32>>,
        ocgs: Vec<NativeOcg>,
        reply: mpsc::Sender<Result<NativeDocInfo, String>>,
    },
    PageBox {
        key: String,
        page: i32,
        reply: mpsc::Sender<Result<NativePageBox, String>>,
    },
    PageLinks {
        key: String,
        page: i32,
        reply: mpsc::Sender<Result<Vec<NativeLinkBox>, String>>,
    },
    PageTextBoxes {
        key: String,
        page: i32,
        reply: mpsc::Sender<Result<Vec<NativeTextBox>, String>>,
    },
    SearchDoc {
        key: String,
        page_filter: Option<u32>,
        query: String,
        case_sensitive: bool,
        whole_word: bool,
        regex_mode: bool,
        max_hits: usize,
        reply: mpsc::Sender<Result<Vec<NativeSearchHit>, String>>,
    },
    AutomarkRegions {
        key: String,
        pages: Vec<u32>,
        regions: Vec<NativeRect>,
        reply: mpsc::Sender<Result<Vec<(u32, Vec<String>)>, String>>,
    },
    BatchLinkScan {
        key: String,
        targets: Vec<NativeBatchLinkTarget>,
        skip_self_page: bool,
        max_links: usize,
        reply: mpsc::Sender<Result<Vec<NativeBatchLinkMatch>, String>>,
    },
    PageTextCharCounts {
        key: String,
        pages: Vec<u32>,
        reply: mpsc::Sender<Result<Vec<(u32, usize)>, String>>,
    },
    SetOcgs {
        key: String,
        hidden_ids: Vec<String>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    DocBytes {
        key: String,
        reply: mpsc::Sender<Result<DocBytesReply, String>>,
    },
    PageDisplaySize {
        key: String,
        page: i32,
        reply: mpsc::Sender<Result<(f32, f32), String>>,
    },
    FilePreview {
        bytes: Vec<u8>,
        max_w: u32,
        max_h: u32,
        reply: mpsc::Sender<Result<(u32, u32, Vec<u8>), String>>,
    },
    SnapshotPreview {
        bytes: Vec<u8>,
        scale: f32,
        max_dim: u32,
        reply: mpsc::Sender<Result<(u32, u32, Vec<u8>), String>>,
    },
}

struct RenderJob {
    key: String,
    page: i32,
    scale: f32,
    x: f32,
    y: f32,
    w: u32,
    h: u32,
    sharpen: bool,
    gen: u64,
    priority: f32,
    seq: u64,
    reply: Option<mpsc::Sender<Result<RenderedTile, String>>>,
    spec_slot: Option<Arc<SpecSlot>>,
}

impl RenderJob {
    fn fail(self, err: String) {
        if let Some(tx) = self.reply {
            let _ = tx.send(Err(err.clone()));
        }
        if let Some(slot) = self.spec_slot {
            slot.finish(Err(err));
        }
    }
}

struct QueueState {
    control: VecDeque<ControlJob>,
    renders: Vec<RenderJob>,
    min_gen: HashMap<(String, i32), u64>,
    next_seq: u64,
    primary_busy: bool,
    closed: bool,
}

/// Solid/non-solid image classification computed once by `build_display_docs`
/// and shared with `native_tools::extract_photo_quads` so Workspace Dark Mode
/// skips re-decoding CAD solid-white background JPEGs.
#[derive(Debug, Default)]
pub struct ImageSolidCache {
    pub solid_ids: HashSet<ObjectId>,
    pub non_solid_ids: HashSet<ObjectId>,
}

struct Mailbox {
    state: Mutex<QueueState>,
    cv: Condvar,
    worker_cv: Condvar,
    shared_docs: RwLock<HashMap<String, SharedDoc>>,
    solid_caches: RwLock<HashMap<String, Arc<ImageSolidCache>>>,
    spec_slots: Mutex<HashMap<String, Arc<SpecSlot>>>,
    closed_log: Mutex<Vec<(u64, String)>>,
    pdfium_path: Option<PathBuf>,
    workers_spawned: AtomicBool,
}

impl Mailbox {
    fn new(pdfium_path: Option<PathBuf>) -> Self {
        Self {
            state: Mutex::new(QueueState {
                control: VecDeque::new(),
                renders: Vec::new(),
                min_gen: HashMap::new(),
                next_seq: 0,
                primary_busy: false,
                closed: false,
            }),
            cv: Condvar::new(),
            worker_cv: Condvar::new(),
            shared_docs: RwLock::new(HashMap::new()),
            solid_caches: RwLock::new(HashMap::new()),
            spec_slots: Mutex::new(HashMap::new()),
            closed_log: Mutex::new(Vec::new()),
            pdfium_path,
            workers_spawned: AtomicBool::new(false),
        }
    }

    fn register_spec(&self, key: &str, slot: Arc<SpecSlot>) {
        if let Ok(mut map) = self.spec_slots.lock() {
            let now = Instant::now();
            map.retain(|_, v| now.duration_since(v.created) < Duration::from_secs(4));
            map.insert(key.to_string(), slot);
        }
    }

    fn clear_spec(&self, key: &str) {
        if let Ok(mut map) = self.spec_slots.lock() {
            if let Some(old) = map.remove(key) {
                old.finish(Err(CANCELLED_ERR.into()));
            }
        }
    }

    fn find_spec(&self, key: &str, scale: f32, x: f32, y: f32, w: u32, h: u32, sharpen: bool) -> Option<(Arc<SpecSlot>, u32, u32)> {
        let mut map = self.spec_slots.lock().ok()?;
        let slot = map.get(key)?.clone();
        if slot.created.elapsed() > Duration::from_secs(4) {
            map.remove(key);
            return None;
        }
        if (slot.scale - scale).abs() > 1e-3 || slot.sharpen != sharpen || x < -0.5 || y < -0.5 {
            return None;
        }
        let rx = x.round().max(0.0) as u32;
        let ry = y.round().max(0.0) as u32;
        if rx + w <= slot.w && ry + h <= slot.h {
            Some((slot, rx, ry))
        } else {
            None
        }
    }

    fn publish_doc(&self, key: &str, snap: SharedDoc) {
        if let Ok(mut map) = self.shared_docs.write() {
            map.insert(key.to_string(), snap);
        }
    }

    fn publish_solid_cache(&self, key: &str, cache: Arc<ImageSolidCache>) {
        if let Ok(mut map) = self.solid_caches.write() {
            map.insert(key.to_string(), cache);
        }
    }

    fn get_solid_cache(&self, key: &str) -> Option<Arc<ImageSolidCache>> {
        self.solid_caches.read().ok()?.get(key).cloned()
    }

    fn notify_workers_close(&self, key: &str) {
        if let Ok(mut log) = self.closed_log.lock() {
            let seq = log.last().map(|(s, _)| s + 1).unwrap_or(1);
            log.push((seq, key.to_string()));
            if log.len() > 64 {
                let drop_n = log.len() - 64;
                log.drain(0..drop_n);
            }
        }
        self.worker_cv.notify_all();
    }

    fn unpublish_doc(&self, key: &str) {
        self.clear_spec(key);
        if let Ok(mut map) = self.shared_docs.write() {
            map.remove(key);
        }
        if let Ok(mut map) = self.solid_caches.write() {
            map.remove(key);
        }
        self.notify_workers_close(key);
    }

    fn has_closed_since(&self, cursor: u64) -> bool {
        self.closed_log
            .lock()
            .ok()
            .and_then(|log| log.last().map(|(s, _)| *s > cursor))
            .unwrap_or(false)
    }

    fn closed_since(&self, cursor: &mut u64) -> Vec<String> {
        let Ok(log) = self.closed_log.lock() else { return Vec::new() };
        let mut out = Vec::new();
        for (seq, k) in log.iter() {
            if *seq > *cursor {
                out.push(k.clone());
                *cursor = *seq;
            }
        }
        out
    }

    fn get_shared_doc(&self, key: &str) -> Option<SharedDoc> {
        self.shared_docs.read().ok()?.get(key).cloned()
    }

    fn set_primary_busy(&self, busy: bool) {
        if let Ok(mut st) = self.state.lock() {
            st.primary_busy = busy;
            if busy && !st.renders.is_empty() {
                self.worker_cv.notify_all();
            }
        }
    }

    fn maybe_spawn_workers(self: &Arc<Self>) {
        if self.pdfium_path.is_none() || std::env::var_os("FOENIX_NO_WORKER_POOL").is_some() {
            return;
        }
        if self.workers_spawned.swap(true, Ordering::AcqRel) {
            return;
        }
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
        if cores <= 2 {
            return;
        }
        // 1 to 3 child worker processes alongside the primary in-process PDFium thread (total 2-4 parallel engines).
        let n_workers = (cores / 2).saturating_sub(1).clamp(1, 3);
        let Some(lib_path) = self.pdfium_path.clone() else { return };
        for wid in 0..n_workers {
            let mb = Arc::clone(self);
            let p = lib_path.clone();
            let _ = std::thread::Builder::new()
                .name(format!("pdfium-worker-{wid}"))
                .spawn(move || run_worker_driver(wid, p, mb));
        }
    }

    fn push_control(&self, job: ControlJob) -> Result<(), String> {
        let mut st = self.state.lock().map_err(|_| "render queue lock poisoned".to_string())?;
        if st.closed {
            return Err("render thread has stopped".into());
        }
        if let ControlJob::Close { ref key } = job {
            st.min_gen.retain(|(k, _), _| k != key);
            let mut i = 0;
            while i < st.renders.len() {
                if st.renders[i].key == *key {
                    let dropped = st.renders.swap_remove(i);
                    dropped.fail(CANCELLED_ERR.into());
                } else {
                    i += 1;
                }
            }
        }
        st.control.push_back(job);
        self.cv.notify_one();
        Ok(())
    }

    fn push_render(&self, mut job: RenderJob) -> Result<(), String> {
        let mut st = self.state.lock().map_err(|_| "render queue lock poisoned".to_string())?;
        if st.closed {
            return Err("render thread has stopped".into());
        }
        if job.gen > 0 {
            let k = (job.key.clone(), job.page);
            let cur = st.min_gen.get(&k).copied().unwrap_or(0);
            if job.gen < cur {
                job.fail(CANCELLED_ERR.into());
                return Ok(());
            }
            if job.gen > cur {
                st.min_gen.insert(k, job.gen);
                let mut i = 0;
                while i < st.renders.len() {
                    let r = &st.renders[i];
                    if r.key == job.key && r.page == job.page && r.gen > 0 && r.gen < job.gen {
                        let dropped = st.renders.swap_remove(i);
                        dropped.fail(CANCELLED_ERR.into());
                    } else {
                        i += 1;
                    }
                }
            }
        }
        st.next_seq = st.next_seq.wrapping_add(1);
        job.seq = st.next_seq;
        st.renders.push(job);
        let wake_workers = st.primary_busy || st.renders.len() >= 2;
        self.cv.notify_one();
        if wake_workers {
            self.worker_cv.notify_one();
        }
        Ok(())
    }

    fn pop_best_render(renders: &mut Vec<RenderJob>) -> RenderJob {
        let mut best = 0usize;
        for i in 1..renders.len() {
            let a = &renders[i];
            let b = &renders[best];
            if a.priority < b.priority || (a.priority == b.priority && a.seq < b.seq) {
                best = i;
            }
        }
        renders.swap_remove(best)
    }

    fn pop_worker_render(&self, closed_cursor: u64) -> Option<Option<RenderJob>> {
        let mut st = self.state.lock().ok()?;
        loop {
            if st.closed {
                return None;
            }
            if self.has_closed_since(closed_cursor) {
                return Some(None);
            }
            // Only steal work when the primary in-process thread is already busy or >= 2 tiles are queued,
            // so single-tile renders stay zero-IPC on the primary thread.
            if st.control.is_empty() && ((st.primary_busy && !st.renders.is_empty()) || st.renders.len() >= 2) {
                return Some(Some(Self::pop_best_render(&mut st.renders)));
            }
            st = self.worker_cv.wait(st).ok()?;
        }
    }

    fn requeue_render(&self, job: RenderJob) {
        if let Ok(mut st) = self.state.lock() {
            if st.closed {
                job.fail("render thread has stopped".into());
                return;
            }
            st.renders.push(job);
            self.cv.notify_one();
        }
    }

    fn cancel_page(&self, key: &str, page: i32, min_gen: u64) {
        let Ok(mut st) = self.state.lock() else { return };
        let k = (key.to_string(), page);
        let cur = st.min_gen.get(&k).copied().unwrap_or(0);
        let target = cur.max(min_gen);
        st.min_gen.insert(k, target);
        let mut i = 0;
        while i < st.renders.len() {
            let r = &st.renders[i];
            if r.key == key && r.page == page && (min_gen == 0 || (r.gen > 0 && r.gen < target)) {
                let dropped = st.renders.swap_remove(i);
                dropped.fail(CANCELLED_ERR.into());
            } else {
                i += 1;
            }
        }
    }

    fn pop(&self) -> Option<PoppedJob> {
        let mut st = self.state.lock().ok()?;
        loop {
            if let Some(c) = st.control.pop_front() {
                return Some(PoppedJob::Control(c));
            }
            if !st.renders.is_empty() {
                return Some(PoppedJob::Render(Self::pop_best_render(&mut st.renders)));
            }
            if st.closed {
                return None;
            }
            st = self.cv.wait(st).ok()?;
        }
    }

    fn drain_control(&self) -> Vec<ControlJob> {
        let Ok(mut st) = self.state.lock() else { return Vec::new() };
        st.control.drain(..).collect()
    }

    fn is_stale(&self, key: &str, page: i32, gen: u64) -> bool {
        if gen == 0 {
            return false;
        }
        let Ok(st) = self.state.lock() else { return false };
        st.min_gen.get(&(key.to_string(), page)).copied().unwrap_or(0) > gen
    }
}

enum PoppedJob {
    Control(ControlJob),
    Render(RenderJob),
}

/// The render thread's mailbox, or why there isn't one.
static SERVICE: OnceLock<Result<Arc<Mailbox>, String>> = OnceLock::new();

/// Where to look for the PDFium library, most specific first.
fn candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let name = Pdfium::pdfium_platform_library_name();
    let mut out = Vec::new();
    // an explicit override, for trying another build without rebuilding the app
    if let Some(p) = std::env::var_os("FOENIX_PDFIUM") {
        out.push(PathBuf::from(p));
    }
    // bundled: deb/rpm/AppImage/msi/nsis/.app all place resources here
    if let Some(dir) = resource_dir {
        out.push(dir.join("pdfium").join(&name));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join(&name));
            // the Arch package installs to /usr/bin with the library in /usr/lib/foenixpdf
            out.push(dir.join("../lib/foenixpdf").join(&name));
        }
    }
    // a checkout: scripts/fetch-pdfium.sh stages the library here
    if cfg!(debug_assertions) {
        out.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("pdfium/bundle").join(&name));
    }
    out
}

/// Find and load PDFium, and start the render thread. Called once from setup;
/// later calls are no-ops.
pub fn init(resource_dir: Option<&Path>) {
    SERVICE.get_or_init(|| {
        let mut tried = Vec::new();
        for path in candidates(resource_dir) {
            if !path.exists() {
                continue;
            }
            match Pdfium::bind_to_library(&path) {
                Ok(lib) => {
                    let mailbox = Arc::new(Mailbox::new(Some(path.clone())));
                    let mb_thread = Arc::clone(&mailbox);
                    let spawned = std::thread::Builder::new()
                        .name("pdfium".into())
                        .spawn(move || run(lib, mb_thread));
                    return match spawned {
                        Ok(_) => {
                            eprintln!("pdfium: loaded {}", path.display());
                            Ok(mailbox)
                        }
                        Err(e) => Err(format!("could not start the render thread: {e}")),
                    };
                }
                Err(e) => tried.push(format!("{}: {e}", path.display())),
            }
        }
        let why = if tried.is_empty() {
            "PDFium library not found".to_string()
        } else {
            format!("PDFium library failed to load ({})", tried.join("; "))
        };
        eprintln!("pdfium: {why} — falling back to pdf.js");
        Err(why)
    });
}

/// Whether PDFium initialised successfully in this process.
pub fn is_available() -> bool {
    matches!(SERVICE.get(), Some(Ok(_)))
}

/// Pre-spawn the multi-process PDFium worker pool quietly in the background
/// during app startup so the first multi-tile render never pays fork + init
/// latency. Returns immediately; skips spawning in test/example binaries.
pub fn warm_up_workers() {
    if let Ok(mb) = mailbox() {
        mb.maybe_spawn_workers();
    }
}

fn mailbox() -> Result<&'static Arc<Mailbox>, String> {
    match SERVICE.get() {
        Some(Ok(mb)) => Ok(mb),
        Some(Err(e)) => Err(e.clone()),
        None => Err("renderer not initialised".into()),
    }
}

fn recv<T>(rx: mpsc::Receiver<Result<T, String>>) -> Result<T, String> {
    rx.recv().map_err(|_| "render thread dropped the request".to_string())?
}

/// Open `bytes` under `key`, blocking until PDFium has parsed it. Returns the
/// page count.
pub fn open_blocking(key: String, bytes: Vec<u8>) -> Result<u32, String> {
    open_arc_blocking(key, Arc::new(bytes))
}

/// Zero-copy `Arc<Vec<u8>>` open into PDFium (used by `vault::vault_open_doc`).
pub fn open_arc_blocking(key: String, bytes: Arc<Vec<u8>>) -> Result<u32, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::Open { key, bytes, reply: tx })?;
    recv(rx)
}

/// Single-hop lazy PDFium-first open directly from `path`: opens via
/// `FPDF_LoadCustomDocument` (reads only trailer/xref/page 0 — 0 full-file read,
/// 0 `lopdf` parse), pre-warms page 0, extracts `NativeDocInfo`, and optionally
/// starts rasterising Page 0 speculatively while React mounts.
pub fn open_fast_path_blocking(
    key: String,
    path: PathBuf,
    prefetch: Option<OpenPrefetchHint>,
) -> Result<OpenFastOutcome, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::OpenFastPath {
        key,
        path,
        prefetch,
        reply: tx,
    })?;
    recv(rx)
}

/// Upgrade a lazily disk-opened document to its full in-memory `Arc<Vec<u8>>`
/// once background hydration finishes reading it (closing the `std::fs::File`
/// handle so Windows saves never hit file locks and kicking off the async
/// display optimiser without stalling). Returns `Ok(false)` if already closed.
pub fn attach_bytes_blocking(key: String, bytes: Arc<Vec<u8>>) -> Result<bool, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::AttachBytes { key, bytes, reply: tx })?;
    recv(rx)
}

/// Replace an already-open document's display bytes in-place (used when
/// background hydration strips adopted annotations/outlines so the tab stays
/// open with zero close/reopen flicker). Returns `Ok(Some(clean_outline))` on
/// swap, or `Ok(None)` if `key` was already closed.
pub fn swap_bytes_blocking(key: String, bytes: Vec<u8>) -> Result<Option<Vec<NativeBookmark>>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::SwapBytes {
        key,
        bytes: Arc::new(bytes),
        reply: tx,
    })?;
    recv(rx)
}

/// Render one tile, blocking until it is done. RGBA, `w * h * 4` bytes.
/// `sharpen` applies [`sharpened`] — the display setting, never anything printed.
#[allow(clippy::too_many_arguments)]
pub fn tile_blocking(key: String, page: i32, scale: f32, x: f32, y: f32, w: u32, h: u32, sharpen: bool) -> Result<Vec<u8>, String> {
    tile_blocking_with_meta(key, page, scale, x, y, w, h, sharpen, 0, 0.0)
}

#[allow(clippy::too_many_arguments)]
pub fn tile_blocking_with_meta(
    key: String,
    page: i32,
    scale: f32,
    x: f32,
    y: f32,
    w: u32,
    h: u32,
    sharpen: bool,
    gen: u64,
    priority: f32,
) -> Result<Vec<u8>, String> {
    let mb = mailbox()?;
    // Fast hit on speculative Page 0 render started inside `open_pdf_fast`!
    if page == 0 {
        if let Some((slot, rx, ry)) = mb.find_spec(&key, scale, x, y, w, h, sharpen) {
            if let Some(Ok(px)) = slot.wait_and_crop(rx, ry, w, h) {
                return Ok(px);
            }
        }
    }
    let (tx, rx) = mpsc::channel();
    mb.push_render(RenderJob {
        key,
        page,
        scale,
        x,
        y,
        w,
        h,
        sharpen,
        gen,
        priority,
        seq: 0,
        reply: Some(tx),
        spec_slot: None,
    })?;
    // Lazily spin up child worker processes once concurrent render bursts happen.
    if let Ok(st) = mb.state.lock() {
        if st.primary_busy || st.renders.len() >= 2 {
            drop(st);
            mb.maybe_spawn_workers();
        }
    }
    let tile = recv(rx)?;
    if sharpen && !tile.already_sharpened {
        let out = sharpened(&tile.px, w as usize + 2, h as usize + 2);
        return_scratch_buf(tile.px);
        Ok(out)
    } else {
        Ok(tile.px)
    }
}

/// Retrieve the solid/non-solid image classification computed on open for `key`
/// (if the background display optimiser ran on this document).
pub fn image_solid_cache_for(key: &str) -> Option<Arc<ImageSolidCache>> {
    mailbox().ok()?.get_solid_cache(key)
}

/// Retrieve the original PDF bytes of an open renderer document (zero-copy RAM
/// hit when hydrated, or reads from the original disk path on the caller's
/// blocking thread without stalling PDFium).
pub fn doc_bytes_blocking(key: &str) -> Result<Arc<Vec<u8>>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::DocBytes { key: key.to_string(), reply: tx })?;
    match recv(rx)? {
        DocBytesReply::Mem(arc) => Ok(arc),
        DocBytesReply::Disk(path) => {
            let bytes = std::fs::read(&path).map_err(|e| format!("read {}: {e}", path.display()))?;
            Ok(Arc::new(bytes))
        }
    }
}

/// Fast displayed (post-`/Rotate`) page dimensions in PDF points for an open PDFium doc.
pub fn page_display_size_blocking(key: &str, page: i32) -> Result<(f32, f32), String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::PageDisplaySize { key: key.to_string(), page, reply: tx })?;
    recv(rx)
}

/// Extract document metadata (page sizes, rotations, labels, outline, Info, OCGs).
pub fn doc_info_blocking(key: String) -> Result<NativeDocInfo, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::DocInfo { key, reply: tx })?;
    recv(rx)
}

/// Extract document metadata using pre-parsed lopdf rotations & OCGs (zero duplicate parse).
pub fn doc_info_pre_blocking(
    key: String,
    rots: Option<Vec<i32>>,
    ocgs: Vec<NativeOcg>,
) -> Result<NativeDocInfo, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::DocInfoPre { key, rots, ocgs, reply: tx })?;
    recv(rx)
}

/// Extract a page's PDF user-space CropBox/MediaBox and `/Rotate` in degrees.
pub fn page_box_blocking(key: String, page: i32) -> Result<NativePageBox, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::PageBox { key, page, reply: tx })?;
    recv(rx)
}

/// Extract all hyperlink boxes on `page` in displayed view-space PDF points.
pub fn page_links_blocking(key: String, page: i32) -> Result<Vec<NativeLinkBox>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::PageLinks { key, page, reply: tx })?;
    recv(rx)
}

/// Extract text runs with per-character x offsets on `page` in displayed view-space PDF points.
pub fn page_text_boxes_blocking(key: String, page: i32) -> Result<Vec<NativeTextBox>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::PageTextBoxes { key, page, reply: tx })?;
    recv(rx)
}

/// Search all pages of an open document natively in PDFium.
pub fn search_doc_blocking(
    key: String,
    query: String,
    case_sensitive: bool,
    whole_word: bool,
    max_hits: usize,
) -> Result<Vec<NativeSearchHit>, String> {
    search_doc_blocking_ex(key, query, case_sensitive, whole_word, false, max_hits)
}

pub fn search_doc_blocking_ex(
    key: String,
    query: String,
    case_sensitive: bool,
    whole_word: bool,
    regex_mode: bool,
    max_hits: usize,
) -> Result<Vec<NativeSearchHit>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::SearchDoc {
        key,
        page_filter: None,
        query,
        case_sensitive,
        whole_word,
        regex_mode,
        max_hits,
        reply: tx,
    })?;
    recv(rx)
}

/// Search a single 0-based page natively in PDFium (exact char-box coordinates
/// across all rotations and CropBoxes, never starved by earlier pages).
pub fn search_page_blocking(
    key: String,
    page: u32,
    query: String,
    case_sensitive: bool,
    max_hits: usize,
) -> Result<Vec<NativeSearchHit>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::SearchDoc {
        key,
        page_filter: Some(page),
        query,
        case_sensitive,
        whole_word: false,
        regex_mode: false,
        max_hits,
        reply: tx,
    })?;
    recv(rx)
}

pub fn automark_regions_blocking(
    key: String,
    pages: Vec<u32>,
    regions: Vec<NativeRect>,
) -> Result<Vec<(u32, Vec<String>)>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::AutomarkRegions { key, pages, regions, reply: tx })?;
    recv(rx)
}

pub fn batch_link_scan_blocking(
    key: String,
    targets: Vec<NativeBatchLinkTarget>,
    skip_self_page: bool,
    max_links: usize,
) -> Result<Vec<NativeBatchLinkMatch>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::BatchLinkScan {
        key,
        targets,
        skip_self_page,
        max_links,
        reply: tx,
    })?;
    recv(rx)
}

pub fn page_text_char_counts_blocking(key: String, pages: Vec<u32>) -> Result<Vec<(u32, usize)>, String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::PageTextCharCounts { key, pages, reply: tx })?;
    recv(rx)
}

/// Apply OCG layer visibility natively on PDFium's display copy without dropping to pdf.js.
pub fn set_ocgs_blocking(key: String, hidden_ids: Vec<String>) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::SetOcgs { key, hidden_ids, reply: tx })?;
    recv(rx)
}

/// Close an open renderer document.
pub fn close_blocking(key: String) {
    if let Ok(mb) = mailbox() {
        let _ = mb.push_control(ControlJob::Close { key });
    }
}

/// Render page 0 of `bytes` fitting `(max_w, max_h)` into RGBA on the PDFium thread.
pub fn file_preview_blocking(bytes: Vec<u8>, max_w: u32, max_h: u32) -> Result<(u32, u32, Vec<u8>), String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::FilePreview { bytes, max_w, max_h, reply: tx })?;
    recv(rx)
}

/// Render page 0 of a snapshot PDF onto a transparent RGBA canvas on the PDFium thread.
pub fn snapshot_preview_blocking(bytes: Vec<u8>, scale: f32, max_dim: u32) -> Result<(u32, u32, Vec<u8>), String> {
    let (tx, rx) = mpsc::channel();
    mailbox()?.push_control(ControlJob::SnapshotPreview { bytes, scale, max_dim, reply: tx })?;
    recv(rx)
}

/// Run a blocking call on the blocking pool, so neither the main thread nor an
/// async-runtime worker waits behind a render.
async fn off_thread<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[allow(dead_code)]
enum PdfBacking {
    Mem(Arc<Vec<u8>>),
    File(LazyFileBacking),
}

/// Owns PDFium's `FPDF_FORMHANDLE` and its pinned `FPDF_FORMFILLINFO` struct.
///
/// PDFium skips rendering `/Widget` form fields (especially on PDFs with
/// `/NeedAppearances true` or missing `/AP` streams) during
/// `FPDF_RenderPageBitmapWithMatrix` unless `FPDF_FFLDraw` is called with an
/// active form-fill environment. Initialised only when `FPDF_GetFormType != 0`,
/// so non-form CAD/drawing PDFs pay zero overhead.
pub(crate) struct PdfFormEnv {
    handle: FPDF_FORMHANDLE,
    _info: Pin<Box<FPDF_FORMFILLINFO>>,
}

impl PdfFormEnv {
    pub(crate) fn new(lib: &dyn PdfiumLibraryBindings, doc: FPDF_DOCUMENT) -> Option<Self> {
        let form_type = unsafe { lib.FPDF_GetFormType(doc) };
        if form_type == 0 {
            return None;
        }
        let mut info: Pin<Box<FPDF_FORMFILLINFO>> = Box::pin(unsafe { std::mem::zeroed() });
        info.version = 1;
        let handle = unsafe { lib.FPDFDOC_InitFormFillEnvironment(doc, &mut *info) };
        if handle.is_null() {
            return None;
        }
        Some(Self { handle, _info: info })
    }

    pub(crate) fn on_after_load_page(&self, lib: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) {
        unsafe { lib.FORM_OnAfterLoadPage(page, self.handle) };
    }

    pub(crate) fn on_before_close_page(&self, lib: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) {
        unsafe { lib.FORM_OnBeforeClosePage(page, self.handle) };
    }

    pub(crate) fn draw(
        &self,
        lib: &dyn PdfiumLibraryBindings,
        bmp: FPDF_BITMAP,
        page: FPDF_PAGE,
        scale: f32,
        x: f32,
        y: f32,
    ) {
        unsafe {
            let pw = lib.FPDF_GetPageWidthF(page);
            let ph = lib.FPDF_GetPageHeightF(page);
            if !(pw > 0.0 && ph > 0.0 && scale.is_finite() && scale > 0.0) {
                return;
            }
            let start_x = (-x).round().clamp(i32::MIN as f32 / 2.0, i32::MAX as f32 / 2.0) as i32;
            let start_y = (-y).round().clamp(i32::MIN as f32 / 2.0, i32::MAX as f32 / 2.0) as i32;
            let size_x = (pw * scale).round().clamp(1.0, i32::MAX as f32 / 2.0) as i32;
            let size_y = (ph * scale).round().clamp(1.0, i32::MAX as f32 / 2.0) as i32;
            lib.FPDF_FFLDraw(
                self.handle,
                bmp,
                page,
                start_x,
                start_y,
                size_x,
                size_y,
                0,
                FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER,
            );
        }
    }

    pub(crate) fn close(self, lib: &dyn PdfiumLibraryBindings) {
        unsafe { lib.FPDFDOC_ExitFormFillEnvironment(self.handle) };
        drop(self._info);
    }
}

struct PdfHandle {
    handle: FPDF_DOCUMENT,
    /// Optional AcroForm/XFA form-fill environment (closed strictly before `handle`).
    form: Option<PdfFormEnv>,
    /// Backing storage kept alive strictly until AFTER `FPDF_CloseDocument`.
    backing: PdfBacking,
    /// Most recently used last.
    pages: Vec<(i32, FPDF_PAGE)>,
}

impl PdfHandle {
    fn new(lib: &dyn PdfiumLibraryBindings, bytes: Arc<Vec<u8>>) -> Result<(Self, u32), String> {
        Self::new_with_code(lib, bytes).map_err(|(_, msg)| msg)
    }

    fn new_with_code(lib: &dyn PdfiumLibraryBindings, bytes: Arc<Vec<u8>>) -> Result<(Self, u32), (u64, String)> {
        let handle = unsafe { lib.FPDF_LoadMemDocument64(&bytes, None) };
        if handle.is_null() {
            let code = unsafe { lib.FPDF_GetLastError() } as u64;
            return Err((code, format!("PDFium could not open the document (error {code})")));
        }
        let form = PdfFormEnv::new(lib, handle);
        let count = unsafe { lib.FPDF_GetPageCount(handle) }.max(0) as u32;
        Ok((Self { handle, form, backing: PdfBacking::Mem(bytes), pages: Vec::new() }, count))
    }

    fn open_file_lazy(lib: &dyn PdfiumLibraryBindings, path: &Path) -> Result<(Self, u32, usize), (u64, String)> {
        let (handle, backing, byte_len) = open_lazy_file_doc(lib, path)?;
        let form = PdfFormEnv::new(lib, handle);
        let count = unsafe { lib.FPDF_GetPageCount(handle) }.max(0) as u32;
        Ok((Self { handle, form, backing: PdfBacking::File(backing), pages: Vec::new() }, count, byte_len))
    }

    fn mem_bytes(&self) -> Option<Arc<Vec<u8>>> {
        match &self.backing {
            PdfBacking::Mem(b) => Some(Arc::clone(b)),
            PdfBacking::File(_) => None,
        }
    }

    fn close(self, lib: &dyn PdfiumLibraryBindings) {
        unsafe {
            for (_, p) in self.pages {
                if let Some(ref form) = self.form {
                    form.on_before_close_page(lib, p);
                }
                lib.FPDF_ClosePage(p);
            }
            if let Some(form) = self.form {
                form.close(lib);
            }
            lib.FPDF_CloseDocument(self.handle);
        }
        // `self.backing` drops here — strictly AFTER `FPDF_CloseDocument`.
        drop(self.backing);
    }

    fn page_handle(&mut self, lib: &dyn PdfiumLibraryBindings, index: i32) -> Result<FPDF_PAGE, String> {
        if let Some(i) = self.pages.iter().position(|(n, _)| *n == index) {
            let entry = self.pages.remove(i);
            self.pages.push(entry);
            return Ok(entry.1);
        }
        let p = unsafe { lib.FPDF_LoadPage(self.handle, index) };
        if p.is_null() {
            return Err(format!("PDFium could not load page {}", index + 1));
        }
        if let Some(ref form) = self.form {
            form.on_after_load_page(lib, p);
        }
        self.pages.push((index, p));
        while self.pages.len() > PAGES_PER_DOC {
            let (_, old) = self.pages.remove(0);
            if let Some(ref form) = self.form {
                form.on_before_close_page(lib, old);
            }
            unsafe { lib.FPDF_ClosePage(old) };
        }
        Ok(p)
    }
}

struct Doc {
    doc_gen: u64,
    /// Bumped on every bytes update (`Open`, `AttachBytes`, `AttachOpt`, `SetOcgs`)
    /// so child worker processes know when to re-sync their display PDF copy.
    shared_gen: u64,
    page_count: u32,
    /// Original unoptimised bytes when resident in RAM (`None` only briefly while
    /// lazily opened from `disk_path` before background hydration attaches them).
    orig_bytes: Option<Arc<Vec<u8>>>,
    /// Original file path on disk (for lazy open before hydration completes).
    disk_path: Option<PathBuf>,
    /// Full-resolution handle (starts as lazy file or original bytes, upgraded
    /// in-place to lossless-optimised bytes if solid images / redundant SMasks are found).
    full: PdfHandle,
    /// Optional low/medium-zoom mipmap proxy handle with pre-downsampled raw
    /// pixels for oversampled raster images.
    mipmap: Option<PdfHandle>,
    /// Signalled when the background display optimiser finishes (or decides no
    /// optimisation is needed).
    opt_done: Arc<(Mutex<bool>, Condvar)>,
    /// Bounded wait budget for the very first tile (`None` = render immediately
    /// with 0 ms wait while the optimiser finishes asynchronously).
    opt_wait_budget: Option<Duration>,
    opt_cancel: Arc<AtomicBool>,
}

impl Doc {
    fn orig_bytes_or_read(&self) -> Result<Arc<Vec<u8>>, String> {
        if let Some(ref b) = self.orig_bytes {
            return Ok(Arc::clone(b));
        }
        if let Some(ref p) = self.disk_path {
            let raw = std::fs::read(p).map_err(|e| format!("read {}: {e}", p.display()))?;
            return Ok(Arc::new(raw));
        }
        Err("document bytes unavailable".into())
    }

    fn publish_snapshot(&self, key: &str, mailbox: &Mailbox) {
        let gen = self.doc_gen * 1000 + self.shared_gen;
        if let Some(fb) = self.full.mem_bytes() {
            let mb = self.mipmap.as_ref().and_then(|m| m.mem_bytes());
            mailbox.publish_doc(key, SharedDoc::new(gen, fb, mb));
        } else if let Some(ref p) = self.disk_path {
            mailbox.publish_doc(key, SharedDoc::from_disk_path(gen, p.clone()));
        }
    }

    fn close(self, lib: &dyn PdfiumLibraryBindings) {
        self.opt_cancel.store(true, Ordering::Relaxed);
        self.full.close(lib);
        if let Some(m) = self.mipmap {
            m.close(lib);
        }
    }
}

fn run(lib: Box<dyn PdfiumLibraryBindings>, mailbox: Arc<Mailbox>) {
    unsafe { lib.FPDF_InitLibrary() };
    let mut docs: HashMap<String, Doc> = HashMap::new();
    let mut next_doc_gen: u64 = 1;

    let apply_control = |job: ControlJob, docs: &mut HashMap<String, Doc>, next_doc_gen: &mut u64| match job {
        ControlJob::Open { key, bytes, reply } => {
            mailbox.clear_spec(&key);
            if let Some(old) = docs.remove(&key) {
                old.close(lib.as_ref());
            }
            match PdfHandle::new(lib.as_ref(), Arc::clone(&bytes)) {
                Ok((full, count)) => {
                    let doc_gen = *next_doc_gen;
                    *next_doc_gen += 1;
                    let (opt_done, opt_cancel, opt_wait_budget) =
                        start_opt_for_doc(&key, doc_gen, &bytes, &mailbox, true);
                    let doc = Doc {
                        doc_gen,
                        shared_gen: 1,
                        page_count: count,
                        orig_bytes: Some(bytes),
                        disk_path: None,
                        full,
                        mipmap: None,
                        opt_done,
                        opt_wait_budget,
                        opt_cancel,
                    };
                    doc.publish_snapshot(&key, &mailbox);
                    docs.insert(key, doc);
                    let _ = reply.send(Ok(count));
                }
                Err(e) => {
                    let _ = reply.send(Err(e));
                }
            }
        }
        ControlJob::OpenFastPath { key, path, prefetch, reply } => {
            mailbox.clear_spec(&key);
            if let Some(old) = docs.remove(&key) {
                old.close(lib.as_ref());
            }
            match PdfHandle::open_file_lazy(lib.as_ref(), &path) {
                Ok((mut full, count, byte_length)) => {
                    // Pre-warm page 0 in PDFium's page cache and read its exact
                    // `/Rotate` so Page 0 renders with zero content-stream cold parse.
                    let page0_rot = if count > 0 {
                        if let Ok(p0) = full.page_handle(lib.as_ref(), 0) {
                            unsafe { (lib.FPDFPage_GetRotation(p0).rem_euclid(4)) * 90 }
                        } else {
                            0
                        }
                    } else {
                        0
                    };
                    let info = extract_doc_info_fast(lib.as_ref(), full.handle, count, page0_rot);
                    let doc_gen = *next_doc_gen;
                    *next_doc_gen += 1;
                    let opt_done = Arc::new((Mutex::new(true), Condvar::new()));
                    let opt_cancel = Arc::new(AtomicBool::new(false));

                    // Speculatively start rasterising Page 0 at the exact fit-page
                    // scale in parallel while `info` crosses IPC and React mounts!
                    if let Some(hint) = prefetch {
                        if count > 0 && hint.avail_w > 16.0 && hint.avail_h > 16.0 && hint.dpr > 0.0 {
                            let sz0 = &info.page_sizes[0];
                            let swapped = page0_rot == 90 || page0_rot == 270;
                            let pt_w = (if swapped { sz0.h } else { sz0.w }).max(1.0) as f32;
                            let pt_h = (if swapped { sz0.w } else { sz0.h }).max(1.0) as f32;
                            let z = (hint.avail_w / pt_w).min(hint.avail_h / pt_h).clamp(0.01, 64.0);
                            let exact_scale = z * hint.dpr;
                            let dev_w = (pt_w * exact_scale).ceil().max(1.0) as u32;
                            let dev_h = (pt_h * exact_scale).ceil().max(1.0) as u32;
                            if dev_w <= 4096 && dev_h <= 4096 && (dev_w as u64) * (dev_h as u64) <= 10_000_000 {
                                let slot = SpecSlot::new(exact_scale, dev_w, dev_h, hint.sharpen);
                                mailbox.register_spec(&key, Arc::clone(&slot));
                                let _ = mailbox.push_render(RenderJob {
                                    key: key.clone(),
                                    page: 0,
                                    scale: exact_scale,
                                    x: 0.0,
                                    y: 0.0,
                                    w: dev_w,
                                    h: dev_h,
                                    sharpen: hint.sharpen,
                                    gen: 0,
                                    priority: -10.0,
                                    seq: 0,
                                    reply: None,
                                    spec_slot: Some(slot),
                                });
                            }
                        }
                    }

                    let doc = Doc {
                        doc_gen,
                        shared_gen: 1,
                        page_count: count,
                        orig_bytes: None,
                        disk_path: Some(path),
                        full,
                        mipmap: None,
                        opt_done,
                        opt_wait_budget: None,
                        opt_cancel,
                    };
                    doc.publish_snapshot(&key, &mailbox);
                    docs.insert(key, doc);
                    let _ = reply.send(Ok(OpenFastOutcome::Opened { info, byte_length }));
                }
                Err((code, msg)) => {
                    if code == FPDF_ERR_PASSWORD {
                        let byte_length = std::fs::metadata(&path).map(|m| m.len() as usize).unwrap_or(0);
                        let _ = reply.send(Ok(OpenFastOutcome::Locked { byte_length }));
                    } else {
                        let _ = reply.send(Err(msg));
                    }
                }
            }
        }
        ControlJob::AttachBytes { key, bytes, reply } => {
            let out = match docs.get_mut(&key) {
                Some(doc) => match PdfHandle::new(lib.as_ref(), Arc::clone(&bytes)) {
                    Ok((new_full, count)) if count == doc.page_count => {
                        let old_full = std::mem::replace(&mut doc.full, new_full);
                        old_full.close(lib.as_ref());
                        doc.orig_bytes = Some(Arc::clone(&bytes));
                        doc.disk_path = None;
                        // Kick off display optimiser completely asynchronously (0 ms wait).
                        let (opt_done, opt_cancel, _) =
                            start_opt_for_doc(&key, doc.doc_gen, &bytes, &mailbox, false);
                        doc.opt_done = opt_done;
                        doc.opt_cancel = opt_cancel;
                        doc.opt_wait_budget = None;
                        doc.shared_gen += 1;
                        doc.publish_snapshot(&key, &mailbox);
                        // Wake idle workers to release their lazy on-disk file handle immediately.
                        mailbox.notify_workers_close(&key);
                        Ok(true)
                    }
                    Ok((h, _)) => {
                        h.close(lib.as_ref());
                        Err("attach bytes changed page count".into())
                    }
                    Err(e) => Err(e),
                },
                None => Ok(false),
            };
            let _ = reply.send(out);
        }
        ControlJob::SwapBytes { key, bytes, reply } => {
            mailbox.clear_spec(&key);
            let out = match docs.get_mut(&key) {
                Some(doc) => match PdfHandle::new(lib.as_ref(), Arc::clone(&bytes)) {
                    Ok((new_full, count)) if count == doc.page_count => {
                        doc.opt_cancel.store(true, Ordering::Relaxed);
                        let old_full = std::mem::replace(&mut doc.full, new_full);
                        old_full.close(lib.as_ref());
                        if let Some(old_mip) = doc.mipmap.take() {
                            old_mip.close(lib.as_ref());
                        }
                        let new_gen = *next_doc_gen;
                        *next_doc_gen += 1;
                        doc.doc_gen = new_gen;
                        doc.orig_bytes = Some(Arc::clone(&bytes));
                        doc.disk_path = None;
                        let (opt_done, opt_cancel, _) =
                            start_opt_for_doc(&key, new_gen, &bytes, &mailbox, false);
                        doc.opt_done = opt_done;
                        doc.opt_cancel = opt_cancel;
                        doc.opt_wait_budget = None;
                        doc.shared_gen += 1;
                        doc.publish_snapshot(&key, &mailbox);
                        mailbox.notify_workers_close(&key);
                        let mut budget = 10_000usize;
                        let clean_outline =
                            read_bookmarks(lib.as_ref(), doc.full.handle, std::ptr::null_mut(), 0, &mut budget);
                        Ok(Some(clean_outline))
                    }
                    Ok((h, _)) => {
                        h.close(lib.as_ref());
                        Err("annotation strip changed page count".into())
                    }
                    Err(e) => Err(e),
                },
                None => Ok(None),
            };
            let _ = reply.send(out);
        }
        ControlJob::Close { key } => {
            mailbox.unpublish_doc(&key);
            if let Some(d) = docs.remove(&key) {
                d.close(lib.as_ref());
            }
        }
        ControlJob::AttachOpt { key, doc_gen, full_opt, mipmap } => {
            let Some(doc) = docs.get_mut(&key) else { return };
            if doc.doc_gen != doc_gen {
                return;
            }
            let mut changed = false;
            if let Some(fb) = full_opt {
                if let Ok((h, n)) = PdfHandle::new(lib.as_ref(), Arc::new(fb)) {
                    if n == doc.page_count {
                        let old = std::mem::replace(&mut doc.full, h);
                        old.close(lib.as_ref());
                        changed = true;
                    } else {
                        h.close(lib.as_ref());
                    }
                }
            }
            if let Some(mb) = mipmap {
                if let Ok((h, n)) = PdfHandle::new(lib.as_ref(), Arc::new(mb)) {
                    if n == doc.page_count {
                        if let Some(old) = doc.mipmap.replace(h) {
                            old.close(lib.as_ref());
                        }
                        changed = true;
                    } else {
                        h.close(lib.as_ref());
                    }
                }
            }
            if changed {
                doc.shared_gen += 1;
                doc.publish_snapshot(&key, &mailbox);
            }
        }
        ControlJob::DocInfo { key, reply } => {
            let out = match docs.get(&key) {
                Some(doc) => doc
                    .orig_bytes_or_read()
                    .map(|b| extract_doc_info(lib.as_ref(), doc.full.handle, doc.page_count, &b)),
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::DocInfoPre { key, rots, ocgs, reply } => {
            let out = match docs.get(&key) {
                Some(doc) => Ok(extract_doc_info_parts(
                    lib.as_ref(),
                    doc.full.handle,
                    doc.page_count,
                    rots,
                    ocgs,
                )),
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::PageBox { key, page, reply } => {
            let out = match docs.get_mut(&key) {
                Some(doc) => doc
                    .full
                    .page_handle(lib.as_ref(), page)
                    .map(|p| extract_page_box(lib.as_ref(), doc.full.handle, p, page)),
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::PageLinks { key, page, reply } => {
            let out = match docs.get_mut(&key) {
                Some(doc) => doc
                    .full
                    .page_handle(lib.as_ref(), page)
                    .map(|p| extract_page_links(lib.as_ref(), doc.full.handle, p, page)),
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::PageTextBoxes { key, page, reply } => {
            let out = match docs.get_mut(&key) {
                Some(doc) => doc
                    .full
                    .page_handle(lib.as_ref(), page)
                    .map(|p| extract_page_text_boxes(lib.as_ref(), doc.full.handle, p, page)),
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::SearchDoc { key, page_filter, query, case_sensitive, whole_word, regex_mode, max_hits, reply } => {
            let out = match docs.get(&key) {
                Some(doc) => {
                    if let Some(p) = page_filter {
                        if p >= doc.page_count {
                            Err(format!(
                                "page index {p} out of range (document has {} pages, 0..{})",
                                doc.page_count,
                                doc.page_count.saturating_sub(1)
                            ))
                        } else {
                            Ok(search_document_pages(
                                lib.as_ref(),
                                doc.full.handle,
                                doc.page_count,
                                Some(p),
                                &query,
                                case_sensitive,
                                whole_word,
                                regex_mode,
                                max_hits,
                            ))
                        }
                    } else {
                        Ok(search_document_pages(
                            lib.as_ref(),
                            doc.full.handle,
                            doc.page_count,
                            None,
                            &query,
                            case_sensitive,
                            whole_word,
                            regex_mode,
                            max_hits,
                        ))
                    }
                }
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::AutomarkRegions { key, pages, regions, reply } => {
            let out = match docs.get(&key) {
                Some(doc) => Ok(automark_regions_doc(
                    lib.as_ref(),
                    doc.full.handle,
                    doc.page_count,
                    &pages,
                    &regions,
                )),
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::BatchLinkScan { key, targets, skip_self_page, max_links, reply } => {
            let out = match docs.get(&key) {
                Some(doc) => Ok(batch_link_scan_doc(
                    lib.as_ref(),
                    doc.full.handle,
                    doc.page_count,
                    &targets,
                    skip_self_page,
                    max_links,
                )),
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::PageTextCharCounts { key, pages, reply } => {
            let out = match docs.get(&key) {
                Some(doc) => Ok(page_text_char_counts_doc(
                    lib.as_ref(),
                    doc.full.handle,
                    doc.page_count,
                    &pages,
                )),
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::SetOcgs { key, hidden_ids, reply } => {
            mailbox.clear_spec(&key);
            let out = match docs.get_mut(&key) {
                Some(doc) => {
                    let rebuilt = match doc.orig_bytes_or_read() {
                        Ok(orig) => {
                            if hidden_ids.is_empty() {
                                Ok(orig)
                            } else {
                                rewrite_ocg_visibility(&orig, &hidden_ids).map(Arc::new)
                            }
                        }
                        Err(e) => Err(e),
                    };
                    match rebuilt {
                        Ok(new_bytes) => match PdfHandle::new(lib.as_ref(), Arc::clone(&new_bytes)) {
                            Ok((new_full, count)) if count == doc.page_count => {
                                // Cancel any in-flight display optimiser for the previous layer state.
                                doc.opt_cancel.store(true, Ordering::Relaxed);
                                let old_full = std::mem::replace(&mut doc.full, new_full);
                                old_full.close(lib.as_ref());
                                if let Some(old_mip) = doc.mipmap.take() {
                                    old_mip.close(lib.as_ref());
                                }
                                let new_gen = *next_doc_gen;
                                *next_doc_gen += 1;
                                doc.doc_gen = new_gen;
                                let (opt_done, opt_cancel, opt_wait_budget) =
                                    start_opt_for_doc(&key, new_gen, &new_bytes, &mailbox, true);
                                doc.opt_done = opt_done;
                                doc.opt_cancel = opt_cancel;
                                doc.opt_wait_budget = opt_wait_budget;
                                doc.shared_gen += 1;
                                doc.publish_snapshot(&key, &mailbox);
                                Ok(())
                            }
                            Ok((h, _)) => {
                                h.close(lib.as_ref());
                                Err("OCG rewrite changed page count".into())
                            }
                            Err(e) => Err(e),
                        },
                        Err(e) => Err(e),
                    }
                }
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::DocBytes { key, reply } => {
            let out = match docs.get(&key) {
                Some(doc) => {
                    if let Some(ref b) = doc.orig_bytes {
                        Ok(DocBytesReply::Mem(Arc::clone(b)))
                    } else if let Some(ref p) = doc.disk_path {
                        Ok(DocBytesReply::Disk(p.clone()))
                    } else {
                        Err("document bytes unavailable".into())
                    }
                }
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::PageDisplaySize { key, page, reply } => {
            let out = match docs.get(&key) {
                Some(doc) => {
                    let mut sz = FS_SIZEF { width: 612.0, height: 792.0 };
                    let ok = unsafe { lib.FPDF_GetPageSizeByIndexF(doc.full.handle, page, &mut sz) != 0 };
                    if ok && sz.width > 0.0 && sz.height > 0.0 {
                        Ok((sz.width, sz.height))
                    } else {
                        Err(format!("page {page} out of range"))
                    }
                }
                None => Err("document not open in the renderer".into()),
            };
            let _ = reply.send(out);
        }
        ControlJob::FilePreview { bytes, max_w, max_h, reply } => {
            let _ = reply.send(render_file_preview_rgba(lib.as_ref(), &bytes, max_w, max_h));
        }
        ControlJob::SnapshotPreview { bytes, scale, max_dim, reply } => {
            let _ = reply.send(render_snapshot_preview_rgba(lib.as_ref(), &bytes, scale, max_dim));
        }
    };

    while let Some(popped) = mailbox.pop() {
        match popped {
            PoppedJob::Control(c) => apply_control(c, &mut docs, &mut next_doc_gen),
            PoppedJob::Render(job) => {
                if mailbox.is_stale(&job.key, job.page, job.gen) {
                    job.fail(CANCELLED_ERR.into());
                    continue;
                }
                mailbox.set_primary_busy(true);
                // Wait briefly on Tile 1 ONLY when a warm `.fxopt` disk cache hit
                // exists (~5–15 ms) or a compact file shows genuine BIM-style SMask
                // explosion; normal PDFs and large cold files render immediately
                // with 0 ms wait while the optimiser finishes asynchronously.
                if let Some(doc) = docs.get_mut(&job.key) {
                    if let Some(wait_dur) = doc.opt_wait_budget.take() {
                        let (lock, cv) = &*doc.opt_done;
                        if let Ok(guard) = lock.lock() {
                            if !*guard {
                                let _ = cv.wait_timeout_while(guard, wait_dur, |done| !*done);
                            }
                        }
                        // Drain any AttachOpt (or Close) that just landed!
                        for c in mailbox.drain_control() {
                            apply_control(c, &mut docs, &mut next_doc_gen);
                        }
                    }
                }
                if mailbox.is_stale(&job.key, job.page, job.gen) {
                    mailbox.set_primary_busy(false);
                    job.fail(CANCELLED_ERR.into());
                    continue;
                }
                let out = match docs.get_mut(&job.key) {
                    Some(doc) => {
                        let handle = if job.scale <= MIP_MAX_SCALE {
                            doc.mipmap.as_mut().unwrap_or(&mut doc.full)
                        } else {
                            &mut doc.full
                        };
                        // A pixel of margin all round, so the blur at a tile's edge sees
                        // the same neighbours as one in the middle; without it every tile
                        // boundary would show as a seam.
                        if job.sharpen {
                            render(lib.as_ref(), handle, job.page, job.scale, job.x - 1.0, job.y - 1.0, job.w + 2, job.h + 2)
                        } else {
                            render(lib.as_ref(), handle, job.page, job.scale, job.x, job.y, job.w, job.h)
                        }
                    }
                    None => Err("document not open in the renderer".into()),
                };
                mailbox.set_primary_busy(false);
                if let Some(slot) = job.spec_slot {
                    match out {
                        Ok(raw) => {
                            if job.sharpen {
                                // Run sharpening on our persistent pool off the PDFium thread?
                                // Even inline with `SHARPEN_POOL`, 2 MP takes ~1–2 ms and
                                // completes the speculative slot immediately.
                                let sharp_px = sharpened(&raw, job.w as usize + 2, job.h as usize + 2);
                                return_scratch_buf(raw);
                                slot.finish(Ok(sharp_px));
                            } else {
                                slot.finish(Ok(raw));
                            }
                        }
                        Err(e) => slot.finish(Err(e)),
                    }
                } else if let Some(tx) = job.reply {
                    let _ = tx.send(out.map(|px| RenderedTile {
                        px,
                        already_sharpened: false,
                    }));
                }
            }
        }
    }
}

/// Background driver thread for one `--pdfium-worker` child process.
/// Pops tiles from the shared `Mailbox` only while the primary in-process
/// PDFium thread is busy or multiple tiles are queued, giving true multi-core
/// PDFium parallelism with zero IPC penalty on single-tile bursts.
fn run_worker_driver(wid: usize, lib_path: PathBuf, mailbox: Arc<Mailbox>) {
    let mut client = match WorkerClient::spawn(&lib_path) {
        Ok(c) => {
            eprintln!("pdfium-pool: worker {wid} ready");
            c
        }
        Err(e) => {
            eprintln!("pdfium-pool: worker {wid} disabled ({e})");
            return;
        }
    };
    let mut closed_cursor = 0u64;
    let mut respawns = 0usize;

    while let Some(maybe_job) = mailbox.pop_worker_render(closed_cursor) {
        for closed_key in mailbox.closed_since(&mut closed_cursor) {
            client.close_doc(&closed_key);
        }
        let Some(job) = maybe_job else {
            continue;
        };
        if mailbox.is_stale(&job.key, job.page, job.gen) {
            job.fail(CANCELLED_ERR.into());
            continue;
        }
        let Some(snap) = mailbox.get_shared_doc(&job.key) else {
            // Document not yet published or already closed — hand back to primary.
            mailbox.requeue_render(job);
            continue;
        };
        let variant = if job.scale <= MIP_MAX_SCALE && snap.mipmap_bytes.is_some() {
            1u8
        } else {
            0u8
        };

        let sync_res = client.ensure_synced_doc(&job.key, variant, &snap);
        let tile_res = match sync_res {
            Ok(()) => client.render_tile(
                &job.key,
                variant,
                job.page,
                job.scale,
                job.x,
                job.y,
                job.w,
                job.h,
                job.sharpen,
            ),
            Err(e) => Err(e),
        };
        match tile_res {
            Ok(px) => {
                if let Some(slot) = job.spec_slot {
                    slot.finish(Ok(px));
                } else if let Some(tx) = job.reply {
                    let _ = tx.send(Ok(RenderedTile {
                        px,
                        already_sharpened: job.sharpen,
                    }));
                }
            }
            Err(_) => {
                // Worker pipe broke or child crashed: seamlessly hand the tile back
                // to the primary thread so no tile ever fails, then attempt at most 1 respawn.
                mailbox.requeue_render(job);
                if respawns >= 1 {
                    return;
                }
                respawns += 1;
                match WorkerClient::spawn(&lib_path) {
                    Ok(c) => client = c,
                    Err(_) => return,
                }
            }
        }
    }
}

/// Bounded scratch buffer pool so PDFium render buffers (up to 16 MB each) reuse
/// pre-faulted physical RAM instead of hitting kernel `mmap`/page-fault/`munmap`
/// on every tile.
static SCRATCH_POOL: OnceLock<Mutex<Vec<Vec<u8>>>> = OnceLock::new();
const SCRATCH_POOL_MAX_BUFS: usize = 4;
const SCRATCH_POOL_MAX_CAP: usize = 20 * 1024 * 1024;

fn take_white_buf(len: usize) -> Vec<u8> {
    let pool = SCRATCH_POOL.get_or_init(|| Mutex::new(Vec::with_capacity(SCRATCH_POOL_MAX_BUFS)));
    let recycled = pool.lock().ok().and_then(|mut v| {
        // Pick the smallest cached buffer that already fits `len` (zero realloc).
        let best = v
            .iter()
            .enumerate()
            .filter(|(_, b)| b.capacity() >= len)
            .min_by_key(|(_, b)| b.capacity())
            .map(|(i, _)| i);
        best.map(|i| v.swap_remove(i))
    });
    match recycled {
        Some(mut buf) => {
            buf.clear();
            buf.resize(len, 255);
            buf
        }
        None => vec![255u8; len],
    }
}

fn return_scratch_buf(buf: Vec<u8>) {
    if buf.capacity() == 0 || buf.capacity() > SCRATCH_POOL_MAX_CAP {
        return;
    }
    let pool = SCRATCH_POOL.get_or_init(|| Mutex::new(Vec::with_capacity(SCRATCH_POOL_MAX_BUFS)));
    if let Ok(mut v) = pool.lock() {
        if v.len() < SCRATCH_POOL_MAX_BUFS {
            v.push(buf);
        } else if let Some((min_i, min_cap)) = v.iter().enumerate().min_by_key(|(_, b)| b.capacity()).map(|(i, b)| (i, b.capacity())) {
            if buf.capacity() > min_cap {
                v[min_i] = buf;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn render(
    lib: &dyn PdfiumLibraryBindings,
    doc: &mut PdfHandle,
    page: i32,
    scale: f32,
    x: f32,
    y: f32,
    w: u32,
    h: u32,
) -> Result<Vec<u8>, String> {
    if w == 0 || h == 0 || w > MAX_TILE_PX || h > MAX_TILE_PX {
        return Err(format!("bad tile size {w}x{h}"));
    }
    if !(scale.is_finite() && scale > 0.0) {
        return Err(format!("bad scale {scale}"));
    }
    let p = doc.page_handle(lib, page)?;
    let stride = w as usize * 4;
    // Reuse a pre-faulted scratch buffer and fill opaque white (0xFF) in one pass.
    let mut buf = take_white_buf(stride * h as usize);
    unsafe {
        let bmp = lib.FPDFBitmap_CreateEx(w as i32, h as i32, FPDF_BITMAP_BGRA, buf.as_mut_ptr() as *mut c_void, stride as i32);
        if bmp.is_null() {
            return Err("PDFium could not allocate the bitmap".into());
        }
        let m = FS_MATRIX { a: scale, b: 0.0, c: 0.0, d: scale, e: -x, f: -y };
        let clip = FS_RECTF { left: 0.0, top: 0.0, right: w as f32, bottom: h as f32 };
        // REVERSE_BYTE_ORDER makes the output RGBA, which is what `ImageData`
        // takes, so the frontend does not swizzle 16MB per tile
        lib.FPDF_RenderPageBitmapWithMatrix(bmp, p, &m, &clip, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
        if let Some(ref form) = doc.form {
            form.draw(lib, bmp, p, scale, x, y);
        }
        lib.FPDFBitmap_Destroy(bmp);
    }
    Ok(buf)
}

// ------------------------------------------------------------------ display-only PDF accelerator

struct PrescanProfile {
    /// Whether the background display optimiser should inspect this document.
    should_opt: bool,
    /// Clear BIM-style raster explosion (many soft masks / dozens of JPEGs) where
    /// a brief bounded first-tile wait beats rendering an unoptimised 600-DPI sheet.
    cold_heavy: bool,
}

/// Sub-millisecond raw-byte scan: skip `lopdf` parsing altogether on pure
/// vector sheets that carry no soft masks and few/no raster images, and
/// separate ordinary PDFs from heavy BIM raster explosions so Page 1 never
/// stalls waiting on a background optimiser that won't finish in time.
fn prescan_image_profile(bytes: &[u8]) -> PrescanProfile {
    let mut images = 0usize;
    let mut smasks = 0usize;
    let mut dcts = 0usize;
    let mut has_objstm = false;
    let mut i = 0;
    let len = bytes.len();
    while i + 6 < len {
        if bytes[i] == b'/' {
            let rest = &bytes[i..];
            if rest.starts_with(b"/Image") && !rest.starts_with(b"/ImageB") && !rest.starts_with(b"/ImageC") && !rest.starts_with(b"/ImageI") && !rest.starts_with(b"/ImageMask") {
                images += 1;
                i += 6;
                continue;
            }
            if rest.starts_with(b"/SMask") {
                smasks += 1;
                i += 6;
                continue;
            }
            if rest.starts_with(b"/DCTDecode") {
                dcts += 1;
                i += 10;
                continue;
            }
            if rest.starts_with(b"/ObjStm") {
                has_objstm = true;
                i += 7;
                continue;
            }
        }
        i += 1;
    }
    let should_opt = smasks > 0 || dcts >= 1 || images >= 4 || (has_objstm && len >= 128 * 1024);
    let cold_heavy = smasks >= 16 || (smasks >= 4 && dcts >= 16) || dcts >= 48;
    PrescanProfile { should_opt, cold_heavy }
}

fn has_display_cache(bytes: &[u8]) -> bool {
    if bytes.len() < DISPLAY_OPT_CACHE_MIN_INPUT {
        return false;
    }
    display_opt_cache_dir().join(display_cache_key(bytes)).exists()
}

fn start_opt_for_doc(
    key: &str,
    doc_gen: u64,
    bytes: &Arc<Vec<u8>>,
    mailbox: &Arc<Mailbox>,
    allow_wait: bool,
) -> (Arc<(Mutex<bool>, Condvar)>, Arc<AtomicBool>, Option<Duration>) {
    let opt_done = Arc::new((Mutex::new(false), Condvar::new()));
    let opt_cancel = Arc::new(AtomicBool::new(false));
    if bytes.len() > OPT_MAX_INPUT_BYTES {
        if let Ok(mut done) = opt_done.0.lock() {
            *done = true;
        }
        return (opt_done, opt_cancel, None);
    }
    let prof = prescan_image_profile(bytes);
    if !prof.should_opt {
        if let Ok(mut done) = opt_done.0.lock() {
            *done = true;
        }
        return (opt_done, opt_cancel, None);
    }
    let wait_budget = if !allow_wait {
        None
    } else if has_display_cache(bytes) {
        Some(OPT_CACHE_HIT_WAIT)
    } else if prof.cold_heavy && bytes.len() <= OPT_COLD_WAIT_MAX_BYTES {
        Some(OPT_COLD_HEAVY_WAIT)
    } else {
        None
    };
    spawn_display_optimizer(
        key.to_string(),
        doc_gen,
        Arc::clone(bytes),
        Arc::clone(mailbox),
        Arc::clone(&opt_done),
        Arc::clone(&opt_cancel),
    );
    (opt_done, opt_cancel, wait_budget)
}

/// Fast 128-bit + length content digest over 8-byte words (~0.3 ms for 7 MB).
fn display_cache_key(bytes: &[u8]) -> String {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut chunks = bytes.chunks_exact(8);
    for c in &mut chunks {
        let w = u64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]);
        h1 ^= w;
        h1 = h1.wrapping_mul(0x100_0000_01b3).rotate_left(27);
        h2 = h2.wrapping_add(w.wrapping_mul(0xbf58_476d_1ce4_e5b9));
        h2 = (h2 ^ (h2 >> 30)).wrapping_mul(0x94d0_49bb_1331_11eb);
    }
    for &b in chunks.remainder() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x100_0000_01b3);
        h2 = h2.wrapping_mul(31).wrapping_add(b as u64);
    }
    h1 ^= bytes.len() as u64;
    h2 ^= (bytes.len() as u64).rotate_left(17);
    format!("{h1:016x}{h2:016x}_{:x}.fxopt", bytes.len())
}

fn display_opt_cache_dir() -> PathBuf {
    crate::app_data_dir().join("cache").join("display-opt")
}

fn encode_display_cache(res: &DisplayOptResult) -> Vec<u8> {
    let full_len = res.full_opt.as_ref().map_or(0usize, |v| v.len());
    let mip_len = res.mipmap.as_ref().map_or(0usize, |v| v.len());
    let total = 8 + 4 * 3 + 8 * 2 + 4 * 2 + full_len + mip_len + (res.solid_ids.len() + res.non_solid_ids.len()) * 6;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(DISPLAY_OPT_CACHE_MAGIC);
    out.extend_from_slice(&(res.solid_images as u32).to_le_bytes());
    out.extend_from_slice(&(res.dropped_smasks as u32).to_le_bytes());
    out.extend_from_slice(&(res.downsampled_images as u32).to_le_bytes());
    out.extend_from_slice(&(full_len as u64).to_le_bytes());
    out.extend_from_slice(&(mip_len as u64).to_le_bytes());
    out.extend_from_slice(&(res.solid_ids.len() as u32).to_le_bytes());
    out.extend_from_slice(&(res.non_solid_ids.len() as u32).to_le_bytes());
    if let Some(ref f) = res.full_opt {
        out.extend_from_slice(f);
    }
    if let Some(ref m) = res.mipmap {
        out.extend_from_slice(m);
    }
    for &(n, g) in &res.solid_ids {
        out.extend_from_slice(&n.to_le_bytes());
        out.extend_from_slice(&g.to_le_bytes());
    }
    for &(n, g) in &res.non_solid_ids {
        out.extend_from_slice(&n.to_le_bytes());
        out.extend_from_slice(&g.to_le_bytes());
    }
    out
}

fn decode_display_cache(buf: &[u8]) -> Option<DisplayOptResult> {
    const HDR: usize = 8 + 4 * 3 + 8 * 2 + 4 * 2;
    if buf.len() < HDR || &buf[..8] != DISPLAY_OPT_CACHE_MAGIC {
        return None;
    }
    let u32_at = |o: usize| u32::from_le_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]);
    let u64_at = |o: usize| {
        u64::from_le_bytes([
            buf[o],
            buf[o + 1],
            buf[o + 2],
            buf[o + 3],
            buf[o + 4],
            buf[o + 5],
            buf[o + 6],
            buf[o + 7],
        ])
    };
    let solid_images = u32_at(8) as usize;
    let dropped_smasks = u32_at(12) as usize;
    let downsampled_images = u32_at(16) as usize;
    let full_len = u64_at(20) as usize;
    let mip_len = u64_at(28) as usize;
    let solid_count = u32_at(36) as usize;
    let non_solid_count = u32_at(40) as usize;
    let need = HDR
        .checked_add(full_len)?
        .checked_add(mip_len)?
        .checked_add(solid_count.checked_mul(6)?)?
        .checked_add(non_solid_count.checked_mul(6)?)?;
    if buf.len() != need {
        return None;
    }
    let mut off = HDR;
    let full_opt = if full_len > 0 {
        let v = buf[off..off + full_len].to_vec();
        off += full_len;
        Some(v)
    } else {
        None
    };
    let mipmap = if mip_len > 0 {
        let v = buf[off..off + mip_len].to_vec();
        off += mip_len;
        Some(v)
    } else {
        None
    };
    let mut solid_ids = HashSet::with_capacity(solid_count);
    for _ in 0..solid_count {
        let n = u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]);
        let g = u16::from_le_bytes([buf[off + 4], buf[off + 5]]);
        solid_ids.insert((n, g));
        off += 6;
    }
    let mut non_solid_ids = HashSet::with_capacity(non_solid_count);
    for _ in 0..non_solid_count {
        let n = u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]);
        let g = u16::from_le_bytes([buf[off + 4], buf[off + 5]]);
        non_solid_ids.insert((n, g));
        off += 6;
    }
    Some(DisplayOptResult {
        full_opt,
        mipmap,
        solid_images,
        dropped_smasks,
        downsampled_images,
        solid_ids,
        non_solid_ids,
    })
}

fn read_display_cache(dir: &Path, key: &str) -> Option<DisplayOptResult> {
    let path = dir.join(key);
    let data = std::fs::read(&path).ok()?;
    let decoded = decode_display_cache(&data)?;
    // Touch mtime for LRU ordering (best-effort; ignore read-only errors).
    if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&path) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
    Some(decoded)
}

fn write_display_cache_and_prune(dir: &Path, key: &str, payload: &[u8], max_bytes: u64) {
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let final_path = dir.join(key);
    let tmp_name = format!("{key}.tmp.{}", std::process::id());
    let tmp_path = dir.join(tmp_name);
    if std::fs::write(&tmp_path, payload).is_ok() {
        if std::fs::rename(&tmp_path, &final_path).is_err() {
            let _ = std::fs::remove_file(&tmp_path);
        }
    } else {
        let _ = std::fs::remove_file(&tmp_path);
    }
    // Enforce LRU size cap across `.fxopt` entries.
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total = 0u64;
    for ent in rd.flatten() {
        let p = ent.path();
        if p.extension().and_then(|e| e.to_str()) != Some("fxopt") {
            continue;
        }
        let Ok(meta) = ent.metadata() else { continue };
        let sz = meta.len();
        let mt = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        total = total.saturating_add(sz);
        entries.push((p, sz, mt));
    }
    if total <= max_bytes {
        return;
    }
    entries.sort_by_key(|(_, _, mt)| *mt);
    for (p, sz, _) in entries {
        if total <= max_bytes {
            break;
        }
        if p == final_path {
            continue;
        }
        if std::fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(sz);
        }
    }
}

/// Fast pure-integer separable box/area downsampler (`dw <= sw`, `dh <= sh`)
/// for 1-channel Gray or 3-channel RGB images. Touches every source pixel once
/// sequentially with an L1-resident accumulator — 5–10× faster than generic
/// float resampling while eliminating moiré on high-DPI CAD/BIM rasters.
fn downsample_area(src: &[u8], sw: u32, sh: u32, dw: u32, dh: u32, ch: usize) -> Vec<u8> {
    let (sw_u, sh_u, dw_u, dh_u) = (sw as usize, sh as usize, dw as usize, dh as usize);
    if dw_u == sw_u && dh_u == sh_u {
        return src.to_vec();
    }
    let mut sx_ranges: Vec<(usize, usize)> = Vec::with_capacity(dw_u);
    for dx in 0..dw_u {
        let x0 = ((dx as u64 * sw as u64) / dw as u64) as usize;
        let x1 = (((dx as u64 + 1) * sw as u64 + dw as u64 - 1) / dw as u64)
            .max(x0 as u64 + 1)
            .min(sw as u64) as usize;
        sx_ranges.push((x0, x1));
    }
    let mut out = vec![0u8; dw_u * dh_u * ch];
    let mut acc = vec![0u32; dw_u * ch];
    let row_stride = sw_u * ch;
    for dy in 0..dh_u {
        let y0 = ((dy as u64 * sh as u64) / dh as u64) as usize;
        let y1 = (((dy as u64 + 1) * sh as u64 + dh as u64 - 1) / dh as u64)
            .max(y0 as u64 + 1)
            .min(sh as u64) as usize;
        let y_count = (y1 - y0) as u32;
        acc.fill(0);
        if ch == 3 {
            for sy in y0..y1 {
                let row = &src[sy * row_stride..(sy + 1) * row_stride];
                for (dx, &(x0, x1)) in sx_ranges.iter().enumerate() {
                    let mut r = 0u32;
                    let mut g = 0u32;
                    let mut b = 0u32;
                    let mut idx = x0 * 3;
                    let end = x1 * 3;
                    while idx < end {
                        r += row[idx] as u32;
                        g += row[idx + 1] as u32;
                        b += row[idx + 2] as u32;
                        idx += 3;
                    }
                    let a = dx * 3;
                    acc[a] += r;
                    acc[a + 1] += g;
                    acc[a + 2] += b;
                }
            }
            let out_row = &mut out[dy * dw_u * 3..(dy + 1) * dw_u * 3];
            for (dx, &(x0, x1)) in sx_ranges.iter().enumerate() {
                let count = y_count * (x1 - x0) as u32;
                let half = count >> 1;
                let a = dx * 3;
                out_row[a] = ((acc[a] + half) / count) as u8;
                out_row[a + 1] = ((acc[a + 1] + half) / count) as u8;
                out_row[a + 2] = ((acc[a + 2] + half) / count) as u8;
            }
        } else {
            for sy in y0..y1 {
                let row = &src[sy * row_stride..(sy + 1) * row_stride];
                for (dx, &(x0, x1)) in sx_ranges.iter().enumerate() {
                    let mut s = 0u32;
                    for &v in &row[x0..x1] {
                        s += v as u32;
                    }
                    acc[dx] += s;
                }
            }
            let out_row = &mut out[dy * dw_u..(dy + 1) * dw_u];
            for (dx, &(x0, x1)) in sx_ranges.iter().enumerate() {
                let count = y_count * (x1 - x0) as u32;
                out_row[dx] = ((acc[dx] + (count >> 1)) / count) as u8;
            }
        }
    }
    out
}

fn spawn_display_optimizer(
    key: String,
    doc_gen: u64,
    bytes: Arc<Vec<u8>>,
    mailbox: Arc<Mailbox>,
    opt_done: Arc<(Mutex<bool>, Condvar)>,
    cancel: Arc<AtomicBool>,
) {
    let _ = std::thread::Builder::new().name("pdfium-opt".into()).spawn(move || {
        let t0 = Instant::now();
        let cache_dir = display_opt_cache_dir();
        let (res, from_cache) = if cancel.load(Ordering::Relaxed) {
            (None, false)
        } else {
            build_display_docs_with_cache(
                &bytes,
                &cancel,
                Some(&cache_dir),
                DISPLAY_OPT_CACHE_MIN_INPUT,
                DISPLAY_OPT_CACHE_MAX_BYTES,
                false,
            )
        };
        if !cancel.load(Ordering::Relaxed) {
            if let Some(opt) = res {
                if !opt.solid_ids.is_empty() || !opt.non_solid_ids.is_empty() {
                    mailbox.publish_solid_cache(
                        &key,
                        Arc::new(ImageSolidCache {
                            solid_ids: opt.solid_ids,
                            non_solid_ids: opt.non_solid_ids,
                        }),
                    );
                }
                if opt.full_opt.is_some() || opt.mipmap.is_some() {
                    eprintln!(
                        "pdfium-opt: {} {} {} solid images, {} redundant SMasks, downsampled {} images in {:.1}ms",
                        key,
                        if from_cache { "cached" } else { "collapsed" },
                        opt.solid_images,
                        opt.dropped_smasks,
                        opt.downsampled_images,
                        t0.elapsed().as_secs_f64() * 1000.0
                    );
                    let _ = mailbox.push_control(ControlJob::AttachOpt {
                        key,
                        doc_gen,
                        full_opt: opt.full_opt,
                        mipmap: opt.mipmap,
                    });
                }
            }
        }
        let (lock, cv) = &*opt_done;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cv.notify_all();
        }
    });
}

pub(crate) struct DisplayOptResult {
    full_opt: Option<Vec<u8>>,
    mipmap: Option<Vec<u8>>,
    solid_images: usize,
    dropped_smasks: usize,
    downsampled_images: usize,
    solid_ids: HashSet<ObjectId>,
    non_solid_ids: HashSet<ObjectId>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SimpleColorSpace {
    Rgb,
    Gray,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ImageFilter {
    None,
    Flate,
    Dct,
}

struct ImageCandidate {
    id: ObjectId,
    w: u32,
    h: u32,
    cs: SimpleColorSpace,
    filter: ImageFilter,
    smask: Option<ObjectId>,
    max_w_pt: f64,
    max_h_pt: f64,
    use_count: usize,
}

enum SmaskClass {
    /// Completely opaque (`255`, or JPEG-quantised `254`): safe to drop `/SMask`.
    Opaque,
    /// Constant partial alpha `v` (0..=254): collapse `/SMask` stream to 1×1 raw `[v]`.
    Uniform(u8),
    /// Non-uniform alpha mask: keep for full-res, downsample alongside parent in mipmap.
    Varying { w: u32, h: u32, pixels: Vec<u8> },
}

enum ImgOpt {
    Solid { cs: SimpleColorSpace, pixel: [u8; 3] },
    NonSolid,
    Downsampled { cs: SimpleColorSpace, w: u32, h: u32, raw: Vec<u8> },
}

fn single_filter(dict: &Dictionary, doc: &Document) -> Option<ImageFilter> {
    let Ok(f) = dict.get(b"Filter") else {
        return Some(ImageFilter::None);
    };
    let f = deref(doc, f);
    let name = match f {
        Object::Name(n) => Some(n.as_slice()),
        Object::Array(arr) if arr.len() == 1 => deref(doc, &arr[0]).as_name().ok(),
        _ => None,
    }?;
    match name {
        b"DCTDecode" => Some(ImageFilter::Dct),
        b"FlateDecode" => Some(ImageFilter::Flate),
        _ => None,
    }
}

fn simple_colorspace(dict: &Dictionary, doc: &Document) -> Option<SimpleColorSpace> {
    let cs = deref(doc, dict.get(b"ColorSpace").ok()?);
    match cs.as_name().ok()? {
        b"DeviceRGB" => Some(SimpleColorSpace::Rgb),
        b"DeviceGray" => Some(SimpleColorSpace::Gray),
        _ => None,
    }
}

fn deref<'a>(doc: &'a Document, obj: &'a Object) -> &'a Object {
    match obj {
        Object::Reference(id) => doc.objects.get(id).unwrap_or(obj),
        _ => obj,
    }
}

fn obj_f64(o: &Object) -> Option<f64> {
    match o {
        Object::Real(f) => Some(*f as f64),
        Object::Integer(i) => Some(*i as f64),
        _ => None,
    }
}

/// 2D affine matrix `[a, b, c, d, e, f]` matching PDF `cm` convention.
#[derive(Clone, Copy)]
struct Ctm([f64; 6]);

impl Ctm {
    const ID: Self = Self([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
    fn concat(self, m: [f64; 6]) -> Self {
        let [a1, b1, c1, d1, e1, f1] = m;
        let [a2, b2, c2, d2, e2, f2] = self.0;
        Self([
            a1 * a2 + b1 * c2,
            a1 * b2 + b1 * d2,
            c1 * a2 + d1 * c2,
            c1 * b2 + d1 * d2,
            e1 * a2 + f1 * c2 + e2,
            e1 * b2 + f1 * d2 + f2,
        ])
    }
    fn unit_size(self) -> (f64, f64) {
        let [a, b, c, d, _, _] = self.0;
        (a.hypot(b), c.hypot(d))
    }
}

/// Resolve a page's `/Resources` dict, walking `/Parent` if inherited.
fn page_resources<'a>(doc: &'a Document, page_id: ObjectId) -> Option<&'a Dictionary> {
    let mut cur = Some(page_id);
    let mut depth = 0;
    while let Some(id) = cur {
        depth += 1;
        if depth > 32 {
            break;
        }
        let Ok(d) = doc.get_dictionary(id) else { break };
        if let Ok(res) = d.get(b"Resources") {
            if let Ok(rd) = deref(doc, res).as_dict() {
                return Some(rd);
            }
        }
        cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    None
}

fn xobject_map(doc: &Document, res: Option<&Dictionary>) -> HashMap<Vec<u8>, ObjectId> {
    let mut map = HashMap::new();
    let Some(res) = res else { return map };
    let Ok(xo) = res.get(b"XObject") else { return map };
    let Ok(dict) = deref(doc, xo).as_dict() else { return map };
    for (k, v) in dict.iter() {
        if let Ok(id) = v.as_reference() {
            map.insert(k.clone(), id);
        }
    }
    map
}

#[derive(Default)]
struct ImageUsage {
    max_w_pt: f64,
    max_h_pt: f64,
    total_uses: usize,
    max_page_uses: usize,
}

/// Walk a content stream (and any nested Form XObjects) collecting the drawn
/// bounding size in PDF points and placement counts for every Image XObject.
fn walk_stream_usage(
    doc: &Document,
    stream_bytes: &[u8],
    res: Option<&Dictionary>,
    init_ctm: Ctm,
    page_counts: &mut HashMap<ObjectId, usize>,
    usage: &mut HashMap<ObjectId, ImageUsage>,
    visiting_forms: &mut HashSet<ObjectId>,
) {
    let Ok(content) = Content::decode(stream_bytes) else { return };
    let xobjs = xobject_map(doc, res);
    if xobjs.is_empty() {
        return;
    }
    let mut ctm = init_ctm;
    let mut stack: Vec<Ctm> = Vec::with_capacity(16);
    for op in &content.operations {
        match op.operator.as_str() {
            "q" => stack.push(ctm),
            "Q" => {
                if let Some(prev) = stack.pop() {
                    ctm = prev;
                }
            }
            "cm" if op.operands.len() == 6 => {
                if let (Some(a), Some(b), Some(c), Some(d), Some(e), Some(f)) = (
                    obj_f64(&op.operands[0]),
                    obj_f64(&op.operands[1]),
                    obj_f64(&op.operands[2]),
                    obj_f64(&op.operands[3]),
                    obj_f64(&op.operands[4]),
                    obj_f64(&op.operands[5]),
                ) {
                    ctm = ctm.concat([a, b, c, d, e, f]);
                }
            }
            "Do" if op.operands.len() == 1 => {
                let Ok(name) = op.operands[0].as_name() else { continue };
                let Some(&id) = xobjs.get(name) else { continue };
                let Some(Object::Stream(s)) = doc.objects.get(&id) else { continue };
                let sub = s.dict.get(b"Subtype").ok().and_then(|o| deref(doc, o).as_name().ok());
                if sub == Some(b"Image".as_slice()) {
                    let (w_pt, h_pt) = ctm.unit_size();
                    if w_pt.is_finite() && h_pt.is_finite() && w_pt > 0.0 && h_pt > 0.0 {
                        let u = usage.entry(id).or_default();
                        if w_pt > u.max_w_pt {
                            u.max_w_pt = w_pt;
                        }
                        if h_pt > u.max_h_pt {
                            u.max_h_pt = h_pt;
                        }
                        u.total_uses += 1;
                        *page_counts.entry(id).or_insert(0) += 1;
                    }
                } else if sub == Some(b"Form".as_slice()) && visiting_forms.len() < 16 && visiting_forms.insert(id) {
                    let mut form_ctm = ctm;
                    if let Ok(Object::Array(m)) = s.dict.get(b"Matrix").map(|o| deref(doc, o)) {
                        if m.len() == 6 {
                            if let (Some(a), Some(b), Some(c), Some(d), Some(e), Some(f)) = (
                                obj_f64(&m[0]),
                                obj_f64(&m[1]),
                                obj_f64(&m[2]),
                                obj_f64(&m[3]),
                                obj_f64(&m[4]),
                                obj_f64(&m[5]),
                            ) {
                                form_ctm = form_ctm.concat([a, b, c, d, e, f]);
                            }
                        }
                    }
                    let form_res = s
                        .dict
                        .get(b"Resources")
                        .ok()
                        .and_then(|o| deref(doc, o).as_dict().ok())
                        .or(res);
                    if let Ok(raw) = s.decompressed_content() {
                        walk_stream_usage(doc, &raw, form_res, form_ctm, page_counts, usage, visiting_forms);
                    }
                    visiting_forms.remove(&id);
                }
            }
            _ => {}
        }
    }
}

fn decode_image_pixels(stream: &Stream, w: u32, h: u32, cs: SimpleColorSpace, filter: ImageFilter) -> Option<Vec<u8>> {
    let ch = match cs {
        SimpleColorSpace::Rgb => 3usize,
        SimpleColorSpace::Gray => 1usize,
    };
    let expected = (w as usize).checked_mul(h as usize)?.checked_mul(ch)?;
    match filter {
        ImageFilter::Dct => {
            let dyn_img = image::load_from_memory_with_format(&stream.content, ImageFormat::Jpeg).ok()?;
            if dyn_img.width() != w || dyn_img.height() != h {
                return None;
            }
            let buf = match cs {
                SimpleColorSpace::Rgb => dyn_img.to_rgb8().into_raw(),
                SimpleColorSpace::Gray => dyn_img.to_luma8().into_raw(),
            };
            (buf.len() == expected).then_some(buf)
        }
        ImageFilter::Flate => {
            let raw = stream.decompressed_content().ok()?;
            (raw.len() == expected).then_some(raw)
        }
        ImageFilter::None => (stream.content.len() == expected).then(|| stream.content.clone()),
    }
}

fn uniform_rgb(px: &[u8]) -> Option<[u8; 3]> {
    if px.len() < 3 || px.len() % 3 != 0 {
        return None;
    }
    let (r0, g0, b0) = (px[0], px[1], px[2]);
    for c in px.chunks_exact(3) {
        if c[0] != r0 || c[1] != g0 || c[2] != b0 {
            return None;
        }
    }
    Some([r0, g0, b0])
}

fn uniform_gray(px: &[u8]) -> Option<u8> {
    let &first = px.first()?;
    if px.iter().all(|&v| v == first) {
        Some(first)
    } else {
        None
    }
}

fn make_raw_image_stream(w: u32, h: u32, cs: SimpleColorSpace, raw: Vec<u8>, compress_flate: bool) -> Stream {
    let mut dict = Dictionary::new();
    dict.set("Type", "XObject");
    dict.set("Subtype", "Image");
    dict.set("Width", w as i64);
    dict.set("Height", h as i64);
    dict.set(
        "ColorSpace",
        match cs {
            SimpleColorSpace::Rgb => "DeviceRGB",
            SimpleColorSpace::Gray => "DeviceGray",
        },
    );
    dict.set("BitsPerComponent", 8);
    let data = if compress_flate {
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
        if enc.write_all(&raw).is_ok() {
            if let Ok(packed) = enc.finish() {
                dict.set("Filter", "FlateDecode");
                packed
            } else {
                raw
            }
        } else {
            raw
        }
    } else {
        raw
    };
    dict.set("Length", data.len() as i64);
    Stream::new(dict, data)
}

/// Cache-aware wrapper around [`build_display_docs`]: hits `~/.foenixPDF/cache/display-opt`
/// in ~5–15 ms on warm reopen of large BIM/CAD sets and persists cold results off-thread.
pub(crate) fn build_display_docs_with_cache(
    bytes: &[u8],
    cancel: &AtomicBool,
    cache_dir: Option<&Path>,
    min_input_bytes: usize,
    max_cache_bytes: u64,
    sync_write: bool,
) -> (Option<DisplayOptResult>, bool) {
    let cache_key = if let Some(dir) = cache_dir {
        if bytes.len() >= min_input_bytes {
            let k = display_cache_key(bytes);
            if let Some(hit) = read_display_cache(dir, &k) {
                return (Some(hit), true);
            }
            Some((dir.to_path_buf(), k))
        } else {
            None
        }
    } else {
        None
    };

    let res = build_display_docs(bytes, cancel);
    if let (Some((dir, k)), Some(ref opt)) = (cache_key, &res) {
        if (opt.full_opt.is_some() || opt.mipmap.is_some()) && !cancel.load(Ordering::Relaxed) {
            let encoded = encode_display_cache(opt);
            if sync_write {
                write_display_cache_and_prune(&dir, &k, &encoded, max_cache_bytes);
            } else {
                let _ = std::thread::Builder::new().name("pdfium-opt-cache".into()).spawn(move || {
                    write_display_cache_and_prune(&dir, &k, &encoded, max_cache_bytes);
                });
            }
        }
    }
    (res, false)
}

/// Analyse `bytes` and build display-only accelerated PDF byte buffers (lossless
/// full-res and/or low-to-medium-zoom mipmap proxy). Returns `None` when the
/// document has no heavy raster bottlenecks.
fn build_display_docs(bytes: &[u8], cancel: &AtomicBool) -> Option<DisplayOptResult> {
    let doc = load_pdf_mem(bytes).ok()?;
    if doc.is_encrypted() || cancel.load(Ordering::Relaxed) {
        return None;
    }

    // 1. Walk pages in parallel to measure each Image XObject's drawn size
    //    (in PDF points) and per-page placement counts.
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).clamp(1, 8);
    let page_ids: Vec<ObjectId> = doc.get_pages().values().copied().collect();
    let doc_ref = &doc;
    let page_idx = std::sync::atomic::AtomicUsize::new(0);
    let page_parts: Vec<HashMap<ObjectId, ImageUsage>> = std::thread::scope(|scope| {
        let workers = threads.min(page_ids.len().max(1));
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                scope.spawn(|| {
                    let mut local_usage: HashMap<ObjectId, ImageUsage> = HashMap::new();
                    loop {
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let i = page_idx.fetch_add(1, Ordering::Relaxed);
                        if i >= page_ids.len() {
                            break;
                        }
                        let pid = page_ids[i];
                        let res = page_resources(doc_ref, pid);
                        if xobject_map(doc_ref, res).is_empty() {
                            continue;
                        }
                        let Ok(raw) = doc_ref.get_page_content(pid) else { continue };
                        let mut page_counts: HashMap<ObjectId, usize> = HashMap::new();
                        let mut visiting = HashSet::new();
                        walk_stream_usage(doc_ref, &raw, res, Ctm::ID, &mut page_counts, &mut local_usage, &mut visiting);
                        for (id, c) in page_counts {
                            let u = local_usage.entry(id).or_default();
                            if c > u.max_page_uses {
                                u.max_page_uses = c;
                            }
                        }
                    }
                    local_usage
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    let mut usage: HashMap<ObjectId, ImageUsage> = HashMap::new();
    for part in page_parts {
        for (id, u) in part {
            let dst = usage.entry(id).or_default();
            if u.max_w_pt > dst.max_w_pt {
                dst.max_w_pt = u.max_w_pt;
            }
            if u.max_h_pt > dst.max_h_pt {
                dst.max_h_pt = u.max_h_pt;
            }
            dst.total_uses += u.total_uses;
            if u.max_page_uses > dst.max_page_uses {
                dst.max_page_uses = u.max_page_uses;
            }
        }
    }

    // 2. Collect safe 8-bit DeviceRGB / DeviceGray image candidates + SMasks.
    let mut smask_refs: HashSet<ObjectId> = HashSet::new();
    let mut candidates: Vec<ImageCandidate> = Vec::new();
    for (&id, obj) in &doc.objects {
        let Object::Stream(s) = obj else { continue };
        let sub = s.dict.get(b"Subtype").ok().and_then(|o| deref(&doc, o).as_name().ok());
        if sub != Some(b"Image".as_slice()) {
            continue;
        }
        if s.dict.get(b"ImageMask").ok().and_then(|o| o.as_bool().ok()).unwrap_or(false) {
            continue;
        }
        if s.dict.has(b"Mask") || s.dict.has(b"Decode") || s.dict.has(b"Matte") {
            continue;
        }
        let bpc = s.dict.get(b"BitsPerComponent").ok().and_then(|o| o.as_i64().ok()).unwrap_or(8);
        if bpc != 8 {
            continue;
        }
        let w = s.dict.get(b"Width").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0) as u32;
        let h = s.dict.get(b"Height").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0) as u32;
        if w < 16 || h < 16 || (w as u64) * (h as u64) > 64_000_000 {
            continue;
        }
        let Some(cs) = simple_colorspace(&s.dict, &doc) else { continue };
        let Some(filter) = single_filter(&s.dict, &doc) else { continue };
        let smask = s.dict.get(b"SMask").ok().and_then(|o| o.as_reference().ok());
        if let Some(sm) = smask {
            smask_refs.insert(sm);
        }
        let u = usage.get(&id);
        candidates.push(ImageCandidate {
            id,
            w,
            h,
            cs,
            filter,
            smask,
            max_w_pt: u.map_or(0.0, |x| x.max_w_pt),
            max_h_pt: u.map_or(0.0, |x| x.max_h_pt),
            use_count: u.map_or(0, |x| x.max_page_uses),
        });
    }

    // Separate pure SMask objects from primary images.
    let smask_candidates: Vec<(ObjectId, u32, u32, ImageFilter)> = candidates
        .iter()
        .filter(|c| smask_refs.contains(&c.id) && c.cs == SimpleColorSpace::Gray && c.smask.is_none())
        .map(|c| (c.id, c.w, c.h, c.filter))
        .collect();
    let img_candidates: Vec<ImageCandidate> = candidates
        .into_iter()
        .filter(|c| !smask_refs.contains(&c.id) || usage.contains_key(&c.id))
        .collect();

    // 3. Work gate: only run decode/downsample when the document actually has
    //    heavy, repeated, oversampled, or SMask-laden rasters.
    let mut total_placed_px: u64 = 0;
    let mut heavy_single = false;
    for c in &img_candidates {
        let px = (c.w as u64) * (c.h as u64);
        let uses = c.use_count.max(1) as u64;
        total_placed_px = total_placed_px.saturating_add(px.saturating_mul(uses));
        if c.smask.is_some() && px >= 250_000 {
            heavy_single = true;
        }
        if px >= 1_500_000 && c.max_w_pt > 0.0 && c.max_h_pt > 0.0 {
            let d = (c.w as f64 / c.max_w_pt).max(c.h as f64 / c.max_h_pt);
            if d > 3.5 {
                heavy_single = true;
            }
        }
        if px >= 250_000 && c.use_count >= 4 {
            heavy_single = true;
        }
    }
    if total_placed_px < 8_000_000 && !heavy_single {
        return None;
    }

    // 4 & 5. Dynamic work-stealing decode + classify + resize across all cores,
    //        sorted largest-pixel-area first so multi-megapixel logos start
    //        immediately instead of straggling at the tail of one thread.
    enum WorkItem {
        Smask { id: ObjectId, w: u32, h: u32, filter: ImageFilter },
        Image(ImageCandidate),
    }
    let mut work: Vec<(u64, WorkItem)> = Vec::with_capacity(smask_candidates.len() + img_candidates.len());
    for (id, w, h, filter) in smask_candidates {
        work.push(((w as u64) * (h as u64), WorkItem::Smask { id, w, h, filter }));
    }
    let img_smask_links: Vec<(ObjectId, Option<ObjectId>)> = img_candidates.iter().map(|c| (c.id, c.smask)).collect();
    for c in img_candidates {
        let px_area = (c.w as u64) * (c.h as u64);
        let oversampled = c.max_w_pt > 0.0
            && c.max_h_pt > 0.0
            && ((c.w as f64) > (c.max_w_pt * MIP_DENSITY * 1.25)
                || (c.h as f64) > (c.max_h_pt * MIP_DENSITY * 1.25));
        let maybe_solid = c.use_count >= 2 || px_area >= 200_000;
        if oversampled || maybe_solid {
            work.push((px_area * 3, WorkItem::Image(c)));
        }
    }
    work.sort_unstable_by(|a, b| b.0.cmp(&a.0));

    let work_idx = std::sync::atomic::AtomicUsize::new(0);
    let worker_results: Vec<(Vec<(ObjectId, SmaskClass)>, Vec<(ObjectId, Option<ObjectId>, ImgOpt)>)> =
        std::thread::scope(|scope| {
            let workers = threads.min(work.len().max(1));
            let handles: Vec<_> = (0..workers)
                .map(|_| {
                    scope.spawn(|| {
                        let mut sm_out = Vec::new();
                        let mut im_out = Vec::new();
                        loop {
                            if cancel.load(Ordering::Relaxed) {
                                break;
                            }
                            let i = work_idx.fetch_add(1, Ordering::Relaxed);
                            if i >= work.len() {
                                break;
                            }
                            match &work[i].1 {
                                WorkItem::Smask { id, w, h, filter } => {
                                    let Some(Object::Stream(s)) = doc_ref.objects.get(id) else { continue };
                                    let Some(px) = decode_image_pixels(s, *w, *h, SimpleColorSpace::Gray, *filter) else { continue };
                                    let cls = if let Some(v) = uniform_gray(&px) {
                                        if v == 255 || (v >= 254 && *filter == ImageFilter::Dct) {
                                            SmaskClass::Opaque
                                        } else {
                                            SmaskClass::Uniform(v)
                                        }
                                    } else {
                                        SmaskClass::Varying { w: *w, h: *h, pixels: px }
                                    };
                                    sm_out.push((*id, cls));
                                }
                                WorkItem::Image(c) => {
                                    let oversampled = c.max_w_pt > 0.0
                                        && c.max_h_pt > 0.0
                                        && ((c.w as f64) > (c.max_w_pt * MIP_DENSITY * 1.25)
                                            || (c.h as f64) > (c.max_h_pt * MIP_DENSITY * 1.25));
                                    let Some(Object::Stream(s)) = doc_ref.objects.get(&c.id) else { continue };
                                    let Some(px) = decode_image_pixels(s, c.w, c.h, c.cs, c.filter) else { continue };
                                    match c.cs {
                                        SimpleColorSpace::Rgb => {
                                            if let Some(rgb) = uniform_rgb(&px) {
                                                im_out.push((c.id, c.smask, ImgOpt::Solid { cs: c.cs, pixel: rgb }));
                                                continue;
                                            }
                                        }
                                        SimpleColorSpace::Gray => {
                                            if let Some(g) = uniform_gray(&px) {
                                                im_out.push((c.id, c.smask, ImgOpt::Solid { cs: c.cs, pixel: [g, g, g] }));
                                                continue;
                                            }
                                        }
                                    }
                                    if !oversampled {
                                        im_out.push((c.id, c.smask, ImgOpt::NonSolid));
                                        continue;
                                    }
                                    let tw = ((c.max_w_pt * MIP_DENSITY).ceil() as u32).clamp(1, c.w);
                                    let th = ((c.max_h_pt * MIP_DENSITY).ceil() as u32).clamp(1, c.h);
                                    if tw >= c.w && th >= c.h {
                                        im_out.push((c.id, c.smask, ImgOpt::NonSolid));
                                        continue;
                                    }
                                    let ch = match c.cs {
                                        SimpleColorSpace::Rgb => 3usize,
                                        SimpleColorSpace::Gray => 1usize,
                                    };
                                    let resized = downsample_area(&px, c.w, c.h, tw, th, ch);
                                    im_out.push((c.id, c.smask, ImgOpt::Downsampled { cs: c.cs, w: tw, h: th, raw: resized }));
                                }
                            }
                        }
                        (sm_out, im_out)
                    })
                })
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });

    if cancel.load(Ordering::Relaxed) {
        return None;
    }

    let mut smask_map: HashMap<ObjectId, SmaskClass> = HashMap::new();
    let mut img_results: Vec<(ObjectId, Option<ObjectId>, ImgOpt)> = Vec::new();
    for (sm, im) in worker_results {
        smask_map.extend(sm);
        img_results.extend(im);
    }

    let mut solid_images = 0usize;
    let mut dropped_smasks = 0usize;
    let mut downsampled_images = 0usize;

    // 6. Build the lossless Full-Res optimised document (collapsed 1×1 solids +
    //    dropped/collapsed uniform SMasks; all non-solid images stay 100% native).
    let mut full_doc = doc;
    let mut full_changed = false;

    // Apply SMask optimisations on parent images and uniform SMask streams.
    let mut uniform_smasks_done: HashSet<ObjectId> = HashSet::new();
    for &(img_id, sm_opt) in &img_smask_links {
        let Some(sm_id) = sm_opt else { continue };
        match smask_map.get(&sm_id) {
            Some(SmaskClass::Opaque) => {
                if let Some(Object::Stream(s)) = full_doc.objects.get_mut(&img_id) {
                    s.dict.remove(b"SMask");
                    dropped_smasks += 1;
                    full_changed = true;
                }
            }
            Some(SmaskClass::Uniform(v)) => {
                if uniform_smasks_done.insert(sm_id) {
                    let st = make_raw_image_stream(1, 1, SimpleColorSpace::Gray, vec![*v], false);
                    full_doc.objects.insert(sm_id, Object::Stream(st));
                    dropped_smasks += 1;
                    full_changed = true;
                }
            }
            _ => {}
        }
    }

    // Apply lossless 1×1 collapse for uniform solid images and record the full
    // solid / non-solid classification for `native_tools::extract_photo_quads`.
    let mut solid_ids: HashSet<ObjectId> = HashSet::new();
    let mut non_solid_ids: HashSet<ObjectId> = HashSet::new();
    for (id, smask_opt, opt) in &img_results {
        match opt {
            ImgOpt::Solid { cs, pixel } => {
                solid_ids.insert(*id);
                let raw = match cs {
                    SimpleColorSpace::Rgb => vec![pixel[0], pixel[1], pixel[2]],
                    SimpleColorSpace::Gray => vec![pixel[0]],
                };
                let mut st = make_raw_image_stream(1, 1, *cs, raw, false);
                if let Some(sm_id) = smask_opt {
                    if !matches!(smask_map.get(sm_id), Some(SmaskClass::Opaque)) {
                        st.dict.set("SMask", Object::Reference(*sm_id));
                    }
                }
                full_doc.objects.insert(*id, Object::Stream(st));
                solid_images += 1;
                full_changed = true;
            }
            ImgOpt::NonSolid | ImgOpt::Downsampled { .. } => {
                non_solid_ids.insert(*id);
            }
        }
    }

    // 7. Prepare mipmap streams (varying SMask area-downsampling + Flate encoding)
    //    IN PARALLEL across CPU cores while serialising `full_opt` concurrently!
    struct MipTask {
        id: ObjectId,
        cs: SimpleColorSpace,
        w: u32,
        h: u32,
        raw: Vec<u8>,
        use_flate: bool,
        smask: Option<ObjectId>,
        sm_use_flate: bool,
    }
    let mut raw_used = 0usize;
    let mut mip_tasks: Vec<MipTask> = Vec::new();
    for (id, smask_opt, opt) in img_results {
        let ImgOpt::Downsampled { cs, w, h, raw } = opt else { continue };
        let use_flate = raw_used.saturating_add(raw.len()) > MIP_RAW_BUDGET;
        if !use_flate {
            raw_used += raw.len();
        }
        let mut sm_use_flate = false;
        if let Some(sm_id) = smask_opt {
            if matches!(smask_map.get(&sm_id), Some(SmaskClass::Varying { .. })) {
                let sm_len = (w as usize) * (h as usize);
                sm_use_flate = raw_used.saturating_add(sm_len) > MIP_RAW_BUDGET;
                if !sm_use_flate {
                    raw_used += sm_len;
                }
            }
        }
        mip_tasks.push(MipTask { id, cs, w, h, raw, use_flate, smask: smask_opt, sm_use_flate });
    }
    let mip_changed = !mip_tasks.is_empty();

    struct BuiltMip {
        id: ObjectId,
        stream: Stream,
        smask_ref: Option<ObjectId>,
        new_smask: Option<Stream>,
    }

    let smask_map_ref = &smask_map;
    let mip_idx = std::sync::atomic::AtomicUsize::new(0);
    let mut full_opt: Option<Vec<u8>> = None;
    let mut built_mips: Vec<BuiltMip> = Vec::new();

    std::thread::scope(|scope| {
        // Overlap `full_opt` PDF serialisation on its own thread while workers
        // downsample varying SMasks and Flate-compress mipmap streams.
        let full_handle = if full_changed && mip_changed {
            let mut full_for_save = full_doc.clone();
            Some(scope.spawn(move || doc_to_bytes(&mut full_for_save).ok()))
        } else {
            None
        };

        let workers = threads.min(mip_tasks.len().max(1));
        let mip_handles: Vec<_> = if mip_changed {
            (0..workers)
                .map(|_| {
                    scope.spawn(|| {
                        let mut out: Vec<BuiltMip> = Vec::new();
                        loop {
                            let i = mip_idx.fetch_add(1, Ordering::Relaxed);
                            if i >= mip_tasks.len() {
                                break;
                            }
                            let t = &mip_tasks[i];
                            let st = make_raw_image_stream(t.w, t.h, t.cs, t.raw.clone(), t.use_flate);
                            let mut smask_ref = None;
                            let mut new_smask = None;
                            if let Some(sm_id) = t.smask {
                                match smask_map_ref.get(&sm_id) {
                                    Some(SmaskClass::Opaque) => {}
                                    Some(SmaskClass::Uniform(_)) => {
                                        smask_ref = Some(sm_id);
                                    }
                                    Some(SmaskClass::Varying { w: sw, h: sh, pixels }) => {
                                        let sm_raw = if t.w <= *sw && t.h <= *sh {
                                            downsample_area(pixels, *sw, *sh, t.w, t.h, 1)
                                        } else if let Some(im) = image::GrayImage::from_raw(*sw, *sh, pixels.clone()) {
                                            image::imageops::resize(&im, t.w, t.h, FilterType::Triangle).into_raw()
                                        } else {
                                            Vec::new()
                                        };
                                        if !sm_raw.is_empty() {
                                            new_smask = Some(make_raw_image_stream(
                                                t.w,
                                                t.h,
                                                SimpleColorSpace::Gray,
                                                sm_raw,
                                                t.sm_use_flate,
                                            ));
                                        } else {
                                            smask_ref = Some(sm_id);
                                        }
                                    }
                                    None => {
                                        smask_ref = Some(sm_id);
                                    }
                                }
                            }
                            out.push(BuiltMip { id: t.id, stream: st, smask_ref, new_smask });
                        }
                        out
                    })
                })
                .collect()
        } else {
            Vec::new()
        };

        for h in mip_handles {
            if let Ok(mut part) = h.join() {
                built_mips.append(&mut part);
            }
        }
        if let Some(fh) = full_handle {
            full_opt = fh.join().ok().flatten();
        }
    });

    if full_changed && !mip_changed {
        full_opt = doc_to_bytes(&mut full_doc).ok();
    }

    for mut bm in built_mips {
        if let Some(sm_st) = bm.new_smask {
            let new_sm_id = full_doc.add_object(Object::Stream(sm_st));
            bm.stream.dict.set("SMask", Object::Reference(new_sm_id));
        } else if let Some(sm_id) = bm.smask_ref {
            bm.stream.dict.set("SMask", Object::Reference(sm_id));
        }
        full_doc.objects.insert(bm.id, Object::Stream(bm.stream));
        downsampled_images += 1;
    }

    let mipmap = if mip_changed { doc_to_bytes(&mut full_doc).ok() } else { None };
    if full_opt.is_none() && mipmap.is_none() && solid_ids.is_empty() && non_solid_ids.is_empty() {
        return None;
    }

    Some(DisplayOptResult {
        full_opt,
        mipmap,
        solid_images,
        dropped_smasks,
        downsampled_images,
        solid_ids,
        non_solid_ids,
    })
}

/// An unsharp mask over a tile rendered with one pixel of margin on every side,
/// returning the inside without it: `out = src + amount × (src − blur)`.
///
/// For small text on a low-density screen. At 3mm capitals on a ~80ppi panel, a
/// sheet at 55–85% zoom gives each letter five to eight pixels, and PDFium's
/// anti-aliasing spreads every stem over two of them. Of the treatments compared
/// side by side on that screen — darker anti-aliasing, this, both, and subpixel
/// text — this is the one chosen as easiest to read.
///
/// The blur is a 3-tap Gaussian, σ ≈ 0.6px (weights 43/170/43 of 256), and the
/// amount 0.9: in step with Pillow's `UnsharpMask(radius=0.6, percent=90)`, which
/// is what was looked at. Integer arithmetic throughout, since it runs on every
/// tile; alpha is left opaque, as PDFium's tiles are. Bands of rows go to
/// separate threads, each with the two rows of context its blur reads.
///
/// Uses a 3-row L1-cache-resident rolling horizontal buffer instead of a whole-
/// tile intermediate buffer, and short-circuits uniform rows/spans (which make
/// up 80–95% of engineering sheets) while staying bit-for-bit identical.
/// Persistent thread pool for [`sharpened_into`] so sharpening never pays OS
/// `pthread_create`/`pthread_join` overhead on every tile.
struct SharpenTask {
    src_ptr: usize,
    src_len: usize,
    sw: usize,
    y0: usize,
    out_ptr: usize,
    out_len: usize,
    remaining: Arc<(Mutex<usize>, Condvar)>,
}

struct SharpenPool {
    threads: usize,
    queue: Mutex<VecDeque<SharpenTask>>,
    cv: Condvar,
}

static SHARPEN_POOL: OnceLock<Arc<SharpenPool>> = OnceLock::new();

fn sharpen_pool() -> &'static Arc<SharpenPool> {
    SHARPEN_POOL.get_or_init(|| {
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        // Spawn `workers` persistent helpers alongside the calling thread (total up to 8).
        let total = cores.clamp(1, 8);
        let workers = total.saturating_sub(1);
        let pool = Arc::new(SharpenPool {
            threads: total,
            queue: Mutex::new(VecDeque::new()),
            cv: Condvar::new(),
        });
        for i in 0..workers {
            let p = Arc::clone(&pool);
            let _ = std::thread::Builder::new().name(format!("sharpen-{i}")).spawn(move || loop {
                let task = {
                    let Ok(mut q) = p.queue.lock() else { return };
                    while q.is_empty() {
                        q = match p.cv.wait(q) {
                            Ok(g) => g,
                            Err(_) => return,
                        };
                    }
                    q.pop_front().unwrap()
                };
                // SAFETY: Caller blocks on `task.remaining` until every band finishes,
                // and every band owns a disjoint subslice of `out` while reading immutable `src`.
                unsafe {
                    let src = std::slice::from_raw_parts(task.src_ptr as *const u8, task.src_len);
                    let out = std::slice::from_raw_parts_mut(task.out_ptr as *mut u8, task.out_len);
                    sharpen_band(src, task.sw, task.y0, out);
                }
                let (lock, cv) = &*task.remaining;
                if let Ok(mut rem) = lock.lock() {
                    *rem = rem.saturating_sub(1);
                    if *rem == 0 {
                        cv.notify_all();
                    }
                };
            });
        }
        pool
    })
}

/// Write the unsharp-masked interior `(sw-2) × (sh-2)` directly into `out`
/// (reusable heap buffer OR shared-memory `MmapMut` slot).
pub fn sharpened_into(src: &[u8], sw: usize, sh: usize, out: &mut [u8]) {
    let (w, h) = (sw - 2, sh - 2);
    debug_assert_eq!(out.len(), w * h * 4);
    if w * h < 65_536 {
        sharpen_band(src, sw, 0, out);
        return;
    }
    let pool = sharpen_pool();
    let threads = pool.threads.min(h.div_ceil(64).max(1));
    if threads <= 1 {
        sharpen_band(src, sw, 0, out);
        return;
    }
    let band = h.div_ceil(threads);
    let chunk_bytes = band * w * 4;
    let total_chunks = out.len().div_ceil(chunk_bytes);
    if total_chunks <= 1 {
        sharpen_band(src, sw, 0, out);
        return;
    }
    let helper_count = total_chunks - 1;
    let remaining = Arc::new((Mutex::new(helper_count), Condvar::new()));
    let mut chunks = out.chunks_mut(chunk_bytes);
    let first_chunk = chunks.next().unwrap();
    {
        let Ok(mut q) = pool.queue.lock() else {
            sharpen_band(src, sw, 0, out);
            return;
        };
        for (idx, chunk) in chunks.enumerate() {
            let i = idx + 1;
            q.push_back(SharpenTask {
                src_ptr: src.as_ptr() as usize,
                src_len: src.len(),
                sw,
                y0: i * band,
                out_ptr: chunk.as_mut_ptr() as usize,
                out_len: chunk.len(),
                remaining: Arc::clone(&remaining),
            });
        }
    }
    pool.cv.notify_all();
    // Calling thread runs band 0 itself — zero idle wait, maximum core utilisation.
    sharpen_band(src, sw, 0, first_chunk);
    let (lock, cv) = &*remaining;
    if let Ok(mut rem) = lock.lock() {
        while *rem > 0 {
            rem = match cv.wait(rem) {
                Ok(g) => g,
                Err(_) => break,
            };
        }
    };
}

pub fn sharpened(src: &[u8], sw: usize, sh: usize) -> Vec<u8> {
    let (w, h) = (sw - 2, sh - 2);
    let mut out = vec![0u8; w * h * 4];
    sharpened_into(src, sw, sh, &mut out);
    out
}

/// If every pixel in `row` (`sw * 4` RGBA bytes) has identical RGB, return it.
#[inline]
fn row_uniform_rgb(row: &[u8]) -> Option<[u8; 3]> {
    if row.len() < 4 {
        return None;
    }
    let (r0, g0, b0) = (row[0], row[1], row[2]);
    let p0 = u32::from_ne_bytes([r0, g0, b0, row[3]]);
    // Fast word check — PDFium tiles have constant 255 alpha, so identical RGB
    // means identical 32-bit pixels (and 64-bit pairs).
    let p0_64 = (p0 as u64) | ((p0 as u64) << 32);
    let mut chunks = row.chunks_exact(8);
    for c in &mut chunks {
        if u64::from_ne_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]) != p0_64 {
            return None;
        }
    }
    for c in chunks.remainder().chunks_exact(4) {
        if c[0] != r0 || c[1] != g0 || c[2] != b0 {
            return None;
        }
    }
    Some([r0, g0, b0])
}

/// Materialise a uniform RGB row into its horizontal blur slot lazily — only
/// called when an adjacent non-uniform row actually needs to read it.
#[inline]
fn fill_uniform_ring(rgb: [u8; 3], dst: &mut [u16]) {
    let (hr, hg, hb) = ((rgb[0] as u16) << 8, (rgb[1] as u16) << 8, (rgb[2] as u16) << 8);
    for t in dst.chunks_exact_mut(3) {
        t[0] = hr;
        t[1] = hg;
        t[2] = hb;
    }
}

/// Inspect one row: if uniform, return `Some(rgb)` WITHOUT touching `dst` (saving
/// 12 KB of writes per uniform row on engineering sheets!); otherwise compute the
/// horizontal 3-tap Gaussian directly into `dst`.
#[inline]
fn horiz_row_lazy(row: &[u8], w: usize, dst: &mut [u16]) -> Option<[u8; 3]> {
    const A: u32 = 43;
    const B: u32 = 170;
    if let Some(rgb) = row_uniform_rgb(row) {
        return Some(rgb);
    }
    for x in 0..w {
        let base = x * 4;
        let t = &mut dst[x * 3..x * 3 + 3];
        t[0] = (A * row[base] as u32 + B * row[base + 4] as u32 + A * row[base + 8] as u32) as u16;
        t[1] = (A * row[base + 1] as u32 + B * row[base + 5] as u32 + A * row[base + 9] as u32) as u16;
        t[2] = (A * row[base + 2] as u32 + B * row[base + 6] as u32 + A * row[base + 10] as u32) as u16;
    }
    None
}

/// Output rows `y0..` (as many as `out` holds) of [`sharpened`].
fn sharpen_band(src: &[u8], sw: usize, y0: usize, out: &mut [u8]) {
    const A: u32 = 43;
    const B: u32 = 170;
    const AMOUNT: i32 = 230; // 0.9, in 1/256ths
    let w = sw - 2;
    let rows = out.len() / (w * 4);
    if rows == 0 {
        return;
    }
    let row_bytes = sw * 4;
    let hlen = w * 3;
    // 3-row rolling ring buffer (~36KB for 2048px wide — stays in L1 cache)
    let mut ring = [vec![0u16; hlen], vec![0u16; hlen], vec![0u16; hlen]];
    let mut solid = [None::<[u8; 3]>; 3];
    let mut ring_filled = [false; 3];

    solid[0] = horiz_row_lazy(&src[y0 * row_bytes..(y0 + 1) * row_bytes], w, &mut ring[0]);
    ring_filled[0] = solid[0].is_none();
    solid[1] = horiz_row_lazy(&src[(y0 + 1) * row_bytes..(y0 + 2) * row_bytes], w, &mut ring[1]);
    ring_filled[1] = solid[1].is_none();

    for r in 0..rows {
        let i_up = r % 3;
        let i_mid = (r + 1) % 3;
        let i_down = (r + 2) % 3;
        let src_down = &src[(y0 + r + 2) * row_bytes..(y0 + r + 3) * row_bytes];
        solid[i_down] = horiz_row_lazy(src_down, w, &mut ring[i_down]);
        ring_filled[i_down] = solid[i_down].is_none();

        let o = &mut out[r * w * 4..(r + 1) * w * 4];
        if let (Some(u), Some(m), Some(d)) = (solid[i_up], solid[i_mid], solid[i_down]) {
            if u == m && m == d {
                // Flat 3-row background: `blur == v`, so unsharp is a pure fill.
                if m == [255, 255, 255] {
                    o.fill(255);
                } else {
                    let px = [m[0], m[1], m[2], 255];
                    for dst in o.chunks_exact_mut(4) {
                        dst.copy_from_slice(&px);
                    }
                }
                continue;
            }
        }

        // Lazily fill any uniform neighbour slot now that a non-uniform row needs it.
        for idx in [i_up, i_mid, i_down] {
            if !ring_filled[idx] {
                if let Some(rgb) = solid[idx] {
                    fill_uniform_ring(rgb, &mut ring[idx]);
                }
                ring_filled[idx] = true;
            }
        }

        let up = &ring[i_up];
        let mid = &ring[i_mid];
        let down = &ring[i_down];
        let s = &src[(y0 + r + 1) * row_bytes + 4..];

        for x in 0..w {
            let ti = x * 3;
            let pi = x * 4;
            let ur = up[ti] as u32;
            let mr = mid[ti] as u32;
            let dr = down[ti] as u32;
            let ug = up[ti + 1] as u32;
            let mg = mid[ti + 1] as u32;
            let dg = down[ti + 1] as u32;
            let ub = up[ti + 2] as u32;
            let mb = mid[ti + 2] as u32;
            let db = down[ti + 2] as u32;

            let vr = s[pi] as i32;
            let vg = s[pi + 1] as i32;
            let vb = s[pi + 2] as i32;

            // Fast skip when horizontal blurs match the centre pixel on all 3 rows
            if ur == mr && mr == dr && ug == mg && mg == dg && ub == mb && mb == db
                && ur == ((vr as u32) << 8)
                && ug == ((vg as u32) << 8)
                && ub == ((vb as u32) << 8)
            {
                o[pi] = vr as u8;
                o[pi + 1] = vg as u8;
                o[pi + 2] = vb as u8;
                o[pi + 3] = 255;
                continue;
            }

            let br = ((A * ur + B * mr + A * dr + (1 << 15)) >> 16) as i32;
            let bg = ((A * ug + B * mg + A * dg + (1 << 15)) >> 16) as i32;
            let bb = ((A * ub + B * mb + A * db + (1 << 15)) >> 16) as i32;

            o[pi] = (vr + (((vr - br) * AMOUNT) >> 8)).clamp(0, 255) as u8;
            o[pi + 1] = (vg + (((vg - bg) * AMOUNT) >> 8)).clamp(0, 255) as u8;
            o[pi + 2] = (vb + (((vb - bb) * AMOUNT) >> 8)).clamp(0, 255) as u8;
            o[pi + 3] = 255;
        }
    }
}

#[cfg(test)]
mod sharpen_tests {
    use super::sharpened;

    /// A tile made of RGBA greys.
    fn tile(w: usize, h: usize, f: impl Fn(usize, usize) -> u8) -> Vec<u8> {
        let mut out = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            for x in 0..w {
                let v = f(x, y);
                out.extend_from_slice(&[v, v, v, 255]);
            }
        }
        out
    }

    /// Reference implementation of the unsharp mask for bit-exact verification.
    fn reference_sharpened(src: &[u8], sw: usize, sh: usize) -> Vec<u8> {
        const A: u32 = 43;
        const B: u32 = 170;
        const AMOUNT: i32 = 230;
        let (w, h) = (sw - 2, sh - 2);
        let mut tmp = vec![0u16; w * sh * 3];
        for r in 0..sh {
            let row = &src[r * sw * 4..(r + 1) * sw * 4];
            let t = &mut tmp[r * w * 3..(r + 1) * w * 3];
            for x in 0..w {
                for c in 0..3 {
                    let (l, m, rt) = (row[x * 4 + c] as u32, row[(x + 1) * 4 + c] as u32, row[(x + 2) * 4 + c] as u32);
                    t[x * 3 + c] = (A * l + B * m + A * rt) as u16;
                }
            }
        }
        let mut out = vec![255u8; w * h * 4];
        for r in 0..h {
            let (up, mid, down) = (&tmp[r * w * 3..], &tmp[(r + 1) * w * 3..], &tmp[(r + 2) * w * 3..]);
            let s = &src[(r + 1) * sw * 4..];
            let o = &mut out[r * w * 4..(r + 1) * w * 4];
            for x in 0..w {
                for c in 0..3 {
                    let i = x * 3 + c;
                    let blur = ((A * up[i] as u32 + B * mid[i] as u32 + A * down[i] as u32 + (1 << 15)) >> 16) as i32;
                    let v = s[(x + 1) * 4 + c] as i32;
                    o[x * 4 + c] = (v + (((v - blur) * AMOUNT) >> 8)).clamp(0, 255) as u8;
                }
            }
        }
        out
    }

    /// `cargo test --release --lib time_a_full_tile -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn time_a_full_tile() {
        let noisy = tile(2050, 2050, |x, y| ((x * 31 + y * 17) % 256) as u8);
        // CAD-like tile: ~90% white background with dark linework bands
        let cad = tile(2050, 2050, |x, y| if x % 97 < 2 || y % 89 < 2 { 30 } else { 255 });
        let _ = sharpened(&noisy, 2050, 2050);
        let t = std::time::Instant::now();
        for _ in 0..10 {
            std::hint::black_box(sharpened(&noisy, 2050, 2050));
        }
        let noisy_ms = t.elapsed().as_secs_f64() * 100.0;
        let t2 = std::time::Instant::now();
        for _ in 0..10 {
            std::hint::black_box(sharpened(&cad, 2050, 2050));
        }
        let cad_ms = t2.elapsed().as_secs_f64() * 100.0;
        println!("2048x2048 tile: noisy {noisy_ms:.2} ms, cad {cad_ms:.2} ms");
    }

    #[test]
    fn optimized_sharpen_matches_reference_bit_for_bit() {
        // Mix of uniform white rows, uniform colour rows, edges, and noisy pixels
        let mut src = Vec::with_capacity(300 * 300 * 4);
        for y in 0..300usize {
            for x in 0..300usize {
                let (r, g, b) = if y < 60 {
                    (255, 255, 255)
                } else if y < 120 {
                    (254, 254, 254)
                } else if y < 180 && (x < 40 || x > 220) {
                    (255, 255, 255)
                } else {
                    (((x * 37 + y * 19) % 256) as u8, ((x * 13 + y * 53) % 256) as u8, ((x * 7 + y * 11) % 256) as u8)
                };
                src.extend_from_slice(&[r, g, b, 255]);
            }
        }
        assert_eq!(sharpened(&src, 300, 300), reference_sharpened(&src, 300, 300));
    }

    #[test]
    fn bands_on_separate_threads_match_one_pass() {
        // tall enough to be split; every band's rows must come out as if done in one go
        let src = tile(40, 700, |x, y| ((x * 13 + y * 7 + (x * y) % 5) % 256) as u8);
        let split = sharpened(&src, 40, 700);
        let mut whole = vec![0u8; 38 * 698 * 4];
        super::sharpen_band(&src, 40, 0, &mut whole);
        assert_eq!(split, whole);
    }

    #[test]
    fn flat_areas_are_left_alone() {
        let out = sharpened(&tile(10, 8, |_, _| 200), 10, 8);
        assert_eq!(out.len(), 8 * 6 * 4);
        assert!(out.iter().enumerate().all(|(i, &v)| if i % 4 == 3 { v == 255 } else { v == 200 }));
    }

    #[test]
    fn an_edge_gets_steeper_and_stays_in_place() {
        // dark on the left, white on the right, the step between columns 4 and 5
        let src = tile(10, 5, |x, _| if x < 5 { 40 } else { 255 });
        let out = sharpened(&src, 10, 5);
        let at = |x: usize| out[(1 * 8 + x) * 4]; // inner row 1, inner column x (= source column x + 1)
        assert!(at(3) < 40, "the dark side darkens at the edge: {}", at(3));
        assert_eq!(at(4), 255, "the light side clips at white");
        assert_eq!(at(0), 40, "away from the edge nothing changes");
    }

    #[test]
    fn tiles_cut_from_one_render_agree_at_their_seam() {
        // the margin is what makes a tile's edge pixel see its true neighbour
        let whole = tile(18, 6, |x, y| ((x * 37 + y * 11) % 256) as u8);
        let all = sharpened(&whole, 18, 6);
        // the left 8 inner columns, cut out with their own margin
        let left: Vec<u8> = (0..6).flat_map(|y| whole[y * 18 * 4..(y * 18 + 10) * 4].to_vec()).collect();
        let part = sharpened(&left, 10, 6);
        for y in 0..4 {
            for x in 0..8 {
                assert_eq!(part[(y * 8 + x) * 4], all[(y * 16 + x) * 4], "pixel {x},{y}");
            }
        }
    }

    #[test]
    fn mailbox_orders_priority_and_cancels_stale_generations() {
        use super::{ControlJob, Mailbox, PoppedJob, RenderJob, CANCELLED_ERR};
        use std::sync::{mpsc, Arc};

        let mb = Mailbox::new(None);
        let (tx1, rx1) = mpsc::channel();
        let (tx2, rx2) = mpsc::channel();
        let (tx_base, _rx_base) = mpsc::channel();
        let (tx_new, _rx_new) = mpsc::channel();

        // Enqueue gen=1 tiles + a gen=0 base tile
        mb.push_render(RenderJob {
            key: "d1".into(), page: 0, scale: 1.0, x: 0.0, y: 0.0, w: 64, h: 64,
            sharpen: false, gen: 1, priority: 105.0, seq: 0, reply: Some(tx1), spec_slot: None,
        }).unwrap();
        mb.push_render(RenderJob {
            key: "d1".into(), page: 0, scale: 1.0, x: 64.0, y: 0.0, w: 64, h: 64,
            sharpen: false, gen: 1, priority: 101.0, seq: 0, reply: Some(tx2), spec_slot: None,
        }).unwrap();
        mb.push_render(RenderJob {
            key: "d1".into(), page: 0, scale: 0.5, x: 0.0, y: 0.0, w: 64, h: 64,
            sharpen: false, gen: 0, priority: 0.0, seq: 0, reply: Some(tx_base), spec_slot: None,
        }).unwrap();

        // Pushing a gen=2 tile immediately cancels both queued gen=1 tiles,
        // while keeping the gen=0 base tile.
        mb.push_render(RenderJob {
            key: "d1".into(), page: 0, scale: 2.0, x: 0.0, y: 0.0, w: 64, h: 64,
            sharpen: false, gen: 2, priority: 100.0, seq: 0, reply: Some(tx_new), spec_slot: None,
        }).unwrap();

        assert!(matches!(rx1.try_recv(), Ok(Err(e)) if e == CANCELLED_ERR));
        assert!(matches!(rx2.try_recv(), Ok(Err(e)) if e == CANCELLED_ERR));

        // Control jobs always pop ahead of render jobs; then lowest priority first.
        let (otx, _orx) = mpsc::channel();
        mb.push_control(ControlJob::Open { key: "d2".into(), bytes: Arc::new(Vec::new()), reply: otx }).unwrap();
        assert!(matches!(mb.pop(), Some(PoppedJob::Control(ControlJob::Open { .. }))));
        match mb.pop() {
            Some(PoppedJob::Render(r)) => assert_eq!(r.priority, 0.0),
            _ => panic!("expected base tile first"),
        }
        match mb.pop() {
            Some(PoppedJob::Render(r)) => assert_eq!(r.gen, 2),
            _ => panic!("expected gen=2 tile next"),
        }
    }

    #[test]
    fn display_optimizer_collapses_solids_strips_opaque_smask_and_builds_mipmap() {
        use super::build_display_docs;
        use crate::pdf::{doc_to_bytes, load_pdf_mem};
        use lopdf::{dictionary, Document, Object, Stream};
        use std::sync::atomic::AtomicBool;

        // Build a synthetic PDF with:
        // - a solid 600x600 RGB(254,254,254) JPEG placed 4 times (with opaque 254 JPEG SMask)
        // - a patterned 800x800 RGB JPEG drawn into 100x100 pt (8 px/pt -> oversampled!) with a varying SMask
        // - a solid 600x600 RGB(20,40,60) image with a uniform semi-transparent Flate SMask (128)
        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();

        let encode_jpg_rgb = |w: u32, h: u32, px: &[u8]| -> Vec<u8> {
            let mut buf = Vec::new();
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 95);
            enc.encode(px, w, h, image::ExtendedColorType::Rgb8).unwrap();
            buf
        };
        let encode_jpg_gray = |w: u32, h: u32, px: &[u8]| -> Vec<u8> {
            let mut buf = Vec::new();
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 95);
            enc.encode(px, w, h, image::ExtendedColorType::L8).unwrap();
            buf
        };

        let solid_rgb_jpg = encode_jpg_rgb(600, 600, &vec![254u8; 600 * 600 * 3]);
        let opaque_sm_jpg = encode_jpg_gray(600, 600, &vec![255u8; 600 * 600]);
        let opaque_sm_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 600, "Height" => 600,
                "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8,
                "Filter" => "DCTDecode", "Length" => opaque_sm_jpg.len() as i64,
            },
            opaque_sm_jpg,
        )));
        let solid_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 600, "Height" => 600,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8,
                "Filter" => "DCTDecode", "SMask" => opaque_sm_id,
                "Length" => solid_rgb_jpg.len() as i64,
            },
            solid_rgb_jpg,
        )));

        let mut pat_rgb = Vec::with_capacity(800 * 800 * 3);
        let mut var_sm = Vec::with_capacity(800 * 800);
        for y in 0..800u32 {
            for x in 0..800u32 {
                pat_rgb.push((x % 256) as u8);
                pat_rgb.push((y % 256) as u8);
                pat_rgb.push(((x + y) % 256) as u8);
                var_sm.push(if x < 400 { 255 } else { 128 });
            }
        }
        let pat_jpg = encode_jpg_rgb(800, 800, &pat_rgb);
        let var_sm_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 800, "Height" => 800,
                "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8,
                "Length" => var_sm.len() as i64,
            },
            var_sm,
        )));
        let pat_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 800, "Height" => 800,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8,
                "Filter" => "DCTDecode", "SMask" => var_sm_id,
                "Length" => pat_jpg.len() as i64,
            },
            pat_jpg,
        )));

        let semi_sm_raw = vec![128u8; 600 * 600];
        let semi_sm_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 600, "Height" => 600,
                "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8,
                "Length" => semi_sm_raw.len() as i64,
            },
            semi_sm_raw,
        )));
        let semi_rgb_raw = [20u8, 40, 60].repeat(600 * 600);
        let semi_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 600, "Height" => 600,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8,
                "SMask" => semi_sm_id,
                "Length" => semi_rgb_raw.len() as i64,
            },
            semi_rgb_raw,
        )));

        let content = b"q 100 0 0 100 0 0 cm /ImS Do Q \
                        q 100 0 0 100 100 0 cm /ImS Do Q \
                        q 100 0 0 100 200 0 cm /ImS Do Q \
                        q 100 0 0 100 300 0 cm /ImS Do Q \
                        q 100 0 0 100 0 100 cm /ImP Do Q \
                        q 100 0 0 100 100 100 cm /ImT Do Q"
            .to_vec();
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, content)));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 500.into(), 500.into()],
            "Contents" => content_id,
            "Resources" => dictionary! {
                "XObject" => dictionary! {
                    "ImS" => solid_id,
                    "ImP" => pat_id,
                    "ImT" => semi_id,
                }
            },
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page_id.into()], "Count" => 1 }),
        );
        let catalog_id = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog_id);

        let bytes = doc_to_bytes(&mut doc).unwrap();
        let res = build_display_docs(&bytes, &AtomicBool::new(false)).expect("should optimise heavy doc");
        assert_eq!(res.solid_images, 2); // solid_id + semi_id
        assert_eq!(res.dropped_smasks, 2); // opaque_sm_id dropped + semi_sm_id collapsed to 1x1
        assert_eq!(res.downsampled_images, 1); // pat_id

        // Full-res: solid collapsed to 1x1 with SMask removed; pat_id kept at full 800x800; semi_sm collapsed to 1x1 [128]
        let full = load_pdf_mem(res.full_opt.as_ref().unwrap()).unwrap();
        let s_solid = full.objects.get(&solid_id).unwrap().as_stream().unwrap();
        assert_eq!(s_solid.dict.get(b"Width").unwrap().as_i64().unwrap(), 1);
        assert!(!s_solid.dict.has(b"SMask"));
        let s_pat_full = full.objects.get(&pat_id).unwrap().as_stream().unwrap();
        assert_eq!(s_pat_full.dict.get(b"Width").unwrap().as_i64().unwrap(), 800);
        let s_semi_sm = full.objects.get(&semi_sm_id).unwrap().as_stream().unwrap();
        assert_eq!(s_semi_sm.dict.get(b"Width").unwrap().as_i64().unwrap(), 1);
        assert_eq!(s_semi_sm.content, vec![128]);

        // Mipmap: pat_id downsampled to 300x300 raw RGB, and its varying SMask downsampled to 300x300 raw Gray
        let mip = load_pdf_mem(res.mipmap.as_ref().unwrap()).unwrap();
        let s_pat_mip = mip.objects.get(&pat_id).unwrap().as_stream().unwrap();
        assert_eq!(s_pat_mip.dict.get(b"Width").unwrap().as_i64().unwrap(), 300);
        assert_eq!(s_pat_mip.dict.get(b"Height").unwrap().as_i64().unwrap(), 300);
        assert!(!s_pat_mip.dict.has(b"Filter"));
        let new_sm_id = s_pat_mip.dict.get(b"SMask").unwrap().as_reference().unwrap();
        let s_new_sm = mip.objects.get(&new_sm_id).unwrap().as_stream().unwrap();
        assert_eq!(s_new_sm.dict.get(b"Width").unwrap().as_i64().unwrap(), 300);
        assert_eq!(s_new_sm.dict.get(b"Height").unwrap().as_i64().unwrap(), 300);

        // Disk cache round-trip + LRU eviction check
        let tmp_dir = std::env::temp_dir().join(format!("foenix_disp_cache_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        let (cold, hit1) = super::build_display_docs_with_cache(&bytes, &AtomicBool::new(false), Some(&tmp_dir), 0, 64 * 1024 * 1024, true);
        assert!(!hit1, "first run must be a cache miss");
        let cold = cold.expect("cold result");
        let (warm, hit2) = super::build_display_docs_with_cache(&bytes, &AtomicBool::new(false), Some(&tmp_dir), 0, 64 * 1024 * 1024, true);
        assert!(hit2, "second run must hit disk cache");
        let warm = warm.expect("warm result");
        assert_eq!(cold.full_opt, warm.full_opt);
        assert_eq!(cold.mipmap, warm.mipmap);
        assert_eq!(cold.solid_ids, warm.solid_ids);
        assert_eq!(cold.non_solid_ids, warm.non_solid_ids);
        // Write a tiny cap with a dummy old file and confirm LRU eviction prunes the older entry.
        let dummy = tmp_dir.join("0000000000000000_old.fxopt");
        std::fs::write(&dummy, vec![0u8; 4096]).unwrap();
        let old_time = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&dummy) {
            let _ = f.set_modified(old_time);
        }
        super::write_display_cache_and_prune(&tmp_dir, "newest.fxopt", &[1u8; 128], 1024);
        assert!(!dummy.exists(), "oldest cache file must be evicted past cap");
        assert!(tmp_dir.join("newest.fxopt").exists(), "freshly written entry must survive");
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn downsample_area_preserves_solids_and_averages_checkerboard() {
        // Solid RGB stays bit-exact
        let solid = [17u8, 129, 243].repeat(16 * 12);
        let out_s = super::downsample_area(&solid, 16, 12, 4, 3, 3);
        assert_eq!(out_s.len(), 4 * 3 * 3);
        for c in out_s.chunks_exact(3) {
            assert_eq!(c, &[17, 129, 243]);
        }
        // 4x4 Gray checkerboard (0 / 200) downsampled 2x -> exact 100
        let mut chk = Vec::with_capacity(16);
        for y in 0..4 {
            for x in 0..4 {
                chk.push(if (x + y) % 2 == 0 { 0 } else { 200 });
            }
        }
        let out_g = super::downsample_area(&chk, 4, 4, 2, 2, 1);
        assert_eq!(out_g, vec![100, 100, 100, 100]);
    }
}

// ------------------------------------------------------------------ commands

/// Whether PDFium is available, and if not, why.
#[tauri::command]
pub fn render_status() -> Result<(), String> {
    match SERVICE.get() {
        Some(Ok(_)) => Ok(()),
        Some(Err(e)) => Err(e.clone()),
        None => Err("renderer not initialised".into()),
    }
}

/// Open a document in the renderer under `key` (the frontend's document id).
///
/// The PDF arrives as the raw request body with the key in the `x-doc-key`
/// header: a JSON argument would turn a 42MB drawing set into ~150MB of
/// number-array text. Returns the page count, which the caller checks against
/// pdf.js's before trusting this renderer with the document.
#[tauri::command]
pub async fn render_open(request: tauri::ipc::Request<'_>) -> Result<u32, String> {
    let key = request
        .headers()
        .get("x-doc-key")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing x-doc-key header")?
        .to_string();
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => return Err("expected the PDF as a raw body".into()),
    };
    off_thread(move || open_blocking(key, bytes)).await
}

/// Let go of a document. Fire-and-forget: nothing waits on a close.
#[tauri::command]
pub fn render_close(key: String) -> Result<(), String> {
    mailbox()?.push_control(ControlJob::Close { key })
}

/// Drop still-queued tiles for `(key, page)` older than `min_gen` (`0` = all).
#[tauri::command]
pub fn render_cancel(key: String, page: i32, min_gen: Option<u64>) -> Result<(), String> {
    mailbox()?.cancel_page(&key, page, min_gen.unwrap_or(0));
    Ok(())
}

/// Render one tile. The reply is the raw RGBA pixels, `w * h * 4` bytes.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn render_tile(
    key: String,
    page: i32,
    scale: f32,
    x: f32,
    y: f32,
    w: u32,
    h: u32,
    sharpen: Option<bool>,
    gen: Option<u64>,
    priority: Option<f32>,
) -> Result<tauri::ipc::Response, String> {
    off_thread(move || {
        tile_blocking_with_meta(
            key,
            page,
            scale,
            x,
            y,
            w,
            h,
            sharpen.unwrap_or(false),
            gen.unwrap_or(0),
            priority.unwrap_or(0.0),
        )
    })
    .await
    .map(tauri::ipc::Response::new)
}

/// Extract document metadata (page sizes, rotations, labels, outlines, Info, OCGs) natively via PDFium.
#[tauri::command]
pub async fn render_doc_info(key: String) -> Result<NativeDocInfo, String> {
    off_thread(move || doc_info_blocking(key)).await
}

/// Extract a page's PDF user-space CropBox/MediaBox and `/Rotate` degrees natively via PDFium.
#[tauri::command]
pub async fn render_page_box(key: String, page: i32) -> Result<NativePageBox, String> {
    off_thread(move || page_box_blocking(key, page)).await
}

/// Retrieve the raw PDF bytes of an open PDFium document on demand (lazy fallback for JS callers).
#[tauri::command]
pub async fn render_get_bytes(key: String) -> Result<tauri::ipc::Response, String> {
    off_thread(move || doc_bytes_blocking(&key).map(|arc| (*arc).clone()))
        .await
        .map(tauri::ipc::Response::new)
}

/// Extract hyperlinks on `page` in view-space PDF points natively via PDFium.
#[tauri::command]
pub async fn render_page_links(key: String, page: i32) -> Result<Vec<NativeLinkBox>, String> {
    off_thread(move || page_links_blocking(key, page)).await
}

/// Extract text boxes with exact per-character x offsets on `page` natively via PDFium.
#[tauri::command]
pub async fn render_page_text_boxes(key: String, page: i32) -> Result<Vec<NativeTextBox>, String> {
    off_thread(move || page_text_boxes_blocking(key, page)).await
}

/// Full-document text search natively via PDFium (returns view-space hit rects & snippets).
#[tauri::command]
pub async fn render_search_doc(
    key: String,
    query: String,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex_mode: Option<bool>,
    max_hits: Option<usize>,
) -> Result<Vec<NativeSearchHit>, String> {
    off_thread(move || {
        search_doc_blocking_ex(
            key,
            query,
            case_sensitive.unwrap_or(false),
            whole_word.unwrap_or(false),
            regex_mode.unwrap_or(false),
            max_hits.unwrap_or(500),
        )
    })
    .await
}

/// Extract text inside one or more view-space regions across many pages in one PDFium call.
#[tauri::command]
pub async fn render_automark_regions(
    key: String,
    pages: Vec<u32>,
    regions: Vec<NativeRect>,
) -> Result<Vec<(u32, Vec<String>)>, String> {
    off_thread(move || automark_regions_blocking(key, pages, regions)).await
}

/// Scan all pages of an open document for cross-sheet Batch Link matches in one PDFium call.
#[tauri::command]
pub async fn render_batch_link_scan(
    key: String,
    targets: Vec<NativeBatchLinkTarget>,
    skip_self_page: Option<bool>,
    max_links: Option<usize>,
) -> Result<Vec<NativeBatchLinkMatch>, String> {
    off_thread(move || {
        batch_link_scan_blocking(
            key,
            targets,
            skip_self_page.unwrap_or(true),
            max_links.unwrap_or(1000),
        )
    })
    .await
}

/// Toggle PDF OCG layer visibility natively inside PDFium's display copy.
#[tauri::command]
pub async fn render_set_ocgs(key: String, hidden_ids: Vec<String>) -> Result<(), String> {
    off_thread(move || set_ocgs_blocking(key, hidden_ids)).await
}

const FILE_PREVIEW_CACHE_MAX_BYTES: u64 = 64 * 1024 * 1024;

fn file_preview_cache_path(path: &str, size: u64, mtime_ms: u128, max_w: u32, max_h: u32) -> PathBuf {
    let dir = crate::app_data_dir().join("cache").join("file-previews");
    let sig = format!("{path}|{size}|{mtime_ms}|{max_w}x{max_h}");
    let hash = crate::pdf::fxblob_hash(sig.as_bytes());
    dir.join(format!("{hash}.jpg"))
}

fn prune_file_preview_cache(dir: &Path, keep: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total = 0u64;
    for ent in rd.flatten() {
        let p = ent.path();
        if p.extension().and_then(|e| e.to_str()) != Some("jpg") {
            continue;
        }
        let Ok(m) = ent.metadata() else { continue };
        let sz = m.len();
        total = total.saturating_add(sz);
        entries.push((p, sz, m.modified().unwrap_or(std::time::UNIX_EPOCH)));
    }
    if total <= FILE_PREVIEW_CACHE_MAX_BYTES {
        return;
    }
    entries.sort_by_key(|(_, _, mt)| *mt);
    for (p, sz, _) in entries {
        if total <= FILE_PREVIEW_CACHE_MAX_BYTES {
            break;
        }
        if p == keep {
            continue;
        }
        if std::fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(sz);
        }
    }
}

/// Render page 0 of a PDF on disk into a compact JPEG thumbnail (File Access panel),
/// backed by a 64 MB LRU binary JPEG cache in `~/.foenixPDF/cache/file-previews/`.
#[tauri::command]
pub async fn render_file_preview(path: String, max_w: Option<u32>, max_h: Option<u32>) -> Result<tauri::ipc::Response, String> {
    off_thread(move || {
        let meta = std::fs::metadata(&path).map_err(|e| format!("stat {path}: {e}"))?;
        if meta.len() > 128 * 1024 * 1024 {
            return Err("file too large for preview".into());
        }
        let mw = max_w.unwrap_or(160).clamp(16, 512);
        let mh = max_h.unwrap_or(200).clamp(16, 512);
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis());
        let cache_file = file_preview_cache_path(&path, meta.len(), mtime_ms, mw, mh);
        if let Ok(cached) = std::fs::read(&cache_file) {
            if cached.len() >= 32 {
                if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&cache_file) {
                    let _ = f.set_modified(std::time::SystemTime::now());
                }
                return Ok(cached);
            }
        }

        let bytes = std::fs::read(&path).map_err(|e| format!("read {path}: {e}"))?;
        let (tx, rx) = mpsc::channel();
        mailbox()?.push_control(ControlJob::FilePreview {
            bytes,
            max_w: mw,
            max_h: mh,
            reply: tx,
        })?;
        let (w, h, rgba) = recv(rx)?;
        let jpeg = encode_rgba_jpeg(w, h, &rgba, 82)?;

        // Persist JPEG to disk cache off-thread (never blocks thumbnail return).
        let jpeg_clone = jpeg.clone();
        let _ = std::thread::Builder::new().name("preview-cache".into()).spawn(move || {
            if let Some(dir) = cache_file.parent() {
                if std::fs::create_dir_all(dir).is_ok() {
                    let tmp = cache_file.with_extension(format!("jpg.tmp.{}", std::process::id()));
                    if std::fs::write(&tmp, &jpeg_clone).is_ok() {
                        if std::fs::rename(&tmp, &cache_file).is_err() {
                            let _ = std::fs::remove_file(&tmp);
                        }
                    }
                    prune_file_preview_cache(dir, &cache_file);
                }
            }
        });
        Ok(jpeg)
    })
    .await
    .map(tauri::ipc::Response::new)
}

/// Render an embedded snapshot PDF with a transparent background off-thread in PDFium.
/// Encodes straight to fast PNG in Rust and returns `[w: u32 LE][h: u32 LE][PNG bytes]`
/// so JS creates an object URL directly without shipping up to 32 MB of raw RGBA.
#[tauri::command]
pub async fn render_snapshot_preview(request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let scale = request
        .headers()
        .get("x-scale")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<f32>().ok())
        .unwrap_or(1.0);
    let max_dim = request
        .headers()
        .get("x-max-dim")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(2048);
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => return Err("expected snapshot PDF as raw body".into()),
    };
    off_thread(move || {
        let (tx, rx) = mpsc::channel();
        mailbox()?.push_control(ControlJob::SnapshotPreview { bytes, scale, max_dim, reply: tx })?;
        let (w, h, rgba) = recv(rx)?;
        let mut out = Vec::with_capacity(8 + (rgba.len() / 8).max(4096));
        out.extend_from_slice(&w.to_le_bytes());
        out.extend_from_slice(&h.to_le_bytes());
        {
            use image::codecs::png::{CompressionType, FilterType, PngEncoder};
            use image::{ExtendedColorType, ImageEncoder};
            let enc = PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Sub);
            enc.write_image(&rgba, w, h, ExtendedColorType::Rgba8)
                .map_err(|e| format!("encode snapshot png: {e}"))?;
        }
        Ok(out)
    })
    .await
    .map(tauri::ipc::Response::new)
}

/// Dev diagnostics from the frontend's `core/perfProbe.ts`, printed to the
/// terminal running `tauri dev`.
#[tauri::command]
pub fn perf_log(line: String) {
    eprintln!("perf: {line}");
}

/// The label of a scripted zoom benchmark to run, if the app was launched with
/// FOENIX_BENCH set — see `perfProbe.ts`.
#[tauri::command]
pub fn perf_bench_label() -> Option<String> {
    std::env::var("FOENIX_BENCH").ok().filter(|s| !s.is_empty())
}

/// End a benchmark run.
#[tauri::command]
pub fn perf_exit(app: tauri::AppHandle) {
    app.exit(0);
}
