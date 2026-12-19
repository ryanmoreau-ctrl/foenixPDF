# foenixPDF — Full Technical Specification

> **Target audience:** Engineering team & coding agents  
> **Purpose:** Technical specification for foenixPDF, a native PDF markup, measurement, and collaboration editor for macOS, Linux, and Windows.

---

## 1. Product Overview

The application is a professional-grade PDF editor tailored for the Architecture, Engineering, and Construction (AEC) industry. It enables users to open, view, mark up, measure, and collaborate on PDF drawings and technical documents in real time. The application must run natively on **macOS (14+)** and **Linux (Ubuntu 22.04+, Fedora 38+)** with a single shared codebase.

### 1.1 Name

The working project name is **foenixPDF**.

### 1.2 Technology Stack Recommendation

| Layer | Technology |
|---|---|
| UI framework | Tauri v2 (Rust backend + web frontend) OR Electron (Node.js) |
| PDF rendering | pdf.js (Mozilla) for canvas-level rendering |
| PDF manipulation | qpdf + custom Rust/Node libraries for low-level PDF operations |
| Backend language | Rust (preferred for performance + safety) |
| Frontend language | TypeScript + React (or Svelte) |
| Real-time collaboration | Server-sequenced operations over HTTPS + WebSocket (with local SQLite offline queue) |
| AI/ML features | OpenCV.js (browser) or ONNX Runtime for local inference |
| Storage | SQLite (local) + optional cloud sync |

The recommended architecture is **Tauri v2 + React + TypeScript** because:
- Single Rust core shared across macOS and Linux
- Small binary footprint
- pdf.js can render in the webview
- Rust handles heavy PDF manipulation, measurements, and batch processing
- WebSocket + server-sequenced operation layer handles real-time collaboration

---

## 2. Architecture

### 2.1 High-Level Architecture

```
+-----------------------------------------------------+
|                  Frontend (React/TS)                 |
|  +------------+  +----------+  +------------------+ |
|  | PDF Viewer |  | Markups  |  | Collaboration UI | |
|  | (pdf.js)   |  | Panel    |  | (Sessions)       | |
|  +------------+  +----------+  +------------------+ |
|  +------------+  +----------+  +------------------+ |
|  | Tool Chest |  | Measurements |  | Export/Report | |
|  +------------+  +---------------+  +--------------+ |
+-----------------------------------------------------+
         |  Tauri IPC Bridge (JSON commands)        |
+-----------------------------------------------------+
|              Rust Backend (Core Logic)               |
|  +-------------+  +------------+  +---------------+ |
|  | PDF Engine  |  | Measurement|  | Batch         | |
|  | (open,save, |  | Engine     |  | Processor     | |
|  |  render)    |  |            |  |               | |
|  +-------------+  +------------+  +---------------+ |
|  +-------------+  +------------+  +---------------+ |
|  | Collaboration| | AI Features | | Export Engine | |
|  | Server       | | (OCR,V.Search) |              | |
|  +-------------+  +------------+  +---------------+ |
+-----------------------------------------------------+
         |
+-----------------------------------------------------+
|              Data Layer                              |
|  +----------+  +----------+  +-------------------+  |
|  | SQLite   |  | File     |  | WebSocket / Ops   |  |
|  | (local)  |  | System   |  | (collaboration)   |  |
|  +----------+  +----------+  +-------------------+  |
+-----------------------------------------------------+
```

### 2.2 Key Design Principles

1. **All markups are non-destructive** — Markups are stored as a separate metadata layer on top of the PDF. The original PDF content is never modified.
2. **Scale-aware** — All measurements are tied to the drawing scale defined in the PDF.
3. **Offline-first** — All features work fully offline. Collaboration syncs when online.
4. **File format** — Save as standard PDF with embedded markup annotations (ISO 32000 compliant), ensuring compatibility with any PDF viewer.
5. **Cross-platform native feel** — Use platform-native menus, file dialogs, and keyboard shortcuts.

---

## 3. PDF Engine

### 3.1 Core PDF Operations

| Feature | Description | Priority |
|---|---|---|
| Open PDF | Load single or multi-page PDFs; stream large files efficiently | P0 |
| Render pages | High-fidelity rendering at arbitrary zoom levels with hardware acceleration | P0 |
| Page navigation | Thumbnails sidebar, scroll, jump-to-page, bookmarks, named destinations | P0 |
| Multi-tab interface | Open multiple PDFs in tabs, drag tabs to reorder | P0 |
| Page manipulation | Insert, delete, extract, replace, rotate, crop pages | P1 |
| Document properties | View/edit PDF metadata (title, author, subject, keywords) | P2 |
| Layers (OCG) | Toggle optional content group layers on/off | P1 |
| 3D PDF support | Basic 3D model viewing for 3D PDFs | P2 |
| Text search | Full-text search across single or all open documents | P0 |
| Hyperlinks | Follow internal and external links | P1 |

### 3.2 Drawing Scale / Calibration

This is the foundation for all measurement features.

- Define scale per page (e.g., 1/4" = 1'-0", 1:100, 1:50)
- Store multiple calibrations per document
- Preset scale library (architectural, engineering, metric)
- Viewport scale (for viewports with different scales on the same page)
- Visual calibration tool: draw a line on a known dimension, enter the real-world length
- Independent X and Y scale for skewed scans

### 3.3 Rendering Performance Requirements

- Render 100+ page documents (A0/E-size sheets) with < 500ms per page
- Smooth zoom from 1% to 6400%
- Hardware-accelerated canvas rendering via WebGL
- Lazy-load pages not in viewport
- Pre-render adjacent pages for smooth scrolling

---

## 4. Markup System

### 4.1 Markup Architecture

Markups are the core feature. Every markup is:
- An annotation object with a unique ID
- Positioned on a specific page at specific coordinates
- Associated with metadata (author, timestamp, status, comments, custom columns)
- Non-destructive (stored in a markup layer, not baked into PDF content)

### 4.2 Markup Tools Catalog

#### Drawing Markups

| Tool | Description | Priority |
|---|---|---|
| Line | Straight line with arrowhead options, dashed/dotted styles | P0 |
| Polyline | Multi-segment line, editable control points | P0 |
| Polygon | Closed multi-segment shape | P0 |
| Rectangle | Filled or outlined rectangle | P0 |
| Ellipse | Filled or outlined ellipse | P1 |
| Cloud | Polygon cloud with arc revision style | P0 |
| Cloud+ | Freeform polygonal cloud | P1 |
| Arc | 3-point arc | P2 |
| Dimension line | Linear dimension with measurement label | P0 |
| Leader line | Line with arrow + text callout | P1 |
| Area measurement | Polygon area with label showing calculated area | P0 |
| Perimeter measurement | Closed shape showing perimeter | P0 |
| Volume measurement | Area × depth for volume calculation | P1 |
| Count measurement | Click counter with running total | P0 |
| Angle measurement | Measure angle between two lines | P2 |
| Radius measurement | Measure radius of a circle/arc | P2 |
| Length measurement | Freeform path length | P0 |
| Dynamic Fill | Click inside a bounded region to auto-detect and measure area/perimeter | P0 |

