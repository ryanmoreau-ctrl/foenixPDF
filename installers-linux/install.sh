#!/usr/bin/env bash
#
# foenixPDF installer for Omarchy (and other Arch-based systems).
#
# Builds the checkout this script sits inside into a pacman package via the
# PKGBUILD next door, then installs it. Because it is a real package, removal is
# `./install.sh --uninstall` (or `sudo pacman -Rns foenixpdf`) and nothing is
# left scattered across /usr/local.
#
#   ./install.sh              build and install
#   ./install.sh --uninstall  remove the installed package
#   ./install.sh --deps-only  install the build/runtime dependencies and stop
#   ./install.sh --force      keep going on a non-Arch distro
#
set -euo pipefail

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly PKGNAME=foenixpdf

# Runtime libraries plus the toolchain makepkg itself needs. Rust and Node are
# handled separately below — they are commonly managed per-user by rustup/mise/nvm
# and installing the repo copy on top would put two toolchains on the PATH.
readonly PACMAN_DEPS=(base-devel webkit2gtk-4.1 gtk3 librsvg)

FORCE=0
MODE=install

for arg in "$@"; do
  case "$arg" in
    --uninstall) MODE=uninstall ;;
    --deps-only) MODE=deps ;;
    --force)     FORCE=1 ;;
    -h|--help)   sed -n '3,14p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit 0 ;;
    *) printf 'unknown option: %s (try --help)\n' "$arg" >&2; exit 2 ;;
  esac
done

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m==> warning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m==> error:\033[0m %s\n' "$*" >&2; exit 1; }

# makepkg refuses to run as root, and it needs to be the invoking user anyway so
# the cargo/npm caches it warms belong to that user rather than to root.
[[ $EUID -eq 0 ]] && die "run as your normal user, not root — sudo is called only where it is needed"

if [[ $MODE == uninstall ]]; then
  pacman -Qq "$PKGNAME" >/dev/null 2>&1 || die "$PKGNAME is not installed"
  say "removing $PKGNAME"
  sudo pacman -Rns "$PKGNAME"
  say "removed."
  exit 0
fi

# --- distro check -----------------------------------------------------------
# Omarchy reports ID=omarchy ID_LIKE=arch; plain Arch, EndeavourOS and CachyOS
# all satisfy one of the two.
distro_ok=0
if [[ -r /etc/os-release ]]; then
  # shellcheck source=/dev/null
  . /etc/os-release
  [[ ${ID:-} == arch || ${ID:-} == omarchy || ${ID_LIKE:-} == *arch* ]] && distro_ok=1
fi
if (( ! distro_ok )); then
  (( FORCE )) || die "this installer targets Arch-based systems (Omarchy included); pass --force to try anyway.
On Debian/Ubuntu use the .deb from 'npx tauri build' instead."
  warn "non-Arch system, continuing because --force was given"
else
  say "detected ${PRETTY_NAME:-Arch-based system}"
fi

command -v pacman >/dev/null || die "pacman not found"

# --- dependencies -----------------------------------------------------------
missing=()
for pkg in "${PACMAN_DEPS[@]}"; do
  # -T reports what is *not* satisfied, and understands group members (base-devel).
  pacman -T "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
done

# rustup/mise/nvm installs live outside the default PATH — source the rustup env
# before deciding, or a perfectly good toolchain looks absent.
# shellcheck source=/dev/null
[[ -f "$HOME/.cargo/env" ]] && source "$HOME/.cargo/env"
if ! command -v cargo >/dev/null; then
  missing+=(rust)
  say "no cargo on PATH — will install the 'rust' package"
else
  say "using cargo at $(command -v cargo)"
fi
if ! command -v npm >/dev/null; then
  missing+=(nodejs npm)
  say "no npm on PATH — will install 'nodejs' and 'npm'"
else
  say "using npm at $(command -v npm)"
fi

if (( ${#missing[@]} )); then
  say "installing: ${missing[*]}"
  sudo pacman -S --needed "${missing[@]}"
else
  say "all dependencies already present"
fi

if [[ $MODE == deps ]]; then
  say "dependencies done (--deps-only)."
  exit 0
fi

# --- build and install ------------------------------------------------------
# -s fetch any makedepends, -f overwrite a package left by an earlier run,
# -i install the result, -C clean $srcdir first.
#
# The Rust half is the slow part: `rusqlite` is built `bundled`, so a cold
# src-tauri/target compiles SQLite from C as well as the whole dependency graph
# under lto + codegen-units=1. Measured at 2m29s on 32 cores; the final LTO link
# is single-threaded, so it is longer on fewer. The PKGBUILD builds in-tree and
# reuses the target directory, so later runs are quicker again.
say "building $PKGNAME — the first run takes a few minutes (cold Rust build)"
cd "$SCRIPT_DIR"
makepkg -sfiC

say "installed. Launch it from the app menu, or run: foenixpdf"
cat <<'EOT'

    foenixPDF registers itself as a PDF handler but does not take the
    default. To make it the default PDF application:

        xdg-mime default foenixpdf.desktop application/pdf

    To uninstall:

        ./install.sh --uninstall
EOT
