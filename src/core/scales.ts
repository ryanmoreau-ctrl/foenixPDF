/**
 * AEC-style Set Page Scale core logic: preset matching, fraction/ft-in
 * scale input parsing, Separate Y Scale composition, page-range application
 * (Current / All Pages / Selected / Custom), and clearing scales without
 * touching viewports.
 *
 * Pure module — no DOM or store dependencies — so every rule is unit-testable.
 */
import type { Calibration, LengthUnit, PaperUnit, Preferences, ScalePreset, YScale } from "../types";
import type { ToolId } from "../store/appStore";
import { formatFtIn, SCALE_PRESETS, toInches } from "./measure";
import { parsePageRange } from "./pageRange";
import { uid } from "./id";

/** Measurement tools that rely on a linear page scale (Count, Angle, and Dimension do not force Set Scale). */
export const SCALE_DEPENDENT_TOOLS = new Set<ToolId>([
  "measure-length",
  "measure-polylength",
  "measure-area",
  "measure-perimeter",
  "measure-volume",
  "measure-radius",
  "dynamic-fill",
]);

export const PAPER_UNITS: { id: PaperUnit; label: string; short: string; ptPerUnit: number }[] = [
  { id: "mm", label: "mm", short: " mm", ptPerUnit: 72 / 25.4 },
  { id: "cm", label: "cm", short: " cm", ptPerUnit: 720 / 25.4 },
  { id: "in", label: "in", short: '"', ptPerUnit: 72 },
  { id: "pt", label: "pt", short: " pt", ptPerUnit: 1 },
];

export const REAL_SCALE_UNITS: { id: LengthUnit; label: string }[] = [
  { id: "mm", label: "mm" },
  { id: "cm", label: "cm" },
  { id: "m", label: "m" },
  { id: "in", label: "in" },
  { id: "ft", label: "ft" },
  { id: "ft-in", label: "ft-in" },
];

export const DECIMAL_PRECISIONS: { dp: number; label: string }[] = [
  { dp: 0, label: "1" },
  { dp: 1, label: "0.1" },
  { dp: 2, label: "0.01" },
  { dp: 3, label: "0.001" },
  { dp: 4, label: "0.0001" },
];

export const FRACTION_PRECISIONS: { denom: number; label: string }[] = [
  { denom: 1, label: '1"' },
  { denom: 2, label: '1/2"' },
  { denom: 4, label: '1/4"' },
  { denom: 8, label: '1/8"' },
  { denom: 16, label: '1/16"' },
  { denom: 32, label: '1/32"' },
  { denom: 64, label: '1/64"' },
];

export type PageRangeKind = "current" | "all" | "selected" | "custom";

export interface PageRangeTarget {
  kind: PageRangeKind;
  page: number;
  selectedPages: number[];
  customText: string;
}

export interface ScaleDraft {
  docId: string;
  page: number;
  mode: "preset" | "custom";
  /** `"custom:<id>"` for a user preset, or `"builtin:<index>"` for `SCALE_PRESETS`. */
  presetKey: string;
  // Primary (X) custom scale
  paper: string;
  paperUnit: PaperUnit;
  real: string;
  realUnit: LengthUnit;
  /** Exact PDF points from Calibrate (preserved while `paper === measuredPaperText`). */
  measuredPts?: number;
  measuredPaperText?: string;
  /** Which axis is being calibrated while the dialog steps aside for two-point entry. */
  calibratingAxis?: "x" | "y";
  // Separate Y Scale
  separateY: boolean;
  yPresetKey: string;
  yPaper: string;
  yPaperUnit: PaperUnit;
  yReal: string;
  yRealUnit: LengthUnit;
  yMeasuredPts?: number;
  yMeasuredPaperText?: string;
  // Precision & display unit
  displayUnit: LengthUnit;
  /** True once the user explicitly edits `displayUnit` in the dialog (stops auto-matching on preset change). */
  displayUnitPinned?: boolean;
  decimalPrecision: number;
  fractionPrecision: number;
  // Target pages
  pageRangeKind: PageRangeKind;
  customPages: string;
  selectedPages: number[];
  /** Tool to restore after Apply Scale (e.g. when auto-prompted by picking a measure tool). */
  returnTool?: ToolId;
  /** Focus the real-world length input for this axis when reopening after Calibrate. */
  focusAxis?: "x" | "y";
  /** Dialog title override ("Set Scale" vs "Apply Scale to Pages"). */
  title?: string;
}

export function isMetricUnit(u: LengthUnit | PaperUnit): boolean {
  return u === "mm" || u === "cm" || u === "m";
}

export function paperToPts(val: number, unit: PaperUnit): number {
  const def = PAPER_UNITS.find((u) => u.id === unit) ?? PAPER_UNITS[0];
  return val * def.ptPerUnit;
}

export function ptsToPaper(pts: number, unit: PaperUnit): number {
  const def = PAPER_UNITS.find((u) => u.id === unit) ?? PAPER_UNITS[0];
  return pts / def.ptPerUnit;
}

function trimZeros(s: string): string {
  return s.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}

