//! Shared PDF-reading, visual coordinate-grid rendering, and markup-authoring
//! engine for LLM agents (used by CLI subcommands, MCP stdio/HTTP servers, and
//! the in-app AI Agent sidebar).
//!
//! All coordinates use foenixPDF's **view space**: PDF points (1/72 inch),
//! origin `(0, 0)` at the **top-left** of the displayed page (CropBox and
//! `/Rotate` already applied), X increasing right, Y increasing down.

use base64::Engine;
use image::ImageEncoder;
use lopdf::Document;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::import_annots::import_external_markups_from_doc;
use crate::model::{
    HyperlinkTarget, Markup, MarkupReply, Pt, RectBox, RedactionData, SavePayload,
};
use crate::pdf::{
    extract_foenix_data_impl, load_pdf_mem, page_box, page_rotation, save_pdf_sync,
};
use crate::render;
use crate::render_query::{extract_ocgs_from_doc, NativeRect, NativeTextBox};
use crate::scales::read_page_scales;

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn next_markup_id() -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let ts = now_ms();
    format!("ag_{ts:x}_{seq}")
}

/// Canonical instructions shipped to every LLM agent (CLI, MCP, and in-app
/// sidebar) explaining how to read PDFs, read existing markups, use the
/// coordinate grid, and author accurate native foenixPDF markups.
pub const AGENT_GUIDE_MD: &str = r##"# foenixPDF — LLM Agent Guide for Reading & Marking Up PDFs

You are working with **foenixPDF**, an AEC-grade PDF markup and measurement editor.
Markups you create are saved natively as both **standard ISO 32000 PDF annotations** (visible in every PDF viewer) and **full-fidelity `<foenix:Data>` XMP** (fully editable in foenixPDF).

## 1. Coordinate System (CRITICAL)
- All coordinates are in **view-space PDF points** (`1 pt = 1/72 inch`; US Letter = `612 × 792 pt`, A4 = `595 × 842 pt`, A3 landscape = `1191 × 842 pt`, A1 landscape = `2384 × 1684 pt`).
- Origin `(0, 0)` is the **TOP-LEFT** corner of the displayed page (page `/Rotate` and `/CropBox` are already applied).
- `x` increases to the **right**; `y` increases **downward**.
- Page indices (`page`) are **0-based** (`0` = Page 1, `1` = Page 2, …).

## 2. Recommended Inspection Workflow (Read Before You Mark Up!)
1. **Inspect document metadata & page sizes** — call `get_pdf_info` to learn page count, each page's `{ w, h }` in PDF points, page labels, bookmarks, OCG layers, calibrated scales, and markup counts.
2. **Read existing markups** — call `list_markups` to see ALL existing markups on the PDF (both foenixPDF markups and external Bluebeam/Acrobat/ISO 32000 annotations), including their `id`, `type`, `page`, `bbox`, `text`, `author`, `status`, `layer`, `measuredValue`, and threaded `replies`. Always check existing markups first so you don't duplicate comments and can reply to or update them when appropriate.
3. **Locate text & labels with exact coordinates** — call `search_text` or `get_page_text` (optionally scoped to `rect: { x, y, w, h }`) to get exact view-space bounding boxes of notes, detail titles, room names, or table cells.
4. **Visually inspect with coordinate grid** — call `render_page` (with `grid: true`, enabled by default). The rendered image has a coordinate ruler along its top (`x`) and left (`y`) edges and a subtle labeled grid in true view-space PDF points.
5. **Zoom in on dense areas** — on large CAD/engineering sheets (A3/A1/ARCH D), ALWAYS call `render_page` a second time with `rect: { x, y, w, h }` around the target detail area to read fine text and get exact point coordinates before placing markups!

## 3. Markup Types & Schemas (for `add_markups`)
Every markup object requires `type` and `page` (0-based), plus geometry. You may supply either native `points` OR the ergonomic shorthands below:

### Callout (`"callout"`) — Best for pointing out specific issues!
```json
{
  "type": "callout",
  "page": 0,
  "target": { "x": 420, "y": 310 },
  "box": { "x": 520, "y": 240, "w": 180, "h": 54 },
  "text": "Verify 600mm min footing embedment per Geotech S4.2",
  "color": "#e5484d",
  "subject": "Structural Review",
  "layer": "AI Review"
}
```
*(Optional: `"knee": { "x": 490, "y": 267 }` for an explicit elbow; or omit `"box"` and foenixPDF will auto-place a readable box nearby.)*

### Cloud+ (`"cloudplus"`) — Revision cloud + attached callout box!
```json
{
  "type": "cloudplus",
  "page": 0,
  "cloud": { "x": 380, "y": 280, "w": 110, "h": 70 },
  "box": { "x": 520, "y": 270, "w": 170, "h": 48 },
  "text": "Revise beam callout to 250UB37",
  "color": "#e5484d",
  "subject": "Revision Cloud"
}
```

### Revision Cloud (`"cloud"`), Polygon (`"polygon"`), Space (`"space"`)
- Provide `"rect": { "x": 100, "y": 100, "w": 160, "h": 90 }` (auto-expands to 4 corners) OR `"points": [{ "x": ..., "y": ... }, ...]`.

### Text Box (`"textbox"`), Stamp (`"stamp"`)
- Provide `"rect": { "x": 100, "y": 80, "w": 200, "h": 48 }` and `"text": "..."`.
- Optional `"boxShape"`: `"rect"` | `"circle"` | `"hexagon"` | `"triangle"`, `"calloutBoxed": true|false`, `"fillColor": "#ffffff"`.

### Sticky Note (`"note"`), Flag (`"flag"`)
- Provide `"points": [{ "x": 200, "y": 150 }]` (or `"target": { "x": 200, "y": 150 }`) and `"text": "..."`.

### Rectangle (`"rectangle"`), Ellipse (`"ellipse"`), Highlight (`"highlight"`), Redact (`"redact"`), Hyperlink (`"hyperlink"`)
- Provide `"rect": { "x": 120, "y": 200, "w": 180, "h": 14 }` OR `"points": [topLeft, bottomRight]`.
- For `"highlight"`, use yellow `#facc15` (default) over text boxes obtained from `get_page_text` or `search_text`.

### Line (`"line"`), Arrow (`"arrow"`), Leader (`"leader"`), Polyline (`"polyline"`), Dimension (`"dimension"`), Underline / Strikeout / Squiggly
- Provide `"points": [{ "x": x0, "y": y0 }, { "x": x1, "y": y1 }, ...]`.
- `"arrow"` is a convenience alias for `"line"` with a filled arrowhead at the end (`arrowEnd: true`, `lineEnd: "arrow"`).
- Optional `"lineStart"` / `"lineEnd"`: `"none"` | `"arrow"` | `"openArrow"` | `"slash"` | `"butt"` | `"circle"` | `"circleFilled"` | `"square"` | `"squareFilled"` | `"diamond"` | `"diamondOpen"`.

### Measurements
- `"measure-length"` (`[p0, p1]`), `"measure-polylength"` (`[p0, p1, p2, ...]`), `"measure-area"` / `"measure-perimeter"` / `"measure-volume"` (polygon `points` or `rect`), `"measure-count"` (1+ marker points), `"measure-angle"` (`[armA, vertex, armB]`), `"measure-radius"` (`[p0, p1]` or `rect`).

## 4. Replying to & Updating Existing Markups
- Use `reply_to_markup` (`markupId`, `text`, optional `status`) to post threaded replies onto existing markups (saved as standard ISO 32000 `/IRT` reply annotations).
- Use `update_markups` to modify `text`, `status`, `color`, `fillColor`, `opacity`, `lineWidth`, `points`/`rect`, `layer`, `subject`, `label`, or `custom` fields on existing markups by `id`.
- Use `delete_markups` to remove markups by `id` (locked markups require `force: true`).

## 5. Best Practices for Clean AEC Markups
- **Place text boxes in whitespace**: keep callout/textbox rectangles clear of critical linework and dimensions; point the leader arrow (`target`) directly at the element under review.
- **Colour coding**: `#e5484d` (red) for errors/defects/RFIs, `#f59e0b` (amber) for clarifications/warnings, `#16a34a` (green) for verified/approved items, `#2563eb` (blue) for general notes.
- **Keep text concise**: 1–3 crisp lines per callout box; size `w` and `h` generously enough to avoid clipping (`fontSize: 10–12` on A4/Letter, `12–16` on A3/A1 sheets).
- **Never duplicate**: inspect `list_markups` first; if an issue is already flagged, reply with `reply_to_markup` rather than stacking another callout on top.
"##;

fn add_markups_input_schema() -> Value {
    serde_json::from_str(
        r##"{
  "type": "object",
  "properties": {
    "path": { "type": "string", "description": "Absolute path to the PDF file (optional in sidebar mode)." },
    "outputPath": { "type": "string", "description": "Optional separate output PDF path; omit to update the PDF in place." },
    "author": { "type": "string", "description": "Default author name for created markups (default 'AI Agent')." },
    "layer": { "type": "string", "description": "Default markup layer name (e.g. 'AI Review')." },
    "markups": {
      "type": "array",
      "description": "Array of markup specifications to add.",
      "items": {
        "type": "object",
        "properties": {
          "type": { "type": "string", "description": "Markup tool type: callout, cloud, cloudplus, textbox, note, rectangle, ellipse, line, arrow, leader, polyline, polygon, highlight, underline, strikeout, squiggly, stamp, flag, dimension, space, redact, hyperlink, measure-length, measure-polylength, measure-area, measure-perimeter, measure-volume, measure-count, measure-angle, measure-radius." },
          "page": { "type": "integer", "minimum": 0, "description": "0-based page index." },
          "points": { "type": "array", "items": { "type": "object", "properties": { "x": { "type": "number" }, "y": { "type": "number" } }, "required": ["x", "y"] } },
          "rect": { "type": "object", "description": "Ergonomic rectangle {x, y, w, h} in view-space PDF points.", "properties": { "x": { "type": "number" }, "y": { "type": "number" }, "w": { "type": "number" }, "h": { "type": "number" } }, "required": ["x", "y", "w", "h"] },
          "target": { "type": "object", "description": "Arrow tip point {x, y} for callout / note / flag.", "properties": { "x": { "type": "number" }, "y": { "type": "number" } }, "required": ["x", "y"] },
          "knee": { "type": "object", "description": "Optional elbow point {x, y} for callout leader.", "properties": { "x": { "type": "number" }, "y": { "type": "number" } }, "required": ["x", "y"] },
          "box": { "type": "object", "description": "Text box rect {x, y, w, h} for callout or cloudplus.", "properties": { "x": { "type": "number" }, "y": { "type": "number" }, "w": { "type": "number" }, "h": { "type": "number" } }, "required": ["x", "y", "w", "h"] },
          "cloud": { "type": "object", "description": "Cloud rect {x, y, w, h} for cloudplus.", "properties": { "x": { "type": "number" }, "y": { "type": "number" }, "w": { "type": "number" }, "h": { "type": "number" } }, "required": ["x", "y", "w", "h"] },
          "text": { "type": "string" },
          "subject": { "type": "string" },
          "author": { "type": "string" },
          "layer": { "type": "string" },
          "status": { "type": "string" },
          "label": { "type": "string" },
          "color": { "type": "string", "description": "Hex color e.g. #e5484d" },
          "fillColor": { "type": "string", "description": "Optional hex fill color e.g. #ffffff or #fef08a" },
          "opacity": { "type": "number" },
          "fillOpacity": { "type": "number" },
          "lineWidth": { "type": "number" },
          "lineStyle": { "type": "string" },
          "fontSize": { "type": "number" },
          "fontFamily": { "type": "string" },
          "bold": { "type": "boolean" },
          "italic": { "type": "boolean" },
          "textAlign": { "type": "string" },
          "textColor": { "type": "string" },
          "calloutBoxed": { "type": "boolean" },
          "boxShape": { "type": "string" },
          "width": { "type": "number" },
          "height": { "type": "number" },
          "depth": { "type": "number", "description": "Depth in real-world units for measure-volume markups." },
          "rotation": { "type": "number" },
          "arrowStart": { "type": "boolean" },
          "arrowEnd": { "type": "boolean" },
          "lineStart": { "type": "string" },
          "lineEnd": { "type": "string" },
          "countSymbol": { "type": "string" },
          "flagDirection": { "type": "string" },
          "hyperlink": {
            "type": "object",
            "description": "Link target when type is 'hyperlink'.",
            "properties": {
              "kind": { "type": "string", "description": "url | page | file | space" },
              "url": { "type": "string" },
              "page": { "type": "integer", "minimum": 0 },
              "path": { "type": "string" },
              "label": { "type": "string" },
              "zoom": { "type": "number" }
            },
            "required": ["kind"]
          },
          "redaction": {
            "type": "object",
            "description": "Redaction appearance options when type is 'redact'.",
            "properties": {
              "overlayText": { "type": "string" },
              "exemptionCode": { "type": "string" },
              "fillColor": { "type": "string" },
              "textColor": { "type": "string" }
            }
          },
          "locked": { "type": "boolean" },
          "custom": { "type": "object" }
        },
        "required": ["type", "page"]
      }
    }
  },
  "required": ["markups"]
}"##,
    )
    .expect("valid add_markups schema")
}

fn update_markups_input_schema() -> Value {
    serde_json::from_str(
        r##"{
  "type": "object",
  "properties": {
    "path": { "type": "string", "description": "Absolute path to the PDF file (optional in sidebar mode)." },
    "outputPath": { "type": "string", "description": "Optional separate output PDF path." },
    "updates": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": { "type": "string", "description": "Markup ID from list_markups or add_markups." },
          "text": { "type": "string" },
          "subject": { "type": "string" },
          "status": { "type": "string" },
          "layer": { "type": "string" },
          "label": { "type": "string" },
          "color": { "type": "string" },
          "fillColor": { "type": ["string", "null"], "description": "Hex/named fill color, or null/empty/'none' to clear fill." },
          "opacity": { "type": "number" },
          "fillOpacity": { "type": "number" },
          "lineWidth": { "type": "number" },
          "lineStyle": { "type": "string" },
          "fontSize": { "type": "number" },
          "bold": { "type": "boolean" },
          "italic": { "type": "boolean" },
          "textAlign": { "type": "string" },
          "textColor": { "type": "string" },
          "calloutBoxed": { "type": "boolean" },
          "boxShape": { "type": "string" },
          "width": { "type": "number" },
          "height": { "type": "number" },
          "depth": { "type": "number", "description": "Depth in real-world units for measure-volume markups." },
          "rotation": { "type": "number" },
          "arrowStart": { "type": "boolean" },
          "arrowEnd": { "type": "boolean" },
          "lineStart": { "type": "string" },
          "lineEnd": { "type": "string" },
          "points": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": { "x": { "type": "number" }, "y": { "type": "number" } },
              "required": ["x", "y"]
            }
          },
          "rect": {
            "type": "object",
            "properties": { "x": { "type": "number" }, "y": { "type": "number" }, "w": { "type": "number" }, "h": { "type": "number" } },
            "required": ["x", "y", "w", "h"]
          },
          "target": {
            "type": "object",
            "properties": { "x": { "type": "number" }, "y": { "type": "number" } },
            "required": ["x", "y"]
          },
          "knee": {
            "type": "object",
            "properties": { "x": { "type": "number" }, "y": { "type": "number" } },
            "required": ["x", "y"]
          },
          "box": {
            "type": "object",
            "properties": { "x": { "type": "number" }, "y": { "type": "number" }, "w": { "type": "number" }, "h": { "type": "number" } },
            "required": ["x", "y", "w", "h"]
          },
          "cloud": {
            "type": "object",
            "properties": { "x": { "type": "number" }, "y": { "type": "number" }, "w": { "type": "number" }, "h": { "type": "number" } },
            "required": ["x", "y", "w", "h"]
          },
          "locked": { "type": "boolean" },
          "custom": { "type": "object", "description": "Custom key-value metadata map." }
        },
        "required": ["id"]
      }
    }
  },
  "required": ["updates"]
}"##,
    )
    .expect("valid update_markups schema")
}

