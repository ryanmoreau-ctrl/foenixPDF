//! Real-time Local / LAN Collaboration ("Studio Sessions") built on Rust's
//! standard `TcpListener` — zero external server crates required.
//!
//! - Host a Review Session on `0.0.0.0:<port>` (or `127.0.0.1:<port>`) with a
//!   Session ID & shared token.
//! - Any foenixPDF instance on localhost or the LAN joins via URL + token and
//!   syncs markups, threaded replies, status updates and chat/activity events
//!   with conflict-free per-markup timestamp merging.
//! - Also exports/imports portable `.fxsession` JSON review packages for
//!   offline email/file-share review workflows.

use crate::model::Markup;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionActivity {
    pub id: String,
    pub author: String,
    pub action: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub session_id: String,
    pub name: String,
    pub document_name: String,
    pub token: String,
    pub revision: u64,
    pub markups: HashMap<String, Markup>,
    pub deleted_ids: Vec<String>,
    pub participants: Vec<String>,
    pub activity: Vec<SessionActivity>,
}

#[derive(Default)]
pub struct StudioManager {
    inner: Mutex<Option<HostedSession>>,
}

struct HostedSession {
    url: String,
    port: u16,
    stop: Arc<AtomicBool>,
    state: Arc<Mutex<SessionState>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioStatus {
    pub hosting: bool,
    pub url: Option<String>,
    pub session_id: Option<String>,
    pub token: Option<String>,
    pub revision: u64,
    pub participants: Vec<String>,
    pub markup_count: usize,
    pub activity: Vec<SessionActivity>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushPayload {
    pub author: String,
    pub markups: Vec<Markup>,
    #[serde(default)]
    pub deleted_ids: Vec<String>,
    pub message: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResponse {
    pub session_id: String,
    pub name: String,
    pub document_name: String,
    pub revision: u64,
    pub markups: Vec<Markup>,
    pub deleted_ids: Vec<String>,
    pub participants: Vec<String>,
    pub activity: Vec<SessionActivity>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn merge_into_state(st: &mut SessionState, push: SyncPushPayload) {
    if !push.author.is_empty() && !st.participants.contains(&push.author) {
        st.participants.push(push.author.clone());
    }
    let mut changed = false;
    for del in &push.deleted_ids {
        if st.markups.remove(del).is_some() {
            changed = true;
        }
        if !st.deleted_ids.contains(del) {
            st.deleted_ids.push(del.clone());
            changed = true;
        }
    }
    for mut m in push.markups {
        if st.deleted_ids.contains(&m.id) {
            continue;
        }
        match st.markups.get(&m.id) {
            None => {
                st.markups.insert(m.id.clone(), m);
                changed = true;
            }
            Some(old) => {
                // Merge concurrent replies by unique id so simultaneous commenters never overwrite each other
                let old_replies = old.replies.clone().unwrap_or_default();
                let mut merged_replies = old_replies.clone();
                let mut seen_r: std::collections::HashSet<String> = merged_replies.iter().map(|r| r.id.clone()).collect();
                let mut replies_grew = false;
                if let Some(new_r) = &m.replies {
                    for r in new_r {
                        if seen_r.insert(r.id.clone()) {
                            merged_replies.push(r.clone());
                            replies_grew = true;
                        }
                    }
                }
                if m.modified_at > old.modified_at || replies_grew {
                    if !merged_replies.is_empty() {
                        merged_replies.sort_by_key(|r| r.created_at);
                        m.replies = Some(merged_replies);
                    }
                    if m.modified_at <= old.modified_at {
                        // Keep newer base geometry/props from `old`, only attach merged replies
                        let mut updated = old.clone();
                        updated.replies = m.replies;
                        updated.modified_at = updated.modified_at.max(now_ms());
                        st.markups.insert(updated.id.clone(), updated);
                    } else {
                        st.markups.insert(m.id.clone(), m);
                    }
                    changed = true;
                }
            }
        }
    }
    if let Some(msg) = push.message.filter(|s| !s.trim().is_empty()) {
        st.activity.push(SessionActivity {
            id: format!("act-{}-{}", now_ms(), st.activity.len()),
            author: push.author,
            action: msg,
            timestamp: now_ms(),
        });
        if st.activity.len() > 200 {
            let drain = st.activity.len() - 200;
            st.activity.drain(0..drain);
        }
        changed = true;
    }
    if changed {
        st.revision += 1;
    }
}

fn snapshot_response(st: &SessionState) -> SyncResponse {
    SyncResponse {
        session_id: st.session_id.clone(),
        name: st.name.clone(),
        document_name: st.document_name.clone(),
        revision: st.revision,
        markups: st.markups.values().cloned().collect(),
        deleted_ids: st.deleted_ids.clone(),
        participants: st.participants.clone(),
        activity: st.activity.clone(),
    }
}

fn handle_http_client(mut stream: TcpStream, state: Arc<Mutex<SessionState>>) {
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
                        let hdr = String::from_utf8_lossy(&buf[..pos]);
                        for line in hdr.lines() {
                            if let Some(rest) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                                content_len = rest.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                }
                if let Some(he) = header_end {
                    if buf.len() >= he + content_len {
                        break;
                    }
                }
                if buf.len() > 32 * 1024 * 1024 {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    let Some(he) = header_end else { return };
    let header_str = String::from_utf8_lossy(&buf[..he]);
    let mut lines = header_str.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("GET");
    let path = parts.next().unwrap_or("/");

    let mut auth_token = String::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("x-studio-token") {
                auth_token = v.trim().to_string();
            }
        }
    }

    let body = &buf[he..buf.len().min(he + content_len)];

    let respond = |s: &mut TcpStream, status: &str, json_body: &str| {
        let resp = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, X-Studio-Token\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
            json_body.len()
        );
        let _ = s.write_all(resp.as_bytes());
    };

    if method == "OPTIONS" {
        respond(&mut stream, "204 No Content", "");
        return;
    }

    let Ok(mut st) = state.lock() else {
        respond(&mut stream, "500 Internal Server Error", "{\"error\":\"lock\"}");
        return;
    };

    if !st.token.is_empty() && auth_token != st.token {
        respond(&mut stream, "401 Unauthorized", "{\"error\":\"invalid session token\"}");
        return;
    }

    match (method, path) {
        ("GET", "/session") => {
            let snap = snapshot_response(&st);
            let json = serde_json::to_string(&snap).unwrap_or_else(|_| "{}".into());
            respond(&mut stream, "200 OK", &json);
        }
        ("POST", "/sync") => match serde_json::from_slice::<SyncPushPayload>(body) {
            Ok(push) => {
                merge_into_state(&mut st, push);
                let snap = snapshot_response(&st);
                let json = serde_json::to_string(&snap).unwrap_or_else(|_| "{}".into());
                respond(&mut stream, "200 OK", &json);
            }
            Err(e) => {
                let err = serde_json::json!({ "error": format!("bad payload: {e}") }).to_string();
                respond(&mut stream, "400 Bad Request", &err);
            }
        },
        _ => respond(&mut stream, "404 Not Found", "{\"error\":\"not found\"}"),
    }
}

pub fn host_studio_session_inner(
    mgr: &StudioManager,
    name: String,
    document_name: String,
    author: String,
    port: Option<u16>,
    bind_lan: Option<bool>,
    initial_markups: Vec<Markup>,
) -> Result<StudioStatus, String> {
    stop_inner(mgr);

    let host_ip = if bind_lan.unwrap_or(false) { "0.0.0.0" } else { "127.0.0.1" };
    let bind_addr = format!("{host_ip}:{}", port.unwrap_or(0));
    let listener = TcpListener::bind(&bind_addr).map_err(|e| format!("bind {bind_addr}: {e}"))?;
    let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;

    let ts = now_ms();
    let session_id = format!("FX-{:06}", (ts as u64) % 1_000_000);
    let token = format!("{:x}", (ts as u64).wrapping_mul(6364136223846793005) ^ 0x9E3779B97F4A7C15);

    let mut map = HashMap::new();
    for m in initial_markups {
        map.insert(m.id.clone(), m);
    }
    let state = Arc::new(Mutex::new(SessionState {
        session_id: session_id.clone(),
        name,
        document_name,
        token: token.clone(),
        revision: 1,
        markups: map,
        deleted_ids: Vec::new(),
        participants: vec![author.clone()],
        activity: vec![SessionActivity {
            id: format!("act-{ts}"),
            author,
            action: "Started collaboration session".into(),
            timestamp: ts,
        }],
    }));

    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = stop.clone();
    let state_bg = state.clone();

    std::thread::spawn(move || {
        while !stop_bg.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let s = state_bg.clone();
                    std::thread::spawn(move || handle_http_client(stream, s));
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(std::time::Duration::from_millis(40));
                }
                Err(_) => break,
            }
        }
    });

    let url = format!("http://127.0.0.1:{actual_port}");
    let status = {
        let st = state.lock().map_err(|_| "lock poisoned")?;
        StudioStatus {
            hosting: true,
            url: Some(url.clone()),
            session_id: Some(st.session_id.clone()),
            token: Some(st.token.clone()),
            revision: st.revision,
            participants: st.participants.clone(),
            markup_count: st.markups.len(),
            activity: st.activity.clone(),
        }
    };

    let mut guard = mgr.inner.lock().map_err(|_| "lock poisoned")?;
    *guard = Some(HostedSession {
        url,
        port: actual_port,
        stop,
        state,
    });
    Ok(status)
}

