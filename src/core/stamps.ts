/**
 * Bluebeam Revu–style Stamps Engine:
 *
 * - Supports Text, Dynamic, Image, Vector PDF, and Composed (visually edited
 *   with foenixPDF's Stamp Editor tab!) stamps persisted in settings.
 * - Full Bluebeam dynamic token library (`&[User]`, `&[File]`,
 *   `&[File without extension]`, `&[Path]`, `&[Page]`, `&[Pages]`, `&[Date]`,
 *   `&[Time]`, `&[Day]`, `&[Month (2 digit)]`, `&[Month (3 letter)]`,
 *   `&[Month (full)]`, `&[Year (2 digit)]`, `&[Year (4 digit)]`, `&[Hour]`,
 *   `&[Minute]`, `&[Second]`, plus interactive `&[Prompt:Label]`).
 * - Compiles visually designed stamps (borders, text boxes, dynamic fields,
 *   logos, imported PDF backgrounds) into crisp 1-page vector PDFs on save and
 *   at placement time using Rust `createPdf` + `flattenSelection`.
 * - Imports single or multiple `.pdf` / `.png` / `.jpg` / `.webp` stamp files
 *   and exports any stamp as a standard standalone `.pdf` stamp file.
 */
import type { Markup, Preferences, SavePayload } from "../types";
import { askText } from "./ask";
import { createPdf, flattenSelection, isTauri, pdfProbePageSize, writeFileBytes } from "./commands";
import { uid } from "./id";
import { closingPdf, loadPdf } from "./pdfjs";
import { withLayout } from "./textLayout";
import { save as dialogSave } from "@tauri-apps/plugin-dialog";

export type StampBlendMode = "normal" | "multiply" | "darken";
export type StampStarterTemplate = "blank" | "text" | "text-border" | "text-date-border" | "submittal";

export interface StampTemplate {
  id: string;
  /** Displayed in Tools → Stamp and written as the placed markup's Subject. */
  name: string;
  /** Optional stamp author (defaults to Preferences author). */
  author?: string;
  kind: "text" | "dynamic" | "image" | "pdf" | "composed";
  /** Text template (supports all Bluebeam `&[...]` dynamic tokens and `&[Prompt:Label]`). */
  text?: string;
  /**
   * Data URL for PNG/JPEG/WebP image stamps, single-page `.pdf` stamps
   * (`data:application/pdf;base64,...`), or the optional background PDF of a
   * `"composed"` stamp.
   */
  imageData?: string;
  /**
   * Editable vector markups designed in the Stamp Editor (text boxes with
   * `&[Date]`/`&[User]`/`&[Prompt:...]` tokens, borders, lines, shapes, logos).
   */
  markups?: Markup[];
  /**
   * Cached vector PDF preview (`data:application/pdf;base64,...`) compiled from
   * `markups` (+ optional `imageData` PDF background) with sample token values,
   * used in Stamp Manager, Stamp Palette, and live placement hover ghost.
   */
  previewPdf?: string;
  color: string;
  fillColor?: string;
  /** 0.05..1 (default 1). */
  opacity?: number;
  blendMode?: StampBlendMode;
  /** Width in PDF points (default 180 = 2.5 in for composed/dynamic, auto for plain text). */
  width?: number;
  /** Height in PDF points (default 72 = 1.0 in for composed/dynamic, 34 for plain text). */
  height?: number;
  /** True when this entry overrides a built-in stamp id (can be Reset). */
  modifiedBuiltin?: boolean;
}

export interface StampDynamicTokenDef {
  token: string;
  label: string;
  group: "File & User" | "Date & Time" | "Interactive";
  example: string;
}

