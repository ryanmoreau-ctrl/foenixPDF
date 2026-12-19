#!/usr/bin/env bash
#
# Regenerate THIRD_PARTY_NOTICES.txt — the licence texts for the third-party
# software shipped inside foenixPDF's installers.
#
# PDFium is distributed as a separate library beside the app, and its BSD
# licence, plus every licence of the code compiled into it, requires the
# copyright notice and licence text to go along with any binary redistribution.
# The file is bundled as a resource next to the app (tauri.conf.json), installed
# under /usr/share/licenses by the Arch package, and shown in Help -> About.
#
# Run after scripts/fetch-pdfium.sh, and again whenever PDFIUM_TAG or the
# pdfium-render version changes.
set -euo pipefail

readonly ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
readonly PDFIUM="$(ls -d "$ROOT"/src-tauri/pdfium/*/ | grep -v /bundle/ | head -1)"
[[ -d "$PDFIUM/licenses" ]] || { echo "run scripts/fetch-pdfium.sh first" >&2; exit 1; }
readonly CRATE="$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/pdfium-render-"$(sed -n 's/^pdfium-render = {[^}]*version = "\([^"]*\)".*/\1/p' "$ROOT/src-tauri/Cargo.toml")" | head -1)"
[[ -d "$CRATE" ]] || { echo "pdfium-render source not found; run cargo fetch first" >&2; exit 1; }

out="$ROOT/THIRD_PARTY_NOTICES.txt"
rule() { printf '\n%s\n' "================================================================================"; }
# A few upstream licence files are Latin-1; everything here is shown as UTF-8.
utf8() { if iconv -f utf-8 -t utf-8 "$1" >/dev/null 2>&1; then cat "$1"; else iconv -f latin1 -t utf-8 "$1"; fi; }
section() { rule; printf '%s\n' "$1"; rule; printf '\n'; utf8 "$2" | tr -d '\r'; printf '\n'; }

{
  cat <<'HDR'
foenixPDF — Third-Party Software Notices
=========================================

foenixPDF renders PDF pages with PDFium, the PDF engine of the Chromium
project, distributed as a separate shared library (libpdfium.so / pdfium.dll /
libpdfium.dylib) alongside the application. PDFium and the components compiled
into it are used under the licences reproduced below.
HDR
  printf '\nPDFium build: %s (prebuilt by https://github.com/bblanchon/pdfium-binaries)\n' "$(cat "$PDFIUM/.tag" 2>/dev/null || echo unknown)"

  section "PDFium — https://pdfium.googlesource.com/pdfium/" "$PDFIUM/licenses/pdfium.txt"
  section "pdfium-binaries build scripts — https://github.com/bblanchon/pdfium-binaries" "$PDFIUM/LICENSE"

  for f in "$PDFIUM"/licenses/*; do
    name="$(basename "$f")"
    [[ "$name" == pdfium.txt ]] && continue
    title="${name%.*}"
    case "$title" in
      abseil) title="Abseil — compiled into PDFium" ;;
      agg23) title="Anti-Grain Geometry 2.3 — compiled into PDFium" ;;
      dragonbox-*) title="Dragonbox ($title) — compiled into PDFium" ;;
      fast_float) title="fast_float — compiled into PDFium" ;;
      freetype) title="FreeType — compiled into PDFium" ;;
      harfbuzz) title="HarfBuzz — compiled into PDFium" ;;
      icu) title="ICU — compiled into PDFium" ;;
      lcms) title="Little CMS — compiled into PDFium" ;;
      libjpeg_turbo) title="libjpeg-turbo ($name) — compiled into PDFium" ;;
      libopenjpeg) title="OpenJPEG — compiled into PDFium" ;;
      libpng) title="libpng — compiled into PDFium" ;;
      llvm-libc) title="LLVM libc — compiled into PDFium" ;;
      simdutf) title="simdutf — compiled into PDFium" ;;
      zlib) title="zlib — compiled into PDFium" ;;
      *) title="$title — compiled into PDFium" ;;
    esac
    section "$title" "$f"
  done

  section "pdfium-render (Rust bindings, compiled into foenixPDF) — https://github.com/ajrcarey/pdfium-render" "$CRATE/LICENSE.md"
  rule
  cat <<'MIT'
MIT License (as offered by pdfium-render)

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
MIT
} > "$out"
echo "wrote $out ($(wc -l < "$out") lines)"
