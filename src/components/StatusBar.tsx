import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { MAX_PANES, useAppStore, type SyncMode } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { calibrationAt, calibrationForPage, fromInches } from "../core/measure";
import type { Calibration, LengthUnit, ViewMode } from "../types";
import { navigate, navigateDelta } from "./Viewport";
import { Icon } from "./Toolbar";
import { openSetScaleDialog } from "./SetScaleDialog";

interface StatusDocSlice {
  id: string;
  numPages: number;
  pageLabels: string[];
  viewMode: ViewMode;
  calibrations: Calibration[];
}

/** Isolated status message text so frequent `setStatus` updates never re-render sibling controls. */
const StatusText = React.memo(function StatusText() {
  const status = useAppStore((s) => s.statusMessage);
  return (
    <span className="sb-cell sb-status sb-stretch" title={status || undefined}>
      <span className="sb-status-text">{status}</span>
    </span>
  );
});

/**
 * Two sides with the page navigation between them. The workspace's own layout
 * comes first (view mode, splits, the Markups List), then the status message;
 * the readouts and the drawing aids are on the right.
 */
export const StatusBar = React.memo(function StatusBar() {
  const defaultUnit = useAppStore((s) => s.preferences.defaultUnit);
  // Subscribe only to status-bar fields (never `markups`, `dirty`, `layers`, etc.)
  // so drawing/editing markups does not re-render the status bar chrome.
  const doc = useDocStore(
    useShallow((s): StatusDocSlice | null => {
      const d = s.docs.find((x) => x.id === s.activeId);
      return d
        ? {
            id: d.id,
            numPages: d.numPages,
            pageLabels: d.pageLabels,
            viewMode: d.viewMode,
            calibrations: d.calibrations,
          }
        : null;
    }),
  );
  // Subscribe only to the primitive page index — never to the pane object — so
  // wheel-zooming only re-renders `ZoomControl`, not the entire status bar.
  const page = useAppStore((s) => s.panes[s.activePane]?.currentPage ?? 0);
  const cal = doc ? calibrationForPage(doc.calibrations, page) : undefined;
  const barRef = useRef<HTMLDivElement>(null);
  useCentredNav(barRef, !!doc);

  return (
    <div className="statusbar" ref={barRef}>
      <div className="sb-side sb-left">
        {doc && <ViewModeControls docId={doc.id} viewMode={doc.viewMode} />}
        {doc && <SplitControls />}
        {doc && <MarkupsToggle />}
        {/* The text is positioned inside the cell, so however long a message
            is it can only be cut short, never push the navigation along. */}
        <StatusText />
        {doc && <CursorReadout />}
      </div>
      {doc && <PageNav docId={doc.id} numPages={doc.numPages} pageLabels={doc.pageLabels} page={page} />}
      <div className="sb-side sb-right">
        {doc && <ZoomControl />}
        <span className="sb-spacer sb-stretch" />
        {doc && <DrawingAidToggles />}
        {doc && <SnapToggles />}
        {doc && <ReuseToggle />}
        {doc && (
          <>
            <ScaleReadout calibrations={doc.calibrations} page={page} pageCal={cal?.label} />
            <span className="sb-cell" title="Units">{defaultUnit}</span>
          </>
        )}
        {!doc && <span className="sb-cell">No document</span>}
      </div>
    </div>
  );
});

/** Labels a short side folds away, in two steps (`sb-fold-1`, then `sb-fold-2`). */
const FOLD_LEVELS = 2;
/** Room to spare before a folded side unfolds, so a readout changing width under the cursor cannot fold and unfold it on every move. */
const UNFOLD_SLACK_PX = 16;

/**
 * What a side's controls take, its stretchy cells (the status message, the
 * spacer) counted at their least.
 */
function sideNeeds(side: HTMLElement): number {
  const kids = Array.from(side.children) as HTMLElement[];
  if (!kids.length) return 0;
  let need = kids[kids.length - 1].getBoundingClientRect().right - kids[0].getBoundingClientRect().left;
  for (const k of kids) {
    if (k.classList.contains("sb-stretch")) {
      need -= k.getBoundingClientRect().width - (parseFloat(getComputedStyle(k).minWidth) || 0);
    }
  }
  return need;
}