export const STAMP_DYNAMIC_TOKENS: StampDynamicTokenDef[] = [
  { token: "&[User]", label: "User", group: "File & User", example: "Author name" },
  { token: "&[File]", label: "File Name", group: "File & User", example: "Sheet-A101.pdf" },
  { token: "&[File without extension]", label: "File (no extension)", group: "File & User", example: "Sheet-A101" },
  { token: "&[Path]", label: "Full File Path", group: "File & User", example: "/Projects/Sheet-A101.pdf" },
  { token: "&[Page]", label: "Current Page", group: "File & User", example: "1" },
  { token: "&[Pages]", label: "Total Pages", group: "File & User", example: "24" },

  { token: "&[Date]", label: "Date (YYYY-MM-DD)", group: "Date & Time", example: "2026-12-23" },
  { token: "&[Time]", label: "Time (12h)", group: "Date & Time", example: "9:30:15 PM" },
  { token: "&[Day]", label: "Day (2-digit)", group: "Date & Time", example: "23" },
  { token: "&[Month (2 digit)]", label: "Month (2-digit)", group: "Date & Time", example: "12" },
  { token: "&[Month (3 letter)]", label: "Month (3-letter)", group: "Date & Time", example: "Dec" },
  { token: "&[Month (full)]", label: "Month (full name)", group: "Date & Time", example: "December" },
  { token: "&[Year (2 digit)]", label: "Year (2-digit)", group: "Date & Time", example: "26" },
  { token: "&[Year (4 digit)]", label: "Year (4-digit)", group: "Date & Time", example: "2026" },
  { token: "&[Hour]", label: "Hour (24h)", group: "Date & Time", example: "21" },
  { token: "&[Minute]", label: "Minute", group: "Date & Time", example: "30" },
  { token: "&[Second]", label: "Second", group: "Date & Time", example: "15" },

  { token: "&[Prompt:Field Name]", label: "Prompt at Placement…", group: "Interactive", example: "Asks when placed" },
];

export const BUILTIN_STAMPS: StampTemplate[] = [
  { id: "st-approved", name: "APPROVED", kind: "text", text: "APPROVED", color: "#16a34a" },
  { id: "st-rejected", name: "REJECTED", kind: "text", text: "REJECTED", color: "#dc2626" },
  { id: "st-revised", name: "REVISED", kind: "text", text: "REVISED", color: "#2563eb" },
  { id: "st-reviewed", name: "REVIEWED", kind: "text", text: "REVIEWED", color: "#1d4ed8" },
  { id: "st-draft", name: "DRAFT", kind: "text", text: "DRAFT", color: "#64748b" },
  { id: "st-for-review", name: "FOR REVIEW", kind: "text", text: "FOR REVIEW", color: "#d97706" },
  { id: "st-for-construction", name: "FOR CONSTRUCTION", kind: "text", text: "FOR CONSTRUCTION", color: "#15803d" },
  { id: "st-not-for-construction", name: "NOT FOR CONSTRUCTION", kind: "text", text: "NOT FOR CONSTRUCTION", color: "#b91c1c" },
  { id: "st-as-built", name: "AS-BUILT", kind: "text", text: "AS-BUILT", color: "#0369a1" },
  { id: "st-preliminary", name: "PRELIMINARY", kind: "text", text: "PRELIMINARY", color: "#b45309" },
  { id: "st-confidential", name: "CONFIDENTIAL", kind: "text", text: "CONFIDENTIAL", color: "#b91c1c" },
  { id: "st-superseded", name: "SUPERSEDED", kind: "text", text: "SUPERSEDED", color: "#dc2626" },
  { id: "st-void", name: "VOID", kind: "text", text: "VOID", color: "#991b1b" },
  {
    id: "st-dyn-reviewed",
    name: "Reviewed (Date & User)",
    kind: "dynamic",
    text: "REVIEWED\nBy &[User] — &[Date] &[Time]",
    color: "#1d4ed8",
    width: 196,
    height: 54,
  },
  {
    id: "st-dyn-approved",
    name: "Approved (Interactive)",
    kind: "dynamic",
    text: "APPROVED\nBy &[Prompt:Reviewer Name] — &[Date]\nPage &[Page] of &[Pages]",
    color: "#15803d",
    width: 210,
    height: 68,
  },
  {
    id: "st-dyn-received",
    name: "Received (File & Date)",
    kind: "dynamic",
    text: "RECEIVED &[Date] &[Time]\n&[File without extension]",
    color: "#7c3aed",
    width: 210,
    height: 54,
  },
];

const BUILTIN_IDS = new Set(BUILTIN_STAMPS.map((t) => t.id));

export function isBuiltinStampId(id: string): boolean {
  return BUILTIN_IDS.has(id);
}

