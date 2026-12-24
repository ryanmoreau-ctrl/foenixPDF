import React, { useEffect, useLayoutEffect, useState } from "react";
import { MenuBar } from "./components/MenuBar";
import { Toolbar } from "./components/Toolbar";
import { TabBar } from "./components/TabBar";
import { Sidebar } from "./components/Sidebar";
import { SplitWorkspace } from "./components/SplitWorkspace";
import { MarkupsDrawer } from "./components/MarkupsDrawer";
import { StatusBar } from "./components/StatusBar";
import { ContextMenu, useContextMenu } from "./components/ContextMenu";
import { initWindowLinks } from "./core/windows";
import { setTileSharpening } from "./core/tileCache";
import { onGpuFallback, resolveRenderBackend } from "./core/glCompositor";
import { Dialogs } from "./components/Dialogs";
import { AskHost } from "./components/AskHost";
import { useAppStore, type ToolId } from "./store/appStore";
import { useDocStore } from "./store/docStore";
import { useToolChest } from "./store/toolchestStore";
import { useSetsStore } from "./store/setsStore";
import { allStampTemplates, importStampFile, resolveLastStamp, stampHasDynamicTokens } from "./core/stamps";
import { openStampInEditor } from "./core/stampEditor";
import { StampEditorBar } from "./components/StampEditorBar";
import { openFilesInteractive, openPath, saveActiveDocument, printActiveDocument, openBytes, fitSelectionToText, flipSelection, changeSelectionCase, closeDocumentInteractive } from "./core/actions";
import { isTauri, isOpenable, setConvertMenu } from "./core/commands";
import {
  fileBaseName,
  notifyThumbDragLeave,
  notifyThumbDragOver,
  notifyThumbDropFiles,
  notifyThumbDropPaths,
  tauriDropToClient,
} from "./core/thumbDrop";
import { runOcrOn } from "./core/ocr";
import { navigate, navigateDelta } from "./components/Viewport";
import { translateMarkup } from "./core/geometry";
import { getCursorPos } from "./core/cursor";
import { appearanceOf } from "./core/appearance";
import { TOOL_LABELS } from "./core/toolbars";
import { askText, currentAsk } from "./core/ask";
import { ALT_KEY, selectedWholeGroup, tabCycleGroup } from "./core/groups";
import type { Markup } from "./types";
import { CONTENT_REGION_TOOLS, lastCopyKind, placeSnapshotInPlace, snapshotClip } from "./core/contentTools";
import { armInternalPaste, handleCopyEvent, handlePasteEvent, pasteFromOs } from "./core/clipboard";
import { copyTextToClipboard, selectedPageText } from "./core/textLayer";
import { calibrationForPage, viewportsOn } from "./core/measure";
import { SCALE_DEPENDENT_TOOLS } from "./core/scales";
import { normalizeDarkBg } from "./core/workspaceDark";
import { openSetScaleDialog } from "./components/SetScaleDialog";

const TOOL_KEYS: Record<string, ToolId> = {
  v: "select",
  f: "pen", // freehand
  l: "line",
  r: "rectangle",
  p: "polyline",
  t: "textbox",
  q: "callout",
  n: "note",
  h: "highlight",
  u: "underline",
  s: "stamp",
  a: "measure-area",
  e: "eraser",
  c: "cloud",
  g: "snapshot",
  m: "measure-length",
};

/**
 * The second tool on a key, reached with Shift — pairs that share a key the way
 * a pen and a highlighter share a hand: the wide translucent pen, the text half
 * of Select, and the two destructive content tools under the markup tools they
 * are the heavy version of.
 *
 * A key here need not appear in {@link TOOL_KEYS}: Cut Content is on Shift+X
 * alone, because there is nothing X should do on its own.
 */
const SHIFT_TOOL_KEYS: Record<string, ToolId> = {
  v: "text-select",
  f: "highlighter",
  e: "erase-content",
  x: "cut-content",
};

/**
 * True when the user has selected text somewhere in the UI — a row of the
 * markups list, a label. Ctrl+C then means "copy that text", not "copy the
 * selected markups", and the browser must be left to serve it: stamping the OS
 * clipboard on top of it would replace what they asked for.
 */
function hasTextSelection(): boolean {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && sel.toString().trim() !== "";
}

function isEditable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

