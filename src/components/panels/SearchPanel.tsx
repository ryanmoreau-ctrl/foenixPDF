import React, { useEffect, useState } from "react";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { docRegistry, useDocStore } from "../../store/docStore";
import { useAppStore } from "../../store/appStore";
import { navigate } from "../Viewport";
import { getTextBoxes, renderPageAtPixelDensity } from "../../core/pdfjs";
import { nativePageTextBoxes, nativeRenderRectDataUrl, nativeSearchDoc } from "../../core/nativeRender";
import { isTauri, searchFolder } from "../../core/commands";
import { openPath } from "../../core/actions";
import { canvasToInk, cropInk, matchTemplateInImage, resampleInk, visualSearchNative, type VisualMatch } from "../../core/visualSearch";
import { uid } from "../../core/id";
import { askText } from "../../core/ask";
import type { Markup } from "../../types";

interface SearchResult {
  docId?: string;
  filePath?: string;
  docName: string;
  page: number;
  snippet: string;
  source: "text" | "ocr" | "markup" | "folder";
  rect?: { x: number; y: number; w: number; h: number };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPattern(query: string, caseSensitive: boolean, wholeWord: boolean, regexMode: boolean): RegExp | null {
  const q = query.trim();
  if (!q) return null;
  try {
    let src = regexMode ? q : escapeRegex(q);
    if (wholeWord) src = `\\b(?:${src})\\b`;
    return new RegExp(src, caseSensitive ? "g" : "gi");
  } catch {
    return null;
  }
}

export function SearchPanel() {
  const docs = useDocStore((s) => s.docs);
  const activeId = useDocStore((s) => s.activeId);
  const doc = docs.find((d) => d.id === activeId);
  const query = useAppStore((s) => s.searchQuery);
  const setQuery = useAppStore((s) => s.setSearchQuery);
  const prefs = useAppStore((s) => s.preferences);
  const setStatus = useAppStore((s) => s.setStatus);

  const [tab, setTab] = useState<"text" | "visual">("text");

  // Text search state
  const [results, setResults] = useState<SearchResult[]>([]);
  const [selectedIdx, setSelectedIdx] = useState<Set<number>>(new Set());
  const [searching, setSearching] = useState(false);
  const [scope, setScope] = useState<"current" | "all" | "markups" | "folder">("current");
  const [folderPath, setFolderPath] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regexMode, setRegexMode] = useState(false);

  // VisualSearch state
  const [vRegion, setVRegion] = useState<{ docId: string; page: number; rect: { x: number; y: number; w: number; h: number } } | null>(null);
  const [vThumb, setVThumb] = useState<string>("");
  const [vSensitivity, setVSensitivity] = useState(0.76);
  const [vRotations, setVRotations] = useState(false);
  const [vScope, setVScope] = useState<"page" | "doc">("page");
  const [vSearching, setVSearching] = useState(false);
  const [vMatches, setVMatches] = useState<VisualMatch[]>([]);
  const [vSelected, setVSelected] = useState<Set<number>>(new Set());

