/**
 * In-app AI Agent engine for foenixPDF.
 *
 * Powers both sidebar connection modes:
 * 1. Direct API Providers (Google Gemini, Claude, OpenAI, Grok, OpenRouter,
 *    Custom/Local) — runs a native multimodal tool-calling loop directly
 *    against the live in-memory `OpenDoc` with a single Undo step per turn.
 * 2. Local Subscription CLIs (Claude Code, Gemini CLI, Codex CLI, Antigravity,
 *    OpenCode, Custom) — stages a working copy of the open PDF, invokes the
 *    local CLI with foenixPDF MCP/CLI access, streams progress, and applies
 *    the markup diff live into `docStore` with a single Undo step.
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  agentCancelCli,
  agentGetGuideInfo,
  agentLlmTurn,
  agentOpenPageText,
  agentOpenSearchText,
  agentRenderOpenPage,
  agentRunCli,
  extractFoenixData,
  importExternalAnnots,
  isTauri,
  type AgentImagePart,
  type AgentTurnMessage,
} from "./commands";
import { uid } from "./id";
import { markupBBox } from "./geometry";
import { buildSavePayload, useDocStore, type MarkupLayer, type OpenDoc } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { navigate } from "../components/Viewport";
import {
  API_PROVIDERS,
  useAgentStore,
  type AgentMarkupChip,
  type AgentToolEvent,
} from "../store/agentStore";
import type { HyperlinkTarget, LineEnding, LineStyle, Markup, MarkupType, Point, RedactionData } from "../types";

const MAX_TOOL_ROUNDS = 12;

const EDIT_TOOL_NAMES = new Set([
  "add_markups",
  "update_markups",
  "delete_markups",
  "reply_to_markup",
]);

interface ViewRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function parseRect(v: unknown): ViewRect | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const x = Number(o.x);
  const y = Number(o.y);
  const w = Number(o.w !== undefined ? o.w : o.width);
  const h = Number(o.h !== undefined ? o.h : o.height);
  if (![x, y, w, h].every(Number.isFinite)) return undefined;
  return {
    x: w < 0 ? x + w : x,
    y: h < 0 ? y + h : y,
    w: Math.abs(w),
    h: Math.abs(h),
  };
}

function parseOptRectNamed(v: unknown, field: string): ViewRect | undefined {
  if (v === undefined || v === null) return undefined;
  const parsed = parseRect(v);
  if (!parsed) {
    throw new Error(`invalid '${field}': expected { x, y, w, h } with finite numbers`);
  }
  return parsed;
}

function parseOptPoint(v: unknown, field: string): Point | undefined {
  if (v === undefined || v === null) return undefined;
  const parsed = parsePoint(v);
  if (!parsed) {
    throw new Error(`invalid '${field}': expected { x, y } with finite numbers`);
  }
  return parsed;
}

function parseOptPoints(v: unknown, field: string): Point[] | undefined {
  if (v === undefined || v === null) return undefined;
  const parsed = parsePoints(v);
  if (!parsed) {
    throw new Error(`invalid '${field}': expected array of { x, y } points with finite numbers`);
  }
  return parsed;
}

function parseOptRect(v: unknown): ViewRect | undefined {
  return parseOptRectNamed(v, "rect");
}

function parsePoint(v: unknown): Point | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const x = Number(o.x);
  const y = Number(o.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return { x, y };
}

function parsePoints(v: unknown): Point[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const pts: Point[] = [];
  for (const item of v) {
    const p = parsePoint(item);
    if (!p) return undefined;
    pts.push(p);
  }
  return pts;
}

function rectsIntersect(a: ViewRect, b: ViewRect): boolean {
  return a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;
}

function pageViewSize(doc: OpenDoc, page: number): { w: number; h: number } {
  const sz = doc.pageSizes[page] ?? { w: 612, h: 792 };
  const rot = ((doc.pageRotations[page] ?? 0) % 360 + 360) % 360;
  return rot === 90 || rot === 270 ? { w: sz.h, h: sz.w } : { w: sz.w, h: sz.h };
}

function estimateBoxSize(text: string, fontSize: number, defaultW = 150): { w: number; h: number } {
  const fs = Math.max(6, Math.min(72, fontSize || 10));
  const charW = fs * 0.56;
  const rawLines = (text || "Review Note").split("\n");
  const maxChars = Math.max(12, ...rawLines.map((l) => l.length));
  const w = Math.max(Math.min(defaultW, 110), Math.min(280, maxChars * charW + 22));
  const usable = Math.max(8, (w - 20) / charW);
  let lines = 0;
  for (const l of rawLines) lines += Math.max(1, Math.ceil(Math.max(1, l.length) / usable));
  const h = Math.max(fs * 2 + 10, lines * fs * 1.35 + 16);
  return { w: Math.round(w * 10) / 10, h: Math.round(h * 10) / 10 };
}

const DEFAULT_SUBJECT: Record<string, string> = {
  callout: "Callout",
  cloud: "Cloud",
  cloudplus: "Cloud+",
  textbox: "Text Box",
  note: "Note",
  rectangle: "Rectangle",
  ellipse: "Ellipse",
  line: "Line",
  leader: "Leader",
  polyline: "PolyLine",
  polygon: "Polygon",
  highlight: "Highlight",
  highlighter: "Highlighter",
  pen: "Pen",
  underline: "Underline",
  strikeout: "Strikeout",
  squiggly: "Squiggly",
  stamp: "Stamp",
  flag: "Flag",
  dimension: "Dimension",
  space: "Space",
  redact: "Redaction",
  hyperlink: "Hyperlink",
  "measure-length": "Length Measurement",
  "measure-polylength": "Polylength Measurement",
  "measure-area": "Area Measurement",
  "measure-perimeter": "Perimeter Measurement",
  "measure-volume": "Volume Measurement",
  "measure-count": "Count Measurement",
  "measure-angle": "Angle Measurement",
  "measure-radius": "Radius Measurement",
};

const SUPPORTED_TYPES = new Set<string>(Object.keys(DEFAULT_SUBJECT).concat(["arc"]));

function defaultColorFor(kind: string): string {
  if (kind === "highlight" || kind === "highlighter") return "#ffe066";
  if (kind === "note" || kind === "flag") return "#eab308";
  if (kind === "space") return "#0284c7";
  if (kind === "hyperlink") return "#2563eb";
  if (kind === "redact") return "#dc2626";
  if (kind.startsWith("measure-")) return "#2563eb";
  return "#e5484d";
}

const NAMED_COLORS: Record<string, string> = {
  red: "#e5484d",
  crimson: "#e5484d",
  blue: "#2563eb",
  navy: "#2563eb",
  green: "#16a34a",
  emerald: "#16a34a",
  yellow: "#facc15",
  gold: "#facc15",
  orange: "#f97316",
  amber: "#f59e0b",
  purple: "#9333ea",
  violet: "#9333ea",
  pink: "#ec4899",
  magenta: "#ec4899",
  cyan: "#06b6d4",
  aqua: "#06b6d4",
  teal: "#0d9488",
  black: "#111827",
  white: "#ffffff",
  gray: "#64748b",
  grey: "#64748b",
};

function normalizeHexColor(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  const named = NAMED_COLORS[s.toLowerCase()];
  if (named) return named;
  const h = s.replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(h)) {
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toLowerCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(h)) {
    return `#${h.toLowerCase()}`;
  }
  return undefined;
}

function mergeCustomFields(target: Record<string, string>, raw: unknown): void {
  let obj: Record<string, unknown> | null = null;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  } else if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON string
    }
  }
  if (!obj) return;
  for (const [k, v] of Object.entries(obj)) {
    target[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
}

/**
 * Mirrors `agent_tools::normalize_markup_spec` in Rust so direct in-app API
 * tool calls produce identical canonical `Markup` objects as the CLI/MCP engine.
 */