/** Folds `side` the least that fits it in `room`, and says what it then needs. */
function foldToFit(side: HTMLElement, room: number): number {
  const was = Number(side.dataset.fold ?? 0);
  let need = 0;
  for (let level = 0; level <= FOLD_LEVELS; level++) {
    side.dataset.fold = String(level);
    need = sideNeeds(side);
    if (need <= (level < was ? room - UNFOLD_SLACK_PX : room)) break;
  }
  return need;
}

/**
 * Keeps the page navigation over the middle of the document area, not of the
 * window — with Thumbnails open on the left, as it is by default, the two are
 * 150px apart. Each side of the bar grows from a basis equal to the dock below
 * it (`--sb-inset-*`), so adding the docks back on equal terms puts the middle
 * where the pages' middle is, whichever panels are open and however wide.
 *
 * At the default 1480px window there is less room right of that middle than the
 * zoom, snap, scale and units controls take, so a side short of room folds
 * labels away before anything moves. Each side is measured unfolded and folded
 * again inside one frame, so nothing flickers. Only a side that does not fit
 * even folded pushes the navigation off centre, which is still better than
 * covering a control.
 */
function useCentredNav(barRef: React.RefObject<HTMLDivElement>, hasDoc: boolean) {
  useLayoutEffect(() => {
    const bar = barRef.current;
    const left = bar?.querySelector<HTMLElement>(":scope > .sb-left");
    const right = bar?.querySelector<HTMLElement>(":scope > .sb-right");
    if (!bar || !left || !right) return;
    // App's docks, either side of the document area; they never unmount.
    const docks = [".dock-left", ".dock-right"].map((s) => document.querySelector<HTMLElement>(s));
    let frame = 0;

    const fit = () => {
      frame = 0;
      const [l, r] = docks.map((d) => d?.getBoundingClientRect().width ?? 0);
      bar.style.setProperty("--sb-inset-left", `${l}px`);
      bar.style.setProperty("--sb-inset-right", `${r}px`);
      const nav = bar.querySelector<HTMLElement>(":scope > .sb-pagenav");
      if (!nav) {
        left.dataset.fold = right.dataset.fold = "0";
        return;
      }
      const cs = getComputedStyle(bar);
      const room =
        bar.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) -
        2 * (parseFloat(cs.columnGap) || 0) - nav.getBoundingClientRect().width;
      // The widths that centre it: what the flex layout gives each side when both fit.
      const fairL = (room + l - r) / 2;
      const fairR = room - fairL;
      const needL = foldToFit(left, fairL);
      const needR = foldToFit(right, fairR);
      // A side that does not fit even folded takes its room from the other.
      if (needR > fairR) foldToFit(left, room - needR);
      else if (needL > fairL) foldToFit(right, room - needL);
    };

    // Deferred to a frame: folding inside the observer's own callback would
    // resize what it observes and trip its loop limit.
    const refit = () => {
      if (!frame) frame = requestAnimationFrame(fit);
    };
    const ro = new ResizeObserver(refit);
    // The bar (the window), the docks (panels opening, resizing, changing
    // sides) and every control (a split adding buttons, a count growing).
    const nav = bar.querySelector(":scope > .sb-pagenav");
    for (const el of [bar, ...docks, nav, ...Array.from(left.children), ...Array.from(right.children)]) {
      if (el) ro.observe(el);
    }
    fit();
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [barRef, hasDoc]);
}

/**
 * Where the cursor is on the sheet, always at 1:1. Updated imperatively via a
 * store subscription on refs so moving the cursor across a drawing triggers
 * zero React reconciliations while keeping pixel-identical readout formatting.
 */