function StampPalette() {
  const customStamps = useAppStore((s) => s.customStamps);
  const lastStampId = useAppStore((s) => s.lastStampId);
  const pending = useAppStore((s) => s.pendingStamp);
  const pendingTpl = useAppStore((s) => s.pendingStampTemplate);
  const armStampTemplate = useAppStore((s) => s.armStampTemplate);
  const addCustomStamp = useAppStore((s) => s.addCustomStamp);
  const openDialog = useAppStore((s) => s.openDialog);
  const setStatus = useAppStore((s) => s.setStatus);

  const all = allStampTemplates(customStamps);
  const active = resolveLastStamp(customStamps, lastStampId, pendingTpl, pending);

  const quickImport = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = "application/pdf,.pdf,image/png,image/jpeg,image/webp";
    input.onchange = async () => {
      const files = Array.from(input.files ?? []);
      let last = null;
      let count = 0;
      for (const f of files) {
        const tpl = await importStampFile(f);
        if (tpl) {
          addCustomStamp(tpl);
          last = tpl;
          count++;
        }
      }
      if (count > 0 && last) {
        armStampTemplate(last);
        setStatus(`Imported ${count} stamp${count === 1 ? "" : "s"} — ready to place (S = last stamp)`);
      }
    };
    input.click();
  };

  return (
    <div className="stamp-palette">
      <button
        className="stamp-chip stamp-chip-action"
        title="Create a new custom or dynamic stamp in the visual Stamp Editor"
        onClick={() => openDialog("createStamp")}
      >
        + Create Stamp…
      </button>
      <button
        className="stamp-chip stamp-chip-action"
        title={`Edit “${active.name}” in the visual Stamp Editor`}
        onClick={() => void openStampInEditor(active)}
      >
        ✎ Edit “{active.name}”
      </button>
      <button
        className="stamp-chip stamp-chip-action"
        title="Browse, edit, duplicate, export, or manage all stamps"
        onClick={() => openDialog("stampPicker")}
      >
        Edit Stamps…
      </button>
      <button
        className="stamp-chip stamp-chip-action"
        title="Import .pdf, .png, .jpg, or .webp stamp files"
        onClick={quickImport}
      >
        Import…
      </button>
      <span className="stamp-palette-sep" />
      {all.map((t) => {
        const isActive = active.id === t.id;
        const isDyn = stampHasDynamicTokens(t);
        return (
          <button
            key={t.id}
            className={`stamp-chip ${isActive ? "active" : ""}`}
            style={{
              borderColor: t.color,
              color: isActive ? "#fff" : t.color,
              background: isActive ? t.color : "transparent",
            }}
            title={t.text ? `${t.name}\n${t.text}` : t.name}
            onClick={() => armStampTemplate(t)}
          >
            {isDyn ? "⚡ " : ""}
            {t.name}
          </button>
        );
      })}
    </div>
  );
}

