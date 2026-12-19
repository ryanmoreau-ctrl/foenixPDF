//! Process-wide immutable `Arc<Vec<u8>>` PDF vault (`DocVault` / `SnapshotVault`).
//!
//! Keeps undo byte snapshots, page-clipboard source PDFs, and cross-window tab
//! handoffs strictly inside Rust RAM as reference-counted `Arc<Vec<u8>>` handles
//! (`foenix-vault://<id>`):
//!
//! - Capturing an undo snapshot from an open PDFium document is an O(1) `Arc::clone`
//!   (0 ms, 0 bytes copied, 0 JS heap pressure).
//! - Undoing / redoing a byte-level rewrite opens that `Arc<Vec<u8>>` straight
//!   back into PDFium and returns compact metadata — ZERO PDF bytes cross IPC.
//! - Multi-window tab tear-off / merge ships a ~5 KB JSON parcel of vault IDs
//!   instead of packing 42–168 MB of PDF + undo byte arrays through JavaScript.
//! - Page copy / paste across 50 MB drawing sets references `foenix-vault://<id>`
//!   directly in `insert_pages` with zero byte transfers.

use crate::render;
use crate::render_query::NativeDocInfo;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

pub const VAULT_DOC_PREFIX: &str = "foenix-vault://";

struct VaultState {
    entries: HashMap<String, Arc<Vec<u8>>>,
    seq: u64,
}

static VAULT: OnceLock<Mutex<VaultState>> = OnceLock::new();

fn store() -> &'static Mutex<VaultState> {
    VAULT.get_or_init(|| {
        Mutex::new(VaultState {
            entries: HashMap::new(),
            seq: 1,
        })
    })
}

/// Insert an immutable PDF buffer into the vault and return its handle ID (`v-<n>`).
pub fn put(bytes: Arc<Vec<u8>>) -> String {
    let mut g = store().lock().expect("vault lock poisoned");
    let id = format!("v-{}", g.seq);
    g.seq += 1;
    g.entries.insert(id.clone(), bytes);
    id
}

/// Borrow an entry by ID (`O(1)` `Arc::clone`, zero byte copies).
pub fn get(id: &str) -> Option<Arc<Vec<u8>>> {
    let g = store().lock().ok()?;
    g.entries.get(id).cloned()
}

/// Release obsolete vault handles so their `Arc<Vec<u8>>` memory drops immediately.
pub fn release(ids: &[String]) -> usize {
    let Ok(mut g) = store().lock() else { return 0 };
    let mut dropped = 0usize;
    for id in ids {
        let key = id.strip_prefix(VAULT_DOC_PREFIX).unwrap_or(id);
        if g.entries.remove(key).is_some() {
            dropped += 1;
        }
    }
    dropped
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultOpenResult {
    pub num_pages: u32,
    pub byte_length: usize,
    pub doc_info: Option<NativeDocInfo>,
}

/// Snapshot an open PDFium document into the Rust vault (`O(1)` `Arc::clone`, 0 bytes copied).
#[tauri::command]
pub async fn vault_snapshot_doc(doc_key: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let arc = render::doc_bytes_blocking(&doc_key)?;
        Ok(put(arc))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Open a vault PDF directly into Rust PDFium under `new_doc_key` with ZERO PDF bytes crossing IPC.
#[tauri::command]
pub async fn vault_open_doc(
    vault_id: String,
    new_doc_key: String,
    need_doc_info: Option<bool>,
) -> Result<VaultOpenResult, String> {
    let want_info = need_doc_info.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        let key = vault_id.strip_prefix(VAULT_DOC_PREFIX).unwrap_or(&vault_id);
        let arc = get(key).ok_or_else(|| format!("vault entry {vault_id} not found or already released"))?;
        let byte_length = arc.len();
        let num_pages = render::open_arc_blocking(new_doc_key.clone(), arc)?;
        let doc_info = if want_info {
            Some(render::doc_info_blocking(new_doc_key)?)
        } else {
            None
        };
        Ok(VaultOpenResult {
            num_pages,
            byte_length,
            doc_info,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Release one or more vault handle IDs (called on undo stack truncation, tab close, or handoff completion).
#[tauri::command]
pub fn vault_release(ids: Vec<String>) -> usize {
    release(&ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_put_get_release_and_load_input_zero_copy() {
        let orig = Arc::new(b"%PDF-1.4\n%vault-test\n".to_vec());
        let id = put(Arc::clone(&orig));
        let got = get(&id).expect("vault entry must exist");
        assert!(Arc::ptr_eq(&orig, &got), "vault::get must share the exact Arc without copying bytes");

        // `pdf::load_input` resolves `foenix-vault://<id>` cleanly
        let uri = format!("{VAULT_DOC_PREFIX}{id}");
        let loaded = crate::pdf::load_input(&None, &Some(uri)).expect("load_input should read vault URI");
        assert_eq!(loaded, *orig);

        // Release frees the vault slot
        assert_eq!(release(&[id.clone()]), 1);
        assert!(get(&id).is_none());
        assert_eq!(release(&[id]), 0);
    }
}
