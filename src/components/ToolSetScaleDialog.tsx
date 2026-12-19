import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { useToolChest } from "../store/toolchestStore";
import { calibrationForPage } from "../core/measure";
import {
  formatPaperValue,
  PAPER_UNITS,
  ptsToPaper,
  REAL_SCALE_UNITS,
  resolvePresetKey,
} from "../core/scales";
import {
  createToolSetScaleDraft,
  resolveToolSetScaleDraft,
  switchToolSetScaleMode,
  type ToolSetScaleDraft,
} from "../core/toolSetScale";
import { toolScaleFrom } from "../core/toolShape";
import type { LengthUnit, PaperUnit } from "../types";
import { Modal } from "./Modal";
import { Icon } from "./Toolbar";
import { PresetSelect } from "./SetScaleDialog";

/** Open the AEC-style Dynamic Tool Set Scaler ("Set Scale") dialog for a Tool Set. */
export function openToolSetScaleDialog(setId: string, draft?: ToolSetScaleDraft) {
  const tc = useToolChest.getState();
  const app = useAppStore.getState();
  const toolSet = tc.sets.find((s) => s.id === setId);
  if (!toolSet) return;
  const next =
    draft ??
    createToolSetScaleDraft({
      setId: toolSet.id,
      setName: toolSet.name,
      scale: toolSet.scale,
      customPresets: app.customScalePresets,
      prefs: app.preferences,
    });
  app.openDialog("toolSetScale", next);
}

/**
 * AEC PDF Dynamic Tool Set Scaler dialog (`Tool Set Gear → Set Scale`).
 *
 * Configures a Tool Set's baseline scale via Preset, Custom ratio, two-point
 * Calibrate on the active sheet, or one-click match to the active page's scale.
 * Works even when no document is open (Calibrate is enabled whenever a PDF is open).
 */
