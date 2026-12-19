//! Cross-platform multi-process PDFium worker pool (`--pdfium-worker`).
//!
//! PDFium is single-threaded per process, so a 4K/5K deep-zoom burst or
//! continuous multi-page scroll would otherwise serialise every tile on one
//! core. Each child process runs our own executable with
//! `--pdfium-worker <libpdfium-path>` (intercepted before Tauri/GUI/SQLite
//! starts in `lib.rs`), giving it an isolated PDFium address space on macOS,
//! Windows, and Linux.
//!
//! Workers are spawned **lazily** only when concurrent tile demand arrives
//! while the primary in-process PDFium thread is busy, so single-tile renders
//! pay zero IPC or memory overhead. If spawning fails (e.g. inside a unit-test
//! binary or restricted sandbox), the pool degrades cleanly to the primary
//! in-process thread.

use pdfium_render::prelude::{Pdfium, PdfiumLibraryBindings, FPDF_DOCUMENT, FPDF_PAGE, FS_MATRIX, FS_RECTF};
use std::collections::HashMap;
use std::ffi::c_void;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

const MAGIC: &[u8; 4] = b"FXW1";
const CMD_SYNC_DOC: u8 = 1;
const CMD_RENDER_TILE: u8 = 2;
const CMD_CLOSE_DOC: u8 = 3;
const CMD_QUIT: u8 = 4;
const CMD_SYNC_DOC_PATH: u8 = 5;

const FPDF_ANNOT: i32 = 0x01;
const FPDF_REVERSE_BYTE_ORDER: i32 = 0x10;
const FPDF_BITMAP_BGRA: i32 = 4;
const PAGES_PER_DOC: usize = 4;
const MAX_TILE_PX: u32 = 8192;

/// Minimum display-PDF size (1 MB) above which workers share a read-only temp
/// file via OS page cache (`FPDF_LoadDocument`) instead of duplicating the PDF
/// over stdin into every child process's heap.
pub const SHARED_FILE_MIN_BYTES: usize = 1024 * 1024;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Temp PDF file backing a large shared display document across worker processes.
/// Unlinked automatically when dropped (after the document closes or is replaced).
pub struct SharedTempFile {
    path: PathBuf,
}

impl SharedTempFile {
    pub fn path_str(&self) -> Option<&str> {
        self.path.to_str()
    }
}

impl Drop for SharedTempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn write_shared_temp_file(bytes: &[u8]) -> Option<Arc<SharedTempFile>> {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let dir = std::env::temp_dir();
    let tmp = dir.join(format!("foenix_pool_{pid}_{seq}.tmp"));
    let final_path = dir.join(format!("foenix_pool_{pid}_{seq}.pdf"));
    if std::fs::write(&tmp, bytes).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return None;
    }
    if std::fs::rename(&tmp, &final_path).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return None;
    }
    Some(Arc::new(SharedTempFile { path: final_path }))
}

/// Latest immutable display PDF bytes published by the primary PDFium thread
/// for each open document so workers inherit both OCG edits and the 48×
/// BIM/CAD display optimisation + mipmap proxy.
#[derive(Clone)]
pub struct SharedDoc {
    pub doc_gen: u64,
    pub full_bytes: Arc<Vec<u8>>,
    pub mipmap_bytes: Option<Arc<Vec<u8>>>,
    full_file: Arc<OnceLock<Option<Arc<SharedTempFile>>>>,
    mipmap_file: Arc<OnceLock<Option<Arc<SharedTempFile>>>>,
}

impl SharedDoc {
    pub fn new(doc_gen: u64, full_bytes: Arc<Vec<u8>>, mipmap_bytes: Option<Arc<Vec<u8>>>) -> Self {
        Self {
            doc_gen,
            full_bytes,
            mipmap_bytes,
            full_file: Arc::new(OnceLock::new()),
            mipmap_file: Arc::new(OnceLock::new()),
        }
    }