const CursorReadout = React.memo(function CursorReadout() {
  const unit = useAppStore((s) => s.preferences.defaultUnit);
  const spanRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const tagRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const u: LengthUnit = unit === "ft-in" ? "in" : unit;
    const toU = (pts: number) => fromInches(pts / 72, u);
    const dp = u === "mm" ? 1 : u === "cm" ? 2 : u === "m" ? 3 : 2;
    const apply = (cur: { page: number; x: number; y: number } | null) => {
      const span = spanRef.current;
      const txt = textRef.current;
      const tag = tagRef.current;
      if (!span || !txt || !tag) return;
      if (!cur) {
        span.className = "sb-cell sb-coords sb-coords-idle";
        span.title = "";
        txt.textContent = "x: –  y: –";
        tag.style.display = "none";
      } else {
        span.className = "sb-cell sb-coords";
        span.title = `Cursor position on page ${cur.page + 1} at 1:1 — ${cur.x.toFixed(1)}, ${cur.y.toFixed(1)} pt (origin top-left)`;
        txt.textContent = `x: ${toU(cur.x).toFixed(dp)}  y: ${toU(cur.y).toFixed(dp)} ${u} `;
        tag.style.display = "";
      }
    };
    apply(useAppStore.getState().cursorPoint);
    return useAppStore.subscribe((state, prev) => {
      if (state.cursorPoint !== prev.cursorPoint) apply(state.cursorPoint);
    });
  }, [unit]);

  return (
    <span ref={spanRef} className="sb-cell sb-coords sb-coords-idle">
      <span ref={textRef}>x: –  y: –</span>
      <span ref={tagRef} className="sb-coords-tag" style={{ display: "none" }}>1:1</span>
    </span>
  );
});

/** Page navigation: first / previous / page box / next / last. */
const PageNav = React.memo(function PageNav({
  docId,
  numPages,
  pageLabels,
  page,
}: {
  docId: string;
  numPages: number;
  pageLabels: string[];
  page: number;
}) {
  const [draft, setDraft] = useState(String(page + 1));

  // Follow the focused split while it is not being typed into
  useEffect(() => {
    setDraft(String(page + 1));
  }, [page, docId]);

  const commit = (raw: string) => {
    const n = parseInt(raw, 10);
    if (!isNaN(n) && n >= 1 && n <= numPages) navigate(n - 1);
    else setDraft(String(page + 1));
  };

  const first = page <= 0;
  const last = page >= numPages - 1;
  const label = pageLabels[page];

  return (
    <div className="sb-group sb-pagenav">
      <button className="sb-btn" title="First page (Home)" disabled={first} onClick={() => navigate(0)}>
        <Icon name="first-page" size={14} />
      </button>
      <button className="sb-btn" title="Previous page (PgUp)" disabled={first} onClick={() => navigateDelta(-1)}>
        <Icon name="prev" size={14} />
      </button>
      <input
        className="sb-page-input"
        value={draft}
        title="Page number"
        aria-label="Page number"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
          if (e.key === "Escape") setDraft(String(page + 1));
          e.stopPropagation();
        }}
      />
      <span className="sb-cell sb-page-total">
        of {numPages}
        {label && label !== String(page + 1) ? ` (${label})` : ""}
      </span>
      <button className="sb-btn" title="Next page (PgDn)" disabled={last} onClick={() => navigateDelta(1)}>
        <Icon name="next" size={14} />
      </button>
      <button className="sb-btn" title="Last page (End)" disabled={last} onClick={() => navigate(numPages - 1)}>
        <Icon name="last-page" size={14} />
      </button>
    </div>
  );
});

const ZOOM_PRESETS = [25, 50, 75, 100, 125, 150, 200, 300, 400, 800, 1600, 3200, 6400];

/**
 * Zoom of the focused split: out / an editable percentage / fit and preset
 * picker / in. The box follows the view while it is not being typed into;
 * Enter or leaving it applies (a trailing "%" is optional), Esc reverts.
 */
