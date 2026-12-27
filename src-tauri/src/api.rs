//! Opt-in Local Automation REST & MCP-compatible JSON-RPC Bridge (`127.0.0.1`).
//!
//! Disabled by default. When explicitly enabled by the user, binds to localhost
//! with a generated bearer token and exposes read/automation endpoints:
//! - `GET /api/health`
//! - `POST /api/mcp` (JSON-RPC 2.0 `tools/list` & `tools/call`: `pdf_info`,
//!   `extract_markups`, `batch_run`, `reduce_file_size`)

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub struct LocalApiManager {
    inner: Mutex<Option<ApiHandle>>,
}

struct ApiHandle {
    port: u16,
    token: String,
    stop: Arc<AtomicBool>,
}

pub(crate) fn dispatch_mcp_jsonrpc(rpc: &Value) -> Value {
    let id = rpc.get("id").cloned().unwrap_or(Value::Null);
    let rpc_method = rpc.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let result = match rpc_method {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "capabilities": { "tools": {}, "resources": {}, "prompts": {} },
            "serverInfo": { "name": "foenixPDF", "version": env!("CARGO_PKG_VERSION") },
            "instructions": crate::agent_tools::AGENT_GUIDE_MD
        }),
        "ping" => json!({}),
        "tools/list" => {
            let mut tools = crate::agent_tools::tool_definitions();
            tools.push(json!({
                "name": "pdf_info",
                "description": "Get page count, metadata, and security info for a PDF path",
                "inputSchema": {
                    "type": "object",
                    "properties": { "path": { "type": "string" } },
                    "required": ["path"]
                }
            }));
            tools.push(json!({
                "name": "extract_markups",
                "description": "Extract foenixPDF + external ISO 32000 markups from a PDF path",
                "inputSchema": {
                    "type": "object",
                    "properties": { "path": { "type": "string" } },
                    "required": ["path"]
                }
            }));
            tools.push(json!({
                "name": "reduce_file_size",
                "description": "Optimize and reduce file size of a PDF",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "outputPath": { "type": "string" }
                    },
                    "required": ["path"]
                }
            }));
            json!({ "tools": tools })
        }
        "resources/list" | "resources/read" | "prompts/list" | "prompts/get" => {
            return crate::agent_cli::handle_mcp_request(rpc)
                .unwrap_or_else(|| json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
        }
        "tools/call" => {
            let params = rpc.get("params").unwrap_or(&Value::Null);
            let tool = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").unwrap_or(&Value::Null);
            match tool {
                "pdf_info" => {
                    let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    match std::fs::read(p).and_then(|b| {
                        crate::pdf::load_pdf_mem(&b)
                            .map(|d| json!({ "pages": d.get_pages().len(), "encrypted": d.is_encrypted(), "bytes": b.len() }))
                            .map_err(|e| std::io::Error::other(e.to_string()))
                    }) {
                        Ok(v) => v,
                        Err(e) => json!({ "error": e.to_string() }),
                    }
                }
                "extract_markups" => {
                    let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    let fx = crate::pdf::extract_foenix_data_impl(Some(p.to_string()), None)
                        .ok()
                        .flatten();
                    let ext = crate::import_annots::import_external_annots_sync(Some(p.to_string()), None, None).ok();
                    json!({ "foenix": fx, "external": ext })
                }
                "reduce_file_size" => {
                    let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    let out = args.get("outputPath").and_then(|v| v.as_str()).unwrap_or("");
                    match std::fs::read(p)
                        .map_err(|e| e.to_string())
                        .and_then(|b| {
                            let before = b.len();
                            let mut doc = crate::pdf::load_pdf_mem(&b).map_err(|e| e.to_string())?;
                            let (after_bytes, report) =
                                crate::optimize::reduce_doc_size(&mut doc, &crate::optimize::ReduceSizeOptions::default())?;
                            if !out.is_empty() {
                                std::fs::write(out, &after_bytes).map_err(|e| e.to_string())?;
                            }
                            Ok(json!({ "beforeBytes": before, "afterBytes": after_bytes.len(), "report": report }))
                        }) {
                        Ok(v) => v,
                        Err(e) => json!({ "error": e }),
                    }
                }
                _ => match crate::agent_tools::dispatch_tool(tool, args) {
                    Ok(v) => v,
                    Err(e) => json!({ "error": e }),
                },
            }
        }
        m if m.starts_with("notifications/") => json!({}),
        _ => json!({ "error": format!("unknown method: {rpc_method}") }),
    };
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn handle_api_request(mut stream: TcpStream, token: &str) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut header_end = None;
    let mut content_len = 0usize;
    loop {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        for line in String::from_utf8_lossy(&buf[..pos]).lines() {
                            if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                }
                if let Some(he) = header_end {
                    if buf.len() >= he + content_len {
                        break;
                    }
                }
                if buf.len() > 8 * 1024 * 1024 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let Some(he) = header_end else { return };
    let hdr = String::from_utf8_lossy(&buf[..he]);
    let mut lines = hdr.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("GET");
    let path = parts.next().unwrap_or("/");
    let mut auth = String::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            if k.trim().eq_ignore_ascii_case("authorization") {
                auth = v.trim().to_string();
            }
        }
    }

    let send = |s: &mut TcpStream, code: &str, body: Value| {
        let txt = body.to_string();
        let resp = format!(
            "HTTP/1.1 {code}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{txt}",
            txt.len()
        );
        let _ = s.write_all(resp.as_bytes());
    };

    if path == "/api/health" && method == "GET" {
        send(&mut stream, "200 OK", json!({ "ok": true, "app": "foenixPDF", "protocol": "rest+mcp-jsonrpc" }));
        return;
    }

    if auth != format!("Bearer {token}") {
        send(&mut stream, "401 Unauthorized", json!({ "error": "missing or invalid Bearer token" }));
        return;
    }

    let body_slice = &buf[he..buf.len().min(he + content_len)];
    if path == "/api/mcp" && method == "POST" {
        let Ok(rpc) = serde_json::from_slice::<Value>(body_slice) else {
            send(&mut stream, "400 Bad Request", json!({ "error": "invalid JSON-RPC" }));
            return;
        };
        let is_notification = rpc.get("id").is_none()
            && rpc
                .get("method")
                .and_then(|v| v.as_str())
                .is_some_and(|m| m.starts_with("notifications/"));
        if is_notification {
            let resp = "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(resp.as_bytes());
            return;
        }
        send(&mut stream, "200 OK", dispatch_mcp_jsonrpc(&rpc));
        return;
    }

    send(&mut stream, "404 Not Found", json!({ "error": "not found" }));
}