export function formatPaperValue(pts: number, unit: PaperUnit): string {
  const v = ptsToPaper(pts, unit);
  return trimZeros(v.toFixed(unit === "in" ? 3 : unit === "cm" ? 3 : 2));
}

/**
 * Parse a positive number from a AEC-style scale input:
 * - plain decimals: `1`, `0.25`, `100`
 * - fractions: `1/4`, `3/16`, `3/32`
 * - mixed numbers: `1 1/2`, `1-1/2`
 * - optional trailing inch mark when `allowInchMark` is true: `1/4"`, `6"`
 * - feet-inches (when `allowFtIn` is true): `1'-0"`, `10'-6"`, `10' 3 1/2"`, `12'`, `6"`
 *
 * Returns `NaN` for empty, zero, negative, divide-by-zero, or malformed strings.
 */
export function parseScaleNumber(raw: string, allowFtIn = false, allowInchMark = false): number {
  // Normalize typographic smart quotes/primes that macOS or PDF copy-paste often introduces.
  const s = raw
    .trim()
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"');
  if (!s) return NaN;

  if (allowFtIn && (s.includes("'") || s.includes('"'))) {
    const m = s.match(/^(?:(\d+(?:\.\d+)?)\s*'(?:\s*-?\s*)?)?(?:(\d+(?:\.\d+)?(?:\s*[- ]\s*\d+\s*\/\s*\d+)?|\d+\s*\/\s*\d+)\s*"?)?$/);
    if (!m || (!m[1] && !m[2])) return NaN;
    const ft = m[1] ? parseFloat(m[1]) : 0;
    const inch = m[2] ? parsePlainOrFraction(m[2], true) : 0;
    if (!isFinite(ft) || !isFinite(inch) || ft < 0 || inch < 0) return NaN;
    const total = ft + inch / 12;
    return total > 0 ? total : NaN;
  }

  if (allowInchMark && s.endsWith('"') && !s.includes("'")) {
    const stripped = s.slice(0, -1).trim();
    if (!stripped || stripped.includes('"')) return NaN;
    return parsePlainOrFraction(stripped, false);
  }

  return parsePlainOrFraction(s, false);
}

function parsePlainOrFraction(s: string, allowZero: boolean): number {
  // Mixed number: "1 1/2" or "1-1/2"
  const mixed = s.match(/^(\d+)\s*(?:\s+|-)\s*(\d+)\s*\/\s*(\d+)$/);
  if (mixed) {
    const whole = parseInt(mixed[1], 10);
    const num = parseInt(mixed[2], 10);
    const den = parseInt(mixed[3], 10);
    if (!(den > 0)) return NaN;
    const v = whole + num / den;
    return allowZero ? (v >= 0 ? v : NaN) : v > 0 ? v : NaN;
  }
  // Simple fraction: "1/4", "3/16"
  const frac = s.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (frac) {
    const num = parseFloat(frac[1]);
    const den = parseFloat(frac[2]);
    if (!(den > 0) || !isFinite(num)) return NaN;
    const v = num / den;
    return allowZero ? (v >= 0 ? v : NaN) : v > 0 ? v : NaN;
  }
  // Plain decimal: "10", ".25", "0.5"
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) return NaN;
  const v = parseFloat(s);
  if (!isFinite(v)) return NaN;
  return allowZero ? (v >= 0 ? v : NaN) : v > 0 ? v : NaN;
}

function formatMetricRatio(ratio: number, exactCustom: boolean): string {
  if (ratio < 1) {
    const inv = 1 / ratio;
    if (Math.abs(inv - Math.round(inv)) < 1e-4) return `${Math.round(inv)}:1`;
    return `${trimZeros(inv.toFixed(2))}:1`;
  }
  if (Math.abs(ratio - Math.round(ratio)) < 1e-6) return `1:${Math.round(ratio)}`;
  if (!exactCustom && ratio >= 20) return `1:${Math.round(ratio)}`;
  return `1:${trimZeros(ratio.toFixed(2))}`;
}

/**
 * Format a single axis scale ratio the way AEC drawings state it.
 * Deliberately does NOT snap calibrated values to tidy ratios (1:98 stays 1:98
 * so a slightly off calibration line is immediately spotted before applying).
 */
export function formatAxisLabel(
  pdfDistance: number,
  realDistance: number,
  unit: LengthUnit,
  opts?: { paperText?: string; paperUnit?: PaperUnit; realText?: string; calibrated?: boolean },
): string {
  const paperIn = pdfDistance / 72;
  const ratio = paperIn > 0 ? toInches(realDistance, unit) / paperIn : 0;
  if (!isFinite(ratio) || ratio <= 0) return "";

  // Explicit custom entry (not calibrated): keep the user's paper = real form when
  // it isn't a pure metric ratio (e.g. `3/16" = 1'-0"` or `1" = 10 m`).
  if (opts && !opts.calibrated && opts.paperUnit) {
    const pSym = PAPER_UNITS.find((u) => u.id === opts.paperUnit)?.short ?? "";
    const rawPaper = (opts.paperText ?? "").trim().replace(/[\u201C\u201D\u2033]/g, '"');
    const pStr = (opts.paperUnit === "in" ? rawPaper.replace(/"$/, "").trim() : rawPaper) || formatPaperValue(pdfDistance, opts.paperUnit);
    const rStr = (opts.realText ?? "")
      .trim()
      .replace(/[\u2018\u2019\u2032]/g, "'")
      .replace(/[\u201C\u201D\u2033]/g, '"') || trimZeros(realDistance.toFixed(3));
    if (isMetricUnit(opts.paperUnit) && isMetricUnit(unit)) {
      return formatMetricRatio(ratio, true);
    }
    if (unit === "ft-in") {
      if (/['"]/.test(rStr)) return `${pStr}${pSym} = ${rStr}`;
      if (Math.abs(realDistance - Math.round(realDistance)) < 1e-6) return `${pStr}${pSym} = ${Math.round(realDistance)}'-0"`;
      return `${pStr}${pSym} = ${formatFtIn(realDistance * 12, 64)}`;
    }
    if (unit === "ft") return `${pStr}${pSym} = ${/['"]/.test(rStr) ? rStr : `${rStr}'`}`;
    if (unit === "in") return `${pStr}${pSym} = ${rStr.replace(/"$/, "").trim()}"`;
    return `${pStr}${pSym} = ${rStr} ${unit}`;
  }

  if (unit === "ft" || unit === "ft-in") {
    const ft = ratio / 12;
    return `1" = ${ft >= 10 ? Math.round(ft) : trimZeros(ft.toFixed(2))}'`;
  }
  if (unit === "in") return `1" = ${trimZeros(ratio.toFixed(2))}"`;
  return formatMetricRatio(ratio, false);
}

export function combinedScaleLabel(xLabel: string, yLabel?: string): string {
  if (!yLabel) return xLabel;
  return `X: ${xLabel}, Y: ${yLabel}`;
}

function sameAxisUnit(a: LengthUnit, b: LengthUnit): boolean {
  if (a === b) return true;
  if ((a === "ft" || a === "ft-in") && (b === "ft" || b === "ft-in")) return true;
  if (isMetricUnit(a) && isMetricUnit(b)) return true;
  return false;
}

function sameAxis(
  a: { pdfDistance: number; realDistance: number; unit: LengthUnit },
  b: { pdfDistance: number; realDistance: number; unit: LengthUnit },
): boolean {
  const ra = toInches(a.realDistance, a.unit) / a.pdfDistance;
  const rb = toInches(b.realDistance, b.unit) / b.pdfDistance;
  if (!isFinite(ra) || !isFinite(rb) || ra <= 0 || rb <= 0) return false;
  return Math.abs(ra - rb) / Math.max(ra, rb) < 1e-4 && sameAxisUnit(a.unit, b.unit);
}

/** Match a single axis against user presets (without yScale) and built-in presets. */
export function matchAxisPreset(
  axis: { pdfDistance: number; realDistance: number; unit: LengthUnit },
  customPresets: ScalePreset[],
): string | null {
  for (const p of customPresets) {
    if (!p.yScale && sameAxis(axis, p)) return `custom:${p.id}`;
  }
  const idx = SCALE_PRESETS.findIndex((p) => sameAxis(axis, p));
  if (idx >= 0) return `builtin:${idx}`;
  return null;
}

/** Match a full calibration (including optional `yScale`) against custom & built-in presets. */
export function matchCalibrationPreset(
  cal: Pick<Calibration, "pdfDistance" | "realDistance" | "unit" | "yScale">,
  customPresets: ScalePreset[],
): { xKey: string; yKey?: string; combinedCustom?: boolean } | null {
  // First check if a saved custom preset matches BOTH X and Y together
  if (cal.yScale) {
    for (const p of customPresets) {
      if (p.yScale && sameAxis(cal, p) && sameAxis(cal.yScale, p.yScale)) {
        return { xKey: `custom:${p.id}`, combinedCustom: true };
      }
    }
    const xKey = matchAxisPreset(cal, customPresets);
    const yKey = matchAxisPreset(cal.yScale, customPresets);
    if (xKey && yKey) return { xKey, yKey };
    return null;
  }
  const xKey = matchAxisPreset(cal, customPresets);
  return xKey ? { xKey } : null;
}

/** Look up a preset key (`"custom:<id>"` or `"builtin:<index>"`). */
export function resolvePresetKey(
  key: string,
  customPresets: ScalePreset[],
): {
  label: string;
  pdfDistance: number;
  realDistance: number;
  unit: LengthUnit;
  yScale?: YScale;
  displayUnit?: LengthUnit;
  precision?: number;
  fractionPrecision?: number;
  isCustom: boolean;
} | null {
  if (key.startsWith("custom:")) {
    const id = key.slice("custom:".length);
    const p = customPresets.find((x) => x.id === id);
    if (!p) return null;
    return {
      label: p.label,
      pdfDistance: p.pdfDistance,
      realDistance: p.realDistance,
      unit: p.unit,
      yScale: p.yScale,
      displayUnit: p.unit,
      precision: p.precision,
      fractionPrecision: p.fractionPrecision,
      isCustom: true,
    };
  }
  if (key.startsWith("builtin:")) {
    const idx = Number(key.slice("builtin:".length));
    const p = SCALE_PRESETS[idx];
    if (!p) return null;
    return {
      label: p.label,
      pdfDistance: p.pdfDistance,
      realDistance: p.realDistance,
      unit: p.unit,
      displayUnit: p.displayUnit,
      isCustom: false,
    };
  }
  return null;
}

export function defaultPresetKeyForPrefs(prefs: Preferences): string {
  const target = isMetricUnit(prefs.defaultUnit) ? "1:100" : prefs.defaultUnit === "ft-in" ? '1/4" = 1\'-0"' : '1" = 20\'';
  const idx = SCALE_PRESETS.findIndex((p) => p.label === target);
  return `builtin:${idx >= 0 ? idx : 0}`;
}

/**
 * Pick a sensible display unit when the user switches to a preset or real unit:
 * stays in the user's current display unit when it is already in the same
 * system (e.g. metric `m` stays `m` on `1:100`), and switches cleanly when
 * crossing metric ↔ imperial or picking an architectural `ft-in` preset.
 */
export function suggestedDisplayUnit(
  scaleUnit: LengthUnit,
  presetDisplayUnit: LengthUnit | undefined,
  currentPrefUnit: LengthUnit,
): LengthUnit {
  if (presetDisplayUnit === "ft-in") return "ft-in";
  if (isMetricUnit(scaleUnit) !== isMetricUnit(currentPrefUnit)) {
    return presetDisplayUnit ?? scaleUnit;
  }
  return currentPrefUnit;
}

/** Build initial `ScaleDraft` state for the Set Scale dialog from a page's current calibration. */
export function createScaleDraft(opts: {
  docId: string;
  page: number;
  cal?: Calibration;
  customPresets: ScalePreset[];
  prefs: Preferences;
  selectedPages?: number[];
  numPages?: number;
  initialRange?: PageRangeKind;
  initialMode?: "preset" | "custom";
  returnTool?: ToolId;
  title?: string;
}): ScaleDraft {
  const { docId, page, cal, customPresets, prefs } = opts;
  const fallbackKey = defaultPresetKeyForPrefs(prefs);
  const metricPref = isMetricUnit(prefs.defaultUnit);
  const defaultPaperUnit: PaperUnit = metricPref ? "mm" : "in";
  const defaultRealUnit: LengthUnit = prefs.defaultUnit === "ft-in" ? "ft-in" : prefs.defaultUnit;

  const matched = cal ? matchCalibrationPreset(cal, customPresets) : null;
  const mode: "preset" | "custom" = opts.initialMode ?? (cal ? (matched ? "preset" : "custom") : "preset");

  const xPaperUnit: PaperUnit = cal ? (isMetricUnit(cal.unit) ? "mm" : "in") : defaultPaperUnit;
  const xPaperText = cal ? formatPaperValue(cal.pdfDistance, xPaperUnit) : "1";
  const xRealText = cal ? trimZeros(cal.realDistance.toFixed(4)) : metricPref ? "100" : "10";

  const yCal = cal?.yScale;
  const yPaperUnit: PaperUnit = yCal ? (isMetricUnit(yCal.unit) ? "mm" : "in") : xPaperUnit;
  const yPaperText = yCal ? formatPaperValue(yCal.pdfDistance, yPaperUnit) : xPaperText;
  const yRealText = yCal ? trimZeros(yCal.realDistance.toFixed(4)) : xRealText;

  const selectedPages = normalizeSelectedPages(opts.selectedPages, opts.numPages);
  let pageRangeKind: PageRangeKind = opts.initialRange ?? "current";
  if (!opts.initialRange && selectedPages.length > 1) pageRangeKind = "selected";

  const presetKey = matched?.xKey ?? fallbackKey;
  const yPresetKey = matched?.yKey ?? (matched?.combinedCustom ? fallbackKey : presetKey);

  return {
    docId,
    page,
    mode,
    presetKey,
    paper: xPaperText,
    paperUnit: xPaperUnit,
    real: xRealText,
    realUnit: cal?.unit ?? defaultRealUnit,
    measuredPts: cal && !matched ? cal.pdfDistance : undefined,
    measuredPaperText: cal && !matched ? xPaperText : undefined,
    separateY: !!yCal && !(mode === "preset" && matched?.combinedCustom),
    yPresetKey,
    yPaper: yPaperText,
    yPaperUnit,
    yReal: yRealText,
    yRealUnit: yCal?.unit ?? (cal?.unit ?? defaultRealUnit),
    yMeasuredPts: yCal && !matched ? yCal.pdfDistance : undefined,
    yMeasuredPaperText: yCal && !matched ? yPaperText : undefined,
    displayUnit: prefs.defaultUnit,
    decimalPrecision: Math.max(0, Math.min(4, cal?.precision ?? prefs.precision)),
    fractionPrecision: cal?.fractionPrecision ?? prefs.fractionPrecision,
    pageRangeKind,
    customPages: `${page + 1}`,
    selectedPages,
    returnTool: opts.returnTool,
    title: opts.title,
  };
}

/**
 * Switch a `ScaleDraft` between the Preset and Custom tabs while preserving
 * user intent:
 * - Preset → Custom prefills the paper = real equation from the selected preset
 *   (unless a calibrated line is already loaded on that axis).
 * - Custom → Preset highlights the matching preset if the typed ratio matches one.
 */
export function switchDraftMode(
  draft: ScaleDraft,
  nextMode: "preset" | "custom",
  customPresets: ScalePreset[],
): ScaleDraft {
  if (draft.mode === nextMode) return draft;
  if (nextMode === "custom") {
    let next: ScaleDraft = { ...draft, mode: "custom" };
    const xHasCal = draft.measuredPts != null && draft.paper === draft.measuredPaperText;
    const xP = resolvePresetKey(draft.presetKey, customPresets);
    if (!xHasCal && xP) {
      const pu: PaperUnit = isMetricUnit(xP.unit) ? "mm" : "in";
      next = {
        ...next,
        paperUnit: pu,
        paper: formatPaperValue(xP.pdfDistance, pu),
        real: trimZeros(xP.realDistance.toFixed(4)),
        realUnit: xP.displayUnit === "ft-in" ? "ft-in" : xP.unit,
        measuredPts: undefined,
        measuredPaperText: undefined,
      };
      // If a combined custom preset was selected, carry its Y scale into Custom too
      if (xP.yScale && !draft.separateY) {
        const ypu: PaperUnit = isMetricUnit(xP.yScale.unit) ? "mm" : "in";
        next = {
          ...next,
          separateY: true,
          yPaperUnit: ypu,
          yPaper: formatPaperValue(xP.yScale.pdfDistance, ypu),
          yReal: trimZeros(xP.yScale.realDistance.toFixed(4)),
          yRealUnit: xP.yScale.unit,
          yMeasuredPts: undefined,
          yMeasuredPaperText: undefined,
        };
      }
    }
    const yHasCal = draft.yMeasuredPts != null && draft.yPaper === draft.yMeasuredPaperText;
    if (next.separateY && !yHasCal && !(xP?.yScale && !draft.separateY)) {
      const yP = resolvePresetKey(draft.yPresetKey, customPresets);
      if (yP) {
        const ypu: PaperUnit = isMetricUnit(yP.unit) ? "mm" : "in";
        next = {
          ...next,
          yPaperUnit: ypu,
          yPaper: formatPaperValue(yP.pdfDistance, ypu),
          yReal: trimZeros(yP.realDistance.toFixed(4)),
          yRealUnit: yP.displayUnit === "ft-in" ? "ft-in" : yP.unit,
          yMeasuredPts: undefined,
          yMeasuredPaperText: undefined,
        };
      }
    }
    return next;
  }

  // Custom → Preset: if current custom scale matches a preset, select it
  const res = resolveDraftScale(draft, customPresets);
  if (typeof res !== "string") {
    const matched = matchCalibrationPreset(res, customPresets);
    if (matched) {
      return {
        ...draft,
        mode: "preset",
        presetKey: matched.xKey,
        ...(matched.yKey ? { yPresetKey: matched.yKey, separateY: true } : matched.combinedCustom ? { separateY: false } : {}),
      };
    }
  }
  return { ...draft, mode: "preset" };
}

/**
 * Toggle Separate Y Scale cleanly:
 * - Turning ON from a combined custom preset splits it into independent X and Y
 *   presets (or switches to Custom with both axes filled if either axis is non-preset).
 * - Turning ON from a uniform scale seeds Y from X so the user adjusts from a
 *   sensible baseline rather than jumping to an unrelated default.
 */
export function toggleSeparateY(
  draft: ScaleDraft,
  enabled: boolean,
  customPresets: ScalePreset[],
): ScaleDraft {
  if (draft.separateY === enabled) return draft;
  if (!enabled) return { ...draft, separateY: false };

  if (draft.mode === "preset") {
    const xP = resolvePresetKey(draft.presetKey, customPresets);
    if (xP?.yScale) {
      const singleX = matchAxisPreset(xP, customPresets);
      const singleY = matchAxisPreset(xP.yScale, customPresets);
      if (singleX && singleY) {
        return { ...draft, separateY: true, presetKey: singleX, yPresetKey: singleY };
      }
      // At least one axis isn't a standalone preset — carry both axes into Custom cleanly.
      const xpu: PaperUnit = isMetricUnit(xP.unit) ? "mm" : "in";
      const ypu: PaperUnit = isMetricUnit(xP.yScale.unit) ? "mm" : "in";
      return {
        ...draft,
        mode: "custom",
        separateY: true,
        paperUnit: xpu,
        paper: formatPaperValue(xP.pdfDistance, xpu),
        real: trimZeros(xP.realDistance.toFixed(4)),
        realUnit: xP.displayUnit === "ft-in" ? "ft-in" : xP.unit,
        measuredPts: undefined,
        measuredPaperText: undefined,
        yPaperUnit: ypu,
        yPaper: formatPaperValue(xP.yScale.pdfDistance, ypu),
        yReal: trimZeros(xP.yScale.realDistance.toFixed(4)),
        yRealUnit: xP.yScale.unit,
        yMeasuredPts: undefined,
        yMeasuredPaperText: undefined,
      };
    }
    return {
      ...draft,
      separateY: true,
      yPresetKey: draft.presetKey,
    };
  }

  // Custom mode: if Y doesn't have its own calibrated line, seed Y from X.
  const yHasCal = draft.yMeasuredPts != null && draft.yPaper === draft.yMeasuredPaperText;
  if (yHasCal) return { ...draft, separateY: true };
  return {
    ...draft,
    separateY: true,
    yPaper: draft.paper,
    yPaperUnit: draft.paperUnit,
    yReal: draft.real,
    yRealUnit: draft.realUnit,
    yMeasuredPts: undefined,
    yMeasuredPaperText: undefined,
  };
}

/** Populate a `ScaleDraft` with the length of a newly drawn calibration line. */
export function applyCalibratedLineToDraft(
  draft: ScaleDraft,
  pageIndex: number,
  lenPts: number,
): ScaleDraft {
  const axis = draft.calibratingAxis ?? "x";
  if (axis === "y") {
    const paperText = formatPaperValue(lenPts, draft.yPaperUnit);
    return {
      ...draft,
      page: pageIndex,
      mode: "custom",
      separateY: true,
      calibratingAxis: undefined,
      yPaper: paperText,
      yMeasuredPts: lenPts,
      yMeasuredPaperText: paperText,
      focusAxis: "y",
    };
  }
  const paperText = formatPaperValue(lenPts, draft.paperUnit);
  return {
    ...draft,
    page: pageIndex,
    mode: "custom",
    calibratingAxis: undefined,
    paper: paperText,
    measuredPts: lenPts,
    measuredPaperText: paperText,
    focusAxis: "x",
  };
}

export interface ResolvedScale {
  label: string;
  pdfDistance: number;
  realDistance: number;
  unit: LengthUnit;
  yScale?: YScale;
  precision?: number;
  fractionPrecision?: number;
}

/** Validate and compute the exact scale described by a `ScaleDraft`, or return an error reason. */
export function resolveDraftScale(draft: ScaleDraft, customPresets: ScalePreset[]): ResolvedScale | string {
  const precisionFields =
    draft.displayUnit === "ft-in"
      ? { fractionPrecision: draft.fractionPrecision }
      : { precision: draft.decimalPrecision };

  if (draft.mode === "preset") {
    const x = resolvePresetKey(draft.presetKey, customPresets);
    if (!x) return "Choose a preset scale";
    if (!draft.separateY) {
      return {
        label: x.label,
        pdfDistance: x.pdfDistance,
        realDistance: x.realDistance,
        unit: x.unit,
        ...(x.yScale ? { yScale: x.yScale } : {}),
        ...precisionFields,
      };
    }
    const y = resolvePresetKey(draft.yPresetKey, customPresets);
    if (!y) return "Choose a Y preset scale";
    const xBaseLabel = x.yScale ? formatAxisLabel(x.pdfDistance, x.realDistance, x.unit) : x.label;
    const yBaseLabel = y.yScale ? formatAxisLabel(y.pdfDistance, y.realDistance, y.unit) : y.label;
    return {
      label: combinedScaleLabel(xBaseLabel, yBaseLabel),
      pdfDistance: x.pdfDistance,
      realDistance: x.realDistance,
      unit: x.unit,
      yScale: {
        label: yBaseLabel,
        pdfDistance: y.pdfDistance,
        realDistance: y.realDistance,
        unit: y.unit,
      },
      ...precisionFields,
    };
  }

  // Custom mode
  const useExactX = draft.measuredPts != null && draft.measuredPts > 0 && draft.paper === draft.measuredPaperText;
  const xPaperVal = parseScaleNumber(draft.paper, false, draft.paperUnit === "in");
  const xPdfDist = useExactX ? draft.measuredPts! : paperToPts(xPaperVal, draft.paperUnit);
  const xRealVal = parseScaleNumber(draft.real, draft.realUnit === "ft" || draft.realUnit === "ft-in", draft.realUnit === "in");
  if (!(xPdfDist > 0) || !isFinite(xPdfDist)) return "Enter a paper distance greater than zero";
  if (!(xRealVal > 0) || !isFinite(xRealVal)) return "Enter a real-world distance greater than zero";

  const xLabel = formatAxisLabel(xPdfDist, xRealVal, draft.realUnit, {
    paperText: draft.paper,
    paperUnit: draft.paperUnit,
    realText: draft.real,
    calibrated: useExactX,
  });

  if (!draft.separateY) {
    return {
      label: xLabel,
      pdfDistance: xPdfDist,
      realDistance: xRealVal,
      unit: draft.realUnit,
      ...precisionFields,
    };
  }

  const useExactY = draft.yMeasuredPts != null && draft.yMeasuredPts > 0 && draft.yPaper === draft.yMeasuredPaperText;
  const yPaperVal = parseScaleNumber(draft.yPaper, false, draft.yPaperUnit === "in");
  const yPdfDist = useExactY ? draft.yMeasuredPts! : paperToPts(yPaperVal, draft.yPaperUnit);
  const yRealVal = parseScaleNumber(draft.yReal, draft.yRealUnit === "ft" || draft.yRealUnit === "ft-in", draft.yRealUnit === "in");
  if (!(yPdfDist > 0) || !isFinite(yPdfDist)) return "Enter a Y paper distance greater than zero";
  if (!(yRealVal > 0) || !isFinite(yRealVal)) return "Enter a Y real-world distance greater than zero";

  const yLabel = formatAxisLabel(yPdfDist, yRealVal, draft.yRealUnit, {
    paperText: draft.yPaper,
    paperUnit: draft.yPaperUnit,
    realText: draft.yReal,
    calibrated: useExactY,
  });

  return {
    label: combinedScaleLabel(xLabel, yLabel),
    pdfDistance: xPdfDist,
    realDistance: xRealVal,
    unit: draft.realUnit,
    yScale: {
      label: yLabel,
      pdfDistance: yPdfDist,
      realDistance: yRealVal,
      unit: draft.yRealUnit,
    },
    ...precisionFields,
  };
}

/** Resolve which 0-based page indices a AEC PDF Pages selector targets. */
export function resolveTargetPages(numPages: number, target: PageRangeTarget): number[] {
  if (numPages <= 0) return [];
  switch (target.kind) {
    case "all":
      return Array.from({ length: numPages }, (_, i) => i);
    case "current":
      return target.page >= 0 && target.page < numPages ? [target.page] : [];
    case "selected":
      return [...new Set(target.selectedPages)].filter((p) => p >= 0 && p < numPages).sort((a, b) => a - b);
    case "custom":
      return parsePageRange(target.customText, numPages);
  }
}

/**
 * Apply `scale` to `target` pages while keeping every viewport untouched.
 * - `"all"` writes a single `page: -1` default and drops all page-specific page scales
 *   (matching `AGENTS.md`: "Apply to all pages = a single page: -1 calibration").
 * - Any other range updates only the targeted pages, leaving all other pages and
 *   any `page: -1` default for untouched pages intact.
 */
export function applyPageScale(
  existing: Calibration[],
  numPages: number,
  target: PageRangeTarget,
  scale: ResolvedScale,
): { calibrations: Calibration[]; appliedPages: number[]; allPages: boolean } {
  const pages = resolveTargetPages(numPages, target);
  if (pages.length === 0) return { calibrations: existing, appliedPages: [], allPages: false };

  if (target.kind === "all") {
    const viewports = existing.filter((c) => !!c.viewport);
    const globalCal: Calibration = { id: uid(), page: -1, ...scale };
    return { calibrations: [...viewports, globalCal], appliedPages: pages, allPages: true };
  }

  const pageSet = new Set(pages);
  // If every page in the document is explicitly covered, drop any shadowed global
  // `page: -1` calibration so it cannot linger in the list or resurface on new pages.
  const coversAll = pages.length >= numPages;
  const kept = existing.filter((c) => !!c.viewport || (!pageSet.has(c.page) && !(coversAll && c.page === -1)));
  const added: Calibration[] = pages.map((p) => ({ id: uid(), page: p, ...scale }));
  return { calibrations: [...kept, ...added], appliedPages: pages, allPages: false };
}

/**
 * Clear the page scale on `target` pages while keeping every viewport untouched.
 * If a global `page: -1` scale exists and only a subset of pages is cleared, the
 * global scale is expanded onto the remaining pages so untouched pages keep their
 * scale while the cleared pages genuinely revert to "Scale Not Set".
 */
export function clearPageScale(
  existing: Calibration[],
  numPages: number,
  target: PageRangeTarget,
): { calibrations: Calibration[]; clearedPages: number[] } {
  const pages = resolveTargetPages(numPages, target);
  if (pages.length === 0) return { calibrations: existing, clearedPages: [] };

  if (target.kind === "all" || pages.length >= numPages) {
    return { calibrations: existing.filter((c) => !!c.viewport), clearedPages: pages };
  }

  const pageSet = new Set(pages);
  const globalCal = existing.find((c) => !c.viewport && c.page === -1);
  const kept = existing.filter((c) => !!c.viewport || (c.page !== -1 && !pageSet.has(c.page)));

  if (globalCal) {
    const explicitPages = new Set(kept.filter((c) => !c.viewport && c.page >= 0).map((c) => c.page));
    for (let p = 0; p < numPages; p++) {
      if (!pageSet.has(p) && !explicitPages.has(p)) {
        kept.push({ ...globalCal, id: uid(), page: p });
      }
    }
  }

  return { calibrations: kept, clearedPages: pages };
}

/** True when at least one page in `target` currently has a page scale (direct or via default). */
export function targetHasPageScale(existing: Calibration[], numPages: number, target: PageRangeTarget): boolean {
  const pages = resolveTargetPages(numPages, target);
  if (!pages.length) return false;
  if (existing.some((c) => !c.viewport && c.page === -1)) return true;
  const pageSet = new Set(pages);
  return existing.some((c) => !c.viewport && pageSet.has(c.page));
}

/** Companion area/volume unit updates when switching metric ↔ imperial display units. */
export function companionUnitsFor(
  nextLengthUnit: LengthUnit,
  prefs: Preferences,
): Partial<Preferences> {
  const patch: Partial<Preferences> = {};
  if (nextLengthUnit !== prefs.defaultUnit) {
    patch.defaultUnit = nextLengthUnit;
    const wasMetric = isMetricUnit(prefs.defaultUnit);
    const nowMetric = isMetricUnit(nextLengthUnit);
    if (wasMetric !== nowMetric) {
      patch.areaUnit = nowMetric ? "m2" : "ft2";
      patch.volumeUnit = nowMetric ? "m3" : "ft3";
    }
  }
  return patch;
}

/** Deduplicate, sort, and optionally clamp 0-based page indices to `[0, numPages)`. */
export function normalizeSelectedPages(pages?: number[], numPages?: number): number[] {
  if (!pages?.length) return [];
  return [...new Set(pages)]
    .filter((p) => Number.isInteger(p) && p >= 0 && (numPages === undefined || p < numPages))
    .sort((a, b) => a - b);
}

/**
 * Which page-scale axis is actively awaiting a two-point calibration line on
 * `docId`, or `null` when Calibrate isn't active, is calibrating a viewport,
 * or has already finished and opened a Set Scale dialog.
 */
export function activeCalibrationAxis(opts: {
  tool: ToolId;
  docId: string;
  dialog: string;
  viewportDraft: unknown;
  scaleDraft: ScaleDraft | null;
}): "x" | "y" | null {
  if (opts.tool !== "calibrate" || opts.viewportDraft) return null;
  if (opts.dialog === "setScale" || opts.dialog === "calibrate" || opts.dialog === "pageScales") return null;
  return opts.scaleDraft?.docId === opts.docId ? (opts.scaleDraft.calibratingAxis ?? "x") : "x";
}

/**
 * Prepare a `ScaleDraft` to step aside for two-point calibration on `axis`.
 * When coming from Preset mode, carries the selected X (and Y) preset's units
 * and ratios into Custom mode first so calibration doesn't inherit stale units.
 */
export function prepareCalibrationDraft(
  draft: ScaleDraft,
  axis: "x" | "y",
  customPresets: ScalePreset[],
): ScaleDraft {
  let next = draft.mode === "preset" ? switchDraftMode(draft, "custom", customPresets) : draft;
  if (axis === "y" && !next.separateY) {
    next = toggleSeparateY(next, true, customPresets);
  }
  return {
    ...next,
    mode: "custom",
    separateY: axis === "y" ? true : next.separateY,
    calibratingAxis: axis,
    focusAxis: undefined,
  };
}

/**
 * Reset `presetKey` / `yPresetKey` to a valid built-in fallback whenever a
 * deleted custom preset key was selected on either axis.
 */
export function fallbackDeletedPreset(
  draft: ScaleDraft,
  deletedKey: string,
  prefs: Preferences,
): { draft: ScaleDraft; xReset: boolean; yReset: boolean } {
  const xReset = draft.presetKey === deletedKey;
  const yReset = draft.yPresetKey === deletedKey;
  if (!xReset && !yReset) return { draft, xReset: false, yReset: false };
  const fallback = defaultPresetKeyForPrefs(prefs);
  return {
    draft: {
      ...draft,
      ...(xReset ? { presetKey: fallback } : {}),
      ...(yReset ? { yPresetKey: fallback } : {}),
    },
    xReset,
    yReset,
  };
}

/**
 * Carry the inline Measurements panel's live `ScaleDraft` into the
 * "Apply Scale to Pages" dialog without discarding unapplied edits (Custom
 * equation, Separate Y Scale toggle, pending display unit), defaulting the
 * Pages selector to `Selected` (when >1 thumbnails are selected) or `All Pages`.
 */
export function prepareApplyToPagesDraft(opts: {
  draft: ScaleDraft;
  docId?: string;
  page: number;
  numPages?: number;
  pageCal?: Calibration;
  presetMatched: boolean;
  yPresetMatched?: boolean;
  pendingDisplayUnit?: LengthUnit;
  selectedPages?: number[];
}): ScaleDraft {
  const { draft, page, pageCal, presetMatched, yPresetMatched, pendingDisplayUnit } = opts;
  const selectedPages = normalizeSelectedPages(opts.selectedPages, opts.numPages);
  const unmatchedActiveCal =
    draft.mode === "preset" &&
    !!pageCal &&
    (!presetMatched || (draft.separateY && yPresetMatched === false && !!pageCal.yScale));
  const mode: "preset" | "custom" = unmatchedActiveCal ? "custom" : draft.mode;
  return {
    ...draft,
    docId: opts.docId ?? draft.docId,
    page,
    mode,
    displayUnit: pendingDisplayUnit ?? draft.displayUnit,
    selectedPages,
    pageRangeKind: selectedPages.length > 1 ? "selected" : "all",
    customPages: `${page + 1}`,
    calibratingAxis: undefined,
    focusAxis: undefined,
    title: "Apply Scale to Pages",
  };
}