/// JSON Schema tool definitions shared across MCP (`tools/list`), OpenAI /
/// OpenRouter / Grok tool calling, Anthropic Claude, and Google Gemini.
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "get_pdf_info",
            "description": "Inspect a PDF's page count, view-space page dimensions (width & height in PDF points after rotation), rotations, page labels, metadata, bookmarks, OCG layers, calibrated page scales, spaces, and existing markup counts per page.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path to the PDF file (omit when operating on the active document in the foenixPDF sidebar)." }
                },
                "required": []
            }
        }),
        json!({
            "name": "get_page_text",
            "description": "Extract text runs and exact view-space bounding boxes ({x, y, w, h} in PDF points, top-left origin) from a page, optionally restricted to a region rect.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path to the PDF file (optional in sidebar mode)." },
                    "page": { "type": "integer", "minimum": 0, "description": "0-based page index (0 = Page 1)." },
                    "rect": {
                        "type": "object",
                        "description": "Optional view-space PDF-point crop region to filter text items.",
                        "properties": {
                            "x": { "type": "number" },
                            "y": { "type": "number" },
                            "w": { "type": "number" },
                            "h": { "type": "number" }
                        },
                        "required": ["x", "y", "w", "h"]
                    }
                },
                "required": ["page"]
            }
        }),
        json!({
            "name": "search_text",
            "description": "Search for a text query across all pages (or one specific page) and return matching snippets with exact view-space bounding rectangles ({page, x, y, w, h}).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path to the PDF file (optional in sidebar mode)." },
                    "query": { "type": "string", "description": "Text to search for." },
                    "page": { "type": "integer", "minimum": 0, "description": "Optional 0-based page index to restrict search." },
                    "caseSensitive": { "type": "boolean", "description": "Case-sensitive search (default false)." }
                },
                "required": ["query"]
            }
        }),
        json!({
            "name": "render_page",
            "description": "Render a full page or a zoomed cropped region (rect in view-space PDF points) to a PNG/JPEG image with an optional coordinate ruler & grid overlay (grid=true by default) showing exact view-space PDF-point coordinates so you can pinpoint markup placement accurately.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path to the PDF file (optional in sidebar mode)." },
                    "page": { "type": "integer", "minimum": 0, "description": "0-based page index (0 = Page 1)." },
                    "rect": {
                        "type": "object",
                        "description": "Optional view-space PDF-point region {x, y, w, h} to zoom/crop into.",
                        "properties": {
                            "x": { "type": "number" },
                            "y": { "type": "number" },
                            "w": { "type": "number" },
                            "h": { "type": "number" }
                        },
                        "required": ["x", "y", "w", "h"]
                    },
                    "maxDim": { "type": "integer", "minimum": 256, "maximum": 3200, "description": "Maximum output image width or height in pixels (default 1400)." },
                    "grid": { "type": "boolean", "description": "Overlay coordinate ruler & subtle grid lines in PDF points (default true)." },
                    "format": { "type": "string", "enum": ["png", "jpeg"], "description": "Image format (default png)." },
                    "outputPath": { "type": "string", "description": "Optional file path to save the rendered image to disk (recommended for CLI agents)." }
                },
                "required": ["page"]
            }
        }),
        json!({
            "name": "list_markups",
            "description": "List all existing markups on the PDF — both native foenixPDF markups and external ISO 32000 PDF annotations (Bluebeam, Acrobat, etc.) — with coordinates, bounding boxes, text, author, status, layer, measurements, and threaded replies.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path to the PDF file (optional in sidebar mode)." },
                    "page": { "type": "integer", "minimum": 0, "description": "Optional 0-based page filter." },
                    "type": { "type": "string", "description": "Optional markup type filter (e.g. callout, cloud, textbox, highlight)." },
                    "author": { "type": "string", "description": "Optional author substring filter." },
                    "status": { "type": "string", "description": "Optional status filter." },
                    "layer": { "type": "string", "description": "Optional layer filter." },
                    "subject": { "type": "string", "description": "Optional subject substring filter." },
                    "query": { "type": "string", "description": "Optional text/subject/label/reply substring search." },
                    "rect": {
                        "type": "object",
                        "description": "Optional view-space region filter {x, y, w, h} returning markups intersecting this area.",
                        "properties": {
                            "x": { "type": "number" },
                            "y": { "type": "number" },
                            "w": { "type": "number" },
                            "h": { "type": "number" }
                        },
                        "required": ["x", "y", "w", "h"]
                    }
                },
                "required": []
            }
        }),
        json!({
            "name": "add_markups",
            "description": "Create one or more native foenixPDF markups (callout, cloud, cloudplus, textbox, note, rectangle, ellipse, line, arrow, leader, polyline, polygon, highlight, underline, strikeout, squiggly, stamp, flag, dimension, space, redact, hyperlink, measure-length, measure-area, measure-polylength, measure-perimeter, measure-count, measure-angle, measure-radius). Saves both standard ISO 32000 PDF annotations and <foenix:Data> XMP.",
            "inputSchema": add_markups_input_schema()
        }),
        json!({
            "name": "update_markups",
            "description": "Update one or more existing markups by ID (change text, status, color, fillColor, opacity, lineWidth, points/rect/target/box/cloud, width/height, rotation, lineStyle, subject, layer, label, locked, or custom metadata).",
            "inputSchema": update_markups_input_schema()
        }),
        json!({
            "name": "delete_markups",
            "description": "Delete one or more markups by ID. Refuses to delete locked markups unless force=true.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path to the PDF file (optional in sidebar mode)." },
                    "outputPath": { "type": "string", "description": "Optional separate output PDF path." },
                    "ids": { "type": "array", "items": { "type": "string" } },
                    "force": { "type": "boolean", "description": "Allow deleting locked markups (default false)." }
                },
                "required": ["ids"]
            }
        }),
        json!({
            "name": "reply_to_markup",
            "description": "Post a threaded reply on an existing markup (round-trips as an ISO 32000 /IRT reply annotation), optionally setting a new review status.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path to the PDF file (optional in sidebar mode)." },
                    "outputPath": { "type": "string", "description": "Optional separate output PDF path." },
                    "markupId": { "type": "string", "description": "ID of the markup to reply to." },
                    "text": { "type": "string", "description": "Reply text." },
                    "author": { "type": "string", "description": "Reply author (default 'AI Agent')." },
                    "status": { "type": "string", "description": "Optional status update (e.g. 'In Review', 'Approved', 'Rejected', 'Open', 'Closed')." }
                },
                "required": ["markupId", "text"]
            }
        }),
        json!({
            "name": "get_agent_guide",
            "description": "Return the full foenixPDF LLM Agent Guide explaining the coordinate system, inspection workflow, markup schemas, and AEC best practices.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "required": []
            }
        }),
    ]
}

// =============================================================================
// RAII helper for headless PDFium document access
// =============================================================================

struct RenderDocGuard {
    key: String,
    info: Option<crate::render_query::NativeDocInfo>,
}

impl RenderDocGuard {
    fn open_file(path: &str) -> Result<Self, String> {
        let res_dir = std::env::current_exe().ok().and_then(|exe| {
            let dir = exe.parent()?;
            // macOS .app bundle: Contents/MacOS/foenixpdf -> Contents/Resources
            let mac_res = dir.join("../Resources");
            if mac_res.join("pdfium").exists() {
                return Some(mac_res);
            }
            if dir.join("pdfium").exists() {
                return Some(dir.to_path_buf());
            }
            None
        });
        render::init(res_dir.as_deref());
        if !render::is_available() {
            return Err("PDFium library not available — run scripts/fetch-pdfium.sh".into());
        }
        let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
        let key = format!("agent_{}_{}", std::process::id(), seq);
        match render::open_fast_path_blocking(key.clone(), std::path::PathBuf::from(path), None)? {
            render::OpenFastOutcome::Opened { info, .. } => Ok(Self { key, info: Some(info) }),
            render::OpenFastOutcome::Locked { .. } => {
                render::close_blocking(key);
                Err("PDF is password-protected / encrypted".into())
            }
        }
    }
}

impl Drop for RenderDocGuard {
    fn drop(&mut self) {
        render::close_blocking(self.key.clone());
    }
}

// =============================================================================
// View-space geometry helpers & markup normalization
// =============================================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ViewRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl ViewRect {
    fn from_val(v: &Value) -> Option<Self> {
        let x = v.get("x")?.as_f64()?;
        let y = v.get("y")?.as_f64()?;
        let w = v.get("w").or_else(|| v.get("width"))?.as_f64()?;
        let h = v.get("h").or_else(|| v.get("height"))?.as_f64()?;
        if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() {
            return None;
        }
        Some(Self {
            x: if w < 0.0 { x + w } else { x },
            y: if h < 0.0 { y + h } else { y },
            w: w.abs(),
            h: h.abs(),
        })
    }

    fn from_opt_val_named(v: Option<&Value>, field: &str) -> Result<Option<Self>, String> {
        match v {
            None | Some(Value::Null) => Ok(None),
            Some(other) => Self::from_val(other)
                .map(Some)
                .ok_or_else(|| format!("invalid '{field}': expected {{ x, y, w, h }} with finite numbers")),
        }
    }

    /// Parse an optional `rect` argument strictly: returns `Ok(None)` only when
    /// absent or `null`, and returns an actionable error when present but malformed
    /// so tools never silently fall back to full-page results.
    fn from_opt_val(v: Option<&Value>) -> Result<Option<Self>, String> {
        Self::from_opt_val_named(v, "rect")
    }

    fn intersects(&self, other: &Self) -> bool {
        self.x <= other.x + other.w
            && self.x + self.w >= other.x
            && self.y <= other.y + other.h
            && self.y + self.h >= other.y
    }
}

fn pt_from_val(v: &Value) -> Option<Pt> {
    let x = v.get("x")?.as_f64()?;
    let y = v.get("y")?.as_f64()?;
    if x.is_finite() && y.is_finite() {
        Some(Pt { x, y })
    } else {
        None
    }
}

fn pt_from_opt_val(v: Option<&Value>, field: &str) -> Result<Option<Pt>, String> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(other) => pt_from_val(other)
            .map(Some)
            .ok_or_else(|| format!("invalid '{field}': expected {{ x, y }} with finite numbers")),
    }
}

fn pts_from_val(v: &Value) -> Option<Vec<Pt>> {
    let arr = v.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        out.push(pt_from_val(item)?);
    }
    Some(out)
}

fn pts_from_opt_val(v: Option<&Value>, field: &str) -> Result<Option<Vec<Pt>>, String> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(other) => pts_from_val(other)
            .map(Some)
            .ok_or_else(|| format!("invalid '{field}': expected array of {{ x, y }} points with finite numbers")),
    }
}

/// Compute a view-space bounding box `{x, y, w, h}` for any [`Markup`].
pub fn markup_bbox(m: &Markup) -> ViewRect {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;

    let mut include_pt = |x: f64, y: f64| {
        if x < min_x { min_x = x; }
        if y < min_y { min_y = y; }
        if x > max_x { max_x = x; }
        if y > max_y { max_y = y; }
    };

    for p in &m.points {
        include_pt(p.x, p.y);
    }
    match m.kind.as_str() {
        "textbox" | "stamp" | "image" => {
            if let Some(p) = m.points.first() {
                include_pt(p.x + m.width.unwrap_or(120.0), p.y + m.height.unwrap_or(36.0));
            }
        }
        "callout" => {
            if let Some(tl) = m.points.last() {
                include_pt(tl.x + m.width.unwrap_or(140.0), tl.y + m.height.unwrap_or(40.0));
            }
            if let Some(leaders) = &m.leaders {
                for l in leaders {
                    for p in l {
                        include_pt(p.x, p.y);
                    }
                }
            }
        }
        "cloudplus" => {
            if let Some(cb) = &m.callout_box {
                include_pt(cb.x, cb.y);
                include_pt(cb.x + cb.w, cb.y + cb.h);
            }
        }
        "note" => {
            if let Some(p) = m.points.first() {
                include_pt(p.x + 16.0, p.y + 16.0);
            }
        }
        "flag" => {
            if let Some(p) = m.points.first() {
                include_pt(p.x + m.width.unwrap_or(80.0), p.y + m.height.unwrap_or(28.0));
            }
        }
        _ => {}
    }

    if !min_x.is_finite() {
        return ViewRect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 };
    }
    ViewRect {
        x: (min_x * 100.0).round() / 100.0,
        y: (min_y * 100.0).round() / 100.0,
        w: ((max_x - min_x).max(0.0) * 100.0).round() / 100.0,
        h: ((max_y - min_y).max(0.0) * 100.0).round() / 100.0,
    }
}

/// Estimate readable text box `(width, height)` in PDF points when omitted.
fn estimate_box_size(text: &str, font_size: f64, default_w: f64) -> (f64, f64) {
    let fs = font_size.clamp(6.0, 72.0);
    let char_w = fs * 0.56;
    let max_line_chars = text
        .lines()
        .map(|l| l.chars().count())
        .max()
        .unwrap_or(16)
        .max(12);
    let w = ((max_line_chars as f64 * char_w) + 22.0).clamp(default_w.min(110.0), 280.0);
    let usable_chars = ((w - 20.0) / char_w).max(8.0);
    let mut lines = 0usize;
    for raw in text.lines() {
        let len = raw.chars().count().max(1);
        lines += ((len as f64) / usable_chars).ceil() as usize;
    }
    let lines = lines.max(1);
    let h = (lines as f64 * fs * 1.35 + 16.0).max(fs * 2.0 + 10.0);
    ((w * 10.0).round() / 10.0, (h * 10.0).round() / 10.0)
}

fn default_subject_for(kind: &str) -> &'static str {
    match kind {
        "callout" => "Callout",
        "cloud" => "Cloud",
        "cloudplus" => "Cloud+",
        "textbox" => "Text Box",
        "note" => "Note",
        "rectangle" => "Rectangle",
        "ellipse" => "Ellipse",
        "line" => "Line",
        "leader" => "Leader",
        "polyline" => "PolyLine",
        "polygon" => "Polygon",
        "highlight" => "Highlight",
        "highlighter" => "Highlighter",
        "pen" => "Pen",
        "underline" => "Underline",
        "strikeout" => "Strikeout",
        "squiggly" => "Squiggly",
        "stamp" => "Stamp",
        "flag" => "Flag",
        "dimension" => "Dimension",
        "space" => "Space",
        "redact" => "Redaction",
        "hyperlink" => "Hyperlink",
        "measure-length" => "Length Measurement",
        "measure-polylength" => "Polylength Measurement",
        "measure-area" => "Area Measurement",
        "measure-perimeter" => "Perimeter Measurement",
        "measure-volume" => "Volume Measurement",
        "measure-count" => "Count Measurement",
        "measure-angle" => "Angle Measurement",
        "measure-radius" => "Radius Measurement",
        _ => "Markup",
    }
}

fn default_color_for(kind: &str) -> &'static str {
    match kind {
        "highlight" | "highlighter" => "#ffe066",
        "note" => "#eab308",
        "flag" => "#eab308",
        "space" => "#0284c7",
        "hyperlink" => "#2563eb",
        "redact" => "#dc2626",
        "measure-length" | "measure-polylength" | "measure-area" | "measure-perimeter"
        | "measure-volume" | "measure-count" | "measure-angle" | "measure-radius" => "#2563eb",
        _ => "#e5484d",
    }
}

/// Normalize CSS color names (e.g. `"red"`, `"blue"`) and bare hex strings
/// (`"e5484d"`, `"#f00"`) into canonical `#rrggbb` so LLMs that pass named
/// colours never silently turn into `#000000` inside `hex_rgb`.
pub fn normalize_hex_color(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let named = match s.to_ascii_lowercase().as_str() {
        "red" | "crimson" => Some("#e5484d"),
        "blue" | "navy" => Some("#2563eb"),
        "green" | "emerald" => Some("#16a34a"),
        "yellow" | "gold" => Some("#facc15"),
        "orange" => Some("#f97316"),
        "amber" => Some("#f59e0b"),
        "purple" | "violet" => Some("#9333ea"),
        "pink" | "magenta" => Some("#ec4899"),
        "cyan" | "aqua" => Some("#06b6d4"),
        "teal" => Some("#0d9488"),
        "black" => Some("#111827"),
        "white" => Some("#ffffff"),
        "gray" | "grey" => Some("#64748b"),
        _ => None,
    };
    if let Some(hex) = named {
        return Some(hex.to_string());
    }
    let h = s.trim_start_matches('#');
    if h.len() == 3 && h.chars().all(|c| c.is_ascii_hexdigit()) {
        let expanded: String = h.chars().flat_map(|c| [c, c]).collect();
        return Some(format!("#{}", expanded.to_ascii_lowercase()));
    }
    if h.len() == 6 && h.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(format!("#{}", h.to_ascii_lowercase()));
    }
    None
}

fn page_view_sizes_from_doc(doc: &Document) -> Vec<(f64, f64, i32)> {
    let pages = doc.get_pages();
    let mut out = Vec::with_capacity(pages.len());
    for page_no in 1..=(pages.len() as u32) {
        if let Some(&pid) = pages.get(&page_no) {
            let pb = page_box(doc, pid);
            let (raw_w, raw_h) = (pb.w().max(1.0), pb.h().max(1.0));
            let rot = page_rotation(doc, pid).rem_euclid(360) as i32;
            let (vw, vh) = if rot == 90 || rot == 270 {
                (raw_h, raw_w)
            } else {
                (raw_w, raw_h)
            };
            out.push((vw, vh, rot));
        }
    }
    out
}

fn insert_custom_fields(target: &mut HashMap<String, String>, val: &Value) {
    let parsed_owned;
    let obj = match val {
        Value::Object(map) => Some(map),
        Value::String(s) => {
            parsed_owned = serde_json::from_str::<Value>(s).ok();
            parsed_owned.as_ref().and_then(|v| v.as_object())
        }
        _ => None,
    };
    if let Some(map) = obj {
        for (k, v) in map {
            let s = match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            target.insert(k.clone(), s);
        }
    }
}

