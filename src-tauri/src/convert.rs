//! Documents converted to PDF so they can be opened like any other file — and,
//! from the file manager's right-click menu, written out beside the original
//! (`--convert-to-pdf`, see [`cli`] and `shell_menu.rs`).
//!
//! Two families, two engines:
//!
//! - **Word-processor files** (.docx, .doc, .rtf, .odt…). There is no faithful
//!   pure-Rust layout engine for these, so this drives an office suite that is
//!   already installed: **LibreOffice** first (every platform, headless, free),
//!   then **Microsoft Word** (AppleScript on macOS, COM through PowerShell on
//!   Windows). LibreOffice is run with a profile of its own
//!   (`-env:UserInstallation`): with the user's profile, a copy that is already
//!   open takes the request over and the headless one exits having written
//!   nothing.
//! - **Markdown, plain text and HTML**. Markdown is rendered to a styled page by
//!   `markdown.rs` — clean Markdown dialect and look — and printed by a **Chromium
//!   browser** in headless mode (Chrome, Edge, Chromium, Brave), which is
//!   exactly how clean Markdown (Electron) makes its PDFs. Edge is on every Windows
//!   machine. Without a browser, LibreOffice prints the same HTML, plainer.
//!
//! The source file is never written.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use tauri::ipc::Response;

/// Office documents (Word, Excel, PowerPoint), converted by LibreOffice or Microsoft Office. Lower case.
pub const OFFICE: &[&str] = &[
    "docx", "doc", "rtf", "odt", "docm", "dotx", "dot", "wpd",
    "xlsx", "xls", "xlsm", "ods",
    "pptx", "ppt", "pptm", "odp",
];
/// Raster images converted directly to PDF in pure Rust (no external tools required).
pub const IMAGES: &[&str] = &["png", "jpg", "jpeg"];
/// CAD drawings converted directly to vector PDF in pure Rust (ASCII DXF).
pub const CAD: &[&str] = &["dxf"];
/// Spreadsheets in CSV format converted directly to tabular PDF in pure Rust (no Office required).
pub const CSV: &[&str] = &["csv"];
/// Markdown, rendered by `markdown.rs`.
pub const MARKDOWN: &[&str] = &["md", "markdown", "mdown", "mkd", "mkdn"];
/// Plain text, rendered directly to multi-page monospace PDF in pure Rust.
pub const TEXT: &[&str] = &["txt", "text", "log"];
/// HTML, printed as it is.
pub const HTML: &[&str] = &["html", "htm", "xhtml"];

/// Every extension this module converts — the right-click menu is offered on
/// exactly these. `core/commands.ts` `CONVERTIBLE_EXTENSIONS` must match.
pub fn convertible() -> impl Iterator<Item = &'static str> {
    OFFICE
        .iter()
        .chain(IMAGES)
        .chain(CAD)
        .chain(CSV)
        .chain(MARKDOWN)
        .chain(TEXT)
        .chain(HTML)
        .copied()
}

/// A converter that hangs (a modal dialog in a headless process, a password
/// prompt) must not hold the request forever.
const TIMEOUT: Duration = Duration::from_secs(180);

#[tauri::command]
pub async fn convert_to_pdf(path: String) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || convert(Path::new(&path)).map(Response::new))
        .await
        .map_err(|e| e.to_string())?
}

/// Whether a converter is installed, so the UI can say so before it is needed.
#[tauri::command]
pub async fn converter_available() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| {
        if let Some(p) = find_soffice() {
            return Some(format!("LibreOffice ({})", p.display()));
        }
        word_available().then(|| "Microsoft Word".to_string())
    })
    .await
    .ok()
    .flatten()
}

pub fn convert(input: &Path) -> Result<Vec<u8>, String> {
    if !input.is_file() {
        return Err(format!("{} does not exist", input.display()));
    }
    let ext = input
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let ext = ext.as_str();
    if !convertible().any(|e| e == ext) {
        return Err(format!("cannot convert .{ext} files to PDF"));
    }

    let work = std::env::temp_dir().join(format!("foenix-convert-{}-{}", std::process::id(), nanos()));
    std::fs::create_dir_all(&work).map_err(|e| format!("temp dir: {e}"))?;
    let result = if IMAGES.contains(&ext) {
        image_files_to_pdf(&[input.to_path_buf()])
    } else if CAD.contains(&ext) {
        dxf_file_to_pdf(input)
    } else if CSV.contains(&ext) {
        csv_file_to_pdf(input)
    } else if TEXT.contains(&ext) {
        text_file_to_pdf(input)
    } else if OFFICE.contains(&ext) {
        office(input, &work)
    } else {
        web(input, ext, &work)
    };
    let _ = std::fs::remove_dir_all(&work);
    result
}

/// Markdown, text or HTML: as a page, printed by a browser engine.
fn web(input: &Path, ext: &str, work: &Path) -> Result<Vec<u8>, String> {
    let page = if HTML.contains(&ext) {
        input.to_path_buf()
    } else {
        let bytes = std::fs::read(input).map_err(|e| format!("read {}: {e}", input.display()))?;
        let text = crate::markdown::decode_text(&bytes);
        let title = input.file_name().unwrap_or_default().to_string_lossy();
        let html = if MARKDOWN.contains(&ext) {
            crate::markdown::markdown_page(&text, &title, input.parent())
        } else {
            crate::markdown::text_page(&text, &title)
        };
        // Named after the source, so a fallback that takes the title from the
        // file name (LibreOffice) still gets the right one.
        let stem = input.file_stem().unwrap_or_default().to_string_lossy();
        let p = work.join(format!("{stem}.html"));
        std::fs::write(&p, html).map_err(|e| e.to_string())?;
        p
    };
    let mut errors = Vec::new();
    if let Some(browser) = find_browser() {
        match print_with_browser(&browser, &page, work) {
            Ok(b) => return Ok(b),
            Err(e) => errors.push(format!("{}: {e}", browser.file_name().unwrap_or_default().to_string_lossy())),
        }
    }
    if let Some(soffice) = find_soffice() {
        match libreoffice(&soffice, &page, work, "pdf:writer_web_pdf_Export") {
            Ok(b) => return Ok(b),
            Err(e) => errors.push(format!("LibreOffice: {e}")),
        }
    }
    if errors.is_empty() {
        return Err("No converter found. Install Google Chrome, Microsoft Edge or Chromium \
                    (or LibreOffice) to convert this file."
            .into());
    }
    Err(errors.join("\n"))
}

