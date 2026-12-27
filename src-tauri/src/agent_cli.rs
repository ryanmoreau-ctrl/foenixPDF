//! Headless CLI subcommands, standard MCP stdio server, and Agent Skill
//! installer for foenixPDF.
//!
//! Invoked BEFORE Tauri/GUI starts (just like `render_pool::cli` and
//! `convert::cli` in `lib.rs`) so terminal agents can inspect and mark up PDFs
//! cleanly with zero GUI overhead:
//!
//! - `foenixpdf --mcp` (or `foenixpdf mcp`) — standard MCP JSON-RPC 2.0 over stdio
//! - `foenixpdf --agent-guide` — prints the canonical LLM Agent Guide
//! - `foenixpdf agent <info|text|search|render|markups|add|update|delete|reply|guide|install-skill>`

use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::path::PathBuf;

use crate::agent_tools::{self, AGENT_GUIDE_MD};

fn write_stdout_line(s: &str) -> i32 {
    let mut out = io::stdout().lock();
    match writeln!(out, "{s}") {
        Ok(()) => 0,
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => 0,
        Err(e) => {
            eprintln!("stdout write error: {e}");
            1
        }
    }
}

/// Intercept CLI agent / MCP invocations before Tauri boots.
/// Returns `Some(exit_code)` when handled, `None` to proceed with GUI launch.
pub fn cli(args: &[String]) -> Option<i32> {
    let first = args.get(1)?.as_str();
    match first {
        "--mcp" | "mcp" => Some(run_mcp_stdio()),
        "--agent-guide" => Some(write_stdout_line(AGENT_GUIDE_MD)),
        "agent" => Some(run_agent_subcommand(&args[2..])),
        _ => None,
    }
}

/// Shared MCP JSON-RPC 2.0 dispatcher used by both stdio (`--mcp`) and HTTP
/// (`POST /api/mcp` in `api.rs`).
pub fn handle_mcp_request(rpc: &Value) -> Option<Value> {
    let id = rpc.get("id").cloned();
    let method = rpc.get("method").and_then(|v| v.as_str()).unwrap_or("");

    // Notifications (no `id`) receive no response in JSON-RPC 2.0
    if id.is_none() || method.starts_with("notifications/") {
        return None;
    }
    let id = id.unwrap_or(Value::Null);

    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {
                "tools": {},
                "resources": {},
                "prompts": {}
            },
            "serverInfo": {
                "name": "foenixPDF",
                "version": env!("CARGO_PKG_VERSION")
            },
            "instructions": AGENT_GUIDE_MD
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({
            "tools": agent_tools::tool_definitions()
        })),
        "resources/list" => Ok(json!({
            "resources": [
                {
                    "uri": "foenixpdf://agent-guide",
                    "name": "foenixPDF LLM Agent Guide",
                    "description": "Coordinate system, inspection workflow, markup tool schemas, and AEC best practices for reading and marking up PDFs in foenixPDF.",
                    "mimeType": "text/markdown"
                }
            ]
        })),
        "resources/read" => {
            let uri = rpc
                .get("params")
                .and_then(|p| p.get("uri"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if uri == "foenixpdf://agent-guide" {
                Ok(json!({
                    "contents": [{
                        "uri": uri,
                        "mimeType": "text/markdown",
                        "text": AGENT_GUIDE_MD
                    }]
                }))
            } else {
                Err((-32602, format!("unknown resource URI: {uri}")))
            }
        }
        "prompts/list" => Ok(json!({
            "prompts": [
                {
                    "name": "review-pdf",
                    "description": "Inspect a PDF (pages, text, existing markups, zoomed coordinate grid) and add structured foenixPDF review markups.",
                    "arguments": [
                        { "name": "path", "description": "Absolute path to the PDF file", "required": true },
                        { "name": "instructions", "description": "What to review or mark up", "required": false }
                    ]
                }
            ]
        })),
        "prompts/get" => {
            let params = rpc.get("params").unwrap_or(&Value::Null);
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if name == "review-pdf" {
                let p = params
                    .get("arguments")
                    .and_then(|a| a.get("path"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("<pdf-path>");
                let inst = params
                    .get("arguments")
                    .and_then(|a| a.get("instructions"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Review the PDF, summarize existing markups, and add clear callout/cloud markups for any issues found.");
                Ok(json!({
                    "description": "foenixPDF structured PDF review prompt",
                    "messages": [{
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": format!(
                                "Inspect the PDF at `{p}` using foenixPDF tools.\n\nTask: {inst}\n\nFollow these steps:\n1. Call `get_pdf_info` and `list_markups` first to understand page dimensions, scales, and existing markups.\n2. Use `search_text` / `get_page_text` and `render_page` (with `grid: true` and zoomed `rect` crops on dense drawings) to pinpoint exact view-space PDF-point coordinates.\n3. Add clear, non-overlapping markups via `add_markups` (or reply to existing markups with `reply_to_markup`).\n\n{AGENT_GUIDE_MD}"
                            )
                        }
                    }]
                }))
            } else {
                Err((-32602, format!("unknown prompt: {name}")))
            }
        }
        "tools/call" => {
            let params = rpc.get("params").unwrap_or(&Value::Null);
            let tool = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").unwrap_or(&Value::Null);
            match agent_tools::dispatch_tool(tool, args) {
                Ok(mut val) => {
                    // Format MCP tool result content array: attach native MCP image
                    // content block when `render_page` returns inline base64 image!
                    let mut content = Vec::new();
                    if tool == "render_page" {
                        if let Some(b64) = val
                            .as_object_mut()
                            .and_then(|o| o.remove("imageBase64"))
                            .and_then(|v| v.as_str().map(|s| s.to_string()))
                        {
                            let mime = val
                                .get("mimeType")
                                .and_then(|v| v.as_str())
                                .unwrap_or("image/png")
                                .to_string();
                            content.push(json!({
                                "type": "image",
                                "data": b64,
                                "mimeType": mime
                            }));
                        }
                    }
                    content.push(json!({
                        "type": "text",
                        "text": serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string())
                    }));
                    Ok(json!({
                        "content": content,
                        "isError": false
                    }))
                }
                Err(msg) => Ok(json!({
                    "content": [{ "type": "text", "text": msg }],
                    "isError": true
                })),
            }
        }
        other => Err((-32601, format!("method not found: {other}"))),
    };

    Some(match result {
        Ok(res) => json!({ "jsonrpc": "2.0", "id": id, "result": res }),
        Err((code, message)) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message }
        }),
    })
}