pub fn start_local_api_inner(mgr: &LocalApiManager, port: Option<u16>) -> Result<Value, String> {
    stop_api_inner(mgr);
    let addr = format!("127.0.0.1:{}", port.unwrap_or(0));
    let listener = TcpListener::bind(&addr).map_err(|e| format!("bind {addr}: {e}"))?;
    let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(1);
    let token = format!("fxapi_{:016x}", ts.wrapping_mul(2862933555777941757) ^ 0xA5A5A5A5A5A5A5A5);
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = stop.clone();
    let tok_bg = token.clone();

    std::thread::spawn(move || {
        while !stop_bg.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let t = tok_bg.clone();
                    std::thread::spawn(move || handle_api_request(stream, &t));
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                Err(_) => break,
            }
        }
    });

    let mut guard = mgr.inner.lock().map_err(|_| "lock poisoned")?;
    *guard = Some(ApiHandle {
        port: actual_port,
        token: token.clone(),
        stop,
    });
    Ok(json!({
        "running": true,
        "url": format!("http://127.0.0.1:{actual_port}"),
        "token": token,
    }))
}

#[tauri::command]
pub fn start_local_api(mgr: tauri::State<'_, LocalApiManager>, port: Option<u16>) -> Result<Value, String> {
    start_local_api_inner(&mgr, port)
}

pub fn stop_api_inner(mgr: &LocalApiManager) {
    if let Ok(mut guard) = mgr.inner.lock() {
        if let Some(h) = guard.take() {
            h.stop.store(true, Ordering::Relaxed);
            let _ = TcpStream::connect(("127.0.0.1", h.port));
        }
    }
}

#[tauri::command]
pub fn stop_local_api(mgr: tauri::State<'_, LocalApiManager>) -> Result<(), String> {
    stop_api_inner(&mgr);
    Ok(())
}

#[tauri::command]
pub fn local_api_status(mgr: tauri::State<'_, LocalApiManager>) -> Result<Value, String> {
    let guard = mgr.inner.lock().map_err(|_| "lock poisoned")?;
    match guard.as_ref() {
        Some(h) => Ok(json!({
            "running": true,
            "url": format!("http://127.0.0.1:{}", h.port),
            "token": h.token,
        })),
        None => Ok(json!({ "running": false })),
    }
}
