# Linux installer (Pop!_OS / Ubuntu)

A prebuilt `.deb` plus a small wrapper script. Built on Pop!_OS 22.04 (x86_64).

```bash
cd installers-popos
./install.sh              # install, or reinstall over an older build
./install.sh --uninstall  # remove
```

Or directly: `sudo apt install --reinstall ./foenixPDF_0.2.1_amd64.deb`.

`--reinstall` matters: the version comes from `package.json`, and a rebuild
that did not bump it would otherwise be considered "already installed".

## Installed files

| path | |
| --- | --- |
| `/usr/bin/foenixpdf` | the binary; takes PDF paths as arguments |
| `/usr/share/applications/foenixPDF.desktop` | menu entry + `application/pdf` association |
| `/usr/share/icons/hicolor/*/apps/foenixpdf.png` | icons |
| `/usr/lib/foenixPDF/pdfium/libpdfium.so` | PDFium, the page renderer (see `src-tauri/src/render.rs`) |
| `/usr/lib/foenixPDF/THIRD_PARTY_NOTICES.txt` | licences for PDFium and the components it includes |

Package name is `foenix-pdf`. Runtime deps: `libwebkit2gtk-4.1-0`, `libgtk-3-0`.

## Rebuilding the .deb

On a Pop!_OS/Ubuntu machine with `libwebkit2gtk-4.1-dev libgtk-3-dev
librsvg2-dev libssl-dev patchelf build-essential`, Rust and Node:

```bash
npm ci                          # from the project root; node_modules is per-machine
scripts/fetch-pdfium.sh         # the PDFium library the deb ships
npx tauri build --bundles deb
cp src-tauri/target/release/bundle/deb/foenixPDF_*_amd64.deb installers-popos/
```

The desktop entry comes from `installers-linux/foenixpdf.desktop` (via
`bundle.linux.deb.desktopTemplate`), so it carries `Exec=foenixpdf %F` and
opening a PDF from the file manager passes the file through.
