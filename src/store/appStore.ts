import { create } from "zustand";
import {
  DEFAULT_PREFERENCES,
  type Appearance,
  type ContentSelection,
  type LengthUnit,
  type Preferences,
  type Profile,
  type ScalePreset,
  type ToolChestView,
  type ToolDefaults,
  type ToolPreset,
} from "../types";
import { announceShared, readAppFile, writeAppFile } from "../core/commands";
import { parsePat, type HatchDef } from "../core/hatch";
import type { ViewportDraft } from "../core/viewports";
import type { ScaleDraft } from "../core/scales";
import type { ToolSetScaleDraft } from "../core/toolSetScale";
import { uid } from "../core/id";
import {
  DEFAULT_TOOLBAR_SETTINGS,
  moveToolbarInRows,
  resolveToolbarRows,
  rowsEqual,
  sanitizeToolbarSettings,
  TOOL_LABELS,
  toolbarLabel,
  type CustomToolbar,
  type ToolbarDropTarget,
  type ToolbarItem,
  type ToolbarSettings,
} from "../core/toolbars";
import { appearanceOf } from "../core/appearance";
import { presetShapes } from "../core/toolShape";
import { sanitizeSketchScale, sanitizeSketchUnit, SKETCH_TOOLS, type SketchToolId } from "../core/sketch";
import { resolveLastStamp, type StampTemplate } from "../core/stamps";
import type { MacroPreset } from "../core/macros";
import {
  clampThumbSize,
  DEFAULT_THUMB_VIEW,
  sanitizeThumbView,
  THUMB_DEFAULT,
  THUMB_MAX,
  THUMB_MIN,
  type ThumbViewSettings,
} from "../core/thumbnails";

export interface RegionPickRequest {
  purpose: "automark" | "slipsheet" | "visualSearch" | "printWindow" | "flagSnapshot";
  label: string;
  onPicked: (page: number, rect: { x: number; y: number; w: number; h: number }) => void;
}

/** Scale used for sketch-to-scale dimension entry. */
export type SketchScale =
  | { kind: "page" } // use the page's calibration
  | { kind: "raw" } // 1 typed unit = 1 PDF point
  | { kind: "preset"; index: number } // index into SCALE_PRESETS
  | { kind: "custom"; id: string }; // id into customScalePresets

/**
 * Unit typed dimensions are in. "auto" tracks the measurement length unit from
 * preferences, so a drawing set up in mm doesn't silently take entries in feet.
 * `ft-in` is a display format, not a numeric entry unit, so it is excluded here.
 */
export type SketchUnit = Exclude<LengthUnit, "ft-in"> | "auto";

/**
 * How the File Access panel orders its Pinned list. "manual" is the order the
 * user dragged the rows into — see `RecentFile.ord`.
 */
export type PinnedSort = "manual" | "date" | "folder" | "name";
/** How it orders Recents. "history" groups by day rather than sorting flat. */
export type RecentSort = "manual" | "date" | "folder" | "hits" | "history";

/** File Access panel view settings (see `panels/FilesPanel.tsx`). */
export interface FileAccessSettings {
  pinnedSort: PinnedSort;
  recentSort: RecentSort;
  /** Render a first-page preview per row. Off makes the list a plain name list. */
  previews: boolean;
}

export const DEFAULT_FILE_ACCESS: FileAccessSettings = { pinnedSort: "date", recentSort: "date", previews: true };

export interface SketchEntry {
  length?: number; // typed segment length (in sketchUnit)
  angle?: number; // typed direction in degrees (0 = right, 90 = up); omitted = toward the cursor
  width?: number; // typed box width
  height?: number; // typed box height
  tick: number; // bumped on every submit so PageView can react
}

export type ToolId =
  | "select"
  /** Selects the page's own text (see `core/textLayer.ts`), not markups. */
  | "text-select"
  | "pan"
  | "lasso"
  | "pen"
  | "highlighter"
  | "line"
  | "polyline"
  | "polygon"
  | "rectangle"
  | "ellipse"
  | "cloud"
  | "cloudplus"
  | "arc"
  | "dimension"
  | "leader"
  | "textbox"
  | "callout"
  | "note"
  | "highlight"
  | "underline"
  | "strikeout"
  | "squiggly"
  | "stamp"
  | "image"
  | "eraser"
  /** Copy one markup's appearance onto others — see `matchSource`. */
  | "match-props"
  | "measure-length"
  | "measure-polylength"
  | "measure-area"
  | "measure-perimeter"
  | "measure-volume"
  | "measure-count"
  | "measure-angle"
  | "measure-radius"
  | "dynamic-fill"
  | "calibrate"
  /** Drag out a multiple-scale viewport (`core/viewports.ts`). */
  | "viewport"
  /** Region tools that read or rewrite the page content stream. */
  | "snapshot"
  | "erase-content"
  | "cut-content"
  /** Stamping a copy of a tool chest shape (see `pendingPreset`). */
  | "place"
  /** ISO 32000 AEC-compatible markup, takeoff & compliance tools. */
  | "hyperlink"
  | "file-attachment"
  | "legend"
  | "redact"
  | "space"
  | "flag"
  | "area-cutout"
  | "form-text"
  | "form-checkbox"
  | "form-dropdown"
  | "form-signature";

/** Side-dock panels. The Markups List is not one of them — it lives in the bottom drawer. */
export type SidebarPanel =
  | "thumbnails"
  | "bookmarks"
  | "flags"
  | "toolchest"
  | "layers"
  | "properties"
  | "scale"
  | "search"
  | "files"
  /** Editing the page's own text and vector geometry — see `ContentEditPanel`. */
  | "content"
  | "spaces"
  | "sets"
  | "forms"
  | "studio";

const SIDEBAR_PANELS: SidebarPanel[] = [
  "thumbnails",
  "bookmarks",
  "flags",
  "toolchest",
  "layers",
  "properties",
  "scale",
  "search",
  "files",
  "content",
  "spaces",
  "sets",
  "forms",
  "studio",
];

/**
 * Settings written before the Markups List moved to the bottom drawer can name
 * it as a docked side panel; drop anything that is no longer a side panel.
 */
function asSidebarPanel(v: unknown): SidebarPanel | null {
  return SIDEBAR_PANELS.includes(v as SidebarPanel) ? (v as SidebarPanel) : null;
}

/**
 * A saved tab order is only a preference about the panels that existed when it
 * was written: drop anything that is no longer a side panel, drop repeats, and
 * append whatever has been added since. A panel absent from the order would
 * otherwise render no tab at all, which is a worse failure than being last.
 */
function normalizePanelOrder(v: unknown): SidebarPanel[] {
  const saved = Array.isArray(v) ? v.map(asSidebarPanel).filter((p): p is SidebarPanel => p != null) : [];
  const order = [...new Set(saved)];
  return [...order, ...SIDEBAR_PANELS.filter((p) => !order.includes(p))];
}