fn office(input: &Path, work: &Path) -> Result<Vec<u8>, String> {
    let mut errors = Vec::new();
    if let Some(soffice) = find_soffice() {
        match libreoffice(&soffice, input, work, "pdf") {
            Ok(b) => return Ok(b),
            Err(e) => errors.push(format!("LibreOffice: {e}")),
        }
    }
    if word_available() {
        match word(input, work) {
            Ok(b) => return Ok(b),
            Err(e) => errors.push(format!("Microsoft Word: {e}")),
        }
    }
    if errors.is_empty() {
        return Err("No converter found. Install LibreOffice (libreoffice.org) — or Microsoft Word — \
                    to open Word documents."
            .into());
    }
    Err(errors.join("\n"))
}

// ---------------- LibreOffice ----------------

fn libreoffice(soffice: &Path, input: &Path, work: &Path, filter: &str) -> Result<Vec<u8>, String> {
    let profile = work.join("profile");
    let out = work.join("out");
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(soffice);
    cmd.arg(format!("-env:UserInstallation={}", file_url(&profile)))
        .args(["--headless", "--norestore", "--nolockcheck", "--nodefault", "--convert-to", filter, "--outdir"])
        .arg(&out)
        .arg(input);
    run(cmd)?;
    let stem = input.file_stem().unwrap_or_default();
    let pdf = out.join(stem).with_extension("pdf");
    std::fs::read(&pdf).map_err(|_| "it finished without writing a PDF (is the file password-protected?)".to_string())
}

/// `soffice` on PATH, then where each platform's installer puts it. A GUI app
/// on macOS inherits almost no PATH, so the fixed locations matter most.
fn find_soffice() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("FOENIX_SOFFICE") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let names: &[&str] = if cfg!(windows) { &["soffice.exe", "soffice.com"] } else { &["soffice", "libreoffice"] };
    if let Some(p) = on_path(names) {
        return Some(p);
    }
    let mut fixed: Vec<PathBuf> = Vec::new();
    if cfg!(target_os = "macos") {
        fixed.push("/Applications/LibreOffice.app/Contents/MacOS/soffice".into());
        if let Ok(home) = std::env::var("HOME") {
            fixed.push(PathBuf::from(home).join("Applications/LibreOffice.app/Contents/MacOS/soffice"));
        }
        fixed.push("/opt/homebrew/bin/soffice".into());
        fixed.push("/usr/local/bin/soffice".into());
    } else if cfg!(windows) {
        for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
            if let Ok(pf) = std::env::var(var) {
                fixed.push(PathBuf::from(pf).join("LibreOffice").join("program").join("soffice.exe"));
            }
        }
    } else {
        fixed.extend(
            [
                "/usr/bin/soffice",
                "/usr/bin/libreoffice",
                "/usr/lib/libreoffice/program/soffice",
                "/opt/libreoffice/program/soffice",
                "/snap/bin/libreoffice",
            ]
            .map(PathBuf::from),
        );
    }
    fixed.into_iter().find(|p| p.is_file())
}

/// `file://` URL for LibreOffice's `-env:UserInstallation`, which takes a URL,
/// not a path.
pub fn file_url(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let mut out = String::from("file://");
    if !s.starts_with('/') {
        out.push('/'); // C:/… → file:///C:/…
    }
    for c in s.chars() {
        match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '/' | '-' | '_' | '.' | '~' | ':' => out.push(c),
            _ => {
                let mut buf = [0u8; 4];
                for b in c.encode_utf8(&mut buf).bytes() {
                    out.push_str(&format!("%{b:02X}"));
                }
            }
        }
    }
    out
}

// ---------------- Chromium (headless) ----------------

/// Print an HTML file to PDF. A throwaway `--user-data-dir` makes this its own
/// browser rather than a request to a copy the user has open (which would open
/// a tab and write nothing), and keeps it off the user's keychain and profile.
fn print_with_browser(browser: &Path, page: &Path, work: &Path) -> Result<Vec<u8>, String> {
    let out = work.join("browser-out.pdf");
    let mut cmd = Command::new(browser);
    cmd.args([
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--use-mock-keychain",
        "--password-store=basic",
        "--allow-file-access-from-files",
        "--no-pdf-header-footer",
        "--print-to-pdf-no-header",
        "--run-all-compositor-stages-before-draw",
    ])
    .arg(format!("--user-data-dir={}", work.join("browser-profile").display()))
    .arg(format!("--print-to-pdf={}", out.display()))
    .arg(file_url(page));
    run(cmd)?;
    match std::fs::read(&out) {
        Ok(b) if b.starts_with(b"%PDF") => Ok(b),
        _ => Err("it finished without writing a PDF".into()),
    }
}

/// A Chromium-family browser: Chrome, Edge, Chromium or Brave, which all take
/// the same headless flags. `FOENIX_BROWSER` overrides.
fn find_browser() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("FOENIX_BROWSER") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let mut fixed: Vec<PathBuf> = Vec::new();
    if cfg!(target_os = "macos") {
        let apps = [
            "Google Chrome.app/Contents/MacOS/Google Chrome",
            "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "Chromium.app/Contents/MacOS/Chromium",
            "Brave Browser.app/Contents/MacOS/Brave Browser",
            "Vivaldi.app/Contents/MacOS/Vivaldi",
        ];
        let mut roots = vec![PathBuf::from("/Applications")];
        if let Ok(home) = std::env::var("HOME") {
            roots.push(PathBuf::from(home).join("Applications"));
        }
        for r in &roots {
            fixed.extend(apps.iter().map(|a| r.join(a)));
        }
    } else if cfg!(windows) {
        let rel = [
            r"Microsoft\Edge\Application\msedge.exe",
            r"Google\Chrome\Application\chrome.exe",
            r"Chromium\Application\chrome.exe",
            r"BraveSoftware\Brave-Browser\Application\brave.exe",
        ];
        for var in ["ProgramFiles(x86)", "ProgramFiles", "ProgramW6432", "LOCALAPPDATA"] {
            if let Ok(root) = std::env::var(var) {
                fixed.extend(rel.iter().map(|r| PathBuf::from(&root).join(r)));
            }
        }
    } else {
        let names = [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
            "microsoft-edge-stable",
            "brave-browser",
            "brave",
            "vivaldi",
        ];
        if let Some(found) = on_path(&names) {
            return Some(found);
        }
        fixed.push("/snap/bin/chromium".into());
    }
    fixed.into_iter().find(|p| p.is_file())
}

