<p align="center">
  <img src="public/foenix-mark.png" alt="foenixPDF logo" width="96" />
</p>

<h1 align="center">foenixPDF</h1>

<p align="center">
  <strong>Fast, native cross-platform PDF markup, measurement &amp; document editor for Architecture, Engineering, and Construction (AEC) workflows.</strong>
</p>

<p align="center">
  Built with <strong>Tauri v2</strong>, <strong>Rust</strong>, <strong>PDFium</strong>, <strong>React 18</strong>, and <strong>TypeScript</strong> — native desktop builds for <strong>macOS</strong>, <strong>Linux</strong>, and <strong>Windows</strong>.
</p>

---

## Highlights

- **Ultra-Fast Native Rendering Engine (Rust + PDFium)**
  - Multi-worker PDFium render pool with tiled mipmap pyramids, overscan tile prefetching, and sharp sub-pixel edge preservation for massive CAD drawing sets.
  - Zero-copy binary IPC transfer, 64 MB LRU thumbnail cache with background pre-warmer, and instant viewport switching.
  - Two-canvas markup sandwich + `MarkupSpatialIndex` grid acceleration for smooth panning, zooming, hit-testing, and snapping on dense sheets with thousands of markups.
- **Full AEC Markup & CAD Drawing Toolset**
  - Non-destructive ISO 32000 PDF annotations (visible in any standard PDF viewer) paired with full-fidelity round-trip metadata in XMP.
  - Lines, arrows, polylines, arcs, clouds, callouts, text boxes, stamps, freehand pen & highlighter, images, hyperlinks, CAD `.pat` hatching, sketch-to-scale entry, and grouping.
  - Snap-to-content (vector endpoints, midpoints, intersections, perpendicular/tangent) and customizable Tool Chests (`.btx` import/export).
- **Scale-Aware Measurement & Quantity Takeoff**
  - Per-page calibration, custom viewports with independent scales, imperial/metric/separate X/Y scales, and dynamic pixel flood-fill area measurement.
  - Length, perimeter, polylength, area, volume, count, diameter, angle, and radius takeoffs with Markups List filtering, summaries, and CSV/XML/JSON/XLSX export.
- **Direct PDF Content Editing & Colour Processing**
  - Edit existing page text directly, erase/cut/snapshot vector regions (rectangle or polygon), crop/rotate/extract/insert/merge/slip-sheet pages, and recoverable flatten/unflatten.
  - Vector-preserving colour processing (grayscale, monochrome, colorize, and selective colour substitution across paths, forms, gradients, and scanned rasters).
- **Production & Document Workflows**
  - Multi-pane synchronized Split View (MultiView), document comparison/overlay, visual search, native OS OCR (macOS Vision / Windows WinRT / Tesseract fallback), interactive AcroForms, redaction, headers/footers, Bates numbering, batch processing, and pure-Rust PKCS#7 digital signatures.
  - Converts Markdown and office documents to PDF, and integrates with OS file associations and single-instance launching.

---

## Architecture

| Layer | Technology |
| --- | --- |
| **Desktop Shell** | Tauri v2 (native windowing, menus, file dialogs, OS clipboard, single-instance) |
| **PDF Rendering** | Rust + `pdfium-render` (multi-process worker pool, tiled rasterisation, display optimizer) + `pdfjs-dist` fallback |
| **PDF Manipulation** | Pure Rust (`lopdf`, `fontdb`, `ttf-parser`, `subsetter`, `fax`, `rsa`, `flate2`) |
| **Frontend UI** | React 18, TypeScript, Zustand, Vite, Canvas + SVG hybrid overlay |
| **Local Storage** | Bundled SQLite (`rusqlite`) for recent files, toolsets, and offline state |

---

## Getting Started

### Prerequisites

- **Node.js 20+** and **npm**
- **Rust 1.77.2+** (via [rustup](https://rustup.rs))
- **Linux only** (Debian/Ubuntu/Pop!\_OS):
  ```bash
  sudo apt-get install -y \
    libwebkit2gtk-4.1-dev libayatana-appindicator3-dev \
    librsvg2-dev libgtk-3-dev libssl-dev patchelf build-essential
  ```
  For Arch-based distros, see [`installers-linux/README.md`](installers-linux/README.md).

### Setup & Run

```bash
# 1. Install frontend dependencies (use `npm ci` so native binaries match your OS)
npm ci

# 2. Download the PDFium shared library for your platform (required once per machine)
scripts/fetch-pdfium.sh

# 3. Launch in development mode (Vite dev server + native Tauri window)
npx tauri dev
```

### Production Build

```bash
# Build native release bundles for the current platform
# (macOS: .dmg/.app, Linux: .deb/.AppImage/.rpm, Windows: .msi/.exe)
npx tauri build
```

Cross-platform release builds for macOS (universal), Linux (`x86_64`), and Windows (`x86_64`) are automated via [`.github/workflows/build.yml`](.github/workflows/build.yml).

---

## Testing & Verification

```bash
# Frontend TypeScript typecheck
npx tsc --noEmit

# Production frontend bundle check
npx vite build

# Rust PDF engine, annotation, colour, rendering & compatibility unit tests
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## Project Structure

```text
.
├── src/                    # React + TypeScript frontend
│   ├── components/         # Viewport, PageView, MarkupSvg, Toolbars, Panels, Dialogs
│   ├── core/               # Geometry, snapping, measurements, hatching, tiling, spatial index
│   ├── store/              # Zustand stores (documents, undo/redo, tool chests, studio, UI)
│   └── types.ts            # Shared markup & document model
├── src-tauri/              # Rust backend & PDF engine
│   ├── src/                # PDF writer/parser, annotations, PDFium renderer, colour, OCR, security
│   ├── examples/           # Diagnostic CLI utilities (textdump, snapdump, colordump, etc.)
│   └── tauri.conf.json     # Tauri v2 bundle & app configuration
├── scripts/                # PDFium fetcher, notice generator, and test harnesses
├── installers-linux/       # Arch PKGBUILD, desktop entry, and install script
├── installers-popos/       # Debian/Ubuntu install wrapper
├── SPECIFICATION.md        # Full technical specification
├── AGENTS.md               # Architecture conventions & developer/agent guide
└── THIRD_PARTY_NOTICES.txt # Open-source licenses (including PDFium components)
```

---

## Documentation

- [`SPECIFICATION.md`](SPECIFICATION.md) — Full technical specification and feature matrix.
- [`AGENTS.md`](AGENTS.md) — Deep architectural notes, coordinate spaces, PDF invariants, and diagnostic CLI commands.
- [`THIRD_PARTY_NOTICES.txt`](THIRD_PARTY_NOTICES.txt) — Third-party library attributions and licenses.