export default function App() {
  // Selective subscriptions: never subscribe to the whole store at the root, or
  // every zoom frame (inside `flushSync`) and every pointer move (`cursorPoint`)
  // re-renders the entire application tree.
  const tool = useAppStore((s) => s.tool);
  const sketchMode = useAppStore((s) => s.sketchMode);
  const sharpen = useAppStore((s) => s.preferences.sharpen);
  const renderBackend = useAppStore((s) => s.preferences.renderBackend);
  const [gpuFallbackTick, setGpuFallbackTick] = useState(0);
  const theme = useAppStore((s) => s.preferences.theme);
  const accent = useAppStore((s) => s.preferences.accent);
  const workspaceDarkMode = useAppStore((s) => s.preferences.workspaceDarkMode);
  const workspaceDarkBg = useAppStore((s) => s.preferences.workspaceDarkBg);
  const autoSaveMinutes = useAppStore((s) => s.preferences.autoSaveMinutes);
  const activeDocId = useDocStore((s) => (s.docs.some((d) => d.id === s.activeId) ? s.activeId : null));
  const [dragOver, setDragOver] = useState(false);

  // AEC PDF behavior: the first time a scale-dependent measurement tool
  // is armed on an uncalibrated page (with no viewports), prompt Set Scale so
  // the user can pick a preset, enter a custom ratio, or calibrate before measuring.
  // Deliberately triggered on tool activation (not bare page navigation) so
  // browsing or multi-selecting thumbnails while a measure tool is armed is
  // never interrupted; clicking an unscaled page to measure prompts from PageView.
  useEffect(() => {
    const doc = useDocStore.getState().active();
    if (!doc || sketchMode || !SCALE_DEPENDENT_TOOLS.has(tool)) return;
    const ap = useAppStore.getState();
    if (ap.dialog !== "none") return;
    const page = ap.panes[ap.activePane]?.currentPage ?? doc.currentPage;
    const key = `${doc.id}:${page}`;
    if (ap.scalePrompted[key]) return;
    if (calibrationForPage(doc.calibrations, page) || viewportsOn(doc.calibrations, page).length > 0) return;
    ap.markScalePrompted(key);
    openSetScaleDialog({ page, returnTool: tool });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, activeDocId]);

  // settings + toolchest on boot
  useEffect(() => {
    void useAppStore.getState().loadSettings().then(() => {
      // Keep the file manager's "Convert to PDF" pointing at this copy of the
      // app. Only the main window, and only once settings say whether it is on.
      if (!isTauri) return;
      void (async () => {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        if (getCurrentWindow().label !== "main") return;
        const on = useAppStore.getState().preferences.convertMenu;
        await setConvertMenu(on, true).catch((err) => console.warn("convert menu:", err));
      })();
    });
    void useToolChest.getState().load();
    void useSetsStore.getState().load();
    // A torn-off window's document arrives through here — see core/windows.ts
    void initWindowLinks().catch((err) => useAppStore.getState().setStatus(`Could not open the moved document — ${err}`));
    // Files the OS wants opened — "Open With", a double-click in Finder, or a
    // path on the command line. A file that *launched* the app is waiting in the
    // engine's queue; one opened while it is already running arrives as an
    // event, because macOS reuses the running instance. The listener goes on
    // first so a file landing between the two is not dropped, and the engine
    // hands each path to exactly one of them.
    let unlistenOpen: (() => void) | undefined;
    if (isTauri) {
      void (async () => {
        const { invoke } = await import("@tauri-apps/api/core");
        const { listen } = await import("@tauri-apps/api/event");
        // A file the OS handed us that then fails to open must say so: silence
        // here is indistinguishable from the app ignoring the file, which is
        // what "Open With" looked like when it was passing nothing at all.
        const open = (paths: string[]) => {
          for (const p of paths) {
            if (!isOpenable(p)) continue;
            void openPath(p).catch((err) => {
              useAppStore.getState().setStatus(`Could not open ${p.split("/").pop()} — ${err}`);
            });
          }
        };
        // Every window hears this; it names the one that is to open them.
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const me = getCurrentWindow().label;
        unlistenOpen = await listen<{ window: string; files: string[] }>("open-files", (e) => {
          if (e.payload.window === me) open(e.payload.files);
        });
        open(await invoke<string[]>("get_cli_args"));
      })();
    }
    return () => unlistenOpen?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Format Painter (Match Properties) loads itself from the selected markup, so
  // "select a markup, then pick the brush" works as well as "pick the brush,
  // then click a markup" — the order people reach for it in is not the same one
  // twice.
  useEffect(() => {
    if (tool !== "match-props") return;
    const ap = useAppStore.getState();
    // Already loaded (from an armed drawing/Tool Chest tool via `setTool`, or
    // from a markup's right-click menu).
    if (ap.matchSource) return;
    const ds = useDocStore.getState();
    const d = ds.docs.find((x) => x.id === ds.activeId);
    const src = ds.selection.length === 1 ? d?.markups.find((m) => m.id === ds.selection[0]) : undefined;
    if (src) {
      ap.setMatchSource(appearanceOf(src));
      ap.setStatus(`Format Painter: picked up this ${TOOL_LABELS[src.type] ?? src.type} — click markups to apply it, Alt+click to pick up another, Esc to stop`);
    } else {
      ap.setStatus("Format Painter: click a markup to pick up its formatting, then click others to apply it");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool]);

  // Sync CPU tile sharpening with the active rendering backend:
  // - In GPU (WebGL2) mode, sharpening runs in a <0.2 ms fragment shader over
  //   the composited framebuffer, so Rust PDFium renders unsharpened tiles with
  //   zero 2px border and zero CPU sharpening pass.
  // - In CPU (Canvas2D) mode, Rust PDFium sharpens tiles directly.
  useEffect(() => onGpuFallback(() => setGpuFallbackTick((t) => t + 1)), []);
  useLayoutEffect(() => {
    const gpuActive = resolveRenderBackend(renderBackend) === "gpu";
    setTileSharpening(!gpuActive && sharpen);
  }, [sharpen, renderBackend, gpuFallbackTick]);

  // theme + independent workspace dark mode
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.workspaceDark = workspaceDarkMode ? "1" : "0";
    document.documentElement.style.setProperty("--accent", accent);
    document.documentElement.style.setProperty("--workspace-dark-bg", normalizeDarkBg(workspaceDarkBg));
  }, [theme, accent, workspaceDarkMode, workspaceDarkBg]);

  // The web view's own right-click menu (Refresh, Save as, Print…) is never
  // wanted here, and Refresh would throw away every open document. It has to be
  // stopped for the whole window, not only where the app has a menu of its own:
  // WebView2 fires `contextmenu` after the release, by which time a menu opened
  // on pointer-up (`PageView`) is under the cursor and takes the event — so the
  // native menu came up over the top of ours. Capture phase, because a handler
  // further in may stop propagation; React's own handlers still run. Text fields
  // keep theirs for cut, copy and paste.
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      if (!isEditable(e.target)) e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => window.removeEventListener("contextmenu", onContextMenu, true);
  }, []);

  // Tauri file drag-drop
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | undefined;
    let draggingNames: string[] = [];
    (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      unlisten = await getCurrentWindow().onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === "enter") {
          const openable = p.paths.filter(isOpenable);
          draggingNames = openable.map(fileBaseName);
          if (openable.length > 0) {
            const pt = tauriDropToClient(p.position);
            notifyThumbDragOver(pt.x, pt.y, draggingNames);
          } else {
            notifyThumbDragLeave();
          }
        } else if (p.type === "over") {
          if (draggingNames.length > 0) {
            const pt = tauriDropToClient(p.position);
            notifyThumbDragOver(pt.x, pt.y, draggingNames);
          }
        } else if (p.type === "leave") {
          draggingNames = [];
          notifyThumbDragLeave();
        } else if (p.type === "drop") {
          draggingNames = [];
          const openable = p.paths.filter(isOpenable);
          if (openable.length === 0) {
            notifyThumbDragLeave();
            return;
          }
          const pt = tauriDropToClient(p.position);
          if (notifyThumbDropPaths(pt.x, pt.y, openable)) {
            return;
          }
          for (const path of openable) {
            void openPath(path);
          }
        }
      });
    })();
    return () => {
      notifyThumbDragLeave();
      unlisten?.();
    };
  }, []);

  // The OS clipboard in a browser tab, in both directions: anything copied in
  // another program reaches the page only through a real `paste` event (see
  // `core/clipboard.ts` for how that and Ctrl+V stay out of each other's way),
  // and the `copy`/`cut` events are how an internal copy marks the OS clipboard
  // as ours so the two can be told apart later.
  //
  // Not registered under Tauri. WebKitGTK never fires these outside an editable
  // element, so they would do nothing there — and Ctrl+V already reads the
  // clipboard through Rust, which a stray event could only duplicate.
  useEffect(() => {
    if (isTauri) return;
    const mine = (t: EventTarget | null): boolean =>
      !isEditable(t) && !(t as Element | null)?.closest?.(".thumbnails");
    const onPaste = (e: ClipboardEvent) => {
      if (!mine(e.target)) return; // a text field, or pages rather than markups
      handlePasteEvent(e);
    };
    const onCopy = (e: ClipboardEvent) => {
      if (!mine(e.target) || hasTextSelection()) return;
      handleCopyEvent(e);
    };
    window.addEventListener("paste", onPaste);
    window.addEventListener("copy", onCopy);
    window.addEventListener("cut", onCopy);
    return () => {
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("copy", onCopy);
      window.removeEventListener("cut", onCopy);
    };
  }, []);

  // Browser file drag-drop
  useEffect(() => {
    if (isTauri) return;
    const onDrop = async (e: DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const pdfs = Array.from(e.dataTransfer?.files ?? []).filter(
        (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"),
      );
      if (pdfs.length === 0) {
        notifyThumbDragLeave();
        return;
      }
      if (notifyThumbDropFiles(e.clientX, e.clientY, pdfs)) {
        return;
      }
      for (const f of pdfs) {
        await openBytes(f.name, await f.arrayBuffer());
      }
    };
    const onOver = (e: DragEvent) => {
      e.preventDefault();
      const count = e.dataTransfer?.items?.length || 1;
      const names = Array.from({ length: count }, (_, i) => (count === 1 ? "PDF file" : `file ${i + 1}`));
      const overThumb = notifyThumbDragOver(e.clientX, e.clientY, names);
      setDragOver(!overThumb);
    };
    const onLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) {
        setDragOver(false);
        notifyThumbDragLeave();
      }
    };
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    return () => {
      notifyThumbDragLeave();
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
    };
  }, []);

  // OCR single page (context menu event)
  useEffect(() => {
    const handler = async (e: Event) => {
      const page = (e as CustomEvent).detail?.page as number;
      const d = useDocStore.getState().active();
      if (!d || page == null) return;
      // asked for by name, so read even if it has text already
      await runOcrOn(d, [page], false);
    };
    window.addEventListener("foenix:ocr-page", handler);
    return () => window.removeEventListener("foenix:ocr-page", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-save
  useEffect(() => {
    if (!autoSaveMinutes) return;
    const t = setInterval(() => {
      const d = useDocStore.getState().active();
      if (d?.dirty && d.path) void saveActiveDocument(false);
    }, autoSaveMinutes * 60000);
    return () => clearInterval(t);
  }, [autoSaveMinutes]);

  // Prompt to save unsaved documents when closing the app
  useEffect(() => {
    if (!isTauri) {
      // browser dev: native beforeunload prompt
      const onBeforeUnload = (e: BeforeUnloadEvent) => {
        if (useDocStore.getState().docs.some((d) => d.dirty)) {
          e.preventDefault();
          e.returnValue = "";
        }
      };
      window.addEventListener("beforeunload", onBeforeUnload);
      return () => window.removeEventListener("beforeunload", onBeforeUnload);
    }
    let unlisten: (() => void) | undefined;
    (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      unlisten = await getCurrentWindow().onCloseRequested((event) => {
        const dirty = useDocStore.getState().docs.filter((d) => d.dirty);
        if (dirty.length === 0) return; // nothing to save — allow close
        event.preventDefault();
        useAppStore.getState().openDialog("confirmClose");
      });
    })();
    return () => unlisten?.();
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isEditable(e.target)) return;
      const mod = e.ctrlKey || e.metaKey;
      const ap = useAppStore.getState();
      // Never fire document/tool shortcuts behind an open modal dialog (global or local) or prompt.
      if (ap.dialog !== "none" || currentAsk() || document.querySelector(".modal-backdrop")) return;
      // Alt+T toggles the Thumbnails panel (AEC PDF shortcut), even when focus is inside it.
      if (e.altKey && !e.shiftKey && !mod && e.code === "KeyT") {
        e.preventDefault();
        const open = ap.leftPanel === "thumbnails" || ap.rightPanel === "thumbnails";
        ap.setSidebar(!open, "thumbnails");
        return;
      }
      // The thumbnails panel binds Ctrl+C/X/V/A, Del, F2, and arrows to whole pages;
      // let it win for page-level keys while still allowing global Undo/Redo/Save/File shortcuts.
      if ((e.target as Element | null)?.closest?.(".thumbnails")) {
        const k = e.key.toLowerCase();
        const allowGlobal =
          mod &&
          !e.altKey &&
          (k === "z" || k === "y" || k === "s" || k === "o" || k === "n" || k === "p" || k === "w" || k === "m" || (k === "f" && !e.shiftKey));
        if (!allowGlobal) return;
      }
      const d = useDocStore.getState().active();
      const ds = useDocStore.getState();
      /** View state of the focused split — what zoom shortcuts act on. */
      const view = () => ap.panes[ap.activePane] ?? { zoom: 1 };

      // Ctrl+Alt+L/T/R/B/E/M align selected markups to the primary markup;
      // Ctrl+Alt+H/V mirror the selection (Bluebeam Revu alignment shortcuts).
      // Read by `code` so macOS Option keystrokes ("¬", "®", "†", etc.) work
      // and never fall through into Ctrl+R/Ctrl+M/Ctrl+H below.
      if (mod && e.altKey && !e.shiftKey) {
        switch (e.code) {
          case "KeyL": e.preventDefault(); if (d && ds.selection.length >= 2) ds.alignSelection("left"); return;
          case "KeyT": e.preventDefault(); if (d && ds.selection.length >= 2) ds.alignSelection("top"); return;
          case "KeyR": e.preventDefault(); if (d && ds.selection.length >= 2) ds.alignSelection("right"); return;
          case "KeyB": e.preventDefault(); if (d && ds.selection.length >= 2) ds.alignSelection("bottom"); return;
          case "KeyE": e.preventDefault(); if (d && ds.selection.length >= 2) ds.alignSelection("center"); return;
          case "KeyM": e.preventDefault(); if (d && ds.selection.length >= 2) ds.alignSelection("middle"); return;
          case "KeyH": e.preventDefault(); if (d && ds.selection.length) flipSelection("h"); return;
          case "KeyV": e.preventDefault(); if (d && ds.selection.length) flipSelection("v"); return;
        }
        return;
      }

      // Alt+Shift+H / Alt+Shift+V mirror the selection. Read by `code`, not
      // `key`: on a Mac, Option+Shift+H types "Ó" and Option+Shift+V "◊".
      if (e.altKey && e.shiftKey && !mod && (e.code === "KeyH" || e.code === "KeyV")) {
        e.preventDefault();
        if (d && ds.selection.length) flipSelection(e.code === "KeyH" ? "h" : "v");
        return;
      }

      // Alt+F arms the Linked Flag tool (read by `code` so macOS Option+F "ƒ" works too).
      if (e.altKey && !e.shiftKey && !mod && e.code === "KeyF") {
        e.preventDefault();
        if (d) ap.setTool("flag");
        return;
      }

      // Shift+F3 steps the selected text boxes, callouts and notes through ALL
      // CAPS, lowercase and Sentence case, as it does in a word processor (a
      // box being typed into is handled by its editor, on just the selection)
      if (e.key === "F3" && e.shiftKey && !mod && !e.altKey) {
        e.preventDefault();
        if (d && ds.selection.length) changeSelectionCase("cycle");
        return;
      }

      if (mod && !e.altKey) {
        // Z-order shortcuts (Shift+Ctrl+[ Send to Back, Shift+Ctrl+] Bring to Front,
        // Ctrl+[ Send Backward, Ctrl+] Bring Forward). Checked by `code` as well as
        // `key` because Shift+[ emits "{" / Shift+] emits "}" and Ctrl+[ can emit a
        // control character on macOS.
        if (e.code === "BracketLeft" || e.key === "[" || e.key === "{") {
          e.preventDefault();
          if (d && ds.selection.length) ds.reorderSelection(e.shiftKey ? "back" : "backward");
          return;
        }
        if (e.code === "BracketRight" || e.key === "]" || e.key === "}") {
          e.preventDefault();
          if (d && ds.selection.length) ds.reorderSelection(e.shiftKey ? "front" : "forward");
          return;
        }
        // Ctrl+Shift+C / Cmd+Shift+C toggles Format Painter, not a copy — checked
        // by `code` as well as `key` because Ctrl+Shift+C can emit a control
        // character on macOS, and preempts the text-selection copy branch below.
        if (e.shiftKey && (e.code === "KeyC" || e.key.toLowerCase() === "c")) {
          e.preventDefault();
          ap.setTool(ap.tool === "match-props" ? "select" : "match-props");
          return;
        }
        switch (e.key.toLowerCase()) {
          case "n": e.preventDefault(); ap.openDialog("newPdf"); return;
          case "o": e.preventDefault(); void openFilesInteractive(); return;
          case "s": e.preventDefault(); void saveActiveDocument(e.shiftKey); return;
          case "p": e.preventDefault(); if (d) void printActiveDocument(); return;
          case "w": e.preventDefault(); if (d) void closeDocumentInteractive(d.id); return;
          case "z": e.preventDefault(); if (d) (e.shiftKey ? ds.redo(d.id) : ds.undo(d.id)); return;
          case "y": e.preventDefault(); if (d) ds.redo(d.id); return;
          // Ctrl+C/Ctrl+X deliberately do NOT preventDefault, for the same
          // reason Ctrl+V does not: that would suppress the `copy`/`cut` event,
          // which is how the copy is stamped onto the OS clipboard. The copy
          // itself happens here rather than in the event, so a webview that
          // never delivers one still copies — it just cannot be told apart from
          // a foreign clipboard afterwards.
          case "c":
            if (hasTextSelection()) {
              // Text wins — but under Tauri nothing else would carry it: the
              // `copy` event never reaches a page that is not editable, so page
              // text selected with the Select Text tool is copied by hand.
              if (isTauri) void copyTextToClipboard(selectedPageText());
              return;
            }
            ds.copySelection();
            return;
          case "x": if (!hasTextSelection()) ds.cutSelection(); return;
          case "v": {
            // Ctrl+Shift+V keeps the coordinates it was copied from. It is ours
            // alone — the OS clipboard has no "in place" — so it is handled here,
            // and it follows the same clipboard Ctrl+V would use.
            if (e.shiftKey) {
              e.preventDefault();
              if (lastCopyKind() === "snapshot" && snapshotClip()) {
                const d2 = ds.active();
                if (d2) placeSnapshotInPlace(d2.id, getCursorPos()?.page ?? (ap.panes[ap.activePane]?.currentPage ?? 0));
              } else {
                ds.pasteInPlace();
              }
              return;
            }
            // In the desktop app the clipboard is read from Rust, so this is an
            // ordinary shortcut. In a browser tab plain Ctrl+V deliberately does
            // NOT preventDefault: that suppresses the `paste` event, which is
            // the only way anything copied in another program reaches the page.
            // `onPaste` below decides between the OS clipboard and ours, and
            // `armInternalPaste` is the safety net for a webview that does not
            // deliver the event at all.
            if (isTauri) {
              e.preventDefault();
              void pasteFromOs();
            } else {
              armInternalPaste();
            }
            return;
          }
          case "d": e.preventDefault(); ds.duplicateSelection(); return;
          case "g":
            e.preventDefault();
            if (e.shiftKey) ds.ungroupSelection();
            else ds.groupSelection();
            return;
          // Cmd+Backspace is how a Mac deletes. An Apple keyboard's Delete key
          // *is* Backspace, so on a laptop the only delete gesture there is
          // arrives here with the modifier held — and the plain-key `Delete`
          // case below never sees it, because a held Ctrl/Cmd is answered by
          // this switch and nothing falls through it. Bound with Ctrl as well
          // rather than gated on the platform: nothing else claims it.
          case "backspace":
          case "delete":
            if (d && ds.selection.length) {
              e.preventDefault();
              ds.deleteMarkups(d.id, ds.selection);
            }
            return;
          case "a":
            e.preventDefault();
            if (d) ds.setSelection(d.markups.filter((m) => m.page === d.currentPage).map((m) => m.id));
            return;
          // Page navigation, always on — the plain arrows nudge the selection
          case "arrowleft": e.preventDefault(); navigateDelta(-1); return;
          case "arrowright": e.preventDefault(); navigateDelta(1); return;
          case "2": e.preventDefault(); if (e.shiftKey) ap.unsplitPane(); else ap.splitPane("vertical"); return;
          case "3": {
            e.preventDefault();
            const next = !ap.preferences.workspaceDarkMode;
            ap.setPreferences({ workspaceDarkMode: next });
            ap.setStatus(next ? "Workspace Dark Mode on — printing & saving unchanged" : "Workspace Dark Mode off (normal light paper)");
            return;
          }
          case "h": e.preventDefault(); ap.splitPane("horizontal"); return;
          case "i": e.preventDefault(); ap.swapPaneAxis(); return;
          case "f":
            e.preventDefault();
            // Ctrl+Shift+F fits the selected text boxes and callouts to their text
            if (e.shiftKey) fitSelectionToText();
            else ap.setSidebar(true, "search");
            return;
          case "m": e.preventDefault(); ap.toggleMarkups(); return;
          case "5":
            e.preventDefault();
            ap.setPreferences({ disableLineWeights: !ap.preferences.disableLineWeights });
            ap.setStatus(`Line weights ${!ap.preferences.disableLineWeights ? "disabled (1px hairlines)" : "enabled"}`);
            return;
          case "r":
            e.preventDefault();
            ap.setPreferences({ showRulers: !ap.preferences.showRulers });
            ap.setStatus(`Rulers ${!ap.preferences.showRulers ? "shown" : "hidden"}`);
            return;
          case "=": case "+": e.preventDefault(); ap.setActiveView({ zoom: Math.min(64, view().zoom * 1.2), fitMode: "custom" }); return;
          case "-": e.preventDefault(); ap.setActiveView({ zoom: Math.max(0.01, view().zoom / 1.2), fitMode: "custom" }); return;
          case "0": e.preventDefault(); ap.setActiveView({ fitMode: "fit-page" }); return;
          case "9": e.preventDefault(); ap.setActiveView({ fitMode: "fit-width" }); return;
        }
        return;
      }
      switch (e.key) {
        case "Tab": {
          if (e.altKey || !d || ds.selection.length === 0) return;
          if (ap.dialog !== "none" || useContextMenu.getState().open || currentAsk()) return;
          if ((e.target as Element | null)?.closest?.(".modal, .ask-backdrop, .context-menu")) return;
          const visible = (m: Markup) => {
            const l = d.layers.find((x) => x.name === m.layer);
            return l ? l.visible : true;
          };
          const next = tabCycleGroup(d.markups, ds.selection, e.shiftKey, visible);
          if (!next) return;
          e.preventDefault();
          ds.setSelection([next.member.id]);
          const kind = TOOL_LABELS[next.member.type] ?? next.member.type;
          ap.setStatus(
            `Group member ${next.index + 1} of ${next.members.length} (${kind}) — Tab / Shift+Tab to cycle · ${ALT_KEY}+click to pick`,
          );
          return;
        }
        case "F12":
          if (e.shiftKey) { e.preventDefault(); ap.equalizePanes(); }
          return;
        case "Escape":
          if (ap.pendingRegionPick) {
            ap.cancelRegionPick();
            return;
          }
          if (ap.pendingLeaderFor) {
            ap.setPendingLeaderFor(null);
            ap.setStatus("Add leader cancelled");
            return;
          }
          if (ap.tool === "calibrate") {
            const savedScale = ap.scaleDraft;
            const savedVp = ap.viewportDraft;
            const savedTs = ap.toolSetScaleDraft;
            ap.setTool("select");
            if (savedScale) {
              openSetScaleDialog({ draft: { ...savedScale, calibratingAxis: undefined, focusAxis: undefined } });
              ap.setStatus("Calibration cancelled");
            } else if (savedVp) {
              ap.openDialog("viewport", savedVp);
              ap.setStatus("Viewport calibration cancelled");
            } else if (savedTs) {
              ap.openDialog("toolSetScale", { ...savedTs, calibratingDocId: undefined, focusReal: undefined });
              ap.setStatus("Tool set calibration cancelled");
            } else {
              ap.setStatus("Calibration cancelled");
            }
            return;
          }
          // Esc leaves the tool; it does not empty the clipboard. A capture is
          // kept until another capture replaces it, so stepping out of Snapshot
          // and pasting later works the way any other copy does.
          if (snapshotClip() && CONTENT_REGION_TOOLS.includes(ap.tool)) {
            ap.setStatus("Snapshot kept on the clipboard — Ctrl+V pastes it");
          }
          ds.setSelection([]);
          ap.setTool("select");
          return;
        case "Delete":
        case "Backspace":
          if (d && ds.selection.length) {
            e.preventDefault();
            ds.deleteMarkups(d.id, ds.selection);
          }
          return;
        case "PageDown": e.preventDefault(); navigateDelta(1); return;
        case "PageUp": e.preventDefault(); navigateDelta(-1); return;
        case "Home": if (d) { e.preventDefault(); navigate(0); } return;
        case "End": if (d) { e.preventDefault(); navigate(d.numPages - 1); } return;
        case "ArrowLeft":
        case "ArrowRight":
        case "ArrowUp":
        case "ArrowDown": {
          if (!d || ds.selection.length === 0 || e.altKey) return; // Alt+Left/Right is Previous/Next View
          e.preventDefault();
          const whole = selectedWholeGroup(d.markups, ds.selection);
          if (whole && whole.members.some((m) => m.locked)) return;
          const movable = ds.selection.filter((id) => !d.markups.find((m) => m.id === id)?.locked);
          if (movable.length === 0) return;
          const step = e.shiftKey ? 10 : 1;
          const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
          const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
          ds.updateMarkups(d.id, movable, (m) => translateMarkup(m, dx, dy));
          return;
        }
      }
      const key = e.key.toLowerCase();
      // Shift picks the second tool on the key, and falls back to the first when
      // the key has only one — so Shift+R is still Rectangle.
      const pick = e.shiftKey ? SHIFT_TOOL_KEYS[key] ?? TOOL_KEYS[key] : TOOL_KEYS[key];
      if (pick && !e.altKey) {
        if (pick === "stamp") ap.armLastStamp();
        else ap.setTool(pick);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className={`app ${dragOver ? "drag-over" : ""}`}>
      <MenuBar />
      <Toolbar />
      {tool === "stamp" && <StampPalette />}
      <TabBar />
      <StampEditorBar />
      <div className="app-main">
        <Sidebar side="left" />
        {activeDocId ? (
          <SplitWorkspace />
        ) : (
          <div className="welcome">
            <div className="welcome-card">
              <h1>foenixPDF</h1>
              <p>Professional PDF markup &amp; measurement for AEC workflows.</p>
              <button className="btn primary big" onClick={() => void openFilesInteractive()}>Open a PDF…</button>
              <button className="btn big" style={{ marginLeft: 8 }} onClick={() => useAppStore.getState().openDialog("newPdf")}>New blank PDF…</button>
              <p className="hint">or drag &amp; drop a PDF onto this window</p>
              <div className="welcome-features">
                <span>✏️ Markups</span>
                <span>📐 Measurements</span>
                <span>📊 Markups List</span>
                <span>🧰 Tool Chest</span>
                <span>🔍 OCR &amp; Search</span>
              </div>
            </div>
          </div>
        )}
        <Sidebar side="right" />
      </div>
      {activeDocId && <MarkupsDrawer />}
      <StatusBar />
      <ContextMenu />
      <Dialogs />
      {/* Above the dialogs: a failure raised inside one has to land on top of it. */}
      <AskHost />
    </div>
  );
}
