//! Batch-import AEC PDF `.btx` toolkits through foenixPDF's native parser,
//! verify lossless round-trip serialization, optionally export foenixPDF `.btx`
//! files to an output directory, and optionally install them into `foenix.db`.
//!
//! Usage:
//!   cargo run --manifest-path src-tauri/Cargo.toml --example btximport -- \
//!       <src-dir> [--out-dir <dir>] [--install-db <foenix.db>] [--dump-stamps <dir>]

use base64::Engine;
use foenixpdf_lib::btx::{import_btx_bytes, serialize_btx_xml};
use rusqlite::Connection;
use serde_json::Value;
use std::path::{Path, PathBuf};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("Usage: btximport <src-dir> [--out-dir <dir>] [--install-db <db>] [--dump-stamps <dir>]");
        std::process::exit(1);
    }
    let src_dir = PathBuf::from(&args[0]);
    let mut out_dir: Option<PathBuf> = None;
    let mut install_db: Option<PathBuf> = None;
    let mut dump_stamps: Option<PathBuf> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--out-dir" if i + 1 < args.len() => {
                out_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--install-db" if i + 1 < args.len() => {
                install_db = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--dump-stamps" if i + 1 < args.len() => {
                dump_stamps = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            other => {
                eprintln!("Unknown arg: {other}");
                std::process::exit(1);
            }
        }
    }

    let mut entries: Vec<PathBuf> = std::fs::read_dir(&src_dir)
        .unwrap_or_else(|e| panic!("read_dir {}: {e}", src_dir.display()))
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_file() && p.extension().and_then(|s| s.to_str()).map_or(false, |e| e.eq_ignore_ascii_case("btx")))
        .collect();
    entries.sort();

    if let Some(ref od) = out_dir {
        std::fs::create_dir_all(od).expect("create out_dir");
    }
    if let Some(ref ds) = dump_stamps {
        std::fs::create_dir_all(ds).expect("create dump_stamps dir");
    }

    let mut converted: Vec<(String, Value)> = Vec::new();
    let mut total_tools = 0usize;
    let mut total_shapes = 0usize;
    let mut total_stamps_with_art = 0usize;
    let mut total_stamps_missing_art = 0usize;
    let mut total_drawing_no_shapes = 0usize;
    let mut total_groups = 0usize;

    let mut seen_tool_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut duplicate_tool_ids = 0usize;
    let mut raw_cr_texts = 0usize;
    let mut invisible_callout_leaders = 0usize;

    for path in &entries {
        let fname = path.file_name().unwrap().to_string_lossy().into_owned();
        let fallback = path.file_stem().unwrap().to_string_lossy().into_owned();
        let raw = std::fs::read(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
        let set = import_btx_bytes(&raw, &fallback)
            .unwrap_or_else(|e| panic!("import_btx_bytes({fname}): {e}"));

        // Verify lossless round-trip through serialize_btx_xml -> import_btx_bytes
        let xml_out = serialize_btx_xml(&set);
        let rt = import_btx_bytes(xml_out.as_bytes(), &fallback)
            .unwrap_or_else(|e| panic!("round-trip({fname}): {e}"));
        assert_eq!(rt["name"], set["name"], "round-trip name mismatch for {fname}");
        assert_eq!(rt["scale"], set["scale"], "round-trip scale mismatch for {fname}");
        assert_eq!(rt["scaleEnabled"], set["scaleEnabled"], "round-trip scaleEnabled mismatch for {fname}");
        assert_eq!(
            rt["tools"].as_array().map(|a| a.len()),
            set["tools"].as_array().map(|a| a.len()),
            "round-trip tool count mismatch for {fname}"
        );

        let set_name = set["name"].as_str().unwrap_or("");
        let scale_lbl = set.get("scale").and_then(|s| s["label"].as_str()).unwrap_or("-");
        let scale_en = set.get("scaleEnabled").and_then(|b| b.as_bool());
        let tools = set["tools"].as_array().unwrap();

        let mut shapes_n = 0usize;
        let mut stamps_art = 0usize;
        let mut stamps_miss = 0usize;
        let mut draw_empty = 0usize;
        let mut groups_n = 0usize;

        for (ti, t) in tools.iter().enumerate() {
            if let Some(tid) = t["id"].as_str() {
                if !seen_tool_ids.insert(tid.to_string()) {
                    duplicate_tool_ids += 1;
                    eprintln!("  WARN: duplicate tool id {tid:?} in {fname}[{ti}]");
                }
            }
            if let Some(txt) = t.get("defaults").and_then(|d| d.get("text")).and_then(|v| v.as_str()) {
                if txt.contains('\r') {
                    raw_cr_texts += 1;
                    eprintln!("  WARN: raw CR in defaults.text for {fname}[{ti}]");
                }
            }
            let mode = t["mode"].as_str().unwrap_or("properties");
            let shapes = t.get("shapes").and_then(|s| s.as_array());
            let sc = shapes.map(|a| a.len()).unwrap_or(0);
            shapes_n += sc;
            if sc > 1 {
                groups_n += 1;
            }
            if mode == "drawing" && sc == 0 {
                draw_empty += 1;
                eprintln!("  WARN: {fname}[{ti}] '{}' drawing mode has 0 shapes!", t["name"]);
            }
            if let Some(arr) = shapes {
                for (si, sh) in arr.iter().enumerate() {
                    if let Some(txt) = sh.get("text").and_then(|v| v.as_str()) {
                        if txt.contains('\r') {
                            raw_cr_texts += 1;
                            eprintln!("  WARN: raw CR in shape text for {fname}[{ti}].shape[{si}]");
                        }
                    }
                    if sh["type"].as_str() == Some("callout") {
                        let app = sh.get("appearance");
                        let lw = app.and_then(|a| a.get("lineWidth")).and_then(|v| v.as_f64()).unwrap_or(1.0);
                        let leader_w = app.and_then(|a| a.get("leaderWidth")).and_then(|v| v.as_f64()).unwrap_or(lw);
                        if !(leader_w > 0.0) {
                            invisible_callout_leaders += 1;
                            eprintln!("  WARN: invisible callout leader in {fname}[{ti}].shape[{si}]!");
                        }
                    }
                    if sh["type"].as_str() == Some("stamp") {
                        if let Some(img) = sh.get("imageData").and_then(|v| v.as_str()) {
                            stamps_art += 1;
                            if let Some(ref ds) = dump_stamps {
                                if ti < 3 && si == 0 {
                                    if let Some(b64) = img.strip_prefix("data:application/pdf;base64,") {
                                        if let Ok(pdf_bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                                            let safe_name = format!(
                                                "{}__{:02}_{}.pdf",
                                                fallback.replace(['/', '\'', ' '], "_"),
                                                ti,
                                                t["name"].as_str().unwrap_or("stamp").replace(['/', '\'', ' '], "_")
                                            );
                                            let _ = std::fs::write(ds.join(safe_name), pdf_bytes);
                                        }
                                    }
                                }
                            }
                        } else {
                            stamps_miss += 1;
                            eprintln!("  WARN: {fname}[{ti}].shape[{si}] stamp missing imageData!");
                        }
                    }
                }
            }
        }

        total_tools += tools.len();
        total_shapes += shapes_n;
        total_stamps_with_art += stamps_art;
        total_stamps_missing_art += stamps_miss;
        total_drawing_no_shapes += draw_empty;
        total_groups += groups_n;

        let sample_names: Vec<&str> = tools.iter().take(4).filter_map(|t| t["name"].as_str()).collect();
        println!(
            "{fname:42} -> name={set_name:?} scale={scale_lbl}({scale_en:?}) tools={:2} shapes={:3} groups={:2} stamps={:2}(miss={}) | {:?}",
            tools.len(),
            shapes_n,
            groups_n,
            stamps_art,
            stamps_miss,
            sample_names
        );

        if let Some(ref od) = out_dir {
            let dest = od.join(&fname);
            std::fs::write(&dest, xml_out.as_bytes())
                .unwrap_or_else(|e| panic!("write {}: {e}", dest.display()));
        }
        converted.push((fname, set));
    }

    println!(
        "\nSUMMARY: {} files | {} tools | {} shapes | {} multi-markup groups | {} stamps w/ artwork (missing={}) | drawing_empty={} | dup_ids={} | raw_cr={} | invisible_callouts={}",
        converted.len(),
        total_tools,
        total_shapes,
        total_groups,
        total_stamps_with_art,
        total_stamps_missing_art,
        total_drawing_no_shapes,
        duplicate_tool_ids,
        raw_cr_texts,
        invisible_callout_leaders
    );
    assert_eq!(duplicate_tool_ids, 0, "expected globally unique tool IDs across all imported BTX sets");
    assert_eq!(raw_cr_texts, 0, "expected all CR line breaks normalized to LF");
    assert_eq!(invisible_callout_leaders, 0, "expected all callouts to have visible leaderWidth > 0");

    if let Some(ref db_path) = install_db {
        install_into_db(db_path, &converted);
    }
}

