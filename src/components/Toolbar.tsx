import React from "react";
import { useShallow } from "zustand/react/shallow";
import { DEFAULT_TOOL_PROPS, MAX_PANES, presetAppearance, toolProps, useAppStore, type SidebarPanel, type ToolId } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import {
  applyDocumentRedactions,
  closeDocumentInteractive,
  exportMarkupsList,
  flipSelection,
  importPatFile,
  openFilesInteractive,
  printActiveDocument,
  saveActiveDocument,
} from "../core/actions";
import { arrangeCapabilities } from "../core/arrange";
import { pasteFromOs } from "../core/clipboard";
import { flattenAllInteractive } from "../core/flatten";
import { navigateDelta } from "./Viewport";
import { LineStylePicker } from "./LineStylePicker";
import { LineWidthPicker } from "./LineWidthPicker";
import { ColorPicker, type ColorDragHooks } from "./ColorPicker";
import { fillAlpha, FILLED_ENDINGS, LINE_ENDINGS, lineEndings, type LineEnding, type Markup } from "../types";
import { appearanceOf, hasFill } from "../core/appearance";
import {
  BUILTIN_TOOLBARS,
  COMMAND_BY_ID,
  isToolbarVisible,
  resolveToolbarRows,
  TOOL_LABELS,
  toolbarMoveChangesLayout,
  type CommandDef,
  type CommandId,
  type ControlId,
  type ToolbarDropTarget,
  type ToolbarItem,
} from "../core/toolbars";
import { DRAG_THRESHOLD } from "../core/pointerDrag";
import { useContextMenu, type CtxItem } from "./ContextMenu";
import { openSetScaleDialog } from "./SetScaleDialog";
import { calibrationForPage, GROUPED_SCALE_PRESETS, resolveSketchUnit } from "../core/measure";
import {
  parseSketchScaleValue,
  sanitizeSketchScale,
  sanitizeSketchUnit,
  SKETCH_UNITS,
  sketchDimsTarget,
  sketchPageOptionLabel,
  sketchScaleValue,
} from "../core/sketch";
import {
  addUnlinkedFlag,
  deleteSelectedFlag,
  openFlagAction,
  openFlagProperties,
  resolveSelectedFlag,
} from "../core/flagActions";

/** Tools whose stroke can carry start/end adornments (measure-length is a line tool too). */
const LINE_CAP_TYPES = ["line", "polyline", "dimension", "leader", "arc", "measure-length", "measure-polylength"];