/// Run the MCP stdio loop (supports both newline-delimited JSON-RPC and
/// Content-Length framed JSON-RPC). Never writes logs to stdout.
fn run_mcp_stdio() -> i32 {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut out = io::BufWriter::new(stdout.lock());

    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) => {
                eprintln!("foenixpdf mcp stdin error: {e}");
                return 1;
            }
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // Support optional HTTP/LSP-style Content-Length header framing (with
        // headers in any order/case, e.g. Content-Type before Content-Length)
        // as well as newline-delimited JSON-RPC (NDJSON).
        let is_header = !trimmed.starts_with('{') && !trimmed.starts_with('[') && trimmed.contains(':');
        let (payload_str, framed) = if is_header {
            let mut content_len: Option<usize> = None;
            let mut cur_line = trimmed.to_string();
            loop {
                if let Some((k, v)) = cur_line.split_once(':') {
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        content_len = v.trim().parse::<usize>().ok();
                    }
                }
                let mut hdr = String::new();
                match reader.read_line(&mut hdr) {
                    Ok(0) => break,
                    Ok(_) => {
                        let t = hdr.trim();
                        if t.is_empty() {
                            break;
                        }
                        cur_line = t.to_string();
                    }
                    Err(_) => break,
                }
            }
            const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
            let len = match content_len {
                Some(n) if n <= MAX_FRAME_BYTES => n,
                _ => {
                    let err = json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32700, "message": "invalid or missing Content-Length header" }
                    });
                    let s = err.to_string();
                    let _ = write!(out, "Content-Length: {}\r\n\r\n{}", s.len(), s);
                    let _ = out.flush();
                    continue;
                }
            };
            let mut buf = vec![0u8; len];
            if reader.read_exact(&mut buf).is_err() {
                break;
            }
            (String::from_utf8_lossy(&buf).into_owned(), true)
        } else {
            (trimmed.to_string(), false)
        };

        let rpc: Value = match serde_json::from_str(&payload_str) {
            Ok(v) => v,
            Err(e) => {
                let err = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("parse error: {e}") }
                });
                let s = err.to_string();
                let _ = if framed {
                    write!(out, "Content-Length: {}\r\n\r\n{}", s.len(), s)
                } else {
                    writeln!(out, "{s}")
                };
                let _ = out.flush();
                continue;
            }
        };

        if let Some(resp) = handle_mcp_request(&rpc) {
            let s = resp.to_string();
            let write_res = if framed {
                write!(out, "Content-Length: {}\r\n\r\n{}", s.len(), s)
            } else {
                writeln!(out, "{s}")
            };
            if write_res.is_err() || out.flush().is_err() {
                break;
            }
        }
    }
    0
}

// =============================================================================
// Direct CLI subcommands: `foenixpdf agent <cmd> ...`
// =============================================================================

fn parse_rect_flag(s: &str) -> Result<Value, String> {
    let parts: Vec<f64> = s
        .split(',')
        .map(|p| p.trim().parse::<f64>())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| format!("invalid --rect '{s}': expected x,y,w,h"))?;
    if parts.len() != 4 || parts.iter().any(|v| !v.is_finite()) {
        return Err(format!("invalid --rect '{s}': expected 4 finite numbers x,y,w,h"));
    }
    Ok(json!({ "x": parts[0], "y": parts[1], "w": parts[2], "h": parts[3] }))
}

