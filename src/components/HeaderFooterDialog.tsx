/**
 * Document → Headers & Footers: AEC PDF dialog — six boxes, Insert menus for
 * the tokens, font, margins, page range, saved settings and a preview — over
 * `core/headerFooter.ts`. Opened on a file that already has foenixPDF headers
 * and footers it starts from the settings they were made with, and Apply
 * replaces them.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../store/appStore";
import { docRegistry, docSource, useDocStore, type OpenDoc } from "../store/docStore";
import { renderPageFrame } from "../core/pdfjs";
import { nativeRenderPageRgba } from "../core/nativeRender";
import { isTauri, readHeaderFooter } from "../core/commands";
import { BUILTIN_FONTS, useInstalledFonts } from "../core/fonts";
import { cssFontFamily } from "../core/textLayout";
import { askConfirm, askText } from "../core/ask";
import {
  BOX_NAMES,
  TOKENS,
  applyHeaderFooter,
  defaultHeaderFooter,
  loadPresets,
  parseSettings,
  removeHeaderFooter,
  resolveFixed,
  resolvePage,
  savePresets,
  targetPages,
  type HeaderFooterSettings,
  type HfPreset,
  type HfRange,
} from "../core/headerFooter";
import { Modal } from "./Modal";
import { NumberField } from "./NumberField";

const RANGES: { id: HfRange; label: string }[] = [
  { id: "all", label: "All pages" },
  { id: "current", label: "Current page" },
  { id: "custom", label: "Custom…" },
  { id: "odd", label: "Odd pages" },
  { id: "even", label: "Even pages" },
  { id: "landscape", label: "Landscape pages" },
  { id: "portrait", label: "Portrait pages" },
];

export function HeaderFooterDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const panePage = useAppStore((s) => s.panes[s.activePane]?.currentPage);
  const unitPref = useAppStore((s) => s.preferences.defaultUnit);
  const current = panePage ?? doc?.currentPage ?? 0;

  const [s, setS] = useState<HeaderFooterSettings>(defaultHeaderFooter);
  /** The settings the file's headers and footers were applied with; null when it has none. */
  const [existing, setExisting] = useState<HeaderFooterSettings | null>(null);
  const [presets, setPresets] = useState<HfPreset[]>([]);
  const [presetName, setPresetName] = useState("");
  const [busy, setBusy] = useState(false);
  /** The box the Insert menus write into: the last one with the caret in it. */
  const [focusBox, setFocusBox] = useState(4);
  const boxRefs = useRef<(HTMLTextAreaElement | null)[]>([]);
  const [previewAt, setPreviewAt] = useState(0);

  useEffect(() => {
    void loadPresets().then(setPresets);
  }, []);

  useEffect(() => {
    const d = useDocStore.getState().docs.find((x) => x.id === doc?.id);
    if (!d || !isTauri) return;
    let live = true;
    void readHeaderFooter(docSource(d))
      .then((json) => {
        const found = parseSettings(json);
        if (!live || !found) return;
        setExisting(found);
        setS(found);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [doc?.id]);

  const pages = useMemo(() => (doc ? targetPages(s, doc, current) : []), [s, doc, current]);
  const set = (patch: Partial<HeaderFooterSettings>) => setS((o) => ({ ...o, ...patch }));
  const setBox = (i: number, text: string) => setS((o) => ({ ...o, boxes: o.boxes.map((b, k) => (k === i ? text : b)) }));

  // margins in the unit the user measures in: inches for imperial, mm otherwise
  const imperial = unitPref === "in" || unitPref === "ft" || unitPref === "ft-in";
  const perUnit = imperial ? 72 : 72 / 25.4;
  const unitLabel = imperial ? "in" : "mm";

  if (!doc) return null;

  const insert = (token: string) => {
    const el = boxRefs.current[focusBox];
    const text = s.boxes[focusBox];
    const at = el ? el.selectionStart : text.length;
    const end = el ? el.selectionEnd : text.length;
    setBox(focusBox, text.slice(0, at) + token + text.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + token.length, at + token.length);
    });
  };

  const usesBates = s.boxes.some((b) => b.includes("{bates}"));
  const previewPage = pages[Math.min(previewAt, Math.max(0, pages.length - 1))] ?? current;

  const apply = async () => {
    setBusy(true);
    const ok = await applyHeaderFooter(doc.id, s, current);
    setBusy(false);
    if (ok) onClose();
  };

  const removeAll = async () => {
    const ok = await askConfirm({
      title: "Remove headers and footers",
      message: "Take every header and footer foenixPDF added off this document?\n\nCtrl+Z undoes it.",
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    const done = await removeHeaderFooter(doc.id);
    setBusy(false);
    if (done) onClose();
  };

  const saveAs = async () => {
    const name = await askText({ title: "Save header & footer settings", message: "Save these settings as:", initial: presetName, confirmLabel: "Save" });
    if (!name?.trim()) return;
    const next = [...presets.filter((p) => p.name !== name.trim()), { name: name.trim(), settings: s }].sort((a, b) => a.name.localeCompare(b.name));
    setPresets(next);
    setPresetName(name.trim());
    await savePresets(next);
  };

  const deletePreset = async () => {
    const next = presets.filter((p) => p.name !== presetName);
    setPresets(next);
    setPresetName("");
    await savePresets(next);
  };

  return (
    <Modal title={existing ? "Headers & Footers — edit" : "Headers & Footers"} onClose={onClose} wide>
      {existing && <div className="dlg-sub">This document already has headers and footers from foenixPDF. Apply replaces them.</div>}

      <div className="form-row">
        <span className="prop-label">Saved settings</span>
        <select
          value={presetName}
          onChange={(e) => {
            const p = presets.find((x) => x.name === e.target.value);
            setPresetName(e.target.value);
            if (p) setS(p.settings);
          }}
        >
          <option value="">{presets.length ? "Choose…" : "None saved yet"}</option>
          {presets.map((p) => (
            <option key={p.name} value={p.name}>{p.name}</option>
          ))}
        </select>
        <button className="btn" onClick={() => void saveAs()}>Save as…</button>
        <button className="btn" disabled={!presetName} onClick={() => void deletePreset()}>Delete</button>
      </div>

      <div className="form-row hf-font">
        <FontPicker value={s.fontFamily} onChange={(fontFamily) => set({ fontFamily })} />
        <NumberField value={s.fontSize} min={4} max={72} step={1} onChange={(fontSize) => set({ fontSize })} title="Font size (pt)" style={{ width: 56 }} />
        <button className={`btn hf-toggle ${s.bold ? "on" : ""}`} title="Bold" onClick={() => set({ bold: !s.bold })}><b>B</b></button>
        <button className={`btn hf-toggle ${s.italic ? "on" : ""}`} title="Italic" onClick={() => set({ italic: !s.italic })}><i>I</i></button>
        <button className={`btn hf-toggle ${s.underline ? "on" : ""}`} title="Underline" onClick={() => set({ underline: !s.underline })}><u>U</u></button>
        <input type="color" value={s.color} title="Text colour" onChange={(e) => set({ color: e.target.value })} />
      </div>

      {[0, 3].map((base) => (
        <div key={base}>
          <div className="dlg-h">{base === 0 ? "Header" : "Footer"}</div>
          <div className="hf-boxes">
            {[0, 1, 2].map((col) => {
              const i = base + col;
              return (
                <textarea
                  key={i}
                  ref={(el) => {
                    boxRefs.current[i] = el;
                  }}
                  className={`hf-box ${focusBox === i ? "active" : ""}`}
                  style={{ textAlign: col === 0 ? "left" : col === 1 ? "center" : "right" }}
                  rows={2}
                  placeholder={BOX_NAMES[i]}
                  value={s.boxes[i]}
                  onFocus={() => setFocusBox(i)}
                  onChange={(e) => setBox(i, e.target.value)}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              );
            })}
          </div>
        </div>
      ))}

      <div className="form-row">
        <span className="prop-label">Insert into {BOX_NAMES[focusBox].toLowerCase()}</span>
        {TOKENS.map((g) =>
          g.items.length === 1 ? (
            <button key={g.group} className="btn" onClick={() => insert(g.items[0].text)}>{g.group}</button>
          ) : (
            <select
              key={g.group}
              value=""
              onChange={(e) => {
                if (e.target.value) insert(e.target.value);
              }}
            >
              <option value="">{g.group}…</option>
              {g.items.map((t) => (
                <option key={t.text} value={t.text}>{t.label}</option>
              ))}
            </select>
          ),
        )}
      </div>

      {usesBates && (
        <div className="form-row">
          <span className="prop-label">Bates</span>
          <input placeholder="Prefix" value={s.bates.prefix} onChange={(e) => set({ bates: { ...s.bates, prefix: e.target.value } })} style={{ width: 90 }} />
          <label>Digits <NumberField value={s.bates.digits} min={1} max={12} step={1} onChange={(digits) => set({ bates: { ...s.bates, digits } })} style={{ width: 48 }} /></label>
          <label>Start <NumberField value={s.bates.start} min={0} step={1} onChange={(start) => set({ bates: { ...s.bates, start: Math.round(start) } })} style={{ width: 72 }} /></label>
          <input placeholder="Suffix" value={s.bates.suffix} onChange={(e) => set({ bates: { ...s.bates, suffix: e.target.value } })} style={{ width: 90 }} />
        </div>
      )}

      <div className="hf-cols">
        <div>
          <div className="dlg-h">Margins ({unitLabel})</div>
          <div className="hf-margins">
            {(["top", "bottom", "left", "right"] as const).map((k) => (
              <label key={k}>
                {k[0].toUpperCase() + k.slice(1)}
                <NumberField
                  value={Math.round((s.margins[k] / perUnit) * 100) / 100}
                  min={0}
                  step={imperial ? 0.05 : 1}
                  onChange={(v) => set({ margins: { ...s.margins, [k]: v * perUnit } })}
                  style={{ width: 64 }}
                />
              </label>
            ))}
          </div>

          <div className="dlg-h">Pages</div>
          <div className="form-row">
            <select value={s.range} onChange={(e) => set({ range: e.target.value as HfRange })}>
              {RANGES.map((r) => (
                <option key={r.id} value={r.id}>{r.label}</option>
              ))}
            </select>
            {s.range === "custom" && (
              <input
                placeholder={`e.g. 1-3, 5, 9`}
                value={s.custom}
                onChange={(e) => set({ custom: e.target.value })}
                onKeyDown={(e) => e.stopPropagation()}
                style={{ width: 120 }}
              />
            )}
          </div>
          <div className="prop-static">
            {pages.length} of {doc.numPages} page{doc.numPages === 1 ? "" : "s"}
          </div>
          <div className="form-row">
            <label>
              Number the first page{" "}
              <NumberField value={s.startNumber} step={1} onChange={(v) => set({ startNumber: Math.round(v) })} style={{ width: 56 }} />
            </label>
          </div>
        </div>

        <div>
          <div className="dlg-h">Preview</div>
          <HfPreview doc={doc} s={s} page={previewPage} nth={Math.max(0, pages.indexOf(previewPage))} />
          <div className="form-row hf-nav">
            <button className="btn" disabled={previewAt <= 0} onClick={() => setPreviewAt((i) => Math.max(0, i - 1))}>‹</button>
            <span>
              {pages.length ? `Page ${previewPage + 1} (${Math.min(previewAt, pages.length - 1) + 1} of ${pages.length})` : "No pages in range"}
            </span>
            <button className="btn" disabled={previewAt >= pages.length - 1} onClick={() => setPreviewAt((i) => Math.min(pages.length - 1, i + 1))}>›</button>
          </div>
        </div>
      </div>

      <div className="form-row hf-actions">
        {existing && (
          <button className="btn danger" disabled={busy} onClick={() => void removeAll()}>Remove All</button>
        )}
        <span style={{ flex: 1 }} />
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy || !pages.length} onClick={() => void apply()}>{busy ? "Working…" : "Apply"}</button>
      </div>
    </Modal>
  );
}

function FontPicker({ value, onChange }: { value: string; onChange: (family: string) => void }) {
  const installed = useInstalledFonts();
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} style={{ fontFamily: cssFontFamily(value), maxWidth: 220 }}>
      <optgroup label="Standard (not embedded)">
        {BUILTIN_FONTS.map((f) => (
          <option key={f} value={f}>{f}</option>
        ))}
      </optgroup>
      {installed && installed.length > 0 && (
        <optgroup label="Installed (embedded)">
          {installed.map((f) => (
            <option key={f.name} value={f.name}>{f.name}</option>
          ))}
        </optgroup>
      )}
      {!BUILTIN_FONTS.includes(value) && !installed?.some((f) => f.name === value) && <option value={value}>{value}</option>}
    </select>
  );
}

