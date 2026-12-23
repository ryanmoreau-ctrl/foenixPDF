/**
 * Bluebeam Revu–style Stamp dialogs:
 * - `CreateStampDialog` (`Tools → Stamp → Create Stamp…`): Subject, Author,
 *   Starter Template (Blank / Text / Text with Border / Text with Date & Border
 *   / Submittal Review), Width & Height (`in` / `mm` / `pt`), Colors, Opacity,
 *   Blend Mode, live preview, and opens straight into the Visual Stamp Editor.
 * - `StampPickerDialog` (`Tools → Stamp → Edit Stamps…`): searchable visual
 *   gallery of all stamps (Custom, Dynamic, Built-in, Vector PDF & Image) with
 *   one-click Place, Edit (opens Stamp Editor tab), Duplicate, Export `.pdf`,
 *   Delete / Reset built-in, Create Stamp, and multi-file Import Stamp.
 */
import React, { useMemo, useState } from "react";
import { Modal } from "./Modal";
import { useAppStore } from "../store/appStore";
import { uid } from "../core/id";
import { snapshotPreview } from "../core/snapshotPreview";
import {
  allStampTemplates,
  expandStampTokens,
  exportStampAsPdf,
  importStampFile,
  isBuiltinStampId,
  stampHasDynamicTokens,
  stampNaturalSize,
  type StampBlendMode,
  type StampStarterTemplate,
  type StampTemplate,
} from "../core/stamps";
import { createNewStampAndEdit, openStampInEditor } from "../core/stampEditor";

type DimUnit = "in" | "mm" | "pt";

const PT_PER: Record<DimUnit, number> = { in: 72, mm: 72 / 25.4, pt: 1 };

function fromPt(pt: number, unit: DimUnit): number {
  const v = pt / PT_PER[unit];
  return unit === "pt" ? Math.round(v) : Math.round(v * 100) / 100;
}

function toPt(val: number, unit: DimUnit): number {
  return Math.max(18, Math.round(val * PT_PER[unit] * 10) / 10);
}

const STARTER_TEMPLATES: { id: StampStarterTemplate; label: string; desc: string }[] = [
  { id: "text-date-border", label: "Text with Date and Border", desc: "Title, divider line, and dynamic By &[User] at &[Time], &[Date]" },
  { id: "text-border", label: "Text with Border", desc: "Classic double-bordered AEC rubber stamp" },
  { id: "submittal", label: "Submittal / Review Block", desc: "Header bar + interactive Status prompt, User, Date, and File" },
  { id: "text", label: "Text Only", desc: "Borderless bold title text" },
  { id: "blank", label: "Blank", desc: "Empty stamp canvas to design from scratch" },
];

const STAMP_COLOR_SWATCHES = ["#1d4ed8", "#15803d", "#dc2626", "#b91c1c", "#d97706", "#7c3aed", "#0f172a", "#475569"];

// ---------------- Create Stamp Dialog (Bluebeam-style) ----------------

