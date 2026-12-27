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
    use std::path::Component;
    if name.is_empty()
        || name.starts_with('/')
        || name.starts_with('\\')
        || name.contains("..")
        || name.as_bytes().get(1) == Some(&b':')
    {
        return Err("invalid file name".into());
    }
    let mut rel = PathBuf::new();
    for comp in Path::new(name).components() {
        match comp {
            Component::Normal(seg) => rel.push(seg),
            _ => return Err("invalid file name".into()),
        }
    }
    if rel.as_os_str().is_empty() {
        return Err("invalid file name".into());
    }
    Ok(app_dir.join(rel))
}

fn is_private_app_file(name: &str) -> bool {
    Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("agent-config.json"))
}

#[cfg(unix)]
static PRIVATE_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn read_app_file_impl(app_dir: &Path, name: &str) -> Result<Option<String>, String> {
    let path = safe_app_path(app_dir, name)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => {
            // Tighten any pre-existing agent-config.json created before 0600 enforcement
            // (never follow symlinks to chmod an external target).
            #[cfg(unix)]
            if is_private_app_file(name) {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::symlink_metadata(&path) {
                    if meta.file_type().is_file() && (meta.permissions().mode() & 0o077) != 0 {
                        let _ = std::fs::set_permissions(
                            &path,
                            std::fs::Permissions::from_mode(0o600),
                        );
                    }
                }
            }
            Ok(Some(s))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn write_app_file_impl(
    app_dir: &Path,
    name: &str,
    contents: &str,
    private: bool,
) -> Result<(), String> {
    let path = safe_app_path(app_dir, name)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let restrict = private || is_private_app_file(name);
    if restrict {
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            use std::sync::atomic::Ordering;
            // Write atomically via a 0600 sibling temp file so secrets are never
            // momentarily world-readable and existing looser files are replaced.
            let parent = path.parent().unwrap_or(app_dir);
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("config");
            let mut tmp_path = None;
            let mut tmp_file = None;
            let pid = std::process::id();
            let now = now_ms();
            let seq = PRIVATE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            for attempt in 0u32..32 {
                let candidate = parent.join(format!(".{file_name}.{pid}.{now}.{seq}.{attempt}.tmp"));
                match std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&candidate)
                {
                    Ok(f) => {
                        tmp_path = Some(candidate);
                        tmp_file = Some(f);
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(e.to_string()),
                }
            }
            let (tmp_path, mut file) = match (tmp_path, tmp_file) {
                (Some(p), Some(f)) => (p, f),
                _ => return Err("failed to allocate private temp file".into()),
            };
            if let Err(e) = file
                .set_permissions(std::fs::Permissions::from_mode(0o600))
                .and_then(|()| file.write_all(contents.as_bytes()))
                .and_then(|()| file.flush())
            {
                drop(file);
                let _ = std::fs::remove_file(&tmp_path);
                return Err(e.to_string());
            }
            drop(file);
            if let Err(e) = std::fs::rename(&tmp_path, &path) {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(e.to_string());
            }
            return Ok(());
        }
    }
    std::fs::write(&path, contents).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_app_file(state: State<AppState>, name: String) -> Result<Option<String>, String> {
    read_app_file_impl(&state.app_dir, &name)
}

#[tauri::command]
pub fn write_app_file(
    state: State<AppState>,
    name: String,
    contents: String,
    private: Option<bool>,
) -> Result<(), String> {
    write_app_file_impl(&state.app_dir, &name, &contents, private.unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_file_rejects_traversal_and_enforces_owner_only_permissions_for_agent_config() {
        let dir = std::env::temp_dir().join(format!("fx_storage_test_{}_{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&dir).unwrap();

        // Path traversal, empty, absolute, and drive-prefixed paths rejected
        assert!(write_app_file_impl(&dir, "../escape.json", "{}", false).is_err());
        assert!(read_app_file_impl(&dir, "/etc/passwd").is_err());
        assert!(write_app_file_impl(&dir, "", "{}", false).is_err());
        assert!(write_app_file_impl(&dir, "C:\\evil.json", "{}", false).is_err());
        assert!(write_app_file_impl(&dir, "./agent-config.json", "{}", false).is_err());

        // Missing file returns Ok(None)
        assert_eq!(read_app_file_impl(&dir, "agent-config.json").unwrap(), None);

        // New agent-config.json automatically gets 0600 on Unix even when private=false
        let secret = r#"{"apiKeys":{"openai":"sk-test-secret"}}"#;
        write_app_file_impl(&dir, "agent-config.json", secret, false).unwrap();
        assert_eq!(
            read_app_file_impl(&dir, "agent-config.json").unwrap().as_deref(),
            Some(secret)
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let cfg_path = dir.join("agent-config.json");
            let mode = std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "agent-config.json must be 0600, got {:o}", mode);

            // No stray temp files left behind
            let entries: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(entries, vec!["agent-config.json"]);

            // Migration: pre-existing 0644 agent-config.json tightened to 0600 on read
            std::fs::set_permissions(&cfg_path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777, 0o644);
            let loaded = read_app_file_impl(&dir, "agent-config.json").unwrap();
            assert_eq!(loaded.as_deref(), Some(secret));
            let migrated_mode = std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(migrated_mode, 0o600, "existing config read must migrate perms to 0600");

            // Migration: pre-existing 0644 agent-config.json replaced with 0600 on write
            std::fs::set_permissions(&cfg_path, std::fs::Permissions::from_mode(0o644)).unwrap();
            write_app_file_impl(&dir, "agent-config.json", r#"{"mode":"cli"}"#, true).unwrap();
            let rewritten_mode = std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(rewritten_mode, 0o600, "rewrite must enforce 0600");

            // Explicit private=true enforces 0600 for arbitrary app files
            write_app_file_impl(&dir, "custom-secret.json", "{}", true).unwrap();
            let custom_mode = std::fs::metadata(dir.join("custom-secret.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(custom_mode, 0o600);

            // Concurrent private writes never collide or leave temp files behind
            let handles: Vec<_> = (0..8)
                .map(|t| {
                    let d = dir.clone();
                    std::thread::spawn(move || {
                        for k in 0..8 {
                            let body = format!(r#"{{"t":{t},"k":{k}}}"#);
                            write_app_file_impl(&d, "agent-config.json", &body, true).unwrap();
                        }
                    })
                })
                .collect();
            for h in handles {
                h.join().unwrap();
            }
            let final_mode = std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(final_mode, 0o600);
            let final_raw = read_app_file_impl(&dir, "agent-config.json").unwrap().unwrap();
            assert!(serde_json::from_str::<serde_json::Value>(&final_raw).is_ok());
            let left: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
                .collect();
            assert!(left.is_empty(), "concurrent writes left temp files: {left:?}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