export function normalizeMarkupSpec(
  spec: Record<string, unknown>,
  doc: OpenDoc,
  defaultAuthor: string,
  defaultLayer: string,
): Markup {
  const rawType = String(spec.type ?? "").trim().toLowerCase();
  if (!rawType) throw new Error("markup missing required 'type'");

  let aliasArrow = false;
  let kind = rawType;
  if (rawType === "arrow") {
    kind = "line";
    aliasArrow = true;
  } else if (rawType === "text" || rawType === "text-box") kind = "textbox";
  else if (rawType === "rect" || rawType === "box") kind = "rectangle";
  else if (rawType === "circle" || rawType === "oval") kind = "ellipse";
  else if (rawType === "sticky" || rawType === "sticky-note" || rawType === "comment") kind = "note";
  else if (rawType === "cloud+" || rawType === "cloud-plus") kind = "cloudplus";

  if (!SUPPORTED_TYPES.has(kind)) {
    throw new Error(`unsupported markup type '${rawType}'`);
  }

  const page = Number(spec.page);
  if (!Number.isInteger(page) || page < 0 || page >= doc.numPages) {
    throw new Error(`page ${String(spec.page)} out of range (0..${doc.numPages - 1})`);
  }
  const { w: pw, h: ph } = pageViewSize(doc, page);
  const now = Date.now();
  const fontSize =
    typeof spec.fontSize === "number" && Number.isFinite(spec.fontSize)
      ? Math.max(4, Math.min(144, spec.fontSize))
      : Math.max(pw, ph) > 1200
        ? 12
        : 10;
  const text = typeof spec.text === "string" ? spec.text : undefined;
  const est = estimateBoxSize(text ?? "Review Note", fontSize);

  const m: Markup = {
    id: typeof spec.id === "string" && spec.id.trim() ? spec.id.trim() : uid(),
    type: kind as MarkupType,
    page,
    points: [],
    text,
    subject:
      typeof spec.subject === "string" && spec.subject.trim()
        ? spec.subject.trim()
        : (DEFAULT_SUBJECT[kind] ?? "Markup"),
    author:
      typeof spec.author === "string" && spec.author.trim()
        ? spec.author.trim()
        : defaultAuthor,
    createdAt: now,
    modifiedAt: now,
    color: normalizeHexColor(spec.color) ?? defaultColorFor(kind),
    fillColor: normalizeHexColor(spec.fillColor),
    opacity:
      typeof spec.opacity === "number" && Number.isFinite(spec.opacity)
        ? Math.max(0, Math.min(1, spec.opacity))
        : kind === "highlighter" || kind === "highlight"
          ? 0.45
          : 1,
    fillOpacity:
      typeof spec.fillOpacity === "number" && Number.isFinite(spec.fillOpacity)
        ? Math.max(0, Math.min(1, spec.fillOpacity))
        : undefined,
    lineWidth:
      typeof spec.lineWidth === "number" && Number.isFinite(spec.lineWidth)
        ? Math.max(0, Math.min(72, spec.lineWidth))
        : kind === "highlighter"
          ? 12
          : kind === "textbox" || kind === "callout" || kind === "cloudplus"
            ? 1.5
            : 2,
    lineStyle: (typeof spec.lineStyle === "string"
      ? spec.lineStyle
      : kind === "space" || kind === "hyperlink"
        ? "dashed"
        : "solid") as LineStyle,
    fontSize,
    fontFamily: typeof spec.fontFamily === "string" && spec.fontFamily ? spec.fontFamily : "Helvetica",
    bold: Boolean(spec.bold),
    italic: Boolean(spec.italic),
    align: "left",
    rotation: typeof spec.rotation === "number" && Number.isFinite(spec.rotation) ? spec.rotation : 0,
    depth: typeof spec.depth === "number" && Number.isFinite(spec.depth) && spec.depth >= 0 ? spec.depth : undefined,
    layer: typeof spec.layer === "string" ? spec.layer : defaultLayer,
    status: typeof spec.status === "string" ? spec.status : "",
    locked: Boolean(spec.locked),
    label: typeof spec.label === "string" ? spec.label : "",
    custom: {},
    arrowStart: Boolean(spec.arrowStart),
    arrowEnd: spec.arrowEnd !== undefined ? Boolean(spec.arrowEnd) : aliasArrow,
    lineStart: typeof spec.lineStart === "string" ? (spec.lineStart as LineEnding) : undefined,
    lineEnd:
      typeof spec.lineEnd === "string"
        ? (spec.lineEnd as LineEnding)
        : aliasArrow
          ? "arrow"
          : undefined,
    calloutBoxed: typeof spec.calloutBoxed === "boolean" ? spec.calloutBoxed : undefined,
    boxShape: typeof spec.boxShape === "string" ? (spec.boxShape as Markup["boxShape"]) : undefined,
    textAlign: typeof spec.textAlign === "string" ? (spec.textAlign as Markup["textAlign"]) : undefined,
    textColor: normalizeHexColor(spec.textColor),
    countSymbol: typeof spec.countSymbol === "string" ? (spec.countSymbol as Markup["countSymbol"]) : undefined,
    flagDirection: typeof spec.flagDirection === "string" ? (spec.flagDirection as Markup["flagDirection"]) : undefined,
  };

  if (spec.custom !== undefined) {
    mergeCustomFields(m.custom, spec.custom);
  }
  if (spec.hyperlink && typeof spec.hyperlink === "object" && !Array.isArray(spec.hyperlink)) {
    m.hyperlink = spec.hyperlink as HyperlinkTarget;
  }
  if (spec.redaction && typeof spec.redaction === "object" && !Array.isArray(spec.redaction)) {
    m.redaction = spec.redaction as RedactionData;
  }

  const explicitPts = parseOptPoints(spec.points, "points");
  const rect = parseOptRectNamed(spec.rect, "rect");
  const target = parseOptPoint(spec.target ?? spec.tip, "target");
  const knee = parseOptPoint(spec.knee, "knee");
  const box = parseOptRectNamed(spec.box ?? spec.calloutBox, "box");
  const cloud = parseOptRectNamed(spec.cloud, "cloud");

  if (kind === "callout") {
    if (explicitPts && explicitPts.length >= 2) {
      m.points = explicitPts;
      m.width = typeof spec.width === "number" ? spec.width : est.w;
      m.height = typeof spec.height === "number" ? spec.height : est.h;
    } else if (target) {
      const bw = box?.w ?? (typeof spec.width === "number" ? spec.width : est.w);
      const bh = box?.h ?? (typeof spec.height === "number" ? spec.height : est.h);
      const bx: ViewRect = box ?? {
        x:
          target.x + 60 + bw < pw - 16
            ? Math.min(Math.max(12, pw - bw - 12), target.x + 56)
            : Math.max(12, target.x - 56 - bw),
        y: Math.max(12, Math.min(Math.max(12, ph - bh - 12), target.y - bh * 0.5)),
        w: bw,
        h: bh,
      };
      m.points = knee ? [target, knee, { x: bx.x, y: bx.y }] : [target, { x: bx.x, y: bx.y }];
      m.width = Math.max(40, bx.w);
      m.height = Math.max(20, bx.h);
    } else {
      throw new Error("callout requires 'target' (+ optional 'box') or 'points'");
    }
    if (m.calloutBoxed === undefined) m.calloutBoxed = true;
    if (!m.lineStart) {
      m.lineStart = "arrow";
      m.arrowStart = true;
    }
  } else if (kind === "cloudplus") {
    if (explicitPts && explicitPts.length >= 3) {
      m.points = explicitPts;
    } else if (cloud || rect) {
      const r = (cloud ?? rect)!;
      m.points = [
        { x: r.x, y: r.y },
        { x: r.x + r.w, y: r.y },
        { x: r.x + r.w, y: r.y + r.h },
        { x: r.x, y: r.y + r.h },
      ];
    } else {
      throw new Error("cloudplus requires 'cloud'/'rect' or 'points'");
    }
    const bb = markupBBox(m);
    const cb: ViewRect = box ?? {
      x:
        bb.maxX + 36 + est.w < pw - 12
          ? bb.maxX + 32
          : Math.max(12, bb.minX - 32 - est.w),
      y: Math.max(12, Math.min(Math.max(12, ph - est.h - 12), bb.minY)),
      w: est.w,
      h: est.h,
    };
    m.calloutBox = { x: cb.x, y: cb.y, w: Math.max(40, cb.w), h: Math.max(20, cb.h) };
    if (m.calloutBoxed === undefined) m.calloutBoxed = true;
    if (!m.lineStart) {
      m.lineStart = "arrow";
      m.arrowStart = true;
    }
  } else if (kind === "textbox" || kind === "stamp") {
    if (rect || box) {
      const r = (rect ?? box)!;
      m.points = [{ x: r.x, y: r.y }];
      m.width = Math.max(24, r.w);
      m.height = Math.max(16, r.h);
    } else if (explicitPts && explicitPts.length > 0) {
      if (explicitPts.length >= 2 && spec.width === undefined) {
        m.points = [{ x: Math.min(explicitPts[0].x, explicitPts[1].x), y: Math.min(explicitPts[0].y, explicitPts[1].y) }];
        m.width = Math.max(24, Math.abs(explicitPts[1].x - explicitPts[0].x));
        m.height = Math.max(16, Math.abs(explicitPts[1].y - explicitPts[0].y));
      } else {
        m.points = [explicitPts[0]];
        m.width = typeof spec.width === "number" ? spec.width : est.w;
        m.height = typeof spec.height === "number" ? spec.height : est.h;
      }
    } else if (target) {
      m.points = [target];
      m.width = typeof spec.width === "number" ? spec.width : est.w;
      m.height = typeof spec.height === "number" ? spec.height : est.h;
    } else {
      throw new Error(`${kind} requires 'rect' or 'points'`);
    }
    if (kind === "textbox") {
      if (m.calloutBoxed === undefined) m.calloutBoxed = true;
      if (spec.fillColor === undefined) {
        m.fillColor = "#ffffff";
        if (m.fillOpacity === undefined) m.fillOpacity = 0.9;
      }
    }
  } else if (kind === "note" || kind === "flag") {
    const p = explicitPts?.[0] ?? target ?? (rect ? { x: rect.x, y: rect.y } : undefined);
    if (!p) throw new Error(`${kind} requires 'points' or 'target'`);
    m.points = [p];
    if (kind === "flag") {
      if (typeof spec.width === "number" && Number.isFinite(spec.width)) m.width = Math.max(24, spec.width);
      if (typeof spec.height === "number" && Number.isFinite(spec.height)) m.height = Math.max(16, spec.height);
    }
  } else if (
    kind === "cloud" ||
    kind === "polygon" ||
    kind === "space" ||
    kind === "measure-area" ||
    kind === "measure-perimeter" ||
    kind === "measure-volume"
  ) {
    if (explicitPts && explicitPts.length >= 3) {
      m.points = explicitPts;
    } else if (rect) {
      m.points = [
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.w, y: rect.y },
        { x: rect.x + rect.w, y: rect.y + rect.h },
        { x: rect.x, y: rect.y + rect.h },
      ];
    } else {
      throw new Error(`${kind} requires 3+ 'points' or 'rect'`);
    }
    if (kind === "space" && spec.fillColor === undefined) {
      m.fillColor = "#38bdf8";
      if (m.fillOpacity === undefined) m.fillOpacity = 0.16;
    }
  } else if (
    kind === "rectangle" ||
    kind === "ellipse" ||
    kind === "highlight" ||
    kind === "redact" ||
    kind === "hyperlink" ||
    kind === "measure-radius"
  ) {
    if (rect) {
      m.points = [
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.w, y: rect.y + rect.h },
      ];
    } else if (explicitPts && explicitPts.length >= 2) {
      m.points = [explicitPts[0], explicitPts[1]];
    } else {
      throw new Error(`${kind} requires 'rect' or 2 'points'`);
    }
  } else if (kind === "measure-count") {
    if (explicitPts && explicitPts.length >= 1) m.points = explicitPts;
    else if (target) m.points = [target];
    else throw new Error("measure-count requires 'points' or 'target'");
    m.countIndex = m.points.length;
  } else if (kind === "measure-angle" || kind === "arc") {
    if (!explicitPts || explicitPts.length < 3) throw new Error(`${kind} requires 3 'points'`);
    m.points = explicitPts;
  } else {
    if (explicitPts && explicitPts.length >= 2) {
      m.points = explicitPts;
    } else if (rect) {
      const y = kind === "strikeout" ? rect.y + rect.h * 0.5 : rect.y + rect.h;
      m.points = [{ x: rect.x, y }, { x: rect.x + rect.w, y }];
    } else {
      throw new Error(`${kind} requires 2+ 'points'`);
    }
  }

  return m;
}

