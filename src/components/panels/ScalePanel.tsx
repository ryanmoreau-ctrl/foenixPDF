import React, { useEffect, useRef, useState } from "react";
import { useAppStore, type ToolId } from "../../store/appStore";
import { useDocStore } from "../../store/docStore";
import { calibrationForPage, GROUPED_SCALE_PRESETS, resolveSketchUnit } from "../../core/measure";
import {
  parseSketchScaleValue,
  sanitizeSketchUnit,
  SKETCH_TOOLS,
  SKETCH_UNITS,
  sketchDimsTarget,
  sketchEffectiveScale,
  sketchScaleValue,
} from "../../core/sketch";
import {
  activeCalibrationAxis,
  applyPageScale,
  clearPageScale,
  combinedScaleLabel,
  companionUnitsFor,
  createScaleDraft,
  defaultPresetKeyForPrefs,
  fallbackDeletedPreset,
  formatAxisLabel,
  formatPaperValue,
  matchAxisPreset,
  matchCalibrationPreset,
  PAPER_UNITS,
  prepareApplyToPagesDraft,
  REAL_SCALE_UNITS,
  resolveDraftScale,
  resolvePresetKey,
  suggestedDisplayUnit,
  switchDraftMode,
  toggleSeparateY,
  type ResolvedScale,
  type ScaleDraft,
} from "../../core/scales";
import { deleteViewports, draftFor, patchViewport } from "../../core/viewports";
import { navigate } from "../Viewport";
import { askConfirm } from "../../core/ask";
import type { Calibration, LengthUnit, PaperUnit } from "../../types";
import type { OpenDoc } from "../../store/docStore";
import { Icon } from "../Toolbar";
import { Section } from "./Section";
import { MeasurementUnits } from "../Dialogs";
import { openSetScaleDialog, PrecisionSelect, PresetSelect, startPageCalibration } from "../SetScaleDialog";

const MEASURE_TOOLS: { id: ToolId; label: string; title: string }[] = [
  { id: "measure-length", label: "Length", title: "Measure one distance — click the start, click the end (Shift locks to horizontal/vertical) (M)" },
  { id: "measure-polylength", label: "Polyline Length", title: "Measure a run of segments — click each point, Enter or double-click to finish" },
  { id: "measure-area", label: "Area", title: "Measure an enclosed area" },
  { id: "measure-perimeter", label: "Perimeter", title: "Measure the perimeter of a closed shape" },
  { id: "measure-volume", label: "Volume", title: "Measure area × depth" },
  { id: "measure-count", label: "Count", title: "Count items with numbered markers" },
  { id: "measure-angle", label: "Angle", title: "Measure an angle between two legs" },
  { id: "measure-radius", label: "Radius", title: "Measure a radius" },
  { id: "dynamic-fill", label: "Dynamic Fill", title: "Flood-fill a bounded region and measure it" },
];

/**
 * Everything scale-related in one dockable panel: AEC-style Page Scale
 * (Preset | Custom, Calibrate, Precision, Separate Y Scale, Apply Scale to Pages),
 * Viewports, Measure tools, Units, and Sketch to Scale.
 */