/** Identity for a user-built toolbar. Only has to be unique within settings. */
function newToolbarId(): string {
  return `tb${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}
export type DockSide = "left" | "right";

export type { ToolChestView };

export type SplitAxis = "vertical" | "horizontal";

/**
 * How splits follow one another.
 * - `document` lines them up by page index (page 1 beside page 1)
 * - `page` leaves each on whatever page it is showing and mirrors pan/zoom only,
 *   which is what you want when comparing a detail across two different sheets
 */
export type SyncMode = "off" | "document" | "page";

/** One split of the workspace: a document plus its own view state. */
export interface Pane {
  id: string;
  docId: string | null;
  zoom: number;
  fitMode: "custom" | "fit-page" | "fit-width";
  currentPage: number;
  scrollTop: number;
}

/** external AEC allows sixteen; past that a split is narrower than its own scrollbars. */
export const MAX_PANES = 16;

let paneSeq = 0;
function makePane(docId: string | null, from?: Pane): Pane {
  return {
    id: `pane${++paneSeq}`,
    docId,
    zoom: from?.zoom ?? 1,
    fitMode: from?.fitMode ?? "fit-page",
    currentPage: from?.currentPage ?? 0,
    scrollTop: from?.scrollTop ?? 0,
  };
}

export type DialogId =
  | "none"
  | "calibrate"
  | "docProperties"
  | "preferences"
  | "combine"
  | "batch"
  | "slipsheet"
  | "profiles"
  | "toolbars"
  | "stampPicker"
  | "createStamp"
  | "about"
  | "compare"
  | "newPdf"
  | "pageScales"
  | "setScale"
  | "sketchDims"
  | "pasteToPages"
  | "colorProcessing"
  | "headerFooter"
  | "viewport"
  | "confirmClose"
  | "print"
  | "unflatten"
  | "pdfSummary"
  | "quantityLink"
  | "automark"
  | "batchLink"
  | "optimize"
  | "security"
  | "macros"
  | "customColumns"
  | "statusSets"
  | "overlay"
  | "ocr"
  | "viewer3d"
  | "flagProperties"
  | "flagAction"
  | "toolSetScale"
  | "numberPages";

interface AppStore {
  tool: ToolId;
  setTool: (t: ToolId) => void;

  /** Dockable panels: each panel lives on one side; both sides can be open at once. */
  leftPanel: SidebarPanel | null;
  rightPanel: SidebarPanel | null;
  panelDock: Partial<Record<SidebarPanel, DockSide>>;
  /** Last-used panel (reopen memory + profiles). */
  sidebarPanel: SidebarPanel;
  leftWidth: number;
  rightWidth: number;
  setSidebar: (open: boolean, panel?: SidebarPanel) => void;
  setSidePanel: (side: DockSide, panel: SidebarPanel | null) => void;
  /**
   * Tab order for both rails, held as one list. A rail renders the panels docked
   * to it in this order, so "which rail" and "where in the strip" are a single
   * fact and `movePanel` is the only thing that writes it.
   */
  panelOrder: SidebarPanel[];
  /** Dock `panel` to `side` and place it at `index` among that rail's tabs. */
  movePanel: (panel: SidebarPanel, side: DockSide, index: number) => void;
  setSideWidth: (side: DockSide, w: number) => void;
  /**
   * The panel tab currently being dragged, or null. Transient (never persisted):
   * it exists so the *opposite* dock can advertise itself as a drop target while
   * a drag is in flight — an empty strip 34px wide is otherwise invisible.
   */
  panelDragging: SidebarPanel | null;
  setPanelDragging: (panel: SidebarPanel | null) => void;
  /**
   * Where the tab in flight would land: the rail under the pointer and the gap
   * in it, or null when the pointer is over neither rail. Transient, and global
   * rather than local because the caret has to be drawn by whichever `Sidebar`
   * owns the rail being pointed at — which is not the one that started the drag
   * when a tab is being carried across to the other edge.
   */
  panelDrop: { side: DockSide; index: number } | null;
  setPanelDrop: (drop: { side: DockSide; index: number } | null) => void;

  /**
   * Markups List drawer: docked to the bottom edge above the status bar, where
   * the full table width is usable. It is not one of the side panels.
   */
  markupsOpen: boolean;
  markupsHeight: number;
  setMarkupsOpen: (open: boolean) => void;
  toggleMarkups: () => void;
  setMarkupsHeight: (h: number) => void;

  /**
   * Collapsed panel sections, keyed by the section's id (see `<Section>`).
   * Explicit `false` overrides `defaultCollapsed` when a panel starts folded.
   */
  collapsedSections: Record<string, boolean>;
  toggleSection: (id: string, defaultCollapsed?: boolean) => void;
  setSectionCollapsed: (id: string, collapsed: boolean) => void;

  /** Thumbnail width in CSS pixels — big enough to read the sheet, if wanted. */
  thumbSize: number;
  setThumbSize: (w: number, persist?: boolean) => void;
  /** What metadata lines are shown beneath each page thumbnail (AEC PDF Labels menu). */
  thumbView: ThumbViewSettings;
  setThumbView: (p: Partial<ThumbViewSettings>) => void;

  /** How the Tool Chest shows its tools: a grid of large pictures, or rows with details. */
  toolChestView: ToolChestView;
  setToolChestView: (v: ToolChestView) => void;
  /** Optional per-section view override for the Tool Chest's Recent section (`null` inherits `toolChestView`). */
  toolChestRecentView: ToolChestView | null;
  setToolChestRecentView: (v: ToolChestView | null) => void;
  /** Key (`${setId ?? "recent"}:${presetId}`) of the currently active properties-mode Tool Chest preset. */
  activeToolChestKey: string | null;
  setActiveToolChestKey: (key: string | null) => void;

  /** Sort order and preview toggle for the File Access panel. */
  fileAccess: FileAccessSettings;
  setFileAccess: (p: Partial<FileAccessSettings>) => void;

  /**
   * Split view. The workspace is a flat list of panes along one axis; one pane
   * means "not split". Each pane carries its **own** zoom/page/scroll, which is
   * the whole point — splitting a document to compare two areas of it is
   * useless if both halves move together.
   */
  panes: Pane[];
  /** "vertical" = split across a vertical line, i.e. panes side by side. */
  paneAxis: SplitAxis;
  /** Pane widths/heights as fractions of the workspace; sums to 1. */
  paneSizes: number[];
  activePane: number;
  syncMode: SyncMode;
  splitPane: (axis: SplitAxis) => void;
  unsplitPane: () => void;
  swapPaneAxis: () => void;
  equalizePanes: () => void;
  setActivePane: (i: number) => void;
  setPaneSizes: (sizes: number[]) => void;
  setPaneDoc: (i: number, docId: string | null) => void;
  setPaneView: (i: number, patch: Partial<Omit<Pane, "id" | "docId">>) => void;
  /** Apply a view change to the focused pane — what the toolbar and menus drive. */
  setActiveView: (patch: Partial<Omit<Pane, "id" | "docId">>) => void;
  setSyncMode: (m: SyncMode) => void;
  /** Drop panes whose document has closed; adopt newly opened ones. */
  reconcilePanes: (openIds: string[], activeId: string | null) => void;

  preferences: Preferences;
  setPreferences: (p: Partial<Preferences>) => void;

  profiles: Profile[];
  activeProfile: string;
  applyProfile: (name: string) => void;
  saveProfile: (name: string) => void;
  deleteProfile: (name: string) => void;
  /** Add a profile read from a file, renaming it if the name is already taken. */
  importProfile: (p: Profile) => string;

  /** Which toolbars are showing, and any the user has built (see core/toolbars.ts). */
  toolbars: ToolbarSettings;
  setToolbarVisible: (id: string, visible: boolean) => void;
  addCustomToolbar: (name: string, items?: ToolbarItem[]) => string;
  renameCustomToolbar: (id: string, name: string) => void;
  deleteCustomToolbar: (id: string) => void;
  /** Replace what is on a custom bar — the builder's one write path. */
  setCustomToolbarItems: (id: string, items: ToolbarItem[]) => void;
  /** Copy a bar, so a variant can be made without rebuilding it. */
  duplicateCustomToolbar: (id: string) => string | null;
  /** Move a custom bar earlier (-1) or later (+1) in the row. */
  moveCustomToolbar: (id: string, delta: number) => void;
  /** Reorder any built-in or custom toolbar section, or stack it onto a new row. */
  moveToolbar: (id: string, target: ToolbarDropTarget) => void;
  resetToolbars: () => void;
  /** Return toolbar sections to the default single-row order (keeps custom bars & visibility). */
  resetToolbarLayout: () => void;

  /** Properties memory: last-used defaults per tool type. */
  toolDefaults: Record<string, ToolDefaults>;
  setToolDefault: (tool: string, d: Partial<ToolDefaults>) => void;
  /** Explicit "set as default": pin a whole appearance for a tool and persist it. */
  pinToolDefault: (tool: string, d: ToolDefaults) => void;
  /** Forget the pinned appearance so the tool falls back to DEFAULT_TOOL_PROPS. */
  resetToolDefault: (tool: string) => void;

  /**
   * The Apply Scale to Viewport dialog's answers while its Calibrate line is
   * drawn: the dialog closes for the line and reopens from this. Cleared by any
   * tool other than Calibrate, so an abandoned calibration leaves nothing behind.
   */
  viewportDraft: ViewportDraft | null;
  setViewportDraft: (d: ViewportDraft | null) => void;
  /**
   * The Set Scale dialog's answers while its Calibrate line is drawn; mirrors
   * `viewportDraft`. Cleared by any tool other than Calibrate.
   */
  scaleDraft: ScaleDraft | null;
  setScaleDraft: (d: ScaleDraft | null) => void;
  /**
   * The Tool Set Scale dialog's answers while its two-point Calibrate line is
   * drawn on the active sheet. Cleared by any tool other than Calibrate.
   */
  toolSetScaleDraft: ToolSetScaleDraft | null;
  setToolSetScaleDraft: (d: ToolSetScaleDraft | null) => void;
  /** Pages currently highlighted in the Thumbnails panel (for Set Scale's "Selected" range). */
  thumbSelection: { docId: string; pages: number[] };
  setThumbSelection: (docId: string, pages: number[]) => void;
  /** Transient session keys (`docId:page`) where the unscaled-page prompt was already shown. */
  scalePrompted: Record<string, true>;
  markScalePrompted: (key: string) => void;
  /** User-saved custom scale presets ("+ Add Preset"), persisted in settings.json. */
  customScalePresets: ScalePreset[];
  addScalePreset: (p: Omit<ScalePreset, "id">) => ScalePreset;
  deleteScalePreset: (id: string) => void;
  /** The viewport picked in the Measurements panel's list, outlined on its page. */
  highlightViewport: string | null;
  setHighlightViewport: (id: string | null) => void;
  /** Currently selected Flag (linked markup id or unlinked flag id) in the Flags panel/toolbar. */
  selectedFlagId: string | null;
  setSelectedFlagId: (id: string | null) => void;

  dialog: DialogId;
  dialogData?: unknown;
  openDialog: (d: DialogId, data?: unknown) => void;
  closeDialog: () => void;

  statusMessage: string;
  setStatus: (m: string) => void;

  /** Cursor position over a page, in PDF points. Shown 1:1 in the status bar. */
  cursorPoint: { page: number; x: number; y: number } | null;
  setCursorPoint: (p: { page: number; x: number; y: number } | null) => void;

  /** Hatch patterns loaded from .pat files, on top of the built-in library. */
  customHatches: HatchDef[];
  /** Merge patterns parsed from a .pat file; returns how many were added. */
  importHatches: (text: string) => number;
  removeHatch: (name: string) => void;

  /** Callout awaiting one more leader: the next page click sets its tip. */
  pendingLeaderFor: string | null;
  setPendingLeaderFor: (id: string | null) => void;

  /** Pending stamp text chosen in stamp picker */
  pendingStamp: string;
  setPendingStamp: (s: string) => void;
  /** Full stamp template (dynamic tokens / image / composed stamp) chosen in stamp picker. */
  pendingStampTemplate: StampTemplate | null;
  setPendingStampTemplate: (t: StampTemplate | null) => void;
  /** ID of the most recently used stamp template (armed by hotkey `S`, persisted). */
  lastStampId: string | null;
  setLastStampId: (id: string | null) => void;
  /** Arm the Stamp tool with a specific template and record it as Last Stamp Used. */
  armStampTemplate: (t: StampTemplate) => void;
  /** Hotkey `S`: arm the Stamp tool with the last stamp used. */
  armLastStamp: () => void;
  /** User-created custom stamps & built-in overrides (persisted). */
  customStamps: StampTemplate[];
  addCustomStamp: (t: StampTemplate) => void;
  deleteCustomStamp: (id: string) => void;
  resetBuiltinStamp: (id: string) => void;

  /** User-saved macros/scripts (persisted). */
  customMacros: MacroPreset[];
  saveCustomMacro: (m: MacroPreset) => void;
  deleteCustomMacro: (id: string) => void;

  /** Interactive region pick mode for AutoMark, Smart Slip-Sheet, and VisualSearch. */
  pendingRegionPick: RegionPickRequest | null;
  startRegionPick: (req: RegionPickRequest) => void;
  cancelRegionPick: () => void;

  /** Enhanced Dynamic Fill HUD state (temporary walls, multi-pour seeds, tuning). */
  dynamicFillMode: "fill" | "wall";
  setDynamicFillMode: (m: "fill" | "wall") => void;
  dynamicFillTolerance: number;
  setDynamicFillTolerance: (t: number) => void;
  dynamicFillGap: number;
  setDynamicFillGap: (g: number) => void;
  dynamicFillSeeds: { page: number; x: number; y: number }[];
  addDynamicFillSeed: (seed: { page: number; x: number; y: number }) => void;
  dynamicFillWalls: { page: number; x1: number; y1: number; x2: number; y2: number }[];
  addDynamicFillWall: (wall: { page: number; x1: number; y1: number; x2: number; y2: number }) => void;
  clearDynamicFill: () => void;

  /** Target area/volume markup id when drawing an Area Cutout. */
  cutoutTargetId: string | null;
  setCutoutTargetId: (id: string | null) => void;

  /** Target grouped Count markup id when resuming a Count. */
  resumeCountId: string | null;
  setResumeCountId: (id: string | null) => void;

  /** Tool chest shape armed for placement; consumed by the "place" tool. */
  pendingPreset: ToolPreset | null;
  /** Owning Tool Set id for `pendingPreset`, so live Tool Set Scale changes apply immediately. */
  pendingPresetSetId: string | null;
  setPendingPreset: (p: ToolPreset | null, setId?: string | null) => void;

  /**
   * The appearance Match Properties is carrying: picked up from the first
   * markup clicked, stamped onto every markup clicked after. `null` means the
   * tool is armed but holding nothing yet.
   *
   * It lives here rather than in the gesture because the tool stays loaded
   * across clicks, pages and documents — that is the whole point of it — and it
   * is deliberately *not* persisted: a format painter that still remembered
   * yesterday's markup would apply it to the wrong drawing.
   */
  matchSource: Appearance | null;
  setMatchSource: (a: Appearance | null) => void;

  /** Search state shared between toolbar/panel/viewport */
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  searchTick: number; // bump to trigger search

  measureLabelsVisible: boolean;
  toggleMeasureLabels: () => void;

  /**
   * Content editing: unlock the page's *own* content — the text and vector
   * geometry in the content stream — for direct editing.
   *
   * Deliberately **session state, not a preference**. Every other toggle in the
   * app changes what you see or how a tool behaves; these two change what a
   * click on the page *does to the file*, and the edits they enable rewrite the
   * PDF's bytes rather than the markup layer. Persisting them would mean a user
   * who armed one months ago opens a drawing and drags a dimension line out of a
   * title block believing they moved a markup. Off at every launch is the safety
   * catch.
   *
   * `contentTextEdit` covers all text in the content stream, including text that
   * arrived already flattened in the received file, not just markups this app
   * flattened.
   */
  contentTextEdit: boolean;
  setContentTextEdit: (v: boolean) => void;
  contentVectorEdit: boolean;
  setContentVectorEdit: (v: boolean) => void;
  /** The content item being edited, if any — `PageView` owns the interaction. */
  contentSelection: ContentSelection | null;
  setContentSelection: (s: ContentSelection | null) => void;

  spaceDown: boolean;
  setSpaceDown: (v: boolean) => void;

  /** Sketch-to-scale state (driven by the Sketch to Scale toolbar & Scale panel) */
  sketchMode: boolean;
  setSketchMode: (v: boolean) => void;
  /** Arm a Sketch-to-Scale tool, or toggle back to Select if that sketch tool is already armed. */
  selectSketchTool: (t: SketchToolId) => void;
  sketchScale: SketchScale;
  setSketchScale: (s: SketchScale) => void;
  sketchUnit: SketchUnit;
  setSketchUnit: (u: SketchUnit) => void;
  sketchEntry: SketchEntry;
  applySketchEntry: (e: Omit<SketchEntry, "tick">) => void;

  /**
   * `sharedOnly` is for when another window has saved: what applies to the whole
   * app is taken, and this window's own panel layout stays as it is — otherwise
   * switching a panel tab in one window would switch it in all of them.
   */
  loadSettings: (opts?: { sharedOnly?: boolean }) => Promise<void>;
  persistSettings: () => Promise<void>;
}

/** Thumbnail width bounds: a contact-sheet tile up to a readable page preview. */
export { THUMB_MIN, THUMB_MAX, type ThumbViewSettings };

/** Bumped when a stored setting changes meaning and needs migrating on load. */
export const SETTINGS_VERSION = 4;

/**
 * Bring tool defaults stored under settings `version` up to this one. Each step
 * runs only for what was written before it; anything a step does not name is
 * left alone.
 *
 * v3: tool defaults used to be materialised in full every time a markup was
 * drawn, so a stored entry could not be told apart from a deliberate choice —
 * which meant new ending defaults (plain lines, ticks on length measurements)
 * could never reach an existing profile. v3 drops the stored ending fields so
 * they come from DEFAULT_TOOL_PROPS / TOOL_SEED_PROPS again; colours, widths and
 * fonts are left alone.
 *
 * v4: `calloutBoxed` is dropped from every tool but the callout. It meant
 * nothing anywhere else until it became the text box's "Box border" too, but
 * older versions could already store it on other tools — a mixed selection led
 * by a callout wrote its Boxed tick to everything, and a default taken from such
 * a markup kept it — so a stale `false` would now make every new text box
 * borderless.
 */
export function migrateToolDefaults(stored: Record<string, ToolDefaults>, version: number): Record<string, ToolDefaults> {
  if (version >= SETTINGS_VERSION) return stored;
  const out: Record<string, ToolDefaults> = {};
  for (const [tool, d] of Object.entries(stored ?? {})) {
    let next = d as ToolDefaults;
    if (version < 3) {
      const { lineStart, lineEnd, arrowStart, arrowEnd, ...rest } = next;
      void lineStart;
      void lineEnd;
      void arrowStart;
      void arrowEnd;
      next = rest as ToolDefaults;
    }
    if (version < 4 && tool !== "callout") {
      const { calloutBoxed, ...rest } = next;
      void calloutBoxed;
      next = rest as ToolDefaults;
    }
    out[tool] = next;
  }
  return out;
}

export const DEFAULT_TOOL_PROPS: ToolDefaults = {
  color: "#e5484d",
  fillColor: "",
  opacity: 1,
  // A fill is solid until it is asked not to be — its alpha is its own control,
  // not a share of the outline's.
  fillOpacity: 1,
  lineWidth: 2,
  lineStyle: "solid",
  fontSize: 12,
  fontFamily: "Helvetica",
  bold: false,
  italic: false,
  // Plain line by default — nothing on either end until asked for. Setting these
  // explicitly (rather than leaving them undefined) also switches off the legacy
  // "no ending recorded means draw an arrow" fallback for newly drawn markups.
  arrowStart: false,
  arrowEnd: false,
  lineStart: "none",
  lineEnd: "none",
};

/**
 * Starting appearance for tools whose look is not the generic default. These are
 * seeds, not overrides — anything the user sets (or pins via "Set as default")
 * wins, which is what lets every tool be re-styled.
 */
export const TOOL_SEED_PROPS: Record<string, Partial<ToolDefaults>> = {
  note: { fillColor: "#ffd54f", color: "#b8860b" },
  stamp: { color: "#c62828" },
  highlight: { color: "#ffe066", opacity: 0.45 },
  // the freehand highlighter is the same yellow as the box highlight, laid down
  // by a broad nib — a 2pt line at 45% would just look like a faded pen
  highlighter: { color: "#ffe066", opacity: 0.45, lineWidth: 12 },
  // a length measurement is a dimension: tick at each end, no arrows
  "measure-length": { lineStart: "butt", lineEnd: "butt", arrowStart: false, arrowEnd: false },
  "measure-polylength": { lineStart: "butt", lineEnd: "butt", arrowStart: false, arrowEnd: false },
  // a callout points at something, so its leader tip defaults to an arrow
  callout: { lineStart: "arrow", arrowStart: true },
  cloudplus: { lineStart: "arrow", arrowStart: true },
  dimension: { lineStart: "arrow", lineEnd: "arrow", arrowStart: true, arrowEnd: true, lineWidth: 1.5 },
  hyperlink: { color: "#2563eb", fillColor: "#2563eb", fillOpacity: 0.1, lineWidth: 1.25, lineStyle: "dashed" },
  "file-attachment": { color: "#0f766e", fillColor: "#ccfbf1", fillOpacity: 0.9, lineWidth: 1.5 },
  legend: { color: "#334155", fillColor: "#ffffff", fillOpacity: 0.96, lineWidth: 1, fontSize: 10 },
  redact: { color: "#dc2626", fillColor: "#111827", fillOpacity: 0.35, lineWidth: 1.5 },
  space: { color: "#0284c7", fillColor: "#38bdf8", fillOpacity: 0.16, lineWidth: 1.5, lineStyle: "dashed" },
  flag: { color: "#eab308", fillColor: "#eab308", fillOpacity: 1, lineWidth: 1.5, fontSize: 10, bold: false, italic: false },
};

/** The effective defaults for a tool: generic ← per-tool seed ← saved/pinned. */
export function toolProps(tool: string, saved: Record<string, ToolDefaults>): ToolDefaults {
  return { ...DEFAULT_TOOL_PROPS, ...TOOL_SEED_PROPS[tool], ...saved[tool] };
}

/** Clear the content selection when the toggle that owns its kind is switched off. */
function dropContentSel(sel: ContentSelection | null, kind: "path" | "text"): ContentSelection | null {
  return sel && sel.kind === kind ? null : sel;
}

/**
 * Tools with no markup appearance of their own. Entering Format Painter /
 * Match Properties from one of these keeps the existing flow (use the
 * selected markup, or wait for the user to click a source markup).
 */
const NON_STYLE_TOOLS = new Set<ToolId>([
  "select",
  "text-select",
  "pan",
  "lasso",
  "eraser",
  "match-props",
  "calibrate",
  "viewport",
  "snapshot",
  "erase-content",
  "cut-content",
  "image",
  "area-cutout",
  "form-text",
  "form-checkbox",
  "form-dropdown",
  "form-signature",
]);

/** Resolve the full Appearance carried by a Tool Chest preset (Drawing or Properties mode). */
export function presetAppearance(preset: ToolPreset, toolDefaults: Record<string, ToolDefaults>): Appearance {
  const first = presetShapes(preset)[0];
  const base = { ...toolProps(preset.type, toolDefaults), ...preset.defaults };
  return appearanceOf(first?.appearance ? { ...base, ...first.appearance } : base);
}

/**
 * If a drawing tool (or Tool Chest preset) is currently armed, extract its
 * appearance so Match Properties imposes that tool's style on the next click.
 */
function appearanceFromActiveTool(
  tool: ToolId,
  toolDefaults: Record<string, ToolDefaults>,
  pendingPreset: ToolPreset | null,
): { appearance: Appearance; label: string } | null {
  if (tool === "place") {
    if (!pendingPreset) return null;
    return {
      appearance: presetAppearance(pendingPreset, toolDefaults),
      label: `“${pendingPreset.name}”`,
    };
  }
  if (NON_STYLE_TOOLS.has(tool)) return null;
  return {
    appearance: appearanceOf(toolProps(tool, toolDefaults)),
    label: `${TOOL_LABELS[tool] ?? tool} tool`,
  };
}

/**
 * Write a toolbar change to the live state AND — when a saved profile is active
 * — mirror it onto that profile so switching profiles and back keeps the exact
 * toolbar arrangement. When no saved profile is active (`"default"`), it simply
 * updates `toolbars`, which `persistSettings` saves as the default layout.
 */
function withToolbars(
  s: Pick<AppStore, "profiles" | "activeProfile">,
  toolbars: ToolbarSettings,
): { toolbars: ToolbarSettings; profiles?: Profile[] } {
  if (!s.profiles.some((p) => p.name === s.activeProfile)) return { toolbars };
  return {
    toolbars,
    profiles: s.profiles.map((p) => (p.name === s.activeProfile ? { ...p, toolbars } : p)),
  };
}

export const useAppStore = create<AppStore>((set, get) => ({
  tool: "select",
  // Picking a tool from anywhere leaves sketch mode (the sketch bar re-enables it)
  // and disarms any tool chest shape waiting to be placed.
  // Putting the tool down empties it: what Match Properties is carrying belongs
  // to the tool, not to the session. Entering Match Properties while a drawing
  // tool (or Tool Chest preset) is armed pre-loads that tool's properties so
  // the very next object clicked receives them.
  setTool: (t) =>
    set((s) => {
      let matchPatch: Partial<AppStore> = t === "match-props" ? {} : { matchSource: null };
      if (t === "match-props" && s.tool !== "match-props") {
        const fromTool = appearanceFromActiveTool(s.tool, s.toolDefaults, s.pendingPreset);
        if (fromTool) {
          matchPatch = {
            matchSource: fromTool.appearance,
            statusMessage: `Format Painter: using ${fromTool.label} properties — click markups to apply, Alt+click to pick up another, Esc to stop`,
          };
        }
      }
      return {
        tool: t,
        sketchMode: false,
        pendingLeaderFor: null,
        activeToolChestKey: null,
        ...(t === "place" ? {} : { pendingPreset: null, pendingPresetSetId: null }),
        ...(t === "calibrate" ? {} : { viewportDraft: null, scaleDraft: null, toolSetScaleDraft: null }),
        ...(t === "area-cutout" ? {} : { cutoutTargetId: null }),
        ...(t === "measure-count" ? {} : { resumeCountId: null }),
        ...(t === "dynamic-fill" ? {} : { dynamicFillSeeds: [], dynamicFillWalls: [] }),
        ...(t === "snapshot" && s.tool !== "snapshot"
          ? { statusMessage: "Snapshot — click and drag to capture a box, or click points to trace a polygon" }
          : (t === "cloud" || t === "cloudplus") && s.tool !== t
            ? { statusMessage: "Cloud — click and drag to draw a box, or click points to trace a polygon" }
            : t === "flag" && s.tool !== "flag"
              ? { statusMessage: "Flag — click a point on the page to place a Linked Flag" }
              : {}),
        ...matchPatch,
      };
    }),

  viewportDraft: null,
  setViewportDraft: (d) => set({ viewportDraft: d }),
  scaleDraft: null,
  setScaleDraft: (d) => set({ scaleDraft: d }),
  toolSetScaleDraft: null,
  setToolSetScaleDraft: (d) => set({ toolSetScaleDraft: d }),
  thumbSelection: { docId: "", pages: [] },
  setThumbSelection: (docId, pages) => set({ thumbSelection: { docId, pages } }),
  scalePrompted: {},
  markScalePrompted: (key) => set((s) => ({ scalePrompted: { ...s.scalePrompted, [key]: true } })),
  customScalePresets: [],
  addScalePreset: (p) => {
    const preset: ScalePreset = { ...p, id: uid() };
    set((s) => {
      const replaced = s.customScalePresets.find((x) => x.label === preset.label);
      const customScalePresets = [preset, ...s.customScalePresets.filter((x) => x.label !== preset.label)];
      const sketchScale =
        replaced && s.sketchScale.kind === "custom" && s.sketchScale.id === replaced.id
          ? { kind: "custom" as const, id: preset.id }
          : s.sketchScale;
      return { customScalePresets, sketchScale };
    });
    void get().persistSettings();
    return preset;
  },
  deleteScalePreset: (id) => {
    set((s) => ({
      customScalePresets: s.customScalePresets.filter((x) => x.id !== id),
      ...(s.sketchScale.kind === "custom" && s.sketchScale.id === id ? { sketchScale: { kind: "page" as const } } : {}),
    }));
    void get().persistSettings();
  },
  highlightViewport: null,
  setHighlightViewport: (id) => set({ highlightViewport: id }),
  selectedFlagId: null,
  setSelectedFlagId: (id) => set({ selectedFlagId: id }),

  leftPanel: "thumbnails",
  rightPanel: null,
  // Properties starts on the right rail — it is the panel most often kept open
  // alongside another, and AEC PDF parks it there too. Everything else defaults
  // to the left (see the `?? "left"` fallbacks). A saved profile overrides this.
  panelDock: { properties: "right" },
  panelOrder: [...SIDEBAR_PANELS],
  sidebarPanel: "thumbnails",
  leftWidth: 300,
  rightWidth: 300,
  setSidebar: (open, panel) =>
    set((s) => {
      const p = panel ?? s.sidebarPanel;
      if (!open) {
        // close the side showing this panel (or both when no panel given)
        return {
          leftPanel: panel == null || s.leftPanel === p ? null : s.leftPanel,
          rightPanel: panel == null || s.rightPanel === p ? null : s.rightPanel,
        };
      }
      const dock = s.panelDock[p] ?? "left";
      return dock === "left" ? { leftPanel: p, sidebarPanel: p } : { rightPanel: p, sidebarPanel: p };
    }),
  setSidePanel: (side, panel) =>
    set((s) => ({
      [side === "left" ? "leftPanel" : "rightPanel"]: panel,
      ...(panel ? { sidebarPanel: panel } : {}),
    })),
  movePanel: (panel, side, index) => {
    set((s) => {
      const dock = { ...s.panelDock, [panel]: side };
      // The gap arrives measured against the destination rail, but the order is
      // one cross-rail list, so it has to be translated: land just before the
      // panel currently holding that slot on that rail, or at the end when the
      // gap is past the last one. Working from the list with the dragged panel
      // already removed is what makes dropping it below itself mean what it
      // looks like rather than landing one place short.
      // The gap was measured against a strip that still showed the dragged tab,
      // so every gap below it is one too high once the tab is taken out. Only
      // when the tab was already on this rail — a tab arriving from the other
      // one was never in that count.
      const here = (p: SidebarPanel) => (s.panelDock[p] ?? "left") === side;
      const from = here(panel) ? s.panelOrder.filter(here).indexOf(panel) : -1;
      const at = from >= 0 && from < index ? index - 1 : index;
      const rest = s.panelOrder.filter((p) => p !== panel);
      const anchor = rest.filter((p) => (dock[p] ?? "left") === side)[at];
      const next = [...rest];
      next.splice(anchor === undefined ? rest.length : rest.indexOf(anchor), 0, panel);
      return {
        panelOrder: next,
        panelDock: dock,
        // Open it where it landed, and close it on the rail it came from: a drop
        // that left the panel showing on the old side would read as a copy.
        leftPanel: side === "left" ? panel : s.leftPanel === panel ? null : s.leftPanel,
        rightPanel: side === "right" ? panel : s.rightPanel === panel ? null : s.rightPanel,
        sidebarPanel: panel,
      };
    });
    void get().persistSettings();
  },
  setSideWidth: (side, w) => {
    const maxW = Math.max(560, Math.floor((typeof window !== "undefined" ? window.innerWidth : 1400) * 0.7));
    set({ [side === "left" ? "leftWidth" : "rightWidth"]: Math.max(180, Math.min(maxW, Math.round(w))) });
  },
  panelDragging: null,
  panelDrop: null,
  setPanelDrop: (drop) => set({ panelDrop: drop }),
  setPanelDragging: (panel) => set({ panelDragging: panel }),

  markupsOpen: false,
  markupsHeight: 260,
  setMarkupsOpen: (open) => {
    set({ markupsOpen: open });
    void get().persistSettings();
  },
  toggleMarkups: () => {
    set((s) => ({ markupsOpen: !s.markupsOpen }));
    void get().persistSettings();
  },
  setMarkupsHeight: (h) => set({ markupsHeight: Math.max(120, Math.min(Math.max(200, window.innerHeight - 200), h)) }),

  thumbSize: THUMB_DEFAULT,
  setThumbSize: (w, persist = true) => {
    set({ thumbSize: clampThumbSize(w) });
    if (persist) void get().persistSettings();
  },
  thumbView: { ...DEFAULT_THUMB_VIEW },
  setThumbView: (p) => {
    set((s) => ({ thumbView: { ...s.thumbView, ...p } }));
    void get().persistSettings();
  },

  toolChestView: "icons",
  setToolChestView: (v) => {
    set({ toolChestView: v, toolChestRecentView: null });
    void get().persistSettings();
  },
  toolChestRecentView: null,
  setToolChestRecentView: (v) => {
    set({ toolChestRecentView: v });
    void get().persistSettings();
  },
  activeToolChestKey: null,
  setActiveToolChestKey: (key) => set({ activeToolChestKey: key }),

  fileAccess: { ...DEFAULT_FILE_ACCESS },
  setFileAccess: (p) => {
    set((s) => ({ fileAccess: { ...s.fileAccess, ...p } }));
    void get().persistSettings();
  },

  panes: [makePane(null)],
  paneAxis: "vertical",
  paneSizes: [1],
  activePane: 0,
  syncMode: "off",

  splitPane: (axis) =>
    set((s) => {
      if (s.panes.length >= MAX_PANES) return {};
      // external AEC duplicates the active tab into the new split, so you land looking
      // at the same sheet twice and then move one of them.
      const src = s.panes[s.activePane] ?? s.panes[0];
      const next = [...s.panes];
      next.splice(s.activePane + 1, 0, makePane(src?.docId ?? null, src));
      const size = 1 / next.length;
      return { panes: next, paneAxis: axis, paneSizes: next.map(() => size), activePane: s.activePane + 1 };
    }),

  unsplitPane: () =>
    set((s) => {
      if (s.panes.length <= 1) return {};
      const next = s.panes.filter((_, i) => i !== s.activePane);
      const size = 1 / next.length;
      return { panes: next, paneSizes: next.map(() => size), activePane: Math.max(0, s.activePane - 1) };
    }),

  swapPaneAxis: () => set((s) => ({ paneAxis: s.paneAxis === "vertical" ? "horizontal" : "vertical" })),
  equalizePanes: () => set((s) => ({ paneSizes: s.panes.map(() => 1 / s.panes.length) })),
  setActivePane: (i) => set((s) => ({ activePane: Math.max(0, Math.min(s.panes.length - 1, i)) })),
  setPaneSizes: (sizes) => set({ paneSizes: sizes }),
  setPaneDoc: (i, docId) => set((s) => ({ panes: s.panes.map((p, k) => (k === i ? { ...p, docId } : p)) })),

  setPaneView: (i, patch) =>
    set((s) => {
      const panes = s.panes.map((p, k) => (k === i ? { ...p, ...patch } : p));
      if (s.syncMode === "off" || panes.length < 2) return { panes };
      // Mirror to the other splits. `page` deliberately withholds currentPage so
      // each split stays on its own sheet while still panning/zooming together.
      const { currentPage, ...rest } = patch;
      const shared = s.syncMode === "document" ? { ...rest, ...(currentPage != null ? { currentPage } : {}) } : rest;
      if (Object.keys(shared).length === 0) return { panes };
      return { panes: panes.map((p, k) => (k === i ? p : { ...p, ...shared })) };
    }),

  setActiveView: (patch) => get().setPaneView(get().activePane, patch),
  setSyncMode: (m) => set({ syncMode: m }),

  reconcilePanes: (openIds, activeId) =>
    set((s) => {
      const open = new Set(openIds);
      let panes = s.panes.map((p) => (p.docId && open.has(p.docId) ? p : { ...p, docId: null }));
      // the focused split takes whatever document the tab bar has selected
      if (activeId && panes[s.activePane] && panes[s.activePane].docId !== activeId) {
        panes = panes.map((p, i) => (i === s.activePane ? { ...p, docId: activeId } : p));
      }
      // a split left empty falls back to the active document rather than a hole
      panes = panes.map((p) => (p.docId ? p : { ...p, docId: activeId ?? openIds[0] ?? null }));
      const same = panes.every((p, i) => p.docId === s.panes[i].docId);
      return same ? {} : { panes };
    }),

  collapsedSections: {},
  toggleSection: (id, defaultCollapsed = false) => {
    set((s) => {
      const cur = s.collapsedSections[id] ?? defaultCollapsed;
      const next = { ...s.collapsedSections };
      if (!cur) next[id] = true;
      else if (defaultCollapsed) next[id] = false;
      else delete next[id];
      return { collapsedSections: next };
    });
    void get().persistSettings();
  },
  setSectionCollapsed: (id, collapsed) => {
    set((s) => {
      const next = { ...s.collapsedSections };
      next[id] = collapsed;
      return { collapsedSections: next };
    });
    void get().persistSettings();
  },

  preferences: { ...DEFAULT_PREFERENCES },
  setPreferences: (p) => {
    set((s) => ({ preferences: { ...s.preferences, ...p } }));
    void get().persistSettings();
  },

  profiles: [],
  activeProfile: "default",
  applyProfile: (name) => {
    const p = get().profiles.find((x) => x.name === name);
    if (!p) return;
    const panel = asSidebarPanel(p.sidebarPanel);
    const dock = panel ? get().panelDock[panel] ?? "left" : "left";
    set({
      preferences: { ...DEFAULT_PREFERENCES, ...p.preferences },
      toolDefaults: p.toolDefaults,
      activeProfile: name,
      // Profiles written before toolbars were configurable carry none; leaving
      // the current layout alone is better than resetting it behind the user.
      ...(p.toolbars ? { toolbars: sanitizeToolbarSettings(p.toolbars) } : {}),
      ...(panel ? { sidebarPanel: panel, ...(dock === "left" ? { leftPanel: panel } : { rightPanel: panel }) } : {}),
    });
    void get().persistSettings();
  },
  saveProfile: (name) => {
    const s = get();
    const profile: Profile = {
      name,
      preferences: s.preferences,
      toolDefaults: s.toolDefaults,
      sidebarPanel: s.sidebarPanel,
      toolbars: s.toolbars,
    };
    const profiles = [...s.profiles.filter((p) => p.name !== name), profile];
    set({ profiles, activeProfile: name });
    void get().persistSettings();
  },
  deleteProfile: (name) => {
    set((s) => ({ profiles: s.profiles.filter((p) => p.name !== name), activeProfile: s.activeProfile === name ? "default" : s.activeProfile }));
    void get().persistSettings();
  },

  /**
   * A profile from another machine. The name is the only identity a profile has,
   * so an incoming one that collides is renamed rather than silently replacing
   * work the user already had — importing must never destroy.
   */
  importProfile: (p) => {
    const s = get();
    let name = p.name?.trim() || "Imported Profile";
    if (s.profiles.some((x) => x.name === name)) {
      let n = 2;
      while (s.profiles.some((x) => x.name === `${name} (${n})`)) n++;
      name = `${name} (${n})`;
    }
    const profile: Profile = {
      name,
      // a file from anywhere is untrusted input: fill the gaps from the defaults
      // rather than letting a missing key blank out a preference
      preferences: { ...DEFAULT_PREFERENCES, ...(p.preferences ?? {}) },
      toolDefaults: p.toolDefaults ?? {},
      sidebarPanel: p.sidebarPanel ?? "thumbnails",
      toolbars: sanitizeToolbarSettings(p.toolbars),
    };
    set({ profiles: [...s.profiles, profile] });
    void get().persistSettings();
    return name;
  },

  toolbars: DEFAULT_TOOLBAR_SETTINGS,

  setToolbarVisible: (id, visible) => {
    set((s) => {
      // only the *hidden* ones are recorded, so a toolbar added in a later
      // version starts on rather than invisible to anyone with saved settings
      const next: ToolbarSettings = {
        ...s.toolbars,
        hidden: visible ? s.toolbars.hidden.filter((h) => h !== id) : [...new Set([...s.toolbars.hidden, id])],
      };
      return withToolbars(s, next);
    });
    void get().persistSettings();
  },

  addCustomToolbar: (name, items = []) => {
    const id = newToolbarId();
    const bar: CustomToolbar = { id, name: name.trim() || "My Toolbar", items };
    set((s) => {
      const rows = s.toolbars.rows?.length
        ? s.toolbars.rows.map((r, i, all) => (i === all.length - 1 ? [...r, id] : r))
        : undefined;
      const next: ToolbarSettings = { ...s.toolbars, custom: [...s.toolbars.custom, bar], ...(rows ? { rows } : {}) };
      return withToolbars(s, next);
    });
    void get().persistSettings();
    return id;
  },

  renameCustomToolbar: (id, name) => {
    set((s) => {
      const next: ToolbarSettings = {
        ...s.toolbars,
        custom: s.toolbars.custom.map((c) => (c.id === id ? { ...c, name: name.trim() || c.name } : c)),
      };
      return withToolbars(s, next);
    });
    void get().persistSettings();
  },

  deleteCustomToolbar: (id) => {
    set((s) => {
      const rows = s.toolbars.rows
        ?.map((r) => r.filter((x) => x !== id))
        .filter((r) => r.length > 0);
      const next: ToolbarSettings = {
        hidden: s.toolbars.hidden.filter((h) => h !== id),
        custom: s.toolbars.custom.filter((c) => c.id !== id),
        ...(rows && rows.length > 0 ? { rows } : {}),
      };
      return withToolbars(s, next);
    });
    void get().persistSettings();
  },

  setCustomToolbarItems: (id, items) => {
    set((s) => {
      const next: ToolbarSettings = {
        ...s.toolbars,
        custom: s.toolbars.custom.map((c) => (c.id === id ? { ...c, items } : c)),
      };
      return withToolbars(s, next);
    });
    void get().persistSettings();
  },

  duplicateCustomToolbar: (id) => {
    const src = get().toolbars.custom.find((c) => c.id === id);
    if (!src) return null;
    const newId = newToolbarId();
    // A copy is a new bar, so it starts visible even if the original is off:
    // duplicating something you cannot see and getting nothing is worse than
    // the one extra click to hide it again.
    const copy: CustomToolbar = { id: newId, name: `${src.name} copy`, items: [...src.items] };
    set((s) => {
      const at = s.toolbars.custom.findIndex((c) => c.id === id);
      const custom = [...s.toolbars.custom];
      custom.splice(at + 1, 0, copy);
      const rows = s.toolbars.rows?.map((r) => {
        const idx = r.indexOf(id);
        if (idx < 0) return r;
        const nextRow = [...r];
        nextRow.splice(idx + 1, 0, newId);
        return nextRow;
      });
      const next: ToolbarSettings = { ...s.toolbars, custom, ...(rows ? { rows } : {}) };
      return withToolbars(s, next);
    });
    void get().persistSettings();
    return newId;
  },

  moveCustomToolbar: (id, delta) => {
    set((s) => {
      const from = s.toolbars.custom.findIndex((c) => c.id === id);
      const to = from + delta;
      if (from < 0 || to < 0 || to >= s.toolbars.custom.length) return s;
      const peerId = s.toolbars.custom[to].id;
      const custom = [...s.toolbars.custom];
      const [bar] = custom.splice(from, 1);
      custom.splice(to, 0, bar);
      // If both bars sit on the same arranged row, keep their row order in sync too.
      const rows = s.toolbars.rows?.map((r) => {
        const a = r.indexOf(id);
        const b = r.indexOf(peerId);
        if (a < 0 || b < 0) return r;
        const copy = [...r];
        copy[a] = peerId;
        copy[b] = id;
        return copy;
      });
      const next: ToolbarSettings = { ...s.toolbars, custom, ...(rows ? { rows } : {}) };
      return withToolbars(s, next);
    });
    void get().persistSettings();
  },

  moveToolbar: (id, target) => {
    const s = get();
    const before = resolveToolbarRows(s.toolbars);
    const nextRows = moveToolbarInRows(s.toolbars, id, target);
    if (rowsEqual(before, nextRows)) return;
    const next: ToolbarSettings = { ...s.toolbars, rows: nextRows };
    const hasActive = s.profiles.some((p) => p.name === s.activeProfile);
    set((st) => withToolbars(st, next));
    const label = toolbarLabel(next, id);
    get().setStatus(
      hasActive
        ? `Moved “${label}” toolbar — saved to profile “${s.activeProfile}”`
        : `Moved “${label}” toolbar — saved to default layout`,
    );
    void get().persistSettings();
  },

  resetToolbars: () => {
    // Visibility only: the user's own toolbars are their work, and throwing them
    // away is not what "show everything again" should mean.
    set((s) => withToolbars(s, { ...s.toolbars, hidden: [] }));
    void get().persistSettings();
  },

  resetToolbarLayout: () => {
    const s = get();
    if (!s.toolbars.rows) return;
    const { rows: _drop, ...rest } = s.toolbars;
    void _drop;
    const hasActive = s.profiles.some((p) => p.name === s.activeProfile);
    set((st) => withToolbars(st, rest));
    get().setStatus(
      hasActive
        ? `Toolbar layout reset to default — saved to profile “${s.activeProfile}”`
        : "Toolbar layout reset to default",
    );
    void get().persistSettings();
  },

  toolDefaults: {},
  setToolDefault: (tool, d) =>
    set((s) => ({
      activeToolChestKey: null,
      toolDefaults: {
        ...s.toolDefaults,
        [tool]: { ...toolProps(tool, s.toolDefaults), ...d },
      },
    })),
  pinToolDefault: (tool, d) => {
    set((s) => ({ activeToolChestKey: null, toolDefaults: { ...s.toolDefaults, [tool]: { ...toolProps(tool, s.toolDefaults), ...d } } }));
    void get().persistSettings();
  },
  resetToolDefault: (tool) => {
    set((s) => {
      const next = { ...s.toolDefaults };
      delete next[tool];
      return { activeToolChestKey: null, toolDefaults: next };
    });
    void get().persistSettings();
  },

  dialog: "none",
  dialogData: undefined,
  openDialog: (d, data) => set({ dialog: d, dialogData: data }),
  closeDialog: () => set({ dialog: "none", dialogData: undefined }),

  statusMessage: "Ready",
  setStatus: (m) => set({ statusMessage: m }),

  cursorPoint: null,
  setCursorPoint: (p) => set({ cursorPoint: p }),

  customHatches: [],
  importHatches: (text) => {
    const parsed = parsePat(text);
    if (parsed.length === 0) return 0;
    set((s) => {
      const byName = new Map(s.customHatches.map((h) => [h.name, h]));
      for (const h of parsed) byName.set(h.name, h);
      return { customHatches: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)) };
    });
    void get().persistSettings();
    return parsed.length;
  },
  removeHatch: (name) => {
    set((s) => ({ customHatches: s.customHatches.filter((h) => h.name !== name) }));
    void get().persistSettings();
  },

  pendingLeaderFor: null,
  setPendingLeaderFor: (id) => set({ pendingLeaderFor: id }),

  pendingStamp: "APPROVED",
  setPendingStamp: (s) => set({ pendingStamp: s }),
  pendingStampTemplate: null,
  setPendingStampTemplate: (t) =>
    set({
      pendingStampTemplate: t,
      ...(t ? { pendingStamp: t.text ?? t.name } : {}),
    }),
  lastStampId: null,
  setLastStampId: (id) => {
    if (get().lastStampId === id) return;
    set({ lastStampId: id });
    void get().persistSettings();
  },
  armStampTemplate: (t) => {
    set({
      pendingStampTemplate: t,
      pendingStamp: t.text ?? t.name,
      lastStampId: t.id,
    });
    get().setTool("stamp");
    get().setStatus(`Stamp: “${t.name}” — click or drag on the page to place (S = last stamp · Esc to cancel)`);
    void get().persistSettings();
  },
  armLastStamp: () => {
    const s = get();
    const tpl = resolveLastStamp(s.customStamps, s.lastStampId, s.pendingStampTemplate, s.pendingStamp);
    set({
      pendingStampTemplate: tpl,
      pendingStamp: tpl.text ?? tpl.name,
      lastStampId: tpl.id,
    });
    get().setTool("stamp");
    get().setStatus(`Stamp (Last Used): “${tpl.name}” — click or drag to place (Esc to cancel)`);
  },
  customStamps: [],
  addCustomStamp: (t) => {
    set((s) => ({
      customStamps: [...s.customStamps.filter((x) => x.id !== t.id), t],
      ...(s.pendingStampTemplate?.id === t.id ? { pendingStampTemplate: t, pendingStamp: t.text ?? t.name } : {}),
    }));
    void get().persistSettings();
  },
  deleteCustomStamp: (id) => {
    set((s) => ({
      customStamps: s.customStamps.filter((x) => x.id !== id),
      ...(s.pendingStampTemplate?.id === id ? { pendingStampTemplate: null } : {}),
      ...(s.lastStampId === id ? { lastStampId: null } : {}),
    }));
    void get().persistSettings();
  },
  resetBuiltinStamp: (id) => {
    set((s) => ({
      customStamps: s.customStamps.filter((x) => x.id !== id),
      ...(s.pendingStampTemplate?.id === id ? { pendingStampTemplate: null } : {}),
    }));
    void get().persistSettings();
  },

  customMacros: [],
  saveCustomMacro: (m) => {
    set((s) => ({ customMacros: [...s.customMacros.filter((x) => x.id !== m.id), m] }));
    void get().persistSettings();
  },
  deleteCustomMacro: (id) => {
    set((s) => ({ customMacros: s.customMacros.filter((x) => x.id !== id) }));
    void get().persistSettings();
  },

  pendingRegionPick: null,
  startRegionPick: (req) => set({ pendingRegionPick: req, statusMessage: `${req.label} — click and drag a rectangle on the page (Esc to cancel)` }),
  cancelRegionPick: () => set({ pendingRegionPick: null, statusMessage: "Ready" }),

  dynamicFillMode: "fill",
  setDynamicFillMode: (m) => set({ dynamicFillMode: m }),
  dynamicFillTolerance: 40,
  setDynamicFillTolerance: (t) => set({ dynamicFillTolerance: Math.max(5, Math.min(120, Math.round(t))) }),
  dynamicFillGap: 2,
  setDynamicFillGap: (g) => set({ dynamicFillGap: Math.max(0, Math.min(12, Math.round(g))) }),
  dynamicFillSeeds: [],
  addDynamicFillSeed: (seed) => set((s) => ({ dynamicFillSeeds: [...s.dynamicFillSeeds, seed] })),
  dynamicFillWalls: [],
  addDynamicFillWall: (wall) => set((s) => ({ dynamicFillWalls: [...s.dynamicFillWalls, wall] })),
  clearDynamicFill: () => set({ dynamicFillSeeds: [], dynamicFillWalls: [] }),

  cutoutTargetId: null,
  setCutoutTargetId: (id) => set({ cutoutTargetId: id }),

  resumeCountId: null,
  setResumeCountId: (id) => set({ resumeCountId: id }),

  pendingPreset: null,
  pendingPresetSetId: null,
  setPendingPreset: (p, setId = null) => set({ pendingPreset: p, pendingPresetSetId: p ? setId : null }),

  matchSource: null,
  setMatchSource: (a) => set({ matchSource: a }),

  searchQuery: "",
  setSearchQuery: (q) => set({ searchQuery: q, searchTick: Date.now() }),
  searchTick: 0,

  measureLabelsVisible: true,
  toggleMeasureLabels: () => set((s) => ({ measureLabelsVisible: !s.measureLabelsVisible })),

  // Both off at every launch — see the interface for why these are not preferences.
  // Disarming a toggle drops the selection with it, or the handles of a path stay
  // on screen over a page that no longer answers a click on them.
  contentTextEdit: false,
  setContentTextEdit: (v) =>
    set((s) => ({ contentTextEdit: v, contentSelection: v ? s.contentSelection : dropContentSel(s.contentSelection, "text") })),
  contentVectorEdit: false,
  setContentVectorEdit: (v) =>
    set((s) => ({ contentVectorEdit: v, contentSelection: v ? s.contentSelection : dropContentSel(s.contentSelection, "path") })),
  contentSelection: null,
  setContentSelection: (sel) => set({ contentSelection: sel }),

  spaceDown: false,
  setSpaceDown: (v) => set({ spaceDown: v }),

  sketchMode: false,
  setSketchMode: (v) => set({ sketchMode: v }),
  selectSketchTool: (t) =>
    set((s) => {
      if (s.sketchMode && s.tool === t) {
        return {
          tool: "select",
          sketchMode: false,
          pendingLeaderFor: null,
          pendingPreset: null,
          pendingPresetSetId: null,
          viewportDraft: null,
          scaleDraft: null,
          toolSetScaleDraft: null,
          matchSource: null,
          statusMessage: "Select",
        };
      }
      const def = SKETCH_TOOLS.find((x) => x.id === t);
      return {
        tool: t,
        sketchMode: true,
        pendingLeaderFor: null,
        pendingPreset: null,
        pendingPresetSetId: null,
        viewportDraft: null,
        scaleDraft: null,
        toolSetScaleDraft: null,
        matchSource: null,
        ...(def ? { statusMessage: def.statusHint } : {}),
      };
    }),
  sketchScale: { kind: "page" },
  setSketchScale: (scale) => {
    set((s) => ({ sketchScale: sanitizeSketchScale(scale, s.customScalePresets) }));
    void get().persistSettings();
  },
  sketchUnit: "auto",
  setSketchUnit: (u) => {
    set({ sketchUnit: sanitizeSketchUnit(u) });
    void get().persistSettings();
  },
  sketchEntry: { tick: 0 },
  applySketchEntry: (e) => set((s) => ({ sketchEntry: { ...e, tick: s.sketchEntry.tick + 1 } })),

  async loadSettings(opts) {
    try {
      const raw = await readAppFile("settings.json");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.preferences) set({ preferences: { ...DEFAULT_PREFERENCES, ...parsed.preferences } });
        // a profile holds a full set of tool defaults, written under the same version
        if (Array.isArray(parsed.profiles)) {
          const version = parsed.settingsVersion ?? 1;
          set({ profiles: (parsed.profiles as Profile[]).map((p) => ({ ...p, toolDefaults: migrateToolDefaults(p.toolDefaults ?? {}, version) })) });
        }
        if (parsed.activeProfile) set({ activeProfile: parsed.activeProfile });
        if (parsed.toolDefaults) set({ toolDefaults: migrateToolDefaults(parsed.toolDefaults, parsed.settingsVersion ?? 1) });
        if (!opts?.sharedOnly) {
          // Merge rather than replace: settings written before a panel had a
          // non-left default still carry `{}`, which is truthy and would otherwise
          // wipe that default out. An explicit saved side still wins per panel.
          if (parsed.panelDock) set((s) => ({ panelDock: { ...s.panelDock, ...parsed.panelDock } }));
          // Unconditional, unlike the rest: settings written before the tabs could
          // be arranged carry no order at all, and normalising `undefined` is what
          // supplies the default — including any panel added since.
          set({ panelOrder: normalizePanelOrder(parsed.panelOrder) });
          if (parsed.leftPanel !== undefined) set({ leftPanel: asSidebarPanel(parsed.leftPanel) });
          if (parsed.rightPanel !== undefined) set({ rightPanel: asSidebarPanel(parsed.rightPanel) });
          if (asSidebarPanel(parsed.sidebarPanel)) set({ sidebarPanel: asSidebarPanel(parsed.sidebarPanel)! });
          if (parsed.leftWidth) set({ leftWidth: parsed.leftWidth });
          if (parsed.rightWidth) set({ rightWidth: parsed.rightWidth });
          if (typeof parsed.markupsOpen === "boolean") set({ markupsOpen: parsed.markupsOpen });
          if (parsed.markupsHeight) set({ markupsHeight: parsed.markupsHeight });
          if (parsed.collapsedSections) set({ collapsedSections: parsed.collapsedSections });
        }
        if (parsed.thumbSize) set({ thumbSize: clampThumbSize(parsed.thumbSize) });
        if (parsed.thumbView) set({ thumbView: sanitizeThumbView(parsed.thumbView) });
        if (parsed.toolChestView === "icons" || parsed.toolChestView === "list") set({ toolChestView: parsed.toolChestView });
        if (parsed.toolChestRecentView === "icons" || parsed.toolChestRecentView === "list" || parsed.toolChestRecentView === null) {
          set({ toolChestRecentView: parsed.toolChestRecentView });
        }
        if (parsed.fileAccess) set({ fileAccess: { ...DEFAULT_FILE_ACCESS, ...parsed.fileAccess } });
        const loadedCustomPresets: ScalePreset[] = Array.isArray(parsed.customScalePresets)
          ? parsed.customScalePresets
          : get().customScalePresets;
        if (Array.isArray(parsed.customScalePresets)) set({ customScalePresets: loadedCustomPresets });
        if (parsed.sketchScale) set({ sketchScale: sanitizeSketchScale(parsed.sketchScale, loadedCustomPresets) });
        // v1 settings hard-coded sketchUnit to "ft" whatever the measurement unit
        // was, which silently drew mm entries at 304.8x. Drop the stale value so
        // those profiles pick up the "auto" default. (3 — what SETTINGS_VERSION
        // was when this was written — not SETTINGS_VERSION itself, or every later
        // bump would throw away a unit chosen since.)
        if (parsed.sketchUnit && (parsed.settingsVersion ?? 1) >= 3) {
          set({ sketchUnit: sanitizeSketchUnit(parsed.sketchUnit) });
        }
        if (parsed.customHatches) set({ customHatches: parsed.customHatches });
        if (Array.isArray(parsed.customStamps)) set({ customStamps: parsed.customStamps });
        if (typeof parsed.lastStampId === "string" || parsed.lastStampId === null) {
          set({ lastStampId: parsed.lastStampId });
        }
        if (Array.isArray(parsed.customMacros)) set({ customMacros: parsed.customMacros });
        if (parsed.toolbars) set({ toolbars: sanitizeToolbarSettings(parsed.toolbars) });
      }
    } catch (e) {
      console.warn("load settings failed", e);
    }
  },

  async persistSettings() {
    const s = get();
    try {
      await writeAppFile(
        "settings.json",
        JSON.stringify(
          {
            settingsVersion: SETTINGS_VERSION,
            preferences: s.preferences,
            profiles: s.profiles,
            activeProfile: s.activeProfile,
            toolDefaults: s.toolDefaults,
            panelDock: s.panelDock,
            panelOrder: s.panelOrder,
            leftPanel: s.leftPanel,
            rightPanel: s.rightPanel,
            sidebarPanel: s.sidebarPanel,
            leftWidth: s.leftWidth,
            rightWidth: s.rightWidth,
            markupsOpen: s.markupsOpen,
            markupsHeight: s.markupsHeight,
            collapsedSections: s.collapsedSections,
            thumbSize: s.thumbSize,
            thumbView: s.thumbView,
            toolChestView: s.toolChestView,
            toolChestRecentView: s.toolChestRecentView,
            fileAccess: s.fileAccess,
            sketchScale: s.sketchScale,
            sketchUnit: s.sketchUnit,
            customHatches: s.customHatches,
            customStamps: s.customStamps,
            lastStampId: s.lastStampId,
            customMacros: s.customMacros,
            customScalePresets: s.customScalePresets,
            toolbars: s.toolbars,
          },
          null,
          2,
        ),
      );
      announceShared("settings");
    } catch (e) {
      console.warn("persist settings failed", e);
    }
  },
}));