function summarizeMarkup(m: Markup) {
  const b = markupBBox(m);
  return {
    id: m.id,
    type: m.type,
    page: m.page,
    pageNumber: m.page + 1,
    bbox: {
      x: Math.round(b.minX * 100) / 100,
      y: Math.round(b.minY * 100) / 100,
      w: Math.round((b.maxX - b.minX) * 100) / 100,
      h: Math.round((b.maxY - b.minY) * 100) / 100,
    },
    points: m.points,
    text: m.text,
    subject: m.subject,
    author: m.author,
    status: m.status,
    layer: m.layer,
    label: m.label,
    color: m.color,
    fillColor: m.fillColor,
    opacity: m.opacity,
    lineWidth: m.lineWidth,
    fontSize: m.fontSize,
    locked: m.locked,
    width: m.width,
    height: m.height,
    depth: m.depth,
    calloutBox: m.calloutBox,
    measuredValue: m.measuredValue,
    replies: m.replies,
    custom: Object.keys(m.custom ?? {}).length ? m.custom : undefined,
  };
}

function ensureLayer(docId: string, layerName: string) {
  const name = layerName.trim();
  if (!name) return;
  const ds = useDocStore.getState();
  const doc = ds.docs.find((d) => d.id === docId);
  if (!doc) return;
  if (doc.layers.some((l) => l.name.toLowerCase() === name.toLowerCase())) return;
  const next: MarkupLayer[] = [...doc.layers, { name, visible: true, locked: false }];
  ds.updateDoc(docId, { layers: next, dirty: true });
}

interface ToolExecResult {
  payload: unknown;
  images?: AgentImagePart[];
  summary: string;
  chips?: AgentMarkupChip[];
  mutated?: boolean;
}

