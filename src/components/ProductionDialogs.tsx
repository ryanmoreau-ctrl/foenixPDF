import React, { useEffect, useState } from "react";
import { open as dialogOpen, save as dialogSave } from "@tauri-apps/plugin-dialog";
import { Modal } from "./Modal";
import { buildSavePayload, docRegistry, docSource, useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import {
  createOverlayPdf,
  isTauri,
  listFlattenedMarkups,
  listPrinters,
  preparePrintPdf,
  printPdfFile,
  readFileBytes,
  savePdf,
  slipSheetSmart,
  slipSheetSmartAuto,
  type PrintJobOptions,
} from "../core/commands";
import { parsePageRange } from "../core/pageRange";
import { formatPagesSpec } from "../core/thumbnails";
import { showAlert } from "../core/ask";
import { unflattenDocMarkups } from "../core/flatten";
import {
  buildPixelAlignmentTransform,
  compareCanvasesAndCluster,
  compareDocumentNative,
  comparePagesNative,
  createOverlayPdfNative,
  diffRegionsToCloudMarkups,
  overlayTintPageNative,
  tintCanvasToDataUrl,
} from "../core/compare";
import { clampedPixelDensity, loadPdf, renderPageAtPixelDensity } from "../core/pdfjs";
import { bookmarksFromLabels, extractRegionText, runAutoMark, type AutoMarkRegion } from "../core/automark";
import { batchLinksToMarkups, buildBatchLinkTargets, findBatchLinks, type BatchLinkMatch } from "../core/batchLink";
import { uid } from "../core/id";
import type { Markup, Point } from "../types";

const PAPER_SIZES: { id: string; label: string; size: [number, number] }[] = [
  { id: "letter", label: "Letter (8.5 × 11 in)", size: [612, 792] },
  { id: "letter-l", label: "Letter Landscape (11 × 8.5 in)", size: [792, 612] },
  { id: "tabloid", label: "Tabloid / Ledger (11 × 17 in)", size: [792, 1224] },
  { id: "a4", label: "A4 (210 × 297 mm)", size: [595.28, 841.89] },
  { id: "a3", label: "A3 (297 × 420 mm)", size: [841.89, 1190.55] },
  { id: "archd", label: "ARCH D (24 × 36 in)", size: [1728, 2592] },
  { id: "arche", label: "ARCH E (36 × 48 in)", size: [2592, 3456] },
];

// ---------------- Production Vector Print Dialog ----------------

export function PrintDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const setStatus = useAppStore((s) => s.setStatus);
  const dData = useAppStore((s) => s.dialogData) as
    | { cropRect?: [number, number, number, number]; cropPage?: number; pages?: number[] }
    | undefined;
  const [printers, setPrinters] = useState<string[]>([]);
  const [printer, setPrinter] = useState("");
  const [copies, setCopies] = useState(1);
  const [markupMode, setMarkupMode] = useState<PrintJobOptions["markupMode"]>("with_markups");
  const [rangeMode, setRangeMode] = useState<"all" | "current" | "view" | "window" | "custom">(
    dData?.cropRect ? "window" : dData?.pages?.length ? "custom" : "all",
  );
  const [customRange, setCustomRange] = useState(
    dData?.pages?.length ? formatPagesSpec(dData.pages) : doc ? `1-${doc.numPages}` : "1",
  );
  const [windowRect, setWindowRect] = useState<[number, number, number, number] | undefined>(dData?.cropRect);
  const [windowPage, setWindowPage] = useState<number>(dData?.cropPage ?? doc?.currentPage ?? 0);
  const [scaleMode, setScaleMode] = useState<PrintJobOptions["scaleMode"]>("actual");
  const [customScalePct, setCustomScalePct] = useState(100);
  const [paperId, setPaperId] = useState("letter");
  const [tileOverlap, setTileOverlap] = useState(18);
  const [tileMarks, setTileMarks] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void listPrinters().then((list) => {
      setPrinters(list);
      if (list[0]) setPrinter(list[0]);
    });
  }, []);

  if (!doc) return null;

  /** Compute the currently visible PDF view-space rect on the active page (for "Current View" print). */
  const currentViewRect = (): [number, number, number, number] | undefined => {
    const pv = document.querySelector<HTMLElement>(`.page-shell[data-page="${doc.currentPage}"] .page-view`);
    const scroller = pv?.closest<HTMLElement>(".viewport-scroll");
    if (!pv || !scroller) return undefined;
    const pr = pv.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    const rawSize = doc.pageSizes[doc.currentPage] ?? { w: 612, h: 792 };
    const rot = doc.pageRotations[doc.currentPage] ?? 0;
    const dispW = rot % 180 ? rawSize.h : rawSize.w;
    const dispH = rot % 180 ? rawSize.w : rawSize.h;
    if (pr.width <= 0 || pr.height <= 0) return undefined;
    const sx = dispW / pr.width;
    const sy = dispH / pr.height;
    const x0 = Math.max(0, (sr.left - pr.left) * sx);
    const y0 = Math.max(0, (sr.top - pr.top) * sy);
    const x1 = Math.min(dispW, (sr.right - pr.left) * sx);
    const y1 = Math.min(dispH, (sr.bottom - pr.top) * sy);
    if (x1 - x0 < 8 || y1 - y0 < 8) return undefined;
    return [x0, y0, x1, y1];
  };

  const pickPrintWindow = () => {
    onClose();
    useAppStore.getState().startRegionPick({
      purpose: "printWindow",
      label: "Print Window: drag a rectangle over the area to print",
      onPicked: (page, rect) => {
        useAppStore.getState().openDialog("print", {
          cropPage: page,
          cropRect: [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h],
        });
      },
    });
  };

  const buildOpts = (): PrintJobOptions => {
    const pages =
      rangeMode === "all"
        ? Array.from({ length: doc.numPages }, (_, i) => i)
        : rangeMode === "current" || rangeMode === "view"
          ? [doc.currentPage]
          : rangeMode === "window"
            ? [windowPage]
            : parsePageRange(customRange, doc.numPages);
    const paper = PAPER_SIZES.find((p) => p.id === paperId)?.size ?? [612, 792];
    const cropViewRect =
      rangeMode === "window"
        ? windowRect
        : rangeMode === "view"
          ? currentViewRect()
          : undefined;
    return {
      markupMode,
      pages: pages.length ? pages : [doc.currentPage],
      scaleMode,
      scaleFactor: scaleMode === "custom" || scaleMode === "poster" ? Math.max(0.05, customScalePct / 100) : 1,
      paperSize: paper,
      tileOverlap,
      tileMarks,
      cropViewRect,
      payload: markupMode === "document_only" ? undefined : buildSavePayload(doc),
    };
  };

  const handlePrint = async () => {
    setBusy(true);
    try {
      setStatus("Preparing vector print job…");
      const msg = await printPdfFile(docSource(doc), buildOpts(), printer || undefined, copies);
      setStatus(msg || "Sent print job");
      onClose();
    } catch (e) {
      await showAlert("Print Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSavePdf = async () => {
    const out = await dialogSave({
      defaultPath: `${doc.name.replace(/\.pdf$/i, "")}-print.pdf`,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!out) return;
    setBusy(true);
    try {
      setStatus("Building vector print PDF…");
      await preparePrintPdf(docSource(doc), buildOpts(), out);
      setStatus(`Saved print-ready PDF → ${out}`);
      onClose();
    } catch (e) {
      await showAlert("Export Print PDF Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Print (Vector Production Output)" onClose={onClose} wide>
      <div className="prefs-grid">
        <fieldset>
          <legend>Printer &amp; Content</legend>
          <label className="prop-row">
            <span className="prop-label">Printer</span>
            <select value={printer} onChange={(e) => setPrinter(e.target.value)}>
              <option value="">System Default</option>
              {printers.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          </label>
          <label className="prop-row">
            <span className="prop-label">Copies</span>
            <input type="number" min={1} max={99} value={copies} onChange={(e) => setCopies(Math.max(1, Number(e.target.value)))} />
          </label>
          <label className="prop-row">
            <span className="prop-label">Print What</span>
            <select value={markupMode} onChange={(e) => setMarkupMode(e.target.value as PrintJobOptions["markupMode"])}>
              <option value="with_markups">Document &amp; Markups (vector)</option>
              <option value="document_only">Document Only (hide markups)</option>
              <option value="markups_only">Markups Only</option>
            </select>
          </label>
          <label className="prop-row">
            <span className="prop-label">Pages / Area</span>
            <select value={rangeMode} onChange={(e) => setRangeMode(e.target.value as "all" | "current" | "view" | "window" | "custom")}>
              <option value="all">All Pages (1–{doc.numPages})</option>
              <option value="current">Current Page ({doc.currentPage + 1})</option>
              <option value="view">Current View (Visible Viewport)</option>
              <option value="window">Selection Window…</option>
              <option value="custom">Custom Page Range</option>
            </select>
          </label>
          {rangeMode === "window" && (
            <div className="form-row" style={{ gap: 6, marginTop: 4 }}>
              <button className="btn" onClick={pickPrintWindow}>Pick Window on Sheet…</button>
              <span style={{ fontSize: 11, opacity: 0.8 }}>
                {windowRect
                  ? `p.${windowPage + 1}: ${Math.round(windowRect[2] - windowRect[0])}×${Math.round(windowRect[3] - windowRect[1])} pt`
                  : "(no window picked)"}
              </span>
            </div>
          )}
          {rangeMode === "custom" && (
            <label className="prop-row">
              <span className="prop-label">Range</span>
              <input value={customRange} onChange={(e) => setCustomRange(e.target.value)} placeholder="e.g. 1-3, 5" />
            </label>
          )}
        </fieldset>

        <fieldset>
          <legend>Scale &amp; Poster Tiling</legend>
          <label className="prop-row">
            <span className="prop-label">Scale Mode</span>
            <select value={scaleMode} onChange={(e) => setScaleMode(e.target.value as PrintJobOptions["scaleMode"])}>
              <option value="actual">Actual Size (100% — Exact Scale)</option>
              <option value="fit">Fit to Paper</option>
              <option value="custom">Custom Scale %</option>
              <option value="poster">Poster / Tiled (Large Sheet → Small Paper)</option>
            </select>
          </label>
          {(scaleMode === "custom" || scaleMode === "poster") && (
            <label className="prop-row">
              <span className="prop-label">Scale (%)</span>
              <input type="number" min={5} max={800} value={customScalePct} onChange={(e) => setCustomScalePct(Number(e.target.value))} />
            </label>
          )}
          {(scaleMode === "fit" || scaleMode === "poster") && (
            <label className="prop-row">
              <span className="prop-label">Paper Size</span>
              <select value={paperId} onChange={(e) => setPaperId(e.target.value)}>
                {PAPER_SIZES.map((p) => (
                  <option key={p.id} value={p.id}>{p.label}</option>
                ))}
              </select>
            </label>
          )}
          {scaleMode === "poster" && (
            <>
              <label className="prop-row">
                <span className="prop-label">Overlap (pt)</span>
                <input type="number" min={0} max={144} value={tileOverlap} onChange={(e) => setTileOverlap(Number(e.target.value))} />
              </label>
              <label className="prop-row">
                <span className="prop-label">Cut Marks &amp; Tile Labels</span>
                <input type="checkbox" checked={tileMarks} onChange={(e) => setTileMarks(e.target.checked)} />
              </label>
            </>
          )}
        </fieldset>
      </div>
      <div className="form-row" style={{ marginTop: 10, justifyContent: "flex-end", gap: 8 }}>
        <button className="btn" disabled={busy} onClick={() => void handleSavePdf()}>
          Save Print-Ready PDF…
        </button>
        <button className="btn primary" disabled={busy} onClick={() => void handlePrint()}>
          {busy ? "Printing…" : "Print"}
        </button>
      </div>
    </Modal>
  );
}

// ---------------- Unflatten Markups Dialog ----------------

export function UnflattenDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const [items, setItems] = useState<Markup[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!doc || !isTauri) {
      setLoading(false);
      return;
    }
    void listFlattenedMarkups(docSource(doc))
      .then((list) => {
        setItems(list);
        setSelected(new Set(list.map((m) => m.id)));
      })
      .finally(() => setLoading(false));
  }, [doc?.id]);

  if (!doc) return null;

  const run = async (all: boolean) => {
    setBusy(true);
    const ids = all ? undefined : [...selected];
    const n = await unflattenDocMarkups(doc.id, ids);
    setBusy(false);
    if (n > 0) onClose();
  };

  return (
    <Modal title="Unflatten Markups" onClose={onClose} wide>
      <p style={{ fontSize: 12 }}>
        Markups flattened with recovery metadata can be selectively restored back into live editable markups and removed from the page content stream.
      </p>
      {loading ? (
        <div className="panel-empty">Scanning PDF for recoverable flattened markups…</div>
      ) : items.length === 0 ? (
        <div className="panel-empty">No recoverable flattened markups found in this document.</div>
      ) : (
        <div style={{ maxHeight: 280, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 4, padding: 6 }}>
          {items.map((m) => (
            <label key={m.id} style={{ display: "flex", gap: 8, alignItems: "center", padding: "3px 4px", fontSize: 12 }}>
              <input
                type="checkbox"
                checked={selected.has(m.id)}
                onChange={(e) => {
                  const next = new Set(selected);
                  if (e.target.checked) next.add(m.id);
                  else next.delete(m.id);
                  setSelected(next);
                }}
              />
              <span style={{ width: 10, height: 10, borderRadius: 2, background: m.color }} />
              <b>p.{m.page + 1}</b>
              <span>{m.subject || m.type}</span>
              <span style={{ opacity: 0.7 }}>{m.text || m.label || ""}</span>
            </label>
          ))}
        </div>
      )}
      <div className="form-row" style={{ marginTop: 10, justifyContent: "flex-end", gap: 8 }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn" disabled={busy || selected.size === 0} onClick={() => void run(false)}>
          Unflatten Selected ({selected.size})
        </button>
        <button className="btn primary" disabled={busy || items.length === 0} onClick={() => void run(true)}>
          {busy ? "Unflattening…" : `Unflatten All (${items.length})`}
        </button>
      </div>
    </Modal>
  );
}

// ---------------- Production Compare Documents & Overlay Pages Dialog ----------------

export function CompareOverlayDialog({ initialTab = "compare", onClose }: { initialTab?: "compare" | "overlay"; onClose: () => void }) {
  const docs = useDocStore((s) => s.docs);
  const prefs = useAppStore((s) => s.preferences);
  const setStatus = useAppStore((s) => s.setStatus);

  const [tab, setTab] = useState<"compare" | "overlay">(initialTab);
  const [aId, setAId] = useState(docs[0]?.id ?? "");
  const [bId, setBId] = useState(docs[1]?.id ?? docs[0]?.id ?? "");
  const [pageRange, setPageRange] = useState("1");
  const [autoAlign, setAutoAlign] = useState(true);
  const [use3Pt, setUse3Pt] = useState(false);
  const [ptTextA, setPtTextA] = useState("100,100; 500,100; 100,600");
  const [ptTextB, setPtTextB] = useState("100,100; 500,100; 100,600");
  const [cloudColor, setCloudColor] = useState("#dc2626");
  const [preview, setPreview] = useState<string | null>(null);
  const [diffCount, setDiffCount] = useState(0);
  const [busy, setBusy] = useState(false);

  // Overlay layers state
  const [overlayLayers, setOverlayLayers] = useState<{ docId: string; color: string; label: string }[]>(() =>
    docs.slice(0, 3).map((d, i) => ({
      docId: d.id,
      color: ["#dc2626", "#2563eb", "#16a34a"][i % 3],
      label: d.name.replace(/\.pdf$/i, ""),
    })),
  );

  const parsePts = (raw: string): Point[] =>
    raw
      .split(";")
      .map((s) => s.trim().split(",").map(Number))
      .filter((a) => a.length >= 2 && isFinite(a[0]) && isFinite(a[1]))
      .map(([x, y]) => ({ x, y }));

  const runCompare = async (outputEditablePdf: boolean) => {
    const a = docRegistry.get(aId);
    const b = docRegistry.get(bId);
    const docB = docs.find((d) => d.id === bId);
    if (!a || !b || !docB) return;
    setBusy(true);
    try {
      const maxP = Math.min(a.numPages, b.numPages);
      const pages = parsePageRange(pageRange, maxP);
      const list = pages.length ? pages : [0];
      const desiredPxPerPt = 1.5;
      const ptsA = use3Pt ? parsePts(ptTextA) : [];
      const ptsB = use3Pt ? parsePts(ptTextB) : [];

      const allClouds: Markup[] = [];
      let firstPreview: string | null = null;
      const batchNative = await compareDocumentNative(aId, bId, list, ptsA, ptsB, autoAlign, desiredPxPerPt);
      if (batchNative) {
        firstPreview = batchNative.previewDataUrl || null;
        for (const item of batchNative.pages) {
          allClouds.push(...diffRegionsToCloudMarkups(item.regions, item.page, prefs.author, cloudColor));
        }
      } else {
        for (const p of list) {
          const nativeRes = await comparePagesNative(aId, bId, p, ptsA, ptsB, autoAlign, desiredPxPerPt);
          if (nativeRes) {
            if (!firstPreview) firstPreview = nativeRes.previewDataUrl;
            allClouds.push(...diffRegionsToCloudMarkups(nativeRes.regions, p, prefs.author, cloudColor));
            continue;
          }
          const [pdfA, pdfB] = await Promise.all([a.getPdf(), b.getPdf()]);
          const pa = await pdfA.getPage(p + 1);
          const pb = await pdfB.getPage(p + 1);
          const targetPxPerPt = Math.min(
            clampedPixelDensity(pa.getViewport({ scale: 1 }), desiredPxPerPt),
            clampedPixelDensity(pb.getViewport({ scale: 1 }), desiredPxPerPt),
          );
          const ca = document.createElement("canvas");
          const cb = document.createElement("canvas");
          try {
            const metricsA = await renderPageAtPixelDensity(pa, ca, targetPxPerPt);
            const metricsB = await renderPageAtPixelDensity(pb, cb, targetPxPerPt);
            const align = use3Pt ? buildPixelAlignmentTransform(ptsA, ptsB, metricsA, metricsB) : undefined;
            const res = compareCanvasesAndCluster(ca, cb, metricsB.scaleX, {
              scaleY: metricsB.scaleY,
              align,
              autoAlign: !align && autoAlign,
            });
            if (!firstPreview) firstPreview = res.previewDataUrl;
            allClouds.push(...diffRegionsToCloudMarkups(res.regions, p, prefs.author, cloudColor));
          } finally {
            ca.width = 0;
            ca.height = 0;
            cb.width = 0;
            cb.height = 0;
          }
        }
      }
      setPreview(firstPreview);
      setDiffCount(allClouds.length);

      if (outputEditablePdf) {
        const store = useDocStore.getState();
        const bBytes = await b.getBytes();
        const newId = await store.openDocument(`Compare - ${docB.name}`, bBytes.slice(0));
        const opened = useDocStore.getState().docs.find((d) => d.id === newId);
        if (opened) {
          const layers = opened.layers.some((l) => l.name === "Compare Differences")
            ? opened.layers
            : [...opened.layers, { name: "Compare Differences", visible: true, locked: false }];
          store.updateDoc(newId, { markups: [...opened.markups, ...allClouds], layers, dirty: true });
        }
        setStatus(`Compare created ${allClouds.length} revision clouds across ${list.length} page(s) in Markups List`);
        onClose();
      }
    } catch (e) {
      await showAlert("Compare Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const runOverlay = async () => {
    if (!isTauri || overlayLayers.length < 2) {
      await showAlert("Overlay Pages", "Select at least 2 open PDFs (requires the desktop app).");
      return;
    }
    setBusy(true);
    try {
      const targetPxPerPt = 1.5;
      const firstReg = docRegistry.get(overlayLayers[0].docId);
      if (!firstReg) return;
      const pages = parsePageRange(pageRange, firstReg.numPages);
      const list = pages.length ? pages : [0];
      // Fast path: render, tint, Flate-encode, and assemble the OCG Overlay PDF in ONE parallel Rust call!
      const nativeBytes = await createOverlayPdfNative(
        overlayLayers.map((l) => ({ key: l.docId, label: l.label || "Layer", color: l.color })),
        list,
        targetPxPerPt,
      );
      if (nativeBytes) {
        await useDocStore.getState().openDocument("Overlay Comparison.pdf", nativeBytes);
        setStatus(`Created OCG-layered Overlay PDF (${list.length} page(s), ${overlayLayers.length} discipline layers)`);
        onClose();
        return;
      }

      const outPages: { widthPt: number; heightPt: number; layers: { layerName: string; pngDataUrl: string; widthPt: number; heightPt: number }[] }[] = [];

      for (const p of list) {
        const layersOut: { layerName: string; pngDataUrl: string; widthPt: number; heightPt: number }[] = [];
        let pageW = 0;
        let pageH = 0;
        for (const lyr of overlayLayers) {
          const reg = docRegistry.get(lyr.docId);
          if (!reg || p >= reg.numPages) continue;
          const nativeLyr = await overlayTintPageNative(lyr.docId, p, lyr.color, targetPxPerPt);
          if (nativeLyr) {
            layersOut.push({
              layerName: lyr.label || "Layer",
              pngDataUrl: nativeLyr.pngDataUrl,
              widthPt: nativeLyr.widthPt,
              heightPt: nativeLyr.heightPt,
            });
            pageW = Math.max(pageW, nativeLyr.widthPt);
            pageH = Math.max(pageH, nativeLyr.heightPt);
            continue;
          }
          const pdf = await reg.getPdf();
          const pg = await pdf.getPage(p + 1);
          const cv = document.createElement("canvas");
          try {
            const { widthPt, heightPt } = await renderPageAtPixelDensity(pg, cv, targetPxPerPt);
            const png = tintCanvasToDataUrl(cv, lyr.color);
            layersOut.push({ layerName: lyr.label || "Layer", pngDataUrl: png, widthPt, heightPt });
            pageW = Math.max(pageW, widthPt);
            pageH = Math.max(pageH, heightPt);
          } finally {
            cv.width = 0;
            cv.height = 0;
          }
        }
        if (layersOut.length > 0) {
          outPages.push({ widthPt: pageW || 612, heightPt: pageH || 792, layers: layersOut });
        }
      }
      const bytes = await createOverlayPdf(outPages);
      await useDocStore.getState().openDocument("Overlay Comparison.pdf", bytes);
      setStatus(`Created OCG-layered Overlay PDF (${outPages.length} page(s), ${overlayLayers.length} discipline layers)`);
      onClose();
    } catch (e) {
      await showAlert("Overlay Pages Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Compare Documents & Overlay Pages" onClose={onClose} wide>
      <div className="form-row" style={{ marginBottom: 8, gap: 6 }}>
        <button className={`btn ${tab === "compare" ? "primary" : ""}`} onClick={() => setTab("compare")}>
          Compare Documents (Revision Clouds)
        </button>
        <button className={`btn ${tab === "overlay" ? "primary" : ""}`} onClick={() => setTab("overlay")}>
          Overlay Pages (Layered OCG PDF)
        </button>
      </div>

      {tab === "compare" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="form-row" style={{ gap: 6 }}>
            <label style={{ flex: 1 }}>
              Document A (Old):
              <select value={aId} onChange={(e) => setAId(e.target.value)} style={{ width: "100%" }}>
                {docs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </label>
            <label style={{ flex: 1 }}>
              Document B (Revised):
              <select value={bId} onChange={(e) => setBId(e.target.value)} style={{ width: "100%" }}>
                {docs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </label>
          </div>
          <div className="form-row" style={{ gap: 10 }}>
            <label>Pages: <input value={pageRange} onChange={(e) => setPageRange(e.target.value)} style={{ width: 90 }} placeholder="1-5" /></label>
            <label><input type="checkbox" checked={autoAlign} onChange={(e) => setAutoAlign(e.target.checked)} /> Auto-Align</label>
            <label><input type="checkbox" checked={use3Pt} onChange={(e) => setUse3Pt(e.target.checked)} /> 3-Point Align</label>
            <label>Cloud Color: <input type="color" value={cloudColor} onChange={(e) => setCloudColor(e.target.value)} /></label>
          </div>
          {use3Pt && (
            <div className="form-row" style={{ gap: 6, fontSize: 11 }}>
              <label style={{ flex: 1 }}>
                Doc A 3 pts (x,y; x,y; x,y):
                <input value={ptTextA} onChange={(e) => setPtTextA(e.target.value)} style={{ width: "100%" }} />
              </label>
              <label style={{ flex: 1 }}>
                Doc B 3 pts (x,y; x,y; x,y):
                <input value={ptTextB} onChange={(e) => setPtTextB(e.target.value)} style={{ width: "100%" }} />
              </label>
            </div>
          )}
          <div className="form-row" style={{ gap: 8 }}>
            <button className="btn" disabled={busy || docs.length === 0} onClick={() => void runCompare(false)}>
              {busy ? "Comparing…" : "Preview Diff"}
            </button>
            <button className="btn primary" disabled={busy || docs.length === 0} onClick={() => void runCompare(true)}>
              {busy ? "Building…" : "Create Compare PDF with Revision Clouds"}
            </button>
            {diffCount > 0 && <span style={{ fontSize: 12 }}>Found <b>{diffCount}</b> changed regions</span>}
          </div>
          {preview && <img src={preview} className="compare-result" alt="Compare diff" />}
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <p style={{ fontSize: 12, margin: 0 }}>
            Stack 2 or more discipline sheets in distinct color tints into a single OCG-layered PDF with Multiply blending.
          </p>
          {overlayLayers.map((l, i) => (
            <div key={i} className="form-row" style={{ gap: 6 }}>
              <input
                type="color"
                value={l.color}
                onChange={(e) => setOverlayLayers((arr) => arr.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))}
              />
              <select
                value={l.docId}
                style={{ flex: 1 }}
                onChange={(e) => setOverlayLayers((arr) => arr.map((x, j) => (j === i ? { ...x, docId: e.target.value } : x)))}
              >
                {docs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              <input
                value={l.label}
                placeholder="Layer name"
                onChange={(e) => setOverlayLayers((arr) => arr.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
              />
              <button className="mini-btn" onClick={() => setOverlayLayers((arr) => arr.filter((_, j) => j !== i))}>×</button>
            </div>
          ))}
          <div className="form-row" style={{ gap: 8 }}>
            <button
              className="btn"
              disabled={docs.length === 0}
              onClick={() =>
                setOverlayLayers((arr) => [
                  ...arr,
                  { docId: docs[0].id, color: ["#dc2626", "#2563eb", "#16a34a", "#9333ea", "#d97706"][arr.length % 5], label: `Discipline ${arr.length + 1}` },
                ])
              }
            >
              + Add Layer
            </button>
            <label>Pages: <input value={pageRange} onChange={(e) => setPageRange(e.target.value)} style={{ width: 90 }} /></label>
            <button className="btn primary" disabled={busy || overlayLayers.length < 2} onClick={() => void runOverlay()}>
              {busy ? "Creating Overlay…" : "Create Layered Overlay PDF"}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ---------------- AutoMark (Page Labels & Auto-Bookmarks from Page Regions) ----------------

export function AutoMarkDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const setStatus = useAppStore((s) => s.setStatus);
  const dData = useAppStore((s) => s.dialogData) as { regions?: AutoMarkRegion[] } | undefined;
  const [regions, setRegions] = useState<AutoMarkRegion[]>(() => dData?.regions ?? []);
  const [separator, setSeparator] = useState(" - ");
  const [preview, setPreview] = useState<string[]>([]);
  const [alsoBookmarks, setAlsoBookmarks] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (dData?.regions?.length) setRegions(dData.regions);
  }, [dData]);

  if (!doc) return null;

  const pickRegion = () => {
    onClose();
    useAppStore.getState().startRegionPick({
      purpose: "automark",
      label: "AutoMark: drag a rectangle around the Sheet Number or Sheet Title in the title block",
      onPicked: (_page, rect) => {
        const next: AutoMarkRegion = { id: uid(), name: `Region ${regions.length + 1}`, rect };
        useAppStore.getState().openDialog("automark", { regions: [...regions, next] });
      },
    });
  };

  const runPreview = async () => {
    const reg = docRegistry.get(doc.id);
    if (!reg || regions.length === 0) return;
    setBusy(true);
    try {
      const labels = await runAutoMark(null, regions, {
        separator,
        docId: doc.id,
        numPages: doc.numPages,
        getPdf: () => reg.getPdf(),
      });
      setPreview(labels);
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    const reg = docRegistry.get(doc.id);
    if (!reg || regions.length === 0) return;
    setBusy(true);
    try {
      const labels =
        preview.length === doc.numPages
          ? preview
          : await runAutoMark(null, regions, {
              separator,
              docId: doc.id,
              numPages: doc.numPages,
              getPdf: () => reg.getPdf(),
            });
      const patch: Partial<typeof doc> = { pageLabels: labels, dirty: true };
      if (alsoBookmarks) patch.bookmarks = bookmarksFromLabels(labels);
      useDocStore.getState().updateDoc(doc.id, patch);
      setStatus(`AutoMark updated ${labels.length} page labels${alsoBookmarks ? " and bookmarks" : ""}`);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="AutoMark — Page Labels & Bookmarks from Page Regions" onClose={onClose} wide>
      <p style={{ fontSize: 12 }}>
        Select one or more title-block regions (e.g. Sheet Number, then Sheet Title) to extract page labels and bookmarks across all {doc.numPages} pages.
      </p>
      <div className="form-row" style={{ gap: 8, marginBottom: 8 }}>
        <button className="btn primary" onClick={pickRegion}>+ Select Region on Sheet…</button>
        <label>Separator: <input value={separator} onChange={(e) => setSeparator(e.target.value)} style={{ width: 60 }} /></label>
        <label><input type="checkbox" checked={alsoBookmarks} onChange={(e) => setAlsoBookmarks(e.target.checked)} /> Also create Bookmarks</label>
      </div>
      {regions.map((r, i) => (
        <div key={r.id} className="cal-row" style={{ fontSize: 12 }}>
          <span>{i + 1}. {r.name} ({Math.round(r.rect.x)}, {Math.round(r.rect.y)}, {Math.round(r.rect.w)}×{Math.round(r.rect.h)} pt)</span>
          <button className="mini-btn" onClick={() => setRegions((arr) => arr.filter((x) => x.id !== r.id))}>×</button>
        </div>
      ))}
      <div className="form-row" style={{ gap: 8, marginTop: 8 }}>
        <button className="btn" disabled={busy || regions.length === 0} onClick={() => void runPreview()}>
          {busy ? "Reading…" : "Preview Labels"}
        </button>
        <button className="btn primary" disabled={busy || regions.length === 0} onClick={() => void apply()}>
          Apply to All Pages
        </button>
      </div>
      {preview.length > 0 && (
        <div style={{ maxHeight: 180, overflowY: "auto", marginTop: 8, border: "1px solid var(--border)", borderRadius: 4, padding: 6, fontSize: 11 }}>
          {preview.map((lbl, i) => (
            <div key={i}><b>Page {i + 1}:</b> {lbl}</div>
          ))}
        </div>
      )}
    </Modal>
  );
}

// ---------------- Batch Link Dialog ----------------

export function BatchLinkDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const prefs = useAppStore((s) => s.preferences);
  const setStatus = useAppStore((s) => s.setStatus);
  const [matches, setMatches] = useState<BatchLinkMatch[]>([]);
  const [busy, setBusy] = useState(false);

  if (!doc) return null;

  const targets = buildBatchLinkTargets(doc.pageLabels, doc.bookmarks);

  const scan = async () => {
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    setBusy(true);
    try {
      const found = await findBatchLinks(null, targets, {
        docId: doc.id,
        numPages: doc.numPages,
        getPdf: () => reg.getPdf(),
      });
      setMatches(found);
      setStatus(`Batch Link discovered ${found.length} cross-sheet reference(s)`);
    } finally {
      setBusy(false);
    }
  };

  const apply = () => {
    if (!matches.length) return;
    const links = batchLinksToMarkups(matches, prefs.author);
    const st = useDocStore.getState();
    const layers = doc.layers.some((l) => l.name === "Hyperlinks")
      ? doc.layers
      : [...doc.layers, { name: "Hyperlinks", visible: true, locked: false }];
    st.updateDoc(doc.id, { layers });
    st.commit(doc.id, [...doc.markups, ...links]);
    setStatus(`Batch Link created ${links.length} clickable Hyperlink markups`);
    onClose();
  };

  return (
    <Modal title="Batch Link — Auto-Hyperlink Sheet References" onClose={onClose} wide>
      <p style={{ fontSize: 12 }}>
        Automatically scans every sheet for references matching your Page Labels or Bookmarks ({targets.length} known sheet target{targets.length === 1 ? "" : "s"}) and creates clickable ISO 32000 Hyperlinks.
      </p>
      {targets.length === 0 && (
        <div className="prop-static" style={{ marginBottom: 8 }}>
          Tip: Run <b>Tools → AutoMark Page Labels…</b> first so sheets have names like <code>A1.01</code> or <code>S2.02</code>.
        </div>
      )}
      <div className="form-row" style={{ gap: 8 }}>
        <button className="btn" disabled={busy || targets.length === 0} onClick={() => void scan()}>
          {busy ? "Scanning…" : "Scan Document"}
        </button>
        <button className="btn primary" disabled={matches.length === 0} onClick={apply}>
          Create {matches.length} Hyperlinks
        </button>
      </div>
      {matches.length > 0 && (
        <div style={{ maxHeight: 220, overflowY: "auto", marginTop: 8, border: "1px solid var(--border)", borderRadius: 4, padding: 6, fontSize: 11 }}>
          {matches.slice(0, 200).map((m, i) => (
            <div key={i}>
              Page {m.sourcePage + 1} → <b>{m.term}</b> (jumps to Page {m.targetPage + 1})
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

// ---------------- Smart Slip-Sheeting Dialog ----------------

export function SmartSlipSheetDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const setStatus = useAppStore((s) => s.setStatus);
  const [replPath, setReplPath] = useState("");
  const [matchMode, setMatchMode] = useState<"index" | "label" | "region">("label");
  const [region, setRegion] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [stampSuperseded, setStampSuperseded] = useState(true);
  const [appendUnmatched, setAppendUnmatched] = useState(true);
  const [report, setReport] = useState<string>("");
  const [busy, setBusy] = useState(false);

  const dData = useAppStore.getState().dialogData as { region?: { x: number; y: number; w: number; h: number }; replPath?: string } | undefined;
  useEffect(() => {
    if (dData?.region) {
      setRegion(dData.region);
      setMatchMode("region");
    }
    if (dData?.replPath) setReplPath(dData.replPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!doc) return null;

  const pickTitleBlock = () => {
    onClose();
    useAppStore.getState().startRegionPick({
      purpose: "slipsheet",
      label: "Smart Slip-Sheet: drag around the Sheet Number title-block region",
      onPicked: (_p, rect) => {
        useAppStore.getState().openDialog("slipsheet", { region: rect, replPath });
      },
    });
  };

  const run = async () => {
    if (!replPath) return;
    if (!doc.path) {
      await showAlert("Save First", "Save the current document to disk before slip-sheeting.");
      return;
    }
    setBusy(true);
    try {
      let matchedCount = 0;
      let lines: string[] = [];
      let out: ArrayBuffer;
      if (isTauri) {
        const autoRes = await slipSheetSmartAuto({
          basePath: doc.path,
          baseKey: doc.id,
          baseLabels: doc.pageLabels,
          replPath,
          matchMode,
          region,
          stampSuperseded,
          appendUnmatchedRevised: appendUnmatched,
        });
        matchedCount = autoRes.matched;
        lines = autoRes.lines;
        out = autoRes.bytes;
      } else {
        const replBytes = await readFileBytes(replPath);
        const replPdf = await loadPdf(replBytes.slice(0));
        const baseReg = docRegistry.get(doc.id);
        const map: Record<number, number> = {};

        if (matchMode === "index") {
          for (let i = 0; i < Math.min(doc.numPages, replPdf.numPages); i++) {
            map[i] = i;
            lines.push(`Page ${i + 1} ← Revised Page ${i + 1}`);
          }
        } else if (matchMode === "label") {
          const replLabels = (await replPdf.getPageLabels()) ?? Array.from({ length: replPdf.numPages }, (_, i) => String(i + 1));
          const byRepl = new Map<string, number>();
          replLabels.forEach((lbl, idx) => {
            const k = (lbl || String(idx + 1)).trim().toUpperCase();
            if (k) byRepl.set(k, idx);
          });
          for (let i = 0; i < doc.numPages; i++) {
            const k = (doc.pageLabels[i] || String(i + 1)).trim().toUpperCase();
            const hit = byRepl.get(k);
            if (hit != null) {
              map[i] = hit;
              lines.push(`Matched "${k}": Base p.${i + 1} ← Revised p.${hit + 1}`);
            } else {
              lines.push(`Unmatched Base p.${i + 1} ("${k}") — kept as-is`);
            }
          }
        } else if (matchMode === "region" && region && baseReg) {
          const replKeys = new Map<string, number>();
          for (let r = 0; r < replPdf.numPages; r++) {
            const txt = (await extractRegionText(replPdf, r, region)).toUpperCase();
            if (txt) replKeys.set(txt, r);
          }
          let lazyBasePdf: Awaited<ReturnType<typeof baseReg.getPdf>> | null = null;
          for (let b = 0; b < doc.numPages; b++) {
            let txt = (await extractRegionText(null, b, region, doc.id)).toUpperCase();
            if (!txt) {
              if (!lazyBasePdf) lazyBasePdf = await baseReg.getPdf();
              txt = (await extractRegionText(lazyBasePdf, b, region)).toUpperCase();
            }
            const hit = txt ? replKeys.get(txt) : undefined;
            if (hit != null) {
              map[b] = hit;
              lines.push(`Matched Region "${txt}": Base p.${b + 1} ← Revised p.${hit + 1}`);
            } else {
              lines.push(`Unmatched Base p.${b + 1} ("${txt || "?"}") — kept`);
            }
          }
        }
        matchedCount = Object.keys(map).length;
        out = await slipSheetSmart(doc.path, replPath, map, stampSuperseded, appendUnmatched);
      }
      const outPath = await dialogSave({
        defaultPath: `${doc.name.replace(/\.pdf$/i, "")}-slipsheet.pdf`,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (outPath) {
        await savePdf({ bytes: out }, outPath, buildSavePayload(doc), false);
        setReport(`Matched ${matchedCount} sheet(s) → ${outPath}\n\n${lines.join("\n")}`);
        setStatus(`Smart Slip-Sheeted ${matchedCount} page(s) → ${outPath}`);
      }
    } catch (e) {
      await showAlert("Smart Slip-Sheet Failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Smart Slip-Sheet (Replace Pages & Keep Markups)" onClose={onClose} wide>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="form-row" style={{ gap: 8 }}>
          <button
            className="btn"
            onClick={async () => {
              const p = await dialogOpen({ filters: [{ name: "PDF", extensions: ["pdf"] }] });
              if (typeof p === "string") setReplPath(p);
            }}
          >
            Choose Revised PDF…
          </button>
          <span style={{ fontSize: 12 }}>{replPath ? replPath.split(/[\\/]/).pop() : "(none selected)"}</span>
        </div>
        <label className="prop-row">
          <span className="prop-label">Match Pages By</span>
          <select value={matchMode} onChange={(e) => setMatchMode(e.target.value as "index" | "label" | "region")}>
            <option value="label">Page Label / Sheet Number</option>
            <option value="region">Title Block Region (OCR/Vector Text)</option>
            <option value="index">Page Index (1→1, 2→2)</option>
          </select>
        </label>
        {matchMode === "region" && (
          <div className="form-row" style={{ gap: 8 }}>
            <button className="btn" onClick={pickTitleBlock}>Pick Sheet Number Region on Sheet…</button>
            {region && <span style={{ fontSize: 11 }}>Selected: {Math.round(region.w)}×{Math.round(region.h)} pt</span>}
          </div>
        )}
        <label style={{ fontSize: 12 }}>
          <input type="checkbox" checked={stampSuperseded} onChange={(e) => setStampSuperseded(e.target.checked)} /> Stamp replaced pages SUPERSEDED and keep archived at end
        </label>
        <label style={{ fontSize: 12 }}>
          <input type="checkbox" checked={appendUnmatched} onChange={(e) => setAppendUnmatched(e.target.checked)} /> Append unmatched new sheets from revised PDF
        </label>
        <div className="form-row" style={{ gap: 8 }}>
          <button className="btn primary" disabled={!replPath || busy} onClick={() => void run()}>
            {busy ? "Slip-Sheeting…" : "Run Smart Slip-Sheet"}
          </button>
        </div>
        {report && <pre className="batch-log" style={{ maxHeight: 160 }}>{report}</pre>}
      </div>
    </Modal>
  );
}