/** Compact SVG icon set (16x16 stroke icons). */
export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  const s = { width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  switch (name) {
    case "open":
      return <svg {...s}><path d="M2 4h4l1.5 2H14v7H2z" /></svg>;
    case "save":
      return <svg {...s}><path d="M3 3h8l2 2v8H3z" /><path d="M5 3v4h5V3M5 13v-4h6v4" /></svg>;
    case "print":
      return <svg {...s}><path d="M4 6V2h8v4M3 6h10v5h-2v3H5v-3H3z" /></svg>;
    case "undo":
      return <svg {...s}><path d="M6 4L3 7l3 3M3 7h7a3 3 0 013 3v1" /></svg>;
    case "redo":
      return <svg {...s}><path d="M10 4l3 3-3 3M13 7H6a3 3 0 00-3 3v1" /></svg>;
    case "select":
      return <svg {...s}><path d="M4 2l8 6-4 1-2 4z" /></svg>;
    case "text-select":
      // The I-beam text cursor.
      return <svg {...s}><path d="M5.5 2.5h5M5.5 13.5h5M8 2.5v11" /></svg>;
    case "lasso":
      return <svg {...s}><path d="M8 3c3 0 5 1.5 5 3.5S11 10 8 10 3 8.5 3 6.5 5 3 8 3z" strokeDasharray="2 1.6" /><path d="M8 10v3" /></svg>;
    case "pan":
      return <svg {...s}><path d="M8 2v12M2 8h12M8 2L6 4m2-2l2 2M8 14l-2-2m2 2l2-2M2 8l2-2M2 8l2 2M14 8l-2-2m2 2l-2 2" /></svg>;
    case "pen":
      return <svg {...s}><path d="M2 13c2.5.5 3-4 5-4s1.5 3 3 3 2.5-3.5 4-6" /><path d="M11 2.5l2.5 2.5" /></svg>;
    case "highlighter":
      return <svg {...s}><path d="M2 13c2.5.5 3-4 5-4s1.5 3 3 3 2.5-3.5 4-6" strokeWidth={3.2} opacity={0.5} /><path d="M11 2.5l2.5 2.5" /></svg>;
    case "line":
      return <svg {...s}><path d="M2 14L14 2" /></svg>;
    case "polyline":
      return <svg {...s}><path d="M2 13l4-6 4 3 4-7" /></svg>;
    case "polygon":
      return <svg {...s}><path d="M8 2l6 5-2 7H4L2 7z" /></svg>;
    case "rectangle":
      return <svg {...s}><rect x="2" y="4" width="12" height="9" /></svg>;
    case "ellipse":
      return <svg {...s}><ellipse cx="8" cy="8" rx="6" ry="4.5" /></svg>;
    case "cloud":
      return <svg {...s}><path d="M4 11a2.5 2.5 0 01.5-5 3.5 3.5 0 016.8-1A3 3 0 0113 8.5 2.8 2.8 0 0111.5 11z" /></svg>;
    case "dimension":
      return <svg {...s}><path d="M2 11h12M2 8v6M14 8v6M2 11l2.5-1.5M2 11l2.5 1.5M14 11l-2.5-1.5M14 11l-2.5 1.5" /></svg>;
    case "leader":
      return <svg {...s}><path d="M3 13l6-6m0 0h4V3m-4 4L7 5m2 2L7 9" /></svg>;
    case "textbox":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><path d="M4 6h8M4 8.5h6M4 11h7" /></svg>;
    case "callout":
      return <svg {...s}><rect x="6" y="2" width="8" height="6" rx="1" /><path d="M7 8L3 13" /><path d="M3 13l1.8-.4M3 13l.5-1.8" /></svg>;
    case "note":
      return <svg {...s}><path d="M3 2h10v8l-3 3H3z" /><path d="M13 10h-3v3" /></svg>;
    case "highlight":
      return <svg {...s}><path d="M3 11L10 4l2 2-7 7H3z" /><path d="M11 13h4" /></svg>;
    case "underline":
      return <svg {...s}><path d="M5 2v5a3 3 0 006 0V2M3 13h10" /></svg>;
    case "strikeout":
      return <svg {...s}><path d="M4 6c0-2 1.8-3 4-3s4 1 4 3-1.5 2.6-4 3-4 1-4 3 1.8 3 4 3" /><path d="M2 8.5h12" /></svg>;
    case "stamp":
      return <svg {...s}><rect x="2" y="4" width="12" height="8" rx="1.5" /><path d="M5 8h6" /></svg>;
    case "image":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><circle cx="5.5" cy="6.5" r="1.2" /><path d="M2 11l4-3 3 2 3-3 2 2" /></svg>;
    case "eraser":
      return <svg {...s}><path d="M9 3l4 4-6 6H4l-2-2z" /><path d="M6 6l4 4" /></svg>;
    // Format Painter (Match Properties): classic wide flat paintbrush.
    case "match-props":
      return (
        <svg {...s}>
          <path d="M6.5 6.5V3.2a1.5 1.5 0 013 0v3.3" />
          <rect x="3" y="6.5" width="10" height="2.5" rx="0.5" />
          <path d="M3.5 9L2.8 14h10.4L12.5 9" />
          <path d="M6.2 14v-2.5M9.8 14v-2.5" />
        </svg>
      );
    case "measure-length":
      return <svg {...s}><path d="M2 12l9-9M2 12l1-2.6M2 12l2.6-1M11 3l-1 2.6M11 3L8.4 4" /></svg>;
    case "measure-polylength":
      return <svg {...s}><path d="M2 13l4-5 4 3 4-6" /><circle cx="2" cy="13" r="1.1" /><circle cx="6" cy="8" r="1.1" /><circle cx="10" cy="11" r="1.1" /><circle cx="14" cy="5" r="1.1" /></svg>;
    case "measure-area":
      return <svg {...s}><path d="M8 2l6 5-2 7H4L2 7z" /><path d="M5 7.5h6M5 10h6" /></svg>;
    case "measure-perimeter":
      return <svg {...s}><rect x="3" y="3" width="10" height="10" strokeDasharray="2.4 1.8" /></svg>;
    case "measure-volume":
      return <svg {...s}><path d="M8 2l5 2.5v7L8 14l-5-2.5v-7z" /><path d="M8 14V7M3 4.5L8 7l5-2.5" /></svg>;
    case "measure-count":
      return <svg {...s}><circle cx="5" cy="5" r="2.2" /><circle cx="11" cy="5" r="2.2" /><circle cx="5" cy="11" r="2.2" /><circle cx="11" cy="11" r="2.2" /></svg>;
    case "measure-angle":
      return <svg {...s}><path d="M3 13L13 4M3 13h9" /><path d="M7 13a4 4 0 00-1.2-2.9" /></svg>;
    case "measure-radius":
      return <svg {...s}><circle cx="8" cy="8" r="5.5" /><path d="M8 8l3.9-3.9" /><circle cx="8" cy="8" r="0.8" fill="currentColor" /></svg>;
    case "dynamic-fill":
      return <svg {...s}><path d="M6 2h8v5H9v7H2V9l4-4z" /><path d="M6 6L2 10" /><path d="M11 11l3 3m0-3l-3 3" /></svg>;
    case "calibrate":
      return <svg {...s}><path d="M2 12L12 2M4 10.5l1 1M6.5 8l1 1M9 5.5l1 1M11.5 3l1 1" /></svg>;
    case "viewport":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><rect x="7.5" y="7" width="5" height="4.5" strokeDasharray="1.6 1.2" /><path d="M3.5 5.5h3" /></svg>;
    case "zoom-in":
      return <svg {...s}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14M7 5v4M5 7h4" /></svg>;
    case "zoom-out":
      return <svg {...s}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14M5 7h4" /></svg>;
    case "fit-page":
      return <svg {...s}><rect x="3" y="2" width="10" height="12" /><path d="M5.5 4.5h5v7h-5z" strokeDasharray="1.6 1.4" /></svg>;
    case "fit-width":
      return <svg {...s}><rect x="3" y="2" width="10" height="12" /><path d="M2 6h12M2 10h12" /></svg>;
    case "prev":
      return <svg {...s}><path d="M10 3L5 8l5 5" /></svg>;
    case "next":
      return <svg {...s}><path d="M6 3l5 5-5 5" /></svg>;
    case "search":
      return <svg {...s}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></svg>;
    case "first-page":
      return <svg {...s}><path d="M11 3L6 8l5 5M4 3v10" /></svg>;
    case "last-page":
      return <svg {...s}><path d="M5 3l5 5-5 5M12 3v10" /></svg>;
    case "magnet":
      return <svg {...s}><path d="M4 13V7a4 4 0 018 0v6" /><path d="M4 10h4M8 10h4" /></svg>;
    case "snap-markup":
      return <svg {...s}><path d="M3 12l4-8 6 4z" /><rect x="1.5" y="10.5" width="3" height="3" fill="currentColor" stroke="none" /></svg>;
    case "table":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><path d="M2 6.5h12M2 10h12M6.5 6.5V13" /></svg>;
    case "chevron-down":
      return <svg {...s}><path d="M4 6l4 4 4-4" /></svg>;
    case "snapshot":
      return <svg {...s}><path d="M2 5V3h2M12 3h2v2M14 11v2h-2M4 13H2v-2" /><rect x="5" y="6" width="6" height="4" /></svg>;
    case "erase-content":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" strokeDasharray="2 1.6" /><path d="M5 6l6 6M11 6l-6 6" /></svg>;
    case "cut-content":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" strokeDasharray="2 1.6" /><circle cx="5" cy="11" r="1.6" /><circle cx="11" cy="11" r="1.6" /><path d="M5.8 9.8L11 4M10.2 9.8L5 4" /></svg>;
    case "view-single":
      return <svg {...s}><rect x="4" y="2" width="8" height="12" /></svg>;
    case "view-continuous":
      return <svg {...s}><rect x="4" y="1" width="8" height="6" /><rect x="4" y="9" width="8" height="6" /></svg>;
    case "view-facing":
      return <svg {...s}><rect x="1" y="3" width="6" height="10" /><rect x="9" y="3" width="6" height="10" /></svg>;
    case "split-vertical":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><path d="M8 3v10" /></svg>;
    case "split-horizontal":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><path d="M2 8h12" /></svg>;
    case "split-swap":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><path d="M8 3v10" /><path d="M5 6L3.5 8 5 10M11 6l1.5 2-1.5 2" /></svg>;
    case "split-equal":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><path d="M6 3v10M10 3v10" /></svg>;
    case "split-none":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /></svg>;
    case "sync":
      return <svg {...s}><path d="M3 7a5 5 0 018-3M13 9a5 5 0 01-8 3" /><path d="M11 2v2.5H8.5M5 14v-2.5h2.5" /></svg>;
    case "snap-content":
      return <svg {...s}><path d="M2 12h7V5h5" /><rect x="7.5" y="10.5" width="3" height="3" fill="currentColor" stroke="none" /></svg>;
    // Content editing: a glyph being rewritten, and a path with its nodes exposed.
    case "edit-text":
      return <svg {...s}><path d="M2 4V2.5h8V4M6 2.5V11" /><path d="M8.5 13.5H11l4-4-2.5-2.5-4 4z" /></svg>;
    case "edit-vector":
      return <svg {...s}><path d="M3.5 12.5L7 5.5l5.5 3" /><rect x="2" y="11" width="3" height="3" fill="currentColor" stroke="none" /><rect x="5.5" y="4" width="3" height="3" fill="currentColor" stroke="none" /><rect x="11" y="7" width="3" height="3" fill="currentColor" stroke="none" /></svg>;
    // --- shapes the drawing palette offers but no built-in bar carried ---
    case "cloudplus":
      return <svg {...s}><path d="M3 10.5a2.2 2.2 0 01.4-4.4A3.1 3.1 0 019.4 5 2.6 2.6 0 0111 10.5z" /><path d="M12.5 10v4M10.5 12h4" /></svg>;
    case "arc":
      return <svg {...s}><path d="M2 13a6 6 0 0112 0" /><circle cx="2" cy="13" r="1.1" /><circle cx="14" cy="13" r="1.1" /></svg>;
    case "squiggly":
      return <svg {...s}><path d="M5 2v5a3 3 0 006 0V2" /><path d="M2.5 12.5q1 -1.5 2 0t2 0t2 0t2 0t2 0" /></svg>;

    // --- file ---
    case "new-pdf":
      return <svg {...s}><path d="M3.5 1.5h6l3 3v10h-9z" /><path d="M9.5 1.5v3h3" /><path d="M8 8v4M6 10h4" /></svg>;
    case "save-as":
      return <svg {...s}><path d="M3 3h7l2 2v4" /><path d="M3 3v10h5" /><path d="M5 3v3h4V3" /><path d="M10.5 14.5H13l2.2-2.2-2.3-2.3L10.5 12z" /></svg>;
    case "close-tab":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M6 6.5l4 4M10 6.5l-4 4" /></svg>;
    case "combine":
      return <svg {...s}><rect x="1.5" y="2.5" width="6" height="8" /><rect x="5.5" y="5.5" width="6" height="8" /><path d="M13 4.5h2M14 3.5v2" /></svg>;
    case "batch":
      return <svg {...s}><rect x="1.5" y="2.5" width="5" height="5" /><rect x="9.5" y="2.5" width="5" height="5" /><rect x="1.5" y="9.5" width="5" height="5" /><path d="M9.5 12h5M12 9.5v5" /></svg>;
    case "slipsheet":
      return <svg {...s}><rect x="1.5" y="3.5" width="6" height="9" /><rect x="8.5" y="3.5" width="6" height="9" /><path d="M5 8h6M9 6.5L11 8l-2 1.5" /></svg>;
    case "doc-properties":
      return <svg {...s}><path d="M3.5 1.5h6l3 3v10h-9z" /><path d="M9.5 1.5v3h3" /><path d="M5.5 8h5M5.5 10.5h3" /></svg>;

    // --- edit ---
    case "cut":
      return <svg {...s}><circle cx="4" cy="12" r="1.9" /><circle cx="12" cy="12" r="1.9" /><path d="M5.2 10.6L12 2M10.8 10.6L4 2" /></svg>;
    case "copy":
      return <svg {...s}><rect x="5" y="5" width="9" height="9" rx="1" /><path d="M11 5V3a1 1 0 00-1-1H3a1 1 0 00-1 1v7a1 1 0 001 1h2" /></svg>;
    case "paste":
      return <svg {...s}><path d="M5 2.5H3.5v11h9v-11H11" /><rect x="5" y="1.5" width="6" height="2.5" rx="0.7" /></svg>;
    case "paste-in-place":
      return <svg {...s}><path d="M5 2.5H3.5v11h9v-11H11" /><rect x="5" y="1.5" width="6" height="2.5" rx="0.7" /><circle cx="8" cy="9" r="1.7" /></svg>;
    case "paste-to-pages":
      return <svg {...s}><path d="M4.5 2.5H3.5v9h6v-9H8.5" /><rect x="4.5" y="1.7" width="4" height="2" rx="0.6" /><rect x="6.5" y="6.5" width="8" height="8" /></svg>;
    case "duplicate":
      return <svg {...s}><rect x="2" y="2" width="8" height="8" /><rect x="6" y="6" width="8" height="8" /></svg>;
    case "trash":
      return <svg {...s}><path d="M2.5 4h11M6 4V2.5h4V4" /><path d="M4 4l.8 9.5h6.4L12 4" /><path d="M6.5 6.5v5M9.5 6.5v5" /></svg>;
    case "select-all":
      return <svg {...s}><rect x="2" y="2" width="12" height="12" strokeDasharray="2.4 1.8" /><rect x="5" y="5" width="6" height="6" /></svg>;
    case "gear":
      return <svg {...s}><circle cx="8" cy="8" r="2.4" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" /></svg>;
    case "profile":
      return <svg {...s}><circle cx="8" cy="5.5" r="2.8" /><path d="M2.5 14a5.5 5.5 0 0111 0" /></svg>;

    // --- view ---
    case "zoom-100":
      return <svg {...s}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /><path d="M5.4 5.6h1v3M8.6 5.6h1v3" /></svg>;
    case "sync-page":
      return <svg {...s}><path d="M3 7a5 5 0 018-3M13 9a5 5 0 01-8 3" /><path d="M11 2v2.5H8.5M5 14v-2.5h2.5" /><path d="M7 7.2h2.2" /></svg>;
    case "labels":
      return <svg {...s}><path d="M1.5 6.5h8l3 3-3 3h-8z" /><path d="M4 9.5h3.5" /></svg>;
    case "theme":
      return <svg {...s}><circle cx="8" cy="8" r="5.5" /><path d="M8 2.5v11a5.5 5.5 0 000-11z" fill="currentColor" stroke="none" /></svg>;
    case "workspace-dark":
      return (
        <svg {...s}>
          <rect x="2.2" y="1.8" width="11.6" height="12.4" rx="1.4" />
          <path d="M10.4 8.8a3.2 3.2 0 11-3.1-4.1 2.45 2.45 0 003.1 4.1z" fill="currentColor" stroke="none" />
        </svg>
      );

    // --- panels ---
    // One per docked panel, drawn on its sidebar tab and on the toolbar button
    // that opens it (`panelIcon`), so each is a picture of what the panel holds.
    case "thumbnails":
      return <svg {...s}><rect x="2.5" y="1.5" width="4.5" height="5.5" rx="0.8" /><rect x="9" y="1.5" width="4.5" height="5.5" rx="0.8" /><rect x="2.5" y="9" width="4.5" height="5.5" rx="0.8" /><rect x="9" y="9" width="4.5" height="5.5" rx="0.8" /></svg>;
    case "bookmark":
      return <svg {...s}><path d="M4.5 14.5V2.8a1.3 1.3 0 011.3-1.3h4.4a1.3 1.3 0 011.3 1.3v11.7L8 11.6z" /></svg>;
    case "flag":
      return <svg {...s}><path d="M3.5 2v12.5" /><path d="M3.5 2.5h9.5l-2 3 2 3H3.5" /></svg>;
    case "flag-add":
      return (
        <svg {...s}>
          <path d="M2.5 2v12" />
          <path d="M2.5 2.5h8l-1.6 2.5 1.6 2.5h-8" />
          <path d="M12.5 9.5v4.5M10.25 11.75h4.5" />
        </svg>
      );
    case "flag-action":
      return (
        <svg {...s}>
          <path d="M9.5 1.8L4.2 8.5h4l-1.5 5.7 5.5-7h-4z" />
        </svg>
      );
    case "flag-props":
      return (
        <svg {...s}>
          <path d="M2.5 2v12" />
          <path d="M2.5 2.5h7.5l-1.5 2.4 1.5 2.4H2.5" />
          <circle cx="12" cy="11.5" r="2" />
          <path d="M12 8.3v1.2M12 13.5v1.2M8.8 11.5H10M14 11.5h1.2" />
        </svg>
      );
    case "flag-delete":
      return (
        <svg {...s}>
          <path d="M2.5 2v12" />
          <path d="M2.5 2.5h8l-1.6 2.5 1.6 2.5h-8" />
          <path d="M10 10l4 4M14 10l-4 4" />
        </svg>
      );
    case "toolchest":
      // A toolbox; the latch is what stops it reading as a briefcase.
      return <svg {...s}><path d="M5.5 5.5V3.6a1 1 0 011-1h3a1 1 0 011 1v1.9" /><rect x="1.5" y="5.5" width="13" height="8" rx="1.2" /><path d="M1.5 9.3h5M9.5 9.3h5" /><rect x="6.5" y="8.1" width="3" height="2.4" rx="0.4" /></svg>;
    case "layers":
      return <svg {...s}><path d="M8 1.5l6.5 3.25L8 8 1.5 4.75z" /><path d="M1.5 8L8 11.25 14.5 8" /><path d="M1.5 11.25L8 14.5l6.5-3.25" /></svg>;
    case "sliders":
      return <svg {...s}><path d="M2 4h2.3M7.7 4H14M2 8h7.3M12.7 8H14M2 12h1.8M7.2 12H14" /><circle cx="6" cy="4" r="1.7" /><circle cx="11" cy="8" r="1.7" /><circle cx="5.5" cy="12" r="1.7" /></svg>;
    case "ruler":
      // Measure, Scale & Sketch: a scale rule.
      return <svg {...s}><path d="M1.5 11.5l10-10 3 3-10 10z" /><path d="M3.5 9.5l1.4 1.4M5.5 7.5l.9.9M7.5 5.5l1.4 1.4M9.5 3.5l.9.9" /></svg>;
    case "files":
      // File Access: a folder with a clock — the files opened before.
      return <svg {...s}><path d="M6.8 12.5H2.5a1 1 0 01-1-1v-8a1 1 0 011-1h3l1.5 1.5h5.5a1 1 0 011 1V7" /><circle cx="11.75" cy="11.75" r="3" /><path d="M11.75 10.25v1.5l1 .8" /></svg>;
    case "edit-page":
      // Content Editing: a pencil on the page itself — its own text and lines,
      // as against the markups drawn over it.
      return <svg {...s}><path d="M5.2 14.5H3a1 1 0 01-1-1v-11a1 1 0 011-1h5.5L11 4v2.6" /><path d="M8.5 1.5V4H11" /><path d="M7.2 14.3l.67-2.44 4.85-4.84 1.76 1.76-4.84 4.85z" /><path d="M7.87 11.86l1.77 1.77" /></svg>;
    case "space":
      return <svg {...s}><rect x="2" y="2.5" width="12" height="11" strokeDasharray="2 1.5" /><path d="M2 7.5h6V13.5M8 7.5h6" /></svg>;
    case "sets":
      return <svg {...s}><rect x="2" y="4" width="9" height="10" rx="1" /><path d="M5 4V2.5a1 1 0 011-1h7a1 1 0 011 1V11a1 1 0 01-1 1h-2" /></svg>;
    case "forms":
      return <svg {...s}><rect x="2" y="2.5" width="12" height="11" rx="1" /><path d="M4.5 6h7M4.5 9.5h4" /><rect x="10" y="8.5" width="2" height="2" /></svg>;
    case "studio":
      return <svg {...s}><circle cx="5.5" cy="5.5" r="2.2" /><circle cx="11" cy="6.2" r="1.8" /><path d="M1.8 13.5a3.8 3.8 0 017.4 0M9.2 13.5a3 3 0 015 0" /></svg>;
    case "agent":
      // AI Agent: four-point sparkle star with secondary star — crisp in 16px light & dark rails.
      return (
        <svg {...s}>
          <path d="M7.2 1.8L8.6 5.6L12.4 7L8.6 8.4L7.2 12.2L5.8 8.4L2 7L5.8 5.6Z" />
          <path d="M12.5 10.2L13.1 11.9L14.8 12.5L13.1 13.1L12.5 14.8L11.9 13.1L10.2 12.5L11.9 11.9Z" />
        </svg>
      );
    case "hyperlink":
      return <svg {...s}><path d="M6.5 9.5l3-3M5 7L3.5 8.5a2.5 2.5 0 003.5 3.5L8.5 10.5M11 9l1.5-1.5A2.5 2.5 0 009 4L7.5 5.5" /></svg>;
    case "file-attachment":
      return <svg {...s}><path d="M12.5 7.5l-5.2 5.2a3 3 0 01-4.2-4.2l5.8-5.8a2 2 0 012.8 2.8L6 11.2a1 1 0 01-1.4-1.4l5-5" /></svg>;
    case "legend":
      return <svg {...s}><rect x="2" y="2.5" width="12" height="11" /><path d="M2 5.5h12M6 5.5v8M4 8h.5M8 8h4M4 10.8h.5M8 10.8h4" /></svg>;
    case "redact":
      return <svg {...s}><rect x="2" y="4" width="12" height="8" fill="currentColor" fillOpacity={0.22} /><path d="M3 11L13 5M3 5l10 6" /></svg>;
    case "area-cutout":
      return <svg {...s}><rect x="2" y="2.5" width="12" height="11" /><rect x="5.5" y="5.5" width="5" height="5" strokeDasharray="1.8 1.2" /></svg>;
    case "unflatten":
      return <svg {...s}><path d="M8 1.8l6 3-6 3-6-3z" /><path d="M8 14V8.5M5.5 11L8 8.5 10.5 11" /></svg>;
    case "security":
      return <svg {...s}><rect x="3.5" y="7" width="9" height="7" rx="1" /><path d="M5.5 7V5a2.5 2.5 0 015 0v2" /></svg>;
    case "macros":
      return <svg {...s}><path d="M5 4.5L2 8l3 3.5M11 4.5L14 8l-3 3.5M9 3.5l-2 9" /></svg>;
    case "form-text":
    case "form-checkbox":
    case "form-dropdown":
    case "form-signature":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" rx="1" /><path d="M4.5 8h7" /></svg>;

    // --- document & output ---
    case "palette":
      return <svg {...s}><path d="M8 1.8a6.2 6.2 0 000 12.4c1 0 1.4-.6 1.4-1.2 0-1.1-1-1.2-1-2.1 0-.7.6-1.2 1.4-1.2h1.4a3 3 0 003-3c0-2.7-2.8-4.9-6.2-4.9z" /><circle cx="5.2" cy="6.4" r="0.9" fill="currentColor" stroke="none" /><circle cx="8.4" cy="4.8" r="0.9" fill="currentColor" stroke="none" /><circle cx="11.2" cy="6.6" r="0.9" fill="currentColor" stroke="none" /></svg>;
    case "compare":
      return <svg {...s}><rect x="1.5" y="2.5" width="5.5" height="11" /><rect x="9" y="2.5" width="5.5" height="11" /><path d="M3 6h2.5M3 8.5h2.5M10.5 6H13M10.5 10H13" /></svg>;
    case "page-scales":
      return <svg {...s}><rect x="1.5" y="4.5" width="13" height="7" /><path d="M4.5 4.5v3M7 4.5v2M9.5 4.5v3M12 4.5v2" /></svg>;
    case "flatten":
      return <svg {...s}><path d="M8 1.8l6 3-6 3-6-3z" /><path d="M2 8l6 3 6-3" /><path d="M2 12.5h12" strokeWidth={2} /></svg>;
    case "hatch":
      return <svg {...s}><rect x="2" y="3" width="12" height="10" /><path d="M4 13l9-10M2 10.5l7-7.5M7 13l7-7.5" /></svg>;
    case "export-csv":
    case "export-xml":
    case "export-json":
      return <svg {...s}><path d="M3.5 1.5h6l3 3v6h-9z" /><path d="M9.5 1.5v3h3" /><path d="M8 10.5v4M6 12.5l2 2 2-2" /></svg>;
    case "customize":
      return <svg {...s}><rect x="1.5" y="2.5" width="13" height="4" rx="1" /><path d="M3.5 4.5h2M7 4.5h2M10.5 4.5h2" /><path d="M8 8.5v6M5.5 11h5" /></svg>;

    // --- sketch to scale (each shape sits over a shared scale-rule bar so it is
    // unmistakable beside the plain Drawing shapes) ---
    case "sketch-line":
      return (
        <svg {...s}>
          <path d="M2.5 9.5L13.5 2.5" />
          <path d="M2 14.2h12M2 12v2.2M6 12.8v1.4M10 12.8v1.4M14 12v2.2" strokeWidth={1.15} />
        </svg>
      );
    case "sketch-polyline":
      return (
        <svg {...s}>
          <path d="M2 9.5l3.8-5.5 4.2 3.2L14 2" />
          <path d="M2 14.2h12M2 12v2.2M6 12.8v1.4M10 12.8v1.4M14 12v2.2" strokeWidth={1.15} />
        </svg>
      );
    case "sketch-polygon":
      return (
        <svg {...s}>
          <path d="M8 1.5l5.5 3.3-1.8 5H4.3L2.5 4.8z" />
          <path d="M2 14.2h12M2 12v2.2M6 12.8v1.4M10 12.8v1.4M14 12v2.2" strokeWidth={1.15} />
        </svg>
      );
    case "sketch-rectangle":
      return (
        <svg {...s}>
          <rect x="2.5" y="2" width="11" height="7.8" />
          <path d="M2 14.2h12M2 12v2.2M6 12.8v1.4M10 12.8v1.4M14 12v2.2" strokeWidth={1.15} />
        </svg>
      );
    case "sketch-ellipse":
      return (
        <svg {...s}>
          <ellipse cx="8" cy="5.9" rx="5.8" ry="3.9" />
          <path d="M2 14.2h12M2 12v2.2M6 12.8v1.4M10 12.8v1.4M14 12v2.2" strokeWidth={1.15} />
        </svg>
      );
    case "sketch-dims":
      return (
        <svg {...s}>
          <rect x="2.5" y="5.5" width="8.5" height="8" />
          <path d="M2.5 2.5h8.5M2.5 1.5v2M11 1.5v2" strokeWidth={1.15} />
          <path d="M13.8 5.5v8M12.8 5.5h2M12.8 13.5h2" strokeWidth={1.15} />
        </svg>
      );
    case "sketch-scale":
      return (
        <svg {...s}>
          <path d="M1.5 11.5l8-8 3 3-8 8z" />
          <path d="M3.5 9.5l1.3 1.3M5.5 7.5l.9.9M7.5 5.5l1.3 1.3" strokeWidth={1.15} />
          <path d="M10.5 13.5h4M10.5 11h2.5" strokeWidth={1.15} />
        </svg>
      );

    // --- alignment toolbar (edges, centers, document center, size, distribute, flip) ---
    case "align-left":
      return (
        <svg {...s}>
          <path d="M2.5 2v12" />
          <rect x="4.8" y="3.2" width="8.7" height="3.4" rx="0.6" />
          <rect x="4.8" y="9.4" width="5.7" height="3.4" rx="0.6" />
        </svg>
      );
    case "align-right":
      return (
        <svg {...s}>
          <path d="M13.5 2v12" />
          <rect x="2.5" y="3.2" width="8.7" height="3.4" rx="0.6" />
          <rect x="5.5" y="9.4" width="5.7" height="3.4" rx="0.6" />
        </svg>
      );
    case "align-top":
      return (
        <svg {...s}>
          <path d="M2 2.5h12" />
          <rect x="3.2" y="4.8" width="3.4" height="8.7" rx="0.6" />
          <rect x="9.4" y="4.8" width="3.4" height="5.7" rx="0.6" />
        </svg>
      );
    case "align-bottom":
      return (
        <svg {...s}>
          <path d="M2 13.5h12" />
          <rect x="3.2" y="2.5" width="3.4" height="8.7" rx="0.6" />
          <rect x="9.4" y="5.5" width="3.4" height="5.7" rx="0.6" />
        </svg>
      );
    case "align-center":
      return (
        <svg {...s}>
          <path d="M8 1.5v2M8 7v2M8 12.5v2" />
          <rect x="2.5" y="3.5" width="11" height="3.4" rx="0.6" />
          <rect x="4.5" y="9.1" width="7" height="3.4" rx="0.6" />
        </svg>
      );
    case "align-middle":
      return (
        <svg {...s}>
          <path d="M1.5 8h2M7 8h2M12.5 8h2" />
          <rect x="3.5" y="2.5" width="3.4" height="11" rx="0.6" />
          <rect x="9.1" y="4.5" width="3.4" height="7" rx="0.6" />
        </svg>
      );
    case "center-in-document":
      return (
        <svg {...s}>
          <rect x="2.5" y="1.5" width="11" height="13" rx="1" />
          <rect x="5.8" y="5.8" width="4.4" height="4.4" rx="0.5" fill="currentColor" fillOpacity={0.22} />
          <path d="M8 1.5v2.3M8 12.2v2.3M2.5 8h1.7M11.8 8h1.7" strokeWidth={1.15} />
        </svg>
      );
    case "align-width":
      return (
        <svg {...s}>
          <path d="M2.5 4h11M4.2 2.4L2.5 4l1.7 1.6M11.8 2.4L13.5 4l-1.7 1.6" />
          <rect x="2.5" y="7.4" width="11" height="2.4" rx="0.5" />
          <rect x="2.5" y="11.6" width="11" height="2.4" rx="0.5" />
        </svg>
      );
    case "align-height":
      return (
        <svg {...s}>
          <path d="M4 2.5v11M2.4 4.2L4 2.5l1.6 1.7M2.4 11.8L4 13.5l1.6-1.7" />
          <rect x="7.4" y="2.5" width="2.4" height="11" rx="0.5" />
          <rect x="11.6" y="2.5" width="2.4" height="11" rx="0.5" />
        </svg>
      );
    case "align-size":
      return (
        <svg {...s}>
          <path d="M6 3h7.5M7.4 1.7L6 3l1.4 1.3M12.1 1.7L13.5 3l-1.4 1.3" strokeWidth={1.2} />
          <path d="M3 6v7.5M1.7 7.4L3 6l1.3 1.4M1.7 12.1L3 13.5l1.3-1.4" strokeWidth={1.2} />
          <rect x="6.3" y="6.3" width="7.2" height="7.2" rx="0.8" />
        </svg>
      );
    case "distribute-horizontal":
      return (
        <svg {...s}>
          <path d="M2.2 2v12M13.8 2v12" />
          <rect x="6.2" y="3.5" width="3.6" height="9" rx="0.6" />
        </svg>
      );
    case "distribute-vertical":
      return (
        <svg {...s}>
          <path d="M2 2.2h12M2 13.8h12" />
          <rect x="3.5" y="6.2" width="9" height="3.6" rx="0.6" />
        </svg>
      );
    case "flip-horizontal":
      return (
        <svg {...s}>
          <path d="M8 1.5v13" strokeDasharray="1.8 1.6" strokeWidth={1.2} />
          <path d="M6 3.5L2 12h4z" fill="currentColor" fillOpacity={0.28} />
          <path d="M10 3.5L14 12h-4z" />
        </svg>
      );
    case "flip-vertical":
      return (
        <svg {...s}>
          <path d="M1.5 8h13" strokeDasharray="1.8 1.6" strokeWidth={1.2} />
          <path d="M3.5 6L12 2v4z" fill="currentColor" fillOpacity={0.28} />
          <path d="M3.5 10L12 14v-4z" />
        </svg>
      );

    // --- builder-only glyphs (never rendered on the bar itself) ---
    case "separator":
      return <svg {...s}><path d="M8 2v12" /></svg>;
    case "pagenav":
      return <svg {...s}><path d="M4 4L1.8 8 4 12M12 4l2.2 4-2.2 4" /><rect x="5.5" y="5.5" width="5" height="5" /></svg>;
    case "zoom-widget":
      return <svg {...s}><circle cx="6.5" cy="6.5" r="4" /><path d="M9.4 9.4L13 13M4.5 6.5h4" /><path d="M11 3.5h3.5" /></svg>;
    case "dot":
      return <svg {...s}><circle cx="8" cy="8" r="2.5" fill="currentColor" stroke="none" /></svg>;

    default:
      return <svg {...s}><circle cx="8" cy="8" r="5" /></svg>;
  }
}