/**
 * Full stamp catalog merging built-in stamps with user custom stamps.
 * A custom stamp sharing a built-in id overrides that built-in in-place
 * (just like editing a built-in stamp in Bluebeam Revu).
 */
export function allStampTemplates(customStamps: StampTemplate[]): StampTemplate[] {
  const overrideById = new Map<string, StampTemplate>();
  const extras: StampTemplate[] = [];
  for (const c of customStamps) {
    if (BUILTIN_IDS.has(c.id)) overrideById.set(c.id, c);
    else extras.push(c);
  }
  const base = BUILTIN_STAMPS.map((b) => overrideById.get(b.id) ?? b);
  return [...extras, ...base];
}

/** Resolve which stamp template hotkey `S` (Last Stamp Used) should arm. */
export function resolveLastStamp(
  customStamps: StampTemplate[],
  lastStampId: string | null,
  pendingStampTemplate: StampTemplate | null,
  pendingStamp: string,
): StampTemplate {
  const all = allStampTemplates(customStamps);
  if (lastStampId) {
    const found = all.find((t) => t.id === lastStampId);
    if (found) return found;
  }
  if (pendingStampTemplate) {
    const fresh = all.find((t) => t.id === pendingStampTemplate.id);
    return fresh ?? pendingStampTemplate;
  }
  const byText = all.find((t) => t.name === pendingStamp || t.text === pendingStamp);
  if (byText) return byText;
  return all[0] ?? BUILTIN_STAMPS[0];
}

export interface StampContext {
  user: string;
  fileName: string;
  filePath?: string;
  page: number; // 1-based
  totalPages: number;
  now?: Date;
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_FULL = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** Pure synchronous Bluebeam-compatible token expansion (without prompts). */
export function expandStampTokens(template: string, ctx: StampContext, promptValues?: Record<string, string>): string {
  const d = ctx.now ?? new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const yr4 = String(d.getFullYear());
  const yr2 = yr4.slice(-2);
  const mon = d.getMonth(); // 0..11
  const day = pad(d.getDate());
  const hr24 = d.getHours();
  const hr12 = hr24 % 12 || 12;
  const ampm = hr24 >= 12 ? "PM" : "AM";
  const min = pad(d.getMinutes());
  const sec = pad(d.getSeconds());
  const dateStr = `${yr4}-${pad(mon + 1)}-${day}`;
  const timeStr = `${hr12}:${min}:${sec} ${ampm}`;
  const file = ctx.fileName || "Document.pdf";
  const fileNoExt = file.replace(/\.[^.]+$/, "");
  const fullPath = ctx.filePath || file;

  let out = template
    .replace(/&\[Date\]/gi, dateStr)
    .replace(/&\[Time\]/gi, timeStr)
    .replace(/&\[Day\]/gi, day)
    .replace(/&\[Month\s*\(\s*2\s*digit\s*\)\]/gi, pad(mon + 1))
    .replace(/&\[Month\s*\(\s*3\s*letter(?:\s+abbreviation)?\s*\)\]/gi, MONTHS_SHORT[mon])
    .replace(/&\[Month\s*\(\s*full(?:\s+name)?\s*\)\]/gi, MONTHS_FULL[mon])
    .replace(/&\[Month\]/gi, pad(mon + 1))
    .replace(/&\[Year\s*\(\s*2\s*digit\s*\)\]/gi, yr2)
    .replace(/&\[Year\s*\(\s*4\s*digit\s*\)\]/gi, yr4)
    .replace(/&\[Year\]/gi, yr4)
    .replace(/&\[Hour\]/gi, pad(hr24))
    .replace(/&\[Minute\]/gi, min)
    .replace(/&\[Second\]/gi, sec)
    .replace(/&\[User\]/gi, ctx.user || "User")
    .replace(/&\[File\s+without\s+extension\]/gi, fileNoExt)
    .replace(/&\[File\]/gi, file)
    .replace(/&\[Path\]/gi, fullPath)
    .replace(/&\[Pages\]/gi, String(ctx.totalPages))
    .replace(/&\[Page\]/gi, String(ctx.page));

  if (promptValues) {
    out = out.replace(/&\[Prompt:([^\]]+)\]/gi, (_, label: string) => promptValues[label.trim()] ?? "");
  }
  return out;
}

