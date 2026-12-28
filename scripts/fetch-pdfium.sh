#!/usr/bin/env bash
#
# Fetch the PDFium shared library the viewport renders with (src-tauri/src/render.rs).
#
#   scripts/fetch-pdfium.sh            the platform this runs on
#   scripts/fetch-pdfium.sh mac-arm64  a named one: linux-x64, linux-arm64,
#                                      win-x64, win-arm64, mac-arm64, mac-x64, mac-univ
#
# Prebuilt binaries from https://github.com/bblanchon/pdfium-binaries, pinned to
# one Chromium build so every platform renders with the same engine. Unpacked to
# src-tauri/pdfium/<platform>/, and the library itself staged to
# src-tauri/pdfium/bundle/ — the one path tauri.conf.json bundles from, so the
# bundle rule does not need a copy per platform. Re-running is a no-op when the
# pinned build is already there.
#
# Bumping PDFIUM_TAG: also check pdfium-render's `pdfium_*` feature in
# Cargo.toml still covers it, and regenerate the notices
# (scripts/gen-notices.sh) since the bundled third-party list can change.
set -euo pipefail

readonly PDFIUM_TAG="chromium/8086"
readonly ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
readonly DEST_ROOT="$ROOT/src-tauri/pdfium"

plat="${1:-}"
if [[ -z "$plat" ]]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64)               plat=linux-x64 ;;
    Linux-aarch64)              plat=linux-arm64 ;;
    Darwin-arm64)               plat=mac-arm64 ;;
    Darwin-x86_64)              plat=mac-x64 ;;
    MINGW*-x86_64|MSYS*-x86_64|CYGWIN*-x86_64) plat=win-x64 ;;
    MINGW*-aarch64|MSYS*-aarch64) plat=win-arm64 ;;
    *) echo "fetch-pdfium: unknown platform $(uname -s)-$(uname -m); name one" >&2; exit 1 ;;
  esac
fi

case "$plat" in
  win-*) lib="bin/pdfium.dll" ;;
  mac-*) lib="lib/libpdfium.dylib" ;;
  *)     lib="lib/libpdfium.so" ;;
esac

dir="$DEST_ROOT/$plat"
stamp="$dir/.tag"
if [[ ! -f "$stamp" || "$(cat "$stamp")" != "$PDFIUM_TAG" || ! -f "$dir/$lib" ]]; then
  echo "fetch-pdfium: downloading $PDFIUM_TAG for $plat"
  rm -rf "$dir"
  mkdir -p "$dir"
  url="https://github.com/bblanchon/pdfium-binaries/releases/download/${PDFIUM_TAG//\//%2F}/pdfium-$plat.tgz"
  curl -fsSL --retry 3 "$url" | tar xz -C "$dir"
  echo "$PDFIUM_TAG" > "$stamp"
fi

mkdir -p "$DEST_ROOT/bundle"
rm -f "$DEST_ROOT/bundle/"*pdfium*
cp "$dir/$lib" "$DEST_ROOT/bundle/"
echo "fetch-pdfium: $plat ready -> src-tauri/pdfium/bundle/$(basename "$lib")"
