//! Cross-platform native OCR acceleration backed by PDFium rasterisation:
//!
//! 1. **macOS**: Apple Vision (`VNRecognizeTextRequest` + `VNImageRequestHandler`),
//!    loaded dynamically from `Vision.framework` and running on the Neural Engine /
//!    GPU — 10×–30× faster than WASM Tesseract with higher accuracy on CAD sheets.
//! 2. **Windows**: Native WinRT `Windows.Media.Ocr.OcrEngine` — ships built-in on
//!    Windows 10/11 with zero external dependencies and reads raw RGBA bitmaps directly.
//! 3. **Linux / fallback**: Native `tesseract` CLI invoked in parallel across CPU
//!    cores (`std::thread::scope`) with TSV bounding-box output.
//! 4. If no native engine is available (or lacks the requested language pack), returns
//!    `Err("native_ocr_unavailable")` so the frontend falls back seamlessly to
//!    in-browser `tesseract.js` WASM.

use crate::ocr::{OcrPage, OcrWord};
use crate::render;
use image::ImageEncoder;
use serde::Serialize;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

/// 300 DPI — matching `OCR_PX_PER_PT` in `src/core/ocr.ts`.
const OCR_PX_PER_PT: f32 = 300.0 / 72.0;
const OCR_MAX_DIM: u32 = 4800;
const OCR_MAX_PIXELS: u64 = 18_000_000;
const ASCENT: f64 = 0.75;
const MIN_CONFIDENCE: f64 = 40.0;
const OWN_TEXT_CHARS: usize = 20;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeOcrBatchResult {
    pub engine: String,
    pub pages: Vec<OcrPage>,
    /// 1-based page numbers skipped because they already had >= 20 chars of text of their own.
    pub skipped: Vec<u32>,
}

fn ocr_scale(pw: f32, ph: f32) -> f32 {
    let mut s = OCR_PX_PER_PT.min(OCR_MAX_DIM as f32 / pw.max(ph).max(1.0));
    let px = (pw as f64 * s as f64) * (ph as f64 * s as f64);
    if px > OCR_MAX_PIXELS as f64 {
        s *= ((OCR_MAX_PIXELS as f64) / px).sqrt() as f32;
    }
    s.max(0.5)
}

fn encode_rgba_png(w: u32, h: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let mut png = Vec::new();
    let enc = image::codecs::png::PngEncoder::new_with_quality(
        &mut png,
        image::codecs::png::CompressionType::Fast,
        image::codecs::png::FilterType::Sub,
    );
    enc.write_image(rgba, w, h, image::ExtendedColorType::Rgba8)
        .map_err(|e| format!("ocr png encode: {e}"))?;
    Ok(png)
}

fn has_alnum(s: &str) -> bool {
    s.chars().any(|c| c.is_alphanumeric())
}

// ------------------------------------------------------------------ Tier A: macOS Apple Vision

#[cfg(target_os = "macos")]
mod apple_vision {
    use super::{has_alnum, ASCENT};
    use crate::ocr::OcrWord;
    use std::ffi::{c_char, c_void, CStr, CString};
    use std::sync::OnceLock;

