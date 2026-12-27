//! Multi-provider LLM API client & Local Subscription CLI Agent runner for
//! the in-app foenixPDF AI Agent sidebar.
//!
//! Why API calls run in Rust instead of WebView `fetch()`:
//! - Tauri's CSP restricts `connect-src`, and Anthropic/xAI/custom APIs block
//!   browser CORS requests from `tauri://localhost`.
//! - Rust HTTP via `reqwest` (rustls) works identically on macOS, Linux, and
//!   Windows with zero CORS/CSP issues.
//!
//! Why Local Subscription CLI Agents stage a working PDF copy:
//! - Users on Claude Pro/Max, ChatGPT Plus/Pro (Codex), Google AI (Gemini CLI),
//!   Antigravity (`agy`), or OpenCode can use their existing subscription
//!   without paying API credits.
//! - Staging the currently open document (with live unsaved markups) into a
//!   temp working PDF ensures the CLI never silently overwrites the user's file
//!   on disk — when the CLI finishes, we read back `<foenix:Data>` and apply
//!   the markup diff live into the open document with normal Undo/Redo.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;

use crate::agent_tools::{next_markup_id, AGENT_GUIDE_MD};
use crate::model::{Markup, SavePayload};
use crate::pdf::{extract_foenix_data_impl, save_pdf_sync};
use crate::render;

/// Tracks active local CLI child processes so the user can hit Stop at any time.
#[derive(Default)]
pub struct AgentProcessManager {
    pids: Mutex<HashMap<String, u32>>,
}

impl AgentProcessManager {
    fn register(&self, run_id: &str, pid: u32) {
        if let Ok(mut g) = self.pids.lock() {
            g.insert(run_id.to_string(), pid);
        }
    }

    fn unregister(&self, run_id: &str) {
        if let Ok(mut g) = self.pids.lock() {
            g.remove(run_id);
        }
    }

    fn kill(&self, run_id: &str) -> bool {
        let pid = self.pids.lock().ok().and_then(|mut g| g.remove(run_id));
        let Some(pid) = pid else { return false };
        kill_pid(pid);
        true
    }
}

#[cfg(unix)]
fn kill_pid(pid: u32) {
    // Kill the entire process group (child + any spawned MCP/shell descendants)
    // so orphaned children cannot keep stdout/stderr pipes open after Stop.
    let pg = format!("-{pid}");
    let _ = Command::new("kill")
        .args(["-TERM", "--", &pg])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    std::thread::sleep(Duration::from_millis(120));
    let _ = Command::new("kill")
        .args(["-KILL", "--", &pg])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(windows)]
fn kill_pid(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .status();
}

// =============================================================================
// Normalized LLM Turn Types (Frontend <-> Rust <-> Provider Wire Formats)
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentImagePart {
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thought_signature: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurnMessage {
    /// `"user"` | `"assistant"` | `"tool"`
    pub role: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub images: Vec<AgentImagePart>,
    #[serde(default)]
    pub tool_calls: Vec<AgentToolCall>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProviderConfig {
    /// `"google"` | `"anthropic"` | `"openai"` | `"grok"` | `"openrouter"` | `"custom"`
    pub provider: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelOption {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLlmRequest {
    pub config: AgentProviderConfig,
    pub system_prompt: String,
    pub messages: Vec<AgentTurnMessage>,
    /// MCP-style tool schemas (`name`, `description`, `inputSchema`).
    #[serde(default)]
    pub tools: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLlmResponse {
    pub text: String,
    pub tool_calls: Vec<AgentToolCall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .user_agent(format!("foenixPDF/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("http client init: {e}"))
}

// =============================================================================
// Schema helper for Google Gemini (rejects unsupported JSON Schema keywords)
// =============================================================================

fn sanitize_gemini_schema(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, val) in map {
                match k.as_str() {
                    "additionalProperties" | "$schema" | "default" | "minimum" | "maximum" => continue,
                    "type" => {
                        if let Some(arr) = val.as_array() {
                            // Gemini does not accept JSON Schema type unions like ["string", "null"]
                            let primary = arr
                                .iter()
                                .filter_map(|t| t.as_str())
                                .find(|t| *t != "null")
                                .unwrap_or("string");
                            out.insert("type".into(), json!(primary));
                            if arr.iter().any(|t| t.as_str() == Some("null")) {
                                out.insert("nullable".into(), json!(true));
                            }
                        } else {
                            out.insert(k.clone(), val.clone());
                        }
                    }
                    "properties" => {
                        if let Some(props) = val.as_object() {
                            let mut cleaned = serde_json::Map::new();
                            for (pk, pv) in props {
                                cleaned.insert(pk.clone(), sanitize_gemini_schema(pv));
                            }
                            out.insert("properties".into(), Value::Object(cleaned));
                        }
                    }
                    "items" => {
                        out.insert("items".into(), sanitize_gemini_schema(val));
                    }
                    _ => {
                        out.insert(k.clone(), sanitize_gemini_schema(val));
                    }
                }
            }
            // Gemini rejects `type: "array"` without `items`
            if out.get("type").and_then(|t| t.as_str()) == Some("array") && !out.contains_key("items") {
                out.insert("items".into(), json!({ "type": "string" }));
            }
            // Gemini rejects `type: "object"` with empty or missing `properties`
            if out.get("type").and_then(|t| t.as_str()) == Some("object") {
                let empty_props = out
                    .get("properties")
                    .and_then(|p| p.as_object())
                    .map(|m| m.is_empty())
                    .unwrap_or(true);
                if empty_props {
                    let desc = out
                        .get("description")
                        .and_then(|d| d.as_str())
                        .map(|d| format!("{d} (JSON object string)"))
                        .unwrap_or_else(|| "JSON object string".into());
                    out.clear();
                    out.insert("type".into(), json!("string"));
                    out.insert("description".into(), json!(desc));
                }
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(sanitize_gemini_schema).collect()),
        other => other.clone(),
    }
}

// =============================================================================
// Wire Adapters: OpenAI-compatible (OpenAI, Grok, OpenRouter, Custom/Local),
// Anthropic Claude, and Google Gemini
// =============================================================================

/// Trim any leading `"assistant"` or orphaned `"tool"` messages so every
/// provider receives a valid conversation beginning with a `"user"` turn
/// (prevents HTTP 400 on Anthropic/Gemini/OpenAI when history starts mid-turn).
fn trim_leading_to_user(messages: &[AgentTurnMessage]) -> &[AgentTurnMessage] {
    match messages.iter().position(|m| m.role == "user") {
        Some(idx) => &messages[idx..],
        None => &[],
    }
}

async fn call_openai_compat(req: &AgentLlmRequest) -> Result<AgentLlmResponse, String> {
    let prov = req.config.provider.to_lowercase();
    if prov != "custom" && req.config.api_key.trim().is_empty() {
        return Err(format!("{} API key is required", req.config.provider));
    }
    let default_base = match prov.as_str() {
        "grok" | "xai" => "https://api.x.ai/v1",
        "openrouter" => "https://openrouter.ai/api/v1",
        "custom" => "http://localhost:11434/v1",
        _ => "https://api.openai.com/v1",
    };
    let base = req
        .config
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_base)
        .trim_end_matches('/');
    let url = if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    };

    let mut wire_msgs: Vec<Value> = Vec::new();
    if !req.system_prompt.trim().is_empty() {
        wire_msgs.push(json!({ "role": "system", "content": req.system_prompt }));
    }

    // Collect deferred images attached to `tool` results and emit them in a
    // following `user` message (OpenAI Chat Completions rejects image_url in tool role).
    let mut deferred_tool_images: Vec<AgentImagePart> = Vec::new();
    let flush_tool_images = |msgs: &mut Vec<Value>, imgs: &mut Vec<AgentImagePart>| {
        if imgs.is_empty() {
            return;
        }
        let mut parts = vec![json!({
            "type": "text",
            "text": "Rendered PDF page/region image(s) from the preceding render_page tool call (coordinates in view-space PDF points):"
        })];
        for img in imgs.drain(..) {
            parts.push(json!({
                "type": "image_url",
                "image_url": {
                    "url": format!("data:{};base64,{}", img.mime_type, img.data_base64)
                }
            }));
        }
        msgs.push(json!({ "role": "user", "content": parts }));
    };

    for m in trim_leading_to_user(&req.messages) {
        if m.role != "tool" {
            flush_tool_images(&mut wire_msgs, &mut deferred_tool_images);
        }
        match m.role.as_str() {
            "user" => {
                if m.images.is_empty() {
                    wire_msgs.push(json!({ "role": "user", "content": m.text }));
                } else {
                    let mut parts = Vec::new();
                    if !m.text.is_empty() {
                        parts.push(json!({ "type": "text", "text": m.text }));
                    }
                    for img in &m.images {
                        parts.push(json!({
                            "type": "image_url",
                            "image_url": {
                                "url": format!("data:{};base64,{}", img.mime_type, img.data_base64)
                            }
                        }));
                    }
                    wire_msgs.push(json!({ "role": "user", "content": parts }));
                }
            }
            "assistant" => {
                let mut msg = json!({
                    "role": "assistant",
                    "content": if m.text.is_empty() && !m.tool_calls.is_empty() { Value::Null } else { json!(m.text) }
                });
                if !m.tool_calls.is_empty() {
                    let tcs: Vec<Value> = m
                        .tool_calls
                        .iter()
                        .map(|tc| {
                            json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.name,
                                    "arguments": serde_json::to_string(&tc.arguments).unwrap_or_else(|_| "{}".into())
                                }
                            })
                        })
                        .collect();
                    msg["tool_calls"] = json!(tcs);
                }
                wire_msgs.push(msg);
            }
            "tool" => {
                wire_msgs.push(json!({
                    "role": "tool",
                    "tool_call_id": m.tool_call_id.clone().unwrap_or_default(),
                    "content": m.text
                }));
                deferred_tool_images.extend(m.images.iter().cloned());
            }
            _ => {}
        }
    }
    flush_tool_images(&mut wire_msgs, &mut deferred_tool_images);

    let mut body = json!({
        "model": req.config.model,
        "messages": wire_msgs,
    });
    if !req.tools.is_empty() {
        let oai_tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t["name"],
                        "description": t["description"],
                        "parameters": t["inputSchema"]
                    }
                })
            })
            .collect();
        body["tools"] = json!(oai_tools);
        body["tool_choice"] = json!("auto");
    }

    let client = http_client()?;
    let mut rb = client.post(&url).json(&body);
    if !req.config.api_key.trim().is_empty() {
        rb = rb.bearer_auth(req.config.api_key.trim());
    }
    if req.config.provider == "openrouter" {
        rb = rb
            .header("HTTP-Referer", "https://foenixpdf.local")
            .header("X-Title", "foenixPDF");
    }

    let resp = rb.send().await.map_err(|e| format!("request to {url} failed: {e}"))?;
    let status = resp.status();
    let txt = resp.text().await.map_err(|e| format!("read response: {e}"))?;
    if !status.is_success() {
        return Err(format!("HTTP {} from {}: {}", status.as_u16(), req.config.provider, truncate_err(&txt)));
    }
    let v: Value = serde_json::from_str(&txt)
        .map_err(|e| format!("invalid JSON from {}: {e} ({})", req.config.provider, truncate_err(&txt)))?;

    let choice = v
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .ok_or_else(|| format!("empty choices in response: {}", truncate_err(&txt)))?;
    let msg = choice.get("message").unwrap_or(&Value::Null);
    let content = match msg.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    let mut tool_calls = Vec::new();
    if let Some(tcs) = msg.get("tool_calls").and_then(|t| t.as_array()) {
        for tc in tcs {
            let id = tc
                .get("id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(next_markup_id);
            let func = tc.get("function").unwrap_or(&Value::Null);
            let name = func.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let arguments = match func.get("arguments") {
                Some(Value::String(s)) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| json!({})),
                Some(v @ Value::Object(_)) => v.clone(),
                _ => json!({}),
            };
            if !name.is_empty() {
                tool_calls.push(AgentToolCall {
                    id,
                    name,
                    arguments,
                    thought_signature: None,
                });
            }
        }
    }
    let stop_reason = choice
        .get("finish_reason")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Ok(AgentLlmResponse {
        text: content,
        tool_calls,
        stop_reason,
    })
}