/// Normalize a flexible LLM markup spec JSON object into a canonical foenixPDF [`Markup`].
pub fn normalize_markup_spec(
    spec: &Value,
    page_sizes: &[(f64, f64, i32)],
    default_author: &str,
    default_layer: &str,
) -> Result<Markup, String> {
    let raw_type = spec
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or("markup missing required 'type' string")?
        .trim()
        .to_lowercase();

    let (kind, alias_arrow) = match raw_type.as_str() {
        "arrow" => ("line".to_string(), true),
        "text" | "text-box" => ("textbox".to_string(), false),
        "rect" | "box" => ("rectangle".to_string(), false),
        "circle" | "oval" => ("ellipse".to_string(), false),
        "sticky" | "sticky-note" | "comment" => ("note".to_string(), false),
        "cloud+" | "cloud-plus" => ("cloudplus".to_string(), false),
        other => (other.to_string(), false),
    };

    const SUPPORTED: &[&str] = &[
        "pen", "highlighter", "line", "polyline", "polygon", "rectangle", "ellipse",
        "cloud", "cloudplus", "arc", "dimension", "leader", "textbox", "callout",
        "note", "highlight", "underline", "strikeout", "squiggly", "stamp",
        "measure-length", "measure-polylength", "measure-area", "measure-perimeter",
        "measure-volume", "measure-count", "measure-angle", "measure-radius",
        "hyperlink", "redact", "space", "flag",
    ];
    if !SUPPORTED.contains(&kind.as_str()) {
        return Err(format!("unsupported markup type: '{raw_type}'"));
    }

    let page = spec
        .get("page")
        .and_then(|v| v.as_u64())
        .ok_or("markup missing required 0-based 'page' integer")? as u32;
    if !page_sizes.is_empty() && (page as usize) >= page_sizes.len() {
        return Err(format!(
            "page index {page} out of range (document has {} pages, 0..{})",
            page_sizes.len(),
            page_sizes.len() - 1
        ));
    }
    let (pw, ph) = page_sizes
        .get(page as usize)
        .map(|&(w, h, _)| (w, h))
        .unwrap_or((612.0, 792.0));

    let ts = now_ms();
    let mut m = Markup {
        id: spec
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(next_markup_id),
        kind: kind.clone(),
        page,
        created_at: ts,
        modified_at: ts,
        author: spec
            .get("author")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(default_author)
            .to_string(),
        subject: spec
            .get("subject")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| default_subject_for(&kind))
            .to_string(),
        layer: spec
            .get("layer")
            .and_then(|v| v.as_str())
            .unwrap_or(default_layer)
            .to_string(),
        status: spec
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        label: spec
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        text: spec
            .get("text")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        color: spec
            .get("color")
            .and_then(|v| v.as_str())
            .and_then(normalize_hex_color)
            .unwrap_or_else(|| default_color_for(&kind).to_string()),
        fill_color: spec
            .get("fillColor")
            .and_then(|v| v.as_str())
            .and_then(normalize_hex_color),
        opacity: spec
            .get("opacity")
            .and_then(|v| v.as_f64())
            .unwrap_or(if kind == "highlighter" || kind == "highlight" { 0.45 } else { 1.0 })
            .clamp(0.0, 1.0),
        fill_opacity: spec
            .get("fillOpacity")
            .and_then(|v| v.as_f64())
            .map(|v| v.clamp(0.0, 1.0)),
        line_width: spec
            .get("lineWidth")
            .and_then(|v| v.as_f64())
            .unwrap_or(match kind.as_str() {
                "highlighter" => 12.0,
                "textbox" | "callout" | "cloudplus" => 1.5,
                _ => 2.0,
            })
            .clamp(0.0, 72.0),
        line_style: spec
            .get("lineStyle")
            .and_then(|v| v.as_str())
            .unwrap_or(match kind.as_str() {
                "space" | "hyperlink" => "dashed",
                _ => "solid",
            })
            .to_string(),
        font_size: spec
            .get("fontSize")
            .and_then(|v| v.as_f64())
            .unwrap_or(if pw.max(ph) > 1200.0 { 12.0 } else { 10.0 })
            .clamp(4.0, 144.0),
        font_family: spec
            .get("fontFamily")
            .and_then(|v| v.as_str())
            .unwrap_or("Helvetica")
            .to_string(),
        bold: spec.get("bold").and_then(|v| v.as_bool()).unwrap_or(false),
        italic: spec.get("italic").and_then(|v| v.as_bool()).unwrap_or(false),
        text_align: spec.get("textAlign").and_then(|v| v.as_str()).map(|s| s.to_string()),
        text_color: spec
            .get("textColor")
            .and_then(|v| v.as_str())
            .and_then(normalize_hex_color),
        callout_boxed: spec.get("calloutBoxed").and_then(|v| v.as_bool()),
        box_shape: spec.get("boxShape").and_then(|v| v.as_str()).map(|s| s.to_string()),
        rotation: spec.get("rotation").and_then(|v| v.as_f64()).filter(|v| v.is_finite()).unwrap_or(0.0),
        depth: spec.get("depth").and_then(|v| v.as_f64()).filter(|v| v.is_finite() && *v >= 0.0),
        locked: spec.get("locked").and_then(|v| v.as_bool()).unwrap_or(false),
        count_symbol: spec.get("countSymbol").and_then(|v| v.as_str()).map(|s| s.to_string()),
        flag_direction: spec.get("flagDirection").and_then(|v| v.as_str()).map(|s| s.to_string()),
        arrow_start: spec.get("arrowStart").and_then(|v| v.as_bool()).unwrap_or(false),
        arrow_end: spec
            .get("arrowEnd")
            .and_then(|v| v.as_bool())
            .unwrap_or(alias_arrow),
        line_start: spec.get("lineStart").and_then(|v| v.as_str()).map(|s| s.to_string()),
        line_end: spec
            .get("lineEnd")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| if alias_arrow { Some("arrow".into()) } else { None }),
        ..Default::default()
    };

    if let Some(custom_val) = spec.get("custom") {
        insert_custom_fields(&mut m.custom, custom_val);
    }

    if let Some(hl) = spec.get("hyperlink") {
        if let Ok(parsed) = serde_json::from_value::<HyperlinkTarget>(hl.clone()) {
            m.hyperlink = Some(parsed);
        }
    }
    if let Some(rd) = spec.get("redaction") {
        if let Ok(parsed) = serde_json::from_value::<RedactionData>(rd.clone()) {
            m.redaction = Some(parsed);
        }
    }

    // Geometry resolution (accepts canonical `points` OR ergonomic shorthands; rejects malformed fields)
    let explicit_pts = pts_from_opt_val(spec.get("points"), "points")?;
    let rect_opt = ViewRect::from_opt_val_named(spec.get("rect"), "rect")?;
    let target_opt = pt_from_opt_val(spec.get("target").or_else(|| spec.get("tip")), "target")?;
    let knee_opt = pt_from_opt_val(spec.get("knee"), "knee")?;
    let box_opt = ViewRect::from_opt_val_named(
        spec.get("box").or_else(|| spec.get("calloutBox")),
        "box",
    )?;
    let cloud_opt = ViewRect::from_opt_val_named(spec.get("cloud"), "cloud")?;

    let (est_w, est_h) = estimate_box_size(m.text.as_deref().unwrap_or("Review Note"), m.font_size, 150.0);

    match kind.as_str() {
        "callout" => {
            if let Some(pts) = explicit_pts {
                if pts.len() < 2 {
                    return Err("callout requires at least 2 points ([tip, boxTopLeft]) or target + box".into());
                }
                m.points = pts;
                m.width = Some(spec.get("width").and_then(|v| v.as_f64()).unwrap_or(est_w));
                m.height = Some(spec.get("height").and_then(|v| v.as_f64()).unwrap_or(est_h));
            } else if let Some(tip) = target_opt {
                let bx = box_opt.unwrap_or_else(|| {
                    // Place readable box neatly offset from target within page bounds
                    let bw = spec.get("width").and_then(|v| v.as_f64()).unwrap_or(est_w);
                    let bh = spec.get("height").and_then(|v| v.as_f64()).unwrap_or(est_h);
                    let place_right = tip.x + 60.0 + bw < pw - 16.0;
                    let x = if place_right {
                        (tip.x + 56.0).min((pw - bw - 12.0).max(12.0))
                    } else {
                        (tip.x - 56.0 - bw).max(12.0)
                    };
                    let y = (tip.y - bh * 0.5).clamp(12.0, (ph - bh - 12.0).max(12.0));
                    ViewRect { x, y, w: bw, h: bh }
                });
                let mut pts = vec![tip];
                if let Some(k) = knee_opt {
                    pts.push(k);
                }
                pts.push(Pt { x: bx.x, y: bx.y });
                m.points = pts;
                m.width = Some(bx.w.max(40.0));
                m.height = Some(bx.h.max(20.0));
            } else {
                return Err("callout requires either 'target' (+ optional 'box') or 'points'".into());
            }
            if m.callout_boxed.is_none() {
                m.callout_boxed = Some(true);
            }
            if m.line_start.is_none() {
                m.line_start = Some("arrow".into());
                m.arrow_start = true;
            }
        }
        "cloudplus" => {
            if let Some(pts) = explicit_pts {
                if pts.len() < 3 {
                    return Err("cloudplus points must have at least 3 vertices".into());
                }
                m.points = pts;
            } else if let Some(cr) = cloud_opt.or(rect_opt) {
                m.points = vec![
                    Pt { x: cr.x, y: cr.y },
                    Pt { x: cr.x + cr.w, y: cr.y },
                    Pt { x: cr.x + cr.w, y: cr.y + cr.h },
                    Pt { x: cr.x, y: cr.y + cr.h },
                ];
            } else {
                return Err("cloudplus requires 'cloud'/'rect' or 'points'".into());
            }
            let cb = box_opt.unwrap_or_else(|| {
                let bb = markup_bbox(&m);
                let place_right = bb.x + bb.w + 36.0 + est_w < pw - 12.0;
                let x = if place_right {
                    bb.x + bb.w + 32.0
                } else {
                    (bb.x - 32.0 - est_w).max(12.0)
                };
                let y = bb.y.clamp(12.0, (ph - est_h - 12.0).max(12.0));
                ViewRect { x, y, w: est_w, h: est_h }
            });
            m.callout_box = Some(RectBox {
                x: cb.x,
                y: cb.y,
                w: cb.w.max(40.0),
                h: cb.h.max(20.0),
            });
            if m.callout_boxed.is_none() {
                m.callout_boxed = Some(true);
            }
            if m.line_start.is_none() {
                m.line_start = Some("arrow".into());
                m.arrow_start = true;
            }
        }
        "textbox" | "stamp" => {
            if let Some(r) = rect_opt.or(box_opt) {
                m.points = vec![Pt { x: r.x, y: r.y }];
                m.width = Some(r.w.max(24.0));
                m.height = Some(r.h.max(16.0));
            } else if let Some(pts) = explicit_pts {
                if pts.is_empty() {
                    return Err(format!("{kind} requires at least 1 point or 'rect'"));
                }
                if pts.len() >= 2 && spec.get("width").is_none() {
                    let x = pts[0].x.min(pts[1].x);
                    let y = pts[0].y.min(pts[1].y);
                    m.points = vec![Pt { x, y }];
                    m.width = Some((pts[1].x - pts[0].x).abs().max(24.0));
                    m.height = Some((pts[1].y - pts[0].y).abs().max(16.0));
                } else {
                    m.points = vec![pts[0].clone()];
                    m.width = Some(spec.get("width").and_then(|v| v.as_f64()).unwrap_or(est_w));
                    m.height = Some(spec.get("height").and_then(|v| v.as_f64()).unwrap_or(est_h));
                }
            } else if let Some(p) = target_opt {
                m.points = vec![p];
                m.width = Some(spec.get("width").and_then(|v| v.as_f64()).unwrap_or(est_w));
                m.height = Some(spec.get("height").and_then(|v| v.as_f64()).unwrap_or(est_h));
            } else {
                return Err(format!("{kind} requires 'rect' or 'points'"));
            }
            if kind == "textbox" {
                if m.callout_boxed.is_none() {
                    m.callout_boxed = Some(true);
                }
                if spec.get("fillColor").is_none() {
                    m.fill_color = Some("#ffffff".into());
                    if m.fill_opacity.is_none() {
                        m.fill_opacity = Some(0.9);
                    }
                }
            }
        }
        "note" | "flag" => {
            if let Some(pts) = explicit_pts {
                if pts.is_empty() {
                    return Err(format!("{kind} requires a point"));
                }
                m.points = vec![pts[0].clone()];
            } else if let Some(p) = target_opt {
                m.points = vec![p];
            } else if let Some(r) = rect_opt {
                m.points = vec![Pt { x: r.x, y: r.y }];
            } else {
                return Err(format!("{kind} requires 'points' or 'target'"));
            }
            if kind == "flag" {
                if let Some(w) = spec.get("width").and_then(|v| v.as_f64()) {
                    m.width = Some(w.max(24.0));
                }
                if let Some(h) = spec.get("height").and_then(|v| v.as_f64()) {
                    m.height = Some(h.max(16.0));
                }
            }
        }
        "cloud" | "polygon" | "space" | "measure-area" | "measure-perimeter" | "measure-volume" => {
            if let Some(pts) = explicit_pts {
                if pts.len() < 3 {
                    return Err(format!("{kind} requires at least 3 points or 'rect'"));
                }
                m.points = pts;
            } else if let Some(r) = rect_opt {
                m.points = vec![
                    Pt { x: r.x, y: r.y },
                    Pt { x: r.x + r.w, y: r.y },
                    Pt { x: r.x + r.w, y: r.y + r.h },
                    Pt { x: r.x, y: r.y + r.h },
                ];
            } else {
                return Err(format!("{kind} requires 'points' (3+) or 'rect'"));
            }
            if kind == "space" && spec.get("fillColor").is_none() {
                m.fill_color = Some("#38bdf8".into());
                if m.fill_opacity.is_none() {
                    m.fill_opacity = Some(0.16);
                }
            }
        }
        "rectangle" | "ellipse" | "highlight" | "redact" | "hyperlink" | "measure-radius" => {
            if let Some(r) = rect_opt {
                m.points = vec![
                    Pt { x: r.x, y: r.y },
                    Pt { x: r.x + r.w, y: r.y + r.h },
                ];
            } else if let Some(pts) = explicit_pts {
                if pts.len() < 2 {
                    return Err(format!("{kind} requires 2 points or 'rect'"));
                }
                m.points = vec![pts[0].clone(), pts[1].clone()];
            } else {
                return Err(format!("{kind} requires 'rect' or 2 'points'"));
            }
        }
        "measure-count" => {
            if let Some(pts) = explicit_pts {
                if pts.is_empty() {
                    return Err("measure-count requires at least 1 point".into());
                }
                m.points = pts;
            } else if let Some(p) = target_opt {
                m.points = vec![p];
            } else {
                return Err("measure-count requires 'points' or 'target'".into());
            }
            m.count_index = Some(m.points.len() as i64);
        }
        "measure-angle" | "arc" => {
            let pts = explicit_pts.ok_or(format!("{kind} requires 3 'points'"))?;
            if pts.len() < 3 {
                return Err(format!("{kind} requires 3 points"));
            }
            m.points = pts;
        }
        _ => {
            // line, leader, polyline, pen, highlighter, dimension, underline, strikeout, squiggly, measure-length, measure-polylength
            if let Some(pts) = explicit_pts {
                if pts.len() < 2 {
                    return Err(format!("{kind} requires at least 2 points"));
                }
                m.points = pts;
            } else if let Some(r) = rect_opt {
                // Convenient for underline/strikeout/squiggly over a text bounding box
                let y = match kind.as_str() {
                    "strikeout" => r.y + r.h * 0.5,
                    _ => r.y + r.h,
                };
                m.points = vec![Pt { x: r.x, y }, Pt { x: r.x + r.w, y }];
            } else {
                return Err(format!("{kind} requires 'points' (2+)"));
            }
        }
    }

    Ok(m)
}