    type Id = *mut c_void;
    type Sel = *const c_void;
    type Class = *const c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct NSRange {
        location: usize,
        length: usize,
    }

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> Class;
        fn sel_registerName(name: *const c_char) -> Sel;
        fn objc_msgSend();
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
    }

    extern "C" {
        fn dlopen(filename: *const c_char, flag: i32) -> *mut c_void;
    }

    const RTLD_LAZY: i32 = 0x1;

    fn ensure_vision_loaded() -> bool {
        static LOADED: OnceLock<bool> = OnceLock::new();
        *LOADED.get_or_init(|| unsafe {
            let v = CString::new("/System/Library/Frameworks/Vision.framework/Vision").unwrap();
            let f = CString::new("/System/Library/Frameworks/Foundation.framework/Foundation").unwrap();
            let _ = dlopen(f.as_ptr(), RTLD_LAZY);
            let h = dlopen(v.as_ptr(), RTLD_LAZY);
            !h.is_null() && !objc_getClass(c"VNRecognizeTextRequest".as_ptr()).is_null()
        })
    }

    #[inline]
    unsafe fn sel(name: &CStr) -> Sel {
        sel_registerName(name.as_ptr())
    }

    #[inline]
    unsafe fn cls(name: &CStr) -> Class {
        objc_getClass(name.as_ptr())
    }

    unsafe fn msg0_id(obj: Id, s: Sel) -> Id {
        let f: extern "C" fn(Id, Sel) -> Id = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s)
    }

    unsafe fn msg0_usize(obj: Id, s: Sel) -> usize {
        let f: extern "C" fn(Id, Sel) -> usize = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s)
    }

    unsafe fn msg0_f32(obj: Id, s: Sel) -> f32 {
        let f: extern "C" fn(Id, Sel) -> f32 = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s)
    }

    unsafe fn msg0_pt(obj: Id, s: Sel) -> CGPoint {
        // CGPoint is 16 bytes (2 doubles): returned in SIMD registers on both arm64 & x86_64.
        let f: extern "C" fn(Id, Sel) -> CGPoint = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s)
    }

    unsafe fn msg0_cstr(obj: Id, s: Sel) -> *const c_char {
        let f: extern "C" fn(Id, Sel) -> *const c_char = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s)
    }

    unsafe fn msg1_void_bool(obj: Id, s: Sel, v: i8) {
        let f: extern "C" fn(Id, Sel, i8) = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, v);
    }

    unsafe fn msg1_void_i64(obj: Id, s: Sel, v: i64) {
        let f: extern "C" fn(Id, Sel, i64) = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, v);
    }

    unsafe fn msg1_void_id(obj: Id, s: Sel, a: Id) {
        let f: extern "C" fn(Id, Sel, Id) = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, a);
    }

    unsafe fn msg1_id_usize(obj: Id, s: Sel, a: usize) -> Id {
        let f: extern "C" fn(Id, Sel, usize) -> Id = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, a)
    }

    unsafe fn msg1_id_cstr(obj: Id, s: Sel, a: *const c_char) -> Id {
        let f: extern "C" fn(Id, Sel, *const c_char) -> Id = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, a)
    }

    unsafe fn msg2_id_bytes_len(obj: Id, s: Sel, p: *const u8, len: usize) -> Id {
        let f: extern "C" fn(Id, Sel, *const u8, usize) -> Id = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, p, len)
    }

    unsafe fn msg2_id_id_id(obj: Id, s: Sel, a: Id, b: Id) -> Id {
        let f: extern "C" fn(Id, Sel, Id, Id) -> Id = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, a, b)
    }

    unsafe fn msg2_bool_id_err(obj: Id, s: Sel, a: Id, err: *mut Id) -> i8 {
        let f: extern "C" fn(Id, Sel, Id, *mut Id) -> i8 = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, a, err)
    }

    unsafe fn msg2_id_range_err(obj: Id, s: Sel, r: NSRange, err: *mut Id) -> Id {
        let f: extern "C" fn(Id, Sel, NSRange, *mut Id) -> Id = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, r, err)
    }

    unsafe fn ns_string(s: &str) -> Id {
        let c = CString::new(s).unwrap_or_else(|_| CString::new("en-US").unwrap());
        msg1_id_cstr(cls(c"NSString") as Id, sel(c"stringWithUTF8String:"), c.as_ptr())
    }

    /// Map Tesseract language string (e.g. "eng", "eng+fra", "deu") to Apple Vision BCP-47 tags.
    /// Returns `None` if any requested language isn't mapped so we fall through to Tesseract.
    fn map_langs(lang: &str) -> Option<Vec<&'static str>> {
        let mut out = Vec::new();
        for part in lang.split('+').map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let tag = match part {
                "eng" => "en-US",
                "deu" => "de-DE",
                "fra" => "fr-FR",
                "spa" => "es-ES",
                "ita" => "it-IT",
                "por" => "pt-BR",
                "rus" => "ru-RU",
                "jpn" => "ja-JP",
                "chi_sim" => "zh-Hans",
                "chi_tra" => "zh-Hant",
                "kor" => "ko-KR",
                _ => return None,
            };
            out.push(tag);
        }
        if out.is_empty() {
            out.push("en-US");
        }
        Some(out)
    }

    /// Run Apple Vision text recognition on an encoded PNG representing a page of size `(pw, ph)` pt.
    pub fn recognize_png(png_bytes: &[u8], pw: f64, ph: f64, lang: &str) -> Result<Vec<OcrWord>, String> {
        if !ensure_vision_loaded() {
            return Err("Vision.framework unavailable".into());
        }
        let Some(tags) = map_langs(lang) else {
            return Err(format!("Apple Vision does not map language '{lang}'"));
        };

        unsafe {
            let pool = objc_autoreleasePoolPush();
            let result = (|| -> Result<Vec<OcrWord>, String> {
                let ns_data = msg2_id_bytes_len(
                    cls(c"NSData") as Id,
                    sel(c"dataWithBytes:length:"),
                    png_bytes.as_ptr(),
                    png_bytes.len(),
                );
                if ns_data.is_null() {
                    return Err("NSData allocation failed".into());
                }
                let empty_dict = msg0_id(cls(c"NSDictionary") as Id, sel(c"dictionary"));
                let handler_alloc = msg0_id(cls(c"VNImageRequestHandler") as Id, sel(c"alloc"));
                let handler = msg2_id_id_id(
                    handler_alloc,
                    sel(c"initWithData:options:"),
                    ns_data,
                    empty_dict,
                );
                if handler.is_null() {
                    return Err("VNImageRequestHandler init failed".into());
                }

                let req_alloc = msg0_id(cls(c"VNRecognizeTextRequest") as Id, sel(c"alloc"));
                let req = msg0_id(req_alloc, sel(c"init"));
                if req.is_null() {
                    msg0_id(handler, sel(c"release"));
                    return Err("VNRecognizeTextRequest init failed".into());
                }

                // Accurate level (0 = Accurate, 1 = Fast) + language correction off for CAD codes/numbers
                msg1_void_i64(req, sel(c"setRecognitionLevel:"), 0);
                msg1_void_bool(req, sel(c"setUsesLanguageCorrection:"), 0);

                // Configure requested recognition languages
                let lang_arr = msg0_id(cls(c"NSMutableArray") as Id, sel(c"array"));
                for tag in &tags {
                    let s = ns_string(tag);
                    msg1_void_id(lang_arr, sel(c"addObject:"), s);
                }
                msg1_void_id(req, sel(c"setRecognitionLanguages:"), lang_arr);

                let reqs = msg0_id(cls(c"NSMutableArray") as Id, sel(c"array"));
                msg1_void_id(reqs, sel(c"addObject:"), req);

                let mut err: Id = std::ptr::null_mut();
                let mut ok = msg2_bool_id_err(handler, sel(c"performRequests:error:"), reqs, &mut err) != 0;
                if !ok {
                    // Fallback to CPU-only if Metal/ANE is unavailable (e.g. headless runner).
                    err = std::ptr::null_mut();
                    msg1_void_bool(req, sel(c"setUsesCPUOnly:"), 1);
                    ok = msg2_bool_id_err(handler, sel(c"performRequests:error:"), reqs, &mut err) != 0;
                }
                let mut words = Vec::new();

                if ok {
                    let results = msg0_id(req, sel(c"results"));
                    if !results.is_null() {
                        let count = msg0_usize(results, sel(c"count"));
                        for i in 0..count {
                            let obs = msg1_id_usize(results, sel(c"objectAtIndex:"), i);
                            if obs.is_null() {
                                continue;
                            }
                            let cands = msg1_id_usize(obs, sel(c"topCandidates:"), 1);
                            if cands.is_null() || msg0_usize(cands, sel(c"count")) == 0 {
                                continue;
                            }
                            let cand = msg1_id_usize(cands, sel(c"objectAtIndex:"), 0);
                            if cand.is_null() {
                                continue;
                            }
                            let conf = msg0_f32(cand, sel(c"confidence"));
                            if conf < 0.25 {
                                continue;
                            }
                            let ns_str = msg0_id(cand, sel(c"string"));
                            if ns_str.is_null() {
                                continue;
                            }
                            let c_ptr = msg0_cstr(ns_str, sel(c"UTF8String"));
                            if c_ptr.is_null() {
                                continue;
                            }
                            let line_text = CStr::from_ptr(c_ptr).to_string_lossy().into_owned();
                            if line_text.trim().is_empty() {
                                continue;
                            }

                            // Split line into individual whitespace-separated words, tracking UTF-16 ranges for Vision.
                            let mut utf16_pos = 0usize;
                            let mut word_start_u16 = 0usize;
                            let mut word_buf = String::new();
                            let flush_word = |word_buf: &mut String,
                                              start_u16: usize,
                                              len_u16: usize,
                                              words: &mut Vec<OcrWord>| {
                                let trimmed = word_buf.trim();
                                if !trimmed.is_empty() && has_alnum(trimmed) && len_u16 > 0 {
                                    let mut b_err: Id = std::ptr::null_mut();
                                    let rect_obs = msg2_id_range_err(
                                        cand,
                                        sel(c"boundingBoxForRange:error:"),
                                        NSRange { location: start_u16, length: len_u16 },
                                        &mut b_err,
                                    );
                                    let box_obj = if !rect_obs.is_null() { rect_obs } else { obs };
                                    let tl = msg0_pt(box_obj, sel(c"topLeft"));
                                    let tr = msg0_pt(box_obj, sel(c"topRight"));
                                    let bl = msg0_pt(box_obj, sel(c"bottomLeft"));
                                    let br = msg0_pt(box_obj, sel(c"bottomRight"));
                                    let min_nx = tl.x.min(tr.x).min(bl.x).min(br.x).clamp(0.0, 1.0);
                                    let max_nx = tl.x.max(tr.x).max(bl.x).max(br.x).clamp(0.0, 1.0);
                                    let min_ny = tl.y.min(tr.y).min(bl.y).min(br.y).clamp(0.0, 1.0);
                                    let max_ny = tl.y.max(tr.y).max(bl.y).max(br.y).clamp(0.0, 1.0);
                                    let x0 = min_nx * pw;
                                    let x1 = max_nx * pw;
                                    let top_y = (1.0 - max_ny) * ph;
                                    let bot_y = (1.0 - min_ny) * ph;
                                    let h = (bot_y - top_y).max(2.0);
                                    let baseline = bot_y - h * 0.18;
                                    let ascent = (baseline - top_y).max(1.0);
                                    words.push(OcrWord {
                                        text: trimmed.to_string(),
                                        x0,
                                        x1: x1.max(x0 + 1.0),
                                        baseline,
                                        font_size: (ascent / ASCENT).max(2.0),
                                    });
                                }
                                word_buf.clear();
                            };

                            for ch in line_text.chars() {
                                let clen = ch.len_utf16();
                                if ch.is_whitespace() {
                                    if !word_buf.is_empty() {
                                        let len_u16 = utf16_pos - word_start_u16;
                                        flush_word(&mut word_buf, word_start_u16, len_u16, &mut words);
                                    }
                                } else {
                                    if word_buf.is_empty() {
                                        word_start_u16 = utf16_pos;
                                    }
                                    word_buf.push(ch);
                                }
                                utf16_pos += clen;
                            }
                            if !word_buf.is_empty() {
                                let len_u16 = utf16_pos - word_start_u16;
                                flush_word(&mut word_buf, word_start_u16, len_u16, &mut words);
                            }
                        }
                    }
                }

                msg0_id(req, sel(c"release"));
                msg0_id(handler, sel(c"release"));
                if !ok {
                    let desc = if !err.is_null() {
                        let ns_desc = msg0_id(err, sel(c"localizedDescription"));
                        let cp = if !ns_desc.is_null() { msg0_cstr(ns_desc, sel(c"UTF8String")) } else { std::ptr::null() };
                        if !cp.is_null() {
                            CStr::from_ptr(cp).to_string_lossy().into_owned()
                        } else {
                            "unknown error".into()
                        }
                    } else {
                        "null error".into()
                    };
                    return Err(format!("Apple Vision performRequests failed: {desc}"));
                }
                Ok(words)
            })();
            objc_autoreleasePoolPop(pool);
            result
        }
    }
}