/**
 * `title` is the tool's name and `shortcut` its key — the parenthesised hint is
 * composed here and nowhere else. Spelling the key into `title` as well is what
 * produced tooltips reading "Line (L) (L)".
 */
function ToolButton({ id, title, shortcut }: { id: ToolId; title: string; shortcut?: string }) {
  const tool = useAppStore((s) => s.tool);
  const sketchMode = useAppStore((s) => s.sketchMode);
  const setTool = useAppStore((s) => s.setTool);
  return (
    <button
      className={`tb-btn ${!sketchMode && tool === id ? "active" : ""}`}
      title={shortcut ? `${title} (${shortcut})` : title}
      onClick={() => {
        if (id === "stamp") {
          useAppStore.getState().armLastStamp();
          return;
        }
        setTool(id === "match-props" && tool === "match-props" ? "select" : id);
      }}
    >
      <Icon name={id} />
    </button>
  );
}

/** Optional custom-toolbar zoom control — isolated so live zooming only re-renders this widget. */
function ToolbarZoomControl({ disabled }: { disabled: boolean }) {
  const zoomPct = useAppStore((s) => Math.round((s.panes[s.activePane]?.zoom ?? 1) * 100));
  const fitMode = useAppStore((s) => s.panes[s.activePane]?.fitMode ?? "custom");
  const label = fitMode === "fit-page" ? "fit-page" : fitMode === "fit-width" ? "fit-width" : `${zoomPct}%`;
  const liveZoom = () => {
    const s = useAppStore.getState();
    return s.panes[s.activePane]?.zoom ?? 1;
  };
  const zoomTo = (z: number) => {
    if (disabled) return;
    useAppStore.getState().setActiveView({ zoom: Math.max(0.01, Math.min(64, z)), fitMode: "custom" });
  };
  return (
    <>
      <button className="tb-btn" title="Zoom out (Ctrl+-)" disabled={disabled} onClick={() => zoomTo(liveZoom() / 1.2)}><Icon name="zoom-out" /></button>
      <select
        className="tb-zoom"
        value={disabled ? "100%" : label}
        disabled={disabled}
        onChange={(e) => {
          if (disabled) return;
          const v = e.target.value;
          if (v === "fit-page" || v === "fit-width") useAppStore.getState().setActiveView({ fitMode: v });
          else zoomTo(parseFloat(v) / 100);
        }}
      >
        <option value="fit-page">Fit Page</option>
        <option value="fit-width">Fit Width</option>
        {[25, 50, 75, 100, 125, 150, 200, 300, 400, 800, 1600, 3200, 6400].map((z) => (
          <option key={z} value={z}>{`${z}%`}</option>
        ))}
        {!disabled && <option value={label} hidden>{label}</option>}
      </select>
      <button className="tb-btn" title="Zoom in (Ctrl++)" disabled={disabled} onClick={() => zoomTo(liveZoom() * 1.2)}><Icon name="zoom-in" /></button>
    </>
  );
}