/** Extract all unique `&[Prompt:...]` field names from one or more text templates. */
export function extractStampPrompts(template: string): string[] {
  const out: string[] = [];
  const re = /&\[Prompt:([^\]]+)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(template)) !== null) {
    const k = m[1].trim();
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

/** Prompt the user for each unique `&[Prompt:...]` field across a list of templates. */
export async function promptStampFields(templates: string[], user: string): Promise<Record<string, string> | null> {
  const prompts: string[] = [];
  for (const t of templates) {
    for (const p of extractStampPrompts(t)) {
      if (!prompts.includes(p)) prompts.push(p);
    }
  }
  const values: Record<string, string> = {};
  for (const label of prompts) {
    const ans = await askText({
      title: "Dynamic Stamp",
      message: `Enter value for "${label}":`,
      initial: label.toLowerCase().includes("name") || label.toLowerCase().includes("reviewer") ? user : "",
      confirmLabel: "Place Stamp",
    });
    if (ans === null) return null;
    values[label] = ans;
  }
  return values;
}

/** Resolve all dynamic tokens and interactively prompt for any `&[Prompt:...]` fields. */
export async function resolveDynamicStamp(template: string, ctx: StampContext): Promise<string | null> {
  const values = await promptStampFields([template], ctx.user);
  if (values === null) return null;
  return expandStampTokens(template, ctx, values);
}

/** Check whether a template contains any dynamic tokens (`&[...]`). */
export function stampHasDynamicTokens(tpl: StampTemplate): boolean {
  const re = /&\[[^\]]+\]/;
  if (tpl.text && re.test(tpl.text)) return true;
  if (tpl.markups?.some((m) => !!m.text && re.test(m.text))) return true;
  return false;
}

/** Natural dimensions `(width, height)` in PDF points for a stamp template. */
export function stampNaturalSize(tpl: StampTemplate): { w: number; h: number } {
  if (tpl.width && tpl.height) return { w: tpl.width, h: tpl.height };
  if (tpl.kind === "image" || tpl.kind === "pdf" || tpl.kind === "composed") {
    return { w: tpl.width ?? 180, h: tpl.height ?? 72 };
  }
  const lines = (tpl.text || tpl.name || "STAMP").split("\n");
  const maxLen = Math.max(...lines.map((l) => l.length), 6);
  const w = tpl.width ?? Math.max(100, Math.min(340, Math.round(maxLen * 8.4 + 28)));
  const h = tpl.height ?? Math.max(34, Math.round(lines.length * 18 + 16));
  return { w, h };
}

// ------------------------------------------------ starter templates & markups

function baseStampMarkup(partial: Partial<Markup> & Pick<Markup, "type" | "points">): Markup {
  const now = Date.now();
  return {
    id: uid(),
    page: 0,
    text: "",
    subject: "Stamp Element",
    author: "User",
    createdAt: now,
    modifiedAt: now,
    color: "#1d4ed8",
    fillColor: "",
    opacity: 1,
    fillOpacity: 1,
    lineWidth: 2,
    lineStyle: "solid",
    fontSize: 12,
    fontFamily: "Helvetica",
    bold: false,
    italic: false,
    align: "left",
    rotation: 0,
    layer: "Default",
    status: "",
    locked: false,
    label: "",
    custom: {},
    arrowStart: false,
    arrowEnd: false,
    ...partial,
  };
}

