// Main library entry: modules, state, and Tauri command registration.
mod annotate;
pub mod agent_bridge;
pub mod agent_cli;
pub mod agent_tools;
pub mod api;
mod batch;
pub mod btx;
mod clipboard;
// public for the colour-processing tests in `pdf_test.rs`
pub mod color;
mod color_test;
mod content;
pub mod convert;
pub mod forms;
pub mod import_annots;
pub mod markdown;
pub mod optimize;
pub mod security;
pub mod shell_menu;
pub mod studio;
pub mod summary;
pub mod threed;
pub mod xlsx;
// public for `examples/textdump.rs`, which dumps a page's text boxes so they can
// be diffed against pdf.js's own idea of where the glyphs are
pub mod content_edit;
mod doccache;
mod eyedropper;
mod fonts;
pub mod headers;
mod model;
mod ocr;
pub mod ocr_native;
// public for `examples/snapdump.rs`, which captures a region to a file so the
// result can be read back with pdf.js — the check that a capture really did take
// the area that was selected
pub mod pdf;
mod pdf_test;
mod aec_compat_test;
pub mod scales;
// public for `examples/renderbench.rs`, which times PDFium tiles on a real file
pub mod render;
pub mod render_pool;
pub mod render_query;
pub mod native_tools;
pub mod native_vision;
mod storage;
pub mod vault;
mod windows;

use rusqlite::Connection;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct AppState {
    pub db: Mutex<Connection>,
    pub app_dir: PathBuf,
}

/// The files the OS has asked us to open, waiting for a frontend to take them.
///
/// **macOS does not put a double-clicked file on the command line.** Linux and
/// Windows do, and reading `std::env::args()` was the whole of "Open With" here —
/// which is why opening a PDF from Finder brought up an empty editor. macOS sends
/// an Apple Event instead, which Tauri surfaces as `RunEvent::Opened`, and it can
/// arrive either before the window exists (the app was launched *by* the file) or
/// at any time afterwards (the app was already running).
///
/// So a path has to go one of two ways, and exactly one: into this queue for a
/// frontend that has not asked yet, or out as an `open-files` event to one that
/// already has. `collected` is what decides, and it moves under the same lock as
/// the queue so a file arriving as the frontend starts up cannot go to both or to
/// neither.
#[derive(Default)]
pub struct PendingFiles(Mutex<Pending>);

#[derive(Default)]
struct Pending {
    files: Vec<String>,
    collected: bool,
}

impl PendingFiles {
    /// Queue `files`, or hand them back when the frontend is already up and they
    /// have to be delivered as an event instead.
    fn queue(&self, files: Vec<String>) -> Option<Vec<String>> {
        let mut p = self.0.lock().expect("pending files");
        if p.collected {
            return Some(files);
        }
        p.files.extend(files);
        None
    }

    /// Take the queue. Everything after this goes out as an event.
    pub fn take(&self) -> Vec<String> {
        let mut p = self.0.lock().expect("pending files");
        p.collected = true;
        std::mem::take(&mut p.files)
    }
}

/// Files named on the command line — how Linux and Windows pass "Open With", and
/// what a terminal invocation or a `open --args` uses.
///
/// `skip(1)` drops the executable itself and a leading `-` marks a flag, not a
/// file. Relative paths are resolved against `cwd` because the second instance
/// of the app is not launched from the first one's working directory, and a
/// bare `report.pdf` has to mean the same file in both.
fn files_from_args<I: IntoIterator<Item = String>>(args: I, cwd: &Path) -> Vec<String> {
    args.into_iter()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .map(|a| {
            let p = PathBuf::from(&a);
            if p.is_absolute() {
                a
            } else {
                cwd.join(p).to_string_lossy().into_owned()
            }
        })
        .collect()
}

fn cli_files() -> Vec<String> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    files_from_args(std::env::args(), &cwd)
}

/// Hand `files` to the frontend, by whichever of the two routes is the live one:
/// queued for a frontend that has not taken the opening set yet, emitted as
/// `open-files` to one that has. See [`PendingFiles`] — the choice is made under
/// its lock so a file can never go to both or to neither.
///
/// The event names the one window that is to open them. Every window hears it,
/// and without that each of them would open its own copy of the file.
fn deliver_files(handle: &tauri::AppHandle, files: Vec<String>) {
    use tauri::Manager;
    if files.is_empty() {
        return;
    }
    if let Some(now) = handle.state::<PendingFiles>().queue(files) {
        use tauri::Emitter;
        if let Some(w) = windows::front_window(handle) {
            let _ = handle.emit("open-files", serde_json::json!({ "window": w.label(), "files": now }));
        }
    }
}