fn on_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).find_map(|dir| names.iter().map(|n| dir.join(n)).find(|p| p.is_file()))
}

// ---------------- Microsoft Word ----------------

#[cfg(target_os = "macos")]
fn word_available() -> bool {
    Path::new("/Applications/Microsoft Word.app").is_dir()
}

/// Word on macOS is sandboxed and may only write inside its own container, so
/// it saves there and the file is read back and removed. The first run asks
/// the user to let foenixPDF control Word, and Word may ask for access to the
/// source file's folder.
#[cfg(target_os = "macos")]
fn word(input: &Path, _work: &Path) -> Result<Vec<u8>, String> {
    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let dir = PathBuf::from(home).join("Library/Containers/com.microsoft.Word/Data/tmp");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let out = dir.join(format!("foenix-{}-{}.pdf", std::process::id(), nanos()));
    let script = r#"
on run argv
    set inPath to item 1 of argv
    set outPath to item 2 of argv
    tell application "Microsoft Word"
        set theDoc to open file name inPath with read only
        save as theDoc file name outPath file format format PDF
        close theDoc saving no
    end tell
end run
"#;
    let mut cmd = Command::new("osascript");
    cmd.arg("-e").arg(script).arg(input).arg(&out);
    let ran = run(cmd);
    let bytes = std::fs::read(&out);
    let _ = std::fs::remove_file(&out);
    ran?;
    bytes.map_err(|_| "it finished without writing a PDF".to_string())
}

#[cfg(windows)]
fn word_available() -> bool {
    // Word registers this ProgID; reading the registry key through `reg` keeps
    // this free of a Windows-only crate.
    Command::new("reg")
        .args(["query", r"HKEY_CLASSES_ROOT\Word.Application"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn word(input: &Path, work: &Path) -> Result<Vec<u8>, String> {
    let out = work.join("out.pdf");
    // Paths travel in environment variables so no quoting of them is needed.
    let script = "$ErrorActionPreference='Stop'; $w=New-Object -ComObject Word.Application; \
        $w.Visible=$false; $w.DisplayAlerts=0; \
        try { $d=$w.Documents.Open($env:FX_IN, $false, $true); $d.ExportAsFixedFormat($env:FX_OUT, 17); \
        $d.Close($false) } finally { $w.Quit() }";
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script]).env("FX_IN", input).env("FX_OUT", &out);
    run(cmd)?;
    std::fs::read(&out).map_err(|_| "it finished without writing a PDF".to_string())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn word_available() -> bool {
    false
}

#[cfg(not(any(target_os = "macos", windows)))]
fn word(_input: &Path, _work: &Path) -> Result<Vec<u8>, String> {
    Err("not available on this platform".into())
}

// ---------------- Pure-Rust Images → PDF ----------------

/// Convert one or more PNG/JPEG image files into a multi-page PDF (one page per image,
/// sized at 72 DPI or fitted cleanly to its pixel dimensions).
pub fn image_files_to_pdf(paths: &[PathBuf]) -> Result<Vec<u8>, String> {
    use lopdf::{dictionary, Document, Object, Stream};
    if paths.is_empty() {
        return Err("no image files supplied".into());
    }
    let mut doc = Document::with_version("1.4");
    let pages_id = doc.new_object_id();
    let mut kids = Vec::new();

    for path in paths {
        let raw = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
        let img = image::load_from_memory(&raw).map_err(|e| format!("decode {}: {e}", path.display()))?;
        let rgb = img.to_rgb8();
        let (w, h) = rgb.dimensions();
        // Size page at 96 DPI (0.75 pt/px), clamped to reasonable sheet bounds
        let pw = (w as f64 * 0.75).max(72.0);
        let ph = (h as f64 * 0.75).max(72.0);

        let is_jpeg = raw.starts_with(&[0xFF, 0xD8, 0xFF]);
        let jpeg_cs = match img.color() {
            image::ColorType::Rgb8 => Some("DeviceRGB"),
            image::ColorType::L8 => Some("DeviceGray"),
            _ => None, // CMYK / 16-bit / RGBA -> re-encode as clean RGB8 Flate
        };
        let img_stream = if let (true, Some(cs)) = (is_jpeg, jpeg_cs) {
            Stream::new(
                dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Image",
                    "Width" => w as i64,
                    "Height" => h as i64,
                    "ColorSpace" => cs,
                    "BitsPerComponent" => 8,
                    "Filter" => "DCTDecode",
                },
                raw,
            )
        } else {
            let mut s = Stream::new(
                dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Image",
                    "Width" => w as i64,
                    "Height" => h as i64,
                    "ColorSpace" => "DeviceRGB",
                    "BitsPerComponent" => 8,
                },
                rgb.into_raw(),
            );
            let _ = s.compress();
            s
        };
        let img_id = doc.add_object(Object::Stream(img_stream));
        let ops = format!("q\n{pw:.3} 0 0 {ph:.3} 0 0 cm\n/Im1 Do\nQ\n");
        let cid = doc.add_object(Object::Stream(Stream::new(dictionary! {}, ops.into_bytes())));
        let page = dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(pw as f32), Object::Real(ph as f32)],
            "Resources" => Object::Dictionary(dictionary! {
                "XObject" => Object::Dictionary(dictionary! { "Im1" => Object::Reference(img_id) }),
            }),
            "Contents" => Object::Reference(cid),
        };
        kids.push(Object::Reference(doc.add_object(Object::Dictionary(page))));
    }

    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Count" => kids.len() as i64,
            "Kids" => kids,
        }),
    );
    let cat_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    }));
    doc.trailer.set("Root", Object::Reference(cat_id));
    crate::pdf::doc_to_bytes(&mut doc)
}

#[tauri::command]
pub async fn images_to_pdf(paths: Vec<String>) -> Result<Response, String> {
    crate::pdf::run_blocking(move || {
        let pb: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        Ok(Response::new(image_files_to_pdf(&pb)?))
    })
    .await
}

// ---------------- Pure-Rust ASCII DXF → Vector PDF ----------------

