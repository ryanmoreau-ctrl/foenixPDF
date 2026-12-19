#!/usr/bin/env bash
#
# foenixPDF installer for Pop!_OS (and other Ubuntu/Debian-based systems).
#
# Installs the prebuilt .deb that sits next to this script through apt, so its
# runtime dependencies (libwebkit2gtk-4.1-0, libgtk-3-0) are pulled in and
# removal is a normal package removal.
#
#   ./install.sh              install (or reinstall over an older build)
#   ./install.sh --uninstall  remove the installed package
#
set -euo pipefail

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly PKGNAME=foenix-pdf

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m==> error:\033[0m %s\n' "$*" >&2; exit 1; }

case "${1:-}" in
  "") ;;
  --uninstall)
    dpkg -s "$PKGNAME" >/dev/null 2>&1 || die "$PKGNAME is not installed"
    say "removing $PKGNAME"
    sudo apt-get remove -y "$PKGNAME"
    say "removed."
    exit 0 ;;
  -h|--help) sed -n '3,10p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit 0 ;;
  *) die "unknown option: $1 (try --help)" ;;
esac

command -v apt-get >/dev/null || die "apt-get not found — this installer is for Pop!_OS / Ubuntu / Debian"

shopt -s nullglob
debs=("$SCRIPT_DIR"/foenixPDF_*_amd64.deb)
(( ${#debs[@]} )) || die "no foenixPDF_*_amd64.deb found in $SCRIPT_DIR"
# Newest version wins if more than one is lying around.
deb="$(printf '%s\n' "${debs[@]}" | sort -V | tail -1)"

say "installing $(basename "$deb")"
# --reinstall: rebuilds keep the version from package.json, so without it apt
# would treat a newer build of the same version as already installed. The ./
# path form makes apt resolve dependencies from the repos.
sudo apt-get install -y --reinstall "$deb"

# Refresh menu and icon caches so the new build shows up without logging out.
command -v update-desktop-database >/dev/null && sudo update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache  >/dev/null && sudo gtk-update-icon-cache -q -t /usr/share/icons/hicolor || true

say "installed. Launch foenixPDF from the app menu, or run: foenixpdf"
cat <<'EOT'

    To make foenixPDF the default PDF application:

        xdg-mime default foenixPDF.desktop application/pdf

    To uninstall:

        ./install.sh --uninstall
EOT