async function executeInAppTool(
  docId: string,
  name: string,
  args: Record<string, unknown>,
  allowEdits: boolean,
  defaultAuthor: string,
  defaultLayer: string,
): Promise<ToolExecResult> {
  const getDoc = () => {
    const d = useDocStore.getState().docs.find((x) => x.id === docId);
    if (!d) throw new Error("Document is no longer open");
    return d;
  };

  if (!allowEdits && EDIT_TOOL_NAMES.has(name)) {
    throw new Error("Markup editing is currently disabled (Read-Only mode). Enable 'Allow markups' in the Agent panel to modify markups.");
  }

  switch (name) {
    case "get_agent_guide": {
      const info = useAgentStore.getState().guideInfo ?? (isTauri ? await agentGetGuideInfo() : null);
      return {
        payload: { guide: info?.guide ?? "Coordinates are view-space PDF points, top-left origin, y-down." },
        summary: "Loaded foenixPDF agent guide",
      };
    }

    case "get_pdf_info": {
      const doc = getDoc();
      const counts = new Map<number, number>();
      for (const m of doc.markups) counts.set(m.page, (counts.get(m.page) ?? 0) + 1);
      const pages = Array.from({ length: doc.numPages }, (_, i) => {
        const sz = pageViewSize(doc, i);
        return {
          page: i,
          pageNumber: i + 1,
          label: doc.pageLabels[i] ?? String(i + 1),
          widthPt: Math.round(sz.w * 100) / 100,
          heightPt: Math.round(sz.h * 100) / 100,
          rotation: doc.pageRotations[i] ?? 0,
          markups: counts.get(i) ?? 0,
        };
      });
      return {
        payload: {
          name: doc.name,
          path: doc.path ?? null,
          numPages: doc.numPages,
          currentPage: doc.currentPage,
          currentPageNumber: doc.currentPage + 1,
          coordinateSystem: "view-space PDF points (1 pt = 1/72 in), origin top-left (0,0), X right, Y down",
          pages,
          totalMarkups: doc.markups.length,
          calibrations: doc.calibrations,
          layers: doc.layers,
          spaces: doc.spaces,
          bookmarks: doc.bookmarks,
          meta: doc.meta,
        },
        summary: `Inspected ${doc.numPages} page(s), ${doc.markups.length} markup(s)`,
      };
    }

    case "get_page_text": {
      const doc = getDoc();
      const page = Number(args.page ?? doc.currentPage);
      if (!Number.isInteger(page) || page < 0 || page >= doc.numPages) {
        throw new Error(`page ${String(args.page)} out of range (0..${doc.numPages - 1})`);
      }
      const rect = parseOptRect(args.rect);
      if (!isTauri) throw new Error("Page text extraction requires desktop PDFium runtime");
      const res = await agentOpenPageText({ renderKey: doc.id, page, rect });
      return {
        payload: res,
        summary: `Read ${res.itemCount} text item(s) on p.${page + 1}${rect ? " (crop)" : ""}`,
      };
    }

    case "search_text": {
      const doc = getDoc();
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("search_text requires non-empty 'query'");
      const page = args.page !== undefined ? Number(args.page) : undefined;
      if (page !== undefined && (!Number.isInteger(page) || page < 0 || page >= doc.numPages)) {
        throw new Error(`page ${String(args.page)} out of range (0..${doc.numPages - 1})`);
      }
      const caseSensitive = Boolean(args.caseSensitive);
      if (!isTauri) throw new Error("Document search requires desktop PDFium runtime");
      const res = await agentOpenSearchText({ renderKey: doc.id, query, page, caseSensitive });
      return {
        payload: res,
        summary: `Search "${query}" → ${res.hitCount} hit(s)`,
      };
    }

    case "render_page": {
      const doc = getDoc();
      const page = Number(args.page ?? doc.currentPage);
      if (!Number.isInteger(page) || page < 0 || page >= doc.numPages) {
        throw new Error(`page ${String(args.page)} out of range (0..${doc.numPages - 1})`);
      }
      const rect = parseOptRect(args.rect);
      const maxDim = typeof args.maxDim === "number" ? args.maxDim : 1200;
      const grid = args.grid !== undefined ? Boolean(args.grid) : true;
      const rawFmt = args.format === undefined || args.format === null ? "png" : String(args.format).toLowerCase();
      if (rawFmt !== "png" && rawFmt !== "jpeg" && rawFmt !== "jpg") {
        throw new Error(`unsupported image format '${String(args.format)}': expected 'png' or 'jpeg'`);
      }
      const format = rawFmt === "png" ? "png" : "jpeg";
      if (!isTauri) throw new Error("Page rendering requires desktop PDFium runtime");
      const res = await agentRenderOpenPage({
        renderKey: doc.id,
        page,
        rect,
        maxDim,
        grid,
        format,
      });
      const { imageBase64, ...meta } = res;
      const liveMarkupsOnPage = doc.markups.filter((m) => m.page === page).length;
      return {
        payload: {
          ...meta,
          liveMarkupsOnPage,
          overlayNote:
            "In live sidebar mode, render_page shows the underlying PDF drawing (foenixPDF markups are rendered live in the app overlay and inspected via list_markups — do not re-add markups just because they are not baked into render_page).",
        },
        images: [{ mimeType: res.mimeType, dataBase64: imageBase64 }],
        summary: `Rendered p.${page + 1}${rect ? ` crop (${Math.round(rect.w)}×${Math.round(rect.h)}pt)` : ""}${grid ? " + grid" : ""}`,
      };
    }

    case "list_markups": {
      const doc = getDoc();
      let fPage: number | undefined;
      if (args.page !== undefined && args.page !== null) {
        const p = Number(args.page);
        if (!Number.isInteger(p) || p < 0 || p >= doc.numPages) {
          throw new Error(`page ${String(args.page)} out of range (0..${doc.numPages - 1})`);
        }
        fPage = p;
      }
      const fType = typeof args.type === "string" ? args.type.toLowerCase() : undefined;
      const fAuthor = typeof args.author === "string" ? args.author.toLowerCase() : undefined;
      const fStatus = typeof args.status === "string" ? args.status.toLowerCase() : undefined;
      const fLayer = typeof args.layer === "string" ? args.layer.toLowerCase() : undefined;
      const fSubject = typeof args.subject === "string" ? args.subject.toLowerCase() : undefined;
      const fQuery = typeof args.query === "string" ? args.query.toLowerCase() : undefined;
      const fRect = parseOptRect(args.rect);

      const matched = doc.markups.filter((m) => {
        if (fPage !== undefined && m.page !== fPage) return false;
        if (fType && m.type.toLowerCase() !== fType) return false;
        if (fAuthor && !m.author.toLowerCase().includes(fAuthor)) return false;
        if (fStatus && m.status.toLowerCase() !== fStatus) return false;
        if (fLayer && m.layer.toLowerCase() !== fLayer) return false;
        if (fSubject && !m.subject.toLowerCase().includes(fSubject)) return false;
        if (fQuery) {
          const hit =
            (m.text ?? "").toLowerCase().includes(fQuery) ||
            m.subject.toLowerCase().includes(fQuery) ||
            m.label.toLowerCase().includes(fQuery) ||
            (m.replies ?? []).some((r) => r.text.toLowerCase().includes(fQuery));
          if (!hit) return false;
        }
        if (fRect) {
          const b = markupBBox(m);
          if (!rectsIntersect(fRect, { x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY })) {
            return false;
          }
        }
        return true;
      });
      return {
        payload: {
          totalInDocument: doc.markups.length,
          returnedCount: matched.length,
          markups: matched.map(summarizeMarkup),
          calibrations: doc.calibrations,
          spaces: doc.spaces,
        },
        summary: `Listed ${matched.length}/${doc.markups.length} markup(s)`,
      };
    }

    case "add_markups": {
      const doc = getDoc();
      if (!Array.isArray(args.markups)) {
        throw new Error("add_markups requires a 'markups' array");
      }
      const specs = args.markups as Record<string, unknown>[];
      const author = typeof args.author === "string" && args.author.trim() ? args.author.trim() : defaultAuthor;
      const layer = typeof args.layer === "string" ? args.layer : defaultLayer;
      const usedIds = new Set(doc.markups.map((m) => m.id));
      const created: Markup[] = [];
      for (let i = 0; i < specs.length; i++) {
        const m = normalizeMarkupSpec(specs[i], doc, author, layer);
        if (usedIds.has(m.id)) {
          throw new Error(`markups[${i}]: duplicate markup id '${m.id}'`);
        }
        usedIds.add(m.id);
        created.push(m);
      }
      if (created.length > 0) {
        for (const m of created) ensureLayer(docId, m.layer);
        const cur = getDoc();
        useDocStore.getState().updateDoc(docId, {
          markups: [...cur.markups, ...created],
          dirty: true,
        });
        useDocStore.getState().setSelection(created.map((m) => m.id));
      }
      const chips: AgentMarkupChip[] = created.map((m) => ({
        id: m.id,
        page: m.page,
        type: m.type,
        label: (m.text || m.subject || m.type).slice(0, 46),
        action: "added",
      }));
      return {
        payload: { addedCount: created.length, added: created.map(summarizeMarkup) },
        summary: `Added ${created.length} markup${created.length === 1 ? "" : "s"}`,
        chips,
        mutated: created.length > 0,
      };
    }

    case "update_markups": {
      const doc = getDoc();
      if (!Array.isArray(args.updates)) {
        throw new Error("update_markups requires an 'updates' array");
      }
      const updates = args.updates as Record<string, unknown>[];
      const next = doc.markups.slice();
      const idxById = new Map(next.map((m, i) => [m.id, i]));
      const updatedById = new Map<string, Markup>();
      const notFound: string[] = [];

      for (const p of updates) {
        const id = String(p.id ?? "");
        const idx = idxById.get(id);
        if (idx === undefined) {
          notFound.push(id);
          continue;
        }
        const m = next[idx];
        const copy: Markup = { ...m, modifiedAt: Date.now() };
        if (typeof p.text === "string") copy.text = p.text;
        if (typeof p.subject === "string") copy.subject = p.subject;
        if (typeof p.status === "string") copy.status = p.status;
        if (typeof p.layer === "string") {
          copy.layer = p.layer;
          ensureLayer(docId, p.layer);
        }
        if (typeof p.label === "string") copy.label = p.label;
        const col = normalizeHexColor(p.color);
        if (col) copy.color = col;
        if (p.fillColor !== undefined) {
          if (p.fillColor === null) {
            copy.fillColor = undefined;
          } else if (typeof p.fillColor === "string") {
            const trimmedFill = p.fillColor.trim().toLowerCase();
            if (!trimmedFill || trimmedFill === "none" || trimmedFill === "transparent") {
              copy.fillColor = undefined;
            } else {
              const hex = normalizeHexColor(p.fillColor);
              if (hex) copy.fillColor = hex;
            }
          }
        }
        if (typeof p.opacity === "number" && Number.isFinite(p.opacity)) copy.opacity = Math.max(0, Math.min(1, p.opacity));
        if (typeof p.fillOpacity === "number" && Number.isFinite(p.fillOpacity)) copy.fillOpacity = Math.max(0, Math.min(1, p.fillOpacity));
        if (typeof p.lineWidth === "number" && Number.isFinite(p.lineWidth)) copy.lineWidth = Math.max(0, Math.min(72, p.lineWidth));
        if (typeof p.lineStyle === "string") copy.lineStyle = p.lineStyle as LineStyle;
        if (typeof p.fontSize === "number" && Number.isFinite(p.fontSize)) copy.fontSize = Math.max(4, Math.min(144, p.fontSize));
        if (typeof p.bold === "boolean") copy.bold = p.bold;
        if (typeof p.italic === "boolean") copy.italic = p.italic;
        if (typeof p.textAlign === "string") copy.textAlign = p.textAlign as Markup["textAlign"];
        const tc = normalizeHexColor(p.textColor);
        if (tc) copy.textColor = tc;
        if (typeof p.calloutBoxed === "boolean") copy.calloutBoxed = p.calloutBoxed;
        if (typeof p.boxShape === "string") copy.boxShape = p.boxShape as Markup["boxShape"];
        if (typeof p.arrowStart === "boolean") copy.arrowStart = p.arrowStart;
        if (typeof p.arrowEnd === "boolean") copy.arrowEnd = p.arrowEnd;
        if (typeof p.lineStart === "string") copy.lineStart = p.lineStart as LineEnding;
        if (typeof p.lineEnd === "string") copy.lineEnd = p.lineEnd as LineEnding;
        if (typeof p.rotation === "number" && Number.isFinite(p.rotation)) copy.rotation = p.rotation;
        if (typeof p.depth === "number" && Number.isFinite(p.depth) && p.depth >= 0) copy.depth = p.depth;
        if (typeof p.locked === "boolean") copy.locked = p.locked;
        if (p.custom !== undefined) {
          copy.custom = { ...copy.custom };
          mergeCustomFields(copy.custom, p.custom);
        }

        const pts = parseOptPoints(p.points, "points");
        const boxRect = parseOptRectNamed(p.box ?? p.calloutBox, "box");
        const targetPt = parseOptPoint(p.target ?? p.tip, "target");
        const kneePt = parseOptPoint(p.knee, "knee");
        const cloudRect = parseOptRectNamed(p.cloud, "cloud");
        const rectVal = parseOptRectNamed(p.rect, "rect");

        if (pts !== undefined) {
          if (pts.length === 0) throw new Error("invalid 'points': array cannot be empty");
          copy.points = pts;
        } else if (copy.type === "callout" && (boxRect || targetPt || kneePt)) {
          const tip = targetPt ?? copy.points[0] ?? { x: 0, y: 0 };
          const curBoxTl = copy.points[copy.points.length - 1] ?? { x: tip.x + 56, y: tip.y };
          const bx = boxRect ?? {
            x: curBoxTl.x,
            y: curBoxTl.y,
            w: copy.width ?? 140,
            h: copy.height ?? 40,
          };
          const knee = kneePt ?? (copy.points.length >= 3 ? copy.points[1] : undefined);
          copy.points = knee ? [tip, knee, { x: bx.x, y: bx.y }] : [tip, { x: bx.x, y: bx.y }];
          copy.width = Math.max(40, bx.w);
          copy.height = Math.max(20, bx.h);
        } else if (copy.type === "cloudplus" && (boxRect || cloudRect || rectVal)) {
          const cr = cloudRect ?? rectVal;
          if (cr) {
            copy.points = [
              { x: cr.x, y: cr.y },
              { x: cr.x + cr.w, y: cr.y },
              { x: cr.x + cr.w, y: cr.y + cr.h },
              { x: cr.x, y: cr.y + cr.h },
            ];
          }
          if (boxRect) {
            copy.calloutBox = {
              x: boxRect.x,
              y: boxRect.y,
              w: Math.max(40, boxRect.w),
              h: Math.max(20, boxRect.h),
            };
          }
        } else if (rectVal || targetPt || boxRect || cloudRect) {
          try {
            const rebuilt = normalizeMarkupSpec(
              { ...p, type: copy.type, page: copy.page, text: copy.text },
              doc,
              copy.author,
              copy.layer,
            );
            copy.points = rebuilt.points;
            if (rebuilt.width !== undefined) copy.width = rebuilt.width;
            if (rebuilt.height !== undefined) copy.height = rebuilt.height;
            if (rebuilt.calloutBox !== undefined) copy.calloutBox = rebuilt.calloutBox;
          } catch {
            // keep existing geometry if shorthand failed
          }
        }
        if (typeof p.width === "number" && Number.isFinite(p.width) && p.width > 0) {
          copy.width = Math.max(24, p.width);
        }
        if (typeof p.height === "number" && Number.isFinite(p.height) && p.height > 0) {
          copy.height = Math.max(16, p.height);
        }
        next[idx] = copy;
        updatedById.set(copy.id, copy);
      }

      const updated = [...updatedById.values()];
      if (updated.length > 0) {
        useDocStore.getState().updateDoc(docId, { markups: next, dirty: true });
      }
      const chips: AgentMarkupChip[] = updated.map((m) => ({
        id: m.id,
        page: m.page,
        type: m.type,
        label: (m.text || m.subject || m.type).slice(0, 46),
        action: "updated",
      }));
      return {
        payload: { updatedCount: updated.length, updated: updated.map(summarizeMarkup), notFound },
        summary: `Updated ${updated.length} markup${updated.length === 1 ? "" : "s"}`,
        chips,
        mutated: updated.length > 0,
      };
    }

    case "delete_markups": {
      const doc = getDoc();
      if (!Array.isArray(args.ids)) {
        throw new Error("delete_markups requires an 'ids' array");
      }
      const ids = [...new Set(args.ids.map(String))];
      const force = Boolean(args.force);
      const idSet = new Set(ids);
      const deleted: Markup[] = [];
      const skippedLocked: string[] = [];
      const notFound: string[] = [];
      for (const id of ids) {
        const m = doc.markups.find((x) => x.id === id);
        if (!m) notFound.push(id);
        else if (m.locked && !force) skippedLocked.push(id);
      }
      const deletedIds = new Set<string>();
      const remaining = doc.markups.filter((m) => {
        if (!idSet.has(m.id)) return true;
        if (m.locked && !force) return true;
        deleted.push(m);
        deletedIds.add(m.id);
        return false;
      });
      if (deleted.length > 0) {
        useDocStore.getState().updateDoc(docId, { markups: remaining, dirty: true });
      }
      const chips: AgentMarkupChip[] = deleted.map((m) => ({
        id: m.id,
        page: m.page,
        type: m.type,
        label: (m.text || m.subject || m.type).slice(0, 46),
        action: "deleted",
      }));
      return {
        payload: { deletedCount: deleted.length, deleted: [...deletedIds], skippedLocked, notFound },
        summary: `Deleted ${deleted.length} markup${deleted.length === 1 ? "" : "s"}`,
        chips,
        mutated: deleted.length > 0,
      };
    }

    case "reply_to_markup": {
      const doc = getDoc();
      const markupId = String(args.markupId ?? "").trim();
      const text = String(args.text ?? "").trim();
      if (!markupId || !text) throw new Error("reply_to_markup requires 'markupId' and 'text'");
      const author = typeof args.author === "string" && args.author.trim() ? args.author.trim() : defaultAuthor;
      const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : undefined;
      const target = doc.markups.find((m) => m.id === markupId);
      if (!target) throw new Error(`markup '${markupId}' not found`);
      const reply = { id: uid(), author, text, createdAt: Date.now(), status };
      let updatedMarkup = target;
      const next = doc.markups.map((m) => {
        if (m.id !== markupId) return m;
        updatedMarkup = {
          ...m,
          replies: [...(m.replies ?? []), reply],
          status: status ?? m.status,
          modifiedAt: Date.now(),
        };
        return updatedMarkup;
      });
      useDocStore.getState().updateDoc(docId, { markups: next, dirty: true });
      return {
        payload: { reply, markup: summarizeMarkup(updatedMarkup) },
        summary: `Replied to markup on p.${updatedMarkup.page + 1}`,
        chips: [
          {
            id: updatedMarkup.id,
            page: updatedMarkup.page,
            type: updatedMarkup.type,
            label: `Reply: ${text.slice(0, 38)}`,
            action: "replied",
          },
        ],
        mutated: true,
      };
    }

    default:
      throw new Error(`unknown tool '${name}'`);
  }
}