export function ScalePanel() {
  const tool = useAppStore((s) => s.tool);
  const sketchMode = useAppStore((s) => s.sketchMode);
  const setTool = useAppStore((s) => s.setTool);
  const selectSketchTool = useAppStore((s) => s.selectSketchTool);
  const sketchScale = useAppStore((s) => s.sketchScale);
  const setSketchScale = useAppStore((s) => s.setSketchScale);
  const sketchUnit = useAppStore((s) => s.sketchUnit);
  const setSketchUnit = useAppStore((s) => s.setSketchUnit);
  const openDialog = useAppStore((s) => s.openDialog);
  const prefs = useAppStore((s) => s.preferences);
  const customScalePresets = useAppStore((s) => s.customScalePresets);
  const paneDocId = useAppStore((s) => s.panes[s.activePane]?.docId ?? null);
  const panePage = useAppStore((s) => s.panes[s.activePane]?.currentPage ?? 0);
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const selection = useDocStore((s) => s.selection);

  if (!doc) return <div className="panel-empty">Open a document to set its scale</div>;

  const page = paneDocId === doc.id ? panePage : doc.currentPage;
  const pageCal = calibrationForPage(doc.calibrations, page);
  const autoUnit = resolveSketchUnit("auto", prefs);
  const resolved = resolveSketchUnit(sketchUnit, prefs);
  const { label: effectiveScaleLabel, uncalibrated } = sketchEffectiveScale(sketchScale, pageCal, customScalePresets);

  // a single unlocked sketch-type shape selected → its dimensions can be retyped
  const dimsTarget = sketchDimsTarget(doc.markups, selection);

  return (
    <div className="scale-panel">
      <Section id="scale:page" title="Page scale">
        <PageScaleSection doc={doc} page={page} pageCal={pageCal} />
      </Section>

      <Section id="scale:viewports" title="Viewports">
        <ViewportList doc={doc} page={page} />
      </Section>

      <Section id="scale:measure" title="Measure">
        <div className="scale-tools">
          {MEASURE_TOOLS.map((t) => (
            <button
              key={t.id}
              className={`scale-tool ${!sketchMode && tool === t.id ? "active" : ""}`}
              title={t.title}
              onClick={() => setTool(tool === t.id && !sketchMode ? "select" : t.id)}
            >
              <Icon name={t.id} />
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      </Section>

      <Section id="scale:units" title="Units">
        <div className="scale-units-wrap">
          <MeasurementUnits />
        </div>
      </Section>

      <Section id="scale:sketch" title="Sketch to scale">
        <div className="scale-tools">
          {SKETCH_TOOLS.map((t) => (
            <button
              key={t.id}
              className={`scale-tool ${sketchMode && tool === t.id ? "active" : ""}`}
              title={t.title}
              onClick={() => selectSketchTool(t.id)}
            >
              <Icon name={t.icon} />
              <span>{t.label}</span>
            </button>
          ))}
        </div>

        <label className="prop-row">
          <span className="prop-label">Scale</span>
          <select
            value={sketchScaleValue(sketchScale, customScalePresets)}
            title="Scale used to convert the dimensions you type into page geometry"
            onChange={(e) => setSketchScale(parseSketchScaleValue(e.target.value, customScalePresets))}
          >
            <option value="page">Page calibration</option>
            <option value="raw">Raw (1 unit = 1 pt)</option>
            {customScalePresets.length > 0 && (
              <optgroup label="Custom Presets">
                {customScalePresets.map((p) => (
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
        </label>
        <label className="prop-row">
          <span className="prop-label">Unit</span>
          <select value={sanitizeSketchUnit(sketchUnit)} onChange={(e) => setSketchUnit(sanitizeSketchUnit(e.target.value))} title="Unit the dimensions you type are in">
            <option value="auto">Same as measurements ({autoUnit})</option>
            {SKETCH_UNITS.map((u) => (
              <option key={u.id} value={u.id}>
                {u.label}
              </option>
            ))}
          </select>
        </label>
        <div className={`scale-effective ${uncalibrated ? "warn" : ""}`}>
          {uncalibrated ? "⚠ " : ""}Drawing at: {effectiveScaleLabel} · typing in {resolved}
        </div>

        <button
          className="mini-btn"
          style={{ margin: "8px 10px 0", alignSelf: "flex-start" }}
          disabled={!dimsTarget}
          title="Retype the exact dimensions of the selected shape"
          onClick={() => dimsTarget && openDialog("sketchDims", { markupId: dimsTarget.id })}
        >
          Edit dimensions…
        </button>

        <div className="scale-hint">
          {sketchMode
            ? "Click a start point on the page — a dimension box appears at the cursor. Type the real size and press Enter."
            : "Pick a sketch tool above, then click a start point on the page."}
        </div>
      </Section>
    </div>
  );
}

/**
 * AEC PDF Measurements panel → Page Scale section.
 * Lets the user pick a Preset, type a Custom scale, Calibrate, toggle Separate Y Scale,
 * adjust Precision, save + Add Preset, or open Apply Scale to Pages…
 */
function PageScaleSection({ doc, page, pageCal }: { doc: OpenDoc; page: number; pageCal?: Calibration }) {
  const tool = useAppStore((s) => s.tool);
  const scaleDraft = useAppStore((s) => s.scaleDraft);
  const viewportDraft = useAppStore((s) => s.viewportDraft);
  const dialog = useAppStore((s) => s.dialog);
  const prefs = useAppStore((s) => s.preferences);
  const setPrefs = useAppStore((s) => s.setPreferences);
  const customPresets = useAppStore((s) => s.customScalePresets);
  const addScalePreset = useAppStore((s) => s.addScalePreset);
  const deleteScalePreset = useAppStore((s) => s.deleteScalePreset);
  const updateDoc = useDocStore((s) => s.updateDoc);

  const pageSpecific = doc.calibrations.some((c) => c.page === page && !c.viewport);

  const buildDraft = (): ScaleDraft =>
    createScaleDraft({
      docId: doc.id,
      page,
      cal: pageCal,
      customPresets,
      prefs,
    });

  const [draft, setDraft] = useState<ScaleDraft>(buildDraft);
  const [presetMatched, setPresetMatched] = useState<boolean>(() => !!pageCal && draft.mode === "preset");
  const [yPresetMatched, setYPresetMatched] = useState<boolean>(() => !!pageCal?.yScale && draft.mode === "preset");
  const prevSheetRef = useRef(`${doc.id}:${page}`);
  /** Suggested display unit from an explicit real-unit pick on the Custom tab (undefined = keep current prefs.defaultUnit). */
  const [pendingDisplayUnit, setPendingDisplayUnit] = useState<LengthUnit | undefined>(undefined);

  // Keep panel controls in sync whenever the active document, page, or page's scale geometry changes.
  // Deliberately omits precision-only changes so adjusting Precision doesn't discard unapplied Custom edits.
  // When staying on the same page while editing on the Custom tab, do not unexpectedly bounce back to Preset.
  useEffect(() => {
    const sheetKey = `${doc.id}:${page}`;
    const sameSheet = prevSheetRef.current === sheetKey;
    prevSheetRef.current = sheetKey;
    const next = createScaleDraft({
      docId: doc.id,
      page,
      cal: pageCal,
      customPresets: useAppStore.getState().customScalePresets,
      prefs: useAppStore.getState().preferences,
    });
    setDraft((prev) =>
      sameSheet && prev.mode === "custom"
        ? { ...next, mode: "custom", separateY: !!pageCal?.yScale }
        : next,
    );
    setPresetMatched(!!pageCal && next.mode === "preset");
    setYPresetMatched(!!pageCal?.yScale && next.mode === "preset");
    setPendingDisplayUnit(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    doc.id,
    page,
    pageCal?.label,
    pageCal?.pdfDistance,
    pageCal?.realDistance,
    pageCal?.unit,
    pageCal?.yScale?.label,
    pageCal?.yScale?.pdfDistance,
    pageCal?.yScale?.realDistance,
    pageCal?.yScale?.unit,
  ]);

  // Keep displayUnit & un-overridden precision synced with live Preferences (e.g. edited in Units below).
  useEffect(() => {
    setDraft((prev) => ({
      ...prev,
      displayUnit: prefs.defaultUnit,
      decimalPrecision: Math.max(0, Math.min(4, pageCal?.precision ?? prefs.precision)),
      fractionPrecision: pageCal?.fractionPrecision ?? prefs.fractionPrecision,
    }));
  }, [prefs.defaultUnit, prefs.precision, prefs.fractionPrecision, pageCal?.precision, pageCal?.fractionPrecision]);

  // If a custom preset referenced by this panel draft was deleted (here or in SetScaleDialog),
  // fall back to a valid built-in preset so neither <PresetSelect> stays bound to a missing key.
  useEffect(() => {
    const xMissing = draft.presetKey.startsWith("custom:") && !resolvePresetKey(draft.presetKey, customPresets);
    const yMissing = draft.yPresetKey.startsWith("custom:") && !resolvePresetKey(draft.yPresetKey, customPresets);
    if (!xMissing && !yMissing) return;
    const fallback = defaultPresetKeyForPrefs(prefs);
    const revealSeparateY = xMissing && !draft.separateY && !!pageCal?.yScale;
    setDraft((d) => ({
      ...d,
      ...(xMissing ? { presetKey: fallback } : {}),
      ...(yMissing ? { yPresetKey: fallback } : {}),
      ...(revealSeparateY ? { separateY: true } : {}),
    }));
    if (xMissing) setPresetMatched(false);
    if (yMissing || revealSeparateY) setYPresetMatched(false);
  }, [customPresets, draft.presetKey, draft.yPresetKey, draft.separateY, pageCal?.yScale, prefs]);

  const commitResolved = (res: ResolvedScale, next: ScaleDraft, statusPrefix = "Scale set", nextDisplayUnit?: LengthUnit) => {
    const effectiveDisplayUnit = nextDisplayUnit ?? prefs.defaultUnit;
    const { calibrations } = applyPageScale(
      doc.calibrations,
      doc.numPages,
      { kind: "current", page, selectedPages: [], customText: "" },
      res,
    );
    updateDoc(doc.id, { calibrations, dirty: true });
    const prefPatch = {
      ...(nextDisplayUnit ? companionUnitsFor(nextDisplayUnit, prefs) : {}),
      ...(effectiveDisplayUnit === "ft-in"
        ? { fractionPrecision: next.fractionPrecision }
        : { precision: next.decimalPrecision }),
    };
    if (Object.keys(prefPatch).length > 0) setPrefs(prefPatch);
    setPendingDisplayUnit(undefined);
    useAppStore.getState().setStatus(`${statusPrefix}: ${res.label} (page ${page + 1})`);
    return true;
  };

  const commitDraft = (next: ScaleDraft, statusPrefix = "Scale set", nextDisplayUnit?: LengthUnit) => {
    const effectiveDisplayUnit = nextDisplayUnit ?? prefs.defaultUnit;
    const effectiveDraft: ScaleDraft = { ...next, displayUnit: effectiveDisplayUnit };
    const res = resolveDraftScale(effectiveDraft, customPresets);
    if (typeof res === "string") return false;
    return commitResolved(res, effectiveDraft, statusPrefix, nextDisplayUnit);
  };

  const onPresetChange = (key: string, axis: "x" | "y") => {
    if (!key) return;
    const p = resolvePresetKey(key, customPresets);
    let next: ScaleDraft = axis === "x" ? { ...draft, mode: "preset", presetKey: key } : { ...draft, mode: "preset", yPresetKey: key };
    let nextDisplayUnit: LengthUnit | undefined;
    if (axis === "x" && p) {
      const suggested = suggestedDisplayUnit(p.unit, p.displayUnit, prefs.defaultUnit);
      if (suggested !== prefs.defaultUnit) nextDisplayUnit = suggested;
      next = {
        ...next,
        displayUnit: suggested,
        ...(p.precision !== undefined ? { decimalPrecision: p.precision } : {}),
        ...(p.fractionPrecision !== undefined ? { fractionPrecision: p.fractionPrecision } : {}),
      };
    }
    const effectiveDisplayUnit = nextDisplayUnit ?? prefs.defaultUnit;
    const precisionFields =
      effectiveDisplayUnit === "ft-in"
        ? { fractionPrecision: next.fractionPrecision }
        : { precision: next.decimalPrecision };

    // If the opposite axis holds a custom (unmatched) page calibration, preserve it
    // instead of silently overwriting it with an unselected fallback preset.
    if (axis === "x" && p && next.separateY && !yPresetMatched && pageCal?.yScale) {
      const xBaseLabel = p.yScale ? formatAxisLabel(p.pdfDistance, p.realDistance, p.unit) : p.label;
      setDraft(next);
      setPresetMatched(true);
      commitResolved(
        {
          label: combinedScaleLabel(xBaseLabel, pageCal.yScale.label),
          pdfDistance: p.pdfDistance,
          realDistance: p.realDistance,
          unit: p.unit,
          yScale: pageCal.yScale,
          ...precisionFields,
        },
        next,
        "Scale set",
        nextDisplayUnit,
      );
      return;
    }
    if (axis === "y" && p && !presetMatched && pageCal) {
      const xBaseLabel = pageCal.yScale
        ? formatAxisLabel(pageCal.pdfDistance, pageCal.realDistance, pageCal.unit)
        : pageCal.label;
      const yBaseLabel = p.yScale ? formatAxisLabel(p.pdfDistance, p.realDistance, p.unit) : p.label;
      setDraft(next);
      setYPresetMatched(true);
      commitResolved(
        {
          label: combinedScaleLabel(xBaseLabel, yBaseLabel),
          pdfDistance: pageCal.pdfDistance,
          realDistance: pageCal.realDistance,
          unit: pageCal.unit,
          yScale: {
            label: yBaseLabel,
            pdfDistance: p.pdfDistance,
            realDistance: p.realDistance,
            unit: p.unit,
          },
          ...precisionFields,
        },
        next,
        "Scale set",
      );
      return;
    }

    setDraft(next);
    setPresetMatched(true);
    if (next.separateY) setYPresetMatched(true);
    commitDraft(next, "Scale set", nextDisplayUnit);
  };

  const onToggleSeparateY = (checked: boolean) => {
    const next = toggleSeparateY(draft, checked, customPresets);
    setDraft(next);
    if (next.mode === "preset" && pageCal && presetMatched) {
      if (checked) setYPresetMatched(true);
      commitDraft(next);
    } else if (next.mode === "custom" && !checked && pageCal?.yScale) {
      commitDraft(next);
    }
  };

  const onSelectPresetTab = () => {
    if (draft.mode === "preset") return;
    if (!pageCal) {
      setPresetMatched(false);
      setYPresetMatched(false);
      setDraft((d) => ({ ...d, mode: "preset" }));
      return;
    }
    const m = matchCalibrationPreset(pageCal, customPresets);
    if (m) {
      setPresetMatched(true);
      setYPresetMatched(!!m.yKey);
      setDraft((d) => ({
        ...d,
        mode: "preset",
        presetKey: m.xKey,
        ...(m.yKey ? { yPresetKey: m.yKey } : {}),
        ...(m.combinedCustom ? { separateY: false } : {}),
      }));
      return;
    }
    const xKey = matchAxisPreset(pageCal, customPresets);
    const yKey = pageCal.yScale ? matchAxisPreset(pageCal.yScale, customPresets) : null;
    setPresetMatched(!!xKey);
    setYPresetMatched(!!yKey);
    setDraft((d) => ({
      ...d,
      mode: "preset",
      ...(xKey ? { presetKey: xKey } : {}),
      ...(yKey ? { yPresetKey: yKey } : {}),
    }));
  };

  const onSelectCustomTab = () => {
    setDraft((d) => {
      if (d.mode === "custom") return d;
      if (!presetMatched && (!d.separateY || !yPresetMatched)) {
        return { ...d, mode: "custom" };
      }
      const switched = switchDraftMode(d, "custom", customPresets);
      return {
        ...switched,
        ...(!presetMatched
          ? {
              paper: d.paper,
              paperUnit: d.paperUnit,
              real: d.real,
              realUnit: d.realUnit,
              measuredPts: d.measuredPts,
              measuredPaperText: d.measuredPaperText,
            }
          : {}),
        ...(d.separateY && !yPresetMatched
          ? {
              yPaper: d.yPaper,
              yPaperUnit: d.yPaperUnit,
              yReal: d.yReal,
              yRealUnit: d.yRealUnit,
              yMeasuredPts: d.yMeasuredPts,
              yMeasuredPaperText: d.yMeasuredPaperText,
            }
          : {}),
      };
    });
  };

  const onPrecisionChange = (dp?: number, denom?: number) => {
    const next: ScaleDraft = {
      ...draft,
      ...(dp !== undefined ? { decimalPrecision: dp } : {}),
      ...(denom !== undefined ? { fractionPrecision: denom } : {}),
    };
    setDraft(next);
    if (dp !== undefined) setPrefs({ precision: dp });
    if (denom !== undefined) setPrefs({ fractionPrecision: denom });
    if (pageCal) {
      // Update precision on current page's scale directly, keeping any other precision field intact.
      const updated = {
        label: pageCal.label,
        pdfDistance: pageCal.pdfDistance,
        realDistance: pageCal.realDistance,
        unit: pageCal.unit,
        ...(pageCal.yScale ? { yScale: pageCal.yScale } : {}),
        ...(pageCal.precision !== undefined ? { precision: pageCal.precision } : {}),
        ...(pageCal.fractionPrecision !== undefined ? { fractionPrecision: pageCal.fractionPrecision } : {}),
        ...(dp !== undefined ? { precision: dp } : { fractionPrecision: denom }),
      };
      const { calibrations } = applyPageScale(
        doc.calibrations,
        doc.numPages,
        { kind: "current", page, selectedPages: [], customText: "" },
        updated,
      );
      updateDoc(doc.id, { calibrations, dirty: true });
    }
  };

  const onClearPage = () => {
    const { calibrations } = clearPageScale(doc.calibrations, doc.numPages, {
      kind: "current",
      page,
      selectedPages: [],
      customText: "",
    });
    updateDoc(doc.id, { calibrations, dirty: true });
    useAppStore.getState().setStatus(`Scale cleared on page ${page + 1}`);
  };

  const deleteCustomPreset = (key: string) => {
    if (!key.startsWith("custom:")) return;
    const wasCombined = !!resolvePresetKey(key, customPresets)?.yScale;
    const id = key.slice("custom:".length);
    deleteScalePreset(id);
    const { draft: next, xReset, yReset } = fallbackDeletedPreset(draft, key, prefs);
    const revealSeparateY = xReset && !next.separateY && (wasCombined || !!pageCal?.yScale);
    setDraft(revealSeparateY ? { ...next, separateY: true } : next);
    if (xReset) setPresetMatched(false);
    if (yReset || revealSeparateY) setYPresetMatched(false);
  };

  const openApplyToPages = () => {
    const app = useAppStore.getState();
    const thumbSel =
      app.thumbSelection.docId === doc.id && app.thumbSelection.pages.length > 0 ? app.thumbSelection.pages : [];
    const nextDraft = prepareApplyToPagesDraft({
      draft,
      docId: doc.id,
      page,
      numPages: doc.numPages,
      pageCal,
      presetMatched,
      yPresetMatched,
      pendingDisplayUnit,
      selectedPages: thumbSel,
    });
    openSetScaleDialog({ draft: nextDraft });
  };

  const panelDraftForCalibration = (): ScaleDraft => {
    const unmatchedActiveCal =
      draft.mode === "preset" &&
      !!pageCal &&
      (!presetMatched || (draft.separateY && !yPresetMatched && !!pageCal.yScale));
    return {
      ...draft,
      docId: doc.id,
      page,
      mode: unmatchedActiveCal ? "custom" : draft.mode,
      displayUnit: pendingDisplayUnit ?? draft.displayUnit,
    };
  };

  const resolvedCustom =
    draft.mode === "custom"
      ? resolveDraftScale({ ...draft, displayUnit: pendingDisplayUnit ?? prefs.defaultUnit }, customPresets)
      : null;
  const customDirty =
    resolvedCustom != null &&
    typeof resolvedCustom !== "string" &&
    (!pageCal ||
      Math.abs(resolvedCustom.pdfDistance - pageCal.pdfDistance) > 1e-4 ||
      Math.abs(resolvedCustom.realDistance - pageCal.realDistance) > 1e-6 ||
      resolvedCustom.unit !== pageCal.unit ||
      resolvedCustom.label !== pageCal.label ||
      !!resolvedCustom.yScale !== !!pageCal.yScale ||
      (resolvedCustom.yScale &&
        pageCal.yScale &&
        (Math.abs(resolvedCustom.yScale.pdfDistance - pageCal.yScale.pdfDistance) > 1e-4 ||
          Math.abs(resolvedCustom.yScale.realDistance - pageCal.yScale.realDistance) > 1e-6 ||
          resolvedCustom.yScale.unit !== pageCal.yScale.unit)));
  const yShowPlaceholder = !yPresetMatched && !!pageCal?.yScale;
  const xIsCustom =
    presetMatched && draft.presetKey.startsWith("custom:") && !!resolvePresetKey(draft.presetKey, customPresets);
  const yIsCustom =
    !yShowPlaceholder && draft.yPresetKey.startsWith("custom:") && !!resolvePresetKey(draft.yPresetKey, customPresets);
  const xHasMeasured = draft.measuredPts != null && draft.paper === draft.measuredPaperText;
  const yHasMeasured = draft.yMeasuredPts != null && draft.yPaper === draft.yMeasuredPaperText;
  const activeAxis = activeCalibrationAxis({ tool, docId: doc.id, dialog, viewportDraft, scaleDraft });
  const calibratingX = activeAxis === "x";
  const calibratingY = activeAxis === "y";

  return (
    <div className="ps-wrap">
      <div className="scale-readout">
        <b className={pageCal ? undefined : "ps-unset"}>{pageCal ? pageCal.label : "Scale Not Set"}</b>
        <span className="scale-current">
          {pageCal
            ? pageSpecific
              ? `page ${page + 1}`
              : "all pages (default)"
            : "pick a preset, enter custom, or calibrate"}
        </span>
      </div>

      {/* Inline AEC PDF tabs: Preset | Custom */}
      <div className="ss-tabs ps-tabs" role="tablist" aria-label="Page scale mode">
        <button
          type="button"
          role="tab"
          aria-selected={draft.mode === "preset"}
          className={`ss-tab ${draft.mode === "preset" ? "active" : ""}`}
          onClick={onSelectPresetTab}
        >
          Preset
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={draft.mode === "custom"}
          className={`ss-tab ${draft.mode === "custom" ? "active" : ""}`}
          onClick={onSelectCustomTab}
        >
          Custom
        </button>
      </div>

      {draft.mode === "preset" && (
        <div className="ps-body">
          <div className="ps-row">
            <span className="ps-label">{draft.separateY ? "X" : "Scale"}</span>
            <PresetSelect
              className="ps-grow"
              value={presetMatched ? draft.presetKey : ""}
              customPresets={customPresets}
              includeCombined={!draft.separateY}
              placeholderOption={pageCal ? `Custom (${pageCal.label})` : "Scale Not Set…"}
              onChange={(k) => onPresetChange(k, "x")}
              ariaLabel="Page scale preset"
            />
            {xIsCustom && (
              <button
                type="button"
                className="mini-btn ss-icon-btn"
                title="Delete this saved preset"
                onClick={() => deleteCustomPreset(draft.presetKey)}
              >
                <Icon name="trash" size={12} />
              </button>
            )}
          </div>
          {draft.separateY && (
            <div className="ps-row">
              <span className="ps-label">Y</span>
              <PresetSelect
                className="ps-grow"
                value={yShowPlaceholder ? "" : draft.yPresetKey}
                customPresets={customPresets}
                includeCombined={false}
                placeholderOption={yShowPlaceholder ? `Custom (${pageCal!.yScale!.label})` : undefined}
                onChange={(k) => onPresetChange(k, "y")}
                ariaLabel="Y scale preset"
              />
              {yIsCustom && (
                <button
                  type="button"
                  className="mini-btn ss-icon-btn"
                  title="Delete this saved preset"
                  onClick={() => deleteCustomPreset(draft.yPresetKey)}
                >
                  <Icon name="trash" size={12} />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {draft.mode === "custom" && (
        <div
          className="ps-body"
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
              e.preventDefault();
              commitDraft(draft, "Scale set", pendingDisplayUnit);
            }
          }}
        >
          {draft.separateY && <div className="ps-sub-label">X Scale</div>}
          <div className="ps-eq">
            <input
              type="text"
              inputMode="decimal"
              className="ps-num"
              value={draft.paper}
              title="Paper length (decimals or fractions like 1/4)"
              aria-label="Paper distance"
              onChange={(e) => setDraft((d) => ({ ...d, paper: e.target.value }))}
            />
            <select
              className="ps-unit"
              value={draft.paperUnit}
              aria-label="Paper unit"
              onChange={(e) => {
                const nextUnit = e.target.value as PaperUnit;
                if (xHasMeasured && draft.measuredPts) {
                  const nextText = formatPaperValue(draft.measuredPts, nextUnit);
                  setDraft((d) => ({ ...d, paperUnit: nextUnit, paper: nextText, measuredPaperText: nextText }));
                } else {
                  setDraft((d) => ({ ...d, paperUnit: nextUnit }));
                }
              }}
            >
              {PAPER_UNITS.map((u) => (
                <option key={u.id} value={u.id}>{u.label}</option>
              ))}
            </select>
            <span>=</span>
            <input
              type="text"
              inputMode="decimal"
              className="ps-num"
              value={draft.real}
              title="Real-world length"
              aria-label="Real distance"
              onChange={(e) => setDraft((d) => ({ ...d, real: e.target.value }))}
            />
            <select
              className="ps-unit"
              value={draft.realUnit}
              aria-label="Real unit"
              onChange={(e) => {
                const nextReal = e.target.value as LengthUnit;
                const suggested = suggestedDisplayUnit(nextReal, nextReal === "ft-in" ? "ft-in" : undefined, prefs.defaultUnit);
                setPendingDisplayUnit(suggested !== prefs.defaultUnit ? suggested : undefined);
                setDraft((d) => ({
                  ...d,
                  realUnit: nextReal,
                  displayUnit: suggested,
                }));
              }}
            >
              {REAL_SCALE_UNITS.map((u) => (
                <option key={u.id} value={u.id}>{u.label}</option>
              ))}
            </select>
          </div>

          {draft.separateY && (
            <>
              <div className="ps-sub-label">Y Scale</div>
              <div className="ps-eq">
                <input
                  type="text"
                  inputMode="decimal"
                  className="ps-num"
                  value={draft.yPaper}
                  aria-label="Y paper distance"
                  onChange={(e) => setDraft((d) => ({ ...d, yPaper: e.target.value }))}
                />
                <select
                  className="ps-unit"
                  value={draft.yPaperUnit}
                  aria-label="Y paper unit"
                  onChange={(e) => {
                    const nextUnit = e.target.value as PaperUnit;
                    if (yHasMeasured && draft.yMeasuredPts) {
                      const nextText = formatPaperValue(draft.yMeasuredPts, nextUnit);
                      setDraft((d) => ({ ...d, yPaperUnit: nextUnit, yPaper: nextText, yMeasuredPaperText: nextText }));
                    } else {
                      setDraft((d) => ({ ...d, yPaperUnit: nextUnit }));
                    }
                  }}
                >
                  {PAPER_UNITS.map((u) => (
                    <option key={u.id} value={u.id}>{u.label}</option>
                  ))}
                </select>
                <span>=</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="ps-num"
                  value={draft.yReal}
                  aria-label="Y real distance"
                  onChange={(e) => setDraft((d) => ({ ...d, yReal: e.target.value }))}
                />
                <select
                  className="ps-unit"
                  value={draft.yRealUnit}
                  aria-label="Y real unit"
                  onChange={(e) => setDraft((d) => ({ ...d, yRealUnit: e.target.value as LengthUnit }))}
                >
                  {REAL_SCALE_UNITS.map((u) => (
                    <option key={u.id} value={u.id}>{u.label}</option>
                  ))}
                </select>
              </div>
            </>
          )}

          {typeof resolvedCustom === "string" ? (
            <div className="ps-err">{resolvedCustom}</div>
          ) : (
            resolvedCustom &&
            customDirty && (
              <div className="ps-preview">
                Preview: <b>{resolvedCustom.label}</b> (Enter or Apply)
              </div>
            )
          )}

          <div className="ps-actions">
            <button
              type="button"
              className={`mini-btn ${customDirty ? "ps-apply-dirty" : ""}`}
              disabled={!resolvedCustom || typeof resolvedCustom === "string"}
              onClick={() => commitDraft(draft, "Scale set", pendingDisplayUnit)}
            >
              Apply
            </button>
            <button
              type="button"
              className="mini-btn"
              disabled={!resolvedCustom || typeof resolvedCustom === "string"}
              title="Save this custom scale to your Presets list"
              onClick={() => {
                if (!resolvedCustom || typeof resolvedCustom === "string") return;
                const saved = addScalePreset({
                  label: resolvedCustom.label,
                  pdfDistance: resolvedCustom.pdfDistance,
                  realDistance: resolvedCustom.realDistance,
                  unit: resolvedCustom.unit,
                  ...(resolvedCustom.yScale ? { yScale: resolvedCustom.yScale } : {}),
                  ...(resolvedCustom.precision !== undefined ? { precision: resolvedCustom.precision } : {}),
                  ...(resolvedCustom.fractionPrecision !== undefined ? { fractionPrecision: resolvedCustom.fractionPrecision } : {}),
                });
                useAppStore.getState().setStatus(`Saved preset: ${saved.label}`);
              }}
            >
              + Add Preset
            </button>
          </div>
        </div>
      )}

      {/* Precision + Separate Y Scale */}
      <div className="ps-row">
        <span className="ps-label">Precision</span>
        <PrecisionSelect
          className="ps-grow"
          displayUnit={prefs.defaultUnit}
          decimalPrecision={draft.decimalPrecision}
          fractionPrecision={draft.fractionPrecision}
          onChangeDecimal={(dp) => onPrecisionChange(dp, undefined)}
          onChangeFraction={(denom) => onPrecisionChange(undefined, denom)}
        />
      </div>

      <label className="ss-check ps-check">
        <input
          type="checkbox"
          checked={draft.separateY}
          onChange={(e) => onToggleSeparateY(e.target.checked)}
        />
        <span>Separate Y Scale</span>
      </label>

      <div className="panel-toolbar wrap ps-toolbar">
        <button
          type="button"
          className={`mini-btn ${calibratingX ? "active" : ""}`}
          title="Click two points of a known distance on the drawing to calibrate the scale"
          onClick={() =>
            startPageCalibration({
              page,
              draft: panelDraftForCalibration(),
              axis: "x",
            })
          }
        >
          {draft.separateY ? "Calibrate X…" : "Calibrate…"}
        </button>
        {draft.separateY && (
          <button
            type="button"
            className={`mini-btn ${calibratingY ? "active" : ""}`}
            title="Click two vertical points of a known distance on the drawing to calibrate the Y scale"
            onClick={() =>
              startPageCalibration({
                page,
                draft: panelDraftForCalibration(),
                axis: "y",
              })
            }
          >
            Calibrate Y…
          </button>
        )}
        <button
          type="button"
          className="mini-btn"
          title="Apply scale to Current, All Pages, Selected, or a Custom page range"
          onClick={openApplyToPages}
        >
          Apply Scale to Pages…
        </button>
        {pageCal && (
          <button
            type="button"
            className="mini-btn"
            title="Clear the scale on this page"
            onClick={onClearPage}
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * AEC PDF Viewports list: every viewport in the document, with its name and
 * scale editable in place. Picking a row outlines it on its page and goes there.
 */
function ViewportList({ doc, page }: { doc: OpenDoc; page: number }) {
  const tool = useAppStore((s) => s.tool);
  const setTool = useAppStore((s) => s.setTool);
  const highlight = useAppStore((s) => s.highlightViewport);
  const setHighlight = useAppStore((s) => s.setHighlightViewport);
  const openDialog = useAppStore((s) => s.openDialog);
  const customPresets = useAppStore((s) => s.customScalePresets);
  const [clearOpen, setClearOpen] = React.useState(false);
  const viewports = doc.calibrations.filter((c) => c.viewport).sort((a, b) => a.page - b.page);
  const picked = viewports.find((v) => v.id === highlight);
  const onPage = viewports.filter((v) => v.page === page).length;

  const pick = (v: Calibration) => {
    setHighlight(v.id);
    if (v.page !== page) navigate(v.page);
  };

  const clear = async (scope: "page" | "all") => {
    setClearOpen(false);
    const n = scope === "page" ? onPage : viewports.length;
    if (!n) return;
    const ok = await askConfirm({
      title: scope === "page" ? "Clear All from Page" : "Clear All from Document",
      message: `Remove ${n} viewport${n === 1 ? "" : "s"} ${scope === "page" ? `from page ${page + 1}` : "from the document"}? Measurements inside them go back to the page scale.`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (ok) deleteViewports(doc.id, scope === "page" ? { page } : "all");
  };

  return (
    <>
      <div className="panel-toolbar wrap">
        <button
          className={`mini-btn ${tool === "viewport" ? "active" : ""}`}
          title="Drag a rectangle round a part of the drawing that has its own scale (Shift for a square)"
          onClick={() => setTool(tool === "viewport" ? "select" : "viewport")}
        >
          Add Viewport
        </button>
        <button className="mini-btn" disabled={!picked} title="Delete the viewport picked in the list" onClick={() => picked && deleteViewports(doc.id, { id: picked.id })}>
          Delete Viewport
        </button>
        <span className="vp-clear">
          <button className="mini-btn" disabled={!viewports.length} onClick={() => setClearOpen(!clearOpen)}>
            Clear All ▾
          </button>
          {clearOpen && (
            <span className="vp-clear-menu">
              <button className="mini-btn" disabled={!onPage} onClick={() => void clear("page")}>
                Clear All from Page
              </button>
              <button className="mini-btn" onClick={() => void clear("all")}>
                Clear All from Document
              </button>
            </span>
          )}
        </span>
      </div>
      {viewports.length === 0 ? (
        <div className="scale-hint" style={{ paddingTop: 0 }}>
          {tool === "viewport"
            ? "Drag a rectangle round the detail on the page."
            : "A viewport gives part of a sheet its own scale — a 1:20 detail on a 1:100 plan. Measurements that start inside it use its scale."}
        </div>
      ) : (
        <div className="vp-list">
          {viewports.map((v) => (
            <ViewportRow
              key={v.id}
              v={v}
              picked={v.id === highlight}
              customPresets={customPresets}
              onPick={() => pick(v)}
              onRename={(name) => patchViewport(doc.id, v.id, { name })}
              onScaleKey={(key) => {
                const p = resolvePresetKey(key, customPresets);
                if (!p) return;
                patchViewport(doc.id, v.id, {
                  label: p.label,
                  pdfDistance: p.pdfDistance,
                  realDistance: p.realDistance,
                  unit: p.unit,
                  yScale: p.yScale,
                });
              }}
              onMore={() => openDialog("viewport", draftFor(doc.id, v.page, v.viewport!, v))}
            />
          ))}
        </div>
      )}
    </>
  );
}

function ViewportRow({
  v,
  picked,
  customPresets,
  onPick,
  onRename,
  onScaleKey,
  onMore,
}: {
  v: Calibration;
  picked: boolean;
  customPresets: import("../../types").ScalePreset[];
  onPick: () => void;
  onRename: (name: string) => void;
  onScaleKey: (key: string) => void;
  onMore: () => void;
}) {
  const [name, setName] = React.useState(v.name ?? "");
  React.useEffect(() => setName(v.name ?? ""), [v.name]);
  const matched = matchCalibrationPreset(v, customPresets);
  const currentKey = matched && (!v.yScale || matched.combinedCustom) ? matched.xKey : "";

  const commit = () => {
    const n = name.trim();
    if (n && n !== v.name) onRename(n);
    else setName(v.name ?? "");
  };
  return (
    <div className={`vp-row ${picked ? "picked" : ""}`} onClick={onPick}>
      <input
        className="vp-name"
        value={name}
        title="Click to rename"
        onFocus={onPick}
        onChange={(e) => setName(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            setName(v.name ?? "");
            (e.target as HTMLInputElement).blur();
          }
        }}
      />
      <div onClick={(e) => e.stopPropagation()}>
        <PresetSelect
          className="vp-scale"
          value={currentKey}
          customPresets={customPresets}
          placeholderOption={!currentKey ? v.label : undefined}
          onChange={onScaleKey}
          title="The viewport's scale"
        />
      </div>
      <span className="vp-page" title="Page">
        p{v.page + 1}
      </span>
      <button
        className="mini-btn"
        title="More options — custom scale, calibrate, rename"
        onClick={(e) => {
          e.stopPropagation();
          onMore();
        }}
      >
        …
      </button>
    </div>
  );
}