/** How wide the preview renders. */
const PREVIEW_W = 300;

/**
 * The page with its headers and footers drawn over it, laid out as the engine
 * lays them out (`headers.rs`): baselines one ascent (0.8 em) inside the top
 * margin and one descent (0.2 em) inside the bottom one, 1.2 em apart.
 */
function HfPreview({ doc, s, page, nth }: { doc: OpenDoc; s: HeaderFooterSettings; page: number; nth: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [view, setView] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    let live = true;
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    let handle: { cancel: () => void } | null = null;
    void (async () => {
      try {
        const native = await nativeRenderPageRgba(doc.id, page, { maxWidth: PREVIEW_W });
        const canvas = canvasRef.current;
        if (!live || !canvas) return;
        if (native) {
          canvas.width = native.width;
          canvas.height = native.height;
          canvas.getContext("2d")?.putImageData(native.imageData, 0, 0);
          setView({ w: native.widthPt, h: native.heightPt });
          return;
        }
        const pdf = await reg.getPdf();
        const pdfPage = await pdf.getPage(page + 1);
        const vp = pdfPage.getViewport({ scale: 1 });
        const h = renderPageFrame(pdfPage, { scale: PREVIEW_W / Math.max(1, vp.width), quality: 1 });
        handle = h;
        const frame = await h.done;
        const c = canvasRef.current;
        if (!live || !frame || !c) return;
        c.width = frame.width;
        c.height = frame.height;
        c.getContext("2d")?.drawImage(frame, 0, 0);
        frame.width = 0;
        frame.height = 0;
        setView({ w: vp.width, h: vp.height });
      } catch {
        /* the preview is a nicety; Apply still works */
      }
    })();
    return () => {
      live = false;
      handle?.cancel();
    };
  }, [doc.id, page]);

  const size = s.fontSize;
  const lineH = size * 1.2;
  const lines = (i: number) => resolvePage(resolveFixed(s.boxes[i], doc), s, doc, page, nth).split("\n");

  return (
    <div className="hf-preview">
      <canvas ref={canvasRef} />
      {view && (
        <svg viewBox={`0 0 ${view.w} ${view.h}`} preserveAspectRatio="none">
          <rect
            x={s.margins.left}
            y={s.margins.top}
            width={Math.max(0, view.w - s.margins.left - s.margins.right)}
            height={Math.max(0, view.h - s.margins.top - s.margins.bottom)}
            fill="none"
            stroke="#2563eb"
            strokeOpacity={0.5}
            strokeDasharray="6 4"
            vectorEffect="non-scaling-stroke"
          />
          {[0, 1, 2, 3, 4, 5].map((i) => {
            const col = i % 3;
            const ls = lines(i);
            const x = col === 0 ? s.margins.left : col === 1 ? view.w / 2 : view.w - s.margins.right;
            return ls.map((ln, k) => {
              const y = i < 3 ? s.margins.top + size * 0.8 + k * lineH : view.h - s.margins.bottom - size * 0.2 - (ls.length - 1 - k) * lineH;
              return (
                <text
                  key={`${i}-${k}`}
                  x={x}
                  y={y}
                  fontSize={size}
                  fontFamily={cssFontFamily(s.fontFamily)}
                  fontWeight={s.bold ? "bold" : "normal"}
                  fontStyle={s.italic ? "italic" : "normal"}
                  textDecoration={s.underline ? "underline" : undefined}
                  fill={s.color}
                  textAnchor={col === 0 ? "start" : col === 1 ? "middle" : "end"}
                  style={{ whiteSpace: "pre", fontKerning: "none" }}
                >
                  {ln}
                </text>
              );
            });
          })}
        </svg>
      )}
    </div>
  );
}