pub(crate) fn app_data_dir() -> PathBuf {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    let dir = PathBuf::from(home).join(".foenixPDF");
    std::fs::create_dir_all(&dir).ok();
    std::fs::create_dir_all(dir.join("profiles")).ok();
    std::fs::create_dir_all(dir.join("toolchest")).ok();
    std::fs::create_dir_all(dir.join("cache")).ok();
    dir
}

/// WebKitGTK's DMA-BUF renderer is slow and glitchy under NVIDIA's proprietary
/// driver — sluggish redraws, flicker, blocky regions. Turning it off is the
/// standard workaround. Must run before GTK/WebKit start; a value the user set
/// themselves is left alone so it can still be overridden either way.
#[cfg(target_os = "linux")]
fn linux_webkit_workarounds() {
    let nvidia = std::path::Path::new("/proc/driver/nvidia/version").exists();
    if nvidia && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Headless multi-process PDFium render worker: must intercept BEFORE Tauri,
    // GTK/AppKit, SQLite, or single-instance plugin ever start.
    let cli_args: Vec<String> = std::env::args().collect();
    if let Some(code) = render_pool::cli(&cli_args) {
        std::process::exit(code);
    }

    // The file manager's "Convert to PDF": convert, write beside, exit — before
    // any window, and before the single-instance plugin could hand the files to
    // a running copy to open instead. See convert::cli.
    if let Some(code) = convert::cli(&cli_args) {
        std::process::exit(code);
    }

    // Headless LLM Agent CLI & MCP stdio server (`foenixpdf --mcp`,
    // `foenixpdf --agent-guide`, `foenixpdf agent <cmd>`): exit cleanly before
    // any GUI/window or single-instance handoff starts.
    if let Some(code) = agent_cli::cli(&cli_args) {
        std::process::exit(code);
    }

    #[cfg(target_os = "linux")]
    linux_webkit_workarounds();

    let app_dir = app_data_dir();
    let db = storage::open_db(&app_dir).expect("failed to open SQLite database");

    let pending = PendingFiles::default();
    pending.queue(cli_files());

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    // Registered before anything else, as the plugin requires: it decides
    // whether this process is the app or a message to one already running.
    // A scripted benchmark/self-test run (FOENIX_BENCH, see perfProbe.ts) is a
    // separate instance on purpose: it must not hand its file to — and open it
    // in — a copy of the app someone is working in.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    if std::env::var_os("FOENIX_BENCH").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|handle, argv, cwd| {
            // A second launch — a double-clicked PDF, "Open With", or the exe
            // run again — lands here instead of becoming a second copy of the
            // app. Its files open as tabs in the window that is already up, and
            // that window comes forward so the click looks like it did anything.
            deliver_files(handle, files_from_args(argv, Path::new(&cwd)));
            if let Some(w) = windows::front_window(handle) {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }));
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .manage(AppState {
            db: Mutex::new(db),
            app_dir,
        })
        // one handle for the life of the app — see clipboard.rs
        .manage(clipboard::ClipboardState::default())
        // parsed documents held between calls, so the content tools stop
        // re-reading the whole PDF for every gesture — see doccache.rs
        .manage(doccache::DocCache::default())
        // the file the app was opened with, or asked to open since — see PendingFiles
        .manage(pending)
        // what passes between windows — see windows.rs
        .manage(windows::Handoffs::default())
        .manage(windows::SharedClip::default())
        .manage(studio::StudioManager::default())
        .manage(api::LocalApiManager::default())
        .manage(agent_bridge::AgentProcessManager::default())
        .on_window_event(windows::on_window_event)
        .invoke_handler(tauri::generate_handler![
            windows::tear_off_tab,
            windows::send_tab_to,
            windows::tab_drop_target,
            windows::take_tab_handoff,
            windows::clip_publish,
            windows::clip_fetch,
            convert::convert_to_pdf,
            convert::converter_available,
            convert::images_to_pdf,
            shell_menu::set_convert_menu,
            pdf::open_pdf_file,
            pdf::open_pdf_fast,
            pdf::hydrate_pdf_file,
            pdf::read_file_bytes,
            pdf::write_file_bytes,
            pdf::write_file_bytes_raw,
            pdf::stage_binary,
            pdf::extract_foenix_data,
            pdf::save_pdf,
            pdf::save_pdf_flattened,
            pdf::get_pdf_meta,
            pdf::page_op,
            pdf::pdf_probe_page_size,
            pdf::insert_pages,
            pdf::replace_pages,
            pdf::snapshot_region,
            pdf::erase_region,
            pdf::content_items,
            pdf::edit_content,
            pdf::flatten_selection,
            pdf::list_flattened_markups,
            pdf::unflatten_markups,
            pdf::apply_redactions,
            pdf::prepare_print_pdf,
            pdf::print_pdf_file,
            pdf::list_printers,
            pdf::create_overlay_pdf,
            pdf::slip_sheet_smart,
            pdf::slip_sheet_smart_auto,
            pdf::search_folder,
            import_annots::import_external_annots,
            import_annots::strip_imported_annots,
            import_annots::list_3d_annots,
            import_annots::extract_3d_stream,
            forms::read_form_fields,
            forms::save_form_fields,
            security::check_pdf_security,
            security::unlock_pdf,
            security::encrypt_pdf,
            security::list_signatures,
            security::sign_pdf,
            summary::export_pdf_summary,
            xlsx::export_xlsx,
            xlsx::inspect_xlsx,
            xlsx::sync_quantity_link,
            optimize::reduce_file_size,
            optimize::resize_pages,
            optimize::split_pdf,
            optimize::export_pdfa,
            optimize::deskew_pages,
            optimize::save_exported_images,
            optimize::export_pages_as_images,
            studio::host_studio_session,
            studio::stop_studio_session,
            studio::studio_status,
            studio::sync_studio_session,
            api::start_local_api,
            api::stop_local_api,
            api::local_api_status,
            agent_tools::agent_render_open_page,
            agent_tools::agent_open_page_text,
            agent_tools::agent_open_search_text,
            agent_tools::agent_get_guide_info,
            agent_cli::agent_install_skills,
            agent_bridge::agent_llm_turn,
            agent_bridge::agent_test_provider,
            agent_bridge::agent_list_models,
            agent_bridge::agent_detect_clis,
            agent_bridge::agent_run_cli,
            agent_bridge::agent_cancel_cli,
            threed::parse_3d_model,
            threed::export_3d_obj,
            headers::apply_header_footer,
            headers::remove_header_footer,
            headers::read_header_footer,
            ocr::apply_ocr_layer,
            ocr::remove_ocr_layer,
            ocr::ocr_layer_pages,
            ocr_native::ocr_recognize_pages,
            ocr_native::ocr_batch_file,
            pdf::color_process,
            pdf::color_process_pdf,
            pdf::color_inventory,
            pdf::strip_markup_annots,
            pdf::strip_markup_annots_raw,
            pdf::create_pdf,
            pdf::merge_pdfs,
            pdf::slip_sheet,
            doccache::release_doc,
            batch::run_batch,
            storage::list_recents,
            storage::add_recent,
            storage::remove_recent,
            storage::set_recent_pinned,
            storage::set_recent_category,
            storage::rename_recent_category,
            storage::clear_recents,
            storage::set_recent_order,
            storage::file_stamps,
            storage::reveal_path,
            fonts::list_fonts,
            storage::load_toolsets,
            storage::save_toolsets,
            storage::read_app_file,
            storage::write_app_file,
            storage::get_cli_args,
            btx::export_btx,
            btx::import_btx,
            clipboard::clipboard_read,
            clipboard::clipboard_write_text,
            eyedropper::pick_screen_color,
            render::render_status,
            render::render_open,
            render::render_close,
            render::render_cancel,
            render::render_tile,
            render::render_doc_info,
            render::render_page_box,
            render::render_get_bytes,
            render::render_page_links,
            render::render_page_text_boxes,
            render::render_search_doc,
            render::render_automark_regions,
            render::render_batch_link_scan,
            render::render_set_ocgs,
            render::render_file_preview,
            render::render_snapshot_preview,
            vault::vault_snapshot_doc,
            vault::vault_open_doc,
            vault::vault_release,
            native_tools::extract_content_snap,
            native_tools::extract_photo_quads,
            native_vision::dynamic_fill_native,
            native_vision::compare_pages_native,
            native_vision::compare_document_native,
            native_vision::create_overlay_pdf_native,
            native_vision::overlay_tint_page_native,
            native_vision::detect_skew_native,
            native_vision::visual_search_native,
            render::perf_log,
            render::perf_bench_label,
            render::perf_exit,
        ])
        // PDFium is found relative to the bundle's resources, which only an
        // app handle can name — see render.rs
        .setup(|app| {
            use tauri::Manager;
            render::init(app.path().resource_dir().ok().as_deref());
            // Pre-spawn PDFium child worker processes quietly off-thread so the
            // first multi-tile render never pays fork + init latency.
            render::warm_up_workers();
            // the installed-font scan, so the first font list or save does not wait on it
            fonts::warm_up();
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while starting foenixPDF")
        // Built and then run, rather than `.run(context)`, only so this handler
        // exists: `RunEvent::Opened` is the *only* way a Finder double-click or
        // an "Open With" reaches the app on macOS.
        .run(|handle, event| {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = &event {
                let files: Vec<String> = urls
                    .iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                deliver_files(handle, files);
            }
            let _ = (&handle, &event);
        });
}
