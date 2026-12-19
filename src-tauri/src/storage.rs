//! Local storage: SQLite (recents, tool chest, batch history) and JSON app files
//! under ~/.foenixPDF per the specification's data layout.

use crate::AppState;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::State;

pub fn open_db(app_dir: &Path) -> Result<Connection, String> {
    let path = app_dir.join("foenix.db");
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS recents (
            path TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            opened_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS toolsets (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS batch_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ran_at INTEGER NOT NULL,
            kind TEXT NOT NULL,
            files INTEGER NOT NULL,
            log TEXT NOT NULL
        );",
    )
    .map_err(|e| e.to_string())?;

    // Columns added after the first release. SQLite has no "ADD COLUMN IF NOT
    // EXISTS", and re-adding one is a plain error rather than anything harmful,
    // so each is attempted and its result dropped.
    for stmt in [
        "ALTER TABLE recents ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE recents ADD COLUMN hits INTEGER NOT NULL DEFAULT 1",
        "ALTER TABLE recents ADD COLUMN category TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE recents ADD COLUMN ord INTEGER NOT NULL DEFAULT 0",
    ] {
        let _ = conn.execute(stmt, []);
    }
    Ok(conn)
}

/// How many unpinned entries the recents list keeps. Pinned files are never
/// pruned — that is what pinning is for.
const RECENT_LIMIT: usize = 60;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentFile {
    pub path: String,
    pub name: String,
    pub opened_at: i64,
    /// Kept in the list regardless of age, and shown under Pinned.
    pub pinned: bool,
    /// Times this file has been opened — what the "Most Accessed" sort ranks by.
    pub hits: i64,
    /// Category a pinned file is filed under; empty means plain Pinned.
    pub category: String,
    /// Place in the hand-arranged order, 1-based. 0 means never placed, and
    /// sorts to the top of a manual list so a new file is not lost at the end.
    pub ord: i64,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[tauri::command]
pub fn list_recents(state: State<AppState>) -> Result<Vec<RecentFile>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = db
        .prepare(
            "SELECT path, name, opened_at, pinned, hits, category, ord FROM recents
             ORDER BY opened_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(RecentFile {
                path: r.get(0)?,
                name: r.get(1)?,
                opened_at: r.get(2)?,
                pinned: r.get::<_, i64>(3)? != 0,
                hits: r.get(4)?,
                category: r.get(5)?,
                ord: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

#[tauri::command]
pub fn add_recent(state: State<AppState>, path: String, name: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.execute(
        "INSERT INTO recents (path, name, opened_at, hits) VALUES (?1, ?2, ?3, 1)
         ON CONFLICT(path) DO UPDATE SET
             opened_at = excluded.opened_at,
             name = excluded.name,
             hits = hits + 1",
        rusqlite::params![path, name, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    // Trim the tail of the unpinned list so it cannot grow without bound.
    db.execute(
        "DELETE FROM recents WHERE pinned = 0 AND path NOT IN (
             SELECT path FROM recents WHERE pinned = 0 ORDER BY opened_at DESC LIMIT ?1
         )",
        rusqlite::params![RECENT_LIMIT as i64],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn remove_recent(state: State<AppState>, path: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.execute("DELETE FROM recents WHERE path = ?1", rusqlite::params![path])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Pin or unpin a file. Unpinning also drops its category — a category holds
/// pinned files, so a file that leaves the pinned set leaves its category too.
#[tauri::command]
pub fn set_recent_pinned(state: State<AppState>, path: String, pinned: bool) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.execute(
        "UPDATE recents SET pinned = ?2, category = CASE WHEN ?2 = 1 THEN category ELSE '' END
         WHERE path = ?1",
        rusqlite::params![path, if pinned { 1 } else { 0 }],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// File a pinned entry under `category` (empty string = plain Pinned). Filing a
/// file into a category pins it, since only pinned files are categorised.
#[tauri::command]
pub fn set_recent_category(state: State<AppState>, path: String, category: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.execute(
        "UPDATE recents SET category = ?2, pinned = CASE WHEN ?2 = '' THEN pinned ELSE 1 END
         WHERE path = ?1",
        rusqlite::params![path, category],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Rename a category, keeping the files in it.
#[tauri::command]
pub fn rename_recent_category(state: State<AppState>, from: String, to: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.execute(
        "UPDATE recents SET category = ?2 WHERE category = ?1",
        rusqlite::params![from, to],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Empty one part of the list. `pinned = false` clears the recents, which
/// leaves pinned files alone; `pinned = true` unpins everything instead of
/// deleting, so clearing Pinned never loses history.
#[tauri::command]
pub fn clear_recents(state: State<AppState>, pinned: bool) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    if pinned {
        db.execute("UPDATE recents SET pinned = 0, category = ''", [])
            .map_err(|e| e.to_string())?;
    } else {
        db.execute("DELETE FROM recents WHERE pinned = 0", [])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Record a hand-arranged order: `paths` in the order they are to appear.
///
/// Numbering starts at 1 so that 0 keeps its meaning of "never placed". Only
/// the listed files are touched — each list in the panel arranges itself, and
/// the lists are disjoint, so renumbering one cannot disturb another.
#[tauri::command]
pub fn set_recent_order(state: State<AppState>, paths: Vec<String>) -> Result<(), String> {
    let mut db = state.db.lock().map_err(|e| e.to_string())?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    for (i, path) in paths.iter().enumerate() {
        tx.execute(
            "UPDATE recents SET ord = ?2 WHERE path = ?1",
            rusqlite::params![path, i as i64 + 1],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/// Size and modification time of a file, or `exists: false` if it has gone.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStamp {
    pub exists: bool,
    pub size: u64,
    /// Modification time in ms since the epoch; 0 if the platform withholds it.
    pub modified: i64,
}

/// Stat a batch of paths. A recents entry outlives the file it names, so the
/// panel greys out the ones that have gone; the size and mtime together are
/// what tells a cached preview whether it is still of the current file.
#[tauri::command]
pub fn file_stamps(paths: Vec<String>) -> Vec<FileStamp> {
    paths
        .iter()
        .map(|p| match std::fs::metadata(Path::new(p)) {
            Ok(m) if m.is_file() => FileStamp {
                exists: true,
                size: m.len(),
                modified: m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0),
            },
            _ => FileStamp { exists: false, size: 0, modified: 0 },
        })
        .collect()
}

/// Show a file in the OS file browser, selected.
///
/// Async, and the work done off the command thread: on Linux the file manager
/// may have to be started to answer, which can take a second.
#[tauri::command]
pub async fn reveal_path(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || reveal(&path)).await.map_err(|e| e.to_string())?
}

fn reveal(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    #[cfg(target_os = "macos")]
    let cmd = std::process::Command::new("open").args(["-R", path]).spawn();
    #[cfg(target_os = "windows")]
    let cmd = std::process::Command::new("explorer")
        .arg(format!("/select,{path}"))
        .spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let cmd = {
        // freedesktop's FileManager1 interface is the Linux "select this file":
        // Nautilus, Dolphin, Nemo, Thunar and Caja all answer it, and the bus
        // starts whichever is installed. Without one, opening the folder is as
        // close as xdg-open gets.
        if show_items_over_dbus(p) {
            return Ok(());
        }
        std::process::Command::new("xdg-open").arg(p.parent().unwrap_or(p)).spawn()
    };
    let _ = p;
    cmd.map(|_| ()).map_err(|e| e.to_string())
}

/// Ask the session's file manager to open the folder with `p` selected.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn show_items_over_dbus(p: &Path) -> bool {
    let Ok(abs) = p.canonicalize() else { return false };
    let uri = file_uri(&abs);
    let tries: [(&str, Vec<String>); 2] = [
        (
            "dbus-send",
            vec![
                "--session".into(),
                "--print-reply".into(),
                "--reply-timeout=5000".into(),
                "--dest=org.freedesktop.FileManager1".into(),
                "--type=method_call".into(),
                "/org/freedesktop/FileManager1".into(),
                "org.freedesktop.FileManager1.ShowItems".into(),
                format!("array:string:{uri}"),
                "string:".into(),
            ],
        ),
        (
            "gdbus",
            vec![
                "call".into(),
                "--session".into(),
                "--dest".into(),
                "org.freedesktop.FileManager1".into(),
                "--object-path".into(),
                "/org/freedesktop/FileManager1".into(),
                "--method".into(),
                "org.freedesktop.FileManager1.ShowItems".into(),
                format!("['{uri}']"),
                "".into(),
            ],
        ),
    ];
    tries.iter().any(|(bin, args)| {
        std::process::Command::new(bin)
            .args(args)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    })
}

/// `file://` URI for an absolute path, percent-encoded — spaces, and the commas
/// `dbus-send` would otherwise read as separators between array items.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn file_uri(abs: &Path) -> String {
    use std::os::unix::ffi::OsStrExt;
    let mut out = String::from("file://");
    for &b in abs.as_os_str().as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[tauri::command]
pub fn load_toolsets(state: State<AppState>) -> Result<Vec<serde_json::Value>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = db.prepare("SELECT data FROM toolsets ORDER BY rowid").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows.flatten() {
        if let Ok(v) = serde_json::from_str(&r) {
            out.push(v);
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn save_toolsets(state: State<AppState>, sets: Vec<serde_json::Value>) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.execute("DELETE FROM toolsets", [])
        .map_err(|e| e.to_string())?;
    for set in sets {
        let id = set.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let name = set.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let data = serde_json::to_string(&set).map_err(|e| e.to_string())?;
        db.execute(
            "INSERT INTO toolsets (id, name, data) VALUES (?1, ?2, ?3)",
            rusqlite::params![id, name, data],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---------------- JSON app files (~/.foenixPDF) ----------------

/// The files the OS asked us to open, for "Open With" / double-click.
///
/// Draining [`crate::PendingFiles`] rather than reading `std::env::args()` is
/// what makes this work on macOS at all — a double-clicked file never appears on
/// the command line there. Everything that arrives after this call is delivered
/// as an `open-files` event instead.
#[tauri::command]
pub fn get_cli_args(pending: State<crate::PendingFiles>) -> Vec<String> {
    pending.take()
}

fn safe_app_path(app_dir: &Path, name: &str) -> Result<PathBuf, String> {
    if name.contains("..") || name.starts_with('/') || name.starts_with('\\') {
        return Err("invalid file name".into());
    }
    Ok(app_dir.join(name))
}

#[tauri::command]
pub fn read_app_file(state: State<AppState>, name: String) -> Result<Option<String>, String> {
    let path = safe_app_path(&state.app_dir, &name)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn write_app_file(state: State<AppState>, name: String, contents: String) -> Result<(), String> {
    let path = safe_app_path(&state.app_dir, &name)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, contents).map_err(|e| e.to_string())
}
