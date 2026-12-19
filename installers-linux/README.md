# Linux installer (Omarchy / Arch)

Omarchy 4.x is `ID=omarchy`, `ID_LIKE=arch`, so the native install path is a
pacman package — not the `.deb`/`.AppImage`/`.rpm` that `npx tauri build` also
emits. This directory builds one from the checkout it sits in.

```bash
cd installers-linux
./install.sh
```

That checks the distro, installs any missing dependencies, runs `makepkg -sfiC`
against the `PKGBUILD` here, and installs the result. Then launch **foenixPDF**
from the app menu or run `foenixpdf`.

| command | effect |
| --- | --- |
| `./install.sh` | build and install |
| `./install.sh --deps-only` | install dependencies, stop before building |
| `./install.sh --uninstall` | `pacman -Rns foenixpdf` |
| `./install.sh --force` | proceed on a non-Arch distro |

Run it as your normal user — `makepkg` refuses to run as root, and `sudo` is
invoked only for the two `pacman` calls that need it.

## What gets installed

| path | |
| --- | --- |
| `/usr/bin/foenixpdf` | the binary; takes PDF paths as arguments |
| `/usr/share/applications/foenixpdf.desktop` | menu entry + `application/pdf` association |
| `/usr/share/icons/hicolor/{32,64,128,256,512}/apps/foenixpdf.png` | icons |

The desktop entry registers foenixPDF as a PDF handler but does not seize the
default. To make it the default:

```bash
xdg-mime default foenixpdf.desktop application/pdf
```

## Dependencies

Runtime `webkit2gtk-4.1`, `gtk3`, `hicolor-icon-theme` — `webkit2gtk-4.1`, not
`-6.0`, is the one Tauri v2 links against.

Build Rust and Node. The script uses whatever is already on your `PATH`
(rustup, mise, nvm, fnm all count, and it sources `~/.cargo/env` before deciding)
and only falls back to pacman's `rust` / `nodejs` / `npm` when there is nothing
there — installing the repo copy alongside a per-user toolchain would put two on
the `PATH`.

## Notes

- **Budget for the first build.** `rusqlite` is built `bundled`, so a cold
  `src-tauri/target` compiles SQLite from C on top of the whole dependency graph
  under `lto` + `codegen-units = 1`. Measured at 2m29s for the Rust half on a
  32-core machine; the final LTO link does not parallelise, so expect noticeably
  longer on fewer cores. Subsequent builds reuse the target directory.
- **It builds in the checkout, not in `$srcdir`,** precisely so that
  `src-tauri/target` is reused across runs. The tree is dirtied exactly the way a
  plain `npx tauri build` dirties it — `dist/` and `src-tauri/target/`, both
  already gitignored.
- **`npm ci` runs and needs network** on the first build. That is the required
  step on any machine whose tree came from elsewhere: `package-lock.json` carries
  every platform's optional native binaries and each host has to resolve its own
  (see `AGENTS.md`). The project lives in Dropbox, so this matters here.
- **`makepkg` writes `pkg/`, `src/` and a `.pkg.tar.zst` into this directory.**
  They are gitignored; to keep Dropbox off them too:
  `attr -s com.dropbox.ignored -V 1 installers-linux/pkg`
- **`pkgver` is read out of `package.json`** by the PKGBUILD, the same file
  `tauri.conf.json` takes its version from. There is no third copy to keep in step.
- **Window class.** The `.desktop` file declares `StartupWMClass=foenixpdf`,
  since tao derives the Wayland `app_id` from the binary name rather than from
  `productName`. This could not be confirmed against a running Linux build — if
  Hyprland shows the window ungrouped or without its icon, check
  `hyprctl clients -j` and match `StartupWMClass` to the `class` it reports.

## Other distros

`./install.sh` is Arch-only by design. Elsewhere, `npx tauri build` from the
project root writes a `.deb`, `.rpm` and `.AppImage` to
`src-tauri/target/release/bundle/`.
