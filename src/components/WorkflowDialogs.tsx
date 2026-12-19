import React, { useEffect, useState } from "react";
import { open as dialogOpen, save as dialogSave } from "@tauri-apps/plugin-dialog";
import { Modal } from "./Modal";
import { buildSavePayload, docRegistry, docSource, useDocStore, type OpenDoc } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import {
  checkPdfSecurity,
  colorProcess,
  convertToPdf,
  deskewPages,
  encryptPdf,
  exportPagesAsImagesNative,
  exportPdfa,
  exportPdfSummary,
  imagesToPdf,
  insertPages,
  insertPagesFromPath,
  inspectXlsx,
  isTauri,
  localApiStatus,
  pageOp,
  pdfProbePageSize,
  readFileBytes,
  reduceFileSize,
  replacePages,
  resizePages,
  saveExportedImages,
  signPdf,
  splitPdf,
  startLocalApi,
  stopLocalApi,
  syncQuantityLink,
  type SecurityInfo,
} from "../core/commands";
import { buildPdfSummaryRequest } from "../core/exportMarkups";
import { allSpacesOf, spaceForMarkup } from "../core/spaces";
import { computeTotals, evaluateFormula, resolveCustomColumns, totalsInActiveUnits } from "../core/takeoff";
import { closingPdf, loadPdf, renderPageAtPixelDensity } from "../core/pdfjs";
import { snapshotPreview } from "../core/snapshotPreview";
import { makeInsertPageMap, makeReplacePageMap, repageFlags, repageGuides, repageMarkups, repagePageLabels, repageSpaces } from "../core/repage";
import { formatPagesSpec } from "../core/thumbnails";
import { keepUserBookmarks, pageMapOf, repageScales } from "./panels/Thumbnails";
import { detectSkewAngleDegrees, detectSkewAngleNative } from "../core/compare";
import { nativeFor } from "../core/nativeRender";
import { parsePageRange } from "../core/pageRange";
import { showAlert } from "../core/ask";
import { BUILTIN_STAMPS, expandStampTokens, type StampTemplate } from "../core/stamps";
import { BUILTIN_MACROS, parseMacroScript } from "../core/macros";
import { OCR_LANGUAGES, runOcrOn } from "../core/ocr";
import { applyDocumentRedactions, exportMarkupsList } from "../core/actions";
import { flattenMarkups, unflattenDocMarkups } from "../core/flatten";
import { uid } from "../core/id";
import { DEFAULT_STATUS_SETS, type CustomColumnDef, type CustomColumnType, type QuantityLinkBinding, type StatusSet } from "../types";

/** Carry live in-memory markups, scales, layers, custom columns & metadata across non-repaging byte rewrites. */
function liveDocPatch(doc: OpenDoc): Partial<OpenDoc> {
  return {
    markups: doc.markups,
    calibrations: doc.calibrations,
    customColumns: doc.customColumns,
    layers: doc.layers,
    meta: doc.meta,
  };
}

// ---------------- Formatted PDF Markup Summary Report ----------------