export const Toolbar = React.memo(function Toolbar() {
  // Selective shallow subscription: deliberately excludes `panes` (live zoom),
  // `cursorPoint`, and `statusMessage`, so zooming and hovering the page never
  // re-render the toolbar dock.
  const app = useAppStore(
    useShallow((s) => ({
      tool: s.tool,
      matchSource: s.matchSource,
      pendingPreset: s.pendingPreset,
      toolDefaults: s.toolDefaults,
      selectedFlagId: s.selectedFlagId,
      preferences: s.preferences,
      sketchMode: s.sketchMode,
      sketchScale: s.sketchScale,
      sketchUnit: s.sketchUnit,
      customScalePresets: s.customScalePresets,
      leftPanel: s.leftPanel,
      rightPanel: s.rightPanel,
      syncMode: s.syncMode,
      measureLabelsVisible: s.measureLabelsVisible,
      markupsOpen: s.markupsOpen,
      toolbars: s.toolbars,
      paneCount: s.panes.length,
      activePaneDocId: s.panes[s.activePane]?.docId ?? null,
      activePanePage: s.panes[s.activePane]?.currentPage ?? 0,
      setSketchScale: s.setSketchScale,
      setSketchUnit: s.setSketchUnit,
      setSidebar: s.setSidebar,
      openDialog: s.openDialog,
      setActiveView: s.setActiveView,
      splitPane: s.splitPane,
      swapPaneAxis: s.swapPaneAxis,
      equalizePanes: s.equalizePanes,
      unsplitPane: s.unsplitPane,
      setSyncMode: s.setSyncMode,
      toggleMeasureLabels: s.toggleMeasureLabels,
      setPreferences: s.setPreferences,
      setStatus: s.setStatus,
      setMarkupsOpen: s.setMarkupsOpen,
      selectSketchTool: s.selectSketchTool,
      moveToolbar: s.moveToolbar,
      setToolbarVisible: s.setToolbarVisible,
      resetToolbars: s.resetToolbars,
      resetToolbarLayout: s.resetToolbarLayout,
    })),
  );
  // Selective shallow subscription to active document state: excludes the full
  // `markups` array, `dirty`, `layers`, `bookmarks`, etc. so drawing or editing
  // unselected markups never re-renders the entire 1,300-line toolbar chrome.
  const docSlice = useDocStore(
    useShallow((s) => {
      const d = s.docs.find((x) => x.id === s.activeId);
      const sel = s.selection;
      const hasClipboard = s.hasClipboard();
      if (!d) {
        return {
          doc: null as { id: string; currentPage: number; numPages: number; viewMode: "single" | "continuous" | "facing"; calibrations: typeof d extends { calibrations: infer C } ? C : never } | null,
          selection: sel,
          hasClipboard,
          selectedMarkup: undefined as Markup | undefined,
          activeFlagKind: null as "linked" | "unlinked" | null,
          canAlign: false,
          canCenterInDoc: false,
          canMatchSize: false,
          canDistribute: false,
          canFlip: false,
        };
      }
      const selectedMarkup = sel.length > 0 ? d.markups.find((m) => sel.includes(m.id)) : undefined;
      const flag = sel.length > 0 || app.selectedFlagId ? resolveSelectedFlag(d, sel, app.selectedFlagId) : null;
      const caps = sel.length > 0 ? arrangeCapabilities(d.markups, sel) : null;
      return {
        doc: {
          id: d.id,
          currentPage: d.currentPage,
          numPages: d.numPages,
          viewMode: d.viewMode,
          calibrations: d.calibrations,
        },
        selection: sel,
        hasClipboard,
        selectedMarkup,
        activeFlagKind: flag ? flag.kind : null,
        canAlign: caps?.canAlign ?? false,
        canCenterInDoc: caps?.canCenterInDoc ?? false,
        canMatchSize: caps?.canMatchSize ?? false,
        canDistribute: caps?.canDistribute ?? false,
        canFlip: caps?.canFlip ?? false,
      };
    }),
  );
  const {
    doc,
    selection,
    hasClipboard,
    selectedMarkup,
    activeFlagKind,
    canAlign,
    canCenterInDoc,
    canMatchSize,
    canDistribute,
    canFlip,
  } = docSlice;

  const activePage = doc && app.activePaneDocId === doc.id ? app.activePanePage : doc?.currentPage ?? 0;
  const pageCal = doc ? calibrationForPage(doc.calibrations, activePage) : undefined;
  const dimsTarget = selectedMarkup ? sketchDimsTarget([selectedMarkup], selection) : null;
  const activeToolProps =
    app.tool === "match-props" && app.matchSource
      ? { ...DEFAULT_TOOL_PROPS, ...app.matchSource }
      : app.tool === "place" && app.pendingPreset
        ? { ...DEFAULT_TOOL_PROPS, ...presetAppearance(app.pendingPreset, app.toolDefaults) }
        : toolProps(app.tool, app.toolDefaults);
  const dragBeforeRef = React.useRef<Markup[] | null>(null);
  const dockRef = React.useRef<HTMLDivElement>(null);
  const [drag, setDrag] = React.useState<{ id: string; label: string; x: number; y: number } | null>(null);
  const [drop, setDrop] = React.useState<ToolbarDropVisual | null>(null);
  const dragCleanupRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => dragCleanupRef.current?.(), []);

  const applyProps = (patch: Partial<typeof activeToolProps>) => {
    const ap = useAppStore.getState();
    const ds = useDocStore.getState();
    if (ap.tool === "match-props" && ap.matchSource) {
      ap.setMatchSource(appearanceOf({ ...DEFAULT_TOOL_PROPS, ...ap.matchSource, ...patch }));
      return;
    }
    ap.setToolDefault(ap.tool, patch);
    // also apply to selected markups live
    if (ds.activeId && ds.selection.length > 0) {
      ds.updateMarkups(ds.activeId, ds.selection, (m) => ({ ...m, ...patch }));
    }
  };

  /** Single-undo live preview hooks while dragging inside a ColourPicker. */
  const colorDrag = (field: "color" | "fillColor" | "endingFill"): ColorDragHooks => ({
    start: () => {
      const ds = useDocStore.getState();
      const d = ds.docs.find((x) => x.id === ds.activeId);
      dragBeforeRef.current = d && ds.selection.length > 0 ? d.markups : null;
    },
    move: (hex) => {
      const ds = useDocStore.getState();
      const ap = useAppStore.getState();
      if (ap.tool === "match-props" && ap.matchSource) {
        ap.setMatchSource(appearanceOf({ ...DEFAULT_TOOL_PROPS, ...ap.matchSource, [field]: hex }));
      } else if (ds.activeId && ds.selection.length > 0) {
        ds.updateMarkups(ds.activeId, ds.selection, (m) => ({ ...m, [field]: hex }), false);
      } else {
        ap.setToolDefault(ap.tool, { [field]: hex });
      }
    },
    end: (hex) => {
      const ds = useDocStore.getState();
      const ap = useAppStore.getState();
      if (ap.tool === "match-props" && ap.matchSource) {
        ap.setMatchSource(appearanceOf({ ...DEFAULT_TOOL_PROPS, ...ap.matchSource, [field]: hex }));
        dragBeforeRef.current = null;
        return;
      }
      ap.setToolDefault(ap.tool, { [field]: hex });
      if (ds.activeId && ds.selection.length > 0 && dragBeforeRef.current) {
        ds.updateMarkups(ds.activeId, ds.selection, (m) => ({ ...m, [field]: hex }), false);
        ds.commitGesture(ds.activeId, dragBeforeRef.current);
      }
      dragBeforeRef.current = null;
    },
  });

  const showCaps = LINE_CAP_TYPES.includes(app.tool) || (selectedMarkup != null && LINE_CAP_TYPES.includes(selectedMarkup.type));
  const selEnds = selectedMarkup ? lineEndings(selectedMarkup) : null;
  // the ending fill swatch only matters when one of the endings is a solid shape
  const curStart = selEnds ? selEnds.start : ((activeToolProps.lineStart as LineEnding | undefined) ?? "none");
  const curEnd = selEnds ? selEnds.end : ((activeToolProps.lineEnd as LineEnding | undefined) ?? (activeToolProps.arrowEnd === false ? "none" : "arrow"));
  const showEndingFill = FILLED_ENDINGS.includes(curStart) || FILLED_ENDINGS.includes(curEnd);
  // the fill's own alpha slider, only where there is an interior to paint
  const showFill =
    hasFill(selectedMarkup?.type ?? app.tool) ||
    (app.tool === "match-props" && !!app.matchSource) ||
    (app.tool === "place" && hasFill(app.pendingPreset?.type));
  const curLineWidth = selectedMarkup?.lineWidth ?? activeToolProps.lineWidth ?? 2;

  const zoomTo = (z: number) => {
    if (!doc) return;
    useAppStore.getState().setActiveView({ zoom: Math.max(0.01, Math.min(64, z)), fitMode: "custom" });
  };

  /**
   * The bespoke widget clusters. These have no useful generic form — a page box
   * and a zoom picker are not tool buttons — so they stay hand-written and the
   * registry just names them.
   */
  const renderControl = (id: ControlId) => {
    switch (id) {
      case "pagenav":
        return (
          <>
            <button className="tb-btn" title="Previous page (PgUp)" disabled={!doc} onClick={() => navigateDelta(-1)}><Icon name="prev" /></button>
            <input
              className="tb-page-input"
              value={doc ? doc.currentPage + 1 : ""}
              disabled={!doc}
              onChange={(e) => {
                const n = parseInt(e.target.value, 10);
                if (doc && !isNaN(n)) {
                  window.dispatchEvent(new CustomEvent("foenix:navigate", { detail: { page: n - 1 } }));
                }
              }}
            />
            <span className="tb-page-count">/ {doc?.numPages ?? "–"}</span>
            <button className="tb-btn" title="Next page (PgDn)" disabled={!doc} onClick={() => navigateDelta(1)}><Icon name="next" /></button>
          </>
        );
      case "zoom":
        return <ToolbarZoomControl disabled={!doc} />;
      case "props":
        return (
          <>
            <ColorPicker
              title="Stroke color"
              size="toolbar"
              value={selectedMarkup?.color ?? activeToolProps.color ?? "#e5484d"}
              onChange={(hex) => applyProps({ color: hex })}
              onDrag={colorDrag("color")}
            />
            <ColorPicker
              title="Fill color"
              size="toolbar"
              allowNone
              value={selectedMarkup ? (selectedMarkup.fillColor ?? "") : (activeToolProps.fillColor ?? "")}
              onChange={(hex) => applyProps({ fillColor: hex })}
              onDrag={colorDrag("fillColor")}
            />
            <button className="tb-btn tb-text-btn" title="No fill" onClick={() => applyProps({ fillColor: "" })}>
              ∅
            </button>
            <LineWidthPicker
              className="tb-lw-picker"
              value={curLineWidth}
              onChange={(w) => applyProps({ lineWidth: w })}
            />
            {showCaps && (
              <>
                <select
                  title="Line start"
                  value={selEnds ? selEnds.start : ((activeToolProps.lineStart as LineEnding | undefined) ?? "none")}
                  onChange={(e) => applyProps({ lineStart: e.target.value as LineEnding, arrowStart: e.target.value === "arrow" })}
                >
                  {LINE_ENDINGS.map((le) => (
                    <option key={le.id} value={le.id}>⇤ {le.label}</option>
                  ))}
                </select>
                <select
                  title="Line end"
                  value={selEnds ? selEnds.end : ((activeToolProps.lineEnd as LineEnding | undefined) ?? (activeToolProps.arrowEnd === false ? "none" : "arrow"))}
                  onChange={(e) => applyProps({ lineEnd: e.target.value as LineEnding, arrowEnd: e.target.value === "arrow" })}
                >
                  {LINE_ENDINGS.map((le) => (
                    <option key={le.id} value={le.id}>{le.label} ⇥</option>
                  ))}
                </select>
                {showEndingFill && (
                  <ColorPicker
                    title="Fill colour of filled line endings"
                    size="toolbar"
                    value={
                      selectedMarkup
                        ? selectedMarkup.endingFill || selectedMarkup.color
                        : activeToolProps.endingFill || activeToolProps.color || "#e5484d"
                    }
                    onChange={(hex) => applyProps({ endingFill: hex })}
                    onDrag={colorDrag("endingFill")}
                  />
                )}
              </>
            )}
            <LineStylePicker
              value={selectedMarkup?.lineStyle ?? activeToolProps.lineStyle ?? "solid"}
              onPick={(s) => applyProps({ lineStyle: s })}
            />
            <select
              title="Font size"
              value={selectedMarkup?.fontSize ?? activeToolProps.fontSize ?? 12}
              onChange={(e) => applyProps({ fontSize: Number(e.target.value) })}
            >
              {[6, 8, 9, 10, 12, 14, 18, 24, 36, 48, 72].map((z) => (
                <option key={z} value={z}>{z}</option>
              ))}
              {/* a size typed in the Properties panel, so the box shows it rather than 6 */}
              {![6, 8, 9, 10, 12, 14, 18, 24, 36, 48, 72].includes(selectedMarkup?.fontSize ?? activeToolProps.fontSize ?? 12) && (
                <option value={selectedMarkup?.fontSize ?? activeToolProps.fontSize ?? 12}>{selectedMarkup?.fontSize ?? activeToolProps.fontSize ?? 12}</option>
              )}
            </select>
            <span className="tb-slider-label">Line</span>
            <input
              type="range"
              min={10}
              max={100}
              title="Line opacity — the outline only"
              value={Math.round((selectedMarkup?.opacity ?? activeToolProps.opacity ?? 1) * 100)}
              onChange={(e) => applyProps({ opacity: Number(e.target.value) / 100 })}
            />
            {/* The fill has an alpha of its own: an area washed over the drawing
                under a solid border is the ordinary use, and while the two
                shared one number it could not be drawn. */}
            {showFill && (
              <>
                <span className="tb-slider-label">Fill</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  title="Fill opacity — the interior only"
                  value={Math.round(fillAlpha(selectedMarkup ?? activeToolProps) * 100)}
                  onChange={(e) => applyProps({ fillOpacity: Number(e.target.value) / 100 })}
                />
              </>
            )}
          </>
        );
      case "sketch-scale": {
        const autoUnit = resolveSketchUnit("auto", app.preferences);
        const effScale = sanitizeSketchScale(app.sketchScale, app.customScalePresets);
        const uncalibrated = !!doc && effScale.kind === "page" && !pageCal;
        return (
          <>
            <select
              className={`tb-sketch-scale${uncalibrated ? " tb-sketch-warn" : ""}`}
              value={sketchScaleValue(effScale, app.customScalePresets)}
              aria-label="Sketch scale"
              title={
                uncalibrated
                  ? "Sketch scale: no page scale set (dimensions will draw at 1 unit = 1 pt) — pick a preset or set page scale"
                  : "Scale used to convert typed Sketch to Scale dimensions into page geometry"
              }
              onChange={(e) => app.setSketchScale(parseSketchScaleValue(e.target.value, app.customScalePresets))}
            >
              <option value="page">{sketchPageOptionLabel(!!doc, pageCal)}</option>
              <option value="raw">Raw (1:1 pt)</option>
              {app.customScalePresets.length > 0 && (
                <optgroup label="Custom Presets">
                  {app.customScalePresets.map((p) => (
                    <option key={p.id} value={`custom:${p.id}`}>
                      {p.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {GROUPED_SCALE_PRESETS.map((g) => (
                <optgroup key={g.group} label={g.group}>
                  {g.items.map(({ index, preset }) => (
                    <option key={preset.label} value={`preset:${index}`}>
                      {preset.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <select
              className="tb-sketch-unit"
              value={sanitizeSketchUnit(app.sketchUnit)}
              aria-label="Sketch unit"
              title="Unit that typed Sketch to Scale dimensions are in"
              onChange={(e) => app.setSketchUnit(sanitizeSketchUnit(e.target.value))}
            >
              <option value="auto">Auto ({autoUnit})</option>
              {SKETCH_UNITS.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.short}
                </option>
              ))}
            </select>
          </>
        );
      }
    }
  };

  /** Jump to an absolute page — the same event the page box sends. */
  const goToPage = (page: number) => window.dispatchEvent(new CustomEvent("foenix:navigate", { detail: { page } }));

  /** Open a docked panel, or close it if it is the one already showing. */
  const togglePanel = (panel: SidebarPanel) => {
    const open = app.leftPanel === panel || app.rightPanel === panel;
    app.setSidebar(!open, panel);
  };
  const panelOpen = (panel: SidebarPanel) => app.leftPanel === panel || app.rightPanel === panel;

  /**
   * Every command a toolbar button can run, in one place. The menus keep their
   * own copies of these actions; what is shared is the *registry* in
   * `core/toolbars.ts`, so a button and a menu item can never disagree about a
   * command's name, icon or shortcut.
   */
  const runCommand = (c: CommandId) => {
    const ap = useAppStore.getState();
    const docStore = useDocStore.getState();
    const view = ap.panes[ap.activePane];
    switch (c) {
      // File
      case "new-pdf": app.openDialog("newPdf"); return;
      case "open": void openFilesInteractive(); return;
      case "save": void saveActiveDocument(false); return;
      case "save-as": void saveActiveDocument(true); return;
      case "export-flat": void saveActiveDocument(true, true); return;
      case "print": void printActiveDocument(); return;
      case "close-tab": if (doc) void closeDocumentInteractive(doc.id); return;
      case "combine": app.openDialog("combine"); return;
      case "batch": app.openDialog("batch"); return;
      case "slipsheet": app.openDialog("slipsheet"); return;
      case "doc-properties": app.openDialog("docProperties"); return;

      // Edit
      case "undo": if (doc) docStore.undo(doc.id); return;
      case "redo": if (doc) docStore.redo(doc.id); return;
      case "cut": docStore.cutSelection(); return;
      case "copy": docStore.copySelection(); return;
      // A button click produces no `paste` event, so this asks for the OS
      // clipboard the same way the Edit menu does.
      case "paste": void pasteFromOs(); return;
      case "paste-in-place": docStore.pasteInPlace(); return;
      case "paste-to-pages": app.openDialog("pasteToPages"); return;
      case "duplicate": docStore.duplicateSelection(); return;
      case "delete": if (doc) docStore.deleteMarkups(doc.id, selection); return;
      case "select-all": {
        const live = doc ? docStore.docs.find((d) => d.id === doc.id) : undefined;
        if (live) docStore.setSelection(live.markups.filter((m) => m.page === live.currentPage).map((m) => m.id));
        return;
      }
      case "preferences": app.openDialog("preferences"); return;
      case "profiles": app.openDialog("profiles"); return;

      // Zoom & pages
      case "zoom-in": zoomTo((view?.zoom ?? 1) * 1.2); return;
      case "zoom-out": zoomTo((view?.zoom ?? 1) / 1.2); return;
      case "zoom-100": zoomTo(1); return;
      case "fit-page": app.setActiveView({ fitMode: "fit-page" }); return;
      case "fit-width": app.setActiveView({ fitMode: "fit-width" }); return;
      case "first-page": goToPage(0); return;
      case "prev-page": navigateDelta(-1); return;
      case "next-page": navigateDelta(1); return;
      case "last-page": if (doc) goToPage(doc.numPages - 1); return;

      // Layout
      case "view-single": if (doc) docStore.updateDoc(doc.id, { viewMode: "single" }); return;
      case "view-continuous": if (doc) docStore.updateDoc(doc.id, { viewMode: "continuous" }); return;
      case "view-facing": if (doc) docStore.updateDoc(doc.id, { viewMode: "facing" }); return;
      case "split-vertical": app.splitPane("vertical"); return;
      case "split-horizontal": app.splitPane("horizontal"); return;
      case "split-swap": app.swapPaneAxis(); return;
      case "split-equal": app.equalizePanes(); return;
      case "split-none": app.unsplitPane(); return;
      case "sync-document": app.setSyncMode(app.syncMode === "document" ? "off" : "document"); return;
      case "sync-page": app.setSyncMode(app.syncMode === "page" ? "off" : "page"); return;

      // Appearance
      case "measure-labels": app.toggleMeasureLabels(); return;
      case "workspace-dark-mode": {
        const next = !app.preferences.workspaceDarkMode;
        app.setPreferences({ workspaceDarkMode: next });
        app.setStatus(next ? "Workspace Dark Mode on — printing & saving unchanged" : "Workspace Dark Mode off (normal light paper)");
        return;
      }
      case "theme-cycle": {
        const order = ["light", "dark", "contrast"] as const;
        const next = order[(order.indexOf(app.preferences.theme as (typeof order)[number]) + 1) % order.length];
        app.setPreferences({ theme: next });
        return;
      }

      // Panels
      case "panel-thumbnails": togglePanel("thumbnails"); return;
      case "panel-bookmarks": togglePanel("bookmarks"); return;
      case "panel-flags": togglePanel("flags"); return;
      case "panel-toolchest": togglePanel("toolchest"); return;
      case "panel-layers": togglePanel("layers"); return;
      case "panel-properties": togglePanel("properties"); return;
      case "panel-scale": togglePanel("scale"); return;
      case "panel-search": togglePanel("search"); return;
      case "panel-files": togglePanel("files"); return;
      case "panel-content": togglePanel("content"); return;
      case "panel-spaces": togglePanel("spaces"); return;
      case "panel-sets": togglePanel("sets"); return;
      case "panel-forms": togglePanel("forms"); return;
      case "panel-studio": togglePanel("studio"); return;
      case "panel-agent": togglePanel("agent"); return;
      case "markups-list": app.setMarkupsOpen(!app.markupsOpen); return;

      // Sketch to Scale
      case "sketch-line": app.selectSketchTool("line"); return;
      case "sketch-polyline": app.selectSketchTool("polyline"); return;
      case "sketch-polygon": app.selectSketchTool("polygon"); return;
      case "sketch-rectangle": app.selectSketchTool("rectangle"); return;
      case "sketch-ellipse": app.selectSketchTool("ellipse"); return;
      case "sketch-dims":
        if (dimsTarget) app.openDialog("sketchDims", { markupId: dimsTarget.id });
        return;

      // Flags
      case "flag-add": addUnlinkedFlag(); return;
      case "flag-action": openFlagAction(); return;
      case "flag-properties": openFlagProperties(); return;
      case "flag-delete": deleteSelectedFlag(); return;

      // Alignment
      case "align-left": docStore.alignSelection("left"); return;
      case "align-top": docStore.alignSelection("top"); return;
      case "align-right": docStore.alignSelection("right"); return;
      case "align-bottom": docStore.alignSelection("bottom"); return;
      case "align-center": docStore.alignSelection("center"); return;
      case "align-middle": docStore.alignSelection("middle"); return;
      case "center-in-document": docStore.centerSelectionInDocument(); return;
      case "align-width": docStore.matchSelectionSize("width"); return;
      case "align-height": docStore.matchSelectionSize("height"); return;
      case "align-size": docStore.matchSelectionSize("both"); return;
      case "distribute-horizontal": docStore.distributeSelection("horizontal"); return;
      case "distribute-vertical": docStore.distributeSelection("vertical"); return;
      case "flip-horizontal": flipSelection("h"); return;
      case "flip-vertical": flipSelection("v"); return;

      // Document & output
      case "page-scales": openSetScaleDialog(); return;
      case "color-processing": app.openDialog("colorProcessing"); return;
      case "compare": app.openDialog("compare"); return;
      case "overlay": app.openDialog("overlay"); return;
      case "flatten": void flattenAllInteractive(); return;
      case "unflatten": app.openDialog("unflatten"); return;
      case "apply-redactions": void applyDocumentRedactions(); return;
      case "automark": app.openDialog("automark"); return;
      case "batch-link": app.openDialog("batchLink"); return;
      case "optimize": app.openDialog("optimize"); return;
      case "security": app.openDialog("security"); return;
      case "macros": app.openDialog("macros"); return;
      case "import-hatch": importPatFile(); return;
      case "export-csv": void exportMarkupsList("csv"); return;
      case "export-xml": void exportMarkupsList("xml"); return;
      case "export-json": void exportMarkupsList("json"); return;
      case "export-xlsx": void exportMarkupsList("xlsx"); return;
      case "export-pdf-summary": void exportMarkupsList("pdf"); return;
      case "quantity-link": app.openDialog("quantityLink"); return;
      case "customize-toolbars": app.openDialog("toolbars"); return;
    }
  };

  /** Whether a command's precondition is met — `needs` in the registry. */
  const commandEnabled = (d: CommandDef): boolean => {
    switch (d.needs) {
      case "doc": return !!doc;
      case "selection": return !!doc && selection.length > 0;
      case "clipboard": return !!doc && hasClipboard;
      case "split": return app.paneCount > 1;
      default: return true;
    }
  };

  /** Whether a toggle command is currently on, so its button reads pressed. */
  const commandActive = (id: CommandId): boolean => {
    switch (id) {
      case "view-single": return doc?.viewMode === "single";
      case "view-continuous": return doc?.viewMode === "continuous";
      case "view-facing": return doc?.viewMode === "facing";
      case "sync-document": return app.syncMode === "document";
      case "sync-page": return app.syncMode === "page";
      case "measure-labels": return app.measureLabelsVisible;
      case "workspace-dark-mode": return !!app.preferences.workspaceDarkMode;
      case "panel-thumbnails": return panelOpen("thumbnails");
      case "panel-bookmarks": return panelOpen("bookmarks");
      case "panel-flags": return panelOpen("flags");
      case "panel-toolchest": return panelOpen("toolchest");
      case "panel-layers": return panelOpen("layers");
      case "panel-properties": return panelOpen("properties");
      case "panel-scale": return panelOpen("scale");
      case "panel-search": return panelOpen("search");
      case "panel-files": return panelOpen("files");
      case "panel-content": return panelOpen("content");
      case "panel-spaces": return panelOpen("spaces");
      case "panel-sets": return panelOpen("sets");
      case "panel-forms": return panelOpen("forms");
      case "panel-studio": return panelOpen("studio");
      case "panel-agent": return panelOpen("agent");
      case "markups-list": return app.markupsOpen;
      case "sketch-line": return app.sketchMode && app.tool === "line";
      case "sketch-polyline": return app.sketchMode && app.tool === "polyline";
      case "sketch-polygon": return app.sketchMode && app.tool === "polygon";
      case "sketch-rectangle": return app.sketchMode && app.tool === "rectangle";
      case "sketch-ellipse": return app.sketchMode && app.tool === "ellipse";
      default: return false;
    }
  };

  /**
   * Splitting is refused past `MAX_PANES`; that is not a `needs` because it is
   * the only ceiling of its kind and does not deserve a vocabulary entry.
   */
  const splitFull = app.paneCount >= MAX_PANES;

  const renderItems = (items: ToolbarItem[], barName?: string) =>
    items.map((it, i) => {
      if (it.kind === "tool") {
        const label = it.label ?? TOOL_LABELS[it.tool] ?? it.tool;
        return <ToolButton key={`t${it.tool}${i}`} id={it.tool} title={barName ? `${label} — ${barName}` : label} shortcut={it.shortcut} />;
      }
      if (it.kind === "command") {
        const d = COMMAND_BY_ID[it.command];
        if (!d) return null;
        const disabled =
          !commandEnabled(d) ||
          (splitFull && (it.command === "split-vertical" || it.command === "split-horizontal")) ||
          (it.command === "sketch-dims" && !dimsTarget) ||
          (it.command === "flag-action" && activeFlagKind !== "unlinked") ||
          ((it.command === "flag-properties" || it.command === "flag-delete") && !activeFlagKind) ||
          ((it.command === "align-left" ||
            it.command === "align-top" ||
            it.command === "align-right" ||
            it.command === "align-bottom" ||
            it.command === "align-center" ||
            it.command === "align-middle") &&
            !canAlign) ||
          (it.command === "center-in-document" && !canCenterInDoc) ||
          ((it.command === "align-width" || it.command === "align-height" || it.command === "align-size") && !canMatchSize) ||
          ((it.command === "distribute-horizontal" || it.command === "distribute-vertical") && !canDistribute) ||
          ((it.command === "flip-horizontal" || it.command === "flip-vertical") && !canFlip);
        return (
          <button
            key={`c${it.command}${i}`}
            className={`tb-btn ${d.toggle && commandActive(it.command) ? "active" : ""}`}
            title={d.shortcut ? `${d.label} (${d.shortcut})` : d.label}
            disabled={disabled}
            onClick={() => runCommand(it.command)}
          >
            <Icon name={d.icon} />
          </button>
        );
      }
      if (it.kind === "sep") return <div key={`s${i}`} className="tb-sep tb-sep-inline" />;
      return <React.Fragment key={`w${it.control}${i}`}>{renderControl(it.control)}</React.Fragment>;
    });

  type BarEntry = { id: string; label: string; className: string; title?: string; items: React.ReactNode };
  const barById = new Map<string, BarEntry>();
  for (const b of BUILTIN_TOOLBARS) {
    if (!isToolbarVisible(app.toolbars, b.id)) continue;
    barById.set(b.id, {
      id: b.id,
      label: b.label,
      className: `tb-group${b.id === "properties" ? " tb-props" : ""}`,
      items: renderItems(b.items),
    });
  }
  for (const c of app.toolbars.custom) {
    // A bar holding nothing — or nothing but separators — would render as a
    // stray divider, so it is skipped here rather than in the settings: an
    // empty one is a bar being built, not a mistake to correct.
    if (!isToolbarVisible(app.toolbars, c.id) || !c.items.some((i) => i.kind !== "sep")) continue;
    barById.set(c.id, {
      id: c.id,
      label: c.name,
      className: "tb-group",
      title: c.name,
      items: renderItems(c.items, c.name),
    });
  }

  const storedRows = resolveToolbarRows(app.toolbars);
  const visibleRows = storedRows
    .map((row, rowIndex) => ({
      rowIndex,
      bars: row.map((id) => barById.get(id)).filter((b): b is BarEntry => !!b),
    }))
    .filter((r) => r.bars.length > 0);
  const visibleIds = new Set(barById.keys());

  const startBarDrag = (e: React.PointerEvent, bar: BarEntry) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;

    const evalDrop = (x: number, y: number): ToolbarDropVisual | null => {
      const dock = dockRef.current;
      if (!dock) return null;
      const curToolbars = useAppStore.getState().toolbars;
      const hit = hitToolbarDrop(dock, x, y, resolveToolbarRows(curToolbars).length);
      if (!hit) return null;
      return toolbarMoveChangesLayout(curToolbars, bar.id, hit.target, visibleIds) ? hit : null;
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
      document.body.style.cursor = "";
      dragCleanupRef.current = null;
    };
    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
        active = true;
        document.body.style.cursor = "grabbing";
      }
      setDrag({ id: bar.id, label: bar.label, x: ev.clientX, y: ev.clientY });
      setDrop(evalDrop(ev.clientX, ev.clientY));
    };
    const onUp = (ev: PointerEvent) => {
      cleanup();
      if (!active) return;
      const landed = evalDrop(ev.clientX, ev.clientY);
      setDrag(null);
      setDrop(null);
      if (landed) useAppStore.getState().moveToolbar(bar.id, landed.target);
    };
    const onCancel = () => {
      cleanup();
      setDrag(null);
      setDrop(null);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onCancel();
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
  };

  const openBarContextMenu = (e: React.MouseEvent, bar: BarEntry | null, visRowIdx: number, storedRowIdx: number) => {
    if ((e.target as HTMLElement | null)?.closest?.("input, textarea, select")) return;
    e.preventDefault();
    e.stopPropagation();
    const cur = useAppStore.getState().toolbars;
    const items: CtxItem[] = [];
    if (bar) {
      const aboveTarget: ToolbarDropTarget = { kind: "new-row", row: storedRowIdx };
      const belowTarget: ToolbarDropTarget = { kind: "new-row", row: storedRowIdx + 1 };
      const canAbove = toolbarMoveChangesLayout(cur, bar.id, aboveTarget, visibleIds);
      const canBelow = toolbarMoveChangesLayout(cur, bar.id, belowTarget, visibleIds);
      items.push(
        { label: "Move to new row above", disabled: !canAbove, onClick: () => app.moveToolbar(bar.id, aboveTarget) },
        { label: "Move to new row below", disabled: !canBelow, onClick: () => app.moveToolbar(bar.id, belowTarget) },
      );
      if (visRowIdx > 0) {
        const upRow = visibleRows[visRowIdx - 1].rowIndex;
        items.push({ label: "Join row above", onClick: () => app.moveToolbar(bar.id, { kind: "in-row", row: upRow, beforeId: null }) });
      }
      if (visRowIdx < visibleRows.length - 1) {
        const downRow = visibleRows[visRowIdx + 1].rowIndex;
        items.push({ label: "Join row below", onClick: () => app.moveToolbar(bar.id, { kind: "in-row", row: downRow, beforeId: null }) });
      }
      items.push(
        { separator: true, label: "" },
        { label: `Hide “${bar.label}”`, onClick: () => app.setToolbarVisible(bar.id, false) },
      );
    }
    items.push(
      ...(bar ? [{ separator: true, label: "" }] : []),
      { label: "Customize Toolbars…", onClick: () => app.openDialog("toolbars") },
      { label: "Show All Toolbars", disabled: cur.hidden.length === 0, onClick: () => app.resetToolbars() },
      { label: "Reset Toolbar Layout", disabled: !cur.rows, onClick: () => app.resetToolbarLayout() },
    );
    useContextMenu.getState().show(e.clientX, e.clientY, items);
  };

  return (
    <div
      ref={dockRef}
      className={`toolbar-dock${drag ? " is-dragging" : ""}`}
      role="toolbar"
      aria-label="Toolbars"
      onContextMenu={(e) => openBarContextMenu(e, null, 0, 0)}
    >
      {visibleRows.map((r, visRowIdx) => (
        <div key={r.rowIndex} className="tb-row" data-tb-row={r.rowIndex}>
          {drop?.kind === "new-row" && drop.visRow === visRowIdx && drop.edge === "top" && (
            <div className="tb-drop-h at-top" aria-hidden="true">
              <span className="tb-drop-h-label">{drop.label}</span>
            </div>
          )}
          {r.bars.map((b, i) => (
            <React.Fragment key={b.id}>
              {drop?.kind === "in-row" && drop.visRow === visRowIdx && drop.visIndex === i && (
                <div className="tb-drop-v" aria-hidden="true" />
              )}
              <div
                className={`${b.className}${i > 0 ? " has-div" : ""}${drag?.id === b.id ? " dragging" : ""}`}
                data-tb-id={b.id}
                title={b.title}
                onContextMenu={(e) => openBarContextMenu(e, b, visRowIdx, r.rowIndex)}
              >
                <ToolbarGrip label={b.label} onPointerDown={(e) => startBarDrag(e, b)} />
                {b.items}
              </div>
            </React.Fragment>
          ))}
          {drop?.kind === "in-row" && drop.visRow === visRowIdx && drop.visIndex === r.bars.length && (
            <div className="tb-drop-v" aria-hidden="true" />
          )}
          {drop?.kind === "new-row" && drop.visRow === visRowIdx && drop.edge === "bottom" && (
            <div className="tb-drop-h at-bottom" aria-hidden="true">
              <span className="tb-drop-h-label">{drop.label}</span>
            </div>
          )}
        </div>
      ))}
      {drag && (
        <div className="tb-drag-ghost" style={{ left: drag.x + 12, top: drag.y + 12 }} aria-hidden="true">
          <GripDots />
          <span>{drag.label}</span>
        </div>
      )}
    </div>
  );
});

type ToolbarDropVisual =
  | { kind: "in-row"; visRow: number; visIndex: number; target: ToolbarDropTarget }
  | { kind: "new-row"; visRow: number; edge: "top" | "bottom"; label: string; target: ToolbarDropTarget };

/**
 * Resolve pointer `(x, y)` over `.toolbar-dock` to either a horizontal gap
 * inside an existing row or a new-row edge (above top row, between rows, or
 * below bottom row). Returns `null` when dragged clear of the dock so releasing
 * cancels cleanly.
 */
function hitToolbarDrop(dock: HTMLElement, x: number, y: number, totalStoredRows: number): ToolbarDropVisual | null {
  const rowEls = Array.from(dock.querySelectorAll<HTMLElement>("[data-tb-row]"));
  if (rowEls.length === 0) return null;
  const dockRect = dock.getBoundingClientRect();
  const OUTER_SLACK_Y = 44;
  const OUTER_SLACK_X = 24;
  if (
    x < dockRect.left - OUTER_SLACK_X ||
    x > dockRect.right + OUTER_SLACK_X ||
    y < dockRect.top - OUTER_SLACK_Y ||
    y > dockRect.bottom + OUTER_SLACK_Y
  ) {
    return null;
  }

  const EDGE_BAND = 6;
  const SEAM_BAND = 5;
  const firstRect = rowEls[0].getBoundingClientRect();
  const lastRect = rowEls[rowEls.length - 1].getBoundingClientRect();

  // Top edge (or above the toolbar, e.g. over the menu bar) → new row on top.
  if (y <= firstRect.top + EDGE_BAND) {
    return {
      kind: "new-row",
      visRow: 0,
      edge: "top",
      label: "New row on top",
      target: { kind: "new-row", row: 0 },
    };
  }
  // Bottom edge (or just below the toolbar) → new row below.
  if (y >= lastRect.bottom - EDGE_BAND) {
    return {
      kind: "new-row",
      visRow: rowEls.length - 1,
      edge: "bottom",
      label: "New row below",
      target: { kind: "new-row", row: totalStoredRows },
    };
  }
  // Seam between two adjacent visible rows → insert a new row between them.
  for (let r = 0; r < rowEls.length - 1; r++) {
    const topR = rowEls[r].getBoundingClientRect();
    const botR = rowEls[r + 1].getBoundingClientRect();
    const seam = (topR.bottom + botR.top) / 2;
    if (Math.abs(y - seam) <= SEAM_BAND) {
      const nextStoredRow = Number(rowEls[r + 1].dataset.tbRow);
      return {
        kind: "new-row",
        visRow: r,
        edge: "bottom",
        label: "New row",
        target: { kind: "new-row", row: nextStoredRow },
      };
    }
  }

  // Inside an existing row: pick the row containing `y` (or nearest vertically).
  let bestRow = 0;
  let bestDist = Infinity;
  for (let r = 0; r < rowEls.length; r++) {
    const rr = rowEls[r].getBoundingClientRect();
    if (y >= rr.top && y <= rr.bottom) {
      bestRow = r;
      break;
    }
    const d = Math.min(Math.abs(y - rr.top), Math.abs(y - rr.bottom));
    if (d < bestDist) {
      bestDist = d;
      bestRow = r;
    }
  }

  const rowEl = rowEls[bestRow];
  const storedRow = Number(rowEl.dataset.tbRow);
  const items = Array.from(rowEl.querySelectorAll<HTMLElement>("[data-tb-id]"));
  let beforeId: string | null = null;
  let visIndex = items.length;
  for (let i = 0; i < items.length; i++) {
    const ir = items[i].getBoundingClientRect();
    // 2D-aware comparison so wrapped rows on narrow windows still drop cleanly.
    if (y < ir.top - 2) {
      beforeId = items[i].dataset.tbId ?? null;
      visIndex = i;
      break;
    }
    if (y > ir.bottom + 2) continue;
    if (x < ir.left + ir.width / 2) {
      beforeId = items[i].dataset.tbId ?? null;
      visIndex = i;
      break;
    }
  }
  return {
    kind: "in-row",
    visRow: bestRow,
    visIndex,
    target: { kind: "in-row", row: storedRow, beforeId },
  };
}

function GripDots() {
  return (
    <svg width="6" height="14" viewBox="0 0 6 14" fill="currentColor" aria-hidden="true">
      <circle cx="1.5" cy="2.5" r="1" />
      <circle cx="4.5" cy="2.5" r="1" />
      <circle cx="1.5" cy="7" r="1" />
      <circle cx="4.5" cy="7" r="1" />
      <circle cx="1.5" cy="11.5" r="1" />
      <circle cx="4.5" cy="11.5" r="1" />
    </svg>
  );
}

function ToolbarGrip({ label, onPointerDown }: { label: string; onPointerDown: (e: React.PointerEvent) => void }) {
  return (
    <span
      className="tb-grip"
      role="button"
      tabIndex={-1}
      aria-label={`Move ${label} toolbar`}
      title={`${label} — drag to reorder or stack onto another row (right-click for options)`}
      onPointerDown={onPointerDown}
    >
      <GripDots />
    </span>
  );
}
