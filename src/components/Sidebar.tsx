import React, { Suspense, lazy, useRef } from "react";
import { useAppStore, type DockSide, type SidebarPanel } from "../store/appStore";
import { beginPointerDrag } from "../core/pointerDrag";
import { panelIcon } from "../core/toolbars";
import { Icon } from "./Toolbar";
import { Thumbnails } from "./panels/Thumbnails";

// Lazy-load secondary sidebar panels so startup only parses the default Thumbnails rail.
const Bookmarks = lazy(() => import("./panels/Bookmarks").then((m) => ({ default: m.Bookmarks })));
const FlagsPanel = lazy(() => import("./panels/FlagsPanel").then((m) => ({ default: m.FlagsPanel })));
const ToolChestPanel = lazy(() => import("./panels/ToolChestPanel").then((m) => ({ default: m.ToolChestPanel })));
const LayersPanel = lazy(() => import("./panels/LayersPanel").then((m) => ({ default: m.LayersPanel })));
const PropertiesPanel = lazy(() => import("./panels/PropertiesPanel").then((m) => ({ default: m.PropertiesPanel })));
const ScalePanel = lazy(() => import("./panels/ScalePanel").then((m) => ({ default: m.ScalePanel })));
const SearchPanel = lazy(() => import("./panels/SearchPanel").then((m) => ({ default: m.SearchPanel })));
const FilesPanel = lazy(() => import("./panels/FilesPanel").then((m) => ({ default: m.FilesPanel })));
const ContentEditPanel = lazy(() => import("./panels/ContentEditPanel").then((m) => ({ default: m.ContentEditPanel })));
const SpacesPanel = lazy(() => import("./panels/SpacesPanel").then((m) => ({ default: m.SpacesPanel })));
const SetsPanel = lazy(() => import("./panels/SetsPanel").then((m) => ({ default: m.SetsPanel })));
const FormsSignaturesPanel = lazy(() => import("./panels/FormsSignaturesPanel").then((m) => ({ default: m.FormsSignaturesPanel })));
const StudioPanel = lazy(() => import("./panels/StudioPanel").then((m) => ({ default: m.StudioPanel })));
const AgentPanel = lazy(() => import("./panels/AgentPanel").then((m) => ({ default: m.AgentPanel })));

/**
 * The panels, as their tabs name them. Each tab's icon is its panel command's
 * (`panelIcon`), so a panel looks the same on the rail and on a toolbar. Emoji
 * were used here once: each platform draws them in its own colours, and they
 * ignore `color`, so half the tabs could not even show which one was open.
 */
export const PANELS: { id: SidebarPanel; label: string }[] = [
  { id: "thumbnails", label: "Thumbnails" },
  { id: "bookmarks", label: "Bookmarks" },
  { id: "flags", label: "Flags" },
  { id: "toolchest", label: "Tool Chest" },
  { id: "layers", label: "Layers" },
  { id: "properties", label: "Properties" },
  { id: "scale", label: "Measure, Scale & Sketch" },
  { id: "search", label: "Search" },
  { id: "files", label: "File Access" },
  { id: "content", label: "Content Editing" },
  { id: "spaces", label: "Spaces" },
  { id: "sets", label: "Drawing Sets" },
  { id: "forms", label: "Forms, Signatures & 3D" },
  { id: "studio", label: "Studio Collaboration" },
  { id: "agent", label: "AI Agent" },
];