    /// Lazily write bytes >= `SHARED_FILE_MIN_BYTES` once to a temp file shared
    /// across all workers via OS page cache. Small PDFs or write errors return
    /// `None` so callers seamlessly use the stdin pipe path.
    pub fn shared_file(&self, variant: u8) -> Option<Arc<SharedTempFile>> {
        let (cell, bytes) = if variant == 1 {
            (&self.mipmap_file, self.mipmap_bytes.as_ref()?)
        } else {
            (&self.full_file, &self.full_bytes)
        };
        if bytes.len() < SHARED_FILE_MIN_BYTES {
            return None;
        }
        cell.get_or_init(|| write_shared_temp_file(bytes)).clone()
    }
}

// ------------------------------------------------------------------ Child process entrypoint

/// Check CLI args for `--pdfium-worker <lib_path>` before Tauri initialises.
/// Returns `Some(exit_code)` if this process is a PDFium worker.
pub fn cli(args: &[String]) -> Option<i32> {
    let idx = args.iter().position(|a| a == "--pdfium-worker")?;
    let lib_path = args.get(idx + 1).map(PathBuf::from)?;
    let lib = match Pdfium::bind_to_library(&lib_path) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("pdfium-worker: failed to bind {}: {e}", lib_path.display());
            return Some(2);
        }
    };
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut r = BufReader::new(stdin.lock());
    let mut w = BufWriter::new(stdout.lock());
    if let Err(e) = worker_loop(lib.as_ref(), &mut r, &mut w) {
        eprintln!("pdfium-worker: exiting ({e})");
        return Some(1);
    }
    Some(0)
}

struct WorkerHandle {
    handle: FPDF_DOCUMENT,
    _bytes: Vec<u8>,
    pages: Vec<(i32, FPDF_PAGE)>,
}

impl WorkerHandle {
    fn open(lib: &dyn PdfiumLibraryBindings, bytes: Vec<u8>) -> Result<Self, String> {
        let handle = unsafe { lib.FPDF_LoadMemDocument64(&bytes, None) };
        if handle.is_null() {
            let code = unsafe { lib.FPDF_GetLastError() };
            return Err(format!("worker PDFium open failed ({code})"));
        }
        Ok(Self {
            handle,
            _bytes: bytes,
            pages: Vec::new(),
        })
    }

    fn open_path(lib: &dyn PdfiumLibraryBindings, path: &str) -> Result<Self, String> {
        let handle = unsafe { lib.FPDF_LoadDocument(path, None) };
        if handle.is_null() {
            let code = unsafe { lib.FPDF_GetLastError() };
            return Err(format!("worker PDFium path open failed ({code})"));
        }
        Ok(Self {
            handle,
            _bytes: Vec::new(),
            pages: Vec::new(),
        })
    }

    fn page(&mut self, lib: &dyn PdfiumLibraryBindings, index: i32) -> Result<FPDF_PAGE, String> {
        if let Some(pos) = self.pages.iter().position(|(i, _)| *i == index) {
            let entry = self.pages.remove(pos);
            self.pages.push(entry);
            return Ok(self.pages.last().unwrap().1);
        }
        let p = unsafe { lib.FPDF_LoadPage(self.handle, index) };
        if p.is_null() {
            return Err(format!("worker PDFium could not load page {index}"));
        }
        if self.pages.len() >= PAGES_PER_DOC {
            let (_, old) = self.pages.remove(0);
            unsafe { lib.FPDF_ClosePage(old) };
        }
        self.pages.push((index, p));
        Ok(p)
    }

    fn close(self, lib: &dyn PdfiumLibraryBindings) {
        unsafe {
            for (_, p) in self.pages {
                lib.FPDF_ClosePage(p);
            }
            lib.FPDF_CloseDocument(self.handle);
        }
    }
}

fn read_u8<R: Read>(r: &mut R) -> std::io::Result<u8> {
    let mut b = [0u8; 1];
    r.read_exact(&mut b)?;
    Ok(b[0])
}
fn read_u32<R: Read>(r: &mut R) -> std::io::Result<u32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}
fn read_i32<R: Read>(r: &mut R) -> std::io::Result<i32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)?;
    Ok(i32::from_le_bytes(b))
}
fn read_f32<R: Read>(r: &mut R) -> std::io::Result<f32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)?;
    Ok(f32::from_le_bytes(b))
}
fn read_vec<R: Read>(r: &mut R, len: usize) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(buf)
}