/// Reject unrecognized `--*` flags before running a subcommand so typos like
/// `--output out.pdf` fail loudly instead of silently overwriting the input PDF.
fn reject_unknown_flags(args: &[String], value_flags: &[&str], bool_flags: &[&str]) -> Result<(), String> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--" {
            break;
        }
        if value_flags.contains(&a) {
            i += 2;
            continue;
        }
        if bool_flags.contains(&a) {
            i += 1;
            continue;
        }
        if a.starts_with("--") {
            let flag_name = a.split_once('=').map(|(k, _)| k).unwrap_or(a);
            if a.contains('=') && value_flags.contains(&flag_name) {
                i += 1;
                continue;
            }
            return Err(format!("unknown flag '{flag_name}' — run `foenixpdf agent --help`"));
        }
        i += 1;
    }
    Ok(())
}

fn opt_flag_val(args: &[String], name: &str) -> Result<Option<String>, String> {
    let prefix = format!("{name}=");
    for i in 0..args.len() {
        if args[i] == "--" {
            break;
        }
        if args[i] == name {
            return match args.get(i + 1) {
                Some(v) => Ok(Some(v.clone())),
                None => Err(format!("missing value for {name}")),
            };
        }
        if let Some(rest) = args[i].strip_prefix(&prefix) {
            return Ok(Some(rest.to_string()));
        }
    }
    Ok(None)
}

fn has_flag(args: &[String], name: &str) -> bool {
    for a in args {
        if a == "--" {
            break;
        }
        if a == name {
            return true;
        }
    }
    false
}

/// Extract positional arguments regardless of whether flags appear before or
/// after them. Flags in `value_flags` consume the following token when written
/// as `--flag value` (as opposed to `--flag=value`).
fn positional_args<'a>(args: &'a [String], value_flags: &[&str]) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut i = 0;
    let mut after_ddash = false;
    while i < args.len() {
        let a = args[i].as_str();
        if after_ddash {
            out.push(a);
            i += 1;
            continue;
        }
        if a == "--" {
            after_ddash = true;
            i += 1;
            continue;
        }
        if value_flags.contains(&a) {
            i += 2;
            continue;
        }
        if a.starts_with("--") {
            i += 1;
            continue;
        }
        out.push(a);
        i += 1;
    }
    out
}

fn parse_opt_u32_flag(args: &[String], name: &str) -> Result<Option<u32>, String> {
    match opt_flag_val(args, name)? {
        None => Ok(None),
        Some(raw) => raw
            .trim()
            .parse::<u32>()
            .map(Some)
            .map_err(|_| format!("invalid {name} '{raw}': expected non-negative 0-based integer")),
    }
}

fn read_json_input(args: &[String]) -> Result<Value, String> {
    if let Some(raw) = opt_flag_val(args, "--json")? {
        return serde_json::from_str(&raw).map_err(|e| format!("invalid --json: {e}"));
    }
    if let Some(file) = opt_flag_val(args, "--file")? {
        let raw = std::fs::read_to_string(&file).map_err(|e| format!("read {file}: {e}"))?;
        return serde_json::from_str(&raw).map_err(|e| format!("invalid JSON in {file}: {e}"));
    }
    if has_flag(args, "--stdin") {
        let mut raw = String::new();
        io::stdin()
            .read_to_string(&mut raw)
            .map_err(|e| format!("read stdin: {e}"))?;
        return serde_json::from_str(&raw).map_err(|e| format!("invalid JSON on stdin: {e}"));
    }
    Err("expected --json '<json>', --file <path.json>, or --stdin".into())
}

fn print_agent_help() {
    let _ = write_stdout_line(
        r#"foenixPDF Agent CLI & MCP Server

Usage:
  foenixpdf --mcp                                    Start MCP JSON-RPC 2.0 server over stdio
  foenixpdf --agent-guide                            Print full LLM agent instructions
  foenixpdf agent <command> [options]

Commands:
  guide                                              Print the LLM agent guide
  info <pdf>                                         Page sizes, scales, metadata & markup counts
  text <pdf> --page <0-based> [--rect x,y,w,h]       Extract text & view-space bounding boxes
  search <pdf> <query> [--page N] [--case-sensitive] Search document text with hit boxes
  render <pdf> --page <0-based> --out <img.png>      Render page or crop with coordinate grid
         [--rect x,y,w,h] [--max-dim 1400] [--no-grid] [--format png|jpeg]
  markups <pdf> [--page N] [--type T] [--author A]   List existing foenixPDF + external markups
         [--status S] [--layer L] [--subject S] [--query Q] [--rect x,y,w,h]
  add <pdf> (--json '<json>' | --file <f> | --stdin) Add native markups to the PDF
         [--out <out.pdf>] [--author "AI Agent"] [--layer "AI Review"]
  update <pdf> (--json '<json>' | --file <f> | --stdin) [--out <out.pdf>]
  delete <pdf> --ids id1,id2 [--force] [--out <out.pdf>]
  reply <pdf> --id <markupId> --text "<reply>" [--author "AI Agent"] [--status S] [--out <out.pdf>]
  install-skill [--target claude|antigravity|codex|gemini|opencode|all]"#,
    );
}