#### Text & Annotation Markups

| Tool | Description | Priority |
|---|---|---|
| Text box | Rich text annotation with formatting (font, size, color, bold, italic) | P0 |
| Callout | Text box with leader arrow | P0 |
| Note | Sticky-note style comment | P0 |
| Highlight | Transparent colored overlay on text/region | P0 |
| Underline | Underline text | P1 |
| Strikethrough | Strikethrough text | P1 |
| Squiggly | Wavy underline for emphasis | P2 |
| Stamp | Predefined or custom image stamp (APPROVED, REVISED, RFI, etc.) | P0 |
| Image | Embed an image on the page | P1 |
| Attachment | Attach a file to a markup | P1 |
| Hyperlink | Clickable link annotation | P2 |
| Eraser | Remove parts of a markup | P1 |

#### General Markup Properties (Applicable to All)

- **Subject**: Short text label displayed on the markup
- **Comment**: Rich text note body
- **Color**: Fill color + stroke color (with opacity)
- **Line width**: Stroke thickness
- **Line style**: Solid, dashed, dotted, dash-dot, etc.
- **Font**: Typeface, size, bold, italic, underline
- **Alignment**: Left, center, right for text
- **Layers**: Assign markup to a named layer
- **Status**: Custom workflow states (e.g., Draft, In Review, Approved, Rejected)
- **Custom columns**: User-definable metadata fields (text, number, date, dropdown, checkbox)
- **Lock**: Prevent accidental move/edit
- **Group**: Combine multiple markups into a single selectable group
- **Flatten**: Bake markup into PDF content (destructive, one-way)

### 4.3 Markup Interaction

| Action | Behavior | Priority |
|---|---|---|
| Draw | Click and drag on canvas to place a markup | P0 |
| Select | Click to select; Shift+Click to multi-select | P0 |
| Move | Drag selected markup(s) | P0 |
| Resize | Drag control handles | P0 |
| Rotate | Grab rotation handle | P1 |
| Edit points | Double-click shape to enter vertex edit mode | P1 |
| Copy/Paste | Ctrl+C/V with smart offset, cross-document paste | P0 |
| Duplicate | Quick copy with controlled offset (Magic Markup) | P1 |
| Delete | Delete key removes selected markups | P0 |
| Undo/Redo | Full undo/redo stack per document | P0 |
| Snap | Snap to other markup points, PDF content edges, grid | P1 |
| Align | Align selected markups (left, center, right, top, middle, bottom, distribute) | P1 |
| Nudge | Arrow keys move selected markup by 1px / Shift+Arrow for 10px | P0 |
| Context menu | Right-click menu with all relevant actions | P0 |

### 4.4 Markups List (Data Panel)

The Markups List is a tabular view of all markups in the document, serving as the central register for design review tracking, status management, and quantity takeoff.

#### Columns

| Column | Description |
|---|---|
| Page | Page number where markup resides |
| Label | Auto-generated sequential label (e.g., "A-001") |
| Subject | Markup subject text |
| Comment | Full comment text |
| Author | Username who created the markup |
| Date | Creation timestamp |
| Status | Current workflow status |
| Color | Fill/stroke color indicator |
| Type | Markup tool type |
| Layer | Assigned layer |
| Custom 1-N | User-defined custom columns |

#### Functionality

| Feature | Description | Priority |
|---|---|---|
| Sort | Click column header to sort ascending/descending | P0 |
| Filter | Filter by any column value, status, author, date range | P0 |
| Multi-column filter | Combine filters across columns | P1 |
| Group | Group markups by any column (e.g., by Status, by Layer) | P0 |
| Search | Full-text search across all markup fields | P0 |
| Select | Click row → select markup on canvas; multi-select rows | P0 |
| Edit inline | Edit subject, status, comments directly in the grid | P0 |
| Export | Export Markups List to CSV, XML, PDF summary | P0 |
| Legend | Generate an on-page legend from Markups List contents | P1 |
| Zoom to selection | Double-click row → navigate to markup on page | P0 |
| Status summary | Summary bar showing counts per status | P1 |

#### Export Formats

1. **CSV** — Comma-separated values, openable in Excel / LibreOffice Calc
2. **XML** — Structured markup data for integration with other systems
3. **PDF Summary** — Formatted PDF report showing markup details with screenshots
4. **JSON** — Machine-readable export for API integrations

### 4.5 Tool Chest

The Tool Chest is a palette for saving and reusing markup configurations.

| Feature | Description | Priority |
|---|---|---|
| Save tool | Right-click any markup → "Add to Tool Chest" saves its properties | P0 |
| Tool sets | Named collections of related tools (e.g., "Electrical Symbols", "Plumbing", "Review Set A") | P0 |
| Import/Export | Share tool sets as .btx files across users/projects | P1 |
| Recent tools | Auto-populated list of recently used tools | P0 |
| My Tools | User-specific tool set that persists across sessions | P0 |
| Properties memory | Tool remembers last-used properties (color, line width, etc.) | P0 |
| Categorize | Organize tools into folders/sub-groups | P1 |
| Search | Filter tools by name | P2 |

---

## 5. Measurement System

### 5.1 Measurement Types

| Type | Calculation | Priority |
|---|---|---|
| Length | Straight-line or polyline distance at scale | P0 |
| Perimeter | Sum of all edges of a closed shape | P0 |
| Area | Area of a closed shape (polygon, rectangle, circle, Dynamic Fill region) | P0 |
| Volume | Area × user-defined depth/height | P1 |
| Count | Running tally of placed count markers | P0 |
| Angle | Degrees between two lines | P2 |
| Radius | Radius of an arc or circle | P2 |
| Cutout / Negative area | Subtract one area from another for net area | P1 |
| Wall area | Perimeter × wall height (for wall surface calculations) | P2 |

### 5.2 Units & Precision

- Support imperial (ft-in fractional), metric (m, cm, mm), and custom units
- User-configurable decimal/fractional precision
- Unit conversion on-the-fly
- Display units can differ from measurement units

### 5.3 Measurement Display

- Measurements appear as text labels on the canvas, attached to the measurement markup
- Configurable label position (above, below, left, right, inline)
- Font, size, and color of measurement labels are customizable
- Toggle visibility of all measurements on/off

### 5.4 Dynamic Fill

Dynamic Fill automatically detects bounded regions on a PDF page and fills them to create area/perimeter measurements.

- Click inside any visually closed region to auto-detect boundaries
- Works with raster (scanned) content using edge detection
- Works with vector (CAD-generated) content via path analysis
- Tolerance slider for gap-filling in scanned drawings
- Multiple adjacent regions can be filled in sequence

