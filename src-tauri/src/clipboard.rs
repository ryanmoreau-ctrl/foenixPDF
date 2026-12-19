//! The operating system's clipboard, read and written natively.
//!
//! The web view cannot be relied on for this. WebKitGTK — the web view Tauri
//! uses on Linux — only delivers `paste`/`copy` events to an *editable* target,
//! so a window-level listener never sees Ctrl+V and nothing copied in another
//! program can reach the page; `navigator.clipboard` is no better, being gated
//! on a secure context and a permission prompt the app cannot answer. Both work
//! in a browser tab, which is why the frontend keeps that path for `vite dev`,
//! but in the packaged app the clipboard is read here.
//!
//! The `Clipboard` handle is kept in Tauri state for the life of the app rather
//! than made per call: on X11 the clipboard's *owner* serves its contents on
//! request, so text written by a dropped handle vanishes the moment the call
//! returns.

use arboard::Clipboard;
use base64::Engine;
use image::ImageEncoder;
use std::sync::Mutex;

pub struct ClipboardState(pub Mutex<Option<Clipboard>>);

impl Default for ClipboardState {
    fn default() -> Self {
        ClipboardState(Mutex::new(None))
    }
}

/// What the clipboard holds. Both fields may be present (a screenshot tool that
/// also writes a caption) or neither (an empty clipboard, or a flavour we cannot
/// read, such as a file list).
#[derive(serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardContents {
    pub text: Option<String>,
    /// PNG bytes, base64 — arboard hands over raw RGBA, which is 4 bytes per
    /// pixel of JSON to carry and useless to an `<image>` besides.
    pub image_png: Option<String>,
}

/// Run `f` against the shared handle, creating it on first use. A machine with
/// no clipboard at all (a headless CI box) is not an error worth propagating —
/// the caller simply sees an empty clipboard.
fn with_clipboard<T>(state: &ClipboardState, f: impl FnOnce(&mut Clipboard) -> T) -> Result<T, String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(Clipboard::new().map_err(|e| format!("no clipboard available: {e}"))?);
    }
    Ok(f(guard.as_mut().expect("just created")))
}

fn encode_png(img: &arboard::ImageData) -> Option<String> {
    let (w, h) = (img.width as u32, img.height as u32);
    if w == 0 || h == 0 {
        return None;
    }
    let mut out: Vec<u8> = Vec::new();
    image::codecs::png::PngEncoder::new(&mut out)
        .write_image(&img.bytes, w, h, image::ExtendedColorType::Rgba8)
        .ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode(out))
}

#[tauri::command]
pub fn clipboard_read(state: tauri::State<ClipboardState>) -> Result<ClipboardContents, String> {
    with_clipboard(&state, |cb| ClipboardContents {
        // An empty string is the same as nothing to the caller, and X11 hands
        // one back for flavours it cannot convert.
        text: cb.get_text().ok().filter(|t| !t.is_empty()),
        image_png: cb.get_image().ok().as_ref().and_then(encode_png),
    })
}

#[tauri::command]
pub fn clipboard_write_text(text: String, state: tauri::State<ClipboardState>) -> Result<(), String> {
    with_clipboard(&state, |cb| cb.set_text(text).map_err(|e| e.to_string()))?
}
