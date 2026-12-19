//! Native screen colour sampler (eyedropper).
//!
//! Chromium-based web views (Windows WebView2) already expose the web
//! `EyeDropper` API, which picks any pixel on screen. macOS WKWebView does not,
//! so on macOS we invoke AppKit's `NSColorSampler` directly: it presents the
//! standard macOS magnifying loupe through the system out-of-process service
//! (no Screen Recording permission required) and returns the chosen colour
//! converted to sRGB `#rrggbb`.
//!
//! Other platforms return `"unsupported"` so the frontend falls through to
//! `window.EyeDropper` (Windows) or its in-app PDF/viewport loupe (Linux).

/// Format three `[0, 1]` sRGB channels as a lowercase `#rrggbb` hex colour.
pub(crate) fn srgb_to_hex(r: f64, g: f64, b: f64) -> String {
    let ch = |v: f64| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
    format!("#{:02x}{:02x}{:02x}", ch(r), ch(g), ch(b))
}

#[tauri::command]
pub async fn pick_screen_color(app: tauri::AppHandle) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        use block2::RcBlock;
        use objc2_app_kit::{NSColor, NSColorSampler, NSColorSpace};
        use std::sync::{mpsc, Mutex};

        let (tx, rx) = mpsc::channel::<Option<String>>();
        let tx = Mutex::new(Some(tx));
        app.run_on_main_thread(move || {
            let sampler = NSColorSampler::new();
            let block = RcBlock::new(move |color_ptr: *mut NSColor| {
                let hex = if color_ptr.is_null() {
                    None
                } else {
                    // Safety: AppKit invokes the handler on the main thread
                    // with either null (cancelled) or a valid `NSColor` pointer.
                    let color = unsafe { &*color_ptr };
                    let srgb = NSColorSpace::sRGBColorSpace();
                    color
                        .colorUsingColorSpace(&srgb)
                        .map(|c| srgb_to_hex(c.redComponent(), c.greenComponent(), c.blueComponent()))
                };
                if let Ok(mut guard) = tx.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(hex);
                    }
                }
            });
            unsafe {
                sampler.showSamplerWithSelectionHandler(&block);
            }
        })
        .map_err(|e| format!("could not start screen colour sampler: {e}"))?;

        tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
            .await
            .map_err(|e| format!("colour sampler failed: {e}"))
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
            use std::collections::HashMap;
            use std::sync::atomic::{AtomicU64, Ordering};
            use zbus::blocking::{Connection, Proxy};
            use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

            static PICK_SEQ: AtomicU64 = AtomicU64::new(1);
            let conn = Connection::session().map_err(|_| "unsupported".to_string())?;
            let unique = conn.unique_name().ok_or_else(|| "unsupported".to_string())?;
            let sender = unique.as_str().trim_start_matches(':').replace('.', "_");
            let token = format!(
                "foenix_pick_{}_{}",
                std::process::id(),
                PICK_SEQ.fetch_add(1, Ordering::Relaxed)
            );
            let req_path = format!("/org/freedesktop/portal/desktop/request/{sender}/{token}");

            let req_proxy = Proxy::new(
                &conn,
                "org.freedesktop.portal.Desktop",
                req_path.as_str(),
                "org.freedesktop.portal.Request",
            )
            .map_err(|_| "unsupported".to_string())?;
            let mut sigs = req_proxy
                .receive_signal("Response")
                .map_err(|_| "unsupported".to_string())?;

            let shot_proxy = Proxy::new(
                &conn,
                "org.freedesktop.portal.Desktop",
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.Screenshot",
            )
            .map_err(|_| "unsupported".to_string())?;

            let mut opts: HashMap<&str, Value<'_>> = HashMap::new();
            opts.insert("handle_token", Value::from(token.as_str()));
            let _: OwnedObjectPath = shot_proxy
                .call("PickColor", &("", opts))
                .map_err(|_| "unsupported".to_string())?;

            let msg = sigs.next().ok_or_else(|| "unsupported".to_string())?;
            let (code, results): (u32, HashMap<String, OwnedValue>) =
                msg.body().deserialize().map_err(|_| "unsupported".to_string())?;
            if code != 0 {
                return Ok(None); // User cancelled
            }
            if let Some(val) = results.get("color") {
                if let Ok((r, g, b)) = <(f64, f64, f64)>::try_from(val.clone()) {
                    return Ok(Some(srgb_to_hex(r, g, b)));
                }
            }
            Ok(None)
        })
        .await
        .map_err(|e| format!("colour sampler failed: {e}"))?
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = app;
        Err("unsupported".into())
    }
}

#[cfg(test)]
mod tests {
    use super::srgb_to_hex;

    #[test]
    fn formats_srgb_channels_as_hex() {
        assert_eq!(srgb_to_hex(1.0, 1.0, 1.0), "#ffffff");
        assert_eq!(srgb_to_hex(0.0, 0.0, 0.0), "#000000");
        assert_eq!(srgb_to_hex(229.0 / 255.0, 72.0 / 255.0, 77.0 / 255.0), "#e5484d");
        // Extended-range display profiles can nudge channels slightly past [0, 1].
        assert_eq!(srgb_to_hex(1.04, -0.02, 0.5), "#ff0080");
    }
}