---

## 6. Document Management

### 6.1 File Operations

| Feature | Description | Priority |
|---|---|---|
| Open | File > Open, drag-and-drop onto window, recent files list | P0 |
| Save | Save markups into PDF (as annotations) | P0 |
| Save As | Save a copy with or without markups | P0 |
| Print | Print with markup visibility options, scale to fit, poster print | P1 |
| Batch Print | Print multiple PDFs with consistent settings | P2 |
| Export | Flatten markups and export as clean PDF | P0 |
| Page extraction | Extract selected pages to new PDF | P1 |
| Combine PDFs | Merge multiple PDFs into one, choose page order | P1 |
| Slip-sheeting | Replace pages in a PDF with revised versions, keeping existing markups | P1 |
| Reduce file size | Compress images, remove unused objects | P2 |
| OCR | Perform optical character recognition on scanned pages to create searchable text | P1 |
| Document comparison | Overlay two versions and highlight differences | P1 |

### 6.2 File Format Support

| Format | Import | Export |
|---|---|---|
| PDF | Yes | Yes |
| PDF/A | Yes | Yes |
| TIFF | Yes | Yes |
| JPEG/PNG/BMP/GIF | Yes | Yes |
| DWG/DXF | Via conversion | No (view only) |
| Office (DOCX, XLSX, PPTX) | Via conversion | Yes (print-to-PDF) |
| CSV/XML | Yes (markup data) | Yes |

### 6.3 Bookmarks & Links

- Auto-generate bookmarks from PDF page labels
- Create, rename, delete bookmarks
- Bookmark navigation panel with search

---

## 7. Real-Time Collaboration (Future Consideration)

Real-time and asynchronous multi-user collaboration enables project teams to review, mark up, and audit shared drawing sets together without file-version conflicts. A lightweight local/LAN prototype exists in the working tree, while full cloud/self-hosted **Collaboration Sessions** are scoped as a **future platform initiative** (see **Appendix B** for the detailed engineering assessment, codebase bottlenecks, phased roadmap, and open product decisions).

### 7.1 Workspace Types

#### Collaboration Sessions (Real-Time & Asynchronous Co-Marking)

