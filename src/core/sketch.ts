/**
 * Shared Sketch-to-Scale definitions and pure helpers used by the Sketch to
 * Scale toolbar, the Measure/Scale/Sketch sidebar panel, the Tools menu, and
 * `appStore`.
 */
import type { Calibration, LengthUnit, Markup, Point, ScalePreset } from "../types";
import type { SketchScale, SketchUnit } from "../store/appStore";
import { calibrationAt, SCALE_PRESETS } from "./measure";

export const SKETCH_TOOL_IDS = ["line", "polyline", "polygon", "rectangle", "ellipse"] as const;
export type SketchToolId = (typeof SKETCH_TOOL_IDS)[number];

export type SketchCommandId =
  | "sketch-line"
  | "sketch-polyline"
  | "sketch-polygon"
  | "sketch-rectangle"
  | "sketch-ellipse";

export interface SketchToolDef {
  id: SketchToolId;
  commandId: SketchCommandId;
  icon: SketchCommandId;
  label: string;
  title: string;
  statusHint: string;
}

export const SKETCH_TOOLS: SketchToolDef[] = [
  {
    id: "line",
    commandId: "sketch-line",
    icon: "sketch-line",
    label: "Line",
    title: "Sketch a line at an exact length",
    statusHint: "Sketch Line to scale — click a start point, then type length (and optional angle) and press Enter · Esc to cancel",
  },
  {
    id: "polyline",
    commandId: "sketch-polyline",
    icon: "sketch-polyline",
    label: "Polyline",
    title: "Sketch a polyline, one exact segment at a time",
    statusHint: "Sketch Polyline to scale — click a start point, then type each segment length and press Enter · Esc to cancel",
  },
  {
    id: "polygon",
    commandId: "sketch-polygon",
    icon: "sketch-polygon",
    label: "Polygon",
    title: "Sketch a closed polygon, one exact segment at a time",
    statusHint: "Sketch Polygon to scale — click a start point, then type each side length and press Enter · Esc to cancel",
  },
  {
    id: "rectangle",
    commandId: "sketch-rectangle",
    icon: "sketch-rectangle",
    label: "Rectangle",
    title: "Sketch a rectangle at an exact width × height",
    statusHint: "Sketch Rectangle to scale — click a start corner, then type width × height and press Enter · Esc to cancel",
  },
  {
    id: "ellipse",
    commandId: "sketch-ellipse",
    icon: "sketch-ellipse",
    label: "Ellipse",
    title: "Sketch an ellipse at an exact width × height",
    statusHint: "Sketch Ellipse to scale — click a start corner, then type width × height and press Enter · Esc to cancel",
  },
];

/** Metric-first list of units available for typed Sketch-to-Scale dimensions. */
export const SKETCH_UNITS: { id: Exclude<LengthUnit, "ft-in">; short: string; label: string }[] = [
  { id: "mm", short: "mm", label: "millimetres" },
  { id: "cm", short: "cm", label: "centimetres" },
  { id: "m", short: "m", label: "metres" },
  { id: "in", short: "in", label: "inches" },
  { id: "ft", short: "ft", label: "feet" },
];

export function isSketchTool(tool: string): tool is SketchToolId {
  return (SKETCH_TOOL_IDS as readonly string[]).includes(tool);
}

const VALID_SKETCH_UNITS = new Set<string>(["auto", ...SKETCH_UNITS.map((u) => u.id)]);

/** Sanitize a persisted or raw SketchUnit value so `<select>` always matches an option. */
export function sanitizeSketchUnit(raw: unknown): SketchUnit {
  if (raw === "ft-in") return "ft";
  if (typeof raw === "string" && VALID_SKETCH_UNITS.has(raw)) return raw as SketchUnit;
  return "auto";
}

/**
 * Validate a `SketchScale` against built-in and user-saved custom presets.
 * Invalid, out-of-range, or deleted presets normalize consistently to `{ kind: "page" }`
 * so the toolbar dropdown, sidebar readout, `SketchDimBox`, `SketchDimsDialog`,
 * and `sketchPointsPerUnitXY` can never disagree.
 */
export function sanitizeSketchScale(raw: unknown, customPresets?: readonly ScalePreset[]): SketchScale {
  if (!raw || typeof raw !== "object") return { kind: "page" };
  const s = raw as Partial<SketchScale> & Record<string, unknown>;
  if (s.kind === "page") return { kind: "page" };
  if (s.kind === "raw") return { kind: "raw" };
  if (s.kind === "preset" && typeof s.index === "number" && Number.isInteger(s.index) && s.index >= 0 && s.index < SCALE_PRESETS.length) {
    return { kind: "preset", index: s.index };
  }
  if (s.kind === "custom" && typeof s.id === "string" && s.id.length > 0 && customPresets?.some((p) => p.id === s.id)) {
    return { kind: "custom", id: s.id };
  }
  return { kind: "page" };
}

/** Encode a `SketchScale` into the `<select>` option value used by toolbar and panel. */
export function sketchScaleValue(s: SketchScale, customPresets?: readonly ScalePreset[]): string {
  const norm = sanitizeSketchScale(s, customPresets);
  if (norm.kind === "page") return "page";
  if (norm.kind === "raw") return "raw";
  if (norm.kind === "custom") return `custom:${norm.id}`;
  return `preset:${norm.index}`;
}

