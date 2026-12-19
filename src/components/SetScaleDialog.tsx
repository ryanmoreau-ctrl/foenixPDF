import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore, type ToolId } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { calibrationForPage, GROUPED_SCALE_PRESETS } from "../core/measure";
import {
  applyPageScale,
  clearPageScale,
  companionUnitsFor,
  createScaleDraft,
  DECIMAL_PRECISIONS,
  fallbackDeletedPreset,
  formatPaperValue,
  FRACTION_PRECISIONS,
  normalizeSelectedPages,
  PAPER_UNITS,
  prepareCalibrationDraft,
  ptsToPaper,
  REAL_SCALE_UNITS,
  resolveDraftScale,
  resolvePresetKey,
  resolveTargetPages,
  suggestedDisplayUnit,
  switchDraftMode,
  targetHasPageScale,
  toggleSeparateY,
  type PageRangeKind,
  type ScaleDraft,
} from "../core/scales";
import { LENGTH_UNITS, type LengthUnit, type PaperUnit, type ScalePreset } from "../types";
import { Modal } from "./Modal";
import { Icon } from "./Toolbar";
import { MeasurementUnits } from "./Dialogs";

/** Active page in the focused split (falls back to `doc.currentPage`). */
function activePageIndex(docCurrentPage: number): number {
  const app = useAppStore.getState();
  return app.panes[app.activePane]?.currentPage ?? docCurrentPage;
}

/**
 * Open the AEC-style Set Scale dialog for the active document.
 * Shared by Tools → Measure → Set Scale, the Status Bar scale button,
 * the Measurements panel's "Apply Scale to Pages", Thumbnails right-click,
 * Page right-click, and the unscaled-page measurement prompt.
 */
export function openSetScaleDialog(opts?: {
  page?: number;
  selectedPages?: number[];
  initialRange?: PageRangeKind;
  initialMode?: "preset" | "custom";
  returnTool?: ToolId;
  title?: string;
  draft?: ScaleDraft;
}) {
  const doc = useDocStore.getState().docs.find((d) => d.id === useDocStore.getState().activeId);
  if (!doc) return;
  const app = useAppStore.getState();
  if (opts?.draft) {
    const rawSelected =
      opts.selectedPages !== undefined
        ? opts.selectedPages
        : opts.draft.selectedPages.length > 0
          ? opts.draft.selectedPages
          : app.thumbSelection.docId === doc.id && app.thumbSelection.pages.length > 0
            ? app.thumbSelection.pages
            : [];
    const selectedPages = normalizeSelectedPages(rawSelected, doc.numPages);
    let pageRangeKind: PageRangeKind = opts.initialRange ?? opts.draft.pageRangeKind;
    if (pageRangeKind === "selected" && selectedPages.length === 0) pageRangeKind = "current";
    app.openDialog("setScale", {
      ...opts.draft,
      selectedPages,
      pageRangeKind,
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.returnTool !== undefined ? { returnTool: opts.returnTool } : {}),
    });
    return;
  }
  const page = opts?.page ?? activePageIndex(doc.currentPage);
  const cal = calibrationForPage(doc.calibrations, page);
  const thumbSel =
    opts?.selectedPages ??
    (app.thumbSelection.docId === doc.id && app.thumbSelection.pages.length > 0 ? app.thumbSelection.pages : []);
  const draft = createScaleDraft({
    docId: doc.id,
    page,
    cal,
    customPresets: app.customScalePresets,
    prefs: app.preferences,
    selectedPages: thumbSel,
    numPages: doc.numPages,
    initialRange: opts?.initialRange,
    initialMode: opts?.initialMode,
    returnTool: opts?.returnTool,
    title: opts?.title,
  });
  app.openDialog("setScale", draft);
}

/**
 * Start two-point calibration on the page, preserving a `ScaleDraft` so
 * finishing the line returns straight to the Set Scale dialog with the measured
 * paper length populated.
 */
