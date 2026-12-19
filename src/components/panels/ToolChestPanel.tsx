import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useToolChest } from "../../store/toolchestStore";
import { useAppStore, type ToolChestView, type ToolId } from "../../store/appStore";
import { exportBtx, importBtx, isTauri } from "../../core/commands";
import { useContextMenu, type CtxItem } from "../ContextMenu";
import { Icon } from "../Toolbar";
import { MarkupSvg, type MarkupRenderCtx } from "../MarkupSvg";
import { effectiveToolScale, placedShapes, presetPreviewMarkup, presetShapes, shapeAppearance, shapesBox, toolScaleFrom } from "../../core/toolShape";
import {
  effectiveSetView,
  isDrawingTool,
  matchesToolQuery,
  panelViewState,
  parseToolQuery,
  toolHint,
  toolListDetails,
  toolSwatch,
} from "../../core/toolChestView";
import { openToolSetScaleDialog } from "../ToolSetScaleDialog";
import { appearanceOf } from "../../core/appearance";
import { Section } from "./Section";
import { askConfirm, askText } from "../../core/ask";
import { calibrationForPage } from "../../core/measure";
import { useDocStore } from "../../store/docStore";
import { lineEndings, type ToolPreset, type ToolSet, type ToolShape } from "../../types";

/**
 * The most a thumbnail magnifies a tool. A good deal of what `MarkupSvg` paints
 * has a floor in absolute paper units — a count pip is at least 8pt across — so
 * a tool that is nothing but a pip would otherwise fill the slot, and read as a
 * blob rather than as the small mark it places.
 */
const THUMB_MAX_ZOOM = 3;

/**
 * The thinnest line a thumbnail draws, in screen pixels. A 1pt line on a detail
 * 600pt wide comes out about a sixth of a pixel in a thumbnail, which is to say
 * it does not come out: the shape was there but too faint to recognise.
 */
const THUMB_MIN_STROKE_PX = 1;

/**
 * How far past its painted outline a tool's members reach.
 *
 * The thumbnail fits itself to `getBBox`, which measures fills and text but not
 * strokes — half a stroke either side of every line, and an arrowhead's outline
 * (see `Ending`), lie outside it.
 *
 * Read off each member's own appearance rather than the preset's defaults: a
 * capture keeps the line width each markup was drawn with, and it is the fattest
 * of them that decides how much room the picture needs.
 */
function thumbPad(p: ToolPreset, shapes: ToolShape[]): number {
  let pad = 2;
  for (const s of shapes) {
    const a = shapeAppearance(p, s);
    const ends = lineEndings(a);
    const tip = ends.start !== "none" || ends.end !== "none" ? 4 + a.lineWidth * 2.5 : 0;
    pad = Math.max(pad, a.lineWidth / 2 + tip);
  }
  return pad;
}

/**
 * Miniature of the actual captured shapes.
 *
 * Fitted to what `MarkupSvg` really painted, measured with `getBBox` once it is
 * in the page, and not to `shapesBox`. That box is the geometry placement needs —
 * points, and the boxes hanging off them — and it knows nothing of a pip or a
 * label drawn around a single point, so the picture could only be sized by
 * guesswork: too small to see, or spilling out of the slot.
 */