export function CreateStampDialog({ onClose }: { onClose: () => void }) {
  const authorDefault = useAppStore((s) => s.preferences.author || "User");

  const [subject, setSubject] = useState("Approved By and Date");
  const [author, setAuthor] = useState(authorDefault);
  const [template, setTemplate] = useState<StampStarterTemplate>("text-date-border");
  const [unit, setUnit] = useState<DimUnit>("in");
  const [widthPt, setWidthPt] = useState(198); // 2.75 in
  const [heightPt, setHeightPt] = useState(72); // 1.00 in
  const [color, setColor] = useState("#1d4ed8");
  const [useFill, setUseFill] = useState(false);
  const [fillColor, setFillColor] = useState("#eff6ff");
  const [opacity, setOpacity] = useState(100);
  const [blendMode, setBlendMode] = useState<StampBlendMode>("normal");
  const [busy, setBusy] = useState(false);

  const onTemplateChange = (next: StampStarterTemplate) => {
    setTemplate(next);
    if (next === "submittal" && heightPt < 96) {
      setWidthPt(234); // 3.25 in
      setHeightPt(108); // 1.50 in
    } else if (next === "text-border" && heightPt > 72) {
      setWidthPt(180);
      setHeightPt(54);
    }
  };

  const sampleDate = expandStampTokens("&[Date]", { user: author, fileName: "Sheet-A101.pdf", page: 1, totalPages: 1 });
  const sampleTime = expandStampTokens("&[Time]", { user: author, fileName: "Sheet-A101.pdf", page: 1, totalPages: 1 });

  const create = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await createNewStampAndEdit({
        name: subject.trim() || "Custom Stamp",
        author: author.trim() || authorDefault,
        template,
        width: widthPt,
        height: heightPt,
        color,
        fillColor: useFill ? fillColor : undefined,
        opacity: Math.max(0.1, Math.min(1, opacity / 100)),
        blendMode,
      });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Create Stamp" onClose={onClose} wide>
      <div className="stamp-create-grid">
        <div className="stamp-create-form">
          <label className="prop-row">
            <span className="prop-label">Subject (Name)</span>
            <input
              autoFocus
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="e.g. Approved By and Date"
            />
          </label>
          <label className="prop-row">
            <span className="prop-label">Author</span>
            <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="Author" />
          </label>
          <label className="prop-row">
            <span className="prop-label">Template</span>
            <select value={template} onChange={(e) => onTemplateChange(e.target.value as StampStarterTemplate)}>
              {STARTER_TEMPLATES.map((t) => (
                <option key={t.id} value={t.id}>{t.label}</option>
              ))}
            </select>
          </label>
          <div className="prop-static">{STARTER_TEMPLATES.find((t) => t.id === template)?.desc}</div>

          <div className="prop-row">
            <span className="prop-label">Dimensions</span>
            <span className="prop-inline">
              <input
                type="number"
                step={unit === "pt" ? 6 : 0.25}
                min={unit === "pt" ? 24 : 0.35}
                value={fromPt(widthPt, unit)}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v) && v > 0) setWidthPt(toPt(v, unit));
                }}
                style={{ width: 64 }}
                title="Width"
              />
              <span>×</span>
              <input
                type="number"
                step={unit === "pt" ? 6 : 0.25}
                min={unit === "pt" ? 18 : 0.25}
                value={fromPt(heightPt, unit)}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v) && v > 0) setHeightPt(toPt(v, unit));
                }}
                style={{ width: 64 }}
                title="Height"
              />
              <select value={unit} onChange={(e) => setUnit(e.target.value as DimUnit)} style={{ width: 58 }}>
                <option value="in">in</option>
                <option value="mm">mm</option>
                <option value="pt">pt</option>
              </select>
            </span>
          </div>

          <div className="prop-row">
            <span className="prop-label">Line &amp; Text Color</span>
            <span className="prop-inline">
              <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
              {STAMP_COLOR_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={`wdm-swatch ${color.toLowerCase() === hex ? "active" : ""}`}
                  style={{ background: hex }}
                  title={hex}
                  onClick={() => setColor(hex)}
                />
              ))}
            </span>
          </div>

          <div className="prop-row">
            <span className="prop-label">Background Fill</span>
            <span className="prop-inline">
              <input type="checkbox" checked={useFill} onChange={(e) => setUseFill(e.target.checked)} />
              {useFill && <input type="color" value={fillColor} onChange={(e) => setFillColor(e.target.value)} />}
              <span style={{ fontSize: 11, opacity: 0.7 }}>{useFill ? fillColor : "Transparent"}</span>
            </span>
          </div>

          <label className="prop-row">
            <span className="prop-label">Opacity</span>
            <span className="prop-inline">
              <input type="range" min={15} max={100} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} />
              <span>{opacity}%</span>
            </span>
          </label>

          <label className="prop-row">
            <span className="prop-label">Blend Mode</span>
            <select value={blendMode} onChange={(e) => setBlendMode(e.target.value as StampBlendMode)}>
              <option value="normal">Normal</option>
              <option value="multiply">Multiply (recommended over linework)</option>
              <option value="darken">Darken</option>
            </select>
          </label>
        </div>

        <div className="stamp-create-preview">
          <div className="stamp-preview-title">
            Preview ({fromPt(widthPt, "in")}″ × {fromPt(heightPt, "in")}″ · {Math.round(widthPt)} × {Math.round(heightPt)} pt)
          </div>
          <div className="stamp-preview-stage">
            <div
              className="stamp-preview-box"
              style={{
                width: Math.min(240, Math.max(110, widthPt * 1.1)),
                height: Math.min(140, Math.max(40, (Math.min(240, Math.max(110, widthPt * 1.1)) * heightPt) / Math.max(1, widthPt))),
                opacity: opacity / 100,
                border: template === "blank" || template === "text" ? "1.5px dashed #3b82f6" : `2px solid ${color}`,
                background: useFill ? `${fillColor}33` : "transparent",
                color,
              }}
            >
              {template === "blank" && <span style={{ fontSize: 10, color: "#64748b" }}>Blank stamp canvas</span>}
              {template === "text" && <strong style={{ fontSize: 15 }}>{(subject || "STAMP").toUpperCase()}</strong>}
              {template === "text-border" && (
                <div className="stamp-preview-inner" style={{ borderColor: color }}>
                  <strong style={{ fontSize: 15 }}>{(subject || "STAMP").toUpperCase()}</strong>
                </div>
              )}
              {template === "text-date-border" && (
                <div className="stamp-preview-inner" style={{ borderColor: color }}>
                  <strong style={{ fontSize: 13 }}>{(subject || "STAMP").toUpperCase()}</strong>
                  <div style={{ width: "86%", height: 1, background: color, opacity: 0.7, margin: "4px 0" }} />
                  <span style={{ fontSize: 9.5 }}>By {author || "User"} at {sampleTime}, {sampleDate}</span>
                </div>
              )}
              {template === "submittal" && (
                <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column" }}>
                  <div style={{ background: color, color: "#fff", fontWeight: 700, fontSize: 11, textAlign: "center", padding: "3px 6px" }}>
                    {(subject || "SUBMITTAL").toUpperCase()}
                  </div>
                  <div style={{ padding: "5px 8px", fontSize: 9.5, textAlign: "left", lineHeight: 1.45 }}>
                    <div>STATUS: <em>[Prompt]</em></div>
                    <div>BY: {author || "User"} · DATE: {sampleDate}</div>
                    <div>FILE: Sheet-A101</div>
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="prop-static" style={{ textAlign: "center" }}>
            Opens in the <b>Stamp Editor</b> tab so you can move text, add borders, logos, or Dynamic fields (<code>&amp;[Date]</code>, <code>&amp;[User]</code>, <code>&amp;[File]</code>), then press <b>Ctrl+S</b> to save.
          </div>
        </div>
      </div>

      <div className="modal-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy} onClick={() => void create()}>
          {busy ? "Opening Editor…" : "OK — Open in Stamp Editor"}
        </button>
      </div>
    </Modal>
  );
}

