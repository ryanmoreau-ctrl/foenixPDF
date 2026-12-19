import React, { useMemo, useState } from "react";
import { useDocStore } from "../../store/docStore";
import { useAppStore } from "../../store/appStore";
import { allSpacesOf } from "../../core/spaces";
import { formatFlagAction, listDocumentFlags, type UnifiedFlag } from "../../core/flags";
import {
  addUnlinkedFlag,
  deleteSelectedFlag,
  executeFlag,
  openFlagAction,
  openFlagProperties,
  resolveSelectedFlag,
} from "../../core/flagActions";
import { useContextMenu } from "../ContextMenu";
import { Icon } from "../Toolbar";

type ScopeFilter = "all" | "linked" | "unlinked";
type SortMode = "order" | "title" | "page" | "color";

/** Mini colored flag pennant glyph shown on every row in the Flags panel. */
function FlagRowGlyph({ color, linked }: { color: string; linked: boolean }) {
  return (
    <svg width={18} height={16} viewBox="0 0 18 16" aria-hidden style={{ flexShrink: 0 }}>
      <line x1={3} y1={1.5} x2={3} y2={14.5} stroke="currentColor" strokeOpacity={0.75} strokeWidth={1.5} strokeLinecap="round" />
      <polygon
        points="3.5,2 15.5,2 13,5.5 15.5,9 3.5,9"
        fill={color}
        stroke="#1e293b"
        strokeOpacity={0.35}
        strokeWidth={0.75}
        strokeLinejoin="round"
      />
      {linked && <circle cx={3} cy={14.2} r={1.8} fill="var(--accent)" />}
    </svg>
  );
}

/**
 * AEC PDF-compatible **Flags** panel.
 *
 * Lists all Linked Flags (PDF markups) and Unlinked Flags (panel-only action
 * flags) in the active document, with the 5-button AEC PDF panel toolbar:
 * Flag (linked), Add (unlinked), Delete, Action (unlinked only), Properties.
 */