  useEffect(() => {
    if (tab !== "text") return;
    const q = query.trim();
    if (!q) {
      setResults([]);
      setSelectedIdx(new Set());
      return;
    }
    const re = buildPattern(q, caseSensitive, wholeWord, regexMode);
    if (!re) {
      setResults([]);
      return;
    }
    let cancelled = false;
    setSearching(true);
    (async () => {
      const out: SearchResult[] = [];
      if (scope === "folder") {
        if (folderPath && isTauri) {
          try {
            const hits = await searchFolder(folderPath, q, { caseSensitive, wholeWord, regexMode });
            for (const h of hits) {
              out.push({
                filePath: h.path,
                docName: h.path.split(/[\\/]/).pop() ?? h.path,
                page: h.page,
                snippet: h.snippet,
                source: "folder",
              });
            }
          } catch (e) {
            setStatus(`Folder search failed: ${e}`);
          }
        }
      } else if (scope === "markups") {
        const targets = doc ? [doc] : [];
        for (const d of targets) {
          for (const m of d.markups) {
            const hay = `${m.subject} ${m.label} ${m.text ?? ""} ${m.author} ${Object.values(m.custom).join(" ")}`;
            re.lastIndex = 0;
            if (re.test(hay)) {
              out.push({
                docId: d.id,
                docName: d.name,
                page: m.page,
                snippet: `${m.subject || m.type}: ${m.text || m.label || "(no text)"}`,
                source: "markup",
              });
            }
          }
        }
      } else {
        const targets = scope === "current" ? docs.filter((d) => d.id === activeId) : docs;
        for (const d of targets) {
          const reg = docRegistry.get(d.id);
          if (!reg) continue;
          // Fast path: native Rust PDFium search across the entire document in
          // one IPC call (supports literal AND regex queries).
          const nativeHits = await nativeSearchDoc(d.id, q, {
            caseSensitive,
            wholeWord,
            regexMode,
            maxHits: Math.max(1, 500 - out.length),
          });
          if (cancelled) return;
          if (nativeHits !== null) {
            for (const h of nativeHits) {
              if (out.length >= 500) break;
              out.push({
                docId: d.id,
                docName: d.name,
                page: h.page,
                snippet: h.snippet,
                source: "text",
                rect: h.rect,
              });
            }
            for (let pi = 0; pi < d.numPages && out.length < 500; pi++) {
              const ocr = d.ocrText[pi];
              if (!ocr) continue;
              re.lastIndex = 0;
              const om = re.exec(ocr);
              if (om) {
                out.push({
                  docId: d.id,
                  docName: d.name,
                  page: pi,
                  snippet: ocr.slice(Math.max(0, om.index - 32), om.index + om[0].length + 32).trim(),
                  source: "ocr",
                });
              }
            }
            continue;
          }
          for (let i = 1; i <= d.numPages; i++) {
            if (cancelled) return;
            try {
              const boxes =
                (await nativePageTextBoxes(d.id, i - 1)) ??
                (await getTextBoxes(await (await reg.getPdf()).getPage(i), 1));
              for (const b of boxes) {
                re.lastIndex = 0;
                let m: RegExpExecArray | null;
                while ((m = re.exec(b.str)) !== null && out.length < 500) {
                  if (m[0].length === 0) break;
                  const x0 = b.x + (b.charX[m.index] ?? 0);
                  const x1 = b.x + (b.charX[m.index + m[0].length] ?? b.w);
                  out.push({
                    docId: d.id,
                    docName: d.name,
                    page: i - 1,
                    snippet: b.str.slice(Math.max(0, m.index - 24), m.index + m[0].length + 24).trim(),
                    source: "text",
                    rect: { x: x0, y: b.y, w: Math.max(6, x1 - x0), h: Math.max(8, b.h) },
                  });
                }
              }
              const ocr = d.ocrText[i - 1];
              if (ocr) {
                re.lastIndex = 0;
                const om = re.exec(ocr);
                if (om) {
                  out.push({
                    docId: d.id,
                    docName: d.name,
                    page: i - 1,
                    snippet: ocr.slice(Math.max(0, om.index - 32), om.index + om[0].length + 32).trim(),
                    source: "ocr",
                  });
                }
              }
            } catch {
              /* skip */
            }
          }
        }
      }
      if (!cancelled) {
        setResults(out);
        setSelectedIdx(new Set(out.map((_, i) => i)));
        setSearching(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tab, query, docs, doc, scope, activeId, folderPath, caseSensitive, wholeWord, regexMode, setStatus]);

  /** Search & Markup: bulk-apply Highlight / Underline / Strikeout / Redact / Hyperlink onto checked text hits. */
  const applyTextBulkAction = (kind: "highlight" | "underline" | "strikeout" | "redact") => {
    if (!doc) return;
    const chosen = results.filter((r, i) => selectedIdx.has(i) && r.docId === doc.id && r.rect);
    if (!chosen.length) {
      setStatus("Search & Markup: no checked results with page coordinates in this document");
      return;
    }
    const now = Date.now();
    const created: Markup[] = chosen.map((r, i) => {
      const box = r.rect!;
      const yLine = kind === "underline" ? box.y + box.h : box.y + box.h * 0.55;
      const pts =
        kind === "underline" || kind === "strikeout"
          ? [{ x: box.x, y: yLine }, { x: box.x + box.w, y: yLine }]
          : [{ x: box.x, y: box.y }, { x: box.x + box.w, y: box.y + box.h }];
      return {
        id: uid(),
        type: kind,
        page: r.page,
        points: pts,
        text: kind === "redact" ? "REDACTED" : r.snippet,
        subject: kind === "redact" ? "Search Redact" : `Search: ${query}`,
        author: prefs.author,
        createdAt: now + i,
        modifiedAt: now,
        color: kind === "highlight" ? "#ffe066" : kind === "redact" ? "#dc2626" : "#e5484d",
        fillColor: kind === "redact" ? "#000000" : "",
        opacity: kind === "highlight" ? 0.45 : 1,
        fillOpacity: kind === "redact" ? 0.35 : 1,
        lineWidth: kind === "highlight" ? 0 : 1.5,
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
        ...(kind === "redact" ? { redaction: { overlayText: "REDACTED", fillColor: "#000000", textColor: "#ffffff" } } : {}),
      };
    });
    const st = useDocStore.getState();
    st.commit(doc.id, [...doc.markups, ...created]);
    setStatus(`Applied ${kind} to ${created.length} search match${created.length === 1 ? "" : "es"}`);
  };

  /** Pick a symbol region on the active page for VisualSearch. */
  const pickVisualRegion = () => {
    if (!doc) return;
    useAppStore.getState().startRegionPick({
      purpose: "visualSearch",
      label: "VisualSearch: drag a box tightly around the symbol to find",
      onPicked: async (page, rect) => {
        const pickedDocId = useDocStore.getState().active()?.id ?? doc.id;
        setVRegion({ docId: pickedDocId, page, rect });
        setVMatches([]);
        const reg = docRegistry.get(pickedDocId);
        if (reg) {
          const nativeThumb = await nativeRenderRectDataUrl(pickedDocId, page, rect, 1.5);
          if (nativeThumb) {
            setVThumb(nativeThumb);
          } else {
            const canvas = document.createElement("canvas");
            const t = document.createElement("canvas");
            try {
              const pdf = await reg.getPdf();
              const pg = await pdf.getPage(page + 1);
              const { scaleX, scaleY } = await renderPageAtPixelDensity(pg, canvas, 1.5);
              const sx = Math.max(0, Math.min(canvas.width - 1, Math.round(rect.x * scaleX)));
              const sy = Math.max(0, Math.min(canvas.height - 1, Math.round(rect.y * scaleY)));
              const sw = Math.max(1, Math.min(canvas.width - sx, Math.round(rect.w * scaleX)));
              const sh = Math.max(1, Math.min(canvas.height - sy, Math.round(rect.h * scaleY)));
              t.width = Math.max(12, sw);
              t.height = Math.max(12, sh);
              const ctx = t.getContext("2d");
              ctx?.drawImage(canvas, sx, sy, sw, sh, 0, 0, t.width, t.height);
              setVThumb(t.toDataURL("image/png"));
            } catch {
              /* ignore */
            } finally {
              canvas.width = 0;
              canvas.height = 0;
              t.width = 0;
              t.height = 0;
            }
          }
        }
        setStatus("VisualSearch symbol captured — click Search to find matches");
      },
    });
  };

  const runVisualSearch = async () => {
    if (!doc || !vRegion) return;
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    const srcReg = docRegistry.get(vRegion.docId) ?? reg;
    setVSearching(true);
    setVMatches([]);
    const srcCanvas = document.createElement("canvas");
    try {
      const sameDoc = srcReg === reg;
      const pages =
        vScope === "page"
          ? [sameDoc ? vRegion.page : doc.currentPage]
          : Array.from({ length: doc.numPages }, (_, i) => i);
      const nativeFound = await visualSearchNative(
        sameDoc ? doc.id : vRegion.docId,
        vRegion.page,
        vRegion.rect,
        doc.id,
        pages,
        { sensitivity: vSensitivity, searchRotations: vRotations, maxMatches: 250 },
      );
      if (nativeFound !== null) {
        setVMatches(nativeFound);
        setVSelected(new Set(nativeFound.map((_, i) => i)));
        setStatus(`VisualSearch found ${nativeFound.length} match${nativeFound.length === 1 ? "" : "es"}`);
        return;
      }
      const targetPxPerPt = 1.5;
      const srcPdf = await srcReg.getPdf();
      const targetPdf = sameDoc ? srcPdf : await reg.getPdf();
      const srcPage = await srcPdf.getPage(vRegion.page + 1);
      const srcMetrics = await renderPageAtPixelDensity(srcPage, srcCanvas, targetPxPerPt);
      const srcInk = canvasToInk(srcCanvas);
      const tmpl = cropInk(
        srcInk,
        Math.floor(vRegion.rect.x * srcMetrics.scaleX),
        Math.floor(vRegion.rect.y * srcMetrics.scaleY),
        Math.ceil(vRegion.rect.w * srcMetrics.scaleX),
        Math.ceil(vRegion.rect.h * srcMetrics.scaleY),
      );
      const found: VisualMatch[] = [];
      for (const p of pages) {
        const reuseSrc = sameDoc && p === vRegion.page;
        const pg = reuseSrc ? srcPage : await targetPdf.getPage(p + 1);
        const cv = reuseSrc ? srcCanvas : document.createElement("canvas");
        try {
          const metrics = reuseSrc
            ? srcMetrics
            : await renderPageAtPixelDensity(pg, cv, srcMetrics.pxPerPt);
          const ink = reuseSrc ? srcInk : canvasToInk(cv);
          // Resample template if a much larger target sheet clamped below `srcMetrics`
          const pageTmpl =
            reuseSrc
              ? tmpl
              : resampleInk(tmpl, metrics.scaleX / srcMetrics.scaleX, metrics.scaleY / srcMetrics.scaleY);
          const hits = matchTemplateInImage(ink, pageTmpl, {
            page: p,
            pxPerPt: metrics.scaleX,
            scaleY: metrics.scaleY,
            sensitivity: vSensitivity,
            searchRotations: vRotations,
            maxMatches: 250,
          });
          found.push(...hits);
        } finally {
          if (!reuseSrc) {
            cv.width = 0;
            cv.height = 0;
          }
        }
      }
      setVMatches(found);
      setVSelected(new Set(found.map((_, i) => i)));
      setStatus(`VisualSearch found ${found.length} match${found.length === 1 ? "" : "es"}`);
    } catch (e) {
      setStatus(`VisualSearch failed: ${e}`);
    } finally {
      srcCanvas.width = 0;
      srcCanvas.height = 0;
      setVSearching(false);
    }
  };

  const applyVisualBulkAction = async (kind: "measure-count" | "highlight" | "cloud" | "hyperlink") => {
    if (!doc) return;
    const chosen = vMatches.filter((_, i) => vSelected.has(i));
    if (!chosen.length) return;
    const now = Date.now();
    const st = useDocStore.getState();
    if (kind === "hyperlink") {
      const targetRaw = await askText({
        title: "Hyperlink All Visual Matches",
        message: "Target page number (e.g. 2) or URL (https://…):",
        initial: "1",
        confirmLabel: "Apply Links",
      });
      if (!targetRaw || !targetRaw.trim()) return;
      const v = targetRaw.trim();
      const hl: NonNullable<Markup["hyperlink"]> = /^https?:\/\//i.test(v)
        ? { kind: "url", url: v, label: v }
        : { kind: "page", page: Math.max(0, (parseInt(v, 10) || 1) - 1), label: `Page ${parseInt(v, 10) || 1}` };
      const created: Markup[] = chosen.map((m, i) => ({
        id: uid(),
        type: "hyperlink",
        page: m.page,
        points: [
          { x: m.rect.x, y: m.rect.y },
          { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h },
        ],
        text: hl.label ?? v,
        subject: `Visual Link → ${hl.label ?? v}`,
        hyperlink: hl,
        author: prefs.author,
        createdAt: now + i,
        modifiedAt: now,
        color: "#2563eb",
        opacity: 0.9,
        lineWidth: 1,
        lineStyle: "dashed",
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
      }));
      st.commit(doc.id, [...doc.markups, ...created]);
      setStatus(`Added ${created.length} Hyperlinks to VisualSearch matches`);
      return;
    }
    if (kind === "measure-count") {
      // One grouped Count markup per page!
      const byPage = new Map<number, VisualMatch[]>();
      for (const m of chosen) {
        const arr = byPage.get(m.page) ?? [];
        arr.push(m);
        byPage.set(m.page, arr);
      }
      const created: Markup[] = [];
      for (const [page, list] of byPage) {
        created.push({
          id: uid(),
          type: "measure-count",
          page,
          points: list.map((m) => m.center),
          subject: "Auto-Count",
          author: prefs.author,
          createdAt: now,
          modifiedAt: now,
          color: "#2563eb",
          fillColor: "#2563eb",
          opacity: 1,
          fillOpacity: 0.9,
          lineWidth: 1.5,
          lineStyle: "solid",
          fontSize: 10,
          fontFamily: "Helvetica",
          bold: true,
          italic: false,
          align: "center",
          rotation: 0,
          layer: "Default",
          status: "",
          locked: false,
          label: `CNT-${list.length}`,
          countIndex: list.length,
          countSymbol: "circle",
          custom: {},
          arrowStart: false,
          arrowEnd: false,
        });
      }
      st.commit(doc.id, [...doc.markups, ...created]);
      setStatus(`Auto-Count placed ${chosen.length} count markers across ${created.length} page(s)`);
    } else {
      const created: Markup[] = chosen.map((m, i) => ({
        id: uid(),
        type: kind,
        page: m.page,
        points:
          kind === "cloud"
            ? [
                { x: m.rect.x, y: m.rect.y },
                { x: m.rect.x + m.rect.w, y: m.rect.y },
                { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h },
                { x: m.rect.x, y: m.rect.y + m.rect.h },
              ]
            : [
                { x: m.rect.x, y: m.rect.y },
                { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h },
              ],
        subject: "VisualSearch",
        author: prefs.author,
        createdAt: now + i,
        modifiedAt: now,
        color: kind === "highlight" ? "#ffe066" : "#e5484d",
        opacity: kind === "highlight" ? 0.45 : 1,
        lineWidth: 1.5,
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
      }));
      st.commit(doc.id, [...doc.markups, ...created]);
      setStatus(`Marked ${created.length} VisualSearch matches with ${kind}`);
    }
  };

  return (
    <div className="search-panel" style={{ display: "flex", flexDirection: "column", height: "100%", gap: 6 }}>
      <div className="panel-toolbar" style={{ gap: 4 }}>
        <button className={`mini-btn ${tab === "text" ? "active" : ""}`} style={{ flex: 1 }} onClick={() => setTab("text")}>
          Text Search
        </button>
        <button className={`mini-btn ${tab === "visual" ? "active" : ""}`} style={{ flex: 1 }} onClick={() => setTab("visual")}>
          VisualSearch
        </button>
      </div>

      {tab === "text" ? (
        <>
          <div className="panel-toolbar" style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
            <input
              autoFocus
              placeholder="Search text (or regex)…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
              <select value={scope} onChange={(e) => setScope(e.target.value as never)} style={{ flex: 1 }}>
                <option value="current">Current PDF</option>
                <option value="all">All Open PDFs</option>
                <option value="markups">Markups List</option>
                <option value="folder">Folder on Disk…</option>
              </select>
              <button className={`mini-btn ${caseSensitive ? "active" : ""}`} title="Case sensitive" onClick={() => setCaseSensitive(!caseSensitive)}>Aa</button>
              <button className={`mini-btn ${wholeWord ? "active" : ""}`} title="Whole words only" onClick={() => setWholeWord(!wholeWord)}>W</button>
              <button className={`mini-btn ${regexMode ? "active" : ""}`} title="Regular expression" onClick={() => setRegexMode(!regexMode)}>.*</button>
            </div>
            {scope === "folder" && (
              <div style={{ display: "flex", gap: 4 }}>
                <input
                  value={folderPath}
                  placeholder="Folder path…"
                  style={{ flex: 1 }}
                  onChange={(e) => setFolderPath(e.target.value)}
                />
                <button
                  className="mini-btn"
                  onClick={async () => {
                    if (!isTauri) return;
                    const chosen = await dialogOpen({ directory: true });
                    if (typeof chosen === "string") setFolderPath(chosen);
                  }}
                >
                  Browse…
                </button>
              </div>
            )}
          </div>
          {results.length > 0 && scope !== "folder" && scope !== "markups" && (
            <div style={{ display: "flex", gap: 4, flexWrap: "wrap", padding: "0 6px" }}>
              <button className="mini-btn" onClick={() => applyTextBulkAction("highlight")}>Highlight ({selectedIdx.size})</button>
              <button className="mini-btn" onClick={() => applyTextBulkAction("underline")}>Underline</button>
              <button className="mini-btn" onClick={() => applyTextBulkAction("strikeout")}>Strike</button>
              <button className="mini-btn" onClick={() => applyTextBulkAction("redact")}>Mark Redact</button>
            </div>
          )}
          {searching && <div className="panel-empty">Searching…</div>}
          {!searching && query && <div className="panel-subtitle">{results.length} match(es)</div>}
          <div style={{ flex: 1, overflowY: "auto" }}>
            {results.map((r, i) => (
              <div
                key={i}
                className="search-result"
                style={{ display: "flex", gap: 6, alignItems: "flex-start" }}
                onClick={() => {
                  if (r.filePath) {
                    void openPath(r.filePath).then(() => navigate(r.page));
                  } else if (r.docId) {
                    useDocStore.getState().setActive(r.docId);
                    navigate(r.page);
                  }
                }}
              >
                {r.rect && (
                  <input
                    type="checkbox"
                    checked={selectedIdx.has(i)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      const next = new Set(selectedIdx);
                      if (e.target.checked) next.add(i);
                      else next.delete(i);
                      setSelectedIdx(next);
                    }}
                  />
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="sr-loc">
                    {r.docName} — p.{r.page + 1} {r.source !== "text" ? `(${r.source})` : ""}
                  </div>
                  <div className="sr-snippet">…{r.snippet}…</div>
                </div>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div style={{ padding: "0 8px", display: "flex", flexDirection: "column", gap: 8, flex: 1, overflowY: "auto" }}>
          <div style={{ fontSize: 11, opacity: 0.8 }}>
            Select a symbol on the sheet (outlet, fixture, door tag) to find every visual match and bulk-apply Auto-Count or Highlight.
          </div>
          <button className="btn-sm btn-primary" disabled={!doc} onClick={pickVisualRegion}>
            1. Get Rectangle from Sheet…
          </button>
          {vThumb && (
            <div style={{ textAlign: "center", padding: 6, border: "1px solid var(--border)", borderRadius: 4, background: "#fff" }}>
              <img src={vThumb} alt="Template" style={{ maxWidth: "100%", maxHeight: 72 }} />
              {vRegion && (
                <div style={{ fontSize: 10, color: "#475569" }}>
                  Page {vRegion.page + 1} · {Math.round(vRegion.rect.w)}×{Math.round(vRegion.rect.h)} pt
                </div>
              )}
            </div>
          )}
          <label style={{ fontSize: 11, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span>Sensitivity ({Math.round(vSensitivity * 100)}%)</span>
            <input type="range" min={55} max={95} value={Math.round(vSensitivity * 100)} onChange={(e) => setVSensitivity(Number(e.target.value) / 100)} />
          </label>
          <label style={{ fontSize: 11, display: "flex", gap: 6, alignItems: "center" }}>
            <input type="checkbox" checked={vRotations} onChange={(e) => setVRotations(e.target.checked)} />
            Match 90° / 180° / 270° rotations
          </label>
          <select value={vScope} onChange={(e) => setVScope(e.target.value as "page" | "doc")}>
            <option value="page">Current Page</option>
            <option value="doc">All Pages in Document</option>
          </select>
          <button className="btn-sm btn-primary" disabled={!doc || !vRegion || vSearching} onClick={() => void runVisualSearch()}>
            {vSearching ? "Scanning…" : "2. Search for Matches"}
          </button>
          {vMatches.length > 0 && (
            <>
              <div className="panel-subtitle">{vMatches.length} visual match(es)</div>
              <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                <button className="mini-btn" onClick={() => void applyVisualBulkAction("measure-count")}>Auto-Count ({vSelected.size})</button>
                <button className="mini-btn" onClick={() => void applyVisualBulkAction("highlight")}>Highlight</button>
                <button className="mini-btn" onClick={() => void applyVisualBulkAction("cloud")}>Cloud</button>
                <button className="mini-btn" onClick={() => void applyVisualBulkAction("hyperlink")}>Hyperlink…</button>
              </div>
              {vMatches.map((m, i) => (
                <div
                  key={i}
                  className="search-result"
                  style={{ display: "flex", gap: 6, alignItems: "center" }}
                  onClick={() => navigate(m.page)}
                >
                  <input
                    type="checkbox"
                    checked={vSelected.has(i)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      const next = new Set(vSelected);
                      if (e.target.checked) next.add(i);
                      else next.delete(i);
                      setVSelected(next);
                    }}
                  />
                  <span>
                    Page {m.page + 1} · ({Math.round(m.rect.x)}, {Math.round(m.rect.y)}) · {Math.round(m.score * 100)}%
                    {m.rotation ? ` · ${m.rotation}°` : ""}
                  </span>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