#[tauri::command]
pub fn host_studio_session(
    mgr: tauri::State<'_, StudioManager>,
    name: String,
    document_name: String,
    author: String,
    port: Option<u16>,
    bind_lan: Option<bool>,
    initial_markups: Vec<Markup>,
) -> Result<StudioStatus, String> {
    host_studio_session_inner(&mgr, name, document_name, author, port, bind_lan, initial_markups)
}

pub fn stop_inner(mgr: &StudioManager) {
    if let Ok(mut guard) = mgr.inner.lock() {
        if let Some(h) = guard.take() {
            h.stop.store(true, Ordering::Relaxed);
            let _ = TcpStream::connect(("127.0.0.1", h.port));
        }
    }
}

#[tauri::command]
pub fn stop_studio_session(mgr: tauri::State<'_, StudioManager>) -> Result<(), String> {
    stop_inner(&mgr);
    Ok(())
}

#[tauri::command]
pub fn studio_status(mgr: tauri::State<'_, StudioManager>) -> Result<StudioStatus, String> {
    let guard = mgr.inner.lock().map_err(|_| "lock poisoned")?;
    let Some(h) = guard.as_ref() else {
        return Ok(StudioStatus {
            hosting: false,
            url: None,
            session_id: None,
            token: None,
            revision: 0,
            participants: Vec::new(),
            markup_count: 0,
            activity: Vec::new(),
        });
    };
    let st = h.state.lock().map_err(|_| "lock poisoned")?;
    Ok(StudioStatus {
        hosting: true,
        url: Some(h.url.clone()),
        session_id: Some(st.session_id.clone()),
        token: Some(st.token.clone()),
        revision: st.revision,
        participants: st.participants.clone(),
        markup_count: st.markups.len(),
        activity: st.activity.clone(),
    })
}