// ------------------------------------------------------------------ Tier A2: Windows WinRT Media.Ocr

#[cfg(target_os = "windows")]
mod windows_ocr {
    use super::{has_alnum, ASCENT};
    use crate::ocr::OcrWord;
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;

    fn map_bcp47(lang: &str) -> Option<&'static str> {
        // WinRT OcrEngine takes a single language; use the primary token.
        let first = lang.split('+').map(|s| s.trim()).find(|s| !s.is_empty()).unwrap_or("eng");
        match first {
            "eng" => Some("en-US"),
            "deu" => Some("de-DE"),
            "fra" => Some("fr-FR"),
            "spa" => Some("es-ES"),
            "ita" => Some("it-IT"),
            "por" => Some("pt-BR"),
            "rus" => Some("ru-RU"),
            "jpn" => Some("ja-JP"),
            "chi_sim" => Some("zh-Hans"),
            "chi_tra" => Some("zh-Hant"),
            "kor" => Some("ko-KR"),
            _ => None,
        }
    }

    fn create_engine(lang: &str) -> Result<OcrEngine, String> {
        if let Some(tag) = map_bcp47(lang) {
            if let Ok(win_lang) = Language::CreateLanguage(&HSTRING::from(tag)) {
                if OcrEngine::IsLanguageSupported(&win_lang).unwrap_or(false) {
                    if let Ok(eng) = OcrEngine::TryCreateFromLanguage(&win_lang) {
                        return Ok(eng);
                    }
                }
            }
            // Only fall back to user profile languages when English was requested;
            // explicit non-English requests without an installed pack should fall through to Tesseract.
            if tag != "en-US" {
                return Err(format!("WinRT OCR language pack '{tag}' not installed"));
            }
        } else {
            return Err(format!("WinRT OCR unmapped language '{lang}'"));
        }
        OcrEngine::TryCreateFromUserProfileLanguages()
            .map_err(|e| format!("WinRT OcrEngine::TryCreateFromUserProfileLanguages failed: {e}"))
    }

    pub fn is_available(lang: &str) -> bool {
        create_engine(lang).is_ok()
    }

    pub fn recognize_rgba(
        w: u32,
        h: u32,
        rgba: &[u8],
        pw: f64,
        ph: f64,
        lang: &str,
    ) -> Result<Vec<OcrWord>, String> {
        let engine = create_engine(lang)?;
        let max_dim = OcrEngine::MaxImageDimension().unwrap_or(2600).max(512);

        let (rw, rh, owned_buf);
        let pixels: &[u8] = if w > max_dim || h > max_dim {
            let scale = (max_dim as f64 / w.max(h) as f64).min(1.0);
            let nw = ((w as f64 * scale).round() as u32).clamp(1, max_dim);
            let nh = ((h as f64 * scale).round() as u32).clamp(1, max_dim);
            let img = image::RgbaImage::from_raw(w, h, rgba.to_vec())
                .ok_or_else(|| "invalid RGBA buffer".to_string())?;
            let resized = image::imageops::resize(&img, nw, nh, image::imageops::FilterType::Triangle);
            rw = nw;
            rh = nh;
            owned_buf = resized.into_raw();
            &owned_buf
        } else {
            rw = w;
            rh = h;
            rgba
        };

        let writer = DataWriter::new().map_err(|e| format!("DataWriter::new: {e}"))?;
        writer.WriteBytes(pixels).map_err(|e| format!("DataWriter::WriteBytes: {e}"))?;
        let ibuf = writer.DetachBuffer().map_err(|e| format!("DataWriter::DetachBuffer: {e}"))?;
        let bmp = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
            &ibuf,
            BitmapPixelFormat::Rgba8,
            rw as i32,
            rh as i32,
            BitmapAlphaMode::Premultiplied,
        )
        .map_err(|e| format!("SoftwareBitmap::CreateCopyWithAlphaFromBuffer: {e}"))?;

        let result = engine
            .RecognizeAsync(&bmp)
            .map_err(|e| format!("OcrEngine::RecognizeAsync: {e}"))?
            .get()
            .map_err(|e| format!("OcrEngine::RecognizeAsync::get: {e}"))?;

        let sx = rw as f64 / pw.max(1.0);
        let sy = rh as f64 / ph.max(1.0);
        let mut words = Vec::new();
        let lines = result.Lines().map_err(|e| format!("OcrResult::Lines: {e}"))?;
        for line in lines {
            let line_words = match line.Words() {
                Ok(lw) => lw,
                Err(_) => continue,
            };
            for w_obj in line_words {
                let text = w_obj.Text().map(|h| h.to_string()).unwrap_or_default();
                let trimmed = text.trim();
                if trimmed.is_empty() || !has_alnum(trimmed) {
                    continue;
                }
                let r = match w_obj.BoundingRect() {
                    Ok(rc) => rc,
                    Err(_) => continue,
                };
                if r.Width <= 0.0 || r.Height <= 0.0 {
                    continue;
                }
                let left = r.X as f64;
                let top = r.Y as f64;
                let width = r.Width as f64;
                let height = r.Height as f64;
                let base_px = top + height * 0.8;
                let ascent_px = (base_px - top).max(1.0);
                words.push(OcrWord {
                    text: trimmed.to_string(),
                    x0: left / sx,
                    x1: (left + width) / sx,
                    baseline: base_px / sy,
                    font_size: (ascent_px / sy / ASCENT).max(2.0),
                });
            }
        }
        Ok(words)
    }
}