export function PdfSummaryDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const prefs = useAppStore((s) => s.preferences);
  const setStatus = useAppStore((s) => s.setStatus);
  const [title, setTitle] = useState(doc ? `Markup Summary — ${doc.name}` : "Markup Summary");
  const [includeThumbs, setIncludeThumbs] = useState(true);
  const [appendToSource, setAppendToSource] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!doc) return null;

  const run = async () => {
    if (!isTauri) {
      await showAlert("PDF Summary", "Requires the desktop app.");
      return;
    }
    const outPath = await dialogSave({
      defaultPath: `${doc.name.replace(/\.pdf$/i, "")}-summary.pdf`,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!outPath) return;
    setBusy(true);
    try {
      setStatus("Rendering cropped thumbnails & building PDF Summary…");
      const req = await buildPdfSummaryRequest(doc, prefs, { includeThumbnails: includeThumbs, appendToSource, title });
      const byteLen = await exportPdfSummary(appendToSource ? docSource(doc) : null, req, outPath);
      setStatus(`Exported PDF Summary (${Math.max(1, Math.round(byteLen / 1024))} KB, clickable links) → ${outPath}`);
      onClose();
    } catch (e) {
      await showAlert("PDF Summary Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="PDF Markup Summary Report" onClose={onClose}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <label className="prop-row">
          <span className="prop-label">Report Title</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label style={{ fontSize: 12 }}>
          <input type="checkbox" checked={includeThumbs} onChange={(e) => setIncludeThumbs(e.target.checked)} /> Include cropped sheet thumbnails per markup
        </label>
        <label style={{ fontSize: 12 }}>
          <input type="checkbox" checked={appendToSource} onChange={(e) => setAppendToSource(e.target.checked)} /> Append summary pages onto a copy of this PDF (internal /GoTo links jump straight to each page)
        </label>
        <div className="form-row" style={{ marginTop: 8, justifyContent: "flex-end", gap: 8 }}>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={() => void run()}>
            {busy ? "Generating…" : "Generate PDF Summary…"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Excel Quantity Link ----------------

export function QuantityLinkDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const prefs = useAppStore((s) => s.preferences);
  const setStatus = useAppStore((s) => s.setStatus);
  const links = doc?.quantityLinks ?? [];
  const [xlsxPath, setXlsxPath] = useState(links[0]?.xlsxPath ?? "");
  const [sheets, setSheets] = useState<string[]>([]);
  const [sheet, setSheet] = useState("Sheet1");
  const [cell, setCell] = useState("B2");
  const [metric, setMetric] = useState<QuantityLinkBinding["metric"]>("area");
  const [filterSubject, setFilterSubject] = useState("");
  const [filterSpace, setFilterSpace] = useState("");
  const [customColumn, setCustomColumn] = useState("");
  const [busy, setBusy] = useState(false);

  if (!doc) return null;

  const colDefs = resolveCustomColumns(doc.customColumns, doc.customColumnDefs);
  const spaces = allSpacesOf(doc.spaces, doc.markups);
  const subjects = [...new Set(doc.markups.map((m) => m.subject).filter(Boolean))];

  const browseWorkbook = async () => {
    if (!isTauri) return;
    const p = await dialogOpen({ filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }] });
    if (typeof p !== "string") return;
    setXlsxPath(p);
    try {
      const info = await inspectXlsx(p);
      setSheets(info.sheets);
      if (info.sheets[0]) setSheet(info.sheets[0]);
    } catch (e) {
      await showAlert("Could not read workbook", String(e));
    }
  };

  const computeBindingValue = (b: QuantityLinkBinding): number => {
    let subset = doc.markups.filter((m) => m.type !== "space" && m.type !== "legend");
    if (b.filterSubject) subset = subset.filter((m) => m.subject === b.filterSubject);
    if (b.filterSpace) subset = subset.filter((m) => spaceForMarkup(m, spaces) === b.filterSpace);
    const t = computeTotals(subset, doc.calibrations, prefs, colDefs);
    const u = totalsInActiveUnits(t, prefs);
    if (b.metric === "count") return t.countTotal || t.rowCount;
    if (b.metric === "custom" && b.customColumn) return Number((t.customTotals[b.customColumn] ?? 0).toFixed(4));
    if (b.metric === "length") return u.length;
    if (b.metric === "area") return u.area;
    if (b.metric === "wallArea") return u.wallArea;
    if (b.metric === "volume") return u.volume;
    return 0;
  };

  const addBinding = () => {
    if (!xlsxPath || !cell.trim()) return;
    const b: QuantityLinkBinding = {
      id: uid(),
      xlsxPath,
      sheet: sheet || "Sheet1",
      cell: cell.trim().toUpperCase(),
      metric,
      filterSubject: filterSubject || undefined,
      filterSpace: filterSpace || undefined,
      customColumn: metric === "custom" ? customColumn || undefined : undefined,
    };
    useDocStore.getState().updateDoc(doc.id, { quantityLinks: [...links, b], dirty: true });
  };

  const syncAll = async () => {
    if (!isTauri || links.length === 0) return;
    setBusy(true);
    try {
      const byFile = new Map<string, QuantityLinkBinding[]>();
      for (const b of links) {
        const list = byFile.get(b.xlsxPath) ?? [];
        list.push(b);
        byFile.set(b.xlsxPath, list);
      }
      const updatedMap = new Map<string, { val: number; at: number }>();
      let totalCells = 0;
      for (const [file, list] of byFile) {
        const updates = list.map((b) => {
          const val = computeBindingValue(b);
          updatedMap.set(b.id, { val, at: Date.now() });
          return { sheet: b.sheet, cell: b.cell, value: val };
        });
        totalCells += await syncQuantityLink(file, updates);
      }
      useDocStore.getState().updateDoc(doc.id, {
        quantityLinks: links.map((b) => {
          const u = updatedMap.get(b.id);
          return u ? { ...b, lastValue: u.val, lastSyncedAt: u.at } : b;
        }),
        dirty: true,
      });
      setStatus(`Quantity Link synced ${totalCells} Excel cell(s) in place`);
    } catch (e) {
      await showAlert("Quantity Link Sync Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Excel Quantity Link" onClose={onClose} wide>
      <p style={{ fontSize: 12 }}>
        Bind takeoff totals from this PDF directly into cells of an existing <code>.xlsx</code> estimating workbook (preserving your workbook formatting and formulas).
      </p>
      <div className="form-row" style={{ gap: 6, marginBottom: 8 }}>
        <button className="btn" onClick={() => void browseWorkbook()}>Choose .xlsx Template…</button>
        <span style={{ fontSize: 11, flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{xlsxPath || "(no workbook selected)"}</span>
      </div>
      <div className="form-row" style={{ gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
        <select value={sheet} onChange={(e) => setSheet(e.target.value)}>
          {(sheets.length ? sheets : [sheet]).map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <input value={cell} onChange={(e) => setCell(e.target.value)} placeholder="Cell (C12)" style={{ width: 70 }} />
        <select value={metric} onChange={(e) => setMetric(e.target.value as QuantityLinkBinding["metric"])}>
          <option value="area">Area ({prefs.areaUnit})</option>
          <option value="length">Length ({prefs.defaultUnit === "ft-in" ? "ft" : prefs.defaultUnit})</option>
          <option value="volume">Volume ({prefs.volumeUnit})</option>
          <option value="wallArea">Wall Area ({prefs.areaUnit})</option>
          <option value="count">Count</option>
          <option value="custom">Custom Column</option>
        </select>
        {metric === "custom" && (
          <select value={customColumn} onChange={(e) => setCustomColumn(e.target.value)}>
            <option value="">Column…</option>
            {colDefs.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
          </select>
        )}
        <select value={filterSubject} onChange={(e) => setFilterSubject(e.target.value)}>
          <option value="">Any Subject</option>
          {subjects.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select value={filterSpace} onChange={(e) => setFilterSpace(e.target.value)}>
          <option value="">Any Space</option>
          {spaces.map((s) => <option key={s.id} value={s.name}>{s.name}</option>)}
        </select>
        <button className="btn" disabled={!xlsxPath} onClick={addBinding}>+ Bind Cell</button>
      </div>
      <div style={{ maxHeight: 180, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 4, padding: 6, fontSize: 11 }}>
        {links.length === 0 ? (
          <div className="panel-empty">No cell bindings configured yet.</div>
        ) : (
          links.map((b) => (
            <div key={b.id} className="cal-row">
              <span>
                <b>{b.sheet}!{b.cell}</b> ← {b.metric}
                {b.filterSubject ? ` [${b.filterSubject}]` : ""}
                {b.filterSpace ? ` @${b.filterSpace}` : ""} = <b>{computeBindingValue(b)}</b>
              </span>
              <button
                className="mini-btn"
                onClick={() =>
                  useDocStore.getState().updateDoc(doc.id, { quantityLinks: links.filter((x) => x.id !== b.id), dirty: true })
                }
              >
                ×
              </button>
            </div>
          ))
        )}
      </div>
      <div className="form-row" style={{ marginTop: 10, justifyContent: "flex-end", gap: 8 }}>
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn primary" disabled={busy || links.length === 0} onClick={() => void syncAll()}>
          {busy ? "Syncing…" : "Sync All Linked Cells Now"}
        </button>
      </div>
    </Modal>
  );
}

// ---------------- Document Optimization, Prep & Format Conversions ----------------

export function OptimizeDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const setStatus = useAppStore((s) => s.setStatus);
  const dData = useAppStore((s) => s.dialogData) as
    | { tab?: "reduce" | "split" | "resize" | "deskew" | "export" | "insert"; pages?: number[] }
    | undefined;
  const [tab, setTab] = useState<"reduce" | "split" | "resize" | "deskew" | "export" | "insert">(dData?.tab ?? "reduce");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  // Reduce options
  const [maxImgDim, setMaxImgDim] = useState(1600);
  const [jpegQ, setJpegQ] = useState(78);
  // Split
  const [splitPages, setSplitPages] = useState(1);
  // Resize
  const [resW, setResW] = useState(612);
  const [resH, setResH] = useState(792);
  const [resRange, setResRange] = useState(() => (dData?.pages?.length ? formatPagesSpec(dData.pages) : "all"));
  // Deskew
  const [deskewAngle, setDeskewAngle] = useState(0);
  // Export Images
  const [imgFmt, setImgFmt] = useState<"png" | "jpeg">("png");
  const [imgScale, setImgScale] = useState(2);
  const [exportRange, setExportRange] = useState(() => (dData?.pages?.length ? formatPagesSpec(dData.pages) : "all"));
  // Insert / Replace Pages from File
  const [insertAtPage, setInsertAtPage] = useState((dData?.pages?.[0] ?? doc?.currentPage ?? 0) + 1);
  const [replaceRange, setReplaceRange] = useState(() =>
    dData?.pages?.length ? formatPagesSpec(dData.pages) : String((doc?.currentPage ?? 0) + 1),
  );

  if (!doc) return null;

  const runReduce = async () => {
    setBusy(true);
    try {
      const res = await reduceFileSize(docSource(doc), {
        compressStreams: true,
        deduplicateStreams: true,
        optimizeImages: true,
        maxImageDim: maxImgDim,
        jpegQuality: jpegQ,
        stripThumbnails: true,
      });
      const savedPct = res.report.originalSize > 0 ? Math.round((1 - res.report.newSize / res.report.originalSize) * 100) : 0;
      setMsg(
        `Reduced from ${Math.round(res.report.originalSize / 1024)} KB → ${Math.round(res.report.newSize / 1024)} KB (${savedPct}% smaller; ${res.report.streamsCompressed} compressed, ${res.report.streamsDeduped} deduped, ${res.report.imagesOptimized} images optimized)`,
      );
      if (res.bytes?.byteLength) {
        const newId = await useDocStore.getState().replaceBytes(doc.id, res.bytes, liveDocPatch(doc));
        keepUserBookmarks(newId, doc.bookmarks);
      }
    } catch (e) {
      await showAlert("Reduce File Size Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const runSplit = async () => {
    const dir = await dialogOpen({ directory: true });
    if (typeof dir !== "string") return;
    setBusy(true);
    try {
      const out = await splitPdf(docSource(doc), {
        mode: "maxPages",
        maxPages: Math.max(1, splitPages),
        outputDir: dir,
        baseName: doc.name.replace(/\.pdf$/i, ""),
      });
      setMsg(`Split into ${out.length} PDF files in ${dir}`);
      setStatus(`Split into ${out.length} files`);
    } catch (e) {
      await showAlert("Split Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const runResize = async () => {
    setBusy(true);
    try {
      const pages =
        resRange.trim().toLowerCase() === "all"
          ? Array.from({ length: doc.numPages }, (_, i) => i)
          : parsePageRange(resRange, doc.numPages);
      const bytes = await resizePages(docSource(doc), pages, resW, resH, true);
      const newId = await useDocStore.getState().replaceBytes(doc.id, bytes, liveDocPatch(doc));
      keepUserBookmarks(newId, doc.bookmarks);
      setMsg(`Resized ${pages.length} page(s) to ${resW}×${resH} pt`);
    } catch (e) {
      await showAlert("Resize Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const autoDetectSkew = async () => {
    const nativeDeg = await detectSkewAngleNative(doc.id, doc.currentPage);
    if (nativeDeg !== null) {
      setDeskewAngle(nativeDeg);
      setMsg(`Auto-detected skew angle on Page ${doc.currentPage + 1}: ${nativeDeg.toFixed(1)}°`);
      return;
    }
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    const pdf = await reg.getPdf();
    const pg = await pdf.getPage(doc.currentPage + 1);
    const cv = document.createElement("canvas");
    try {
      await renderPageAtPixelDensity(pg, cv, 1.5);
      const deg = detectSkewAngleDegrees(cv);
      setDeskewAngle(deg);
      setMsg(`Auto-detected skew angle on Page ${doc.currentPage + 1}: ${deg.toFixed(1)}°`);
    } finally {
      cv.width = 0;
      cv.height = 0;
    }
  };

  const runDeskew = async () => {
    setBusy(true);
    try {
      const bytes = await deskewPages(docSource(doc), { [doc.currentPage]: deskewAngle });
      const newId = await useDocStore.getState().replaceBytes(doc.id, bytes, liveDocPatch(doc));
      keepUserBookmarks(newId, doc.bookmarks);
      setMsg(`Deskewed Page ${doc.currentPage + 1} by ${deskewAngle}°`);
    } catch (e) {
      await showAlert("Deskew Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const runExportImages = async () => {
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    const pages =
      exportRange.trim().toLowerCase() === "all" || !exportRange.trim()
        ? Array.from({ length: doc.numPages }, (_, i) => i)
        : parsePageRange(exportRange, doc.numPages);
    if (!pages.length) {
      await showAlert("Export Images", "Enter valid page numbers to export (e.g. all, 1-3, 5).");
      return;
    }
    const dir = await dialogOpen({ directory: true });
    if (typeof dir !== "string") return;
    setBusy(true);
    try {
      const base = doc.name.replace(/\.pdf$/i, "");
      // Native Rust PDFium parallel export (zero pdf.js, zero base64 IPC)
      let exportedNative: string[] | null = null;
      if (isTauri) {
        let nf = nativeFor(doc.id);
        if (nf instanceof Promise) nf = await nf;
        if (nf === true) {
          try {
            exportedNative = await exportPagesAsImagesNative(doc.id, pages, imgScale, imgFmt, dir, base, 92);
          } catch {
            exportedNative = null;
          }
        }
      }
      if (exportedNative) {
        setMsg(`Exported ${exportedNative.length} page image(s) to ${dir}`);
        return;
      }
      const pairs: [string, string][] = [];
      const pdf = await reg.getPdf();
      for (const i of pages) {
        const pg = await pdf.getPage(i + 1);
        const cv = document.createElement("canvas");
        try {
          await renderPageAtPixelDensity(pg, cv, imgScale);
          const mime = imgFmt === "jpeg" ? "image/jpeg" : "image/png";
          const ext = imgFmt === "jpeg" ? "jpg" : "png";
          pairs.push([`${base}-p${i + 1}.${ext}`, cv.toDataURL(mime, 0.92)]);
        } finally {
          cv.width = 0;
          cv.height = 0;
        }
      }
      const files = await saveExportedImages(pairs, dir);
      setMsg(`Exported ${files.length} page image(s) to ${dir}`);
    } catch (e) {
      await showAlert("Export Images Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const runExportPdfa = async () => {
    const out = await dialogSave({
      defaultPath: `${doc.name.replace(/\.pdf$/i, "")}-pdfa.pdf`,
      filters: [{ name: "PDF/A-2b", extensions: ["pdf"] }],
    });
    if (!out) return;
    setBusy(true);
    try {
      const n = await exportPdfa(docSource(doc), buildSavePayload(doc), out);
      setMsg(`Exported archival PDF/A-2b (${Math.round(n / 1024)} KB) → ${out}`);
    } catch (e) {
      await showAlert("PDF/A Export Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const runConvertImagesOrDxf = async () => {
    const picked = await dialogOpen({
      multiple: true,
      filters: [{ name: "Images or CAD DXF", extensions: ["png", "jpg", "jpeg", "dxf", "xlsx", "pptx", "docx"] }],
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    setBusy(true);
    try {
      const allImgs = paths.every((p) => /\.(png|jpe?g)$/i.test(p));
      if (allImgs) {
        const bytes = await imagesToPdf(paths);
        await useDocStore.getState().openDocument("Images.pdf", bytes);
        setMsg(`Converted ${paths.length} image(s) into a new PDF`);
        onClose();
      } else {
        for (const p of paths) {
          const bytes = await convertToPdf(p);
          const name = (p.split(/[\\/]/).pop() ?? "converted").replace(/\.[^.]+$/, "") + ".pdf";
          await useDocStore.getState().openDocument(name, bytes);
        }
        onClose();
      }
    } catch (e) {
      await showAlert("Conversion Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const runInsertFromFile = async (mode: "insert" | "replace") => {
    const picked = await dialogOpen({ filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (typeof picked !== "string") return;
    setBusy(true);
    let srcPdf: Awaited<ReturnType<typeof loadPdf>> | null = null;
    try {
      let srcCount = 0;
      let srcBytes: ArrayBuffer | null = null;
      if (isTauri) {
        const probe = await pdfProbePageSize({ path: picked });
        srcCount = probe.numPages;
      } else {
        srcBytes = await readFileBytes(picked);
        srcPdf = await loadPdf(srcBytes.slice(0));
        srcCount = srcPdf.numPages;
        closingPdf(srcPdf.destroy().catch(() => void 0));
        srcPdf = null;
      }
      const srcPages = Array.from({ length: srcCount }, (_, i) => i);
      if (!srcPages.length) {
        await showAlert(mode === "insert" ? "Insert Pages" : "Replace Pages", "The selected PDF has no pages.");
        return;
      }
      if (mode === "insert") {
        const rawAt = Number.isFinite(insertAtPage) ? Math.round(insertAtPage) - 1 : doc.currentPage;
        const at = Math.max(0, Math.min(doc.numPages, rawAt));
        const bytes = isTauri
          ? await insertPagesFromPath(docSource(doc), picked, srcPages, at)
          : await insertPages(docSource(doc), srcBytes!, srcPages, at);
        const shift = srcPages.length;
        const to = makeInsertPageMap(at, shift);
        const labels = repagePageLabels(doc.pageLabels, doc.numPages, doc.numPages + shift, to);
        const newId = await useDocStore.getState().replaceBytes(
          doc.id,
          bytes,
          {
            markups: repageMarkups(doc.markups, to),
            calibrations: repageScales(doc.calibrations, to),
            spaces: repageSpaces(doc.spaces, to),
            flags: repageFlags(doc.flags, to),
            guides: repageGuides(doc.guides, to),
            ...(labels.length ? { pageLabels: labels } : {}),
            customColumns: doc.customColumns,
            layers: doc.layers,
            meta: doc.meta,
          },
          { pageMap: pageMapOf(doc.numPages, to) },
        );
        keepUserBookmarks(newId, doc.bookmarks, to);
        setMsg(`Inserted ${shift} page(s) at Page ${at + 1} from ${picked.split(/[\\/]/).pop()}`);
      } else {
        const targets = parsePageRange(replaceRange, doc.numPages);
        if (!targets.length) {
          await showAlert("Replace Pages", "Enter valid page numbers to replace (e.g. 1 or 2-3).");
          return;
        }
        const at = targets[0];
        let finalBytes: ArrayBuffer;
        if (isTauri) {
          finalBytes = await replacePages(docSource(doc), picked, targets, srcPages);
        } else {
          const inserted = await insertPages(docSource(doc), srcBytes!, srcPages, at);
          const delPages = targets.map((p) => p + srcPages.length);
          finalBytes = await pageOp({ bytes: inserted }, { kind: "delete", pages: delPages });
        }
        const to = makeReplacePageMap(targets, srcPages.length);
        const newNumPages = doc.numPages - targets.length + srcPages.length;
        const labels = repagePageLabels(doc.pageLabels, doc.numPages, newNumPages, to);
        const newId = await useDocStore.getState().replaceBytes(
          doc.id,
          finalBytes,
          {
            markups: repageMarkups(doc.markups, to),
            calibrations: repageScales(doc.calibrations, to),
            spaces: repageSpaces(doc.spaces, to),
            flags: repageFlags(doc.flags, to),
            guides: repageGuides(doc.guides, to),
            ...(labels.length ? { pageLabels: labels } : {}),
            customColumns: doc.customColumns,
            layers: doc.layers,
            meta: doc.meta,
          },
          { pageMap: pageMapOf(doc.numPages, to) },
        );
        keepUserBookmarks(newId, doc.bookmarks, to);
        setMsg(`Replaced ${targets.length} page(s) starting at Page ${at + 1} with ${srcPages.length} page(s) from ${picked.split(/[\\/]/).pop()}`);
      }
    } catch (e) {
      await showAlert(mode === "insert" ? "Insert Pages Failed" : "Replace Pages Failed", String(e));
    } finally {
      if (srcPdf) closingPdf(srcPdf.destroy().catch(() => void 0));
      setBusy(false);
    }
  };

  return (
    <Modal title="Optimize, Split, Deskew & Convert" onClose={onClose} wide>
      <div className="form-row" style={{ gap: 4, flexWrap: "wrap", marginBottom: 10 }}>
        {(
          [
            ["reduce", "Reduce Size"],
            ["split", "Split PDF"],
            ["resize", "Resize Pages"],
            ["deskew", "Deskew"],
            ["export", "Export Images / PDF/A"],
            ["insert", "Insert / Convert"],
          ] as const
        ).map(([k, lbl]) => (
          <button key={k} className={`mini-btn ${tab === k ? "active" : ""}`} onClick={() => setTab(k)}>
            {lbl}
          </button>
        ))}
      </div>

      {tab === "reduce" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <label className="prop-row">
            <span className="prop-label">Max Image Dim (px)</span>
            <input type="number" min={400} max={4000} value={maxImgDim} onChange={(e) => setMaxImgDim(Number(e.target.value))} />
          </label>
          <label className="prop-row">
            <span className="prop-label">JPEG Quality (%)</span>
            <input type="number" min={30} max={98} value={jpegQ} onChange={(e) => setJpegQ(Number(e.target.value))} />
          </label>
          <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runReduce()}>
            {busy ? "Optimizing…" : "Reduce File Size Now"}
          </button>
        </div>
      )}

      {tab === "split" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <label className="prop-row">
            <span className="prop-label">Max Pages per File</span>
            <input type="number" min={1} max={doc.numPages} value={splitPages} onChange={(e) => setSplitPages(Number(e.target.value))} />
          </label>
          <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runSplit()}>
            {busy ? "Splitting…" : "Split Document into Folder…"}
          </button>
        </div>
      )}

      {tab === "resize" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <label className="prop-row">
            <span className="prop-label">Pages</span>
            <input value={resRange} onChange={(e) => setResRange(e.target.value)} />
          </label>
          <div className="form-row" style={{ gap: 6 }}>
            <label>Width (pt): <input type="number" value={resW} onChange={(e) => setResW(Number(e.target.value))} style={{ width: 80 }} /></label>
            <label>Height (pt): <input type="number" value={resH} onChange={(e) => setResH(Number(e.target.value))} style={{ width: 80 }} /></label>
            <button className="mini-btn" onClick={() => { setResW(612); setResH(792); }}>Letter</button>
            <button className="mini-btn" onClick={() => { setResW(595); setResH(842); }}>A4</button>
            <button className="mini-btn" onClick={() => { setResW(1728); setResH(2592); }}>ARCH D</button>
          </div>
          <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runResize()}>
            {busy ? "Resizing…" : "Resize & Scale Content"}
          </button>
        </div>
      )}

      {tab === "deskew" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="form-row" style={{ gap: 8 }}>
            <label>Angle (°): <input type="number" step={0.1} value={deskewAngle} onChange={(e) => setDeskewAngle(Number(e.target.value))} style={{ width: 80 }} /></label>
            <button className="btn" onClick={() => void autoDetectSkew()}>Auto-Detect Skew (Page {doc.currentPage + 1})</button>
          </div>
          <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runDeskew()}>
            {busy ? "Deskewing…" : `Apply Deskew to Page ${doc.currentPage + 1}`}
          </button>
        </div>
      )}

      {tab === "export" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <label className="prop-row">
            <span className="prop-label">Pages</span>
            <input value={exportRange} onChange={(e) => setExportRange(e.target.value)} placeholder={`all or e.g. 1-3, 5`} />
          </label>
          <div className="form-row" style={{ gap: 8 }}>
            <select value={imgFmt} onChange={(e) => setImgFmt(e.target.value as "png" | "jpeg")}>
              <option value="png">PNG (lossless)</option>
              <option value="jpeg">JPEG</option>
            </select>
            <label>Scale: <input type="number" step={0.5} min={1} max={4} value={imgScale} onChange={(e) => setImgScale(Number(e.target.value))} style={{ width: 60 }} />×</label>
            <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runExportImages()}>
              Export Pages as Images…
            </button>
          </div>
          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
            <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runExportPdfa()}>
              Export Archival PDF/A-2b…
            </button>
          </div>
        </div>
      )}

      {tab === "insert" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="form-row" style={{ gap: 8 }}>
            <label>Insert before Page: <input type="number" min={1} max={doc.numPages + 1} value={insertAtPage} onChange={(e) => setInsertAtPage(Number(e.target.value))} style={{ width: 64 }} /></label>
            <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runInsertFromFile("insert")}>
              Insert Pages from PDF…
            </button>
          </div>
          <div className="form-row" style={{ gap: 8 }}>
            <label>Replace Pages: <input value={replaceRange} onChange={(e) => setReplaceRange(e.target.value)} style={{ width: 90 }} placeholder="e.g. 2 or 2-4" /></label>
            <button className="btn" disabled={busy || !isTauri} onClick={() => void runInsertFromFile("replace")}>
              Replace Pages from PDF…
            </button>
          </div>
          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
            <button className="btn" disabled={busy || !isTauri} onClick={() => void runConvertImagesOrDxf()}>
              Convert Images / DXF CAD / Office Files to PDF…
            </button>
          </div>
        </div>
      )}

      {msg && <div className="prop-static" style={{ marginTop: 10, color: "var(--accent)" }}>{msg}</div>}
    </Modal>
  );
}

// ---------------- PDF Security & Digital Signatures Dialog ----------------

export function SecurityDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const prefs = useAppStore((s) => s.preferences);
  const setStatus = useAppStore((s) => s.setStatus);
  const dData = useAppStore((s) => s.dialogData) as { tab?: "encrypt" | "sign"; page?: number; rect?: { x: number; y: number; w: number; h: number } } | undefined;

  const [tab, setTab] = useState<"encrypt" | "sign">(dData?.tab ?? "encrypt");
  const [secInfo, setSecInfo] = useState<SecurityInfo | null>(null);
  const [userPw, setUserPw] = useState("");
  const [ownerPw, setOwnerPw] = useState("");
  const [allowPrint, setAllowPrint] = useState(true);
  const [allowModify, setAllowModify] = useState(true);
  const [allowCopy, setAllowCopy] = useState(true);
  const [allowAnnotate, setAllowAnnotate] = useState(true);
  const [allowFillForms, setAllowFillForms] = useState(true);

  const [signerName, setSignerName] = useState(prefs.author || "Engineer");
  const [reason, setReason] = useState("Approved for Construction");
  const [location, setLocation] = useState("");
  const [certPath, setCertPath] = useState("");
  const [certPassword, setCertPassword] = useState("");
  const [selfSigned, setSelfSigned] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!doc || !isTauri) return;
    void checkPdfSecurity(docSource(doc)).then(setSecInfo).catch(() => {});
  }, [doc?.id]);

  if (!doc) return null;

  const runEncrypt = async () => {
    const out = await dialogSave({
      defaultPath: `${doc.name.replace(/\.pdf$/i, "")}-secured.pdf`,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!out) return;
    setBusy(true);
    try {
      await encryptPdf(
        docSource(doc),
        {
          userPassword: userPw,
          ownerPassword: ownerPw || userPw || "owner",
          allowPrint,
          allowModify,
          allowCopy,
          allowAnnotate,
          allowFillForms,
        },
        out,
      );
      setStatus(`Saved encrypted PDF → ${out}`);
      onClose();
    } catch (e) {
      await showAlert("Encrypt PDF Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const runSign = async () => {
    const out = await dialogSave({
      defaultPath: `${doc.name.replace(/\.pdf$/i, "")}-signed.pdf`,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!out) return;
    setBusy(true);
    try {
      const page = dData?.page ?? doc.currentPage;
      const sz = doc.pageSizes[page] ?? { w: 612, h: 792 };
      const rect = dData?.rect ?? { x: Math.max(36, sz.w - 236), y: Math.max(36, sz.h - 100), w: 200, h: 64 };
      const bytes = await signPdf(
        docSource(doc),
        {
          page,
          rect,
          signerName,
          reason,
          location,
          certPath: selfSigned ? undefined : certPath || undefined,
          certPassword: selfSigned ? undefined : certPassword || undefined,
          selfSigned,
        },
        out,
      );
      const newId = await useDocStore.getState().replaceBytes(doc.id, bytes, liveDocPatch(doc));
      keepUserBookmarks(newId, doc.bookmarks);
      setStatus(`Digitally signed PDF (PKCS#7 /ByteRange) → ${out}`);
      onClose();
    } catch (e) {
      await showAlert("Digital Signature Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="PDF Security & Digital Signatures" onClose={onClose} wide>
      <div className="form-row" style={{ gap: 6, marginBottom: 10 }}>
        <button className={`btn ${tab === "encrypt" ? "primary" : ""}`} onClick={() => setTab("encrypt")}>
          Password &amp; Permissions
        </button>
        <button className={`btn ${tab === "sign" ? "primary" : ""}`} onClick={() => setTab("sign")}>
          Sign &amp; Seal (X.509 PKCS#7)
        </button>
      </div>

      {tab === "encrypt" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {secInfo && (
            <div className="prop-static">
              Current status: <b>{secInfo.encrypted ? `Encrypted (V${secInfo.encryptionVersion})` : "Unencrypted"}</b>
            </div>
          )}
          <label className="prop-row">
            <span className="prop-label">Open Password (User)</span>
            <input type="password" value={userPw} onChange={(e) => setUserPw(e.target.value)} placeholder="Optional password to open" />
          </label>
          <label className="prop-row">
            <span className="prop-label">Permissions Password</span>
            <input type="password" value={ownerPw} onChange={(e) => setOwnerPw(e.target.value)} placeholder="Owner password" />
          </label>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 12 }}>
            <label><input type="checkbox" checked={allowPrint} onChange={(e) => setAllowPrint(e.target.checked)} /> Allow Print</label>
            <label><input type="checkbox" checked={allowModify} onChange={(e) => setAllowModify(e.target.checked)} /> Allow Modify</label>
            <label><input type="checkbox" checked={allowCopy} onChange={(e) => setAllowCopy(e.target.checked)} /> Allow Copy</label>
            <label><input type="checkbox" checked={allowAnnotate} onChange={(e) => setAllowAnnotate(e.target.checked)} /> Allow Markups</label>
            <label><input type="checkbox" checked={allowFillForms} onChange={(e) => setAllowFillForms(e.target.checked)} /> Allow Forms</label>
          </div>
          <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runEncrypt()}>
            {busy ? "Encrypting…" : "Save Encrypted PDF…"}
          </button>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <label className="prop-row"><span className="prop-label">Signer Name</span><input value={signerName} onChange={(e) => setSignerName(e.target.value)} /></label>
          <label className="prop-row"><span className="prop-label">Reason</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <label className="prop-row"><span className="prop-label">Location</span><input value={location} onChange={(e) => setLocation(e.target.value)} /></label>
          <label style={{ fontSize: 12 }}>
            <input type="checkbox" checked={selfSigned} onChange={(e) => setSelfSigned(e.target.checked)} /> Generate self-signed X.509 certificate (via OpenSSL)
          </label>
          {!selfSigned && (
            <>
              <div className="form-row" style={{ gap: 6 }}>
                <button
                  className="btn"
                  onClick={async () => {
                    const p = await dialogOpen({ filters: [{ name: "PKCS#12 / PEM", extensions: ["p12", "pfx", "pem"] }] });
                    if (typeof p === "string") setCertPath(p);
                  }}
                >
                  Choose Certificate (.p12/.pfx)…
                </button>
                <span style={{ fontSize: 11 }}>{certPath.split(/[\\/]/).pop()}</span>
              </div>
              <label className="prop-row">
                <span className="prop-label">Cert Password</span>
                <input type="password" value={certPassword} onChange={(e) => setCertPassword(e.target.value)} />
              </label>
            </>
          )}
          <button className="btn primary" disabled={busy || !isTauri} onClick={() => void runSign()}>
            {busy ? "Signing…" : "Sign & Save PDF…"}
          </button>
        </div>
      )}
    </Modal>
  );
}

// ---------------- Typed & Formula Custom Columns Manager ----------------

export function CustomColumnsDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const [name, setName] = useState("");
  const [type, setType] = useState<CustomColumnType>("number");
  const [formula, setFormula] = useState("Area * [Unit Cost]");
  const [currencySymbol, setCurrencySymbol] = useState("$");
  const [choicesRaw, setChoicesRaw] = useState("Standard=10, Premium=25, Heavy Duty=40");

  if (!doc) return null;

  const cols = resolveCustomColumns(doc.customColumns, doc.customColumnDefs);

  const add = () => {
    const clean = name.trim();
    if (!clean || cols.some((c) => c.name === clean)) return;
    const def: CustomColumnDef = {
      id: uid(),
      name: clean,
      type,
      currencySymbol: type === "currency" || type === "formula" ? currencySymbol : undefined,
      formula: type === "formula" ? formula : undefined,
      choices:
        type === "choice"
          ? choicesRaw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
              .map((tok) => {
                const [label, num] = tok.split("=").map((x) => x.trim());
                const v = num ? parseFloat(num) : NaN;
                return { label, ...(isFinite(v) ? { numericValue: v } : {}) };
              })
          : undefined,
      includeInTotals: ["number", "currency", "formula", "checkbox", "choice"].includes(type),
    };
    useDocStore.getState().updateDoc(doc.id, {
      customColumnDefs: [...cols, def],
      customColumns: [...new Set([...doc.customColumns, clean])],
      dirty: true,
    });
    setName("");
  };

  const remove = (col: CustomColumnDef) => {
    useDocStore.getState().updateDoc(doc.id, {
      customColumnDefs: cols.filter((c) => c.id !== col.id),
      customColumns: doc.customColumns.filter((n) => n !== col.name),
      dirty: true,
    });
  };

  const sampleTest =
    type === "formula"
      ? evaluateFormula(formula, { area: 100, length: 40, volume: 25, wallarea: 320, count: 5, depth: 8, "unit cost": 12.5 })
      : null;

  return (
    <Modal title="Manage Typed & Formula Custom Columns" onClose={onClose} wide>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="form-row" style={{ gap: 6 }}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Column name (e.g. Unit Cost, Total Cost)" style={{ flex: 1 }} />
          <select value={type} onChange={(e) => setType(e.target.value as CustomColumnType)}>
            <option value="text">Text</option>
            <option value="number">Number</option>
            <option value="currency">Currency</option>
            <option value="date">Date</option>
            <option value="checkbox">Checkbox</option>
            <option value="choice">Choice Dropdown</option>
            <option value="formula">Formula</option>
          </select>
          {(type === "currency" || type === "formula") && (
            <input value={currencySymbol} onChange={(e) => setCurrencySymbol(e.target.value)} style={{ width: 42 }} title="Currency symbol (leave blank for plain number)" />
          )}
          <button className="btn primary" onClick={add}>+ Add</button>
        </div>
        {type === "choice" && (
          <label className="prop-row">
            <span className="prop-label">Choices</span>
            <input value={choicesRaw} onChange={(e) => setChoicesRaw(e.target.value)} placeholder="Option A=10, Option B=20" />
          </label>
        )}
        {type === "formula" && (
          <>
            <label className="prop-row">
              <span className="prop-label">Formula</span>
              <input value={formula} onChange={(e) => setFormula(e.target.value)} placeholder="Area * [Unit Cost]" />
            </label>
            <div style={{ fontSize: 11, opacity: 0.75 }}>
              Variables: <code>Area</code>, <code>Length</code>, <code>Volume</code>, <code>WallArea</code>, <code>Count</code>, <code>Depth</code>, <code>Slope</code>, <code>[Other Column]</code>. Functions: <code>IF</code>, <code>ROUND</code>, <code>CEIL</code>, <code>FLOOR</code>, <code>MIN</code>, <code>MAX</code>.
              {sampleTest != null && (
                <span> · Sample check: <b>{Number.isFinite(sampleTest) ? sampleTest.toFixed(2) : "Invalid formula"}</b></span>
              )}
            </div>
          </>
        )}
        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8 }}>
          {cols.length === 0 ? (
            <div className="panel-empty">No custom columns yet.</div>
          ) : (
            cols.map((c, idx) => (
              <div key={c.id || `${c.name}-${idx}`} className="cal-row" style={{ fontSize: 12 }}>
                <span>
                  <b>{c.name}</b> ({c.type}) {c.formula ? <code>= {c.formula}</code> : ""}
                </span>
                <button className="mini-btn" onClick={() => remove(c)}>×</button>
              </div>
            ))
          )}
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Custom Status Sets Manager ----------------

export function StatusSetsDialog({ onClose }: { onClose: () => void }) {
  const prefs = useAppStore((s) => s.preferences);
  const setPrefs = useAppStore((s) => s.setPreferences);
  const sets: StatusSet[] = prefs.statusSets?.length ? prefs.statusSets : DEFAULT_STATUS_SETS;
  const [setName, setSetName] = useState("");
  const [statusesRaw, setStatusesRaw] = useState("Open, In Progress, Resolved, Verified");

  const addSet = () => {
    if (!setName.trim()) return;
    const palette = ["#ef4444", "#f59e0b", "#3b82f6", "#16a34a", "#8b5cf6", "#0ea5e9"];
    const next: StatusSet = {
      id: uid(),
      name: setName.trim(),
      statuses: statusesRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((name, i) => ({ name, color: palette[i % palette.length] })),
    };
    setPrefs({ statusSets: [...sets, next] });
    setSetName("");
  };

  return (
    <Modal title="Custom Status Sets" onClose={onClose}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {sets.map((s) => (
          <div key={s.id} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: 8, fontSize: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>{s.name}</strong>
              {sets.length > 1 && (
                <button className="mini-btn" onClick={() => setPrefs({ statusSets: sets.filter((x) => x.id !== s.id) })}>×</button>
              )}
            </div>
            <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 4 }}>
              {s.statuses.map((o) => (
                <span key={o.name} style={{ fontSize: 11, padding: "1px 6px", borderRadius: 10, border: `1px solid ${o.color}`, color: o.color }}>
                  {o.name}
                </span>
              ))}
            </div>
          </div>
        ))}
        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
          <input value={setName} onChange={(e) => setSetName(e.target.value)} placeholder="New Status Set name (e.g. Submittal)" />
          <input value={statusesRaw} onChange={(e) => setStatusesRaw(e.target.value)} placeholder="Comma-separated status names" />
          <button className="btn primary" onClick={addSet}>+ Add Status Set</button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Scripting / Macros & Local REST / MCP API ----------------

export function MacroDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const customMacros = useAppStore((s) => s.customMacros);
  const saveCustomMacro = useAppStore((s) => s.saveCustomMacro);
  const setStatus = useAppStore((s) => s.setStatus);

  const [name, setName] = useState("My Macro");
  const [script, setScript] = useState(BUILTIN_MACROS[0].script);
  const [log, setLog] = useState("");
  const [busy, setBusy] = useState(false);
  const [apiInfo, setApiInfo] = useState<{ running: boolean; url?: string; token?: string }>({ running: false });

  useEffect(() => {
    if (isTauri) void localApiStatus().then(setApiInfo).catch(() => {});
  }, []);

  const parsed = parseMacroScript(script);

  const runScript = async () => {
    if (!doc || parsed.errors.length > 0) return;
    setBusy(true);
    const out: string[] = [];
    try {
      for (const cmd of parsed.commands) {
        const cur = useDocStore.getState().active();
        if (!cur) break;
        switch (cmd.name) {
          case "colorprocess": {
            const rawMode = String(cmd.args[0] ?? "grayscale").toLowerCase();
            const mode = (rawMode === "bw" || rawMode === "blackwhite" || rawMode === "blackandwhite" ? "blackAndWhite" : rawMode === "colorize" ? "colorize" : "grayscale") as "grayscale" | "blackAndWhite" | "colorize";
            if (isTauri) {
              const { bytes } = await colorProcess(docSource(cur), Array.from({ length: cur.numPages }, (_, i) => i), { mode });
              const newId = await useDocStore.getState().replaceBytes(cur.id, bytes, liveDocPatch(cur));
              keepUserBookmarks(newId, cur.bookmarks);
            }
            out.push(`✓ ColorProcess("${mode}")`);
            break;
          }
          case "rotatepages": {
            const angle = Number(cmd.args[0] ?? 90);
            if (isTauri) {
              const bytes = await pageOp(docSource(cur), { kind: "rotate", pages: Array.from({ length: cur.numPages }, (_, i) => i), angle });
              const newId = await useDocStore.getState().replaceBytes(cur.id, bytes, liveDocPatch(cur));
              keepUserBookmarks(newId, cur.bookmarks);
            }
            out.push(`✓ RotatePages(${angle})`);
            break;
          }
          case "stamp": {
            const raw = String(cmd.args[0] ?? "STAMP");
            const txt = expandStampTokens(raw, {
              user: useAppStore.getState().preferences.author,
              fileName: cur.name,
              page: cur.currentPage + 1,
              totalPages: cur.numPages,
            });
            const now = Date.now();
            useDocStore.getState().addMarkup(cur.id, {
              id: uid(),
              type: "stamp",
              page: cur.currentPage,
              points: [{ x: 40, y: 40 }],
              width: Math.max(120, txt.length * 8 + 24),
              height: 36,
              text: txt,
              subject: "Macro Stamp",
              author: useAppStore.getState().preferences.author,
              createdAt: now,
              modifiedAt: now,
              color: "#dc2626",
              opacity: 1,
              lineWidth: 2,
              lineStyle: "solid",
              fontSize: 12,
              fontFamily: "Helvetica",
              bold: true,
              italic: false,
              align: "center",
              rotation: 0,
              layer: "Default",
              status: "",
              locked: false,
              label: "",
              custom: {},
              arrowStart: false,
              arrowEnd: false,
            });
            out.push(`✓ Stamp("${txt}")`);
            break;
          }
          case "flatten":
            if (cur.markups.length) await flattenMarkups(cur.id, cur.markups.map((m) => m.id));
            out.push(`✓ Flatten()`);
            break;
          case "unflatten": {
            const n = await unflattenDocMarkups(cur.id);
            out.push(`✓ Unflatten() (${n} restored)`);
            break;
          }
          case "reducefilesize": {
            if (isTauri) {
              const r = await reduceFileSize(docSource(cur));
              if (r.bytes?.byteLength) {
                const newId = await useDocStore.getState().replaceBytes(cur.id, r.bytes, liveDocPatch(cur));
                keepUserBookmarks(newId, cur.bookmarks);
              }
            }
            out.push(`✓ ReduceFileSize()`);
            break;
          }
          case "applyredactions":
            await applyDocumentRedactions();
            out.push(`✓ ApplyRedactions()`);
            break;
          case "exportsummary": {
            const fmt = String(cmd.args[0] ?? "csv") as "csv" | "xml" | "json" | "xlsx";
            await exportMarkupsList(fmt);
            out.push(`✓ ExportSummary("${fmt}")`);
            break;
          }
          case "setstatus": {
            const st = String(cmd.args[0] ?? "Approved");
            useDocStore.getState().updateMarkups(cur.id, cur.markups.map((m) => m.id), (m) => ({ ...m, status: st }));
            out.push(`✓ SetStatus("${st}")`);
            break;
          }
          case "lockall":
            useDocStore.getState().updateMarkups(cur.id, cur.markups.map((m) => m.id), (m) => ({ ...m, locked: true }));
            out.push(`✓ LockAll()`);
            break;
          case "unlockall":
            useDocStore.getState().updateMarkups(cur.id, cur.markups.map((m) => m.id), (m) => ({ ...m, locked: false }));
            out.push(`✓ UnlockAll()`);
            break;
        }
      }
      setLog(out.join("\n"));
      setStatus(`Macro finished (${out.length} commands)`);
    } catch (e) {
      setLog([...out, `✗ Error: ${e}`].join("\n"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Scripts, Macros & Local Automation API (REST / MCP)" onClose={onClose} wide>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="form-row" style={{ gap: 6, flexWrap: "wrap" }}>
          <select
            onChange={(e) => {
              const found = [...BUILTIN_MACROS, ...customMacros].find((m) => m.id === e.target.value);
              if (found) {
                setName(found.name);
                setScript(found.script);
              }
            }}
          >
            <option value="">Load preset macro…</option>
            {[...BUILTIN_MACROS, ...customMacros].map((m) => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </select>
          <input value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 1 }} placeholder="Macro name" />
          <button className="btn" onClick={() => saveCustomMacro({ id: uid(), name, script })}>Save Preset</button>
        </div>
        <textarea
          rows={6}
          value={script}
          onChange={(e) => setScript(e.target.value)}
          style={{ fontFamily: "monospace", fontSize: 12, width: "100%", boxSizing: "border-box" }}
        />
        {parsed.errors.length > 0 && (
          <div style={{ color: "#dc2626", fontSize: 11 }}>{parsed.errors.join(" · ")}</div>
        )}
        <div className="form-row" style={{ gap: 8 }}>
          <button className="btn primary" disabled={busy || !doc || parsed.errors.length > 0} onClick={() => void runScript()}>
            {busy ? "Running…" : `Run Macro (${parsed.commands.length} steps)`}
          </button>
        </div>
        {log && <pre className="batch-log">{log}</pre>}

        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
          <strong style={{ fontSize: 12 }}>Local REST &amp; MCP JSON-RPC Bridge (localhost only)</strong>
          <div style={{ fontSize: 11, opacity: 0.75, margin: "4px 0" }}>
            Exposes <code>/health</code>, <code>/api/pdf/info</code>, <code>/api/pdf/reduce</code>, <code>/api/pdf/batch</code>, and <code>POST /mcp</code> (Model Context Protocol JSON-RPC) with Bearer token auth.
          </div>
          {apiInfo.running ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11 }}>
              <div style={{ color: "#16a34a" }}>● Running at <code>{apiInfo.url}</code></div>
              <div>Bearer Token: <code>{apiInfo.token}</code></div>
              <button
                className="mini-btn"
                style={{ alignSelf: "flex-start" }}
                onClick={async () => {
                  await stopLocalApi();
                  setApiInfo({ running: false });
                }}
              >
                Stop Local API
              </button>
            </div>
          ) : (
            <button
              className="btn"
              disabled={!isTauri}
              onClick={async () => {
                const res = await startLocalApi();
                setApiInfo(res);
              }}
            >
              Start Local REST / MCP API
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Multi-Language OCR Dialog ----------------

export function OcrDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const prefs = useAppStore((s) => s.preferences);
  const setPrefs = useAppStore((s) => s.setPreferences);
  const [range, setRange] = useState("all");
  const [lang, setLang] = useState(prefs.ocrLanguage || "eng");
  const [skipExisting, setSkipExisting] = useState(true);
  const [busy, setBusy] = useState(false);

  if (!doc) return null;

  const run = async () => {
    const pages =
      range.trim().toLowerCase() === "all"
        ? Array.from({ length: doc.numPages }, (_, i) => i)
        : parsePageRange(range, doc.numPages);
    if (!pages.length) return;
    setPrefs({ ocrLanguage: lang });
    setBusy(true);
    onClose();
    await runOcrOn(doc, pages, skipExisting, lang);
  };

  return (
    <Modal title="Multi-Language OCR" onClose={onClose}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <label className="prop-row">
          <span className="prop-label">Language</span>
          <select value={lang} onChange={(e) => setLang(e.target.value)}>
            {OCR_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>{l.label}</option>
            ))}
          </select>
        </label>
        <label className="prop-row">
          <span className="prop-label">Pages</span>
          <input value={range} onChange={(e) => setRange(e.target.value)} placeholder="all or 1-3,5" />
        </label>
        <label style={{ fontSize: 12 }}>
          <input type="checkbox" checked={skipExisting} onChange={(e) => setSkipExisting(e.target.checked)} /> Skip pages that already contain selectable text
        </label>
        <div className="form-row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={() => void run()}>Run OCR</button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Dynamic & Image Stamp Picker Dialog ----------------

export function StampPickerDialog({ onClose }: { onClose: () => void }) {
  const customStamps = useAppStore((s) => s.customStamps);
  const addCustomStamp = useAppStore((s) => s.addCustomStamp);
  const deleteCustomStamp = useAppStore((s) => s.deleteCustomStamp);
  const setPendingStampTemplate = useAppStore((s) => s.setPendingStampTemplate);
  const setTool = useAppStore((s) => s.setTool);

  const [newName, setNewName] = useState("");
  const [newText, setNewText] = useState("APPROVED BY &[Prompt:Reviewer] — &[Date]");
  const [newColor, setNewColor] = useState("#15803d");
  const [, setPreviewTick] = useState(0);

  const all = [...BUILTIN_STAMPS, ...customStamps];

  const pick = (tpl: StampTemplate) => {
    setPendingStampTemplate(tpl);
    setTool("stamp");
    onClose();
  };

  const addImageOrPdfStamp = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,application/pdf,.pdf";
    input.onchange = () => {
      const f = input.files?.[0];
      if (!f) return;
      const stem = f.name.replace(/\.[^.]+$/, "");
      const isPdf = f.type === "application/pdf" || /\.pdf$/i.test(f.name);
      if (isPdf) {
        const reader = new FileReader();
        reader.onload = async () => {
          const buf = reader.result as ArrayBuffer;
          if (!buf) return;
          const bytes = new Uint8Array(buf);
          let bin = "";
          const CHUNK = 0x8000;
          for (let i = 0; i < bytes.length; i += CHUNK) {
            bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
          }
          const dataUrl = `data:application/pdf;base64,${btoa(bin)}`;
          let w = 180;
          let h = 72;
          let pdf: Awaited<ReturnType<typeof loadPdf>> | null = null;
          try {
            let pw = 0;
            let ph = 0;
            if (isTauri) {
              const probe = await pdfProbePageSize({ bytes: buf }, 0);
              pw = probe.width;
              ph = probe.height;
            } else {
              pdf = await loadPdf(buf);
              const page = await pdf.getPage(1);
              const vp = page.getViewport({ scale: 1 });
              pw = vp.width;
              ph = vp.height;
            }
            if (pw > 0 && ph > 0) {
              const maxDim = Math.max(pw, ph);
              const s = maxDim > 500 ? 500 / maxDim : 1;
              w = Math.max(12, Math.round(pw * s * 10) / 10);
              h = Math.max(12, Math.round(ph * s * 10) / 10);
            }
          } catch {
            /* keep fallback size */
          } finally {
            if (pdf) closingPdf(pdf.destroy().catch(() => void 0));
          }
          const tpl: StampTemplate = {
            id: uid(),
            name: stem,
            kind: "pdf",
            imageData: dataUrl,
            color: "#1e293b",
            width: w,
            height: h,
          };
          addCustomStamp(tpl);
          pick(tpl);
        };
        reader.readAsArrayBuffer(f);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        const img = new Image();
        const finalize = (w: number, h: number) => {
          const tpl: StampTemplate = {
            id: uid(),
            name: stem,
            kind: "image",
            imageData: dataUrl,
            color: "#1e293b",
            width: w,
            height: h,
          };
          addCustomStamp(tpl);
          pick(tpl);
        };
        img.onload = () => {
          const nw = img.naturalWidth || 140;
          const nh = img.naturalHeight || 60;
          const scale = Math.min(180 / Math.max(nw, nh), 1);
          finalize(Math.max(16, Math.round(nw * scale)), Math.max(16, Math.round(nh * scale)));
        };
        img.onerror = () => finalize(140, 60);
        img.src = dataUrl;
      };
      reader.readAsDataURL(f);
    };
    input.click();
  };

  return (
    <Modal title="Stamps (Text, Dynamic, Image & Vector PDF)" onClose={onClose} wide>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, maxHeight: 240, overflowY: "auto", marginBottom: 10 }}>
        {all.map((t) => {
          const isPdfTpl = (t.kind === "pdf" || t.imageData?.startsWith("data:application/pdf")) && !!t.imageData;
          const previewSrc = isPdfTpl && t.imageData
            ? snapshotPreview(t.imageData, 2, () => setPreviewTick((n) => n + 1))
            : t.kind === "image"
              ? t.imageData
              : null;
          return (
          <div
            key={t.id}
            style={{
              border: `1.5px solid ${t.color}`,
              borderRadius: 6,
              padding: "6px 8px",
              cursor: "pointer",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 6,
            }}
            onClick={() => pick(t)}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 12, color: t.color }}>{t.name}</div>
              {previewSrc ? (
                <img src={previewSrc} alt={t.name} style={{ maxHeight: 32, maxWidth: 160, marginTop: 2, objectFit: "contain" }} />
              ) : isPdfTpl ? (
                <div style={{ fontSize: 10, opacity: 0.65 }}>PDF stamp…</div>
              ) : (
                <div style={{ fontSize: 10, opacity: 0.75, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {t.text}
                </div>
              )}
            </div>
            {customStamps.some((x) => x.id === t.id) && (
              <button className="mini-btn" onClick={(e) => { e.stopPropagation(); deleteCustomStamp(t.id); }}>×</button>
            )}
          </div>
          );
        })}
      </div>
      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
        <strong style={{ fontSize: 12 }}>Create Dynamic, Image, or Vector PDF Stamp</strong>
        <div className="form-row" style={{ gap: 6 }}>
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Stamp name" style={{ width: 140 }} />
          <input value={newText} onChange={(e) => setNewText(e.target.value)} placeholder="Text with &[Date] &[User] &[Prompt:Field]" style={{ flex: 1 }} />
          <input type="color" value={newColor} onChange={(e) => setNewColor(e.target.value)} />
          <button
            className="btn primary"
            onClick={() => {
              if (!newName.trim() || !newText.trim()) return;
              const tpl: StampTemplate = { id: uid(), name: newName.trim(), kind: "dynamic", text: newText.trim(), color: newColor };
              addCustomStamp(tpl);
              setNewName("");
            }}
          >
            + Save
          </button>
          <button className="btn" onClick={addImageOrPdfStamp}>+ Image / PDF Stamp…</button>
        </div>
        <div style={{ fontSize: 10, opacity: 0.7 }}>
          Dynamic tokens: <code>&amp;[Date]</code>, <code>&amp;[Time]</code>, <code>&amp;[User]</code>, <code>&amp;[File]</code>, <code>&amp;[Page]</code>, <code>&amp;[Pages]</code>, <code>&amp;[Prompt:Label]</code> · Supports vector <code>.pdf</code> stamp files
        </div>
      </div>
    </Modal>
  );
}