fn run_agent_subcommand(args: &[String]) -> i32 {
    let Some(cmd) = args.first().map(|s| s.as_str()) else {
        print_agent_help();
        return 0;
    };
    if cmd == "-h" || cmd == "--help" || cmd == "help" {
        print_agent_help();
        return 0;
    }

    let rest = &args[1..];
    let res: Result<Value, String> = match cmd {
        "guide" => {
            return write_stdout_line(AGENT_GUIDE_MD);
        }
        "install-skill" => {
            if let Err(e) = reject_unknown_flags(rest, &["--target"], &[]) {
                return err_exit(&e);
            }
            let target = match opt_flag_val(rest, "--target") {
                Ok(Some(v)) => v,
                Ok(None) => "all".into(),
                Err(e) => return err_exit(&e),
            };
            install_agent_skills(&target)
        }
        "info" => {
            if let Err(e) = reject_unknown_flags(rest, &[], &[]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &[]);
            let pdf = match pos.first() {
                Some(p) => *p,
                None => return err_exit("usage: foenixpdf agent info <pdf>"),
            };
            agent_tools::dispatch_tool("get_pdf_info", &json!({ "path": pdf }))
        }
        "text" => {
            if let Err(e) = reject_unknown_flags(rest, &["--page", "--rect"], &[]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &["--page", "--rect"]);
            let pdf = match pos.first() {
                Some(p) => *p,
                None => return err_exit("usage: foenixpdf agent text <pdf> --page <0-based> [--rect x,y,w,h]"),
            };
            let page = match parse_opt_u32_flag(rest, "--page") {
                Ok(Some(n)) => n,
                Ok(None) => return err_exit("missing --page <0-based integer>"),
                Err(e) => return err_exit(&e),
            };
            let mut payload = json!({ "path": pdf, "page": page });
            match opt_flag_val(rest, "--rect") {
                Ok(Some(r)) => match parse_rect_flag(&r) {
                    Ok(v) => payload["rect"] = v,
                    Err(e) => return err_exit(&e),
                },
                Ok(None) => {}
                Err(e) => return err_exit(&e),
            }
            agent_tools::dispatch_tool("get_page_text", &payload)
        }
        "search" => {
            if let Err(e) = reject_unknown_flags(rest, &["--page"], &["--case-sensitive"]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &["--page"]);
            if pos.len() < 2 {
                return err_exit("usage: foenixpdf agent search <pdf> <query> [--page N] [--case-sensitive]");
            }
            let mut payload = json!({
                "path": pos[0],
                "query": pos[1],
                "caseSensitive": has_flag(rest, "--case-sensitive")
            });
            match parse_opt_u32_flag(rest, "--page") {
                Ok(Some(p)) => payload["page"] = json!(p),
                Ok(None) => {}
                Err(e) => return err_exit(&e),
            }
            agent_tools::dispatch_tool("search_text", &payload)
        }
        "render" => {
            if let Err(e) = reject_unknown_flags(rest, &["--page", "--out", "--rect", "--max-dim", "--format"], &["--no-grid"]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &["--page", "--out", "--rect", "--max-dim", "--format"]);
            let pdf = match pos.first() {
                Some(p) => *p,
                None => return err_exit("usage: foenixpdf agent render <pdf> --page <0-based> --out <img.png>"),
            };
            let page = match parse_opt_u32_flag(rest, "--page") {
                Ok(Some(n)) => n,
                Ok(None) => return err_exit("missing --page <0-based integer>"),
                Err(e) => return err_exit(&e),
            };
            let max_dim = match parse_opt_u32_flag(rest, "--max-dim") {
                Ok(Some(n)) => n,
                Ok(None) => 1400,
                Err(e) => return err_exit(&e),
            };
            let format = match opt_flag_val(rest, "--format") {
                Ok(Some(v)) => v,
                Ok(None) => "png".into(),
                Err(e) => return err_exit(&e),
            };
            let mut payload = json!({
                "path": pdf,
                "page": page,
                "grid": !has_flag(rest, "--no-grid"),
                "maxDim": max_dim,
                "format": format,
            });
            match opt_flag_val(rest, "--out") {
                Ok(Some(out)) => payload["outputPath"] = json!(out),
                Ok(None) => {}
                Err(e) => return err_exit(&e),
            }
            match opt_flag_val(rest, "--rect") {
                Ok(Some(r)) => match parse_rect_flag(&r) {
                    Ok(v) => payload["rect"] = v,
                    Err(e) => return err_exit(&e),
                },
                Ok(None) => {}
                Err(e) => return err_exit(&e),
            }
            agent_tools::dispatch_tool("render_page", &payload)
        }
        "markups" => {
            let vflags = ["--page", "--type", "--author", "--status", "--layer", "--subject", "--query", "--rect"];
            if let Err(e) = reject_unknown_flags(rest, &vflags, &[]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &vflags);
            let pdf = match pos.first() {
                Some(p) => *p,
                None => return err_exit("usage: foenixpdf agent markups <pdf> [--page N] [--query Q]"),
            };
            let mut payload = json!({ "path": pdf });
            match parse_opt_u32_flag(rest, "--page") {
                Ok(Some(p)) => payload["page"] = json!(p),
                Ok(None) => {}
                Err(e) => return err_exit(&e),
            }
            for (flag, key) in [
                ("--type", "type"),
                ("--author", "author"),
                ("--status", "status"),
                ("--layer", "layer"),
                ("--subject", "subject"),
                ("--query", "query"),
            ] {
                match opt_flag_val(rest, flag) {
                    Ok(Some(v)) => payload[key] = json!(v),
                    Ok(None) => {}
                    Err(e) => return err_exit(&e),
                }
            }
            match opt_flag_val(rest, "--rect") {
                Ok(Some(r)) => match parse_rect_flag(&r) {
                    Ok(v) => payload["rect"] = v,
                    Err(e) => return err_exit(&e),
                },
                Ok(None) => {}
                Err(e) => return err_exit(&e),
            }
            agent_tools::dispatch_tool("list_markups", &payload)
        }
        "add" => {
            let vflags = ["--json", "--file", "--out", "--author", "--layer"];
            if let Err(e) = reject_unknown_flags(rest, &vflags, &["--stdin"]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &vflags);
            let pdf = match pos.first() {
                Some(p) => *p,
                None => return err_exit("usage: foenixpdf agent add <pdf> (--json ... | --file ... | --stdin)"),
            };
            let val = match read_json_input(rest) {
                Ok(v) => v,
                Err(e) => return err_exit(&e),
            };
            let (markups, wrap_out, wrap_author, wrap_layer) = if val.is_array() {
                (val, None, None, None)
            } else if let Some(arr) = val.get("markups") {
                (
                    arr.clone(),
                    val.get("outputPath").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    val.get("author").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    val.get("layer").and_then(|v| v.as_str()).map(|s| s.to_string()),
                )
            } else {
                (json!([val]), None, None, None)
            };
            let mut payload = json!({ "path": pdf, "markups": markups });
            let out = match opt_flag_val(rest, "--out") {
                Ok(v) => v.or(wrap_out),
                Err(e) => return err_exit(&e),
            };
            let author = match opt_flag_val(rest, "--author") {
                Ok(v) => v.or(wrap_author),
                Err(e) => return err_exit(&e),
            };
            let layer = match opt_flag_val(rest, "--layer") {
                Ok(v) => v.or(wrap_layer),
                Err(e) => return err_exit(&e),
            };
            if let Some(o) = out { payload["outputPath"] = json!(o); }
            if let Some(a) = author { payload["author"] = json!(a); }
            if let Some(l) = layer { payload["layer"] = json!(l); }
            agent_tools::dispatch_tool("add_markups", &payload)
        }
        "update" => {
            let vflags = ["--json", "--file", "--out"];
            if let Err(e) = reject_unknown_flags(rest, &vflags, &["--stdin"]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &vflags);
            let pdf = match pos.first() {
                Some(p) => *p,
                None => return err_exit("usage: foenixpdf agent update <pdf> (--json ... | --file ... | --stdin)"),
            };
            let val = match read_json_input(rest) {
                Ok(v) => v,
                Err(e) => return err_exit(&e),
            };
            let (updates, wrap_out) = if val.is_array() {
                (val, None)
            } else if let Some(arr) = val.get("updates") {
                (
                    arr.clone(),
                    val.get("outputPath").and_then(|v| v.as_str()).map(|s| s.to_string()),
                )
            } else {
                (json!([val]), None)
            };
            let mut payload = json!({ "path": pdf, "updates": updates });
            match opt_flag_val(rest, "--out") {
                Ok(v) => {
                    if let Some(o) = v.or(wrap_out) {
                        payload["outputPath"] = json!(o);
                    }
                }
                Err(e) => return err_exit(&e),
            }
            agent_tools::dispatch_tool("update_markups", &payload)
        }
        "delete" => {
            let vflags = ["--ids", "--out"];
            if let Err(e) = reject_unknown_flags(rest, &vflags, &["--force"]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &vflags);
            let pdf = match pos.first() {
                Some(p) => *p,
                None => return err_exit("usage: foenixpdf agent delete <pdf> --ids id1,id2 [--force]"),
            };
            let ids_raw = match opt_flag_val(rest, "--ids") {
                Ok(Some(v)) => v,
                Ok(None) => return err_exit("missing --ids id1,id2"),
                Err(e) => return err_exit(&e),
            };
            let ids: Vec<String> = ids_raw
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let mut payload = json!({
                "path": pdf,
                "ids": ids,
                "force": has_flag(rest, "--force")
            });
            match opt_flag_val(rest, "--out") {
                Ok(Some(out)) => payload["outputPath"] = json!(out),
                Ok(None) => {}
                Err(e) => return err_exit(&e),
            }
            agent_tools::dispatch_tool("delete_markups", &payload)
        }
        "reply" => {
            let vflags = ["--id", "--text", "--author", "--status", "--out"];
            if let Err(e) = reject_unknown_flags(rest, &vflags, &[]) {
                return err_exit(&e);
            }
            let pos = positional_args(rest, &vflags);
            let pdf = match pos.first() {
                Some(p) => *p,
                None => return err_exit("usage: foenixpdf agent reply <pdf> --id <markupId> --text \"...\""),
            };
            let id = match opt_flag_val(rest, "--id") {
                Ok(Some(v)) => v,
                Ok(None) => return err_exit("missing --id <markupId>"),
                Err(e) => return err_exit(&e),
            };
            let text = match opt_flag_val(rest, "--text") {
                Ok(Some(v)) => v,
                Ok(None) => return err_exit("missing --text \"...\""),
                Err(e) => return err_exit(&e),
            };
            let mut payload = json!({
                "path": pdf,
                "markupId": id,
                "text": text,
            });
            for (flag, key) in [("--author", "author"), ("--status", "status"), ("--out", "outputPath")] {
                match opt_flag_val(rest, flag) {
                    Ok(Some(v)) => payload[key] = json!(v),
                    Ok(None) => {}
                    Err(e) => return err_exit(&e),
                }
            }
            agent_tools::dispatch_tool("reply_to_markup", &payload)
        }
        other => Err(format!("unknown agent command '{other}' — run `foenixpdf agent --help`")),
    };

    match res {
        Ok(val) => write_stdout_line(
            &serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string()),
        ),
        Err(e) => err_exit(&e),
    }
}

