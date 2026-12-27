# foenixPDF — LLM & AI Agent Integration Guide

foenixPDF supports **two integrated ways** to read PDFs, read existing markups, and author native editable markups with LLM agents:

1. **In-App AI Agent Sidebar** (left navigation rail → **AI Agent**):
   - **Direct API Providers** (native Rust HTTPS — no CORS/CSP issues):
     - **Google (Gemini)** (`gemini-2.5-pro`, `gemini-2.5-flash`, …)
     - **Claude (Anthropic)** (`claude-sonnet-4-5`, `claude-opus-4-1`, …)
     - **OpenAI** (`gpt-5`, `gpt-4.1`, `gpt-4o`, …)
     - **Grok (xAI)** (`grok-4`, `grok-3`, …)
     - **OpenRouter** (connect to any model with one API key)
     - **Custom / Local** (Ollama, LM Studio, LiteLLM, vLLM, or any OpenAI-compatible endpoint)
   - **Local Subscription CLIs** (reuse your existing subscription without API credits):
     - **Claude Code** (`claude` — wired directly to foenixPDF's MCP server via `--mcp-config`)
     - **Gemini CLI** (`gemini`)
     - **Codex CLI** (`codex`)
     - **Antigravity CLI** (`agy`)
     - **OpenCode** (`opencode`)
     - **Custom CLI** (any command with `{prompt}` and `{pdf}` placeholders)
   - All in-app edits apply **live** onto the open PDF with a single `Ctrl+Z` / `Cmd+Z` undo step and clickable markup navigation chips.

2. **External Terminal / CLI & MCP Server**:
   - **MCP stdio server**: `foenixpdf --mcp` (implements `initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get` — including native MCP image blocks from `render_page`).
   - **Direct CLI**: `foenixpdf agent <info|text|search|render|markups|add|update|delete|reply|guide|install-skill>`.
   - **Opt-in Local HTTP MCP Bridge**: start from the AI Agent panel → *Terminal / MCP* tab (`POST http://127.0.0.1:<port>/api/mcp` with `Authorization: Bearer <token>`).
   - **One-click Skill Installer**: run `foenixpdf agent install-skill` (or click **Install foenixPDF Skill** in the sidebar) to install `SKILL.md` for Claude Code, Antigravity, Gemini CLI, Codex CLI, and OpenCode.

## Tool Suite (10 Shared Tools)

| Tool | Purpose |
| --- | --- |
| `get_pdf_info` | Page count, view-space `{w, h}` in PDF points, rotations, labels, bookmarks, OCGs, calibrated scales, spaces, markup counts |
| `get_page_text` | Extract text runs + exact view-space `{x, y, w, h}` bounding boxes (optionally cropped to `rect`) |
| `search_text` | Search across the document (or one page) with snippets + exact hit bounding boxes |
| `render_page` | Render full page or zoomed `rect` crop to PNG/JPEG with an optional **PDF-point coordinate ruler & grid overlay** (`grid: true`) |
| `list_markups` | Read ALL existing markups — both native foenixPDF `<foenix:Data>` and external ISO 32000 annotations — with replies, status, bbox, and filters |
| `add_markups` | Author native foenixPDF markups (`callout`, `cloud`, `cloudplus`, `textbox`, `note`, `rectangle`, `ellipse`, `line`, `arrow`, `leader`, `polyline`, `polygon`, `highlight`, `underline`, `strikeout`, `squiggly`, `stamp`, `flag`, `dimension`, `space`, `redact`, `hyperlink`, measurements) |
| `update_markups` | Patch text, status, colour, opacity, geometry, layer, subject, lock state, or custom fields by ID |
| `delete_markups` | Remove markups by ID (respects `locked` unless `force: true`) |
| `reply_to_markup` | Append threaded replies (saved as ISO 32000 `/IRT` annotations) and optionally update status |
| `get_agent_guide` | Return the full coordinate system, workflow, and markup schema instructions |

See [skills/foenixpdf-markup/SKILL.md](../skills/foenixpdf-markup/SKILL.md) for the complete prompt-ready skill instructions, or run `foenixpdf --agent-guide`.