/** Build Bluebeam-style starter markups on a `w × h` stamp canvas. */
export function buildStarterStampMarkups(opts: {
  template: StampStarterTemplate;
  name: string;
  author: string;
  color: string;
  fillColor?: string;
  width: number;
  height: number;
}): Markup[] {
  const { template, name, author, color, fillColor = "", width: w, height: h } = opts;
  const title = (name.trim() || "STAMP").toUpperCase();
  if (template === "blank") return [];

  const titleFs = Math.max(10, Math.min(24, Math.round(h * 0.28)));
  const subFs = Math.max(8, Math.min(12, Math.round(h * 0.145)));

  if (template === "text") {
    return [
      baseStampMarkup({
        type: "textbox",
        author,
        points: [{ x: 4, y: Math.max(4, (h - titleFs * 1.5) / 2) }],
        width: Math.max(24, w - 8),
        height: Math.max(18, titleFs * 1.5),
        text: title,
        color,
        textColor: color,
        fillColor,
        calloutBoxed: false,
        textAlign: "center",
        fontSize: titleFs,
        bold: true,
        textMargin: 2,
      }),
    ];
  }

  const borderOuter = baseStampMarkup({
    type: "rectangle",
    author,
    points: [
      { x: 2, y: 2 },
      { x: Math.max(8, w - 2), y: Math.max(8, h - 2) },
    ],
    color,
    fillColor,
    fillOpacity: fillColor ? 0.14 : 1,
    lineWidth: 2.25,
  });

  const borderInner = baseStampMarkup({
    type: "rectangle",
    author,
    points: [
      { x: 5.5, y: 5.5 },
      { x: Math.max(10, w - 5.5), y: Math.max(10, h - 5.5) },
    ],
    color,
    fillColor: "",
    lineWidth: 0.75,
  });

  if (template === "text-border") {
    const textH = Math.max(18, titleFs * 1.45);
    return [
      borderOuter,
      borderInner,
      baseStampMarkup({
        type: "textbox",
        author,
        points: [{ x: 8, y: Math.max(7, (h - textH) / 2) }],
        width: Math.max(24, w - 16),
        height: textH,
        text: title,
        color,
        textColor: color,
        calloutBoxed: false,
        textAlign: "center",
        fontSize: titleFs,
        bold: true,
        textMargin: 2,
      }),
    ];
  }

  if (template === "submittal") {
    const headerH = Math.max(18, Math.round(h * 0.28));
    const bodyFs = Math.max(7.5, Math.min(11, Math.round(h * 0.115)));
    return [
      borderOuter,
      baseStampMarkup({
        type: "rectangle",
        author,
        points: [
          { x: 2, y: 2 },
          { x: Math.max(8, w - 2), y: 2 + headerH },
        ],
        color,
        fillColor: color,
        fillOpacity: 1,
        lineWidth: 1,
      }),
      baseStampMarkup({
        type: "textbox",
        author,
        points: [{ x: 6, y: 3 }],
        width: Math.max(20, w - 12),
        height: headerH - 2,
        text: title,
        color: "#ffffff",
        textColor: "#ffffff",
        calloutBoxed: false,
        textAlign: "center",
        fontSize: Math.max(9, Math.min(15, Math.round(headerH * 0.56))),
        bold: true,
        textMargin: 2,
      }),
      baseStampMarkup({
        type: "textbox",
        author,
        points: [{ x: 8, y: headerH + 6 }],
        width: Math.max(24, w - 16),
        height: Math.max(20, h - headerH - 12),
        text: `STATUS: &[Prompt:Submittal Status]\nBY: &[User]    DATE: &[Date]\nFILE: &[File without extension]`,
        color,
        textColor: color,
        calloutBoxed: false,
        textAlign: "left",
        fontSize: bodyFs,
        bold: false,
        textMargin: 3,
      }),
    ];
  }

  // Default: "text-date-border" (Bluebeam's signature dynamic template)
  const divY = Math.round(h * 0.56);
  const topBoxH = Math.max(16, divY - 10);
  const botBoxH = Math.max(14, h - divY - 8);
  return [
    borderOuter,
    borderInner,
    baseStampMarkup({
      type: "textbox",
      author,
      points: [{ x: 8, y: Math.max(7, (divY - topBoxH) / 2 + 1) }],
      width: Math.max(24, w - 16),
      height: topBoxH,
      text: title,
      color,
      textColor: color,
      calloutBoxed: false,
      textAlign: "center",
      fontSize: Math.max(10, Math.min(20, Math.round(topBoxH * 0.62))),
      bold: true,
      textMargin: 2,
    }),
    baseStampMarkup({
      type: "line",
      author,
      points: [
        { x: 10, y: divY },
        { x: Math.max(14, w - 10), y: divY },
      ],
      color,
      lineWidth: 0.85,
    }),
    baseStampMarkup({
      type: "textbox",
      author,
      points: [{ x: 8, y: divY + 3 }],
      width: Math.max(24, w - 16),
      height: botBoxH,
      text: "By &[User] at &[Time], &[Date]",
      color,
      textColor: color,
      calloutBoxed: false,
      textAlign: "center",
      fontSize: subFs,
      bold: false,
      textMargin: 2,
    }),
  ];
}