fn err_exit(msg: &str) -> i32 {
    eprintln!("error: {msg}");
    1
}

// =============================================================================
// Agent Skill Installer (so external CLI agents automatically know how to
// inspect and mark up PDFs with foenixPDF!)
// =============================================================================

fn build_skill_md(exe_path: &str) -> String {
    format!(
        r##"---
name: foenixpdf-markup
description: >-
  Read PDFs (text with coordinates, zoomed coordinate-grid page renders, page
  scales), read existing foenixPDF and ISO 32000 PDF markups/annotations, and
  author/edit/reply to native foenixPDF markups (callouts, clouds, cloud+,
  text boxes, highlights, arrows, shapes, notes, measurements) directly in any
  PDF file using the foenixPDF CLI or MCP server.
---

# foenixPDF PDF Reading & Markup Skill

Use this skill whenever the user asks you to read, review, inspect, measure,
summarise existing markups on, or add/edit/reply to markups in a PDF file.

## Binary & MCP Server Path

- Executable: `{exe_path}`
- MCP stdio server: `{exe_path} --mcp`

## CLI Quick Reference

If the `foenixpdf` MCP tools (`get_pdf_info`, `list_markups`, `get_page_text`,
`search_text`, `render_page`, `add_markups`, `update_markups`, `delete_markups`,
`reply_to_markup`) are connected, call them directly. Otherwise run the CLI:

```bash
# 1. Inspect pages, dimensions (pt), scales, and markup counts
"{exe_path}" agent info "/path/to/file.pdf"

# 2. Read ALL existing markups (foenixPDF + Bluebeam/Acrobat external annotations)
"{exe_path}" agent markups "/path/to/file.pdf"

# 3. Search text or read text with exact view-space bounding boxes
"{exe_path}" agent search "/path/to/file.pdf" "Footing"
"{exe_path}" agent text "/path/to/file.pdf" --page 0

# 4. Render a full page or zoomed crop with a PDF-point coordinate grid overlay
"{exe_path}" agent render "/path/to/file.pdf" --page 0 --out /tmp/p1.png
"{exe_path}" agent render "/path/to/file.pdf" --page 0 --rect 300,200,500,400 --out /tmp/p1_detail.png

# 5. Add markups (writes standard ISO 32000 annotations + <foenix:Data> XMP)
"{exe_path}" agent add "/path/to/file.pdf" --author "AI Agent" --layer "AI Review" --json '[
  {{
    "type": "callout",
    "page": 0,
    "target": {{ "x": 420, "y": 310 }},
    "box": {{ "x": 520, "y": 240, "w": 180, "h": 54 }},
    "text": "Verify reinforcement detail per S4.2",
    "color": "#e5484d",
    "subject": "Review"
  }}
]'

# 6. Reply to an existing markup (or update / delete)
"{exe_path}" agent reply "/path/to/file.pdf" --id "<markupId>" --text "Confirmed." --status "Approved"
"{exe_path}" agent update "/path/to/file.pdf" --json '[{{"id":"<markupId>","status":"In Review"}}]'
"{exe_path}" agent delete "/path/to/file.pdf" --ids "<markupId>"
```

{AGENT_GUIDE_MD}
"##
    )
}