function ZoomControl() {
  // Subscribe only to rounded percent + fitMode so fractional sub-percent zoom
  // ticks do not churn the input DOM unnecessarily.
  const zoomPct = useAppStore((s) => Math.round((s.panes[s.activePane]?.zoom ?? 1) * 100));
  const fitMode = useAppStore((s) => s.panes[s.activePane]?.fitMode ?? "custom");
  const pct = `${zoomPct}%`;
  const [draft, setDraft] = useState(pct);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!editing) setDraft(pct);
  }, [pct, editing]);

  const liveZoom = () => {
    const s = useAppStore.getState();
    return s.panes[s.activePane]?.zoom ?? 1;
  };
  const zoomTo = (z: number) =>
    useAppStore.getState().setActiveView({ zoom: Math.max(0.01, Math.min(64, z)), fitMode: "custom" });

  const commit = (raw: string) => {
    const n = parseFloat(raw.replace("%", "").trim());
    if (isFinite(n) && n > 0) zoomTo(n / 100);
    else setDraft(pct);
  };

  const pick = fitMode === "fit-page" || fitMode === "fit-width" ? fitMode : "";

  return (
    <div className="sb-group sb-zoom">
      <button className="sb-btn" title="Zoom out (Ctrl+-)" onClick={() => zoomTo(liveZoom() / 1.2)}>
        <Icon name="zoom-out" size={14} />
      </button>
      <input
        className="sb-zoom-input"
        value={draft}
        title="Zoom — type a percentage and press Enter"
        aria-label="Zoom percentage"
        onFocus={(e) => {
          setEditing(true);
          e.target.select();
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => {
          setEditing(false);
          commit(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit((e.target as HTMLInputElement).value);
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === "Escape") {
            setDraft(pct);
            setEditing(false);
            (e.target as HTMLInputElement).blur();
          }
          e.stopPropagation();
        }}
      />
      <select
        className="sb-zoom-select"
        title="Fit and preset zoom levels"
        value={pick}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "fit-page" || v === "fit-width") useAppStore.getState().setActiveView({ fitMode: v });
          else if (v) zoomTo(parseFloat(v) / 100);
        }}
      >
        <option value="" hidden>Zoom</option>
        <option value="fit-page">Fit Page</option>
        <option value="fit-width">Fit Width</option>
        {ZOOM_PRESETS.map((z) => (
          <option key={z} value={z}>{`${z}%`}</option>
        ))}
      </select>
      <button className="sb-btn" title="Zoom in (Ctrl++)" onClick={() => zoomTo(liveZoom() * 1.2)}>
        <Icon name="zoom-in" size={14} />
      </button>
    </div>
  );
}

/**
 * Page layout: one page at a time, a continuous scroll, or facing pairs.
 *
 * These used to differ in cost — the continuous modes mounted a `PageView` per
 * page in the document, so a long set was measurably heavier to zoom than the
 * same file in single-page mode, and the labels said so. The viewport now mounts
 * only the pages near the viewport (see `Viewport`), and a zoom gesture on a
 * 296-page set measures the same in either mode. So the choice is about how you
 * want to read, which is what the labels describe.
 */
const ViewModeControls = React.memo(function ViewModeControls({ docId, viewMode }: { docId: string; viewMode: ViewMode }) {
  const updateDoc = useDocStore((s) => s.updateDoc);
  const setStatus = useAppStore((s) => s.setStatus);
  const modes: { id: ViewMode; icon: string; label: string }[] = [
    { id: "single", icon: "view-single", label: "Single page — one sheet at a time, no scrolling past it" },
    { id: "continuous", icon: "view-continuous", label: "Continuous — scroll straight through the whole set" },
    { id: "facing", icon: "view-facing", label: "Facing — two pages side by side, as a spread" },
  ];
  return (
    <div className="sb-group sb-viewmode">
      {modes.map((m) => (
        <button
          key={m.id}
          className={`sb-btn ${viewMode === m.id ? "active" : ""}`}
          title={m.label}
          onClick={() => {
            updateDoc(docId, { viewMode: m.id });
            setStatus(m.label);
          }}
        >
          <Icon name={m.icon} size={14} />
        </button>
      ))}
    </div>
  );
});

/**
 * Split view controls, as external AEC puts them: split the workspace, swap the axis,
 * unsplit, and the sync toggle that makes the splits pan and zoom together.
 */
