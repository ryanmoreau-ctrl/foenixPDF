import { open as dialogOpen, save as dialogSave } from "@tauri-apps/plugin-dialog";
import {
  isTauri,
  readFileBytes,
  savePdf,
  savePdfFlattened,
  addRecent,
  convertToPdf,
  isConvertible,
  CONVERTIBLE_EXTENSIONS,
  exportXlsx,
  applyRedactions,
  type RedactionBoxSpec,
} from "./commands";
import { awaitHydration, buildSavePayload, docRegistry, docSource, useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { buildXlsxRequest, download } from "./exportMarkups";
import { renderPage } from "./pdfjs";
import { askChoice, askConfirm, showAlert } from "./ask";
import { uid } from "./id";
import { computeLegendRows } from "./legend";
import { fittedBoxSize } from "./textLayout";
import { exportStampFromTab, saveStampFromTab } from "./stampEditor";
import { caseLabel, caseMarkup, hasCaseText, nextCase, type TextCase } from "./textCase";
import { canMirror, drawnBBox, mirrorAxis, mirrorMarkup } from "./geometry";
import type { Markup } from "../types";
import { focusIfOpenElsewhere } from "./windows";

/** Open PDF file(s) — via native dialog in Tauri, or <input> fallback in browser dev. */
export async function openFilesInteractive(): Promise<void> {
  if (isTauri) {
    const selected = await dialogOpen({
      multiple: true,
      filters: [
        { name: "PDF and documents", extensions: ["pdf", ...CONVERTIBLE_EXTENSIONS] },
        { name: "PDF", extensions: ["pdf"] },
        { name: "Documents to convert (Word, Markdown, text, HTML)", extensions: CONVERTIBLE_EXTENSIONS },
      ],
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    for (const path of paths) {
      await openPath(path);
    }
  } else {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf";
    input.multiple = true;
    input.onchange = async () => {
      for (const f of Array.from(input.files ?? [])) {
        const bytes = await f.arrayBuffer();
        await useDocStore.getState().openDocument(f.name, bytes, undefined);
      }
    };
    input.click();
  }
}

/** File → Convert to PDF…: pick documents and open each as a PDF. */
export async function convertFilesInteractive(): Promise<void> {
  if (!isTauri) {
    await showAlert("Convert to PDF", "Converting documents needs the desktop app.");
    return;
  }
  const selected = await dialogOpen({
    multiple: true,
    filters: [{ name: "Word, Markdown, text or HTML", extensions: CONVERTIBLE_EXTENSIONS }],
  });
  if (!selected) return;
  for (const path of Array.isArray(selected) ? selected : [selected]) await openPath(path);
}

/**
 * Convert a document (Word, Markdown, text, HTML) and open the result as a new, unsaved PDF. It has no
 * path, so Save asks where to put it (named after the source), and it is marked
 * dirty so closing the tab asks first. The source document is never touched.
 */
async function openConverted(path: string): Promise<void> {
  const app = useAppStore.getState();
  const base = path.split(/[\\/]/).pop() ?? path;
  const name = base.replace(/\.[^.]+$/, "") + ".pdf";
  app.setStatus(`Converting ${base} to PDF…`);
  let bytes: ArrayBuffer;
  try {
    bytes = await convertToPdf(path);
  } catch (err) {
    app.setStatus("");
    await showAlert(`Could not convert ${base}`, String(err));
    return;
  }
  const store = useDocStore.getState();
  const id = await store.openDocument(name, bytes, undefined);
  store.updateDoc(id, { dirty: true });
  app.setStatus(`Converted ${base} — save to keep the PDF`);
}

export async function openPath(path: string): Promise<void> {
  if (isConvertible(path)) return openConverted(path);
  const store = useDocStore.getState();
  const existing = store.docs.find((d) => d.path === path);
  if (existing) {
    store.setActive(existing.id);
    return;
  }
  // Open in another window? Two copies would each save over the other.
  if (await focusIfOpenElsewhere(path)) return;
  const name = path.split(/[\\/]/).pop() ?? path;
  await store.openDocumentFromPath(path);
  await addRecent(path, name);
}

export async function openBytes(name: string, bytes: ArrayBuffer): Promise<void> {
  await useDocStore.getState().openDocument(name, bytes, undefined);
}

/** Save the active document (markups embedded as annotations). */
export async function saveActiveDocument(saveAs = false, flatten = false, recoverable = true): Promise<void> {
  const store = useDocStore.getState();
  const initialDoc = store.active();
  if (!initialDoc) return;
  if (initialDoc.stampEdit) {
    if (saveAs) await exportStampFromTab(initialDoc.id);
    else await saveStampFromTab(initialDoc.id);
    return;
  }
  await awaitHydration(initialDoc.id);
  const doc = useDocStore.getState().docs.find((d) => d.id === initialDoc.id);
  if (!doc) return;
  const reg = docRegistry.get(doc.id);
  if (!reg) return;
  const app = useAppStore.getState();
  try {
    let outPath = doc.path;
    if (saveAs || !outPath || !isTauri || flatten) {
      const suggested = flatten ? doc.name.replace(/\.pdf$/i, "") + "-flattened.pdf" : doc.name;
      if (isTauri) {
        const chosen = await dialogSave({
          defaultPath: suggested,
          filters: [{ name: "PDF", extensions: ["pdf"] }],
        });
        if (!chosen) return;
        outPath = chosen;
      } else {
        outPath = suggested;
      }
    }
    const payload = buildSavePayload(doc);
    app.setStatus("Saving…");
    if (isTauri) {
      if (flatten && recoverable) {
        await savePdfFlattened(docSource(doc), outPath, payload, true);
      } else {
        await savePdf(docSource(doc), outPath, payload, flatten);
      }
      if (!flatten) {
        store.updateDoc(doc.id, { path: outPath, dirty: false, bytesDiverged: false, name: outPath.split(/[\\/]/).pop() ?? doc.name });
        await addRecent(outPath, doc.name);
      }
      app.setStatus(`Saved ${outPath}`);
    } else {
      const bytes = await reg.getBytes();
      const blob = new Blob([bytes], { type: "application/pdf" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = outPath;
      a.click();
      app.setStatus("Downloaded (annotations require the Tauri backend)");
    }
  } catch (e) {
    console.error(e);
    app.setStatus(`Save failed: ${e}`);
    void showAlert("Save failed", String(e));
  }
}

/**
 * Close a document, asking first when it has unsaved changes. Every way of
 * closing one comes through here — Ctrl+W, File > Close Tab, the toolbar, and
 * the tab's ×, middle-click and menu — because the ones that called the store
 * directly closed a dirty tab without a word, and the work went with it.
 * Resolves true once it is closed (or was already gone), false when it is kept.
 */
export async function closeDocumentInteractive(id: string): Promise<boolean> {
  const d = useDocStore.getState().docs.find((x) => x.id === id);
  if (!d) return true;
  if (d.dirty) {
    // Three answers, not two. `window.confirm` could only ever offer "save"
    // or "do not save" — and on this platform it returned false without
    // asking, so closing a dirty tab quietly threw the work away. Cancel is
    // the default here for the same reason.
    const ans = await askChoice({
      title: "Unsaved changes",
      message: `“${d.name}” has unsaved changes.`,
      choices: [
        { id: "save", label: "Save & close", primary: true },
        { id: "discard", label: "Close without saving", danger: true },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (ans === null || ans === "cancel") return false;
    if (ans === "save") {
      useDocStore.getState().setActive(id);
      await saveActiveDocument(false);
      // A cancelled Save As leaves the document dirty; closing anyway would
      // be exactly the loss this dialog exists to prevent.
      if (useDocStore.getState().docs.find((x) => x.id === id)?.dirty) return false;
    }
  }
  useDocStore.getState().closeDocument(id);
  return true;
}

/** Open the Production Print dialog (vector print with markups, exact scale, poster tiling). */
export async function printActiveDocument(_includeMarkups = true): Promise<void> {
  const doc = useDocStore.getState().active();
  if (!doc) return;
  if (isTauri) {
    useAppStore.getState().openDialog("print");
    return;
  }
  await browserFallbackPrint();
}

/** Browser-only print fallback when running without the Tauri Rust PDF engine. */
export async function browserFallbackPrint(): Promise<void> {
  const store = useDocStore.getState();
  const doc = store.active();
  if (!doc) return;
  const reg = docRegistry.get(doc.id);
  if (!reg) return;
  const app = useAppStore.getState();
  app.setStatus("Preparing print…");
  const host = document.createElement("div");
  host.className = "print-host";
  const pdf = await reg.getPdf();
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await pdf.getPage(i);
    const canvas = document.createElement("canvas");
    await renderPage(page, canvas, 1.5, 1);
    canvas.style.width = "100%";
    canvas.style.pageBreakAfter = "always";
    host.appendChild(canvas);
  }
  document.body.appendChild(host);
  document.body.classList.add("printing");
  window.print();
  setTimeout(() => {
    document.body.classList.remove("printing");
    host.remove();
    app.setStatus("Ready");
  }, 500);
}

/** Export the markups list in a given format. */
export async function exportMarkupsList(format: "csv" | "xml" | "json" | "xlsx" | "pdf"): Promise<void> {
  const store = useDocStore.getState();
  const doc = store.active();
  if (!doc) return;
  const app = useAppStore.getState();
  if (format === "pdf") {
    app.openDialog("pdfSummary");
    return;
  }
  const prefs = app.preferences;
  const base = doc.name.replace(/\.pdf$/i, "");
  if (format === "xlsx") {
    if (!isTauri) {
      await showAlert("Export to Excel", "Native .xlsx export requires the desktop app.");
      return;
    }
    const outPath = await dialogSave({
      defaultPath: `${base}-takeoff.xlsx`,
      filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }],
    });
    if (!outPath) return;
    try {
      app.setStatus("Exporting Excel takeoff workbook…");
      const req = buildXlsxRequest(doc, prefs);
      await exportXlsx(req, outPath);
      app.setStatus(`Exported ${outPath}`);
    } catch (e) {
      app.setStatus(`Excel export failed: ${e}`);
      await showAlert("Excel Export Failed", String(e));
    }
    return;
  }
  const { markupsToCSV, markupsToXML, markupsToJSON } = await import("./exportMarkups");
  if (format === "csv") download(`${base}-markups.csv`, markupsToCSV(doc, prefs), "text/csv");
  else if (format === "xml") download(`${base}-markups.xml`, markupsToXML(doc, prefs), "application/xml");
  else download(`${base}-markups.json`, markupsToJSON(doc, prefs), "application/json");
}

/** Permanently apply all Mark-for-Redaction boxes on the active document (scrubs underlying text & vectors). */
export async function applyDocumentRedactions(): Promise<void> {
  const store = useDocStore.getState();
  const doc = store.active();
  if (!doc) return;
  const app = useAppStore.getState();
  const redacts = doc.markups.filter((m) => m.type === "redact");
  if (!redacts.length) {
    await showAlert("No Redactions Marked", "Use Tools → Mark for Redaction to draw redaction boxes first.");
    return;
  }
  if (!isTauri) {
    await showAlert("Apply Redactions", "Permanent PDF content scrubbing requires the desktop app.");
    return;
  }
  const ok = await askConfirm({
    title: "Permanently Apply Redactions",
    message:
      `Permanently scrub underlying PDF text and vector content under ${redacts.length} redaction box${redacts.length === 1 ? "" : "es"}?\n\n` +
      "Redaction marks will be burned into the page and underlying text removed from the PDF content stream. (Ctrl+Z undoes until saved.)",
    confirmLabel: "Apply Redactions",
    danger: true,
  });
  if (!ok) return;
  try {
    app.setStatus(`Applying ${redacts.length} redactions…`);
    const specs: RedactionBoxSpec[] = redacts.map((m) => {
      const bb = drawnBBox(m);
      return {
        page: m.page,
        viewRect: [bb.minX, bb.minY, bb.maxX, bb.maxY],
        fillColor: m.redaction?.fillColor ?? "#000000",
        textColor: m.redaction?.textColor ?? "#ffffff",
        overlayText: m.redaction?.overlayText ?? m.text ?? "REDACTED",
        exemptionCode: m.redaction?.exemptionCode,
      };
    });
    const bytes = await applyRedactions(docSource(doc), specs);
    const keeping = doc.markups.filter((m) => m.type !== "redact");
    await store.replaceBytes(doc.id, bytes, { markups: keeping });
    store.setSelection([]);
    app.setStatus(`Permanently redacted ${redacts.length} region${redacts.length === 1 ? "" : "s"}`);
  } catch (e) {
    app.setStatus(`Redaction failed: ${e}`);
    await showAlert("Apply Redactions Failed", String(e));
  }
}

/** Place a live-updating Dynamic Legend table on the active page. */
export function createDynamicLegendOnPage(opts?: { scope?: "page" | "document"; subjects?: string[]; title?: string }): void {
  const store = useDocStore.getState();
  const doc = store.active();
  if (!doc) return;
  const app = useAppStore.getState();
  const page = doc.currentPage;
  const sz = doc.pageSizes[page] ?? { w: 612, h: 792 };
  const scope = opts?.scope ?? "page";
  const now = Date.now();
  const legend: Markup = {
    id: uid(),
    type: "legend",
    page,
    points: [
      { x: Math.max(24, sz.w - 300), y: 36 },
      { x: Math.max(264, sz.w - 24), y: 180 },
    ],
    subject: "Legend",
    text: opts?.title ?? (scope === "document" ? "Document Legend" : "Markup Legend"),
    author: app.preferences.author,
    createdAt: now,
    modifiedAt: now,
    color: "#334155",
    fillColor: "#ffffff",
    opacity: 1,
    fillOpacity: 0.96,
    lineWidth: 1,
    lineStyle: "solid",
    fontSize: 10,
    fontFamily: "Helvetica",
    bold: false,
    italic: false,
    align: "left",
    rotation: 0,
    layer: "Default",
    status: "",
    locked: false,
    label: "",
    custom: {},
    arrowStart: false,
    arrowEnd: false,
    legendConfig: {
      title: opts?.title ?? (scope === "document" ? "Document Legend" : "Markup Legend"),
      scope,
      subjects: opts?.subjects,
      columns: ["symbol", "subject", "count", "length", "area", "volume"],
    },
  };
  const rows = computeLegendRows(legend, doc.markups, doc.calibrations, app.preferences);
  const autoHeight = Math.max(72, 34 + Math.max(1, rows.length) * 20);
  legend.points[1].y = legend.points[0].y + autoHeight;
  store.addMarkup(doc.id, legend);
  store.setSelection([legend.id]);
  app.setStatus(`Created Dynamic Legend (${rows.length} group${rows.length === 1 ? "" : "s"})`);
}

/**
 * Load CAD/AEC PDF `.pat` hatch definitions. A file input works in both
 * the Tauri webview and plain-browser dev, and .pat files are small text files.
 *
 * Here rather than in `MenuBar` because the toolbar can carry it too — a
 * command that only one caller could reach was the old shape of this file.
 */
export function importPatFile(): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".pat,text/plain";
  input.multiple = true;
  input.onchange = async () => {
    const app = useAppStore.getState();
    let total = 0;
    for (const f of Array.from(input.files ?? [])) {
      total += app.importHatches(await f.text());
    }
    app.setStatus(
      total > 0
        ? `Imported ${total} hatch pattern${total === 1 ? "" : "s"} — pick them under Hatch in the Properties panel`
        : "No hatch patterns found in that file",
    );
  };
  input.click();
}

/**
 * Fit Box to Text (Ctrl+Shift+F): size every selected text box and callout to
 * the text it actually holds — as wide as its widest line, as tall as its lines
 * — so a box drawn too big shrinks round its words and one whose text runs out
 * of the bottom grows to show it. One undo step for the lot. Anything else in
 * the selection is left alone; with no text box selected it says so rather than
 * doing nothing silently.
 */
export function fitSelectionToText(ids?: string[]): void {
  const ds = useDocStore.getState();
  const doc = ds.active();
  if (!doc) return;
  const want = new Set(ids ?? ds.selection);
  const targets = doc.markups.filter((m) => want.has(m.id) && fittedBoxSize(m) && !m.locked);
  if (!targets.length) {
    useAppStore.getState().setStatus("Fit Box to Text: select a text box or callout first");
    return;
  }
  ds.updateMarkups(
    doc.id,
    targets.map((m) => m.id),
    (m) => {
      const fit = fittedBoxSize(m);
      return fit ? { ...m, ...fit, modifiedAt: Date.now() } : m;
    },
  );
  useAppStore.getState().setStatus(
    `Fitted ${targets.length === 1 ? "the box" : `${targets.length} boxes`} to the text — Ctrl+Z undoes it`,
  );
}

/**
 * Change Case (Properties → Case, the markup menu's Change case, Shift+F3):
 * rewrite the text of every selected text box, callout and note in ALL CAPS,
 * Sentence case or lowercase — `cycle` takes them one step round from what
 * their text is now, as Shift+F3 does in a word processor, all in the same
 * direction. One undo step for the lot; anything else in the selection is left
 * alone. A box being typed into is cased by its editor instead
 * (`ParaEditor`'s `changeCase`), which can act on part of the text.
 */
export function changeSelectionCase(mode: TextCase | "cycle", ids?: string[]): void {
  const ds = useDocStore.getState();
  const doc = ds.active();
  if (!doc) return;
  const app = useAppStore.getState();
  const want = new Set(ids ?? ds.selection);
  const targets = doc.markups.filter((m) => want.has(m.id) && hasCaseText(m));
  if (!targets.length) {
    app.setStatus("Change case: select a text box, callout or note with text in it first");
    return;
  }
  const to = mode === "cycle" ? nextCase(targets.map((m) => m.text ?? "").join("\n")) : mode;
  const changed = new Map<string, Markup>();
  for (const m of targets) {
    const c = caseMarkup(m, to);
    if (c) changed.set(m.id, c);
  }
  if (!changed.size) {
    app.setStatus(`Change case: the text is already in ${caseLabel(to)}`);
    return;
  }
  ds.updateMarkups(doc.id, [...changed.keys()], (m) => changed.get(m.id) ?? m);
  app.setStatus(`Changed ${changed.size === 1 ? "the text" : `${changed.size} markups`} to ${caseLabel(to)} — Ctrl+Z undoes it`);
}

/**
 * Flip Horizontal (Alt+Shift+H) / Flip Vertical (Alt+Shift+V): mirror the
 * selected lines and shapes, left↔right or top↔bottom, about the middle of
 * the selection — so several markups flip as one drawing, and one flips in
 * place. Text boxes, callouts, notes, stamps, pictures and counts are skipped
 * (see `canMirror`); locked markups too. One undo step.
 */
export function flipSelection(axis: "h" | "v", ids?: string[]): void {
  const ds = useDocStore.getState();
  const doc = ds.active();
  if (!doc) return;
  const want = new Set(ids ?? ds.selection);
  const targets = doc.markups.filter((m) => want.has(m.id) && canMirror(m));
  const name = axis === "h" ? "Flip Horizontal" : "Flip Vertical";
  if (!targets.length) {
    useAppStore.getState().setStatus(`${name}: select a line or shape first (text, stamps and pictures are not mirrored)`);
    return;
  }
  // markups on different pages each flip about their own page's selection
  const byPage = new Map<number, number>();
  for (const pg of new Set(targets.map((m) => m.page))) {
    byPage.set(pg, mirrorAxis(targets.filter((m) => m.page === pg), axis));
  }
  ds.updateMarkups(
    doc.id,
    targets.map((m) => m.id),
    (m) => ({ ...mirrorMarkup(m, axis, byPage.get(m.page)!), modifiedAt: Date.now() }),
  );
  const skipped = want.size - targets.length;
  useAppStore.getState().setStatus(
    `${name}: mirrored ${targets.length === 1 ? "1 markup" : `${targets.length} markups`}` +
      (skipped > 0 ? ` (${skipped} skipped — text, stamps, pictures or locked)` : "") +
      " — Ctrl+Z undoes it",
  );
}
