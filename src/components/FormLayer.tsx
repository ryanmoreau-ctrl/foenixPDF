/**
 * Interactive PDF AcroForm overlay mounted inside `PageView`.
 *
 * Lets users directly fill existing AcroForm fields (text, multiline, checkbox,
 * radio, dropdown, listbox, signature) right on the PDF page, and updates
 * `doc.formFields` (marking the document dirty so File -> Save embeds the filled
 * values and regenerates `/AP /N` appearance streams).
 */
import React from "react";
import type { PdfFormField } from "../types";
import { useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";

export function FormLayer({
  docId,
  pageIndex,
  scale,
  fields,
  interactive,
}: {
  docId: string;
  pageIndex: number;
  scale: number;
  fields: PdfFormField[];
  interactive: boolean;
}) {
  const dark = useAppStore((s) => !!s.preferences.workspaceDarkMode);
  const pageFields = fields.filter((f) => f.page === pageIndex);
  if (pageFields.length === 0) return null;

  const updateField = (id: string, patch: Partial<PdfFormField>) => {
    const ds = useDocStore.getState();
    const doc = ds.docs.find((d) => d.id === docId);
    if (!doc) return;
    const next = doc.formFields.map((f) => (f.id === id ? { ...f, ...patch } : f));
    ds.updateDoc(docId, { formFields: next, dirty: true });
  };

  return (
    <div
      className="form-layer"
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        zIndex: 4,
      }}
    >
      {pageFields.map((f) => {
        const style: React.CSSProperties = {
          position: "absolute",
          left: f.rect.x * scale,
          top: f.rect.y * scale,
          width: Math.max(10, f.rect.w * scale),
          height: Math.max(10, f.rect.h * scale),
          pointerEvents: interactive ? "auto" : "none",
          boxSizing: "border-box",
          fontSize: Math.max(8, (f.fontSize || 11) * scale),
          fontFamily: "Helvetica, Arial, sans-serif",
          background: dark
            ? f.readOnly
              ? "rgba(51, 65, 85, 0.45)"
              : "rgba(37, 99, 235, 0.24)"
            : f.readOnly
              ? "rgba(226, 232, 240, 0.45)"
              : "rgba(219, 234, 254, 0.35)",
          border: dark ? "1px solid rgba(96, 165, 250, 0.65)" : "1px solid rgba(37, 99, 235, 0.55)",
          borderRadius: 2,
          color: dark ? "#f8fafc" : "#0f172a",
          padding: f.kind === "checkbox" || f.kind === "radio" ? 0 : `0 ${Math.max(2, 3 * scale)}px`,
        };

        if (f.kind === "checkbox" || f.kind === "radio") {
          return (
            <label
              key={f.id}
              title={f.name}
              style={{
                ...style,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: f.readOnly ? "default" : "pointer",
              }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <input
                type={f.kind === "radio" ? "radio" : "checkbox"}
                name={f.kind === "radio" ? `${docId}-${f.name}` : undefined}
                checked={!!f.checked}
                disabled={f.readOnly}
                style={{ width: "80%", height: "80%", margin: 0, accentColor: "#2563eb" }}
                onChange={(e) => {
                  const checked = e.target.checked;
                  if (f.kind === "radio") {
                    const ds = useDocStore.getState();
                    const doc = ds.docs.find((d) => d.id === docId);
                    if (!doc) return;
                    const next = doc.formFields.map((x) => {
                      if (x.kind === "radio" && x.name === f.name) {
                        const on = x.id === f.id && checked;
                        return { ...x, checked: on, value: on ? x.exportValue || "Yes" : "Off" };
                      }
                      return x;
                    });
                    ds.updateDoc(docId, { formFields: next, dirty: true });
                  } else {
                    updateField(f.id, { checked, value: checked ? f.exportValue || "Yes" : "Off" });
                  }
                }}
              />
            </label>
          );
        }

        if (f.kind === "dropdown" || f.kind === "listbox") {
          const opts = f.options ?? [];
          return (
            <select
              key={f.id}
              title={f.name}
              value={f.value}
              disabled={f.readOnly}
              style={style}
              onPointerDown={(e) => e.stopPropagation()}
              onChange={(e) => updateField(f.id, { value: e.target.value })}
            >
              {!opts.includes(f.value) && <option value={f.value}>{f.value || ""}</option>}
              {opts.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          );
        }

        if (f.kind === "signature") {
          return (
            <button
              key={f.id}
              type="button"
              title={`Signature field: ${f.name} (click to sign)`}
              style={{
                ...style,
                background: "rgba(254, 243, 199, 0.5)",
                border: "1px dashed #d97706",
                color: "#92400e",
                fontWeight: 600,
                cursor: "pointer",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => useAppStore.getState().openDialog("security", { tab: "sign", fieldName: f.name, page: f.page, rect: f.rect })}
            >
              {f.value ? `✍ ${f.value}` : `✍ Sign: ${f.name}`}
            </button>
          );
        }

        if (f.multiline) {
          return (
            <textarea
              key={f.id}
              title={f.name}
              value={f.value}
              readOnly={f.readOnly}
              style={{ ...style, resize: "none", padding: Math.max(2, 3 * scale), lineHeight: 1.25 }}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
              onChange={(e) => updateField(f.id, { value: e.target.value })}
            />
          );
        }

        return (
          <input
            key={f.id}
            type="text"
            title={f.name}
            value={f.value}
            readOnly={f.readOnly}
            style={style}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            onChange={(e) => updateField(f.id, { value: e.target.value })}
          />
        );
      })}
    </div>
  );
}