/** Convert any existing StampTemplate into editable markups for the Stamp Editor tab. */
export function templateToEditableMarkups(tpl: StampTemplate, defaultAuthor: string): Markup[] {
  const author = tpl.author || defaultAuthor || "User";
  if (tpl.markups && tpl.markups.length > 0) {
    return tpl.markups.map((m) => ({ ...m, id: uid(), page: 0 }));
  }
  const { w, h } = stampNaturalSize(tpl);
  if (tpl.kind === "image" && tpl.imageData) {
    return [
      baseStampMarkup({
        type: "image",
        author,
        points: [{ x: 0, y: 0 }],
        width: w,
        height: h,
        imageData: tpl.imageData,
        color: tpl.color || "#1e293b",
      }),
    ];
  }
  if (tpl.kind === "pdf") {
    // Background PDF is loaded directly as the Stamp Editor page canvas;
    // any markups the user adds layer right on top of it!
    return [];
  }
  // Plain text or dynamic text stamp -> editable double border + centered textbox
  const lines = (tpl.text || tpl.name || "STAMP").split("\n");
  const fs = lines.length > 1 ? Math.max(8, Math.min(13, Math.round((h - 14) / (lines.length * 1.35)))) : Math.max(10, Math.min(18, Math.round(h * 0.42)));
  return [
    baseStampMarkup({
      type: "rectangle",
      author,
      points: [
        { x: 1.5, y: 1.5 },
        { x: Math.max(8, w - 1.5), y: Math.max(8, h - 1.5) },
      ],
      color: tpl.color,
      fillColor: tpl.fillColor || "",
      fillOpacity: tpl.fillColor ? 0.14 : 1,
      lineWidth: 2,
    }),
    baseStampMarkup({
      type: "rectangle",
      author,
      points: [
        { x: 4.5, y: 4.5 },
        { x: Math.max(10, w - 4.5), y: Math.max(10, h - 4.5) },
      ],
      color: tpl.color,
      lineWidth: 0.75,
    }),
    baseStampMarkup({
      type: "textbox",
      author,
      points: [{ x: 7, y: Math.max(5, (h - lines.length * fs * 1.25 - 4) / 2) }],
      width: Math.max(20, w - 14),
      height: Math.max(16, lines.length * fs * 1.25 + 6),
      text: tpl.text || tpl.name,
      color: tpl.color,
      textColor: tpl.color,
      calloutBoxed: false,
      textAlign: "center",
      fontSize: fs,
      bold: lines.length === 1,
      textMargin: 2,
    }),
  ];
}

// ------------------------------------------------ vector PDF compilation & I/O