/** Decode a `<select>` option value back into a valid `SketchScale`. */
export function parseSketchScaleValue(v: string, customPresets?: readonly ScalePreset[]): SketchScale {
  if (v === "page") return { kind: "page" };
  if (v === "raw") return { kind: "raw" };
  if (v.startsWith("custom:")) {
    const id = v.slice("custom:".length);
    if (id.length > 0 && (!customPresets || customPresets.some((p) => p.id === id))) {
      return { kind: "custom", id };
    }
    return { kind: "page" };
  }
  if (v.startsWith("preset:")) {
    const raw = v.slice("preset:".length);
    if (/^\d+$/.test(raw)) {
      const index = Number(raw);
      if (index >= 0 && index < SCALE_PRESETS.length) return { kind: "preset", index };
    }
  }
  return { kind: "page" };
}

/** Label for the `"page"` option on the compact Sketch to Scale toolbar dropdown. */
export function sketchPageOptionLabel(hasDoc: boolean, pageCal?: Calibration): string {
  if (!hasDoc) return "Page scale";
  return pageCal ? `Page (${pageCal.label})` : "⚠ Page (unset)";
}

/** Human-readable readout of the effective sketch scale + whether page scale is missing. */
export function sketchEffectiveScale(
  scale: SketchScale,
  pageCal?: Calibration,
  customPresets?: readonly ScalePreset[],
): { label: string; uncalibrated: boolean } {
  const norm = sanitizeSketchScale(scale, customPresets);
  if (norm.kind === "raw") return { label: "1 unit = 1 pt", uncalibrated: false };
  if (norm.kind === "preset") return { label: SCALE_PRESETS[norm.index].label, uncalibrated: false };
  if (norm.kind === "custom") {
    const p = customPresets?.find((x) => x.id === norm.id);
    return p ? { label: p.label, uncalibrated: false } : { label: "no page scale (1 unit = 1 pt)", uncalibrated: true };
  }
  return pageCal
    ? { label: pageCal.label, uncalibrated: false }
    : { label: "no page scale (1 unit = 1 pt)", uncalibrated: true };
}

/**
 * Active scale label & calibration status for `SketchDimBox` and `SketchDimsDialog`,
 * accounting for custom presets, viewports at `at`, and safe fallback on corrupt state.
 */
export function sketchActiveScaleInfo(
  cals: Calibration[] | undefined,
  page: number,
  scale: SketchScale,
  customPresets?: readonly ScalePreset[],
  at?: Point,
): { label: string; uncalibrated: boolean; usesPage: boolean } {
  const norm = sanitizeSketchScale(scale, customPresets);
  if (norm.kind === "raw") return { label: "1 unit = 1 pt", uncalibrated: false, usesPage: false };
  if (norm.kind === "preset") return { label: SCALE_PRESETS[norm.index].label, uncalibrated: false, usesPage: false };
  if (norm.kind === "custom") {
    const p = customPresets?.find((x) => x.id === norm.id);
    if (p) return { label: p.label, uncalibrated: false, usesPage: false };
  }
  const cal = cals ? calibrationAt(cals, page, at) : undefined;
  if (cal?.viewport) return { label: `${cal.label} (viewport ${cal.name ?? ""})`, uncalibrated: false, usesPage: true };
  if (cal) return { label: cal.label, uncalibrated: false, usesPage: true };
  return { label: "No page scale — set one, or dimensions are points", uncalibrated: true, usesPage: true };
}

/**
 * Live status-bar readout while rubber-banding a Sketch-to-Scale shape:
 * uses the active sketch scale/unit and `SketchDimBox`'s bearing convention
 * (`0° = right, 90° = up`) so what the status bar shows matches what typing enters.
 */
export function formatSketchDraftStatus(
  tool: SketchToolId,
  anchor: Point,
  cursor: Point,
  ppu: { x: number; y: number },
  unit: Exclude<LengthUnit, "ft-in">,
  precision = 2,
): string {
  const dp = Math.max(0, Math.min(4, Math.round(precision)));
  const px = ppu.x > 0 ? ppu.x : 1;
  const py = ppu.y > 0 ? ppu.y : 1;
  if (tool === "rectangle" || tool === "ellipse") {
    const w = Math.abs(cursor.x - anchor.x) / px;
    const h = Math.abs(cursor.y - anchor.y) / py;
    return `Sketch ${tool}: ${w.toFixed(dp)} × ${h.toFixed(dp)} ${unit}`;
  }
  const len = Math.hypot((cursor.x - anchor.x) / px, (cursor.y - anchor.y) / py);
  const rawAng = (Math.atan2(anchor.y - cursor.y, cursor.x - anchor.x) * 180) / Math.PI;
  const ang = Math.abs(rawAng) < 0.05 ? 0 : rawAng;
  return `Sketch ${tool}: ${len.toFixed(dp)} ${unit} @ ${ang.toFixed(1)}°`;
}

/**
 * The single unlocked sketch-type markup whose dimensions can be retyped via
 * "Edit dimensions…", or `null` when the selection cannot be edited that way.
 */
export function sketchDimsTarget(markups: readonly Markup[], selection: readonly string[]): Markup | null {
  if (selection.length !== 1) return null;
  const m = markups.find((x) => x.id === selection[0]);
  if (!m || m.locked || !isSketchTool(m.type)) return null;
  return m;
}
