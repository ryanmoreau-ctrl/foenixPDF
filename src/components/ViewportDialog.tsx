import React, { useEffect, useRef, useState } from "react";
import { useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { REAL_SCALE_UNITS } from "../core/scales";
import { applyViewport, draftScale, type ViewportDraft } from "../core/viewports";
import type { LengthUnit } from "../types";
import { Modal } from "./Modal";
import { PresetSelect } from "./SetScaleDialog";

/**
 * Apply Scale to Viewport — AEC PDF dialog of the same name. Opens when a
 * viewport has just been dragged out, and from a viewport's More Options in the
 * Measurements panel. The scale is a preset, a custom paper = real pair, or a
 * Calibrate line: for that one the dialog steps aside while the line is drawn
 * (`viewportDraft` keeps its answers) and comes back with the length measured.
 */
export function ViewportDialog({ onClose }: { onClose: () => void }) {
  const initial = useAppStore((s) => s.dialogData) as ViewportDraft | undefined;
  const customPresets = useAppStore((s) => s.customScalePresets);
  const doc = useDocStore((s) => s.docs.find((d) => d.id === initial?.docId));
  const [d, setD] = useState<ViewportDraft | undefined>(initial);
  const labelRef = useRef<HTMLInputElement>(null);
  const calRealRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setD(initial);
  }, [initial]);

  const isCalMeasured = d?.mode === "calibrate" && !!d.measured;
  const measuredVal = d?.measured;
  // Focus on the next animation frame so pointerup on the page (either from
  // finishing a viewport drag or a two-point Calibrate line) cannot steal focus
  // back to body.
  useEffect(() => {
    if (isCalMeasured) return;
    const raf = requestAnimationFrame(() => {
      const el = labelRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    });
    return () => cancelAnimationFrame(raf);
    // Only on initial open (not when switching modes or typing into Label).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!isCalMeasured) return;
    const raf = requestAnimationFrame(() => {
      const el = calRealRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [isCalMeasured, measuredVal]);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [onClose]);

  if (!d || !doc) return null;

  const set = (patch: Partial<ViewportDraft>) => {
    const next = { ...d, ...patch };
    setD(next);
    // the box waiting on the page carries the name as it is typed
    if ("name" in patch) useAppStore.setState({ dialogData: next });
  };
  const scale = draftScale(d, customPresets);
  const named = d.name.trim().length > 0;
  const ok = named && typeof scale !== "string";

  const apply = () => {
    if (!ok) return;
    const cal = applyViewport(d);
    if (cal) {
      useAppStore.getState().setHighlightViewport(cal.id);
      onClose();
    }
  };

  const calibrate = () => {
    const app = useAppStore.getState();
    app.setTool("calibrate");
    app.setScaleDraft(null);
    app.setToolSetScaleDraft(null);
    app.setViewportDraft({ ...d, mode: "calibrate" }); // after setTool, which keeps it for Calibrate
    onClose();
    app.setStatus("Viewport calibrate: click one end of a distance you know, then the other · Shift locks the angle · Esc cancels");
  };

  const onKey = (e: React.KeyboardEvent) => {
    const t = e.target as HTMLInputElement;
    if (e.key === "Enter" && t.tagName === "INPUT" && t.type !== "radio" && t.type !== "checkbox") {
      e.preventDefault();
      apply();
    }
  };

  return (
    <Modal title="Apply Scale to Viewport" onClose={onClose}>
      <div onKeyDown={onKey}>
        <label className="prop-row">
          <span className="prop-label">Label</span>
          <input
            ref={labelRef}
            value={d.name}
            placeholder="e.g. Detail A"
            onChange={(e) => set({ name: e.target.value })}
          />
        </label>
        {!named && <p className="dialog-note">Give the viewport a name — it is how you find it in the Viewports list and on the sheet.</p>}

        <div className="form-row" style={{ marginTop: 8 }}>
          <label>
            <input type="radio" checked={d.mode === "preset"} onChange={() => set({ mode: "preset" })} /> Preset
          </label>
          <label>
            <input type="radio" checked={d.mode === "custom"} onChange={() => set({ mode: "custom" })} /> Custom
          </label>
          <label>
            <input type="radio" checked={d.mode === "calibrate"} onChange={() => set({ mode: "calibrate" })} /> Calibrate
          </label>
        </div>

        {d.mode === "preset" && (
          <div className="prop-row">
            <span className="prop-label">Scale</span>
            <PresetSelect
              value={d.customPresetKey ?? `builtin:${d.presetIndex}`}
              customPresets={customPresets}
              onChange={(key) => {
                if (key.startsWith("custom:")) set({ customPresetKey: key });
                else set({ customPresetKey: undefined, presetIndex: Number(key.slice("builtin:".length)) });
              }}
              ariaLabel="Viewport preset scale"
            />
          </div>
        )}

        {d.mode === "custom" && (
          <div className="form-row" title="A length on the drawing (left) and what it stands for in the real world (right)">
            <input
              type="text"
              inputMode="decimal"
              value={d.paper}
              title="Drawing length on the sheet (supports decimals and fractions like 1/4 or 3/16)"
              aria-label="Paper distance"
              onChange={(e) => set({ paper: e.target.value })}
              style={{ width: 64 }}
            />
            <select value={d.paperUnit} aria-label="Paper unit" onChange={(e) => set({ paperUnit: e.target.value as "in" | "mm" })}>
              <option value="mm">mm (paper)</option>
              <option value="in">in (paper)</option>
            </select>
            <span>=</span>
            <input
              type="text"
              inputMode="decimal"
              value={d.real}
              title={'Real-world length (supports decimals, fractions like 1/2, and feet-inches like 10\'-6")'}
              aria-label="Real-world distance"
              onChange={(e) => set({ real: e.target.value })}
              style={{ width: 80 }}
            />
            <select value={d.realUnit} aria-label="Real-world unit" onChange={(e) => set({ realUnit: e.target.value as LengthUnit })}>
              {REAL_SCALE_UNITS.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {d.mode === "calibrate" && (
          <>
            <div className="form-row">
              <button className="btn" onClick={calibrate} title="Close this dialog, click two points a known distance apart, and come back">
                {d.measured ? "Calibrate again" : "Calibrate"}
              </button>
              {d.measured ? (
                <span>
                  Line: {d.measured.toFixed(1)} pt ({((d.measured / 72) * 25.4).toFixed(1)} mm of paper)
                </span>
              ) : (
                <span className="dialog-note">No line drawn yet</span>
              )}
            </div>
            {d.measured ? (
              <div className="form-row">
                <span>is really</span>
                <input
                  ref={calRealRef}
                  type="text"
                  inputMode="decimal"
                  value={d.calReal}
                  title={'Real-world length (supports decimals, fractions like 1/2, and feet-inches like 10\'-6")'}
                  aria-label="Calibrated real-world distance"
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => set({ calReal: e.target.value })}
                  style={{ width: 80 }}
                />
                <select value={d.calUnit} onChange={(e) => set({ calUnit: e.target.value as LengthUnit })}>
                  {REAL_SCALE_UNITS.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.label}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </>
        )}

        <p className="dialog-note">
          {typeof scale === "string" ? scale : <>Measurements that start inside this viewport will read at <b>{scale.label}</b>.</>}
        </p>

        <div className="form-row" style={{ marginTop: 8 }}>
          <button className="btn primary" disabled={!ok} onClick={apply}>
            Apply
          </button>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}