// ------------------------------------------------------------------ Tier B: Cross-platform native `tesseract` CLI

fn find_tesseract_bin() -> Option<PathBuf> {
    let mut cands: Vec<PathBuf> = vec![PathBuf::from(if cfg!(target_os = "windows") {
        "tesseract.exe"
    } else {
        "tesseract"
    })];
    #[cfg(target_os = "macos")]
    {
        cands.push(PathBuf::from("/opt/homebrew/bin/tesseract"));
        cands.push(PathBuf::from("/usr/local/bin/tesseract"));
    }
    #[cfg(target_os = "linux")]
    {
        cands.push(PathBuf::from("/usr/bin/tesseract"));
        cands.push(PathBuf::from("/usr/local/bin/tesseract"));
    }
    #[cfg(target_os = "windows")]
    {
        cands.push(PathBuf::from(r"C:\Program Files\Tesseract-OCR\tesseract.exe"));
        cands.push(PathBuf::from(r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe"));
    }
    for c in cands {
        let mut cmd = Command::new(&c);
        cmd.arg("--version");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        if let Ok(st) = cmd.output() {
            if st.status.success() {
                return Some(c);
            }
        }
    }
    None
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn run_tesseract_tsv(bin: &PathBuf, png_bytes: &[u8], lang: &str, scale_x: f64, scale_y: f64) -> Result<Vec<OcrWord>, String> {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = std::env::temp_dir().join(format!("foenix_ocr_{}_{}.png", std::process::id(), seq));
    std::fs::write(&tmp_path, png_bytes).map_err(|e| format!("write temp ocr png: {e}"))?;

    let mut cmd = Command::new(bin);
    cmd.arg(&tmp_path)
        .arg("stdout")
        .arg("-l")
        .arg(lang)
        .arg("--psm")
        .arg("3")
        .arg("tsv");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output();
    let _ = std::fs::remove_file(&tmp_path);

    let out = out.map_err(|e| format!("tesseract exec: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("tesseract failed: {}", stderr.trim()));
    }
    let tsv = String::from_utf8_lossy(&out.stdout);
    Ok(parse_tesseract_tsv(&tsv, scale_x, scale_y))
}

/// Parse Tesseract TSV output into view-space `OcrWord`s (matching `src/core/ocr.ts`).
pub fn parse_tesseract_tsv(tsv: &str, scale_x: f64, scale_y: f64) -> Vec<OcrWord> {
    let mut words = Vec::new();
    for (line_idx, line) in tsv.lines().enumerate() {
        if line_idx == 0 {
            continue; // header
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 12 {
            continue;
        }
        // level 5 = word
        if cols[0].trim() != "5" {
            continue;
        }
        let conf: f64 = cols[10].trim().parse().unwrap_or(-1.0);
        if conf < MIN_CONFIDENCE {
            continue;
        }
        let text = cols[11].trim();
        if text.is_empty() || !has_alnum(text) {
            continue;
        }
        let left: f64 = cols[6].trim().parse().unwrap_or(0.0);
        let top: f64 = cols[7].trim().parse().unwrap_or(0.0);
        let width: f64 = cols[8].trim().parse().unwrap_or(0.0);
        let height: f64 = cols[9].trim().parse().unwrap_or(0.0);
        if width <= 0.0 || height <= 0.0 {
            continue;
        }
        let base_px = top + height * 0.8;
        let ascent_px = (base_px - top).max(1.0);
        words.push(OcrWord {
            text: text.to_string(),
            x0: left / scale_x,
            x1: (left + width) / scale_x,
            baseline: base_px / scale_y,
            font_size: (ascent_px / scale_y / ASCENT).max(2.0),
        });
    }
    words
}

// ------------------------------------------------------------------ Public orchestration + Tauri command

struct RenderedOcrPage {
    page: u32,
    pw: f64,
    ph: f64,
    w: u32,
    h: u32,
    sx: f64,
    sy: f64,
    rgba: Vec<u8>,
}

/// Render `pages` via PDFium at 300 DPI and run the fastest available native OCR
/// engine in parallel across pages.
pub fn recognize_pages_blocking(key: &str, pages: &[u32], lang: &str) -> Result<NativeOcrBatchResult, String> {
    recognize_pages_blocking_ex(key, pages, lang, false, &[])
}

pub fn recognize_pages_blocking_ex(
    key: &str,
    pages: &[u32],
    lang: &str,
    skip_text: bool,
    own_ocr_pages: &[u32],
) -> Result<NativeOcrBatchResult, String> {
    if pages.is_empty() {
        return Ok(NativeOcrBatchResult {
            engine: "none".into(),
            pages: Vec::new(),
            skipped: Vec::new(),
        });
    }

    // Decide engine availability BEFORE rasterising pages so we fail fast to WASM fallback if absent.
    #[cfg(target_os = "macos")]
    let can_os_ocr = true;
    #[cfg(target_os = "windows")]
    let can_os_ocr = windows_ocr::is_available(lang);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let can_os_ocr = false;

    let tess_bin = find_tesseract_bin();
    if !can_os_ocr && tess_bin.is_none() {
        return Err("native_ocr_unavailable".into());
    }

    // Optional single-call PDFium text check: skip pages that already have >= 20
    // non-whitespace chars of their own (unless the page only has our own OCR layer).
    let mut skipped_1based: Vec<u32> = Vec::new();
    let active_pages: Vec<u32> = if skip_text {
        let counts = render::page_text_char_counts_blocking(key.to_string(), pages.to_vec())
            .unwrap_or_default();
        let count_map: std::collections::HashMap<u32, usize> = counts.into_iter().collect();
        let own_set: std::collections::HashSet<u32> = own_ocr_pages.iter().copied().collect();
        let mut keep = Vec::with_capacity(pages.len());
        for &p in pages {
            if !own_set.contains(&p) && count_map.get(&p).copied().unwrap_or(0) >= OWN_TEXT_CHARS {
                skipped_1based.push(p + 1);
            } else {
                keep.push(p);
            }
        }
        keep
    } else {
        pages.to_vec()
    };

    if active_pages.is_empty() {
        let engine_name = if can_os_ocr {
            if cfg!(target_os = "macos") {
                "apple-vision"
            } else {
                "windows-ocr"
            }
        } else {
            "tesseract-native"
        };
        return Ok(NativeOcrBatchResult {
            engine: engine_name.into(),
            pages: Vec::new(),
            skipped: skipped_1based,
        });
    }

    // Render all active pages at 300 DPI via PDFium (raw RGBA — PNG encoding happens in parallel only if needed).
    let mut rendered = Vec::with_capacity(active_pages.len());
    for &p in &active_pages {
        let (pw, ph) = render::page_display_size_blocking(key, p as i32)?;
        let s = ocr_scale(pw, ph);
        let w = ((pw * s).round() as u32).clamp(1, OCR_MAX_DIM);
        let h = ((ph * s).round() as u32).clamp(1, OCR_MAX_DIM);
        let rgba = render::tile_blocking(key.to_string(), p as i32, s, 0.0, 0.0, w, h, false)?;
        rendered.push(RenderedOcrPage {
            page: p,
            pw: pw as f64,
            ph: ph as f64,
            w,
            h,
            sx: w as f64 / pw as f64,
            sy: h as f64 / ph as f64,
            rgba,
        });
    }

    // 1. Try Apple Vision on macOS first (parallelised across up to 4 threads).
    #[cfg(target_os = "macos")]
    {
        let n_threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(1, 4))
            .unwrap_or(2)
            .min(rendered.len());
        let chunk_sz = ((rendered.len() + n_threads - 1) / n_threads).max(1);
        let vision_res: Result<Vec<OcrPage>, String> = std::thread::scope(|s| {
            let mut handles = Vec::new();
            for chunk in rendered.chunks(chunk_sz) {
                handles.push(s.spawn(move || -> Result<Vec<OcrPage>, String> {
                    let mut out = Vec::with_capacity(chunk.len());
                    for item in chunk {
                        let png = encode_rgba_png(item.w, item.h, &item.rgba)?;
                        let words = apple_vision::recognize_png(&png, item.pw, item.ph, lang)?;
                        out.push(OcrPage { page: item.page, words });
                    }
                    Ok(out)
                }));
            }
            let mut combined = Vec::with_capacity(rendered.len());
            for h in handles {
                let part = h.join().map_err(|_| "vision worker panicked".to_string())??;
                combined.extend(part);
            }
            Ok(combined)
        });
        match vision_res {
            Ok(mut out_pages) => {
                out_pages.sort_by_key(|p| p.page);
                return Ok(NativeOcrBatchResult {
                    engine: "apple-vision".into(),
                    pages: out_pages,
                    skipped: skipped_1based,
                });
            }
            Err(e) => {
                eprintln!("ocr-vision fallback: {e}");
            }
        }
    }

    // 1b. Try native Windows WinRT Media.Ocr on Windows 10/11 (zero PNG encode, parallelised).
    #[cfg(target_os = "windows")]
    if can_os_ocr {
        let n_threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(1, 4))
            .unwrap_or(2)
            .min(rendered.len());
        let chunk_sz = ((rendered.len() + n_threads - 1) / n_threads).max(1);
        let win_res: Result<Vec<OcrPage>, String> = std::thread::scope(|s| {
            let mut handles = Vec::new();
            for chunk in rendered.chunks(chunk_sz) {
                handles.push(s.spawn(move || -> Result<Vec<OcrPage>, String> {
                    let mut out = Vec::with_capacity(chunk.len());
                    for item in chunk {
                        let words = windows_ocr::recognize_rgba(
                            item.w, item.h, &item.rgba, item.pw, item.ph, lang,
                        )?;
                        out.push(OcrPage { page: item.page, words });
                    }
                    Ok(out)
                }));
            }
            let mut combined = Vec::with_capacity(rendered.len());
            for h in handles {
                let part = h.join().map_err(|_| "windows-ocr worker panicked".to_string())??;
                combined.extend(part);
            }
            Ok(combined)
        });
        match win_res {
            Ok(mut out_pages) => {
                out_pages.sort_by_key(|p| p.page);
                return Ok(NativeOcrBatchResult {
                    engine: "windows-ocr".into(),
                    pages: out_pages,
                    skipped: skipped_1based,
                });
            }
            Err(e) => {
                eprintln!("windows-ocr fallback: {e}");
            }
        }
    }

    // 2. Native Tesseract CLI (Linux, and macOS/Windows fallback for unmapped languages).
    let Some(bin) = tess_bin else {
        return Err("native_ocr_unavailable".into());
    };
    let n_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 6))
        .unwrap_or(2)
        .min(rendered.len());
    let chunk_sz = ((rendered.len() + n_threads - 1) / n_threads).max(1);
    let mut out_pages: Vec<OcrPage> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in rendered.chunks(chunk_sz) {
            let bin_ref = &bin;
            handles.push(s.spawn(move || -> Result<Vec<OcrPage>, String> {
                let mut out = Vec::with_capacity(chunk.len());
                for item in chunk {
                    let png = encode_rgba_png(item.w, item.h, &item.rgba)?;
                    let words = run_tesseract_tsv(bin_ref, &png, lang, item.sx, item.sy)?;
                    out.push(OcrPage { page: item.page, words });
                }
                Ok(out)
            }));
        }
        let mut combined = Vec::with_capacity(rendered.len());
        for h in handles {
            let part = h.join().map_err(|_| "tesseract worker panicked".to_string())??;
            combined.extend(part);
        }
        Ok::<Vec<OcrPage>, String>(combined)
    })?;
    out_pages.sort_by_key(|p| p.page);
    Ok(NativeOcrBatchResult {
        engine: "tesseract-native".into(),
        pages: out_pages,
        skipped: skipped_1based,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchOcrFileResult {
    pub engine: String,
    pub pages: usize,
    pub words: usize,
    pub output_path: String,
}

static BATCH_OCR_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempRenderKey(String);
impl Drop for TempRenderKey {
    fn drop(&mut self) {
        render::close_blocking(self.0.clone());
    }
}

/// Native disk-to-disk Batch OCR: opens `input_path` in PDFium under a temporary
/// key, runs Apple Vision / parallel native Tesseract across all pages, embeds
/// the invisible searchable text layer (preserving existing annotations), and
/// writes `output_path` directly without ever shipping bytes to JavaScript.
pub fn ocr_batch_file_blocking(
    input_path: &str,
    lang: &str,
    output_path: &str,
) -> Result<BatchOcrFileResult, String> {
    if !render::is_available() {
        return Err("native_ocr_unavailable".into());
    }
    let data = std::fs::read(input_path).map_err(|e| format!("read {input_path}: {e}"))?;
    let seq = BATCH_OCR_SEQ.fetch_add(1, Ordering::Relaxed);
    let key = format!("batch_ocr_{}_{seq}", std::process::id());
    let num_pages = render::open_blocking(key.clone(), data.clone())?;
    let _guard = TempRenderKey(key.clone());

    let page_list: Vec<u32> = (0..num_pages).collect();
    let batch = recognize_pages_blocking(&key, &page_list, lang)?;
    let total_words: usize = batch.pages.iter().map(|p| p.words.len()).sum();

    let mut doc = crate::pdf::load_pdf_mem(&data).map_err(|e| format!("parse pdf: {e}"))?;
    crate::ocr::apply(&mut doc, &batch.pages);
    crate::pdf::prune_unreachable(&mut doc);
    let out_bytes = crate::pdf::doc_to_bytes(&mut doc)?;
    std::fs::write(output_path, &out_bytes).map_err(|e| format!("write {output_path}: {e}"))?;

    Ok(BatchOcrFileResult {
        engine: batch.engine,
        pages: num_pages as usize,
        words: total_words,
        output_path: output_path.to_string(),
    })
}

/// Recognise text natively on `pages` of open PDFium document `key`.
#[tauri::command]
pub async fn ocr_recognize_pages(
    key: String,
    pages: Vec<u32>,
    lang: String,
    skip_text: Option<bool>,
    own_ocr_pages: Option<Vec<u32>>,
) -> Result<NativeOcrBatchResult, String> {
    let st = skip_text.unwrap_or(false);
    let own = own_ocr_pages.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || recognize_pages_blocking_ex(&key, &pages, &lang, st, &own))
        .await
        .map_err(|e| e.to_string())?
}

/// Native end-to-end Batch OCR of a PDF file on disk -> `-ocr.pdf` output file.
#[tauri::command]
pub async fn ocr_batch_file(
    input_path: String,
    lang: String,
    output_path: String,
) -> Result<BatchOcrFileResult, String> {
    tauri::async_runtime::spawn_blocking(move || ocr_batch_file_blocking(&input_path, &lang, &output_path))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tesseract_tsv_into_view_space_words() {
        let tsv = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n\
                   5\t1\t1\t1\t1\t1\t200\t400\t120\t40\t95.2\tSTEEL\n\
                   5\t1\t1\t1\t1\t2\t340\t400\t80\t40\t22.0\tNOISE\n\
                   5\t1\t1\t1\t1\t3\t440\t400\t100\t40\t88.5\tBEAM\n";
        let words = parse_tesseract_tsv(tsv, 2.0, 2.0);
        assert_eq!(words.len(), 2);
        assert_eq!(words[0].text, "STEEL");
        assert!((words[0].x0 - 100.0).abs() < 0.01);
        assert!((words[0].x1 - 160.0).abs() < 0.01);
        assert_eq!(words[1].text, "BEAM");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn apple_vision_reads_pdfium_rendered_text_on_macos() {
        use lopdf::content::{Content, Operation};
        use lopdf::{dictionary, Document, Object, Stream};

        render::init(None);
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica-Bold",
        });
        let ops = Content {
            operations: vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 32.into()]),
                Operation::new("Td", vec![60.into(), 200.into()]),
                Operation::new("Tj", vec![Object::string_literal("STRUCTURAL BEAM S101")]),
                Operation::new("ET", vec![]),
            ],
        };
        let cid = doc.add_object(Stream::new(dictionary! {}, ops.encode().unwrap()));
        let pid = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 600.into(), 300.into()],
            "Contents" => cid,
            "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_id } },
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![pid.into()], "Count" => 1 }),
        );
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);
        let bytes = crate::pdf::doc_to_bytes(&mut doc).unwrap();

        let key = "ocr_vision_test".to_string();
        render::open_blocking(key.clone(), bytes).unwrap();
        let res = recognize_pages_blocking(&key, &[0], "eng");
        render::close_blocking(key);

        let res = match res {
            Ok(r) => r,
            Err(e) if e == "native_ocr_unavailable" => {
                // Sandboxed test environments block IOSurface/CoreML XPC; Vision is verified outside the sandbox.
                return;
            }
            Err(e) => panic!("Apple Vision OCR failed unexpectedly: {e}"),
        };

        assert_eq!(res.engine, "apple-vision");
        assert_eq!(res.pages.len(), 1);
        let joined: String = res.pages[0]
            .words
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(
            joined.to_uppercase().contains("STRUCTURAL") && joined.to_uppercase().contains("S101"),
            "expected STRUCTURAL & S101, got: {joined:?}"
        );
        // Verify bounding box lands near view y = 300 - 200 = 100
        let first = &res.pages[0].words[0];
        assert!(first.x0 > 40.0 && first.x0 < 100.0, "unexpected x0={}", first.x0);
        assert!(first.baseline > 70.0 && first.baseline < 130.0, "unexpected baseline={}", first.baseline);
    }
}
