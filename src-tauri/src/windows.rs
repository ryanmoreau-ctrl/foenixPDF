//! More than one document window: a tab dragged out of a window becomes a window
//! of its own, running the same frontend in the same process.
//!
//! Each window is a separate JavaScript world, so anything two of them have to
//! share passes through here. The frontend's half is `src/core/windows.ts`.
//!
//! **The move is two-phase, and the tab stays open until it is over.** The source
//! window hands the document over as an opaque parcel ([`tear_off_tab`]), the new
//! window collects it when its page has loaded ([`take_tab_handoff`]), and only
//! once that window says the document is open does the source close its tab. A
//! window that fails to start therefore costs nothing — not even unsaved work.
//! Dropping a tab on a window that already exists ([`send_tab_to`]) is the same
//! move with an existing window at the far end.

use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, Runtime, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent,
};

/// Same as the main window in `tauri.conf.json`.
const DEFAULT_SIZE: (f64, f64) = (1480.0, 940.0);
const MIN_SIZE: (f64, f64) = (960.0, 620.0);

/// Where the cursor ends up on the new window, so it arrives under the pointer
/// by its title bar rather than with the pointer at its top-left corner.
const GRAB: (f64, f64) = (160.0, 16.0);

#[derive(Default)]
pub struct Handoffs {
    /// Documents on their way to a window, in order: two tabs can be dropped on one
    /// window faster than it can open them.
    parcels: Mutex<HashMap<String, VecDeque<Vec<u8>>>>,
    next: AtomicU64,
    /// Window labels, most recently focused last — what decides which of two
    /// overlapping windows a tab is dropped on, there being no portable way to ask
    /// for the stacking order.
    focus: Mutex<Vec<String>>,
}

impl Handoffs {
    fn push(&self, label: &str, parcel: Vec<u8>) {
        self.parcels.lock().expect("handoffs").entry(label.to_string()).or_default().push_back(parcel);
    }
}

/// Keeps [`Handoffs`] up to date. Registered once, for every window.
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    let handoffs = window.state::<Handoffs>();
    let label = window.label().to_string();
    match event {
        WindowEvent::Focused(true) => {
            let mut focus = handoffs.focus.lock().expect("focus");
            focus.retain(|l| *l != label);
            focus.push(label);
        }
        // Closed before its page ever asked: nothing else would free the parcels.
        WindowEvent::Destroyed => {
            handoffs.parcels.lock().expect("handoffs").remove(&label);
            handoffs.focus.lock().expect("focus").retain(|l| *l != label);
        }
        _ => {}
    }
}

/// Open a window for the document in the request body and return its label.
///
/// `async` is not optional: creating a window from a synchronous command
/// deadlocks on Windows, whose webview needs the thread such a command runs on.
#[tauri::command]
pub async fn tear_off_tab(
    window: WebviewWindow,
    handoffs: State<'_, Handoffs>,
    request: Request<'_>,
) -> Result<String, String> {
    let InvokeBody::Raw(parcel) = request.body() else {
        return Err("expected the document as a raw body".into());
    };
    let label = format!("doc-{}", handoffs.next.fetch_add(1, Ordering::Relaxed) + 1);
    handoffs.push(&label, parcel.clone());
    if let Err(e) = open_window(window.app_handle(), &window, &label) {
        handoffs.parcels.lock().expect("handoffs").remove(&label);
        return Err(e.to_string());
    }
    Ok(label)
}

/// Move the document in the request body into the window named by the
/// `x-target-window` header, which is told to come and collect it.
///
/// The target takes focus here, while this app still holds the foreground, and only
/// then does a window giving up its last tab (`x-source-emptied`) leave the screen.
/// The other way round, Windows hands the foreground to whatever is next in line,
/// quite possibly another program, and the target then has no right to take it back:
/// the tab lands, and the keyboard is somewhere else.
#[tauri::command]
pub async fn send_tab_to(window: WebviewWindow, handoffs: State<'_, Handoffs>, request: Request<'_>) -> Result<(), String> {
    let target = request
        .headers()
        .get("x-target-window")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing x-target-window header")?
        .to_string();
    let InvokeBody::Raw(parcel) = request.body() else {
        return Err("expected the document as a raw body".into());
    };
    let Some(receiver) = window.app_handle().get_webview_window(&target) else {
        return Err("that window has been closed".into());
    };
    handoffs.push(&target, parcel.clone());
    let _ = receiver.set_focus();
    if request.headers().contains_key("x-source-emptied") {
        let _ = window.hide();
    }
    window
        .emit("foenix:tab-incoming", serde_json::json!({ "window": target }))
        .map_err(|e| e.to_string())
}

/// The next parcel addressed to the window asking. Empty when there is none: a
/// window asks as it starts, and only a torn-off one has anything waiting.
#[tauri::command]
pub fn take_tab_handoff(window: WebviewWindow, handoffs: State<'_, Handoffs>) -> Response {
    let mut parcels = handoffs.parcels.lock().expect("handoffs");
    let parcel = parcels.get_mut(window.label()).and_then(VecDeque::pop_front);
    Response::new(parcel.unwrap_or_default())
}

