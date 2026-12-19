/**
 * Multiple-scale viewports — AEC PDF Measurements → Viewports.
 *
 * A viewport is a rectangle on one page drawn at its own scale: the 1:20 detail
 * in the corner of a 1:100 plan. It is a `Calibration` with a `viewport` box and
 * a `name`, kept in the document's list of scales beside the page scales, so it
 * is saved, reopened and carried across page moves exactly as they are.
 *
 * A measurement reads in the scale of the viewport its first point is in, and
 * in the page's scale everywhere else (`calibrationForMarkup` in measure.ts) —
 * so moving a measurement into or out of a viewport re-reads it, and changing a
 * viewport's scale updates every measurement inside it.
 *
 * Changing viewports is not an undo step, as setting a page scale is not one.
 */
import type { Calibration, LengthUnit, ScalePreset } from "../types";
import { useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { SCALE_PRESETS } from "./measure";
import { formatAxisLabel, matchCalibrationPreset, parseScaleNumber, resolvePresetKey } from "./scales";
import { uid } from "./id";

export type ViewportRect = { x: number; y: number; w: number; h: number };

/** How the Apply Scale to Viewport dialog is setting the scale. */
export type ViewportScaleMode = "preset" | "custom" | "calibrate";

/** Everything the dialog holds — kept while it is closed for a Calibrate line. */
export interface ViewportDraft {
  docId: string;
  page: number;
  rect: ViewportRect;
  /** The viewport being edited; absent for a new one. */
  id?: string;
  name: string;
  mode: ViewportScaleMode;
  presetIndex: number;
  /** Optional user-saved custom preset key (`"custom:<id>"`); takes precedence over `presetIndex`. */
  customPresetKey?: string;
  /** Preserves an existing viewport's Separate Y Scale when editing a custom non-preset viewport. */
  preservedYScale?: Calibration["yScale"];
  paper: string;
  paperUnit: "in" | "mm";
  real: string;
  realUnit: LengthUnit;
  /** Length of the Calibrate line, in points; absent until one is drawn. */
  measured?: number;
  calReal: string;
  calUnit: LengthUnit;
}

/** The dialog's starting answers for a new viewport, or for editing `cal`. */
export function draftFor(docId: string, page: number, rect: ViewportRect, cal?: Calibration, name = ""): ViewportDraft {
  const customPresets = useAppStore.getState().customScalePresets;
  const matched = cal ? matchCalibrationPreset(cal, customPresets) : null;
  const customPresetKey =
    matched && (!cal?.yScale || matched.combinedCustom) && matched.xKey.startsWith("custom:") ? matched.xKey : undefined;
  const preset =
    matched && !cal?.yScale && matched.xKey.startsWith("builtin:") ? Number(matched.xKey.slice("builtin:".length)) : -1;
  // paper in mm against a metric real length, in inches against an imperial one
  const inches = cal ? !METRIC.includes(cal.unit) : false;
  return {
    docId,
    page,
    rect,
    id: cal?.id,
    name: cal?.name ?? name,
    mode: cal && preset < 0 && !customPresetKey ? "custom" : "preset",
    // 1:20 is the commonest detail scale on a metric sheet
    presetIndex: preset >= 0 ? preset : Math.max(0, SCALE_PRESETS.findIndex((p) => p.label === "1:20")),
    customPresetKey,
    preservedYScale: cal && !customPresetKey ? cal.yScale : undefined,
    paper: cal ? String(round(inches ? cal.pdfDistance / 72 : (cal.pdfDistance * 25.4) / 72)) : "1",
    paperUnit: inches ? "in" : "mm",
    real: cal ? String(cal.realDistance) : "20",
    realUnit: cal?.unit ?? "mm",
    calReal: "1",
    calUnit: "m",
  };
}

const METRIC: LengthUnit[] = ["mm", "cm", "m"];

function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** "1:20" / "2:1" / `1" = 10'` — what the scale reads as, from a paper and a real length. */
export function ratioLabel(pdfDistance: number, realDistance: number, unit: LengthUnit): string {
  return formatAxisLabel(pdfDistance, realDistance, unit, { calibrated: true });
}

/** The scale the draft describes, or a reason it does not describe one yet. */
export function draftScale(
  d: ViewportDraft,
  customPresets: ScalePreset[] = [],
): { label: string; pdfDistance: number; realDistance: number; unit: LengthUnit; yScale?: Calibration["yScale"] } | string {
  if (d.mode === "preset") {
    if (d.customPresetKey) {
      const cp = resolvePresetKey(d.customPresetKey, customPresets);
      if (cp) {
        return {
          label: cp.label,
          pdfDistance: cp.pdfDistance,
          realDistance: cp.realDistance,
          unit: cp.unit,
          ...(cp.yScale ? { yScale: cp.yScale } : {}),
        };
      }
    }
    const p = SCALE_PRESETS[d.presetIndex];
    return p ? { label: p.label, pdfDistance: p.pdfDistance, realDistance: p.realDistance, unit: p.unit } : "Pick a scale";
  }
  if (d.mode === "custom") {
    const paper = parseScaleNumber(d.paper, false, d.paperUnit === "in");
    const real = parseScaleNumber(d.real, d.realUnit === "ft" || d.realUnit === "ft-in", d.realUnit === "in");
    const pdfDistance = d.paperUnit === "in" ? paper * 72 : (paper * 72) / 25.4;
    if (!(pdfDistance > 0) || !(real > 0)) return "Enter both lengths, greater than zero";
    const xLabel = formatAxisLabel(pdfDistance, real, d.realUnit, {
      paperText: d.paper,
      paperUnit: d.paperUnit,
      realText: d.real,
      calibrated: false,
    });
    const yScale = d.preservedYScale;
    const label = yScale ? `X: ${xLabel}, Y: ${yScale.label}` : xLabel;
    return { label, pdfDistance, realDistance: real, unit: d.realUnit, ...(yScale ? { yScale } : {}) };
  }
  const real = parseScaleNumber(d.calReal, d.calUnit === "ft" || d.calUnit === "ft-in", d.calUnit === "in");
  if (!d.measured) return "Click Calibrate, then click two points a known distance apart";
  if (!(real > 0)) return "Enter the real length of the line, greater than zero";
  return { label: ratioLabel(d.measured, real, d.calUnit), pdfDistance: d.measured, realDistance: real, unit: d.calUnit };
}

/** Write the draft into the document as a viewport — a new one, or over the one it edits. */
export function applyViewport(d: ViewportDraft): Calibration | null {
  const scale = draftScale(d, useAppStore.getState().customScalePresets);
  const store = useDocStore.getState();
  const doc = store.docs.find((x) => x.id === d.docId);
  if (typeof scale === "string" || !doc) return null;
  const cal: Calibration = { id: d.id ?? uid(), page: d.page, ...scale, viewport: d.rect, name: d.name.trim() };
  const exists = doc.calibrations.some((c) => c.id === cal.id);
  const calibrations = exists ? doc.calibrations.map((c) => (c.id === cal.id ? cal : c)) : [...doc.calibrations, cal];
  store.updateDoc(doc.id, { calibrations, dirty: true });
  useAppStore.getState().setStatus(`Viewport "${cal.name}" set to ${cal.label} on page ${d.page + 1}`);
  return cal;
}

/** Change one viewport in place — a rename, or a new scale picked from the list. */
export function patchViewport(docId: string, id: string, patch: Partial<Calibration>) {
  const store = useDocStore.getState();
  const doc = store.docs.find((x) => x.id === docId);
  if (!doc) return;
  store.updateDoc(doc.id, { calibrations: doc.calibrations.map((c) => (c.id === id ? { ...c, ...patch } : c)), dirty: true });
}

/** Remove viewports: one by id, every one on a page, or (page omitted) all of them. */
export function deleteViewports(docId: string, which: { id: string } | { page: number } | "all") {
  const store = useDocStore.getState();
  const doc = store.docs.find((x) => x.id === docId);
  if (!doc) return 0;
  const goes = (c: Calibration) =>
    !!c.viewport && (which === "all" || ("id" in which ? c.id === which.id : c.page === which.page));
  const n = doc.calibrations.filter(goes).length;
  if (n) store.updateDoc(doc.id, { calibrations: doc.calibrations.filter((c) => !goes(c)), dirty: true });
  const app = useAppStore.getState();
  if (app.highlightViewport && !useDocStore.getState().docs.find((x) => x.id === docId)?.calibrations.some((c) => c.id === app.highlightViewport)) {
    app.setHighlightViewport(null);
  }
  return n;
}
