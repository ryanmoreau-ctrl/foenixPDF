import { TOOL_LABELS } from "./toolbars";
import { effectiveToolScale, presetShapes } from "./toolShape";
import type { ToolChestView, ToolPreset, ToolSet } from "../types";

/** Generic AEC PDF / default markup subjects that add noise when the tool already has a real name. */
const GENERIC_SUBJECTS = new Set([
  "group",
  "polygon",
  "polyline",
  "rectangle",
  "square",
  "ellipse",
  "circle",
  "line",
  "arrow",
  "leader",
  "arc",
  "cloud",
  "cloud+",
  "text box",
  "textbox",
  "freetext",
  "callout",
  "snapshot",
  "stamp",
  "image",
  "dimension",
  "note",
  "highlight",
  "pen",
  "highlighter",
  "rectangle sketch to scale",
  "polygon sketch to scale",
  "polyline sketch to scale",
  "ellipse sketch to scale",
]);

/** Matches AEC PDF zero-value auto-measurement captions (`0 sq m`, `0.00 mm`, etc.). */
const ZERO_MEASURE_RE = /^0+(?:[.,]0+)?\s*(?:sq\.?\s*)?(?:mm|cm|m|km|in|ft|yd|mi|pt)[²2]?$/i;

/** True when the preset carries captured markups it can stamp onto a page. */
export function isDrawingTool(p: ToolPreset): boolean {
  return p.mode === "drawing" && presetShapes(p).some((s) => s.points.length > 0);
}

/** Resolve how a single tool set renders: its own AEC PDF Symbol/Detail override or the panel-wide default. */
export function effectiveSetView(set: Pick<ToolSet, "view"> | undefined, globalView: ToolChestView): ToolChestView {
  return set?.view === "icons" || set?.view === "list" ? set.view : globalView;
}

/**
 * Active state for the panel-wide Icons | List switcher:
 * returns `"icons"` or `"list"` whenever every visible section (all tool sets plus
 * an optional visible `Recent` section) resolves to that same view, and `"mixed"`
 * only when sections actually disagree.
 */
export function panelViewState(
  sets: Pick<ToolSet, "view">[],
  globalView: ToolChestView,
  recentView?: ToolChestView,
): ToolChestView | "mixed" {
  let first: ToolChestView | null = recentView ?? null;
  for (const s of sets) {
    const v = effectiveSetView(s, globalView);
    if (first === null) first = v;
    else if (v !== first) return "mixed";
  }
  return first ?? globalView;
}