fn write_reply<W: Write>(w: &mut W, ok: bool, payload: &[u8]) -> std::io::Result<()> {
    w.write_all(&[if ok { 0u8 } else { 1u8 }])?;
    w.write_all(&(payload.len() as u32).to_le_bytes())?;
    w.write_all(payload)?;
    w.flush()
}

/// Core worker RPC loop (also testable directly in-process over in-memory streams).
pub fn worker_loop<R: Read, W: Write>(
    lib: &dyn PdfiumLibraryBindings,
    r: &mut R,
    w: &mut W,
) -> std::io::Result<()> {
    unsafe { lib.FPDF_InitLibrary() };
    w.write_all(MAGIC)?;
    w.flush()?;

    // Keyed by `(doc_key, variant)` where `variant`: 0 = full, 1 = mipmap.
    let mut docs: HashMap<(String, u8), WorkerHandle> = HashMap::new();

    loop {
        let tag = match read_u8(r) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e),
        };
        match tag {
            CMD_SYNC_DOC => {
                let klen = read_u32(r)? as usize;
                let key = String::from_utf8_lossy(&read_vec(r, klen)?).into_owned();
                let variant = read_u8(r)?;
                let dlen = read_u32(r)? as usize;
                let data = read_vec(r, dlen)?;
                if let Some(old) = docs.remove(&(key.clone(), variant)) {
                    old.close(lib);
                }
                match WorkerHandle::open(lib, data) {
                    Ok(h) => {
                        docs.insert((key, variant), h);
                        write_reply(w, true, &[])?;
                    }
                    Err(e) => {
                        write_reply(w, false, e.as_bytes())?;
                    }
                }
            }
            CMD_SYNC_DOC_PATH => {
                let klen = read_u32(r)? as usize;
                let key = String::from_utf8_lossy(&read_vec(r, klen)?).into_owned();
                let variant = read_u8(r)?;
                let plen = read_u32(r)? as usize;
                let path = String::from_utf8_lossy(&read_vec(r, plen)?).into_owned();
                if let Some(old) = docs.remove(&(key.clone(), variant)) {
                    old.close(lib);
                }
                match WorkerHandle::open_path(lib, &path) {
                    Ok(h) => {
                        docs.insert((key, variant), h);
                        write_reply(w, true, &[])?;
                    }
                    Err(e) => {
                        write_reply(w, false, e.as_bytes())?;
                    }
                }
            }
            CMD_RENDER_TILE => {
                let klen = read_u32(r)? as usize;
                let key = String::from_utf8_lossy(&read_vec(r, klen)?).into_owned();
                let variant = read_u8(r)?;
                let page = read_i32(r)?;
                let scale = read_f32(r)?;
                let x = read_f32(r)?;
                let y = read_f32(r)?;
                let tw = read_u32(r)?;
                let th = read_u32(r)?;
                if tw == 0 || th == 0 || tw > MAX_TILE_PX || th > MAX_TILE_PX || !scale.is_finite() || scale <= 0.0 {
                    write_reply(w, false, b"invalid tile dimensions")?;
                    continue;
                }
                let res = match docs.get_mut(&(key, variant)) {
                    Some(h) => match h.page(lib, page) {
                        Ok(p) => {
                            let stride = tw as usize * 4;
                            let mut buf = vec![255u8; stride * th as usize];
                            unsafe {
                                let bmp = lib.FPDFBitmap_CreateEx(
                                    tw as i32,
                                    th as i32,
                                    FPDF_BITMAP_BGRA,
                                    buf.as_mut_ptr() as *mut c_void,
                                    stride as i32,
                                );
                                if bmp.is_null() {
                                    Err("worker bitmap alloc failed".into())
                                } else {
                                    let m = FS_MATRIX { a: scale, b: 0.0, c: 0.0, d: scale, e: -x, f: -y };
                                    let clip = FS_RECTF { left: 0.0, top: 0.0, right: tw as f32, bottom: th as f32 };
                                    lib.FPDF_RenderPageBitmapWithMatrix(
                                        bmp,
                                        p,
                                        &m,
                                        &clip,
                                        FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER,
                                    );
                                    lib.FPDFBitmap_Destroy(bmp);
                                    Ok(buf)
                                }
                            }
                        }
                        Err(e) => Err(e),
                    },
                    None => Err("worker document not synced".into()),
                };
                match res {
                    Ok(px) => write_reply(w, true, &px)?,
                    Err(e) => write_reply(w, false, e.as_bytes())?,
                }
            }
            CMD_CLOSE_DOC => {
                let klen = read_u32(r)? as usize;
                let key = String::from_utf8_lossy(&read_vec(r, klen)?).into_owned();
                for v in [0u8, 1u8] {
                    if let Some(old) = docs.remove(&(key.clone(), v)) {
                        old.close(lib);
                    }
                }
                write_reply(w, true, &[])?;
            }
            CMD_QUIT => {
                let _ = write_reply(w, true, &[]);
                break;
            }
            _ => {
                let _ = write_reply(w, false, b"unknown worker command");
                break;
            }
        }
    }

    for (_, h) in docs.drain() {
        h.close(lib);
    }
    Ok(())
}