async fn call_anthropic(req: &AgentLlmRequest) -> Result<AgentLlmResponse, String> {
    if req.config.api_key.trim().is_empty() {
        return Err("Anthropic API key is required".into());
    }
    let base = req
        .config
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://api.anthropic.com")
        .trim_end_matches('/');
    let url = if base.ends_with("/messages") {
        base.to_string()
    } else if base.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    };

    let mut wire_msgs: Vec<Value> = Vec::new();
    let mut pending_tool_results: Vec<Value> = Vec::new();

    let push_merged = |msgs: &mut Vec<Value>, role: &str, mut blocks: Vec<Value>| {
        if blocks.is_empty() {
            return;
        }
        if let Some(last) = msgs.last_mut() {
            if last.get("role").and_then(|r| r.as_str()) == Some(role) {
                if let Some(arr) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                    arr.append(&mut blocks);
                    return;
                }
            }
        }
        msgs.push(json!({ "role": role, "content": blocks }));
    };

    let flush_tool_results = |msgs: &mut Vec<Value>, results: &mut Vec<Value>| {
        if !results.is_empty() {
            let blocks = std::mem::take(results);
            push_merged(msgs, "user", blocks);
        }
    };

    for m in trim_leading_to_user(&req.messages) {
        if m.role != "tool" {
            flush_tool_results(&mut wire_msgs, &mut pending_tool_results);
        }
        match m.role.as_str() {
            "user" => {
                let mut blocks = Vec::new();
                for img in &m.images {
                    blocks.push(json!({
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": img.mime_type,
                            "data": img.data_base64
                        }
                    }));
                }
                if !m.text.is_empty() {
                    blocks.push(json!({ "type": "text", "text": m.text }));
                } else if blocks.is_empty() {
                    blocks.push(json!({ "type": "text", "text": " " }));
                }
                push_merged(&mut wire_msgs, "user", blocks);
            }
            "assistant" => {
                let mut blocks = Vec::new();
                if !m.text.is_empty() {
                    blocks.push(json!({ "type": "text", "text": m.text }));
                }
                for tc in &m.tool_calls {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": tc.id,
                        "name": tc.name,
                        "input": tc.arguments
                    }));
                }
                push_merged(&mut wire_msgs, "assistant", blocks);
            }
            "tool" => {
                let mut content_blocks = Vec::new();
                for img in &m.images {
                    content_blocks.push(json!({
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": img.mime_type,
                            "data": img.data_base64
                        }
                    }));
                }
                let text_body = if m.text.is_empty() { "{}" } else { m.text.as_str() };
                content_blocks.push(json!({ "type": "text", "text": text_body }));
                pending_tool_results.push(json!({
                    "type": "tool_result",
                    "tool_use_id": m.tool_call_id.clone().unwrap_or_default(),
                    "content": content_blocks
                }));
            }
            _ => {}
        }
    }
    flush_tool_results(&mut wire_msgs, &mut pending_tool_results);

    // Anthropic requires the conversation to begin with a "user" message.
    while wire_msgs
        .first()
        .and_then(|m| m.get("role"))
        .and_then(|r| r.as_str())
        .is_some_and(|r| r != "user")
    {
        wire_msgs.remove(0);
    }

    let mut body = json!({
        "model": req.config.model,
        "max_tokens": 8192,
        "messages": wire_msgs,
    });
    if !req.system_prompt.trim().is_empty() {
        body["system"] = json!(req.system_prompt);
    }
    if !req.tools.is_empty() {
        let claude_tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t["name"],
                    "description": t["description"],
                    "input_schema": t["inputSchema"]
                })
            })
            .collect();
        body["tools"] = json!(claude_tools);
    }

    let client = http_client()?;
    let resp = client
        .post(&url)
        .header("x-api-key", req.config.api_key.trim())
        .header("anthropic-version", "2023-06-01")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("request to Anthropic failed: {e}"))?;
    let status = resp.status();
    let txt = resp.text().await.map_err(|e| format!("read response: {e}"))?;
    if !status.is_success() {
        return Err(format!("HTTP {} from Anthropic: {}", status.as_u16(), truncate_err(&txt)));
    }
    let v: Value = serde_json::from_str(&txt)
        .map_err(|e| format!("invalid JSON from Anthropic: {e}"))?;

    let mut texts = Vec::new();
    let mut tool_calls = Vec::new();
    if let Some(blocks) = v.get("content").and_then(|c| c.as_array()) {
        for b in blocks {
            match b.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                "text" => {
                    if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                        texts.push(t.to_string());
                    }
                }
                "tool_use" => {
                    let id = b
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(next_markup_id);
                    let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let arguments = b.get("input").cloned().unwrap_or_else(|| json!({}));
                    if !name.is_empty() {
                        tool_calls.push(AgentToolCall {
                            id,
                            name,
                            arguments,
                            thought_signature: None,
                        });
                    }
                }
                _ => {}
            }
        }
    }
    let stop_reason = v
        .get("stop_reason")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Ok(AgentLlmResponse {
        text: texts.join("\n"),
        tool_calls,
        stop_reason,
    })
}

async fn call_google_gemini(req: &AgentLlmRequest) -> Result<AgentLlmResponse, String> {
    if req.config.api_key.trim().is_empty() {
        return Err("Google Gemini API key is required".into());
    }
    let base = req
        .config
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://generativelanguage.googleapis.com/v1beta")
        .trim_end_matches('/')
        .trim_end_matches("/models");
    let model = req.config.model.trim().trim_start_matches("models/");
    let url = format!("{base}/models/{model}:generateContent");

    let mut contents: Vec<Value> = Vec::new();
    let mut pending_fn_parts: Vec<Value> = Vec::new();
    let mut pending_fn_images: Vec<Value> = Vec::new();

    let push_gemini_merged = |out: &mut Vec<Value>, role: &str, mut parts: Vec<Value>| {
        if parts.is_empty() {
            return;
        }
        if let Some(last) = out.last_mut() {
            if last.get("role").and_then(|r| r.as_str()) == Some(role) {
                if let Some(arr) = last.get_mut("parts").and_then(|p| p.as_array_mut()) {
                    arr.append(&mut parts);
                    return;
                }
            }
        }
        out.push(json!({ "role": role, "parts": parts }));
    };

    let flush_fn_parts = |out: &mut Vec<Value>, fn_parts: &mut Vec<Value>, img_parts: &mut Vec<Value>| {
        if !fn_parts.is_empty() || !img_parts.is_empty() {
            let mut combined = std::mem::take(fn_parts);
            combined.append(img_parts);
            push_gemini_merged(out, "user", combined);
        }
    };

    for m in trim_leading_to_user(&req.messages) {
        if m.role != "tool" {
            flush_fn_parts(&mut contents, &mut pending_fn_parts, &mut pending_fn_images);
        }
        match m.role.as_str() {
            "user" => {
                let mut parts = Vec::new();
                if !m.text.is_empty() {
                    parts.push(json!({ "text": m.text }));
                }
                for img in &m.images {
                    parts.push(json!({
                        "inlineData": {
                            "mimeType": img.mime_type,
                            "data": img.data_base64
                        }
                    }));
                }
                push_gemini_merged(&mut contents, "user", parts);
            }
            "assistant" => {
                let mut parts = Vec::new();
                if !m.text.is_empty() {
                    parts.push(json!({ "text": m.text }));
                }
                for tc in &m.tool_calls {
                    let mut p = json!({
                        "functionCall": {
                            "name": tc.name,
                            "args": tc.arguments
                        }
                    });
                    if let Some(sig) = &tc.thought_signature {
                        p["thoughtSignature"] = json!(sig);
                    }
                    parts.push(p);
                }
                push_gemini_merged(&mut contents, "model", parts);
            }
            "tool" => {
                let parsed_resp: Value = serde_json::from_str(&m.text)
                    .unwrap_or_else(|_| json!({ "output": m.text }));
                let resp_obj = if parsed_resp.is_object() {
                    parsed_resp
                } else {
                    json!({ "result": parsed_resp })
                };
                pending_fn_parts.push(json!({
                    "functionResponse": {
                        "name": m.tool_name.clone().unwrap_or_else(|| "tool".into()),
                        "response": resp_obj
                    }
                }));
                for img in &m.images {
                    pending_fn_images.push(json!({
                        "inlineData": {
                            "mimeType": img.mime_type,
                            "data": img.data_base64
                        }
                    }));
                }
            }
            _ => {}
        }
    }
    flush_fn_parts(&mut contents, &mut pending_fn_parts, &mut pending_fn_images);

    // Gemini requires multiturn conversations to start with a "user" role.
    while contents
        .first()
        .and_then(|c| c.get("role"))
        .and_then(|r| r.as_str())
        .is_some_and(|r| r != "user")
    {
        contents.remove(0);
    }

    let mut body = json!({ "contents": contents });
    if !req.system_prompt.trim().is_empty() {
        body["systemInstruction"] = json!({
            "parts": [{ "text": req.system_prompt }]
        });
    }
    if !req.tools.is_empty() {
        let decls: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut decl = json!({
                    "name": t["name"],
                    "description": t["description"],
                });
                let has_props = t
                    .get("inputSchema")
                    .and_then(|s| s.get("properties"))
                    .and_then(|p| p.as_object())
                    .map(|m| !m.is_empty())
                    .unwrap_or(false);
                if has_props {
                    decl["parameters"] = sanitize_gemini_schema(&t["inputSchema"]);
                }
                decl
            })
            .collect();
        body["tools"] = json!([{ "functionDeclarations": decls }]);
    }

    let client = http_client()?;
    let resp = client
        .post(&url)
        .header("x-goog-api-key", req.config.api_key.trim())
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("request to Google Gemini failed: {e}"))?;
    let status = resp.status();
    let txt = resp.text().await.map_err(|e| format!("read response: {e}"))?;
    if !status.is_success() {
        return Err(format!("HTTP {} from Google Gemini: {}", status.as_u16(), truncate_err(&txt)));
    }
    let v: Value = serde_json::from_str(&txt)
        .map_err(|e| format!("invalid JSON from Google Gemini: {e}"))?;

    let cand = match v
        .get("candidates")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
    {
        Some(c) => c,
        None => {
            if let Some(reason) = v
                .get("promptFeedback")
                .and_then(|pf| pf.get("blockReason"))
                .and_then(|r| r.as_str())
            {
                return Ok(AgentLlmResponse {
                    text: format!("Prompt was blocked by Google Gemini (blockReason: {reason})."),
                    tool_calls: Vec::new(),
                    stop_reason: Some(reason.to_string()),
                });
            }
            return Err(format!("no candidates from Google Gemini: {}", truncate_err(&txt)));
        }
    };

    let mut texts = Vec::new();
    let mut tool_calls = Vec::new();
    if let Some(parts) = cand
        .get("content")
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
    {
        for p in parts {
            // Skip internal thought text parts when Gemini thinking mode returns them
            if p.get("thought").and_then(|t| t.as_bool()) == Some(true) {
                continue;
            }
            if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                texts.push(t.to_string());
            }
            if let Some(fc) = p.get("functionCall") {
                let name = fc.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let arguments = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                let thought_signature = p
                    .get("thoughtSignature")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                if !name.is_empty() {
                    tool_calls.push(AgentToolCall {
                        id: next_markup_id(),
                        name,
                        arguments,
                        thought_signature,
                    });
                }
            }
        }
    }
    let stop_reason = cand
        .get("finishReason")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let mut joined = texts.join("\n");
    if joined.is_empty() && tool_calls.is_empty() {
        if let Some(reason) = &stop_reason {
            if reason != "STOP" {
                joined = format!("Model stopped without output (finishReason: {reason}).");
            }
        }
    }

    Ok(AgentLlmResponse {
        text: joined,
        tool_calls,
        stop_reason,
    })
}

fn truncate_err(s: &str) -> String {
    const MAX: usize = 600;
    if s.len() <= MAX {
        s.to_string()
    } else {
        let mut i = MAX;
        while i > 0 && !s.is_char_boundary(i) {
            i -= 1;
        }
        format!("{}…", &s[..i])
    }
}

/// Execute one LLM completion turn against Google, Claude, OpenAI, Grok,
/// OpenRouter, or any Custom OpenAI-compatible provider.
#[tauri::command]
pub async fn agent_llm_turn(request: AgentLlmRequest) -> Result<AgentLlmResponse, String> {
    match request.config.provider.to_lowercase().as_str() {
        "google" | "gemini" => call_google_gemini(&request).await,
        "anthropic" | "claude" => call_anthropic(&request).await,
        "openai" | "grok" | "xai" | "openrouter" | "custom" => call_openai_compat(&request).await,
        other => Err(format!("unsupported provider: '{other}'")),
    }
}