pub fn install_agent_skills(target: &str) -> Result<Value, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map(PathBuf::from)
        .map_err(|_| "cannot resolve HOME directory".to_string())?;
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "foenixpdf".to_string());
    let content = build_skill_md(&exe);

    let targets: Vec<(&str, PathBuf)> = match target.trim().to_lowercase().as_str() {
        "claude" => vec![("claude", home.join(".claude").join("skills").join("foenixpdf-markup").join("SKILL.md"))],
        "antigravity" | "agy" => vec![("antigravity", home.join(".gemini").join("config").join("skills").join("foenixpdf-markup").join("SKILL.md"))],
        "gemini" => vec![("gemini", home.join(".gemini").join("skills").join("foenixpdf-markup").join("SKILL.md"))],
        "codex" => vec![("codex", home.join(".codex").join("skills").join("foenixpdf-markup").join("SKILL.md"))],
        "opencode" => vec![("opencode", home.join(".config").join("opencode").join("skills").join("foenixpdf-markup").join("SKILL.md"))],
        "" | "all" => vec![
            ("claude", home.join(".claude").join("skills").join("foenixpdf-markup").join("SKILL.md")),
            ("antigravity", home.join(".gemini").join("config").join("skills").join("foenixpdf-markup").join("SKILL.md")),
            ("gemini", home.join(".gemini").join("skills").join("foenixpdf-markup").join("SKILL.md")),
            ("codex", home.join(".codex").join("skills").join("foenixpdf-markup").join("SKILL.md")),
            ("opencode", home.join(".config").join("opencode").join("skills").join("foenixpdf-markup").join("SKILL.md")),
        ],
        other => {
            return Err(format!(
                "unknown --target '{other}': expected claude, antigravity, gemini, codex, opencode, or all"
            ))
        }
    };

    let mut installed = Vec::new();
    for (name, path) in targets {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        std::fs::write(&path, &content)
            .map_err(|e| format!("write {}: {e}", path.display()))?;
        installed.push(json!({
            "target": name,
            "path": path.to_string_lossy()
        }));
    }

    let mcp_config = json!({
        "mcpServers": {
            "foenixpdf": {
                "command": exe,
                "args": ["--mcp"]
            }
        }
    });

    Ok(json!({
        "installed": installed,
        "exePath": exe,
        "mcpConfig": mcp_config
    }))
}