function collapseWs(s: string | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

function truncateText(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1).trimEnd()}…`;
}

function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Clean a tool's comment/text for display: when AEC PDF stores multiline captions
 * whose first line simply repeats the tool's name or subject (e.g. `"B - 1.0%\n1.2 m"`),
 * drop the redundant first line so the meaningful remainder is visible without truncation.
 */
function cleanCommentText(raw: string | undefined, name: string, subject: string): string {
  if (!raw) return "";
  const lines = raw
    .split(/\r?\n/)
    .map((line) => collapseWs(line))
    .filter(Boolean);
  if (lines.length === 0) return "";
  if (lines.length > 1 && (sameText(lines[0], name) || (subject.length > 0 && sameText(lines[0], subject)))) {
    return lines.slice(1).join(" ");
  }
  return lines.join(" ");
}

/** Collect distinct, non-noise text snippets embedded inside a grouped tool's child shapes. */
function shapeTextSnippets(p: ToolPreset, name: string, subject: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const sh of presetShapes(p)) {
    const t = cleanCommentText(sh.text, name, subject);
    if (!t) continue;
    if (sameText(t, name) || (subject && sameText(t, subject))) continue;
    if (ZERO_MEASURE_RE.test(t) || sameText(t, "snapshot")) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export interface ToolListDetails {
  /** Primary display name (shown prominently in Icon and List views). */
  name: string;
  /** Distinct Subject and/or Comment text that differentiates visually similar tools. */
  detail: string;
  /** Compact technical metadata: tool kind, markup count, layer, and scale status. */
  meta: string;
}

/** Extract clean, non-redundant fields for displaying a tool in List / Detail view. */
export function toolListDetails(
  p: ToolPreset,
  toolSet?: Pick<ToolSet, "scale" | "scaleEnabled">,
): ToolListDetails {
  const typeLabel = TOOL_LABELS[p.type] ?? p.type;
  const rawName = collapseWs(p.name);
  const rawSubject = collapseWs(p.defaults?.subject);
  const rawLayer = collapseWs(p.defaults?.layer);

  const name = rawName || rawSubject || typeLabel;
  const nameLower = name.toLowerCase();
  const nameIsGeneric = GENERIC_SUBJECTS.has(nameLower);

  const cleanedText = cleanCommentText(p.defaults?.text, name, rawSubject);

  const detailBits: string[] = [];
  const subjectIncluded =
    rawSubject.length > 0 &&
    !sameText(rawSubject, name) &&
    !(GENERIC_SUBJECTS.has(rawSubject.toLowerCase()) && !nameIsGeneric);
  if (subjectIncluded) detailBits.push(rawSubject);

  const textIncluded =
    cleanedText.length > 0 &&
    !sameText(cleanedText, name) &&
    (!subjectIncluded || !sameText(cleanedText, rawSubject)) &&
    !ZERO_MEASURE_RE.test(cleanedText);
  if (textIncluded) {
    detailBits.push(truncateText(cleanedText, 120));
  } else if (!collapseWs(p.defaults?.text)) {
    const childSnippets = shapeTextSnippets(p, name, subjectIncluded ? rawSubject : "");
    if (childSnippets.length > 0) {
      detailBits.push(truncateText(childSnippets.join(" · "), 120));
    }
  }

  const n = presetShapes(p).length;
  const metaBits = [typeLabel];
  if (n > 1) metaBits.push(`${n} markups`);
  if (
    rawLayer.length > 0 &&
    !sameText(rawLayer, "default") &&
    !sameText(rawLayer, name) &&
    !sameText(rawLayer, rawSubject)
  ) {
    metaBits.push(rawLayer);
  }
  const active = effectiveToolScale(p, toolSet);
  const rawScale = p.scale ?? toolSet?.scale;
  if (active) metaBits.push(active.label);
  else if (rawScale && p.scaleMode === "paper") metaBits.push(`${rawScale.label} (paper size)`);
  else if (rawScale && toolSet?.scale && toolSet.scaleEnabled === false) metaBits.push(`${rawScale.label} (off)`);

  return {
    name,
    detail: detailBits.join(" — "),
    meta: metaBits.join(" · "),
  };
}

/** Rich hover tooltip describing a tool's name, subject/comment, mode, shapes, layer, and scale. */
export function toolHint(
  p: ToolPreset,
  toolSet?: Pick<ToolSet, "scale" | "scaleEnabled">,
): string {
  const info = toolListDetails(p, toolSet);
  const n = presetShapes(p).length;
  const typeLabel = TOOL_LABELS[p.type] ?? p.type;
  const bits = [`${info.name} (${typeLabel})`];
  if (info.detail) bits.push(info.detail);
  if (isDrawingTool(p)) {
    bits.push(n > 1 ? `${n} markups — click, then click the page to place them` : "click, then click the page to place a copy");
  } else {
    bits.push("properties mode — click to draw using these styles");
  }
  const layer = collapseWs(p.defaults?.layer);
  if (layer && !sameText(layer, "default")) bits.push(`layer: ${layer}`);
  const active = effectiveToolScale(p, toolSet);
  const rawScale = p.scale ?? toolSet?.scale;
  if (rawScale) {
    if (p.scaleMode === "paper") {
      bits.push(`drawn at ${rawScale.label}, placed at drawn size on any sheet`);
    } else if (toolSet?.scale && toolSet.scaleEnabled === false) {
      bits.push(`tool set scale ${rawScale.label} is off — placed at native size`);
    } else if (active) {
      bits.push(`baseline scale ${active.label}, resized to the page's scale`);
    }
  }
  return bits.join(" — ");
}

/** Visual swatch styling showing fill + stroke (or hatch pattern) when configured. */
export function toolSwatch(
  p: ToolPreset,
  view: ToolChestView,
): { background: string; borderColor?: string; hasFill: boolean; hatched?: boolean } {
  const stroke = collapseWs(p.defaults?.color) || "#888888";
  const fill = collapseWs(p.defaults?.fillColor);
  const hatchColor = collapseWs(p.defaults?.hatch?.color);
  if (view === "list" && fill) {
    return { background: fill, borderColor: stroke, hasFill: true };
  }
  if (view === "list" && hatchColor) {
    return {
      background: `repeating-linear-gradient(-45deg, ${hatchColor} 0 1.5px, transparent 1.5px 3.5px)`,
      borderColor: stroke,
      hasFill: true,
      hatched: true,
    };
  }
  return { background: stroke, hasFill: false };
}

/** Split a search bar string into lowercase non-empty tokens. */
export function parseToolQuery(raw: string): string[] {
  const t = raw.trim().toLowerCase();
  return t ? t.split(/\s+/) : [];
}

/**
 * Multi-token match across a tool's name, subject, comment/text, embedded child shape text,
 * layer, type/label, scale label, and owning set name so users can search e.g. `"timber 190"`,
 * `"140 section"`, `"s102"`, `"1:20"`, or `"crack"`.
 */
export function matchesToolQuery(
  p: ToolPreset,
  tokens: string[],
  setName?: string,
  toolSet?: Pick<ToolSet, "scale" | "scaleEnabled">,
): boolean {
  if (tokens.length === 0) return true;
  const rawScale = p.scale ?? toolSet?.scale;
  const shapeTexts = presetShapes(p)
    .map((sh) => sh.text ?? "")
    .filter(Boolean);
  const haystack = [
    setName ?? "",
    p.name ?? "",
    p.defaults?.subject ?? "",
    p.defaults?.text ?? "",
    ...shapeTexts,
    p.defaults?.layer ?? "",
    p.type ?? "",
    TOOL_LABELS[p.type] ?? "",
    rawScale?.label ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}