export function startPageCalibration(opts?: {
  page?: number;
  axis?: "x" | "y";
  draft?: ScaleDraft;
  returnTool?: ToolId;
}) {
  const doc = useDocStore.getState().docs.find((d) => d.id === useDocStore.getState().activeId);
  if (!doc) return;
  const app = useAppStore.getState();
  const page = opts?.page ?? opts?.draft?.page ?? activePageIndex(doc.currentPage);
  const cal = calibrationForPage(doc.calibrations, page);
  const thumbSel =
    app.thumbSelection.docId === doc.id && app.thumbSelection.pages.length > 0 ? app.thumbSelection.pages : [];
  const base: ScaleDraft = opts?.draft
    ? {
        ...opts.draft,
        docId: doc.id,
        selectedPages: normalizeSelectedPages(
          opts.draft.selectedPages.length > 0 ? opts.draft.selectedPages : thumbSel,
          doc.numPages,
        ),
      }
    : createScaleDraft({
        docId: doc.id,
        page,
        cal,
        customPresets: app.customScalePresets,
        prefs: app.preferences,
        selectedPages: thumbSel,
        numPages: doc.numPages,
        initialMode: "custom",
        returnTool: opts?.returnTool,
      });
  const axis = opts?.axis ?? "x";
  app.setTool("calibrate");
  app.setViewportDraft(null);
  app.setToolSetScaleDraft(null);
  app.setScaleDraft(prepareCalibrationDraft(base, axis, app.customScalePresets));
  app.closeDialog();
  app.setStatus(
    axis === "y"
      ? "Calibrate Y scale: click two points of a known vertical distance · Shift locks angle · Esc cancels"
      : "Calibrate scale: click two points of a known distance on the drawing · Shift locks angle · Esc cancels",
  );
}

/**
 * Grouped preset `<select>` matching AEC PDF: user-saved custom presets
 * at the top, followed by Metric, Architectural, and Engineering built-ins.
 */