function buildSystemPrompt(doc: OpenDoc, guide: string, allowEdits: boolean, author: string, defaultLayer: string): string {
  const modeNote = allowEdits
    ? `Markup editing is ENABLED. Default author: "${author}", default layer: "${defaultLayer}". When asked to mark up, highlight, cloud, or annotate, use add_markups / update_markups / reply_to_markup directly.`
    : "Markup editing is DISABLED (read-only mode). Inspect the PDF and answer the user's question without calling add/update/delete/reply tools.";

  return [
    `You are the embedded AI Agent inside foenixPDF helping the user inspect and mark up the open PDF "${doc.name}" (${doc.numPages} page${doc.numPages === 1 ? "" : "s"}, currently viewing Page ${doc.currentPage + 1} [0-based index ${doc.currentPage}], ${doc.markups.length} existing markup(s)).`,
    modeNote,
    "Omit the `path` argument on tool calls — tools operate directly on the open document in memory.",
    "Note: in live sidebar mode, `render_page` shows the underlying PDF drawing without foenixPDF's live SVG markup overlay; use `list_markups` to see or verify all live markups (never re-add markups just because they don't appear in `render_page`).",
    "Always inspect existing markups (`list_markups`) and text/rendered coordinates before placing markups so every callout, cloud, or highlight lands accurately in view-space PDF points.",
    "",
    guide,
  ].join("\n");
}

