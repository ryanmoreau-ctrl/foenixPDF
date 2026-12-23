import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { docRegistry, useDocStore } from "../../store/docStore";
import { THUMB_MAX, THUMB_MIN, useAppStore } from "../../store/appStore";
import { useRenderBus } from "../../store/renderBus";
import type { Calibration, Markup, Preferences } from "../../types";
import { DRAG_THRESHOLD } from "../../core/pointerDrag";
import { commitFrame, renderPageFrame, type RenderHandle } from "../../core/pdfjs";
import { nativeFor } from "../../core/nativeRender";
import { drawMarkupsCanvas, partitionMarkupsForCanvas } from "../../core/markupCanvas";
import { fetchNativeThumb, scheduleThumbPrewarm, thumbCache } from "../../core/thumbCache";
import { useContextMenu, type CtxItem } from "../ContextMenu";
import { MarkupSvg, type MarkupRenderCtx } from "../MarkupSvg";
import { navigate } from "../Viewport";
import { askChoice, askText, showAlert } from "../../core/ask";
import { openSetScaleDialog } from "../SetScaleDialog";
import { calibrationForPage, viewportsOn } from "../../core/measure";
import { isMetricUnit } from "../../core/scales";
import { flattenAllInteractive, flattenMarkups } from "../../core/flatten";
import { captureSnapshot } from "../../core/contentTools";
import { exportMarkupsList, openBytes, openPath } from "../../core/actions";
import {
  fileBaseName,
  formatDropLocation,
  formatDroppedFileSummary,
  registerThumbDropHandler,
} from "../../core/thumbDrop";
import { DELETE_SHORTCUT } from "../../core/toolbars";
import {
  computeThumbColumns,
  fitThumbWidth,
  formatPasteLocation,
  formatSheetSize,
  pageLabelsFromBookmarks,
  resolveGridDrop,
  resolveThumbCanvasPx,
  THUMB_STEP,
  updateSinglePageLabel,
  viewPageSize,
  type BoxRect,
  type GridDropTarget,
  type ThumbViewSettings,
} from "../../core/thumbnails";
import {
  copyPagesSafe,
  cropPagesUniform,
  cutPages,
  deletePages,
  duplicatePages,
  insertBlankPages,
  insertPagesFromFiles,
  insertPagesFromPaths,
  keepUserBookmarks,
  movePages,
  pageMapOf,
  pastePages,
  repageScales,
  reversePages,
  rotatePages,
} from "../../core/pageOps";
const ExtractPagesDialog = lazy(() => import("../ThumbnailDialogs").then((m) => ({ default: m.ExtractPagesDialog })));
const InsertBlankDialog = lazy(() => import("../ThumbnailDialogs").then((m) => ({ default: m.InsertBlankDialog })));
const ReplacePagesDialog = lazy(() => import("../ThumbnailDialogs").then((m) => ({ default: m.ReplacePagesDialog })));

export { deletePages, keepUserBookmarks, pageMapOf, repageScales };