export function arrayBufferToDataUrl(buf: ArrayBuffer, mime: string): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:${mime};base64,${btoa(bin)}`;
}

export function dataUrlToArrayBuffer(dataUrl: string): ArrayBuffer {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/**
 * Compile a stamp's vector markups (and optional PDF background) into a crisp
 * standalone 1-page vector PDF (`data:application/pdf;base64,...`).
 * Returns `null` when running in browser-only dev mode without the Rust PDF engine.
 */
export async function compileStampMarkupsToPdf(
  w: number,
  h: number,
  markups: Markup[],
  basePdfDataUrl: string | undefined,
  prefs: Preferences,
): Promise<string | null> {
  if (!isTauri) return null;
  const baseBytes =
    basePdfDataUrl && basePdfDataUrl.startsWith("data:application/pdf")
      ? dataUrlToArrayBuffer(basePdfDataUrl)
      : await createPdf(Math.max(12, w), Math.max(12, h), 1);
  if (markups.length === 0) {
    return arrayBufferToDataUrl(baseBytes, "application/pdf");
  }
  const laid = withLayout(
    markups.map((m) => ({ ...m, page: 0 })),
    [],
    prefs,
  );
  const payload: SavePayload = {
    markups: laid,
    calibrations: [],
    bookmarks: [],
    meta: { title: "Stamp", author: prefs.author || "User", subject: "Stamp", keywords: "", creator: "foenixPDF", producer: "foenixPDF" },
    customColumns: [],
    layers: [{ name: "Default", visible: true, locked: false }],
  };
  const flattened = await flattenSelection({ bytes: baseBytes }, payload);
  return arrayBufferToDataUrl(flattened, "application/pdf");
}

/** Expand dynamic tokens across every markup in a composed stamp. */
export function expandMarkupsTokens(markups: Markup[], ctx: StampContext, promptValues?: Record<string, string>): Markup[] {
  return markups.map((m) => {
    if (!m.text) return { ...m, page: 0 };
    const nextText = expandStampTokens(m.text, ctx, promptValues);
    if (nextText === m.text) return { ...m, page: 0 };
    // Clear stale rich-text runs when dynamic expansion changes string offsets
    return { ...m, page: 0, text: nextText, runs: undefined };
  });
}

export interface ResolvedPlacementStamp {
  text: string;
  subject: string;
  author?: string;
  color: string;
  fillColor?: string;
  opacity: number;
  blendMode?: StampBlendMode;
  imageData?: string;
  stampName: string;
  stampTemplateId: string;
  width: number;
  height: number;
}

/**
 * Resolve any StampTemplate (text, dynamic, image, PDF, or visually composed)
 * ready to be placed onto a PDF page, prompting for `&[Prompt:...]` values and
 * compiling dynamic composed markups into a crisp vector PDF.
 */
export async function resolveStampForPlacement(
  tpl: StampTemplate,
  ctx: StampContext,
  prefs: Preferences,
): Promise<ResolvedPlacementStamp | null> {
  const { w, h } = stampNaturalSize(tpl);
  const opacity = tpl.opacity ?? 1;
  const blendMode = tpl.blendMode && tpl.blendMode !== "normal" ? tpl.blendMode : undefined;

  // 1. Visually composed stamp (edited in Stamp Editor)
  if (tpl.kind === "composed" && tpl.markups) {
    const textTemplates = tpl.markups.map((m) => m.text ?? "").filter(Boolean);
    const promptValues = await promptStampFields(textTemplates, ctx.user);
    if (promptValues === null) return null;
    const expanded = expandMarkupsTokens(tpl.markups, ctx, promptValues);
    const hasDynamic = stampHasDynamicTokens(tpl);
    let pdfUrl = !hasDynamic && tpl.previewPdf ? tpl.previewPdf : null;
    if (!pdfUrl) {
      pdfUrl = await compileStampMarkupsToPdf(w, h, expanded, tpl.imageData, prefs);
    }
    const fallbackText = expanded.map((m) => m.text).filter(Boolean).join("\n") || tpl.name;
    return {
      text: fallbackText,
      subject: tpl.name,
      author: tpl.author || ctx.user,
      color: tpl.color,
      fillColor: tpl.fillColor,
      opacity,
      blendMode,
      imageData: pdfUrl ?? undefined,
      stampName: tpl.name,
      stampTemplateId: tpl.id,
      width: w,
      height: h,
    };
  }

  // 2. Imported image or static vector PDF stamp
  if ((tpl.kind === "image" || tpl.kind === "pdf") && tpl.imageData) {
    return {
      text: tpl.name,
      subject: tpl.name,
      author: tpl.author || ctx.user,
      color: tpl.color,
      opacity,
      blendMode,
      imageData: tpl.imageData,
      stampName: tpl.name,
      stampTemplateId: tpl.id,
      width: w,
      height: h,
    };
  }

  // 3. Text or dynamic rubber stamp
  const resolvedText = await resolveDynamicStamp(tpl.text || tpl.name, ctx);
  if (resolvedText === null) return null;
  const lines = resolvedText.split("\n");
  const maxLen = Math.max(...lines.map((l) => l.length), 6);
  const autoW = tpl.width ?? Math.max(100, Math.round(maxLen * 8.2 + 28));
  const autoH = tpl.height ?? Math.max(34, Math.round(lines.length * 18 + 16));
  return {
    text: resolvedText,
    subject: tpl.name,
    author: tpl.author || ctx.user,
    color: tpl.color,
    fillColor: tpl.fillColor,
    opacity,
    blendMode,
    stampName: tpl.name,
    stampTemplateId: tpl.id,
    width: autoW,
    height: autoH,
  };
}

/** Import one `.pdf`, `.png`, `.jpg`, or `.webp` File into a `StampTemplate`. */
export async function importStampFile(file: File): Promise<StampTemplate | null> {
  const stem = file.name.replace(/\.[^.]+$/, "").trim() || "Imported Stamp";
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (isPdf) {
    const buf = await file.arrayBuffer();
    if (!buf.byteLength) return null;
    const dataUrl = arrayBufferToDataUrl(buf, "application/pdf");
    let w = 180;
    let h = 72;
    let pdf: Awaited<ReturnType<typeof loadPdf>> | null = null;
    try {
      let pw = 0;
      let ph = 0;
      if (isTauri) {
        const probe = await pdfProbePageSize({ bytes: buf }, 0);
        pw = probe.width;
        ph = probe.height;
      } else {
        pdf = await loadPdf(buf);
        const page = await pdf.getPage(1);
        const vp = page.getViewport({ scale: 1 });
        pw = vp.width;
        ph = vp.height;
      }
      if (pw > 0 && ph > 0) {
        const maxDim = Math.max(pw, ph);
        const s = maxDim > 500 ? 500 / maxDim : 1;
        w = Math.max(12, Math.round(pw * s * 10) / 10);
        h = Math.max(12, Math.round(ph * s * 10) / 10);
      }
    } catch {
      /* keep fallback */
    } finally {
      if (pdf) closingPdf(pdf.destroy().catch(() => void 0));
    }
    return {
      id: uid(),
      name: stem,
      kind: "pdf",
      imageData: dataUrl,
      color: "#1e293b",
      width: w,
      height: h,
    };
  }

  const dataUrl = await new Promise<string>((res, rej) => {
    const reader = new FileReader();
    reader.onload = () => res(String(reader.result || ""));
    reader.onerror = () => rej(reader.error);
    reader.readAsDataURL(file);
  });
  if (!dataUrl) return null;
  const dims = await new Promise<{ w: number; h: number }>((res) => {
    const img = new Image();
    img.onload = () => {
      const nw = img.naturalWidth || 140;
      const nh = img.naturalHeight || 60;
      const scale = Math.min(180 / Math.max(nw, nh), 1);
      res({ w: Math.max(16, Math.round(nw * scale)), h: Math.max(16, Math.round(nh * scale)) });
    };
    img.onerror = () => res({ w: 140, h: 60 });
    img.src = dataUrl;
  });
  return {
    id: uid(),
    name: stem,
    kind: "image",
    imageData: dataUrl,
    color: "#1e293b",
    width: dims.w,
    height: dims.h,
  };
}

/** Export any stamp template as a standalone `.pdf` file (compatible with Bluebeam Stamps). */
export async function exportStampAsPdf(tpl: StampTemplate, prefs: Preferences): Promise<string | null> {
  const { w, h } = stampNaturalSize(tpl);
  let pdfDataUrl: string | null = null;
  if (tpl.kind === "pdf" && tpl.imageData?.startsWith("data:application/pdf") && (!tpl.markups || tpl.markups.length === 0)) {
    pdfDataUrl = tpl.imageData;
  } else {
    const markups = tpl.markups && tpl.markups.length > 0 ? tpl.markups : templateToEditableMarkups(tpl, prefs.author);
    pdfDataUrl = await compileStampMarkupsToPdf(w, h, markups, tpl.imageData?.startsWith("data:application/pdf") ? tpl.imageData : undefined, prefs);
  }
  if (!pdfDataUrl) return null;

  const safeName = `${(tpl.name || "Stamp").replace(/[\\/:*?"<>|]/g, "_")}.pdf`;
  const bytes = dataUrlToArrayBuffer(pdfDataUrl);
  if (isTauri) {
    const chosen = await dialogSave({
      defaultPath: safeName,
      filters: [{ name: "PDF Stamp", extensions: ["pdf"] }],
    });
    if (!chosen) return null;
    await writeFileBytes(chosen, bytes);
    return chosen;
  }
  const blob = new Blob([bytes], { type: "application/pdf" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = safeName;
  a.click();
  return safeName;
}