- Host creates a Session (unique ID `XXX-XXX-XXX`), uploads one or more PDFs (or adds currently open files), configures permissions and an optional expiration date, and invites attendees via email link or Session ID.
- All attendees view the same immutable base PDFs and collaborate simultaneously in real time or asynchronously over days/weeks.
- **Strict ownership & immutability rules**:
  - Pre-existing markups present when a PDF is uploaded are locked as an immutable baseline for all users (including the original author and host).
  - Attendees may edit or delete **only their own** Session markups; other attendees may add threaded replies and update markup Status (and the Host may deny access or reassign a denied user's markups).
  - Underlying PDF structure and document metadata (pages, content, forms, layers, spaces, scales/viewports, custom column schemas, bookmarks, flags) remain immutable while a document is in a Session.
- Live attendee presence (`Joined` online/offline + `Not Joined`), attendee review status (`Waiting`, `Reviewing`, `Finished`, or custom status), active document indicator, and **Follow Attendee** / Host **Have Attendees Follow Me** synchronized viewport navigation.
- Complete, chronological, hyperlinked **Session Record** & Chat (clicking any entry jumps directly to the document, page, bounding view rect, and zoom).
- **Markup Alerts & Notifications**: Right-click any markup (on canvas or in Markups List) to alert a specific attendee or group, surfaced via a flashing Notifications tab, instant email alerts, Daily Digest summaries, and automated expiration warnings (7 days, 2 days, 24 hours, expired).
- **Offline Mode & Pending Queue**: Attendees can mark up cached Session PDFs offline; pending operations display a Pending badge and queue durably in SQLite, auto-uploading on reconnect (preserving original creation time in the Markups List while logging upload time in the Session Record).
- **Session Reports & Finish Session**: Exportable **Record Summary**, **Combine Files Report** (merged PDF with clickable rect-targeted hyperlinks), and **PDF Package Report** (PDF 1.7 Portfolio). Finishing a Session lets the host choose which attendees' markups to include, save back over original files or into a chosen folder/subfolder, optionally generate a final report, and close Session tabs.

#### Cloud Projects (Document Repository — Future)

- Central repository for project documents with check-in / check-out version control.
- Role-based permissions (Viewer, Commenter, Editor, Admin).
- Document sets organized by discipline/sheet number, with optional handoff into and back from Collaboration Sessions.

### 7.2 Collaboration Features

| Feature | Description | Priority |
|---|---|---|
| Real-time sync | Delta markup sync via server-sequenced operations (<500ms latency) | P0 |
| Multi-document sessions | Host, upload, cache, and switch across multiple PDFs in one Session | P0 |
| Permissions & ACLs | Default / Group / Individual overrides (`Save Copy`, `Print`, `Markup`, `Markup Alert`, `Add Documents`, `Full Control`) + `Restrict Attendees` allow/blocklist | P0 |
| Ownership & immutability | Author-only markup mutation, immutable pre-existing markups, immutable PDF content/structure | P0 |
| User presence & Follow | Online/offline roster, `My Status`, active doc indicator, Follow Attendee viewport sync | P1 |
| Hyperlinked Session Record | Unbounded, filterable audit log jumping to exact doc/page/rect/zoom | P1 |
| Offline edits | Durable SQLite pending-ops queue on cached PDFs; idempotent replay on reconnect | P1 |
| Chat & Markup Alerts | Session chat, right-click Alert Attendee (user/group), flashing Notifications tab, email digests | P1 |
| Session Reports & Finish | Record Summary, Combine Files Report, PDF Package Report, Finish Session save wizard | P1 |

### 7.3 Collaboration Transport & Consistency Model

- **Server-sequenced idempotent operations** over **HTTPS + WebSocket (TLS 1.3)** rather than pure peer-to-peer CRDTs (see Appendix B §B.3 for why server sequencing is required to enforce ACLs, author-only mutation, and a single authoritative audit Record).
- Content-addressed out-of-band object storage (S3 / R2 / MinIO) via presigned multipart URLs for large PDFs and binary markup media (`imageData`, `captures`, attachments, snapshots).
- Authentication via OAuth2 / OIDC or email + short-lived JWT + rotating refresh tokens stored in the OS keychain.
- Single server codebase deployable as Managed Cloud SaaS or Self-Hosted on-prem/VPC.

---

## 8. Batch Processing

### 8.1 Batch Operations

Apply operations to multiple PDFs at once.

| Operation | Description | Priority |
|---|---|---|
| Batch stamp | Apply stamp/watermark to all pages of a document set | P1 |
| Batch slip-sheet | Replace specific pages across a set by sheet number | P1 |
| Batch export | Export markup summaries from multiple PDFs at once | P1 |
| Batch convert | Convert DWG/TIFF/etc. to PDF in bulk | P2 |
| Batch OCR | Run OCR on a set of scanned documents | P2 |
| Batch print | Print an entire set of PDFs in one go | P2 |
| Batch rename | Rename files based on PDF metadata or page label | P2 |
| Batch flatten | Flatten all markups in a set of PDFs | P2 |

### 8.2 Batch UI

- Select files dialog with drag-and-drop
- Preview which documents will be affected
- Progress bar with cancel option
- Summary report of operations performed

---

## 9. AI & Automation Features

### 9.1 VisualSearch

Search for visually similar symbols across all pages.

- User selects a region of the PDF (lasso or rectangle)
- System uses template matching (OpenCV.js / ONNX) to find all instances
- Results shown in a list with page references
- Count tally of total matches
- Each match gets a highlight and count markup
- Works best on vector drawings; moderate results on scanned images

### 9.2 Optical Character Recognition (OCR)

- Use Tesseract.js (or Tesseract via Rust FFI) to recognize text in scanned PDFs
- Create searchable text layer behind the image
- Support batch OCR on multi-page documents
- Language selection (English, Spanish, French, German, etc.)

### 9.3 Auto-Align (Document Comparison)

Compare two revisions of a drawing.

- Load two PDFs (original + revised)
- Auto-detect 3 alignment points using feature matching (ORB/SIFT via OpenCV)
- Place revised pages over original pages
- Toggle between overlay modes: side-by-side, difference highlight, synchronized pan/zoom
- Highlight added/removed/changed regions

### 9.4 Smart Overlay (AI-Powered)

- AI-powered detection of design changes across disciplines and drawing scales
- Visual overlays with color-coded change regions
- Change reports with markup summaries
- Cross-scale comparison (e.g., compare architectural plan at 1/8" = 1'-0" with structural at 1/4" = 1'-0")

### 9.5 Magic Markups

AI-assisted markup manipulation.

| Feature | Description | Priority |
|---|---|---|
| Offset duplicate | Duplicate a markup with a precise offset (e.g., 2' grid) | P1 |
| Convert markup type | Change a rectangle markup to a cloud markup in-place | P2 |
| Array/pattern | Create a rectangular or polar array of markups | P2 |
| Auto-label | Sequential label generation for count markups | P1 |

### 9.6 Stitching

- Combine drawing sheets from different parts of a project into a single continuous view
- Detect matching edges between adjacent sheets
- Create a seamless composite view
- Essential for large infrastructure/civil projects with match lines

### 9.7 AI Review (Smart Review)

- Scan construction documents for design issues, scope gaps, and discrepancies
- Generate AI markups as findings
- Dashboard view of detected issues
- Trackable items with status workflow

### 9.8 AI MCP (Model Context Protocol)

- AI chat interface integrated with document content
- Query markup metadata in natural language
- Generate insights from markup data
- Support for Anthropic Claude integration
- Extensible to other LLM providers

---

## 10. UI/UX Specification

### 10.1 Window Layout

```
+------------------------------------------------------------------+
| Menu Bar (File Edit View Tools Document Collaborate Window Help) |
+------------------------------------------------------------------+
| Toolbar (File ops | Navigation | Markup tools | Properties)      |
+-----------------------------------+------------------------------+
|                                   |                              |
|  Sidebar Panels:                  |   Main PDF Viewport          |
|  - Thumbnails                     |                              |
|  - Bookmarks                      |   (Canvas-rendered pages)    |
|  - Markups List                   |                              |
|  - Tool Chest                     |   Pan, Zoom, Scroll          |
|  - Layers                         |                              |
|  - File Access / Project Browser  |                              |
|  - Search Results                 |                              |
|                                   |                              |
+-----------------------------------+------------------------------+
| Status Bar (Page #, Scale, Cursor coords, Connection status)    |
+------------------------------------------------------------------+
```

### 10.2 Sidebar Panels

All panels are dockable, detachable (float), and resizable.

| Panel | Contents |
|---|---|
| Thumbnails | Miniature page previews; drag to reorder pages |
| Bookmarks | Document bookmarks with hierarchy |
| Markups List | Sortable/filterable table of all markups (see §4.4) |
| Tool Chest | Saved markup tools organized by set (see §4.5) |
| Layers | Toggle visibility, lock layers; filter markups by layer |
| File Access | Local and cloud project file browser |
| Search | Full-text search results across open documents |
| Properties | Edit properties of selected markup(s) in a form panel |

### 10.3 Toolbar Sections

| Section | Controls |
|---|---|
| File | New, Open, Save, Print, Undo, Redo |
| Navigation | Previous Page, Next Page, Go to Page, Zoom In/Out, Fit Page, Fit Width, Pan |
| Selection | Select, Lasso Select, Pan Mode |
| Drawing Markups | Line, Polyline, Polygon, Rectangle, Ellipse, Cloud, Dimension, Leader |
| Text & Annotations | Text Box, Callout, Note, Highlight, Stamp |
| Measurements | Length, Area, Perimeter, Count, Dynamic Fill, Volume |
| Properties | Color picker, Line width, Line style, Font, Fill toggle, Opacity |
| Collaboration | Start Session, Join Session, Share, User List |
| AI Features | VisualSearch, OCR, Auto-Align, Smart Review |

### 10.4 Keyboard Shortcuts

Standard shortcuts following macOS and Linux conventions:

| Shortcut (macOS) | Shortcut (Linux) | Action |
|---|---|---|
| Cmd+O | Ctrl+O | Open file |
| Cmd+S | Ctrl+S | Save |
| Cmd+Z | Ctrl+Z | Undo |
| Cmd+Shift+Z | Ctrl+Shift+Z | Redo |
| Cmd+C | Ctrl+C | Copy selected markups |
| Cmd+V | Ctrl+V | Paste markups |
| Cmd+A | Ctrl+A | Select all markups on page |
| Cmd+F | Ctrl+F | Search document |
| Cmd++ | Ctrl++ | Zoom in |
| Cmd+- | Ctrl+- | Zoom out |
| Cmd+0 | Ctrl+0 | Fit page |
| Space+drag | Space+drag | Pan tool |
| Delete | Delete | Delete selected markups |
| Esc | Esc | Deselect / Cancel tool |
| L | L | Line tool |
| R | R | Rectangle tool |
| P | P | Polyline tool |
| T | T | Text box tool |
| H | H | Highlight tool |
| A | A | Area measurement |
| Ctrl+drag | Ctrl+drag | Duplicate markup on drag |

### 10.5 Context Menus

Right-click context menus are context-sensitive:

- **On canvas (empty area):** Paste, recent tools, page properties
- **On selected markup:** Copy, Cut, Delete, Duplicate, Group, Lock, Flatten, Add to Tool Chest, Properties
- **On thumbnail:** Insert page, Delete page, Extract page, Rotate pages, Crop pages
- **On Markups List row:** Go to markup, Edit, Delete, Export selected, Assign to user

### 10.6 Theme Support

- Light theme (default)
- Dark theme (for low-light environments)
- High contrast theme (for accessibility)
- Custom accent color
- Follow system theme preference

---

## 11. Profiles & User Preferences

### 11.1 Profiles

Users can create named profiles that store:
- Toolbar layout and visibility
- Default markup properties (colors, line widths, fonts)
- Tool Chest sets
- Keyboard shortcuts
- UI layout (panel positions)

Profiles can be exported/imported for team standardization.

### 11.2 Preferences

| Category | Settings |
|---|---|
| General | Language, theme, startup behavior, auto-save interval |
| Display | Default zoom, rendering quality, anti-aliasing, page display mode (single, continuous, facing) |
| Markups | Default author name, default status, auto-capitalization, snap settings |
| Measurements | Default units, precision, scale presets |
| Performance | Max undo levels, cache size, hardware acceleration |
| Collaboration | Default server, auto-join behavior |
| File locations | Default save/open paths, recent files limit |

---

## 12. Integration & Extensibility

### 12.1 Plugin / Extension API

Provide a JavaScript/TypeScript SDK for third-party plugins:

```typescript
interface FoenixPlugin {
  name: string;
  version: string;
  activate(context: PluginContext): void;
  deactivate(): void;
}

interface PluginContext {
  getActiveDocument(): Document | null;
  addMarkupTool(tool: MarkupToolDefinition): void;
  addSidebarPanel(panel: SidebarPanelDefinition): void;
  addMenuItem(menu: MenuItemDefinition): void;
  onMarkupCreated(callback: (markup: Markup) => void): Disposable;
  onDocumentOpened(callback: (doc: Document) => void): Disposable;
  // ... more hooks
}
```

### 12.2 REST / IPC API

Expose a local HTTP API (localhost only) for automation and external tool integration:

- `GET /api/v1/documents` — List open documents
- `POST /api/v1/documents/:id/markups` — Create markup
- `GET /api/v1/documents/:id/markups` — List markups
- `PATCH /api/v1/documents/:id/markups/:mid` — Update markup
- `DELETE /api/v1/documents/:id/markups/:mid` — Delete markup
- `GET /api/v1/documents/:id/markups/export?format=csv|xml|json` — Export data

### 12.3 Third-Party Integrations (Future)

Planned integrations via plugin API or dedicated connectors:
- CAD / BIM software (DXF / PDF drawings)
- Procore
- SharePoint / OneDrive / Box
- DocuSign
- Microsoft Excel (bidirectional data sync)
- Slack / Teams (notifications)

---

## 13. Data Storage

### 13.1 Local File Structure

```
~/.foenixPDF/
  settings.json          # User preferences
  profiles/              # Named profiles
    default.json
  toolchest/            # User's tool chest
    my-tools.btx
  recents.json          # Recently opened files
  cache/                # Rendered page cache
  plugins/              # Installed plugins
  sessions/             # Saved collaboration session configs
```

### 13.2 Markup Storage in PDF

Markups are stored as standard PDF annotations (ISO 32000) plus custom metadata in XMP (Extensible Metadata Platform) format within the PDF:

```xml
<foenix:MarkupData xmlns:foenix="https://foenixpdf.io/ns/">
  <foenix:Markup id="uuid-123">
    <foenix:Status>In Review</foenix:Status>
    <foenix:Layer>Electrical</foenix:Layer>
    <foenix:CustomColumns>
      <foenix:Column name="Discipline">Electrical</foenix:Column>
      <foenix:Column name="Priority">High</foenix:Column>
    </foenix:CustomColumns>
  </foenix:Markup>
</foenix:MarkupData>
```

This ensures markups are visible in any PDF reader and custom data is preserved.

### 13.3 SQLite Local Database

Used for:
- Markups List index (for fast search/sort/filter)
- Recent files
- Session state
- Tool Chest catalog
- Batch processing job history
- Offline collaboration queue

---

## 14. Performance Targets

| Metric | Target |
|---|---|
| App launch (cold) | < 2 seconds |
| Open 100-page PDF | < 3 seconds |
| Render single page | < 200ms |
| Zoom to arbitrary level | < 100ms |
| Real-time collaboration sync | < 500ms |
| VisualSearch on 100 pages | < 5 seconds |
| OCR on A4 page | < 3 seconds |
| Memory usage (idle) | < 200MB |
| Memory usage (10 large docs) | < 800MB |
| Binary size (compressed) | < 150MB |

---

## 15. Implementation Phases

### Phase 1: Core PDF Viewer & Basic Markups (MVP)
- PDF open, render, navigate
- Basic drawing markups (line, rectangle, polygon, cloud, text, callout)
- Selection, move, resize, delete, undo/redo
- Save markups into PDF
- Single platform (macOS first, then Linux)

### Phase 2: Measurements & Markups List
- Scale calibration
- Length, area, perimeter, count measurements
- Dynamic Fill
- Markups List with sort, filter, search
- Export to CSV

### Phase 3: Advanced Features
- Tool Chest
- Layers
- Batch operations (slip-sheet, stamp, export)
- OCR
- Bookmarks
- Page manipulation
- Profiles

### Phase 4: Collaboration (Future Consideration)
- Dedicated Collaboration Server (Cloud SaaS / Self-Hosted Rust binary) with Auth, Postgres, and S3/MinIO object storage
- Multi-document real-time sync via server-sequenced operations over WebSocket
- Granular ACLs, author-only markup ownership, and document immutability enforcement
- Presence, Attendee Status, Follow Attendee, Markup Alerts, and hyperlinked Session Record
- Offline Pending queue, Finish Session export workflow, and Session Reports (see Appendix B)

### Phase 5: AI & Automation
- VisualSearch
- Auto-Align document comparison
- Smart Overlay
- Magic Markups
- AI MCP integration
- Smart Review

### Phase 6: Polish & Ecosystem
- Plugin API
- REST API
- Third-party integrations
- Linux packaging (AppImage, Flatpak, deb)
- macOS notarization & App Store
- Web companion app

---

## 16. Technical Dependencies

### 16.1 Frontend (WebView)

| Package | Purpose |
|---|---|
| pdfjs-dist | PDF rendering engine |
| react / react-dom | UI framework |
| @tanstack/react-virtual | Virtual scrolling for Markups List |
| fabric.js or konva | Canvas interaction layer for markups |
| zustand | Frontend state management |
| wysiwyg editor (e.g., Slate.js / TipTap) | Rich text markup comments |
| tesseract.js | Browser-side OCR |
| opencv.js | VisualSearch template matching |

### 16.2 Backend (Rust via Tauri)

| Crate | Purpose |
|---|---|
| lopdf | PDF parsing and manipulation |
| qpdf (FFI) | PDF optimization, linearization |
| rusqlite | SQLite database |
| serde / serde_json | Serialization |
| tokio | Async runtime |
| tungstenite / tokio-tungstenite | WebSocket |
| image | Image processing |
| onnxruntime | AI/ML inference |
| opencv (rust bindings) | Computer vision |
| tesseract (FFI) | OCR |
| zip | Tool chest .btx files |
| csv | CSV export |

---

## 17. Security Considerations

- All collaboration data transmitted over TLS 1.3
- Local HTTP API binds to 127.0.0.1 only with token authentication
- PDF JavaScript execution disabled by default (configurable)
- External hyperlinks show URL preview before opening
- Plugins run in isolated context with permission model
- User authentication via OAuth2 / OpenID Connect for cloud features
- Local data stored with OS-level file permissions
- Markup data is not sent to any server unless user explicitly initiates cloud collaboration

---

## 18. Accessibility

- Full keyboard navigation for all UI elements
- Screen reader support (ARIA labels on web-based UI)
- High contrast theme
- Configurable font sizes in UI panels
- Zoom level text indicator
- Color-blind friendly default color palettes

---

## 19. Internationalization (i18n)

- UI string externalization via standard i18n framework (e.g., react-i18next or Fluent)
- Initial languages: English, French, German, Spanish, Japanese, Korean, Chinese (Simplified)
- RTL support for Arabic/Hebrew (future)
- Locale-aware measurement units and date formats

---

## Appendix A: Glossary

| Term | Definition |
|---|---|
| Markup | An annotation added to a PDF (line, shape, text, stamp, etc.) |
| Markups List | Tabular view of all markups with metadata, sort/filter/export |
| Tool Chest | Palette of saved markup tools for reuse |
| Session | A multi-user real-time or asynchronous PDF review workspace with permissions, ownership rules, and audit logging |
| Session Record | The immutable, chronological, hyperlinked audit trail of all markup, status, document, chat, and attendee events in a Session |
| Dynamic Fill | Auto-detection of bounded regions for area measurement |
| VisualSearch | Template-matching to find similar symbols across pages |
| Slip-sheeting | Replacing specific pages in a PDF with revised versions |
| Flatten | Baking markups into permanent PDF content |
| XMP | Extensible Metadata Platform for embedding custom data in PDFs |
| CRDT | Conflict-free Replicated Data Type (decentralized sync alternative; Sessions instead use server-sequenced operations) |
| OCG | Optional Content Groups (PDF layers) |

---

## Appendix B: Future Consideration — Full Multi-User Collaboration Sessions

> **Status:** Future architecture consideration (not currently scheduled for implementation).  
> **Summary:** Delivering full, multi-user, asynchronous **Collaboration Sessions** is a **client–server platform initiative**, not an incremental UI extension. Estimated effort for full delivery is **~5–7 months with 2 engineers** (1 Rust/Backend + 1 Frontend) or **8–11+ months solo**, plus ongoing cloud operations if offered as managed SaaS.

### B.1 Current Codebase Baseline & Known Prototype Limitations

The working tree already contains an early local/LAN collaboration prototype in:
- `src-tauri/src/studio.rs`
- `src/core/studioSync.ts`
- `src/store/studioStore.ts`
- `src/components/panels/StudioPanel.tsx`

That prototype covers only **~10–15%** of full Collaboration Sessions: it runs an in-memory, single-document, plaintext HTTP/1.1 `TcpListener` on the host machine, polls every 4 seconds (`POLL_INTERVAL_MS = 4000`) resending the entire `markups` array, does not transfer PDF files, and has no accounts, permissions, ownership enforcement, presence/follow, hyperlinked Record, offline queue, or Session Reports.

**Concrete structural flaws in the prototype (do not build production Sessions on top of it):**
1. Hardcodes `http://127.0.0.1:{port}` even when `bind_lan: true` binds `0.0.0.0` (`src-tauri/src/studio.rs`).
2. `session_id` and `token` are derived from `now_ms()` rather than a CSPRNG.
3. `sync_studio_session` is a synchronous Tauri command performing blocking TCP I/O with a 5-second timeout.
4. Last-Write-Wins compares unsynchronized client `Date.now()` clocks (mixed with host `now_ms()`), silently dropping edits under clock skew; `statusHistory` and `captures` are not merged concurrently (only `replies` are).
5. Zero document identity verification on join (not even filename or page count).
6. Host polls itself over loopback TCP every 4 seconds, re-serializing all markups even when idle.
7. Unbounded `deleted_ids` vector resent on every poll, plus unbounded `std::thread::spawn` per TCP connection.
8. Any transient network error calls `leaveSession()` and discards pending tombstones.
9. Tearing off the session tab closes it in the source window (`src/core/windows.ts`) and triggers `useDocStore.subscribe` to disconnect the session.
10. `.fxsession` offline package export writes `spaces` and omits `deletedIds`, whereas import reads `deletedIds` and ignores `spaces`.
11. `docStore.ts` uses full-array snapshot undo/redo, which clobbers remote peers' markups when undoing a local edit.
12. `m.locked` is unenforced across numerous store, panel, context-menu, and macro mutation paths.

---

### B.2 Feature Gap Matrix

| Collaboration Capability | Current State in foenixPDF | Required for Full Sessions |
|---|---|---|
| **Accounts, Auth & Regions** | Local editable `"User"` string; non-crypto session token. | Account service, OAuth2/OIDC or email + JWT + refresh tokens, OS keychain (`keyring`), immutable server-stamped `authorId`, `foenixpdf://` deep-link invites. |
| **Persistent Hosting & Scale** | Host-local in-memory `TcpListener`; no HTTP/TLS/WS crates in `Cargo.toml`; opening a PDF pins 3+ full RAM copies. | Persistent backend over HTTPS/WSS + S3/R2/MinIO multipart storage + upload validator (reject/convert PDF/A, check encryption/signatures) + path-backed client rendering for large PDFs (target ceiling up to 500 attendees / 5,000 PDFs / 1 GB per PDF). |
| **Multi-Document Distribution** | Single `document_name`; PDF bytes never transferred. | Server session manifest, presigned multipart upload/download, SHA-256 disk cache (`~/.foenixPDF/sessions/<sessionId>/<docId>.pdf`), multi-tab & multi-window session bindings. |
| **Real-Time Sync** | 4s polling resending full `markups` JSON + unbounded `deletedIds`. | Persistent WebSocket with server-sequenced delta ops, `sinceSeq` catch-up, and content-addressed out-of-band blob uploads for `imageData`, `captures`, `file-attachment`, and `snapshot`. |
| **Permissions & ACLs** | Single shared `X-Studio-Token` grants full read/write/delete. | Server-evaluated ACL matrix (Default / Group / Individual overrides for `SaveCopy`, `PrintCopy`, `Markup`, `MarkupAlert`, `AddDocuments`, `FullControl` + `Restrict Attendees` allowlist vs. open+blocklist) mirrored in client UI capability gates. |
| **Ownership & Doc Immutability** | Any peer can edit/delete anything; `m.locked` widely bypassed; copy/paste clones original author/replies. | `sessionOrigin: "baseline" \| "session"` + server-checked `authorId === callerId`, centralized `sessionPolicy.ts` guard across all mutations, clone sanitization, Host `Deny` & `Reassign Markups`, and read-only lock on all PDF structure/metadata panels. |
| **Presence, Status & Follow** | Flat list of past pollers. Existing primitives: `foenix:navigate` (`Viewport.tsx`) and `currentViewRect` (`ProductionDialogs.tsx`). | WS presence heartbeats (`Joined` online/offline + `Not Joined`), `My Status` (`Waiting`, `Reviewing`, `Finished`, custom), active doc badge, throttled viewport telemetry (`{ docId, page, viewRect, zoom }`), cross-tab/cross-window Follow integrated with `SplitWorkspace`. |
| **Session Record & Chat** | Capped at 200 text-only entries (start + chat). | Append-only paginated `session_events` log with `{ seq, recordId, type, actorId, docId, markupId, page, viewRect, zoom }`, filter popover, click-to-navigate across tabs and windows. |
| **Alerts & Notifications** | None. | Server alerts + WS push, flashing unread Notifications tab (Mark Read/Unread), canvas & Markups List `Alert Attendee` (user/group), email worker (invites, instant alerts, Daily Digest, 7d/2d/24h/expired notices). |
| **Offline Mode & Pending Queue** | Any sync error tears down the session. | Durable SQLite replica + idempotent `studio_pending_ops` queue in `storage.rs`, per-markup Pending badge & `Pending` tab, backoff reconnect, dual timestamps (`createdAt` vs. server `uploadedAt` in Record). |
| **Session Reports** | Single-doc `summary.rs` uses WinAnsi `Helvetica`, PDF `1.4`, page-top `/XYZ`; `merge_into` drops OCGs/outlines/labels. No PDF Portfolio writer. | Extend `summary.rs` (Unicode font subsets via `fonts.rs`, `/FitR` rect destinations, Attendees/Docs/Record tables); upgrade `merge_into` for Combine Files Report; add PDF 1.7 `/Collection` + `/EmbeddedFiles` + `/GoToE` writer for PDF Package Report. |
| **Lifecycle & Finish Session** | `stop_studio_session` immediately discards all in-memory state. | Persistent states (`active` → `expired` → `finished` / `reactivated`), `Remove from List`, Finish Session wizard writing chosen attendees' markups via `apply_payload_and_save`, digital signature warnings, optional Report, close tabs. |

---

### B.3 The Five Technical Pillars Required

#### 1. Collaboration Server & Consistency Architecture (Net-New System)
- **Single dual-mode Rust server codebase** (`axum` + `sqlx` + `tokio-tungstenite`, sharing `model.rs` types via a Cargo workspace crate) backed by PostgreSQL, S3/R2/MinIO object storage, optional Redis/NATS for multi-node WebSocket fanout, and background workers for email digests and session expiration. Deployable as either Managed Cloud SaaS or Self-Hosted on-prem/VPC.
- **Why server-sequenced operations instead of pure CRDTs**: Collaboration Sessions require strict author-only markup mutation, immutable pre-existing markups, server-enforced ACLs (`Markup`, `AddDocuments`, `FullControl`, `Deny`), and a single authoritative chronological sequence number (`seq`) and upload timestamp for the Session Record. Because two users never concurrently mutate the same markup's geometry (non-authors only append replies, status changes, or alerts), **server-sequenced idempotent operations** (keyed by client UUID `opId` for safe offline retries) satisfy all consistency and audit requirements cleanly without client clock-skew bugs.
- **Core server tables**: `users`, `sessions`, `session_groups`, `session_group_members`, `session_attendees`, `session_permissions`, `session_documents`, `session_markups`, `session_events`, `session_alerts`, `blobs`.

#### 2. Rust Desktop Client, SQLite Offline Queue & Large-File Memory Pipeline
- **Process-shared `StudioClient`**: Add `reqwest` (`rustls-tls`, streaming), `tokio-tungstenite` (`rustls-tls`), `keyring`, `sha2`, `rand`, and `tauri-plugin-deep-link` (plus `RunEvent::Opened` URL handling in `lib.rs`). Host `StudioClient` as Tauri managed state so all torn-off windows share one WebSocket, auth session, and offline queue via `app.emit("studio://...", ...)` without weakening WebView CSP.
- **SQLite persistence (`src-tauri/src/storage.rs`)**: Add tables `studio_accounts`, `studio_sessions`, `studio_docs`, `studio_pending_ops`, `studio_records_cache`, and `studio_notifications`, with PDFs cached under `~/.foenixPDF/sessions/<sessionId>/<docId>.pdf`.
- **Large-file (up to 1 GB) memory refactor**: Currently opening a PDF holds **3+ full copies in RAM** (`read_file_bytes` → JS `docRegistry` in `docStore.ts` → pdf.js worker → PDFium's `FPDF_LoadMemDocument64` holding `_bytes: Vec<u8>` in `render.rs`) and runs up to 5 open-time Rust parses. To handle large drawing sets without OOMing WebView:
  1. Add path-backed `Job::OpenPath` in `render.rs` using `FPDF_LoadDocument`.
  2. Coalesce open-time inspection (`security`, `extract_foenix_data`, `import_external_annots`, `read_form_fields`, `strip_markup_annots`) into a single Rust pass writing a stripped view file to disk.
  3. Avoid pinning full `ArrayBuffer` copies in JS `docRegistry` for immutable session documents.

#### 3. Frontend Architecture Refactors (`src/`)
- **Operation-based Undo/Redo**: Replace full-array `doc.markups` snapshots in `docStore.ts` with an inverse-operation undo stack (`Add ↔ Delete`, `Patch ↔ InversePatch`) for session-bound tabs, scoped exclusively to the local user's markups and emitting compensating Session ops on undo/redo.
- **Centralized capability, ownership & immutability guard (`src/core/sessionPolicy.ts`)**: Enforce policies inside every `docStore.ts` mutation and mirror them in UI disabled states, specifically closing all bypass paths:
  - *Markup mutations*: `addMarkup`, `updateMarkup`, `updateMarkups`, `deleteMarkups`, `cutSelection`, `groupSelection`/`ungroupSelection`, `align`/`distribute`/`matchSize`/`reorderSelection`, `commitGesture`, `PropertiesPanel`, `MarkupsList`, `PageView` context menu (`Unlock`, `Edit text`, `Edit points`, `Add leader`, `Add Area Cutout`), `changeSelectionCase`, and Macros (`WorkflowDialogs.tsx`).
  - *Clone sanitization*: Copy, paste, and duplicate must re-stamp `author`/`authorId`, clear `locked`, `replies`, `statusHistory`, and `externalNm`, and set `sessionOrigin: "session"`.
  - *All file-export paths when `saveAs === false`*: Gate `Save As`, `Export flattened PDF`, `PrintDialog`'s `Save Print PDF` (`ProductionDialogs.tsx`), `Extract Pages`, `Split`, `Export Images/PDF-A`, and 3D stream extraction — even when `print === true`.
  - *Document immutability lock*: Disable Page Ops, Flatten/Unflatten, Apply Redactions, Content Text/Vector Edit, page-level Color Processing, Headers/Footers, OCR, Optimize/Resize/Split/Deskew/PDF-A, Security/Encrypt/Sign, Slip-sheet, AutoMark, Batch Link, Form authoring, Layer add/rename/delete (keep visibility toggles active), Spaces, Bookmarks, Unlinked Flags, Page Scales/Viewports, and Custom Column schema edits.
  - *Auto-save & close*: Disable manual `Save` and skip auto-save/unsaved prompts on session tabs unless offline `pendingOps > 0`.
- **Multi-Window & Split-Pane integration**: Extend `OpenDoc` and `ParcelHeader` (`src/core/windows.ts`) with `studioSession` metadata so tearing off a tab preserves its session binding. Generalize `currentViewRect` (`ProductionDialogs.tsx`) into a pane-aware helper on `Viewport.tsx` for Record view capture and Follow broadcasts; route Record/Follow jumps across windows (following `focusIfOpenElsewhere`) and suspend `syncMode` conflicts during Follow mode.
- **Binary blob separation**: Store `imageData`, `captures[].dataUrl`, `attachment.dataBase64`, and `snapshot` payloads out-of-band as content-addressed `blobSha256` references uploaded once over HTTP rather than inline base64 inside WebSocket ops.

#### 4. PDF Engine Upgrades (`src-tauri/src/`)
- **Upload pre-checks**: Detect PDF/A XMP conformance, check encryption/passwords and `/Sig` cryptographic signatures in `security.rs` (warn that rewriting on Finish invalidates non-incremental signatures), and extract pre-existing markups as immutable `baseline` items.
- **Session Reports**:
  - *Record Summary*: Extend `summary.rs` with Session metadata, optional Attendees & Documents tables, column/filter selection, and embedded Unicode font subsets (`fonts.rs`, replacing hardcoded WinAnsi `Helvetica`).
  - *Combine Files Report*: Upgrade `merge_into` (`pdf.rs`) to preserve `/OCProperties` (CAD layers), `/Outlines`, and `/PageLabels`, call `prune_unreachable`, and return per-document leaf page `ObjectId` lists; emit rect-targeted `/FitR` (or `/XYZ` + zoom) destinations converted via `annotate::to_pdf` instead of page-top `/XYZ`.
  - *PDF Package Report (Portfolio)*: Upgrade `summary.rs` writer from PDF `1.4` to **PDF `1.7`** and emit catalog `/Collection` + `/Names /EmbeddedFiles` + `/GoToE` actions targeting embedded PDFs' pages and view rects.

#### 5. UI / UX Surface (`src/components/`)
- **Redesigned `StudioPanel.tsx`**: Signed-out state (Sign In / region selector), Sessions list (Active & Finished, `+ New Session`, `Join by ID`, unread badges, `Remove from List` / `Reactivate`), and Active Session view with **Documents**, **Attendees** (`Joined` / `Not Joined`, `My Status`, `Follow Attendee`, Host `Follow Me` / `Deny` / `Reassign Markups`), **Record & Chat** (paginated, filterable, hyperlinked), flashing **Notifications**, and **Pending** tabs.
- **New Dialogs**: Start New Session, Session Settings (General / Attendees / Groups / Permissions / Documents), Invite Attendees, Session Report, Finish Session, Manage Notifications.
- **Cross-App Hooks**: `Alert Attendee` context menu + lock/pending badges in `PageView.tsx` and `MarkupsList.tsx`; session sync/offline badge in `TabBar.tsx`; offline/pending counter & `Following <User>` pill in `StatusBar.tsx`.

---

### B.4 Phased Implementation Roadmap & Rough Effort

| Phase | Scope | Rough Effort (2 Eng.) |
|---|---|---|
| **Phase 1: Core Multi-Doc Real-Time Sessions** | Shared Rust protocol crate; Server MVP (Postgres, S3/MinIO, Auth/JWT, REST, WS sequenced ops, ACLs, Record); Rust `StudioClient` + SQLite cache; path-backed `render.rs` large-PDF refactor; multi-doc `OpenDoc` + `ParcelHeader`; op-based Undo/Redo; centralized ownership/permission/immutability guards & clone sanitization; blob separation; core Sessions UI. | **8–12 weeks** |
| **Phase 2: Live Collaboration & Admin** | Presence (`Joined`/`Not Joined`, active doc), `My Status`, Follow Attendee / Host Follow Me (split-pane & multi-window aware), Alert Attendee + flashing Notifications tab, email invites / instant alerts / Daily Digest / 7d-2d-24h expiration worker, Groups & full Permissions matrix, `Restrict Attendees`, `Deny` + `Reassign Markups`. | **5–7 weeks** |
| **Phase 3: Offline Mode, Finish & Reports** | Durable SQLite `studio_pending_ops` queue, offline work on cached PDFs, Pending badges/tab, dual-timestamp reconnect replay; Finish Session wizard; Session Reports (Record Summary, Combine Files Report, PDF 1.7 PDF Package Report). | **5–7 weeks** |
| **Phase 4: Scale, Packaging & Hardening** | Load testing (up to 500 attendees / 5,000 PDFs / 1 GB files), Redis/NATS multi-node WS fanout, OS deep-link protocol (`foenixpdf://`), SSO/SAML, security review, backup/DR & cloud ops (if SaaS). | **3–5 weeks** (+ ongoing ops) |

---

### B.5 Product Decisions Needed Before Starting

1. **Hosting & Business Model**: Operate a **Managed Multi-Tenant SaaS** (regional data residency + recurring storage/egress/email ops), ship a **Self-Hosted server** for customer VPCs/on-prem, or support **both from one Rust server binary**?
2. **External Collaborator Licensing**: Can invited external reviewers join and mark up Sessions on a free / viewer tier, or do all attendees require paid seats?
3. **v1 Scope Cuts**:
   - Defer **PDF Package Report** (`/Collection` + `/GoToE`, which browsers and many third-party viewers handle poorly) and launch with *Record Summary* + *Combine Files Report* first?
   - Defer **Cloud Projects** integration and **Web/Mobile companion clients**?
   - Target a pragmatic v1 scale ceiling (e.g., 50 attendees / 500 PDFs / 250 MB) before optimizing for 500 / 5,000 / 1 GB?

---

*Specification version: 1.1*  
*Last updated: December 2026*  
*Target platforms: macOS 14+, Linux (Ubuntu 22.04+, Fedora 38+, Arch), Windows 10/11*