/** Compact inline SVG icons for the Thumbnails toolbar & bottom resize bar. */
function ThumbIcon({ name }: { name: "menu" | "labels" | "automark" | "insert" | "rot-ccw" | "rot-cw" | "size-sm" | "size-lg" | "fit" }) {
  const s = {
    width: 14,
    height: 14,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  switch (name) {
    case "menu":
      return <svg {...s}><path d="M2.5 4h11M2.5 8h11M2.5 12h11" /></svg>;
    case "labels":
      return <svg {...s}><path d="M2 5.5h7.5l3.5 3-3.5 3H2z" /><circle cx="5" cy="8.5" r="0.8" fill="currentColor" stroke="none" /></svg>;
    case "automark":
      return <svg {...s}><rect x="2" y="2.5" width="12" height="11" rx="1" /><rect x="6.5" y="8" width="5.5" height="3.5" strokeDasharray="1.8 1.2" /><path d="M4.5 5.5h7" /></svg>;
    case "insert":
      return <svg {...s}><path d="M3.5 1.8h6l3 3v9.4h-9z" /><path d="M9.5 1.8v3h3M8 7.5v4M6 9.5h4" /></svg>;
    case "rot-ccw":
      return <svg {...s}><path d="M4.5 6.5A4.8 4.8 0 118 13.3" /><path d="M4.5 3v3.5H8" /></svg>;
    case "rot-cw":
      return <svg {...s}><path d="M11.5 6.5A4.8 4.8 0 108 13.3" /><path d="M11.5 3v3.5H8" /></svg>;
    case "size-sm":
      return <svg {...s}><rect x="2.5" y="2.5" width="4" height="4.5" rx="0.6" /><rect x="9.5" y="2.5" width="4" height="4.5" rx="0.6" /><rect x="2.5" y="9" width="4" height="4.5" rx="0.6" /><rect x="9.5" y="9" width="4" height="4.5" rx="0.6" /></svg>;
    case "size-lg":
      return <svg {...s}><rect x="3" y="2" width="10" height="12" rx="1" /></svg>;
    case "fit":
      return <svg {...s}><path d="M2 8h12M2 8l2.5-2.5M2 8l2.5 2.5M14 8l-2.5-2.5M14 8l-2.5 2.5M1.5 3.5v9M14.5 3.5v9" /></svg>;
  }
}

const EMPTY_MARKUPS: Markup[] = [];
const EMPTY_KEEP_IDS = new Set<string>();
const DEFAULT_PAGE_SIZE = { w: 612, h: 792 };
const THUMB_CANVAS_MARKUP_THRESHOLD = 25;

const Thumb = React.memo(function Thumb({
  docId,
  page,
  size,
  rot,
  pageLabel,
  pageLabels,
  pageMarkups,
  calibrations,
  prefs,
  tick,
  active,
  selected,
  width,
  renderWidth,
  view,
  editing,
  editValue,
  onEditChange,
  onEditCommit,
  onEditCancel,
  onStartRename,
  onOpenScale,
  onVisible,
}: {
  docId: string;
  page: number;
  size: { w: number; h: number };
  rot: number;
  pageLabel: string;
  pageLabels: string[];
  pageMarkups: Markup[];
  calibrations: Calibration[];
  prefs: Preferences;
  tick: number;
  active: boolean;
  selected: boolean;
  /** Live display CSS width (updates immediately while dragging the slider). */
  width: number;
  /** Debounced render width (triggers crisp PDFium/pdf.js rasterization once resizing settles). */
  renderWidth: number;
  view: ThumbViewSettings;
  editing: boolean;
  editValue: string;
  onEditChange: (v: string) => void;
  onEditCommit: (step?: -1 | 0 | 1, refocus?: boolean) => void;
  onEditCancel: () => void;
  onStartRename: (page: number) => void;
  onOpenScale: (page: number) => void;
  onVisible: (page: number) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLCanvasElement>(null);
  const markupCanvasRef = useRef<HTMLCanvasElement>(null);
  const markupFrontCanvasRef = useRef<HTMLCanvasElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelBlurRef = useRef(false);
  const lastDocIdRef = useRef(docId);
  /** What the canvas currently holds (see `key`); "" = nothing drawn yet. */
  const [drawnKey, setDrawnKey] = useState("");
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");

  /** Bumped when a snapshot's raster preview lands; see `onAsyncReady` below. */
  const [previewTick, setPreviewTick] = useState(0);
  const renderCtx: MarkupRenderCtx = useMemo(
    () => ({
      calibrations,
      prefs,
      showMeasurements: false,
      pageLabels,
      onAsyncReady: () => setPreviewTick((t) => t + 1),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [calibrations, pageLabels, prefs, previewTick],
  );

  // Offload dense geometry markups on a visible thumbnail onto tiny back/front Canvas2D
  // layers instead of mounting hundreds/thousands of SVG DOM nodes in a 110px card.
  const { canvasMarkups, canvasFrontMarkups, svgMarkups } = useMemo(() => {
    if (!visible || pageMarkups.length === 0) {
      return { canvasMarkups: EMPTY_MARKUPS, canvasFrontMarkups: EMPTY_MARKUPS, svgMarkups: EMPTY_MARKUPS };
    }
    return partitionMarkupsForCanvas(pageMarkups, EMPTY_KEEP_IDS, THUMB_CANVAS_MARKUP_THRESHOLD);
  }, [visible, pageMarkups]);

  // Track visibility continuously so resizing thumbnails only re-renders tiles near
  // the viewport and offscreen cards hold zero canvas/SVG memory on 300+ page sets.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          setVisible(e.isIntersecting);
          if (e.isIntersecting) onVisible(page);
        }
      },
      { rootMargin: "260px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [page, onVisible]);

  // Select all text when inline label editing starts on this page.
  useEffect(() => {
    if (!editing) return;
    cancelBlurRef.current = false;
    const el = inputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [editing]);

  const swapped = rot === 90 || rot === 270;
  const ptW = swapped ? size.h : size.w;
  const ptH = swapped ? size.w : size.h;
  const h = Math.max(1, Math.round((width * ptH) / ptW));
  const renderH = Math.max(1, Math.round((renderWidth * ptH) / ptW));

  // Clear stale pixels when switching to a different document so offscreen tiles
  // never flash the previous document's sheet when scrolled into view (keep pixels
  // stretched during slider resize of the same doc so resizing stays flicker-free).
  useEffect(() => {
    if (lastDocIdRef.current === docId) return;
    lastDocIdRef.current = docId;
    setDrawnKey("");
    const canvas = ref.current;
    if (canvas) {
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }, [docId]);

  // Release GPU backing stores for cards scrolled offscreen; re-entry hits `thumbCache` synchronously.
  useEffect(() => {
    if (visible) return;
    const canvas = ref.current;
    if (canvas && canvas.width) {
      canvas.width = 0;
      canvas.height = 0;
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
    setDrawnKey("");
  }, [visible]);

  // `docId` and `rot` belong in the key: page ops rebuild the doc under a new id,
  // and `renderWidth` settles after slider drag so rasterization stays smooth.
  const key = `${docId}:${page}:${rot}:${renderWidth}:${tick}`;

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let handle: RenderHandle | null = null;
    const reg = docRegistry.get(docId);
    const canvas = ref.current;
    if (!reg || !canvas || drawnKey === key) return;

    const blit = (bmp: ImageBitmap) => {
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(bmp, 0, 0);
      }
    };

    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const px = resolveThumbCanvasPx(renderWidth, renderH, dpr);

    // 1. Instant synchronous cache hit — zero async round-trip or blank flash!
    const cached = thumbCache.get(docId, page, rot, px.w, px.h, tick) as ImageBitmap | null;
    if (cached) {
      blit(cached);
      setDrawnKey(key);
      return;
    }

    // 2. If resizing, paint any cached resolution immediately while the crisp size renders.
    const fallback = thumbCache.getFallback(docId, page, rot, tick) as ImageBitmap | null;
    if (fallback) {
      blit(fallback);
    }

    const draw = async () => {
      try {
        const nf = nativeFor(docId);
        const useNative = nf instanceof Promise ? await nf : nf;
        if (cancelled) return;
        if (useNative) {
          const bmp = await fetchNativeThumb(docId, page, ptW, rot, px.w, px.h, tick, 400);
          if (cancelled) return;
          if (bmp) {
            blit(bmp);
            setDrawnKey(key);
            return;
          }
        }
        if (cancelled) return;
        const pdf = await reg.getPdf();
        if (cancelled) return;
        const p = await pdf.getPage(page + 1);
        if (cancelled) return;
        const quality = (px.w / Math.max(1, renderWidth)) / Math.max(1, dpr);
        handle = renderPageFrame(p, { scale: renderWidth / ptW, quality });
        const frame = await handle.done;
        if (cancelled || !frame) return;
        commitFrame(canvas, frame);
        setDrawnKey(key);
      } catch {
        /* ignore */
      }
    };
    void draw();
    return () => {
      cancelled = true;
      handle?.cancel();
    };
  }, [docId, page, rot, renderWidth, renderH, ptW, key, drawnKey, visible, tick]);

  // Paint dense static geometry markups onto the thumbnail's Canvas2D overlays.
  useLayoutEffect(() => {
    if (!visible) return;
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const s = width / Math.max(1, ptW);
    const mCanvas = markupCanvasRef.current;
    if (mCanvas && canvasMarkups.length > 0) {
      drawMarkupsCanvas(mCanvas, canvasMarkups, renderCtx, { x: 0, y: 0, w: width, h }, s, dpr);
    }
    const mfCanvas = markupFrontCanvasRef.current;
    if (mfCanvas && canvasFrontMarkups.length > 0) {
      drawMarkupsCanvas(mfCanvas, canvasFrontMarkups, renderCtx, { x: 0, y: 0, w: width, h }, s, dpr);
    }
  }, [visible, canvasMarkups, canvasFrontMarkups, renderCtx, width, h, ptW]);

  const cal = useMemo(
    () => (view.showScale ? calibrationForPage(calibrations, page) : undefined),
    [view.showScale, calibrations, page],
  );
  const vpCount = useMemo(
    () => (view.showScale ? viewportsOn(calibrations, page).length : 0),
    [view.showScale, calibrations, page],
  );
  const sheetSize = useMemo(
    () => (view.showSize ? formatSheetSize(size.w, size.h, rot, isMetricUnit(prefs.defaultUnit)) : ""),
    [view.showSize, size.w, size.h, rot, prefs.defaultUnit],
  );

  return (
    <div className={`thumb ${active ? "active" : ""} ${selected ? "selected" : ""}`}>
      <div className="thumb-canvas-wrap" ref={wrapRef} style={{ width, height: h }}>
        <canvas ref={ref} style={{ width, height: h }} />
        {visible && canvasMarkups.length > 0 && (
          <canvas
            ref={markupCanvasRef}
            className="thumb-markups"
            style={{ width, height: h, pointerEvents: "none" }}
          />
        )}
        {visible && svgMarkups.length > 0 && (
          <svg className="thumb-markups" viewBox={`0 0 ${ptW} ${ptH}`} width={width} height={h}>
            {svgMarkups.map((m) => (
              <g key={m.id} opacity={m.locked ? 0.75 : 1}>
                <MarkupSvg m={m} ctx={renderCtx} dimmed={false} />
              </g>
            ))}
          </svg>
        )}
        {visible && canvasFrontMarkups.length > 0 && (
          <canvas
            ref={markupFrontCanvasRef}
            className="thumb-markups"
            style={{ width, height: h, pointerEvents: "none" }}
          />
        )}
      </div>

      {view.showLabels && (
        <div
          className="thumb-label"
          style={{ maxWidth: Math.max(width, 52) }}
          title={editing ? undefined : `${pageLabel} — double-click or press F2 to rename`}
          onDoubleClick={(e) => {
            e.stopPropagation();
            onStartRename(page);
          }}
        >
          {editing ? (
            <input
              ref={inputRef}
              className="thumb-label-input"
              aria-label={`Page ${page + 1} label`}
              value={editValue}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => onEditChange(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  cancelBlurRef.current = true;
                  onEditCommit(0, true);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelBlurRef.current = true;
                  onEditCancel();
                } else if (e.key === "Tab") {
                  e.preventDefault();
                  cancelBlurRef.current = true;
                  onEditCommit(e.shiftKey ? -1 : 1, true);
                }
              }}
              onBlur={() => {
                if (cancelBlurRef.current) {
                  cancelBlurRef.current = false;
                  return;
                }
                onEditCommit(0, false);
              }}
            />
          ) : (
            <span className="thumb-label-text">{pageLabel}</span>
          )}
        </div>
      )}

      {view.showScale && (
        <div
          className={`thumb-scale ${cal ? "" : "unset"}`}
          style={{ maxWidth: Math.max(width, 52) }}
          title={
            cal
              ? `Scale: ${cal.label}${vpCount ? ` (+${vpCount} viewport${vpCount === 1 ? "" : "s"})` : ""} — double-click to edit`
              : "Scale not set — double-click to set page scale"
          }
          onDoubleClick={(e) => {
            e.stopPropagation();
            onOpenScale(page);
          }}
        >
          {cal ? `${cal.label}${vpCount ? ` +${vpCount}` : ""}` : "Scale not set"}
        </div>
      )}

      {view.showSize && (
        <div className="thumb-size" style={{ maxWidth: Math.max(width, 52) }} title={`Sheet size: ${sheetSize}`}>
          {sheetSize}
        </div>
      )}
    </div>
  );
});

type LocalModal =
  | null
  | { kind: "extract"; pages: number[] }
  | { kind: "insertBlank"; page: number; before: boolean }
  | { kind: "replace"; pages: number[] };

export function Thumbnails() {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const updateDoc = useDocStore((s) => s.updateDoc);
  const pageClipboard = useDocStore((s) => s.pageClipboard);
  const setStatus = useAppStore((s) => s.setStatus);
  const openDialog = useAppStore((s) => s.openDialog);
  const thumbSize = useAppStore((s) => s.thumbSize);
  const setThumbSize = useAppStore((s) => s.setThumbSize);
  const thumbView = useAppStore((s) => s.thumbView);
  const setThumbView = useAppStore((s) => s.setThumbView);
  const prefs = useAppStore((s) => s.preferences);
  const tick = useRenderBus((s) => s.tick);
  const cm = useContextMenu();

  // Group visible markups by page ONCE (O(M) instead of O(numPages * M)) and
  // preserve array identity for unaffected pages so editing a markup on page 0
  // causes zero React re-renders on pages 1..299.
  const prevPageMarkupsRef = useRef<Map<number, Markup[]>>(new Map());
  const markupsByPage = useMemo(() => {
    const next = new Map<number, Markup[]>();
    if (!doc || doc.markups.length === 0) {
      prevPageMarkupsRef.current = next;
      return next;
    }
    const hiddenLayers = new Set<string>();
    for (let i = 0; i < doc.layers.length; i++) {
      if (!doc.layers[i].visible) hiddenLayers.add(doc.layers[i].name);
    }
    for (let i = 0; i < doc.markups.length; i++) {
      const m = doc.markups[i];
      if (m.layer && hiddenLayers.has(m.layer)) continue;
      let arr = next.get(m.page);
      if (!arr) {
        arr = [];
        next.set(m.page, arr);
      }
      arr.push(m);
    }
    const prev = prevPageMarkupsRef.current;
    for (const [p, arr] of next.entries()) {
      const old = prev.get(p);
      if (old && old.length === arr.length) {
        let same = true;
        for (let i = 0; i < arr.length; i++) {
          if (old[i] !== arr[i]) {
            same = false;
            break;
          }
        }
        if (same) next.set(p, old);
      }
    }
    prevPageMarkupsRef.current = next;
    return next;
  }, [doc?.markups, doc?.layers]);

  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [listWidth, setListWidth] = useState(260);
  /** Debounced raster size so dragging the slider scales CSS at 60fps and renders sharp on settle. */
  const [renderWidth, setRenderWidth] = useState(thumbSize);
  const renderTimerRef = useRef<number | null>(null);

  // Pre-warm nearby thumbnails in the background as the user scrolls or resizes.
  const prewarmDocRef = useRef<{
    docId: string;
    numPages: number;
    pageSizes: { w: number; h: number }[];
    pageRotations: number[];
    renderWidth: number;
    tick: number;
  } | null>(null);
  prewarmDocRef.current = doc
    ? {
        docId: doc.id,
        numPages: doc.numPages,
        pageSizes: doc.pageSizes,
        pageRotations: doc.pageRotations,
        renderWidth,
        tick,
      }
    : null;
  const prewarmThrottleRef = useRef<number>(0);
  const onThumbVisible = useCallback((page: number) => {
    const info = prewarmDocRef.current;
    if (!info || info.numPages <= 1) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (now - prewarmThrottleRef.current < 120) return;
    prewarmThrottleRef.current = now;
    scheduleThumbPrewarm({ ...info, focusPage: page, windowSize: 28 });
  }, []);

  useEffect(() => {
    if (!doc || doc.numPages <= 1) return;
    scheduleThumbPrewarm({
      docId: doc.id,
      numPages: doc.numPages,
      pageSizes: doc.pageSizes,
      pageRotations: doc.pageRotations,
      focusPage: doc.currentPage,
      renderWidth,
      tick,
      windowSize: 28,
    });
  }, [doc?.id, doc?.numPages, doc?.pageSizes, doc?.pageRotations, doc?.currentPage, renderWidth, tick]);

  /** Active drop indicator (for drag-to-reorder or clipboard paste hover). */
  const [dropTarget, setDropTarget] = useState<GridDropTarget | null>(null);
  /** External OS files currently being dragged over this Thumbnails panel. */
  const [extDragFiles, setExtDragFiles] = useState<string[] | null>(null);
  const [extDropTarget, setExtDropTarget] = useState<GridDropTarget | null>(null);
  const extDropTargetRef = useRef<GridDropTarget | null>(null);
  extDropTargetRef.current = extDropTarget;
  /** Pages currently being dragged, or empty when idle. */
  const [draggingPages, setDraggingPages] = useState<number[]>([]);
  const [dragBadge, setDragBadge] = useState<{ x: number; y: number; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;

  /** Multi-selection (0-based page indices). */
  const [picked, setPicked] = useState<number[]>([]);
  const pickedRef = useRef<number[]>([]);
  pickedRef.current = picked;
  const anchorRef = useRef<number | null>(null);
  /** Moving focus end of Shift+Arrow selection so Shift+ArrowUp/Left never stalls at the anchor. */
  const focusPageRef = useRef<number | null>(null);
  /** Suppresses the trailing click fired right after a pointer drag ends. */
  const draggedRef = useRef(false);
  /** Cleanup hook for any active drag gesture if the panel unmounts mid-drag. */
  const dragCleanupRef = useRef<(() => void) | null>(null);

  /** Inline Page Label editing state (`F2` / double-click / `Tab` stepping). */
  const [editingPage, setEditingPage] = useState<number | null>(null);
  const editingPageRef = useRef<number | null>(null);
  editingPageRef.current = editingPage;
  const [editValue, setEditValue] = useState("");
  const editValueRef = useRef("");
  editValueRef.current = editValue;

  /** Local page-management modal (Extract / Insert Blank / Replace). */
  const [localModal, setLocalModal] = useState<LocalModal>(null);

  /** True when the current `thumbSize` change has not yet been persisted (slider drag / Ctrl+Wheel). */
  const sizeDirtyRef = useRef(false);

  // Measure the scrollable container's `clientWidth` (content + padding, excluding scrollbar)
  // to match `computeThumbColumns` & `fitThumbWidth` without double-subtracting `THUMB_PAD_X`.
  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    setListWidth(el.clientWidth);
    const ro = new ResizeObserver(() => {
      setListWidth(el.clientWidth);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [doc?.id]);

  // Debounce raster re-renders (and settings persistence) while sliding or wheel-zooming size.
  useEffect(() => {
    if (thumbSize === renderWidth) return;
    if (renderTimerRef.current !== null) window.clearTimeout(renderTimerRef.current);
    renderTimerRef.current = window.setTimeout(() => {
      renderTimerRef.current = null;
      setRenderWidth(thumbSize);
      if (sizeDirtyRef.current) {
        sizeDirtyRef.current = false;
        void useAppStore.getState().persistSettings();
      }
    }, 110);
    return () => {
      if (renderTimerRef.current !== null) {
        window.clearTimeout(renderTimerRef.current);
        renderTimerRef.current = null;
      }
    };
  }, [thumbSize, renderWidth]);

  // Clean up any in-flight drag gesture on unmount.
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  // Ctrl/Cmd + wheel over the thumbnails list resizes thumbnails smoothly.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const cur = useAppStore.getState().thumbSize;
      const delta = e.deltaY < 0 ? 16 : -16;
      sizeDirtyRef.current = true;
      useAppStore.getState().setThumbSize(cur + delta, false);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [doc?.id]);

  // Clear stale selection & inline edit when switching or reopening documents.
  useEffect(() => {
    setPicked([]);
    anchorRef.current = null;
    focusPageRef.current = null;
    setEditingPage(null);
    setDropTarget(null);
    setLocalModal(null);
  }, [doc?.id]);

  // Share the thumbnail selection with Set Scale & Number Pages dialogs.
  useEffect(() => {
    useAppStore.getState().setThumbSelection(doc?.id ?? "", picked);
  }, [doc?.id, picked]);

  // Keep the active page's thumbnail visible when navigating externally.
  const activePage = doc?.currentPage ?? -1;
  useEffect(() => {
    if (activePage < 0 || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-thumb="${activePage}"]`);
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activePage, doc?.id]);

  const cols = computeThumbColumns(listWidth, thumbSize);
  const multiCol = cols > 1;
  const multiColRef = useRef(multiCol);
  multiColRef.current = multiCol;
  const docRef = useRef(doc);
  docRef.current = doc;

  /** Collect bounding boxes of every rendered thumbnail card in document order. */
  const measureThumbRects = useCallback((): BoxRect[] => {
    const items = listRef.current?.querySelectorAll<HTMLElement>("[data-thumb]");
    if (!items?.length) return [];
    const out: BoxRect[] = [];
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect();
      out.push({ left: r.left, top: r.top, width: r.width, height: r.height });
    }
    return out;
  }, []);

  // Register as the external OS file drag-and-drop target for inserting pages at the
  // dropped thumbnail position (prompting the user to confirm before modifying the doc).
  useEffect(() => {
    const pointInsidePanel = (x: number, y: number): boolean => {
      const panel = panelRef.current;
      if (!panel) return false;
      const r = panel.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };

    const resolveExternalTarget = (x: number, y: number): GridDropTarget | null => {
      const rects = measureThumbRects();
      if (rects.length === 0) return null;
      return resolveGridDrop(rects, x, y, multiColRef.current);
    };

    const clearExtDrag = () => {
      setExtDragFiles((prev) => (prev ? null : prev));
      setExtDropTarget((prev) => (prev ? null : prev));
    };

    return registerThumbDropHandler({
      onDragOver(clientX, clientY, fileNames) {
        const d = docRef.current;
        if (!d || d.stampEdit || busyRef.current || !pointInsidePanel(clientX, clientY)) {
          clearExtDrag();
          return false;
        }
        // Gently auto-scroll the thumbnails container when dragging near its top/bottom edge.
        const container = listRef.current;
        if (container) {
          const cr = container.getBoundingClientRect();
          const zone = 34;
          if (clientY >= cr.top && clientY < cr.top + zone) {
            container.scrollTop -= Math.max(4, Math.round((cr.top + zone - clientY) * 0.35));
          } else if (clientY <= cr.bottom && clientY > cr.bottom - zone) {
            container.scrollTop += Math.max(4, Math.round((clientY - (cr.bottom - zone)) * 0.35));
          }
        }
        const target = resolveExternalTarget(clientX, clientY);
        setExtDragFiles(fileNames);
        setExtDropTarget(target);
        return true;
      },
      onDragLeave() {
        clearExtDrag();
      },
      onDropPaths(clientX, clientY, paths) {
        const d = docRef.current;
        if (!d || d.stampEdit || paths.length === 0 || !pointInsidePanel(clientX, clientY)) {
          clearExtDrag();
          return false;
        }
        const target = resolveExternalTarget(clientX, clientY) ?? extDropTargetRef.current;
        const gap = Math.max(0, Math.min(d.numPages, target?.index ?? d.numPages));
        clearExtDrag();

        const names = paths.map(fileBaseName);
        const where = formatDropLocation(gap, d.numPages, d.pageLabels);
        const what = formatDroppedFileSummary(names);
        const docId = d.id;
        const docName = d.name;

        void (async () => {
          const ans = await askChoice({
            title: paths.length === 1 ? `Insert “${names[0]}”?` : `Insert ${paths.length} files?`,
            message: `Add ${what} ${where} in “${docName}”?`,
            choices: [
              { id: "insert", label: "Insert here", primary: true },
              { id: "open", label: paths.length === 1 ? "Open as new tab" : "Open as new tabs" },
              { id: "cancel", label: "Cancel" },
            ],
          });
          if (ans === "insert") {
            await insertPagesFromPaths(docId, paths, gap, setBusy, setStatus);
          } else if (ans === "open") {
            for (const p of paths) await openPath(p);
          }
        })();
        return true;
      },
      onDropFiles(clientX, clientY, files) {
        const d = docRef.current;
        if (!d || d.stampEdit || files.length === 0 || !pointInsidePanel(clientX, clientY)) {
          clearExtDrag();
          return false;
        }
        const target = resolveExternalTarget(clientX, clientY) ?? extDropTargetRef.current;
        const gap = Math.max(0, Math.min(d.numPages, target?.index ?? d.numPages));
        clearExtDrag();

        const names = files.map((f) => f.name);
        const where = formatDropLocation(gap, d.numPages, d.pageLabels);
        const what = formatDroppedFileSummary(names);
        void (async () => {
          const ans = await askChoice({
            title: files.length === 1 ? `Insert “${names[0]}”?` : `Insert ${files.length} files?`,
            message: `Inserting pages from external files requires the desktop app. Open ${what} as ${files.length === 1 ? "a new tab" : "new tabs"} instead (dropped ${where})?`,
            choices: [
              { id: "open", label: files.length === 1 ? "Open as new tab" : "Open as new tabs", primary: true },
              { id: "cancel", label: "Cancel" },
            ],
          });
          if (ans === "open") {
            for (const f of files) await openBytes(f.name, await f.arrayBuffer());
          }
        })();
        return true;
      },
    });
  }, [measureThumbRects, setStatus]);

  const startRename = useCallback((page: number) => {
    const d = useDocStore.getState().docs.find((x) => x.id === useDocStore.getState().activeId);
    if (!d || page < 0 || page >= d.numPages) return;
    if (!useAppStore.getState().thumbView.showLabels) {
      useAppStore.getState().setThumbView({ showLabels: true });
    }
    setEditingPage(page);
    setEditValue(d.pageLabels[page] ?? String(page + 1));
    setPicked([page]);
    anchorRef.current = page;
    focusPageRef.current = page;
  }, []);

  const commitRename = useCallback(
    (step: -1 | 0 | 1 = 0, refocus = false) => {
      const p = editingPageRef.current;
      if (p === null) return;
      const ds = useDocStore.getState();
      const d = ds.docs.find((x) => x.id === ds.activeId);
      if (!d) {
        setEditingPage(null);
        return;
      }
      const prevLabel = d.pageLabels[p] ?? String(p + 1);
      const nextLabels = updateSinglePageLabel(d.pageLabels, d.numPages, p, editValueRef.current);
      if (nextLabels[p] !== prevLabel) {
        updateDoc(d.id, { pageLabels: nextLabels, dirty: true });
      }
      if (step !== 0) {
        const next = p + step;
        if (next >= 0 && next < d.numPages) {
          setEditingPage(next);
          setEditValue(nextLabels[next] ?? String(next + 1));
          setPicked([next]);
          anchorRef.current = next;
          focusPageRef.current = next;
          navigate(next);
          return;
        }
      }
      setEditingPage(null);
      if (refocus) requestAnimationFrame(() => listRef.current?.focus());
    },
    [updateDoc],
  );

  const cancelRename = useCallback(() => {
    setEditingPage(null);
    requestAnimationFrame(() => listRef.current?.focus());
  }, []);

  const openScaleFor = useCallback((page: number) => {
    const curPicked = pickedRef.current;
    const group = curPicked.length > 1 && curPicked.includes(page) ? [...curPicked].sort((a, b) => a - b) : [page];
    openSetScaleDialog({
      page,
      selectedPages: group,
      initialRange: group.length > 1 ? "selected" : "current",
    });
  }, []);

  // Kept unconditionally above the early `!doc` return so hook order never changes on first doc open.
  const draggingSet = useMemo(() => new Set(draggingPages), [draggingPages]);
  const pickedSet = useMemo(() => new Set(picked), [picked]);

  if (!doc) return <div className="panel-empty">No document open</div>;

  /** Sorted unique selected pages, or `[doc.currentPage]` when nothing is explicitly selected. */
  const pageTargets = (): number[] => {
    const raw = picked.length ? picked : [doc.currentPage];
    return [...new Set(raw)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  };

  /** Target group for a right-click on `page`: whole selection if `page` is inside it, else `[page]`. */
  const groupFor = (page: number): number[] =>
    picked.length > 1 && picked.includes(page)
      ? [...new Set(picked)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b)
      : [page];

  const copiedWhat = (pages: number[]): string =>
    pages.length === 1 ? `Page ${doc.pageLabels[pages[0]] ?? pages[0] + 1}` : `${new Set(pages).size} pages`;

  const applyBookmarkLabels = () => {
    const { labels, matched } = pageLabelsFromBookmarks(doc.bookmarks, doc.numPages, doc.pageLabels);
    if (matched === 0) {
      void showAlert("Create Page Labels from Bookmarks", "This document has no bookmarks pointing to pages.");
      return;
    }
    updateDoc(doc.id, { pageLabels: labels, dirty: true });
    if (!thumbView.showLabels) setThumbView({ showLabels: true });
    setStatus(`Created ${matched} page label${matched === 1 ? "" : "s"} from bookmarks`);
  };

  const runCropPrompt = async (pages: number[]) => {
    const ans = await askText({
      title: pages.length > 1 ? `Crop ${pages.length} pages` : `Crop page ${doc.pageLabels[pages[0]] ?? pages[0] + 1}`,
      message: "Uniform margin to trim off all four sides (in points; 72 pt = 1 inch):",
      initial: "36",
      hint: "Ctrl+Z undoes the crop.",
      confirmLabel: "Crop",
    });
    if (!ans) return;
    const pts = parseFloat(ans.trim());
    if (!Number.isFinite(pts) || pts <= 0) {
      void showAlert("Invalid margin", "Enter a positive number of points (e.g. 36).");
      return;
    }
    await cropPagesUniform(doc.id, pages, pts, setBusy, setStatus);
  };

  const runFlattenPages = async (pages: number[]) => {
    const set = new Set(pages);
    const ids = doc.markups.filter((m) => set.has(m.page)).map((m) => m.id);
    if (ids.length === 0) {
      await flattenAllInteractive(pages[0]);
      return;
    }
    await flattenMarkups(doc.id, ids);
  };

  const buildPageMenu = (group: number[], pasteAt: number, focusPage: number): CtxItem[] => {
    const clip = useDocStore.getState().pageClipboard;
    const multi = group.length > 1;
    const labelSuffix = multi ? ` (${group.length} pages)` : "";
    const hasMarkups = doc.markups.some((m) => group.includes(m.page));
    return [
      { label: "Go to Page", onClick: () => navigate(focusPage) },
      { label: "Rename Page Label", shortcut: "F2", onClick: () => startRename(focusPage) },
      {
        label: multi ? `Set Scale (${group.length} pages)…` : "Set Scale…",
        onClick: () =>
          openSetScaleDialog({
            page: focusPage,
            selectedPages: group,
            initialRange: multi ? "selected" : "current",
          }),
      },
      { separator: true, label: "" },
      {
        label: multi ? `Cut ${group.length} Pages` : "Cut Page",
        shortcut: "Ctrl+X",
        disabled: doc.numPages <= group.length || busy,
        onClick: () => void cutPages(doc.id, group, setBusy, setStatus),
      },
      {
        label: multi ? `Copy ${group.length} Pages` : `Copy Page ${doc.pageLabels[focusPage] ?? focusPage + 1}`,
        shortcut: "Ctrl+C",
        onClick: () => {
          void copyPagesSafe(doc.id, group).then((ok) => {
            if (ok) setStatus(`${copiedWhat(group)} copied — Ctrl+V or right-click to paste into any open document`);
          });
        },
      },
      {
        label: `Copy Page ${doc.pageLabels[focusPage] ?? focusPage + 1} to Snapshot`,
        disabled: busy,
        onClick: () => {
          const sz = viewPageSize(doc.pageSizes[focusPage], doc.pageRotations[focusPage] ?? 0);
          void captureSnapshot(doc.id, focusPage, { x0: 0, y0: 0, x1: sz.w, y1: sz.h });
        },
      },
      {
        label: clip
          ? `Paste ${clip.pages.length} Page${clip.pages.length === 1 ? "" : "s"} (${formatPasteLocation(pasteAt, doc.numPages)})`
          : "Paste Pages",
        shortcut: "Ctrl+V",
        disabled: !clip || busy,
        onClick: () => void pastePages(doc.id, pasteAt, setBusy, setStatus),
      },
      {
        label: `Duplicate${multi ? ` ${group.length} Pages` : " Page"}`,
        disabled: busy,
        onClick: () => void duplicatePages(doc.id, group, setBusy, setStatus),
      },
      {
        label: "Apply Stamp…",
        onClick: () => openDialog("batch"),
      },
      { separator: true, label: "" },
      {
        label: "Insert Pages",
        disabled: busy,
        submenu: [
          {
            label: "Insert Blank Page Before",
            onClick: () => {
              const sz = viewPageSize(doc.pageSizes[focusPage], doc.pageRotations[focusPage] ?? 0);
              void insertBlankPages(doc.id, { at: focusPage, before: true, count: 1, width: sz.w, height: sz.h }, setBusy, setStatus);
            },
          },
          {
            label: "Insert Blank Page After",
            onClick: () => {
              const sz = viewPageSize(doc.pageSizes[focusPage], doc.pageRotations[focusPage] ?? 0);
              void insertBlankPages(doc.id, { at: focusPage, before: false, count: 1, width: sz.w, height: sz.h }, setBusy, setStatus);
            },
          },
          {
            label: "Insert Blank Pages…",
            onClick: () => setLocalModal({ kind: "insertBlank", page: focusPage, before: false }),
          },
          { separator: true, label: "" },
          {
            label: "Insert Pages from File Before…",
            onClick: () => void insertPagesFromFiles(doc.id, focusPage, setBusy, setStatus),
          },
          {
            label: "Insert Pages from File After…",
            onClick: () => void insertPagesFromFiles(doc.id, focusPage + 1, setBusy, setStatus),
          },
        ],
      },
      {
        label: `Replace Pages${labelSuffix}…`,
        disabled: busy,
        onClick: () => setLocalModal({ kind: "replace", pages: group }),
      },
      {
        label: `Extract Pages${labelSuffix}…`,
        disabled: busy,
        onClick: () => setLocalModal({ kind: "extract", pages: group }),
      },
      {
        label: `Rotate Pages${labelSuffix}`,
        disabled: busy,
        submenu: [
          { label: "Rotate Clockwise 90°", onClick: () => void rotatePages(doc.id, group, 90, setBusy, setStatus) },
          { label: "Rotate Counterclockwise 90°", onClick: () => void rotatePages(doc.id, group, 270, setBusy, setStatus) },
          { label: "Rotate 180°", onClick: () => void rotatePages(doc.id, group, 180, setBusy, setStatus) },
        ],
      },
      {
        label: multi ? `Reverse ${group.length} Selected Pages` : "Reverse All Pages",
        disabled: doc.numPages < 2 || busy,
        onClick: () => void reversePages(doc.id, multi ? group : [], setBusy, setStatus),
      },
      {
        label: `Crop Pages${labelSuffix}…`,
        disabled: busy,
        onClick: () => void runCropPrompt(group),
      },
      {
        label: "Page Setup / Resize Pages…",
        onClick: () => openDialog("optimize", { tab: "resize", pages: group }),
      },
      {
        label: "Split Document…",
        onClick: () => openDialog("optimize", { tab: "split" }),
      },
      { separator: true, label: "" },
      {
        label: "Page Labels",
        submenu: [
          { label: "Rename Page Label", shortcut: "F2", onClick: () => startRename(focusPage) },
          { label: "Number Pages…", onClick: () => openDialog("numberPages", { pages: group }) },
          { label: "Create Page Labels (AutoMark)…", onClick: () => openDialog("automark") },
          { label: "Create Page Labels from Bookmarks", onClick: applyBookmarkLabels },
        ],
      },
      {
        label: `Export Pages${labelSuffix}…`,
        onClick: () => openDialog("optimize", { tab: "export", pages: group }),
      },
      {
        label: "Color Processing…",
        onClick: () => openDialog("colorProcessing", { pages: group }),
      },
      {
        label: hasMarkups ? `Flatten Markups${labelSuffix}…` : "Flatten Markups…",
        disabled: doc.markups.length === 0 || busy,
        onClick: () => void runFlattenPages(group),
      },
      {
        label: "Markup Summary",
        submenu: [
          { label: "PDF Summary Report…", onClick: () => void exportMarkupsList("pdf") },
          { label: "Excel Takeoff (.xlsx)…", onClick: () => void exportMarkupsList("xlsx") },
          { separator: true, label: "" },
          { label: "CSV…", onClick: () => void exportMarkupsList("csv") },
          { label: "XML…", onClick: () => void exportMarkupsList("xml") },
          { label: "JSON…", onClick: () => void exportMarkupsList("json") },
        ],
      },
      {
        label: `Print Pages${labelSuffix}…`,
        onClick: () => openDialog("print", { pages: group }),
      },
      { separator: true, label: "" },
      {
        label: multi ? `Delete ${group.length} Pages…` : "Delete Page…",
        shortcut: DELETE_SHORTCUT,
        danger: true,
        disabled: doc.numPages <= group.length || busy,
        onClick: () => void deletePages(doc.id, group, setBusy, setStatus),
      },
    ];
  };

  const openThumbnailsMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const targets = pageTargets();
    const focus = targets[0] ?? doc.currentPage;
    cm.show(r.left, r.bottom + 2, [
      ...buildPageMenu(targets, Math.min(doc.numPages, (targets[targets.length - 1] ?? doc.currentPage) + 1), focus),
      { separator: true, label: "" },
      {
        label: "Select All Pages",
        shortcut: "Ctrl+A",
        onClick: () => {
          setPicked(Array.from({ length: doc.numPages }, (_, i) => i));
          listRef.current?.focus();
        },
      },
    ]);
  };

  const openLabelsMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const targets = pageTargets();
    const focus = targets[0] ?? doc.currentPage;
    cm.show(r.left, r.bottom + 2, [
      {
        label: "Page Label",
        checked: thumbView.showLabels,
        onClick: () => setThumbView({ showLabels: !thumbView.showLabels }),
      },
      {
        label: "Page Scale",
        checked: thumbView.showScale,
        onClick: () => setThumbView({ showScale: !thumbView.showScale }),
      },
      {
        label: "Page Size",
        checked: thumbView.showSize,
        onClick: () => setThumbView({ showSize: !thumbView.showSize }),
      },
      { separator: true, label: "" },
      { label: "Rename Page Label", shortcut: "F2", onClick: () => startRename(focus) },
      { label: "Number Pages…", onClick: () => openDialog("numberPages", { pages: targets }) },
      { label: "Create Page Labels (AutoMark)…", onClick: () => openDialog("automark") },
      { label: "Create Page Labels from Bookmarks", onClick: applyBookmarkLabels },
    ]);
  };

  const openInsertMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const targets = pageTargets();
    const last = targets[targets.length - 1] ?? doc.currentPage;
    const sz = viewPageSize(doc.pageSizes[last], doc.pageRotations[last] ?? 0);
    cm.show(r.left, r.bottom + 2, [
      {
        label: "Insert Blank Page After Current",
        disabled: busy,
        onClick: () => void insertBlankPages(doc.id, { at: last, before: false, count: 1, width: sz.w, height: sz.h }, setBusy, setStatus),
      },
      {
        label: "Insert Blank Pages…",
        disabled: busy,
        onClick: () => setLocalModal({ kind: "insertBlank", page: last, before: false }),
      },
      { separator: true, label: "" },
      {
        label: "Insert Pages from File…",
        disabled: busy,
        onClick: () => void insertPagesFromFiles(doc.id, last + 1, setBusy, setStatus),
      },
      {
        label: "Replace Pages…",
        disabled: busy,
        onClick: () => setLocalModal({ kind: "replace", pages: targets }),
      },
    ]);
  };

  const onThumbClick = (e: React.MouseEvent, page: number) => {
    if (draggedRef.current) {
      draggedRef.current = false;
      return;
    }
    if (editingPage !== null && editingPage !== page) commitRename(0);
    if (e.shiftKey && anchorRef.current !== null) {
      const [a, b] = [Math.min(anchorRef.current, page), Math.max(anchorRef.current, page)];
      setPicked(Array.from({ length: b - a + 1 }, (_, i) => a + i));
      focusPageRef.current = page;
    } else if (e.ctrlKey || e.metaKey) {
      setPicked((cur) => (cur.includes(page) ? cur.filter((p) => p !== page) : [...cur, page]));
      anchorRef.current = page;
      focusPageRef.current = page;
    } else {
      setPicked([page]);
      anchorRef.current = page;
      focusPageRef.current = page;
      navigate(page);
    }
  };

  const canPaste = !!pageClipboard;
  const activeDropTarget = extDragFiles ? extDropTarget : dropTarget;
  const caretLive = draggingPages.length > 0 || canPaste || extDragFiles !== null;

  const onMove = (e: React.MouseEvent) => {
    if (!caretLive || draggingPages.length > 0) return;
    setDropTarget(resolveGridDrop(measureThumbRects(), e.clientX, e.clientY, multiCol));
  };

  const onContext = (e: React.MouseEvent, page: number) => {
    e.preventDefault();
    const target = resolveGridDrop(measureThumbRects(), e.clientX, e.clientY, multiCol);
    setDropTarget(target);
    const group = groupFor(page);
    cm.show(e.clientX, e.clientY, buildPageMenu(group, target?.index ?? page + 1, page));
  };

  const onEmptyArea = (e: React.MouseEvent) => {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    const page = doc.numPages - 1;
    const sz = viewPageSize(doc.pageSizes[page], doc.pageRotations[page] ?? 0);
    const clip = useDocStore.getState().pageClipboard;
    cm.show(e.clientX, e.clientY, [
      {
        label: `Insert Blank Page at End`,
        disabled: busy,
        onClick: () => void insertBlankPages(doc.id, { at: page, before: false, count: 1, width: sz.w, height: sz.h }, setBusy, setStatus),
      },
      {
        label: "Insert Blank Pages…",
        disabled: busy,
        onClick: () => setLocalModal({ kind: "insertBlank", page, before: false }),
      },
      {
        label: "Insert Pages from File at End…",
        disabled: busy,
        onClick: () => void insertPagesFromFiles(doc.id, doc.numPages, setBusy, setStatus),
      },
      ...(clip
        ? [
            { separator: true, label: "" },
            {
              label: `Paste ${clip.pages.length} Page${clip.pages.length === 1 ? "" : "s"} at End`,
              disabled: busy,
              onClick: () => void pastePages(doc.id, doc.numPages, setBusy, setStatus),
            },
          ]
        : []),
      { separator: true, label: "" },
      { label: "Select All Pages", shortcut: "Ctrl+A", onClick: () => setPicked(Array.from({ length: doc.numPages }, (_, i) => i)) },
    ]);
  };

  /**
   * Pointer-driven 2D drag-to-reorder supporting both single and multi-page selections,
   * horizontal or vertical insertion carets, and auto-scroll near the container edges.
   */
  const startDrag = (e: React.PointerEvent, from: number) => {
    if (busy || e.button !== 0 || editingPage !== null) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const moving =
      picked.length > 1 && picked.includes(from)
        ? [...new Set(picked)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b)
        : [from];
    const badgeText =
      moving.length > 1
        ? `${moving.length} pages`
        : `Page ${doc.pageLabels[from] ?? from + 1}`;
    let active = false;
    let lastTarget: GridDropTarget | null = null;
    let autoScrollRaf: number | null = null;
    let lastClientX = startX;
    let lastClientY = startY;

    const hitAt = (x: number, y: number): GridDropTarget | null => {
      const container = listRef.current;
      if (!container) return null;
      const r = container.getBoundingClientRect();
      const slack = 20;
      if (x < r.left - slack || x > r.right + slack || y < r.top - slack || y > r.bottom + slack) return null;
      return resolveGridDrop(measureThumbRects(), x, y, multiCol);
    };

    const tickAutoScroll = () => {
      const container = listRef.current;
      if (!active || !container) {
        autoScrollRaf = null;
        return;
      }
      const r = container.getBoundingClientRect();
      const zone = 34;
      const prevTop = container.scrollTop;
      if (lastClientY < r.top + zone) {
        container.scrollTop -= Math.max(4, Math.round((r.top + zone - lastClientY) * 0.35));
      } else if (lastClientY > r.bottom - zone) {
        container.scrollTop += Math.max(4, Math.round((lastClientY - (r.bottom - zone)) * 0.35));
      }
      if (container.scrollTop !== prevTop) {
        const next = hitAt(lastClientX, lastClientY);
        lastTarget = next;
        setDropTarget(next);
      }
      autoScrollRaf = requestAnimationFrame(tickAutoScroll);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("keydown", onEscape);
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
      if (autoScrollRaf !== null) {
        cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
      setDraggingPages([]);
      setDragBadge(null);
      setDropTarget(null);
    };

    const onPointerMove = (ev: PointerEvent) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
        active = true;
        setDraggingPages(moving);
        autoScrollRaf = requestAnimationFrame(tickAutoScroll);
      }
      const next = hitAt(ev.clientX, ev.clientY);
      lastTarget = next;
      setDropTarget(next);
      setDragBadge({ x: ev.clientX + 12, y: ev.clientY + 12, text: badgeText });
    };

    const onPointerUp = (ev: PointerEvent) => {
      const wasActive = active;
      const finalTarget = wasActive ? hitAt(ev.clientX, ev.clientY) ?? lastTarget : null;
      if (wasActive) {
        // Suppress the synthetic `click` fired right after releasing a drag so
        // multi-selection isn't wiped on a no-op drop or before async reorder lands.
        draggedRef.current = true;
        requestAnimationFrame(() => {
          draggedRef.current = false;
        });
      }
      cleanup();
      if (!wasActive || !finalTarget) return;
      void movePages(doc.id, moving, finalTarget.index, setBusy, setStatus).then((landed) => {
        if (landed?.length) {
          setPicked(landed);
          anchorRef.current = landed[0];
          focusPageRef.current = landed[0];
          requestAnimationFrame(() => navigate(landed[0]));
        }
      });
    };

    const onPointerCancel = () => {
      if (active) {
        draggedRef.current = true;
        requestAnimationFrame(() => {
          draggedRef.current = false;
        });
      }
      cleanup();
    };

    const onEscape = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && active) {
        ev.preventDefault();
        cleanup();
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("keydown", onEscape);
  };

  /** Keyboard handling while focus is inside the Thumbnails panel. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editingPage !== null) return;
    const mod = e.ctrlKey || e.metaKey;

    // F2 renames the selected/current page label inline (AEC PDF standard).
    if (e.key === "F2" && !mod && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      startRename(pageTargets()[0] ?? doc.currentPage);
      return;
    }

    if ((e.key === "Delete" || e.key === "Backspace") && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!busy) void deletePages(doc.id, pageTargets(), setBusy, setStatus);
      return;
    }

    if (e.key === "Escape" && picked.length) {
      e.preventDefault();
      e.stopPropagation();
      setPicked([]);
      anchorRef.current = null;
      focusPageRef.current = null;
      return;
    }

    // Arrow / Home / End navigation across 1-col list or multi-col grid
    if (!mod && !e.altKey && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      const cur = focusPageRef.current ?? (picked.length ? picked[picked.length - 1] : doc.currentPage);
      let next = cur;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = doc.numPages - 1;
      else if (e.key === "ArrowLeft") next = cur - 1;
      else if (e.key === "ArrowRight") next = cur + 1;
      else if (e.key === "ArrowUp") next = multiCol ? (cur - cols >= 0 ? cur - cols : cur) : cur - 1;
      else if (e.key === "ArrowDown") next = cur + (multiCol ? cols : 1);
      next = Math.max(0, Math.min(doc.numPages - 1, next));
      focusPageRef.current = next;
      if (e.shiftKey) {
        const anchor = anchorRef.current ?? cur;
        anchorRef.current = anchor;
        const [a, b] = [Math.min(anchor, next), Math.max(anchor, next)];
        setPicked(Array.from({ length: b - a + 1 }, (_, i) => a + i));
      } else {
        setPicked([next]);
        anchorRef.current = next;
      }
      navigate(next);
      return;
    }

    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === "a") {
      e.preventDefault();
      e.stopPropagation();
      setPicked(Array.from({ length: doc.numPages }, (_, i) => i));
      anchorRef.current = 0;
      focusPageRef.current = Math.max(0, doc.numPages - 1);
    } else if (k === "x") {
      e.preventDefault();
      e.stopPropagation();
      if (!busy) void cutPages(doc.id, pageTargets(), setBusy, setStatus);
    } else if (k === "c") {
      e.preventDefault();
      e.stopPropagation();
      const pages = pageTargets();
      void copyPagesSafe(doc.id, pages).then((ok) => {
        if (ok) setStatus(`${copiedWhat(pages)} copied — Ctrl+V in any document's thumbnails to paste`);
      });
    } else if (k === "v") {
      e.preventDefault();
      e.stopPropagation();
      if (!useDocStore.getState().pageClipboard || busy) return;
      const targets = pageTargets();
      const defaultGap = (targets[targets.length - 1] ?? doc.currentPage) + 1;
      void pastePages(doc.id, dropTarget?.index ?? defaultGap, setBusy, setStatus);
    }
  };

  const targetsNow = pageTargets();

  return (
    <div className={`thumbnails-panel ${extDragFiles ? "ext-drag-over" : ""}`} ref={panelRef}>
      {/* AEC-style top panel toolbar */}
      <div className="panel-toolbar thumb-toolbar" role="toolbar" aria-label="Thumbnails toolbar">
        <button
          type="button"
          className="mini-btn thumb-tb-btn"
          title="Thumbnails menu — Insert, Replace, Extract, Rotate, Number Pages, Split…"
          onClick={openThumbnailsMenu}
        >
          <ThumbIcon name="menu" />
          <span className="thumb-tb-caret">▾</span>
        </button>
        <button
          type="button"
          className={`mini-btn thumb-tb-btn ${thumbView.showLabels || thumbView.showScale || thumbView.showSize ? "active" : ""}`}
          title="Labels — Toggle Page Label, Page Scale, Page Size & Labeling tools"
          onClick={openLabelsMenu}
        >
          <ThumbIcon name="labels" />
          <span>Labels</span>
          <span className="thumb-tb-caret">▾</span>
        </button>
        <button
          type="button"
          className="mini-btn thumb-tb-btn"
          title="Create Page Labels (AutoMark from page regions)…"
          onClick={() => openDialog("automark")}
        >
          <ThumbIcon name="automark" />
        </button>
        <button
          type="button"
          className="mini-btn thumb-tb-btn"
          title="Insert or Replace Pages…"
          disabled={busy}
          onClick={openInsertMenu}
        >
          <ThumbIcon name="insert" />
        </button>
        <button
          type="button"
          className="mini-btn thumb-tb-btn"
          title="Rotate selected page(s) counterclockwise 90°"
          disabled={busy}
          onClick={() => void rotatePages(doc.id, targetsNow, 270, setBusy, setStatus)}
        >
          <ThumbIcon name="rot-ccw" />
        </button>
        <button
          type="button"
          className="mini-btn thumb-tb-btn"
          title="Rotate selected page(s) clockwise 90°"
          disabled={busy}
          onClick={() => void rotatePages(doc.id, targetsNow, 90, setBusy, setStatus)}
        >
          <ThumbIcon name="rot-cw" />
        </button>
        {picked.length > 1 && (
          <span className="thumb-sel-badge" title={`${picked.length} pages selected — Esc to clear`}>
            {picked.length} sel
          </span>
        )}
      </div>

      {/* Scrollable thumbnail list / auto-reflow multi-column grid */}
      <div
        className={`thumbnails ${multiCol ? "thumb-grid" : ""}`}
        ref={listRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onMouseMove={onMove}
        onMouseLeave={() => draggingPages.length === 0 && setDropTarget(null)}
        onContextMenu={onEmptyArea}
      >
        {Array.from({ length: doc.numPages }, (_, i) => {
          const dropSide = caretLive && activeDropTarget?.anchor === i ? activeDropTarget.side : undefined;
          const dropAxis = dropSide ? (activeDropTarget?.verticalBar ? "v" : "h") : undefined;
          return (
            <div
              key={i}
              data-thumb={i}
              data-drop={dropSide}
              data-drop-axis={dropAxis}
              className={draggingSet.has(i) ? "thumb-dragging" : undefined}
              onPointerDown={(e) => startDrag(e, i)}
              onClick={(e) => onThumbClick(e, i)}
              onContextMenu={(e) => onContext(e, i)}
            >
              <Thumb
                docId={doc.id}
                page={i}
                size={doc.pageSizes[i] ?? DEFAULT_PAGE_SIZE}
                rot={doc.pageRotations[i] ?? 0}
                pageLabel={doc.pageLabels[i] ?? String(i + 1)}
                pageLabels={doc.pageLabels}
                pageMarkups={markupsByPage.get(i) ?? EMPTY_MARKUPS}
                calibrations={doc.calibrations}
                prefs={prefs}
                tick={tick}
                active={i === doc.currentPage}
                selected={pickedSet.has(i)}
                width={thumbSize}
                renderWidth={renderWidth}
                view={thumbView}
                editing={editingPage === i}
                editValue={editingPage === i ? editValue : ""}
                onEditChange={setEditValue}
                onEditCommit={commitRename}
                onEditCancel={cancelRename}
                onStartRename={startRename}
                onOpenScale={openScaleFor}
                onVisible={onThumbVisible}
              />
            </div>
          );
        })}
      </div>

      {extDragFiles && (
        <div className="thumb-drop-hint">
          Drop to insert <b>{formatDroppedFileSummary(extDragFiles)}</b>{" "}
          {formatDropLocation(extDropTarget?.index ?? doc.numPages, doc.numPages, doc.pageLabels)}
        </div>
      )}

      {canPaste && !extDragFiles && (
        <div className="thumb-clip-hint">
          {pageClipboard!.pages.length} page{pageClipboard!.pages.length === 1 ? "" : "s"} copied from{" "}
          <b>{pageClipboard!.docName}</b> — Ctrl+V or right-click to paste at the line
        </div>
      )}

      {/* AEC-style bottom thumbnail resize bar */}
      <div className="panel-toolbar thumb-sizer-bottom" aria-label="Thumbnail size controls">
        <button
          type="button"
          className="mini-btn thumb-size-btn"
          title="Smaller thumbnails (or Ctrl+Scroll down)"
          aria-label="Smaller thumbnails"
          onClick={() => {
            const next = thumbSize - THUMB_STEP;
            setThumbSize(next);
            setRenderWidth(Math.max(THUMB_MIN, next));
          }}
          disabled={thumbSize <= THUMB_MIN}
        >
          <ThumbIcon name="size-sm" />
        </button>
        <input
          type="range"
          min={THUMB_MIN}
          max={THUMB_MAX}
          step={2}
          value={thumbSize}
          title={`Thumbnail width: ${thumbSize}px (${cols} column${cols === 1 ? "" : "s"}) — Ctrl+Scroll also resizes`}
          aria-label="Thumbnail size"
          onChange={(e) => {
            sizeDirtyRef.current = true;
            setThumbSize(Number(e.target.value), false);
          }}
          onPointerUp={(e) => {
            setRenderWidth(thumbSize);
            if (sizeDirtyRef.current) {
              sizeDirtyRef.current = false;
              void useAppStore.getState().persistSettings();
            }
            // Return focus out of the range input after a mouse drag so Alt+T / Ctrl+Z stay active.
            e.currentTarget.blur();
          }}
          onKeyUp={() => {
            if (sizeDirtyRef.current) {
              sizeDirtyRef.current = false;
              void useAppStore.getState().persistSettings();
            }
          }}
          onBlur={() => {
            if (sizeDirtyRef.current) {
              sizeDirtyRef.current = false;
              void useAppStore.getState().persistSettings();
            }
          }}
          style={{ flex: 1, minWidth: 0 }}
        />
        <button
          type="button"
          className="mini-btn thumb-size-btn"
          title="Larger thumbnails (or Ctrl+Scroll up)"
          aria-label="Larger thumbnails"
          onClick={() => {
            const next = thumbSize + THUMB_STEP;
            setThumbSize(next);
            setRenderWidth(Math.min(THUMB_MAX, next));
          }}
          disabled={thumbSize >= THUMB_MAX}
        >
          <ThumbIcon name="size-lg" />
        </button>
        <button
          type="button"
          className="mini-btn thumb-size-btn"
          title="Fit thumbnail width to panel"
          aria-label="Fit thumbnail width to panel"
          onClick={() => {
            const w = fitThumbWidth(listWidth);
            setThumbSize(w);
            setRenderWidth(w);
          }}
        >
          <ThumbIcon name="fit" />
        </button>
        <span
          className="thumb-size-readout"
          title={`${thumbSize}px wide · ${cols} column${cols === 1 ? "" : "s"} · drag panel edge to widen`}
        >
          {cols > 1 ? `${cols}×` : `${thumbSize}px`}
        </span>
      </div>

      {/* Floating badge while dragging one or more page thumbnails */}
      {dragBadge && (
        <div className="tab-tear-label" style={{ left: dragBadge.x, top: dragBadge.y }}>
          {dragBadge.text}
        </div>
      )}

      {/* Local page-operation modals */}
      {localModal && (
        <Suspense fallback={null}>
          {localModal.kind === "extract" && (
            <ExtractPagesDialog docId={doc.id} initialPages={localModal.pages} onClose={() => setLocalModal(null)} />
          )}
          {localModal.kind === "insertBlank" && (
            <InsertBlankDialog
              docId={doc.id}
              initialPage={localModal.page}
              initialBefore={localModal.before}
              onClose={() => setLocalModal(null)}
            />
          )}
          {localModal.kind === "replace" && (
            <ReplacePagesDialog docId={doc.id} initialPages={localModal.pages} onClose={() => setLocalModal(null)} />
          )}
        </Suspense>
      )}
    </div>
  );
}