// ---------------- Manage & Edit Stamps Dialog (Bluebeam-style) ----------------

export function StampPickerDialog({ onClose }: { onClose: () => void }) {
  const customStamps = useAppStore((s) => s.customStamps);
  const lastStampId = useAppStore((s) => s.lastStampId);
  const addCustomStamp = useAppStore((s) => s.addCustomStamp);
  const deleteCustomStamp = useAppStore((s) => s.deleteCustomStamp);
  const resetBuiltinStamp = useAppStore((s) => s.resetBuiltinStamp);
  const armStampTemplate = useAppStore((s) => s.armStampTemplate);
  const openDialog = useAppStore((s) => s.openDialog);
  const prefs = useAppStore((s) => s.preferences);
  const setStatus = useAppStore((s) => s.setStatus);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "custom" | "dynamic" | "builtin">("all");
  const [, setPreviewTick] = useState(0);

  const all = useMemo(() => allStampTemplates(customStamps), [customStamps]);
  const customIds = useMemo(() => new Set(customStamps.map((c) => c.id)), [customStamps]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((t) => {
      if (filter === "custom" && !customIds.has(t.id)) return false;
      if (filter === "builtin" && !isBuiltinStampId(t.id)) return false;
      if (filter === "dynamic" && !stampHasDynamicTokens(t)) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        (t.text ?? "").toLowerCase().includes(q)
      );
    });
  }, [all, customIds, filter, query]);

  const pick = (tpl: StampTemplate) => {
    armStampTemplate(tpl);
    onClose();
  };

  const editStamp = async (tpl: StampTemplate) => {
    onClose();
    await openStampInEditor(tpl);
  };

  const duplicateStamp = async (tpl: StampTemplate) => {
    const copy: StampTemplate = {
      ...tpl,
      id: uid(),
      name: `${tpl.name} (Copy)`,
      modifiedBuiltin: undefined,
      markups: tpl.markups ? tpl.markups.map((m) => ({ ...m, id: uid() })) : undefined,
    };
    addCustomStamp(copy);
    onClose();
    await openStampInEditor(copy);
  };

  const importStamps = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = "application/pdf,.pdf,image/png,image/jpeg,image/webp";
    input.onchange = async () => {
      const files = Array.from(input.files ?? []);
      if (!files.length) return;
      let last: StampTemplate | null = null;
      let count = 0;
      for (const f of files) {
        const tpl = await importStampFile(f);
        if (tpl) {
          addCustomStamp(tpl);
          last = tpl;
          count++;
        }
      }
      if (count > 0 && last) {
        setStatus(`Imported ${count} stamp${count === 1 ? "" : "s"} — click any stamp to place or ✎ Edit`);
        if (count === 1) {
          armStampTemplate(last);
          onClose();
        }
      }
    };
    input.click();
  };

  return (
    <Modal title="Stamps &amp; Edit Stamps" onClose={onClose} wide>
      <div className="stamp-mgr-toolbar">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter stamps…"
          style={{ flex: 1, minWidth: 140 }}
        />
        <div className="stamp-mgr-tabs">
          {(
            [
              ["all", "All"],
              ["custom", `Custom (${customStamps.length})`],
              ["dynamic", "⚡ Dynamic"],
              ["builtin", "Built-in"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`mini-btn ${filter === id ? "active" : ""}`}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <button type="button" className="btn primary" onClick={() => openDialog("createStamp")}>
          + Create Stamp…
        </button>
        <button type="button" className="btn" onClick={importStamps} title="Import .pdf, .png, .jpg, or .webp stamp files (supports multiple)">
          Import .pdf / Image…
        </button>
      </div>

      <div className="stamp-mgr-grid">
        {shown.map((t) => {
          const pdfData =
            t.previewPdf ??
            ((t.kind === "pdf" || t.imageData?.startsWith("data:application/pdf")) ? t.imageData : undefined);
          const previewSrc = pdfData
            ? snapshotPreview(pdfData, 2, () => setPreviewTick((n) => n + 1))
            : t.kind === "image"
              ? t.imageData
              : null;
          const isDynamic = stampHasDynamicTokens(t);
          const isBuiltin = isBuiltinStampId(t.id);
          const isCustom = customIds.has(t.id);
          const isLast = lastStampId === t.id;
          const { w, h } = stampNaturalSize(t);

          return (
            <div
              key={t.id}
              className={`stamp-card ${isLast ? "last-used" : ""}`}
              style={{ borderColor: t.color }}
              onClick={() => pick(t)}
              title={`Click to place “${t.name}” (${Math.round(w)}×${Math.round(h)} pt)`}
            >
              <div className="stamp-card-head">
                <span className="stamp-card-name" style={{ color: t.color }}>
                  {isDynamic && <span title="Contains dynamic tokens">⚡ </span>}
                  {t.name}
                </span>
                <span className="stamp-card-badges">
                  {isLast && <span className="stamp-tag" title="Last Stamp Used (hotkey S)">S</span>}
                  {t.modifiedBuiltin && <span className="stamp-tag">Edited</span>}
                </span>
              </div>

              <div className="stamp-card-body">
                {previewSrc ? (
                  <img src={previewSrc} alt={t.name} className="stamp-card-img" />
                ) : pdfData ? (
                  <div className="stamp-card-sub">Rendering PDF preview…</div>
                ) : (
                  <div className="stamp-card-text-preview" style={{ borderColor: t.color, color: t.color }}>
                    {(t.text || t.name).split("\n").map((line, i) => (
                      <div key={i}>{line}</div>
                    ))}
                  </div>
                )}
              </div>

              <div className="stamp-card-actions" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="mini-btn"
                  title="Edit this stamp in the visual Stamp Editor"
                  onClick={() => void editStamp(t)}
                >
                  ✎ Edit
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  title="Duplicate and customize"
                  onClick={() => void duplicateStamp(t)}
                >
                  Duplicate
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  title="Export as standalone .pdf stamp file"
                  onClick={() => void exportStampAsPdf(t, prefs).then((p) => p && setStatus(`Exported stamp PDF to ${p}`))}
                >
                  .pdf
                </button>
                {isCustom && (
                  <button
                    type="button"
                    className="mini-btn"
                    title={isBuiltin ? "Reset built-in stamp to default" : "Delete custom stamp"}
                    onClick={() => (isBuiltin ? resetBuiltinStamp(t.id) : deleteCustomStamp(t.id))}
                  >
                    {isBuiltin ? "Reset" : "×"}
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {shown.length === 0 && (
          <div className="prop-static" style={{ gridColumn: "1 / -1", textAlign: "center", padding: 20 }}>
            No matching stamps. Click <b>+ Create Stamp…</b> or <b>Import .pdf / Image…</b> to add one.
          </div>
        )}
      </div>

      <div className="stamp-mgr-footer">
        <span>
          Press <b>S</b> anytime to place your <b>Last Stamp Used</b> · Click any stamp to place, or <b>✎ Edit</b> to open in the Stamp Editor.
        </span>
      </div>
    </Modal>
  );
}