/**
 * Sync markups written to disk by an external CLI/MCP agent into an open tab,
 * deduplicating adopted external ISO 32000 annotations, merging new layers,
 * and committing a single Ctrl+Z undo step.
 */
export async function syncMarkupsFromDisk(
  docId: string,
): Promise<{ count: number; docName: string; changed: boolean } | null> {
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc?.path || !isTauri) return null;
  if (doc.bytesDiverged) {
    throw new Error("Save page changes first before syncing markups from disk");
  }

  const fx = await extractFoenixData({ path: doc.path });
  const existingIds = new Set<string>();
  for (const m of fx?.markups ?? []) {
    existingIds.add(m.id);
    if (m.externalNm) existingIds.add(m.externalNm);
  }
  for (const nm of fx?.importedAnnotNms ?? []) existingIds.add(nm);

  const ext = await importExternalAnnots({ path: doc.path }, [...existingIds]);

  const merged: Markup[] = [];
  const seen = new Set<string>();
  for (const m of fx?.markups ?? []) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      merged.push(m);
    }
  }
  for (const m of ext?.markups ?? []) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      merged.push(m);
    }
  }

  // Re-check that the document tab is still open after async disk I/O
  const curDoc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!curDoc) return null;
  if (curDoc.bytesDiverged) {
    throw new Error("Save page changes first before syncing markups from disk");
  }
  const validMerged = merged.filter((m) => m.page >= 0 && m.page < curDoc.numPages);

  const nextImportedNms = Array.from(
    new Set([
      ...(curDoc.importedAnnotNms ?? []),
      ...(fx?.importedAnnotNms ?? []),
      ...(ext?.importedNms ?? []),
    ]),
  );

  const nextLayers: MarkupLayer[] = [...curDoc.layers];
  const hasLayer = (name: string) => nextLayers.some((x) => x.name.toLowerCase() === name.toLowerCase());
  if (Array.isArray(fx?.layers)) {
    for (const l of fx.layers as { name?: string; visible?: boolean; locked?: boolean }[]) {
      const name = l?.name?.trim();
      if (name && !hasLayer(name)) {
        nextLayers.push({ name, visible: l.visible !== false, locked: Boolean(l.locked) });
      }
    }
  }
  for (const m of validMerged) {
    const name = m.layer?.trim();
    if (name && !hasLayer(name)) {
      nextLayers.push({ name, visible: true, locked: false });
    }
  }

  const layersChanged = nextLayers.length !== curDoc.layers.length;
  const nmsChanged = nextImportedNms.length !== (curDoc.importedAnnotNms ?? []).length;
  const markupsChanged = JSON.stringify(curDoc.markups) !== JSON.stringify(validMerged);

  if (layersChanged || nmsChanged) {
    useDocStore.getState().updateDoc(docId, {
      ...(layersChanged ? { layers: nextLayers } : {}),
      ...(nmsChanged ? { importedAnnotNms: nextImportedNms } : {}),
    });
  }
  if (markupsChanged) {
    useDocStore.getState().commit(docId, validMerged);
  }
  return { count: validMerged.length, docName: curDoc.name, changed: markupsChanged || layersChanged || nmsChanged };
}