// ------------------------------------------------------------------ Parent-side worker client

pub struct WorkerClient {
    child: Child,
    stdin: BufWriter<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    /// Tracks which `doc_gen` has been synced for each `(doc_key, variant)`.
    synced: HashMap<(String, u8), u64>,
}

impl WorkerClient {
    /// Spawn a `--pdfium-worker` child process of the `foenixpdf` executable.
    pub fn spawn(pdfium_path: &Path) -> Result<Self, String> {
        let explicit = std::env::var_os("FOENIX_WORKER_EXE").map(PathBuf::from);
        let exe = match explicit {
            Some(ref p) => p.clone(),
            None => std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?,
        };
        // Only spawn `--pdfium-worker` on the real `foenixpdf` app binary (or an
        // explicit `FOENIX_WORKER_EXE`), never on test harnesses or helper examples.
        if explicit.is_none() {
            let stem = exe.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            if !stem.eq_ignore_ascii_case("foenixpdf") {
                return Err(format!("skipping worker spawn for '{stem}'"));
            }
        }
        let mut cmd = Command::new(&exe);
        cmd.arg("--pdfium-worker")
            .arg(pdfium_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn().map_err(|e| format!("spawn worker: {e}"))?;
        let stdin = child.stdin.take().ok_or("missing worker stdin")?;
        let stdout = child.stdout.take().ok_or("missing worker stdout")?;
        let mut stdout = BufReader::new(stdout);
        let mut magic = [0u8; 4];
        if stdout.read_exact(&mut magic).is_err() || &magic != MAGIC {
            let _ = child.kill();
            let _ = child.wait();
            return Err("worker handshake failed".into());
        }
        Ok(Self {
            child,
            stdin: BufWriter::new(stdin),
            stdout,
            synced: HashMap::new(),
        })
    }

    fn read_response(&mut self) -> Result<Vec<u8>, String> {
        let status = read_u8(&mut self.stdout).map_err(|e| format!("worker read status: {e}"))?;
        let len = read_u32(&mut self.stdout).map_err(|e| format!("worker read len: {e}"))? as usize;
        let body = read_vec(&mut self.stdout, len).map_err(|e| format!("worker read body: {e}"))?;
        if status == 0 {
            Ok(body)
        } else {
            Err(String::from_utf8_lossy(&body).into_owned())
        }
    }

    pub fn ensure_synced(&mut self, key: &str, variant: u8, doc_gen: u64, bytes: &[u8]) -> Result<(), String> {
        if self.synced.get(&(key.to_string(), variant)) == Some(&doc_gen) {
            return Ok(());
        }
        let kb = key.as_bytes();
        self.stdin.write_all(&[CMD_SYNC_DOC]).map_err(|e| e.to_string())?;
        self.stdin.write_all(&(kb.len() as u32).to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(kb).map_err(|e| e.to_string())?;
        self.stdin.write_all(&[variant]).map_err(|e| e.to_string())?;
        self.stdin.write_all(&(bytes.len() as u32).to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(bytes).map_err(|e| e.to_string())?;
        self.stdin.flush().map_err(|e| e.to_string())?;
        let _ = self.read_response()?;
        self.synced.insert((key.to_string(), variant), doc_gen);
        Ok(())
    }

    pub fn ensure_synced_path(&mut self, key: &str, variant: u8, doc_gen: u64, path: &str) -> Result<(), String> {
        if self.synced.get(&(key.to_string(), variant)) == Some(&doc_gen) {
            return Ok(());
        }
        let kb = key.as_bytes();
        let pb = path.as_bytes();
        self.stdin.write_all(&[CMD_SYNC_DOC_PATH]).map_err(|e| e.to_string())?;
        self.stdin.write_all(&(kb.len() as u32).to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(kb).map_err(|e| e.to_string())?;
        self.stdin.write_all(&[variant]).map_err(|e| e.to_string())?;
        self.stdin.write_all(&(pb.len() as u32).to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(pb).map_err(|e| e.to_string())?;
        self.stdin.flush().map_err(|e| e.to_string())?;
        let _ = self.read_response()?;
        self.synced.insert((key.to_string(), variant), doc_gen);
        Ok(())
    }

    /// Sync `snap` into this worker, preferring OS page-cache shared temp files
    /// (`CMD_SYNC_DOC_PATH`) for PDFs >= 1 MB and falling back cleanly to stdin pipe.
    pub fn ensure_synced_doc(&mut self, key: &str, variant: u8, snap: &SharedDoc) -> Result<(), String> {
        if self.synced.get(&(key.to_string(), variant)) == Some(&snap.doc_gen) {
            return Ok(());
        }
        if let Some(tf) = snap.shared_file(variant) {
            if let Some(p) = tf.path_str() {
                if self.ensure_synced_path(key, variant, snap.doc_gen, p).is_ok() {
                    return Ok(());
                }
            }
        }
        let bytes: &[u8] = if variant == 1 {
            snap.mipmap_bytes.as_deref().unwrap_or(&snap.full_bytes)
        } else {
            &snap.full_bytes
        };
        self.ensure_synced(key, variant, snap.doc_gen, bytes)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_tile(
        &mut self,
        key: &str,
        variant: u8,
        page: i32,
        scale: f32,
        x: f32,
        y: f32,
        w: u32,
        h: u32,
    ) -> Result<Vec<u8>, String> {
        let kb = key.as_bytes();
        self.stdin.write_all(&[CMD_RENDER_TILE]).map_err(|e| e.to_string())?;
        self.stdin.write_all(&(kb.len() as u32).to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(kb).map_err(|e| e.to_string())?;
        self.stdin.write_all(&[variant]).map_err(|e| e.to_string())?;
        self.stdin.write_all(&page.to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(&scale.to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(&x.to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(&y.to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(&w.to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.write_all(&h.to_le_bytes()).map_err(|e| e.to_string())?;
        self.stdin.flush().map_err(|e| e.to_string())?;
        self.read_response()
    }

    pub fn close_doc(&mut self, key: &str) {
        let had = self.synced.remove(&(key.to_string(), 0)).is_some()
            | self.synced.remove(&(key.to_string(), 1)).is_some();
        if !had {
            return;
        }
        let kb = key.as_bytes();
        let _ = self.stdin.write_all(&[CMD_CLOSE_DOC]);
        let _ = self.stdin.write_all(&(kb.len() as u32).to_le_bytes());
        let _ = self.stdin.write_all(kb);
        let _ = self.stdin.flush();
        let _ = self.read_response();
    }
}

impl Drop for WorkerClient {
    fn drop(&mut self) {
        let _ = self.stdin.write_all(&[CMD_QUIT]);
        let _ = self.stdin.flush();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::content::{Content, Operation};
    use lopdf::{dictionary, Document, Object, Stream};
    use std::io::Cursor;

    fn sample_pdf() -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let ops = Content {
            operations: vec![
                Operation::new("rg", vec![1.into(), 0.into(), 0.into()]),
                Operation::new("re", vec![0.into(), 0.into(), 100.into(), 100.into()]),
                Operation::new("f", vec![]),
            ],
        };
        let cid = doc.add_object(Stream::new(dictionary! {}, ops.encode().unwrap()));
        let pid = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 100.into(), 100.into()],
            "Contents" => cid,
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![pid.into()], "Count" => 1 }),
        );
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);
        crate::pdf::doc_to_bytes(&mut doc).unwrap()
    }

    #[test]
    fn worker_protocol_syncs_renders_and_closes_over_binary_stream() {
        let pdf = sample_pdf();
        let lib_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("pdfium/bundle").join(
            if cfg!(target_os = "macos") {
                "libpdfium.dylib"
            } else if cfg!(target_os = "windows") {
                "pdfium.dll"
            } else {
                "libpdfium.so"
            },
        );
        let lib = Pdfium::bind_to_library(&lib_path).expect("bind pdfium");

        // Encode SyncDoc + RenderTile (32x32 red tile) + CloseDoc + Quit
        let mut req = Vec::new();
        let key = b"doc1";
        req.push(CMD_SYNC_DOC);
        req.extend_from_slice(&(key.len() as u32).to_le_bytes());
        req.extend_from_slice(key);
        req.push(0u8); // full variant
        req.extend_from_slice(&(pdf.len() as u32).to_le_bytes());
        req.extend_from_slice(&pdf);

        req.push(CMD_RENDER_TILE);
        req.extend_from_slice(&(key.len() as u32).to_le_bytes());
        req.extend_from_slice(key);
        req.push(0u8);
        req.extend_from_slice(&0i32.to_le_bytes());
        req.extend_from_slice(&1.0f32.to_le_bytes());
        req.extend_from_slice(&10.0f32.to_le_bytes());
        req.extend_from_slice(&10.0f32.to_le_bytes());
        req.extend_from_slice(&32u32.to_le_bytes());
        req.extend_from_slice(&32u32.to_le_bytes());

        req.push(CMD_CLOSE_DOC);
        req.extend_from_slice(&(key.len() as u32).to_le_bytes());
        req.extend_from_slice(key);

        req.push(CMD_QUIT);

        let mut resp = Vec::new();
        worker_loop(lib.as_ref(), &mut Cursor::new(req), &mut resp).expect("worker loop");

        let mut cur = Cursor::new(resp);
        let mut magic = [0u8; 4];
        cur.read_exact(&mut magic).unwrap();
        assert_eq!(&magic, MAGIC);

        // SyncDoc reply
        assert_eq!(read_u8(&mut cur).unwrap(), 0);
        assert_eq!(read_u32(&mut cur).unwrap(), 0);

        // RenderTile reply: 32x32x4 solid red RGBA (255, 0, 0, 255)
        assert_eq!(read_u8(&mut cur).unwrap(), 0);
        let px_len = read_u32(&mut cur).unwrap() as usize;
        assert_eq!(px_len, 32 * 32 * 4);
        let px = read_vec(&mut cur, px_len).unwrap();
        assert_eq!(&px[0..4], &[255, 0, 0, 255]);

        // CloseDoc reply
        assert_eq!(read_u8(&mut cur).unwrap(), 0);
        assert_eq!(read_u32(&mut cur).unwrap(), 0);
    }

    #[test]
    fn worker_protocol_syncs_from_shared_file_and_cleans_up() {
        let pdf = sample_pdf();
        let lib_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("pdfium/bundle").join(
            if cfg!(target_os = "macos") {
                "libpdfium.dylib"
            } else if cfg!(target_os = "windows") {
                "pdfium.dll"
            } else {
                "libpdfium.so"
            },
        );
        let lib = Pdfium::bind_to_library(&lib_path).expect("bind pdfium");

        let tf = write_shared_temp_file(&pdf).expect("write shared temp pdf");
        let saved_path = tf.path.clone();
        assert!(saved_path.exists());

        let mut req = Vec::new();
        let key = b"doc_path";
        let path_bytes = tf.path_str().unwrap().as_bytes();
        req.push(CMD_SYNC_DOC_PATH);
        req.extend_from_slice(&(key.len() as u32).to_le_bytes());
        req.extend_from_slice(key);
        req.push(0u8);
        req.extend_from_slice(&(path_bytes.len() as u32).to_le_bytes());
        req.extend_from_slice(path_bytes);

        req.push(CMD_RENDER_TILE);
        req.extend_from_slice(&(key.len() as u32).to_le_bytes());
        req.extend_from_slice(key);
        req.push(0u8);
        req.extend_from_slice(&0i32.to_le_bytes());
        req.extend_from_slice(&1.0f32.to_le_bytes());
        req.extend_from_slice(&10.0f32.to_le_bytes());
        req.extend_from_slice(&10.0f32.to_le_bytes());
        req.extend_from_slice(&16u32.to_le_bytes());
        req.extend_from_slice(&16u32.to_le_bytes());

        req.push(CMD_CLOSE_DOC);
        req.extend_from_slice(&(key.len() as u32).to_le_bytes());
        req.extend_from_slice(key);
        req.push(CMD_QUIT);

        let mut resp = Vec::new();
        worker_loop(lib.as_ref(), &mut Cursor::new(req), &mut resp).expect("worker loop path");

        let mut cur = Cursor::new(resp);
        let mut magic = [0u8; 4];
        cur.read_exact(&mut magic).unwrap();
        assert_eq!(&magic, MAGIC);
        assert_eq!(read_u8(&mut cur).unwrap(), 0);
        assert_eq!(read_u32(&mut cur).unwrap(), 0);
        assert_eq!(read_u8(&mut cur).unwrap(), 0);
        let px_len = read_u32(&mut cur).unwrap() as usize;
        assert_eq!(px_len, 16 * 16 * 4);
        let px = read_vec(&mut cur, px_len).unwrap();
        assert_eq!(&px[0..4], &[255, 0, 0, 255]);
        assert_eq!(read_u8(&mut cur).unwrap(), 0);
        assert_eq!(read_u32(&mut cur).unwrap(), 0);

        drop(tf);
        assert!(!saved_path.exists(), "shared temp PDF should be unlinked on Drop");
    }

    /// Manual real-file benchmark:
    ///   cargo build --manifest-path src-tauri/Cargo.toml --bin foenixpdf
    ///   FOENIX_BENCH_PDF=path.pdf FOENIX_WORKER_EXE=src-tauri/target/debug/foenixpdf \
    ///     cargo test --manifest-path src-tauri/Cargo.toml --lib bench_worker_pool_and_native_engines -- --ignored --nocapture
    #[test]
    #[ignore]
    fn bench_worker_pool_and_native_engines() {
        use crate::{model, native_tools, optimize, pdf, render};
        use std::time::Instant;

        let path = std::env::var("FOENIX_BENCH_PDF").expect("set FOENIX_BENCH_PDF");
        let bytes = std::fs::read(&path).expect("read pdf");
        render::init(None);

        // 1. Single-pass disk-direct open (replaces 7 parses + 3x memory copies + pdf.js boot)
        let t0 = Instant::now();
        let (opened, parsed_opt) = pdf::open_pdf_file_inner("bench", &path).expect("open_pdf_file_inner");
        let t_open_direct = t0.elapsed();
        let info = opened.doc_info.expect("doc_info");
        let n_pages = info.num_pages;
        let doc = parsed_opt.expect("parsed doc");

        let t2 = Instant::now();
        let hits = render::search_doc_blocking("bench".into(), "BEAM".into(), false, false, 500).expect("search");
        let t_search = t2.elapsed();

        let t3 = Instant::now();
        let snap = native_tools::extract_content_snap_from_doc(&doc, 0).expect("snap");
        let t_snap = t3.elapsed();
        let n_pts = u32::from_le_bytes(snap[0..4].try_into().unwrap());
        let n_segs = u32::from_le_bytes(snap[4..8].try_into().unwrap());

        // Warm first tile and wait for background display optimizer to finish & populate solid cache
        let _ = render::tile_blocking("bench".into(), 0, 1.0, 0.0, 0.0, 512, 512, false).expect("warm");
        let wait_start = Instant::now();
        while render::image_solid_cache_for("bench").is_none() && wait_start.elapsed().as_secs() < 5 {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let sc = render::image_solid_cache_for("bench");
        let t4 = Instant::now();
        let quads = native_tools::extract_photo_quads_from_doc_with_cache(&doc, 0, sc.as_deref()).expect("quads");
        let t_quads = t4.elapsed();

        // Incremental save vs full save benchmark on a temp copy
        let tmp_dir = std::env::temp_dir().join(format!("foenix_bench_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp_dir);
        let full_out = tmp_dir.join("full.pdf");
        let mut payload = opened.payload.unwrap_or_default();
        payload.markups.push(model::Markup {
            id: "bench-m1".into(),
            kind: "rect".into(),
            page: 0,
            points: vec![model::Pt { x: 100.0, y: 100.0 }, model::Pt { x: 250.0, y: 180.0 }],
            color: "#ff0000".into(),
            line_width: 2.0,
            opacity: 1.0,
            ..Default::default()
        });
        let t_full_save = {
            let s0 = Instant::now();
            pdf::apply_payload_and_save(
                pdf::load_pdf_mem(&bytes).unwrap(),
                full_out.to_str().unwrap(),
                &payload,
                false,
            )
            .expect("full save");
            s0.elapsed()
        };
        let saved_bytes = std::fs::read(&full_out).unwrap();
        // Edit 1 markup out of all markups on the drawing to measure realistic diff incremental save
        if let Some(last) = payload.markups.last_mut() {
            last.color = "#0066ff".into();
        }
        let (t_incr_save, incr_len) = {
            let s0 = Instant::now();
            let tail = pdf::build_incremental_save_tail(&saved_bytes, &payload, 0)
                .expect("incr save")
                .expect("expected incremental tail");
            let mut f = std::fs::OpenOptions::new().append(true).open(&full_out).unwrap();
            f.write_all(&tail).unwrap();
            f.flush().unwrap();
            (s0.elapsed(), tail.len())
        };

        // Native parallel export of all pages to JPEG @ scale 1.5
        let t_export = Instant::now();
        let all_pages: Vec<u32> = (0..n_pages).collect();
        let exported = optimize::export_pages_as_images_blocking(
            "bench",
            &all_pages,
            1.5,
            "jpeg",
            92,
            tmp_dir.to_str().unwrap(),
            "sheet",
        )
        .expect("export images");
        let t_export_dur = t_export.elapsed();

        // Measure 4 parallel 4K exact sub-tiles (1920x1080 each) at deep zoom scale=4.0 (full-res!)
        let tiles = [
            (2000.0f32, 1500.0f32),
            (3920.0f32, 1500.0f32),
            (2000.0f32, 2580.0f32),
            (3920.0f32, 2580.0f32),
        ];
        // Prime workers once if enabled so steady-state timing measures rendering, not first-ever fork
        std::thread::scope(|s| {
            let hs: Vec<_> = tiles
                .iter()
                .map(|&(x, y)| s.spawn(move || render::tile_blocking("bench".into(), 0, 4.0, x, y, 1920, 1080, true).expect("tile")))
                .collect();
            for h in hs {
                h.join().unwrap();
            }
        });

        let t5 = Instant::now();
        std::thread::scope(|s| {
            let hs: Vec<_> = tiles
                .iter()
                .map(|&(x, y)| s.spawn(move || render::tile_blocking("bench".into(), 0, 4.0, x, y, 1920, 1080, true).expect("tile")))
                .collect();
            for h in hs {
                assert_eq!(h.join().unwrap().len(), 1920 * 1080 * 4);
            }
        });
        let t_4k_deep = t5.elapsed();

        println!(
            "BENCH {} ({n_pages} pages, {:.2} MB):\n  disk-direct open (read+parse+XMP+annots+forms+PDFium+docInfo)={:.1}ms (ocgs={})\n  search('BEAM')={:.1}ms ({} hits)  content_snap={:.1}ms ({n_pts} pts, {n_segs} segs)\n  photo_quads (shared solid cache={})={:.2}ms ({} real photos kept)\n  full_save={:.1}ms  incremental_save={:.1}ms (appended {:.1} KB)\n  native export {} pages JPEG @1.5x={:.1}ms\n  4x 1920x1080 deep-zoom (scale=4.0, sharpened) wall-clock={:.1}ms",
            path,
            bytes.len() as f64 / (1024.0 * 1024.0),
            t_open_direct.as_secs_f64() * 1000.0,
            info.ocgs.len(),
            t_search.as_secs_f64() * 1000.0,
            hits.len(),
            t_snap.as_secs_f64() * 1000.0,
            sc.is_some(),
            t_quads.as_secs_f64() * 1000.0,
            quads.len(),
            t_full_save.as_secs_f64() * 1000.0,
            t_incr_save.as_secs_f64() * 1000.0,
            incr_len as f64 / 1024.0,
            exported.len(),
            t_export_dur.as_secs_f64() * 1000.0,
            t_4k_deep.as_secs_f64() * 1000.0,
        );
        render::close_blocking("bench".into());
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