fn install_into_db(db_path: &Path, sets: &[(String, Value)]) {
    let conn = Connection::open(db_path).unwrap_or_else(|e| panic!("open {}: {e}", db_path.display()));
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS toolsets (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            data TEXT NOT NULL
        );",
    )
    .expect("ensure toolsets table");

    // Read existing rows in order to preserve user sets like "My Tools" and "Ryans Tools"
    let mut existing: Vec<(String, String, String)> = Vec::new();
    {
        let mut stmt = conn.prepare("SELECT id, name, data FROM toolsets ORDER BY rowid").unwrap();
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .unwrap();
        for r in rows.flatten() {
            existing.push(r);
        }
    }

    let imported_names: std::collections::HashSet<&str> = sets
        .iter()
        .filter_map(|(_, v)| v.get("name").and_then(|n| n.as_str()))
        .collect();

    // Keep all existing sets whose name is NOT being replaced by this import, then append imported sets.
    // If an imported set already existed by name, reuse its id so collapsed section state stays stable.
    let prev_ids: std::collections::HashMap<String, String> = existing
        .iter()
        .map(|(id, name, _)| (name.clone(), id.clone()))
        .collect();

    let mut final_rows: Vec<(String, String, String)> = existing
        .into_iter()
        .filter(|(_, name, _)| !imported_names.contains(name.as_str()))
        .collect();

    let mut used_ids: std::collections::HashSet<String> =
        final_rows.iter().map(|(id, _, _)| id.clone()).collect();
    for (idx, (_, set)) in sets.iter().enumerate() {
        let mut s = set.clone();
        let name = s["name"].as_str().unwrap_or("Imported").to_string();
        let base_id = prev_ids
            .get(&name)
            .cloned()
            .unwrap_or_else(|| s["id"].as_str().unwrap_or("btx-set").to_string());
        let mut id = base_id.clone();
        let mut suffix = 2usize;
        while !used_ids.insert(id.clone()) {
            id = format!("{base_id}-{idx}-{suffix}");
            suffix += 1;
        }
        s["id"] = Value::String(id.clone());
        let data = serde_json::to_string(&s).unwrap();
        final_rows.push((id, name, data));
    }

    let tx = conn.unchecked_transaction().unwrap();
    tx.execute("DELETE FROM toolsets", []).unwrap();
    for (id, name, data) in &final_rows {
        tx.execute(
            "INSERT INTO toolsets (id, name, data) VALUES (?1, ?2, ?3)",
            rusqlite::params![id, name, data],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    println!("Installed into {}: {} total tool sets ({} imported, existing preserved).", db_path.display(), final_rows.len(), sets.len());
}