const DrawingThumb = React.memo(function DrawingThumb({
  p,
  ctx,
  view,
}: {
  p: ToolPreset;
  ctx: MarkupRenderCtx;
  view: ToolChestView;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const body = useRef<SVGGElement>(null);
  const shapes = useMemo(() => presetShapes(p), [p]);
  const placed = useMemo(() => placedShapes(shapes).map((g) => presetPreviewMarkup(p, g)), [p, shapes]);
  const b = useMemo(() => shapesBox(shapes), [shapes]);
  const [viewBox, setViewBox] = useState(`${b.minX} ${b.minY} ${Math.max(b.maxX - b.minX, 1)} ${Math.max(b.maxY - b.minY, 1)}`);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  // Local tick so an async PDF stamp preview re-renders ONLY this thumbnail, not all 250+ tools.
  const [asyncTick, setAsyncTick] = useState(0);

  const localCtx: MarkupRenderCtx = useMemo(
    () => ({
      ...ctx,
      previewScale: 1,
      onAsyncReady: () => setAsyncTick((t) => t + 1),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ctx, asyncTick],
  );

  useEffect(() => {
    if (visible || typeof IntersectionObserver === "undefined") return;
    const el = svg.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: "240px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visible]);

  useLayoutEffect(() => {
    if (!visible) return;
    const slot = svg.current?.getBoundingClientRect();
    const g = body.current;
    // no size (or too tiny during layout) means there is nothing meaningful to measure yet
    if (!g || !slot || slot.width <= 6 || slot.height <= 6) return;
    let bb: DOMRect;
    try {
      bb = g.getBBox();
    } catch {
      return;
    }
    if (!(bb.width > 0 || bb.height > 0)) return;
    const pad = thumbPad(p, shapes);
    // 2px of air inside the slot, which also holds a stroke raised to the floor
    const zoom = Math.min(
      (slot.width - 4) / (bb.width + pad * 2),
      (slot.height - 4) / (bb.height + pad * 2),
      THUMB_MAX_ZOOM,
    );
    const vw = slot.width / zoom;
    const vh = slot.height / zoom;
    setViewBox(`${bb.x + bb.width / 2 - vw / 2} ${bb.y + bb.height / 2 - vh / 2} ${vw} ${vh}`);
    // Set on `style`, which React leaves alone and which outranks the attribute.
    // Not text: its stroke is the white halo behind a label.
    // Preserve intentional `0` stroke widths (borderless callouts/text boxes).
    const floor = THUMB_MIN_STROKE_PX / zoom;
    g.querySelectorAll<SVGElement>("[stroke-width]:not(text)").forEach((n) => {
      const raw = Number(n.getAttribute("stroke-width"));
      n.style.strokeWidth = raw > 0 && raw < floor ? `${floor}px` : "";
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p, view, visible, asyncTick]);

  return (
    <svg ref={svg} className="tc-thumb" viewBox={viewBox} preserveAspectRatio="xMidYMid meet">
      {visible && (
        <g ref={body}>
          {placed.map((m) => (
            <MarkupSvg key={m.id} m={m} ctx={localCtx} />
          ))}
        </g>
      )}
    </svg>
  );
});

/** Column header strip shown in List view when the panel is wide enough for Detail columns. */
export function ToolListHeader() {
  return (
    <div className="tc-list-head" aria-hidden>
      <span className="tc-lh-pic" />
      <span className="tc-lh-cols">
        <span>Tool</span>
        <span className="tc-lh-sub">
          <span>Comment / Subject</span>
          <span className="tc-lh-right">Details</span>
        </span>
      </span>
      <span className="tc-lh-swatch" />
    </div>
  );
}

/** One tool, as a tile with a large picture (Symbol/Icons) or a compact detailed row (Detail/List). */
export const ToolItem = React.memo(function ToolItem({
  p,
  setId,
  toolSet,
  ctx,
  view,
  active,
  onUse,
  onMenu,
}: {
  p: ToolPreset;
  setId: string | null;
  toolSet?: ToolSet;
  ctx: MarkupRenderCtx;
  view: ToolChestView;
  active: boolean;
  onUse: (p: ToolPreset, setId: string | null) => void;
  onMenu: (e: React.MouseEvent, p: ToolPreset, toolSet?: ToolSet) => void;
}) {
  const drawing = isDrawingTool(p);
  const info = useMemo(() => toolListDetails(p, toolSet), [p, toolSet]);
  const hint = useMemo(() => toolHint(p, toolSet), [p, toolSet]);
  const swatch = useMemo(() => toolSwatch(p, view), [p, view]);

  return (
    <button
      type="button"
      className={`tc-tool ${active ? "active" : ""}`}
      title={hint}
      aria-pressed={active || undefined}
      onClick={() => onUse(p, setId)}
      onContextMenu={(e) => onMenu(e, p, toolSet)}
    >
      {/* A drawing sits on white in either theme, as it does on the sheet: black
          linework on the dark panel could not be seen at all. */}
      <span className={`tc-pic ${drawing ? "paper" : ""}`}>
        {drawing ? <DrawingThumb p={p} ctx={ctx} view={view} /> : <Icon name={p.type} size={view === "icons" ? 32 : 16} />}
      </span>
      <span className="tc-text">
        <span className="tc-name">{info.name}</span>
        {view === "list" && (info.detail || info.meta) && (
          <span className="tc-sub">
            {info.detail && <span className="tc-detail">{info.detail}</span>}
            {info.meta && <span className="tc-meta">{info.meta}</span>}
          </span>
        )}
      </span>
      <span
        className={`tc-swatch ${swatch.hasFill ? "has-fill" : ""}`}
        style={{ background: swatch.background, ...(swatch.borderColor ? { borderColor: swatch.borderColor } : {}) }}
        aria-hidden
      />
    </button>
  );
});

export function ToolChestPanel() {
  const tc = useToolChest();
  const setToolDefault = useAppStore((s) => s.setToolDefault);
  const setTool = useAppStore((s) => s.setTool);
  const setPendingStamp = useAppStore((s) => s.setPendingStamp);
  const setPendingPreset = useAppStore((s) => s.setPendingPreset);
  const setStatus = useAppStore((s) => s.setStatus);
  const prefs = useAppStore((s) => s.preferences);
  const view = useAppStore((s) => s.toolChestView);
  const setView = useAppStore((s) => s.setToolChestView);
  const recentViewOverride = useAppStore((s) => s.toolChestRecentView);
  const setRecentView = useAppStore((s) => s.setToolChestRecentView);
  const activeToolChestKey = useAppStore((s) => s.activeToolChestKey);
  const setActiveToolChestKey = useAppStore((s) => s.setActiveToolChestKey);
  const pendingPresetId = useAppStore((s) => (s.tool === "place" ? s.pendingPreset?.id ?? null : null));
  const pendingPresetSetId = useAppStore((s) => (s.tool === "place" ? s.pendingPresetSetId : null));
  const cm = useContextMenu();
  const [filter, setFilter] = useState("");

  // Thumbnails are geometry-only; no calibrations or measurement labels needed.
  // Each `DrawingThumb` supplies its own local `onAsyncReady` so async PDF stamp
  // previews never trigger a panel-wide re-render across hundreds of tools.
  const thumbCtx: MarkupRenderCtx = useMemo(
    () => ({
      calibrations: [],
      prefs,
      showMeasurements: false,
      pageLabels: [],
    }),
    [prefs],
  );

  useEffect(() => {
    void tc.load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const switchAllViews = useCallback(
    (next: ToolChestView) => {
      setView(next);
      useToolChest.getState().clearSetViews();
    },
    [setView],
  );

  const applyPreset = useCallback(
    (p: ToolPreset, setId: string | null = null) => {
      // Spread `appearanceOf` first so optional keys omitted from JSON (e.g.
      // hatch, boxShape, textColor) reset cleanly instead of keeping stale ones.
      setToolDefault(p.type, { ...appearanceOf(p.defaults), ...p.defaults });
      if (isDrawingTool(p)) {
        // Drawing mode: arm the captured shape, then one click on the page stamps a copy
        setPendingPreset(p, setId);
        setTool("place");
        const n = presetShapes(p).length;
        const owning = setId ? useToolChest.getState().sets.find((s) => s.id === setId) : undefined;
        const eff = effectiveToolScale(p, owning);
        setStatus(
          `"${p.name}" armed${n > 1 ? ` (${n} markups)` : ""}${eff ? ` @ ${eff.label}` : ""} — click on the page to place it (Esc to cancel)`,
        );
        return;
      }
      if (p.type === "stamp" && p.defaults.text) setPendingStamp(p.defaults.text);
      setTool(p.type as ToolId);
      setActiveToolChestKey(`${setId ?? "recent"}:${p.id}`);
    },
    [setToolDefault, setPendingPreset, setTool, setStatus, setPendingStamp, setActiveToolChestKey],
  );

  const setPickerItems = useCallback((excludeSetId: string | null, onPick: (setId: string, setName: string) => void): CtxItem[] => {
    const sets = useToolChest.getState().sets.filter((s) => s.id !== excludeSetId);
    const items: CtxItem[] = sets.map((s) => ({ label: s.name, onClick: () => onPick(s.id, s.name) }));
    if (excludeSetId === null && items.length === 0) {
      items.push({ label: "My Tools", onClick: () => onPick("", "My Tools") });
    }
    if (items.length > 0) items.push({ separator: true, label: "" });
    items.push({
      label: "New tool set…",
      onClick: async () => {
        const raw = await askText({
          title: "New tool set",
          message: "Name for the new tool set:",
          initial: "New Set",
          confirmLabel: "Create",
        });
        const name = raw?.trim();
        if (!name) return;
        const id = useToolChest.getState().addSet(name);
        onPick(id, name);
      },
    });
    return items;
  }, []);

  const handleToolMenu = useCallback(
    (e: React.MouseEvent, p: ToolPreset, toolSet?: ToolSet) => {
      e.preventDefault();
      if (!toolSet) {
        cm.show(e.clientX, e.clientY, [
          { label: "Use tool", onClick: () => applyPreset(p, null) },
          { separator: true, label: "" },
          {
            label: "Add to Tool Chest",
            submenu: setPickerItems(null, (targetId, targetName) => {
              useToolChest.getState().copyToolToSet(p, targetId);
              setStatus(`“${p.name}” added to “${targetName}”`);
            }),
          },
        ]);
        return;
      }

      const setId = toolSet.id;
      const drawing = isDrawingTool(p);
      const shapes = presetShapes(p);
      const hasAnyScale = !!(p.scale || toolSet.scale);
      // The scale of the page showing right now — what an unscaled tool can adopt.
      const doc = useDocStore.getState().active();
      const here = doc ? toolScaleFrom(calibrationForPage(doc.calibrations, doc.currentPage)) : undefined;
      const store = useToolChest.getState();
      cm.show(e.clientX, e.clientY, [
        { label: drawing ? (shapes.length > 1 ? `Place ${shapes.length} markups` : "Place shape") : "Use tool", onClick: () => applyPreset(p, setId) },
        {
          label: drawing ? "Switch to properties mode" : "Switch to drawing mode",
          disabled: shapes.length === 0,
          onClick: () => store.setToolMode(setId, p.id, drawing ? "properties" : "drawing"),
        },
        { separator: true, label: "" },
        {
          // Not every tool belongs to the drawing. A note or a legend is part of
          // the sheet and should come out the same size whatever the page's scale.
          label: (p.scaleMode ?? "scaled") === "scaled" ? "Always place at the drawn size" : "Resize to the page's scale",
          disabled: !hasAnyScale,
          onClick: () => store.setToolScaleMode(setId, p.id, (p.scaleMode ?? "scaled") === "scaled" ? "paper" : "scaled"),
        },
        {
          // Tools captured before scales were recorded, or off an unscaled page,
          // have nothing to resize from until they are told what they were drawn at.
          label: p.scale ? `Re-record drawn scale as ${here?.label ?? "this page's"}` : `Set drawn scale to ${here?.label ?? "this page's scale"}`,
          disabled: !here || !drawing,
          onClick: () => store.setToolScale(setId, p.id, here),
        },
        { label: "Forget drawn scale", disabled: !p.scale, onClick: () => store.setToolScale(setId, p.id, undefined) },
        { separator: true, label: "" },
        {
          label: "Copy to set",
          submenu: setPickerItems(setId, (targetId, targetName) => {
            useToolChest.getState().copyToolToSet(p, targetId, setId);
            setStatus(`“${p.name}” copied to “${targetName}”`);
          }),
        },
        {
          label: "Move to set",
          submenu: setPickerItems(setId, (targetId, targetName) => {
            useToolChest.getState().moveToolToSet(setId, p.id, targetId);
            setStatus(`“${p.name}” moved to “${targetName}”`);
          }),
        },
        {
          label: "Rename…",
          onClick: async () => {
            const n = await askText({ title: "Rename tool", message: "New name:", initial: p.name, confirmLabel: "Rename" });
            if (n) useToolChest.getState().renameTool(setId, p.id, n);
          },
        },
        { separator: true, label: "" },
        { label: "Remove from set", danger: true, onClick: () => store.removeTool(setId, p.id) },
      ]);
    },
    [cm, applyPreset, setPickerItems, setStatus],
  );

  /** AEC-style Tool Set Settings menu (gear button or right-click on the set header). */
  const openSetMenu = (x: number, y: number, toolSet: ToolSet) => {
    const scaleActive = !!toolSet.scale && toolSet.scaleEnabled !== false;
    const setView = effectiveSetView(toolSet, view);
    const items: CtxItem[] = [
      {
        label: "Icon view (Symbol)",
        checked: setView === "icons",
        onClick: () => tc.setSetView(toolSet.id, "icons"),
      },
      {
        label: "List view (Detail)",
        checked: setView === "list",
        onClick: () => tc.setSetView(toolSet.id, "list"),
      },
      { separator: true, label: "" },
      {
        label: toolSet.scale ? `Set Scale (${toolSet.scale.label})…` : "Set Scale…",
        onClick: () => openToolSetScaleDialog(toolSet.id),
      },
      ...(toolSet.scale
        ? [
            {
              label: scaleActive ? "Disable Dynamic Scaling" : "Enable Dynamic Scaling",
              onClick: () => {
                tc.toggleSetScale(toolSet.id);
                setStatus(
                  scaleActive
                    ? `Dynamic scaling paused on “${toolSet.name}”`
                    : `Dynamic scaling enabled on “${toolSet.name}” (${toolSet.scale!.label})`,
                );
              },
            },
            {
              label: "Remove Scale",
              onClick: () => {
                tc.removeSetScale(toolSet.id);
                setStatus(`Removed scale from “${toolSet.name}”`);
              },
            },
          ]
        : []),
      { separator: true, label: "" },
      {
        label: "Rename set…",
        onClick: async () => {
          const n = await askText({ title: "Rename tool set", message: "New name:", initial: toolSet.name, confirmLabel: "Rename" });
          if (n) tc.renameSet(toolSet.id, n);
        },
      },
      ...(isTauri
        ? [
            {
              label: "Export set (.btx)…",
              onClick: async () => {
                const { save } = await import("@tauri-apps/plugin-dialog");
                const p = await save({ defaultPath: `${toolSet.name}.btx`, filters: [{ name: "Tool set", extensions: ["btx"] }] });
                if (p) {
                  await exportBtx(toolSet, p);
                  setStatus(`Exported “${toolSet.name}”`);
                }
              },
            },
          ]
        : []),
      { separator: true, label: "" },
      {
        label: "Delete set…",
        danger: true,
        onClick: async () => {
          const ok = await askConfirm({
            title: "Delete tool set",
            message: `Delete the tool set “${toolSet.name}” and the ${toolSet.tools.length} tool${toolSet.tools.length === 1 ? "" : "s"} on it?`,
            confirmLabel: "Delete set",
            danger: true,
          });
          if (ok) tc.removeSet(toolSet.id);
        },
      },
    ];
    cm.show(x, y, items);
  };

  const recentView: ToolChestView = recentViewOverride ?? view;

  const openRecentMenu = (x: number, y: number) => {
    cm.show(x, y, [
      {
        label: "Icon view (Symbol)",
        checked: recentView === "icons",
        onClick: () => setRecentView("icons"),
      },
      {
        label: "List view (Detail)",
        checked: recentView === "list",
        onClick: () => setRecentView("list"),
      },
    ]);
  };

  const isToolActive = (p: ToolPreset, setId: string | null): boolean => {
    if (isDrawingTool(p)) {
      return pendingPresetId === p.id && (pendingPresetSetId === null || pendingPresetSetId === setId);
    }
    return activeToolChestKey === `${setId ?? "recent"}:${p.id}`;
  };

  const queryTokens = useMemo(() => parseToolQuery(filter), [filter]);
  const hasFilter = queryTokens.length > 0;
  const matchingRecent = useMemo(
    () => (hasFilter ? tc.recentTools.filter((p) => matchesToolQuery(p, queryTokens)) : tc.recentTools),
    [hasFilter, tc.recentTools, queryTokens],
  );
  const filteredSets = useMemo(
    () =>
      tc.sets.map((set) => ({
        set,
        tools: hasFilter ? set.tools.filter((p) => matchesToolQuery(p, queryTokens, set.name, set)) : set.tools,
      })),
    [hasFilter, tc.sets, queryTokens],
  );
  const anySetMatch = !hasFilter || matchingRecent.length > 0 || filteredSets.some((entry) => entry.tools.length > 0);
  const panelView = panelViewState(tc.sets, view, tc.recentTools.length > 0 ? recentView : undefined);

  return (
    <div className="toolchest">
      <div className="tc-header">
        <div className="tc-search-row">
          <div className="tc-search-wrap">
            <input
              type="text"
              placeholder="Search tools, comments, sets…"
              aria-label="Search tools"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter) {
                  e.stopPropagation();
                  setFilter("");
                }
              }}
            />
            {filter && (
              <button
                type="button"
                className="tc-search-clear"
                title="Clear search"
                aria-label="Clear search"
                onClick={() => setFilter("")}
              >
                ×
              </button>
            )}
          </div>
        </div>
        <div className="tc-controls-row">
          <div className="tc-view-seg" role="group" aria-label="Tool Chest view">
            <button
              type="button"
              className={`tc-view-btn ${panelView === "icons" ? "active" : ""}`}
              title="Icon view (Symbol) — switch all tool sets to icon grid"
              aria-label="Icon view"
              aria-pressed={panelView === "icons"}
              onClick={() => switchAllViews("icons")}
            >
              <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden>
                <rect x="0" y="0" width="5" height="5" rx="0.8" />
                <rect x="7" y="0" width="5" height="5" rx="0.8" />
                <rect x="0" y="7" width="5" height="5" rx="0.8" />
                <rect x="7" y="7" width="5" height="5" rx="0.8" />
              </svg>
              <span>Icons</span>
            </button>
            <button
              type="button"
              className={`tc-view-btn ${panelView === "list" ? "active" : ""}`}
              title="List view (Detail) — switch all tool sets to detailed list"
              aria-label="List view"
              aria-pressed={panelView === "list"}
              onClick={() => switchAllViews("list")}
            >
              <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden>
                <rect x="0" y="1" width="2.5" height="2" rx="0.4" />
                <rect x="4" y="1" width="8" height="2" rx="0.4" />
                <rect x="0" y="5" width="2.5" height="2" rx="0.4" />
                <rect x="4" y="5" width="8" height="2" rx="0.4" />
                <rect x="0" y="9" width="2.5" height="2" rx="0.4" />
                <rect x="4" y="9" width="8" height="2" rx="0.4" />
              </svg>
              <span>List</span>
            </button>
          </div>
          <span className="tc-controls-spacer" />
          <button
            type="button"
            className="mini-btn"
            title="New tool set"
            onClick={async () => {
              const n = await askText({ title: "New tool set", message: "Name for the set:", initial: "New Set", confirmLabel: "Create" });
              if (n) tc.addSet(n);
            }}
          >
            + Set
          </button>
          {isTauri && (
            <button
              type="button"
              className="mini-btn"
              title="Import .btx tool set(s)"
              onClick={async () => {
                const { open } = await import("@tauri-apps/plugin-dialog");
                const picked = await open({ multiple: true, filters: [{ name: "Tool set", extensions: ["btx"] }] });
                if (!picked) return;
                const paths = Array.isArray(picked) ? picked : [picked];
                for (const p of paths) {
                  const set = await importBtx(p);
                  tc.importSet(set);
                }
                setStatus(`Imported ${paths.length} tool set${paths.length === 1 ? "" : "s"}`);
              }}
            >
              ⤒
            </button>
          )}
        </div>
      </div>

      <div className="tc-body">
        {matchingRecent.length > 0 && (
          <Section
            id="toolchest:recent"
            title="Recent"
            count={matchingRecent.length}
            className={`tc-set tc-set-${recentView}`}
            forceOpen={hasFilter}
            onHeaderContextMenu={(e) => {
              e.preventDefault();
              openRecentMenu(e.clientX, e.clientY);
            }}
            actions={
              <button
                type="button"
                className="mini-btn tc-gear-btn"
                title="View settings for Recent tools"
                aria-label="Settings for Recent"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  openRecentMenu(r.left, r.bottom + 2);
                }}
              >
                ⚙
              </button>
            }
          >
            <div className={`tc-grid tc-${recentView}`}>
              {recentView === "list" && <ToolListHeader />}
              {matchingRecent.map((p) => (
                <ToolItem
                  key={p.id}
                  p={p}
                  setId={null}
                  ctx={thumbCtx}
                  view={recentView}
                  active={isToolActive(p, null)}
                  onUse={applyPreset}
                  onMenu={handleToolMenu}
                />
              ))}
            </div>
          </Section>
        )}

        {filteredSets.map(({ set, tools: visibleTools }, setIdx) => {
          if (hasFilter && visibleTools.length === 0) return null;
          const scaleActive = !!set.scale && set.scaleEnabled !== false;
          const setView = effectiveSetView(set, view);
          return (
            <Section
              key={set.id}
              id={`toolchest:set:${set.id}`}
              title={set.name}
              count={hasFilter ? visibleTools.length : set.tools.length}
              className={`tc-set tc-set-${setView}`}
              forceOpen={hasFilter}
              defaultCollapsed={tc.sets.length > 6 && setIdx >= 2}
              onHeaderContextMenu={(e) => {
                e.preventDefault();
                openSetMenu(e.clientX, e.clientY, set);
              }}
              actions={
                <>
                  {set.scale && (
                    <button
                      type="button"
                      className={`mini-btn tc-scale-btn ${scaleActive ? "active" : ""}`}
                      aria-pressed={scaleActive}
                      title={
                        scaleActive
                          ? `Dynamic Tool Set Scale: ${set.scale.label} (Active — click to turn off, right-click to edit)`
                          : `Dynamic Tool Set Scale: ${set.scale.label} (Off — click to turn on, right-click to edit)`
                      }
                      onClick={() => {
                        tc.toggleSetScale(set.id);
                        setStatus(
                          scaleActive
                            ? `Dynamic scaling paused on “${set.name}”`
                            : `Dynamic scaling enabled on “${set.name}” (${set.scale!.label})`,
                        );
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        openToolSetScaleDialog(set.id);
                      }}
                    >
                      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden>
                        <rect x="1" y="3.5" width="10" height="5" rx="0.8" />
                        <path d="M3.5 3.5v2M6 3.5v2.8M8.5 3.5v2" />
                      </svg>
                      <span>{set.scale.label}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="mini-btn tc-gear-btn"
                    title={`Tool set settings for “${set.name}” (View, Scale, Rename, Export, Delete)`}
                    aria-label={`Settings for ${set.name}`}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      openSetMenu(r.left, r.bottom + 2, set);
                    }}
                  >
                    ⚙
                  </button>
                </>
              }
            >
              <div className={`tc-grid tc-${setView}`}>
                {setView === "list" && visibleTools.length > 0 && <ToolListHeader />}
                {visibleTools.map((p) => (
                  <ToolItem
                    key={p.id}
                    p={p}
                    setId={set.id}
                    toolSet={set}
                    ctx={thumbCtx}
                    view={setView}
                    active={isToolActive(p, set.id)}
                    onUse={applyPreset}
                    onMenu={handleToolMenu}
                  />
                ))}
                {set.tools.length === 0 && (
                  <div className="panel-empty small">Right-click a markup → “Add to Tool Chest” → “{set.name}”. Select or group several first to make one tool out of all of them.</div>
                )}
              </div>
            </Section>
          );
        })}
        {!anySetMatch && <div className="panel-empty small">No tools match “{filter.trim()}”.</div>}
      </div>
    </div>
  );
}