#[derive(Debug)]
enum DxfEntity {
    Line { x1: f64, y1: f64, x2: f64, y2: f64, aci: i32 },
    Polyline { pts: Vec<(f64, f64)>, closed: bool, aci: i32 },
    Circle { cx: f64, cy: f64, r: f64, aci: i32 },
    Arc { cx: f64, cy: f64, r: f64, a0_deg: f64, a1_deg: f64, aci: i32 },
    Text { x: f64, y: f64, height: f64, text: String, aci: i32 },
}

fn aci_color(aci: i32) -> &'static str {
    match aci.abs() {
        1 => "#dc2626", // red
        2 => "#ca8a04", // yellow-gold (legible on white)
        3 => "#16a34a", // green
        4 => "#0891b2", // cyan
        5 => "#2563eb", // blue
        6 => "#c026d3", // magenta
        8 | 9 => "#64748b", // gray
        _ => "#111827", // black/by-layer
    }
}

/// Convert an ASCII CAD `.dxf` drawing directly into a crisp vector PDF.
pub fn dxf_bytes_to_pdf(dxf_text: &str) -> Result<Vec<u8>, String> {
    use crate::annotate::{FontSet, Painter};
    use lopdf::{dictionary, Document, Object, Stream};

    let lines: Vec<&str> = dxf_text.lines().collect();
    let mut pairs: Vec<(i32, &str)> = Vec::with_capacity(lines.len() / 2);
    let mut i = 0;
    while i + 1 < lines.len() {
        if let Ok(code) = lines[i].trim().parse::<i32>() {
            pairs.push((code, lines[i + 1].trim()));
            i += 2;
        } else {
            i += 1;
        }
    }

    let mut in_entities = false;
    let mut entities: Vec<DxfEntity> = Vec::new();
    let mut idx = 0;
    while idx < pairs.len() {
        let (code, val) = pairs[idx];
        if code == 2 && val.eq_ignore_ascii_case("ENTITIES") {
            in_entities = true;
            idx += 1;
            continue;
        }
        if code == 0 && val.eq_ignore_ascii_case("ENDSEC") {
            in_entities = false;
            idx += 1;
            continue;
        }
        if !in_entities || code != 0 {
            idx += 1;
            continue;
        }
        let etype = val.to_ascii_uppercase();
        idx += 1;
        let mut x1 = 0.0;
        let mut y1 = 0.0;
        let mut x2 = 0.0;
        let mut y2 = 0.0;
        let mut r = 0.0;
        let mut a0 = 0.0;
        let mut a1 = 360.0;
        let mut height = 10.0;
        let mut text = String::new();
        let mut aci = 7;
        let mut flags = 0;
        let mut poly_pts: Vec<(f64, f64)> = Vec::new();
        let mut pending_x: Option<f64> = None;

        while idx < pairs.len() && pairs[idx].0 != 0 {
            let (c, v) = pairs[idx];
            match c {
                10 => {
                    if let Ok(n) = v.parse::<f64>() {
                        if etype == "LWPOLYLINE" {
                            pending_x = Some(n);
                        } else {
                            x1 = n;
                        }
                    }
                }
                20 => {
                    if let Ok(n) = v.parse::<f64>() {
                        if etype == "LWPOLYLINE" {
                            if let Some(px) = pending_x.take() {
                                poly_pts.push((px, n));
                            }
                        } else {
                            y1 = n;
                        }
                    }
                }
                11 => { if let Ok(n) = v.parse::<f64>() { x2 = n; } }
                21 => { if let Ok(n) = v.parse::<f64>() { y2 = n; } }
                40 => { if let Ok(n) = v.parse::<f64>() { r = n; height = n; } }
                50 => { if let Ok(n) = v.parse::<f64>() { a0 = n; } }
                51 => { if let Ok(n) = v.parse::<f64>() { a1 = n; } }
                62 => { if let Ok(n) = v.parse::<i32>() { aci = n; } }
                70 => { if let Ok(n) = v.parse::<i32>() { flags = n; } }
                1 | 3 => text.push_str(v),
                _ => {}
            }
            idx += 1;
        }

        // Handle legacy POLYLINE + VERTEX sequence until SEQEND
        if etype == "POLYLINE" {
            let mut pts = Vec::new();
            while idx < pairs.len() {
                if pairs[idx].0 == 0 && pairs[idx].1.eq_ignore_ascii_case("SEQEND") {
                    idx += 1;
                    break;
                }
                if pairs[idx].0 == 0 && pairs[idx].1.eq_ignore_ascii_case("VERTEX") {
                    idx += 1;
                    let (mut vx, mut vy) = (0.0, 0.0);
                    while idx < pairs.len() && pairs[idx].0 != 0 {
                        match pairs[idx].0 {
                            10 => { if let Ok(n) = pairs[idx].1.parse::<f64>() { vx = n; } }
                            20 => { if let Ok(n) = pairs[idx].1.parse::<f64>() { vy = n; } }
                            _ => {}
                        }
                        idx += 1;
                    }
                    pts.push((vx, vy));
                } else {
                    idx += 1;
                }
            }
            if pts.len() >= 2 {
                entities.push(DxfEntity::Polyline { pts, closed: (flags & 1) != 0, aci });
            }
            continue;
        }

        match etype.as_str() {
            "LINE" => entities.push(DxfEntity::Line { x1, y1, x2, y2, aci }),
            "LWPOLYLINE" if poly_pts.len() >= 2 => {
                entities.push(DxfEntity::Polyline { pts: poly_pts, closed: (flags & 1) != 0, aci });
            }
            "CIRCLE" if r > 0.0 => entities.push(DxfEntity::Circle { cx: x1, cy: y1, r, aci }),
            "ARC" if r > 0.0 => entities.push(DxfEntity::Arc { cx: x1, cy: y1, r, a0_deg: a0, a1_deg: a1, aci }),
            "TEXT" | "MTEXT" if !text.is_empty() => {
                // Clean basic MTEXT formatting codes like \P (newline) or {\f...;text}
                let clean = text.replace("\\P", " ").replace(['{', '}'], "");
                entities.push(DxfEntity::Text { x: x1, y: y1, height: height.max(1.0), text: clean, aci });
            }
            _ => {}
        }
    }

    if entities.is_empty() {
        return Err("no supported vector entities found in DXF file (binary DXF or empty ENTITIES section)".into());
    }

    // Compute drawing extents
    let (mut min_x, mut min_y, mut max_x, mut max_y) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    let mut grow = |x: f64, y: f64| {
        if x.is_finite() && y.is_finite() {
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
    };
    for e in &entities {
        match e {
            DxfEntity::Line { x1, y1, x2, y2, .. } => { grow(*x1, *y1); grow(*x2, *y2); }
            DxfEntity::Polyline { pts, .. } => { for &(x, y) in pts { grow(x, y); } }
            DxfEntity::Circle { cx, cy, r, .. } | DxfEntity::Arc { cx, cy, r, .. } => {
                grow(cx - r, cy - r);
                grow(cx + r, cy + r);
            }
            DxfEntity::Text { x, y, .. } => grow(*x, *y),
        }
    }
    let dw = (max_x - min_x).max(1.0);
    let dh = (max_y - min_y).max(1.0);
    // Fit onto landscape A3 (1190.55 x 841.89 pt) with 36pt margin
    let (page_w, page_h) = if dw >= dh { (1190.55_f64, 841.89_f64) } else { (841.89_f64, 1190.55_f64) };
    let margin = 36.0;
    let scale = ((page_w - margin * 2.0) / dw).min((page_h - margin * 2.0) / dh);
    let ox = margin + ((page_w - margin * 2.0) - dw * scale) / 2.0;
    let oy = margin + ((page_h - margin * 2.0) - dh * scale) / 2.0;
    let map = |x: f64, y: f64| (ox + (x - min_x) * scale, oy + (y - min_y) * scale);

    let mut doc = Document::with_version("1.4");
    let fonts = FontSet::add(&mut doc, "Helvetica");
    let f_reg = fonts.helvetica(false, false);
    let mut p = Painter::new();
    p.line_width(0.6);
    p.op("1 J 1 j");

    for e in &entities {
        match e {
            DxfEntity::Line { x1, y1, x2, y2, aci } => {
                let (ax, ay) = map(*x1, *y1);
                let (bx, by) = map(*x2, *y2);
                p.stroke_color(aci_color(*aci));
                p.moveto(ax, ay);
                p.lineto(bx, by);
                p.stroke();
            }
            DxfEntity::Polyline { pts, closed, aci } => {
                let mapped: Vec<(f64, f64)> = pts.iter().map(|&(x, y)| map(x, y)).collect();
                p.stroke_color(aci_color(*aci));
                p.polyline(&mapped, *closed);
                p.stroke();
            }
            DxfEntity::Circle { cx, cy, r, aci } => {
                let (mx, my) = map(*cx, *cy);
                let mr = *r * scale;
                p.stroke_color(aci_color(*aci));
                p.ellipse_path(mx, my, mr, mr);
                p.stroke();
            }
            DxfEntity::Arc { cx, cy, r, a0_deg, a1_deg, aci } => {
                let (mx, my) = map(*cx, *cy);
                let mr = *r * scale;
                let mut sweep = a1_deg - a0_deg;
                if sweep <= 0.0 {
                    sweep += 360.0;
                }
                let steps = ((sweep / 6.0).ceil() as usize).clamp(4, 90);
                let mut pts = Vec::with_capacity(steps + 1);
                for k in 0..=steps {
                    let ang = (a0_deg + sweep * (k as f64 / steps as f64)).to_radians();
                    pts.push((mx + mr * ang.cos(), my + mr * ang.sin()));
                }
                p.stroke_color(aci_color(*aci));
                p.polyline(&pts, false);
                p.stroke();
            }
            DxfEntity::Text { x, y, height, text, aci } => {
                let (mx, my) = map(*x, *y);
                let sz = (*height * scale).clamp(4.0, 48.0);
                p.text(&f_reg, sz, mx, my, text, aci_color(*aci));
            }
        }
    }

    let mut content = Stream::new(dictionary! {}, p.finish());
    let _ = content.compress();
    let cid = doc.add_object(Object::Stream(content));
    let pages_id = doc.new_object_id();
    let page_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Page",
        "Parent" => Object::Reference(pages_id),
        "MediaBox" => vec![0.into(), 0.into(), Object::Real(page_w as f32), Object::Real(page_h as f32)],
        "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(fonts.resource_dict()) }),
        "Contents" => Object::Reference(cid),
    }));
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Count" => 1,
            "Kids" => vec![Object::Reference(page_id)],
        }),
    );
    let cat_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    }));
    doc.trailer.set("Root", Object::Reference(cat_id));
    crate::pdf::doc_to_bytes(&mut doc)
}

