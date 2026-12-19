/**
 * AEC-style page management dialogs opened from the Thumbnails panel
 * (and Document → Number Pages):
 * - NumberPagesDialog (Page Numbering and Labeling: style, prefix, start, zero-pad, range, live preview)
 * - ExtractPagesDialog (range, delete after extracting, keep markups & scales, open in tab vs save to file)
 * - InsertBlankDialog (position, count, paper size preset / match sheet, orientation)
 * - ReplacePagesDialog (pick replacement PDF, target/source page ranges, "Replace Page Content Only" to keep markups)
 */
import React, { useEffect, useMemo, useState } from "react";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { Modal } from "./Modal";
import { useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { parsePageRange } from "../core/pageRange";
import { isTauri, readFileBytes } from "../core/commands";
import { closingPdf, loadPdf } from "../core/pdfjs";
import { showAlert } from "../core/ask";
import {
  applyPageNumbering,
  formatPagesSpec,
  PAGE_NUMBER_STYLES,
  viewPageSize,
  type PageNumberStyle,
} from "../core/thumbnails";
import { extractPagesAction, insertBlankPages, replacePagesAction } from "../core/pageOps";

type RangeMode = "all" | "current" | "selected" | "custom";

function useEscapeToClose(onClose: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
}

function resolveRange(
  mode: RangeMode,
  numPages: number,
  currentPage: number,
  selectedPages: number[],
  customRange: string,
): number[] {
  if (mode === "all") return Array.from({ length: numPages }, (_, i) => i);
  if (mode === "current") return currentPage >= 0 && currentPage < numPages ? [currentPage] : [];
  if (mode === "selected") {
    return [...new Set(selectedPages)].filter((p) => p >= 0 && p < numPages).sort((a, b) => a - b);
  }
  return parsePageRange(customRange, numPages);
}

// ---------------- Number Pages (Page Numbering & Labeling) ----------------

export function NumberPagesDialog({ onClose }: { onClose: () => void }) {
  useEscapeToClose(onClose);
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const updateDoc = useDocStore((s) => s.updateDoc);
  const setStatus = useAppStore((s) => s.setStatus);
  const thumbSelection = useAppStore((s) => s.thumbSelection);
  const dialogData = useAppStore((s) => s.dialogData) as { pages?: number[] } | undefined;

  const selectedPages = useMemo(() => {
    if (!doc) return [];
    const raw = dialogData?.pages ?? (thumbSelection.docId === doc.id ? thumbSelection.pages : []);
    return [...new Set(raw)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  }, [doc, dialogData, thumbSelection]);

  const [rangeMode, setRangeMode] = useState<RangeMode>(() => (selectedPages.length > 1 ? "selected" : "all"));
  const [customRange, setCustomRange] = useState(() =>
    selectedPages.length ? formatPagesSpec(selectedPages) : doc ? `1-${doc.numPages}` : "1",
  );
  const [style, setStyle] = useState<PageNumberStyle>("decimal");
  const [prefix, setPrefix] = useState("");
  const [start, setStart] = useState(1);
  const [padDigits, setPadDigits] = useState(1);

  if (!doc) return null;

  const targets = resolveRange(rangeMode, doc.numPages, doc.currentPage, selectedPages, customRange);
  const previewLabels = applyPageNumbering(doc.pageLabels, doc.numPages, targets, {
    style,
    prefix,
    start,
    padDigits,
  });

  const apply = () => {
    if (!targets.length) return;
    updateDoc(doc.id, { pageLabels: previewLabels, dirty: true });
    setStatus(`Numbered ${targets.length} page${targets.length === 1 ? "" : "s"}`);
    onClose();
  };

  const resetDefaults = () => {
    const defaults = Array.from({ length: doc.numPages }, (_, i) => String(i + 1));
    updateDoc(doc.id, { pageLabels: defaults, dirty: true });
    setStatus("Reset all page labels to 1, 2, 3…");
    onClose();
  };

  return (
    <Modal title="Number Pages" onClose={onClose}>
      <div className="thumb-dlg">
        <label className="prop-row">
          <span className="prop-label">Pages</span>
          <select value={rangeMode} onChange={(e) => setRangeMode(e.target.value as RangeMode)}>
            <option value="all">All Pages (1–{doc.numPages})</option>
            <option value="current">Current Page ({doc.pageLabels[doc.currentPage] ?? doc.currentPage + 1})</option>
            <option value="selected" disabled={selectedPages.length === 0}>
              Selected ({selectedPages.length})
            </option>
            <option value="custom">Custom Range</option>
          </select>
        </label>

        {rangeMode === "custom" && (
          <label className="prop-row">
            <span className="prop-label">Range</span>
            <input
              value={customRange}
              placeholder={`e.g. 1-3, 5, 8-${doc.numPages}`}
              onChange={(e) => setCustomRange(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter" && targets.length) apply();
              }}
            />
          </label>
        )}

        <label className="prop-row">
          <span className="prop-label">Style</span>
          <select value={style} onChange={(e) => setStyle(e.target.value as PageNumberStyle)}>
            {PAGE_NUMBER_STYLES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>

        <label className="prop-row">
          <span className="prop-label">Prefix</span>
          <input
            value={prefix}
            placeholder='e.g. "A-" or "Page "'
            onChange={(e) => setPrefix(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter" && targets.length) apply();
            }}
          />
        </label>

        {style !== "none" && (
          <div className="form-row" style={{ gap: 10 }}>
            <label className="prop-row" style={{ flex: 1 }}>
              <span className="prop-label">Start</span>
              <input
                type="number"
                min={1}
                max={99999}
                value={start}
                onChange={(e) => setStart(Math.max(1, parseInt(e.target.value, 10) || 1))}
              />
            </label>
            {style === "decimal" && (
              <label className="prop-row" style={{ flex: 1 }}>
                <span className="prop-label" style={{ width: 64 }}>Min digits</span>
                <input
                  type="number"
                  min={1}
                  max={6}
                  value={padDigits}
                  title="Zero-pad numbers (e.g. 2 → 01, 02; 3 → 001, 002)"
                  onChange={(e) => setPadDigits(Math.max(1, Math.min(6, parseInt(e.target.value, 10) || 1)))}
                />
              </label>
            )}
          </div>
        )}

        <div className="thumb-dlg-preview">
          <div className="thumb-dlg-preview-title">
            Preview ({targets.length} page{targets.length === 1 ? "" : "s"})
          </div>
          {targets.length === 0 ? (
            <div className="prop-static">No valid pages in range.</div>
          ) : (
            <div className="thumb-dlg-preview-list">
              {targets.slice(0, 6).map((p) => (
                <span key={p} className="thumb-dlg-chip">
                  p.{p + 1} → <b>{previewLabels[p]}</b>
                </span>
              ))}
              {targets.length > 6 && (
                <span className="thumb-dlg-chip">
                  … p.{targets[targets.length - 1] + 1} → <b>{previewLabels[targets[targets.length - 1]]}</b>
                </span>
              )}
            </div>
          )}
        </div>

        <div className="ss-footer">
          <button className="btn" type="button" onClick={resetDefaults} title="Reset every page label back to 1, 2, 3…">
            Reset to 1, 2, 3…
          </button>
          <div className="ss-footer-right">
            <button className="btn" type="button" onClick={onClose}>Cancel</button>
            <button className="btn primary" type="button" disabled={targets.length === 0} onClick={apply}>
              Apply
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Extract Pages ----------------

export function ExtractPagesDialog({
  docId,
  initialPages,
  onClose,
}: {
  docId: string;
  initialPages: number[];
  onClose: () => void;
}) {
  useEscapeToClose(onClose);
  const doc = useDocStore((s) => s.docs.find((d) => d.id === docId));
  const setStatus = useAppStore((s) => s.setStatus);

  const selectedPages = useMemo(
    () => (doc ? [...new Set(initialPages)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b) : []),
    [doc, initialPages],
  );
  const [rangeMode, setRangeMode] = useState<RangeMode>(() => (selectedPages.length ? "selected" : "current"));
  const [customRange, setCustomRange] = useState(() =>
    selectedPages.length ? formatPagesSpec(selectedPages) : doc ? String(doc.currentPage + 1) : "1",
  );
  const [deleteAfter, setDeleteAfter] = useState(false);
  const [includeMarkups, setIncludeMarkups] = useState(true);
  const [saveToFile, setSaveToFile] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!doc) return null;

  const targets = resolveRange(rangeMode, doc.numPages, doc.currentPage, selectedPages, customRange);
  const cannotDeleteAll = deleteAfter && targets.length >= doc.numPages;

  const run = async () => {
    if (!targets.length || cannotDeleteAll) return;
    const ok = await extractPagesAction(doc.id, targets, { deleteAfter, includeMarkups, saveToFile }, setBusy, setStatus);
    if (ok) onClose();
  };

  return (
    <Modal title="Extract Pages" onClose={onClose}>
      <div className="thumb-dlg">
        <label className="prop-row">
          <span className="prop-label">Pages</span>
          <select value={rangeMode} onChange={(e) => setRangeMode(e.target.value as RangeMode)}>
            <option value="selected" disabled={selectedPages.length === 0}>
              Selected ({selectedPages.length}: {formatPagesSpec(selectedPages) || "none"})
            </option>
            <option value="current">Current Page ({doc.pageLabels[doc.currentPage] ?? doc.currentPage + 1})</option>
            <option value="all">All Pages (1–{doc.numPages})</option>
            <option value="custom">Custom Range</option>
          </select>
        </label>

        {rangeMode === "custom" && (
          <label className="prop-row">
            <span className="prop-label">Range</span>
            <input value={customRange} placeholder="e.g. 1-3, 5" onChange={(e) => setCustomRange(e.target.value)} />
          </label>
        )}

        <label className="ss-check">
          <input type="checkbox" checked={includeMarkups} onChange={(e) => setIncludeMarkups(e.target.checked)} />
          Include markups, page scales &amp; page labels
        </label>
        <label className="ss-check">
          <input type="checkbox" checked={deleteAfter} onChange={(e) => setDeleteAfter(e.target.checked)} />
          Delete pages from this document after extracting
        </label>
        <label className="ss-check">
          <input
            type="checkbox"
            checked={saveToFile}
            disabled={!isTauri}
            onChange={(e) => setSaveToFile(e.target.checked)}
          />
          Save directly to a PDF file (otherwise opens in a new tab)
        </label>

        {cannotDeleteAll && (
          <div className="ss-err">A PDF must keep at least one page — uncheck delete or select fewer pages.</div>
        )}

        <div className="ss-footer">
          <span className="prop-static">
            {targets.length} of {doc.numPages} page{doc.numPages === 1 ? "" : "s"}
          </span>
          <div className="ss-footer-right">
            <button className="btn" type="button" onClick={onClose}>Cancel</button>
            <button
              className="btn primary"
              type="button"
              disabled={busy || targets.length === 0 || cannotDeleteAll}
              onClick={() => void run()}
            >
              {busy ? "Extracting…" : saveToFile ? "Extract & Save…" : "Extract"}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Insert Blank Pages ----------------

const BLANK_PRESETS: { id: string; label: string; w: number; h: number }[] = [
  { id: "match", label: "Match Target Page", w: 0, h: 0 },
  { id: "letter", label: 'Letter (8.5 × 11")', w: 612, h: 792 },
  { id: "tabloid", label: 'Tabloid / Ledger (11 × 17")', w: 792, h: 1224 },
  { id: "a4", label: "A4 (210 × 297 mm)", w: 595.28, h: 841.89 },
  { id: "a3", label: "A3 (297 × 420 mm)", w: 841.89, h: 1190.55 },
  { id: "a1", label: "A1 (594 × 841 mm)", w: 1683.78, h: 2383.94 },
  { id: "archd", label: 'ARCH D (24 × 36")', w: 1728, h: 2592 },
  { id: "arche", label: 'ARCH E (36 × 48")', w: 2592, h: 3456 },
];

export function InsertBlankDialog({
  docId,
  initialPage,
  initialBefore = false,
  onClose,
}: {
  docId: string;
  initialPage: number;
  initialBefore?: boolean;
  onClose: () => void;
}) {
  useEscapeToClose(onClose);
  const doc = useDocStore((s) => s.docs.find((d) => d.id === docId));
  const setStatus = useAppStore((s) => s.setStatus);

  const [position, setPosition] = useState<"before" | "after" | "end">(initialBefore ? "before" : "after");
  const [targetPage, setTargetPage] = useState(() => (doc ? Math.max(1, Math.min(doc.numPages, initialPage + 1)) : 1));
  const [count, setCount] = useState(1);
  const [sizeId, setSizeId] = useState("match");
  const [landscape, setLandscape] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!doc) return null;

  const refIdx = position === "end" ? doc.numPages - 1 : Math.max(0, Math.min(doc.numPages - 1, targetPage - 1));
  const refSize = viewPageSize(doc.pageSizes[refIdx], doc.pageRotations[refIdx] ?? 0);
  const preset = BLANK_PRESETS.find((p) => p.id === sizeId) ?? BLANK_PRESETS[0];
  let w = preset.id === "match" ? refSize.w : preset.w;
  let h = preset.id === "match" ? refSize.h : preset.h;
  if (preset.id !== "match" && landscape && h > w) [w, h] = [h, w];

  const run = async () => {
    const ok = await insertBlankPages(
      doc.id,
      {
        at: refIdx,
        before: position === "before",
        count,
        width: w,
        height: h,
      },
      setBusy,
      setStatus,
    );
    if (ok) onClose();
  };

  return (
    <Modal title="Insert Blank Pages" onClose={onClose}>
      <div className="thumb-dlg">
        <div className="form-row" style={{ gap: 8 }}>
          <label className="prop-row" style={{ flex: 1 }}>
            <span className="prop-label">Location</span>
            <select value={position} onChange={(e) => setPosition(e.target.value as "before" | "after" | "end")}>
              <option value="before">Before Page</option>
              <option value="after">After Page</option>
              <option value="end">End of Document</option>
            </select>
          </label>
          {position !== "end" && (
            <input
              type="number"
              min={1}
              max={doc.numPages}
              value={targetPage}
              aria-label="Target page number"
              style={{ width: 64 }}
              onChange={(e) => setTargetPage(Math.max(1, Math.min(doc.numPages, parseInt(e.target.value, 10) || 1)))}
            />
          )}
        </div>

        <label className="prop-row">
          <span className="prop-label">Count</span>
          <input
            type="number"
            min={1}
            max={200}
            value={count}
            onChange={(e) => setCount(Math.max(1, Math.min(200, parseInt(e.target.value, 10) || 1)))}
          />
        </label>

        <label className="prop-row">
          <span className="prop-label">Page Size</span>
          <select value={sizeId} onChange={(e) => setSizeId(e.target.value)}>
            {BLANK_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>

        {sizeId !== "match" && (
          <label className="ss-check">
            <input type="checkbox" checked={landscape} onChange={(e) => setLandscape(e.target.checked)} />
            Landscape orientation
          </label>
        )}

        <div className="ss-footer">
          <span className="prop-static">
            {Math.round(w)} × {Math.round(h)} pt
          </span>
          <div className="ss-footer-right">
            <button className="btn" type="button" onClick={onClose}>Cancel</button>
            <button className="btn primary" type="button" disabled={busy} onClick={() => void run()}>
              {busy ? "Inserting…" : "Insert"}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- Replace Pages ----------------

export function ReplacePagesDialog({
  docId,
  initialPages,
  onClose,
}: {
  docId: string;
  initialPages: number[];
  onClose: () => void;
}) {
  useEscapeToClose(onClose);
  const doc = useDocStore((s) => s.docs.find((d) => d.id === docId));
  const setStatus = useAppStore((s) => s.setStatus);

  const [targetRange, setTargetRange] = useState(() =>
    initialPages.length ? formatPagesSpec(initialPages) : doc ? String(doc.currentPage + 1) : "1",
  );
  const [srcName, setSrcName] = useState("");
  const [srcBytes, setSrcBytes] = useState<ArrayBuffer | null>(null);
  const [srcNumPages, setSrcNumPages] = useState(0);
  const [srcRange, setSrcRange] = useState("all");
  const [preserveMarkups, setPreserveMarkups] = useState(true);
  const [busy, setBusy] = useState(false);

  if (!doc) return null;

  const targets = parsePageRange(targetRange, doc.numPages);
  const srcPages = srcNumPages > 0 ? parsePageRange(srcRange, srcNumPages) : [];

  const browseSource = async () => {
    if (!isTauri) {
      await showAlert("Replace Pages", "Picking a replacement PDF requires the desktop app.");
      return;
    }
    const picked = await dialogOpen({ filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (typeof picked !== "string") return;
    setBusy(true);
    try {
      const bytes = await readFileBytes(picked);
      const pdf = await loadPdf(bytes.slice(0));
      let n = 0;
      try {
        n = pdf.numPages;
      } finally {
        closingPdf(pdf.destroy().catch(() => void 0));
      }
      if (n <= 0) {
        await showAlert("Replace Pages", "The chosen PDF contains no pages.");
        return;
      }
      setSrcName(picked.split(/[\\/]/).pop() ?? picked);
      setSrcBytes(bytes);
      setSrcNumPages(n);
      setSrcRange(n === 1 ? "1" : `1-${n}`);
    } catch (e) {
      await showAlert("Could not read PDF", String(e));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!srcBytes || !targets.length || !srcPages.length) return;
    const ok = await replacePagesAction(
      doc.id,
      targets,
      srcBytes,
      srcPages,
      srcName || "file.pdf",
      preserveMarkups,
      setBusy,
      setStatus,
    );
    if (ok) onClose();
  };

  return (
    <Modal title="Replace Pages" onClose={onClose}>
      <div className="thumb-dlg">
        <div className="form-row" style={{ gap: 8 }}>
          <button className="btn" type="button" disabled={busy} onClick={() => void browseSource()}>
            Choose Replacement PDF…
          </button>
          <span className="prop-static" style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {srcName ? `${srcName} (${srcNumPages} page${srcNumPages === 1 ? "" : "s"})` : "No file selected"}
          </span>
        </div>

        <label className="prop-row">
          <span className="prop-label">Replace</span>
          <input
            value={targetRange}
            placeholder={`Pages in this doc (1-${doc.numPages})`}
            onChange={(e) => setTargetRange(e.target.value)}
          />
        </label>

        {srcNumPages > 0 && (
          <label className="prop-row">
            <span className="prop-label">With pages</span>
            <input
              value={srcRange}
              placeholder={`Pages from ${srcName} (1-${srcNumPages})`}
              onChange={(e) => setSrcRange(e.target.value)}
            />
          </label>
        )}

        <label className="ss-check">
          <input type="checkbox" checked={preserveMarkups} onChange={(e) => setPreserveMarkups(e.target.checked)} />
          Replace Page Content Only (keep existing markups, scales &amp; labels)
        </label>

        <div className="ss-footer">
          <span className="prop-static">
            {targets.length} target → {srcPages.length} replacement
          </span>
          <div className="ss-footer-right">
            <button className="btn" type="button" onClick={onClose}>Cancel</button>
            <button
              className="btn primary"
              type="button"
              disabled={busy || !srcBytes || targets.length === 0 || srcPages.length === 0}
              onClick={() => void run()}
            >
              {busy ? "Replacing…" : "Replace Pages"}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
