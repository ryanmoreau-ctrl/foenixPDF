/**
 * Bluebeam Revu–style Stamp Editor toolbar shown whenever the active tab is a
 * Stamp Editor session (`doc.stampEdit`).
 *
 * Gives direct access to Stamp Name (Subject), canvas Width × Height, Opacity,
 * Blend Mode, the grouped Dynamic Text token inserter (`&[User]`, `&[File]`,
 * `&[Date]`, `&[Time]`, `&[Prompt:...]`, etc.), Logo insertion, Save (`Ctrl+S`),
 * Save & Place, and Export `.pdf`.
 */
import React, { useEffect, useRef, useState } from "react";
import { useDocStore } from "../store/docStore";
import { closeDocumentInteractive } from "../core/actions";
import { STAMP_DYNAMIC_TOKENS, type StampBlendMode } from "../core/stamps";
import {
  exportStampFromTab,
  insertDynamicTokenInStamp,
  insertLogoInStamp,
  resizeStampTab,
  saveAndUseStampFromTab,
  saveStampFromTab,
} from "../core/stampEditor";

const DYNAMIC_GROUPS: ("File & User" | "Date & Time" | "Interactive")[] = ["File & User", "Date & Time", "Interactive"];

export function StampEditorBar() {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId) ?? null);
  const updateDoc = useDocStore((s) => s.updateDoc);

  const se = doc?.stampEdit;
  const pageW = doc?.pageSizes[0]?.w ?? se?.width ?? 180;
  const pageH = doc?.pageSizes[0]?.h ?? se?.height ?? 72;

  const [wInput, setWInput] = useState(String(Math.round(pageW)));
  const [hInput, setHInput] = useState(String(Math.round(pageH)));
  const [dynOpen, setDynOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const dynRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setWInput(String(Math.round(pageW)));
    setHInput(String(Math.round(pageH)));
  }, [doc?.id, pageW, pageH]);

  useEffect(() => {
    if (!dynOpen) return;
    const onDown = (e: MouseEvent) => {
      if (dynRef.current && !dynRef.current.contains(e.target as Node)) setDynOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [dynOpen]);

  if (!doc || !se) return null;

  const patchSession = (patch: Partial<typeof se>) => {
    updateDoc(doc.id, {
      dirty: true,
      ...(patch.name !== undefined ? { name: `Stamp: ${patch.name || "Custom Stamp"}` } : {}),
      stampEdit: { ...se, ...patch },
    });
  };

  const commitSize = () => {
    const nw = parseFloat(wInput);
    const nh = parseFloat(hInput);
    if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw < 24 || nh < 18) {
      setWInput(String(Math.round(pageW)));
      setHInput(String(Math.round(pageH)));
      return;
    }
    if (Math.abs(nw - pageW) >= 0.5 || Math.abs(nh - pageH) >= 0.5) {
      void resizeStampTab(doc.id, nw, nh);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await saveStampFromTab(doc.id);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAndUse = async () => {
    setSaving(true);
    try {
      await saveAndUseStampFromTab(doc.id);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="stamp-editor-bar">
      <span className="seb-badge" title="Editing Stamp — design using Text Box, Shapes, Lines, Images, and Dynamic fields">
        <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden>
          <rect x="2" y="4" width="12" height="8" rx="1.5" />
          <path d="M5 8h6" />
        </svg>
        Stamp Editor
      </span>

      <label className="seb-field" title="Stamp name shown in Tools → Stamp and written as the markup Subject">
        <span>Name</span>
        <input
          value={se.name}
          onChange={(e) => patchSession({ name: e.target.value })}
          style={{ width: 150 }}
          placeholder="Stamp name"
        />
      </label>

      <div className="seb-field" title="Stamp width × height in PDF points (72 pt = 1 in)">
        <span>Size</span>
        <input
          type="number"
          min={24}
          max={1200}
          step={6}
          value={wInput}
          onChange={(e) => setWInput(e.target.value)}
          onBlur={commitSize}
          onKeyDown={(e) => e.key === "Enter" && commitSize()}
          style={{ width: 54 }}
        />
        <span className="seb-x">×</span>
        <input
          type="number"
          min={18}
          max={1200}
          step={6}
          value={hInput}
          onChange={(e) => setHInput(e.target.value)}
          onBlur={commitSize}
          onKeyDown={(e) => e.key === "Enter" && commitSize()}
          style={{ width: 54 }}
        />
        <span className="seb-unit">pt ({(pageW / 72).toFixed(2)}″×{(pageH / 72).toFixed(2)}″)</span>
      </div>

      <label className="seb-field" title="Overall opacity when this stamp is placed on a drawing">
        <span>Opacity</span>
        <input
          type="number"
          min={10}
          max={100}
          step={5}
          value={Math.round((se.opacity ?? 1) * 100)}
          onChange={(e) => patchSession({ opacity: Math.max(0.1, Math.min(1, Number(e.target.value) / 100)) })}
          style={{ width: 48 }}
        />
        <span className="seb-unit">%</span>
      </label>

      <label className="seb-field" title="Blend mode when stamped onto a PDF page (Multiply lets underlying linework show through)">
        <span>Blend</span>
        <select
          value={se.blendMode}
          onChange={(e) => patchSession({ blendMode: e.target.value as StampBlendMode })}
        >
          <option value="normal">Normal</option>
          <option value="multiply">Multiply</option>
          <option value="darken">Darken</option>
        </select>
      </label>

      <div className="seb-sep" />

      <div className="seb-dyn-wrap" ref={dynRef}>
        <button
          type="button"
          className="mini-btn seb-dyn-btn"
          title="Insert Bluebeam-style dynamic text (&[User], &[Date], &[Time], &[File], &[Prompt:…]) into the selected text box or as a new field"
          onClick={() => setDynOpen((o) => !o)}
        >
          ⚡ Dynamic ▾
        </button>
        {dynOpen && (
          <div className="seb-dyn-menu">
            {DYNAMIC_GROUPS.map((group) => (
              <div key={group} className="seb-dyn-group">
                <div className="seb-dyn-head">{group}</div>
                {STAMP_DYNAMIC_TOKENS.filter((t) => t.group === group).map((t) => (
                  <button
                    key={t.token}
                    type="button"
                    className="seb-dyn-item"
                    onClick={() => {
                      setDynOpen(false);
                      void insertDynamicTokenInStamp(doc.id, t.token);
                    }}
                  >
                    <span>{t.label}</span>
                    <code>{t.token}</code>
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      <button
        type="button"
        className="mini-btn"
        title="Insert a PNG, JPEG, or WebP company logo onto this stamp"
        onClick={() => insertLogoInStamp(doc.id)}
      >
        + Logo
      </button>

      <div className="seb-spacer" />

      <button
        type="button"
        className="mini-btn"
        disabled={saving}
        title="Export this stamp as a standalone .pdf file (compatible with Bluebeam Revu)"
        onClick={() => void exportStampFromTab(doc.id)}
      >
        Export .pdf…
      </button>
      <button
        type="button"
        className="mini-btn"
        disabled={saving}
        title="Save changes to the Stamp Library (Ctrl+S)"
        onClick={() => void handleSave()}
      >
        {saving ? "Saving…" : "Save Stamp"}
      </button>
      <button
        type="button"
        className="mini-btn active"
        disabled={saving}
        title="Save stamp, close editor, and arm it for placement (S)"
        onClick={() => void handleSaveAndUse()}
      >
        Save &amp; Place
      </button>
      <button
        type="button"
        className="mini-btn"
        title="Close Stamp Editor tab"
        onClick={() => void closeDocumentInteractive(doc.id)}
      >
        Close
      </button>
    </div>
  );
}
