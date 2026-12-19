/**
 * Pure draft & resolution logic for AEC-style Tool Set Scale
 * (Dynamic Tool Set Scaler). Reuses `core/scales.ts` math so Preset, Custom,
 * and two-point Calibrate produce identical ratios to Set Page Scale.
 */
import type { LengthUnit, PaperUnit, Preferences, ScalePreset, ToolScale } from "../types";
import {
  defaultPresetKeyForPrefs,
  formatAxisLabel,
  formatPaperValue,
  isMetricUnit,
  matchAxisPreset,
  paperToPts,
  parseScaleNumber,
  resolvePresetKey,
} from "./scales";

export interface ToolSetScaleDraft {
  setId: string;
  setName: string;
  mode: "preset" | "custom";
  presetKey: string;
  paper: string;
  paperUnit: PaperUnit;
  real: string;
  realUnit: LengthUnit;
  /** Exact PDF points from two-point Calibrate (preserved while `paper === measuredPaperText`). */
  measuredPts?: number;
  measuredPaperText?: string;
  /** Focus the real-world input after returning from two-point Calibrate. */
  focusReal?: boolean;
  /** Document ID being calibrated against when the dialog stepped aside for Calibrate. */
  calibratingDocId?: string;
}

function trimZeros(s: string): string {
  return s.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}

/** Build initial draft state for the Tool Set Scale dialog from the set's current scale (if any). */
export function createToolSetScaleDraft(opts: {
  setId: string;
  setName: string;
  scale?: ToolScale;
  customPresets: ScalePreset[];
  prefs: Preferences;
  initialMode?: "preset" | "custom";
}): ToolSetScaleDraft {
  const { setId, setName, scale, customPresets, prefs } = opts;
  const fallbackKey = defaultPresetKeyForPrefs(prefs);
  const metricPref = isMetricUnit(prefs.defaultUnit);
  const defaultPaperUnit: PaperUnit = metricPref ? "mm" : "in";
  const defaultRealUnit: LengthUnit = prefs.defaultUnit === "ft-in" ? "ft-in" : prefs.defaultUnit;

  const matchedKey = scale ? matchAxisPreset(scale, customPresets) : null;
  const mode: "preset" | "custom" = opts.initialMode ?? (scale ? (matchedKey ? "preset" : "custom") : "preset");

  const paperUnit: PaperUnit = scale ? (isMetricUnit(scale.unit) ? "mm" : "in") : defaultPaperUnit;
  const paper = scale ? formatPaperValue(scale.pdfDistance, paperUnit) : "1";
  const real = scale ? trimZeros(scale.realDistance.toFixed(4)) : metricPref ? "20" : "10";
  const realUnit: LengthUnit = scale?.unit ?? defaultRealUnit;

  return {
    setId,
    setName,
    mode,
    presetKey: matchedKey ?? fallbackKey,
    paper,
    paperUnit,
    real,
    realUnit,
    measuredPts: scale && !matchedKey ? scale.pdfDistance : undefined,
    measuredPaperText: scale && !matchedKey ? paper : undefined,
  };
}

/** Switch between Preset and Custom tabs while preserving user intent. */
export function switchToolSetScaleMode(
  draft: ToolSetScaleDraft,
  nextMode: "preset" | "custom",
  customPresets: ScalePreset[],
): ToolSetScaleDraft {
  if (draft.mode === nextMode) return draft;
  if (nextMode === "custom") {
    const hasCal = draft.measuredPts != null && draft.paper === draft.measuredPaperText;
    const p = resolvePresetKey(draft.presetKey, customPresets);
    if (!hasCal && p) {
      const pu: PaperUnit = isMetricUnit(p.unit) ? "mm" : "in";
      return {
        ...draft,
        mode: "custom",
        paperUnit: pu,
        paper: formatPaperValue(p.pdfDistance, pu),
        real: trimZeros(p.realDistance.toFixed(4)),
        realUnit: p.displayUnit === "ft-in" ? "ft-in" : p.unit,
        measuredPts: undefined,
        measuredPaperText: undefined,
      };
    }
    return { ...draft, mode: "custom" };
  }
  const resolved = resolveToolSetScaleDraft(draft, customPresets);
  if (typeof resolved !== "string") {
    const matched = matchAxisPreset(resolved, customPresets);
    if (matched) return { ...draft, mode: "preset", presetKey: matched };
  }
  return { ...draft, mode: "preset" };
}

/** Populate a `ToolSetScaleDraft` with the paper length of a newly drawn two-point Calibrate line. */
export function applyCalibratedLineToToolSetDraft(draft: ToolSetScaleDraft, lenPts: number): ToolSetScaleDraft {
  const paperText = formatPaperValue(lenPts, draft.paperUnit);
  return {
    ...draft,
    mode: "custom",
    paper: paperText,
    measuredPts: lenPts,
    measuredPaperText: paperText,
    focusReal: true,
    calibratingDocId: undefined,
  };
}

/** Validate and resolve a `ToolSetScaleDraft` into a `ToolScale`, or return a human-readable error. */
export function resolveToolSetScaleDraft(
  draft: ToolSetScaleDraft,
  customPresets: ScalePreset[],
): ToolScale | string {
  if (draft.mode === "preset") {
    const p = resolvePresetKey(draft.presetKey, customPresets);
    if (!p) return "Choose a preset scale";
    return {
      label: p.yScale ? formatAxisLabel(p.pdfDistance, p.realDistance, p.unit) : p.label,
      pdfDistance: p.pdfDistance,
      realDistance: p.realDistance,
      unit: p.unit,
    };
  }

  const useExact = draft.measuredPts != null && draft.measuredPts > 0 && draft.paper === draft.measuredPaperText;
  const paperVal = parseScaleNumber(draft.paper, false, draft.paperUnit === "in");
  const pdfDistance = useExact ? draft.measuredPts! : paperToPts(paperVal, draft.paperUnit);
  const realDistance = parseScaleNumber(
    draft.real,
    draft.realUnit === "ft" || draft.realUnit === "ft-in",
    draft.realUnit === "in",
  );
  if (!(pdfDistance > 0) || !Number.isFinite(pdfDistance)) return "Enter a paper distance greater than zero";
  if (!(realDistance > 0) || !Number.isFinite(realDistance)) return "Enter a real-world distance greater than zero";

  const label = formatAxisLabel(pdfDistance, realDistance, draft.realUnit, {
    paperText: draft.paper,
    paperUnit: draft.paperUnit,
    realText: draft.real,
    calibrated: useExact,
  });

  return {
    label,
    pdfDistance,
    realDistance,
    unit: draft.realUnit,
  };
}