export function FlagsPanel() {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const selection = useDocStore((s) => s.selection);
  const tool = useAppStore((s) => s.tool);
  const setTool = useAppStore((s) => s.setTool);
  const selectedFlagId = useAppStore((s) => s.selectedFlagId);
  const setSelectedFlagId = useAppStore((s) => s.setSelectedFlagId);

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [sortBy, setSortBy] = useState<SortMode>("order");

  const allFlags = useMemo(() => (doc ? listDocumentFlags(doc.markups, doc.flags) : []), [doc]);
  const spaces = useMemo(() => (doc ? allSpacesOf(doc.spaces, doc.markups) : []), [doc]);
  const activeFlag = useMemo(
    () => resolveSelectedFlag(doc, selection, selectedFlagId),
    [doc, selection, selectedFlagId],
  );

  const linkedCount = useMemo(() => allFlags.filter((f) => f.kind === "linked").length, [allFlags]);
  const unlinkedCount = allFlags.length - linkedCount;

  const visibleFlags = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = allFlags.filter((f) => {
      if (scope !== "all" && f.kind !== scope) return false;
      if (!q) return true;
      const sub =
        f.kind === "linked"
          ? `linked page ${(f.page ?? 0) + 1}`
          : formatFlagAction(f.action, doc?.pageLabels ?? [], spaces).toLowerCase();
      return f.title.toLowerCase().includes(q) || sub.includes(q);
    });
    if (sortBy === "title") {
      list = [...list].sort((a, b) => a.title.localeCompare(b.title));
    } else if (sortBy === "page") {
      list = [...list].sort((a, b) => (a.page ?? 999999) - (b.page ?? 999999) || a.title.localeCompare(b.title));
    } else if (sortBy === "color") {
      list = [...list].sort((a, b) => a.color.localeCompare(b.color) || a.title.localeCompare(b.title));
    }
    return list;
  }, [allFlags, scope, query, sortBy, doc?.pageLabels, spaces]);

  if (!doc) return <div className="panel-empty">No document open</div>;

  const openRowMenu = (e: React.MouseEvent, flag: UnifiedFlag) => {
    e.preventDefault();
    e.stopPropagation();
    setSelectedFlagId(flag.id);
    useContextMenu.getState().show(e.clientX, e.clientY, [
      { label: flag.kind === "linked" ? "Go to Flag on Page" : "Run Flag Action", onClick: () => executeFlag(flag, doc) },
      { separator: true, label: "" },
      {
        label: "Action…",
        disabled: flag.kind !== "unlinked",
        onClick: () => openFlagAction(flag.id),
      },
      { label: "Properties…", onClick: () => openFlagProperties(flag.id) },
      { separator: true, label: "" },
      { label: "Delete Flag", onClick: () => deleteSelectedFlag(flag.id) },
    ]);
  };

  const canAction = activeFlag?.kind === "unlinked";
  const canEdit = !!activeFlag;

  return (
    <div className="flags-panel">
      {/* AEC PDF 5-button Flags Panel Toolbar */}
      <div className="flags-toolbar" role="toolbar" aria-label="Flags toolbar">
        <button
          className={`mini-btn flags-tb-btn ${tool === "flag" ? "active" : ""}`}
          title="Flag — click on the PDF page to place a new Linked Flag (Alt+F)"
          aria-pressed={tool === "flag"}
          onClick={() => setTool(tool === "flag" ? "select" : "flag")}
        >
          <Icon name="flag" size={14} />
          <span>Flag</span>
        </button>
        <button
          className="mini-btn flags-tb-btn"
          title="Add — create a new Unlinked Flag in this panel"
          onClick={() => addUnlinkedFlag()}
        >
          <Icon name="flag-add" size={14} />
          <span>Add</span>
        </button>
        <button
          className="mini-btn flags-tb-btn"
          title={
            activeFlag?.kind === "linked"
              ? "Delete selected Linked Flag (removes markup from PDF too)"
              : "Delete selected Flag"
          }
          disabled={!canEdit}
          onClick={() => deleteSelectedFlag()}
        >
          <Icon name="flag-delete" size={14} />
        </button>
        <button
          className="mini-btn flags-tb-btn"
          title={
            activeFlag?.kind === "linked"
              ? "Action is disabled for Linked Flags (they always jump to their markup on the PDF)"
              : "Action — edit the destination or action for the selected Unlinked Flag"
          }
          disabled={!canAction}
          onClick={() => openFlagAction()}
        >
          <Icon name="flag-action" size={14} />
        </button>
        <button
          className="mini-btn flags-tb-btn"
          title="Properties — edit Title, Color, Bold, and Italic"
          disabled={!canEdit}
          onClick={() => openFlagProperties()}
        >
          <Icon name="flag-props" size={14} />
        </button>
      </div>

      {/* Filter & Sort bar */}
      <div className="flags-filter-bar">
        <input
          placeholder="Filter flags…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter flags"
        />
        <select
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as SortMode)}
          title="Sort flags"
          aria-label="Sort flags"
        >
          <option value="order">Order</option>
          <option value="title">Title</option>
          <option value="page">Page</option>
          <option value="color">Color</option>
        </select>
      </div>

      <div className="flags-scope-row" role="tablist" aria-label="Filter by flag type">
        <button className={`mini-btn ${scope === "all" ? "active" : ""}`} onClick={() => setScope("all")}>
          All ({allFlags.length})
        </button>
        <button className={`mini-btn ${scope === "linked" ? "active" : ""}`} onClick={() => setScope("linked")}>
          Linked ({linkedCount})
        </button>
        <button className={`mini-btn ${scope === "unlinked" ? "active" : ""}`} onClick={() => setScope("unlinked")}>
          Unlinked ({unlinkedCount})
        </button>
      </div>

      {/* Flags list */}
      {visibleFlags.length === 0 ? (
        <div className="panel-empty">
          {allFlags.length === 0 ? (
            <>
              <p style={{ margin: "0 0 8px" }}>
                No flags yet. Place a <b>Linked Flag</b> on a PDF page or add an <b>Unlinked Flag</b> for quick navigation &amp; actions.
              </p>
              <div style={{ display: "flex", gap: 6, justifyContent: "center", flexWrap: "wrap" }}>
                <button className="mini-btn" onClick={() => setTool("flag")}>Place Linked Flag</button>
                <button className="mini-btn" onClick={() => addUnlinkedFlag()}>+ Add Unlinked</button>
              </div>
            </>
          ) : (
            "No flags match the current filter."
          )}
        </div>
      ) : (
        <div className="flags-list" role="listbox" aria-label="Document flags">
          {visibleFlags.map((flag) => {
            const selected = activeFlag?.id === flag.id;
            const subtitle =
              flag.kind === "linked"
                ? `Linked · p. ${doc.pageLabels[flag.page ?? 0] ?? (flag.page ?? 0) + 1}`
                : formatFlagAction(flag.action, doc.pageLabels, spaces);
            return (
              <div
                key={flag.id}
                role="option"
                aria-selected={selected}
                className={`flag-row ${selected ? "selected" : ""}`}
                style={{ borderLeftColor: flag.color }}
                onClick={() => executeFlag(flag, doc)}
                onDoubleClick={() => openFlagProperties(flag.id)}
                onContextMenu={(e) => openRowMenu(e, flag)}
              >
                <FlagRowGlyph color={flag.color} linked={flag.kind === "linked"} />
                <div className="flag-row-body">
                  <div
                    className="flag-row-title"
                    style={{
                      fontWeight: flag.bold ? 700 : 500,
                      fontStyle: flag.italic ? "italic" : "normal",
                    }}
                  >
                    {flag.title}
                  </div>
                  <div className="flag-row-sub">{subtitle}</div>
                </div>
                <span className={`flag-badge ${flag.kind === "linked" ? "is-linked" : "is-unlinked"}`}>
                  {flag.kind === "linked" ? "Linked" : "Unlinked"}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="flags-footer">
        {activeFlag
          ? activeFlag.kind === "linked"
            ? "Linked Flag: visible on PDF & Markups List · double-click to edit properties"
            : "Unlinked Flag: panel-only · click Action to jump to page, Space, Snapshot View, URL, or file"
          : "Click a flag to jump/run · double-click for Properties · right-click for menu"}
      </div>
    </div>
  );
}