#[tauri::command]
pub fn agent_install_skills(target: Option<String>) -> Result<Value, String> {
    install_agent_skills(target.as_deref().unwrap_or("all"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_initialize_and_tools_list() {
        let init = handle_mcp_request(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {}
        }))
        .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "foenixPDF");
        assert!(init["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("Coordinate System"));

        let list = handle_mcp_request(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list"
        }))
        .unwrap();
        let tools = list["result"]["tools"].as_array().unwrap();
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"get_pdf_info"));
        assert!(names.contains(&"render_page"));
        assert!(names.contains(&"list_markups"));
        assert!(names.contains(&"add_markups"));
        assert!(names.contains(&"reply_to_markup"));

        let res_read = handle_mcp_request(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "resources/read",
            "params": { "uri": "foenixpdf://agent-guide" }
        }))
        .unwrap();
        assert!(res_read["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("foenixPDF"));
    }

    #[test]
    fn mcp_notifications_prompts_errors_and_http_bridge_e2e() {
        // Notifications must return None
        assert!(handle_mcp_request(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))
        .is_none());

        // Ping
        let ping = handle_mcp_request(&json!({ "jsonrpc": "2.0", "id": 10, "method": "ping" })).unwrap();
        assert!(ping["result"].is_object());

        // Prompts list & get
        let pl = handle_mcp_request(&json!({ "jsonrpc": "2.0", "id": 11, "method": "prompts/list" })).unwrap();
        assert_eq!(pl["result"]["prompts"][0]["name"], "review-pdf");

        let pg = handle_mcp_request(&json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "prompts/get",
            "params": {
                "name": "review-pdf",
                "arguments": { "path": "/tmp/plan.pdf", "instructions": "Check beams" }
            }
        }))
        .unwrap();
        let prompt_txt = pg["result"]["messages"][0]["content"]["text"].as_str().unwrap();
        assert!(prompt_txt.contains("/tmp/plan.pdf"));
        assert!(prompt_txt.contains("Check beams"));

        // Unknown method -> -32601, unknown resource -> -32602
        let bad_m = handle_mcp_request(&json!({ "jsonrpc": "2.0", "id": 13, "method": "does/not/exist" })).unwrap();
        assert_eq!(bad_m["error"]["code"], -32601);
        let bad_r = handle_mcp_request(&json!({
            "jsonrpc": "2.0",
            "id": 14,
            "method": "resources/read",
            "params": { "uri": "foenixpdf://missing" }
        }))
        .unwrap();
        assert_eq!(bad_r["error"]["code"], -32602);

        // Live Local HTTP MCP server test (auth enforcement + full add/list/reply roundtrip)
        let mgr = crate::api::LocalApiManager::default();
        let started = crate::api::start_local_api_inner(&mgr, Some(0)).unwrap();
        let url = started["url"].as_str().unwrap().to_string();
        let token = started["token"].as_str().unwrap().to_string();

        // Create temp PDF
        use tauri::ipc::IpcResponse;
        let tmp_pdf = std::env::temp_dir().join(format!("fx_http_mcp_{}.pdf", agent_tools::next_markup_id()));
        let raw = match crate::pdf::create_pdf(612.0, 792.0, 1).unwrap().body().unwrap() {
            tauri::ipc::InvokeResponseBody::Raw(v) => v,
            tauri::ipc::InvokeResponseBody::Json(s) => s.into_bytes(),
        };
        std::fs::write(&tmp_pdf, raw).unwrap();
        let pdf_str = tmp_pdf.to_string_lossy().into_owned();

        tauri::async_runtime::block_on(async {
            let client = reqwest::Client::new();

            // Health check (public)
            let h = client.get(format!("{url}/api/health")).send().await.unwrap();
            assert_eq!(h.status(), 200);

            // Missing Bearer token -> 401
            let unauth = client
                .post(format!("{url}/api/mcp"))
                .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
                .send()
                .await
                .unwrap();
            assert_eq!(unauth.status(), 401);

            // Authorized add_markups + list_markups + resources/read over HTTP MCP
            let add_resp: Value = client
                .post(format!("{url}/api/mcp"))
                .bearer_auth(&token)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "add_markups",
                        "arguments": {
                            "path": pdf_str,
                            "markups": [{
                                "type": "callout",
                                "page": 0,
                                "target": { "x": 100, "y": 100 },
                                "text": "HTTP MCP callout"
                            }]
                        }
                    }
                }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(add_resp["result"]["addedCount"], 1);

            let list_resp: Value = client
                .post(format!("{url}/api/mcp"))
                .bearer_auth(&token)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": { "name": "list_markups", "arguments": { "path": pdf_str } }
                }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(list_resp["result"]["returnedCount"], 1);
            assert_eq!(list_resp["result"]["markups"][0]["text"], "HTTP MCP callout");

            let notif = client
                .post(format!("{url}/api/mcp"))
                .bearer_auth(&token)
                .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
                .send()
                .await
                .unwrap();
            assert_eq!(notif.status(), 202);

            let guide_resp: Value = client
                .post(format!("{url}/api/mcp"))
                .bearer_auth(&token)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "resources/read",
                    "params": { "uri": "foenixpdf://agent-guide" }
                }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert!(guide_resp["result"]["contents"][0]["text"]
                .as_str()
                .unwrap()
                .contains("Coordinate System"));
        });

        crate::api::stop_api_inner(&mgr);
        let _ = std::fs::remove_file(&tmp_pdf);
    }

    #[test]
    fn cli_positional_args_flag_validation_and_install_target_validation() {
        let a1: Vec<String> = ["--page", "0", "/tmp/a.pdf"].iter().map(|s| s.to_string()).collect();
        assert_eq!(positional_args(&a1, &["--page", "--rect"]), vec!["/tmp/a.pdf"]);

        let a2: Vec<String> = ["--page=2", "--case-sensitive", "/tmp/a.pdf", "Footing"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(positional_args(&a2, &["--page"]), vec!["/tmp/a.pdf", "Footing"]);
        assert_eq!(parse_opt_u32_flag(&a2, "--page").unwrap(), Some(2));

        let bad_page: Vec<String> = ["/tmp/a.pdf", "--page", "abc"].iter().map(|s| s.to_string()).collect();
        assert!(parse_opt_u32_flag(&bad_page, "--page").is_err());
        let neg_page: Vec<String> = ["/tmp/a.pdf", "--page", "-1"].iter().map(|s| s.to_string()).collect();
        assert!(parse_opt_u32_flag(&neg_page, "--page").is_err());

        // Missing value for trailing flag (--out) must fail cleanly instead of being silently ignored
        let missing_out: Vec<String> = ["/tmp/a.pdf", "--out"].iter().map(|s| s.to_string()).collect();
        assert!(opt_flag_val(&missing_out, "--out").unwrap_err().contains("missing value"));

        // Unknown flags (e.g. typo `--output`) must fail loudly instead of silently overwriting in place
        let typo: Vec<String> = ["/tmp/a.pdf", "--output", "/tmp/b.pdf", "--json", "[]"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert!(
            reject_unknown_flags(&typo, &["--json", "--file", "--out", "--author", "--layer"], &["--stdin"])
                .unwrap_err()
                .contains("--output")
        );
        let valid_eq: Vec<String> = ["/tmp/a.pdf", "--out=/tmp/b.pdf", "--stdin"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert!(reject_unknown_flags(&valid_eq, &["--json", "--file", "--out", "--author", "--layer"], &["--stdin"]).is_ok());

        // Non-finite --rect values must fail cleanly
        assert!(parse_rect_flag("NaN,0,100,100").is_err());
        assert!(parse_rect_flag("0,inf,100,100").is_err());
        assert!(parse_rect_flag("10,20,300,400").is_ok());

        assert!(install_agent_skills("unknown_cli_target").is_err());
    }
}
