import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { boxFirstBaselineOffset, boxLines, boxMinHeight, boxVerticalPad, calloutBox, calloutLeaderEnds, cssBaselineInLine, cssFontFamily, isShapedBox, runsWithout, shapeAspect, shapeFrame, shapePolygon, shapeTextDy, boxStyle, paragraphIndents, paragraphLists, paragraphSegs, runsFromParagraphs, textAlignOf, textColorOf, textColumn, validRuns } from "../core/textLayout";
import { docRegistry, useDocStore, type OpenDoc } from "../store/docStore";
import { toolProps, useAppStore } from "../store/appStore";
import { getLinkBoxes, type LinkBox } from "../core/pdfjs";
import { section } from "../core/perfProbe";
import { cancelPageRequests, compositePage, exactLevel, fitLevel, hasFinerCachedTiles, invalidatePage, levelForScale, onTilesChanged, requestTiles } from "../core/tileCache";
import { cancelDisposeGlCanvas, resolveRenderBackend, scheduleDisposeGlCanvas, trimGlCanvas } from "../core/glCompositor";
import { nativeFor, nativePageLinks, nativePageTextBoxes } from "../core/nativeRender";
import { getTextBoxes, type TextItemBox } from "../core/pdfjs";
import { searchHitRects } from "../core/textSearch";
import { copyTextToClipboard, mountNativeTextLayer, mountTextLayer, selectedPageText, type TextLayerHandle } from "../core/textLayer";
import { CalloutLeader, cloudPath, MarkupSvg, type MarkupRenderCtx } from "./MarkupSvg";
import { createMarkup, createPresetMarkups, DRAG_BOX_TYPES, DRAG_LINE_TYPES, MULTI_CLICK_TYPES, toolDefaultsFromMarkup } from "../core/markupFactory";
import { dynamicFillMulti, dynamicFillNative } from "../core/dynamicFill";
import { drawMarkupsCanvas, partitionMarkupsForCanvas } from "../core/markupCanvas";
import { cachedMarkupBBox, MarkupSpatialIndex } from "../core/markupIndex";
import { canMirror, centroid, constrainOrtho, drawnBBox, hitTest, hitTestInterior, markupBBox, rotationCenter, scaleMarkup, toLocalPoint, toWorldPoints, translateCalloutBox, translateMarkup, pointsBBox, projectOnSegment, type BBox } from "../core/geometry";
import {
  ALT_KEY,
  canGroupSelection,
  canUngroupSelection,
  groupBBox,
  groupGeomBBox,
  groupIdsFor,
  groupMembers,
  lassoSelectIds,
  marqueeSelectIds,
  remapGroupIds,
  resizeGroupTarget,
  rotateGroupMarkup,
  scaleGroupMarkup,
  selectedGroupSubMember,
  selectedWholeGroup,
  selectionChromeItems,
} from "../core/groups";
import {
  buildMarkupSnapPoints,
  MARKUP_SNAP_PRIORITY as MARKUP_PRIORITY,
  markupSnapPoints,
  PointIndex,
  SegmentIndex,
  SnapCandidateIndex,
  SNAP_RADIUS_PX,
  INTERSECTION_PRIORITY,
  buildMarkupSegments,
  nearestIntersection,
  type Seg,
  type SnapHit,
} from "../core/snap";
import { contentSnapIndex, type ContentSnap } from "../core/snapContent";
import {
  calibrationAt,
  calibrationForMarkup,
  calibrationForPage,
  computeMeasurement,
  formatArea,
  formatLength,
  hasMeasurementLabel,
  hitTestMeasurementLabel,
  measurementLabel,
  measurementLabelPlacement,
  parseTypedLength,
  resizeLengthMarkup,
  resolveSketchUnit,
  segmentToRealInches,
  sketchPointsPerUnitXY,
  viewportsOn,
} from "../core/measure";
import { formatSketchDraftStatus, isSketchTool, sketchActiveScaleInfo } from "../core/sketch";
import { applyCalibratedLineToDraft, createScaleDraft, SCALE_DEPENDENT_TOOLS } from "../core/scales";
import { applyCalibratedLineToToolSetDraft } from "../core/toolSetScale";
import { openSetScaleDialog, startPageCalibration } from "./SetScaleDialog";
import { placedShapes, presetPreviewMarkup, presetShapes, scaleShapes, toolScaleFactor, toolScaleFrom } from "../core/toolShape";
import { ParaEditor } from "./ParaEditor";
import { fillAlpha, type Markup, type MarkupType, type ParaList, type Point, type TextRun, type ToolDefaults, type ToolPreset } from "../types";
import { uid } from "../core/id";
import { open as shellOpen } from "@tauri-apps/plugin-shell";
import { isTauri } from "../core/commands";
import { useContextMenu, type CtxItem } from "./ContextMenu";
import { setCursorPos } from "../core/cursor";
import { appearanceOf, hasFill } from "../core/appearance";
import { DELETE_SHORTCUT, TOOL_LABELS } from "../core/toolbars";
import { setCycling } from "../core/markupCycle";
import { previewScaleFor } from "../core/snapshotPreview";
import { resolveLivePreset, useToolChest } from "../store/toolchestStore";
import { useRenderBus } from "../store/renderBus";
import {
  captureSnapshot,
  captureSnapshotPolygon,
  CONTENT_REGION_TOOLS,
  cutContent,
  eraseContent,
  lastCopyKind,
  placeSnapshot,
  placeSnapshotInPlace,
  snapshotClip,
  type Region,
} from "../core/contentTools";
import { pasteFromOs } from "../core/clipboard";
import { inkPath, inkShouldAppend } from "../core/ink";
import { flattenMarkups, flattenPrompt } from "../core/flatten";
import { askConfirm, askText } from "../core/ask";
import { applyDocumentRedactions, changeSelectionCase, createDynamicLegendOnPage, fitSelectionToText, flipSelection, openPath } from "../core/actions";
import { arrangeCapabilities, promoteSelectionPrimary } from "../core/arrange";
import { caseText, hasCaseText, nextCase, TEXT_CASES } from "../core/textCase";
import { markupText } from "../core/pasteText";
import { useContentEdit } from "./ContentEditLayer";
import { FormLayer } from "./FormLayer";
import { draftFor, type ViewportDraft } from "../core/viewports";
import { expandStampTokens, resolveLastStamp, resolveStampForPlacement, stampNaturalSize } from "../core/stamps";
import { modifyPlacedStamp } from "../core/stampEditor";
import { allSpacesOf } from "../core/spaces";
import { flagBoxSize, nextFlagTitle } from "../core/flags";
import { adaptColorForDarkWorkspace, drawPhotoOverlay, normalizeDarkBg, type PhotoQuad } from "../core/workspaceDark";
import { getCachedPagePhotoQuads, loadPagePhotoQuads } from "../core/workspaceDarkPhotos";
import type { Calibration, LengthUnit, PdfFormField } from "../types";

interface Gesture {
  kind: "move" | "resize" | "rotate" | "vertex" | "curve" | "label" | "rubber" | "draw" | "lasso" | "pan" | "multipoint" | "ink";
  start: Point; // points
  cur: Point;
  before?: Markup[];
  orig?: Markup[];
  handle?: string;
  vertexIndex?: number;
  vertexId?: string;
  /** Edge index key when dragging a quadratic Bezier curve control handle. */
  curveEdge?: string;
  /** Pointer offset from label baseline anchor so Shift+drag glides without jumping. */
  labelGrabOffset?: Point;
  /** Set when dragging a region for AutoMark / Slip-Sheet / VisualSearch. */
  regionPick?: boolean;
  /** Set when drawing a temporary Dynamic Fill boundary wall. */
  dynamicWall?: boolean;
  /** Set when dragging a point of `leaders[leaderIndex]` rather than `points`. */
  leaderIndex?: number;
  draftPoints?: Point[];
  panStart?: { left: number; top: number; x: number; y: number };
  /**
   * Select tool, smart arrow: a press on empty page is a pan if it travels and
   * a click if it does not, and a click clears the selection. Recorded so the
   * release can tell which it was — clearing on *press* would throw the
   * selection away every time the user panned to look at it.
   */
  clickClears?: boolean;
  /**
   * Select tool, smart arrow: a right-button marquee. If it never travels it
   * was a right-click, and the context menu is shown on release instead.
   */
  rightButton?: boolean;
  /** Shift+press on markup(s) already selected: deselect them if the press turns out a click. */
  shiftToggle?: string[];
  /** Plain press on an already-selected secondary markup/group: promote it to primary anchor on click (not drag). */
  makePrimary?: string[];
  /** Initial padded and unpadded boxes when resizing or rotating a whole group. */
  groupBox?: BBox;
  groupGeom?: BBox;
  /** Live angle delta (degrees) while rotating a whole group. */
  groupAngle?: number;
  /** Where the press landed, in client px — "did it travel" is a screen question. */
  client?: { x: number; y: number };
  /**
   * Freehand only: how many points were drawn before Shift went down. The ortho
   * lock is anchored on the *last of those*, not on the start of the stroke, so
   * a straight run can be pulled out of the middle of a freehand line — press
   * Shift and the segment straightens from where you are, let go and drawing
   * carries on from where the straight run ended.
   */
  shiftBase?: number;
  moved?: boolean;
  /**
   * True once the pointer has travelled past `CLICK_SLOP_PX` during this press.
   * Snapshot uses this so dragging out a box and pulling back to the press point
   * to abort never accidentally starts a polygon instead.
   */
  dragged?: boolean;
  /** Ctrl+drag made copies, so the gesture must be committed even without movement. */
  copied?: boolean;
  /** Dragging a single callout by its text box moves only the box, keeping arrow tips pinned. */
  calloutBoxOnly?: boolean;
  /**
   * The draft is finished but still drawn: the calibration line stays on the
   * page while the dialog asks what it measures, because the number being typed
   * is about that line and it should be possible to look at it while typing.
   */
  frozen?: boolean;
}

/**
 * Crossing detection, as CAD tools have always done it: the direction of the
 * marquee drag chooses how strict the selection is. Left-to-right is a
 * "window" — only markups wholly inside are taken. Right-to-left is a
 * "crossing" — anything the box touches comes along. A drag with no horizontal
 * travel yet is treated as a window, matching the direction it will resolve to
 * once the pointer moves right.
 */
/**
 * How much beyond the visible edge the raster canvas extends, in CSS px. A
 * small scroll then re-uses the canvas it already has instead of reallocating,
 * and the tiles just inside the margin are already drawn when they scroll in.
 */
const TILE_MARGIN = 256;

/**
 * How long the zoom must hold still before the raster is recomposited at it.
 *
 * Until then the canvas from the last composite is stretched by CSS to where
 * its pixels belong at the new zoom — the compositor scales a layer it already
 * has, for free. Recompositing instead means refilling the canvas from the tile
 * cache with high-quality resampling, which on a 4K display is eight megapixels
 * of CPU work per frame under WebKitGTK and was most of what made zooming
 * stutter there.
 */
const ZOOM_SETTLE_MS = 30;
/**
 * Zooming *out* uncovers page the stretched canvas never held. Past this long
 * since the last composite, a frame that would show such a gap composites
 * anyway — keeping zoom-out free of blank margins without thrashing every frame.
 */
const ZOOM_RECOMPOSITE_MS = 30;

/**
 * How long the view must be still before tiles are asked for at the level being
 * looked at when panning.
 *
 * Compositing is per-frame and free; *rendering* is not. A fast zoom crosses a
 * dozen levels in a few frames, and rendering each one as it goes buries the
 * level actually landed on under a queue of work for levels already left behind
 * — main-thread jank, and pdf.js renders on the main thread. The pyramid exists
 * precisely so those in-between frames have something to show without being
 * rendered. First sight of a page is exempt: with nothing cached at all there is
 * nothing to fall back to, so that one renders at once.
 */
const RENDER_SETTLE_MS = 16;

/**
 * How long a panned view must hold still before sharpening to its exact zoom
 * (see `exactLevel`). Zoom settle (`force`) already waited `ZOOM_SETTLE_MS` and
 * requests the exact level immediately without waiting for this timer again.
 */
const EXACT_SETTLE_MS = 30;

/** How far a press may wander and still be a click, in screen px. */
const CLICK_SLOP_PX = 4;

const IS_CHROMIUM = typeof navigator !== "undefined" && /\bChrome\//.test(navigator.userAgent);

/**
 * Whole-CSS-pixel grid step for `<canvas>` dimensions at `dpr`, or `0` to
 * quantise directly to `1 / dpr`.
 *
 * WebKit (WKWebView on macOS, WebKitGTK on Linux) snaps `<canvas>`'s layout
 * box to whole CSS pixels. At `dpr = 2` (Retina MacBook, 5K Studio Display,
 * macOS-scaled 4K), a `.5` CSS width or height produces an odd-device-pixel
 * backing store (`401px`) that WebKit then stretches into an even-device-pixel
 * rect (`400px` or `402px`), resampling the entire page — hitting 75% of zooms.
 * At integer `dpr`, stepping by `1` CSS px keeps both CSS and device sizes
 * exact integers with zero resampling on every engine. At fractional `dpr`,
 * Chromium handles `1 / dpr` directly (verified at 125% and 150%); on WebKit
 * we use the smallest whole-CSS step that also lands on whole device pixels
 * (`2` for 1.5, `4` for 1.25/1.75).
 */
function canvasCssStep(dpr: number): number {
  if (Number.isInteger(dpr)) return 1;
  if (IS_CHROMIUM) return 0;
  for (const s of [2, 4, 5, 8]) {
    if (Math.abs(s * dpr - Math.round(s * dpr)) < 1e-4) return s;
  }
  return 0;
}

/**
 * Run the content tool for a dragged region. Erase and Cut act at once, with no
 * "are you sure?": the region was just framed on purpose, and Ctrl+Z restores
 * the page's bytes along with everything else (`replaceBytes`).
 */
async function runContentTool(tool: string, docId: string, page: number, region: Region): Promise<void> {
  if (tool === "snapshot") await captureSnapshot(docId, page, region);
  else if (tool === "cut-content") await cutContent(docId, page, region);
  else await eraseContent(docId, page, region);
}

export type RubberMode = "window" | "crossing";

export function rubberMode(start: Point, cur: Point): RubberMode {
  return cur.x < start.x ? "crossing" : "window";
}

/** Colour and stroke that tell the two marquee modes apart at a glance. */
const RUBBER_STYLE: Record<RubberMode, { stroke: string; fill: string; dash: boolean }> = {
  window: { stroke: "#2563eb", fill: "rgba(37,99,235,0.08)", dash: false },
  crossing: { stroke: "#16a34a", fill: "rgba(22,163,74,0.10)", dash: true },
};

interface TextEdit {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  value: string;
  /** each paragraph's list, while a text box or callout is typed into in place */
  lists?: ParaList[];
  /** its styled stretches, likewise (`Markup.runs`) */
  runs?: TextRun[];
}

/** In sketch mode these drag tools become click-click tools with typed dimensions. */
const SKETCH_CLICK_TYPES = ["line", "rectangle", "ellipse"];

/** Sketch tools sized by a typed width × height. */
const SKETCH_BOX_TOOLS = ["rectangle", "ellipse"];
/** Sketch tools sized by a typed length (and optional bearing) per segment. */
const SKETCH_LINE_TOOLS = ["line", "polyline", "polygon"];
/** Tools that accept typed real-world dimensions once the first point is down. */
const SKETCH_DIM_TOOLS = [...SKETCH_BOX_TOOLS, ...SKETCH_LINE_TOOLS];

/** Markup types whose vertices can be edited (add/move/remove nodes). */
// `measure-length` stays here although it is now drawn as a single segment:
// documents saved before the split hold multi-point ones under that type, and
// they must still be editable.
const VERTEX_EDIT_TYPES = ["polyline", "polygon", "cloud", "cloudplus", "measure-area", "measure-perimeter", "measure-volume", "measure-length", "measure-polylength", "measure-angle", "dynamic-fill", "callout", "space"];
/** Of those, the ones that are closed shapes (last point connects back to first). */
const CLOSED_VERTEX_TYPES = ["polygon", "cloud", "cloudplus", "measure-area", "measure-perimeter", "measure-volume", "dynamic-fill", "space"];
const CURVABLE_TYPES = new Set<string>(["polyline", "polygon", "measure-area", "measure-perimeter", "measure-volume", "measure-polylength", "dynamic-fill"]);
const FORM_AUTHOR_TOOLS: Record<string, PdfFormField["kind"]> = {
  "form-text": "text",
  "form-checkbox": "checkbox",
  "form-dropdown": "dropdown",
  "form-signature": "signature",
};
/** Shapes that show node handles as soon as they are selected, with no bbox handles. */
/** Tools whose stroke is the drag itself (see `core/ink.ts`). */
const INK_TOOLS: readonly string[] = ["pen", "highlighter"];

const DIRECT_VERTEX_TYPES = new Set<string>(["measure-angle", "callout"]);
/** Shapes with a fixed number of nodes — draggable, but none can be added or removed. */
const FIXED_VERTEX_TYPES = new Set<string>(["measure-angle"]);

/** Tools that place geometry, and therefore preview snap targets on hover. */
const DRAWS_WITH_SNAP = new Set<string>([
  ...MULTI_CLICK_TYPES,
  ...DRAG_BOX_TYPES,
  ...DRAG_LINE_TYPES,
  "arc",
  "callout",
  "calibrate",
  // click-click, so not in DRAG_LINE_TYPES — but snapping to a drawing's own
  // corners is most of the point of measuring off it
  "measure-length",
  "flag",
]);

const NO_EXCLUDE: Set<string> = new Set();

/** Markups that hold a picture, and so have proportions worth keeping. */
const PICTURE_TYPES = new Set<string>(["snapshot", "image"]);

/**
 * Markup tools that stay continuously armed regardless of the Reuse Tools
 * toggle: freehand drawing/highlighting (users stroke repeatedly) and grouped
 * Count (each click adds another badge to the same count until Esc).
 */
const ALWAYS_CONTINUOUS_TYPES = new Set<MarkupType>(["pen", "highlighter", "measure-count"]);

/**
 * Refit `to` to the aspect ratio of `from`, anchored on the corner opposite the
 * one being dragged. Scaling by whichever axis the pointer moved furthest keeps
 * the picture under the cursor rather than lagging behind one axis of the drag.
 */
function lockAspect(from: BBox, to: BBox, handle: string): BBox {
  const fw = from.maxX - from.minX;
  const fh = from.maxY - from.minY;
  if (fw <= 0 || fh <= 0) return to;
  const s = Math.max((to.maxX - to.minX) / fw, (to.maxY - to.minY) / fh);
  const w = fw * s;
  const h = fh * s;
  const minX = handle.includes("w") ? to.maxX - w : to.minX;
  const minY = handle.includes("n") ? to.maxY - h : to.minY;
  return { minX, minY, maxX: minX + w, maxY: minY + h };
}

/**
 * Hold `to` at a shape's proportions (`a` = height / width) — a shaped text
 * box, whose circle must stay a circle. An edge handle drives its own axis,
 * so a side dragged in shrinks the box (`lockAspect`'s larger-of-two-scales
 * would refuse to); a corner follows whichever axis went further.
 */
function lockShape(to: BBox, handle: string, a: number): BBox {
  let w = to.maxX - to.minX;
  let h = to.maxY - to.minY;
  const horiz = handle.includes("e") || handle.includes("w");
  const vert = handle.includes("n") || handle.includes("s");
  if (horiz && !vert) h = w * a;
  else if (vert && !horiz) w = h / a;
  else if (w * a >= h) h = w * a;
  else w = h / a;
  const minX = handle.includes("w") ? to.maxX - w : !horiz ? (to.minX + to.maxX) / 2 - w / 2 : to.minX;
  const minY = handle.includes("n") ? to.maxY - h : !vert ? (to.minY + to.maxY) / 2 - h / 2 : to.minY;
  return { minX, minY, maxX: minX + w, maxY: minY + h };
}

/**
 * The box a text-box drag makes: the rectangle from press to pointer, or —
 * for a shaped box — the shape's proportions grown from the press point
 * towards the pointer, so a circle is dragged out as a circle.
 */
function dragTextBox(a: Point, b: Point, shape: string | undefined): { x: number; y: number; w: number; h: number } {
  let w = Math.abs(b.x - a.x);
  let h = Math.abs(b.y - a.y);
  const r = shapeAspect(shape);
  if (r) {
    if (w * r >= h) h = w * r;
    else w = h / r;
  }
  return { x: b.x < a.x ? a.x - w : a.x, y: b.y < a.y ? a.y - h : a.y, w, h };
}

/** Max points probed per move gesture when looking for a snap (keeps big polygons cheap). */
const MOVE_SNAP_PROBE_LIMIT = 64;

/** The points of a dragged selection that are tested against snap targets. */
function moveCandidatePoints(orig: Markup[]): Point[] {
  const out: Point[] = [];
  for (const m of orig) {
    for (const c of markupSnapPoints(m)) {
      if (out.length >= MOVE_SNAP_PROBE_LIMIT) return out;
      out.push({ x: c.x, y: c.y });
    }
  }
  return out;
}

function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/** PDF points represented by 1 typed sketch unit along X and Y, per the active sketch scale. */
function sketchPpu(cals: Parameters<typeof sketchPointsPerUnitXY>[0], page: number, at: Point): { x: number; y: number } {
  const { sketchScale, sketchUnit, preferences, customScalePresets } = useAppStore.getState();
  return sketchPointsPerUnitXY(cals, page, sketchScale, resolveSketchUnit(sketchUnit, preferences), at, customScalePresets);
}

/**
 * May the snap index's count message overwrite what is on the status bar?
 *
 * Only when the bar is empty or already showing a message about snapping — the
 * "indexing page geometry" line this is the answer to, or the previous page's
 * count. Anything else is the result of something the user did, and outranks it.
 */
function snapReportMayReplace(current: string): boolean {
  return !current || current.startsWith("Snap to PDF content");
}

