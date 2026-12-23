/**
 * Interactive PDF AcroForm overlay mounted inside `PageView`.
 *
 * Native PDFium (`FPDF_FFLDraw`) renders unmodified existing AcroForm widgets
 * directly onto the page canvas at full vector sharpness using the PDF's own
 * `/AP /N` appearance streams and `/DA` typography. To avoid double-rendering,
 * font-size mismatches, and clipping, this layer:
 *
 * 1. Leaves unmodified existing fields unobstructed at rest, mounting only a
 *    lightweight transparent click/hover hotspot when `interactive` is true.
 * 2. Mounts an opaque, properly scaled inline editor when a field is clicked
 *    (supporting `Tab` / `Shift+Tab` stepping and `Escape` / `Enter` commit).
 * 3. Renders an opaque, cleanly scaled cover for any field that was modified
 *    in memory (`f.modified`) or newly authored (`f.isNew`) so edits stay
 *    crisp over the pre-save canvas until the file is saved & reloaded.
 */
import React, { useEffect, useState } from "react";
import type { PdfFormField } from "../types";
import { useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";

function computeFieldFontSizePx(f: PdfFormField, scale: number): number {
  const rawPt =
    f.fontSize && f.fontSize > 0
      ? f.fontSize
      : f.multiline
        ? Math.min(9.5, Math.max(6, f.rect.h * 0.65))
        : Math.min(12, Math.max(6, f.rect.h * 0.72));
  const fitPt = f.multiline ? rawPt : Math.min(rawPt, Math.max(5.5, f.rect.h * 0.86));
  return Math.max(4, fitPt * scale);
}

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
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  useEffect(() => {
    if (!interactive && activeId !== null) {
      setActiveId(null);
    }
  }, [interactive, activeId]);

  const pageFields = fields.filter((f) => f.page === pageIndex);
  if (pageFields.length === 0) return null;

  const editablePageFields = pageFields.filter((f) => !f.readOnly && f.kind !== "signature");

  const stepFocus = (currentId: string, dir: 1 | -1) => {
    const idx = editablePageFields.findIndex((f) => f.id === currentId);
    if (idx < 0 || editablePageFields.length <= 1) {
      setActiveId(null);
      return;
    }
    const nextIdx = (idx + dir + editablePageFields.length) % editablePageFields.length;
    const nextField = editablePageFields[nextIdx];
    if (nextField.kind === "checkbox" || nextField.kind === "radio") {
      setActiveId(null);
    } else {
      setActiveId(nextField.id);
    }
  };

  const updateField = (f: PdfFormField, patch: Partial<PdfFormField>) => {
    const ds = useDocStore.getState();
    const doc = ds.docs.find((d) => d.id === docId);
    if (!doc) return;
    // Sync sibling non-radio widgets sharing the same PDF field name (`/T`),
    // matching ISO 32000 AcroForm behaviour (e.g. repeated JobNumber fields).
    const syncByName =
      f.kind !== "radio" &&
      f.kind !== "checkbox" &&
      f.kind !== "signature" &&
      f.name.trim().length > 0 &&
      "value" in patch;
    const next = doc.formFields.map((x) => {
      if (x.id === f.id) return { ...x, ...patch, modified: true };
      if (syncByName && x.name === f.name && x.kind === f.kind) {
        return { ...x, value: patch.value!, modified: true };
      }
      return x;
    });
    ds.updateDoc(docId, { formFields: next, dirty: true });
  };

  const toggleButtonField = (f: PdfFormField) => {
    if (f.readOnly) return;
    const ds = useDocStore.getState();
    const doc = ds.docs.find((d) => d.id === docId);
    if (!doc) return;
    if (f.kind === "radio") {
      const next = doc.formFields.map((x) => {
        if (x.kind === "radio" && x.name === f.name) {
          const on = x.id === f.id;
          return { ...x, checked: on, value: on ? x.exportValue || "Yes" : "Off", modified: true };
        }
        return x;
      });
      ds.updateDoc(docId, { formFields: next, dirty: true });
    } else {
      const checked = !f.checked;
      const next = doc.formFields.map((x) =>
        x.id === f.id ? { ...x, checked, value: checked ? f.exportValue || "Yes" : "Off", modified: true } : x,
      );
      ds.updateDoc(docId, { formFields: next, dirty: true });
    }
  };

  const paperBg = dark ? "#1e293b" : "#ffffff";
  const textColor = dark ? "#f8fafc" : "#0f172a";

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
        const isActive = interactive && activeId === f.id && !f.readOnly;
        const isHovered = interactive && hoveredId === f.id && !f.readOnly;
        const showVisual = isActive || !!f.modified || !!f.isNew;

        const left = f.rect.x * scale;
        const top = f.rect.y * scale;
        const width = Math.max(6, f.rect.w * scale);
        const height = Math.max(6, f.rect.h * scale);
        const fontSizePx = computeFieldFontSizePx(f, scale);
        const textAlign = f.textAlign ?? "left";

        // Unmodified existing field at rest: let PDFium's native canvas rendering
        // show cleanly with zero duplicate text or clipping; mount only a subtle
        // interactive hotspot when the Select tool is active.
        if (!showVisual) {
          if (!interactive || f.readOnly) return null;
          const isSig = f.kind === "signature";
          return (
            <div
              key={f.id}
              title={isSig ? `Signature field: ${f.name} (click to sign)` : `${f.name} (click to edit)`}
              style={{
                position: "absolute",
                left,
                top,
                width,
                height,
                pointerEvents: "auto",
                boxSizing: "border-box",
                cursor: f.kind === "text" ? "text" : "pointer",
                borderRadius: 2,
                background: isHovered
                  ? isSig
                    ? "rgba(245, 158, 11, 0.14)"
                    : dark
                      ? "rgba(59, 130, 246, 0.22)"
                      : "rgba(59, 130, 246, 0.10)"
                  : "transparent",
                border: isHovered
                  ? isSig
                    ? "1px dashed #d97706"
                    : "1px solid rgba(37, 99, 235, 0.65)"
                  : "1px solid transparent",
              }}
              onPointerEnter={() => setHoveredId(f.id)}
              onPointerLeave={() => setHoveredId((cur) => (cur === f.id ? null : cur))}
              onPointerDown={(e) => {
                e.stopPropagation();
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (isSig) {
                  useAppStore
                    .getState()
                    .openDialog("security", { tab: "sign", fieldName: f.name, page: f.page, rect: f.rect });
                } else if (f.kind === "checkbox" || f.kind === "radio") {
                  toggleButtonField(f);
                } else {
                  setActiveId(f.id);
                }
              }}
            />
          );
        }

        const baseBox: React.CSSProperties = {
          position: "absolute",
          left,
          top,
          width,
          height,
          pointerEvents: interactive ? "auto" : "none",
          boxSizing: "border-box",
          fontSize: fontSizePx,
          fontFamily: "Helvetica, Arial, sans-serif",
          textAlign,
          color: textColor,
          background: f.isNew
            ? dark
              ? "rgba(30, 58, 138, 0.85)"
              : "#eff6ff"
            : paperBg,
          border: isActive
            ? "1.5px solid #2563eb"
            : isHovered || f.isNew
              ? dark
                ? "1px solid rgba(96, 165, 250, 0.75)"
                : "1px solid rgba(37, 99, 235, 0.6)"
              : "1px solid transparent",
          borderRadius: 1,
          outline: "none",
          margin: 0,
        };

        if (f.kind === "checkbox" || f.kind === "radio") {
          return (
            <div
              key={f.id}
              title={f.name}
              style={{
                ...baseBox,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                border: isHovered
                  ? "1px solid #2563eb"
                  : `1px solid ${dark ? "#94a3b8" : "#0f172a"}`,
                borderRadius: f.kind === "radio" ? "50%" : 1,
                cursor: interactive && !f.readOnly ? "pointer" : "default",
                padding: 0,
              }}
              onPointerEnter={() => setHoveredId(f.id)}
              onPointerLeave={() => setHoveredId((cur) => (cur === f.id ? null : cur))}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                toggleButtonField(f);
              }}
            >
              {f.checked &&
                (f.kind === "radio" ? (
                  <span
                    style={{
                      width: "56%",
                      height: "56%",
                      borderRadius: "50%",
                      background: textColor,
                      display: "block",
                    }}
                  />
                ) : (
                  <svg viewBox="0 0 12 12" style={{ width: "84%", height: "84%", display: "block" }}>
                    <path
                      d="M2 6.2 L4.8 9.2 L10.2 2.6"
                      fill="none"
                      stroke={textColor}
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ))}
            </div>
          );
        }

        if (f.kind === "signature") {
          return (
            <button
              key={f.id}
              type="button"
              title={`Signature field: ${f.name} (click to sign)`}
              style={{
                ...baseBox,
                background: "rgba(254, 243, 199, 0.85)",
                border: "1px dashed #d97706",
                color: "#92400e",
                fontWeight: 600,
                cursor: "pointer",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                padding: `0 ${Math.max(2, 3 * scale)}px`,
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() =>
                useAppStore
                  .getState()
                  .openDialog("security", { tab: "sign", fieldName: f.name, page: f.page, rect: f.rect })
              }
            >
              {f.value ? `✍ ${f.value}` : `✍ Sign: ${f.name}`}
            </button>
          );
        }

        if (f.kind === "dropdown" || f.kind === "listbox") {
          const opts = f.options ?? [];
          if (!isActive) {
            // Render cleanly without native browser dropdown chrome squeezing narrow PDF boxes.
            return (
              <div
                key={f.id}
                title={`${f.name} (click to choose)`}
                style={{
                  ...baseBox,
                  display: "flex",
                  alignItems: "center",
                  padding: `0 ${Math.max(1, 2 * scale)}px`,
                  overflow: "hidden",
                  whiteSpace: "nowrap",
                  lineHeight: 1,
                  cursor: interactive && !f.readOnly ? "pointer" : "default",
                }}
                onPointerEnter={() => setHoveredId(f.id)}
                onPointerLeave={() => setHoveredId((cur) => (cur === f.id ? null : cur))}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (interactive && !f.readOnly) setActiveId(f.id);
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", flex: 1 }}>{f.value}</span>
              </div>
            );
          }
          return (
            <select
              key={f.id}
              autoFocus
              title={f.name}
              value={f.value}
              disabled={f.readOnly}
              style={{
                ...baseBox,
                padding: 0,
                lineHeight: 1,
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape") {
                  setActiveId(null);
                } else if (e.key === "Tab") {
                  e.preventDefault();
                  stepFocus(f.id, e.shiftKey ? -1 : 1);
                }
              }}
              onBlur={() => setActiveId((cur) => (cur === f.id ? null : cur))}
              onChange={(e) => {
                updateField(f, { value: e.target.value });
                setActiveId(null);
              }}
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

        if (f.multiline) {
          if (!isActive) {
            return (
              <div
                key={f.id}
                title={`${f.name} (click to edit)`}
                style={{
                  ...baseBox,
                  padding: `${Math.max(0.5, 1.5 * scale)}px ${Math.max(1, 2 * scale)}px`,
                  lineHeight: 1.18,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  overflow: "hidden",
                  cursor: interactive && !f.readOnly ? "text" : "default",
                }}
                onPointerEnter={() => setHoveredId(f.id)}
                onPointerLeave={() => setHoveredId((cur) => (cur === f.id ? null : cur))}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (interactive && !f.readOnly) setActiveId(f.id);
                }}
              >
                {f.value}
              </div>
            );
          }
          return (
            <textarea
              key={f.id}
              autoFocus
              title={f.name}
              value={f.value}
              readOnly={f.readOnly}
              style={{
                ...baseBox,
                resize: "none",
                padding: `${Math.max(0.5, 1.5 * scale)}px ${Math.max(1, 2 * scale)}px`,
                lineHeight: 1.18,
                overflow: "auto",
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape") {
                  setActiveId(null);
                } else if (e.key === "Tab") {
                  e.preventDefault();
                  stepFocus(f.id, e.shiftKey ? -1 : 1);
                }
              }}
              onBlur={() => setActiveId((cur) => (cur === f.id ? null : cur))}
              onChange={(e) => updateField(f, { value: e.target.value })}
            />
          );
        }

        if (!isActive) {
          return (
            <div
              key={f.id}
              title={`${f.name} (click to edit)`}
              style={{
                ...baseBox,
                display: "flex",
                alignItems: "center",
                padding: `0 ${Math.max(1, 2 * scale)}px`,
                overflow: "hidden",
                whiteSpace: "nowrap",
                lineHeight: 1,
                cursor: interactive && !f.readOnly ? "text" : "default",
              }}
              onPointerEnter={() => setHoveredId(f.id)}
              onPointerLeave={() => setHoveredId((cur) => (cur === f.id ? null : cur))}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (interactive && !f.readOnly) setActiveId(f.id);
              }}
            >
              <span style={{ width: "100%", textAlign, overflow: "hidden", textOverflow: "ellipsis" }}>
                {f.value}
              </span>
            </div>
          );
        }

        return (
          <input
            key={f.id}
            autoFocus
            type="text"
            title={f.name}
            value={f.value}
            readOnly={f.readOnly}
            style={{
              ...baseBox,
              padding: `0 ${Math.max(1, 2 * scale)}px`,
              lineHeight: 1,
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape" || e.key === "Enter") {
                setActiveId(null);
              } else if (e.key === "Tab") {
                e.preventDefault();
                stepFocus(f.id, e.shiftKey ? -1 : 1);
              }
            }}
            onBlur={() => setActiveId((cur) => (cur === f.id ? null : cur))}
            onChange={(e) => updateField(f, { value: e.target.value })}
          />
        );
      })}
    </div>
  );
}