fn dxf_file_to_pdf(input: &Path) -> Result<Vec<u8>, String> {
    let raw = std::fs::read(input).map_err(|e| format!("read {}: {e}", input.display()))?;
    let text = String::from_utf8_lossy(&raw);
    dxf_bytes_to_pdf(&text)
}

// ---------------- Pure-Rust Plain Text & CSV -> Multi-Page PDF ----------------

/// Render plain text (`.txt`, `.text`, `.log`) directly into a crisp multi-page
/// monospace PDF in pure Rust — zero browser or LibreOffice dependency.
pub fn text_bytes_to_pdf(text: &str, title: &str) -> Result<Vec<u8>, String> {
    use crate::annotate::Painter;
    use crate::fonts::FontSet;
    use lopdf::{dictionary, Document, Object, Stream};

    let page_w = 612.0_f64;
    let page_h = 792.0_f64;
    let margin_x = 46.0_f64;
    let margin_top = 52.0_f64;
    let margin_bot = 46.0_f64;
    let font_size = 9.0_f64;
    let leading = 12.6_f64;
    // Standard Courier advance is 0.6 * font_size per glyph.
    let usable_w = page_w - margin_x * 2.0;
    let max_cols = ((usable_w / (font_size * 0.6)).floor() as usize).max(20);
    let lines_per_page = (((page_h - margin_top - margin_bot) / leading).floor() as usize).max(1);

    // Expand tabs (4-space stops) and wrap long lines at word boundaries where feasible.
    let mut wrapped: Vec<String> = Vec::new();
    for raw_line in text.replace("\r\n", "\n").replace('\r', "\n").split('\n') {
        let mut expanded = String::with_capacity(raw_line.len());
        let mut col = 0usize;
        for ch in raw_line.chars() {
            if ch == '\t' {
                let spaces = 4 - (col % 4);
                for _ in 0..spaces {
                    expanded.push(' ');
                }
                col += spaces;
            } else if ch.is_control() {
                expanded.push(' ');
                col += 1;
            } else {
                expanded.push(ch);
                col += 1;
            }
        }
        if expanded.is_empty() {
            wrapped.push(String::new());
            continue;
        }
        let chars: Vec<char> = expanded.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            if i + max_cols >= chars.len() {
                wrapped.push(chars[i..].iter().collect());
                break;
            }
            let slice = &chars[i..i + max_cols];
            let split_at = slice
                .iter()
                .rposition(|c| *c == ' ')
                .filter(|&p| p >= max_cols / 3)
                .map(|p| p + 1)
                .unwrap_or(max_cols);
            wrapped.push(chars[i..i + split_at].iter().collect::<String>().trim_end().to_string());
            i += split_at;
        }
    }
    if wrapped.is_empty() {
        wrapped.push(String::new());
    }

    let total_pages = ((wrapped.len() + lines_per_page - 1) / lines_per_page).max(1);
    let mut doc = Document::with_version("1.4");
    let fonts = FontSet::add(&mut doc, "Courier");
    let f_mono = fonts.face_styled("Courier", false, false);
    let f_meta = fonts.helvetica(false, false);
    let font_res = fonts.resource_dict();

    let pages_id = doc.new_object_id();
    let mut kids: Vec<Object> = Vec::with_capacity(total_pages);

    for (page_idx, chunk) in wrapped.chunks(lines_per_page).enumerate() {
        let mut p = Painter::new();
        // Subtle header rule + title
        if !title.is_empty() {
            p.text(&f_meta, 8.0, margin_x, page_h - 30.0, title, "#64748b");
            p.stroke_color("#e2e8f0");
            p.line_width(0.5);
            p.moveto(margin_x, page_h - 36.0);
            p.lineto(page_w - margin_x, page_h - 36.0);
            p.stroke();
        }
        // Body lines (PDF y-up)
        for (li, line) in chunk.iter().enumerate() {
            if !line.is_empty() {
                let y = page_h - margin_top - (li as f64 + 1.0) * leading + 3.0;
                p.text(&f_mono, font_size, margin_x, y, line, "#111827");
            }
        }
        // Footer page number
        let footer = format!("Page {} of {}", page_idx + 1, total_pages);
        let fw = f_meta.width(&footer, 8.0);
        p.text(&f_meta, 8.0, page_w - margin_x - fw, 24.0, &footer, "#64748b");

        let mut content = Stream::new(dictionary! {}, p.finish());
        let _ = content.compress();
        let cid = doc.add_object(Object::Stream(content));
        let pid = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(page_w as f32), Object::Real(page_h as f32)],
            "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(font_res.clone()) }),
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
    let cat_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    }));
    doc.trailer.set("Root", Object::Reference(cat_id));
    crate::pdf::doc_to_bytes(&mut doc)
}