/// Apply a partial JSON update onto an existing [`Markup`].
pub fn apply_markup_patch(m: &mut Markup, patch: &Value, page_sizes: &[(f64, f64, i32)]) -> Result<(), String> {
    if let Some(v) = patch.get("text").and_then(|v| v.as_str()) {
        m.text = Some(v.to_string());
    }
    if let Some(v) = patch.get("subject").and_then(|v| v.as_str()) {
        m.subject = v.to_string();
    }
    if let Some(v) = patch.get("status").and_then(|v| v.as_str()) {
        m.status = v.to_string();
    }
    if let Some(v) = patch.get("layer").and_then(|v| v.as_str()) {
        m.layer = v.to_string();
    }
    if let Some(v) = patch.get("label").and_then(|v| v.as_str()) {
        m.label = v.to_string();
    }
    if let Some(v) = patch.get("color").and_then(|v| v.as_str()).and_then(normalize_hex_color) {
        m.color = v;
    }
    if let Some(v) = patch.get("fillColor") {
        if v.is_null() {
            m.fill_color = None;
        } else if let Some(s) = v.as_str() {
            let t = s.trim();
            if t.is_empty() || t.eq_ignore_ascii_case("none") || t.eq_ignore_ascii_case("transparent") {
                m.fill_color = None;
            } else if let Some(hex) = normalize_hex_color(t) {
                m.fill_color = Some(hex);
            }
        }
    }
    if let Some(v) = patch.get("opacity").and_then(|v| v.as_f64()) {
        m.opacity = v.clamp(0.0, 1.0);
    }
    if let Some(v) = patch.get("fillOpacity").and_then(|v| v.as_f64()) {
        m.fill_opacity = Some(v.clamp(0.0, 1.0));
    }
    if let Some(v) = patch.get("lineWidth").and_then(|v| v.as_f64()) {
        m.line_width = v.clamp(0.0, 72.0);
    }
    if let Some(v) = patch.get("lineStyle").and_then(|v| v.as_str()) {
        m.line_style = v.to_string();
    }
    if let Some(v) = patch.get("fontSize").and_then(|v| v.as_f64()) {
        m.font_size = v.clamp(4.0, 144.0);
    }
    if let Some(v) = patch.get("bold").and_then(|v| v.as_bool()) {
        m.bold = v;
    }
    if let Some(v) = patch.get("italic").and_then(|v| v.as_bool()) {
        m.italic = v;
    }
    if let Some(v) = patch.get("textAlign").and_then(|v| v.as_str()) {
        m.text_align = Some(v.to_string());
    }
    if let Some(v) = patch.get("textColor").and_then(|v| v.as_str()).and_then(normalize_hex_color) {
        m.text_color = Some(v);
    }
    if let Some(v) = patch.get("calloutBoxed").and_then(|v| v.as_bool()) {
        m.callout_boxed = Some(v);
    }
    if let Some(v) = patch.get("boxShape").and_then(|v| v.as_str()) {
        m.box_shape = Some(v.to_string());
    }
    if let Some(v) = patch.get("arrowStart").and_then(|v| v.as_bool()) {
        m.arrow_start = v;
    }
    if let Some(v) = patch.get("arrowEnd").and_then(|v| v.as_bool()) {
        m.arrow_end = v;
    }
    if let Some(v) = patch.get("lineStart").and_then(|v| v.as_str()) {
        m.line_start = Some(v.to_string());
    }
    if let Some(v) = patch.get("lineEnd").and_then(|v| v.as_str()) {
        m.line_end = Some(v.to_string());
    }
    if let Some(v) = patch.get("locked").and_then(|v| v.as_bool()) {
        m.locked = v;
    }
    if let Some(v) = patch.get("rotation").and_then(|v| v.as_f64()) {
        if v.is_finite() {
            m.rotation = v;
        }
    }
    if let Some(v) = patch.get("depth").and_then(|v| v.as_f64()) {
        if v.is_finite() && v >= 0.0 {
            m.depth = Some(v);
        }
    }
    if let Some(custom_val) = patch.get("custom") {
        insert_custom_fields(&mut m.custom, custom_val);
    }

    let box_opt = ViewRect::from_opt_val_named(
        patch.get("box").or_else(|| patch.get("calloutBox")),
        "box",
    )?;
    let target_opt = pt_from_opt_val(patch.get("target").or_else(|| patch.get("tip")), "target")?;
    let knee_opt = pt_from_opt_val(patch.get("knee"), "knee")?;
    let cloud_opt = ViewRect::from_opt_val_named(patch.get("cloud"), "cloud")?;
    let rect_opt = ViewRect::from_opt_val_named(patch.get("rect"), "rect")?;
    let pts_opt = pts_from_opt_val(patch.get("points"), "points")?;

    if let Some(pts) = pts_opt {
        if pts.is_empty() {
            return Err("invalid 'points': array cannot be empty".into());
        }
        m.points = pts;
    } else if m.kind == "callout" && (box_opt.is_some() || target_opt.is_some() || knee_opt.is_some()) {
        // Preserve untouched parts of a callout when patching only box, target, or knee
        let tip = target_opt
            .or_else(|| m.points.first().cloned())
            .unwrap_or(Pt { x: 0.0, y: 0.0 });
        let cur_box_tl = m.points.last().cloned().unwrap_or(Pt { x: tip.x + 56.0, y: tip.y });
        let bx = box_opt.unwrap_or(ViewRect {
            x: cur_box_tl.x,
            y: cur_box_tl.y,
            w: m.width.unwrap_or(140.0),
            h: m.height.unwrap_or(40.0),
        });
        let knee = knee_opt.or_else(|| if m.points.len() >= 3 { Some(m.points[1].clone()) } else { None });
        let mut pts = vec![tip];
        if let Some(k) = knee {
            pts.push(k);
        }
        pts.push(Pt { x: bx.x, y: bx.y });
        m.points = pts;
        m.width = Some(bx.w.max(40.0));
        m.height = Some(bx.h.max(20.0));
    } else if m.kind == "cloudplus" && (box_opt.is_some() || cloud_opt.is_some() || rect_opt.is_some()) {
        // Preserve callout_box when patching only cloud, and preserve cloud polygon when patching only box
        if let Some(cr) = cloud_opt.or(rect_opt) {
            m.points = vec![
                Pt { x: cr.x, y: cr.y },
                Pt { x: cr.x + cr.w, y: cr.y },
                Pt { x: cr.x + cr.w, y: cr.y + cr.h },
                Pt { x: cr.x, y: cr.y + cr.h },
            ];
        }
        if let Some(cb) = box_opt {
            m.callout_box = Some(RectBox {
                x: cb.x,
                y: cb.y,
                w: cb.w.max(40.0),
                h: cb.h.max(20.0),
            });
        }
    } else if rect_opt.is_some() || target_opt.is_some() || box_opt.is_some() || cloud_opt.is_some() {
        // Re-normalize geometry if shorthand geometry fields were patched
        let mut synth = patch.clone();
        if let Some(obj) = synth.as_object_mut() {
            obj.insert("type".into(), json!(m.kind));
            obj.insert("page".into(), json!(m.page));
            if !obj.contains_key("text") {
                if let Some(t) = &m.text {
                    obj.insert("text".into(), json!(t));
                }
            }
        }
        if let Ok(rebuilt) = normalize_markup_spec(&synth, page_sizes, &m.author, &m.layer) {
            m.points = rebuilt.points;
            if rebuilt.width.is_some() { m.width = rebuilt.width; }
            if rebuilt.height.is_some() { m.height = rebuilt.height; }
            if rebuilt.callout_box.is_some() { m.callout_box = rebuilt.callout_box; }
        }
    }

    if let Some(w) = patch.get("width").and_then(|v| v.as_f64()) {
        if w.is_finite() && w > 0.0 {
            m.width = Some(w.max(24.0));
        }
    }
    if let Some(h) = patch.get("height").and_then(|v| v.as_f64()) {
        if h.is_finite() && h > 0.0 {
            m.height = Some(h.max(16.0));
        }
    }
    m.modified_at = now_ms();
    Ok(())
}

fn ensure_layer_in_payload(payload: &mut SavePayload, layer: &str) {
    if layer.trim().is_empty() {
        return;
    }
    if let Some(arr) = payload.layers.as_array_mut() {
        let exists = arr.iter().any(|l| {
            l.get("name")
                .and_then(|n| n.as_str())
                .map(|n| n.eq_ignore_ascii_case(layer))
                .unwrap_or(false)
        });
        if !exists {
            arr.push(json!({ "name": layer, "visible": true, "locked": false }));
        }
    } else if payload.layers.is_null() {
        payload.layers = json!([{ "name": layer, "visible": true, "locked": false }]);
    }
}

fn markup_summary_json(m: &Markup, source: &str) -> Value {
    let bbox = markup_bbox(m);
    let mut obj = json!({
        "id": m.id,
        "source": source,
        "type": m.kind,
        "page": m.page,
        "pageNumber": m.page + 1,
        "bbox": bbox,
        "points": m.points,
        "text": m.text,
        "subject": m.subject,
        "author": m.author,
        "status": m.status,
        "layer": m.layer,
        "label": m.label,
        "color": m.color,
        "fillColor": m.fill_color,
        "opacity": m.opacity,
        "lineWidth": m.line_width,
        "fontSize": m.font_size,
        "locked": m.locked,
        "createdAt": m.created_at,
        "modifiedAt": m.modified_at,
    });
    if let Some(w) = m.width { obj["width"] = json!(w); }
    if let Some(h) = m.height { obj["height"] = json!(h); }
    if let Some(d) = m.depth { obj["depth"] = json!(d); }
    if let Some(cb) = &m.callout_box { obj["calloutBox"] = json!(cb); }
    if let Some(mv) = m.measured_value { obj["measuredValue"] = json!(mv); }
    if let Some(ci) = m.count_index { obj["countIndex"] = json!(ci); }
    if let Some(replies) = &m.replies {
        if !replies.is_empty() {
            obj["replies"] = json!(replies);
        }
    }
    if !m.custom.is_empty() {
        obj["custom"] = json!(m.custom);
    }
    obj
}

// =============================================================================
// Coordinate grid + embedded 5x7 bitmap font renderer on RGBA buffers
// =============================================================================

fn glyph_5x7(c: char) -> [u8; 7] {
    match c {
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        '3' => [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        '6' => [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
        '-' => [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
        '.' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
        ',' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00110, 0b00100, 0b01000],
        '(' => [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
        ')' => [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
        'p' => [0b00000, 0b00000, 0b11110, 0b10001, 0b11110, 0b10000, 0b10000],
        't' => [0b00100, 0b00100, 0b11110, 0b00100, 0b00100, 0b00101, 0b00010],
        'x' => [0b00000, 0b00000, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001],
        'y' => [0b00000, 0b00000, 0b10001, 0b10001, 0b01111, 0b00001, 0b01110],
        _ => [0; 7],
    }
}

fn blend_px(rgba: &mut [u8], w: u32, h: u32, x: i32, y: i32, color: [u8; 4]) {
    if x < 0 || y < 0 || x >= w as i32 || y >= h as i32 {
        return;
    }
    let idx = ((y as u32 * w + x as u32) * 4) as usize;
    if idx + 3 >= rgba.len() {
        return;
    }
    let [r, g, b, a] = color;
    let alpha = a as f32 / 255.0;
    let inv = 1.0 - alpha;
    rgba[idx] = (r as f32 * alpha + rgba[idx] as f32 * inv).round() as u8;
    rgba[idx + 1] = (g as f32 * alpha + rgba[idx + 1] as f32 * inv).round() as u8;
    rgba[idx + 2] = (b as f32 * alpha + rgba[idx + 2] as f32 * inv).round() as u8;
    rgba[idx + 3] = 255;
}

fn draw_badge_text(rgba: &mut [u8], w: u32, h: u32, x: i32, y: i32, text: &str, scale: i32) {
    let char_w = 6 * scale;
    let char_h = 7 * scale;
    let pad_x = 3 * scale;
    let pad_y = 2 * scale;
    let box_w = (text.chars().count() as i32) * char_w - scale + pad_x * 2;
    let box_h = char_h + pad_y * 2;

    for dy in 0..box_h {
        for dx in 0..box_w {
            blend_px(rgba, w, h, x + dx, y + dy, [15, 23, 42, 205]);
        }
    }
    for (ci, ch) in text.chars().enumerate() {
        let rows = glyph_5x7(ch);
        let cx = x + pad_x + (ci as i32) * char_w;
        let cy = y + pad_y;
        for (ry, row_bits) in rows.iter().enumerate() {
            for rx in 0..5 {
                if (row_bits >> (4 - rx)) & 1 == 1 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            blend_px(
                                rgba,
                                w,
                                h,
                                cx + rx * scale + sx,
                                cy + (ry as i32) * scale + sy,
                                [248, 250, 252, 255],
                            );
                        }
                    }
                }
            }
        }
    }
}

fn choose_grid_step(span_pt: f64) -> f64 {
    const STEPS: &[f64] = &[5.0, 10.0, 20.0, 25.0, 50.0, 100.0, 200.0, 250.0, 500.0, 1000.0];
    let target = (span_pt / 8.0).max(5.0);
    for &s in STEPS {
        if s >= target {
            return s;
        }
    }
    1000.0
}

/// Overlay a subtle coordinate grid and top/left PDF-point rulers onto an RGBA
/// render covering view-space region `region` at `scale` px/pt.
pub fn draw_coord_grid_rgba(rgba: &mut [u8], w: u32, h: u32, region: ViewRect, scale: f64) {
    let font_scale = if w.max(h) >= 1200 { 2 } else { 1 };
    let step_x = choose_grid_step(region.w);
    let step_y = choose_grid_step(region.h);

    // Subtle top and left ruler backdrop strips
    let top_bar_h = 11 * font_scale + 4;
    let left_bar_w = 28 * font_scale + 4;
    for y in 0..top_bar_h.min(h as i32) {
        for x in 0..(w as i32) {
            blend_px(rgba, w, h, x, y, [241, 245, 249, 130]);
        }
    }
    for y in top_bar_h..(h as i32) {
        for x in 0..left_bar_w.min(w as i32) {
            blend_px(rgba, w, h, x, y, [241, 245, 249, 130]);
        }
    }

    // Vertical grid lines & X coordinate labels
    let first_x = (region.x / step_x).ceil() * step_x;
    let mut gx = first_x;
    while gx <= region.x + region.w + 0.01 {
        let px = ((gx - region.x) * scale).round() as i32;
        if px >= 0 && px < w as i32 {
            for py in 0..(h as i32) {
                if py % 4 < 3 {
                    blend_px(rgba, w, h, px, py, [37, 99, 235, 68]);
                }
            }
            if px > left_bar_w + 4 && px < (w as i32) - 30 {
                let lbl = format!("{}", gx.round() as i64);
                draw_badge_text(rgba, w, h, px + 2, 2, &lbl, font_scale);
            }
        }
        gx += step_x;
    }

    // Horizontal grid lines & Y coordinate labels
    let first_y = (region.y / step_y).ceil() * step_y;
    let mut gy = first_y;
    while gy <= region.y + region.h + 0.01 {
        let py = ((gy - region.y) * scale).round() as i32;
        if py >= 0 && py < h as i32 {
            for px in 0..(w as i32) {
                if px % 4 < 3 {
                    blend_px(rgba, w, h, px, py, [37, 99, 235, 68]);
                }
            }
            if py > top_bar_h + 2 && py < (h as i32) - 16 {
                let lbl = format!("{}", gy.round() as i64);
                draw_badge_text(rgba, w, h, 2, py + 2, &lbl, font_scale);
            }
        }
        gy += step_y;
    }

    // Origin/units corner pill
    draw_badge_text(rgba, w, h, 2, 2, "pt", font_scale);
}

fn encode_rgba(w: u32, h: u32, rgba: &[u8], format: &str) -> Result<(Vec<u8>, &'static str), String> {
    if format.eq_ignore_ascii_case("jpeg") || format.eq_ignore_ascii_case("jpg") {
        let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
        for px in rgba.chunks_exact(4) {
            rgb.push(px[0]);
            rgb.push(px[1]);
            rgb.push(px[2]);
        }
        let mut buf = Vec::with_capacity(rgb.len() / 8);
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 86);
        enc.encode(&rgb, w, h, image::ExtendedColorType::Rgb8)
            .map_err(|e| format!("encode jpeg: {e}"))?;
        Ok((buf, "image/jpeg"))
    } else if format.is_empty() || format.eq_ignore_ascii_case("png") {
        let mut buf = Vec::with_capacity((w as usize) * (h as usize) / 2);
        let enc = image::codecs::png::PngEncoder::new_with_quality(
            &mut buf,
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::Sub,
        );
        enc.write_image(rgba, w, h, image::ExtendedColorType::Rgba8)
            .map_err(|e| format!("encode png: {e}"))?;
        Ok((buf, "image/png"))
    } else {
        Err(format!("unsupported image format '{format}': expected 'png' or 'jpeg'"))
    }
}

pub struct RenderedRegion {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
    pub out_w: u32,
    pub out_h: u32,
    pub region: ViewRect,
    pub scale: f64,
    pub page_size: (f64, f64),
}

/// Render a full page or cropped region from an ALREADY-OPEN PDFium render key
/// (used by both the in-app Agent sidebar and the headless CLI/MCP path).
pub fn render_key_region(
    render_key: &str,
    page: u32,
    rect: Option<ViewRect>,
    max_dim: u32,
    grid: bool,
    format: &str,
) -> Result<RenderedRegion, String> {
    let (pw_f32, ph_f32) = render::page_display_size_blocking(render_key, page as i32)?;
    let pw = pw_f32 as f64;
    let ph = ph_f32 as f64;

    let region = match rect {
        Some(r) => {
            if r.w <= 0.0 || r.h <= 0.0 {
                return Err(format!(
                    "rect width and height must be positive (got w={}, h={})",
                    r.w, r.h
                ));
            }
            let x0 = r.x.max(0.0);
            let y0 = r.y.max(0.0);
            let x1 = (r.x + r.w).min(pw);
            let y1 = (r.y + r.h).min(ph);
            if x1 - x0 < 0.5 || y1 - y0 < 0.5 {
                return Err(format!(
                    "rect ({}, {}, {}x{}) is outside page {} bounds (0..{:.1}, 0..{:.1})",
                    r.x, r.y, r.w, r.h, page, pw, ph
                ));
            }
            ViewRect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
        }
        None => ViewRect { x: 0.0, y: 0.0, w: pw, h: ph },
    };

    let max_px = max_dim.clamp(256, 3200) as f64;
    let scale = (max_px / region.w.max(region.h).max(1.0)).clamp(0.25, 10.0);
    let out_w = ((region.w * scale).round() as u32).clamp(1, 3200);
    let out_h = ((region.h * scale).round() as u32).clamp(1, 3200);
    let tile_x = (region.x * scale).round() as f32;
    let tile_y = (region.y * scale).round() as f32;

    let mut rgba = render::tile_blocking(
        render_key.to_string(),
        page as i32,
        scale as f32,
        tile_x,
        tile_y,
        out_w,
        out_h,
        false,
    )?;

    if grid {
        draw_coord_grid_rgba(&mut rgba, out_w, out_h, region, scale);
    }

    let (bytes, mime) = encode_rgba(out_w, out_h, &rgba, format)?;
    Ok(RenderedRegion {
        bytes,
        mime,
        out_w,
        out_h,
        region,
        scale,
        page_size: (pw, ph),
    })
}