export function PresetSelect({
  value,
  customPresets,
  onChange,
  includeCombined = true,
  className,
  title,
  ariaLabel,
  placeholderOption,
}: {
  value: string;
  customPresets: ScalePreset[];
  onChange: (key: string) => void;
  /** When false (used for the Y-axis dropdown), skip saved custom presets that already carry a separate Y scale. */
  includeCombined?: boolean;
  className?: string;
  title?: string;
  ariaLabel?: string;
  placeholderOption?: string;
}) {
  const userList = includeCombined ? customPresets : customPresets.filter((p) => !p.yScale);
  return (
    <select
      className={className}
      value={value}
      title={title}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.value)}
    >
      {placeholderOption && (
        <option value="" disabled>
          {placeholderOption}
        </option>
      )}
      {userList.length > 0 && (
        <optgroup label="Custom Presets">
          {userList.map((p) => (
            <option key={p.id} value={`custom:${p.id}`}>
              {p.label}
            </option>
          ))}
        </optgroup>
      )}
      {GROUPED_SCALE_PRESETS.map((g) => (
        <optgroup key={g.group} label={g.group}>
          {g.items.map(({ index, preset }) => (
            <option key={preset.label} value={`builtin:${index}`}>
              {preset.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** AEC-style Precision dropdown (fractional inches for `ft-in`, decimal increments otherwise). */
export function PrecisionSelect({
  displayUnit,
  decimalPrecision,
  fractionPrecision,
  onChangeDecimal,
  onChangeFraction,
  className,
  ariaLabel,
}: {
  displayUnit: LengthUnit;
  decimalPrecision: number;
  fractionPrecision: number;
  onChangeDecimal: (dp: number) => void;
  onChangeFraction: (denom: number) => void;
  className?: string;
  ariaLabel?: string;
}) {
  if (displayUnit === "ft-in") {
    return (
      <select
        className={className}
        value={fractionPrecision}
        aria-label={ariaLabel ?? "Precision"}
        title="Measurement rounding precision (fractional inches)"
        onChange={(e) => onChangeFraction(Number(e.target.value))}
      >
        {FRACTION_PRECISIONS.map((p) => (
          <option key={p.denom} value={p.denom}>
            {p.label}
          </option>
        ))}
      </select>
    );
  }
  return (
    <select
      className={className}
      value={decimalPrecision}
      aria-label={ariaLabel ?? "Precision"}
      title="Measurement rounding precision"
      onChange={(e) => onChangeDecimal(Number(e.target.value))}
    >
      {DECIMAL_PRECISIONS.map((p) => (
        <option key={p.dp} value={p.dp}>
          {p.label}
        </option>
      ))}
    </select>
  );
}

/**
 * AEC PDF Set Page Scale dialog (`Tools > Measure > Set Scale`).
 *
 * Tabs: Preset | Custom (with Calibrate and + Add Preset), plus Precision,
 * Separate Y Scale, and Pages (Current / All Pages / Selected / Custom).
 */
export function SetScaleDialog({ onClose }: { onClose: () => void }) {
  const initialData = useAppStore((s) => s.dialogData) as ScaleDraft | undefined;
  const customPresets = useAppStore((s) => s.customScalePresets);
  const addScalePreset = useAppStore((s) => s.addScalePreset);
  const deleteScalePreset = useAppStore((s) => s.deleteScalePreset);
  const prefs = useAppStore((s) => s.preferences);
  const setPrefs = useAppStore((s) => s.setPreferences);
  const doc = useDocStore((s) => s.docs.find((d) => d.id === (initialData?.docId ?? s.activeId)));
  const updateDoc = useDocStore((s) => s.updateDoc);

  const [draft, setDraft] = useState<ScaleDraft | null>(() => {
    if (initialData && typeof initialData === "object" && "docId" in initialData && "mode" in initialData) {
      return initialData;
    }
    if (!doc) return null;
    const app = useAppStore.getState();
    const page = activePageIndex(doc.currentPage);
    const thumbSel =
      app.thumbSelection.docId === doc.id && app.thumbSelection.pages.length > 0 ? app.thumbSelection.pages : [];
    return createScaleDraft({
      docId: doc.id,
      page,
      cal: calibrationForPage(doc.calibrations, page),
      customPresets: app.customScalePresets,
      prefs: app.preferences,
      selectedPages: thumbSel,
      numPages: doc.numPages,
    });
  });

  const [showAllUnits, setShowAllUnits] = useState(false);
  const [showDocScales, setShowDocScales] = useState(false);
  const [presetSavedNote, setPresetSavedNote] = useState<string | null>(null);
  const xRealRef = useRef<HTMLInputElement>(null);
  const yRealRef = useRef<HTMLInputElement>(null);

  // Sync draft if the dialog is re-opened with fresh data while already mounted
  // (e.g. clicking Set Scale from Thumbnails or the Status Bar).
  useEffect(() => {
    if (initialData && typeof initialData === "object" && "docId" in initialData && "mode" in initialData) {
      setDraft(initialData);
      setPresetSavedNote(null);
    }
  }, [initialData]);

  // When returning from two-point Calibrate, focus & select the known-length input
  // on the next animation frame so pointerup on the page cannot steal focus back to body.
  useEffect(() => {
    if (!draft?.focusAxis) return;
    const axis = draft.focusAxis;
    const raf = requestAnimationFrame(() => {
      const el = axis === "y" ? yRealRef.current : xRealRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [draft?.focusAxis, initialData]);

  // Re-close cleanly on Escape, clearing the calibrate tool if it was left active for the frozen line.
  const finishClose = (restoreReturnTool = false) => {
    const app = useAppStore.getState();
    if (app.tool === "calibrate") {
      app.setTool(restoreReturnTool && draft?.returnTool ? draft.returnTool : "select");
    } else if (restoreReturnTool && draft?.returnTool && app.tool !== draft.returnTool) {
      app.setTool(draft.returnTool);
    }
    onClose();
  };

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finishClose(false);
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.returnTool]);

  const resolved = useMemo(
    () => (draft ? resolveDraftScale(draft, customPresets) : "No document"),
    [draft, customPresets],
  );

  if (!doc || !draft) return null;

  const set = (patch: Partial<ScaleDraft>) => {
    setPresetSavedNote(null);
    setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  };

  const target = {
    kind: draft.pageRangeKind,
    page: draft.page,
    selectedPages: draft.selectedPages,
    customText: draft.customPages,
  };
  const targetPages = resolveTargetPages(doc.numPages, target);
  const hasExistingScale = targetHasPageScale(doc.calibrations, doc.numPages, target);
  const canApply = typeof resolved !== "string" && targetPages.length > 0;

  const pickPreset = (key: string, axis: "x" | "y") => {
    const p = resolvePresetKey(key, customPresets);
    if (axis === "y") {
      set({ yPresetKey: key });
      return;
    }
    const nextPatch: Partial<ScaleDraft> = { presetKey: key };
    if (p) {
      if (!draft.displayUnitPinned) {
        nextPatch.displayUnit = suggestedDisplayUnit(p.unit, p.displayUnit, draft.displayUnit);
      }
      if (p.precision !== undefined) nextPatch.decimalPrecision = p.precision;
      if (p.fractionPrecision !== undefined) nextPatch.fractionPrecision = p.fractionPrecision;
    }
    set(nextPatch);
  };

  const deleteCustomPreset = (key: string) => {
    if (!key.startsWith("custom:")) return;
    const id = key.slice("custom:".length);
    deleteScalePreset(id);
    const { draft: next } = fallbackDeletedPreset(draft, key, prefs);
    setPresetSavedNote(null);
    setDraft(next);
  };

  const saveAsPreset = () => {
    if (typeof resolved === "string") return;
    const saved = addScalePreset({
      label: resolved.label,
      pdfDistance: resolved.pdfDistance,
      realDistance: resolved.realDistance,
      unit: resolved.unit,
      ...(resolved.yScale ? { yScale: resolved.yScale } : {}),
      ...(resolved.precision !== undefined ? { precision: resolved.precision } : {}),
      ...(resolved.fractionPrecision !== undefined ? { fractionPrecision: resolved.fractionPrecision } : {}),
    });
    setPresetSavedNote(`Saved “${saved.label}” to Presets`);
    useAppStore.getState().setStatus(`Saved custom scale preset: ${saved.label}`);
  };

  const apply = () => {
    if (typeof resolved === "string" || targetPages.length === 0) return;
    const { calibrations, appliedPages, allPages } = applyPageScale(doc.calibrations, doc.numPages, target, resolved);
    updateDoc(doc.id, { calibrations, dirty: true });

    // Sync display unit & precision preferences if changed in the dialog
    const prefPatch: Partial<typeof prefs> = {
      ...companionUnitsFor(draft.displayUnit, prefs),
      ...(draft.displayUnit === "ft-in"
        ? { fractionPrecision: draft.fractionPrecision }
        : { precision: draft.decimalPrecision }),
    };
    if (Object.keys(prefPatch).length > 0) setPrefs(prefPatch);

    const where = allPages
      ? "all pages"
      : appliedPages.length === 1
        ? `page ${appliedPages[0] + 1}`
        : `${appliedPages.length} pages`;
    useAppStore.getState().setStatus(`Scale set to ${resolved.label} (${where})`);
    finishClose(true);
  };

  const clear = () => {
    const { calibrations, clearedPages } = clearPageScale(doc.calibrations, doc.numPages, target);
    if (!clearedPages.length) return;
    updateDoc(doc.id, { calibrations, dirty: true });
    const where =
      draft.pageRangeKind === "all" || clearedPages.length === doc.numPages
        ? "all pages"
        : clearedPages.length === 1
          ? `page ${clearedPages[0] + 1}`
          : `${clearedPages.length} pages`;
    useAppStore.getState().setStatus(`Scale cleared on ${where}`);
    finishClose(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const t = e.target as HTMLInputElement;
    if (e.key === "Enter" && t.tagName === "INPUT" && t.type !== "checkbox") {
      e.preventDefault();
      if (canApply) apply();
    }
  };

  const xIsCustomPreset = draft.presetKey.startsWith("custom:") && !!resolvePresetKey(draft.presetKey, customPresets);
  const yIsCustomPreset = draft.yPresetKey.startsWith("custom:") && !!resolvePresetKey(draft.yPresetKey, customPresets);
  const selectedXPreset = resolvePresetKey(draft.presetKey, customPresets);
  const xHasMeasured = draft.measuredPts != null && draft.paper === draft.measuredPaperText;
  const yHasMeasured = draft.yMeasuredPts != null && draft.yPaper === draft.yMeasuredPaperText;
  const pageScales = doc.calibrations.filter((c) => !c.viewport).sort((a, b) => a.page - b.page);

  return (
    <Modal title={draft.title ?? "Set Scale"} onClose={() => finishClose(false)}>
      <div className="ss-dialog" onKeyDown={onKeyDown}>
        {/* AEC PDF tabs: Preset | Custom, plus direct 1-click Calibrate… */}
        <div className="ss-header-row">
          <div className="ss-tabs" role="tablist" aria-label="Scale method">
            <button
              type="button"
              role="tab"
              aria-selected={draft.mode === "preset"}
              className={`ss-tab ${draft.mode === "preset" ? "active" : ""}`}
              onClick={() => {
                setPresetSavedNote(null);
                setDraft((cur) => (cur ? switchDraftMode(cur, "preset", customPresets) : cur));
              }}
            >
              Preset
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={draft.mode === "custom"}
              className={`ss-tab ${draft.mode === "custom" ? "active" : ""}`}
              onClick={() => {
                setPresetSavedNote(null);
                setDraft((cur) => (cur ? switchDraftMode(cur, "custom", customPresets) : cur));
              }}
            >
              Custom
            </button>
          </div>
          {!(draft.mode === "custom" && draft.separateY) && (
            <button
              type="button"
              className="btn ss-cal-btn"
              title="Close this dialog, click two points of a known length on the drawing, and return"
              onClick={() => startPageCalibration({ draft, axis: "x" })}
            >
              <Icon name="calibrate" size={14} />
              <span>Calibrate…</span>
            </button>
          )}
        </div>

        {/* Preset Tab */}
        {draft.mode === "preset" && (
          <div className="ss-body" role="tabpanel">
            <div className="ss-row">
              <span className="ss-label">{draft.separateY ? "X Scale" : "Preset"}</span>
              <PresetSelect
                className="ss-grow"
                value={draft.presetKey}
                customPresets={customPresets}
                includeCombined={!draft.separateY}
                onChange={(k) => pickPreset(k, "x")}
                ariaLabel={draft.separateY ? "X Scale preset" : "Preset scale"}
              />
              {xIsCustomPreset && (
                <button
                  type="button"
                  className="mini-btn ss-icon-btn"
                  title="Delete this custom preset"
                  aria-label="Delete custom preset"
                  onClick={() => deleteCustomPreset(draft.presetKey)}
                >
                  <Icon name="trash" size={13} />
                </button>
              )}
            </div>

            {selectedXPreset?.yScale && !draft.separateY && (
              <div className="ss-note">Includes separate Y scale: {selectedXPreset.yScale.label}</div>
            )}

            {draft.separateY && (
              <div className="ss-row">
                <span className="ss-label">Y Scale</span>
                <PresetSelect
                  className="ss-grow"
                  value={draft.yPresetKey}
                  customPresets={customPresets}
                  includeCombined={false}
                  onChange={(k) => pickPreset(k, "y")}
                  ariaLabel="Y Scale preset"
                />
                {yIsCustomPreset && (
                  <button
                    type="button"
                    className="mini-btn ss-icon-btn"
                    title="Delete this custom preset"
                    aria-label="Delete custom Y preset"
                    onClick={() => deleteCustomPreset(draft.yPresetKey)}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Custom Tab */}
        {draft.mode === "custom" && (
          <div className="ss-body" role="tabpanel">
            {(draft.separateY || (xHasMeasured && draft.measuredPts)) && (
              <div className="ss-cal-bar">
                {draft.separateY && (
                  <button
                    type="button"
                    className="btn ss-cal-btn"
                    title="Close this dialog, click two horizontal points of a known length on the drawing, and return"
                    onClick={() => startPageCalibration({ draft, axis: "x" })}
                  >
                    <Icon name="calibrate" size={14} />
                    <span>Calibrate X…</span>
                  </button>
                )}
                {xHasMeasured && draft.measuredPts && (
                  <span className="ss-measured">
                    {draft.separateY ? "X line" : "Line"}: {draft.measuredPts.toFixed(1)} pt ({ptsToPaper(draft.measuredPts, "mm").toFixed(1)} mm /{" "}
                    {ptsToPaper(draft.measuredPts, "in").toFixed(3)}&quot;)
                  </span>
                )}
              </div>
            )}

            <div className="ss-row">
              <span className="ss-label">{draft.separateY ? "X Scale" : "Scale"}</span>
              <div className="ss-eq">
                <input
                  type="text"
                  inputMode="decimal"
                  className="ss-num"
                  value={draft.paper}
                  title="Drawing length on the sheet (supports decimals and fractions like 1/4 or 3/16)"
                  aria-label="Paper distance"
                  onChange={(e) => set({ paper: e.target.value })}
                />
                <select
                  className="ss-unit"
                  value={draft.paperUnit}
                  aria-label="Paper unit"
                  onChange={(e) => {
                    const nextUnit = e.target.value as PaperUnit;
                    if (xHasMeasured && draft.measuredPts) {
                      const nextText = formatPaperValue(draft.measuredPts, nextUnit);
                      set({ paperUnit: nextUnit, paper: nextText, measuredPaperText: nextText });
                    } else {
                      set({ paperUnit: nextUnit });
                    }
                  }}
                >
                  {PAPER_UNITS.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.label}
                    </option>
                  ))}
                </select>
                <span className="ss-eq-sign">=</span>
                <input
                  ref={xRealRef}
                  type="text"
                  inputMode="decimal"
                  className="ss-num"
                  value={draft.real}
                  title='Real-world length (supports decimals, fractions like 1/2, and feet-inches like 10&#39;-6")'
                  aria-label="Real-world distance"
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => set({ real: e.target.value })}
                />
                <select
                  className="ss-unit"
                  value={draft.realUnit}
                  aria-label="Real-world unit"
                  onChange={(e) => {
                    const nextRealUnit = e.target.value as LengthUnit;
                    set({
                      realUnit: nextRealUnit,
                      ...(!draft.displayUnitPinned
                        ? { displayUnit: suggestedDisplayUnit(nextRealUnit, nextRealUnit === "ft-in" ? "ft-in" : undefined, draft.displayUnit) }
                        : {}),
                    });
                  }}
                >
                  {REAL_SCALE_UNITS.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {draft.separateY && (
              <>
                <div className="ss-cal-bar">
                  <button
                    type="button"
                    className="btn ss-cal-btn"
                    title="Click two vertical points of a known distance on the drawing"
                    onClick={() => startPageCalibration({ draft, axis: "y" })}
                  >
                    <Icon name="calibrate" size={14} />
                    <span>Calibrate Y…</span>
                  </button>
                  {yHasMeasured && draft.yMeasuredPts && (
                    <span className="ss-measured">
                      Y line: {draft.yMeasuredPts.toFixed(1)} pt ({ptsToPaper(draft.yMeasuredPts, "mm").toFixed(1)} mm /{" "}
                      {ptsToPaper(draft.yMeasuredPts, "in").toFixed(3)}&quot;)
                    </span>
                  )}
                </div>
                <div className="ss-row">
                  <span className="ss-label">Y Scale</span>
                  <div className="ss-eq">
                    <input
                      type="text"
                      inputMode="decimal"
                      className="ss-num"
                      value={draft.yPaper}
                      aria-label="Y paper distance"
                      onChange={(e) => set({ yPaper: e.target.value })}
                    />
                    <select
                      className="ss-unit"
                      value={draft.yPaperUnit}
                      aria-label="Y paper unit"
                      onChange={(e) => {
                        const nextUnit = e.target.value as PaperUnit;
                        if (yHasMeasured && draft.yMeasuredPts) {
                          const nextText = formatPaperValue(draft.yMeasuredPts, nextUnit);
                          set({ yPaperUnit: nextUnit, yPaper: nextText, yMeasuredPaperText: nextText });
                        } else {
                          set({ yPaperUnit: nextUnit });
                        }
                      }}
                    >
                      {PAPER_UNITS.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.label}
                        </option>
                      ))}
                    </select>
                    <span className="ss-eq-sign">=</span>
                    <input
                      ref={yRealRef}
                      type="text"
                      inputMode="decimal"
                      className="ss-num"
                      value={draft.yReal}
                      aria-label="Y real-world distance"
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => set({ yReal: e.target.value })}
                    />
                    <select
                      className="ss-unit"
                      value={draft.yRealUnit}
                      aria-label="Y real-world unit"
                      onChange={(e) => set({ yRealUnit: e.target.value as LengthUnit })}
                    >
                      {REAL_SCALE_UNITS.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </>
            )}

            <div className="ss-preset-save">
              <span className={typeof resolved === "string" ? "ss-err" : "ss-result"}>
                {typeof resolved === "string" ? resolved : <>Scale: <b>{resolved.label}</b></>}
              </span>
              <button
                type="button"
                className="mini-btn"
                disabled={typeof resolved === "string"}
                title="Save this custom scale to your Presets list for future drawings"
                onClick={saveAsPreset}
              >
                + Add Preset
              </button>
            </div>
            {presetSavedNote && <div className="ss-saved-note">{presetSavedNote}</div>}
          </div>
        )}

        {/* Shared options: Separate Y Scale, Precision & Units, Page Range */}
        <div className="ss-section">
          <div className="ss-row">
            <span className="ss-label" />
            <label className="ss-check">
              <input
                type="checkbox"
                checked={draft.separateY}
                onChange={(e) => {
                  setPresetSavedNote(null);
                  setDraft((cur) => (cur ? toggleSeparateY(cur, e.target.checked, customPresets) : cur));
                }}
              />
              <span>Separate Y Scale</span>
            </label>
          </div>

          <div className="ss-row">
            <span className="ss-label">Precision</span>
            <PrecisionSelect
              className="ss-prec"
              displayUnit={draft.displayUnit}
              decimalPrecision={draft.decimalPrecision}
              fractionPrecision={draft.fractionPrecision}
              onChangeDecimal={(dp) => set({ decimalPrecision: dp })}
              onChangeFraction={(denom) => set({ fractionPrecision: denom })}
            />
            <span className="ss-inline-label">Units</span>
            <select
              className="ss-grow"
              value={draft.displayUnit}
              aria-label="Measurement display unit"
              title="Unit used to display length measurements"
              onChange={(e) => set({ displayUnit: e.target.value as LengthUnit, displayUnitPinned: true })}
            >
              {LENGTH_UNITS.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="mini-btn"
              title="Configure Area, Volume, and Angle units"
              onClick={() => setShowAllUnits((v) => !v)}
            >
              {showAllUnits ? "Hide units" : "More…"}
            </button>
          </div>

          {showAllUnits && (
            <fieldset className="units-fieldset ss-units-box">
              <legend>Area, Volume &amp; Angle units</legend>
              <MeasurementUnits hideLength />
            </fieldset>
          )}
        </div>

        {/* AEC PDF Pages / Page Range selector */}
        <div className="ss-section">
          <div className="ss-row">
            <span className="ss-label">Pages</span>
            <select
              className="ss-grow"
              value={draft.pageRangeKind}
              aria-label="Page range"
              onChange={(e) => set({ pageRangeKind: e.target.value as PageRangeKind })}
            >
              <option value="current">
                Current ({doc.pageLabels[draft.page] && doc.pageLabels[draft.page] !== String(draft.page + 1)
                  ? `${draft.page + 1} · ${doc.pageLabels[draft.page]}`
                  : draft.page + 1})
              </option>
              <option value="all">All Pages ({doc.numPages})</option>
              {draft.selectedPages.length > 0 && (
                <option value="selected">Selected ({draft.selectedPages.length} {draft.selectedPages.length === 1 ? "page" : "pages"})</option>
              )}
              <option value="custom">Custom</option>
            </select>
          </div>

          {draft.pageRangeKind === "custom" && (
            <div className="ss-row">
              <span className="ss-label">Range</span>
              <input
                type="text"
                className="ss-grow"
                value={draft.customPages}
                placeholder={`e.g. 1-3, 5, 8-${doc.numPages}`}
                aria-label="Custom page range"
                onChange={(e) => set({ customPages: e.target.value })}
              />
            </div>
          )}

          {draft.pageRangeKind === "custom" && (
            <div className="ss-note">
              {targetPages.length === 0
                ? `No valid pages (this document has ${doc.numPages}).`
                : `${targetPages.length} page${targetPages.length === 1 ? "" : "s"}: ${targetPages.slice(0, 12).map((p) => p + 1).join(", ")}${targetPages.length > 12 ? "…" : ""}`}
            </div>
          )}
          {draft.pageRangeKind === "selected" && draft.selectedPages.length > 0 && (
            <div className="ss-note">
              Pages {draft.selectedPages.slice(0, 12).map((p) => p + 1).join(", ")}
              {draft.selectedPages.length > 12 ? "…" : ""}
            </div>
          )}
        </div>

        {/* Collapsible summary of existing scales in the document */}
        {pageScales.length > 0 && (
          <div className="ss-doc-scales">
            <button type="button" className="ss-expander" onClick={() => setShowDocScales((v) => !v)}>
              <span>{showDocScales ? "▾" : "▸"}</span>
              <span>Scales in this document ({pageScales.length})</span>
            </button>
            {showDocScales && (
              <div className="ss-scale-list">
                {pageScales.map((c) => (
                  <div key={c.id} className="cal-row">
                    <span>
                      <b>{c.page === -1 ? "All pages (default)" : `Page ${c.page + 1}`}</b> — {c.label}
                    </span>
                    <button
                      type="button"
                      className="mini-btn"
                      title="Remove this scale"
                      onClick={() =>
                        updateDoc(doc.id, {
                          calibrations: doc.calibrations.filter((x) => x.id !== c.id),
                          dirty: true,
                        })
                      }
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <div className="ss-footer">
          <button
            type="button"
            className="btn"
            disabled={!hasExistingScale || targetPages.length === 0}
            title="Remove the page scale from the targeted pages"
            onClick={clear}
          >
            Clear Scale
          </button>
          <div className="ss-footer-right">
            <button type="button" className="btn" onClick={() => finishClose(false)}>
              Cancel
            </button>
            <button type="button" className="btn primary" disabled={!canApply} onClick={apply}>
              Apply Scale
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