fn text_file_to_pdf(input: &Path) -> Result<Vec<u8>, String> {
    let raw = std::fs::read(input).map_err(|e| format!("read {}: {e}", input.display()))?;
    let text = crate::markdown::decode_text(&raw);
    let title = input.file_name().unwrap_or_default().to_string_lossy();
    text_bytes_to_pdf(&text, &title)
}

/// RFC 4180 CSV parser with automatic delimiter detection (`,`, `;`, or `\t`).
fn parse_csv_rows(text: &str) -> Vec<Vec<String>> {
    let first_line = text.lines().next().unwrap_or("");
    let delim = if first_line.contains(',') {
        ','
    } else if first_line.contains('\t') {
        '\t'
    } else if first_line.contains(';') {
        ';'
    } else {
        ','
    };

    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' && field.is_empty() {
            in_quotes = true;
        } else if c == delim {
            row.push(std::mem::take(&mut field));
        } else if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else if c == '\n' {
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else {
            field.push(c);
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    // Trim completely blank trailing rows
    while rows.last().is_some_and(|r| r.iter().all(|c| c.trim().is_empty())) {
        rows.pop();
    }
    rows
}

/// Render a CSV spreadsheet into a crisp, multi-page engineering-table PDF in pure Rust.
/// Automatically switches to landscape when there are more than 5 columns, repeats the
/// header row on every continuation page, and requires zero Office / browser binaries.
pub fn csv_bytes_to_pdf(text: &str, title: &str) -> Result<Vec<u8>, String> {
    use crate::annotate::{wrap_text, Painter};
    use crate::fonts::FontSet;
    use lopdf::{dictionary, Document, Object, Stream};

    let rows = parse_csv_rows(text);
    if rows.is_empty() {
        return text_bytes_to_pdf("(empty CSV file)", title);
    }
    let n_cols = rows.iter().map(|r| r.len()).max().unwrap_or(1).max(1);
    let (page_w, page_h) = if n_cols > 5 { (792.0_f64, 612.0_f64) } else { (612.0_f64, 792.0_f64) };
    let margin_x = 36.0_f64;
    let margin_top = 48.0_f64;
    let margin_bot = 38.0_f64;
    let table_w = page_w - margin_x * 2.0;

    let body_size = if n_cols > 10 { 7.0 } else if n_cols > 6 { 8.0 } else { 8.5 };
    let line_h = body_size * 1.35;
    let cell_pad_x = 4.0_f64;
    let cell_pad_y = 3.5_f64;

    // Proportional column widths based on 95th-percentile / capped content width
    let mut col_weights = vec![4.0_f64; n_cols];
    for r in rows.iter().take(250) {
        for (ci, cell) in r.iter().enumerate() {
            let w = (cell.chars().count().min(36) as f64).max(3.0);
            if w > col_weights[ci] {
                col_weights[ci] = w;
            }
        }
    }
    let total_w: f64 = col_weights.iter().sum::<f64>().max(1.0);
    let min_col = (table_w / (n_cols as f64 * 2.2)).min(32.0);
    let mut col_widths: Vec<f64> = col_weights.iter().map(|&w| (table_w * (w / total_w)).max(min_col)).collect();
    let sum_w: f64 = col_widths.iter().sum();
    if sum_w > 0.0 {
        let scale = table_w / sum_w;
        for w in &mut col_widths {
            *w *= scale;
        }
    }

    let mut doc = Document::with_version("1.4");
    let fonts = FontSet::add(&mut doc, "Helvetica");
    let f_reg = fonts.helvetica(false, false);
    let f_bold = fonts.helvetica(true, false);
    let font_res = fonts.resource_dict();

    let header_row = &rows[0];
    let data_rows = &rows[1..];

    let layout_row = |row: &[String], is_header: bool| -> (Vec<Vec<String>>, f64) {
        let face = if is_header { &f_bold } else { &f_reg };
        let mut cells: Vec<Vec<String>> = Vec::with_capacity(n_cols);
        let mut max_lines = 1usize;
        for ci in 0..n_cols {
            let txt = row.get(ci).map(|s| s.trim()).unwrap_or("");
            let avail = (col_widths[ci] - cell_pad_x * 2.0).max(10.0);
            let mut lines = if txt.is_empty() {
                vec![String::new()]
            } else {
                wrap_text(txt, avail, body_size, face)
            };
            if lines.len() > 6 {
                lines.truncate(6);
            }
            max_lines = max_lines.max(lines.len());
            cells.push(lines);
        }
        let h = max_lines as f64 * line_h + cell_pad_y * 2.0;
        (cells, h)
    };

    let (hdr_cells, hdr_h) = layout_row(header_row, true);
    let laid_out: Vec<(Vec<Vec<String>>, f64)> = data_rows.iter().map(|r| layout_row(r, false)).collect();

    // Paginate rows while reserving space for repeated table header on every page.
    let usable_h = page_h - margin_top - margin_bot;
    let mut pages_ranges: Vec<(usize, usize)> = Vec::new();
    let mut start = 0usize;
    if laid_out.is_empty() {
        pages_ranges.push((0, 0));
    } else {
        while start < laid_out.len() {
            let mut used = hdr_h;
            let mut end = start;
            while end < laid_out.len() {
                let rh = laid_out[end].1;
                if end > start && used + rh > usable_h {
                    break;
                }
                used += rh;
                end += 1;
            }
            if end == start {
                end += 1;
            }
            pages_ranges.push((start, end));
            start = end;
        }
    }

    let total_pages = pages_ranges.len();
    let pages_id = doc.new_object_id();
    let mut kids: Vec<Object> = Vec::with_capacity(total_pages);

    for (page_idx, &(r0, r1)) in pages_ranges.iter().enumerate() {
        let mut p = Painter::new();
        if !title.is_empty() {
            p.text(&f_bold, 10.0, margin_x, page_h - 32.0, title, "#0f172a");
        }
        let mut y_top = page_h - margin_top;

        // Draw table header row (dark slate background + white bold text)
        p.fill_color("#1e293b");
        p.rect(margin_x, y_top - hdr_h, table_w, hdr_h);
        p.fill();
        let mut cx = margin_x;
        for (ci, lines) in hdr_cells.iter().enumerate() {
            for (li, line) in lines.iter().enumerate() {
                if !line.is_empty() {
                    let ty = y_top - cell_pad_y - (li as f64 + 0.82) * line_h;
                    p.text(&f_bold, body_size, cx + cell_pad_x, ty, line, "#ffffff");
                }
            }
            cx += col_widths[ci];
        }
        y_top -= hdr_h;

        // Draw body rows with alternating zebra striping and crisp gridlines
        for (local_i, (cells, rh)) in laid_out[r0..r1].iter().enumerate() {
            if local_i % 2 == 1 {
                p.fill_color("#f8fafc");
                p.rect(margin_x, y_top - rh, table_w, *rh);
                p.fill();
            }
            let mut cx = margin_x;
            for (ci, lines) in cells.iter().enumerate() {
                for (li, line) in lines.iter().enumerate() {
                    if !line.is_empty() {
                        let ty = y_top - cell_pad_y - (li as f64 + 0.82) * line_h;
                        p.text(&f_reg, body_size, cx + cell_pad_x, ty, line, "#1e293b");
                    }
                }
                cx += col_widths[ci];
            }
            p.stroke_color("#cbd5e1");
            p.line_width(0.4);
            p.moveto(margin_x, y_top - rh);
            p.lineto(margin_x + table_w, y_top - rh);
            p.stroke();
            y_top -= rh;
        }

        // Outer table frame and vertical column separators
        let table_top = page_h - margin_top;
        let table_bot = y_top;
        p.stroke_color("#94a3b8");
        p.line_width(0.6);
        p.rect(margin_x, table_bot, table_w, table_top - table_bot);
        p.stroke();
        p.stroke_color("#cbd5e1");
        p.line_width(0.35);
        let mut vx = margin_x;
        for &w in &col_widths[..col_widths.len().saturating_sub(1)] {
            vx += w;
            p.moveto(vx, table_top - hdr_h);
            p.lineto(vx, table_bot);
            p.stroke();
        }

        // Footer
        let footer = format!("Page {} of {}", page_idx + 1, total_pages);
        let fw = f_reg.width(&footer, 8.0);
        p.text(&f_reg, 8.0, page_w - margin_x - fw, 20.0, &footer, "#64748b");

        let mut content = Stream::new(dictionary! {}, p.finish());
        let _ = content.compress();
        let cid = doc.add_object(Object::Stream(content));
        let pid = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(page_w as f32), Object::Real(page_h as f32)],
            "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(font_res.clone()) }),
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
    let cat_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    }));
    doc.trailer.set("Root", Object::Reference(cat_id));
    crate::pdf::doc_to_bytes(&mut doc)
}