/// Quick connection test for an API provider (sends a minimal ping turn).
#[tauri::command]
pub async fn agent_test_provider(config: AgentProviderConfig) -> Result<Value, String> {
    let req = AgentLlmRequest {
        config: config.clone(),
        system_prompt: "Reply with exactly OK.".into(),
        messages: vec![AgentTurnMessage {
            role: "user".into(),
            text: "Reply with OK.".into(),
            images: Vec::new(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            tool_name: None,
        }],
        tools: Vec::new(),
    };
    let resp = agent_llm_turn(req).await?;
    Ok(json!({
        "ok": true,
        "provider": config.provider,
        "model": config.model,
        "reply": resp.text.trim(),
    }))
}

fn is_non_chat_model_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    [
        "embedding",
        "embed-",
        "whisper",
        "tts-",
        "-tts",
        "dall-e",
        "moderation",
        "babbage",
        "davinci",
        "transcribe",
        "realtime",
        "sora",
        "imagen",
        "imagine-image",
        "imagine-video",
        "veo-",
        "lyria",
        "aqa",
        "audio-preview",
        "computer-use",
        "decision-",
        "robotics-",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Extract the highest `(major, minor)` version pair appearing inside a model ID
/// (e.g. `"gemini-4-neon"` -> `(4, 0)`, `"gemini-3.8-flash"` -> `(3, 8)`,
/// `"claude-opus-5-6"` -> `(5, 6)`, `"gpt-6.3-astra"` -> `(6, 3)`).
/// Avoids hardcoding specific generations so future releases sort to the top automatically.
fn extract_version_tuple(id: &str) -> (u32, u32) {
    let bytes = id.as_bytes();
    let mut best = (0u32, 0u32);
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            // Ignore 4-digit years / 8-digit datestamps like 20260501 or 0309
            let len = i - start;
            if len <= 2 {
                let major: u32 = id[start..i].parse().unwrap_or(0);
                let mut minor = 0u32;
                if i + 1 < bytes.len() && (bytes[i] == b'.' || bytes[i] == b'-') && bytes[i + 1].is_ascii_digit() {
                    let mstart = i + 1;
                    let mut mend = mstart;
                    while mend < bytes.len() && bytes[mend].is_ascii_digit() {
                        mend += 1;
                    }
                    if mend - mstart <= 2 {
                        minor = id[mstart..mend].parse().unwrap_or(0);
                        i = mend;
                    }
                }
                if (major, minor) > best {
                    best = (major, minor);
                }
            }
        } else {
            i += 1;
        }
    }
    best
}

fn parse_google_models_response(v: &Value) -> Vec<ProviderModelOption> {
    let mut out = Vec::new();
    let Some(arr) = v.get("models").and_then(|m| m.as_array()) else {
        return out;
    };
    let mut seen = std::collections::HashSet::new();
    for item in arr {
        let supports_gen = item
            .get("supportedGenerationMethods")
            .and_then(|m| m.as_array())
            .map(|methods| methods.iter().any(|m| m.as_str() == Some("generateContent")))
            .unwrap_or(false);
        if !supports_gen {
            continue;
        }
        let Some(raw_name) = item.get("name").and_then(|n| n.as_str()) else {
            continue;
        };
        let id = raw_name.trim().trim_start_matches("models/").to_string();
        if id.is_empty() || is_non_chat_model_id(&id) || !seen.insert(id.clone()) {
            continue;
        }
        let display = item
            .get("displayName")
            .and_then(|d| d.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&id);
        let label = if display.eq_ignore_ascii_case(&id) {
            id.clone()
        } else {
            format!("{display} ({id})")
        };
        out.push(ProviderModelOption { id, label });
    }
    // Sort dynamically by parsed version descending so new generations always rise to the top.
    out.sort_by(|a, b| {
        let key = |id: &str| {
            let lower = id.to_ascii_lowercase();
            let is_gemini = lower.starts_with("gemini");
            let ver = extract_version_tuple(&lower);
            // Unversioned named Gemini aliases (e.g. `gemini-helium`, `gemini-pro-latest`)
            // sit alongside the highest numeric generation rather than sinking below legacy v1/v2.
            let eff_ver = if is_gemini && ver == (0, 0) { (99, 0) } else { ver };
            let is_dated = lower.contains("-00") || lower.contains("-exp-") || lower.contains("-202");
            (is_gemini, eff_ver, !is_dated)
        };
        key(&b.id).cmp(&key(&a.id)).then_with(|| a.id.cmp(&b.id))
    });
    out
}

fn parse_openai_or_anthropic_models_response(provider: &str, v: &Value) -> Vec<ProviderModelOption> {
    struct Entry {
        opt: ProviderModelOption,
        created_num: i64,
        created_str: String,
        orig_idx: usize,
    }
    let mut entries = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let items = v
        .get("data")
        .and_then(|d| d.as_array())
        .or_else(|| v.get("models").and_then(|m| m.as_array()));
    let Some(arr) = items else {
        return Vec::new();
    };
    for (idx, item) in arr.iter().enumerate() {
        let Some(id) = item
            .get("id")
            .or_else(|| item.get("name"))
            .and_then(|n| n.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if provider != "custom" && is_non_chat_model_id(id) {
            continue;
        }
        if !seen.insert(id.to_string()) {
            continue;
        }
        let display = item
            .get("display_name")
            .or_else(|| item.get("name"))
            .and_then(|d| d.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(id));
        let label = match display {
            Some(d) => format!("{d} ({id})"),
            None => id.to_string(),
        };
        let created_num = item.get("created").and_then(|c| c.as_i64()).unwrap_or(0);
        let created_str = item
            .get("created_at")
            .and_then(|c| c.as_str())
            .unwrap_or("")
            .to_string();
        entries.push(Entry {
            opt: ProviderModelOption {
                id: id.to_string(),
                label,
            },
            created_num,
            created_str,
            orig_idx: idx,
        });
    }

    if provider == "anthropic" || provider == "claude" {
        // Anthropic returns ISO `created_at` (newest-first); preserve descending order dynamically.
        entries.sort_by(|a, b| {
            b.created_str
                .cmp(&a.created_str)
                .then_with(|| extract_version_tuple(&b.opt.id).cmp(&extract_version_tuple(&a.opt.id)))
                .then_with(|| a.orig_idx.cmp(&b.orig_idx))
        });
    } else if provider == "openrouter" {
        // Group top frontier providers first, sorted newest-first by `created` timestamp & version.
        entries.sort_by(|a, b| {
            let fam_rank = |id: &str| -> u8 {
                if id.starts_with("anthropic/")
                    || id.starts_with("google/")
                    || id.starts_with("openai/")
                    || id.starts_with("x-ai/")
                {
                    0
                } else if id.starts_with("qwen/")
                    || id.starts_with("meta-llama/")
                    || id.starts_with("deepseek/")
                {
                    1
                } else {
                    2
                }
            };
            fam_rank(&a.opt.id)
                .cmp(&fam_rank(&b.opt.id))
                .then_with(|| b.created_num.cmp(&a.created_num))
                .then_with(|| extract_version_tuple(&b.opt.id).cmp(&extract_version_tuple(&a.opt.id)))
                .then_with(|| a.opt.id.cmp(&b.opt.id))
        });
        entries.truncate(250);
    } else if provider != "custom" {
        // OpenAI / Grok: sort dynamically by `created` timestamp descending, then parsed version descending.
        entries.sort_by(|a, b| {
            b.created_num
                .cmp(&a.created_num)
                .then_with(|| extract_version_tuple(&b.opt.id).cmp(&extract_version_tuple(&a.opt.id)))
                .then_with(|| a.opt.id.cmp(&b.opt.id))
        });
    }

    entries.into_iter().map(|e| e.opt).collect()
}

/// Fetch live available chat/vision models from the selected provider so users
/// always see the latest models from their account without hardcoded lists going stale.
#[tauri::command]
pub async fn agent_list_models(config: AgentProviderConfig) -> Result<Vec<ProviderModelOption>, String> {
    let prov = config.provider.to_lowercase();
    if prov != "custom" && prov != "openrouter" && config.api_key.trim().is_empty() {
        return Err(format!("Paste your {} API key first to load available models.", config.provider));
    }
    let client = http_client()?;
    let custom_base = config
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('/'));

    let (url, rb) = match prov.as_str() {
        "google" | "gemini" => {
            let base = custom_base
                .unwrap_or("https://generativelanguage.googleapis.com/v1beta")
                .trim_end_matches("/models");
            let url = format!("{base}/models?pageSize=100");
            let rb = client.get(&url).header("x-goog-api-key", config.api_key.trim());
            (url, rb)
        }
        "anthropic" | "claude" => {
            let base = custom_base
                .unwrap_or("https://api.anthropic.com")
                .trim_end_matches("/v1/messages")
                .trim_end_matches("/v1");
            let url = format!("{base}/v1/models?limit=100");
            let rb = client
                .get(&url)
                .header("x-api-key", config.api_key.trim())
                .header("anthropic-version", "2023-06-01");
            (url, rb)
        }
        "openai" | "grok" | "xai" | "openrouter" | "custom" => {
            let default_base = match prov.as_str() {
                "grok" | "xai" => "https://api.x.ai/v1",
                "openrouter" => "https://openrouter.ai/api/v1",
                "custom" => "http://localhost:11434/v1",
                _ => "https://api.openai.com/v1",
            };
            let base = custom_base
                .unwrap_or(default_base)
                .trim_end_matches("/chat/completions");
            let url = format!("{base}/models");
            let mut rb = client.get(&url);
            if !config.api_key.trim().is_empty() {
                rb = rb.bearer_auth(config.api_key.trim());
            }
            if prov == "openrouter" {
                rb = rb
                    .header("HTTP-Referer", "https://foenixpdf.local")
                    .header("X-Title", "foenixPDF");
            }
            (url, rb)
        }
        other => return Err(format!("unsupported provider: '{other}'")),
    };

    let resp = rb
        .send()
        .await
        .map_err(|e| format!("could not reach {url}: {e}"))?;
    let status = resp.status();
    let txt = resp.text().await.map_err(|e| format!("read response: {e}"))?;
    if !status.is_success() {
        return Err(format!("HTTP {} from {}: {}", status.as_u16(), config.provider, truncate_err(&txt)));
    }
    let v: Value = serde_json::from_str(&txt)
        .map_err(|e| format!("invalid JSON from {}: {e}", config.provider))?;

    let models = match prov.as_str() {
        "google" | "gemini" => parse_google_models_response(&v),
        _ => parse_openai_or_anthropic_models_response(&prov, &v),
    };
    if models.is_empty() {
        return Err("Provider returned no compatible chat/vision models.".into());
    }
    Ok(models)
}

// =============================================================================
// Local Subscription CLI Agent Detection & Runner
// =============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedCli {
    pub id: String,
    pub label: String,
    pub subscription_hint: String,
    pub binary_name: String,
    pub detected_path: Option<String>,
    pub available: bool,
    pub supports_mcp: bool,
}

fn extra_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(path_var) = std::env::var("PATH") {
        dirs.extend(std::env::split_paths(&path_var));
    }
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let h = PathBuf::from(&home);
        for rel in [
            ".local/bin",
            ".opencode/bin",
            ".npm-global/bin",
            ".cargo/bin",
            ".volta/bin",
            ".bun/bin",
            "bin",
        ] {
            dirs.push(h.join(rel));
        }
        #[cfg(target_os = "windows")]
        {
            if let Ok(appdata) = std::env::var("APPDATA") {
                dirs.push(PathBuf::from(appdata).join("npm"));
            }
            if let Ok(local) = std::env::var("LOCALAPPDATA") {
                dirs.push(PathBuf::from(&local).join("Programs"));
                dirs.push(PathBuf::from(local).join("Microsoft").join("WinGet").join("Links"));
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        for p in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            dirs.push(PathBuf::from(p));
        }
    }
    dirs
}