function SplitControls() {
  const paneCount = useAppStore((s) => s.panes.length);
  const axis = useAppStore((s) => s.paneAxis);
  const sync = useAppStore((s) => s.syncMode);
  const split = useAppStore((s) => s.splitPane);
  const unsplit = useAppStore((s) => s.unsplitPane);
  const swapAxis = useAppStore((s) => s.swapPaneAxis);
  const equalize = useAppStore((s) => s.equalizePanes);
  const setSync = useAppStore((s) => s.setSyncMode);
  const setStatus = useAppStore((s) => s.setStatus);
  const isSplit = paneCount > 1;

  const cycleSync = () => {
    const next: SyncMode = sync === "off" ? "document" : sync === "document" ? "page" : "off";
    setSync(next);
    setStatus(
      next === "off"
        ? "Splits scroll independently"
        : next === "document"
          ? "Synchronize Document — splits follow each other by page index"
          : "Synchronize Page — splits pan and zoom together but keep their own page",
    );
  };

  return (
    <div className="sb-group sb-splits">
      <button
        className="sb-btn"
        title="Split Vertical — side by side (Ctrl+2)"
        disabled={paneCount >= MAX_PANES}
        onClick={() => split("vertical")}
      >
        <Icon name="split-vertical" size={14} />
      </button>
      <button
        className="sb-btn"
        title="Split Horizontal — one above the other (Ctrl+H)"
        disabled={paneCount >= MAX_PANES}
        onClick={() => split("horizontal")}
      >
        <Icon name="split-horizontal" size={14} />
      </button>
      {isSplit && (
        <>
          <button className="sb-btn" title={`Swap to ${axis === "vertical" ? "horizontal" : "vertical"} splits (Ctrl+I)`} onClick={swapAxis}>
            <Icon name="split-swap" size={14} />
          </button>
          <button className="sb-btn" title="Reset splits to equal size (Shift+F12)" onClick={equalize}>
            <Icon name="split-equal" size={14} />
          </button>
          <button className="sb-btn" title="Unsplit — close this split (Ctrl+Shift+2)" onClick={unsplit}>
            <Icon name="split-none" size={14} />
          </button>
          <button
            className={`sb-btn sb-btn-wide ${sync !== "off" ? "active" : ""}`}
            title="Synchronize views — click to cycle off / by document / by page"
            onClick={cycleSync}
          >
            <Icon name="sync" size={14} />
            <span className="sb-fold-2">{sync === "off" ? "Sync" : sync === "document" ? "Sync: doc" : "Sync: page"}</span>
          </button>
          <span className="sb-cell sb-fold-1" title="Number of splits">{paneCount} splits</span>
        </>
      )}
    </div>
  );
}

/** Opens/closes the bottom Markups List drawer. */
function MarkupsToggle() {
  const open = useAppStore((s) => s.markupsOpen);
  const toggle = useAppStore((s) => s.toggleMarkups);
  const count = useDocStore((s) => s.docs.find((d) => d.id === s.activeId)?.markups.length ?? 0);

  return (
    <div className="sb-group sb-markups">
      <button
        className={`sb-btn sb-btn-wide ${open ? "active" : ""}`}
        title={`${open ? "Hide" : "Show"} the Markups List (Ctrl+M)`}
        onClick={toggle}
      >
        <Icon name="table" size={14} />
        {/* Folded, the count stays: it is the part that changes. */}
        <span className="sb-fold-1">Markups List</span>
        {count > 0 && <span>({count})</span>}
      </button>
    </div>
  );
}