/** Navigate viewport to a markup created or modified by the agent. */
export function jumpToAgentMarkup(docId: string, page: number, markupId?: string): void {
  const ds = useDocStore.getState();
  const doc = ds.docs.find((d) => d.id === docId);
  if (!doc) return;
  if (ds.activeId !== docId) ds.setActive(docId);
  navigate(page);
  if (markupId && doc.markups.some((m) => m.id === markupId)) {
    ds.setSelection([markupId]);
  }
}

/** Stop any active API tool loop or local subscription CLI process. */
export async function stopAgentRun(): Promise<void> {
  const st = useAgentStore.getState();
  st.requestAbort();
  if (st.activeRunId && isTauri) {
    try {
      await agentCancelCli(st.activeRunId);
    } catch {
      // ignore
    }
  }
}

/** Main entry point invoked when the user submits a prompt in the Agent sidebar. */
export async function sendAgentPrompt(docId: string, promptText: string): Promise<void> {
  const trimmed = promptText.trim();
  if (!trimmed) return;
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc) return;

  const store = useAgentStore.getState();
  if (store.runningDocId) return;

  const runId = uid();
  store.appendMessage(docId, {
    id: uid(),
    role: "user",
    text: trimmed,
    timestamp: Date.now(),
  });
  store.setRunning(docId, runId, "Starting…");

  try {
    if (store.mode === "cli") {
      await runCliMode(docId, runId, trimmed);
    } else {
      await runApiMode(docId, trimmed);
    }
  } catch (err) {
    useAgentStore.getState().appendMessage(docId, {
      id: uid(),
      role: "error",
      text: String(err instanceof Error ? err.message : err),
      timestamp: Date.now(),
    });
  } finally {
    useAgentStore.getState().setRunning(null, null, "");
  }
}

async function runApiMode(docId: string, promptText: string): Promise<void> {
  const st = useAgentStore.getState();
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc) throw new Error("Document not found");

  const meta = API_PROVIDERS.find((p) => p.id === st.provider);
  const model = (st.models[st.provider] || meta?.defaultModel || "").trim();
  const apiKey = (st.apiKeys[st.provider] || "").trim();
  const baseUrl = (st.baseUrls[st.provider] || "").trim() || undefined;
  if (meta?.keyRequired && !apiKey) {
    throw new Error(`Please enter your ${meta.label} API key in Connect / Settings first.`);
  }
  if (!model) {
    throw new Error("Please specify a model name in Connect / Settings.");
  }

  let guideInfo = st.guideInfo;
  if (!guideInfo && isTauri) {
    guideInfo = await agentGetGuideInfo();
    useAgentStore.setState({ guideInfo });
  }
  const allTools = guideInfo?.tools ?? [];
  const tools = st.allowEdits ? allTools : allTools.filter((t) => !EDIT_TOOL_NAMES.has(t.name));
  const systemPrompt = buildSystemPrompt(
    doc,
    guideInfo?.guide ?? "",
    st.allowEdits,
    st.author || "AI Agent",
    st.defaultLayer,
  );

  // Build recent conversation history for context (last 10 text turns).
  // Anthropic and Google Gemini require multi-turn histories to start with a
  // "user" message, so trim any leading "assistant" messages after slicing.
  const prior = (st.threads[docId] ?? []).slice(0, -1).slice(-10);
  const messages: AgentTurnMessage[] = [];
  for (const m of prior) {
    if ((m.role === "user" || m.role === "assistant") && m.text.trim()) {
      messages.push({ role: m.role, text: m.text });
    }
  }
  while (messages.length > 0 && messages[0].role !== "user") {
    messages.shift();
  }

  // Optionally attach current page coordinate-grid render so the agent sees what the user sees immediately
  const initialImages: AgentImagePart[] = [];
  const toolEvents: AgentToolEvent[] = [];
  const touchedMarkups: AgentMarkupChip[] = [];

  if (st.includePageImage && isTauri) {
    useAgentStore.getState().setLiveStatus(`Rendering Page ${doc.currentPage + 1} with coordinate grid…`);
    try {
      const r = await agentRenderOpenPage({
        renderKey: doc.id,
        page: doc.currentPage,
        maxDim: 1100,
        grid: true,
        format: "png",
      });
      initialImages.push({ mimeType: r.mimeType, dataBase64: r.imageBase64 });
      toolEvents.push({
        name: "context_page",
        summary: `Attached Page ${doc.currentPage + 1} (${Math.round(r.pageSizePt.w)}×${Math.round(r.pageSizePt.h)}pt + grid)`,
        ok: true,
      });
    } catch {
      // Non-fatal: agent can still use text/markup tools or call render_page explicitly
    }
  }

  messages.push({
    role: "user",
    text: `[Active view: Page ${doc.currentPage + 1} (index ${doc.currentPage}) of "${doc.name}"]\n${promptText}`,
    images: initialImages.length ? initialImages : undefined,
  });

  // Capture pre-turn markup snapshot for a single clean Undo step if the agent mutates markups
  const beforeMarkups = doc.markups;
  let mutatedAny = false;
  let finalText = "";

  let undoDepth: number | undefined;
  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (useAgentStore.getState().abortRequested) {
        finalText = finalText || "Stopped by user.";
        break;
      }
      if (!useDocStore.getState().docs.some((d) => d.id === docId)) {
        finalText = finalText || "Stopped because the document tab was closed.";
        break;
      }

      useAgentStore
        .getState()
        .setLiveStatus(round === 0 ? `Asking ${meta?.shortLabel ?? st.provider} (${model})…` : `Thinking (step ${round + 1})…`);

      const resp = await agentLlmTurn({
        config: { provider: st.provider, apiKey, baseUrl, model },
        systemPrompt,
        messages,
        tools: tools as unknown as Record<string, unknown>[],
      });

      if (useAgentStore.getState().abortRequested) {
        finalText = resp.text || "Stopped by user.";
        break;
      }
      if (!useDocStore.getState().docs.some((d) => d.id === docId)) {
        finalText = resp.text || "Stopped because the document tab was closed.";
        break;
      }

      if (!resp.toolCalls || resp.toolCalls.length === 0) {
        finalText = resp.text || "(No response text returned)";
        break;
      }

      messages.push({
        role: "assistant",
        text: resp.text || "",
        toolCalls: resp.toolCalls,
      });

      let tabClosed = false;
      for (const tc of resp.toolCalls) {
        if (useAgentStore.getState().abortRequested) break;
        if (!useDocStore.getState().docs.some((d) => d.id === docId)) {
          tabClosed = true;
          break;
        }
        useAgentStore.getState().setLiveStatus(`Running ${tc.name}…`);
        try {
          const res = await executeInAppTool(
            docId,
            tc.name,
            (tc.arguments ?? {}) as Record<string, unknown>,
            st.allowEdits,
            st.author || "AI Agent",
            st.defaultLayer,
          );
          toolEvents.push({ name: tc.name, summary: res.summary, ok: true });
          if (res.chips?.length) touchedMarkups.push(...res.chips);
          if (res.mutated) mutatedAny = true;
          messages.push({
            role: "tool",
            toolCallId: tc.id,
            toolName: tc.name,
            text: JSON.stringify(res.payload),
            images: res.images,
          });
        } catch (toolErr) {
          const msg = String(toolErr instanceof Error ? toolErr.message : toolErr);
          toolEvents.push({ name: tc.name, summary: `Error: ${msg}`, ok: false });
          messages.push({
            role: "tool",
            toolCallId: tc.id,
            toolName: tc.name,
            text: JSON.stringify({ error: msg }),
          });
        }
      }

      if (tabClosed) {
        finalText = finalText || "Stopped because the document tab was closed.";
        break;
      }

      if (round === MAX_TOOL_ROUNDS - 1 && !finalText) {
        finalText =
          resp.text ||
          (mutatedAny
            ? `Completed ${touchedMarkups.length} markup change(s) (reached max tool steps).`
            : "Completed maximum tool iterations.");
      }
    }
  } finally {
    // Always record a single Undo step if any tool mutated markups, even if a
    // subsequent LLM round threw a network/rate-limit error (skipping if the tab closed).
    if (mutatedAny && useDocStore.getState().docs.some((d) => d.id === docId)) {
      useDocStore.getState().commitGesture(docId, beforeMarkups);
      undoDepth = useDocStore.getState().histories[docId]?.past.length;
      useAppStore
        .getState()
        .setStatus(`AI Agent updated ${touchedMarkups.length} markup${touchedMarkups.length === 1 ? "" : "s"} — Ctrl+Z undoes`);
    }
  }

  useAgentStore.getState().appendMessage(docId, {
    id: uid(),
    role: "assistant",
    text: finalText,
    timestamp: Date.now(),
    providerLabel: st.activeConnectionLabel(),
    toolEvents: toolEvents.length ? toolEvents : undefined,
    touchedMarkups: touchedMarkups.length ? touchedMarkups : undefined,
    canUndo: mutatedAny && undoDepth !== undefined,
    undoDepth,
  });
}