fn find_binary(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.is_absolute() && p.is_file() {
        return Some(p.to_path_buf());
    }
    #[cfg(target_os = "windows")]
    let candidates: Vec<String> = if name.ends_with(".exe") || name.ends_with(".cmd") {
        vec![name.to_string()]
    } else {
        vec![format!("{name}.exe"), format!("{name}.cmd"), format!("{name}.bat"), name.to_string()]
    };
    #[cfg(not(target_os = "windows"))]
    let candidates: Vec<String> = vec![name.to_string()];

    for dir in extra_search_dirs() {
        for c in &candidates {
            let full = dir.join(c);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

fn enriched_path_env() -> String {
    let mut dirs = extra_search_dirs();
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    std::env::join_paths(dirs)
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_else(|_| std::env::var("PATH").unwrap_or_default())
}

#[tauri::command]
pub fn agent_detect_clis() -> Vec<DetectedCli> {
    let specs = [
        ("claude", "Claude Code", "Claude Pro / Max subscription", "claude", true),
        ("gemini", "Gemini CLI", "Google AI / Gemini subscription", "gemini", false),
        ("codex", "Codex CLI", "ChatGPT Plus / Pro subscription", "codex", false),
        ("agy", "Antigravity CLI", "Google Antigravity", "agy", false),
        ("opencode", "OpenCode", "OpenCode multi-provider CLI", "opencode", false),
    ];
    specs
        .into_iter()
        .map(|(id, label, hint, bin, mcp)| {
            let found = find_binary(bin);
            DetectedCli {
                id: id.into(),
                label: label.into(),
                subscription_hint: hint.into(),
                binary_name: bin.into(),
                available: found.is_some(),
                detected_path: found.map(|p| p.to_string_lossy().into_owned()),
                supports_mcp: mcp,
            }
        })
        .collect()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCliAgentRequest {
    pub run_id: String,
    /// `"claude"` | `"gemini"` | `"codex"` | `"agy"` | `"opencode"` | `"custom"`
    pub cli_kind: String,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub extra_args: Option<String>,
    pub prompt: String,
    pub doc_name: String,
    pub current_page: u32,
    pub allow_edits: bool,
    pub author: String,
    pub default_layer: String,
    /// Open document's PDFium render key (preferred for grabbing live bytes) or disk path
    #[serde(default)]
    pub render_key: Option<String>,
    #[serde(default)]
    pub doc_path: Option<String>,
    /// Current in-memory SavePayload so the CLI sees unsaved markups too!
    pub payload: SavePayload,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCliAgentResponse {
    pub text: String,
    pub stderr: String,
    pub exit_code: i32,
    pub markups: Vec<Markup>,
    pub layers: Value,
    pub markups_changed: bool,
}

fn split_shell_args(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in raw.chars() {
        match (quote, ch) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => cur.push(c),
            (None, '\'' | '"') => quote = Some(ch),
            (None, c) if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            (None, c) => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Remove stale `run_*` staging directories left behind by a previous process crash (>24h old).
fn sweep_stale_work_dirs(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    let cutoff = Duration::from_secs(24 * 3600);
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let is_run = p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("run_"));
        if !is_run {
            continue;
        }
        let stale = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > cutoff);
        if stale {
            let _ = std::fs::remove_dir_all(&p);
        }
    }
}

/// Maximum prompt bytes placed directly into a CLI argv token so the combined
/// command line stays safely below Windows's 32,767-char `CreateProcessW` limit.
const MAX_INLINE_PROMPT_BYTES: usize = 12_000;

pub(crate) type ProgressCallback = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub(crate) fn run_cli_agent_blocking(
    proc_mgr: &AgentProcessManager,
    req: RunCliAgentRequest,
    on_progress: ProgressCallback,
) -> Result<RunCliAgentResponse, String> {
    // 1. Resolve CLI binary
    let bin_name = match req.cli_kind.as_str() {
        "claude" => "claude",
        "gemini" => "gemini",
        "codex" => "codex",
        "agy" => "agy",
        "opencode" => "opencode",
        _ => req
            .binary_path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or("custom CLI requires a binary path")?,
    };
    let bin_path = req
        .binary_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .and_then(find_binary)
        .or_else(|| find_binary(bin_name))
        .ok_or_else(|| {
            format!("Could not find CLI binary '{bin_name}'. Make sure it is installed and signed in.")
        })?;

    // 2. Stage a working copy of the currently open document inside an isolated per-run temp directory
    let mut safe_id: String = req
        .run_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    if safe_id.is_empty() {
        safe_id = next_markup_id();
    }
    let work_root = crate::app_data_dir().join("cache").join("agent-work");
    sweep_stale_work_dirs(&work_root);
    let work_dir = work_root.join(format!("run_{safe_id}"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::create_dir_all(&work_root).map_err(|e| format!("create agent work root: {e}"))?;
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(&work_dir)
            .map_err(|e| format!("create agent work dir: {e}"))?;
        let _ = std::fs::set_permissions(&work_dir, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(&work_dir).map_err(|e| format!("create agent work dir: {e}"))?;
    let _cleanup = TempDirGuard(work_dir.clone());
    let staged_pdf = work_dir.join("work.pdf");
    let mcp_cfg_path = work_dir.join("mcp.json");
    let guide_path = work_dir.join("FOENIXPDF_GUIDE.md");
    let request_path = work_dir.join("REQUEST.md");
    let staged_str = staged_pdf.to_string_lossy().into_owned();
    let guide_str = guide_path.to_string_lossy().into_owned();
    let request_str = request_path.to_string_lossy().into_owned();

    // Always write the full reference guide to work_dir so it never bloats argv
    std::fs::write(&guide_path, AGENT_GUIDE_MD)
        .map_err(|e| format!("write agent guide: {e}"))?;

    let source_bytes: Option<Vec<u8>> = req
        .render_key
        .as_deref()
        .and_then(|k| render::doc_bytes_blocking(k).ok())
        .map(|arc| (*arc).clone());

    if let Some(bytes) = source_bytes {
        save_pdf_sync(None, Some(bytes), staged_str.clone(), req.payload.clone(), false)?;
    } else if let Some(p) = req.doc_path.as_deref().filter(|s| !s.trim().is_empty()) {
        save_pdf_sync(Some(p.to_string()), None, staged_str.clone(), req.payload.clone(), false)?;
    } else {
        return Err("No open PDF bytes or path available for the CLI agent".into());
    }

    let before_json = serde_json::to_string(&req.payload.markups).unwrap_or_default();

    // 3. Build self-contained prompt pointing to the staged PDF and foenixPDF tools
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "foenixpdf".to_string());
    let edit_rule = if req.allow_edits {
        format!(
            "Markup editing is ENABLED. Use `add_markups`, `update_markups`, `delete_markups`, or `reply_to_markup` (or `\"{exe}\" agent add/update/delete/reply \"{staged_str}\" ...`) with author \"{}\" and layer \"{}\".",
            req.author, req.default_layer
        )
    } else {
        "Markup editing is DISABLED (read-only mode). Do NOT call add/update/delete/reply tools — only inspect and answer the user.".to_string()
    };

    let mcp_mode = req.cli_kind == "claude";
    let tool_hint = if mcp_mode {
        format!(
            "You have the `foenixpdf` MCP server connected with tools: `get_pdf_info`, `list_markups`, `get_page_text`, `search_text`, `render_page`, `add_markups`, `update_markups`, `delete_markups`, `reply_to_markup`, `get_agent_guide`. ALWAYS pass `\"path\": \"{staged_str}\"` to every foenixpdf tool call."
        )
    } else {
        format!(
            "Use the foenixPDF CLI binary at `\"{exe}\"` to inspect and mark up the PDF at `\"{staged_str}\"`:
- `\"{exe}\" agent info \"{staged_str}\"`
- `\"{exe}\" agent markups \"{staged_str}\"`
- `\"{exe}\" agent search \"{staged_str}\" \"<query>\"`
- `\"{exe}\" agent text \"{staged_str}\" --page <0-based>`
- `\"{exe}\" agent render \"{staged_str}\" --page <0-based> --out \"{}/page.png\"` (adds a PDF-point coordinate grid; supports `--rect x,y,w,h` to zoom in!)
- `\"{exe}\" agent add \"{staged_str}\" --author \"{}\" --layer \"{}\" --json '[...]'`
- `\"{exe}\" agent reply \"{staged_str}\" --id <id> --text \"...\" [--status \"...\"]`
- `\"{exe}\" agent update \"{staged_str}\" --json '[...]'`
- `\"{exe}\" agent delete \"{staged_str}\" --ids id1,id2`",
            work_dir.display(),
            req.author,
            req.default_layer
        )
    };

    let coord_summary = if mcp_mode {
        "Coordinates: view-space PDF points (1 pt = 1/72 in), origin top-left (0,0), X right, Y down, 0-based page index. Call `get_agent_guide` if you need full markup JSON schemas & best practices.".to_string()
    } else {
        format!(
            "Coordinates: view-space PDF points (1 pt = 1/72 in), origin top-left (0,0), X right, Y down, 0-based page index. Full markup schemas & best practices: `{guide_str}`."
        )
    };

    let full_prompt = format!(
        "You are assisting a user inside foenixPDF on document \"{}\" (currently viewing Page {} [0-based index {}]).\nTarget PDF file path: `{staged_str}`\n\n{tool_hint}\n\n{edit_rule}\n\n{coord_summary}\n\n--- USER REQUEST ---\n{}",
        req.doc_name,
        req.current_page + 1,
        req.current_page,
        req.prompt
    );

    let extra_raw = req.extra_args.as_deref().filter(|s| !s.trim().is_empty());
    let extra_tokens: Vec<String> = extra_raw.map(split_shell_args).unwrap_or_default();

    // When a non-stdin CLI receives a long prompt (multi-turn context or large user paste),
    // write the full request into `work_dir/REQUEST.md` so argv never nears Windows's 32 KB limit.
    let needs_request_file = (req.cli_kind != "claude" && full_prompt.len() > MAX_INLINE_PROMPT_BYTES)
        || extra_raw.is_some_and(|e| e.contains("{prompt_file}"));
    if needs_request_file {
        std::fs::write(&request_path, &full_prompt)
            .map_err(|e| format!("write request prompt file: {e}"))?;
    }
    let short_prompt = format!(
        "You are assisting a user inside foenixPDF on document \"{}\" (viewing Page {} [0-based index {}]). Target PDF: `{staged_str}`. The complete user request, prior thread context, and CLI commands are saved in `{request_str}` (markup schemas in `{guide_str}`). Read `{request_str}` first and complete the request. {edit_rule}",
        req.doc_name,
        req.current_page + 1,
        req.current_page,
    );
    let inline_prompt: &str = if full_prompt.len() > MAX_INLINE_PROMPT_BYTES {
        &short_prompt
    } else {
        &full_prompt
    };

    let mut cmd = Command::new(&bin_path);
    cmd.env("PATH", enriched_path_env());
    cmd.current_dir(&work_dir);
    let mut stdin_payload: Option<String> = None;

    match req.cli_kind.as_str() {
        "claude" => {
            let mcp_cfg = json!({
                "mcpServers": {
                    "foenixpdf": {
                        "command": exe,
                        "args": ["--mcp"]
                    }
                }
            });
            std::fs::write(&mcp_cfg_path, serde_json::to_string_pretty(&mcp_cfg).unwrap())
                .map_err(|e| format!("write mcp config: {e}"))?;
            let allowed = if req.allow_edits {
                "mcp__foenixpdf__get_pdf_info,mcp__foenixpdf__get_page_text,mcp__foenixpdf__search_text,mcp__foenixpdf__render_page,mcp__foenixpdf__list_markups,mcp__foenixpdf__add_markups,mcp__foenixpdf__update_markups,mcp__foenixpdf__delete_markups,mcp__foenixpdf__reply_to_markup,mcp__foenixpdf__get_agent_guide"
            } else {
                "mcp__foenixpdf__get_pdf_info,mcp__foenixpdf__get_page_text,mcp__foenixpdf__search_text,mcp__foenixpdf__render_page,mcp__foenixpdf__list_markups,mcp__foenixpdf__get_agent_guide"
            };
            cmd.args([
                "--mcp-config",
                &mcp_cfg_path.to_string_lossy(),
                "--strict-mcp-config",
                "--allowedTools",
                allowed,
                "--output-format",
                "text",
            ]);
            if !req.allow_edits {
                cmd.args([
                    "--disallowedTools",
                    "mcp__foenixpdf__add_markups,mcp__foenixpdf__update_markups,mcp__foenixpdf__delete_markups,mcp__foenixpdf__reply_to_markup",
                ]);
            }
            if let Some(m) = req.model.as_deref().filter(|s| !s.trim().is_empty()) {
                cmd.args(["--model", m.trim()]);
            }
            for tok in &extra_tokens {
                cmd.arg(tok);
            }
            // Claude Code's `-p`/`--print` reads piped stdin with zero argv length limit.
            cmd.arg("-p");
            stdin_payload = Some(full_prompt);
        }
        "gemini" => {
            cmd.arg("-y");
            if let Some(m) = req.model.as_deref().filter(|s| !s.trim().is_empty()) {
                cmd.args(["-m", m.trim()]);
            }
            for tok in &extra_tokens {
                cmd.arg(tok);
            }
            cmd.args(["-p", inline_prompt]);
        }
        "codex" => {
            cmd.args(["exec", "--skip-git-repo-check", "--sandbox", "workspace-write"]);
            if let Some(m) = req.model.as_deref().filter(|s| !s.trim().is_empty()) {
                cmd.args(["-m", m.trim()]);
            }
            for tok in &extra_tokens {
                cmd.arg(tok);
            }
            cmd.arg(inline_prompt);
        }
        "agy" => {
            // `agy`'s `--print` is a string flag (takes the prompt as its value).
            // Passing all other flags first and attaching `--print=<prompt>` avoids
            // `--print` consuming `--add-dir` or prompts starting with `-`.
            cmd.args([
                "--add-dir",
                &work_dir.to_string_lossy(),
                "--mode",
                "auto",
                "--output-format",
                "text",
            ]);
            if let Some(m) = req.model.as_deref().filter(|s| !s.trim().is_empty()) {
                cmd.args(["--model", m.trim()]);
            }
            for tok in &extra_tokens {
                cmd.arg(tok);
            }
            cmd.arg(format!("--print={inline_prompt}"));
        }
        "opencode" => {
            cmd.args(["run", "--auto", "--archived"]);
            if let Some(m) = req.model.as_deref().filter(|s| !s.trim().is_empty()) {
                cmd.args(["-m", m.trim()]);
            }
            if full_prompt.len() > MAX_INLINE_PROMPT_BYTES {
                cmd.args(["--file", &request_str]);
            }
            for tok in &extra_tokens {
                cmd.arg(tok);
            }
            cmd.arg(inline_prompt);
        }
        _ => {
            // Custom CLI: substitute {prompt}, {prompt_file}, {guide}, {pdf} in extra_args
            if let Some(extra) = extra_raw {
                let has_placeholder = extra.contains("{prompt}") || extra.contains("{prompt_file}");
                for tok in &extra_tokens {
                    cmd.arg(
                        tok.replace("{prompt}", inline_prompt)
                            .replace("{prompt_file}", &request_str)
                            .replace("{guide}", &guide_str)
                            .replace("{pdf}", &staged_str),
                    );
                }
                if !has_placeholder {
                    cmd.arg(inline_prompt);
                }
            } else {
                cmd.arg(inline_prompt);
            }
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    if stdin_payload.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch {}: {e}", bin_path.display()))?;
    let pid = child.id();
    proc_mgr.register(&req.run_id, pid);

    on_progress("status", &format!("Running {}…", req.cli_kind));

    let stdin_pipe = child.stdin.take();
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    // Drain stdout/stderr concurrently BEFORE feeding stdin so large prompts can never deadlock.
    let cb_out = Arc::clone(&on_progress);
    let t_out = std::thread::spawn(move || {
        let mut acc = String::new();
        if let Some(pipe) = stdout_pipe {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                if !acc.is_empty() {
                    acc.push('\n');
                }
                acc.push_str(&line);
                cb_out("stdout", &line);
            }
        }
        acc
    });

    let cb_err = Arc::clone(&on_progress);
    let t_err = std::thread::spawn(move || {
        let mut acc = String::new();
        if let Some(pipe) = stderr_pipe {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                if !acc.is_empty() {
                    acc.push('\n');
                }
                acc.push_str(&line);
                cb_err("stderr", &line);
            }
        }
        acc
    });

    let t_in = match (stdin_pipe, stdin_payload) {
        (Some(mut pipe), Some(data)) => Some(std::thread::spawn(move || {
            use std::io::Write;
            let _ = pipe.write_all(data.as_bytes());
            let _ = pipe.flush();
            drop(pipe);
        })),
        _ => None,
    };

    let status = child.wait().map_err(|e| format!("wait CLI: {e}"))?;
    proc_mgr.unregister(&req.run_id);

    if let Some(t) = t_in {
        let _ = t.join();
    }
    let stdout_text = t_out.join().unwrap_or_default();
    let stderr_text = t_err.join().unwrap_or_default();
    let exit_code = status.code().unwrap_or(-1);

    // 4. Read back `<foenix:Data>` from staged PDF ONLY when edits are allowed
    let (markups, layers, markups_changed) = if req.allow_edits {
        let after_payload = extract_foenix_data_impl(Some(staged_str), None)
            .ok()
            .flatten()
            .unwrap_or(req.payload);
        let after_json = serde_json::to_string(&after_payload.markups).unwrap_or_default();
        let changed = before_json != after_json;
        (after_payload.markups, after_payload.layers, changed)
    } else {
        (req.payload.markups, req.payload.layers, false)
    };

    Ok(RunCliAgentResponse {
        text: stdout_text.trim().to_string(),
        stderr: stderr_text.trim().to_string(),
        exit_code,
        markups,
        layers,
        markups_changed,
    })
}

/// Run a local subscription CLI agent against a staged working copy of the
/// currently open PDF, streaming progress events and returning updated markups
/// so the frontend applies them live with normal Undo/Redo.
#[tauri::command]
pub async fn agent_run_cli(
    app: tauri::AppHandle,
    req: RunCliAgentRequest,
) -> Result<RunCliAgentResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let proc_mgr = app.state::<AgentProcessManager>();
        let run_id = req.run_id.clone();
        let app_cb = app.clone();
        let cb: ProgressCallback = Arc::new(move |stream, line| {
            let _ = app_cb.emit(
                "agent-cli-progress",
                json!({ "runId": run_id, "stream": stream, "line": line }),
            );
        });
        run_cli_agent_blocking(&proc_mgr, req, cb)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn agent_cancel_cli(mgr: tauri::State<'_, AgentProcessManager>, run_id: String) -> bool {
    mgr.kill(&run_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gemini_schema_sanitizer_strips_unsupported_fields() {
        let raw = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "page": { "type": "integer", "minimum": 0, "maximum": 100 },
                "fillColor": { "type": ["string", "null"] }
            }
        });
        let cleaned = sanitize_gemini_schema(&raw);
        assert!(cleaned.get("additionalProperties").is_none());
        assert!(cleaned["properties"]["page"].get("minimum").is_none());
        assert_eq!(cleaned["properties"]["fillColor"]["type"], "string");
        assert_eq!(cleaned["properties"]["fillColor"]["nullable"], true);
    }

    #[test]
    fn shell_arg_splitter_preserves_quoted_strings() {
        let parts = split_shell_args("--flag \"hello world\" 'single quoted' bare");
        assert_eq!(parts, vec!["--flag", "hello world", "single quoted", "bare"]);
    }

    type CapturedHttpRequest = (String, HashMap<String, String>, Value);

    /// Tiny single-request mock HTTP server returning a fixed status/JSON body
    /// and capturing the raw HTTP request (path, lowercase headers, JSON body).
    fn spawn_mock_http(
        status: &str,
        response_body: Value,
    ) -> (String, std::sync::mpsc::Receiver<CapturedHttpRequest>) {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel();
        let status_s = status.to_string();
        let resp_str = response_body.to_string();

        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut hdr_end = None;
                let mut content_len = 0usize;
                while let Ok(n) = stream.read(&mut tmp) {
                    if n == 0 { break; }
                    buf.extend_from_slice(&tmp[..n]);
                    if hdr_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            hdr_end = Some(pos + 4);
                            for line in String::from_utf8_lossy(&buf[..pos]).lines() {
                                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                    if let Some(he) = hdr_end {
                        if buf.len() >= he + content_len { break; }
                    }
                }
                let he = hdr_end.unwrap_or(buf.len());
                let hdr_txt = String::from_utf8_lossy(&buf[..he]);
                let mut lines = hdr_txt.lines();
                let req_line = lines.next().unwrap_or("");
                let path = req_line.split_whitespace().nth(1).unwrap_or("/").to_string();
                let mut headers = HashMap::new();
                for l in lines {
                    if let Some((k, v)) = l.split_once(':') {
                        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                    }
                }
                let body_val = serde_json::from_slice::<Value>(&buf[he..buf.len().min(he + content_len)])
                    .unwrap_or(Value::Null);
                let _ = tx.send((path, headers, body_val));
                let http = format!(
                    "HTTP/1.1 {status_s}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_str}",
                    resp_str.len()
                );
                let _ = stream.write_all(http.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}"), rx)
    }

    #[test]
    fn wire_google_gemini_multimodal_tool_loop_and_thought_signature() {
        let (base_url, rx) = spawn_mock_http(
            "200 OK",
            json!({
                "candidates": [{
                    "finishReason": "STOP",
                    "content": {
                        "role": "model",
                        "parts": [
                            { "thought": true, "text": "internal chain of thought" },
                            { "text": "Checking markups now." },
                            {
                                "functionCall": { "name": "list_markups", "args": { "page": 0 } },
                                "thoughtSignature": "sig_abc123"
                            }
                        ]
                    }
                }]
            }),
        );

        let resp = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
                config: AgentProviderConfig {
                    provider: "google".into(),
                    api_key: "test-gemini-key".into(),
                    base_url: Some(base_url),
                    model: "gemini-2.5-pro".into(),
                },
                system_prompt: "You are a PDF reviewer.".into(),
                messages: vec![
                    // Two consecutive user turns to prove automatic role merging
                    AgentTurnMessage {
                        role: "user".into(),
                        text: "Earlier failed prompt".into(),
                        images: vec![],
                        tool_calls: vec![],
                        tool_call_id: None,
                        tool_name: None,
                    },
                    AgentTurnMessage {
                        role: "user".into(),
                        text: "Review page 1".into(),
                        images: vec![AgentImagePart { mime_type: "image/png".into(), data_base64: "AAAA".into() }],
                        tool_calls: vec![],
                        tool_call_id: None,
                        tool_name: None,
                    },
                ],
                tools: crate::agent_tools::tool_definitions(),
            }))
            .unwrap();

        assert_eq!(resp.text, "Checking markups now.");
        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(resp.tool_calls[0].name, "list_markups");
        assert_eq!(resp.tool_calls[0].thought_signature.as_deref(), Some("sig_abc123"));

        let (path, headers, body) = rx.recv().unwrap();
        assert_eq!(path, "/models/gemini-2.5-pro:generateContent");
        assert_eq!(headers.get("x-goog-api-key").map(String::as_str), Some("test-gemini-key"));
        // Consecutive user messages merged into 1 content entry with 3 parts (text, text, inlineData)
        assert_eq!(body["contents"].as_array().unwrap().len(), 1);
        assert_eq!(body["contents"][0]["parts"].as_array().unwrap().len(), 3);
        // Tool declarations must exist and have sanitized schemas (no `minimum`)
        let decls = body["tools"][0]["functionDeclarations"].as_array().unwrap();
        assert_eq!(decls.len(), 10);
        let serialized_decls = serde_json::to_string(decls).unwrap();
        assert!(!serialized_decls.contains("\"minimum\""));
    }

    #[test]
    fn wire_anthropic_claude_tool_use_inline_tool_image_and_merging() {
        let (base_url, rx) = spawn_mock_http(
            "200 OK",
            json!({
                "stop_reason": "tool_use",
                "content": [
                    { "type": "text", "text": "Adding callout." },
                    { "type": "tool_use", "id": "tu_1", "name": "add_markups", "input": { "markups": [] } }
                ]
            }),
        );

        let resp = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
                config: AgentProviderConfig {
                    provider: "anthropic".into(),
                    api_key: "sk-ant-test".into(),
                    base_url: Some(base_url),
                    model: "claude-sonnet-4-5".into(),
                },
                system_prompt: "System".into(),
                messages: vec![
                    AgentTurnMessage {
                        role: "user".into(),
                        text: "Render page 1".into(),
                        images: vec![],
                        tool_calls: vec![],
                        tool_call_id: None,
                        tool_name: None,
                    },
                    AgentTurnMessage {
                        role: "assistant".into(),
                        text: String::new(),
                        images: vec![],
                        tool_calls: vec![AgentToolCall {
                            id: "tu_0".into(),
                            name: "render_page".into(),
                            arguments: json!({ "page": 0 }),
                            thought_signature: None,
                        }],
                        tool_call_id: None,
                        tool_name: None,
                    },
                    AgentTurnMessage {
                        role: "tool".into(),
                        text: "{\"page\":0}".into(),
                        images: vec![AgentImagePart { mime_type: "image/png".into(), data_base64: "BBBB".into() }],
                        tool_calls: vec![],
                        tool_call_id: Some("tu_0".into()),
                        tool_name: Some("render_page".into()),
                    },
                ],
                tools: crate::agent_tools::tool_definitions(),
            }))
            .unwrap();

        assert_eq!(resp.text, "Adding callout.");
        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(resp.tool_calls[0].id, "tu_1");

        let (path, headers, body) = rx.recv().unwrap();
        assert_eq!(path, "/v1/messages");
        assert_eq!(headers.get("x-api-key").map(String::as_str), Some("sk-ant-test"));
        assert_eq!(headers.get("anthropic-version").map(String::as_str), Some("2023-06-01"));
        // tool_result block carries inline image + text
        let tr = &body["messages"][2]["content"][0];
        assert_eq!(tr["type"], "tool_result");
        assert_eq!(tr["content"][0]["type"], "image");
        assert_eq!(tr["content"][0]["source"]["data"], "BBBB");
    }

    #[test]
    fn wire_openrouter_deferred_tool_images_and_http_error_handling() {
        let (base_url, rx) = spawn_mock_http(
            "200 OK",
            json!({
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "role": "assistant",
                        "content": null,
                        "tool_calls": [{
                            "id": "call_99",
                            "type": "function",
                            "function": {
                                "name": "get_pdf_info",
                                "arguments": "{}"
                            }
                        }]
                    }
                }]
            }),
        );

        let resp = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
                config: AgentProviderConfig {
                    provider: "openrouter".into(),
                    api_key: "sk-or-test".into(),
                    base_url: Some(base_url),
                    model: "x-ai/grok-3".into(),
                },
                system_prompt: "Sys".into(),
                messages: vec![
                    AgentTurnMessage {
                        role: "user".into(),
                        text: "Inspect".into(),
                        images: vec![],
                        tool_calls: vec![],
                        tool_call_id: None,
                        tool_name: None,
                    },
                    AgentTurnMessage {
                        role: "tool".into(),
                        text: "{\"page\":0}".into(),
                        images: vec![AgentImagePart { mime_type: "image/png".into(), data_base64: "CCCC".into() }],
                        tool_calls: vec![],
                        tool_call_id: Some("call_prev".into()),
                        tool_name: Some("render_page".into()),
                    },
                ],
                tools: crate::agent_tools::tool_definitions(),
            }))
            .unwrap();

        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(resp.tool_calls[0].name, "get_pdf_info");

        let (path, headers, body) = rx.recv().unwrap();
        assert_eq!(path, "/chat/completions");
        assert_eq!(headers.get("authorization").map(String::as_str), Some("Bearer sk-or-test"));
        assert_eq!(headers.get("x-title").map(String::as_str), Some("foenixPDF"));
        // Messages: system, user, tool, deferred user image message
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[2]["role"], "tool");
        assert_eq!(msgs[3]["role"], "user");
        assert_eq!(msgs[3]["content"][1]["type"], "image_url");

        // Error propagation check (HTTP 401)
        let (err_url, _rx2) = spawn_mock_http("401 Unauthorized", json!({ "error": "invalid api key" }));
        let err = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
                config: AgentProviderConfig {
                    provider: "grok".into(),
                    api_key: "bad".into(),
                    base_url: Some(err_url),
                    model: "grok-3".into(),
                },
                system_prompt: String::new(),
                messages: vec![AgentTurnMessage {
                    role: "user".into(),
                    text: "hi".into(),
                    images: vec![],
                    tool_calls: vec![],
                    tool_call_id: None,
                    tool_name: None,
                }],
                tools: vec![],
            }))
            .unwrap_err();
        assert!(err.contains("401") && err.contains("invalid api key"));

        // Local CLI scanner sanity check
        let clis = agent_detect_clis();
        assert_eq!(clis.len(), 5);
        assert!(clis.iter().any(|c| c.id == "claude" && c.supports_mcp));
        assert!(clis.iter().any(|c| c.id == "gemini"));
        assert!(clis.iter().any(|c| c.id == "codex"));
        assert!(clis.iter().any(|c| c.id == "agy"));
        assert!(clis.iter().any(|c| c.id == "opencode"));
    }

    #[cfg(unix)]
    #[test]
    fn cli_runner_staged_pdf_diff_readonly_guard_and_cancellation() {
        use std::os::unix::fs::PermissionsExt;
        use tauri::ipc::IpcResponse;

        let tmp_dir = std::env::temp_dir().join(format!("fx_cli_runner_{}", next_markup_id()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let base_pdf = tmp_dir.join("base.pdf");
        let raw = match crate::pdf::create_pdf(612.0, 792.0, 1).unwrap().body().unwrap() {
            tauri::ipc::InvokeResponseBody::Raw(v) => v,
            tauri::ipc::InvokeResponseBody::Json(s) => s.into_bytes(),
        };
        std::fs::write(&base_pdf, &raw).unwrap();

        // Prepare a second PDF that already contains a markup so our mock CLI script
        // can overwrite the staged PDF (simulating `foenixpdf agent add`).
        let modified_pdf = tmp_dir.join("with_markup.pdf");
        std::fs::write(&modified_pdf, &raw).unwrap();
        crate::agent_tools::tool_add_markups(
            &modified_pdf.to_string_lossy(),
            &json!({
                "author": "MockCLI",
                "layer": "CLI Layer",
                "markups": [{
                    "type": "callout",
                    "page": 0,
                    "target": { "x": 140, "y": 180 },
                    "text": "Added by local CLI agent"
                }]
            }),
        )
        .unwrap();

        // Mock CLI executable that receives `{pdf}` as $1 and copies modified_pdf over it
        let mock_cli = tmp_dir.join("mock_agent.sh");
        std::fs::write(
            &mock_cli,
            format!(
                "#!/bin/sh\necho \"Inspecting $1\"\ncp \"{}\" \"$1\"\necho \"Added 1 callout\"\n",
                modified_pdf.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mock_cli, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mgr = Arc::new(AgentProcessManager::default());
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let ev_clone = Arc::clone(&events);
        let cb: ProgressCallback = Arc::new(move |stream, line| {
            ev_clone.lock().unwrap().push(format!("{stream}:{line}"));
        });

        // 1. allow_edits = true -> staged diff returns the new markup and streams stdout
        let run_id_edit = format!("edit_{}", next_markup_id());
        let resp = run_cli_agent_blocking(
            &mgr,
            RunCliAgentRequest {
                run_id: run_id_edit.clone(),
                cli_kind: "custom".into(),
                binary_path: Some(mock_cli.to_string_lossy().into_owned()),
                model: None,
                extra_args: Some("{pdf}".into()),
                prompt: "Add callout".into(),
                doc_name: "base.pdf".into(),
                current_page: 0,
                allow_edits: true,
                author: "MockCLI".into(),
                default_layer: "CLI Layer".into(),
                render_key: None,
                doc_path: Some(base_pdf.to_string_lossy().into_owned()),
                payload: SavePayload::default(),
            },
            Arc::clone(&cb),
        )
        .unwrap();
        assert_eq!(resp.exit_code, 0);
        assert!(resp.markups_changed);
        assert_eq!(resp.markups.len(), 1);
        assert_eq!(resp.markups[0].text.as_deref(), Some("Added by local CLI agent"));
        assert!(resp.text.contains("Added 1 callout"));
        assert!(events.lock().unwrap().iter().any(|e| e.contains("stdout:Added 1 callout")));
        // Original base.pdf on disk must remain untouched!
        let orig_xmp = extract_foenix_data_impl(Some(base_pdf.to_string_lossy().into_owned()), None).unwrap();
        assert!(orig_xmp.is_none());
        // Temp staged run directory (including any PNGs dropped in cwd) must be cleaned up!
        let staged_dir_left = crate::app_data_dir()
            .join("cache")
            .join("agent-work")
            .join(format!("run_{run_id_edit}"));
        assert!(!staged_dir_left.exists());

        // 2. allow_edits = false -> even though mock CLI modified staged PDF, edits are rejected
        let resp_ro = run_cli_agent_blocking(
            &mgr,
            RunCliAgentRequest {
                run_id: format!("ro_{}", next_markup_id()),
                cli_kind: "custom".into(),
                binary_path: Some(mock_cli.to_string_lossy().into_owned()),
                model: None,
                extra_args: Some("{pdf}".into()),
                prompt: "Read only".into(),
                doc_name: "base.pdf".into(),
                current_page: 0,
                allow_edits: false,
                author: "MockCLI".into(),
                default_layer: "CLI Layer".into(),
                render_key: None,
                doc_path: Some(base_pdf.to_string_lossy().into_owned()),
                payload: SavePayload::default(),
            },
            Arc::clone(&cb),
        )
        .unwrap();
        assert!(!resp_ro.markups_changed);
        assert!(resp_ro.markups.is_empty());

        // 3. Process cancellation kills a slow CLI subprocess cleanly
        let slow_cli = tmp_dir.join("slow_agent.sh");
        std::fs::write(&slow_cli, "#!/bin/sh\necho \"sleeping\"\nsleep 20\n").unwrap();
        std::fs::set_permissions(&slow_cli, std::fs::Permissions::from_mode(0o755)).unwrap();

        let cancel_id = format!("cancel_{}", next_markup_id());
        let mgr_killer = Arc::clone(&mgr);
        let cancel_id_bg = cancel_id.clone();
        std::thread::spawn(move || {
            for _ in 0..40 {
                std::thread::sleep(Duration::from_millis(50));
                if mgr_killer.kill(&cancel_id_bg) {
                    break;
                }
            }
        });
        let t0 = std::time::Instant::now();
        let resp_cancel = run_cli_agent_blocking(
            &mgr,
            RunCliAgentRequest {
                run_id: cancel_id,
                cli_kind: "custom".into(),
                binary_path: Some(slow_cli.to_string_lossy().into_owned()),
                model: None,
                extra_args: Some("{pdf}".into()),
                prompt: "Slow".into(),
                doc_name: "base.pdf".into(),
                current_page: 0,
                allow_edits: false,
                author: "MockCLI".into(),
                default_layer: String::new(),
                render_key: None,
                doc_path: Some(base_pdf.to_string_lossy().into_owned()),
                payload: SavePayload::default(),
            },
            cb,
        )
        .unwrap();
        assert!(t0.elapsed() < Duration::from_secs(5), "cancel took too long: {:?}", t0.elapsed());
        assert_ne!(resp_cancel.exit_code, 0);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn all_tool_schemas_pass_strict_openai_and_gemini_validation() {
        fn check_openai(path: &str, s: &Value) {
            let Some(obj) = s.as_object() else { return };
            if obj.get("type").and_then(|t| t.as_str()) == Some("array") {
                assert!(obj.contains_key("items"), "OpenAI violation: {path} array missing 'items'");
            }
            if let Some(props) = obj.get("properties").and_then(|p| p.as_object()) {
                if let Some(req) = obj.get("required").and_then(|r| r.as_array()) {
                    for r in req {
                        if let Some(rk) = r.as_str() {
                            assert!(props.contains_key(rk), "required key '{rk}' missing in {path}");
                        }
                    }
                }
                for (k, v) in props {
                    check_openai(&format!("{path}.{k}"), v);
                }
            }
            if let Some(items) = obj.get("items") {
                check_openai(&format!("{path}[]"), items);
            }
        }

        fn check_gemini(path: &str, s: &Value) {
            let Some(obj) = s.as_object() else { return };
            for banned in ["additionalProperties", "$schema", "default", "minimum", "maximum"] {
                assert!(!obj.contains_key(banned), "Gemini banned key '{banned}' in {path}");
            }
            if let Some(t) = obj.get("type") {
                assert!(t.is_string(), "Gemini type must be string (not union) in {path}: {t}");
                if t.as_str() == Some("array") {
                    assert!(obj.contains_key("items"), "Gemini violation: {path} array missing 'items'");
                }
                if t.as_str() == Some("object") {
                    let props = obj.get("properties").and_then(|p| p.as_object());
                    assert!(
                        props.is_some_and(|m| !m.is_empty()),
                        "Gemini violation: {path} object has empty/missing 'properties'"
                    );
                }
            }
            if let Some(props) = obj.get("properties").and_then(|p| p.as_object()) {
                for (k, v) in props {
                    check_gemini(&format!("{path}.{k}"), v);
                }
            }
            if let Some(items) = obj.get("items") {
                check_gemini(&format!("{path}[]"), items);
            }
        }

        for tool in crate::agent_tools::tool_definitions() {
            let name = tool["name"].as_str().unwrap();
            check_openai(name, &tool["inputSchema"]);

            let has_props = tool["inputSchema"]
                .get("properties")
                .and_then(|p| p.as_object())
                .map(|m| !m.is_empty())
                .unwrap_or(false);
            if has_props {
                let sanitized = sanitize_gemini_schema(&tool["inputSchema"]);
                check_gemini(name, &sanitized);
            }
        }
    }

    #[test]
    fn wire_edge_cases_leading_assistant_empty_text_object_args_and_safety_stop() {
        // 1. Anthropic: leading assistant trimmed, empty text never sent as ""
        let (ant_url, ant_rx) = spawn_mock_http(
            "200 OK",
            json!({ "stop_reason": "end_turn", "content": [{ "type": "text", "text": "OK" }] }),
        );
        let _ = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
            config: AgentProviderConfig {
                provider: "anthropic".into(),
                api_key: "sk-ant".into(),
                base_url: Some(ant_url),
                model: "claude-sonnet-4-5".into(),
            },
            system_prompt: String::new(),
            messages: vec![
                AgentTurnMessage {
                    role: "assistant".into(),
                    text: "Stale leading assistant".into(),
                    images: vec![],
                    tool_calls: vec![],
                    tool_call_id: None,
                    tool_name: None,
                },
                AgentTurnMessage {
                    role: "user".into(),
                    text: String::new(),
                    images: vec![],
                    tool_calls: vec![],
                    tool_call_id: None,
                    tool_name: None,
                },
            ],
            tools: vec![],
        }))
        .unwrap();
        let (_, _, ant_body) = ant_rx.recv().unwrap();
        assert_eq!(ant_body["messages"][0]["role"], "user");
        assert!(!ant_body["messages"][0]["content"][0]["text"].as_str().unwrap().is_empty());

        // 2. Gemini: leading assistant trimmed, functionResponses ordered before inlineData,
        //    get_agent_guide omits empty `parameters`, and SAFETY finishReason surfaced
        let (gem_url, gem_rx) = spawn_mock_http(
            "200 OK",
            json!({ "candidates": [{ "finishReason": "SAFETY" }] }),
        );
        let gem_resp = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
            config: AgentProviderConfig {
                provider: "google".into(),
                api_key: "test-key".into(),
                base_url: Some(gem_url),
                model: "gemini-2.5-pro".into(),
            },
            system_prompt: String::new(),
            messages: vec![
                AgentTurnMessage {
                    role: "assistant".into(),
                    text: "Leading model".into(),
                    images: vec![],
                    tool_calls: vec![],
                    tool_call_id: None,
                    tool_name: None,
                },
                AgentTurnMessage {
                    role: "user".into(),
                    text: "Inspect".into(),
                    images: vec![],
                    tool_calls: vec![],
                    tool_call_id: None,
                    tool_name: None,
                },
                AgentTurnMessage {
                    role: "tool".into(),
                    text: "{\"page\":0}".into(),
                    images: vec![AgentImagePart { mime_type: "image/png".into(), data_base64: "AAAA".into() }],
                    tool_calls: vec![],
                    tool_call_id: Some("1".into()),
                    tool_name: Some("render_page".into()),
                },
                AgentTurnMessage {
                    role: "tool".into(),
                    text: "{\"returnedCount\":0}".into(),
                    images: vec![],
                    tool_calls: vec![],
                    tool_call_id: Some("2".into()),
                    tool_name: Some("list_markups".into()),
                },
            ],
            tools: crate::agent_tools::tool_definitions(),
        }))
        .unwrap();
        assert!(gem_resp.text.contains("SAFETY"));
        let (_, _, gem_body) = gem_rx.recv().unwrap();
        assert_eq!(gem_body["contents"][0]["role"], "user");
        // Both functionResponse parts must appear BEFORE the inlineData part!
        let parts = gem_body["contents"][0]["parts"].as_array().unwrap();
        let fn_idxs: Vec<usize> = parts.iter().enumerate().filter(|(_, p)| p.get("functionResponse").is_some()).map(|(i, _)| i).collect();
        let img_idxs: Vec<usize> = parts.iter().enumerate().filter(|(_, p)| p.get("inlineData").is_some()).map(|(i, _)| i).collect();
        assert_eq!(fn_idxs.len(), 2);
        assert_eq!(img_idxs.len(), 1);
        assert!(fn_idxs.iter().all(|&fi| fi < img_idxs[0]));
        // get_agent_guide must have NO `parameters` field
        let guide_decl = gem_body["tools"][0]["functionDeclarations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["name"] == "get_agent_guide")
            .unwrap();
        assert!(guide_decl.get("parameters").is_none());

        // 3. OpenAI-compatible (Ollama-style): object arguments parsed without string wrapping
        let (oai_url, _oai_rx) = spawn_mock_http(
            "200 OK",
            json!({
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{
                            "id": "ollama_1",
                            "type": "function",
                            "function": {
                                "name": "render_page",
                                "arguments": { "page": 2, "grid": true }
                            }
                        }]
                    }
                }]
            }),
        );
        let oai_resp = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
            config: AgentProviderConfig {
                provider: "custom".into(),
                api_key: String::new(),
                base_url: Some(oai_url),
                model: "qwen2.5vl".into(),
            },
            system_prompt: String::new(),
            messages: vec![AgentTurnMessage {
                role: "user".into(),
                text: "render p3".into(),
                images: vec![],
                tool_calls: vec![],
                tool_call_id: None,
                tool_name: None,
            }],
            tools: vec![],
        }))
        .unwrap();
        assert_eq!(oai_resp.tool_calls.len(), 1);
        assert_eq!(oai_resp.tool_calls[0].arguments["page"], 2);
    }

    #[cfg(unix)]
    #[test]
    fn cli_flag_ordering_and_per_run_temp_dir_cleanup() {
        use std::os::unix::fs::PermissionsExt;
        use tauri::ipc::IpcResponse;

        let tmp_dir = std::env::temp_dir().join(format!("fx_cli_flags_{}", next_markup_id()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let base_pdf = tmp_dir.join("base.pdf");
        let raw = match crate::pdf::create_pdf(612.0, 792.0, 1).unwrap().body().unwrap() {
            tauri::ipc::InvokeResponseBody::Raw(v) => v,
            tauri::ipc::InvokeResponseBody::Json(s) => s.into_bytes(),
        };
        std::fs::write(&base_pdf, &raw).unwrap();

        // Echo argv length, every argv entry, guide presence, request file presence, and stdin!
        let arg_dump = tmp_dir.join("dump_args.sh");
        std::fs::write(
            &arg_dump,
            "#!/bin/sh\n\
             touch page.png\n\
             total=0\n\
             for a in \"$@\"; do\n\
               total=$((total + ${#a} + 1))\n\
               printf 'ARG:%s\\n' \"$a\"\n\
             done\n\
             printf 'ARGV_LEN:%s\\n' \"$total\"\n\
             if [ -f FOENIXPDF_GUIDE.md ] && grep -q 'Coordinate System' FOENIXPDF_GUIDE.md; then\n\
               printf 'GUIDE_OK:yes\\n'\n\
             fi\n\
             if [ -f REQUEST.md ]; then\n\
               printf 'REQ_FILE_BYTES:%s\\n' \"$(wc -c < REQUEST.md | tr -d ' ')\"\n\
               if grep -q 'LONG_HEAD_MARKER' REQUEST.md && grep -q 'LONG_TAIL_MARKER' REQUEST.md; then\n\
                 printf 'REQ_FILE_MARKERS:ok\\n'\n\
               fi\n\
             fi\n\
             stdin_data=$(cat)\n\
             if [ -n \"$stdin_data\" ]; then\n\
               printf 'STDIN_BYTES:%s\\n' \"${#stdin_data}\"\n\
               case \"$stdin_data\" in *UNIQUE_PROMPT_MARKER*) printf 'STDIN_SHORT:ok\\n' ;; esac\n\
               case \"$stdin_data\" in *LONG_HEAD_MARKER*LONG_TAIL_MARKER*) printf 'STDIN_LONG:ok\\n' ;; esac\n\
             fi\n",
        )
        .unwrap();
        std::fs::set_permissions(&arg_dump, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mgr = AgentProcessManager::default();
        let noop: ProgressCallback = Arc::new(|_, _| {});

        for (kind, must_precede_prompt, uses_stdin) in [
            ("agy", vec!["--add-dir", "--mode", "--output-format", "--model", "--extra"], false),
            ("codex", vec!["exec", "--skip-git-repo-check", "--sandbox", "-m", "--extra"], false),
            ("opencode", vec!["run", "--auto", "--archived", "-m", "--extra"], false),
            ("gemini", vec!["-y", "-m", "--extra", "-p"], false),
            ("claude", vec!["--mcp-config", "--strict-mcp-config", "--allowedTools", "--disallowedTools", "--model", "--extra", "-p"], true),
        ] {
            let run_id = format!("flags_{kind}_{}", next_markup_id());
            let resp = run_cli_agent_blocking(
                &mgr,
                RunCliAgentRequest {
                    run_id: run_id.clone(),
                    cli_kind: kind.into(),
                    binary_path: Some(arg_dump.to_string_lossy().into_owned()),
                    model: Some("test-model".into()),
                    extra_args: Some("--extra".into()),
                    prompt: "UNIQUE_PROMPT_MARKER".into(),
                    doc_name: "base.pdf".into(),
                    current_page: 0,
                    allow_edits: false,
                    author: "QA".into(),
                    default_layer: String::new(),
                    render_key: None,
                    doc_path: Some(base_pdf.to_string_lossy().into_owned()),
                    payload: SavePayload::default(),
                },
                Arc::clone(&noop),
            )
            .unwrap();
            assert_eq!(resp.exit_code, 0);
            assert!(resp.text.contains("GUIDE_OK:yes"), "{kind}: FOENIXPDF_GUIDE.md missing");
            if uses_stdin {
                assert!(resp.text.contains("STDIN_SHORT:ok"), "{kind}: prompt missing on stdin:\n{}", resp.text);
                for flag in must_precede_prompt {
                    assert!(
                        resp.text.contains(&format!("ARG:{flag}")),
                        "{kind} missing {flag} in:\n{}",
                        resp.text
                    );
                }
            } else {
                let prompt_pos = resp.text.find("UNIQUE_PROMPT_MARKER").expect("prompt present");
                if kind == "agy" {
                    // `--print=<prompt>` MUST be attached (never bare `--print` before `--add-dir`)
                    assert!(!resp.text.contains("ARG:--print\n"), "agy must not pass bare --print");
                    let print_eq = resp.text.find("ARG:--print=").expect("agy --print=<prompt>");
                    assert!(print_eq < prompt_pos);
                    for flag in must_precede_prompt {
                        let flag_pos = resp
                            .text
                            .find(&format!("ARG:{flag}"))
                            .unwrap_or_else(|| panic!("{kind} missing {flag} in:\n{}", resp.text));
                        assert!(flag_pos < print_eq, "agy: flag {flag} appeared AFTER --print=");
                    }
                } else {
                    for flag in must_precede_prompt {
                        let flag_pos = resp
                            .text
                            .find(&format!("ARG:{flag}"))
                            .unwrap_or_else(|| panic!("{kind} missing {flag} in:\n{}", resp.text));
                        assert!(flag_pos < prompt_pos, "{kind}: flag {flag} appeared AFTER prompt!");
                    }
                }
            }
            // Verify entire per-run dir (including scratch page.png & FOENIXPDF_GUIDE.md) was removed
            let run_dir = crate::app_data_dir()
                .join("cache")
                .join("agent-work")
                .join(format!("run_{run_id}"));
            assert!(!run_dir.exists(), "{kind} left behind {}", run_dir.display());
        }

        // Long 50 KB prompt (exceeding Windows 32 KB CreateProcess limit) must keep argv small
        // across ALL CLI kinds, feeding stdin for Claude and REQUEST.md for non-stdin CLIs.
        let huge_prompt = format!("LONG_HEAD_MARKER {} LONG_TAIL_MARKER", "A".repeat(50_000));
        for kind in ["claude", "agy", "gemini", "codex", "opencode", "custom"] {
            let run_id = format!("long_{kind}_{}", next_markup_id());
            let resp = run_cli_agent_blocking(
                &mgr,
                RunCliAgentRequest {
                    run_id: run_id.clone(),
                    cli_kind: kind.into(),
                    binary_path: Some(arg_dump.to_string_lossy().into_owned()),
                    model: None,
                    extra_args: None,
                    prompt: huge_prompt.clone(),
                    doc_name: "base.pdf".into(),
                    current_page: 0,
                    allow_edits: false,
                    author: "QA".into(),
                    default_layer: String::new(),
                    render_key: None,
                    doc_path: Some(base_pdf.to_string_lossy().into_owned()),
                    payload: SavePayload::default(),
                },
                Arc::clone(&noop),
            )
            .unwrap();
            assert_eq!(resp.exit_code, 0, "{kind} failed: {}", resp.stderr);
            let argv_len: usize = resp
                .text
                .lines()
                .find_map(|l| l.strip_prefix("ARGV_LEN:"))
                .and_then(|n| n.trim().parse().ok())
                .expect("ARGV_LEN line");
            assert!(
                argv_len < 4_000,
                "{kind} argv_len={argv_len} too large for Windows 32KB CreateProcess limit"
            );
            assert!(resp.text.contains("GUIDE_OK:yes"), "{kind}: missing FOENIXPDF_GUIDE.md");
            if kind == "claude" {
                assert!(resp.text.contains("STDIN_LONG:ok"), "claude missing 50KB prompt on stdin");
            } else {
                assert!(
                    resp.text.contains("REQ_FILE_MARKERS:ok"),
                    "{kind}: REQUEST.md missing full 50KB prompt:\n{}",
                    resp.text
                );
                assert!(
                    resp.text.contains("REQUEST.md"),
                    "{kind}: short prompt did not reference REQUEST.md"
                );
                if kind == "opencode" {
                    assert!(
                        resp.text.contains("ARG:--file\n"),
                        "opencode should attach REQUEST.md via --file"
                    );
                }
            }
            let run_dir = crate::app_data_dir()
                .join("cache")
                .join("agent-work")
                .join(format!("run_{run_id}"));
            assert!(!run_dir.exists(), "{kind} left behind {}", run_dir.display());
        }

        // Custom CLI with explicit {prompt_file}, {guide}, and {pdf} placeholders writes REQUEST.md
        // even for a short prompt and substitutes all three paths cleanly without duplicating prompt on argv.
        let custom_run_id = format!("custom_ph_{}", next_markup_id());
        let custom_resp = run_cli_agent_blocking(
            &mgr,
            RunCliAgentRequest {
                run_id: custom_run_id.clone(),
                cli_kind: "custom".into(),
                binary_path: Some(arg_dump.to_string_lossy().into_owned()),
                model: None,
                extra_args: Some("--pdf {pdf} --guide {guide} --prompt-file {prompt_file}".into()),
                prompt: "SHORT_CUSTOM_MARKER".into(),
                doc_name: "base.pdf".into(),
                current_page: 0,
                allow_edits: false,
                author: "QA".into(),
                default_layer: String::new(),
                render_key: None,
                doc_path: Some(base_pdf.to_string_lossy().into_owned()),
                payload: SavePayload::default(),
            },
            Arc::clone(&noop),
        )
        .unwrap();
        assert_eq!(custom_resp.exit_code, 0);
        assert!(custom_resp.text.contains("ARG:--pdf\n"));
        assert!(custom_resp.text.contains("work.pdf"));
        assert!(custom_resp.text.contains("FOENIXPDF_GUIDE.md"));
        assert!(custom_resp.text.contains("REQUEST.md"));
        assert!(custom_resp.text.contains("REQ_FILE_BYTES:"));
        assert!(
            !custom_resp.text.contains("SHORT_CUSTOM_MARKER"),
            "short prompt should stay in REQUEST.md, not be duplicated into argv: {}",
            custom_resp.text
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn wire_orphaned_leading_tool_turn_gemini_prompt_block_and_missing_key() {
        // Leading assistant + orphaned tool result before first user message must be trimmed
        // across Anthropic, Gemini, and OpenAI (otherwise every provider returns HTTP 400).
        let orphan_msgs = vec![
            AgentTurnMessage {
                role: "assistant".into(),
                text: String::new(),
                images: vec![],
                tool_calls: vec![AgentToolCall {
                    id: "stale_tc".into(),
                    name: "get_pdf_info".into(),
                    arguments: json!({}),
                    thought_signature: None,
                }],
                tool_call_id: None,
                tool_name: None,
            },
            AgentTurnMessage {
                role: "tool".into(),
                text: "{\"numPages\":1}".into(),
                images: vec![],
                tool_calls: vec![],
                tool_call_id: Some("stale_tc".into()),
                tool_name: Some("get_pdf_info".into()),
            },
            AgentTurnMessage {
                role: "user".into(),
                text: "Real question".into(),
                images: vec![],
                tool_calls: vec![],
                tool_call_id: None,
                tool_name: None,
            },
        ];

        // 1. Anthropic: first message is pure user text (no orphaned tool_result!)
        let (ant_url, ant_rx) = spawn_mock_http(
            "200 OK",
            json!({ "stop_reason": "end_turn", "content": [{ "type": "text", "text": "OK" }] }),
        );
        tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
            config: AgentProviderConfig {
                provider: "anthropic".into(),
                api_key: "sk-ant".into(),
                base_url: Some(ant_url),
                model: "claude-sonnet-4-5".into(),
            },
            system_prompt: String::new(),
            messages: orphan_msgs.clone(),
            tools: vec![],
        }))
        .unwrap();
        let (_, _, ant_body) = ant_rx.recv().unwrap();
        let ant_arr = ant_body["messages"].as_array().unwrap();
        assert_eq!(ant_arr.len(), 1);
        assert_eq!(ant_arr[0]["role"], "user");
        assert_eq!(ant_arr[0]["content"][0]["type"], "text");

        // 2. Gemini: no orphaned functionResponse AND promptFeedback.blockReason surfaced cleanly
        let (gem_url, gem_rx) = spawn_mock_http(
            "200 OK",
            json!({ "promptFeedback": { "blockReason": "SAFETY" } }),
        );
        let gem_resp = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
            config: AgentProviderConfig {
                provider: "google".into(),
                api_key: "gk".into(),
                base_url: Some(gem_url),
                model: "gemini-2.5-pro".into(),
            },
            system_prompt: String::new(),
            messages: orphan_msgs.clone(),
            tools: vec![],
        }))
        .unwrap();
        assert!(gem_resp.text.contains("SAFETY"));
        let (_, _, gem_body) = gem_rx.recv().unwrap();
        let gem_arr = gem_body["contents"].as_array().unwrap();
        assert_eq!(gem_arr.len(), 1);
        assert_eq!(gem_arr[0]["parts"][0]["text"], "Real question");

        // 3. OpenAI: no leading tool message
        let (oai_url, oai_rx) = spawn_mock_http(
            "200 OK",
            json!({ "choices": [{ "finish_reason": "stop", "message": { "role": "assistant", "content": "OK" } }] }),
        );
        tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
            config: AgentProviderConfig {
                provider: "openai".into(),
                api_key: "sk-test".into(),
                base_url: Some(oai_url),
                model: "gpt-4.1".into(),
            },
            system_prompt: String::new(),
            messages: orphan_msgs,
            tools: vec![],
        }))
        .unwrap();
        let (_, _, oai_body) = oai_rx.recv().unwrap();
        let oai_arr = oai_body["messages"].as_array().unwrap();
        assert_eq!(oai_arr.len(), 1);
        assert_eq!(oai_arr[0]["role"], "user");

        // 4. Empty API key rejected locally for openai/grok/openrouter
        for prov in ["openai", "grok", "openrouter"] {
            let err = tauri::async_runtime::block_on(agent_llm_turn(AgentLlmRequest {
                config: AgentProviderConfig {
                    provider: prov.into(),
                    api_key: "   ".into(),
                    base_url: None,
                    model: "m".into(),
                },
                system_prompt: String::new(),
                messages: vec![],
                tools: vec![],
            }))
            .unwrap_err();
            assert!(err.contains("API key is required"), "{prov}: {err}");
        }
    }

    #[test]
    fn list_models_parses_and_filters_providers() {
        // Google Gemini: keeps generateContent models, strips `models/`, drops embeddings/imagen,
        // and dynamically sorts newest generations (e.g. v4 > v3.8 > v2.5) without hardcoded tiers.
        let (gem_url, _gem_rx) = spawn_mock_http(
            "200 OK",
            json!({
                "models": [
                    { "name": "models/text-embedding-004", "displayName": "Text Embedding", "supportedGenerationMethods": ["embedContent"] },
                    { "name": "models/imagen-3.0-generate-002", "displayName": "Imagen 3", "supportedGenerationMethods": ["generateContent"] },
                    { "name": "models/gemini-2.5-pro", "displayName": "Gemini 2.5 Pro", "supportedGenerationMethods": ["generateContent"] },
                    { "name": "models/gemini-3.8-flash", "displayName": "Gemini 3.8 Flash", "supportedGenerationMethods": ["generateContent"] },
                    { "name": "models/gemini-4-neon", "displayName": "Gemini 4 Neon", "supportedGenerationMethods": ["generateContent"] }
                ]
            }),
        );
        let gem_models = tauri::async_runtime::block_on(agent_list_models(AgentProviderConfig {
            provider: "google".into(),
            api_key: "AIza-test".into(),
            base_url: Some(gem_url),
            model: String::new(),
        }))
        .unwrap();
        let gem_ids: Vec<&str> = gem_models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(gem_ids, vec!["gemini-4-neon", "gemini-3.8-flash", "gemini-2.5-pro"]);
        assert_eq!(gem_models[0].label, "Gemini 4 Neon (gemini-4-neon)");

        // Anthropic: sorts newest `created_at` first dynamically (e.g. Opus 5.6 > Sonnet 4.5)
        let (ant_url, _ant_rx) = spawn_mock_http(
            "200 OK",
            json!({
                "data": [
                    { "id": "claude-sonnet-4-5", "display_name": "Claude Sonnet 4.5", "created_at": "2025-09-29T00:00:00Z" },
                    { "id": "claude-opus-5-6", "display_name": "Claude Opus 5.6", "created_at": "2026-11-10T00:00:00Z" }
                ]
            }),
        );
        let ant_models = tauri::async_runtime::block_on(agent_list_models(AgentProviderConfig {
            provider: "anthropic".into(),
            api_key: "sk-ant".into(),
            base_url: Some(ant_url),
            model: String::new(),
        }))
        .unwrap();
        assert_eq!(ant_models.len(), 2);
        assert_eq!(ant_models[0].id, "claude-opus-5-6");
        assert_eq!(ant_models[0].label, "Claude Opus 5.6 (claude-opus-5-6)");

        // OpenAI: drops whisper/embedding/tts, sorts newest `created` timestamp first dynamically
        let (oai_url, _oai_rx) = spawn_mock_http(
            "200 OK",
            json!({
                "data": [
                    { "id": "whisper-1", "created": 1700000000 },
                    { "id": "text-embedding-3-large", "created": 1700000000 },
                    { "id": "gpt-4o", "created": 1715000000 },
                    { "id": "gpt-6.3-astra", "created": 1790000000 },
                    { "id": "gpt-5", "created": 1754524800 }
                ]
            }),
        );
        let oai_models = tauri::async_runtime::block_on(agent_list_models(AgentProviderConfig {
            provider: "openai".into(),
            api_key: "sk-test".into(),
            base_url: Some(oai_url),
            model: String::new(),
        }))
        .unwrap();
        let oai_ids: Vec<&str> = oai_models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(oai_ids, vec!["gpt-6.3-astra", "gpt-5", "gpt-4o"]);

        // Missing API key returns friendly error for cloud providers
        let err = tauri::async_runtime::block_on(agent_list_models(AgentProviderConfig {
            provider: "google".into(),
            api_key: "".into(),
            base_url: None,
            model: String::new(),
        }))
        .unwrap_err();
        assert!(err.contains("API key"), "{err}");
    }
}