/** AEC-style drawing aids: Grid, Snap to Grid, Rulers, Page Dimmer, Workspace Dark Mode (Ctrl+3), and Disable Line Weights (Ctrl+5). */
function DrawingAidToggles() {
  const prefs = useAppStore((s) => s.preferences);
  const setPrefs = useAppStore((s) => s.setPreferences);
  const setStatus = useAppStore((s) => s.setStatus);

  const toggle = (patch: Partial<typeof prefs>, msg: string) => {
    setPrefs(patch);
    setStatus(msg);
  };

  return (
    <div className="sb-group sb-aids" title="Drawing aids — Grid, Rulers, Dimmer, Workspace Dark Mode, Line Weights">
      <button
        className={`sb-btn sb-btn-wide ${prefs.showGrid ? "active" : ""}`}
        title="Show / hide drawing grid"
        onClick={() => toggle({ showGrid: !prefs.showGrid }, `Grid ${!prefs.showGrid ? "shown" : "hidden"}`)}
      >
        <span style={{ fontSize: 11, fontWeight: 600 }}>#</span>
        <span className="sb-fold-2">Grid</span>
      </button>
      <button
        className={`sb-btn ${prefs.snapToGrid ? "active" : ""}`}
        title="Snap to grid"
        onClick={() => toggle({ snapToGrid: !prefs.snapToGrid }, `Snap to grid ${!prefs.snapToGrid ? "on" : "off"}`)}
      >
        <span style={{ fontSize: 10 }}>⊞</span>
      </button>
      <button
        className={`sb-btn sb-btn-wide ${prefs.showRulers ? "active" : ""}`}
        title="Show / hide viewport rulers & guides (Ctrl+R)"
        onClick={() => toggle({ showRulers: !prefs.showRulers }, `Rulers ${!prefs.showRulers ? "shown" : "hidden"}`)}
      >
        <Icon name="ruler" size={13} />
        <span className="sb-fold-2">Rulers</span>
      </button>
      <button
        className={`sb-btn sb-btn-wide ${prefs.pageDimmer ? "active" : ""}`}
        title="Page Dimmer — wash out the underlying drawing so markups stand out"
        onClick={() => toggle({ pageDimmer: !prefs.pageDimmer }, `Page Dimmer ${!prefs.pageDimmer ? "on" : "off"}`)}
      >
        <span style={{ fontSize: 11 }}>◐</span>
        <span className="sb-fold-2">Dim</span>
      </button>
      {prefs.pageDimmer && (
        <input
          type="range"
          min={15}
          max={85}
          value={Math.round((prefs.pageDimmerOpacity ?? 0.45) * 100)}
          title="Page dimmer strength"
          style={{ width: 46, height: 14, verticalAlign: "middle" }}
          onChange={(e) => setPrefs({ pageDimmerOpacity: Number(e.target.value) / 100 })}
        />
      )}
      <button
        className={`sb-btn sb-btn-wide ${prefs.workspaceDarkMode ? "active" : ""}`}
        title={
          prefs.workspaceDarkMode
            ? "Workspace Dark Mode is on — click for normal light paper (Ctrl+3). Independent of interface theme; printing & saving unchanged."
            : "Workspace Dark Mode — invert document canvas to dark mode without changing interface theme or printed output (Ctrl+3)"
        }
        onClick={() =>
          toggle(
            { workspaceDarkMode: !prefs.workspaceDarkMode },
            !prefs.workspaceDarkMode
              ? "Workspace Dark Mode on — printing & saving unchanged"
              : "Workspace Dark Mode off (normal light paper)",
          )
        }
      >
        <Icon name="workspace-dark" size={13} />
        <span className="sb-fold-2">Dark</span>
      </button>
      <button
        className={`sb-btn sb-btn-wide ${prefs.disableLineWeights ? "active" : ""}`}
        title="Disable Line Weights — display all strokes as 1px hairlines on screen (Ctrl+5)"
        onClick={() =>
          toggle(
            { disableLineWeights: !prefs.disableLineWeights },
            `Line weights ${!prefs.disableLineWeights ? "disabled (1px hairlines)" : "enabled"}`,
          )
        }
      >
        <span style={{ fontSize: 10, fontFamily: "monospace" }}>1px</span>
        <span className="sb-fold-2">Thin</span>
      </button>
    </div>
  );
}

/** Snapping toggles: master switch + one target per snap source. */
function SnapToggles() {
  const prefs = useAppStore((s) => s.preferences);
  const setPrefs = useAppStore((s) => s.setPreferences);
  const setStatus = useAppStore((s) => s.setStatus);
  const on = prefs.snapEnabled;

  const toggle = (patch: Partial<typeof prefs>, msg: string) => {
    setPrefs(patch);
    setStatus(msg);
  };

  return (
    <div className="sb-group sb-snap" title="Snapping — hold Alt to bypass while drawing or dragging">
      <button
        className={`sb-btn sb-btn-wide ${on ? "active" : ""}`}
        title={`Snapping is ${on ? "on" : "off"} — click to turn ${on ? "off" : "on"} (hold Alt to bypass)`}
        onClick={() => toggle({ snapEnabled: !on }, `Snapping ${!on ? "on" : "off"}`)}
      >
        <Icon name="magnet" size={14} />
        <span className="sb-fold-2">Snap</span>
      </button>
      <button
        className={`sb-btn sb-btn-wide ${on && prefs.snapToMarkups ? "active" : ""}`}
        disabled={!on}
        title="Snap to markup corners, endpoints, midpoints and centers"
        onClick={() => toggle({ snapToMarkups: !prefs.snapToMarkups }, `Snap to markups ${!prefs.snapToMarkups ? "on" : "off"}`)}
      >
        <Icon name="snap-markup" size={14} />
        <span className="sb-fold-1">Markups</span>
      </button>
      <button
        className={`sb-btn sb-btn-wide ${on && prefs.snapToContent ? "active" : ""}`}
        disabled={!on}
        title="Snap to the corners and endpoints of the PDF's own (flattened) linework"
        onClick={() => toggle({ snapToContent: !prefs.snapToContent }, `Snap to PDF content ${!prefs.snapToContent ? "on — indexing page geometry" : "off"}`)}
      >
        <Icon name="snap-content" size={14} />
        <span className="sb-fold-1">Content</span>
      </button>
    </div>
  );
}

