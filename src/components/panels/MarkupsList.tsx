import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useDocStore } from "../../store/docStore";
import { useAppStore } from "../../store/appStore";
import type { CustomColumnDef, Markup, MarkupStatus } from "../../types";
import { DEFAULT_STATUS_SETS } from "../../types";
import { computeMeasurement, formatArea, formatLength, formatPageArea, formatPagePoints, formatVolume, measurementLabel, pageUnit } from "../../core/measure";
import { drawnOutline, enclosesArea, outlineArea } from "../../core/geometry";
import { markupsToCSV, markupsToJSON, markupsToXML, download, statusSummary } from "../../core/exportMarkups";
import { createDynamicLegendOnPage, exportMarkupsList } from "../../core/actions";
import { allSpacesOf, spaceForMarkup } from "../../core/spaces";
import { computeTotals, formatCustomColumnValue, formatTotalsSummary, resolveCustomColumns } from "../../core/takeoff";
import { navigate } from "../Viewport";
import { markupText } from "../../core/pasteText";
import { uid } from "../../core/id";

type SortDir = "asc" | "desc";

interface ColDef {
  key: string;
  label: string;
  width: number;
  get: (m: Markup) => string;
  editable?: boolean;
  customDef?: CustomColumnDef;
}

const VIRTUAL_THRESHOLD = 60;
const VIRTUAL_ROW_H = 27;
const VIRTUAL_OVERSCAN = 14;

type FlatListItem =
  | { kind: "group"; key: string; label: string; totals: ReturnType<typeof computeTotals> }
  | { kind: "markup"; markup: Markup };

