---
name: foenixpdf-markup
description: >-
  Read PDFs (page dimensions, calibrated scales, text with view-space bounding
  boxes, zoomed coordinate-grid page renders), read existing foenixPDF and
  external ISO 32000 PDF markups/annotations, and author/edit/reply to native
  foenixPDF markups (callouts, clouds, cloud+, text boxes, highlights, arrows,
  shapes, notes, measurements) directly in any PDF file via foenixPDF MCP or CLI.
---

# foenixPDF — PDF Reading & Markup Skill

Use this skill whenever the user asks you to read, review, inspect, measure,
summarise existing markups on, or add/edit/reply to markups in a PDF file.

## Connection Options

1. **MCP stdio server** (preferred when registered):
   ```json
   {
     "mcpServers": {
       "foenixpdf": {
         "command": "foenixpdf",
         "args": ["--mcp"]
       }
     }
   }
   ```
   *(Replace `"foenixpdf"` with the full path to the built/installed `foenixpdf` binary if not on `PATH`.)*
2. **Direct CLI** (works anywhere without MCP setup):
   Run `foenixpdf agent <subcommand> ...` (or `foenixpdf --agent-guide` to print full instructions).

## Coordinate System (CRITICAL)

- All coordinates are **view-space PDF points** (`1 pt = 1/72 in`).
  - US Letter: `612 × 792 pt` | A4: `595 × 842 pt` | A3 landscape: `1191 × 842 pt` | A1 landscape: `2384 × 1684 pt`.
- Origin `(0, 0)` is the **TOP-LEFT** corner of the displayed page (CropBox and `/Rotate` already applied).
- `x` increases right; `y` increases down.
- `page` indices are **0-based** (`0` = Page 1).

## Step-by-Step Inspection & Markup Workflow

1. **Check document info & scales**:
   - MCP: `get_pdf_info({ "path": "/path/to/file.pdf" })`
   - CLI: `foenixpdf agent info "/path/to/file.pdf"`
2. **Read all existing markups first** (both foenixPDF `<foenix:Data>` and external Bluebeam/Acrobat ISO 32000 annotations):
   - MCP: `list_markups({ "path": "/path/to/file.pdf" })`
   - CLI: `foenixpdf agent markups "/path/to/file.pdf"`
3. **Locate text & labels with exact coordinates**:
   - MCP: `search_text` / `get_page_text`
   - CLI: `foenixpdf agent search "/path/to/file.pdf" "Detail F2"` or `foenixpdf agent text "/path/to/file.pdf" --page 0`
4. **Visually inspect with the coordinate grid & zoom into dense regions**:
   - MCP: `render_page({ "path": "...", "page": 0, "grid": true })` then zoom with `"rect": { "x": 300, "y": 200, "w": 500, "h": 400 }`.
   - CLI:
     ```bash
     foenixpdf agent render "/path/to/file.pdf" --page 0 --out /tmp/p1.png
     foenixpdf agent render "/path/to/file.pdf" --page 0 --rect 300,200,500,400 --out /tmp/p1_crop.png
     ```
   - Read the exact `(x, y)` PDF-point coordinates directly off the top/left rulers and grid lines!
5. **Add, update, reply to, or delete markups**:
   - MCP: `add_markups`, `update_markups`, `reply_to_markup`, `delete_markups`
   - CLI:
     ```bash
     foenixpdf agent add "/path/to/file.pdf" --author "AI Agent" --layer "AI Review" --json '[
       {
         "type": "callout",
         "page": 0,
         "target": { "x": 420, "y": 310 },
         "box": { "x": 520, "y": 240, "w": 180, "h": 54 },
         "text": "Verify 600mm min footing embedment per Geotech S4.2",
         "color": "#e5484d",
         "subject": "Structural Review"
       },
       {
         "type": "cloudplus",
         "page": 0,
         "cloud": { "x": 120, "y": 140, "w": 160, "h": 90 },
         "box": { "x": 310, "y": 140, "w": 170, "h": 48 },
         "text": "Revise beam callout to 250UB37",
         "color": "#e5484d"
       }
     ]'

     # Reply to an existing markup (saved as ISO 32000 /IRT reply)
     foenixpdf agent reply "/path/to/file.pdf" --id "<markupId>" --text "Confirmed." --status "Approved"
     ```

## Supported Markup Types & Shorthands

| Type | Geometry Shorthand or Points |
| --- | --- |
| `callout` | `target: {x, y}` + optional `knee: {x, y}` + `box: {x, y, w, h}` (or auto-placed) + `text` |
| `cloudplus` | `cloud: {x, y, w, h}` (or `points`) + `box: {x, y, w, h}` + `text` |
| `cloud`, `polygon`, `space` | `rect: {x, y, w, h}` or `points: [{x, y}, ...]` (3+) |
| `textbox`, `stamp` | `rect: {x, y, w, h}` + `text` |
| `note`, `flag` | `target: {x, y}` (or `points: [{x, y}]`) + `text` |
| `rectangle`, `ellipse`, `highlight`, `redact`, `hyperlink` | `rect: {x, y, w, h}` or 2 `points` |
| `line`, `arrow`, `leader`, `polyline`, `dimension`, `underline`, `strikeout`, `squiggly` | `points: [{x, y}, ...]` (or `rect` for underline/strikeout/squiggly) |
| `measure-length`, `measure-polylength`, `measure-area`, `measure-perimeter`, `measure-volume`, `measure-count`, `measure-angle`, `measure-radius` | `points` (or `rect` for area/perimeter/volume/radius) |

## AEC Markup Best Practices

- Place callout/text boxes in clear whitespace; point `target` directly at the item under review.
- Use consistent colours: `#e5484d` (red: defects/RFIs), `#f59e0b` (amber: clarifications), `#16a34a` (green: verified/approved), `#2563eb` (blue: notes).
- Never duplicate an existing markup — inspect `list_markups` first and use `reply_to_markup` when commenting on an existing issue.