/** Bluebeam-style Reuse Tools toggle: off = one-shot back to Select (except Pen/Highlighter/Count); on = keep tool armed until Esc. */
function ReuseToggle() {
  const reuse = useAppStore((s) => !!s.preferences.reuseTools);
  const setPrefs = useAppStore((s) => s.setPreferences);
  const setStatus = useAppStore((s) => s.setStatus);

  return (
    <div className="sb-group sb-reuse">
      <button
        type="button"
        className={`sb-btn sb-btn-wide ${reuse ? "active" : ""}`}
        title={
          reuse
            ? "Reuse Tools is ON — tools stay active after placing a markup (press Esc to return to Select). Click to turn off."
            : "Reuse Tools is OFF — tools return to Select after one use (Pen & Highlighter stay continuous). Click to reuse tools."
        }
        onClick={() => {
          const next = !reuse;
          setPrefs({ reuseTools: next });
          setStatus(
            next
              ? "Reuse Tools on — tools stay armed for repeated placement (Esc to exit)"
              : "Reuse Tools off — tools return to Select after one use",
          );
        }}
      >
        <Icon name="reuse" size={14} />
        <span className="sb-fold-2">Reuse</span>
      </button>
    </div>
  );
}

/**
 * AEC-style clickable page scale indicator on the status bar: displays
 * "Scale Not Set" when uncalibrated, the page scale when set, or the viewport
 * scale under the cursor. Clicking opens the Set Scale dialog.
 */
const ScaleReadout = React.memo(function ScaleReadout({
  calibrations,
  page,
  pageCal,
}: {
  calibrations: Calibration[];
  page: number;
  pageCal?: string;
}) {
  const hasViewports = useMemo(() => calibrations.some((c) => !!c.viewport), [calibrations]);
  const vpInfo = useAppStore(
    useShallow((s) => {
      if (!hasViewports || !s.cursorPoint) return null;
      const vp = calibrationAt(calibrations, s.cursorPoint.page, s.cursorPoint);
      return vp?.viewport ? { label: vp.label, name: vp.name ?? "" } : null;
    }),
  );
  if (vpInfo) {
    return (
      <div className="sb-group sb-scale-group">
        <button
          type="button"
          className="sb-btn sb-btn-wide sb-scale"
          title={`Viewport "${vpInfo.name}" (${vpInfo.label}) — measurements started here use its scale (click to set page scale)`}
          onClick={() => openSetScaleDialog({ page })}
        >
          <Icon name="ruler" size={13} />
          <span className="sb-scale-text">{vpInfo.label} ({vpInfo.name})</span>
        </button>
      </div>
    );
  }
  return (
    <div className="sb-group sb-scale-group">
      <button
        type="button"
        className={`sb-btn sb-btn-wide sb-scale ${pageCal ? "" : "sb-scale-unset"}`}
        title={pageCal ? `Page ${page + 1} scale: ${pageCal} — click to change` : "No page scale set — click to set scale"}
        onClick={() => openSetScaleDialog({ page })}
      >
        <Icon name="ruler" size={13} />
        <span className="sb-scale-text">{pageCal ?? "Scale Not Set"}</span>
      </button>
    </div>
  );
});