fn csv_file_to_pdf(input: &Path) -> Result<Vec<u8>, String> {
    let raw = std::fs::read(input).map_err(|e| format!("read {}: {e}", input.display()))?;
    let text = crate::markdown::decode_text(&raw);
    let title = input.file_name().unwrap_or_default().to_string_lossy();
    csv_bytes_to_pdf(&text, &title)
}

// ---------------- right-click "Convert to PDF" ----------------

/// The PDF written beside `input`: `report.docx` → `report.pdf`, or
/// `report (2).pdf` when that name is taken. A PDF already there is never
/// overwritten: it may be an unrelated file that happens to share the name.
pub fn convert_beside(input: &Path) -> Result<PathBuf, String> {
    let bytes = convert(input)?;
    let dir = input.parent().unwrap_or(Path::new("."));
    let stem = input.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let mut out = dir.join(format!("{stem}.pdf"));
    let mut n = 2;
    while out.exists() {
        out = dir.join(format!("{stem} ({n}).pdf"));
        n += 1;
    }
    std::fs::write(&out, bytes).map_err(|e| format!("write {}: {e}", out.display()))?;
    Ok(out)
}

/// `foenixpdf --convert-to-pdf FILE…`, which is what the file manager's
/// right-click entry runs. Converts each file beside itself and exits without
/// opening a window — `run()` calls this before anything else, so it never
/// reaches the single-instance plugin and never hands its files to a running
/// copy of the app to open instead. `None` when the flag is absent.
pub fn cli(args: &[String]) -> Option<i32> {
    let at = args.iter().position(|a| a == "--convert-to-pdf")?;
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let files: Vec<PathBuf> = args[at + 1..]
        .iter()
        .filter(|a| !a.starts_with("--"))
        .map(|a| cwd.join(a))
        .collect();
    let mut done = Vec::new();
    let mut failed = Vec::new();
    for f in &files {
        let name = f.file_name().unwrap_or_default().to_string_lossy().into_owned();
        match convert_beside(f) {
            Ok(out) => {
                println!("{}", out.display());
                done.push(out.file_name().unwrap_or_default().to_string_lossy().into_owned());
            }
            Err(e) => {
                eprintln!("{name}: {e}");
                failed.push(format!("{name}: {e}"));
            }
        }
    }
    if !failed.is_empty() {
        tell_user(true, "Could not convert to PDF", &failed.join("\n\n"));
    } else if !done.is_empty() {
        tell_user(false, "Converted to PDF", &done.join(", "));
    }
    Some(if failed.is_empty() { 0 } else { 1 })
}