/** One dock side (left or right): a vertical tab strip plus the open panel's body. */
export function Sidebar({ side }: { side: DockSide }) {
  const panel = useAppStore((s) => (side === "left" ? s.leftPanel : s.rightPanel));
  const width = useAppStore((s) => (side === "left" ? s.leftWidth : s.rightWidth));
  const panelDock = useAppStore((s) => s.panelDock);
  const panelOrder = useAppStore((s) => s.panelOrder);
  const setSidePanel = useAppStore((s) => s.setSidePanel);
  const movePanel = useAppStore((s) => s.movePanel);
  const setSideWidth = useAppStore((s) => s.setSideWidth);
  const dragging = useAppStore((s) => s.panelDragging);
  const setPanelDragging = useAppStore((s) => s.setPanelDragging);
  const drop = useAppStore((s) => s.panelDrop);
  const setPanelDrop = useAppStore((s) => s.setPanelDrop);
  /** Set while a drag is ending, so the click it produces does not toggle the panel shut. */
  const draggedRef = useRef(false);
  const right = side === "right";

  /** The panels docked to this rail, in the arranged order. */
  const sideTabs = panelOrder
    .map((id) => PANELS.find((p) => p.id === id))
    .filter((p): p is (typeof PANELS)[number] => !!p && (panelDock[p.id] ?? "left") === side);

  /** The caret and the rail highlight, for this rail only. */
  const caret = drop?.side === side ? drop.index : null;
  const dropHint = drop?.side === side;

  /**
   * A press on a tab. `beginPointerDrag` waits for real movement before calling
   * anything back, so a plain click still opens and closes the panel.
   *
   * Both rails are named as containers, not just this one, because a tab can be
   * carried to the other edge — that is the same gesture as rearranging, and it
   * lands through the same `movePanel` call.
   */
  const startTabDrag = (e: React.PointerEvent, id: SidebarPanel) =>
    beginPointerDrag(e, {
      containers: "[data-rail]",
      items: "[data-panel]",
      // a rail is 34px wide; a pointer just off it is still aiming at it
      slack: 24,
      onStart: () => setPanelDragging(id),
      onMove: (at) => setPanelDrop(at ? { side: at.container.dataset.rail as DockSide, index: at.index } : null),
      onEnd: () => {
        setPanelDragging(null);
        setPanelDrop(null);
      },
      onDrop: (at) => {
        // The click that follows the release would otherwise toggle the panel.
        draggedRef.current = true;
        // Released off both rails: the drag is abandoned, which is what dragging
        // a tab out into the page and letting go should mean.
        if (at) movePanel(id, at.container.dataset.rail as DockSide, at.index);
      },
    });

  // This rail is a destination while a tab from the *other* rail is in flight.
  // Without this the empty right rail is a 34px blank strip against the window
  // edge, so the drop target it already was could not be found by eye.
  const inbound = dragging != null && (panelDock[dragging] ?? "left") !== side;

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const sign = right ? -1 : 1;
    const move = (ev: PointerEvent) => setSideWidth(side, startW + sign * (ev.clientX - startX));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      void useAppStore.getState().persistSettings();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const tabs = (
    <div
      className={`sidebar-tabs ${inbound ? "drop-target" : ""} ${dropHint ? "drop-hint" : ""}`}
      role="tablist"
      // What `railAt` hit-tests. Both rails carry it, so a drag can find the one
      // it is over rather than only the one it started in.
      data-rail={side}
    >
      {sideTabs.map((p, i) => (
        <React.Fragment key={p.id}>
          {caret === i && <div className="sidebar-tab-caret" />}
          <button
            // What `railAt` measures to find the gap under the pointer.
            data-panel={p.id}
            role="tab"
            aria-selected={panel === p.id}
            className={`sidebar-tab ${panel === p.id ? "active" : ""} ${dragging === p.id ? "dragging" : ""}`}
            // The icon is the tab's only content, and the title carries drag help.
            aria-label={p.label}
            title={`${p.label} — drag to arrange, or onto the other edge to move it there`}
            onPointerDown={(e) => startTabDrag(e, p.id)}
            onClick={() => {
              if (draggedRef.current) {
                draggedRef.current = false;
                return;
              }
              setSidePanel(side, panel === p.id ? null : p.id);
            }}
          >
            <Icon name={panelIcon(p.id)} />
          </button>
        </React.Fragment>
      ))}
      {caret === sideTabs.length && <div className="sidebar-tab-caret" />}
      {inbound && (
        <div className="sidebar-drop-zone" aria-hidden>
          <span>Dock&nbsp;here</span>
        </div>
      )}
    </div>
  );

  const body = panel ? (
    <div className={`sidebar side-${side}`} style={{ width }}>
      {!right && <div className="sidebar-resize" onPointerDown={startResize} />}
      <div className="sidebar-body">
        <div className="sidebar-title">{PANELS.find((p) => p.id === panel)?.label}</div>
        {panel === "thumbnails" ? (
          <Thumbnails />
        ) : (
          <Suspense fallback={null}>
            {panel === "bookmarks" && <Bookmarks />}
            {panel === "flags" && <FlagsPanel />}
            {panel === "toolchest" && <ToolChestPanel />}
            {panel === "layers" && <LayersPanel />}
            {panel === "properties" && <PropertiesPanel />}
            {panel === "scale" && <ScalePanel />}
            {panel === "search" && <SearchPanel />}
            {panel === "files" && <FilesPanel />}
            {panel === "content" && <ContentEditPanel />}
            {panel === "spaces" && <SpacesPanel />}
            {panel === "sets" && <SetsPanel />}
            {panel === "forms" && <FormsSignaturesPanel />}
            {panel === "studio" && <StudioPanel />}
            {panel === "agent" && <AgentPanel />}
          </Suspense>
        )}
      </div>
      {right && <div className="sidebar-resize" onPointerDown={startResize} />}
    </div>
  ) : null;

  return (
    <div className={`dock dock-${side}`}>
      {right && body}
      {tabs}
      {!right && body}
    </div>
  );
}
