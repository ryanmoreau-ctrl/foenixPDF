//! Parsed documents held between calls, so the interactive content tools stop
//! re-reading the whole PDF for every gesture.
//!
//! The commands behind Snapshot, Erase, Cut and the content editor all used to
//! start from raw bytes: the frontend shipped the file over IPC as a JSON array
//! of numbers — a 42MB drawing set becomes a 42-million-element JS array and
//! about 150MB of JSON text — and Rust parsed all of it to touch one page. Both
//! costs were paid on every single gesture, and the second erase on a document
//! was slower than the first because the first one set `bytesDiverged` and took
//! the path shortcut away.
//!
//! A cached document removes both. The frontend sends only a key; a hit means no
//! bytes cross the boundary and nothing is parsed.
//!
//! # The invariant
//!
//! A key names one immutable set of bytes. Nothing is ever mutated in place
//! under its own key: an edit *takes* the document out, mutates it, and puts it
//! back under a **new** key that the caller minted, which is the key the
//! rewritten document is then opened under on the frontend. So a key either
//! holds exactly the bytes the frontend has for it, or holds nothing — it can
//! never hold something else, which is the failure that would silently apply an
//! erase to the wrong content.
//!
//! Taking rather than borrowing also means a command that fails part-way leaves
//! no half-mutated document behind: the entry is simply gone and the next call
//! re-reads from bytes. Every miss is recoverable, which is what makes the whole
//! thing safe to fall back on.

use lopdf::Document;
use std::sync::Mutex;

/// Returned when a key is not cached and the call carried no bytes or path to
/// fall back on. The frontend answers it by retrying with the bytes, so this is
/// a protocol message rather than a failure — see `commands.ts`.
pub const CACHE_MISS: &str = "__doc_cache_miss__";

/// How many documents to hold.
///
/// A parsed `Document` for a large drawing set is hundreds of megabytes of live
/// objects, on top of the bytes the frontend already keeps in `docRegistry` and
/// its undo snapshots. The tools only ever work on the document in front of the
/// user, so holding the current one and the one before it (an erase moves the
/// document to a new key, and the old id lingers until `closeDocument` runs)
/// covers every real sequence without letting a tabbed-open set of sheets pin
/// gigabytes.
const MAX_ENTRIES: usize = 2;

/// Least-recently-used last. A `Vec` rather than a map because two entries is
/// not a search problem, and ordering is the whole point.
#[derive(Default)]
pub struct DocCache {
    inner: Mutex<Vec<(String, Document)>>,
}

impl DocCache {
    /// Remove and return the document at `key`, if it is held.
    pub fn take(&self, key: &str) -> Option<Document> {
        let mut v = self.inner.lock().ok()?;
        let i = v.iter().position(|(k, _)| k == key)?;
        Some(v.remove(i).1)
    }

    /// Hold `doc` under `key`, evicting the oldest entry if that overflows.
    pub fn put(&self, key: &str, doc: Document) {
        let Ok(mut v) = self.inner.lock() else { return };
        v.retain(|(k, _)| k != key);
        v.push((key.to_string(), doc));
        while v.len() > MAX_ENTRIES {
            v.remove(0);
        }
    }

    /// Drop the entry at `key`. Called when a document is closed, so a large
    /// parse is not held for a tab that is gone.
    pub fn release(&self, key: &str) {
        if let Ok(mut v) = self.inner.lock() {
            v.retain(|(k, _)| k != key);
        }
    }
}

/// Let the frontend hand a cached document back when it closes a tab.
#[tauri::command]
pub fn release_doc(cache: tauri::State<'_, DocCache>, doc_key: String) {
    cache.release(&doc_key);
}