/// A notification on success, a dialog on failure. There is no window to put
/// either in: the process was started by the file manager and is about to exit.
fn tell_user(error: bool, title: &str, body: &str) {
    let quiet = |mut c: Command| {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000);
        }
        let _ = c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    };
    if cfg!(target_os = "macos") {
        let script = if error {
            "on run argv\ndisplay alert (item 1 of argv) message (item 2 of argv) as critical\nend run"
        } else {
            "on run argv\ndisplay notification (item 2 of argv) with title \"foenixPDF\" subtitle (item 1 of argv)\nend run"
        };
        let mut c = Command::new("osascript");
        c.arg("-e").arg(script).arg(title).arg(body);
        quiet(c);
    } else if cfg!(windows) {
        if error {
            let mut c = Command::new("powershell");
            c.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Add-Type -AssemblyName PresentationFramework; \
                 [System.Windows.MessageBox]::Show($env:FX_BODY, $env:FX_TITLE, 'OK', 'Error') | Out-Null",
            ])
            .env("FX_TITLE", title)
            .env("FX_BODY", body);
            quiet(c);
        }
        // Success needs no word: Explorer shows the new file where it was asked for.
    } else {
        let shown = error
            && (on_path(&["zenity"]).is_some_and(|z| {
                let mut c = Command::new(z);
                c.arg("--error").arg(format!("--title={title}")).arg(format!("--text={body}"));
                quiet(c);
                true
            }) || on_path(&["kdialog"]).is_some_and(|k| {
                let mut c = Command::new(k);
                c.arg("--title").arg(title).arg("--error").arg(body);
                quiet(c);
                true
            }));
        if !shown {
            if let Some(n) = on_path(&["notify-send"]) {
                let mut c = Command::new(n);
                if error {
                    c.args(["-u", "critical"]);
                }
                c.args(["-a", "foenixPDF", "-i", "application-pdf"]).arg(title).arg(body);
                quiet(c);
            }
        }
    }
}

// ---------------- helpers ----------------

/// Run to completion, killing it past [`TIMEOUT`]; a failure carries stderr.
fn run(mut cmd: Command) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashing up
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not start: {e}"))?;
    let start = Instant::now();
    loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => {
                if status.success() {
                    return Ok(());
                }
                let mut err = String::new();
                if let Some(mut s) = child.stderr.take() {
                    use std::io::Read;
                    let _ = s.read_to_string(&mut err);
                }
                let err = err.trim();
                return Err(if err.is_empty() { format!("exited with {status}") } else { err.to_string() });
            }
            None if start.elapsed() > TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("gave up after {}s", TIMEOUT.as_secs()));
            }
            None => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

fn nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_url_encodes_spaces_and_drive_letters() {
        assert_eq!(file_url(Path::new("/tmp/a b/c")), "file:///tmp/a%20b/c");
        assert_eq!(file_url(Path::new(r"C:\Users\A B\p")), "file:///C:/Users/A%20B/p");
    }

    #[test]
    fn pure_rust_text_and_csv_convert_to_valid_multipage_pdfs() {
        let mut long_txt = String::new();
        for i in 1..=120 {
            long_txt.push_str(&format!("Line {i:03}:\tStructural beam schedule note with wrapping text.\n"));
        }
        let txt_pdf = text_bytes_to_pdf(&long_txt, "notes.txt").expect("txt -> pdf");
        let txt_doc = crate::pdf::load_pdf_mem(&txt_pdf).expect("valid txt pdf");
        assert!(txt_doc.get_pages().len() >= 2, "120 lines should paginate into >=2 pages");

        let mut csv = String::from("Mark,Section,Grade,Length (mm),Qty,Coating,Notes\n");
        for i in 1..=80 {
            csv.push_str(&format!("B{i},\"310UB40.4\",300PLUS,6450,2,HDG,\"Primary floor beam, zone {i}\"\n"));
        }
        let csv_pdf = csv_bytes_to_pdf(&csv, "beams.csv").expect("csv -> pdf");
        let csv_doc = crate::pdf::load_pdf_mem(&csv_pdf).expect("valid csv pdf");
        assert!(csv_doc.get_pages().len() >= 2, "80-row CSV should paginate into >=2 pages");
        // >5 columns should pick landscape MediaBox (792 x 612)
        let first_pid = *csv_doc.get_pages().values().next().unwrap();
        let pb = crate::pdf::page_box(&csv_doc, first_pid);
        let (pw, ph) = (pb.w(), pb.h());
        assert!(pw > ph, "wide CSV should render in landscape ({pw}x{ph})");
    }
}