async function runCliMode(docId: string, runId: string, promptText: string): Promise<void> {
  if (!isTauri) throw new Error("Local subscription CLI agents require the desktop foenixPDF app.");
  const st = useAgentStore.getState();
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc) throw new Error("Document not found");

  useAgentStore.getState().setLiveStatus(`Staging PDF & launching ${st.cliKind}…`);

  // Subscribe to live stdout/stderr progress lines from Rust
  let unlisten: UnlistenFn | null = null;
  const toolEvents: AgentToolEvent[] = [];
  try {
    unlisten = await listen<{ runId: string; stream: string; line: string }>("agent-cli-progress", (ev) => {
      if (ev.payload?.runId !== runId) return;
      const line = (ev.payload.line ?? "").trim();
      if (line) {
        useAgentStore.getState().setLiveStatus(line.length > 72 ? `${line.slice(0, 72)}…` : line);
      }
    });

    // Include compact recent thread context so follow-up prompts in CLI mode
    // (e.g. "Now cloud issue #1 in red") have prior conversation context.
    const priorCli = (st.threads[docId] ?? [])
      .slice(0, -1)
      .filter((m) => (m.role === "user" || m.role === "assistant") && m.text.trim())
      .slice(-6);
    const cliPrompt = priorCli.length
      ? [
          "Prior conversation in this sidebar thread:",
          ...priorCli.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text.slice(0, 1200)}`),
          "",
          "Current user request:",
          promptText,
        ].join("\n")
      : promptText;

    const payload = buildSavePayload(doc);
    const resp = await agentRunCli({
      runId,
      cliKind: st.cliKind,
      binaryPath: st.cliBinaryPath.trim() || undefined,
      model: st.cliModel.trim() || undefined,
      extraArgs: st.cliExtraArgs.trim() || undefined,
      prompt: cliPrompt,
      docName: doc.name,
      currentPage: doc.currentPage,
      allowEdits: st.allowEdits,
      author: st.author || "AI Agent",
      defaultLayer: st.defaultLayer,
      renderKey: doc.id,
      docPath: doc.path,
      payload,
    });

    const aborted = useAgentStore.getState().abortRequested;
    if (aborted) {
      useAgentStore.getState().appendMessage(docId, {
        id: uid(),
        role: "assistant",
        text: resp.text ? `${resp.text}\n\n(Stopped by user.)` : "Stopped by user.",
        timestamp: Date.now(),
        providerLabel: st.activeConnectionLabel(),
      });
      return;
    }

    if (resp.exitCode !== 0 && !resp.text) {
      throw new Error(resp.stderr || `${st.cliKind} exited with code ${resp.exitCode}`);
    }

    const touchedMarkups: AgentMarkupChip[] = [];
    let mutated = false;
    let undoDepth: number | undefined;

    if (resp.exitCode === 0 && resp.markupsChanged && st.allowEdits) {
      const latestDoc = useDocStore.getState().docs.find((d) => d.id === docId);
      if (latestDoc) {
        const beforeById = new Map(latestDoc.markups.map((m) => [m.id, m]));
        const afterById = new Map(resp.markups.map((m) => [m.id, m]));

        for (const m of resp.markups) {
          const prev = beforeById.get(m.id);
          if (!prev) {
            touchedMarkups.push({
              id: m.id,
              page: m.page,
              type: m.type,
              label: (m.text || m.subject || m.type).slice(0, 46),
              action: "added",
            });
          } else if (JSON.stringify(prev) !== JSON.stringify(m)) {
            const replied = (m.replies?.length ?? 0) > (prev.replies?.length ?? 0);
            touchedMarkups.push({
              id: m.id,
              page: m.page,
              type: m.type,
              label: (m.text || m.subject || m.type).slice(0, 46),
              action: replied ? "replied" : "updated",
            });
          }
        }
        for (const m of latestDoc.markups) {
          if (!afterById.has(m.id)) {
            touchedMarkups.push({
              id: m.id,
              page: m.page,
              type: m.type,
              label: (m.text || m.subject || m.type).slice(0, 46),
              action: "deleted",
            });
          }
        }

        // Merge any new layers added by the CLI agent (explicit layer list + implicit markup layers)
        if (Array.isArray(resp.layers)) {
          for (const l of resp.layers as { name?: string }[]) {
            if (l?.name) ensureLayer(docId, l.name);
          }
        }
        for (const m of resp.markups) {
          if (m.layer) ensureLayer(docId, m.layer);
        }

        useDocStore.getState().commit(docId, resp.markups);
        undoDepth = useDocStore.getState().histories[docId]?.past.length;
        mutated = true;
        toolEvents.push({
          name: "cli_sync",
          summary: `Synced ${touchedMarkups.length} markup change(s) from ${st.cliKind}`,
          ok: true,
        });
        useAppStore
          .getState()
          .setStatus(`${st.cliKind} updated ${touchedMarkups.length} markup${touchedMarkups.length === 1 ? "" : "s"} — Ctrl+Z undoes`);
      }
    }

    const body =
      resp.text ||
      (mutated
        ? `Done — applied ${touchedMarkups.length} markup change(s) to ${doc.name}.`
        : `${st.cliKind} finished (exit ${resp.exitCode}).`);

    useAgentStore.getState().appendMessage(docId, {
      id: uid(),
      role: "assistant",
      text: resp.exitCode !== 0 && resp.stderr ? `${body}\n\n[stderr]\n${resp.stderr}` : body,
      timestamp: Date.now(),
      providerLabel: st.activeConnectionLabel(),
      toolEvents: toolEvents.length ? toolEvents : undefined,
      touchedMarkups: touchedMarkups.length ? touchedMarkups : undefined,
      canUndo: mutated && undoDepth !== undefined,
      undoDepth,
    });
  } finally {
    if (unlisten) unlisten();
  }
}