/// Sync directly with a hosted session (local or remote over HTTP) using raw TcpStream
/// so no HTTP client crate is needed.
#[tauri::command]
pub async fn sync_studio_session(
    url: String,
    token: String,
    author: String,
    markups: Vec<Markup>,
    deleted_ids: Vec<String>,
    message: Option<String>,
) -> Result<SyncResponse, String> {
    crate::pdf::run_blocking(move || sync_studio_session_sync(url, token, author, markups, deleted_ids, message)).await
}

fn sync_studio_session_sync(
    url: String,
    token: String,
    author: String,
    markups: Vec<Markup>,
    deleted_ids: Vec<String>,
    message: Option<String>,
) -> Result<SyncResponse, String> {
    let stripped = url
        .trim()
        .strip_prefix("http://")
        .ok_or("session URL must start with http://")?;
    let addr = stripped.split('/').next().ok_or("invalid session URL")?;
    let mut stream = TcpStream::connect(addr).map_err(|e| format!("connect {addr}: {e}"))?;
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));

    let payload = serde_json::json!({
        "author": author,
        "markups": markups,
        "deletedIds": deleted_ids,
        "message": message,
    })
    .to_string();

    let req = format!(
        "POST /sync HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nX-Studio-Token: {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(req.as_bytes()).map_err(|e| format!("send: {e}"))?;

    let mut resp_bytes = Vec::new();
    stream.read_to_end(&mut resp_bytes).map_err(|e| format!("read: {e}"))?;
    let header_end = resp_bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("malformed HTTP response")?;
    let hdr = String::from_utf8_lossy(&resp_bytes[..header_end]);
    let status_line = hdr.lines().next().unwrap_or("");
    let body = &resp_bytes[header_end + 4..];
    if !status_line.contains("200") {
        return Err(format!("session server returned {status_line}: {}", String::from_utf8_lossy(body)));
    }
    serde_json::from_slice(body).map_err(|e| format!("parse sync response: {e}"))
}