// =============================================================================
// Tool Implementations (file-backed, used by CLI / MCP / HTTP / tests)
// =============================================================================

fn require_path(args: &Value) -> Result<&str, String> {
    args.get("path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "missing required 'path' parameter".to_string())
}

pub fn tool_get_pdf_info(path: &str) -> Result<Value, String> {
    let raw = std::fs::read(path).map_err(|e| format!("read {path}: {e}"))?;
    let doc = load_pdf_mem(&raw).map_err(|e| format!("parse pdf: {e}"))?;
    let encrypted = doc.is_encrypted();
    let page_sizes_raw = page_view_sizes_from_doc(&doc);

    let payload = extract_foenix_data_impl(Some(path.to_string()), None)
        .ok()
        .flatten();
    let mut existing_ids: BTreeSet<String> = BTreeSet::new();
    if let Some(p) = &payload {
        for m in &p.markups {
            existing_ids.insert(m.id.clone());
            if let Some(nm) = &m.external_nm {
                existing_ids.insert(nm.clone());
            }
        }
        if let Some(nms) = &p.imported_annot_nms {
            for nm in nms {
                existing_ids.insert(nm.clone());
            }
        }
    }
    let ext = if encrypted {
        None
    } else {
        Some(import_external_markups_from_doc(&doc, &existing_ids))
    };

    let mut per_page_foenix: HashMap<u32, usize> = HashMap::new();
    let mut per_page_external: HashMap<u32, usize> = HashMap::new();
    let foenix_count = payload.as_ref().map(|p| p.markups.len()).unwrap_or(0);
    if let Some(p) = &payload {
        for m in &p.markups {
            *per_page_foenix.entry(m.page).or_insert(0) += 1;
        }
    }
    let external_count = ext.as_ref().map(|e| e.markups.len()).unwrap_or(0);
    if let Some(e) = &ext {
        for m in &e.markups {
            *per_page_external.entry(m.page).or_insert(0) += 1;
        }
    }

    // Use zero-copy fast PDFium open for labels, outline, metadata, and OCGs
    let native_info = RenderDocGuard::open_file(path)
        .ok()
        .and_then(|g| g.info.clone());

    let pages: Vec<Value> = page_sizes_raw
        .iter()
        .enumerate()
        .map(|(i, &(w, h, rot))| {
            let p0 = i as u32;
            let label = native_info
                .as_ref()
                .and_then(|ni| ni.page_labels.get(i))
                .cloned()
                .or_else(|| {
                    payload
                        .as_ref()
                        .and_then(|p| p.page_labels.as_ref())
                        .and_then(|ls| ls.get(i))
                        .cloned()
                })
                .unwrap_or_else(|| format!("{}", i + 1));
            json!({
                "page": p0,
                "pageNumber": i + 1,
                "label": label,
                "widthPt": (w * 100.0).round() / 100.0,
                "heightPt": (h * 100.0).round() / 100.0,
                "rotation": rot,
                "foenixMarkups": per_page_foenix.get(&p0).copied().unwrap_or(0),
                "externalMarkups": per_page_external.get(&p0).copied().unwrap_or(0),
            })
        })
        .collect();

    let iso_scales = read_page_scales(&doc);
    let ocgs = if encrypted {
        Vec::new()
    } else {
        extract_ocgs_from_doc(&doc)
    };

    Ok(json!({
        "path": path,
        "bytes": raw.len(),
        "encrypted": encrypted,
        "numPages": pages.len(),
        "coordinateSystem": "view-space PDF points (1 pt = 1/72 in), origin top-left (0,0), X right, Y down",
        "pages": pages,
        "totalMarkups": {
            "foenix": foenix_count,
            "external": external_count,
            "total": foenix_count + external_count,
        },
        "calibrations": payload.as_ref().map(|p| p.calibrations.clone()).unwrap_or(Value::Null),
        "pdfScales": iso_scales,
        "layers": payload.as_ref().map(|p| p.layers.clone()).unwrap_or(Value::Null),
        "spaces": payload.as_ref().and_then(|p| p.spaces.clone()).unwrap_or(Value::Null),
        "bookmarks": native_info.as_ref().map(|ni| json!(ni.outline)).unwrap_or_else(|| {
            payload.as_ref().map(|p| json!(p.bookmarks)).unwrap_or_else(|| json!([]))
        }),
        "meta": native_info.as_ref().map(|ni| json!(ni.meta)).unwrap_or_else(|| {
            payload.as_ref().map(|p| json!(p.meta)).unwrap_or(Value::Null)
        }),
        "ocgs": ocgs,
    }))
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    let mut i = max_bytes.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn format_page_text_boxes(
    page: u32,
    pw: f32,
    ph: f32,
    rect: Option<ViewRect>,
    boxes: &[NativeTextBox],
) -> Value {
    let filtered: Vec<&NativeTextBox> = boxes
        .iter()
        .filter(|b| !b.text.trim().is_empty())
        .filter(|b| {
            if let Some(r) = rect {
                let br = ViewRect { x: b.x, y: b.y, w: b.w, h: b.h };
                r.intersects(&br)
            } else {
                true
            }
        })
        .collect();

    let total_items = filtered.len();
    let max_items = if rect.is_some() { 2000 } else { 800 };
    let truncated = total_items > max_items;
    let items: Vec<Value> = filtered
        .iter()
        .take(max_items)
        .map(|b| {
            json!({
                "text": b.text.trim(),
                "x": (b.x * 100.0).round() / 100.0,
                "y": (b.y * 100.0).round() / 100.0,
                "w": (b.w * 100.0).round() / 100.0,
                "h": (b.h * 100.0).round() / 100.0,
            })
        })
        .collect();

    let mut full_text: String = filtered
        .iter()
        .map(|b| b.text.trim())
        .collect::<Vec<_>>()
        .join(" ");
    if full_text.len() > 24_000 {
        full_text.truncate(floor_char_boundary(&full_text, 24_000));
        full_text.push('…');
    }

    json!({
        "page": page,
        "pageNumber": page + 1,
        "pageSize": { "w": pw, "h": ph },
        "region": rect,
        "itemCount": items.len(),
        "totalItems": total_items,
        "truncated": truncated,
        "hint": if truncated { Some("Pass rect: {x, y, w, h} to retrieve all text boxes inside a specific area.") } else { None },
        "fullText": full_text,
        "items": items,
    })
}

pub fn tool_get_page_text(path: &str, page: u32, rect: Option<ViewRect>) -> Result<Value, String> {
    let guard = RenderDocGuard::open_file(path)?;
    let (pw, ph) = render::page_display_size_blocking(&guard.key, page as i32)?;
    let boxes = render::page_text_boxes_blocking(guard.key.clone(), page as i32)?;
    Ok(format_page_text_boxes(page, pw, ph, rect, &boxes))
}

fn search_key_text(
    render_key: &str,
    query: &str,
    page: Option<u32>,
    case_sensitive: bool,
) -> Result<Value, String> {
    if query.trim().is_empty() {
        return Err("search query cannot be empty".into());
    }
    let hits = if let Some(p) = page {
        render::search_page_blocking(
            render_key.to_string(),
            p,
            query.to_string(),
            case_sensitive,
            200,
        )?
    } else {
        render::search_doc_blocking_ex(
            render_key.to_string(),
            query.to_string(),
            case_sensitive,
            false,
            false,
            200,
        )?
    };
    let filtered: Vec<Value> = hits
        .into_iter()
        .take(200)
        .map(|h| {
            let bbox = NativeRect {
                x: (h.rect.x * 100.0).round() / 100.0,
                y: (h.rect.y * 100.0).round() / 100.0,
                w: (h.rect.w * 100.0).round() / 100.0,
                h: (h.rect.h * 100.0).round() / 100.0,
            };
            json!({
                "page": h.page,
                "pageNumber": h.page + 1,
                "snippet": h.snippet,
                "bbox": bbox,
                "rect": bbox,
            })
        })
        .collect();
    Ok(json!({
        "query": query,
        "hitCount": filtered.len(),
        "hits": filtered,
    }))
}

pub fn tool_search_text(
    path: &str,
    query: &str,
    page: Option<u32>,
    case_sensitive: bool,
) -> Result<Value, String> {
    if query.trim().is_empty() {
        return Err("search query cannot be empty".into());
    }
    let guard = RenderDocGuard::open_file(path)?;
    search_key_text(&guard.key, query, page, case_sensitive)
}

pub fn tool_render_page(
    path: &str,
    page: u32,
    rect: Option<ViewRect>,
    max_dim: u32,
    grid: bool,
    format: &str,
    output_path: Option<&str>,
) -> Result<Value, String> {
    let guard = RenderDocGuard::open_file(path)?;
    let RenderedRegion {
        bytes,
        mime,
        out_w,
        out_h,
        region,
        scale,
        page_size: (pw, ph),
    } = render_key_region(&guard.key, page, rect, max_dim, grid, format)?;

    if let Some(out) = output_path {
        if let Some(parent) = std::path::Path::new(out).parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
            }
        }
        std::fs::write(out, &bytes).map_err(|e| format!("write {out}: {e}"))?;
        return Ok(json!({
            "page": page,
            "pageNumber": page + 1,
            "outputPath": out,
            "mimeType": mime,
            "imageWidthPx": out_w,
            "imageHeightPx": out_h,
            "pageSizePt": { "w": pw, "h": ph },
            "regionPt": region,
            "scalePxPerPt": (scale * 1000.0).round() / 1000.0,
            "grid": grid,
            "bytes": bytes.len(),
        }));
    }

    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(json!({
        "page": page,
        "pageNumber": page + 1,
        "mimeType": mime,
        "imageWidthPx": out_w,
        "imageHeightPx": out_h,
        "pageSizePt": { "w": pw, "h": ph },
        "regionPt": region,
        "scalePxPerPt": (scale * 1000.0).round() / 1000.0,
        "grid": grid,
        "imageBase64": b64,
    }))
}

pub fn tool_list_markups(path: &str, args: &Value) -> Result<Value, String> {
    let raw = std::fs::read(path).map_err(|e| format!("read {path}: {e}"))?;
    let doc = load_pdf_mem(&raw).map_err(|e| format!("parse pdf: {e}"))?;
    let payload = extract_foenix_data_impl(Some(path.to_string()), None)
        .ok()
        .flatten();

    let mut existing_ids: BTreeSet<String> = BTreeSet::new();
    let mut combined: Vec<(Markup, &'static str)> = Vec::new();
    if let Some(p) = &payload {
        for m in &p.markups {
            existing_ids.insert(m.id.clone());
            if let Some(nm) = &m.external_nm {
                existing_ids.insert(nm.clone());
            }
            combined.push((m.clone(), "foenix"));
        }
        if let Some(nms) = &p.imported_annot_nms {
            for nm in nms {
                existing_ids.insert(nm.clone());
            }
        }
    }
    if !doc.is_encrypted() {
        let ext = import_external_markups_from_doc(&doc, &existing_ids);
        for m in ext.markups {
            combined.push((m, "external"));
        }
    }

    let f_page = match args.get("page") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            v.as_u64()
                .ok_or("list_markups 'page' must be a non-negative 0-based integer")?
                as u32,
        ),
    };
    let f_type = args.get("type").and_then(|v| v.as_str()).map(|s| s.to_lowercase());
    let f_author = args.get("author").and_then(|v| v.as_str()).map(|s| s.to_lowercase());
    let f_status = args.get("status").and_then(|v| v.as_str()).map(|s| s.to_lowercase());
    let f_layer = args.get("layer").and_then(|v| v.as_str()).map(|s| s.to_lowercase());
    let f_subject = args.get("subject").and_then(|v| v.as_str()).map(|s| s.to_lowercase());
    let f_query = args.get("query").and_then(|v| v.as_str()).map(|s| s.to_lowercase());
    let f_rect = ViewRect::from_opt_val(args.get("rect"))?;

    let mut items = Vec::new();
    for (m, src) in &combined {
        if let Some(p) = f_page {
            if m.page != p { continue; }
        }
        if let Some(t) = &f_type {
            if m.kind.to_lowercase() != *t { continue; }
        }
        if let Some(a) = &f_author {
            if !m.author.to_lowercase().contains(a) { continue; }
        }
        if let Some(s) = &f_status {
            if m.status.to_lowercase() != *s { continue; }
        }
        if let Some(l) = &f_layer {
            if m.layer.to_lowercase() != *l { continue; }
        }
        if let Some(sub) = &f_subject {
            if !m.subject.to_lowercase().contains(sub) { continue; }
        }
        if let Some(q) = &f_query {
            let in_text = m.text.as_deref().unwrap_or("").to_lowercase().contains(q);
            let in_subj = m.subject.to_lowercase().contains(q);
            let in_lbl = m.label.to_lowercase().contains(q);
            let in_rep = m
                .replies
                .as_ref()
                .map(|rs| rs.iter().any(|r| r.text.to_lowercase().contains(q)))
                .unwrap_or(false);
            if !in_text && !in_subj && !in_lbl && !in_rep {
                continue;
            }
        }
        if let Some(r) = f_rect {
            if !r.intersects(&markup_bbox(m)) {
                continue;
            }
        }
        items.push(markup_summary_json(m, src));
    }

    Ok(json!({
        "totalInDocument": combined.len(),
        "returnedCount": items.len(),
        "markups": items,
        "calibrations": payload.as_ref().map(|p| p.calibrations.clone()).unwrap_or(Value::Null),
        "spaces": payload.as_ref().and_then(|p| p.spaces.clone()).unwrap_or(Value::Null),
    }))
}

type PageViewSize = (f64, f64, i32);

fn load_or_init_payload(path: &str) -> Result<(SavePayload, Vec<PageViewSize>, Document), String> {
    let raw = std::fs::read(path).map_err(|e| format!("read {path}: {e}"))?;
    let doc = load_pdf_mem(&raw).map_err(|e| format!("parse pdf: {e}"))?;
    if doc.is_encrypted() {
        return Err("PDF is password-protected / encrypted; cannot modify markups without decrypting first".into());
    }
    let page_sizes = page_view_sizes_from_doc(&doc);
    let payload = extract_foenix_data_impl(Some(path.to_string()), None)?
        .unwrap_or_default();
    Ok((payload, page_sizes, doc))
}

fn ensure_parent_dir(out_path: &str) -> Result<(), String> {
    if let Some(parent) = std::path::Path::new(out_path).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
    }
    Ok(())
}

/// If a target markup ID belongs to an un-adopted external ISO 32000 annotation,
/// adopt it cleanly into `payload.markups` + `payload.imported_annot_nms` so
/// saving replaces the external annotation rather than duplicating it.
///
/// When the external annotation lacks `/NM`, carries external `/IRT` replies, or
/// belongs to an `/RT /Group`, we adopt the entire remaining external set
/// atomically (matching foenixPDF's desktop open flow) so sibling NM-less
/// annotations and `/IRT` reply chains are never duplicated or orphaned.
fn adopt_external_if_needed(doc: &Document, payload: &mut SavePayload, target_id: &str) -> bool {
    if payload.markups.iter().any(|m| m.id == target_id) {
        return true;
    }
    let mut existing_ids: BTreeSet<String> = payload.markups.iter().map(|m| m.id.clone()).collect();
    for m in &payload.markups {
        if let Some(nm) = &m.external_nm {
            existing_ids.insert(nm.clone());
        }
    }
    if let Some(nms) = &payload.imported_annot_nms {
        for nm in nms {
            existing_ids.insert(nm.clone());
        }
    }
    let ext = import_external_markups_from_doc(doc, &existing_ids);
    let Some(idx) = ext.markups.iter().position(|m| m.id == target_id) else {
        return false;
    };
    let target = &ext.markups[idx];
    let adopt_all = target.external_nm.is_none()
        || target.group_id.is_some()
        || target.replies.as_ref().is_some_and(|r| !r.is_empty());

    let nms = payload.imported_annot_nms.get_or_insert_with(Vec::new);
    if adopt_all {
        for nm in ext.imported_nms {
            if !nms.contains(&nm) {
                nms.push(nm);
            }
        }
        for m in ext.markups {
            if !payload.markups.iter().any(|p| p.id == m.id) {
                payload.markups.push(m);
            }
        }
    } else {
        let found = ext.markups.into_iter().nth(idx).unwrap();
        if let Some(nm) = &found.external_nm {
            if !nms.contains(nm) {
                nms.push(nm.clone());
            }
        }
        payload.markups.push(found);
    }
    true
}