export function MarkupsList() {
  // Select only the document fields MarkupsList displays — deliberately excluding
  // `currentPage`, `scrollTop`, `dirty`, `zoom`, etc. so scrolling/turning pages
  // NEVER re-renders the markups table or recomputes totals/sorting.
  const docSlice = useDocStore(
    useShallow((s) => {
      const d = s.docs.find((x) => x.id === s.activeId);
      if (!d) return null;
      return {
        id: d.id,
        name: d.name,
        markups: d.markups,
        calibrations: d.calibrations,
        pageLabels: d.pageLabels,
        spaces: d.spaces,
        customColumns: d.customColumns,
        customColumnDefs: d.customColumnDefs,
      };
    }),
  );
  const selection = useDocStore((s) => s.selection);
  const setSelection = useDocStore((s) => s.setSelection);
  const updateMarkup = useDocStore((s) => s.updateMarkup);
  const deleteMarkups = useDocStore((s) => s.deleteMarkups);
  const prefs = useAppStore((s) => s.preferences);
  const openDialog = useAppStore((s) => s.openDialog);

  const [sortKey, setSortKey] = useState<string>("page");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [query, setQuery] = useState("");
  const [filterStatus, setFilterStatus] = useState<string>("*");
  const [filterAuthor, setFilterAuthor] = useState<string>("*");
  const [filterLayer, setFilterLayer] = useState<string>("*");
  const [filterSpace, setFilterSpace] = useState<string>("*");
  const [groupBy, setGroupBy] = useState<string>("");
  const [editCell, setEditCell] = useState<{ id: string; col: string } | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");

  // Virtual window state for the scrollable table wrapper
  const tableWrapRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(320);

  useEffect(() => {
    const el = tableWrapRef.current;
    if (!el) return;
    setViewportH(el.clientHeight || 320);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const h = Math.round(e.contentRect.height);
        if (h > 0) setViewportH((prev) => (prev === h ? prev : h));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [docSlice?.id]);

  const onTableScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const top = e.currentTarget.scrollTop;
    setScrollTop((prev) => (Math.abs(prev - top) >= VIRTUAL_ROW_H / 2 ? top : prev));
  }, []);

  const statusSets = prefs.statusSets?.length ? prefs.statusSets : DEFAULT_STATUS_SETS;
  const allStatuses = useMemo(
    () => ["", ...statusSets.flatMap((s) => s.statuses.map((o) => o.name))],
    [statusSets],
  );
  const colDefs = useMemo(
    () => (docSlice ? resolveCustomColumns(docSlice.customColumns, docSlice.customColumnDefs) : []),
    [docSlice?.customColumns, docSlice?.customColumnDefs],
  );
  const spaces = useMemo(
    () => (docSlice ? allSpacesOf(docSlice.spaces, docSlice.markups) : []),
    [docSlice?.spaces, docSlice?.markups],
  );

  const pageLabels = docSlice?.pageLabels;
  const calibrations = docSlice?.calibrations;

  const cols: ColDef[] = useMemo(() => {
    if (!pageLabels || !calibrations) return [];
    const base: ColDef[] = [
      { key: "page", label: "Page", width: 44, get: (m) => pageLabels[m.page] ?? String(m.page + 1) },
      { key: "label", label: "Label", width: 60, get: (m) => m.label },
      { key: "subject", label: "Subject", width: 110, get: (m) => m.subject, editable: true },
      { key: "type", label: "Type", width: 76, get: (m) => m.type },
      { key: "space", label: "Space", width: 92, get: (m) => spaceForMarkup(m, spaces) },
      { key: "author", label: "Author", width: 80, get: (m) => m.author },
      { key: "date", label: "Date", width: 120, get: (m) => new Date(m.createdAt).toLocaleString() },
      { key: "status", label: "Status", width: 90, get: (m) => m.status, editable: true },
      { key: "layer", label: "Layer", width: 76, get: (m) => m.layer },
      { key: "measurement", label: "Measurement", width: 96, get: (m) => measurementLabel(m, calibrations, prefs) },
      {
        key: "wallArea",
        label: "Wall Area",
        width: 78,
        get: (m) => {
          const r = computeMeasurement(m, calibrations, prefs);
          return r?.wallAreaSqInches ? formatArea(r.wallAreaSqInches, prefs) : "";
        },
      },
      {
        key: "slope",
        label: "Slope",
        width: 62,
        get: (m) => (m.slope ? `${m.slope}${m.slopeMode === "degrees" ? "°" : m.slopeMode === "rise-run" ? ":12" : "%"}` : ""),
      },
      {
        key: "replies",
        label: "Replies",
        width: 52,
        get: (m) => (m.replies?.length ? `💬 ${m.replies.length}` : ""),
      },
      {
        key: "captures",
        label: "Photos",
        width: 52,
        get: (m) => (m.captures?.length ? `📷 ${m.captures.length}` : ""),
      },
      {
        key: "points",
        label: `Points (${pageUnit(prefs)})`,
        width: 160,
        get: (m) => formatPagePoints(drawnOutline(m), prefs),
      },
      {
        key: "pageArea",
        label: "Enclosed area",
        width: 84,
        get: (m) => (enclosesArea(m) ? formatPageArea(outlineArea(m), prefs) : ""),
      },
      { key: "comment", label: "Comment", width: 130, get: (m) => m.text ?? "", editable: true },
    ];
    for (const cd of colDefs) {
      base.push({
        key: `custom:${cd.name}`,
        label: cd.type === "formula" ? `ƒ ${cd.name}` : cd.name,
        width: 88,
        get: (m) => formatCustomColumnValue(m, cd, colDefs, calibrations, prefs),
        editable: cd.type !== "formula",
        customDef: cd,
      });
    }
    return base;
  }, [pageLabels, calibrations, prefs, spaces, colDefs]);

  // Per-Markup formatted cell cache tied to `cols` identity: unchanged markups
  // never recompute dates, measurements, geometry, or formulas across edits/scrolls.
  const cellCache = useMemo(() => new WeakMap<Markup, string[]>(), [cols]);
  const getCells = useCallback(
    (m: Markup): string[] => {
      let cached = cellCache.get(m);
      if (!cached) {
        cached = cols.map((c) => c.get(m));
        cellCache.set(m, cached);
      }
      return cached;
    },
    [cellCache, cols],
  );

  const markups = docSlice?.markups;
  const authors = useMemo(() => (markups ? [...new Set(markups.map((m) => m.author))] : []), [markups]);
  const layers = useMemo(() => (markups ? [...new Set(markups.map((m) => m.layer))] : []), [markups]);
  const spaceNames = useMemo(
    () => (markups ? [...new Set(markups.map((m) => spaceForMarkup(m, spaces)).filter(Boolean))] : []),
    [markups, spaces],
  );
  const summary = useMemo(() => (markups ? statusSummary(markups) : {}), [markups]);
  const selectionSet = useMemo(() => new Set(selection), [selection]);

  const rows = useMemo(() => {
    if (!markups) return [];
    let out = markups.slice();
    if (filterStatus !== "*") out = out.filter((m) => (m.status || "(none)") === filterStatus);
    if (filterAuthor !== "*") out = out.filter((m) => m.author === filterAuthor);
    if (filterLayer !== "*") out = out.filter((m) => m.layer === filterLayer);
    if (filterSpace !== "*") out = out.filter((m) => (spaceForMarkup(m, spaces) || "(outside)") === filterSpace);
    if (query.trim()) {
      const q = query.toLowerCase();
      out = out.filter((m) => getCells(m).some((v) => v.toLowerCase().includes(q)));
    }
    const colIdx = cols.findIndex((c) => c.key === sortKey);
    if (colIdx >= 0) {
      out.sort((a, b) => {
        const cmp =
          sortKey === "page"
            ? a.page - b.page
            : getCells(a)[colIdx].localeCompare(getCells(b)[colIdx], undefined, { numeric: true });
        return sortDir === "asc" ? cmp : -cmp;
      });
    }
    return out;
  }, [markups, query, filterStatus, filterAuthor, filterLayer, filterSpace, sortKey, sortDir, cols, spaces, getCells]);

  const grandTotals = useMemo(
    () => (calibrations ? computeTotals(rows, calibrations, prefs, colDefs) : null),
    [calibrations, rows, prefs, colDefs],
  );

  const flatItems = useMemo<FlatListItem[]>(() => {
    if (!calibrations) return [];
    const groupIdx = groupBy ? cols.findIndex((c) => c.key === groupBy) : -1;
    if (groupIdx < 0) {
      return rows.map((markup) => ({ kind: "markup", markup }));
    }
    const groups = new Map<string, Markup[]>();
    for (const m of rows) {
      const g = getCells(m)[groupIdx] || "(blank)";
      let arr = groups.get(g);
      if (!arr) {
        arr = [];
        groups.set(g, arr);
      }
      arr.push(m);
    }
    const out: FlatListItem[] = [];
    for (const [g, groupRows] of groups) {
      out.push({ kind: "group", key: `grp:${g}`, label: g, totals: computeTotals(groupRows, calibrations, prefs, colDefs) });
      for (const markup of groupRows) {
        out.push({ kind: "markup", markup });
      }
    }
    return out;
  }, [calibrations, groupBy, cols, rows, getCells, prefs, colDefs]);

  if (!docSlice) return <div className="panel-empty">No document open</div>;

  const activeDetail = detailId ? docSlice.markups.find((m) => m.id === detailId) : null;

  const commitEdit = (m: Markup, col: ColDef, value: string) => {
    if (col.key === "subject") updateMarkup(docSlice.id, m.id, { subject: value });
    else if (col.key === "comment") updateMarkup(docSlice.id, m.id, { text: markupText(value) });
    else if (col.key === "status") {
      const status = value as MarkupStatus;
      if (status !== m.status) {
        const hist = [
          ...(m.statusHistory ?? []),
          { status, author: prefs.author, timestamp: Date.now() },
        ];
        updateMarkup(docSlice.id, m.id, { status, statusHistory: hist });
      }
    } else if (col.key.startsWith("custom:")) {
      updateMarkup(docSlice.id, m.id, { custom: { ...m.custom, [col.key.slice(7)]: value } });
    }
    setEditCell(null);
  };

  const addReply = (m: Markup) => {
    const txt = replyDraft.trim();
    if (!txt) return;
    const reply = { id: uid(), author: prefs.author, text: txt, createdAt: Date.now() };
    updateMarkup(docSlice.id, m.id, { replies: [...(m.replies ?? []), reply] });
    setReplyDraft("");
  };

  const addCapturePhoto = (m: Markup) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = () => {
      const f = input.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        const cap = { id: uid(), name: f.name, caption: f.name, dataUrl: String(reader.result || ""), createdAt: Date.now() };
        updateMarkup(docSlice.id, m.id, { captures: [...(m.captures ?? []), cap] });
      };
      reader.readAsDataURL(f);
    };
    input.click();
  };

  const exportFmt = (fmt: "csv" | "xml" | "json") => {
    const fullDoc = useDocStore.getState().docs.find((d) => d.id === docSlice.id);
    if (!fullDoc) return;
    const base = fullDoc.name.replace(/\.pdf$/i, "");
    if (fmt === "csv") download(`${base}-markups.csv`, markupsToCSV(fullDoc, prefs), "text/csv");
    else if (fmt === "xml") download(`${base}-markups.xml`, markupsToXML(fullDoc, prefs), "application/xml");
    else download(`${base}-markups.json`, markupsToJSON(fullDoc, prefs), "application/json");
  };

  const renderCellEditor = (m: Markup, c: ColDef) => {
    if (c.key === "status") {
      return (
        <select autoFocus defaultValue={m.status} onChange={(e) => commitEdit(m, c, e.target.value)} onBlur={() => setEditCell(null)}>
          {allStatuses.map((s) => (
            <option key={s} value={s}>{s || "(none)"}</option>
          ))}
        </select>
      );
    }
    const cd = c.customDef;
    if (cd?.type === "choice" && cd.choices?.length) {
      return (
        <select
          autoFocus
          defaultValue={m.custom[cd.name] ?? ""}
          onChange={(e) => commitEdit(m, c, e.target.value)}
          onBlur={() => setEditCell(null)}
        >
          <option value="">(none)</option>
          {cd.choices.map((ch) => (
            <option key={ch.label} value={ch.label}>{ch.label}</option>
          ))}
        </select>
      );
    }
    if (cd?.type === "date") {
      return (
        <input
          type="date"
          autoFocus
          defaultValue={m.custom[cd.name] ?? ""}
          onBlur={(e) => commitEdit(m, c, e.target.value)}
          onChange={(e) => commitEdit(m, c, e.target.value)}
        />
      );
    }
    const rawDefault = cd ? (m.custom[cd.name] ?? "") : c.get(m);
    return (
      <input
        autoFocus
        type={cd && (cd.type === "number" || cd.type === "currency") ? "number" : "text"}
        step="any"
        defaultValue={rawDefault}
        onBlur={(e) => commitEdit(m, c, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commitEdit(m, c, (e.target as HTMLInputElement).value);
          if (e.key === "Escape") setEditCell(null);
        }}
      />
    );
  };

  const renderRow = (m: Markup) => {
    const cells = getCells(m);
    const isSel = selectionSet.has(m.id);
    return (
      <tr
        key={m.id}
        className={isSel ? "selected" : ""}
        onClick={(e) => {
          if (e.shiftKey || e.ctrlKey || e.metaKey) {
            setSelection(isSel ? selection.filter((x) => x !== m.id) : [...selection, m.id]);
          } else {
            setSelection([m.id]);
          }
        }}
        onDoubleClick={() => {
          setSelection([m.id]);
          navigate(m.page);
        }}
      >
        {cols.map((c, ci) => {
          const isCheckbox = c.customDef?.type === "checkbox";
          const val = cells[ci];
          return (
            <td
              key={c.key}
              style={{ maxWidth: c.width * 2 }}
              onDoubleClick={(e) => {
                if (c.editable && !isCheckbox) {
                  e.stopPropagation();
                  setEditCell({ id: m.id, col: c.key });
                }
              }}
            >
              {isCheckbox && c.customDef ? (
                <input
                  type="checkbox"
                  checked={m.custom[c.customDef.name] === "true" || m.custom[c.customDef.name] === "1"}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => commitEdit(m, c, e.target.checked ? "true" : "false")}
                />
              ) : editCell?.id === m.id && editCell.col === c.key ? (
                renderCellEditor(m, c)
              ) : (
                <span title={val}>{val}</span>
              )}
            </td>
          );
        })}
        <td className="row-actions">
          <button
            title="Replies, Status History & Capture Photos"
            onClick={(e) => {
              e.stopPropagation();
              setDetailId(detailId === m.id ? null : m.id);
            }}
          >
            💬
          </button>
          <button title="Zoom to markup" onClick={(e) => { e.stopPropagation(); setSelection([m.id]); navigate(m.page); }}>⤢</button>
          <button title="Delete" onClick={(e) => { e.stopPropagation(); deleteMarkups(docSlice.id, [m.id]); }}>×</button>
        </td>
      </tr>
    );
  };

  const renderTotalsCells = (label: string, t: ReturnType<typeof computeTotals>, isGrand: boolean, rowKey?: string) => (
    <tr
      key={rowKey}
      className={isGrand ? "ml-grand-total" : "group-row"}
      style={{
        fontWeight: 600,
        background: isGrand ? "var(--bg-hover)" : undefined,
        position: isGrand ? "sticky" : undefined,
        bottom: isGrand ? 0 : undefined,
      }}
    >
      {cols.map((c, idx) => {
        if (idx === 0) return <td key={c.key} colSpan={3}>{label} ({t.rowCount})</td>;
        if (idx === 1 || idx === 2) return null;
        if (c.key === "measurement") {
          const parts: string[] = [];
          if (t.countTotal > 0) parts.push(`#${t.countTotal}`);
          if (t.lengthIn > 0.001) parts.push(formatLength(t.lengthIn, prefs));
          if (t.areaSqIn > 0.001) parts.push(formatArea(t.areaSqIn, prefs));
          if (t.volumeCuIn > 0.001) parts.push(formatVolume(t.volumeCuIn, prefs));
          return <td key={c.key}>{parts.join(" · ")}</td>;
        }
        if (c.key === "wallArea") {
          return <td key={c.key}>{t.wallAreaSqIn > 0.001 ? formatArea(t.wallAreaSqIn, prefs) : ""}</td>;
        }
        if (c.customDef && t.customTotals[c.customDef.name] != null) {
          const val = t.customTotals[c.customDef.name];
          const dp = c.customDef.decimals ?? 2;
          const sym = c.customDef.currencySymbol ?? (c.customDef.type === "currency" ? "$" : "");
          return <td key={c.key}>{sym}{val.toFixed(dp)}</td>;
        }
        return <td key={c.key} />;
      })}
      <td />
    </tr>
  );

  // Compute virtualized slice when the markup list is large (> 60 rows)
  const useVirtual = flatItems.length > VIRTUAL_THRESHOLD;
  const startIdx = useVirtual ? Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_H) - VIRTUAL_OVERSCAN) : 0;
  const visibleCount = useVirtual ? Math.ceil(viewportH / VIRTUAL_ROW_H) + VIRTUAL_OVERSCAN * 2 : flatItems.length;
  const endIdx = useVirtual ? Math.min(flatItems.length, startIdx + visibleCount) : flatItems.length;
  const topPad = useVirtual ? startIdx * VIRTUAL_ROW_H : 0;
  const bottomPad = useVirtual ? Math.max(0, (flatItems.length - endIdx) * VIRTUAL_ROW_H) : 0;
  const visibleItems = useVirtual ? flatItems.slice(startIdx, endIdx) : flatItems;

  return (
    <div className="markups-list" style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div className="panel-toolbar wrap">
        <input placeholder="Search markups…" value={query} onChange={(e) => setQuery(e.target.value)} style={{ flex: 1, minWidth: 100 }} />
        <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} title="Filter by status">
          <option value="*">Status: all</option>
          {Object.keys(summary).map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select value={filterAuthor} onChange={(e) => setFilterAuthor(e.target.value)} title="Filter by author">
          <option value="*">Author: all</option>
          {authors.map((a) => (
            <option key={a} value={a}>{a}</option>
          ))}
        </select>
        <select value={filterLayer} onChange={(e) => setFilterLayer(e.target.value)} title="Filter by layer">
          <option value="*">Layer: all</option>
          {layers.map((l) => (
            <option key={l} value={l}>{l}</option>
          ))}
        </select>
        {spaceNames.length > 0 && (
          <select value={filterSpace} onChange={(e) => setFilterSpace(e.target.value)} title="Filter by Space">
            <option value="*">Space: all</option>
            {spaceNames.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        )}
        <select value={groupBy} onChange={(e) => setGroupBy(e.target.value)} title="Group by">
          <option value="">No grouping</option>
          {cols.filter((c) => c.key !== "comment" && c.key !== "points").map((c) => (
            <option key={c.key} value={c.key}>Group: {c.label}</option>
          ))}
        </select>
        <button className="mini-btn" title="Manage typed & formula custom columns" onClick={() => openDialog("customColumns")}>Columns…</button>
        <button className="mini-btn" title="Manage custom status sets" onClick={() => openDialog("statusSets")}>Statuses…</button>
        <button className="mini-btn" title="Place a live Dynamic Legend on this page" onClick={() => createDynamicLegendOnPage({ scope: "page" })}>Legend</button>
        <button className="mini-btn" title="Formatted PDF Markup Summary Report" onClick={() => void exportMarkupsList("pdf")}>PDF Summary</button>
        <button className="mini-btn" title="Export Excel (.xlsx) takeoff workbook with SUM formulas" onClick={() => void exportMarkupsList("xlsx")}>Excel</button>
        <button className="mini-btn" title="Quantity Link — sync takeoff totals into an Excel estimating template" onClick={() => openDialog("quantityLink")}>Qty Link</button>
        <button className="mini-btn" title="Export CSV" onClick={() => exportFmt("csv")}>CSV</button>
        <button className="mini-btn" title="Export XML" onClick={() => exportFmt("xml")}>XML</button>
        <button className="mini-btn" title="Export JSON" onClick={() => exportFmt("json")}>JSON</button>
      </div>
      <div className="status-summary">
        {Object.entries(summary).map(([s, n]) => (
          <span key={s} className={`status-chip st-${s.replace(/\s/g, "") || "none"}`} title={`Filter by ${s}`} onClick={() => setFilterStatus(filterStatus === s ? "*" : s)}>
            {s}: {n}
          </span>
        ))}
        <span className="status-chip">Total: {rows.length}</span>
        {grandTotals && formatTotalsSummary(grandTotals, prefs) && (
          <span className="status-chip" style={{ fontWeight: 600 }}>
            {formatTotalsSummary(grandTotals, prefs)}
          </span>
        )}
      </div>
      <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
        <div ref={tableWrapRef} onScroll={onTableScroll} className="ml-table-wrap" style={{ flex: 1, minWidth: 0 }}>
          <table className="ml-table">
            <thead>
              <tr>
                {cols.map((c) => (
                  <th
                    key={c.key}
                    style={{ minWidth: c.width }}
                    onClick={() => {
                      if (sortKey === c.key) setSortDir(sortDir === "asc" ? "desc" : "asc");
                      else {
                        setSortKey(c.key);
                        setSortDir("asc");
                      }
                    }}
                  >
                    {c.label} {sortKey === c.key ? (sortDir === "asc" ? "▲" : "▼") : ""}
                  </th>
                ))}
                <th style={{ minWidth: 68 }} />
              </tr>
            </thead>
            <tbody>
              {topPad > 0 && (
                <tr aria-hidden="true" style={{ height: topPad, pointerEvents: "none" }}>
                  <td colSpan={cols.length + 1} style={{ padding: 0, border: 0 }} />
                </tr>
              )}
              {visibleItems.map((item) =>
                item.kind === "group"
                  ? renderTotalsCells(item.label, item.totals, false, item.key)
                  : renderRow(item.markup),
              )}
              {bottomPad > 0 && (
                <tr aria-hidden="true" style={{ height: bottomPad, pointerEvents: "none" }}>
                  <td colSpan={cols.length + 1} style={{ padding: 0, border: 0 }} />
                </tr>
              )}
            </tbody>
            {grandTotals && rows.length > 0 && <tfoot>{renderTotalsCells("Grand Total", grandTotals, true)}</tfoot>}
          </table>
          {rows.length === 0 && <div className="panel-empty">No markups match</div>}
        </div>
        {activeDetail && (
          <div
            style={{
              width: 300,
              borderLeft: "1px solid var(--border)",
              padding: 8,
              overflowY: "auto",
              background: "var(--bg-panel)",
              fontSize: 12,
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>{activeDetail.subject || activeDetail.type}</strong>
              <button className="mini-btn" onClick={() => setDetailId(null)}>×</button>
            </div>
            <div>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>Replies ({activeDetail.replies?.length ?? 0})</div>
              {(activeDetail.replies ?? []).map((r) => (
                <div key={r.id} style={{ padding: "4px 6px", marginBottom: 4, borderRadius: 4, background: "var(--bg-hover)" }}>
                  <div style={{ fontSize: 10, opacity: 0.7 }}>{r.author} · {new Date(r.createdAt).toLocaleString()}</div>
                  <div>{r.text}</div>
                </div>
              ))}
              <div style={{ display: "flex", gap: 4 }}>
                <input
                  value={replyDraft}
                  placeholder="Write a reply…"
                  style={{ flex: 1 }}
                  onChange={(e) => setReplyDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") addReply(activeDetail);
                  }}
                />
                <button className="mini-btn" onClick={() => addReply(activeDetail)}>Reply</button>
              </div>
            </div>
            <div>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>Status History ({activeDetail.statusHistory?.length ?? 0})</div>
              {(activeDetail.statusHistory ?? []).length === 0 ? (
                <div style={{ fontSize: 11, opacity: 0.65 }}>No status changes recorded yet</div>
              ) : (
                (activeDetail.statusHistory ?? []).map((h, i) => (
                  <div key={i} style={{ fontSize: 11, padding: "2px 0", borderBottom: "1px solid var(--border)" }}>
                    <b>{h.status || "(none)"}</b> — {h.author} · {new Date(h.timestamp).toLocaleString()}
                  </div>
                ))
              )}
            </div>
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                <span style={{ fontWeight: 600 }}>Capture Photos ({activeDetail.captures?.length ?? 0})</span>
                <button className="mini-btn" onClick={() => addCapturePhoto(activeDetail)}>+ Photo</button>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                {(activeDetail.captures ?? []).map((cap) => (
                  <div key={cap.id} style={{ border: "1px solid var(--border)", borderRadius: 4, overflow: "hidden", position: "relative" }}>
                    <img src={cap.dataUrl} alt={cap.name} style={{ width: "100%", height: 72, objectFit: "cover", display: "block" }} />
                    <div style={{ fontSize: 10, padding: "2px 4px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {cap.caption || cap.name}
                    </div>
                    <button
                      className="mini-btn"
                      title="Remove photo"
                      style={{ position: "absolute", top: 2, right: 2, padding: "0 4px" }}
                      onClick={() =>
                        updateMarkup(docSlice.id, activeDetail.id, {
                          captures: (activeDetail.captures ?? []).filter((x) => x.id !== cap.id),
                        })
                      }
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