/// A window a dragged tab could land in, and where in it: in that window's CSS px.
#[derive(Serialize)]
pub struct DropTarget {
    window: String,
    x: f64,
    y: f64,
}

fn holds_point(w: &WebviewWindow, c: PhysicalPosition<f64>) -> bool {
    let (Ok(p), Ok(s)) = (w.outer_position(), w.outer_size()) else {
        return false;
    };
    c.x >= p.x as f64 && c.x < p.x as f64 + s.width as f64 && c.y >= p.y as f64 && c.y < p.y as f64 + s.height as f64
}

/// The other window under the cursor, if any.
///
/// A web view cannot see past its own edges, so only this side can answer. Nothing
/// when the cursor is over the window asking: a tab was just pressed there, so it
/// is in front of anything it overlaps. Among others that overlap, the one focused
/// most recently is taken to be the one on top. Wayland will not report the cursor,
/// which leaves a drop there making a new window rather than a merge.
#[tauri::command]
pub fn tab_drop_target(window: WebviewWindow, handoffs: State<'_, Handoffs>) -> Option<DropTarget> {
    let app = window.app_handle();
    let c = app.cursor_position().ok()?;
    if holds_point(&window, c) {
        return None;
    }
    let all = app.webview_windows();
    let focus = handoffs.focus.lock().expect("focus");
    let target = all
        .values()
        .filter(|w| w.label() != window.label())
        .filter(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true))
        .filter(|w| holds_point(w, c))
        .max_by_key(|w| focus.iter().position(|l| l == w.label()))?;
    let inner = target.inner_position().ok()?;
    let scale = target.scale_factor().ok()?;
    Some(DropTarget {
        window: target.label().to_string(),
        x: (c.x - inner.x as f64) / scale,
        y: (c.y - inner.y as f64) / scale,
    })
}

fn open_window(app: &AppHandle, source: &WebviewWindow, label: &str) -> tauri::Result<()> {
    // Not available everywhere (Wayland will not say, or let a window choose its
    // place), and the window is still wanted without it.
    let cursor = app.cursor_position().ok();
    let monitor = cursor.and_then(|c| app.monitor_from_point(c.x, c.y).ok().flatten());

    // The size of the window it came from — unless that fills the screen, when a
    // copy of it would too, and hide what the tab was dragged out of.
    let filled = source.is_maximized().unwrap_or(false) || source.is_fullscreen().unwrap_or(false);
    let (mut w, mut h) = match source.inner_size() {
        Ok(s) if !filled => {
            let s = s.to_logical::<f64>(source.scale_factor()?);
            (s.width, s.height)
        }
        _ => DEFAULT_SIZE,
    };
    if let Some(m) = &monitor {
        let area = m.size().to_logical::<f64>(m.scale_factor());
        w = w.min(area.width * 0.9);
        h = h.min(area.height * 0.9);
    }

    // Hidden until it has been moved, so it does not flash up somewhere else first.
    let new = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("foenixPDF")
        .inner_size(w, h)
        .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
        .visible(false)
        .build()?;

    if let (Some(c), Some(m)) = (cursor, &monitor) {
        let scale = m.scale_factor();
        // kept on the monitor: dropped at a screen edge, it must not arrive half off it
        let left = m.position().x as f64;
        let top = m.position().y as f64;
        let right = left + m.size().width as f64 - w * scale;
        let bottom = top + m.size().height as f64 - h * scale;
        let x = (c.x - GRAB.0 * scale).min(right).max(left);
        let y = (c.y - GRAB.1 * scale).min(bottom).max(top);
        new.set_position(PhysicalPosition::new(x as i32, y as i32))?;
    }

    new.show()?;
    new.set_focus()
}

/// The window a file from the OS should open in, and which comes forward for it.
/// Normally the main one, but it can be closed while torn-off windows carry on.
pub fn front_window(app: &AppHandle) -> Option<WebviewWindow> {
    let all = app.webview_windows();
    all.get("main").or_else(|| all.values().next()).cloned()
}

/// The latest copy of markups or a snapshot, for whichever window pastes it.
///
/// The OS clipboard only carries a text stamp of those; what it stands for lives
/// in the JavaScript of the window that copied it. So a copy is also left here,
/// and a window that finds a stamp it did not write asks for it. See
/// `osClipboard.ts`. It is an opaque string to this side.
#[derive(Default)]
pub struct SharedClip(Mutex<Option<String>>);

#[tauri::command]
pub fn clip_publish(clip: String, shared: State<'_, SharedClip>) {
    *shared.0.lock().expect("shared clip") = Some(clip);
}

#[tauri::command]
pub fn clip_fetch(shared: State<'_, SharedClip>) -> Option<String> {
    shared.0.lock().expect("shared clip").clone()
}