pub fn tool_add_markups(path: &str, args: &Value) -> Result<Value, String> {
    let specs = args
        .get("markups")
        .and_then(|v| v.as_array())
        .ok_or("add_markups requires a 'markups' array")?;
    if specs.is_empty() {
        return Ok(json!({
            "addedCount": 0,
            "written": false,
            "outputPath": Value::Null,
            "added": []
        }));
    }

    let out_path = args
        .get("outputPath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(path)
        .to_string();
    let default_author = args
        .get("author")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("AI Agent");
    let default_layer = args
        .get("layer")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let (mut payload, page_sizes, _doc) = load_or_init_payload(path)?;
    let mut used_ids: BTreeSet<String> = payload.markups.iter().map(|m| m.id.clone()).collect();
    let mut created = Vec::with_capacity(specs.len());

    for (idx, spec) in specs.iter().enumerate() {
        let m = normalize_markup_spec(spec, &page_sizes, default_author, default_layer)
            .map_err(|e| format!("markups[{idx}]: {e}"))?;
        if !used_ids.insert(m.id.clone()) {
            return Err(format!("markups[{idx}]: duplicate markup id '{}'", m.id));
        }
        ensure_layer_in_payload(&mut payload, &m.layer);
        created.push(m.clone());
        payload.markups.push(m);
    }

    ensure_parent_dir(&out_path)?;
    save_pdf_sync(Some(path.to_string()), None, out_path.clone(), payload, false)?;

    let summaries: Vec<Value> = created.iter().map(|m| markup_summary_json(m, "foenix")).collect();
    Ok(json!({
        "addedCount": summaries.len(),
        "written": true,
        "outputPath": out_path,
        "added": summaries,
    }))
}

pub fn tool_update_markups(path: &str, args: &Value) -> Result<Value, String> {
    let updates = args
        .get("updates")
        .and_then(|v| v.as_array())
        .ok_or("update_markups requires an 'updates' array")?;
    let out_path = args
        .get("outputPath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(path)
        .to_string();

    let (mut payload, page_sizes, doc) = load_or_init_payload(path)?;
    let mut updated_order: Vec<String> = Vec::new();
    let mut updated_seen: BTreeSet<String> = BTreeSet::new();
    let mut not_found = Vec::new();

    for patch in updates {
        let id = patch
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or("each update requires an 'id' string")?;
        if !adopt_external_if_needed(&doc, &mut payload, id) {
            not_found.push(id.to_string());
            continue;
        }
        if let Some(m) = payload.markups.iter_mut().find(|m| m.id == id) {
            apply_markup_patch(m, patch, &page_sizes)?;
            let layer_clone = m.layer.clone();
            if updated_seen.insert(m.id.clone()) {
                updated_order.push(m.id.clone());
            }
            ensure_layer_in_payload(&mut payload, &layer_clone);
        }
    }

    let updated: Vec<Value> = updated_order
        .iter()
        .filter_map(|id| payload.markups.iter().find(|m| &m.id == id))
        .map(|m| markup_summary_json(m, "foenix"))
        .collect();

    let written = !updated.is_empty();
    if written {
        ensure_parent_dir(&out_path)?;
        save_pdf_sync(Some(path.to_string()), None, out_path.clone(), payload, false)?;
    }

    Ok(json!({
        "updatedCount": updated.len(),
        "written": written,
        "outputPath": if written { Value::String(out_path) } else { Value::Null },
        "updated": updated,
        "notFound": not_found,
    }))
}

pub fn tool_delete_markups(path: &str, args: &Value) -> Result<Value, String> {
    let ids: Vec<String> = args
        .get("ids")
        .and_then(|v| v.as_array())
        .ok_or("delete_markups requires an 'ids' array")?
        .iter()
        .filter_map(|v| v.as_str().map(|s| s.to_string()))
        .collect();
    let force = args.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
    let out_path = args
        .get("outputPath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(path)
        .to_string();

    let (mut payload, _page_sizes, doc) = load_or_init_payload(path)?;
    let mut deleted = Vec::new();
    let mut skipped_locked = Vec::new();
    let mut not_found = Vec::new();
    let mut seen_ids: BTreeSet<String> = BTreeSet::new();

    for id in &ids {
        if !seen_ids.insert(id.clone()) {
            continue;
        }
        if !adopt_external_if_needed(&doc, &mut payload, id) {
            not_found.push(id.clone());
            continue;
        }
        if let Some(pos) = payload.markups.iter().position(|m| &m.id == id) {
            if payload.markups[pos].locked && !force {
                skipped_locked.push(id.clone());
            } else {
                payload.markups.remove(pos);
                deleted.push(id.clone());
            }
        }
    }

    let written = !deleted.is_empty();
    if written {
        ensure_parent_dir(&out_path)?;
        save_pdf_sync(Some(path.to_string()), None, out_path.clone(), payload, false)?;
    }

    Ok(json!({
        "deletedCount": deleted.len(),
        "written": written,
        "outputPath": if written { Value::String(out_path) } else { Value::Null },
        "deleted": deleted,
        "skippedLocked": skipped_locked,
        "notFound": not_found,
    }))
}

pub fn tool_reply_to_markup(path: &str, args: &Value) -> Result<Value, String> {
    let markup_id = args
        .get("markupId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or("reply_to_markup requires 'markupId'")?;
    let text = args
        .get("text")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or("reply_to_markup requires non-empty 'text'")?;
    let author = args
        .get("author")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("AI Agent");
    let status = args
        .get("status")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string());
    let out_path = args
        .get("outputPath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(path)
        .to_string();

    let (mut payload, _page_sizes, doc) = load_or_init_payload(path)?;
    if !adopt_external_if_needed(&doc, &mut payload, markup_id) {
        return Err(format!("markup '{markup_id}' not found"));
    }

    let ts = now_ms();
    let reply = MarkupReply {
        id: next_markup_id(),
        author: author.to_string(),
        text: text.to_string(),
        created_at: ts,
        status: status.clone(),
    };

    let summary = {
        let m = payload
            .markups
            .iter_mut()
            .find(|m| m.id == markup_id)
            .ok_or_else(|| format!("markup '{markup_id}' not found"))?;
        m.replies.get_or_insert_with(Vec::new).push(reply.clone());
        if let Some(st) = &status {
            m.status = st.clone();
        }
        m.modified_at = ts;
        markup_summary_json(m, "foenix")
    };

    ensure_parent_dir(&out_path)?;
    save_pdf_sync(Some(path.to_string()), None, out_path.clone(), payload, false)?;

    Ok(json!({
        "written": true,
        "outputPath": out_path,
        "reply": reply,
        "markup": summary,
    }))
}

/// Dispatch any PDF-agent tool call against a PDF file on disk.
pub fn dispatch_tool(name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "get_agent_guide" => Ok(json!({
            "guide": AGENT_GUIDE_MD,
            "tools": tool_definitions(),
        })),
        "get_pdf_info" => tool_get_pdf_info(require_path(args)?),
        "get_page_text" => {
            let path = require_path(args)?;
            let page = args
                .get("page")
                .and_then(|v| v.as_u64())
                .ok_or("get_page_text requires 0-based 'page'")? as u32;
            let rect = ViewRect::from_opt_val(args.get("rect"))?;
            tool_get_page_text(path, page, rect)
        }
        "search_text" => {
            let path = require_path(args)?;
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .ok_or("search_text requires 'query'")?;
            let page = match args.get("page") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    v.as_u64()
                        .ok_or("search_text 'page' must be a non-negative 0-based integer")?
                        as u32,
                ),
            };
            let case_sensitive = args
                .get("caseSensitive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            tool_search_text(path, query, page, case_sensitive)
        }
        "render_page" => {
            let path = require_path(args)?;
            let page = args
                .get("page")
                .and_then(|v| v.as_u64())
                .ok_or("render_page requires 0-based 'page'")? as u32;
            let rect = ViewRect::from_opt_val(args.get("rect"))?;
            let max_dim = args
                .get("maxDim")
                .and_then(|v| v.as_u64())
                .unwrap_or(1400) as u32;
            let grid = args.get("grid").and_then(|v| v.as_bool()).unwrap_or(true);
            let format = args
                .get("format")
                .and_then(|v| v.as_str())
                .unwrap_or("png");
            let output_path = args.get("outputPath").and_then(|v| v.as_str());
            tool_render_page(path, page, rect, max_dim, grid, format, output_path)
        }
        "list_markups" => tool_list_markups(require_path(args)?, args),
        "add_markups" => tool_add_markups(require_path(args)?, args),
        "update_markups" => tool_update_markups(require_path(args)?, args),
        "delete_markups" => tool_delete_markups(require_path(args)?, args),
        "reply_to_markup" => tool_reply_to_markup(require_path(args)?, args),
        _ => Err(format!("unknown tool: {name}")),
    }
}

// =============================================================================
// Tauri commands used directly by the in-app AI Agent sidebar
// =============================================================================

/// Render a page or zoomed crop of an already-open document in PDFium, with an
/// optional coordinate ruler & grid overlay, returning base64 PNG/JPEG + region info.
#[tauri::command]
pub async fn agent_render_open_page(
    render_key: String,
    page: u32,
    rect: Option<ViewRect>,
    max_dim: Option<u32>,
    grid: Option<bool>,
    format: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let fmt = format.unwrap_or_else(|| "png".into());
        let RenderedRegion {
            bytes,
            mime,
            out_w,
            out_h,
            region,
            scale,
            page_size: (pw, ph),
        } = render_key_region(
            &render_key,
            page,
            rect,
            max_dim.unwrap_or(1200),
            grid.unwrap_or(true),
            &fmt,
        )?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(json!({
            "page": page,
            "pageNumber": page + 1,
            "mimeType": mime,
            "imageWidthPx": out_w,
            "imageHeightPx": out_h,
            "pageSizePt": { "w": pw, "h": ph },
            "regionPt": region,
            "scalePxPerPt": (scale * 1000.0).round() / 1000.0,
            "grid": grid.unwrap_or(true),
            "imageBase64": b64,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Extract text runs + view-space bounding boxes from an already-open PDFium doc.
#[tauri::command]
pub async fn agent_open_page_text(
    render_key: String,
    page: u32,
    rect: Option<ViewRect>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (pw, ph) = render::page_display_size_blocking(&render_key, page as i32)?;
        let boxes = render::page_text_boxes_blocking(render_key, page as i32)?;
        Ok(format_page_text_boxes(page, pw, ph, rect, &boxes))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Search an already-open PDFium document and return bounding rectangles.
#[tauri::command]
pub async fn agent_open_search_text(
    render_key: String,
    query: String,
    page: Option<u32>,
    case_sensitive: Option<bool>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        search_key_text(&render_key, &query, page, case_sensitive.unwrap_or(false))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Return the canonical agent guide, tool definitions, current executable path,
/// and ready-to-paste MCP config JSON for the sidebar UI.
#[tauri::command]
pub fn agent_get_guide_info() -> Result<Value, String> {
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "foenixpdf".to_string());
    let mcp_config = json!({
        "mcpServers": {
            "foenixpdf": {
                "command": exe,
                "args": ["--mcp"]
            }
        }
    });
    Ok(json!({
        "guide": AGENT_GUIDE_MD,
        "tools": tool_definitions(),
        "exePath": exe,
        "mcpConfig": mcp_config,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_pdf(name: &str) -> std::path::PathBuf {
        use tauri::ipc::IpcResponse;
        let dir = std::env::temp_dir().join("foenixpdf_agent_tests");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{name}_{}.pdf", next_markup_id()));
        let bytes = crate::pdf::create_pdf(612.0, 792.0, 2).unwrap();
        // Extract raw bytes from tauri::ipc::Response
        let raw = match bytes.body().unwrap() {
            tauri::ipc::InvokeResponseBody::Raw(v) => v,
            tauri::ipc::InvokeResponseBody::Json(s) => s.into_bytes(),
        };
        std::fs::write(&path, raw).unwrap();
        path
    }

    #[test]
    fn normalize_callout_cloudplus_and_arrow() {
        let pages = vec![(612.0, 792.0, 0)];
        let callout = normalize_markup_spec(
            &json!({
                "type": "callout",
                "page": 0,
                "target": { "x": 120, "y": 200 },
                "box": { "x": 220, "y": 170, "w": 160, "h": 48 },
                "text": "Check reinforcement spacing",
                "color": "#e5484d",
                "layer": "AI Review"
            }),
            &pages,
            "Gemini",
            "",
        )
        .unwrap();
        assert_eq!(callout.kind, "callout");
        assert_eq!(callout.points.len(), 2);
        assert_eq!(callout.points[0].x, 120.0);
        assert_eq!(callout.points[1].x, 220.0);
        assert_eq!(callout.width, Some(160.0));
        assert_eq!(callout.height, Some(48.0));
        assert_eq!(callout.author, "Gemini");

        let cp = normalize_markup_spec(
            &json!({
                "type": "cloudplus",
                "page": 0,
                "cloud": { "x": 50, "y": 60, "w": 100, "h": 80 },
                "text": "Revise beam"
            }),
            &pages,
            "Claude",
            "AI Review",
        )
        .unwrap();
        assert_eq!(cp.kind, "cloudplus");
        assert_eq!(cp.points.len(), 4);
        assert!(cp.callout_box.is_some());

        let arrow = normalize_markup_spec(
            &json!({
                "type": "arrow",
                "page": 0,
                "points": [{ "x": 10, "y": 20 }, { "x": 100, "y": 20 }]
            }),
            &pages,
            "OpenAI",
            "",
        )
        .unwrap();
        assert_eq!(arrow.kind, "line");
        assert!(arrow.arrow_end);
        assert_eq!(arrow.line_end.as_deref(), Some("arrow"));
    }

    #[test]
    fn roundtrip_add_list_update_reply_delete_markups() {
        let pdf = make_temp_pdf("roundtrip");
        let p = pdf.to_string_lossy().into_owned();

        // 1. Info
        let info = tool_get_pdf_info(&p).unwrap();
        assert_eq!(info["numPages"], 2);
        assert_eq!(info["totalMarkups"]["total"], 0);

        // 2. Add markups
        let added = tool_add_markups(
            &p,
            &json!({
                "author": "AI Reviewer",
                "layer": "AI Review",
                "markups": [
                    {
                        "type": "callout",
                        "page": 0,
                        "target": { "x": 150, "y": 220 },
                        "box": { "x": 260, "y": 190, "w": 180, "h": 48 },
                        "text": "Missing fire rating label"
                    },
                    {
                        "type": "cloud",
                        "page": 1,
                        "rect": { "x": 80, "y": 90, "w": 200, "h": 120 },
                        "subject": "Revision",
                        "color": "#f59e0b"
                    }
                ]
            }),
        )
        .unwrap();
        assert_eq!(added["addedCount"], 2);
        let id0 = added["added"][0]["id"].as_str().unwrap().to_string();
        let id1 = added["added"][1]["id"].as_str().unwrap().to_string();

        // 3. List markups (all and filtered by page)
        let listed = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(listed["returnedCount"], 2);
        let page1 = tool_list_markups(&p, &json!({ "page": 1 })).unwrap();
        assert_eq!(page1["returnedCount"], 1);
        assert_eq!(page1["markups"][0]["type"], "cloud");

        // 4. Reply + status update
        let rep = tool_reply_to_markup(
            &p,
            &json!({
                "markupId": id0,
                "text": "Confirmed 60/60/60 FRR required here.",
                "author": "Engineer",
                "status": "In Review"
            }),
        )
        .unwrap();
        assert_eq!(rep["markup"]["status"], "In Review");
        assert_eq!(rep["markup"]["replies"].as_array().unwrap().len(), 1);

        // 5. Update markup
        let upd = tool_update_markups(
            &p,
            &json!({
                "updates": [{ "id": id1, "status": "Approved", "locked": true }]
            }),
        )
        .unwrap();
        assert_eq!(upd["updatedCount"], 1);

        // 6. Locked delete refused without force, succeeds with force
        let del_blocked = tool_delete_markups(&p, &json!({ "ids": [id1] })).unwrap();
        assert_eq!(del_blocked["deletedCount"], 0);
        assert_eq!(del_blocked["skippedLocked"].as_array().unwrap().len(), 1);

        let del_forced = tool_delete_markups(&p, &json!({ "ids": [id1], "force": true })).unwrap();
        assert_eq!(del_forced["deletedCount"], 1);

        let final_list = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(final_list["returnedCount"], 1);

        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn coord_grid_overlay_draws_without_panic() {
        let mut rgba = vec![255u8; 640 * 480 * 4];
        draw_coord_grid_rgba(
            &mut rgba,
            640,
            480,
            ViewRect { x: 100.0, y: 200.0, w: 320.0, h: 240.0 },
            2.0,
        );
        // Some pixels in the top-left badge should now be darkened from 255
        assert!(rgba[0..400].iter().any(|&b| b < 200));
    }

    #[test]
    fn all_supported_markup_types_roundtrip_and_filters_work() {
        let pdf = make_temp_pdf("all_types");
        let p = pdf.to_string_lossy().into_owned();

        let specs = json!([
            { "type": "callout", "page": 0, "target": { "x": 80, "y": 90 }, "box": { "x": 150, "y": 60, "w": 140, "h": 40 }, "text": "Callout note", "status": "Open", "layer": "Structural" },
            { "type": "cloud", "page": 0, "rect": { "x": 40, "y": 140, "w": 100, "h": 60 }, "subject": "Rev 1" },
            { "type": "cloudplus", "page": 0, "cloud": { "x": 180, "y": 140, "w": 90, "h": 60 }, "box": { "x": 290, "y": 140, "w": 130, "h": 40 }, "text": "Cloud plus note" },
            { "type": "textbox", "page": 0, "rect": { "x": 40, "y": 230, "w": 150, "h": 36 }, "text": "General note box", "boxShape": "rect" },
            { "type": "note", "page": 0, "target": { "x": 220, "y": 240 }, "text": "Sticky comment", "author": "Geotech" },
            { "type": "rectangle", "page": 0, "rect": { "x": 260, "y": 230, "w": 80, "h": 40 }, "fillColor": "#fef08a", "fillOpacity": 0.4 },
            { "type": "ellipse", "page": 0, "rect": { "x": 360, "y": 230, "w": 80, "h": 40 } },
            { "type": "line", "page": 0, "points": [{ "x": 40, "y": 300 }, { "x": 140, "y": 300 }] },
            { "type": "arrow", "page": 0, "points": [{ "x": 160, "y": 300 }, { "x": 260, "y": 300 }] },
            { "type": "leader", "page": 0, "points": [{ "x": 280, "y": 300 }, { "x": 360, "y": 300 }] },
            { "type": "polyline", "page": 0, "points": [{ "x": 40, "y": 330 }, { "x": 90, "y": 350 }, { "x": 140, "y": 330 }] },
            { "type": "polygon", "page": 0, "points": [{ "x": 160, "y": 330 }, { "x": 210, "y": 330 }, { "x": 185, "y": 370 }] },
            { "type": "highlight", "page": 0, "rect": { "x": 230, "y": 330, "w": 100, "h": 14 } },
            { "type": "underline", "page": 0, "rect": { "x": 230, "y": 355, "w": 100, "h": 10 } },
            { "type": "strikeout", "page": 0, "rect": { "x": 230, "y": 375, "w": 100, "h": 10 } },
            { "type": "squiggly", "page": 0, "rect": { "x": 230, "y": 395, "w": 100, "h": 10 } },
            { "type": "stamp", "page": 0, "rect": { "x": 360, "y": 330, "w": 110, "h": 34 }, "text": "REVIEWED" },
            { "type": "flag", "page": 0, "target": { "x": 40, "y": 420 }, "text": "Check S4.2" },
            { "type": "dimension", "page": 0, "points": [{ "x": 150, "y": 420 }, { "x": 290, "y": 420 }, { "x": 220, "y": 405 }], "label": "4500 mm" },
            { "type": "space", "page": 1, "rect": { "x": 50, "y": 50, "w": 200, "h": 150 }, "text": "Room 101" },
            { "type": "redact", "page": 1, "rect": { "x": 50, "y": 230, "w": 120, "h": 24 }, "text": "CONFIDENTIAL" },
            { "type": "hyperlink", "page": 1, "rect": { "x": 50, "y": 270, "w": 120, "h": 24 }, "hyperlink": { "kind": "page", "page": 0 } },
            { "type": "arc", "page": 1, "points": [{ "x": 50, "y": 340 }, { "x": 100, "y": 310 }, { "x": 150, "y": 340 }] },
            { "type": "measure-length", "page": 1, "points": [{ "x": 50, "y": 390 }, { "x": 200, "y": 390 }] },
            { "type": "measure-polylength", "page": 1, "points": [{ "x": 50, "y": 420 }, { "x": 120, "y": 420 }, { "x": 120, "y": 470 }] },
            { "type": "measure-area", "page": 1, "rect": { "x": 220, "y": 390, "w": 100, "h": 80 } },
            { "type": "measure-perimeter", "page": 1, "rect": { "x": 340, "y": 390, "w": 80, "h": 80 } },
            { "type": "measure-volume", "page": 1, "rect": { "x": 440, "y": 390, "w": 80, "h": 80 } },
            { "type": "measure-count", "page": 1, "points": [{ "x": 60, "y": 520 }, { "x": 90, "y": 520 }, { "x": 120, "y": 520 }] },
            { "type": "measure-angle", "page": 1, "points": [{ "x": 200, "y": 520 }, { "x": 240, "y": 560 }, { "x": 290, "y": 560 }] },
            { "type": "measure-radius", "page": 1, "rect": { "x": 340, "y": 510, "w": 70, "h": 70 } }
        ]);
        let expected_n = specs.as_array().unwrap().len();

        let added = tool_add_markups(
            &p,
            &json!({ "author": "QA Agent", "layer": "AI Review", "markups": specs }),
        )
        .unwrap();
        assert_eq!(added["addedCount"], expected_n);

        // Verify all saved markups read back accurately
        let all = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(all["returnedCount"], expected_n);

        // Filter by page
        let p1 = tool_list_markups(&p, &json!({ "page": 1 })).unwrap();
        assert_eq!(p1["returnedCount"], 12);

        // Filter by type
        let clouds = tool_list_markups(&p, &json!({ "type": "cloudplus" })).unwrap();
        assert_eq!(clouds["returnedCount"], 1);
        let hl = tool_list_markups(&p, &json!({ "type": "highlight" })).unwrap();
        assert_eq!(hl["returnedCount"], 1);
        assert!(hl["markups"][0]["opacity"].as_f64().unwrap() < 0.6);

        // Filter by author
        let geotech = tool_list_markups(&p, &json!({ "author": "geo" })).unwrap();
        assert_eq!(geotech["returnedCount"], 1);
        assert_eq!(geotech["markups"][0]["type"], "note");

        // Filter by status & layer
        let open_struct = tool_list_markups(&p, &json!({ "status": "open", "layer": "structural" })).unwrap();
        assert_eq!(open_struct["returnedCount"], 1);
        assert_eq!(open_struct["markups"][0]["type"], "callout");

        // Filter by query
        let q = tool_list_markups(&p, &json!({ "query": "Room 101" })).unwrap();
        assert_eq!(q["returnedCount"], 1);

        // Spatial rect filter (top-left of page 0 only catches callout & cloud)
        let region = tool_list_markups(&p, &json!({
            "page": 0,
            "rect": { "x": 0, "y": 0, "w": 160, "h": 210 }
        }))
        .unwrap();
        let region_types: Vec<&str> = region["markups"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["type"].as_str())
            .collect();
        assert!(region_types.contains(&"callout"));
        assert!(region_types.contains(&"cloud"));
        assert!(!region_types.contains(&"stamp"));

        // Verify layers auto-registered
        let info = tool_get_pdf_info(&p).unwrap();
        let layers = info["layers"].as_array().unwrap();
        assert!(layers.iter().any(|l| l["name"] == "AI Review"));
        assert!(layers.iter().any(|l| l["name"] == "Structural"));

        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn external_iso32000_annotation_read_reply_and_adopt_without_duplicates() {
        use lopdf::{dictionary, Object};

        let pdf = make_temp_pdf("external_annot");
        let p = pdf.to_string_lossy().into_owned();

        // Inject a raw external (non-foenixPDF) ISO 32000 /Square annotation directly into page 1
        let raw = std::fs::read(&pdf).unwrap();
        let mut doc = load_pdf_mem(&raw).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        let ext_annot_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Square",
            "Rect" => vec![100.into(), 600.into(), 250.into(), 700.into()],
            "NM" => Object::String(b"bluebeam-ext-001".to_vec(), lopdf::StringFormat::Literal),
            "T" => Object::String(b"Consultant".to_vec(), lopdf::StringFormat::Literal),
            "Subj" => Object::String(b"Fire Wall".to_vec(), lopdf::StringFormat::Literal),
            "Contents" => Object::String(b"Verify 60/60/60 FRR".to_vec(), lopdf::StringFormat::Literal),
            "C" => vec![1.0.into(), 0.0.into(), 0.0.into()],
        }));
        if let Ok(pd) = doc.get_dictionary_mut(page_id) {
            pd.set("Annots", Object::Array(vec![Object::Reference(ext_annot_id)]));
        }
        doc.save(&pdf).unwrap();

        // 1. list_markups must discover the external annotation as source="external"
        let before = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(before["returnedCount"], 1);
        assert_eq!(before["markups"][0]["source"], "external");
        assert_eq!(before["markups"][0]["author"], "Consultant");
        assert_eq!(before["markups"][0]["text"], "Verify 60/60/60 FRR");
        let ext_id = before["markups"][0]["id"].as_str().unwrap().to_string();

        // 2. Reply to the external annotation — must adopt cleanly into foenix data & replace original
        let rep = tool_reply_to_markup(
            &p,
            &json!({
                "markupId": ext_id,
                "text": "Confirmed in C/AS1 table 4.1",
                "author": "AI Reviewer",
                "status": "Approved"
            }),
        )
        .unwrap();
        assert_eq!(rep["markup"]["status"], "Approved");
        assert_eq!(rep["markup"]["replies"].as_array().unwrap().len(), 1);

        // 3. Re-listing must return EXACTLY 1 markup (adopted, NOT duplicated!)
        let after = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(after["returnedCount"], 1, "external annot must not duplicate on adopt: {after}");
        assert_eq!(after["markups"][0]["source"], "foenix");
        assert_eq!(after["markups"][0]["status"], "Approved");

        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn rotated_page_view_dimensions_and_validation_errors() {
        let pdf = make_temp_pdf("rotated");
        let p = pdf.to_string_lossy().into_owned();

        // Rotate page 1 by 90 degrees: raw 612x792 -> view 792x612
        let raw = std::fs::read(&pdf).unwrap();
        let mut doc = load_pdf_mem(&raw).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        if let Ok(pd) = doc.get_dictionary_mut(page_id) {
            pd.set("Rotate", 90i64);
        }
        doc.save(&pdf).unwrap();

        let info = tool_get_pdf_info(&p).unwrap();
        assert_eq!(info["pages"][0]["widthPt"], 792.0);
        assert_eq!(info["pages"][0]["heightPt"], 612.0);
        assert_eq!(info["pages"][0]["rotation"], 90);

        // Place callout near right edge of rotated landscape page (x = 700 > 612)
        let added = tool_add_markups(
            &p,
            &json!({
                "markups": [{
                    "type": "callout",
                    "page": 0,
                    "target": { "x": 700, "y": 250 },
                    "text": "Landscape rotated note"
                }]
            }),
        )
        .unwrap();
        assert_eq!(added["addedCount"], 1);
        assert_eq!(added["added"][0]["points"][0]["x"], 700.0);

        // Validation error checks (including malformed optional geometry fields)
        assert!(tool_add_markups(&p, &json!({ "markups": [{ "type": "callout", "page": 99, "target": { "x": 10, "y": 10 } }] })).is_err());
        assert!(tool_add_markups(&p, &json!({ "markups": [{ "type": "bogus_shape", "page": 0 }] })).is_err());
        assert!(tool_add_markups(&p, &json!({ "markups": [{ "type": "callout", "page": 0, "target": { "x": 100, "y": 100 }, "box": { "x": "bad", "y": 10, "w": 100, "h": 40 } }] })).is_err());
        assert!(tool_add_markups(&p, &json!({ "markups": [{ "type": "callout", "page": 0, "target": { "x": 100, "y": 100 }, "knee": { "x": 120 } }] })).is_err());
        let id0 = added["added"][0]["id"].as_str().unwrap();
        assert!(tool_update_markups(&p, &json!({ "updates": [{ "id": id0, "box": "bad" }] })).is_err());
        assert!(tool_update_markups(&p, &json!({ "updates": [{ "id": id0, "points": [] }] })).is_err());
        assert!(dispatch_tool("nonexistent_tool", &json!({})).unwrap_err().contains("unknown tool"));

        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn named_colors_unicode_engineering_text_and_corrupt_missing_pdf_errors() {
        assert_eq!(normalize_hex_color("red").as_deref(), Some("#e5484d"));
        assert_eq!(normalize_hex_color("Blue").as_deref(), Some("#2563eb"));
        assert_eq!(normalize_hex_color("#f0a").as_deref(), Some("#ff00aa"));
        assert_eq!(normalize_hex_color("16a34a").as_deref(), Some("#16a34a"));
        assert_eq!(normalize_hex_color("not-a-color"), None);

        let pdf = make_temp_pdf("unicode_colors");
        let p = pdf.to_string_lossy().into_owned();
        let text = "C100-15(2) — 45° ± 2mm²\nCheck \"fire rating\" ≤ 60/60/60 Ø12";

        let added = tool_add_markups(
            &p,
            &json!({
                "markups": [{
                    "type": "callout",
                    "page": 0,
                    "target": { "x": 120, "y": 200 },
                    "box": { "x": 220, "y": 160, "w": 220, "h": 54 },
                    "color": "red",
                    "fillColor": "white",
                    "textColor": "navy",
                    "text": text
                }]
            }),
        )
        .unwrap();
        assert_eq!(added["added"][0]["color"], "#e5484d");
        assert_eq!(added["added"][0]["fillColor"], "#ffffff");

        let listed = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(listed["markups"][0]["text"], text);
        assert_eq!(listed["markups"][0]["color"], "#e5484d");

        // Missing file & corrupt non-PDF error handling
        assert!(tool_get_pdf_info("/nonexistent/does_not_exist_12345.pdf").is_err());
        let corrupt = std::env::temp_dir().join(format!("corrupt_{}.pdf", next_markup_id()));
        std::fs::write(&corrupt, b"NOT A REAL PDF FILE").unwrap();
        assert!(tool_get_pdf_info(&corrupt.to_string_lossy()).is_err());
        assert!(tool_list_markups(&corrupt.to_string_lossy(), &json!({})).is_err());

        let _ = std::fs::remove_file(&corrupt);
        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn cropbox_inherited_rotate_and_ocg_reporting() {
        use lopdf::{dictionary, Object};

        let pdf = make_temp_pdf("crop_rot_ocg");
        let p = pdf.to_string_lossy().into_owned();
        let raw = std::fs::read(&pdf).unwrap();
        let mut doc = load_pdf_mem(&raw).unwrap();

        let page1_id = *doc.get_pages().get(&1).unwrap();
        let parent_id = doc
            .get_dictionary(page1_id)
            .unwrap()
            .get(b"Parent")
            .unwrap()
            .as_reference()
            .unwrap();
        // Set inherited /Rotate 90 on parent /Pages (NOT directly on page dict!)
        doc.get_dictionary_mut(parent_id).unwrap().set("Rotate", 90i64);
        // Set MediaBox 1000x1000 and CropBox [100, 100, 700, 500] (600x400 raw -> 400x600 after 90 deg)
        let pd = doc.get_dictionary_mut(page1_id).unwrap();
        pd.set("MediaBox", vec![0.into(), 0.into(), 1000.into(), 1000.into()]);
        pd.set("CropBox", vec![100.into(), 100.into(), 700.into(), 500.into()]);

        // Add two OCG layers: "Grid" (ON) and "Furniture" (OFF)
        let ocg_on = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "OCG",
            "Name" => Object::String(b"Grid".to_vec(), lopdf::StringFormat::Literal),
        }));
        let ocg_off = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "OCG",
            "Name" => Object::String(b"Furniture".to_vec(), lopdf::StringFormat::Literal),
        }));
        let cat_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        doc.get_dictionary_mut(cat_id).unwrap().set(
            "OCProperties",
            Object::Dictionary(dictionary! {
                "OCGs" => vec![Object::Reference(ocg_on), Object::Reference(ocg_off)],
                "D" => dictionary! {
                    "BaseState" => "ON",
                    "ON" => vec![Object::Reference(ocg_on)],
                    "OFF" => vec![Object::Reference(ocg_off)],
                }
            }),
        );
        doc.save(&pdf).unwrap();

        let info = tool_get_pdf_info(&p).unwrap();
        assert_eq!(info["pages"][0]["widthPt"], 400.0);
        assert_eq!(info["pages"][0]["heightPt"], 600.0);
        assert_eq!(info["pages"][0]["rotation"], 90);

        let ocgs = info["ocgs"].as_array().unwrap();
        assert_eq!(ocgs.len(), 2);
        assert!(ocgs.iter().any(|o| o["name"] == "Grid" && o["visible"] == true));
        assert!(ocgs.iter().any(|o| o["name"] == "Furniture" && o["visible"] == false));

        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn partial_geometry_patches_preserve_untouched_callout_and_cloudplus_parts() {
        let pdf = make_temp_pdf("partial_patch");
        let p = pdf.to_string_lossy().into_owned();

        let added = tool_add_markups(
            &p,
            &json!({
                "markups": [
                    {
                        "type": "callout",
                        "page": 0,
                        "target": { "x": 100, "y": 120 },
                        "box": { "x": 200, "y": 100, "w": 150, "h": 40 },
                        "text": "Original callout"
                    },
                    {
                        "type": "cloudplus",
                        "page": 0,
                        "cloud": { "x": 50, "y": 300, "w": 120, "h": 80 },
                        "box": { "x": 210, "y": 300, "w": 150, "h": 45 },
                        "text": "Original cloud+"
                    },
                    {
                        "type": "textbox",
                        "page": 0,
                        "rect": { "x": 50, "y": 450, "w": 140, "h": 36 },
                        "fillColor": null,
                        "text": "Transparent box"
                    }
                ]
            }),
        )
        .unwrap();
        let cid = added["added"][0]["id"].as_str().unwrap().to_string();
        let cpid = added["added"][1]["id"].as_str().unwrap().to_string();
        let tbid = added["added"][2]["id"].as_str().unwrap().to_string();

        // Explicit fillColor: null on textbox must NOT be overwritten with #ffffff
        assert!(added["added"][2]["fillColor"].is_null());

        // 1. Move callout box ONLY -> tip must stay at (100, 120), box moves to (360, 220, 190x56)
        let u1 = tool_update_markups(
            &p,
            &json!({
                "updates": [{
                    "id": cid,
                    "box": { "x": 360, "y": 220, "w": 190, "h": 56 },
                    "custom": "{\"Discipline\":\"Structural\"}"
                }]
            }),
        )
        .unwrap();
        assert_eq!(u1["updated"][0]["points"][0]["x"], 100.0);
        assert_eq!(u1["updated"][0]["points"][0]["y"], 120.0);
        assert_eq!(u1["updated"][0]["points"][1]["x"], 360.0);
        assert_eq!(u1["updated"][0]["points"][1]["y"], 220.0);
        assert_eq!(u1["updated"][0]["width"], 190.0);
        assert_eq!(u1["updated"][0]["height"], 56.0);
        assert_eq!(u1["updated"][0]["custom"]["Discipline"], "Structural");

        // 2. Move callout target ONLY -> box must stay at (360, 220)
        let u2 = tool_update_markups(
            &p,
            &json!({ "updates": [{ "id": cid, "target": { "x": 145, "y": 175 } }] }),
        )
        .unwrap();
        assert_eq!(u2["updated"][0]["points"][0]["x"], 145.0);
        assert_eq!(u2["updated"][0]["points"][1]["x"], 360.0);
        assert_eq!(u2["updated"][0]["width"], 190.0);

        // 3. Move cloudplus box ONLY -> cloud polygon untouched; then move cloud ONLY -> box untouched
        let u3 = tool_update_markups(
            &p,
            &json!({ "updates": [{ "id": cpid, "box": { "x": 300, "y": 320, "w": 180, "h": 50 } }] }),
        )
        .unwrap();
        assert_eq!(u3["updated"][0]["points"][0]["x"], 50.0);
        assert_eq!(u3["updated"][0]["calloutBox"]["x"], 300.0);
        assert_eq!(u3["updated"][0]["calloutBox"]["w"], 180.0);

        let u4 = tool_update_markups(
            &p,
            &json!({ "updates": [{ "id": cpid, "cloud": { "x": 60, "y": 310, "w": 130, "h": 90 } }] }),
        )
        .unwrap();
        assert_eq!(u4["updated"][0]["points"][0]["x"], 60.0);
        assert_eq!(u4["updated"][0]["calloutBox"]["x"], 300.0);

        // 4. Resize textbox directly with width/height and set+clear fillColor
        let u5 = tool_update_markups(
            &p,
            &json!({ "updates": [{ "id": tbid, "width": 240, "height": 64, "fillColor": "yellow" }] }),
        )
        .unwrap();
        assert_eq!(u5["updated"][0]["width"], 240.0);
        assert_eq!(u5["updated"][0]["height"], 64.0);
        assert_eq!(u5["updated"][0]["fillColor"], "#facc15");

        let u6 = tool_update_markups(
            &p,
            &json!({ "updates": [{ "id": tbid, "fillColor": "none" }] }),
        )
        .unwrap();
        assert!(u6["updated"][0]["fillColor"].is_null());

        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn external_annot_without_nm_reply_and_delete_no_duplicates_or_loss() {
        use lopdf::{dictionary, Object};

        let pdf = make_temp_pdf("ext_no_nm");
        let p = pdf.to_string_lossy().into_owned();
        let raw = std::fs::read(&pdf).unwrap();
        let mut doc = load_pdf_mem(&raw).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();

        // Two external annotations WITHOUT /NM (common in Preview / Chrome / Acrobat)
        let a1 = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Square",
            "Rect" => vec![50.into(), 600.into(), 180.into(), 700.into()],
            "T" => Object::String(b"Architect".to_vec(), lopdf::StringFormat::Literal),
            "Contents" => Object::String(b"Check stair width".to_vec(), lopdf::StringFormat::Literal),
            "C" => vec![1.0.into(), 0.0.into(), 0.0.into()],
        }));
        let a2 = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Text",
            "Rect" => vec![250.into(), 600.into(), 274.into(), 624.into()],
            "T" => Object::String(b"Engineer".to_vec(), lopdf::StringFormat::Literal),
            "Contents" => Object::String(b"Confirm slab thickness".to_vec(), lopdf::StringFormat::Literal),
            "C" => vec![1.0.into(), 0.8.into(), 0.0.into()],
        }));
        doc.get_dictionary_mut(page_id)
            .unwrap()
            .set("Annots", Object::Array(vec![Object::Reference(a1), Object::Reference(a2)]));
        doc.save(&pdf).unwrap();

        let before = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(before["returnedCount"], 2);
        let id1 = before["markups"][0]["id"].as_str().unwrap().to_string();
        let id2 = before["markups"][1]["id"].as_str().unwrap().to_string();

        // Reply to 1st NM-less external annot -> must keep BOTH markups with ZERO duplicates
        tool_reply_to_markup(
            &p,
            &json!({ "markupId": id1, "text": "Width is 1100mm", "status": "Approved" }),
        )
        .unwrap();
        let mid = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(mid["returnedCount"], 2, "must not duplicate or drop sibling: {mid}");

        // Delete 2nd -> exactly 1 markup remains
        let del = tool_delete_markups(&p, &json!({ "ids": [id2] })).unwrap();
        assert_eq!(del["deletedCount"], 1);
        let after = tool_list_markups(&p, &json!({})).unwrap();
        assert_eq!(after["returnedCount"], 1, "deleted NM-less annot must stay gone: {after}");

        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn render_oob_rect_rejected_and_single_page_search_and_whitespace_filter() {
        let pdf = make_temp_pdf("oob_render");
        let p = pdf.to_string_lossy().into_owned();

        // Out-of-bounds rect and zero-size rect must return clear errors
        let err_oob = tool_render_page(
            &p,
            0,
            Some(ViewRect { x: 9999.0, y: 9999.0, w: 100.0, h: 100.0 }),
            800,
            true,
            "png",
            None,
        )
        .unwrap_err();
        assert!(err_oob.contains("outside page"), "unexpected err: {err_oob}");

        let err_zero = tool_render_page(
            &p,
            0,
            Some(ViewRect { x: 10.0, y: 10.0, w: 0.0, h: 50.0 }),
            800,
            true,
            "png",
            None,
        )
        .unwrap_err();
        assert!(err_zero.contains("positive"), "unexpected err: {err_zero}");

        // Whitespace-only boxes filtered out of items; single-page search spans boxes & computes char_x rects
        let boxes = vec![
            NativeTextBox {
                text: "Site".into(),
                x: 100.0,
                y: 200.0,
                w: 20.0,
                h: 10.0,
                char_x: vec![0.0, 5.0, 10.0, 15.0, 20.0],
            },
            NativeTextBox {
                text: "   ".into(),
                x: 120.0,
                y: 200.0,
                w: 1.0,
                h: 1.0,
                char_x: vec![0.0, 1.0],
            },
            NativeTextBox {
                text: "Area: 2077m²".into(),
                x: 125.0,
                y: 200.0,
                w: 60.0,
                h: 10.0,
                char_x: (0..=12).map(|i| i as f64 * 5.0).collect(),
            },
        ];
        let fmt = format_page_text_boxes(0, 612.0, 792.0, None, &boxes);
        assert_eq!(fmt["itemCount"], 2);
        assert_eq!(fmt["fullText"], "Site Area: 2077m²");

        // Malformed rect and unsupported format must return errors (not silently fallback!)
        assert!(dispatch_tool("render_page", &json!({ "path": p, "page": 0, "rect": "bad" })).is_err());
        assert!(dispatch_tool("get_page_text", &json!({ "path": p, "page": 0, "rect": { "x": 1 } })).is_err());
        assert!(dispatch_tool("list_markups", &json!({ "path": p, "rect": "bad" })).is_err());
        assert!(dispatch_tool("render_page", &json!({ "path": p, "page": 0, "format": "gif" })).is_err());
        // Ergonomic {x, y, width, height} alias works cleanly
        let r_wh = ViewRect::from_opt_val(Some(&json!({ "x": 10, "y": 20, "width": 100, "height": 50 }))).unwrap().unwrap();
        assert_eq!((r_wh.x, r_wh.y, r_wh.w, r_wh.h), (10.0, 20.0, 100.0, 50.0));

        // Duplicate markup IDs in add_markups must be rejected atomically
        let dup_err = tool_add_markups(
            &p,
            &json!({
                "markups": [
                    { "id": "dup_1", "type": "note", "page": 0, "target": { "x": 10, "y": 10 }, "text": "A" },
                    { "id": "dup_1", "type": "note", "page": 0, "target": { "x": 20, "y": 20 }, "text": "B" }
                ]
            }),
        )
        .unwrap_err();
        assert!(dup_err.contains("duplicate markup id"), "unexpected err: {dup_err}");

        // measure-volume depth preserved + nested outputPath parent dir auto-created
        let nested_dir = std::env::temp_dir().join(format!("fx_nested_{}", next_markup_id()));
        let nested_out = nested_dir.join("sub").join("out.pdf");
        let added = tool_add_markups(
            &p,
            &json!({
                "outputPath": nested_out.to_string_lossy(),
                "markups": [{
                    "type": "measure-volume",
                    "page": 0,
                    "rect": { "x": 50, "y": 50, "w": 100, "h": 80 },
                    "depth": 2.5
                }]
            }),
        )
        .unwrap();
        assert!(nested_out.exists());
        assert_eq!(added["added"][0]["depth"], 2.5);

        // Update with 0 matches reports written=false and outputPath=null
        let no_write = tool_update_markups(
            &p,
            &json!({
                "outputPath": nested_dir.join("unwritten.pdf").to_string_lossy(),
                "updates": [{ "id": "does_not_exist", "text": "x" }]
            }),
        )
        .unwrap();
        assert_eq!(no_write["written"], false);
        assert!(no_write["outputPath"].is_null());
        assert!(!nested_dir.join("unwritten.pdf").exists());

        // Empty add_markups reports written=false and outputPath=null
        let empty_add = tool_add_markups(&p, &json!({ "markups": [] })).unwrap();
        assert_eq!(empty_add["addedCount"], 0);
        assert_eq!(empty_add["written"], false);
        assert!(empty_add["outputPath"].is_null());

        // Invalid page filter in list_markups is rejected rather than silently returning all pages
        assert!(tool_list_markups(&p, &json!({ "page": -1 })).is_err());
        assert!(tool_list_markups(&p, &json!({ "page": "zero" })).is_err());

        // Sequential updates targeting the same ID return 1 deduplicated final summary
        let m_id = added["added"][0]["id"].as_str().unwrap().to_string();
        let nested_p = nested_out.to_string_lossy().into_owned();
        let seq_upd = tool_update_markups(
            &nested_p,
            &json!({
                "updates": [
                    { "id": m_id, "color": "blue" },
                    { "id": m_id, "text": "Final merged text" }
                ]
            }),
        )
        .unwrap();
        assert_eq!(seq_upd["updatedCount"], 1);
        assert_eq!(seq_upd["updated"].as_array().unwrap().len(), 1);
        assert_eq!(seq_upd["updated"][0]["color"], "#2563eb");
        assert_eq!(seq_upd["updated"][0]["text"], "Final merged text");

        // Duplicate IDs in delete_markups delete once without spuriously reporting notFound
        let dup_del = tool_delete_markups(
            &nested_p,
            &json!({ "ids": [m_id, m_id] }),
        )
        .unwrap();
        assert_eq!(dup_del["deletedCount"], 1);
        assert_eq!(dup_del["notFound"].as_array().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&nested_dir);
        let _ = std::fs::remove_file(&pdf);
    }

    #[test]
    fn rotated_cropped_single_page_search_matches_full_doc_search() {
        use lopdf::{dictionary, Object, Stream};

        for rot in [0i64, 90, 180, 270] {
            let pdf = make_temp_pdf(&format!("rot_search_{rot}"));
            let p = pdf.to_string_lossy().into_owned();
            let raw = std::fs::read(&pdf).unwrap();
            let mut doc = load_pdf_mem(&raw).unwrap();
            let page_id = *doc.get_pages().get(&1).unwrap();
            let font_id = doc.add_object(Object::Dictionary(dictionary! {
                "Type" => "Font",
                "Subtype" => "Type1",
                "BaseFont" => "Helvetica",
            }));
            let stream_id = doc.add_object(Object::Stream(Stream::new(
                dictionary! {},
                b"BT /F1 24 Tf 180 380 Td (HELLO TARGET WORLD) Tj ET\n".to_vec(),
            )));
            let pd = doc.get_dictionary_mut(page_id).unwrap();
            pd.set("MediaBox", vec![0.into(), 0.into(), 800.into(), 800.into()]);
            pd.set("CropBox", vec![100.into(), 150.into(), 700.into(), 550.into()]);
            pd.set("Rotate", rot);
            pd.set("Resources", dictionary! { "Font" => dictionary! { "F1" => Object::Reference(font_id) } });
            pd.set("Contents", Object::Reference(stream_id));
            doc.save(&pdf).unwrap();

            let full = tool_search_text(&p, "TARGET", None, false).unwrap();
            let single = tool_search_text(&p, "TARGET", Some(0), false).unwrap();
            assert_eq!(full["hitCount"], 1, "rot={rot} full search failed");
            assert_eq!(single["hitCount"], 1, "rot={rot} single-page search failed");
            assert_eq!(single["hits"][0]["bbox"], full["hits"][0]["bbox"], "rot={rot} bbox mismatch");

            // get_page_text must coalesce into 1 readable run (NOT 18 fragmented single-char boxes!)
            let txt = tool_get_page_text(&p, 0, None).unwrap();
            assert_eq!(txt["itemCount"], 1, "rot={rot} get_page_text fragmented: {txt}");
            assert_eq!(txt["fullText"], "HELLO TARGET WORLD", "rot={rot} fullText fragmented: {txt}");
            assert_eq!(txt["truncated"], false);

            // Cropping get_page_text to the search hit bbox returns the coalesced line;
            // cropping outside returns 0 items.
            let hit_box = ViewRect::from_val(&single["hits"][0]["bbox"]).unwrap();
            let cropped = tool_get_page_text(&p, 0, Some(hit_box)).unwrap();
            assert_eq!(cropped["itemCount"], 1, "rot={rot} rect crop missed coalesced run");
            assert_eq!(cropped["fullText"], "HELLO TARGET WORLD");
            let empty_crop = tool_get_page_text(
                &p,
                0,
                Some(ViewRect { x: 0.0, y: 0.0, w: 5.0, h: 5.0 }),
            )
            .unwrap();
            assert_eq!(empty_crop["itemCount"], 0, "rot={rot} corner crop unexpectedly matched: {empty_crop}");

            // Case-sensitive miss and out-of-range page error
            let cs_miss = tool_search_text(&p, "target", Some(0), true).unwrap();
            assert_eq!(cs_miss["hitCount"], 0);
            assert!(tool_search_text(&p, "TARGET", Some(99), false).is_err());

            let _ = std::fs::remove_file(&pdf);
        }

        // Dense 90° rotated page with >1,100 characters across 20 lines must NOT
        // fragment into 1,100 items or hit the 800-item truncation cap!
        let pdf = make_temp_pdf("rot90_dense_text");
        let p = pdf.to_string_lossy().into_owned();
        let raw = std::fs::read(&pdf).unwrap();
        let mut doc = load_pdf_mem(&raw).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        let font_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        }));
        let mut content = String::from("BT /F1 10 Tf 40 740 Td\n");
        for idx in 0..20 {
            content.push_str(&format!(
                "(LINE {:02} STRUCTURAL FOOTING SPECIFICATION CHECK 600MM MIN EMBED) Tj 0 -18 Td\n",
                idx + 1
            ));
        }
        content.push_str("ET\n");
        let stream_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, content.into_bytes())));
        let pd = doc.get_dictionary_mut(page_id).unwrap();
        pd.set("Rotate", 90i64);
        pd.set("Resources", dictionary! { "Font" => dictionary! { "F1" => Object::Reference(font_id) } });
        pd.set("Contents", Object::Reference(stream_id));
        doc.save(&pdf).unwrap();

        let dense = tool_get_page_text(&p, 0, None).unwrap();
        assert_eq!(dense["itemCount"], 20, "dense 90° page should have 20 line boxes, got: {}", dense["itemCount"]);
        assert_eq!(dense["truncated"], false, "dense 90° page must not hit 800-item truncation");
        let ft = dense["fullText"].as_str().unwrap();
        assert!(ft.contains("LINE 01 STRUCTURAL FOOTING SPECIFICATION CHECK 600MM MIN EMBED"));
        assert!(ft.contains("LINE 20 STRUCTURAL FOOTING SPECIFICATION CHECK 600MM MIN EMBED"));

        let _ = std::fs::remove_file(&pdf);
    }
}