export function ToolSetScaleDialog({ onClose }: { onClose: () => void }) {
  const initialData = useAppStore((s) => s.dialogData) as ToolSetScaleDraft | undefined;
  const customPresets = useAppStore((s) => s.customScalePresets);
  const addScalePreset = useAppStore((s) => s.addScalePreset);
  const deleteScalePreset = useAppStore((s) => s.deleteScalePreset);
  const prefs = useAppStore((s) => s.preferences);
  const activeDoc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const toolSet = useToolChest((s) => s.sets.find((x) => x.id === initialData?.setId));
  const setSetScale = useToolChest((s) => s.setSetScale);
  const removeSetScale = useToolChest((s) => s.removeSetScale);

  const [draft, setDraft] = useState<ToolSetScaleDraft | null>(() => {
    if (initialData && typeof initialData === "object" && "setId" in initialData) {
      return initialData;
    }
    return null;
  });
  const [presetSavedNote, setPresetSavedNote] = useState<string | null>(null);
  const realRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialData && typeof initialData === "object" && "setId" in initialData) {
      setDraft(initialData);
      setPresetSavedNote(null);
    }
  }, [initialData]);

  useEffect(() => {
    if (!draft?.focusReal) return;
    const raf = requestAnimationFrame(() => {
      if (realRef.current) {
        realRef.current.focus();
        realRef.current.select();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [draft?.focusReal, initialData]);

  const finishClose = () => {
    const app = useAppStore.getState();
    if (app.tool === "calibrate") app.setTool("select");
    onClose();
  };

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finishClose();
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resolved = useMemo(
    () => (draft ? resolveToolSetScaleDraft(draft, customPresets) : "No tool set selected"),
    [draft, customPresets],
  );

  if (!draft || !toolSet) return null;

  const set = (patch: Partial<ToolSetScaleDraft>) => {
    setPresetSavedNote(null);
    setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  };

  const activePage = (() => {
    if (!activeDoc) return 0;
    const app = useAppStore.getState();
    return app.panes[app.activePane]?.currentPage ?? activeDoc.currentPage;
  })();
  const pageScale = activeDoc ? toolScaleFrom(calibrationForPage(activeDoc.calibrations, activePage)) : undefined;
  const canApply = typeof resolved !== "string";
  const isCustomPreset = draft.presetKey.startsWith("custom:") && !!resolvePresetKey(draft.presetKey, customPresets);
  const hasMeasured = draft.measuredPts != null && draft.paper === draft.measuredPaperText;

  const startCalibrate = () => {
    if (!activeDoc) return;
    const app = useAppStore.getState();
    const customDraft = switchToolSetScaleMode(draft, "custom", customPresets);
    app.setTool("calibrate");
    app.setViewportDraft(null);
    app.setScaleDraft(null);
    app.setToolSetScaleDraft({ ...customDraft, calibratingDocId: activeDoc.id, focusReal: false });
    app.closeDialog();
    app.setStatus(
      `Calibrate scale for “${toolSet.name}”: click two points of a known distance on the drawing · Shift locks angle · Esc cancels`,
    );
  };

  const saveAsPreset = () => {
    if (typeof resolved === "string") return;
    const saved = addScalePreset({
      label: resolved.label,
      pdfDistance: resolved.pdfDistance,
      realDistance: resolved.realDistance,
      unit: resolved.unit,
    });
    setPresetSavedNote(`Saved “${saved.label}” to Presets`);
    useAppStore.getState().setStatus(`Saved custom scale preset: ${saved.label}`);
  };

  const apply = () => {
    if (typeof resolved === "string") return;
    setSetScale(toolSet.id, resolved);
    useAppStore.getState().setStatus(`Tool set “${toolSet.name}” scale set to ${resolved.label}`);
    finishClose();
  };

  const applyPageScale = () => {
    if (!pageScale) return;
    setSetScale(toolSet.id, pageScale);
    useAppStore.getState().setStatus(`Tool set “${toolSet.name}” scale set to ${pageScale.label}`);
    finishClose();
  };

  const remove = () => {
    removeSetScale(toolSet.id);
    useAppStore.getState().setStatus(`Removed scale from tool set “${toolSet.name}”`);
    finishClose();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const t = e.target as HTMLInputElement;
    if (e.key === "Enter" && t.tagName === "INPUT" && t.type !== "checkbox") {
      e.preventDefault();
      if (canApply) apply();
    }
  };

  return (
    <Modal title={`Set Scale — ${toolSet.name}`} onClose={finishClose}>
      <div className="ss-dialog" onKeyDown={onKeyDown}>
        <p className="tc-scale-desc">
          Define the baseline scale these symbols were drawn at. When enabled on this tool set, drawing-mode tools
          automatically resize to match each calibrated drawing or viewport.
        </p>

        <div className="ss-header-row">
          <div className="ss-tabs" role="tablist" aria-label="Tool set scale method">
            <button
              type="button"
              role="tab"
              aria-selected={draft.mode === "preset"}
              className={`ss-tab ${draft.mode === "preset" ? "active" : ""}`}
              onClick={() => {
                setPresetSavedNote(null);
                setDraft((cur) => (cur ? switchToolSetScaleMode(cur, "preset", customPresets) : cur));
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
                setDraft((cur) => (cur ? switchToolSetScaleMode(cur, "custom", customPresets) : cur));
              }}
            >
              Custom
            </button>
          </div>
          <button
            type="button"
            className="btn ss-cal-btn"
            disabled={!activeDoc}
            title={
              activeDoc
                ? "Measure two points of a known length on the current drawing to set this tool set's scale"
                : "Open a PDF to calibrate by picking two points"
            }
            onClick={startCalibrate}
          >
            <Icon name="calibrate" size={14} />
            <span>Calibrate…</span>
          </button>
        </div>

        {draft.mode === "preset" && (
          <div className="ss-body" role="tabpanel">
            <div className="ss-row">
              <span className="ss-label">Preset</span>
              <PresetSelect
                className="ss-grow"
                value={draft.presetKey}
                customPresets={customPresets}
                includeCombined={false}
                onChange={(k) => set({ presetKey: k })}
                ariaLabel="Tool set scale preset"
              />
              {isCustomPreset && (
                <button
                  type="button"
                  className="mini-btn ss-icon-btn"
                  title="Delete this custom preset"
                  aria-label="Delete custom preset"
                  onClick={() => {
                    const id = draft.presetKey.slice("custom:".length);
                    deleteScalePreset(id);
                    const next = createToolSetScaleDraft({
                      setId: toolSet.id,
                      setName: toolSet.name,
                      scale: undefined,
                      customPresets: customPresets.filter((p) => p.id !== id),
                      prefs,
                      initialMode: "preset",
                    });
                    setDraft(next);
                  }}
                >
                  <Icon name="trash" size={13} />
                </button>
              )}
            </div>
          </div>
        )}

        {draft.mode === "custom" && (
          <div className="ss-body" role="tabpanel">
            {hasMeasured && draft.measuredPts && (
              <div className="ss-cal-bar">
                <span className="ss-measured">
                  Line: {draft.measuredPts.toFixed(1)} pt ({ptsToPaper(draft.measuredPts, "mm").toFixed(1)} mm /{" "}
                  {ptsToPaper(draft.measuredPts, "in").toFixed(3)}&quot;)
                </span>
              </div>
            )}

            <div className="ss-row">
              <span className="ss-label">Scale</span>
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
                    if (hasMeasured && draft.measuredPts) {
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
                  ref={realRef}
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
                  onChange={(e) => set({ realUnit: e.target.value as LengthUnit })}
                >
                  {REAL_SCALE_UNITS.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="ss-preset-save">
              <span className={typeof resolved === "string" ? "ss-err" : "ss-result"}>
                {typeof resolved === "string" ? resolved : <>Scale: <b>{resolved.label}</b></>}
              </span>
              <button
                type="button"
                className="mini-btn"
                disabled={!canApply}
                title="Save this custom scale to your Presets list for future drawings"
                onClick={saveAsPreset}
              >
                + Add Preset
              </button>
            </div>
            {presetSavedNote && <div className="ss-saved-note">{presetSavedNote}</div>}
          </div>
        )}

        {pageScale && (
          <div className="ss-section">
            <div className="ss-row">
              <span className="ss-label">Sheet</span>
              <button
                type="button"
                className="mini-btn"
                title="Set this tool set's baseline scale directly from the current page"
                onClick={applyPageScale}
              >
                Match current page ({pageScale.label})
              </button>
            </div>
          </div>
        )}

        <div className="ss-footer">
          <div>
            {toolSet.scale && (
              <button type="button" className="btn danger" onClick={remove}>
                Remove Scale
              </button>
            )}
          </div>
          <div className="ss-footer-right">
            <button type="button" className="btn" onClick={finishClose}>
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