function PageViewImpl({
  doc,
  pageIndex,
  scale,
  onNavigate,
  isActivePage = false,
  deferPaint = false,
}: {
  doc: OpenDoc;
  pageIndex: number;
  scale: number;
  onNavigate: (page: number) => void;
  isActivePage?: boolean;
  deferPaint?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const photoCanvasRef = useRef<HTMLCanvasElement>(null);
  const markupCanvasRef = useRef<HTMLCanvasElement>(null);
  const staticSvgRef = useRef<SVGSVGElement>(null);
  const markupFrontCanvasRef = useRef<HTMLCanvasElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  /** Container and handle for the selectable text overlay (Select Text tool). */
  const textLayerRef = useRef<HTMLDivElement>(null);
  const textLayerHandle = useRef<TextLayerHandle | null>(null);
  const [visible, setVisible] = useState(() => isActivePage || doc.viewMode === "single");
  const [links, setLinks] = useState<LinkBox[]>([]);
  const [textBoxes, setTextBoxes] = useState<TextItemBox[] | null>(null);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const [textEdit, setTextEdit] = useState<TextEdit | null>(null);
  /** Inline editor for double-clicking a length/radius readout (resizes) or dimension readout (overrides text). */
  const [lengthEdit, setLengthEdit] = useState<{
    id: string;
    mode: "resize" | "override-text";
    x: number;
    y: number;
    value: string;
    initialValue: string;
    fallbackUnit: LengthUnit;
    calibrated: boolean;
  } | null>(null);
  const lengthInputRef = useRef<HTMLInputElement>(null);
  const lengthCancelRef = useRef(false);
  /** the edit last committed — see `commitTextEdit` */
  const committedEdit = useRef<TextEdit | null>(null);
  const [vertexEditId, setVertexEditId] = useState<string | null>(null);
  const [contentIndex, setContentIndex] = useState<ContentSnap | null>(null);
  const [snapMark, setSnapMark] = useState<SnapHit | null>(null);
  /** Cursor position while a tool chest shape is armed, for the placement ghost. */
  const [placePos, setPlacePos] = useState<Point | null>(null);
  /** Cursor position while "Add leader…" is armed, for the live leader preview. */
  const [leaderPos, setLeaderPos] = useState<Point | null>(null);
  /** Bumped when an async markup preview (a snapshot raster) finishes loading. */
  const [previewTick, setPreviewTick] = useState(0);

  const tool = useAppStore((s) => s.tool);
  const prefs = useAppStore((s) => s.preferences);
  const workspaceDark = !!prefs.workspaceDarkMode;
  const workspaceDarkBg = normalizeDarkBg(prefs.workspaceDarkBg);
  const [photoQuads, setPhotoQuads] = useState<PhotoQuad[]>(() => {
    const reg = docRegistry.get(doc.id);
    return reg ? (getCachedPagePhotoQuads(reg.pdf, pageIndex, doc.id) ?? []) : [];
  });
  const showPhotoOverlay = workspaceDark && !prefs.workspaceDarkInvertPhotos && photoQuads.length > 0;
  const photoStateRef = useRef({ showPhotoOverlay, photoQuads });
  photoStateRef.current = { showPhotoOverlay, photoQuads };
  const selection = useDocStore((s) => s.selection);
  const searchQuery = useAppStore((s) => s.searchQuery);
  const showMeasurements = useAppStore((s) => s.measureLabelsVisible);
  const renderTick = useRenderBus((s) => s.tick);
  const setStatus = useAppStore((s) => s.setStatus);
  const sketchMode = useAppStore((s) => s.sketchMode);
  const sketchTick = useAppStore((s) => s.sketchEntry.tick);
  const sketchScale = useAppStore((s) => s.sketchScale);
  const sketchUnit = useAppStore((s) => s.sketchUnit);
  const customScalePresets = useAppStore((s) => s.customScalePresets);
  const pendingPreset = useAppStore((s) => s.pendingPreset);
  const pendingPresetSetId = useAppStore((s) => s.pendingPresetSetId);
  const pendingStamp = useAppStore((s) => s.pendingStamp);
  const pendingStampTemplate = useAppStore((s) => s.pendingStampTemplate);
  const lastStampId = useAppStore((s) => s.lastStampId);
  const customStamps = useAppStore((s) => s.customStamps);
  const toolSets = useToolChest((s) => s.sets);
  const pendingLeaderFor = useAppStore((s) => s.pendingLeaderFor);
  const toolDefaults = useAppStore((s) => s.toolDefaults);
  // watched so the frozen calibration line can be cleared when its dialog closes
  const dialog = useAppStore((s) => s.dialog);
  const dialogData = useAppStore((s) => s.dialogData);
  const viewportDraft = useAppStore((s) => s.viewportDraft);
  const highlightViewport = useAppStore((s) => s.highlightViewport);
  const scalePanelOpen = useAppStore((s) => s.leftPanel === "scale" || s.rightPanel === "scale");

  const size = doc.pageSizes[pageIndex] ?? { w: 612, h: 792 };
  const rotation = doc.pageRotations[pageIndex] ?? 0;
  const rotated = rotation === 90 || rotation === 270;
  const ptW = rotated ? size.h : size.w;
  const ptH = rotated ? size.w : size.h;
  const cssW = ptW * scale;
  const cssH = ptH * scale;

  /**
   * Editing the page's own content. A mode rather than a tool: while one of its
   * toggles is armed it takes the pointer before any drawing tool, because a
   * click on the page then means "pick that line", not "start a rectangle".
   */
  const contentEdit = useContentEdit(doc.id, pageIndex, scale);

  /**
   * The Select Text tool; see the text-layer effect below.
   *
   * Suppressed while content editing is armed. The text layer is a DOM overlay
   * that takes the press before the markup SVG, so leaving it up would mean a
   * click meant to pick a text run selected it for copying instead.
   */
  const textSelect = tool === "text-select" && !contentEdit.active;
  // The zoom the text layer is built at, read by an effect that must not rerun
  // for a zoom (rebuilding the layer mid-selection would lose the selection).
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  const pageMarkups = useMemo(
    () => doc.markups.filter((m) => m.page === pageIndex && layerVisible(doc, m.layer)),
    [doc.markups, pageIndex, doc.layers],
  );
  const pageMarkupById = useMemo(() => {
    const map = new Map<string, Markup>();
    for (let i = 0; i < pageMarkups.length; i++) map.set(pageMarkups[i].id, pageMarkups[i]);
    return map;
  }, [pageMarkups]);
  const pageSpatialIndex = useMemo(
    () => (pageMarkups.length >= 64 ? new MarkupSpatialIndex(pageMarkups, 96, true) : null),
    [pageMarkups],
  );

  /**
   * Markups being dragged, moved, resized or turned, as they are *now* — held
   * here rather than in the document store until the pointer is released.
   *
   * Writing every pointer event into the store re-rendered everything that
   * watches the document — every mounted page, every thumbnail, the Markups
   * List and the Properties panel — and the shape visibly trailed the cursor.
   * A drag is drawn from this map instead, at most once per frame, and the
   * store sees one write when it ends (`flushDrag`). `MarkupSvg` is memoised per
   * markup, so only the markups in the map are redrawn.
   */
  const [dragPreview, setDragPreview] = useState<Map<string, Markup> | null>(null);
  const dragRef = useRef<Map<string, Markup> | null>(null);
  const dragRaf = useRef(0);
  /** The markup as currently shown: the drag's copy if it is being dragged. */
  const liveMarkup = (id: string): Markup | undefined =>
    dragRef.current?.get(id) ?? pageMarkupById.get(id) ?? doc.markups.find((m) => m.id === id);
  const stageDrag = (ms: Markup[]) => {
    const map = dragRef.current ?? new Map<string, Markup>();
    for (const m of ms) map.set(m.id, m);
    dragRef.current = map;
    if (!dragRaf.current)
      dragRaf.current = requestAnimationFrame(() => {
        dragRaf.current = 0;
        setDragPreview(dragRef.current ? new Map(dragRef.current) : null);
      });
  };
  /** Write the drag into the document (no undo step — the caller commits the gesture) and stop previewing it. */
  const flushDrag = () => {
    cancelAnimationFrame(dragRaf.current);
    dragRaf.current = 0;
    const map = dragRef.current;
    dragRef.current = null;
    setDragPreview(null);
    if (!map?.size) return;
    const now = Date.now();
    useDocStore.getState().updateMarkups(doc.id, [...map.keys()], (m) => ({ ...map.get(m.id)!, modifiedAt: now }), false);
  };
  const shownMarkups = useMemo(
    () => (dragPreview ? pageMarkups.map((m) => dragPreview.get(m.id) ?? m) : pageMarkups),
    [pageMarkups, dragPreview],
  );
  const pendingLeaderTarget = useMemo(
    () => (pendingLeaderFor ? shownMarkups.find((m) => m.id === pendingLeaderFor && m.type === "callout") ?? null : null),
    [pendingLeaderFor, shownMarkups],
  );
  useEffect(() => {
    if (!pendingLeaderFor) {
      setLeaderPos(null);
      setSnapMark(null);
    }
  }, [pendingLeaderFor]);

  // Rasterised previews (snapshots) follow the zoom, quantised so the context —
  // and with it every markup on the page — is only rebuilt at real steps.
  // Only pass live `scale` into `renderCtx` when "Disable Line Weights" (Ctrl+5)
  // is active: otherwise `MarkupSvg` ignores `ctx.scale`, and including it broke
  // `React.memo(MarkupSvg)` on every single zoom frame.
  const previewScale = previewScaleFor(scale);
  const disableLineWeights = !!prefs.disableLineWeights;
  const ctxScale = disableLineWeights ? scale : undefined;
  const renderCtx: MarkupRenderCtx = useMemo(
    () => ({
      calibrations: doc.calibrations,
      prefs,
      showMeasurements,
      pageLabels: doc.pageLabels,
      previewScale,
      scale: ctxScale,
      allMarkups: doc.markups,
      onAsyncReady: () => setPreviewTick((t) => t + 1),
    }),
    // previewTick is a dependency on purpose: MarkupSvg is memoised on this
    // object, so a bumped tick that did not change it would leave a finished
    // preview unshown until something else happened to re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doc.calibrations, doc.markups, prefs, showMeasurements, doc.pageLabels, previewScale, ctxScale, previewTick],
  );

  // Dense static geometry & hatch markups offload onto GPU-composited back &
  // front Canvas2D layers (with exact z-order preservation around static SVG)
  // while selected, dragged, and edited markups stay in the topmost SVG layer.
  const { canvasMarkups, canvasFrontMarkups, svgStaticMarkups, svgInteractiveMarkups, svgMarkups } = useMemo(() => {
    const keep = new Set<string>(selection);
    if (dragPreview) for (const id of dragPreview.keys()) keep.add(id);
    if (textEdit) keep.add(textEdit.id);
    return partitionMarkupsForCanvas(shownMarkups, keep);
  }, [shownMarkups, selection, dragPreview, textEdit]);
  const useFrontCanvas = canvasFrontMarkups.length > 0;
  const canvasSpatialIndex = useMemo(
    () => (canvasMarkups.length >= 64 ? new MarkupSpatialIndex(canvasMarkups, 96, true) : null),
    [canvasMarkups],
  );
  const canvasFrontSpatialIndex = useMemo(
    () => (canvasFrontMarkups.length >= 64 ? new MarkupSpatialIndex(canvasFrontMarkups, 96, true) : null),
    [canvasFrontMarkups],
  );
  const svgStaticSource = useFrontCanvas ? svgStaticMarkups : svgMarkups;
  const svgSpatialIndex = useMemo(
    () => (svgStaticSource.length >= 64 ? new MarkupSpatialIndex(svgStaticSource, 96, true) : null),
    [svgStaticSource],
  );
  const [svgSlicePt, setSvgSlicePt] = useState<BBox | null>(null);
  const svgSlicePtRef = useRef<BBox | null>(null);
  const svgCullActiveRef = useRef(false);
  svgCullActiveRef.current = svgSpatialIndex !== null;
  useEffect(() => {
    if (svgSpatialIndex && svgSlicePtRef.current) {
      setSvgSlicePt(svgSlicePtRef.current);
    }
  }, [svgSpatialIndex]);

  const visibleStaticSvgMarkups = useMemo(() => {
    if (!svgSpatialIndex || !svgSlicePt) return svgStaticSource;
    const inView = svgSpatialIndex.queryRect(svgSlicePt);
    if (useFrontCanvas || (selection.length === 0 && !dragPreview?.size && !textEdit)) return inView;
    const seen = new Set<string>();
    for (let i = 0; i < inView.length; i++) seen.add(inView[i].id);
    const extras: Markup[] = [];
    const addById = (id: string) => {
      if (seen.has(id)) return;
      const m = svgStaticSource.find((x) => x.id === id);
      if (m) {
        seen.add(id);
        extras.push(m);
      }
    };
    for (let i = 0; i < selection.length; i++) addById(selection[i]);
    if (dragPreview) for (const id of dragPreview.keys()) addById(id);
    if (textEdit) addById(textEdit.id);
    return extras.length ? [...inView, ...extras] : inView;
  }, [svgStaticSource, svgSpatialIndex, svgSlicePt, useFrontCanvas, selection, dragPreview, textEdit]);

  const markupCanvasStateRef = useRef({
    canvasMarkups,
    canvasSpatialIndex,
    canvasFrontMarkups,
    canvasFrontSpatialIndex,
    renderCtx,
  });
  markupCanvasStateRef.current = {
    canvasMarkups,
    canvasSpatialIndex,
    canvasFrontMarkups,
    canvasFrontSpatialIndex,
    renderCtx,
  };

  // Lazy visibility: the active page (and single-page view) starts `visible`
  // immediately so it never waits 1–2 frames for an async IntersectionObserver
  // callback before compositing cached tiles or requesting Frame 0 renders.
  useEffect(() => {
    if (isActivePage && !visible) setVisible(true);
  }, [isActivePage, visible]);
  useEffect(() => {
    if (visible) return;
    const el = containerRef.current;
    if (!el) return;
    const root = el.closest(".viewport") as Element | null;
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) setVisible(true);
      },
      { root, rootMargin: "150% 0px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visible]);

  /**
   * Rendering.
   *
   * This component no longer renders anything. It works out which slice of the
   * page is on screen and at what level of detail, asks `tileCache` for those
   * tiles, and composites whatever the cache currently holds. pdf.js runs in
   * the background and only ever adds tiles — it never touches this canvas.
   *
   * The canvas is sized to the *visible slice*, not the page, so a sheet at
   * 6400% costs the same as one at 100% and the browser's canvas-area cap stops
   * being something anyone has to think about.
   */
  const canvasBoxRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  /** What the canvas holds: the slice and zoom of the last composite — see ZOOM_SETTLE_MS. */
  const lastCompositeRef = useRef<{ scale: number; dpr: number; box: { x: number; y: number; w: number; h: number }; at: number; prefetchAt: number } | null>(null);
  const [refining, setRefining] = useState(false);
  const [glFailed, setGlFailed] = useState(false);
  useEffect(() => {
    setGlFailed(false);
  }, [prefs.renderBackend]);
  const useGpu = !glFailed && resolveRenderBackend(prefs.renderBackend) === "gpu";

  // Ref callback guarantees the WebGL2 renderer & context are disposed on real
  // unmount or GPU↔CPU key swap while staying safe under React 18 StrictMode.
  const setCanvasEl = useCallback((el: HTMLCanvasElement | null) => {
    const prev = canvasRef.current;
    if (el) cancelDisposeGlCanvas(el);
    if (prev && prev !== el) scheduleDisposeGlCanvas(prev);
    canvasRef.current = el;
  }, []);

  /**
   * The live zoom, read by the paint below rather than closed over.
   *
   * The zoom used to be a dependency of that effect, and so did `cssW`/`cssH`,
   * which are derived from it. Every frame of a wheel-zoom therefore tore the
   * effect down and built it again for every mounted page — unsubscribing and
   * resubscribing the scroll and tile listeners, and re-running setup — purely to
   * hand `paint` a new number. Profiling put that churn (`updateEffectImpl`,
   * `commitHookEffectListUnmount`) among the hottest things in a zoom.
   */
  const geomRef = useRef({ scale, cssW, cssH, renderScale: prefs.renderScale, sharpen: prefs.sharpen });
  geomRef.current = { scale, cssW, cssH, renderScale: prefs.renderScale, sharpen: prefs.sharpen };
  /** Set by the paint effect, so a zoom can repaint without rebuilding it. */
  const paintRef = useRef<(() => void) | null>(null);

  // Layout effect (not passive `useEffect`): cached / prefetched tiles composite
  // straight onto `<canvas>` BEFORE the browser paints Frame 0 (zero white flash
  // on page turns), and uncached pages dispatch PDFium IPC 1–2 frames sooner.
  useLayoutEffect(() => {
    if (!visible || deferPaint) return;
    const el = containerRef.current;
    const canvas = canvasRef.current;
    const scroller = el?.closest(".viewport") as HTMLElement | null;
    if (!el || !canvas || !scroller) return;
    const reg = docRegistry.get(doc.id);
    if (!reg) return;

    let raf = 0;
    let refillTimer = 0;
    let settleTimer = 0;
    let exactView = { key: "", since: 0 };
    let disposed = false;
    // a fresh mount has nothing worth stretching
    lastCompositeRef.current = null;

    const paint = (force = false) => section(force ? "paint.settle" : "paint", () => paintInner(force));
    const paintInner = (force: boolean) => {
      raf = 0;
      if (disposed) return;
      // Read per paint, never closed over. Dragging the window onto a display
      // with a different backing scale changes this, and a stale value is not a
      // transient wobble: `level` and the canvas backing store are both derived
      // from it, so a 1x value carried onto a 2x panel composites every page at
      // half resolution and stays there. Zooming does not clear it either — the
      // layout effect that follows a zoom calls this same closure.
      const dpr = window.devicePixelRatio || 1;
      const { scale, cssW, cssH, renderScale, sharpen } = geomRef.current;
      const pr = el.getBoundingClientRect();
      const sr = scroller.getBoundingClientRect();

      // Do not apply a sub-pixel CSS `transform: translate(...)` to the page
      // box: both Chromium (WebView2) and WebKit (WKWebView) already snap
      // `<canvas>` onto the device-pixel grid when painting, so a sub-pixel
      // translate pushes the composited layer back *off* the grid and triggers
      // a whole-page bilinear blur (measured on macOS WKWebView: MAD 8.8–31.9
      // on 4K 1x and 8.7–12.0 on Retina 2x with the nudge, 0.000 without it).
      //
      // the slice of this page that is on screen, in page CSS px
      const left = Math.max(pr.left, sr.left);
      const top = Math.max(pr.top, sr.top);
      const right = Math.min(pr.right, sr.right);
      const bottom = Math.min(pr.bottom, sr.bottom);
      if (right <= left || bottom <= top) {
        // off screen: drop the buffer rather than hold a screenful per page
        cancelPageRequests(doc.id, pageIndex);
        if (useGpu) trimGlCanvas(canvas);
        if (canvas.width) {
          canvas.width = 0;
          canvas.height = 0;
          canvasBoxRef.current = null;
        }
        const pCanvas = photoCanvasRef.current;
        if (pCanvas && pCanvas.width) {
          pCanvas.width = 0;
          pCanvas.height = 0;
        }
        const mCanvas = markupCanvasRef.current;
        if (mCanvas && mCanvas.width) {
          mCanvas.width = 0;
          mCanvas.height = 0;
        }
        const mfCanvas = markupFrontCanvasRef.current;
        if (mfCanvas && mfCanvas.width) {
          mfCanvas.width = 0;
          mfCanvas.height = 0;
        }
        return;
      }
      // A margin so a small scroll re-uses the same canvas size, and snapped so
      // the buffer is not reallocated on every pixel of movement.
      const m = TILE_MARGIN;
      const q = (n: number) => Math.round(n / m) * m;
      // what is actually on screen, in page CSS px — tiles are asked for over
      // this, not over the padded canvas, because the padding is off-screen and
      // every extra tile is another whole content-stream execution
      const seen = {
        x: Math.max(0, left - pr.left),
        y: Math.max(0, top - pr.top),
        w: right - left,
        h: bottom - top,
      };

      // The markup layer covers the visible slice plus a viewport of margin
      // each way, not the page. A page-sized SVG is cssW x cssH — 27,000 x
      // 19,000 px for an A3 sheet at 2300% — and WebKit repainted that every
      // frame of a zoom, which is why zooming got slower the deeper it went.
      // The viewBox follows the slice, so everything inside stays in points.
      const svg = svgRef.current;
      if (svg) {
        const q = 512;
        const x0 = Math.max(0, Math.floor((seen.x - sr.width) / q) * q);
        const y0 = Math.max(0, Math.floor((seen.y - sr.height) / q) * q);
        const x1 = Math.min(cssW, Math.ceil((seen.x + seen.w + sr.width) / q) * q);
        const y1 = Math.min(cssH, Math.ceil((seen.y + seen.h + sr.height) / q) * q);
        const vb = `${x0 / scale} ${y0 / scale} ${(x1 - x0) / scale} ${(y1 - y0) / scale}`;
        // Keyed on the pixel box as well as the viewBox: while the whole page
        // fits in the slice the viewBox is the whole page at every zoom, and
        // checking it alone left the layer at the previous zoom's pixel size —
        // every markup drawn at the wrong scale, off by hundreds of pixels.
        const key = `${vb}|${x0}|${y0}|${x1 - x0}|${y1 - y0}`;
        const syncSvgSlice = (elSvg: SVGSVGElement | null) => {
          if (!elSvg || elSvg.dataset.slice === key) return;
          elSvg.dataset.slice = key;
          elSvg.setAttribute("viewBox", vb);
          elSvg.style.left = `${x0}px`;
          elSvg.style.top = `${y0}px`;
          elSvg.style.width = `${x1 - x0}px`;
          elSvg.style.height = `${y1 - y0}px`;
          elSvg.style.right = "auto";
          elSvg.style.bottom = "auto";
        };
        const sliceChanged = svg.dataset.slice !== key;
        syncSvgSlice(svg);
        syncSvgSlice(staticSvgRef.current);
        if (sliceChanged) {
          const nextSlice: BBox = {
            minX: x0 / scale,
            minY: y0 / scale,
            maxX: x1 / scale,
            maxY: y1 / scale,
          };
          svgSlicePtRef.current = nextSlice;
          if (svgCullActiveRef.current) setSvgSlicePt(nextSlice);
        }
      }
      // Quantise every edge of the canvas box so CSS size and device-pixel
      // backing store agree without browser resampling (see `canvasCssStep`).
      const cssStep = canvasCssStep(dpr);
      const snapPos = cssStep > 0 ? (n: number) => Math.round(n / cssStep) * cssStep : (n: number) => Math.round(n * dpr) / dpr;
      const snapSize = cssStep > 0 ? (n: number) => Math.floor(n / cssStep) * cssStep : (n: number) => Math.floor(n * dpr) / dpr;
      const box = {
        x: Math.max(0, snapPos(q(left - pr.left - m))),
        y: Math.max(0, snapPos(q(top - pr.top - m))),
        w: 0,
        h: 0,
      };
      // floor, not round, at the page edge so the canvas stays inside `.page-view`
      box.w = snapSize(Math.min(cssW - box.x, q(right - left + m * 2) + m));
      box.h = snapSize(Math.min(cssH - box.y, q(bottom - top + m * 2) + m));
      if (box.w <= 0 || box.h <= 0) return;

      // The visible slice in page points — what the level is budgeted against,
      // and the same rect `refill` asks for below.
      const seenPt = { x: seen.x / scale, y: seen.y / scale, w: seen.w / scale, h: seen.h / scale };
      // Viewport-tight exact device-pixel slice (avoids 3x-8x 2048px grid overdraw on settled views).
      const bxDev = Math.round(box.x * dpr);
      const byDev = Math.round(box.y * dpr);
      const bwDev = Math.max(1, Math.round(box.w * dpr));
      const bhDev = Math.max(1, Math.round(box.h * dpr));
      const pageDevW = Math.max(1, Math.ceil(ptW * scale * dpr));
      const pageDevH = Math.max(1, Math.ceil(ptH * scale * dpr));
      const sx0 = Math.max(bxDev, Math.floor(seen.x * dpr));
      const sy0 = Math.max(byDev, Math.floor(seen.y * dpr));
      const sx1 = Math.min(bxDev + bwDev, pageDevW, Math.ceil((seen.x + seen.w) * dpr));
      const sy1 = Math.min(byDev + bhDev, pageDevH, Math.ceil((seen.y + seen.h) * dpr));
      const exactSeen = { x: sx0, y: sy0, w: Math.max(1, sx1 - sx0), h: Math.max(1, sy1 - sy0) };
      const exactPad = Math.round(Math.min(64, TILE_MARGIN) * dpr);
      const ex0 = Math.max(bxDev, sx0 - exactPad);
      const ey0 = Math.max(byDev, sy0 - exactPad);
      const ex1 = Math.min(bxDev + bwDev, pageDevW, sx1 + exactPad);
      const ey1 = Math.min(byDev + bhDev, pageDevH, sy1 + exactPad);
      const exactRect = { x: ex0, y: ey0, w: Math.max(1, ex1 - ex0), h: Math.max(1, ey1 - ey0) };
      // Clamped to what the tile cache can hold: a level whose working set does
      // not fit is not drawn sharper, it is drawn *flashing*, because eviction
      // starts dropping the tiles of this very frame. Composite and request have
      // to be given the same number or the view would forever ask for a level it
      // then refuses to draw, and `refining` would never clear.
      const level = fitLevel(doc.id, pageIndex, ptW, ptH, levelForScale(scale * dpr * renderScale), seenPt);
      const exact = renderScale >= 1 ? exactLevel(doc.id, pageIndex, ptW, ptH, scale * dpr, level, seenPt, exactRect) : undefined;

      // Mid-zoom: GPU-stretch what the canvas already holds rather than
      // recompositing on every frame (see ZOOM_SETTLE_MS). Markups are SVG and
      // stay sharp throughout.
      //
      // Two cases intentionally break out to a fast recomposite mid-zoom so
      // long gestures never look blurry or blank:
      // 1. Zooming *out* past the canvas margin (`!covers`) once `ZOOM_RECOMPOSITE_MS`
      //    has elapsed — fills newly uncovered sheet immediately from the cache.
      // 2. Zooming *in* >= 1.35x past the last composite when sharper tiles are
      //    already sitting in the cache — keeps retraced/prefetched detail sharp
      //    live during the gesture instead of stretching an old coarse bitmap.
      const last = lastCompositeRef.current;
      if (!force && last && last.scale !== scale && last.dpr === dpr) {
        const k = scale / last.scale;
        const shown = { x: last.box.x * k, y: last.box.y * k, w: last.box.w * k, h: last.box.h * k };
        const covers =
          shown.x <= seen.x + 0.5 &&
          shown.y <= seen.y + 0.5 &&
          shown.x + shown.w >= seen.x + seen.w - 0.5 &&
          shown.y + shown.h >= seen.y + seen.h - 0.5;
        const now = performance.now();
        const shouldRefreshIn =
          k >= 1.35 &&
          now - last.at >= ZOOM_RECOMPOSITE_MS &&
          hasFinerCachedTiles(doc.id, pageIndex, ptW, ptH, last.scale * dpr, level, seenPt);
        const shouldRefreshOut = !covers && now - last.at >= ZOOM_RECOMPOSITE_MS;
        if (!shouldRefreshIn && !shouldRefreshOut) {
          // Pure compositor transform relative to `last.box` — avoids canvas
          // layout invalidation mid-zoom while keeping `getBoundingClientRect`
          // exact; cleared to "" on recomposite so settled frames stay 0.000 MAD.
          const tf = `translate3d(${shown.x - last.box.x}px, ${shown.y - last.box.y}px, 0) scale(${k})`;
          canvas.style.transformOrigin = "0 0";
          canvas.style.transform = tf;
          const pCanvas = photoCanvasRef.current;
          if (pCanvas && photoStateRef.current.showPhotoOverlay) {
            pCanvas.style.transformOrigin = "0 0";
            pCanvas.style.transform = tf;
          }
          const mCanvas = markupCanvasRef.current;
          if (mCanvas && markupCanvasStateRef.current.canvasMarkups.length > 0) {
            mCanvas.style.transformOrigin = "0 0";
            mCanvas.style.transform = tf;
          }
          const mfCanvas = markupFrontCanvasRef.current;
          if (mfCanvas && markupCanvasStateRef.current.canvasFrontMarkups.length > 0) {
            mfCanvas.style.transformOrigin = "0 0";
            mfCanvas.style.transform = tf;
          }
          // Opportunistic off-thread PDFium prefetch during continuous zooms so
          // tiles stream in live and can be swapped in via `shouldRefreshIn`
          // without blocking the main thread (cancellable on subsequent zooms).
          if ((k >= 1.45 || k <= 0.68) && now - last.prefetchAt >= 110 && nativeFor(doc.id) === true) {
            last.prefetchAt = now;
            requestTiles({
              docId: doc.id,
              page: pageIndex,
              ptW,
              ptH,
              rect: seenPt,
              level,
              exact: undefined,
              getPage: () => reg.getPdf().then((pdf) => pdf.getPage(pageIndex + 1)),
            });
          }
          // its pixels no longer line up with the page at this zoom
          canvasBoxRef.current = null;
          clearTimeout(settleTimer);
          settleTimer = window.setTimeout(() => paint(true), ZOOM_SETTLE_MS);
          return;
        }
      }
      clearTimeout(settleTimer);
      canvasBoxRef.current = box;

      // Clear any mid-zoom GPU stretch so the settled canvas sits on exact
      // pixel-grid CSS coordinates with zero browser resampling.
      canvas.style.transform = "";
      canvas.style.left = `${box.x}px`;
      canvas.style.top = `${box.y}px`;
      canvas.style.width = `${box.w}px`;
      canvas.style.height = `${box.h}px`;

      const midZoomRecomposite = !force && !!last && last.scale !== scale;
      const finest = section(`paint.composite`, () => compositePage(canvas, {
        docId: doc.id,
        page: pageIndex,
        ptW,
        ptH,
        scale,
        dpr,
        clip: box,
        seen: seenPt,
        level,
        exact,
        // mid-zoom (zooming out past what the stretched canvas held, or live
        // sharpen swap-in): low-quality smoothing keeps the recomposite ~1ms
        fast: midZoomRecomposite,
        gpu: useGpu,
        sharpen,
        onGpuLost: () => setGlFailed(true),
      }));
      canvas.dataset.backend = useGpu ? "webgl2" : "canvas2d";
      const nowComposite = performance.now();
      // Only record a stretchable bitmap when something actually painted; a blank
      // white canvas must never trigger a mid-zoom CSS stretch + settle delay.
      lastCompositeRef.current = Number.isFinite(finest)
        ? { scale, dpr, box: { ...box }, at: nowComposite, prefetchAt: last?.prefetchAt ?? 0 }
        : null;
      const pCanvas = photoCanvasRef.current;
      if (pCanvas && photoStateRef.current.showPhotoOverlay) {
        pCanvas.style.transform = "";
        drawPhotoOverlay(pCanvas, canvas, box, scale, photoStateRef.current.photoQuads);
      }
      const mCanvas = markupCanvasRef.current;
      if (mCanvas && markupCanvasStateRef.current.canvasMarkups.length > 0) {
        mCanvas.style.transform = "";
        mCanvas.style.left = `${box.x}px`;
        mCanvas.style.top = `${box.y}px`;
        mCanvas.style.width = `${box.w}px`;
        mCanvas.style.height = `${box.h}px`;
        drawMarkupsCanvas(
          mCanvas,
          markupCanvasStateRef.current.canvasMarkups,
          markupCanvasStateRef.current.renderCtx,
          box,
          scale,
          dpr,
          markupCanvasStateRef.current.canvasSpatialIndex,
        );
      }
      const mfCanvas = markupFrontCanvasRef.current;
      if (mfCanvas && markupCanvasStateRef.current.canvasFrontMarkups.length > 0) {
        mfCanvas.style.transform = "";
        mfCanvas.style.left = `${box.x}px`;
        mfCanvas.style.top = `${box.y}px`;
        mfCanvas.style.width = `${box.w}px`;
        mfCanvas.style.height = `${box.h}px`;
        drawMarkupsCanvas(
          mfCanvas,
          markupCanvasStateRef.current.canvasFrontMarkups,
          markupCanvasStateRef.current.renderCtx,
          box,
          scale,
          dpr,
          markupCanvasStateRef.current.canvasFrontSpatialIndex,
        );
      }
      // what page region these pixels are — for the self-test's alignment check
      canvas.dataset.origin = `${box.x / scale},${box.y / scale},${box.w / scale},${box.h / scale}`;
      setRefining(finest < level);
      // The level being asked for vs the finest that actually contributed. Each
      // level is sqrt(2), so a gap of 1 is a barely-soft frame and a gap of 6 is
      // what the old single-backdrop design showed on every deep zoom.
      canvas.dataset.level = String(level);
      canvas.dataset.finest = Number.isFinite(finest) ? String(finest) : "";

      // When this exact view began. Kept across the repaints tiles landing cause,
      // or each one would put off the sharpening that comes after them.
      const viewKey = `${exact}|${Math.round(seen.x)}|${Math.round(seen.y)}|${Math.round(seen.w)}|${Math.round(seen.h)}`;
      if (viewKey !== exactView.key) exactView = { key: viewKey, since: nowComposite };
      const since = exactView.since;

      // If this was a mid-zoom recomposite (still actively zooming), arm the
      // settle timer so stopping immediately after it still gets a crisp pass.
      if (midZoomRecomposite) {
        settleTimer = window.setTimeout(() => paint(true), ZOOM_SETTLE_MS);
      }

      const refill = (immediateExact = false) => {
        refillTimer = 0;
        const wait = immediateExact ? 0 : since + EXACT_SETTLE_MS - performance.now();
        requestTiles({
          docId: doc.id,
          page: pageIndex,
          ptW,
          ptH,
          rect: seenPt,
          level,
          exact: wait <= 0 ? exact : undefined,
          exactRect: wait <= 0 ? exactRect : undefined,
          exactSeen: wait <= 0 ? exactSeen : undefined,
          getPage: () => reg.getPdf().then((pdf) => pdf.getPage(pageIndex + 1)),
        });
        if (exact !== undefined && wait > 0) refillTimer = window.setTimeout(() => refill(false), wait);
      };
      // Nothing cached for this page yet, or the zoom just settled (`force`,
      // which already waited `ZOOM_SETTLE_MS`): request the exact 1:1 tiles
      // right away instead of burning a full pass on the oversized quantised
      // level and waiting another 200ms before sharpening.
      clearTimeout(refillTimer);
      if (!Number.isFinite(finest) || force) refill(true);
      else refillTimer = window.setTimeout(() => refill(false), RENDER_SETTLE_MS);
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(() => paint());
    };

    // A window dragged between displays of different backing scale keeps its CSS
    // size, so `resize` does not fire and nothing else would notice the ratio
    // changed — the page would simply stay soft until something unrelated
    // rebuilt this effect. A media query can only name one ratio, so it is
    // re-armed on each change rather than registered once.
    let dprQuery: MediaQueryList | null = null;
    const onDprChange = () => {
      armDpr();
      schedule();
    };
    function armDpr(): void {
      dprQuery?.removeEventListener("change", onDprChange);
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprQuery.addEventListener("change", onDprChange);
    }
    armDpr();

    paintRef.current = paint;
    paint();
    scroller.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const off = onTilesChanged(schedule);
    return () => {
      disposed = true;
      paintRef.current = null;
      cancelPageRequests(doc.id, pageIndex);
      off();
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      dprQuery?.removeEventListener("change", onDprChange);
      cancelAnimationFrame(raf);
      clearTimeout(refillTimer);
      clearTimeout(settleTimer);
    };
  }, [visible, deferPaint, doc.id, pageIndex, ptW, ptH, renderTick, useGpu]);

  /**
   * Repaint for a zoom or GPU sharpen toggle.
   *
   * A layout effect rather than a plain one, and a direct call rather than the
   * rAF: the canvas is positioned inside the page box in CSS pixels, so it has
   * to be moved in the same frame the box is resized or it lags a frame behind
   * the layout and the picture visibly swims during a wheel-zoom.
   */
  useLayoutEffect(() => {
    paintRef.current?.();
  }, [scale, cssW, cssH, prefs.renderScale, prefs.sharpen]);

  // Lazily extract embedded raster photo quads for this page when Workspace
  // Dark Mode is active and "Invert photographs & images" is off, so photos
  // stay in natural color over the inverted vector sheet.
  useEffect(() => {
    const reg = docRegistry.get(doc.id);
    if (!reg) {
      setPhotoQuads([]);
      return;
    }
    const cached = getCachedPagePhotoQuads(reg.pdf, pageIndex, doc.id);
    if (cached) {
      setPhotoQuads(cached);
      return;
    }
    setPhotoQuads([]);
    if (!visible || !workspaceDark || prefs.workspaceDarkInvertPhotos) return;
    let cancelled = false;
    void loadPagePhotoQuads(() => reg.getPdf(), pageIndex, doc.id).then((q) => {
      if (!cancelled) setPhotoQuads(q);
    });
    return () => {
      cancelled = true;
    };
  }, [visible, workspaceDark, prefs.workspaceDarkInvertPhotos, doc.id, pageIndex, renderTick]);

  // Sync the photo overlay immediately when Dark Mode or Invert Photos toggles.
  useLayoutEffect(() => {
    const pCanvas = photoCanvasRef.current;
    const src = canvasRef.current;
    const box = canvasBoxRef.current;
    if (showPhotoOverlay && pCanvas && src && box) {
      drawPhotoOverlay(pCanvas, src, box, geomRef.current.scale, photoQuads);
    }
  }, [showPhotoOverlay, photoQuads]);

  // Sync the static Canvas2D markup layers immediately when markups, selection,
  // dark mode, or measurement labels change.
  useLayoutEffect(() => {
    const box = canvasBoxRef.current;
    if (!box) return;
    const dpr = window.devicePixelRatio || 1;
    const mCanvas = markupCanvasRef.current;
    if (canvasMarkups.length > 0 && mCanvas) {
      mCanvas.style.transform = "";
      mCanvas.style.left = `${box.x}px`;
      mCanvas.style.top = `${box.y}px`;
      mCanvas.style.width = `${box.w}px`;
      mCanvas.style.height = `${box.h}px`;
      drawMarkupsCanvas(mCanvas, canvasMarkups, renderCtx, box, geomRef.current.scale, dpr, canvasSpatialIndex);
    }
    const mfCanvas = markupFrontCanvasRef.current;
    if (canvasFrontMarkups.length > 0 && mfCanvas) {
      mfCanvas.style.transform = "";
      mfCanvas.style.left = `${box.x}px`;
      mfCanvas.style.top = `${box.y}px`;
      mfCanvas.style.width = `${box.w}px`;
      mfCanvas.style.height = `${box.h}px`;
      drawMarkupsCanvas(mfCanvas, canvasFrontMarkups, renderCtx, box, geomRef.current.scale, dpr, canvasFrontSpatialIndex);
    }
    // Keep staticSvgRef slice attributes aligned immediately when useFrontCanvas toggles on.
    const sSvg = staticSvgRef.current;
    const mainSvg = svgRef.current;
    if (sSvg && mainSvg && mainSvg.dataset.slice && sSvg.dataset.slice !== mainSvg.dataset.slice) {
      sSvg.dataset.slice = mainSvg.dataset.slice;
      const vb = mainSvg.getAttribute("viewBox");
      if (vb) sSvg.setAttribute("viewBox", vb);
      sSvg.style.left = mainSvg.style.left;
      sSvg.style.top = mainSvg.style.top;
      sSvg.style.width = mainSvg.style.width;
      sSvg.style.height = mainSvg.style.height;
      sSvg.style.right = "auto";
      sSvg.style.bottom = "auto";
    }
  }, [canvasMarkups, canvasSpatialIndex, canvasFrontMarkups, canvasFrontSpatialIndex, useFrontCanvas, renderCtx]);

  // The page's own content changed (layer toggle, edit): every level of it is
  // stale, so the pyramid goes and is rebuilt from the base level up.
  const lastTickRef = useRef(renderTick);
  useEffect(() => {
    // Only a renderTick bump means this page's content changed under the same
    // id. A *new* id has nothing cached but what `carryTiles` deliberately
    // handed it, and invalidating would throw those away.
    if (lastTickRef.current === renderTick) return;
    lastTickRef.current = renderTick;
    invalidatePage(doc.id, pageIndex);
    // Invalidating drops this page's queued requests and marks the ones in
    // flight stale — including those the paint effect *just* made, since that
    // effect runs first when the document is reopened under a new id (Erase,
    // Cut, Flatten…). Nothing else would ask again, and the page stayed blank.
    paintRef.current?.();
  }, [doc.id, pageIndex, renderTick]);

  // Link boxes, in points (native PDFium first, pdf.js fallback).
  // Deferred briefly so `ControlJob::PageLinks` never jumps ahead of Tile 1 or
  // pauses the child worker pool on page open / rapid page flipping.
  useEffect(() => {
    if (!visible) return;
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      void (async () => {
        const native = await nativePageLinks(doc.id, pageIndex);
        if (cancelled) return;
        if (native !== null) {
          setLinks(native);
          return;
        }
        try {
          const pdf = await reg.getPdf();
          const page = await pdf.getPage(pageIndex + 1);
          const l = await getLinkBoxes(page, 1);
          if (!cancelled) setLinks(l);
        } catch {
          /* ignore */
        }
      })();
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [visible, doc.id, pageIndex]);

  // Text boxes for search highlight (lazy, only while searching — native PDFium
  // glyph boxes first, fetched once in PDF points at scale 1).
  useEffect(() => {
    if (!visible || !searchQuery.trim()) {
      setTextBoxes(null);
      return;
    }
    let cancelled = false;
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    void (async () => {
      const native = await nativePageTextBoxes(doc.id, pageIndex);
      if (cancelled) return;
      if (native !== null) {
        setTextBoxes(native);
        return;
      }
      try {
        const pdf = await reg.getPdf();
        const page = await pdf.getPage(pageIndex + 1);
        const boxes = await getTextBoxes(page, 1);
        if (!cancelled) setTextBoxes(boxes);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, searchQuery, doc.id, pageIndex]);

  /**
   * Selectable page text, for the Select Text tool only. The page is a raster,
   * so its words can only be selected through pdf.js's text layer — transparent
   * spans laid over the glyphs (`core/textLayer.ts`). It covers the page and
   * takes the pointer, which is precisely why no other tool may have it up.
   *
   * Rebuilt when the page's content changes (`renderTick`, and a byte-level
   * rewrite arrives as a new `doc.id`), because the text did too — flattening a
   * text box is exactly how a markup becomes page text worth selecting.
   */
  useEffect(() => {
    const el = textLayerRef.current;
    if (!visible || !textSelect || !el) return;
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    let cancelled = false;
    void (async () => {
      const native = await nativePageTextBoxes(doc.id, pageIndex);
      if (cancelled) return;
      if (native !== null) {
        textLayerHandle.current = mountNativeTextLayer(native, el);
        return;
      }
      try {
        const pdf = await reg.getPdf();
        const page = await pdf.getPage(pageIndex + 1);
        if (cancelled) return;
        textLayerHandle.current = mountTextLayer(page, el, scaleRef.current);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
      textLayerHandle.current?.destroy();
      textLayerHandle.current = null;
    };
  }, [visible, textSelect, doc.id, pageIndex, renderTick]);

  // A zoom moves the runs through `--scale-factor` alone; only the per-run
  // horizontal squeeze has to be re-measured, and not until the zoom settles.
  useEffect(() => {
    if (!textLayerHandle.current) return;
    const t = setTimeout(() => textLayerHandle.current?.update(scale), RENDER_SETTLE_MS);
    return () => clearTimeout(t);
  }, [scale]);

  const toPoint = useCallback(
    (e: React.PointerEvent): Point => {
      // the page box, not the markup layer: the layer covers only the slice
      // around the visible area (see `paint`), the page box is the whole page
      const rect = containerRef.current!.getBoundingClientRect();
      return { x: ((e.clientX - rect.left) / rect.width) * ptW, y: ((e.clientY - rect.top) / rect.height) * ptH };
    },
    [ptW, ptH],
  );

  // ---------- snapping ----------
  const snapMarkupsOn = prefs.snapEnabled && prefs.snapToMarkups;
  const snapContentOn = prefs.snapEnabled && prefs.snapToContent;

  // Vector geometry of the flattened page content (lazily indexed, cached per page).
  useEffect(() => {
    if (!visible || !snapContentOn) {
      setContentIndex(null);
      return;
    }
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    let cancelled = false;
    contentSnapIndex(doc.id, pageIndex, renderTick, () => reg.getPdf().then((p) => p.getPage(pageIndex + 1))).then((idx) => {
      if (cancelled) return;
      setContentIndex(idx);
      // The count is a footnote to switching snapping on, not the outcome of
      // anything the user just did — so it may only replace its own kind of
      // message. Every byte-level edit reopens the document under a new id,
      // which re-runs this effect, and stamping unconditionally meant the edit's
      // own result ("removed 2,138 marks", "Content erased") was wiped out
      // milliseconds after it appeared and the user never saw it.
      if (pageIndex === doc.currentPage && snapReportMayReplace(useAppStore.getState().statusMessage)) {
        setStatus(
          idx.points.count === 0
            ? `Snap to PDF content: page ${pageIndex + 1} has no vector geometry to snap to`
            : `Snap to PDF content: ${idx.points.count.toLocaleString()} points and ${idx.segments.count.toLocaleString()} edges indexed on page ${pageIndex + 1}${idx.points.truncated || idx.segments.truncated ? " (truncated)" : ""}`,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [visible, snapContentOn, doc.id, pageIndex, renderTick]);

  const markupSnapIndex = useMemo(
    () => (snapMarkupsOn ? new SnapCandidateIndex(buildMarkupSnapPoints(pageMarkups)) : null),
    [pageMarkups, snapMarkupsOn],
  );
  const markupSegIndex = useMemo(
    () => (snapMarkupsOn ? new SegmentIndex(buildMarkupSegments(pageMarkups)) : null),
    [pageMarkups, snapMarkupsOn],
  );

  /** Nearest snap target to `p`, or null. Markup targets outrank content ties. */
  const findSnap = useCallback(
    (p: Point, exclude: Set<string>, from?: Point): SnapHit | null => {
      if (!prefs.snapEnabled) return null;
      const tol = SNAP_RADIUS_PX / scaleRef.current;
      let best: SnapHit | null = null;
      let bestD = Infinity;
      if (snapMarkupsOn && markupSnapIndex) {
        const c = markupSnapIndex.nearest(p, tol, exclude);
        if (c) {
          best = { point: { x: c.x, y: c.y }, kind: c.kind, source: "markup" };
          bestD = Math.hypot(c.x - p.x, c.y - p.y) * MARKUP_PRIORITY;
        }
      }
      if (snapContentOn && contentIndex) {
        const q = contentIndex.points.nearest(p, tol);
        if (q) {
          const d = Math.hypot(q.x - p.x, q.y - p.y);
          if (d < bestD) {
            best = { point: q, kind: "content", source: "content" };
            bestD = d;
          }
        }
      }
      // Crossings: where existing edges cut each other, and where the line being
      // drawn cuts an existing edge. Only the edges near the cursor are tested.
      if (snapMarkupsOn || snapContentOn) {
        const near: Seg[] = [];
        if (snapMarkupsOn && markupSegIndex) near.push(...markupSegIndex.near(p, tol));
        if (snapContentOn && contentIndex) near.push(...contentIndex.segments.near(p, tol));
        if (near.length) {
          const q = nearestIntersection(near, p, tol, exclude, from);
          if (q) {
            const d = Math.hypot(q.x - p.x, q.y - p.y) * INTERSECTION_PRIORITY;
            if (d < bestD) best = { point: q, kind: "intersection", source: "markup" };
          }
        }
      }
      // Snap to Page Guides
      for (const gd of doc.guides) {
        if (gd.page !== pageIndex) continue;
        const d = gd.axis === "v" ? Math.abs(p.x - gd.pos) : Math.abs(p.y - gd.pos);
        if (d <= tol && d < bestD) {
          best = {
            point: gd.axis === "v" ? { x: gd.pos, y: p.y } : { x: p.x, y: gd.pos },
            kind: "vertex",
            source: "markup",
          };
          bestD = d;
        }
      }
      // Snap to Drawing Grid
      if (prefs.snapToGrid && (prefs.gridSpacing ?? 18) > 1) {
        const step = prefs.gridSpacing ?? 18;
        const gx = Math.round(p.x / step) * step;
        const gy = Math.round(p.y / step) * step;
        const d = Math.hypot(gx - p.x, gy - p.y);
        if (d <= tol && d < bestD) {
          best = { point: { x: gx, y: gy }, kind: "content", source: "content" };
          bestD = d;
        }
      }
      return best;
    },
    [prefs.snapEnabled, prefs.snapToGrid, prefs.gridSpacing, snapMarkupsOn, snapContentOn, markupSnapIndex, markupSegIndex, contentIndex, doc.guides, pageIndex],
  );

  const showSnap = useCallback((hit: SnapHit | null) => {
    setSnapMark((prev) => {
      if (prev === hit) return prev;
      if (prev && hit && prev.kind === hit.kind && prev.point.x === hit.point.x && prev.point.y === hit.point.y) return prev;
      return hit;
    });
  }, []);

  /** Snap `p` to the nearest target (Alt bypasses snapping) and update the indicator. */
  const snap = useCallback(
    (p: Point, exclude: Set<string>, bypass = false, from?: Point): Point => {
      // Snapshot / Erase / Cut take exactly the region dragged. Snapping its
      // corner to the nearest vertex moved the box up to ~20px off the cursor,
      // so the capture was not the area the user had framed — and a pasted
      // capture then looked shifted, its content off-centre in a box larger
      // than the one aimed for.
      if (bypass || CONTENT_REGION_TOOLS.includes(tool)) {
        showSnap(null);
        return p;
      }
      const hit = findSnap(p, exclude, from);
      showSnap(hit);
      return hit ? hit.point : p;
    },
    [findSnap, showSnap, tool],
  );

  /**
   * Nudge a move offset so that one of the dragged markups' own points lands on
   * a snap target — this is what makes corners of shapes snap while dragging.
   */
  const snapMoveOffset = useCallback(
    (orig: Markup[], dx: number, dy: number, bypass: boolean, candidates?: Point[]): { dx: number; dy: number } => {
      if (bypass || !prefs.snapEnabled) {
        showSnap(null);
        return { dx, dy };
      }
      const exclude = new Set(orig.map((m) => m.id));
      const cands = candidates ?? moveCandidatePoints(orig);
      let best: { dx: number; dy: number; d: number; hit: SnapHit } | null = null;
      for (const q of cands) {
        const moved = { x: q.x + dx, y: q.y + dy };
        const hit = findSnap(moved, exclude);
        if (!hit) continue;
        const d = Math.hypot(hit.point.x - moved.x, hit.point.y - moved.y);
        if (!best || d < best.d) best = { dx: dx + (hit.point.x - moved.x), dy: dy + (hit.point.y - moved.y), d, hit };
      }
      showSnap(best?.hit ?? null);
      return best ? { dx: best.dx, dy: best.dy } : { dx, dy };
    },
    [findSnap, showSnap, prefs.snapEnabled],
  );

  /** Hit-test any visible measurement markup's readout label at `p` (preferring selected markups). */
  const hitMeasurementLabelAt = useCallback(
    (p: Point, preferSelected = true): Markup | null => {
      if (!showMeasurements) return null;
      const pad = 5 / scaleRef.current + 3;
      const selIds = preferSelected ? useDocStore.getState().selection : [];
      if (selIds.length > 0) {
        const selSet = new Set(selIds);
        for (let i = pageMarkups.length - 1; i >= 0; i--) {
          const m = pageMarkups[i];
          if (!selSet.has(m.id) || !hasMeasurementLabel(m)) continue;
          if (hitTestMeasurementLabel(m, p, doc.calibrations, prefs, pad)) return m;
        }
      }
      for (let i = pageMarkups.length - 1; i >= 0; i--) {
        const m = pageMarkups[i];
        if (!hasMeasurementLabel(m)) continue;
        if (hitTestMeasurementLabel(m, p, doc.calibrations, prefs, pad)) return m;
      }
      return null;
    },
    [pageMarkups, doc.calibrations, prefs, showMeasurements],
  );

  const hitMarkup = useCallback(
    (p: Point, preferSelected = false): Markup | null => {
      const tol = 3 / scaleRef.current + 2;
      const pickBest = (list: Markup[], reverse: boolean): Markup | null => {
        const len = list.length;
        // Pass 1: lines only — outlines, strokes, leaders. The line under the
        // pointer is the shape being pointed at, even where a filled shape is
        // stacked over it: a fill used to win here, so a shape drawn inside a
        // filled one could not be picked up by its own edge.
        for (let k = 0; k < len; k++) {
          const m = list[reverse ? len - 1 - k : k];
          if (hitTest(m, p, tol, true)) return m;
        }
        // Pass 1b: filled interiors and box markups (text, stamps, pictures).
        for (let k = 0; k < len; k++) {
          const m = list[reverse ? len - 1 - k : k];
          if (hitTest(m, p, tol)) return m;
        }
        // Pass 2: interiors of closed shapes that carry no fill (polygons, clouds,
        // rectangles…) so they can be grabbed and moved from the inside. Nested,
        // the smallest one round the pointer wins: inside a box drawn within a
        // bigger one, the inner box is the one being pointed at, whichever was
        // drawn last.
        let best: Markup | null = null;
        let bestArea = Infinity;
        for (let k = 0; k < len; k++) {
          const m = list[reverse ? len - 1 - k : k];
          if (!hitTestInterior(m, p)) continue;
          const bb = cachedMarkupBBox(m);
          const area = (bb.maxX - bb.minX) * (bb.maxY - bb.minY);
          if (area < bestArea) {
            best = m;
            bestArea = area;
          }
        }
        return best;
      };

      // When a buried markup in an overlapping stack is already selected (e.g.
      // chosen via the Shift cycle menu or Markups List), clicking, dragging,
      // double-clicking, or right-clicking inside it prioritizes that selected
      // markup instead of letting a covering markup on top steal the click.
      if (preferSelected) {
        const selIds = useDocStore.getState().selection;
        if (selIds.length > 0) {
          const selSet = new Set(selIds);
          const selCands: Markup[] = [];
          for (let i = pageMarkups.length - 1; i >= 0; i--) {
            if (selSet.has(pageMarkups[i].id)) selCands.push(pageMarkups[i]);
          }
          if (selCands.length > 0) {
            const selHit = pickBest(selCands, false);
            if (selHit) return selHit;
            // Also allow clicking directly on the already-selected markup's readout label.
            const selLabelHit = hitMeasurementLabelAt(p, true);
            if (selLabelHit && selSet.has(selLabelHit.id)) return selLabelHit;
          }
        }
      }

      const cands = pageSpatialIndex ? pageSpatialIndex.queryPointRev(p, tol) : null;
      const geomHit = cands ? pickBest(cands, false) : pickBest(pageMarkups, true);
      if (geomHit) return geomHit;
      return hitMeasurementLabelAt(p, preferSelected);
    },
    [pageMarkups, pageSpatialIndex, hitMeasurementLabelAt],
  );

  /**
   * Every markup under `p`, in the order `hitMarkup` would choose them — its
   * first pick first — for the overlapping-markups list.
   */
  const hitAll = useCallback(
    (p: Point): Markup[] => {
      const tol = 3 / scaleRef.current + 2;
      const out: Markup[] = [];
      const seen = new Set<string>();
      const add = (m: Markup) => {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          out.push(m);
        }
      };
      const cands = pageSpatialIndex ? pageSpatialIndex.queryPointRev(p, tol) : null;
      if (cands) {
        for (let i = 0; i < cands.length; i++) if (hitTest(cands[i], p, tol, true)) add(cands[i]);
        for (let i = 0; i < cands.length; i++) if (hitTest(cands[i], p, tol)) add(cands[i]);
        const area = (m: Markup) => {
          const bb = cachedMarkupBBox(m);
          return (bb.maxX - bb.minX) * (bb.maxY - bb.minY);
        };
        cands
          .filter((m) => hitTestInterior(m, p))
          .sort((a, b) => area(a) - area(b))
          .forEach(add);
        return out;
      }
      for (let i = pageMarkups.length - 1; i >= 0; i--) if (hitTest(pageMarkups[i], p, tol, true)) add(pageMarkups[i]);
      for (let i = pageMarkups.length - 1; i >= 0; i--) if (hitTest(pageMarkups[i], p, tol)) add(pageMarkups[i]);
      const area = (m: Markup) => {
        const bb = cachedMarkupBBox(m);
        return (bb.maxX - bb.minX) * (bb.maxY - bb.minY);
      };
      pageMarkups
        .filter((m) => hitTestInterior(m, p))
        .sort((a, b) => area(a) - area(b))
        .forEach(add);
      return out;
    },
    [pageMarkups, pageSpatialIndex],
  );

  /*
   * Cycle through overlapping markups (AEC PDF): hold Shift over a stack of
   * markups and a list of everything under the pointer appears beside it;
   * Shift+Space selects the next one down the list, and a click on a row
   * selects that one. Letting go of Shift puts the list away and keeps the
   * selection. Only with the Select tool and no gesture under way — Shift
   * means "square" or "ortho" to everything else.
   */
  const [cycle, setCycle] = useState<{ ids: string[]; index: number; at: Point } | null>(null);
  const cycleRef = useRef(cycle);
  cycleRef.current = cycle;
  const [cycleHover, setCycleHover] = useState<string | null>(null);
  const pointerRef = useRef<{ p: Point; over: boolean }>({ p: { x: 0, y: 0 }, over: false });
  const refreshCycle = useCallback(
    (p: Point, keepIndex: boolean) => {
      const hits = hitAll(p);
      if (hits.length < 2) {
        // Moving on, the list stays up until there is another stack to show:
        // the pointer crosses open page on its way to click a row in it.
        if (!keepIndex) setCycle(null);
        return;
      }
      const ids = hits.map((m) => m.id);
      const prev = cycleRef.current;
      if (keepIndex && prev && prev.ids.length === ids.length && prev.ids.every((id, i) => id === ids[i])) return;
      const sel = useDocStore.getState().selection;
      setCycle({ ids, index: sel.length === 1 ? ids.indexOf(sel[0]) : -1, at: p });
    },
    [hitAll],
  );
  useEffect(() => setCycling(!!cycle), [cycle]);
  useEffect(() => () => setCycling(false), []);
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      if (e.key === "Shift" && !e.repeat) {
        if (tool !== "select" || gestureRef.current || !pointerRef.current.over) return;
        refreshCycle(pointerRef.current.p, false);
        return;
      }
      const c = cycleRef.current;
      if (e.code === "Space" && e.shiftKey && c) {
        e.preventDefault();
        if (e.repeat && c.index >= 0) return;
        const index = (c.index + 1) % c.ids.length;
        setCycle({ ...c, index });
        useDocStore.getState().setSelection([c.ids[index]]);
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Shift") {
        setCycle(null);
        setCycleHover(null);
      }
    };
    const blur = () => setCycle(null);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, [tool, refreshCycle]);

  /** Insert a node into the nearest segment of a polygon-type markup (shift+click). */
  const insertNodeAt = useCallback(
    (m: Markup, world: Point) => {
      if (FIXED_VERTEX_TYPES.has(m.type)) return false; // an angle needs exactly three
      const p = toLocalPoint(m, world); // nodes are stored unrotated
      const closed = CLOSED_VERTEX_TYPES.includes(m.type);
      const pts = m.points;
      const segCount = closed ? pts.length : pts.length - 1;
      let best = -1;
      let bestD = Infinity;
      let bestPt = p;
      for (let i = 0; i < segCount; i++) {
        const q = projectOnSegment(p, pts[i], pts[(i + 1) % pts.length]);
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (d < bestD) {
          bestD = d;
          best = i;
          bestPt = q;
        }
      }
      // must click reasonably close to an edge
      if (best < 0 || bestD > 10 / scaleRef.current + m.lineWidth / 2 + 2) return false;
      const next = [...pts.slice(0, best + 1), bestPt, ...pts.slice(best + 1)];
      useDocStore.getState().updateMarkup(doc.id, m.id, { points: next });
      setVertexEditId(m.id);
      useDocStore.getState().setSelection([m.id]);
      setStatus("Node added — drag the red handles to adjust · shift+right-click a node to remove it");
      return true;
    },
    [doc.id, setStatus],
  );

  /** Remove the node nearest to p from a polygon-type markup (shift+right-click). */
  const removeNodeNear = useCallback(
    (m: Markup, world: Point) => {
      if (FIXED_VERTEX_TYPES.has(m.type)) return false; // an angle needs exactly three
      const p = toLocalPoint(m, world); // nodes are stored unrotated
      const min = CLOSED_VERTEX_TYPES.includes(m.type) ? 3 : 2;
      let bi = -1;
      let bd = Infinity;
      m.points.forEach((v, i) => {
        const d = Math.hypot(v.x - p.x, v.y - p.y);
        if (d < bd) {
          bd = d;
          bi = i;
        }
      });
      if (bi < 0 || bd > 12 / scaleRef.current) return false;
      if (m.points.length <= min) {
        setStatus(`Cannot remove node — a ${m.type} needs at least ${min} points`);
        return true; // still swallow the context menu
      }
      useDocStore.getState().updateMarkup(doc.id, m.id, { points: m.points.filter((_, i) => i !== bi) });
      setStatus("Node removed");
      return true;
    },
    [doc.id, setStatus],
  );

  // ---------- text editing ----------
  // Auto-focus and select all text when the inline length editor opens.
  useEffect(() => {
    if (!lengthEdit) return;
    lengthCancelRef.current = false;
    const el = lengthInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [lengthEdit?.id]);

  // Close inline length editor if switching tools.
  useEffect(() => {
    if (tool !== "select" && lengthEdit) setLengthEdit(null);
  }, [tool, lengthEdit]);

  const openLengthEditor = useCallback(
    (m: Markup) => {
      if (m.locked || m.points.length < 2) return;
      if (m.type !== "measure-length" && m.type !== "dimension" && m.type !== "measure-radius") return;
      const d = useDocStore.getState().docs.find((x) => x.id === doc.id) ?? doc;
      const curPrefs = useAppStore.getState().preferences;
      const place = measurementLabelPlacement(m, d.calibrations, curPrefs);
      const res = computeMeasurement(m, d.calibrations, curPrefs);
      const anchorLocal = place?.at ?? centroid(m.points);
      const anchorWorld = toWorldPoints(m, [anchorLocal])[0];
      const sc = scaleRef.current;
      let initial = place?.text ?? "";
      if (m.type === "measure-radius") initial = initial.replace(/^R\s+/i, "");
      if (m.type !== "dimension" || !m.text?.trim()) {
        initial = initial.replace(/\s*\(no scale\)\s*$/i, "").trim();
      }
      setLengthEdit({
        id: m.id,
        mode: m.type === "dimension" ? "override-text" : "resize",
        x: anchorWorld.x * sc,
        y: (anchorWorld.y - (place?.ascent ?? 10) * 0.45) * sc,
        value: initial,
        initialValue: initial,
        fallbackUnit: curPrefs.defaultUnit,
        calibrated: !!res?.calibrated,
      });
    },
    [doc],
  );

  const commitLengthEdit = useCallback(
    (rawValue: string) => {
      const ed = lengthEdit;
      setLengthEdit(null);
      if (!ed) return;
      const trimmed = rawValue.trim();
      const ds = useDocStore.getState();
      const d = ds.docs.find((x) => x.id === doc.id);
      const m = d?.markups.find((x) => x.id === ed.id);
      if (!d || !m || m.locked) return;

      if (ed.mode === "override-text") {
        // Leaving an unedited auto-measured dimension untouched keeps it live-measured.
        if (trimmed === ed.initialValue && !m.text?.trim()) return;
        if (trimmed === (m.text ?? "").trim()) return;
        ds.updateMarkup(d.id, m.id, { text: trimmed });
        setStatus(
          trimmed
            ? `Dimension text set to “${trimmed}” (geometry unchanged) — clear text to restore measured value`
            : "Dimension text reset to measured value",
        );
        return;
      }

      if (!trimmed || trimmed === ed.initialValue) return;
      const target = parseTypedLength(trimmed, ed.fallbackUnit, ed.calibrated);
      if (target == null) {
        setStatus('Invalid length — type a number like 500, 500 mm, 0.5 m, or 2\'-6"');
        return;
      }
      const resized = resizeLengthMarkup(m, target, d.calibrations);
      if (!resized) return;
      ds.updateMarkup(d.id, m.id, { points: resized.points });
      const newLabel = measurementLabel(resized, d.calibrations, useAppStore.getState().preferences);
      setStatus(`Resized measurement to ${newLabel || trimmed} — Ctrl+Z undoes it`);
    },
    [lengthEdit, doc.id, setStatus],
  );

  const openTextEditor = useCallback(
    (m: Markup) => {
      let x = 0,
        y = 0,
        w = 120,
        h = 40;
      if (m.type === "callout") {
        const tl = m.points[m.points.length - 1];
        x = tl.x;
        y = tl.y;
        w = m.width ?? 120;
        h = m.height ?? 40;
      } else {
        const p = m.points[0];
        x = p.x;
        y = p.y;
        w = m.width ?? 120;
        h = Math.max(24, m.height ?? 24);
      }
      if (m.type === "note") h = 80;
      const lists = m.type === "textbox" || m.type === "callout" ? paragraphLists(m).map((l) => l ?? "") : undefined;
      const runs = lists ? validRuns(m) ?? undefined : undefined;
      const sc = scaleRef.current;
      setTextEdit({ id: m.id, x: x * sc, y: y * sc, w: w * sc, h: h * sc, value: m.text ?? "", lists, runs });
    },
    [],
  );

  /**
   * A text box or callout is typed into where it sits, in its own font, size
   * and colour, over the box drawn live from what has been typed so far — the
   * text is seen as it will be, not in a separate editor. The textarea's lines
   * are laid on the markup's: same left inset, same wrap width, same line
   * pitch, and its first baseline where the markup draws its first.
   */
  const inPlaceEdit = useMemo(() => {
    if (!textEdit) return null;
    const orig = doc.markups.find((x) => x.id === textEdit.id);
    if (!orig || (orig.type !== "textbox" && orig.type !== "callout") || orig.rotation) return null;
    const m: Markup = { ...orig, text: textEdit.value, paraLists: textEdit.lists, runs: textEdit.runs };
    const fs = m.fontSize;
    const lines = boxLines(m);
    let left: number, top: number, w: number, h: number;
    if (m.type === "callout") {
      const b = calloutBox(m);
      left = b.minX;
      top = b.minY;
      w = b.maxX - b.minX;
      h = b.maxY - b.minY;
    } else {
      left = m.points[0].x;
      top = m.points[0].y;
      w = m.width ?? 120;
      h = Math.max(m.height ?? 0, boxMinHeight(m, lines.length));
    }
    const lineH = fs * 1.25;
    const firstBaseline = boxFirstBaselineOffset(m);
    const padTop = Math.max(0, firstBaseline - cssBaselineInLine(fs, m.fontFamily, m.bold, m.italic, lineH)) + shapeTextDy(m, w, h, lines.length);
    // A shaped box's wrap width is centred across it; the lines sit in it by
    // the markup's alignment, as MarkupSvg sets them (`textColumn`).
    // A list's gutter is inside the left padding, so the editor wraps where the
    // drawn lines do and the markers (drawn under it) stay in view.
    const col = textColumn(m, left, w);
    const padLeft = col.left - left;
    const padRight = w - padLeft - col.width;
    const style: React.CSSProperties = {
      left: left * scale,
      top: top * scale,
      width: w * scale,
      height: h * scale,
      padding: `${padTop * scale}px ${Math.max(0, padRight) * scale}px 0 ${Math.max(0, padLeft) * scale}px`,
      textAlign: textAlignOf(m),
      // The drawn rules are hidden with the lettering, so the editor shows its
      // own — on each stretch (ParaEditor's spans), never here: a decoration on
      // the box would run through every stretch, and none could turn it off.
      fontSize: fs * scale,
      lineHeight: `${lineH * scale}px`,
      fontFamily: cssFontFamily(m.fontFamily),
      fontWeight: m.bold ? "bold" : "normal",
      fontStyle: m.italic ? "italic" : "normal",
      color: workspaceDark ? adaptColorForDarkWorkspace(textColorOf(m), workspaceDarkBg, "stroke") : textColorOf(m),
      caretColor: workspaceDark ? adaptColorForDarkWorkspace(textColorOf(m), workspaceDarkBg, "stroke") : textColorOf(m),
    };
    return { m, style };
  }, [textEdit, doc.markups, scale, workspaceDark, workspaceDarkBg]);

  const commitTextEdit = useCallback(() => {
    // once per edit: a press on the page commits it, and the editor's blur
    // that follows must not commit the same text a second time
    if (!textEdit || committedEdit.current === textEdit) return;
    committedEdit.current = textEdit;
    const store = useDocStore.getState();
    const m = doc.markups.find((x) => x.id === textEdit.id);
    // What a paste into the editor can bring with it is cleaned on the way in:
    // no control characters (a soft line break becomes a real one), and a tab
    // as the single space the screen shows and the engine draws for it.
    const value = markupText(textEdit.value).replace(/\t/g, " ");
    // each paragraph's list, one per paragraph of what is saved
    const lists = textEdit.lists && value.split("\n").map((_, i) => textEdit.lists![i] ?? "");
    const listsChanged = !!m && !!lists && lists.join(",") !== paragraphLists(m).map((l) => l ?? "").join(",");
    // the stretches, cleaned as the text was; if that no longer spells it, they go
    let runs = textEdit.runs?.map((r) => ({ ...r, text: markupText(r.text).replace(/\t/g, " ") }));
    if (runs && runs.map((r) => r.text).join("") !== value) runs = undefined;
    const runsChanged = !!m && !!lists && JSON.stringify(runs ?? null) !== JSON.stringify(validRuns(m) ?? null);
    // leaving the box without changing anything is not an edit, and must not
    // leave an undo step behind that does nothing (nor tidy text it was not asked to)
    if (m && ((textEdit.value !== (m.text ?? "") && value !== (m.text ?? "")) || listsChanged || runsChanged)) {
      const patch: Partial<Markup> = { text: value };
      if (lists) patch.runs = runs;
      if (lists) {
        // stated per paragraph from now on; a box with no list items carries none
        patch.paraLists = lists.some(Boolean) ? lists : undefined;
        patch.listStyle = undefined;
      }
      if (m.type === "textbox") {
        // grown by the lines it now shows, wrapped — counting paragraphs left a
        // long one hanging out under the box's handles
        const merged = { ...m, ...patch };
        const shown = boxLines(merged).length;
        patch.height = Math.max(m.height ?? 0, (shown + 1) * m.fontSize * 1.3 + boxVerticalPad(merged) + 2);
      }
      store.updateMarkup(doc.id, m.id, patch);
    }
    setTextEdit(null);
  }, [textEdit, doc.markups, doc.id]);

  /**
   * Commit a box being typed into and return the document as it now is. A
   * gesture that begins while the editor is open — dragging the box, a handle,
   * a node — must start from the committed text: it copies the markups it
   * moves and writes those copies back on release, and copies taken from the
   * render before the commit wrote the old text back over what was typed.
   */
  const settleTextEdit = (): OpenDoc => {
    if (!textEdit && !lengthEdit) return doc;
    if (lengthEdit) {
      lengthCancelRef.current = true;
      commitLengthEdit(lengthEdit.value);
    }
    if (textEdit) commitTextEdit();
    return useDocStore.getState().docs.find((d) => d.id === doc.id) ?? doc;
  };

  // ---------- creation ----------
  const finishCreate = useCallback(
    (type: MarkupType, points: Point[], extra: Partial<Markup> = {}) => {
      const store = useDocStore.getState();
      // True Cloud+: automatically attach a callout box beside the cloud when none supplied
      let finalExtra = extra;
      if (type === "cloudplus" && !extra.calloutBox && points.length >= 2) {
        const bb = pointsBBox(points);
        finalExtra = {
          ...extra,
          calloutBox: { x: bb.maxX + 26, y: Math.max(8, bb.minY - 6), w: 135, h: 42 },
          text: extra.text ?? "",
        };
      }
      const m = createMarkup(doc.id, type, pageIndex, points, finalExtra);
      store.addMarkup(doc.id, m);
      const app = useAppStore.getState();
      const keepTool = !!app.preferences.reuseTools || ALWAYS_CONTINUOUS_TYPES.has(type);
      if (!keepTool) {
        app.setTool("select");
      } else if (type !== "measure-count") {
        store.setSelection([]);
      }
      if (type === "textbox" || type === "callout" || type === "note" || type === "cloudplus") {
        setTimeout(() => openTextEditor(m), 30);
      } else if (MULTI_CLICK_TYPES.includes(type)) {
        setStatus(
          keepTool
            ? `${type} created — Reuse is on (draw another, or press Esc for Select)`
            : `${type} created — click to move it or double-click to edit its nodes`,
        );
      }
      return m;
    },
    [doc.id, pageIndex, openTextEditor, setStatus],
  );

  /**
   * Stamp a tool chest tool, centered on `at` — every markup it captured, in one
   * undoable step, resized for this page's scale if the tool remembers one.
   */
  const placePreset = useCallback(
    (preset: ToolPreset, at: Point) => {
      const store = useDocStore.getState();
      const { markups, scale, sourceScale } = createPresetMarkups(doc.id, pageIndex, preset, at);
      if (markups.length === 0) return;
      const current = store.docs.find((d) => d.id === doc.id)?.markups ?? [];
      store.commit(doc.id, [...current, ...markups]);
      const app = useAppStore.getState();
      const reuse = !!app.preferences.reuseTools;
      if (!reuse) {
        app.setTool("select"); // also disarms pendingPreset
        store.setSelection(markups.map((m) => m.id));
      } else {
        store.setSelection([]);
      }
      const what = markups.length > 1 ? `${markups.length} markups` : `"${preset.name}"`;
      const resized = scale !== 1 ? ` — resized ${scale > 1 ? "up" : "down"} ${scale.toFixed(2)}× from ${sourceScale?.label}` : "";
      setStatus(
        reuse
          ? `Placed ${what}${resized} — click to place another, or press Esc to stop`
          : `Placed ${what}${resized || " — turn on Reuse in the status bar to place repeatedly"}`,
      );
    },
    [doc.id, pageIndex, setStatus],
  );

  const finishDraft = useCallback(
    (g: Gesture) => {
      if (!g.draftPoints || g.draftPoints.length === 0) return;
      let pts = dedupe(g.draftPoints);
      if (tool === "snapshot") {
        setGesture(null);
        gestureRef.current = null;
        if (pts.length >= 3) {
          void captureSnapshotPolygon(doc.id, pageIndex, pts);
          if (!useAppStore.getState().preferences.reuseTools) useAppStore.getState().setTool("select");
        } else if (pts.length >= 2) {
          setStatus("Snapshot polygon needs at least 3 points");
        }
        return;
      }
      if (tool === "area-cutout") {
        setGesture(null);
        gestureRef.current = null;
        if (pts.length >= 3) {
          const ap = useAppStore.getState();
          const st = useDocStore.getState();
          const targetId = ap.cutoutTargetId ?? st.selection[0];
          const curDoc = st.docs.find((d) => d.id === doc.id);
          const target = curDoc?.markups.find(
            (m) => m.id === targetId && m.page === pageIndex && ["measure-area", "measure-volume", "dynamic-fill"].includes(m.type),
          );
          if (target) {
            st.updateMarkup(doc.id, target.id, { cutouts: [...(target.cutouts ?? []), pts] });
            setStatus(`Added area cutout (${(target.cutouts?.length ?? 0) + 1} cutout${(target.cutouts?.length ?? 0) === 0 ? "" : "s"} subtracted)`);
          } else {
            setStatus("Area Cutout: select an Area, Volume, or Dynamic Fill markup first");
          }
          if (!ap.preferences.reuseTools) ap.setTool("select");
        }
        return;
      }
      if (tool === "space") {
        setGesture(null);
        gestureRef.current = null;
        if (pts.length >= 3) {
          void askText({
            title: "New Space Zone",
            message: "Name for this Space (e.g. Room 101, Level 1, Kitchen):",
            initial: `Space ${doc.markups.filter((m) => m.type === "space").length + 1}`,
            confirmLabel: "Create Space",
          }).then((name) => {
            if (!name?.trim()) return;
            finishCreate("space", pts, { text: name.trim(), subject: name.trim() });
            setStatus(`Created Space “${name.trim()}” — markups inside automatically populate the Space column`);
          });
        }
        return;
      }
      if (tool === "dimension") {
        setGesture(null);
        gestureRef.current = null;
        if (pts.length >= 2) finishCreate("dimension", pts.slice(0, 3));
        return;
      }
      const type = tool as MarkupType;
      // Sketch click-click tools: Enter finishes at the current cursor position
      if (SKETCH_CLICK_TYPES.includes(type)) {
        const pts2 = dedupe([...pts, g.cur]);
        if (pts2.length >= 2) {
          finishCreate(type, pts2.slice(0, 2));
          setGesture(null);
          gestureRef.current = null;
        }
        return;
      }
      if ((type === "polygon" || type === "cloud" || type === "cloudplus" || type === "measure-area" || type === "measure-volume" || type === "measure-perimeter") && pts.length >= 3) {
        finishCreate(type, pts);
      } else if ((type === "polyline" || type === "measure-polylength") && pts.length >= 2) {
        finishCreate(type, pts);
      } else if (type === "measure-angle" && pts.length >= 3) {
        finishCreate(type, pts.slice(0, 3));
      } else if (type === "arc" && pts.length >= 3) {
        finishCreate(type, pts.slice(0, 3));
      }
      setGesture(null);
      gestureRef.current = null;
    },
    [tool, finishCreate, doc.id, pageIndex, setStatus],
  );

  // Finish multi-point draft with Enter
  useEffect(() => {
    if (!gesture || gesture.kind !== "multipoint") return;
    const onKey = (e: KeyboardEvent) => {
      const cur = gestureRef.current;
      if (!cur || cur.frozen || useAppStore.getState().dialog !== "none") return;
      if (isEditableTarget(e.target)) return; // e.g. typing a length in the sketch bar
      if (e.key === "Enter") {
        e.preventDefault();
        finishDraft(cur);
      } else if (e.key === "Escape") {
        setGesture(null);
        gestureRef.current = null;
        if (tool === "calibrate") {
          // First Esc clears the started calibration line while keeping Calibrate armed;
          // a second Esc exits Calibrate cleanly via App.tsx.
          e.preventDefault();
          e.stopPropagation();
          setStatus("Calibrate: click two points of a known distance on the drawing · Shift locks angle · Esc cancels");
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [gesture?.kind, finishDraft, tool, setStatus]);

  // Leave vertex-edit mode as soon as the markup stops being the sole selection,
  // so red node handles do not linger when expanding back to a whole group.
  useEffect(() => {
    if (vertexEditId && (selection.length !== 1 || !selection.includes(vertexEditId))) setVertexEditId(null);
  }, [selection, vertexEditId]);

  // Cancel any in-progress draft when the tool (or sketch mode) changes
  useEffect(() => {
    const g = gestureRef.current;
    if (g && g.kind === "multipoint") {
      gestureRef.current = null;
      setGesture(null);
    }
  }, [tool, sketchMode]);

  // The frozen calibration line goes when its dialog does — applied, cancelled
  // or closed, the line has said what it had to say.
  useEffect(() => {
    if (dialog === "calibrate" || dialog === "setScale" || dialog === "pageScales" || dialog === "toolSetScale") return;
    if (gestureRef.current?.frozen) {
      gestureRef.current = null;
      setGesture(null);
    }
  }, [dialog]);

  // Sketch-to-scale: a typed dimension was submitted in the sketch bar.
  // NOTE: every PageView instance gets this effect, but only the page holding
  // the active draft gesture reacts — the others bail out silently.
  useEffect(() => {
    if (!sketchTick) return;
    const g = gestureRef.current;
    if (!g || g.kind !== "multipoint" || !g.draftPoints || g.draftPoints.length === 0) return;
    const entry = useAppStore.getState().sketchEntry;
    const curDoc = useDocStore.getState().docs.find((d) => d.id === doc.id);
    // a sketch started inside a viewport is drawn at the viewport's scale
    const ppu = sketchPpu(curDoc?.calibrations, pageIndex, g.draftPoints[0]);
    const last = g.draftPoints[g.draftPoints.length - 1];
    const cursor = g.cur;

    if (tool === "rectangle" || tool === "ellipse") {
      if (entry.width && entry.height && entry.width > 0 && entry.height > 0) {
        const sx = cursor.x >= last.x ? 1 : -1;
        const sy = cursor.y >= last.y ? 1 : -1;
        const b = { x: last.x + sx * entry.width * ppu.x, y: last.y + sy * entry.height * ppu.y };
        finishCreate(tool as MarkupType, [last, b]);
        setGesture(null);
        gestureRef.current = null;
      }
      return;
    }

    if (entry.length && entry.length > 0) {
      let np: Point;
      if (entry.angle != null && isFinite(entry.angle)) {
        // typed bearing: 0° points right, 90° points up (page Y grows downward)
        const r = (entry.angle * Math.PI) / 180;
        np = { x: last.x + Math.cos(r) * entry.length * ppu.x, y: last.y - Math.sin(r) * entry.length * ppu.y };
      } else {
        // Follow the exact visual direction toward the cursor (or previous segment),
        // scaled so the segment's real-world length matches `entry.length` even under Separate Y Scale.
        let dx = cursor.x - last.x;
        let dy = cursor.y - last.y;
        if (Math.hypot(dx, dy) <= 0.01 && g.draftPoints.length > 1) {
          const prev = g.draftPoints[g.draftPoints.length - 2];
          dx = last.x - prev.x;
          dy = last.y - prev.y;
        }
        const realD = Math.hypot(dx / ppu.x, dy / ppu.y);
        np =
          realD > 1e-6
            ? { x: last.x + (dx * entry.length) / realD, y: last.y + (dy * entry.length) / realD }
            : { x: last.x + entry.length * ppu.x, y: last.y };
      }
      if (tool === "line") {
        finishCreate("line", [last, np]);
        setGesture(null);
        gestureRef.current = null;
      } else {
        g.draftPoints = [...g.draftPoints, np];
        setGesture({ ...g });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sketchTick]);

  // ---------- pointer handlers ----------
  /** When the last right-button press under the smart arrow began — see `onContextMenu`. */
  const rightPressAt = useRef(0);
  /** When/where a polygon snapshot was just closed by clicking its start point, so an accidental double-click on vertex 0 does not immediately start a new polygon. */
  const lastPolyCloseRef = useRef<{ at: number; pt: Point } | null>(null);

  const updateSnapshotPolyStatus = useCallback(
    (pts: Point[], cur: Point) => {
      if (pts.length >= 3 && Math.hypot(cur.x - pts[0].x, cur.y - pts[0].y) < 8 / scale) {
        setStatus("Snapshot polygon: click to close and capture");
      } else if (pts.length >= 3) {
        setStatus(`Snapshot polygon (${pts.length} points) — click the start point, double-click or press Enter to capture · Esc to cancel`);
      } else {
        setStatus(
          `Snapshot polygon (${pts.length} ${pts.length === 1 ? "point" : "points"}) — click to add points · Shift locks horizontal/vertical · Esc to cancel`,
        );
      }
    },
    [scale, setStatus],
  );

  const startPan = (p: Point, e: React.PointerEvent, clickClears = false) => {
    const scroller = containerRef.current?.closest(".viewport") as HTMLElement | null;
    if (!scroller) return;
    const g: Gesture = {
      kind: "pan",
      start: p,
      cur: p,
      panStart: { left: scroller.scrollLeft, top: scroller.scrollTop, x: e.clientX, y: e.clientY },
      clickClears,
      client: { x: e.clientX, y: e.clientY },
    };
    setGesture(g);
    gestureRef.current = g;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const doc = settleTextEdit();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = toPoint(e);
    const store = useDocStore.getState();
    // A press starts afresh: on Windows the last right-click's `contextmenu` may
    // have landed on the menu it opened, leaving this set for `onContextMenu` to
    // swallow the next tool's menu with.
    rightPressAt.current = 0;

    // Pan via tool / middle mouse / space
    if (tool === "pan" || e.button === 1 || useAppStore.getState().spaceDown) {
      startPan(p, e);
      return;
    }

    // Smart arrow, right button: a drag is a marquee, a click is the context
    // menu — which is therefore shown on release (see `onContextMenu`).
    if (tool === "select" && e.button === 2 && !textSelect && !contentEdit.active) {
      rightPressAt.current = performance.now();
      const g: Gesture = { kind: "rubber", start: p, cur: p, rightButton: true, client: { x: e.clientX, y: e.clientY } };
      setGesture(g);
      gestureRef.current = g;
      return;
    }
    if (e.button !== 0) return;

    // Content editing owns the page while one of its toggles is armed — see
    // `ContentEditLayer`. It is checked before every tool, including Select.
    if (contentEdit.onPointerDown(p, e)) return;

    // The text overlay normally takes the press before the markup layer sees
    // it; this is for a page whose text layer is still building, where a drag
    // would otherwise fall through to a marquee.
    if (textSelect) return;

    // Interactive Region Pick (AutoMark / Smart Slip-Sheet / VisualSearch)
    const regPick = useAppStore.getState().pendingRegionPick;
    if (regPick) {
      const g: Gesture = { kind: "draw", start: p, cur: p, regionPick: true };
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    // "Add leader" armed from the context menu: this click places the new tip
    const leaderFor = useAppStore.getState().pendingLeaderFor;
    if (leaderFor) {
      const target = doc.markups.find((m) => m.id === leaderFor && m.page === pageIndex);
      useAppStore.getState().setPendingLeaderFor(null);
      setLeaderPos(null);
      if (target && target.type === "callout") {
        const snapped = snap(p, new Set([target.id]), e.altKey);
        showSnap(null);
        const tip = toLocalPoint(target, snapped);
        store.updateMarkup(doc.id, target.id, { leaders: [...(target.leaders ?? []), [tip]] });
        setStatus(`Leader added — ${(target.leaders?.length ?? 0) + 2} leaders on this callout`);
      } else {
        showSnap(null);
      }
      return;
    }

    // Tool chest shape placement: one click stamps a copy of the captured markup
    if (tool === "place") {
      const preset = useAppStore.getState().pendingPreset;
      if (preset && presetShapes(preset).length) placePreset(preset, snap(p, new Set(), e.altKey));
      else useAppStore.getState().setTool("select");
      return;
    }

    if (tool === "select") {
      // Shift+click & drag directly on any measurement number repositions that
      // label freely (Bluebeam-style Shift+drag caption move).
      if (e.shiftKey && !e.altKey) {
        const labelHit = hitMeasurementLabelAt(p, true);
        if (labelHit && !labelHit.locked) {
          setCycle(null);
          setCycleHover(null);
          if (!selection.includes(labelHit.id)) store.setSelection([labelHit.id]);
          startLabelDrag(e, labelHit, true);
          setStatus("Drag measurement label to reposition · right-click → Reset Measurement Label Position to restore");
          return;
        }
        // Shift+click on the selected polygon-type markup inserts a node on its
        // edge even when another markup covers that edge.
        const selHit = hitMarkup(p, true);
        if (
          selHit &&
          !selHit.locked &&
          VERTEX_EDIT_TYPES.includes(selHit.type) &&
          (vertexEditId === selHit.id || (selection.length === 1 && selection[0] === selHit.id))
        ) {
          if (insertNodeAt(selHit, p)) return;
        }
      }
      const hit = hitMarkup(p, !e.shiftKey && !e.altKey);
      if (hit) {
        const visible = (x: Markup) => x.page === pageIndex && layerVisible(doc, x.layer);
        // A group behaves as one object: a plain click selects the whole group,
        // while Alt/Option+click picks the individual markup underneath it.
        // Keeping an existing selection when pressing on one of its members lets
        // you drag either the whole group or an already sub-selected piece.
        const hitGroup = groupMembers(doc.markups, hit.groupId, visible);
        const unitIds = hitGroup.length >= 2 ? hitGroup.map((x) => x.id) : [hit.id];
        let shiftToggle: string[] | undefined;
        let makePrimary: string[] | undefined;
        let sel: string[];
        if (e.altKey) {
          if (e.shiftKey) {
            if (selection.includes(hit.id)) {
              sel = selection;
              shiftToggle = [hit.id];
            } else {
              sel = [...selection, hit.id];
            }
          } else {
            sel = [hit.id];
            if (hitGroup.length >= 2) {
              const idx = hitGroup.findIndex((x) => x.id === hit.id);
              const kind = TOOL_LABELS[hit.type] ?? hit.type;
              setStatus(
                `Group member ${idx + 1} of ${hitGroup.length} (${kind}) — Tab to cycle · click another member for whole group`,
              );
            }
          }
        } else if (e.shiftKey) {
          if (unitIds.every((id) => selection.includes(id))) {
            sel = selection;
            shiftToggle = unitIds;
          } else {
            sel = [...new Set([...selection, ...unitIds])];
          }
        } else if (selection.includes(hit.id)) {
          sel = selection;
          if (!(e.ctrlKey || e.metaKey) && promoteSelectionPrimary(doc.markups, selection, unitIds) !== selection) {
            makePrimary = unitIds;
          }
        } else {
          sel = unitIds;
          if (hitGroup.length >= 2) {
            setStatus(`Group (${hitGroup.length} markups) — Tab or ${ALT_KEY}+click to select inside`);
          }
        }
        if (makePrimary && hit.locked) {
          const promoted = promoteSelectionPrimary(doc.markups, sel, makePrimary);
          store.setSelection(promoted);
          setStatus("Primary alignment anchor set (gold outline) — click an Alignment tool to align other markups to it");
          return;
        }
        store.setSelection(sel);
        if (hit.type === "flag") useAppStore.getState().setSelectedFlagId(hit.id);
        if (hit.locked) return;
        const whole = selectedWholeGroup(doc.markups, sel, visible);
        if (whole && whole.members.some((m) => m.locked)) {
          setStatus("Group contains a locked markup — unlock it to move the group");
          return;
        }
        let dragIds = sel.filter((id) => {
          const m = doc.markups.find((x) => x.id === id);
          return m && !m.locked;
        });
        if (dragIds.length === 0) return;
        // `before` is the pre-copy state, so one undo removes the copy *and* the drag.
        const before = doc.markups;
        let markups = doc.markups;
        if (e.ctrlKey || e.metaKey) {
          // Ctrl+drag: leave the originals put and drag fresh copies instead.
          const picked = doc.markups.filter((m) => dragIds.includes(m.id));
          const groupIds = remapGroupIds(picked, uid);
          const now = Date.now();
          const copies = picked.map((m, i) => ({
            ...m,
            id: uid(),
            points: m.points.map((q) => ({ ...q })),
            ...(m.leaders ? { leaders: m.leaders.map((l) => l.map((q) => ({ ...q }))) } : {}),
            createdAt: now,
            modifiedAt: now,
            groupId: groupIds[i],
          }));
          markups = [...doc.markups, ...copies];
          dragIds = copies.map((m) => m.id);
          // no undo push here — commitGesture on pointer-up records `before` once
          store.updateDoc(doc.id, { markups, dirty: true });
          store.setSelection(dragIds);
          setStatus(`Copied ${copies.length} markup${copies.length === 1 ? "" : "s"} — drag to place`);
        }
        const orig = markups
          .filter((m) => dragIds.includes(m.id))
          .map((m) => ({
            ...m,
            points: m.points.map((q) => ({ ...q })),
            ...(m.leaders ? { leaders: m.leaders.map((l) => l.map((q) => ({ ...q }))) } : {}),
          }));
        const copied = markups !== doc.markups;
        // Dragging a single callout by its text box moves only the box so every
        // leader tip stays pinned on what it points to. Arrow keys, group drags
        // and Ctrl+drag copies move the whole callout together.
        const calloutBoxOnly =
          !copied &&
          orig.length === 1 &&
          orig[0].type === "callout" &&
          orig[0].points.length >= 2 &&
          (() => {
            const lp = toLocalPoint(orig[0], p);
            const box = calloutBox(orig[0]);
            const pad = Math.max(4 / scale, (orig[0].lineWidth ?? 1) / 2);
            return lp.x >= box.minX - pad && lp.x <= box.maxX + pad && lp.y >= box.minY - pad && lp.y <= box.maxY + pad;
          })();
        const g: Gesture = {
          kind: "move",
          start: p,
          cur: p,
          before,
          orig,
          moved: false,
          copied,
          calloutBoxOnly,
          shiftToggle,
          makePrimary,
          client: { x: e.clientX, y: e.clientY },
        };
        setGesture(g);
        gestureRef.current = g;
      } else {
        // maybe a link
        // link boxes are in points (fetched at scale 1)
        const link = links.find((l) => p.x >= l.x && p.x <= l.x + l.w && p.y >= l.y && p.y <= l.y + l.h);
        if (link) {
          void followLink(link);
          return;
        }
        // Smart arrow: empty page under a left press pans the sheet. Shift
        // keeps the old additive marquee, and the right button is the marquee
        // otherwise (above).
        if (!e.shiftKey) {
          startPan(p, e, true);
          return;
        }
        const g: Gesture = { kind: "rubber", start: p, cur: p };
        setGesture(g);
        gestureRef.current = g;
      }
      return;
    }

    if (tool === "lasso") {
      const g: Gesture = { kind: "lasso", start: p, cur: p, draftPoints: [p] };
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    // Freehand: the stroke is the drag itself, so there is nothing to snap to
    // and nothing to preview against — points simply accumulate until the
    // button comes back up. The highlighter is the same gesture in a broad,
    // translucent nib.
    if (INK_TOOLS.includes(tool)) {
      const g: Gesture = { kind: "ink", start: p, cur: p, draftPoints: [p] };
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    // Format Painter (Match Properties): the first click picks a markup's
    // formatting up, every click after stamps it on. It stays loaded until Esc
    // or another tool, so a whole sheet's worth of markups can be brought into
    // line one click each.
    if (tool === "match-props") {
      const hit = hitMarkup(p);
      // A click on bare page is a miss, not an instruction: the formatting stays
      // loaded, because losing it to a shaky click means going and finding the
      // source markup again.
      if (!hit) return;
      const ap = useAppStore.getState();
      const src = ap.matchSource;
      // Alt re-loads from whatever is under the pointer, so a second style can
      // be picked up without putting the brush down.
      if (!src || e.altKey) {
        ap.setMatchSource(appearanceOf(hit));
        setStatus(`Format Painter: picked up this ${TOOL_LABELS[hit.type] ?? hit.type} — click markups to apply it, Alt+click to pick up another, Esc to stop`);
      } else if (hit.locked) {
        setStatus("That markup is locked");
      } else {
        store.updateMarkups(doc.id, [hit.id], (m) => {
          const next = { ...m, ...src };
          // Whole-box formatting overrides inline bold/italic/underline/strikeout runs.
          if (m.runs) next.runs = runsWithout(m, ["bold", "italic", "underline", "strikethrough"]);
          const a = m.type === "textbox" && m.points.length ? shapeAspect(src.boxShape) : null;
          if (!a) return next;
          const w = m.width ?? 120;
          const h = m.height ?? 40;
          const nh = w * a;
          return { ...next, height: nh, points: [{ x: m.points[0].x, y: m.points[0].y + (h - nh) / 2 }] };
        });
        setStatus("Format Painter: formatting applied — keep clicking, Alt+click to pick up another, Esc to stop");
      }
      return;
    }

    if (tool === "eraser") {
      const hit = hitMarkup(p);
      if (hit && !hit.locked) store.deleteMarkups(doc.id, [hit.id]);
      const g: Gesture = { kind: "move", start: p, cur: p, before: doc.markups, orig: [] }; // erase-drag reuses move loop w/ empty orig
      (g as Gesture & { erasing?: boolean }).erasing = true;
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    // Snapshot supports both box drag and polygon click in one gesture:
    // press-drag-release captures a box immediately; a press-release without
    // dragging places the first polygon vertex, subsequent clicks add vertices,
    // and closing the polygon (clicking the start point, double-clicking, or
    // pressing Enter) captures everything encased inside it.
    if (tool === "snapshot") {
      const cur = gestureRef.current;
      if (cur && cur.kind === "multipoint" && cur.draftPoints && cur.draftPoints.length > 0) {
        const startPt = cur.draftPoints[0];
        if (cur.draftPoints.length >= 3 && Math.hypot(p.x - startPt.x, p.y - startPt.y) < 8 / scale) {
          lastPolyCloseRef.current = { at: performance.now(), pt: p };
          finishDraft(cur);
          return;
        }
        const prev = cur.draftPoints[cur.draftPoints.length - 1];
        const sp = e.shiftKey && prev ? constrainOrtho(prev, p) : p;
        const next: Gesture = { ...cur, cur: sp, draftPoints: [...cur.draftPoints, sp] };
        gestureRef.current = next;
        setGesture(next);
        updateSnapshotPolyStatus(next.draftPoints!, sp);
        return;
      }
      const closed = lastPolyCloseRef.current;
      if (closed && performance.now() - closed.at < 350 && Math.hypot(p.x - closed.pt.x, p.y - closed.pt.y) < 8 / scale) {
        return;
      }
      const g: Gesture = { kind: "draw", start: p, cur: p, client: { x: e.clientX, y: e.clientY } };
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    // Content tools drag out a region over the page. Capturing never places —
    // pasting is Ctrl+V — so dragging again simply replaces the capture. A
    // viewport is dragged out the same way, then named and scaled in a dialog.
    if (CONTENT_REGION_TOOLS.includes(tool) || tool === "viewport") {
      const g: Gesture = { kind: "draw", start: p, cur: p };
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    /**
     * Calibrate: click one end of a known distance, click the other.
     *
     * It was a press-drag-release, and it drew nothing while you dragged —
     * "calibrate" is not a markup type, so the preview renderer had no case for
     * it and returned null. You were asked to type the real length of a line you
     * had never seen. Now the line follows the cursor between the two clicks
     * with its length on the sheet in the status bar, so the number typed into
     * the dialog is a number about something visible.
     *
     * Click-click rather than press-drag for the same reason `measure-length`
     * is: a drag that never moved would calibrate the whole page against a
     * line of no length, and every measurement on the sheet after it.
     */
    if (tool === "calibrate") {
      // a frozen line belongs to a dialog that is still open: this click starts
      // a fresh one rather than answering for it
      const cur = gestureRef.current?.frozen ? undefined : gestureRef.current;
      const first = cur?.kind === "multipoint" ? cur.draftPoints?.[0] : undefined;
      // snapping both ends makes it easy to calibrate off the PDF's own dimension lines
      let sp = snap(p, new Set(), e.altKey, first);
      if (e.shiftKey && first) sp = constrainOrtho(first, sp);
      if (first) {
        const lenPts = Math.hypot(sp.x - first.x, sp.y - first.y);
        if (lenPts < 1) {
          setGesture(null);
          gestureRef.current = null;
          setStatus("Calibrate: those two points are on top of each other — click a known distance apart");
          return;
        }
        // frozen rather than cleared: the line stays under the dialog
        const done: Gesture = { ...(cur as Gesture), cur: sp, frozen: true };
        setGesture(done);
        gestureRef.current = done;
        calibrationLineDone(lenPts, [first, sp]);
        return;
      }
      const g: Gesture = { kind: "multipoint", start: sp, cur: sp, draftPoints: [sp] };
      setGesture(g);
      gestureRef.current = g;
      setStatus("Calibrate: drag or click to the far end of a distance you know · Shift locks to horizontal/vertical · Esc to cancel");
      return;
    }

    // AEC PDF behavior: if the user scrolled onto another unscaled page while
    // a scale-dependent measurement tool is already armed and clicks to measure,
    // prompt Set Scale once for this page before starting the measurement.
    if (!sketchMode && !gestureRef.current && SCALE_DEPENDENT_TOOLS.has(tool)) {
      const ap = useAppStore.getState();
      const key = `${doc.id}:${pageIndex}`;
      if (
        ap.dialog === "none" &&
        !ap.scalePrompted[key] &&
        !calibrationForPage(doc.calibrations, pageIndex) &&
        viewportsOn(doc.calibrations, pageIndex).length === 0
      ) {
        ap.markScalePrompted(key);
        openSetScaleDialog({ page: pageIndex, returnTool: tool });
        return;
      }
    }

    // Form authoring tools, Hyperlink, Redact, Legend all drag out a box
    if (FORM_AUTHOR_TOOLS[tool] || tool === "hyperlink" || tool === "redact" || tool === "legend") {
      const sp = snap(p, new Set(), e.altKey);
      const g: Gesture = { kind: "draw", start: sp, cur: sp, client: { x: e.clientX, y: e.clientY } };
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    if (tool === "file-attachment") {
      const input = document.createElement("input");
      input.type = "file";
      input.onchange = () => {
        const f = input.files?.[0];
        if (!f) return;
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result || "");
          const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;
          finishCreate("file-attachment", [p], {
            text: f.name,
            subject: `Attachment: ${f.name}`,
            width: 18,
            height: 18,
            attachment: { name: f.name, mime: f.type || "application/octet-stream", dataBase64: base64, size: f.size },
          });
          setStatus(`Attached file “${f.name}” (${Math.max(1, Math.round(f.size / 1024))} KB)`);
        };
        reader.readAsDataURL(f);
      };
      input.click();
      return;
    }

    // 3-point Witness-Line Dimension: 1st click = start, 2nd click = end, 3rd click = witness offset
    if (tool === "dimension") {
      const cur = gestureRef.current;
      const prev = cur?.kind === "multipoint" ? cur.draftPoints?.[cur.draftPoints.length - 1] : undefined;
      let sp = snap(p, new Set(), e.altKey, prev);
      if (e.shiftKey && prev && (cur?.draftPoints?.length ?? 0) === 1) sp = constrainOrtho(prev, sp);
      if (cur && cur.kind === "multipoint" && cur.draftPoints) {
        if (cur.draftPoints.length === 1) {
          const next: Gesture = { ...cur, cur: sp, draftPoints: [...cur.draftPoints, sp] };
          gestureRef.current = next;
          setGesture(next);
          setStatus("Dimension: click to set witness-line offset distance (or press Enter for inline)");
          return;
        }
        finishCreate("dimension", [cur.draftPoints[0], cur.draftPoints[1], sp]);
        gestureRef.current = null;
        setGesture(null);
        return;
      }
      const g: Gesture = { kind: "multipoint", start: sp, cur: sp, draftPoints: [sp] };
      gestureRef.current = g;
      setGesture(g);
      setStatus("Dimension: click the second endpoint · Shift locks ortho · Esc cancels");
      return;
    }

    if (tool === "dynamic-fill") {
      const ap = useAppStore.getState();
      if (ap.dynamicFillMode === "wall") {
        const sp = snap(p, new Set(), e.altKey);
        const g: Gesture = { kind: "draw", start: sp, cur: sp, dynamicWall: true };
        setGesture(g);
        gestureRef.current = g;
        return;
      }
      ap.addDynamicFillSeed({ page: pageIndex, x: p.x, y: p.y });
      setStatus("Dynamic Fill: seed poured — click more regions, draw Boundary Walls across doors, or click Create in the HUD");
      return;
    }

    if (tool === "measure-count") {
      const ap = useAppStore.getState();
      const resumeId = ap.resumeCountId;
      const existing = resumeId ? doc.markups.find((m) => m.id === resumeId && m.page === pageIndex && m.type === "measure-count" && !m.locked) : undefined;
      if (existing) {
        const nextPts = [...existing.points, p];
        store.updateMarkup(doc.id, existing.id, { points: nextPts, countIndex: nextPts.length });
        store.setSelection([existing.id]);
        setStatus(`Count (${existing.subject || "Count"}): ${nextPts.length} items — keep clicking to add, Esc to finish`);
      } else {
        const created = finishCreate("measure-count", [p]);
        ap.setResumeCountId(created.id);
        store.setSelection([created.id]);
        setStatus("Count started (1 item) — keep clicking to add to this grouped Count, Esc to finish");
      }
      return;
    }

    if (tool === "note") {
      // colors come from the note tool's defaults (seeded yellow) so they stay settable
      finishCreate("note", [p], { width: 16, height: 16 });
      return;
    }

    if (tool === "flag") {
      const sp = snap(p, new Set(), e.altKey);
      const d = toolProps("flag", useAppStore.getState().toolDefaults);
      const title = nextFlagTitle(doc.markups, doc.flags);
      const { h } = flagBoxSize({ text: title, fontSize: d.fontSize, bold: d.bold });
      // Anchor so the flagpole base pin lands exactly on the clicked/snapped point
      const created = finishCreate("flag", [{ x: sp.x - 1, y: sp.y - h }], {
        text: title,
        subject: d.subject || "Flag",
        flagDirection: "right",
      });
      useAppStore.getState().setSelectedFlagId(created.id);
      setStatus(`Placed linked flag “${title}” — double-click to edit properties`);
      return;
    }

    if (tool === "stamp") {
      // Bluebeam-style click OR click-and-drag placement:
      // - Click places the stamp centered at its natural size.
      // - Drag scales the stamp proportionally to the dragged box.
      const sp = snap(p, NO_EXCLUDE, e.altKey);
      const g: Gesture = { kind: "draw", start: sp, cur: sp, client: { x: e.clientX, y: e.clientY } };
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    if (tool === "area-cutout" || tool === "space") {
      const cur = gestureRef.current;
      const prev = cur?.kind === "multipoint" ? cur.draftPoints?.[cur.draftPoints.length - 1] : undefined;
      let sp = snap(p, new Set(), e.altKey, prev);
      if (e.shiftKey && prev) sp = constrainOrtho(prev, sp);
      if (cur && cur.kind === "multipoint" && cur.draftPoints) {
        const startPt = cur.draftPoints[0];
        if (cur.draftPoints.length >= 3 && Math.hypot(p.x - startPt.x, p.y - startPt.y) < 8 / scale) {
          finishDraft(cur);
          return;
        }
        cur.draftPoints = [...cur.draftPoints, sp];
        setGesture({ ...cur });
        return;
      }
      const g: Gesture = { kind: "multipoint", start: sp, cur: sp, draftPoints: [sp] };
      setGesture(g);
      gestureRef.current = g;
      setStatus(
        tool === "area-cutout"
          ? "Area Cutout: click vertices of the cutout hole · click start, double-click, or Enter to subtract"
          : "Space Zone: click vertices of the room/zone · click start, double-click, or Enter to finish",
      );
      return;
    }

    // Cloud / Cloud+ / Area / Volume support both box drag and polygon click in
    // one gesture: press-hold-drag draws a rectangle immediately on release;
    // click-release without dragging starts a multi-point polygon (clicking the
    // start point, double-clicking, or pressing Enter finishes it).
    if (tool === "cloud" || tool === "cloudplus" || tool === "measure-area" || tool === "measure-volume") {
      const cur = gestureRef.current;
      if (cur && cur.kind === "multipoint" && cur.draftPoints && cur.draftPoints.length > 0) {
        const startPt = cur.draftPoints[0];
        if (cur.draftPoints.length >= 3 && Math.hypot(p.x - startPt.x, p.y - startPt.y) < 8 / scale) {
          lastPolyCloseRef.current = { at: performance.now(), pt: p };
          finishDraft(cur);
          return;
        }
        const prev = cur.draftPoints[cur.draftPoints.length - 1];
        let sp = snap(p, new Set(), e.altKey, prev);
        if (e.shiftKey && prev) sp = constrainOrtho(prev, sp);
        const next: Gesture = { ...cur, cur: sp, draftPoints: [...cur.draftPoints, sp] };
        gestureRef.current = next;
        setGesture(next);
        return;
      }
      const closed = lastPolyCloseRef.current;
      if (closed && performance.now() - closed.at < 350 && Math.hypot(p.x - closed.pt.x, p.y - closed.pt.y) < 8 / scale) {
        return;
      }
      const sp = snap(p, new Set(), e.altKey);
      const g: Gesture = { kind: "draw", start: sp, cur: sp, client: { x: e.clientX, y: e.clientY } };
      setGesture(g);
      gestureRef.current = g;
      return;
    }

    if (MULTI_CLICK_TYPES.includes(tool as MarkupType) || tool === "arc") {
      const cur = gestureRef.current;
      const prev = cur?.kind === "multipoint" ? cur.draftPoints?.[cur.draftPoints.length - 1] : undefined;
      let sp = snap(p, new Set(), e.altKey, prev);
      if (e.shiftKey && prev) sp = constrainOrtho(prev, sp);
      if (cur && cur.kind === "multipoint" && cur.draftPoints) {
        // close polygon by clicking near start
        const startPt = cur.draftPoints[0];
        const closeTypes = ["polygon", "cloud", "cloudplus", "measure-area", "measure-volume", "measure-perimeter"];
        if (closeTypes.includes(tool) && cur.draftPoints.length >= 3 && Math.hypot(p.x - startPt.x, p.y - startPt.y) < 8 / scale) {
          finishDraft(cur);
          return;
        }
        cur.draftPoints = [...cur.draftPoints, sp];
        if ((tool === "measure-angle" || tool === "arc") && cur.draftPoints.length >= 3) {
          finishDraft(cur);
          return;
        }
        setGesture({ ...cur });
        return;
      }
      const g: Gesture = { kind: "multipoint", start: sp, cur: sp, draftPoints: [sp] };
      setGesture(g);
      gestureRef.current = g;
      setStatus("Click to add points · click the start point, double-click or press Enter to finish · Esc to cancel");
      return;
    }

    // Click-click tools: the line and single-length-measure tools always, plus
    // rectangle/ellipse while sketching to scale. Two clicks rather than
    // press-drag-release — which for the measure tool is the point: a drag that
    // never moved cannot fall back to a stand-in length, because a measurement
    // nobody drew is worse than no measurement.
    if ((SKETCH_CLICK_TYPES.includes(tool) && (sketchMode || tool === "line")) || tool === "callout" || tool === "measure-length") {
      const cur = gestureRef.current;
      const first = cur?.kind === "multipoint" ? cur.draftPoints?.[0] : undefined;
      let sp = snap(p, new Set(), e.altKey, first);
      if (e.shiftKey && first) sp = constrainOrtho(first, sp, tool === "rectangle" || tool === "ellipse");
      if (cur && cur.kind === "multipoint" && cur.draftPoints && cur.draftPoints.length === 1) {
        if (tool === "callout") {
          // first click is the leader tip, second is where the text box sits
          finishCreate("callout", [cur.draftPoints[0], sp], { width: 140, height: 40 });
        } else {
          finishCreate(tool as MarkupType, [cur.draftPoints[0], sp]);
        }
        setGesture(null);
        gestureRef.current = null;
        return;
      }
      const g: Gesture = { kind: "multipoint", start: sp, cur: sp, draftPoints: [sp] };
      setGesture(g);
      gestureRef.current = g;
      setStatus(
        tool === "callout"
          ? "Click where the text box should go · Esc to cancel"
          : sketchMode
            ? "Click the end point, or type a dimension and press Enter · Esc to cancel"
            : "Click the end point · Shift locks to horizontal/vertical · Esc to cancel",
      );
      return;
    }

    if (DRAG_BOX_TYPES.includes(tool as MarkupType) || DRAG_LINE_TYPES.includes(tool as MarkupType)) {
      const sp = snap(p, new Set(), e.altKey);
      const g: Gesture = { kind: "draw", start: sp, cur: sp };
      setGesture(g);
      gestureRef.current = g;
      return;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    let p = toPoint(e);
    pointerRef.current = { p, over: true };
    // the overlapping-markups list follows the pointer while Shift is held
    if (cycleRef.current && !gestureRef.current) refreshCycle(p, true);
    // status bar cursor coords
    setCursorStatus(p);
    if (contentEdit.onPointerMove(p, e)) return;
    const g = gestureRef.current;
    if (g?.frozen) return; // a finished calibration line, waiting on its dialog
    // Shift locks the gesture to the principal axes (a square for box tools),
    // measured from whatever the gesture is anchored on — except when Shift+dragging
    // a measurement label, where Shift initiated the free 360° reposition.
    if (g && e.shiftKey && g.kind !== "label") {
      const anchor = gestureAnchor(g);
      if (anchor) p = constrainOrtho(anchor, p, squareTool(g));
    }
    if (!g) {
      // Live preview for "Add leader…": keep the new leader attached to the
      // callout box and snapped to geometry as the cursor moves.
      if (pendingLeaderTarget) {
        setLeaderPos(snap(p, new Set([pendingLeaderTarget.id]), e.altKey));
        return;
      }
      // Drag the tool chest or stamp hover ghost along with the cursor
      if (tool === "place" || tool === "stamp") {
        setPlacePos(snap(p, NO_EXCLUDE, e.altKey));
        return;
      }
      // Preview the snap target under the cursor while a drawing tool is armed
      if (DRAWS_WITH_SNAP.has(tool)) showSnap(e.altKey ? null : findSnap(p, NO_EXCLUDE));
      else if (snapMark) showSnap(null);
      return;
    }
    g.cur = p;
    g.moved = true;
    if (g.client && !g.dragged && travelled(g, e)) g.dragged = true;
    const store = useDocStore.getState();

    if (g.kind === "pan" && g.panStart) {
      const scroller = containerRef.current?.closest(".viewport") as HTMLElement | null;
      if (scroller) {
        scroller.scrollLeft = g.panStart.left - (e.clientX - g.panStart.x);
        scroller.scrollTop = g.panStart.top - (e.clientY - g.panStart.y);
      }
      return;
    }

    if (g.kind === "move" && g.orig && g.orig.length > 0) {
      const eg = g as Gesture & { erasing?: boolean };
      if (eg.erasing) {
        const hit = hitMarkup(p);
        if (hit && !hit.locked) store.deleteMarkups(doc.id, [hit.id]);
        return;
      }
      if (g.calloutBoxOnly && g.orig.length === 1) {
        const o = g.orig[0];
        const box = calloutBox(o);
        const boxCorners = toWorldPoints(o, [
          { x: box.minX, y: box.minY },
          { x: box.maxX, y: box.minY },
          { x: box.maxX, y: box.maxY },
          { x: box.minX, y: box.maxY },
        ]);
        const { dx, dy } = snapMoveOffset(g.orig, p.x - g.start.x, p.y - g.start.y, e.altKey || e.shiftKey, boxCorners);
        stageDrag([translateCalloutBox(o, dx, dy)]);
        return;
      }
      // with ortho held the axis lock wins, so markup snapping stands down
      const { dx, dy } = snapMoveOffset(g.orig, p.x - g.start.x, p.y - g.start.y, e.altKey || e.shiftKey);
      stageDrag(g.orig.map((o) => translateMarkup(o, dx, dy)));
      return;
    }

    if (g.kind === "resize" && g.orig && g.orig.length > 1 && g.groupBox && g.groupGeom && g.handle) {
      const exclude = new Set(g.orig.map((m) => m.id));
      const toBox = resizeBBox(g.groupBox, g.handle, snap(p, exclude, e.altKey));
      const { from, to } = resizeGroupTarget(g.groupBox, g.groupGeom, toBox, g.handle, e.shiftKey);
      stageDrag(g.orig.map((o) => scaleGroupMarkup(o, from, to)));
      return;
    }

    if (g.kind === "resize" && g.orig && g.orig.length === 1 && g.handle) {
      const o = g.orig[0];
      // A snapshot, image, stamp or note is one anchor point plus width/height,
      // so its raw points are a *zero-sized* box: `scaleMarkup` then divided by
      // a width of 1 and every scale factor came out as the pointer's distance
      // from the anchor — one nudge of a handle blew a 200pt snapshot up to tens
      // of thousands of points. Shapes with real vertices are untouched.
      const from =
        o.points.length === 1 && o.width && o.height
          ? { minX: o.points[0].x, minY: o.points[0].y, maxX: o.points[0].x + o.width, maxY: o.points[0].y + o.height }
          : pointsBBox(o.points);
      // The handles are drawn inside the markup's rotation, so the pointer has
      // to come back out of it before it can be read as a corner of the
      // unrotated box the geometry is stored as.
      if (o.type === "callout") {
        // a callout's handles are on its text box; the leaders stay where they point
        const box = calloutBox(o);
        const to = resizeBBox(box, g.handle, toLocalPoint(o, snap(p, new Set([o.id]), e.altKey)));
        const width = Math.max(24, to.maxX - to.minX);
        const minX = g.handle.includes("w") ? to.maxX - width : to.minX;
        stageDrag([{ ...o, points: [...o.points.slice(0, -1), { x: minX, y: to.minY }], width, height: Math.max(12, to.maxY - to.minY) }]);
        return;
      }
      let to = resizeBBox(from, g.handle, toLocalPoint(o, snap(p, new Set([o.id]), e.altKey)));
      // A placed picture keeps its proportions on a corner drag; Shift distorts.
      if (PICTURE_TYPES.has(o.type) && g.handle.length === 2 && !e.shiftKey) to = lockAspect(from, to, g.handle);
      // a shaped text box is held to its shape's proportions, every handle
      const shapeA = o.type === "textbox" ? shapeAspect(o.boxShape) : null;
      if (shapeA) to = lockShape(to, g.handle, shapeA);
      const updated = scaleMarkup(o, from, to);
      stageDrag([{ ...o, points: updated.points, width: updated.width, height: updated.height }]);
      return;
    }

    if (g.kind === "rotate" && g.orig && g.orig.length > 1 && g.groupBox) {
      const bb = g.groupBox;
      const center = { x: (bb.minX + bb.maxX) / 2, y: (bb.minY + bb.maxY) / 2 };
      const raw = (Math.atan2(p.y - center.y, p.x - center.x) * 180) / Math.PI + 90;
      const step = e.shiftKey ? 15 : 1;
      const deltaDeg = Math.round(raw / step) * step;
      g.groupAngle = deltaDeg;
      stageDrag(g.orig.map((o) => rotateGroupMarkup(o, center, deltaDeg)));
      return;
    }

    if (g.kind === "rotate" && g.orig && g.orig.length === 1) {
      const o = g.orig[0];
      // `rotationCenter`, not the centre of the padded bounding box: the two
      // agree on a rectangle and disagree on everything else, and the renderer
      // turns about the first — so measuring the angle about the second made a
      // polygon swing away from the cursor as it was dragged.
      const { x: cx, y: cy } = rotationCenter(o);
      const ang = (Math.atan2(p.y - cy, p.x - cx) * 180) / Math.PI + 90;
      stageDrag([{ ...o, rotation: Math.round(ang / (e.shiftKey ? 15 : 1)) * (e.shiftKey ? 15 : 1) }]);
      return;
    }

    if (g.kind === "vertex" && g.vertexId != null && g.vertexIndex != null) {
      // The handles are drawn inside the markup's rotation and its nodes are
      // stored without it, so the pointer comes back out of the turn before it
      // is written to one — and the ortho lock, which holds the node in line
      // with its neighbour, is measured in that same unturned space.
      const owner = pageMarkups.find((x) => x.id === g.vertexId);
      let sp = snap(p, new Set([g.vertexId]), e.altKey);
      if (owner) sp = toLocalPoint(owner, sp);
      const anchor = gestureAnchor(g);
      if (e.shiftKey && anchor) sp = constrainOrtho(anchor, sp); // snap must not break the lock
      const m = liveMarkup(g.vertexId);
      if (!m) return;
      if (g.leaderIndex != null) {
        const leaders = (m.leaders ?? []).map((l, i) => (i === g.leaderIndex ? l.map((q, j) => (j === g.vertexIndex ? sp : q)) : l));
        stageDrag([{ ...m, leaders }]);
      } else {
        const pts = [...m.points];
        pts[g.vertexIndex!] = sp;
        stageDrag([{ ...m, points: pts }]);
      }
      return;
    }

    if (g.kind === "curve" && g.vertexId != null && g.curveEdge != null) {
      const owner = pageMarkups.find((x) => x.id === g.vertexId);
      const sp = owner ? toLocalPoint(owner, snap(p, new Set([g.vertexId]), e.altKey)) : p;
      const m = liveMarkup(g.vertexId);
      if (!m) return;
      stageDrag([{ ...m, curves: { ...(m.curves ?? {}), [g.curveEdge]: sp } }]);
      return;
    }

    if (g.kind === "label" && g.vertexId != null) {
      const owner = pageMarkups.find((x) => x.id === g.vertexId);
      const sp = owner ? toLocalPoint(owner, p) : p;
      const off = g.labelGrabOffset ?? { x: 0, y: 0 };
      const m = liveMarkup(g.vertexId);
      if (!m) return;
      stageDrag([{ ...m, labelPos: { x: sp.x - off.x, y: sp.y - off.y } }]);
      return;
    }

    if (g.kind === "lasso" && g.draftPoints) {
      g.draftPoints = [...g.draftPoints, p];
      setGesture({ ...g });
      return;
    }

    if (g.kind === "ink" && g.draftPoints) {
      // Shift locks the stroke to a page axis, from wherever it was pressed.
      if (e.shiftKey) {
        if (g.shiftBase == null) g.shiftBase = g.draftPoints.length;
        const anchor = g.draftPoints[g.shiftBase - 1];
        const locked = constrainOrtho(anchor, p);
        // everything after the anchor is the straight run, so it stays one
        // segment however far the pointer wanders while Shift is down
        g.draftPoints = [...g.draftPoints.slice(0, g.shiftBase), locked];
        g.cur = locked;
        setGesture({ ...g });
        return;
      }
      g.shiftBase = undefined; // released: carry on freehand from the straight run's end
      // Thinned as it is captured, by distance on screen — see core/ink.ts. A
      // point that adds nothing visible still costs bytes in the file and an
      // operator in every appearance stream.
      const last = g.draftPoints[g.draftPoints.length - 1];
      if (!inkShouldAppend(last, p, scale)) return;
      g.draftPoints = [...g.draftPoints, p];
      g.cur = p;
      setGesture({ ...g });
      return;
    }

    if (g.kind === "rubber") {
      setStatus(
        rubberMode(g.start, p) === "window"
          ? "Window select — only markups fully inside the box (drag left for crossing)"
          : "Crossing select — every markup the box touches (drag right for window)",
      );
      setGesture({ ...g });
      return;
    }

    // Drafts preview against the snapped position so the rubber band lands where
    // the click will actually place the point.
    if (g.kind === "draw" || g.kind === "multipoint") {
      g.cur = snap(p, NO_EXCLUDE, e.altKey, gestureAnchor(g));
      if (tool === "calibrate" && g.kind === "multipoint" && g.draftPoints?.length) {
        calibrateStatus(g.draftPoints[0], g.cur);
      } else if (tool === "snapshot" && g.kind === "multipoint" && g.draftPoints?.length) {
        updateSnapshotPolyStatus(g.draftPoints, g.cur);
      } else if (sketchMode && g.kind === "multipoint" && g.draftPoints?.length && isSketchTool(tool)) {
        const last = g.draftPoints[g.draftPoints.length - 1];
        const ppu = sketchPpu(doc.calibrations, pageIndex, g.draftPoints[0]);
        setStatus(formatSketchDraftStatus(tool, last, g.cur, ppu, resolveSketchUnit(sketchUnit, prefs), prefs.precision));
      } else if (g.kind === "draw" && g.dragged && (tool === "measure-area" || tool === "measure-volume")) {
        const cal = calibrationAt(doc.calibrations, pageIndex, g.start);
        const wIn = segmentToRealInches(g.start, { x: g.cur.x, y: g.start.y }, cal);
        const hIn = segmentToRealInches(g.start, { x: g.start.x, y: g.cur.y }, cal);
        const areaText = cal
          ? formatArea(wIn * hIn, prefs)
          : `${Math.round(Math.abs(g.cur.x - g.start.x) * Math.abs(g.cur.y - g.start.y))} pt²`;
        setStatus(
          `${tool === "measure-volume" ? "Volume" : "Area"} box: ${formatLength(wIn, prefs, cal)} × ${formatLength(hIn, prefs, cal)} = ${areaText} · release to place (Shift for square)`,
        );
      }
    }
    setGesture({ ...g });
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (contentEdit.onPointerUp(toPoint(e), e)) return;
    const g = gestureRef.current;
    if (!g) return;
    const store = useDocStore.getState();
    const p = toPoint(e);

    /**
     * Calibrate finishes on the release of a drag as well as on a second click,
     * because that is how a line is drawn everywhere else in the app and it is
     * what the hand does first. A press that never travelled is still the first
     * click of a click-click — the draft stays up waiting for the far end — so
     * neither way of drawing it can set a scale off a line of no length.
     */
    if (tool === "calibrate" && g.kind === "multipoint" && !g.frozen && g.draftPoints?.length === 1) {
      const first = g.draftPoints[0];
      const end = g.cur; // already snapped and ortho-locked by the move handler
      const lenPts = Math.hypot(end.x - first.x, end.y - first.y);
      if (g.moved && lenPts * scale >= 6) {
        // frozen rather than cleared: the line stays under the dialog
        const done: Gesture = { ...g, cur: end, frozen: true };
        setGesture(done);
        gestureRef.current = done;
        showSnap(null);
        calibrationLineDone(lenPts, [first, end]);
      }
      return;
    }

    // Multi-click drafts (polygon/polyline/cloud/measure tools) persist across
    // clicks: pointer-up must NOT end the gesture. It is finished by clicking
    // near the start point, double-click, or Enter — and cancelled with Esc.
    if (g.kind === "multipoint") return;

    gestureRef.current = null;
    setGesture(null);
    showSnap(null);

    if (g.kind === "pan") {
      // a press on empty page that never travelled was a click: deselect
      if (g.clickClears && !travelled(g, e)) store.setSelection([]);
      return;
    }

    if (g.kind === "rubber" && g.rightButton && !travelled(g, e)) {
      // a right-click, not a right-drag: the menu it would have opened
      showContextMenu(e.clientX, e.clientY, p, e.shiftKey, e.altKey);
      return;
    }

    if (g.kind === "move") {
      const eg = g as Gesture & { erasing?: boolean };
      if (eg.erasing) return;
      if (g.shiftToggle && !g.copied && !travelled(g, e)) {
        // drop any sub-slop wobble rather than writing it
        cancelAnimationFrame(dragRaf.current);
        dragRaf.current = 0;
        dragRef.current = null;
        setDragPreview(null);
        const drop = new Set(g.shiftToggle);
        store.setSelection(useDocStore.getState().selection.filter((x) => !drop.has(x)));
        return;
      }
      if (g.makePrimary && !g.copied && !travelled(g, e)) {
        // Plain click on an already-selected secondary markup/group: make it the
        // primary (gold) alignment & sizing anchor without dropping the selection.
        cancelAnimationFrame(dragRaf.current);
        dragRaf.current = 0;
        dragRef.current = null;
        setDragPreview(null);
        const curSel = useDocStore.getState().selection;
        const nextSel = promoteSelectionPrimary(doc.markups, curSel, g.makePrimary);
        if (nextSel !== curSel) {
          store.setSelection(nextSel);
          setStatus("Primary alignment anchor set (gold outline) — click an Alignment tool to align other markups to it");
        }
        return;
      }
      flushDrag();
      if ((g.moved || g.copied) && g.before) store.commitGesture(doc.id, g.before);
      return;
    }
    if (g.kind === "resize" || g.kind === "rotate" || g.kind === "vertex" || g.kind === "curve" || g.kind === "label") {
      flushDrag();
      if (g.before) store.commitGesture(doc.id, g.before);
      return;
    }

    if (g.kind === "rubber") {
      const rect = {
        minX: Math.min(g.start.x, p.x),
        minY: Math.min(g.start.y, p.y),
        maxX: Math.max(g.start.x, p.x),
        maxY: Math.max(g.start.y, p.y),
      };
      if (rect.maxX - rect.minX > 2 || rect.maxY - rect.minY > 2) {
        // Crossing detection: dragging right picks up only what is wholly
        // inside the box; dragging left picks up anything it touches.
        // Grouped markups are tested as one atomic object.
        const mode = rubberMode(g.start, p);
        const ids = marqueeSelectIds(pageMarkups, rect, mode);
        const next = e.shiftKey ? [...new Set([...selection, ...ids])] : ids;
        store.setSelection(next);
        const unitCount = arrangeCapabilities(doc.markups, next).unitCount;
        setStatus(
          ids.length === 0
            ? `${mode === "window" ? "Window" : "Crossing"} select — nothing ${mode === "window" ? "fully inside" : "touched"}`
            : `${mode === "window" ? "Window" : "Crossing"} select — ${ids.length} markup${ids.length === 1 ? "" : "s"} selected` +
                (unitCount >= 2 ? " · click any selected markup to set it as the gold alignment anchor" : ""),
        );
      }
      return;
    }

    if (g.kind === "ink" && g.draftPoints) {
      // The release point always joins the stroke, however small the last step:
      // it is where the hand actually stopped, and dropping it visibly shortens
      // a quick flick. Under an ortho lock it joins as the *constrained* point,
      // or letting go would put a kink in the straight run at the last instant.
      let pts: Point[];
      if (e.shiftKey && g.shiftBase != null && g.shiftBase >= 1) {
        pts = [...g.draftPoints.slice(0, g.shiftBase), constrainOrtho(g.draftPoints[g.shiftBase - 1], p)];
      } else {
        pts = inkShouldAppend(g.draftPoints[g.draftPoints.length - 1], p, scale) ? [...g.draftPoints, p] : g.draftPoints;
      }
      const inkType = (tool === "highlighter" ? "highlighter" : "pen") as MarkupType;
      const what = inkType === "highlighter" ? "Highlighter" : "Pen";
      finishCreate(inkType, pts);
      // A click that never moved is a dot, which is a legitimate mark — but it
      // is also what an accidental click on the page looks like, so say what
      // happened rather than leaving a speck behind silently.
      if (pts.length === 1) setStatus(`${what}: a dot — hold the mouse down and drag to draw`);
      else setStatus(`${what} stroke drawn (${pts.length} points) — hold Shift while drawing to lock to a page axis; Esc for the Select tool`);
      return;
    }

    if (g.kind === "lasso" && g.draftPoints) {
      const poly = g.draftPoints;
      if (poly.length > 2) {
        // the centre of rotation is the one point turning the shape does not
        // move, so a lasso means the same thing however a markup is turned;
        // grouped markups come along as one unit
        const ids = lassoSelectIds(pageMarkups, poly, pointInPoly);
        store.setSelection(ids);
      }
      return;
    }

    if (g.kind === "draw") {
      const a = g.start;
      let b = snap(p, new Set(), e.altKey);
      if (e.shiftKey) b = constrainOrtho(a, b, squareTool(g));
      const w = Math.abs(b.x - a.x);
      const h = Math.abs(b.y - a.y);
      const tiny = w < 3 && h < 3;
      const t = tool;
      if (g.regionPick) {
        const req = useAppStore.getState().pendingRegionPick;
        useAppStore.getState().cancelRegionPick();
        if (req && w >= 4 && h >= 4) {
          req.onPicked(pageIndex, { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w, h });
        }
        return;
      }
      if (g.dynamicWall) {
        if (Math.hypot(b.x - a.x, b.y - a.y) >= 2) {
          useAppStore.getState().addDynamicFillWall({ page: pageIndex, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
          setStatus("Dynamic Fill: temporary boundary wall placed");
        }
        return;
      }
      if (FORM_AUTHOR_TOOLS[t]) {
        const kind = FORM_AUTHOR_TOOLS[t];
        const box = {
          x: Math.min(a.x, b.x),
          y: Math.min(a.y, b.y),
          w: tiny ? (kind === "checkbox" ? 16 : 140) : Math.max(12, w),
          h: tiny ? (kind === "checkbox" ? 16 : 22) : Math.max(12, h),
        };
        const count = doc.formFields.length + 1;
        void askText({
          title: `New ${kind} form field`,
          message: "Field name:",
          initial: `${kind}_${count}`,
          confirmLabel: "Create Field",
        }).then((name) => {
          if (!name?.trim()) return;
          const field: PdfFormField = {
            id: uid(),
            name: name.trim(),
            kind,
            page: pageIndex,
            rect: box,
            value: "",
            checked: false,
            options: kind === "dropdown" ? ["Option 1", "Option 2", "Option 3"] : undefined,
            fontSize: 11,
            isNew: true,
          };
          const cur = useDocStore.getState().docs.find((d) => d.id === doc.id);
          if (!cur) return;
          useDocStore.getState().updateDoc(doc.id, { formFields: [...cur.formFields, field], dirty: true });
          if (!useAppStore.getState().preferences.reuseTools) useAppStore.getState().setTool("select");
          setStatus(`Created form field “${field.name}” — File → Save embeds it into the PDF`);
        });
        return;
      }
      if (t === "hyperlink") {
        const box = tiny ? [a, { x: a.x + 90, y: a.y + 24 }] : [a, b];
        void askText({
          title: "Create Hyperlink",
          message: "Destination — enter a page number (e.g. 3), Space name (space:Kitchen), file path (file:/path.pdf), or URL (https://…):",
          initial: String(Math.min(doc.numPages, pageIndex + 2)),
          confirmLabel: "Create Link",
        }).then((raw) => {
          if (!raw?.trim()) return;
          const v = raw.trim();
          let hyperlink: NonNullable<Markup["hyperlink"]>;
          if (/^https?:\/\//i.test(v)) {
            hyperlink = { kind: "url", url: v, label: v };
          } else if (/^space:/i.test(v)) {
            const sn = v.slice(6).trim();
            const found = allSpacesOf(doc.spaces, doc.markups).find((s) => s.name.toLowerCase() === sn.toLowerCase());
            hyperlink = { kind: "space", spaceId: found?.id ?? sn, label: sn };
          } else if (/^file:/i.test(v)) {
            const fp = v.slice(5).trim();
            hyperlink = { kind: "file", path: fp, label: fp };
          } else {
            const pn = Math.max(1, Math.min(doc.numPages, parseInt(v, 10) || 1));
            hyperlink = { kind: "page", page: pn - 1, label: `Page ${pn}` };
          }
          finishCreate("hyperlink", box, { text: hyperlink.label ?? v, subject: `Link → ${hyperlink.label ?? v}`, hyperlink });
        });
        return;
      }
      if (t === "stamp") {
        if (e.type === "pointercancel") return;
        const ap = useAppStore.getState();
        const tpl = resolveLastStamp(ap.customStamps, ap.lastStampId, ap.pendingStampTemplate, ap.pendingStamp);
        const draggedBox = g.dragged && (w >= 10 || h >= 10);
        void resolveStampForPlacement(
          tpl,
          {
            user: prefs.author,
            fileName: doc.name,
            filePath: doc.path,
            page: pageIndex + 1,
            totalPages: doc.numPages,
          },
          prefs,
        ).then((resolved) => {
          if (!resolved) return;
          let x: number;
          let y: number;
          let placeW = resolved.width;
          let placeH = resolved.height;
          if (draggedBox) {
            const aspect = resolved.height / Math.max(1, resolved.width);
            if (e.shiftKey) {
              placeW = Math.max(16, w);
              placeH = Math.max(12, h);
            } else {
              // Fit proportionally inside the dragged rect (Bluebeam default)
              if (w * aspect <= h || h < 8) {
                placeW = Math.max(16, w);
                placeH = Math.max(12, placeW * aspect);
              } else {
                placeH = Math.max(12, h);
                placeW = Math.max(16, placeH / aspect);
              }
            }
            x = Math.min(a.x, b.x);
            y = Math.min(a.y, b.y);
          } else {
            x = a.x - placeW / 2;
            y = a.y - placeH / 2;
          }
          finishCreate("stamp", [{ x, y }], {
            text: resolved.text,
            subject: resolved.subject,
            author: resolved.author || prefs.author,
            color: resolved.color,
            fillColor: resolved.fillColor,
            opacity: resolved.opacity,
            blendMode: resolved.blendMode,
            imageData: resolved.imageData,
            stampName: resolved.stampName,
            stampTemplateId: resolved.stampTemplateId,
            width: Math.round(placeW * 10) / 10,
            height: Math.round(placeH * 10) / 10,
          });
          useAppStore.getState().setLastStampId(tpl.id);
        });
        return;
      }
      if (t === "redact") {
        if (tiny) return;
        finishCreate("redact", [a, b], {
          subject: "Redaction",
          text: "REDACTED",
          redaction: { overlayText: "REDACTED", fillColor: "#000000", textColor: "#ffffff" },
        });
        setStatus("Marked for redaction — use Document → Apply Redactions to permanently scrub underlying content");
        return;
      }
      if (t === "legend") {
        const box = tiny ? [a, { x: a.x + 260, y: a.y + 120 }] : [a, b];
        finishCreate("legend", box, {
          subject: "Legend",
          text: "Markup Legend",
          legendConfig: { title: "Markup Legend", scope: "page", columns: ["symbol", "subject", "count", "length", "area", "volume"] },
        });
        return;
      }
      if (t === "cloud" || t === "cloudplus" || t === "measure-area" || t === "measure-volume") {
        // Click without dragging past CLICK_SLOP_PX: start a polygon at that
        // point. A real press-hold-drag creates a rectangle immediately (and
        // dragging out then back to zero size cancels cleanly).
        if (!g.dragged && !travelled(g, e)) {
          if (e.type !== "pointercancel") {
            const polyG: Gesture = { kind: "multipoint", start: a, cur: p, draftPoints: [a] };
            gestureRef.current = polyG;
            setGesture(polyG);
            setStatus("Click to add points · click the start point, double-click or press Enter to finish · Esc to cancel");
          }
          return;
        }
        if (w < 2 || h < 2) return;
        finishCreate(t, boxPolygon(a, b));
        return;
      }
      if (t === "snapshot") {
        // Click without dragging past CLICK_SLOP_PX: start a polygon snapshot at
        // that point. A real drag captures the box immediately (and dragging out
        // and back to zero size cancels cleanly without starting a polygon).
        if (!g.dragged && !travelled(g, e)) {
          if (e.type !== "pointercancel") {
            const polyG: Gesture = { kind: "multipoint", start: a, cur: p, draftPoints: [a] };
            gestureRef.current = polyG;
            setGesture(polyG);
            updateSnapshotPolyStatus(polyG.draftPoints!, p);
          }
          return;
        }
        if (w < 0.5 || h < 0.5) return;
        const region = { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
        void captureSnapshot(doc.id, pageIndex, region);
        if (!useAppStore.getState().preferences.reuseTools) useAppStore.getState().setTool("select");
        return;
      }
      if (CONTENT_REGION_TOOLS.includes(t)) {
        if (tiny) return;
        const region = { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
        void runContentTool(t, doc.id, pageIndex, region);
        if (!useAppStore.getState().preferences.reuseTools) useAppStore.getState().setTool("select");
        return;
      }
      if (t === "viewport") {
        if (tiny) return;
        const rect = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w, h };
        const n = doc.calibrations.filter((c) => c.viewport).length + 1;
        const app = useAppStore.getState();
        app.setTool("select");
        app.openDialog("viewport", draftFor(doc.id, pageIndex, rect, undefined, `Viewport ${n}`));
        return;
      }
      if (t === "image") {
        const box = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: tiny ? 150 : w, h: tiny ? 100 : h };
        pickImageFile((dataUrl, iw, ih) => {
          const ratio = ih / Math.max(1, iw);
          finishCreate("image", [{ x: box.x, y: box.y }], { imageData: dataUrl, width: box.w, height: tiny ? box.w * ratio : box.h });
        });
        return;
      }
      if (t === "textbox") {
        const shape = toolProps("textbox", useAppStore.getState().toolDefaults).boxShape;
        const r = shapeAspect(shape);
        if (r) {
          // a shape keeps its proportions; a click places a 100pt-wide one
          const box = tiny ? { x: a.x, y: a.y, w: 100, h: 100 * r } : dragTextBox(a, b, shape);
          finishCreate("textbox", [{ x: box.x, y: box.y }], { width: box.w, height: box.h });
        } else {
          finishCreate("textbox", [{ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y) }], { width: tiny ? 160 : w, height: tiny ? 40 : Math.max(h, 24) });
        }
        return;
      }
      if (t === "callout") {
        finishCreate("callout", [a, b], { width: 140, height: 40 });
        return;
      }
      if (t === "highlight") {
        finishCreate("highlight", [a, tiny ? { x: a.x + 60, y: a.y + 12 } : b]);
        return;
      }
      if (DRAG_BOX_TYPES.includes(t as MarkupType)) {
        finishCreate(t as MarkupType, [a, tiny ? { x: a.x + 80, y: a.y + 60 } : b]);
        return;
      }
      if (DRAG_LINE_TYPES.includes(t as MarkupType)) {
        finishCreate(t as MarkupType, [a, tiny ? { x: a.x + 80, y: a.y } : b]);
        return;
      }
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    // double-clicking a text run opens it for retyping
    if (contentEdit.onDoubleClick(toPoint(e as unknown as React.PointerEvent), e)) return;
    const g = gestureRef.current;
    if (g && g.kind === "multipoint") {
      // remove duplicate click point then finish
      if (g.draftPoints && g.draftPoints.length > 1) g.draftPoints = g.draftPoints.slice(0, -1);
      lastPolyCloseRef.current = { at: performance.now(), pt: toPoint(e as unknown as React.PointerEvent) };
      finishDraft(g);
      return;
    }
    const p = toPoint(e as unknown as React.PointerEvent);
    const hit = hitMeasurementLabelAt(p, true) ?? hitMarkup(p, true);
    if (!hit) {
      setVertexEditId(null);
      return;
    }
    const activateHyperlink = (m: Markup) => {
      const h = m.hyperlink;
      if (!h) return;
      if ((h.kind === "page" || h.kind === "view") && h.page != null) {
        onNavigate(h.page);
        if (h.kind === "view" && h.zoom && Number.isFinite(h.zoom)) {
          useDocStore.getState().updateDoc(doc.id, { zoom: Math.max(0.1, Math.min(8, h.zoom)), fitMode: "custom" });
        }
        setStatus(`Jumped to page ${h.page + 1}`);
      } else if (h.kind === "space" && (h.spaceId || h.label)) {
        const sp = allSpacesOf(doc.spaces, doc.markups).find(
          (s) => s.id === h.spaceId || s.name.toLowerCase() === (h.label ?? h.spaceId ?? "").toLowerCase(),
        );
        if (sp) {
          onNavigate(sp.page);
          setStatus(`Jumped to Space “${sp.name}”`);
        }
      } else if (h.kind === "url" && h.url) {
        void followLink({ x: 0, y: 0, w: 0, h: 0, url: h.url });
      } else if (h.kind === "file" && h.path) {
        if (isTauri) {
          void openPath(h.path).catch((err) => setStatus(`Could not open ${h.path}: ${err}`));
        } else {
          setStatus(`File link: ${h.path}`);
        }
      }
    };
    const downloadAttachment = (m: Markup) => {
      if (!m.attachment?.dataBase64) {
        setStatus("Attachment has no embedded bytes");
        return;
      }
      const bin = atob(m.attachment.dataBase64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const blob = new Blob([arr], { type: m.attachment.mime || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = m.attachment.name || "attachment";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setStatus(`Downloaded attachment “${m.attachment.name}”`);
    };
    if (hit.type === "hyperlink" && hit.hyperlink) {
      activateHyperlink(hit);
      return;
    }
    if (hit.type === "file-attachment" && hit.attachment) {
      downloadAttachment(hit);
      return;
    }
    if (hit.type === "flag") {
      useDocStore.getState().setSelection([hit.id]);
      useAppStore.getState().setSelectedFlagId(hit.id);
      useAppStore.getState().openDialog("flagProperties", { flagId: hit.id });
      return;
    }
    if (hit.type === "textbox" || hit.type === "callout" || hit.type === "note" || hit.type === "cloudplus") {
      useDocStore.getState().setSelection([hit.id]);
      if (hit.type === "cloudplus" && hit.calloutBox) {
        const cb = hit.calloutBox;
        setTextEdit({ id: hit.id, x: cb.x * scale, y: cb.y * scale, w: cb.w * scale, h: cb.h * scale, value: hit.text ?? "" });
      } else {
        openTextEditor(hit);
      }
      return;
    }
    if ((hit.type === "measure-length" || hit.type === "dimension" || hit.type === "measure-radius") && !hit.locked && hit.points.length >= 2) {
      useDocStore.getState().setSelection([hit.id]);
      openLengthEditor(hit);
      return;
    }
    if (VERTEX_EDIT_TYPES.includes(hit.type)) {
      setVertexEditId(hit.id);
      useDocStore.getState().setSelection([hit.id]);
    }
  };

  /** Moved far enough on screen to be a drag rather than a click. */
  const travelled = (g: Gesture, e: React.PointerEvent) =>
    !g.client || Math.hypot(e.clientX - g.client.x, e.clientY - g.client.y) > CLICK_SLOP_PX;

  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    // Under the smart arrow a right press may still become a marquee, so the
    // menu waits for the release (`onPointerUp`). The event itself arrives on
    // press on Linux and macOS and after release on Windows; either way it is
    // the one belonging to that press, and is swallowed once.
    if (rightPressAt.current && performance.now() - rightPressAt.current < 5000) {
      rightPressAt.current = 0;
      return;
    }
    showContextMenu(e.clientX, e.clientY, toPoint(e as unknown as React.PointerEvent), e.shiftKey, e.altKey);
  };

  const showContextMenu = (clientX: number, clientY: number, p: Point, shiftKey: boolean, altKey = false) => {
    const e = { clientX, clientY, shiftKey };
    const hit = hitMarkup(p, !altKey);
    const store = useDocStore.getState();
    const cm = useContextMenu.getState();
    // Shift+right-click removes the nearest node of a polygon-type markup
    if (e.shiftKey && hit && !hit.locked && VERTEX_EDIT_TYPES.includes(hit.type)) {
      if (removeNodeNear(hit, p)) return;
    }
    if (hit) {
      const visible = (x: Markup) => x.page === pageIndex && layerVisible(doc, x.layer);
      if (altKey) store.setSelection([hit.id]);
      else if (!store.selection.includes(hit.id)) store.setSelection(groupIdsFor(doc.markups, hit, visible));
      cm.show(e.clientX, e.clientY, markupMenuItems(hit, p));
    } else {
      cm.show(e.clientX, e.clientY, pageMenuItems(p));
    }
  };

  /**
   * Copy out of the text overlay. Only reached in a browser — WebKitGTK never
   * delivers a `copy` event outside an editable element, which is why Ctrl+C
   * has a Tauri path of its own in App.tsx.
   */
  const onTextCopy = (e: React.ClipboardEvent) => {
    const text = selectedPageText();
    if (!text) return;
    e.clipboardData.setData("text/plain", text);
    e.preventDefault();
  };

  /**
   * Right-click in the text overlay. The selected text is read *now*, not in
   * the click handler: pressing the menu takes the selection with it.
   */
  const onTextContextMenu = (e: React.MouseEvent) => {
    const text = selectedPageText();
    if (!text) {
      onContextMenu(e); // nothing selected — the ordinary page menu still applies
      return;
    }
    e.preventDefault();
    useContextMenu.getState().show(e.clientX, e.clientY, [
      { label: "Copy text", shortcut: "Ctrl+C", onClick: () => void copyTextToClipboard(text) },
    ]);
  };

  /** The paste flavours, shared by both context menus. */
  const pasteItems = (at: Point) => {
    const store = useDocStore.getState();
    const empty = !store.hasClipboard();
    const snap = snapshotClip();
    // Which clipboard the shortcuts would use, so the labelled accelerators are
    // not a lie: Ctrl+V and Ctrl+Shift+V both follow the most recent copy.
    const snapActive = !!snap && lastCopyKind() === "snapshot";
    const size = snap ? ` (${Math.round(snap.width)}×${Math.round(snap.height)} pt)` : "";
    return [
      {
        // Never disabled when it is not a capture: the OS clipboard may hold
        // text or an image, and whether it does cannot be known without asking
        // for it, which only the click itself is allowed to do.
        label: snapActive ? `Paste snapshot here${size}` : "Paste here",
        shortcut: "Ctrl+V",
        disabled: false,
        onClick: () => (snapActive ? placeSnapshot(doc.id, pageIndex, at) : void pasteFromOs({ page: pageIndex, point: at })),
      },
      {
        // For a capture, "in place" is the region it was cut from — the same
        // coordinates on whatever page this is, which is how a detail is carried
        // onto the matching spot of another sheet or another revision.
        label: snapActive ? "Paste snapshot in place" : "Paste in place",
        shortcut: "Ctrl+Shift+V",
        disabled: snapActive ? false : empty,
        onClick: () => (snapActive ? placeSnapshotInPlace(doc.id, pageIndex) : store.pasteInPlace()),
      },
      { label: "Paste to pages…", disabled: empty, onClick: () => useAppStore.getState().openDialog("pasteToPages") },
      // Explicit entries for the *other* clipboard, so a capture stays reachable
      // after a markup copy has taken the shortcuts away from it — and so there
      // is some visible sign that one is still held.
      ...(snap && !snapActive
        ? [
            { label: `Paste snapshot here${size}`, onClick: () => placeSnapshot(doc.id, pageIndex, at) },
            { label: "Paste snapshot in place", onClick: () => placeSnapshotInPlace(doc.id, pageIndex) },
          ]
        : []),
    ];
  };

  const markupMenuItems = (m: Markup, at: Point) => {
    const store = useDocStore.getState();
    const tc = useToolChest.getState();
    // Read live selection from the store: `showContextMenu` may have just selected
    // the clicked markup or its whole group on this very right-click.
    const curSel = store.selection;
    const targets = curSel.includes(m.id) ? curSel : [m.id];
    const targetSet = new Set(targets);
    const arrangeCaps = arrangeCapabilities(doc.markups, targets);
    const promotedFromHit = promoteSelectionPrimary(doc.markups, targets, [m.id]);
    const hitIsPrimary = arrangeCaps.unitCount >= 2 && promotedFromHit === targets;
    // Document order, because that is the z-order Tool Chest copies come back in.
    const chestTargets = doc.markups.filter((x) => targetSet.has(x.id));
    const allLocked = chestTargets.length > 0 && chestTargets.every((x) => x.locked);
    const addTargetsToSet = (setId: string, setName: string) => {
      // The scale the markups were drawn to rides along, so placing the tool
      // on a sheet at a different one resizes it instead of stamping it the
      // wrong size. A markup pinned to its own calibration wins over the
      // page's, the same way its measurement does (`computeMeasurement`).
      const own = chestTargets.find((t) => t.scaleId);
      const scale = toolScaleFrom(calibrationForMarkup(doc.calibrations, own ?? m));
      tc.addMarkupsToSet(setId, chestTargets, scale);
      const what = chestTargets.length > 1 ? `${chestTargets.length} markups` : "Markup";
      setStatus(`${what} added to “${setName}”${scale ? ` at ${scale.label}` : ""}`);
    };
    const chestSubmenu: CtxItem[] = [
      ...(tc.sets.length > 0
        ? tc.sets.map((s) => ({ label: s.name, onClick: () => addTargetsToSet(s.id, s.name) }))
        : [{ label: "My Tools", onClick: () => addTargetsToSet("", "My Tools") }]),
      { separator: true, label: "" },
      {
        label: "New tool set…",
        onClick: async () => {
          const raw = await askText({
            title: "New tool set",
            message: "Name for the new tool set:",
            initial: "New Set",
            confirmLabel: "Create & Add",
          });
          const name = raw?.trim();
          if (!name) return;
          const id = useToolChest.getState().addSet(name);
          addTargetsToSet(id, name);
        },
      },
    ];
    return [
      { label: "Copy", shortcut: "Ctrl+C", onClick: () => store.copySelection() },
      { label: "Cut", shortcut: "Ctrl+X", onClick: () => store.cutSelection() },
      ...pasteItems(at),
      { label: "Duplicate", shortcut: "Ctrl+D", onClick: () => store.duplicateSelection() },
      { separator: true, label: "" },
      { label: "Group", shortcut: "Ctrl+G", disabled: !canGroupSelection(doc.markups, curSel), onClick: () => store.groupSelection() },
      { label: "Ungroup", shortcut: "Ctrl+Shift+G", disabled: !canUngroupSelection(doc.markups, curSel), onClick: () => store.ungroupSelection() },
      {
        label: "Alignment",
        disabled: targets.length === 0,
        submenu: [
          ...(arrangeCaps.unitCount >= 2
            ? [
                {
                  label: hitIsPrimary ? "Primary Alignment Anchor" : "Set as Primary Alignment Anchor",
                  checked: hitIsPrimary,
                  disabled: hitIsPrimary,
                  onClick: () => {
                    store.setSelection(promotedFromHit);
                    setStatus("Primary alignment anchor set (gold outline) — click an Alignment tool to align other markups to it");
                  },
                },
                { separator: true, label: "" },
              ]
            : []),
          { label: "Align Left", shortcut: "Ctrl+Alt+L", disabled: !arrangeCaps.canAlign, onClick: () => store.alignSelection("left") },
          { label: "Align Top", shortcut: "Ctrl+Alt+T", disabled: !arrangeCaps.canAlign, onClick: () => store.alignSelection("top") },
          { label: "Align Right", shortcut: "Ctrl+Alt+R", disabled: !arrangeCaps.canAlign, onClick: () => store.alignSelection("right") },
          { label: "Align Bottom", shortcut: "Ctrl+Alt+B", disabled: !arrangeCaps.canAlign, onClick: () => store.alignSelection("bottom") },
          { label: "Align Center", shortcut: "Ctrl+Alt+E", disabled: !arrangeCaps.canAlign, onClick: () => store.alignSelection("center") },
          { label: "Align Middle", shortcut: "Ctrl+Alt+M", disabled: !arrangeCaps.canAlign, onClick: () => store.alignSelection("middle") },
          { label: "Center in Document", disabled: !arrangeCaps.canCenterInDoc, onClick: () => store.centerSelectionInDocument() },
          { separator: true, label: "" },
          { label: "Align Width", disabled: !arrangeCaps.canMatchSize, onClick: () => store.matchSelectionSize("width") },
          { label: "Align Height", disabled: !arrangeCaps.canMatchSize, onClick: () => store.matchSelectionSize("height") },
          { label: "Align Size", disabled: !arrangeCaps.canMatchSize, onClick: () => store.matchSelectionSize("both") },
          { separator: true, label: "" },
          { label: "Distribute Horizontally", disabled: !arrangeCaps.canDistribute, onClick: () => store.distributeSelection("horizontal") },
          { label: "Distribute Vertically", disabled: !arrangeCaps.canDistribute, onClick: () => store.distributeSelection("vertical") },
          { separator: true, label: "" },
          { label: "Flip Horizontal", shortcut: "Ctrl+Alt+H", disabled: !arrangeCaps.canFlip, onClick: () => flipSelection("h", targets) },
          { label: "Flip Vertical", shortcut: "Ctrl+Alt+V", disabled: !arrangeCaps.canFlip, onClick: () => flipSelection("v", targets) },
        ],
      },
      {
        label: "Order",
        submenu: [
          { label: "Bring to Front", shortcut: "Ctrl+Shift+]", onClick: () => store.reorderSelection("front") },
          { label: "Bring Forward", shortcut: "Ctrl+]", onClick: () => store.reorderSelection("forward") },
          { label: "Send Backward", shortcut: "Ctrl+[", onClick: () => store.reorderSelection("backward") },
          { label: "Send to Back", shortcut: "Ctrl+Shift+[", onClick: () => store.reorderSelection("back") },
        ],
      },
      { label: allLocked ? "Unlock" : "Lock", onClick: () => store.updateMarkups(doc.id, targets, (x) => ({ ...x, locked: !allLocked })) },
      { separator: true, label: "" },
      {
        label: "Edit text…",
        disabled: !(m.type === "textbox" || m.type === "callout" || m.type === "note"),
        onClick: () => {
          store.setSelection([m.id]);
          openTextEditor(m);
        },
      },
      ...(m.type === "stamp"
        ? [
            {
              label: "Modify Stamp…",
              onClick: () => void modifyPlacedStamp(m),
            },
          ]
        : []),
      ...(m.type === "flag"
        ? [
            {
              label: "Flag Properties…",
              onClick: () => {
                store.setSelection([m.id]);
                useAppStore.getState().setSelectedFlagId(m.id);
                useAppStore.getState().openDialog("flagProperties", { flagId: m.id });
              },
            },
            {
              label: m.flagDirection === "left" ? "Point Flag Right →" : "Point Flag Left ←",
              disabled: m.locked,
              onClick: () => {
                const nextDir = m.flagDirection === "left" ? "right" : "left";
                const { w } = flagBoxSize(m);
                // Keep flagpole pinned in place while flipping the pennant side
                const dx = nextDir === "left" ? -(w - 2) : w - 2;
                store.updateMarkup(doc.id, m.id, {
                  flagDirection: nextDir,
                  points: m.points.map((pt) => ({ x: pt.x + dx, y: pt.y })),
                });
              },
            },
          ]
        : []),
      {
        label: "Change case",
        disabled: !chestTargets.some((x) => hasCaseText(x)),
        submenu: TEXT_CASES.map((c) => ({
          label: c.label,
          onClick: () => changeSelectionCase(c.id, targets),
        })),
      },
      {
        label: "Fit box to text",
        shortcut: "Ctrl+Shift+F",
        disabled: !chestTargets.some((x) => x.type === "textbox" || x.type === "callout"),
        onClick: () => fitSelectionToText(targets),
      },
      {
        label: "Edit points",
        disabled: !VERTEX_EDIT_TYPES.includes(m.type),
        onClick: () => {
          store.setSelection([m.id]);
          setVertexEditId(m.id);
        },
      },
      {
        label: "Add leader…",
        disabled: m.type !== "callout",
        onClick: (ev?: React.MouseEvent) => {
          useAppStore.getState().setPendingLeaderFor(m.id);
          if (ev && containerRef.current) {
            const p = toPoint(ev as unknown as React.PointerEvent);
            setLeaderPos(snap(p, new Set([m.id]), ev.altKey));
          }
          setStatus("Click where the new leader should point · Esc to cancel");
        },
      },
      ...(["measure-area", "measure-volume", "dynamic-fill"].includes(m.type)
        ? [
            {
              label: "Add Area Cutout…",
              onClick: () => {
                const ap = useAppStore.getState();
                ap.setCutoutTargetId(m.id);
                ap.setTool("area-cutout");
                setStatus("Area Cutout: trace the negative hole polygon inside this area · Enter or click start to subtract");
              },
            },
          ]
        : []),
      ...(CURVABLE_TYPES.has(m.type) && !m.locked
        ? [
            {
              label: "Convert Nearest Edge to Arc",
              onClick: () => {
                const closed = CLOSED_VERTEX_TYPES.includes(m.type);
                const segCount = closed ? m.points.length : m.points.length - 1;
                let best = 0;
                let bestD = Infinity;
                const lp = toLocalPoint(m, at);
                for (let i = 0; i < segCount; i++) {
                  const a = m.points[i];
                  const b = m.points[(i + 1) % m.points.length];
                  const q = projectOnSegment(lp, a, b);
                  const d = Math.hypot(lp.x - q.x, lp.y - q.y);
                  if (d < bestD) {
                    bestD = d;
                    best = i;
                  }
                }
                const a = m.points[best];
                const b = m.points[(best + 1) % m.points.length];
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const len = Math.max(1, Math.hypot(dx, dy));
                const bulge = Math.min(36, len * 0.25);
                const ctrl = { x: (a.x + b.x) / 2 - (dy / len) * bulge, y: (a.y + b.y) / 2 + (dx / len) * bulge };
                store.updateMarkup(doc.id, m.id, { curves: { ...(m.curves ?? {}), [String(best)]: ctrl } });
                store.setSelection([m.id]);
                setVertexEditId(m.id);
                setStatus("Converted edge to curved arc — drag the blue diamond handle to adjust curvature");
              },
            },
            ...(m.curves && Object.keys(m.curves).length > 0
              ? [
                  {
                    label: "Straighten All Curved Edges",
                    onClick: () => store.updateMarkup(doc.id, m.id, { curves: undefined }),
                  },
                ]
              : []),
          ]
        : []),
      ...(m.type.startsWith("measure-") || m.type === "dimension" || m.type === "dynamic-fill"
        ? [
            ...(m.type === "measure-length" || m.type === "dimension" || m.type === "measure-radius"
              ? [
                  {
                    label:
                      m.type === "dimension"
                        ? "Edit Dimension Text…"
                        : m.type === "measure-radius"
                          ? "Edit Radius…"
                          : "Edit Length…",
                    disabled: m.locked,
                    onClick: () => openLengthEditor(m),
                  },
                  ...(m.type === "dimension" && m.text?.trim()
                    ? [
                        {
                          label: "Reset Dimension Text to Measured",
                          disabled: m.locked,
                          onClick: () => {
                            store.updateMarkup(doc.id, m.id, { text: "" });
                            setStatus("Dimension text reset to measured value");
                          },
                        },
                      ]
                    : []),
                ]
              : []),
            {
              label: m.labelPos ? "Reset Measurement Label Position" : "Detach Measurement Label",
              onClick: () => {
                if (m.labelPos) {
                  store.updateMarkup(doc.id, m.id, { labelPos: undefined });
                } else {
                  const place = measurementLabelPlacement(m, doc.calibrations, prefs);
                  const base = place?.at ?? centroid(m.points);
                  store.updateMarkup(doc.id, m.id, { labelPos: { x: base.x + 20, y: base.y - 16 } });
                  setStatus("Measurement label detached — Shift+drag the number (or drag the purple handle) to reposition");
                }
              },
            },
            {
              label: m.showSegments ? "Hide Segment Lengths" : "Show Segment Lengths",
              onClick: () => store.updateMarkup(doc.id, m.id, { showSegments: !m.showSegments }),
            },
          ]
        : []),
      ...(m.type === "measure-count"
        ? [
            {
              label: "Resume Count",
              onClick: () => {
                const ap = useAppStore.getState();
                ap.setResumeCountId(m.id);
                ap.setTool("measure-count");
                setStatus(`Resumed Count (${m.points.length} items) — click to add more points, Esc to stop`);
              },
            },
            ...(m.points.length > 1
              ? [
                  {
                    label: `Split Count into ${m.points.length} Individual Markups`,
                    onClick: () => {
                      const now = Date.now();
                      const splits: Markup[] = m.points.map((pt, i) => ({
                        ...m,
                        id: uid(),
                        points: [pt],
                        countIndex: i + 1,
                        createdAt: now + i,
                        modifiedAt: now,
                      }));
                      const next = [...doc.markups.filter((x) => x.id !== m.id), ...splits];
                      store.commit(doc.id, next);
                      store.setSelection(splits.map((s) => s.id));
                      setStatus(`Split grouped Count into ${splits.length} individual Count markups`);
                    },
                  },
                ]
              : []),
          ]
        : []),
      ...(m.type === "hyperlink" && m.hyperlink
        ? [
            {
              label: "Follow Hyperlink",
              onClick: () => {
                const h = m.hyperlink!;
                if ((h.kind === "page" || h.kind === "view") && h.page != null) {
                  onNavigate(h.page);
                  if (h.kind === "view" && h.zoom && Number.isFinite(h.zoom)) {
                    useDocStore.getState().updateDoc(doc.id, { zoom: Math.max(0.1, Math.min(8, h.zoom)), fitMode: "custom" });
                  }
                  setStatus(`Jumped to page ${h.page + 1}`);
                } else if (h.kind === "space" && (h.spaceId || h.label)) {
                  const sp = allSpacesOf(doc.spaces, doc.markups).find(
                    (s) => s.id === h.spaceId || s.name.toLowerCase() === (h.label ?? h.spaceId ?? "").toLowerCase(),
                  );
                  if (sp) {
                    onNavigate(sp.page);
                    setStatus(`Jumped to Space “${sp.name}”`);
                  }
                } else if (h.kind === "url" && h.url) {
                  void followLink({ x: 0, y: 0, w: 0, h: 0, url: h.url });
                } else if (h.kind === "file" && h.path && isTauri) {
                  void openPath(h.path).catch((err) => setStatus(`Could not open ${h.path}: ${err}`));
                }
              },
            },
          ]
        : []),
      ...(m.type === "file-attachment" && m.attachment?.dataBase64
        ? [
            {
              label: `Download Attachment (${m.attachment.name})`,
              onClick: () => {
                const bin = atob(m.attachment!.dataBase64);
                const arr = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                const blob = new Blob([arr], { type: m.attachment!.mime || "application/octet-stream" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = m.attachment!.name || "attachment";
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 5000);
                setStatus(`Downloaded attachment “${m.attachment!.name}”`);
              },
            },
          ]
        : []),
      {
        label: "Attach Capture Photo…",
        onClick: () => {
          pickImageFile((dataUrl) => {
            const cap = { id: uid(), name: `Photo ${(m.captures?.length ?? 0) + 1}`, caption: `Site Photo ${(m.captures?.length ?? 0) + 1}`, dataUrl, createdAt: Date.now() };
            store.updateMarkup(doc.id, m.id, { captures: [...(m.captures ?? []), cap] });
            setStatus("Site photo attached to markup (view in Markups List or Properties)");
          });
        },
      },
      {
        label: "Create Legend for Selection",
        onClick: () => {
          const subjects = [...new Set(chestTargets.map((x) => x.subject).filter(Boolean))];
          createDynamicLegendOnPage({ scope: "page", subjects: subjects.length ? subjects : undefined });
        },
      },
      { separator: true, label: "" },
      {
        label: "Format Painter",
        shortcut: "Ctrl+Shift+C",
        onClick: () => {
          const ap = useAppStore.getState();
          ap.setTool("match-props");
          ap.setMatchSource(appearanceOf(m));
          setStatus(`Format Painter: picked up this ${TOOL_LABELS[m.type] ?? m.type} — click markups to apply it, Alt+click to pick up another, Esc to stop`);
        },
      },
      {
        label: `Set as default ${m.type} style`,
        onClick: () => {
          const app = useAppStore.getState();
          app.pinToolDefault(m.type, toolDefaultsFromMarkup(m));
          app.setStatus(`New ${m.type} markups will use this style`);
        },
      },
      {
        label: `Reset ${m.type} style`,
        onClick: () => {
          const app = useAppStore.getState();
          app.resetToolDefault(m.type);
          app.setStatus(`${m.type} style reset to the built-in default`);
        },
      },
      {
        label: chestTargets.length > 1 ? `Add ${chestTargets.length} markups to Tool Chest` : "Add to Tool Chest",
        submenu: chestSubmenu,
      },
      {
        // One-way: a flattened markup stops being a markup, so it asks.
        label: targets.length > 1 ? `Flatten ${targets.length} markups` : "Flatten",
        onClick: async () => {
          const ok = await askConfirm({
            title: targets.length > 1 ? `Flatten ${targets.length} markups` : "Flatten markup",
            message: flattenPrompt(targets.length, m.type),
            confirmLabel: "Flatten",
            danger: true,
          });
          if (ok) void flattenMarkups(doc.id, targets);
        },
      },
      {
        label: "Properties",
        onClick: () => useAppStore.getState().setSidebar(true, "properties"),
      },
      { separator: true, label: "" },
      { label: "Delete", shortcut: DELETE_SHORTCUT, danger: true, onClick: () => store.deleteMarkups(doc.id, targets) },
    ];
  };

  const pageMenuItems = (at: Point) => {
    return [
      ...pasteItems(at),
      { separator: true, label: "" },
      { label: "Set Scale…", onClick: () => openSetScaleDialog({ page: pageIndex }) },
      { label: "Calibrate scale…", onClick: () => startPageCalibration({ page: pageIndex }) },
      { label: "Create Dynamic Legend", onClick: () => createDynamicLegendOnPage({ scope: "page" }) },
      { label: "Unflatten Markups…", onClick: () => useAppStore.getState().openDialog("unflatten") },
      ...(doc.markups.some((x) => x.type === "redact")
        ? [{ label: "Apply All Redactions…", danger: true, onClick: () => void applyDocumentRedactions() }]
        : []),
      { label: "OCR this page", onClick: () => window.dispatchEvent(new CustomEvent("foenix:ocr-page", { detail: { page: pageIndex } })) },
      {
        label: `Go to page…`,
        onClick: async () => {
          const v = await askText({
            title: "Go to page",
            message: `Page number (1–${doc.numPages}):`,
            initial: String(pageIndex + 1),
            confirmLabel: "Go",
          });
          const n = v ? parseInt(v, 10) : NaN;
          if (!isNaN(n) && n >= 1 && n <= doc.numPages) onNavigate(n - 1);
        },
      },
    ];
  };

  const followLink = async (l: LinkBox) => {
    if (l.url) {
      const ok = await askConfirm({
        title: "Open external link",
        message: `This link leaves foenixPDF and opens in your browser:\n\n${l.url}`,
        confirmLabel: "Open link",
      });
      if (ok) {
        if (isTauri) await shellOpen(l.url);
        else window.open(l.url, "_blank", "noopener");
      }
    } else if (l.destPage != null && l.destPage >= 0) {
      onNavigate(l.destPage);
    } else if (l.dest) {
      const reg = docRegistry.get(doc.id);
      if (!reg) return;
      const { resolveDestPage } = await import("../core/pdfjs");
      const pdf = await reg.getPdf();
      const page = await resolveDestPage(pdf, l.dest);
      if (page >= 0) onNavigate(page);
    }
  };

  /** What a Shift-constrained gesture measures its direction from. */
  const gestureAnchor = (g: Gesture): Point | undefined => {
    if (g.kind === "multipoint") return g.draftPoints?.[g.draftPoints.length - 1];
    if (g.kind === "draw" || g.kind === "move") return g.start;
    if (g.kind === "vertex" && g.vertexId != null && g.vertexIndex != null) {
      // hold the dragged node in line with the one it joins
      const m = pageMarkups.find((x) => x.id === g.vertexId);
      if (!m || m.points.length < 2) return undefined;
      if (g.leaderIndex != null) return m.points[m.points.length - 1]; // the box
      return m.points[g.vertexIndex > 0 ? g.vertexIndex - 1 : 1];
    }
    return undefined;
  };

  /** Box tools take Shift to mean "square", the way every other editor does. */
  const squareTool = (g: Gesture): boolean =>
    (g.kind === "draw" &&
      (DRAG_BOX_TYPES.includes(tool as MarkupType) ||
        tool === "cloud" ||
        tool === "cloudplus" ||
        tool === "measure-area" ||
        tool === "measure-volume" ||
        tool === "viewport" ||
        CONTENT_REGION_TOOLS.includes(tool))) ||
    (g.kind === "multipoint" && sketchMode && (tool === "rectangle" || tool === "ellipse"));

  const setCursorStatus = (p: Point) => {
    setCursorPos(pageIndex, p); // remembered so Ctrl+V can paste under the cursor
    // The coordinate readout lives in its own status-bar cell and is always
    // page space at 1:1 — the drawing scale must not move the origin or the
    // sheet position under the cursor.
    useAppStore.getState().setCursorPoint({ page: pageIndex, x: p.x, y: p.y });
    // while drafting, the status line shows the live rubber-band segment
    const g = gestureRef.current;
    if (g?.kind === "multipoint" && g.draftPoints && g.draftPoints.length > 0) {
      const cal = calibrationAt(doc.calibrations, pageIndex, g.draftPoints[0]);
      const last = g.draftPoints[g.draftPoints.length - 1];
      const ang = (Math.atan2(p.y - last.y, p.x - last.x) * 180) / Math.PI;
      // Calibrate reports itself from the point it will actually use — snapped
      // and ortho-locked — which the raw pointer position is not; see
      // `calibrateStatus`, called from the move handler once `cur` is settled.
      // Snapshot polygon drives its own close-hint status via `updateSnapshotPolyStatus`.
      if (tool !== "calibrate" && tool !== "snapshot" && !(sketchMode && isSketchTool(tool))) {
        setStatus(`Segment ${formatLength(segmentToRealInches(last, p, cal), prefs, cal)} @ ${ang.toFixed(1)}°`);
      }
    }
  };

  /**
   * A calibration line has been drawn. Usually that asks for the page's scale;
   * when the line was drawn for the Apply Scale to Viewport dialog, it goes back
   * to that dialog instead, which reopens with the line's length filled in.
   */
  const calibrationLineDone = (lenPts: number, _points: Point[]) => {
    const app = useAppStore.getState();
    const vpDraft = app.viewportDraft;
    if (vpDraft && vpDraft.docId === doc.id) {
      app.setTool("select"); // clears the draft and the line
      app.openDialog("viewport", { ...vpDraft, mode: "calibrate", measured: lenPts });
      app.setStatus(`Viewport calibrate: line is ${lenPts.toFixed(1)} pt — type what it measures`);
      return;
    }
    const tsDraft = app.toolSetScaleDraft;
    if (tsDraft && (!tsDraft.calibratingDocId || tsDraft.calibratingDocId === doc.id)) {
      const nextTsDraft = applyCalibratedLineToToolSetDraft(tsDraft, lenPts);
      app.setToolSetScaleDraft(null);
      app.openDialog("toolSetScale", nextTsDraft);
      app.setStatus(`Tool set calibrate: line is ${lenPts.toFixed(1)} pt — enter the known length and click Apply Scale`);
      return;
    }
    const existing = app.scaleDraft && app.scaleDraft.docId === doc.id
      ? app.scaleDraft
      : createScaleDraft({
          docId: doc.id,
          page: pageIndex,
          cal: calibrationForPage(doc.calibrations, pageIndex),
          customPresets: app.customScalePresets,
          prefs: app.preferences,
          selectedPages: app.thumbSelection.docId === doc.id ? app.thumbSelection.pages : [],
          initialMode: "custom",
        });
    const nextDraft = applyCalibratedLineToDraft(existing, pageIndex, lenPts);
    app.setScaleDraft(null);
    app.openDialog("setScale", nextDraft);
    app.setStatus(`Calibrate: line is ${lenPts.toFixed(1)} pt — enter the known length and click Apply Scale`);
  };

  /**
   * The live readout while a calibration line is being drawn.
   *
   * The one measurement in the app that must be stated in **paper** units: this
   * line is what the scale is about to be defined against, so it cannot be
   * quoted in a scale that does not exist yet. An uncalibrated page falls back
   * to 1 pt = 1 inch, which would report a 100 pt line as 8'-4" and invite
   * exactly the wrong number back in the dialog.
   */
  const calibrateStatus = (a: Point, b: Point) => {
    const pts = Math.hypot(b.x - a.x, b.y - a.y);
    const ang = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
    setStatus(
      `Calibrate: ${pts.toFixed(1)} pt on the sheet (${(pts / 72).toFixed(3)}" / ${((pts / 72) * 25.4).toFixed(1)} mm) @ ${ang.toFixed(1)}° · release or click the far end`,
    );
  };

  // ---------- vertex handle drag start ----------
  const startVertexDrag = (e: React.PointerEvent, m: Markup, idx: number, leaderIndex?: number) => {
    e.stopPropagation();
    const doc = settleTextEdit();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const g: Gesture = {
      kind: "vertex",
      start: toPoint(e),
      cur: toPoint(e),
      before: doc.markups,
      vertexId: m.id,
      vertexIndex: idx,
      leaderIndex,
    };
    setGesture(g);
    gestureRef.current = g;
  };

  const startCurveDrag = (e: React.PointerEvent, m: Markup, edgeKey: string) => {
    e.stopPropagation();
    const doc = settleTextEdit();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const g: Gesture = {
      kind: "curve",
      start: toPoint(e),
      cur: toPoint(e),
      before: doc.markups,
      vertexId: m.id,
      curveEdge: edgeKey,
    };
    setGesture(g);
    gestureRef.current = g;
  };

  const startLabelDrag = (e: React.PointerEvent, m: Markup, preserveGrabOffset = false) => {
    e.stopPropagation();
    const docNow = settleTextEdit();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = toPoint(e);
    let labelGrabOffset: Point | undefined;
    if (preserveGrabOffset) {
      const place = measurementLabelPlacement(m, docNow.calibrations, useAppStore.getState().preferences);
      if (place) {
        const lp = toLocalPoint(m, p);
        labelGrabOffset = { x: lp.x - place.at.x, y: lp.y - place.at.y };
      }
    }
    const g: Gesture = {
      kind: "label",
      start: p,
      cur: p,
      before: docNow.markups,
      vertexId: m.id,
      labelGrabOffset,
    };
    setGesture(g);
    gestureRef.current = g;
  };

  /**
   * A callout leader with no knee of its own still bends (halfway, level with
   * the box), and that bend has a handle. Pressing it makes the knee a real
   * point and drags it — one undo step, like any other node drag.
   */
  const startKneeDrag = (e: React.PointerEvent, m0: Markup, leaderIndex?: number) => {
    const m = settleTextEdit().markups.find((x) => x.id === m0.id) ?? m0;
    const tip = leaderIndex == null ? m.points[0] : m.leaders?.[leaderIndex]?.[0];
    if (!tip) return;
    const { knee } = calloutLeaderEnds(m, tip);
    const withKnee: Markup =
      leaderIndex == null
        ? { ...m, points: [tip, knee, ...m.points.slice(1)] }
        : { ...m, leaders: (m.leaders ?? []).map((l, i) => (i === leaderIndex ? [l[0], knee] : l)) };
    startVertexDrag(e, m, 1, leaderIndex);
    stageDrag([withKnee]);
  };

  const startResize = (e: React.PointerEvent, handle: string) => {
    e.stopPropagation();
    const doc = settleTextEdit();
    const visible = (x: Markup) => x.page === pageIndex && layerVisible(doc, x.layer);
    const sel = doc.markups.filter((m) => selection.includes(m.id) && visible(m));
    if (sel.length === 0 || sel.some((m) => m.locked)) return;
    const wholeGroup = sel.length > 1 ? selectedWholeGroup(doc.markups, selection, visible) : null;
    if (sel.length !== 1 && !wholeGroup) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const orig = sel.map((m) => ({
      ...m,
      points: m.points.map((q) => ({ ...q })),
      ...(m.leaders ? { leaders: m.leaders.map((l) => l.map((q) => ({ ...q }))) } : {}),
    }));
    const groupBox = wholeGroup ? groupBBox(orig) : undefined;
    const groupGeom = wholeGroup ? groupGeomBBox(orig) : undefined;
    const g: Gesture = { kind: "resize", start: toPoint(e), cur: toPoint(e), before: doc.markups, orig, handle, groupBox, groupGeom };
    setGesture(g);
    gestureRef.current = g;
    if (wholeGroup && handle.length === 2) {
      setStatus("Resizing group — hold Shift to keep proportions");
    } else if (orig.length === 1 && PICTURE_TYPES.has(orig[0].type) && handle.length === 2) {
      setStatus("Resizing — proportions are kept; hold Shift to stretch one side");
    } else if (orig.length === 1 && orig[0].type === "textbox" && shapeAspect(orig[0].boxShape)) {
      setStatus(`Resizing — a ${orig[0].boxShape} keeps its proportions`);
    }
  };

  const startRotate = (e: React.PointerEvent) => {
    e.stopPropagation();
    const doc = settleTextEdit();
    const visible = (x: Markup) => x.page === pageIndex && layerVisible(doc, x.layer);
    const sel = doc.markups.filter((m) => selection.includes(m.id) && visible(m));
    if (sel.length === 0 || sel.some((m) => m.locked)) return;
    const wholeGroup = sel.length > 1 ? selectedWholeGroup(doc.markups, selection, visible) : null;
    if (sel.length !== 1 && !wholeGroup) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const orig = sel.map((m) => ({
      ...m,
      points: m.points.map((q) => ({ ...q })),
      ...(m.leaders ? { leaders: m.leaders.map((l) => l.map((q) => ({ ...q }))) } : {}),
    }));
    const groupBox = wholeGroup ? groupBBox(orig) : undefined;
    const g: Gesture = { kind: "rotate", start: toPoint(e), cur: toPoint(e), before: doc.markups, orig, groupBox, groupAngle: 0 };
    setGesture(g);
    gestureRef.current = g;
    if (wholeGroup) setStatus("Rotating group — hold Shift to snap to 15° steps");
  };

  // ---------- render helpers ----------
  const hs = 5 / scale; // handle size in points
  /**
   * The turn the selection chrome shares with the markup it belongs to.
   *
   * Handles are placed off the markup's *unrotated* geometry and then turned
   * with it, which is the only arrangement in which they stay on its corners:
   * the alternative is a box around a turned shape, whose handles are on nothing
   * and whose drag directions mean nothing. `MarkupSvg` turns the shape about
   * the same pivot, so the two cannot drift apart.
   */
  const selTransform = (m: Markup): string | undefined => {
    if (!m.rotation) return undefined;
    const c = rotationCenter(m);
    return `rotate(${m.rotation} ${c.x} ${c.y})`;
  };
  // A box being typed into is drawn from what has been typed so far, and its
  // handles must sit on that box, not on the stored one — or they would trail
  // it until the edit was committed by clicking away.
  const liveEdited = (m: Markup): Markup => (inPlaceEdit && m.id === inPlaceEdit.m.id ? inPlaceEdit.m : m);
  const shownEdited = shownMarkups.map(liveEdited);
  const selectedMarkups = shownEdited.filter((m) => selection.includes(m.id));
  const chromeItems = selectionChromeItems(shownEdited, selection);
  const singleSel = selectedMarkups.length === 1 ? selectedMarkups[0] : null;
  const singleGroup = chromeItems.length === 1 && chromeItems[0].kind === "group" ? chromeItems[0] : null;
  const activeGroup = singleGroup && selection.length === singleGroup.members.length ? singleGroup : null;
  const subGroup = singleSel ? selectedGroupSubMember(shownEdited, selection) : null;
  const subGroupBBox: BBox | null = subGroup ? groupBBox(subGroup.members) : null;
  // While rotating a whole group, turn the initial group box smoothly with the
  // cursor rather than recomputing the expanded axis-aligned box every frame.
  const rotatingGroup =
    activeGroup && gesture?.kind === "rotate" && gesture.groupBox
      ? { bbox: gesture.groupBox, angle: gestureRef.current?.groupAngle ?? 0 }
      : null;
  const selBBox: BBox | null = rotatingGroup
    ? rotatingGroup.bbox
    : activeGroup
      ? activeGroup.bbox
      : singleSel
        ? markupBBox(singleSel)
        : null;
  const selChromeTransform: string | undefined = rotatingGroup
    ? `rotate(${rotatingGroup.angle} ${(rotatingGroup.bbox.minX + rotatingGroup.bbox.maxX) / 2} ${(rotatingGroup.bbox.minY + rotatingGroup.bbox.maxY) / 2})`
    : singleSel
      ? selTransform(singleSel)
      : undefined;
  // An angle is defined entirely by its three points, so selecting one goes
  // straight to node handles — a bbox resize would just distort the angle.
  // Node handles belong to the selection: clicking away drops them with it.
  const vertexEdit =
    (vertexEditId && selection.length === 1 && selection.includes(vertexEditId) ? selectedMarkups.find((m) => m.id === vertexEditId) : null) ??
    (singleSel && DIRECT_VERTEX_TYPES.has(singleSel.type) && !singleSel.locked ? singleSel : null);
  const showBoxHandles =
    (!!singleSel && !singleSel.locked && !DIRECT_VERTEX_TYPES.has(singleSel.type)) ||
    (!!activeGroup && !activeGroup.members.some((m) => m.locked));

  const draftMarkup: Markup | null = useMemo(() => {
    if (!gesture) return null;
    const d = toolProps(tool, toolDefaults);
    if (gesture.kind === "draw") {
      // Region tools, viewports and image placement boxes draw their own thin
      // screen-space guides (below). "snapshot" is also the type of a *pasted*
      // capture — one anchor plus a 100x100 default size — and "image" has no
      // imageData until release, so neither previews via MarkupSvg.
      if (CONTENT_REGION_TOOLS.includes(tool) || tool === "viewport" || tool === "image") return null;
      const t = tool as MarkupType;
      if (t === "cloud" || t === "cloudplus" || t === "measure-area" || t === "measure-volume") {
        if (!gesture.dragged) return null;
        return previewMarkup(t, pageIndex, boxPolygon(gesture.start, gesture.cur), d);
      }
      if (t === "stamp") {
        if (!gesture.dragged) return null;
        const tpl = resolveLastStamp(customStamps, lastStampId, pendingStampTemplate, pendingStamp);
        const nat = stampNaturalSize(tpl);
        const dw = Math.abs(gesture.cur.x - gesture.start.x);
        const dh = Math.abs(gesture.cur.y - gesture.start.y);
        if (dw < 4 && dh < 4) return null;
        const aspect = nat.h / Math.max(1, nat.w);
        const pw = dw * aspect <= dh || dh < 8 ? Math.max(16, dw) : Math.max(16, dh / aspect);
        const ph = pw * aspect;
        const previewImg = tpl.previewPdf ?? tpl.imageData;
        const previewTxt = !previewImg
          ? expandStampTokens(tpl.text || tpl.name, {
              user: prefs.author,
              fileName: doc.name,
              filePath: doc.path,
              page: pageIndex + 1,
              totalPages: doc.numPages,
            })
          : tpl.name;
        return previewMarkup("stamp", pageIndex, [{ x: Math.min(gesture.start.x, gesture.cur.x), y: Math.min(gesture.start.y, gesture.cur.y) }], d, {
          text: previewTxt,
          color: tpl.color,
          fillColor: tpl.fillColor ?? "",
          opacity: (tpl.opacity ?? 1) * 0.65,
          blendMode: tpl.blendMode !== "normal" ? tpl.blendMode : undefined,
          imageData: previewImg,
          width: pw,
          height: ph,
        });
      }
      const pts = [gesture.start, gesture.cur];
      // A text box is one anchor plus width/height, not two points:
      // given the drag's two ends it drew its default 120pt box at the press
      // point and ignored the cursor. Preview it as the box being dragged out.
      if (t === "textbox") {
        const box = dragTextBox(gesture.start, gesture.cur, d.boxShape);
        return previewMarkup(t, pageIndex, [{ x: box.x, y: box.y }], d, {
          width: Math.max(1, box.w),
          height: Math.max(1, box.h),
        });
      }
      return previewMarkup(t, pageIndex, pts, d);
    }
    if (gesture.kind === "multipoint" && gesture.draftPoints) {
      // Snapshot and calibrate are non-markup tools and draw their own thin
      // screen-space guides below.
      if (tool === "snapshot" || tool === "calibrate") return null;
      const pts = [...gesture.draftPoints, gesture.cur];
      const t = tool as MarkupType;
      if (t === "callout") {
        return previewMarkup(t, pageIndex, pts, d, { width: 140, height: 40 });
      }
      return previewMarkup(t, pageIndex, pts, d);
    }
    if (gesture.kind === "ink" && gesture.draftPoints) {
      return previewMarkup(tool as MarkupType, pageIndex, gesture.draftPoints, d);
    }
    return null;
  }, [gesture, tool, toolDefaults, pageIndex, customStamps, lastStampId, pendingStampTemplate, pendingStamp, prefs.author, doc.name, doc.path, doc.numPages]);

  /**
   * The calibration line as it is being drawn — the two points it spans and
   * what it is worth, in **paper** units.
   *
   * The status bar says the same thing, but a scale is set by eye off a scale
   * bar or a dimension line and the eye is on the drawing, not on the bottom of
   * the window. Stated in mm/inches of sheet because the real length is the one
   * thing not known yet — that is what the dialog is about to ask for — and, if
   * the page already has a scale, what that scale currently makes this line,
   * which is how you tell a scale that is slightly out from one that is right.
   */
  const calibrateDraft = useMemo(() => {
    if (tool !== "calibrate" || gesture?.kind !== "multipoint" || !gesture.draftPoints?.length) return null;
    const a = gesture.draftPoints[0];
    const b = gesture.cur;
    const pts = Math.hypot(b.x - a.x, b.y - a.y);
    if (pts < 0.5) return null;
    const inches = pts / 72;
    const cal = calibrationAt(doc.calibrations, pageIndex, a);
    return {
      a,
      b,
      paper: `${(inches * 25.4).toFixed(1)} mm / ${inches.toFixed(3)}" of paper`,
      current: cal ? `currently ${formatLength(segmentToRealInches(a, b, cal), prefs, cal)} (${cal.label})` : "",
    };
  }, [tool, gesture, doc.calibrations, pageIndex, prefs]);

  /**
   * Ghost of everything the armed tool will stamp at the cursor — at the size it
   * will actually land, so a shape being rescaled for this page's scale shows
   * that before the click rather than after.
   */
  const placeGhost: Markup[] = useMemo(() => {
    if (tool === "stamp" && placePos && !gesture) {
      const tpl = resolveLastStamp(customStamps, lastStampId, pendingStampTemplate, pendingStamp);
      const { w, h } = stampNaturalSize(tpl);
      const previewImg = tpl.previewPdf ?? tpl.imageData;
      const previewTxt = !previewImg
        ? expandStampTokens(tpl.text || tpl.name, {
            user: prefs.author,
            fileName: doc.name,
            filePath: doc.path,
            page: pageIndex + 1,
            totalPages: doc.numPages,
          })
        : tpl.name;
      return [
        previewMarkup("stamp", pageIndex, [{ x: placePos.x - w / 2, y: placePos.y - h / 2 }], toolProps("stamp", toolDefaults), {
          text: previewTxt,
          color: tpl.color,
          fillColor: tpl.fillColor ?? "",
          opacity: tpl.opacity ?? 1,
          blendMode: tpl.blendMode !== "normal" ? tpl.blendMode : undefined,
          imageData: previewImg,
          width: w,
          height: h,
        }),
      ];
    }
    if (tool !== "place" || !placePos || !pendingPreset) return [];
    const { preset: livePreset, toolSet: owningSet } = resolveLivePreset(toolSets, pendingPreset, pendingPresetSetId);
    const shapes = presetShapes(livePreset);
    if (shapes.length === 0) return [];
    const k = toolScaleFactor(livePreset, calibrationAt(doc.calibrations, pageIndex, placePos), owningSet);
    return placedShapes(scaleShapes(shapes, k), placePos).map((g) => presetPreviewMarkup(livePreset, g));
  }, [
    tool,
    placePos,
    gesture,
    customStamps,
    lastStampId,
    pendingStampTemplate,
    pendingStamp,
    prefs.author,
    doc.name,
    doc.path,
    doc.numPages,
    toolDefaults,
    pendingPreset,
    pendingPresetSetId,
    toolSets,
    doc.calibrations,
    pageIndex,
  ]);

  const searchMatches = useMemo(() => {
    if (!textBoxes || !searchQuery.trim()) return [];
    // Only the matched characters, not the run they sit in — a run is usually a
    // whole field, and lighting the field up hides which word was found
    // (`core/textSearch.ts`). `textBoxes` are fetched in PDF points at scale 1.
    const out = searchHitRects(textBoxes, searchQuery).map((r) => ({
      x: r.x * scale,
      y: r.y * scale,
      w: r.w * scale,
      h: r.h * scale,
    }));
    // OCR has no geometry to narrow to: `ocrText` is one string per page, so
    // the page can only be flagged, not pointed at.
    const ocr = doc.ocrText[pageIndex];
    if (ocr && ocr.toLowerCase().includes(searchQuery.trim().toLowerCase())) {
      out.push({ x: 4, y: 4, w: cssW - 8, h: 14 });
    }
    return out;
  }, [textBoxes, searchQuery, doc.ocrText, pageIndex, scale, cssW]);

  const cursorClass =
    gesture?.kind === "pan"
      ? "cursor-grabbing"
      : tool === "pan"
      ? "cursor-grab"
      : // page text under the pointer while Edit Text is armed: an I-beam is
        // the only thing that says the drawing's own words can be typed into
        contentEdit.cursor === "text" || textSelect
        ? "cursor-text"
        : contentEdit.active
          ? "cursor-default"
          : pendingLeaderTarget
            ? "cursor-crosshair"
            : tool === "match-props"
              ? "cursor-format-painter"
              : tool === "select" || tool === "lasso"
                ? "cursor-default"
                : "cursor-crosshair";

  // An uncalibrated page silently falls back to 1 unit = 1 pt, which looks like
  // the tool drawing at the wrong scale — so say so in the entry box.
  const sketchStart = gesture?.kind === "multipoint" ? gesture.draftPoints?.[0] : undefined;
  const sketchScaleInfo = useMemo(
    () => sketchActiveScaleInfo(doc.calibrations, pageIndex, sketchScale, customScalePresets, sketchStart),
    [doc.calibrations, pageIndex, sketchScale, customScalePresets, sketchStart],
  );
  const uncalibrated = sketchScaleInfo.uncalibrated;
  const sketchScaleLabel = sketchScaleInfo.label;

  /**
   * Which viewports to draw. AEC PDF shows them while measuring, so it is
   * plain which scale a measurement is about to take; here they also show
   * while the Measurements panel is open, where they are listed and edited,
   * and the one picked in that list is drawn on its own otherwise.
   */
  const measuring = tool.startsWith("measure-") || tool === "dynamic-fill" || tool === "viewport" || tool === "calibrate";
  const sketchingPage = sketchMode && sketchScaleInfo.usesPage;
  const selectedMeasure = selection.some((id) => doc.markups.find((m) => m.id === id && m.page === pageIndex && m.type.startsWith("measure-")));
  const shownViewports: Calibration[] = useMemo(
    () =>
      doc.calibrations.filter(
        (c) =>
          c.viewport &&
          c.page === pageIndex &&
          (measuring || sketchingPage || scalePanelOpen || selectedMeasure || c.id === highlightViewport) &&
          // the one the dialog is editing is drawn as the pending box instead
          !(dialog === "viewport" && (dialogData as ViewportDraft | undefined)?.id === c.id),
      ),
    [doc.calibrations, pageIndex, measuring, sketchingPage, scalePanelOpen, selectedMeasure, highlightViewport, dialog, dialogData],
  );
  const pendingViewport: ViewportDraft | null =
    dialog === "viewport" && (dialogData as ViewportDraft | undefined)?.page === pageIndex && (dialogData as ViewportDraft).docId === doc.id
      ? (dialogData as ViewportDraft)
      : viewportDraft && viewportDraft.page === pageIndex && viewportDraft.docId === doc.id
        ? viewportDraft
        : null;

  const dimBoxAnchor =
    sketchMode && gesture?.kind === "multipoint" && gesture.draftPoints?.length && SKETCH_DIM_TOOLS.includes(tool)
      ? gesture.draftPoints[gesture.draftPoints.length - 1]
      : null;

  const dynamicFillMode = useAppStore((s) => s.dynamicFillMode);
  const dynamicFillTolerance = useAppStore((s) => s.dynamicFillTolerance);
  const dynamicFillGap = useAppStore((s) => s.dynamicFillGap);
  const dynamicFillSeeds = useAppStore((s) => s.dynamicFillSeeds);
  const dynamicFillWalls = useAppStore((s) => s.dynamicFillWalls);
  const pendingRegionPick = useAppStore((s) => s.pendingRegionPick);

  const pageDfSeeds = useMemo(() => dynamicFillSeeds.filter((s) => s.page === pageIndex), [dynamicFillSeeds, pageIndex]);
  const pageDfWalls = useMemo(() => dynamicFillWalls.filter((w) => w.page === pageIndex), [dynamicFillWalls, pageIndex]);
  const pageGuides = useMemo(() => doc.guides.filter((g) => g.page === pageIndex), [doc.guides, pageIndex]);

  const emitDynamicFill = async (targetType: "measure-area" | "measure-perimeter" | "measure-volume" | "polygon" | "space") => {
    if (pageDfSeeds.length === 0) {
      setStatus("Dynamic Fill: click inside one or more enclosed regions first");
      return;
    }
    const seedsPt = pageDfSeeds.map((s) => ({ x: s.x, y: s.y }));
    const wallsPt = pageDfWalls.map((w) => ({
      a: { x: w.x1, y: w.y1 },
      b: { x: w.x2, y: w.y2 },
    }));
    let res = await dynamicFillNative(doc.id, pageIndex, seedsPt, wallsPt, dynamicFillTolerance, dynamicFillGap);
    if (!res) {
      const canvas = canvasRef.current;
      const box = canvasBoxRef.current;
      if (!canvas || !box || !canvas.width) {
        setStatus("Dynamic Fill: click inside one or more enclosed regions first");
        return;
      }
      const dpr = window.devicePixelRatio || 1;
      const sc = scale * dpr;
      const origin = { x: box.x / scale, y: box.y / scale };
      res = dynamicFillMulti(canvas, seedsPt, wallsPt, sc, origin, dynamicFillTolerance, dynamicFillGap);
    }
    if (!res.polygons.length) {
      setStatus("Dynamic Fill: no bounded region found — try adding a Boundary Wall across open doorways or adjusting sensitivity");
      return;
    }
    if (targetType === "space") {
      const name = await askText({
        title: "Create Space from Dynamic Fill",
        message: "Space name:",
        initial: `Space ${doc.markups.filter((m) => m.type === "space").length + 1}`,
        confirmLabel: "Create Space",
      });
      if (!name?.trim()) return;
      for (const poly of res.polygons) {
        finishCreate("space", poly, { text: name.trim(), subject: name.trim() });
      }
      useAppStore.getState().clearDynamicFill();
    } else {
      for (const poly of res.polygons) {
        finishCreate(targetType, poly);
      }
      useAppStore.getState().clearDynamicFill();
      setStatus(`Dynamic Fill created ${res.polygons.length} ${targetType} region${res.polygons.length === 1 ? "" : "s"}`);
    }
  };

  return (
    <div
      ref={containerRef}
      className={`page-view ${workspaceDark ? "workspace-dark" : ""} ${cursorClass}`}
      style={{ width: cssW, height: cssH }}
      data-page={pageIndex}
      onPointerLeave={() => {
        pointerRef.current.over = false;
        setCycle(null);
        setLeaderPos(null);
        setPlacePos(null);
      }}
    >
      {/* Bluebeam-style Stamp Editor dimensions pill */}
      {doc.stampEdit && (
        <div className="stamp-edit-dims">
          {(ptW / 72).toFixed(2)}″ × {(ptH / 72).toFixed(2)}″ ({Math.round(ptW)} × {Math.round(ptH)} pt)
        </div>
      )}
      {/*
        One canvas, covering only the visible slice of the page and positioned
        inside the page box. Its contents are composited from the tile cache —
        nothing renders into it, so it can never show a region it is not sitting
        over. `refining` says a finer level is still on its way.
      */}
      <canvas
        key={useGpu ? "gl" : "2d"}
        ref={setCanvasEl}
        className={`page-raster ${refining ? "refining" : ""}`}
        style={{ position: "absolute" }}
      />
      {/* Un-inverted photo regions over Workspace Dark Mode when "Invert photographs & images" is off */}
      {showPhotoOverlay && (
        <canvas ref={photoCanvasRef} className="page-photo-overlay" style={{ position: "absolute", pointerEvents: "none" }} />
      )}
      {/* Page Dimmer: washes out underlying drawing content so markups pop visually */}
      {prefs.pageDimmer && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: workspaceDark ? workspaceDarkBg : "#ffffff",
            opacity: prefs.pageDimmerOpacity ?? 0.45,
            pointerEvents: "none",
            zIndex: 0,
          }}
        />
      )}
      {searchMatches.map((r, i) => (
        <div key={i} className="search-hit" style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />
      ))}
      {canvasMarkups.length > 0 && (
        <canvas ref={markupCanvasRef} className="markup-canvas" style={{ position: "absolute", pointerEvents: "none" }} />
      )}
      {useFrontCanvas && visibleStaticSvgMarkups.length > 0 && (
        <svg
          ref={staticSvgRef}
          className="markup-layer"
          viewBox={`0 0 ${ptW} ${ptH}`}
          width={cssW}
          height={cssH}
          style={{ pointerEvents: "none" }}
        >
          {visibleStaticSvgMarkups.map((m) => (
            <g key={m.id} data-mid={m.id} opacity={m.locked ? 0.75 : 1}>
              <MarkupSvg m={m} ctx={renderCtx} dimmed={false} />
            </g>
          ))}
        </svg>
      )}
      {useFrontCanvas && (
        <canvas ref={markupFrontCanvasRef} className="markup-canvas" style={{ position: "absolute", pointerEvents: "none" }} />
      )}
      <svg
        ref={svgRef}
        className="markup-layer"
        // The whole page until the first paint narrows it to the visible slice.
        // React leaves an unchanged prop alone, so `paint`'s viewBox survives
        // re-renders; width and height are left to CSS for the same reason.
        viewBox={`0 0 ${ptW} ${ptH}`}
        preserveAspectRatio="none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        // the system taking the pointer away mid-drag ends it like a release,
        // so a drag preview is never left standing in for the document
        onPointerCancel={onPointerUp}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
      >
        {/* Bluebeam-style dashed blue boundary outlining the Stamp Editor canvas */}
        {doc.stampEdit && (
          <rect
            x={0.75 / scale}
            y={0.75 / scale}
            width={Math.max(0, ptW - 1.5 / scale)}
            height={Math.max(0, ptH - 1.5 / scale)}
            fill="none"
            stroke="#2563eb"
            strokeWidth={1.5 / scale}
            strokeDasharray={`${6 / scale} ${4 / scale}`}
            pointerEvents="none"
          />
        )}
        {/* Optional Drawing Grid */}
        {prefs.showGrid && (prefs.gridSpacing ?? 18) > 1 && (
          <>
            <defs>
              <pattern
                id={`fx-grid-${pageIndex}`}
                width={prefs.gridSpacing ?? 18}
                height={prefs.gridSpacing ?? 18}
                patternUnits="userSpaceOnUse"
              >
                <path
                  d={`M ${prefs.gridSpacing ?? 18} 0 L 0 0 0 ${prefs.gridSpacing ?? 18}`}
                  fill="none"
                  stroke="#94a3b8"
                  strokeOpacity={0.35}
                  strokeWidth={0.7 / scale}
                />
              </pattern>
            </defs>
            <rect x={0} y={0} width={ptW} height={ptH} fill={`url(#fx-grid-${pageIndex})`} pointerEvents="none" />
          </>
        )}
        {/* Viewport Guides dragged off the rulers (double-click a guide to remove) */}
        {pageGuides.map((gd) => (
          <line
            key={gd.id}
            x1={gd.axis === "v" ? gd.pos : 0}
            y1={gd.axis === "h" ? gd.pos : 0}
            x2={gd.axis === "v" ? gd.pos : ptW}
            y2={gd.axis === "h" ? gd.pos : ptH}
            stroke="#06b6d4"
            strokeWidth={1.2 / scale}
            strokeDasharray={`${4 / scale} ${3 / scale}`}
            style={{ pointerEvents: tool === "select" ? "stroke" : "none", cursor: "pointer" }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              useDocStore.getState().updateDoc(doc.id, { guides: doc.guides.filter((x) => x.id !== gd.id) });
              setStatus("Guide removed");
            }}
          >
            <title>Guide — double-click to remove</title>
          </line>
        ))}
        {(useFrontCanvas ? svgInteractiveMarkups : visibleStaticSvgMarkups).map((m) => {
          // typed into in place: the box follows the text as it grows, and
          // the editor over it shows the letters
          const editing = inPlaceEdit?.m.id === m.id;
          return (
            <g key={m.id} data-mid={m.id} opacity={m.locked ? 0.75 : 1}>
              <MarkupSvg m={editing ? inPlaceEdit.m : m} ctx={renderCtx} dimmed={false} hideText={editing} />
            </g>
          );
        })}
        {/* selection + node handles for the page's own content (not a markup) */}
        {contentEdit.layer}
        {/* subtle outer frame when an individual member inside a group is selected */}
        {subGroupBBox && (
          <rect
            x={subGroupBBox.minX}
            y={subGroupBBox.minY}
            width={subGroupBBox.maxX - subGroupBBox.minX}
            height={subGroupBBox.maxY - subGroupBBox.minY}
            fill="none"
            stroke="#2563eb"
            strokeOpacity={0.35}
            strokeWidth={1 / scale}
            strokeDasharray={`${2 / scale} ${3 / scale}`}
            pointerEvents="none"
          />
        )}
        {/* selection chrome — one unified box per selected group, individual boxes otherwise */}
        {rotatingGroup ? (
          <rect
            x={rotatingGroup.bbox.minX}
            y={rotatingGroup.bbox.minY}
            width={rotatingGroup.bbox.maxX - rotatingGroup.bbox.minX}
            height={rotatingGroup.bbox.maxY - rotatingGroup.bbox.minY}
            fill="none"
            stroke="#2563eb"
            strokeWidth={1 / scale}
            strokeDasharray={`${4 / scale} ${3 / scale}`}
            transform={selChromeTransform}
            pointerEvents="none"
          />
        ) : (
          chromeItems.map((it) => {
            const bb = it.bbox;
            const multi = chromeItems.length >= 2;
            const primaryId = selection[0];
            const isPrimary =
              multi &&
              (it.kind === "single" ? it.markup.id === primaryId : it.members.some((x) => x.id === primaryId));
            const stroke = isPrimary ? "#d97706" : "#2563eb";
            const dotFill = isPrimary ? "#f59e0b" : "#2563eb";
            const key = it.kind === "group" ? `sel-g-${it.groupId}` : `sel-${it.markup.id}`;
            const tr = it.kind === "single" ? selTransform(it.markup) : undefined;
            const cornerR = 2.8 / scale;
            return (
              <g key={key} transform={tr} pointerEvents="none">
                <rect
                  x={bb.minX}
                  y={bb.minY}
                  width={bb.maxX - bb.minX}
                  height={bb.maxY - bb.minY}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={(isPrimary ? 1.4 : 1) / scale}
                  strokeDasharray={`${4 / scale} ${3 / scale}`}
                />
                {multi &&
                  [
                    [bb.minX, bb.minY],
                    [bb.maxX, bb.minY],
                    [bb.maxX, bb.maxY],
                    [bb.minX, bb.maxY],
                  ].map(([cx, cy], ci) => (
                    <rect
                      key={ci}
                      x={cx - cornerR}
                      y={cy - cornerR}
                      width={cornerR * 2}
                      height={cornerR * 2}
                      fill={dotFill}
                      stroke="#ffffff"
                      strokeWidth={0.9 / scale}
                    />
                  ))}
              </g>
            );
          })
        )}
        {showBoxHandles && selBBox && (
          <g transform={selChromeTransform}>
            {resizeHandles(selBBox).map((h) => (
              <rect
                key={h.name}
                x={h.x - hs}
                y={h.y - hs}
                width={hs * 2}
                height={hs * 2}
                fill="#ffffff"
                stroke="#2563eb"
                strokeWidth={1.2 / scale}
                style={{ cursor: h.cursor, pointerEvents: "all" }}
                onPointerDown={(e) => startResize(e, h.name)}
              />
            ))}
            <circle
              cx={(selBBox.minX + selBBox.maxX) / 2}
              cy={selBBox.minY - 16 / scale}
              r={4.5 / scale}
              fill="#ffffff"
              stroke="#2563eb"
              strokeWidth={1.2 / scale}
              style={{ cursor: "grab", pointerEvents: "all" }}
              onPointerDown={startRotate}
            />
          </g>
        )}
        {/* vertex edit handles */}
        {vertexEdit && (
          <g transform={selTransform(vertexEdit)}>
            {vertexEdit.points.map((v, idx) => (
              <circle
                key={idx}
                cx={v.x}
                cy={v.y}
                r={hs}
                fill="#fff"
                stroke="#dc2626"
                strokeWidth={1.2 / scale}
                style={{ cursor: "move", pointerEvents: "all" }}
                onPointerDown={(e) => startVertexDrag(e, vertexEdit, idx)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (FIXED_VERTEX_TYPES.has(vertexEdit.type)) return; // an angle needs exactly three
                  const min = CLOSED_VERTEX_TYPES.includes(vertexEdit.type) ? 3 : 2;
                  if (vertexEdit.points.length > min) {
                    useDocStore.getState().updateMarkup(doc.id, vertexEdit.id, { points: vertexEdit.points.filter((_, i) => i !== idx) });
                  }
                }}
              />
            ))}
          {/* the callout's text box: resized from its sides and corners. Its
              top-left is the red node above, which moves the box instead. */}
          {vertexEdit.type === "callout" &&
            !vertexEdit.locked &&
            vertexEdit.points.length >= 2 &&
            resizeHandles(calloutBox(vertexEdit))
              .filter((h) => h.name !== "nw")
              .map((h) => (
                <rect
                  key={`box-${h.name}`}
                  x={h.x - hs}
                  y={h.y - hs}
                  width={hs * 2}
                  height={hs * 2}
                  fill="#ffffff"
                  stroke="#2563eb"
                  strokeWidth={1.2 / scale}
                  style={{ cursor: h.cursor, pointerEvents: "all" }}
                  onPointerDown={(e) => startResize(e, h.name)}
                />
              ))}
          {/* a straight-bent callout leader's implied knee: drag it to set the bend */}
          {vertexEdit.type === "callout" &&
            !vertexEdit.locked &&
            [
              ...(vertexEdit.points.length === 2 ? [{ tip: vertexEdit.points[0], li: undefined as number | undefined }] : []),
              ...(vertexEdit.leaders ?? []).flatMap((l, li) => (l.length === 1 ? [{ tip: l[0], li }] : [])),
            ].map(({ tip, li }) => {
              const { knee } = calloutLeaderEnds(vertexEdit, tip);
              return (
                <circle
                  key={`knee-${li ?? "p"}`}
                  cx={knee.x}
                  cy={knee.y}
                  r={hs * 0.85}
                  fill="#fee2e2"
                  stroke="#dc2626"
                  strokeWidth={1.2 / scale}
                  strokeDasharray={`${2 / scale} ${1.5 / scale}`}
                  style={{ cursor: "move", pointerEvents: "all" }}
                  onPointerDown={(e) => startKneeDrag(e, vertexEdit, li)}
                >
                  <title>Drag to bend the leader</title>
                </circle>
              );
            })}
          {/* extra callout leaders: one draggable handle per point, right-click removes the leader */}
          {vertexEdit.type === "callout" &&
            (vertexEdit.leaders ?? []).map((leader, li) =>
              leader.map((v, idx) => (
                <circle
                  key={`L${li}-${idx}`}
                  cx={v.x}
                  cy={v.y}
                  r={hs}
                  fill="#fff"
                  stroke="#dc2626"
                  strokeWidth={1.2 / scale}
                  style={{ cursor: "move", pointerEvents: "all" }}
                  onPointerDown={(e) => startVertexDrag(e, vertexEdit, idx, li)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    useDocStore.getState().updateMarkup(doc.id, vertexEdit.id, {
                      leaders: (vertexEdit.leaders ?? []).filter((_, i) => i !== li),
                    });
                    setStatus("Leader removed");
                  }}
                />
              )),
            )}
          {/* curved-edge quadratic control handles (blue diamonds) */}
          {CURVABLE_TYPES.has(vertexEdit.type) &&
            !vertexEdit.locked &&
            Object.entries(vertexEdit.curves ?? {}).map(([edgeKey, ctrl]) => (
              <rect
                key={`curve-${edgeKey}`}
                x={ctrl.x - hs * 0.85}
                y={ctrl.y - hs * 0.85}
                width={hs * 1.7}
                height={hs * 1.7}
                transform={`rotate(45 ${ctrl.x} ${ctrl.y})`}
                fill="#dbeafe"
                stroke="#2563eb"
                strokeWidth={1.3 / scale}
                style={{ cursor: "move", pointerEvents: "all" }}
                onPointerDown={(e) => startCurveDrag(e, vertexEdit, edgeKey)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const next = { ...(vertexEdit.curves ?? {}) };
                  delete next[edgeKey];
                  useDocStore.getState().updateMarkup(doc.id, vertexEdit.id, { curves: Object.keys(next).length ? next : undefined });
                }}
              >
                <title>Drag to adjust curve · right-click to straighten edge</title>
              </rect>
            ))}
          </g>
        )}
        {/* detached measurement label drag handle */}
        {singleSel && singleSel.labelPos && !singleSel.locked && (
          <g transform={selTransform(singleSel)}>
            <circle
              cx={singleSel.labelPos.x}
              cy={singleSel.labelPos.y - 10 / scale}
              r={hs * 0.9}
              fill="#f3e8ff"
              stroke="#7c3aed"
              strokeWidth={1.3 / scale}
              style={{ cursor: "grab", pointerEvents: "all" }}
              onPointerDown={(e) => startLabelDrag(e, singleSel)}
            >
              <title>Drag to reposition detached measurement label</title>
            </circle>
          </g>
        )}
        {/* Dynamic Fill temporary boundary walls & pour seeds */}
        {tool === "dynamic-fill" && (
          <g pointerEvents="none">
            {pageDfWalls.map((w, i) => (
              <line key={`dfw-${i}`} x1={w.x1} y1={w.y1} x2={w.x2} y2={w.y2} stroke="#ea580c" strokeWidth={2.5 / scale} strokeLinecap="round" />
            ))}
            {gesture?.kind === "draw" && gesture.dynamicWall && (
              <line x1={gesture.start.x} y1={gesture.start.y} x2={gesture.cur.x} y2={gesture.cur.y} stroke="#ea580c" strokeWidth={2.5 / scale} strokeDasharray={`${4 / scale} ${3 / scale}`} />
            )}
            {pageDfSeeds.map((s, i) => (
              <g key={`dfs-${i}`}>
                <circle cx={s.x} cy={s.y} r={5 / scale} fill="#2563eb" fillOpacity={0.35} stroke="#2563eb" strokeWidth={1.5 / scale} />
                <circle cx={s.x} cy={s.y} r={1.8 / scale} fill="#2563eb" />
              </g>
            ))}
          </g>
        )}
        {/* Interactive Region Pick guide (AutoMark / Smart Slip-Sheet / VisualSearch) */}
        {gesture?.kind === "draw" && gesture.regionPick && (
          <rect
            x={Math.min(gesture.start.x, gesture.cur.x)}
            y={Math.min(gesture.start.y, gesture.cur.y)}
            width={Math.abs(gesture.cur.x - gesture.start.x)}
            height={Math.abs(gesture.cur.y - gesture.start.y)}
            fill="rgba(245, 158, 11, 0.14)"
            stroke="#d97706"
            strokeWidth={1.8 / scale}
            strokeDasharray={`${5 / scale} ${3 / scale}`}
            pointerEvents="none"
          />
        )}
        {/* draft in progress — drawn in the tool's real appearance (colour,
            line thickness, style, opacity, fill/hatch) so the shape grows at
            its true weight without an oversized dashed box hiding the drawing */}
        {draftMarkup && (
          <g pointerEvents="none">
            <MarkupSvg m={draftMarkup} ctx={renderCtx} />
            <DraftFallbackGuide m={draftMarkup} scale={scale} dark={workspaceDark} />
          </g>
        )}
        {/* The calibration line and its live length, on the drawing where it is
            being drawn. Sized in screen pixels so zooming in on a scale bar
            keeps the guide razor-thin instead of covering the marks. */}
        {calibrateDraft && (
          <g pointerEvents="none">
            <line
              x1={calibrateDraft.a.x}
              y1={calibrateDraft.a.y}
              x2={calibrateDraft.b.x}
              y2={calibrateDraft.b.y}
              stroke="#1d4ed8"
              strokeWidth={1.5 / scale}
              strokeDasharray={`${5 / scale} ${3 / scale}`}
            />
            <CalTick p={calibrateDraft.a} other={calibrateDraft.b} scale={scale} />
            <CalTick p={calibrateDraft.b} other={calibrateDraft.a} scale={scale} />
            <CalReadout a={calibrateDraft.a} b={calibrateDraft.b} paper={calibrateDraft.paper} current={calibrateDraft.current} scale={scale} pageW={ptW} />
          </g>
        )}
        {placeGhost.length > 0 && (
          <g pointerEvents="none">
            {placeGhost.map((m) => (
              <MarkupSvg key={m.id} m={{ ...m, opacity: 0.55 }} ctx={renderCtx} />
            ))}
          </g>
        )}
        {/* live preview of an extra callout leader while "Add leader…" is armed */}
        {pendingLeaderTarget && leaderPos && (() => {
          const tip = toLocalPoint(pendingLeaderTarget, leaderPos);
          const rawLw = pendingLeaderTarget.leaderWidth ?? pendingLeaderTarget.lineWidth;
          const visible = rawLw > 0 && pendingLeaderTarget.opacity > 0;
          const { anchor, knee } = calloutLeaderEnds(pendingLeaderTarget, tip);
          return (
            <g pointerEvents="none" transform={selTransform(pendingLeaderTarget)}>
              {visible ? (
                <CalloutLeader
                  m={pendingLeaderTarget}
                  leader={[tip]}
                  colorOverride={workspaceDark ? adaptColorForDarkWorkspace(pendingLeaderTarget.color, workspaceDarkBg, "stroke") : undefined}
                  endingFillOverride={
                    workspaceDark && pendingLeaderTarget.endingFill
                      ? adaptColorForDarkWorkspace(pendingLeaderTarget.endingFill, workspaceDarkBg, "fill")
                      : undefined
                  }
                />
              ) : (
                <polyline
                  points={`${tip.x},${tip.y} ${knee.x},${knee.y} ${anchor.x},${anchor.y}`}
                  fill="none"
                  stroke="#2563eb"
                  strokeWidth={1 / scale}
                  strokeDasharray={`${4 / scale} ${3 / scale}`}
                />
              )}
            </g>
          );
        })()}
        {/* polygon being clicked out for the Snapshot tool (drawn under the vertex dots) */}
        {gesture?.kind === "multipoint" && tool === "snapshot" && gesture.draftPoints && gesture.draftPoints.length > 0 && (() => {
          const pts = gesture.draftPoints;
          const cur = gesture.cur;
          const closing = pts.length >= 3 && Math.hypot(cur.x - pts[0].x, cur.y - pts[0].y) < 8 / scale;
          const ring = closing ? pts : [...pts, cur];
          const polyAttr = (ps: Point[]) => ps.map((q) => `${q.x},${q.y}`).join(" ");
          return (
            <g pointerEvents="none">
              {ring.length >= 3 && (
                <polygon points={polyAttr(ring)} fill="rgba(37,99,235,0.10)" fillRule="evenodd" stroke="none" />
              )}
              {closing ? (
                <polygon
                  points={polyAttr(pts)}
                  fill="none"
                  stroke="#2563eb"
                  strokeWidth={1.5 / scale}
                  strokeDasharray={`${5 / scale} ${3 / scale}`}
                />
              ) : (
                <>
                  <polyline
                    points={polyAttr([...pts, cur])}
                    fill="none"
                    stroke="#2563eb"
                    strokeWidth={1.5 / scale}
                    strokeDasharray={`${5 / scale} ${3 / scale}`}
                  />
                  {pts.length >= 2 && (
                    <line
                      x1={cur.x}
                      y1={cur.y}
                      x2={pts[0].x}
                      y2={pts[0].y}
                      stroke="rgba(37,99,235,0.45)"
                      strokeWidth={1 / scale}
                      strokeDasharray={`${3 / scale} ${3 / scale}`}
                    />
                  )}
                </>
              )}
            </g>
          );
        })()}
        {gesture?.kind === "multipoint" && gesture.draftPoints && gesture.draftPoints.length > 0 && (() => {
          const pts = gesture.draftPoints;
          const canClose =
            tool === "snapshot" ||
            ["polygon", "cloud", "cloudplus", "measure-area", "measure-volume", "measure-perimeter"].includes(tool);
          const closing = canClose && pts.length >= 3 && Math.hypot(gesture.cur.x - pts[0].x, gesture.cur.y - pts[0].y) < 8 / scale;
          return (
            <g pointerEvents="none">
              {/* placed nodes */}
              {pts.map((p, i) => (
                <circle key={i} cx={p.x} cy={p.y} r={2.5 / scale} fill="#2563eb" />
              ))}
              {/* highlighted start point (click it to close the shape) */}
              <circle
                cx={pts[0].x}
                cy={pts[0].y}
                r={(closing ? 6.5 : 5) / scale}
                fill={closing ? "rgba(37,99,235,0.22)" : "none"}
                stroke="#2563eb"
                strokeWidth={(closing ? 2 : 1.5) / scale}
              />
            </g>
          );
        })()}
        {/* multiple-scale viewports: being dragged, waiting on their dialog, or already on the page */}
        {gesture?.kind === "draw" && tool === "viewport" && (
          <ViewportBox
            rect={{
              x: Math.min(gesture.start.x, gesture.cur.x),
              y: Math.min(gesture.start.y, gesture.cur.y),
              w: Math.abs(gesture.cur.x - gesture.start.x),
              h: Math.abs(gesture.cur.y - gesture.start.y),
            }}
            scale={scale}
            strong
          />
        )}
        {shownViewports.map((v) => (
          <ViewportBox key={v.id} rect={v.viewport!} name={v.name} label={v.label} scale={scale} strong={v.id === highlightViewport} />
        ))}
        {pendingViewport && <ViewportBox rect={pendingViewport.rect} name={pendingViewport.name || "New viewport"} scale={scale} strong />}
        {/* region being dragged for a content tool */}
        {gesture?.kind === "draw" && CONTENT_REGION_TOOLS.includes(tool) && (
          <rect
            x={Math.min(gesture.start.x, gesture.cur.x)}
            y={Math.min(gesture.start.y, gesture.cur.y)}
            width={Math.abs(gesture.cur.x - gesture.start.x)}
            height={Math.abs(gesture.cur.y - gesture.start.y)}
            fill={tool === "snapshot" ? "rgba(37,99,235,0.10)" : "rgba(220,38,38,0.12)"}
            stroke={tool === "snapshot" ? "#2563eb" : "#dc2626"}
            strokeWidth={1.5 / scale}
            strokeDasharray={`${5 / scale} ${3 / scale}`}
            pointerEvents="none"
          />
        )}
        {/* placement box being dragged for an image (no imageData until release) */}
        {gesture?.kind === "draw" && tool === "image" && (
          <rect
            x={Math.min(gesture.start.x, gesture.cur.x)}
            y={Math.min(gesture.start.y, gesture.cur.y)}
            width={Math.abs(gesture.cur.x - gesture.start.x)}
            height={Math.abs(gesture.cur.y - gesture.start.y)}
            fill="rgba(37,99,235,0.06)"
            stroke="#2563eb"
            strokeWidth={1 / scale}
            strokeDasharray={`${4 / scale} ${3 / scale}`}
            pointerEvents="none"
          />
        )}
        {gesture?.kind === "rubber" && (
          <RubberBand start={gesture.start} cur={gesture.cur} scale={scale} />
        )}
        {snapMark && <SnapMarker hit={snapMark} scale={scale} />}
        {gesture?.kind === "lasso" && gesture.draftPoints && (
          <polygon
            points={gesture.draftPoints.map((p) => `${p.x},${p.y}`).join(" ")}
            fill="rgba(37,99,235,0.08)"
            stroke="#2563eb"
            strokeWidth={1 / scale}
            strokeDasharray={`${4 / scale} ${3 / scale}`}
            pointerEvents="none"
          />
        )}
        {/* the overlapping-markups list: the row under the mouse, or the one
            Shift+Space is on, outlined where it sits on the page */}
        {cycle &&
          (() => {
            const id = cycleHover ?? (cycle.index >= 0 ? cycle.ids[cycle.index] : null);
            const m = id ? pageMarkups.find((x) => x.id === id) : null;
            if (!m) return null;
            const bb = drawnBBox(m);
            const pad = 3 / scale;
            return (
              <rect
                x={bb.minX - pad}
                y={bb.minY - pad}
                width={bb.maxX - bb.minX + pad * 2}
                height={bb.maxY - bb.minY + pad * 2}
                fill="rgba(37,99,235,0.06)"
                stroke="#2563eb"
                strokeWidth={1.5 / scale}
                strokeDasharray={`${5 / scale} ${3 / scale}`}
                pointerEvents="none"
              />
            );
          })()}
      </svg>
      {cycle && (
        <div
          className="cycle-pop"
          style={{ left: cycle.at.x * scale + 14, top: cycle.at.y * scale + 14 }}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerLeave={() => setCycleHover(null)}
        >
          <div className="cycle-head">
            {cycle.ids.length} markups here — <kbd>Shift</kbd>+<kbd>Space</kbd> to step
          </div>
          {cycle.ids.map((id, i) => {
            const m = pageMarkups.find((x) => x.id === id);
            if (!m) return null;
            const detail = (m.subject || m.label || m.text || "").replace(/\s+/g, " ").trim();
            return (
              <button
                key={id}
                className={`cycle-row ${i === cycle.index ? "current" : ""} ${selection.includes(id) ? "selected" : ""}`}
                onPointerEnter={() => setCycleHover(id)}
                onClick={() => {
                  useDocStore.getState().setSelection([id]);
                  setCycle({ ...cycle, index: i });
                }}
              >
                <span className="cycle-swatch" style={{ background: m.color }} />
                <span className="cycle-type">{TOOL_LABELS[m.type] ?? m.type}</span>
                {detail && <span className="cycle-detail">{detail.length > 32 ? `${detail.slice(0, 31)}…` : detail}</span>}
              </button>
            );
          })}
        </div>
      )}
      {/* Interactive AcroForm fields */}
      {doc.formFields.length > 0 && (
        <FormLayer
          docId={doc.id}
          pageIndex={pageIndex}
          scale={scale}
          fields={doc.formFields}
          interactive={tool === "select" && !gesture && !pendingRegionPick && !textSelect && !contentEdit.active}
        />
      )}
      {/* Floating Dynamic Fill HUD (temporary Boundary Walls, multi-pour, live tuning, emit) */}
      {tool === "dynamic-fill" && doc.currentPage === pageIndex && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            position: "absolute",
            top: 10,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 20,
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "6px 10px",
            borderRadius: 8,
            background: "var(--bg-panel)",
            border: "1px solid var(--border)",
            boxShadow: "0 4px 16px rgba(0,0,0,0.22)",
            fontSize: 11,
            flexWrap: "wrap",
            maxWidth: "92%",
          }}
        >
          <strong style={{ color: "var(--accent)" }}>Dynamic Fill</strong>
          <button
            className={`btn-sm ${dynamicFillMode === "fill" ? "btn-primary" : ""}`}
            onClick={() => useAppStore.getState().setDynamicFillMode("fill")}
            title="Click inside enclosed regions to pour fill"
          >
            Pour ({pageDfSeeds.length})
          </button>
          <button
            className={`btn-sm ${dynamicFillMode === "wall" ? "btn-primary" : ""}`}
            onClick={() => useAppStore.getState().setDynamicFillMode("wall")}
            title="Draw temporary boundary walls across open doorways"
          >
            Boundary Wall ({pageDfWalls.length})
          </button>
          <label style={{ display: "flex", alignItems: "center", gap: 3 }}>
            Sens
            <input
              type="range"
              min={5}
              max={100}
              value={dynamicFillTolerance}
              style={{ width: 52 }}
              onChange={(e) => useAppStore.getState().setDynamicFillTolerance(Number(e.target.value))}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 3 }}>
            Gap
            <input
              type="range"
              min={0}
              max={10}
              value={dynamicFillGap}
              style={{ width: 42 }}
              onChange={(e) => useAppStore.getState().setDynamicFillGap(Number(e.target.value))}
            />
          </label>
          <span style={{ opacity: 0.4 }}>|</span>
          <button className="btn-sm btn-primary" disabled={!pageDfSeeds.length} onClick={() => emitDynamicFill("measure-area")}>Area</button>
          <button className="btn-sm" disabled={!pageDfSeeds.length} onClick={() => emitDynamicFill("measure-perimeter")}>Perim</button>
          <button className="btn-sm" disabled={!pageDfSeeds.length} onClick={() => emitDynamicFill("measure-volume")}>Vol</button>
          <button className="btn-sm" disabled={!pageDfSeeds.length} onClick={() => emitDynamicFill("polygon")}>Poly</button>
          <button className="btn-sm" disabled={!pageDfSeeds.length} onClick={() => emitDynamicFill("space")}>Space</button>
          <button className="btn-sm" onClick={() => useAppStore.getState().clearDynamicFill()}>Clear</button>
        </div>
      )}
      {/* retyping a text run of the page's own content */}
      {contentEdit.overlay}
      {/*
        The selectable text, over the markup layer on purpose: while the Select
        Text tool is up a drag is a text selection, not a marquee. pdf.js fills
        this in and sizes everything in `--scale-factor` units.
      */}
      {textSelect && (
        <div
          ref={textLayerRef}
          className="text-layer"
          style={{ "--scale-factor": String(scale) } as React.CSSProperties}
          onCopy={onTextCopy}
          onContextMenu={onTextContextMenu}
        />
      )}
      {dimBoxAnchor && (
        <SketchDimBox
          tool={tool}
          unit={resolveSketchUnit(sketchUnit, prefs)}
          scaleLabel={sketchScaleLabel}
          warn={uncalibrated}
          anchor={dimBoxAnchor}
          scale={scale}
          cssW={cssW}
          cssH={cssH}
          segments={gesture?.draftPoints?.length ?? 0}
          onFinish={() => gestureRef.current && finishDraft(gestureRef.current)}
          onCancel={() => {
            setGesture(null);
            gestureRef.current = null;
          }}
        />
      )}
      {lengthEdit && (
        <div
          style={{
            position: "absolute",
            left: Math.max(8, Math.min(cssW - 140, lengthEdit.x - 62)),
            top: Math.max(8, Math.min(cssH - 34, lengthEdit.y - 14)),
            zIndex: 25,
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <input
            ref={lengthInputRef}
            type="text"
            value={lengthEdit.value}
            title={
              lengthEdit.mode === "override-text"
                ? "Enter custom dimension text (geometry unchanged) · clear to restore measured value · Enter to apply · Esc to cancel"
                : `Enter new length (e.g. 500, 0.5 m, 2'-6") · Enter to apply · Esc to cancel`
            }
            placeholder={lengthEdit.mode === "override-text" ? "Auto (measured)" : undefined}
            aria-label={lengthEdit.mode === "override-text" ? "Edit dimension text" : "Edit measurement length"}
            style={{
              width: 124,
              padding: "3px 6px",
              fontSize: 12,
              fontWeight: 600,
              textAlign: "center",
              borderRadius: 4,
              border: "2px solid var(--accent, #2563eb)",
              background: workspaceDark ? "#0f172a" : "#ffffff",
              color: workspaceDark ? "#f8fafc" : "#0f172a",
              boxShadow: "0 4px 14px rgba(0,0,0,0.28)",
              outline: "none",
            }}
            onChange={(e) => setLengthEdit((cur) => (cur ? { ...cur, value: e.target.value } : null))}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                lengthCancelRef.current = true;
                commitLengthEdit(e.currentTarget.value);
              } else if (e.key === "Escape") {
                e.preventDefault();
                lengthCancelRef.current = true;
                setLengthEdit(null);
                setStatus("Length edit cancelled");
              }
            }}
            onBlur={(e) => {
              if (lengthCancelRef.current) {
                lengthCancelRef.current = false;
                return;
              }
              commitLengthEdit(e.currentTarget.value);
            }}
          />
        </div>
      )}
      {textEdit && inPlaceEdit && (
        <ParaEditor
          key={textEdit.id}
          className="text-editor in-place"
          style={inPlaceEdit.style}
          initial={paragraphSegs(inPlaceEdit.m).map((segs, i) => ({ segs, list: textEdit.lists?.[i] ?? "" }))}
          base={boxStyle(inPlaceEdit.m)}
          indentsFor={(ps) =>
            paragraphIndents({ ...inPlaceEdit.m, text: ps.map((q) => q.segs.map((x) => x.text).join("")).join("\n"), paraLists: ps.map((q) => q.list), runs: undefined }).map((d) => d * scale)
          }
          onChange={(ps) =>
            setTextEdit((t) =>
              t
                ? {
                    ...t,
                    value: ps.map((q) => q.segs.map((x) => x.text).join("")).join("\n"),
                    lists: ps.map((q) => q.list),
                    runs: runsFromParagraphs(ps.map((q) => q.segs), boxStyle(inPlaceEdit.m)),
                  }
                : t,
            )
          }
          onCommit={commitTextEdit}
          onEscape={() => {
            // Escape keeps what was typed and lets go of the box — the text
            // box is done with, not cancelled. Ctrl+Z is the way to undo it.
            commitTextEdit();
            useDocStore.getState().setSelection([]);
          }}
        />
      )}
      {textEdit && !inPlaceEdit && (
        <textarea
          className="text-editor"
          style={{ left: textEdit.x, top: textEdit.y, width: Math.max(80, textEdit.w), height: Math.max(28, textEdit.h), fontSize: 13 }}
          spellCheck={false}
          autoFocus
          value={textEdit.value}
          onChange={(e) => setTextEdit({ ...textEdit, value: e.target.value })}
          onBlur={commitTextEdit}
          onKeyDown={(e) => {
            // Escape keeps what was typed and lets go of the box — the text
            // box is done with, not cancelled. Ctrl+Z is the way to undo it.
            if (e.key === "Escape") {
              commitTextEdit();
              useDocStore.getState().setSelection([]);
            }
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) commitTextEdit();
            // Shift+F3 recases the selection — or all of it — as in the box editor
            if (e.key === "F3" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
              e.preventDefault();
              const ta = e.currentTarget;
              const { selectionStart: s0, selectionEnd: s1, value } = ta;
              const all = s0 === s1;
              const lo = all ? 0 : s0;
              const hi = all ? value.length : s1;
              const chosen = value.slice(lo, hi);
              const mode = nextCase(chosen, value.slice(0, lo));
              const [mid] = caseText([chosen], mode, value.slice(0, lo));
              // a rotated box's styled stretches survive only a change to all of it
              let runs = textEdit.runs;
              if (all && runs) {
                const cased = caseText(runs.map((r) => r.text), mode);
                runs = runs.map((r, i) => ({ ...r, text: cased[i] }));
              }
              setTextEdit({ ...textEdit, value: value.slice(0, lo) + mid + value.slice(hi), runs });
              // React rewrites the value and drops the selection; put it back after
              requestAnimationFrame(() => (all ? ta.setSelectionRange(s0, s0) : ta.setSelectionRange(lo, lo + mid.length)));
            }
            e.stopPropagation();
          }}
        />
      )}
    </div>
  );
}

/**
 * The dimension entry box that follows the first click of a sketch gesture.
 * Typing a real-world size here is the primary way to sketch to scale: the
 * numbers are converted to page geometry through the active sketch scale, so
 * the shape comes out at its true size on the drawing.
 */
function SketchDimBox({
  tool,
  unit,
  scaleLabel,
  anchor,
  scale,
  cssW,
  cssH,
  segments,
  warn,
  onFinish,
  onCancel,
}: {
  tool: string;
  unit: string;
  scaleLabel: string;
  warn?: boolean;
  anchor: Point;
  scale: number;
  cssW: number;
  cssH: number;
  segments: number;
  onFinish: () => void;
  onCancel: () => void;
}) {
  const applySketchEntry = useAppStore((s) => s.applySketchEntry);
  const tick = useAppStore((s) => s.sketchEntry.tick);
  const isBox = SKETCH_BOX_TOOLS.includes(tool);
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const firstRef = useRef<HTMLInputElement>(null);

  // Each accepted entry starts a fresh segment, so clear the fields and put the
  // caret back on the first one. Also runs on mount, which is why the input
  // has no `autoFocus`. `preventScroll` is the point: the box rides on the
  // segment's end, and a plain focus() scrolls the viewport to bring it into
  // view — so typing a long length dragged the view after the line instead of
  // leaving it where the user was looking.
  useEffect(() => {
    setA("");
    setB("");
    firstRef.current?.focus({ preventScroll: true });
  }, [tick]);

  const submit = () => {
    const av = parseFloat(a);
    const bv = parseFloat(b);
    if (isBox) {
      if (isFinite(av) && av > 0 && isFinite(bv) && bv > 0) applySketchEntry({ width: av, height: bv });
    } else if (isFinite(av) && av > 0) {
      applySketchEntry({ length: av, angle: isFinite(bv) ? bv : undefined });
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };

  // Keep the box on the page: flip it to the other side of the anchor near an edge.
  const W = 208;
  const H = isBox ? 96 : 112;
  const ax = anchor.x * scale;
  const ay = anchor.y * scale;
  const left = Math.max(2, ax + 14 + W > cssW ? ax - 14 - W : ax + 14);
  const top = Math.max(2, ay + 14 + H > cssH ? ay - 14 - H : ay + 14);

  return (
    <div className="sketch-dimbox" style={{ left, top, width: W }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="sdb-title">{isBox ? `${tool} — size` : `${tool} — segment`}</div>
      <label className="sdb-row">
        <span>{isBox ? "Width" : "Length"}</span>
        <input
          ref={firstRef}
          type="number"
          min={0}
          step="any"
          value={a}
          onChange={(e) => setA(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <em>{unit}</em>
      </label>
      <label className="sdb-row">
        <span>{isBox ? "Height" : "Angle"}</span>
        <input
          type="number"
          step="any"
          value={b}
          placeholder={isBox ? "" : "cursor"}
          title={isBox ? "" : "Optional bearing: 0° = right, 90° = up. Leave blank to aim at the cursor."}
          onChange={(e) => setB(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <em>{isBox ? unit : "°"}</em>
      </label>
      <div className="sdb-actions">
        <button className="mini-btn" onClick={submit}>
          Enter ⏎
        </button>
        {SKETCH_LINE_TOOLS.includes(tool) && tool !== "line" && (
          <button className="mini-btn" disabled={segments < (tool === "polygon" ? 3 : 2)} onClick={onFinish}>
            Finish
          </button>
        )}
        <button className="mini-btn" onClick={onCancel}>
          Esc
        </button>
      </div>
      <div className={`sdb-scale ${warn ? "warn" : ""}`}>{warn ? "⚠ " : ""}{scaleLabel}</div>
    </div>
  );
}

/**
 * The selection marquee. Its colour and stroke follow the drag direction so the
 * mode is readable before the button is released: a solid blue box takes only
 * what it fully encloses, a dashed green box takes anything it touches.
 */
function RubberBand({ start, cur, scale }: { start: Point; cur: Point; scale: number }) {
  const mode = rubberMode(start, cur);
  const st = RUBBER_STYLE[mode];
  return (
    <rect
      x={Math.min(start.x, cur.x)}
      y={Math.min(start.y, cur.y)}
      width={Math.abs(cur.x - start.x)}
      height={Math.abs(cur.y - start.y)}
      fill={st.fill}
      stroke={st.stroke}
      strokeWidth={1 / scale}
      strokeDasharray={st.dash ? `${4 / scale} ${3 / scale}` : undefined}
      pointerEvents="none"
    />
  );
}

/**
 * Snap indicator: square = vertex/corner, triangle = midpoint, circle = center,
 * diamond = a point of the flattened PDF content.
 */
function SnapMarker({ hit, scale }: { hit: SnapHit; scale: number }) {
  const r = 5 / scale;
  const sw = 1.6 / scale;
  const { x, y } = hit.point;
  const color = hit.source === "content" ? "#7c3aed" : "#0ea5e9";
  const common = { fill: "none", stroke: color, strokeWidth: sw, pointerEvents: "none" as const };
  if (hit.kind === "midpoint") {
    return <polygon points={`${x},${y - r} ${x + r},${y + r} ${x - r},${y + r}`} {...common} />;
  }
  if (hit.kind === "center") {
    return <circle cx={x} cy={y} r={r} {...common} />;
  }
  if (hit.kind === "content") {
    return <polygon points={`${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}`} {...common} />;
  }
  if (hit.kind === "intersection") {
    // an X, the usual mark for a crossing
    return (
      <g {...common} stroke="#f97316">
        <line x1={x - r} y1={y - r} x2={x + r} y2={y + r} />
        <line x1={x - r} y1={y + r} x2={x + r} y2={y - r} />
      </g>
    );
  }
  return <rect x={x - r} y={y - r} width={r * 2} height={r * 2} {...common} />;
}

function layerVisible(doc: OpenDoc, name: string): boolean {
  const l = doc.layers.find((x) => x.name === name);
  return l ? l.visible : true;
}

function dedupe(pts: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 0.5) out.push(p);
  }
  return out;
}

function pointInPoly(p: Point, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i],
      b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function resizeBBox(from: BBox, handle: string, p: Point): BBox {
  let { minX, minY, maxX, maxY } = from;
  if (handle.includes("w")) minX = Math.min(p.x, maxX - 2);
  if (handle.includes("e")) maxX = Math.max(p.x, minX + 2);
  if (handle.includes("n")) minY = Math.min(p.y, maxY - 2);
  if (handle.includes("s")) maxY = Math.max(p.y, minY + 2);
  return { minX, minY, maxX, maxY };
}

function resizeHandles(bb: BBox): { name: string; x: number; y: number; cursor: string }[] {
  const cx = (bb.minX + bb.maxX) / 2;
  const cy = (bb.minY + bb.maxY) / 2;
  return [
    { name: "nw", x: bb.minX, y: bb.minY, cursor: "nwse-resize" },
    { name: "n", x: cx, y: bb.minY, cursor: "ns-resize" },
    { name: "ne", x: bb.maxX, y: bb.minY, cursor: "nesw-resize" },
    { name: "e", x: bb.maxX, y: cy, cursor: "ew-resize" },
    { name: "se", x: bb.maxX, y: bb.maxY, cursor: "nwse-resize" },
    { name: "s", x: cx, y: bb.maxY, cursor: "ns-resize" },
    { name: "sw", x: bb.minX, y: bb.maxY, cursor: "nesw-resize" },
    { name: "w", x: bb.minX, y: cy, cursor: "ew-resize" },
  ];
}

/**
 * The calibration line's length, beside the line and horizontal.
 *
 * Horizontal, not rotated to follow the line like a dimension label: this is a
 * number being read while the hand is still moving, and a diagonal one is read
 * by tilting the head. It sits clear of the line on the perpendicular — beside
 * a steep line, above a flat one — so it never covers the thing being measured
 * off, and is sized in screen pixels so the zoom does not change it.
 */
function CalReadout({ a, b, paper, current, scale, pageW }: { a: Point; b: Point; paper: string; current: string; scale: number; pageW: number }) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const steep = Math.abs(dy) > Math.abs(dx);
  let nx = -dy / len; // unit normal: which way "clear of the line" is
  let ny = dx / len;
  // Taken on the side of the line with room for it — a label beside a steep
  // line drawn down the left margin otherwise runs off the sheet, and the SVG
  // clips at the page edge, which eats the number.
  const wantRight = (a.x + b.x) / 2 < pageW / 2;
  if (steep ? (nx > 0) !== wantRight : ny > 0) {
    nx = -nx;
    ny = -ny;
  }
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const gap = 9 / scale;
  const x = mid.x + nx * gap;
  const y = mid.y + ny * gap + (steep ? 4 / scale : 0);
  return (
    <text
      x={x}
      y={y}
      textAnchor={steep ? (nx > 0 ? "start" : "end") : "middle"}
      fontSize={12 / scale}
      fontFamily="Helvetica, sans-serif"
      fill="#1d4ed8"
      stroke="#ffffff"
      strokeWidth={3 / scale}
      paintOrder="stroke"
      style={{ userSelect: "none" }}
    >
      <tspan x={x}>{paper}</tspan>
      {current ? (
        <tspan x={x} dy={13 / scale} fill="#64748b">
          {current}
        </tspan>
      ) : null}
    </text>
  );
}

/**
 * A witness tick across the end of the calibration line, as a dimension is
 * drawn on a drawing. Both ends have to be *visible* to be checked against the
 * thing being calibrated off — a line that just stops is hard to line up on a
 * scale bar's ends, and lining it up is the whole accuracy of the scale.
 */
function CalTick({ p, other, scale }: { p: Point; other: Point; scale: number }) {
  const dx = other.x - p.x;
  const dy = other.y - p.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len; // unit normal to the line
  const ny = dx / len;
  const r = 5 / scale;
  return (
    <line
      x1={p.x - nx * r}
      y1={p.y - ny * r}
      x2={p.x + nx * r}
      y2={p.y + ny * r}
      stroke="#1d4ed8"
      strokeWidth={1.5 / scale}
    />
  );
}

/**
 * Build the live draft shown while drawing a markup. Uses the armed tool's own
 * appearance (`appearanceOf(d)`) so every shape, line, sketch-to-scale tool and
 * measurement previews with its exact line thickness, colour, dash style,
 * opacity, fill/hatch and line endings — matching what lands on release without
 * an oversized dashed rubber band obscuring the drawing underneath.
 */
function previewMarkup(type: MarkupType, page: number, points: Point[], d: ToolDefaults, overrides: Partial<Markup> = {}): Markup {
  return {
    id: `preview-${page}`,
    type,
    page,
    points,
    text: d.text ?? "",
    subject: "",
    author: "",
    createdAt: 0,
    modifiedAt: 0,
    ...appearanceOf(d),
    align: "left",
    rotation: 0,
    layer: "",
    status: "",
    locked: false,
    label: "",
    depth: d.depth,
    custom: {},
    width: d.width,
    height: d.height,
    ...overrides,
  };
}

/**
 * Hairline fallback shown *only* when a markup's real appearance would paint
 * nothing visible while being drawn — e.g. a borderless text box with no fill,
 * or a shape configured with 0 pt line width and no fill or hatch. Sized in
 * screen pixels (`1 / scale`) so it never gets thick or hides fine geometry.
 */
function DraftFallbackGuide({ m, scale, dark = false }: { m: Markup; scale: number; dark?: boolean }) {
  const guide = {
    fill: "none" as const,
    stroke: dark ? "#60a5fa" : "#2563eb",
    strokeWidth: 1 / scale,
    strokeDasharray: `${4 / scale} ${3 / scale}`,
    pointerEvents: "none" as const,
  };
  const visibleFill = m.type === "highlight"
    ? m.opacity > 0
    : hasFill(m.type) && Boolean(m.fillColor || m.hatch) && fillAlpha(m) > 0;

  if (m.type === "textbox") {
    const visibleStroke = m.calloutBoxed !== false && m.lineWidth > 0 && m.opacity > 0;
    if (visibleStroke || visibleFill) return null;
    const p = m.points[0];
    if (!p) return null;
    const w = m.width ?? 120;
    const h = Math.max(m.height ?? 0, boxMinHeight(m, boxLines(m).length));
    const poly = shapePolygon(m.boxShape, p.x, p.y, w, h);
    const frame = shapeFrame(m.boxShape, p.x, p.y, w, h);
    if (m.boxShape === "circle") return <circle cx={frame.x + frame.w / 2} cy={frame.y + frame.h / 2} r={frame.w / 2} {...guide} />;
    if (poly) return <polygon points={poly.map((q) => `${q.x},${q.y}`).join(" ")} {...guide} />;
    return <rect x={p.x} y={p.y} width={w} height={h} rx={1.5} {...guide} />;
  }

  if (m.type === "callout") {
    if (m.points.length < 2) return null;
    const boxVisible = (m.calloutBoxed !== false && m.lineWidth > 0 && m.opacity > 0) || visibleFill;
    const leaderVisible = (m.leaderWidth ?? m.lineWidth) > 0 && m.opacity > 0;
    if (boxVisible && leaderVisible) return null;
    const box = calloutBox(m);
    const tip = m.points[0];
    const { anchor, knee } = calloutLeaderEnds(m, tip);
    return (
      <>
        {!leaderVisible && <polyline points={`${tip.x},${tip.y} ${knee.x},${knee.y} ${anchor.x},${anchor.y}`} {...guide} />}
        {!boxVisible && <rect x={box.minX} y={box.minY} width={box.maxX - box.minX} height={box.maxY - box.minY} rx={2} {...guide} />}
      </>
    );
  }

  const visibleStroke = m.type !== "highlight" && m.lineWidth > 0 && m.opacity > 0;
  if (visibleStroke || visibleFill) return null;

  switch (m.type) {
    case "rectangle":
    case "highlight": {
      if (m.points.length < 2) return null;
      return (
        <rect
          x={Math.min(m.points[0].x, m.points[1].x)}
          y={Math.min(m.points[0].y, m.points[1].y)}
          width={Math.abs(m.points[1].x - m.points[0].x)}
          height={Math.abs(m.points[1].y - m.points[0].y)}
          {...guide}
        />
      );
    }
    case "ellipse":
    case "measure-radius": {
      if (m.points.length < 2) return null;
      return (
        <ellipse
          cx={(m.points[0].x + m.points[1].x) / 2}
          cy={(m.points[0].y + m.points[1].y) / 2}
          rx={Math.abs(m.points[1].x - m.points[0].x) / 2}
          ry={Math.abs(m.points[1].y - m.points[0].y) / 2}
          {...guide}
        />
      );
    }
    case "polygon":
    case "measure-area":
    case "measure-perimeter":
    case "measure-volume":
      return m.points.length >= 2 ? <polygon points={m.points.map((p) => `${p.x},${p.y}`).join(" ")} {...guide} /> : null;
    case "cloud":
    case "cloudplus":
      return m.points.length >= 2 ? <path d={cloudPath(m.points, true)} {...guide} /> : null;
    case "arc":
      if (m.points.length === 2) return <line x1={m.points[0].x} y1={m.points[0].y} x2={m.points[1].x} y2={m.points[1].y} {...guide} />;
      if (m.points.length >= 3) return <path d={`M ${m.points[0].x} ${m.points[0].y} Q ${m.points[1].x} ${m.points[1].y} ${m.points[2].x} ${m.points[2].y}`} {...guide} />;
      return null;
    case "pen":
    case "highlighter":
      return m.points.length >= 2 ? <path d={inkPath(m.points)} {...guide} /> : null;
    default:
      return m.points.length >= 2 ? <polyline points={m.points.map((p) => `${p.x},${p.y}`).join(" ")} {...guide} /> : null;
  }
}

/**
 * Four corners of the box spanned by `a` and `b`, always clockwise in view
 * space (y-down) so `cloudPath` and Rust's `cloud_path` bulge outward whichever
 * corner the drag starts from.
 */
function boxPolygon(a: Point, b: Point): Point[] {
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  return [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ];
}

function pickImageFile(cb: (dataUrl: string, w: number, h: number) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/png,image/jpeg,image/gif,image/bmp,image/webp";
  input.onchange = () => {
    const f = input.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      const img = new Image();
      img.onload = () => cb(url, img.naturalWidth, img.naturalHeight);
      img.src = url;
    };
    reader.readAsDataURL(f);
  };
  input.click();
}

/**
 * Memoised because the viewport re-renders for things no page cares about — the
 * focused split changing, the space-pan cursor, the current page ticking over as
 * you scroll — and each of these is an expensive component: a dozen store
 * subscriptions, several memos and the markup layer for its page. It cannot help
 * during a zoom, where `scale` genuinely changes, which is what windowing the
 * page list is for.
 */
export const PageView = React.memo(PageViewImpl);

/**
 * A viewport on the sheet: a dashed box with its name and scale in a tag on the
 * top edge. Sized in screen pixels, so it reads the same at any zoom, and never
 * takes a click — the drawing under it is still what the tools act on.
 */
function ViewportBox({ rect, name, label, scale, strong }: { rect: { x: number; y: number; w: number; h: number }; name?: string; label?: string; scale: number; strong?: boolean }) {
  const px = 1 / scale;
  const colour = "#0f766e";
  const text = [name, label].filter(Boolean).join(" · ");
  const fs = 11 * px;
  const tagW = text.length * fs * 0.58 + 10 * px;
  const tagH = fs + 6 * px;
  return (
    <g pointerEvents="none" className="viewport-box">
      <rect
        x={rect.x}
        y={rect.y}
        width={rect.w}
        height={rect.h}
        fill={strong ? "rgba(15,118,110,0.10)" : "rgba(15,118,110,0.04)"}
        stroke={colour}
        strokeWidth={(strong ? 2 : 1.25) * px}
        strokeDasharray={`${6 * px} ${3 * px}`}
      />
      {text && (
        <>
          <rect x={rect.x} y={rect.y - tagH} width={tagW} height={tagH} fill={colour} rx={2 * px} />
          <text x={rect.x + 5 * px} y={rect.y - 4 * px} fontSize={fs} fill="#fff" fontFamily="system-ui, sans-serif">
            {text}
          </text>
        </>
      )}
    </g>
  );
}

