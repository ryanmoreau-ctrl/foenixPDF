import React, { useMemo, useState } from "react";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { Modal } from "./Modal";
import { ColorPicker } from "./ColorPicker";
import { useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { isTauri } from "../core/commands";
import { allSpacesOf, spaceHierarchyPath } from "../core/spaces";
import {
  DEFAULT_FLAG_COLOR,
  FLAG_COLOR_PRESETS,
  flagBoxSize,
  flagInkColor,
  listDocumentFlags,
} from "../core/flags";
import type { FlagAction, FlagDirection } from "../types";

// ---------------- Flag Properties Dialog ----------------

export function FlagPropertiesDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const dialogData = useAppStore((s) => s.dialogData) as { flagId?: string } | undefined;
  const selectedFlagId = useAppStore((s) => s.selectedFlagId);
  const setStatus = useAppStore((s) => s.setStatus);

  const flagId = dialogData?.flagId ?? selectedFlagId ?? undefined;
  const flag = useMemo(
    () => (doc && flagId ? listDocumentFlags(doc.markups, doc.flags).find((f) => f.id === flagId) ?? null : null),
    [doc, flagId],
  );
  const linkedMarkup = useMemo(
    () => (doc && flag?.kind === "linked" ? doc.markups.find((m) => m.id === flag.id) ?? null : null),
    [doc, flag],
  );

  const [title, setTitle] = useState(flag?.title ?? "Flag");
  const [color, setColor] = useState(flag?.color ?? DEFAULT_FLAG_COLOR);
  const [bold, setBold] = useState(flag?.bold ?? false);
  const [italic, setItalic] = useState(flag?.italic ?? false);
  const [direction, setDirection] = useState<FlagDirection>(flag?.direction ?? "right");
  const [fontSize, setFontSize] = useState<number>(linkedMarkup?.fontSize ?? 10);

  if (!doc || !flag) {
    return (
      <Modal title="Flag Properties" onClose={onClose}>
        <p className="dlg-hint">No flag selected.</p>
        <div className="dlg-actions">
          <button className="btn" onClick={onClose}>Close</button>
        </div>
      </Modal>
    );
  }

  const ink = flagInkColor(color);
  const previewTitle = title.trim() || "Flag";

  const save = (e?: React.FormEvent) => {
    e?.preventDefault();
    const cleanTitle = title.trim() || "Flag";
    const ds = useDocStore.getState();
    if (flag.kind === "linked" && linkedMarkup) {
      const oldDir = linkedMarkup.flagDirection ?? "right";
      let nextPoints = linkedMarkup.points;
      if (oldDir !== direction && linkedMarkup.points.length > 0) {
        const { w } = flagBoxSize({
          text: cleanTitle,
          fontSize,
          width: linkedMarkup.width,
          height: linkedMarkup.height,
          bold,
        });
        const dx = direction === "left" ? -(w - 2) : w - 2;
        nextPoints = linkedMarkup.points.map((pt) => ({ x: pt.x + dx, y: pt.y }));
      }
      ds.updateMarkup(doc.id, linkedMarkup.id, {
        text: cleanTitle,
        color,
        bold,
        italic,
        fontSize: Math.max(8, Math.min(24, fontSize || 10)),
        flagDirection: direction,
        points: nextPoints,
      });
      setStatus(`Updated linked flag “${cleanTitle}”`);
    } else {
      ds.updateFlag(doc.id, flag.id, {
        title: cleanTitle,
        color,
        bold,
        italic,
      });
      setStatus(`Updated unlinked flag “${cleanTitle}”`);
    }
    onClose();
  };

  return (
    <Modal title="Flag Properties" onClose={onClose}>
      <form onSubmit={save}>
        <div className="flag-preview-box">
          <div className="flag-preview-pennant" style={{ flexDirection: direction === "left" && flag.kind === "linked" ? "row-reverse" : "row" }}>
            <span className="flag-preview-pole" />
            <span
              className={`flag-preview-ribbon ${direction === "left" && flag.kind === "linked" ? "is-left" : ""}`}
              style={{
                background: color,
                color: ink,
                fontWeight: bold ? 700 : 500,
                fontStyle: italic ? "italic" : "normal",
              }}
            >
              {previewTitle}
            </span>
          </div>
          <span className={`flag-badge ${flag.kind === "linked" ? "is-linked" : "is-unlinked"}`}>
            {flag.kind === "linked" ? "Linked Flag" : "Unlinked Flag"}
          </span>
        </div>

        <label className="dlg-row">
          <span>Title</span>
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Flag title"
          />
        </label>

        <div className="dlg-row">
          <span>Color</span>
          <div className="flag-color-controls">
            <ColorPicker value={color} onChange={setColor} size="panel" title="Flag color" />
            <div className="flag-swatch-row">
              {FLAG_COLOR_PRESETS.map((p) => (
                <button
                  key={p.hex}
                  type="button"
                  className={`flag-swatch ${color.toLowerCase() === p.hex.toLowerCase() ? "active" : ""}`}
                  style={{ background: p.hex }}
                  title={p.name}
                  aria-label={p.name}
                  onClick={() => setColor(p.hex)}
                />
              ))}
            </div>
          </div>
        </div>

        <div className="dlg-row">
          <span>Style</span>
          <div className="prop-inline">
            <button
              type="button"
              className={`mini-btn ${bold ? "active" : ""}`}
              aria-pressed={bold}
              title="Bold"
              onClick={() => setBold((v) => !v)}
            >
              <b>B</b>
            </button>
            <button
              type="button"
              className={`mini-btn ${italic ? "active" : ""}`}
              aria-pressed={italic}
              title="Italic"
              onClick={() => setItalic((v) => !v)}
            >
              <i>I</i>
            </button>
          </div>
        </div>

        {flag.kind === "linked" && (
          <>
            <div className="dlg-row">
              <span>Direction</span>
              <div className="prop-inline">
                <button
                  type="button"
                  className={`mini-btn ${direction === "right" ? "active" : ""}`}
                  aria-pressed={direction === "right"}
                  onClick={() => setDirection("right")}
                >
                  Right →
                </button>
                <button
                  type="button"
                  className={`mini-btn ${direction === "left" ? "active" : ""}`}
                  aria-pressed={direction === "left"}
                  onClick={() => setDirection("left")}
                >
                  ← Left
                </button>
              </div>
            </div>
            <label className="dlg-row">
              <span>Font size (pt)</span>
              <input
                type="number"
                min={8}
                max={24}
                step={1}
                value={fontSize}
                onChange={(e) => setFontSize(Number(e.target.value) || 10)}
              />
            </label>
          </>
        )}

        {flag.kind === "linked" && (
          <p className="dlg-hint">
            Changes update both the Flags panel entry and the Linked Flag markup on the PDF page.
          </p>
        )}

        <div className="dlg-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary">OK</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- Flag Action Dialog (Unlinked Flags) ----------------

type ActionKind = FlagAction["kind"];

const ACTION_TABS: { kind: ActionKind; label: string }[] = [
  { kind: "page", label: "Jump to Page" },
  { kind: "space", label: "Jump to Space" },
  { kind: "view", label: "Snapshot View" },
  { kind: "url", label: "Hyperlink" },
  { kind: "file", label: "Open File" },
  { kind: "none", label: "None" },
];

export function FlagActionDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const dialogData = useAppStore((s) => s.dialogData) as
    | { flagId?: string; pickedSnapshot?: { page: number; rect: { x: number; y: number; w: number; h: number } } }
    | undefined;
  const selectedFlagId = useAppStore((s) => s.selectedFlagId);
  const setStatus = useAppStore((s) => s.setStatus);

  const flagId = dialogData?.flagId ?? selectedFlagId ?? undefined;
  const unlinked = useMemo(
    () => (doc && flagId ? doc.flags.find((f) => f.id === flagId) ?? null : null),
    [doc, flagId],
  );
  const spaces = useMemo(() => (doc ? allSpacesOf(doc.spaces, doc.markups) : []), [doc]);

  const initialAction: FlagAction = dialogData?.pickedSnapshot
    ? {
        kind: "view",
        page: dialogData.pickedSnapshot.page,
        rect: dialogData.pickedSnapshot.rect,
      }
    : unlinked?.action ?? { kind: "none" };

  const [kind, setKind] = useState<ActionKind>(initialAction.kind);
  const [page, setPage] = useState<number>(initialAction.page ?? doc?.currentPage ?? 0);
  const [fitMode, setFitMode] = useState<"fit-page" | "fit-width" | "actual" | "custom">(
    initialAction.fitMode ?? "fit-page",
  );
  const [zoomPct, setZoomPct] = useState<number>(Math.round((initialAction.zoom ?? 1) * 100));
  const [spaceId, setSpaceId] = useState<string>(initialAction.spaceId ?? spaces[0]?.id ?? "");
  const [viewPage, setViewPage] = useState<number>(
    dialogData?.pickedSnapshot?.page ?? (initialAction.kind === "view" ? initialAction.page ?? 0 : doc?.currentPage ?? 0),
  );
  const [viewRect, setViewRect] = useState<{ x: number; y: number; w: number; h: number } | undefined>(
    dialogData?.pickedSnapshot?.rect ?? initialAction.rect,
  );
  const [url, setUrl] = useState<string>(initialAction.url ?? "");
  const [filePath, setFilePath] = useState<string>(initialAction.path ?? "");

  if (!doc || !unlinked) {
    return (
      <Modal title="Flag Action" onClose={onClose}>
        <p className="dlg-hint">
          Select an unlinked flag to edit its Action. Linked flags automatically jump to their markup on the PDF page.
        </p>
        <div className="dlg-actions">
          <button className="btn" onClick={onClose}>Close</button>
        </div>
      </Modal>
    );
  }

  const pickRectangle = () => {
    const id = unlinked.id;
    onClose();
    useAppStore.getState().startRegionPick({
      purpose: "flagSnapshot",
      label: `Snapshot View for “${unlinked.title}”`,
      onPicked: (pickedPage, rect) => {
        useAppStore.getState().openDialog("flagAction", {
          flagId: id,
          pickedSnapshot: { page: pickedPage, rect },
        });
      },
    });
  };

  const browseFile = async () => {
    if (!isTauri) return;
    const picked = await dialogOpen({ multiple: false });
    if (typeof picked === "string") setFilePath(picked);
  };

  const save = (e?: React.FormEvent) => {
    e?.preventDefault();
    let action: FlagAction;
    switch (kind) {
      case "page":
        action = {
          kind: "page",
          page: Math.max(0, Math.min(doc.numPages - 1, page)),
          fitMode,
          ...(fitMode === "custom" ? { zoom: Math.max(0.1, Math.min(64, zoomPct / 100)) } : {}),
        };
        break;
      case "space":
        if (!spaceId) {
          setStatus("Choose a Space for this action (or draw a Space first)");
          return;
        }
        action = { kind: "space", spaceId };
        break;
      case "view":
        action = {
          kind: "view",
          page: Math.max(0, Math.min(doc.numPages - 1, viewPage)),
          ...(viewRect ? { rect: viewRect } : {}),
        };
        break;
      case "url":
        action = { kind: "url", url: url.trim() };
        break;
      case "file":
        action = { kind: "file", path: filePath.trim() };
        break;
      default:
        action = { kind: "none" };
    }
    useDocStore.getState().updateFlag(doc.id, unlinked.id, { action });
    setStatus(`Saved action for flag “${unlinked.title}”`);
    onClose();
  };

  return (
    <Modal title={`Action — ${unlinked.title}`} onClose={onClose} wide>
      <form onSubmit={save}>
        <div className="flag-action-tabs" role="tablist" aria-label="Action type">
          {ACTION_TABS.map((t) => (
            <button
              key={t.kind}
              type="button"
              role="tab"
              aria-selected={kind === t.kind}
              className={`mini-btn ${kind === t.kind ? "active" : ""}`}
              onClick={() => setKind(t.kind)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flag-action-body">
          {kind === "page" && (
            <>
              <label className="dlg-row">
                <span>Jump to Page</span>
                <select value={page} onChange={(e) => setPage(Number(e.target.value))}>
                  {Array.from({ length: doc.numPages }, (_, i) => (
                    <option key={i} value={i}>
                      Page {doc.pageLabels[i] ? `${doc.pageLabels[i]} (${i + 1})` : i + 1}
                    </option>
                  ))}
                </select>
              </label>
              <label className="dlg-row">
                <span>Scale</span>
                <select value={fitMode} onChange={(e) => setFitMode(e.target.value as typeof fitMode)}>
                  <option value="fit-page">Fit Page</option>
                  <option value="fit-width">Fit Width</option>
                  <option value="actual">Actual Size (100%)</option>
                  <option value="custom">Custom Zoom %</option>
                </select>
              </label>
              {fitMode === "custom" && (
                <label className="dlg-row">
                  <span>Zoom (%)</span>
                  <input
                    type="number"
                    min={10}
                    max={6400}
                    step={10}
                    value={zoomPct}
                    onChange={(e) => setZoomPct(Number(e.target.value) || 100)}
                  />
                </label>
              )}
            </>
          )}

          {kind === "space" && (
            <>
              {spaces.length === 0 ? (
                <p className="dlg-hint">
                  No Spaces exist in this PDF yet. Create one in the Spaces panel first, then pick it here.
                </p>
              ) : (
                <label className="dlg-row">
                  <span>Target Space</span>
                  <select value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
                    {spaces.map((sp) => (
                      <option key={sp.id} value={sp.id}>
                        {spaceHierarchyPath(sp, spaces)} (p. {doc.pageLabels[sp.page] ?? sp.page + 1})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <p className="dlg-hint">
                If the targeted Space is deleted later, this flag automatically converts into a Snapshot View of the same area.
              </p>
            </>
          )}

          {kind === "view" && (
            <>
              <div className="dlg-row">
                <span>Target Area</span>
                <div className="prop-inline" style={{ flexWrap: "wrap" }}>
                  <button type="button" className="btn btn-sm" onClick={pickRectangle}>
                    Get Rectangle…
                  </button>
                  {viewRect ? (
                    <span className="dlg-hint" style={{ margin: 0 }}>
                      Page {doc.pageLabels[viewPage] ?? viewPage + 1} · {Math.round(viewRect.w)}×{Math.round(viewRect.h)} pt
                    </span>
                  ) : (
                    <span className="dlg-hint" style={{ margin: 0 }}>
                      No rectangle captured yet (will fit page {doc.pageLabels[viewPage] ?? viewPage + 1})
                    </span>
                  )}
                </div>
              </div>
              <label className="dlg-row">
                <span>Page</span>
                <select value={viewPage} onChange={(e) => setViewPage(Number(e.target.value))}>
                  {Array.from({ length: doc.numPages }, (_, i) => (
                    <option key={i} value={i}>
                      Page {doc.pageLabels[i] ? `${doc.pageLabels[i]} (${i + 1})` : i + 1}
                    </option>
                  ))}
                </select>
              </label>
              <p className="dlg-hint">
                Click “Get Rectangle…” to drag a box directly on any page — clicking the flag will zoom and center directly on that area.
              </p>
            </>
          )}

          {kind === "url" && (
            <label className="dlg-row">
              <span>Hyperlink URL</span>
              <input
                type="url"
                placeholder="https://example.com"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          )}

          {kind === "file" && (
            <div className="dlg-row">
              <span>File Path</span>
              <div className="prop-inline" style={{ flex: 1 }}>
                <input
                  style={{ flex: 1 }}
                  placeholder="/path/to/file.pdf"
                  value={filePath}
                  onChange={(e) => setFilePath(e.target.value)}
                />
                {isTauri && (
                  <button type="button" className="mini-btn" onClick={() => void browseFile()}>
                    Browse…
                  </button>
                )}
              </div>
            </div>
          )}

          {kind === "none" && (
            <p className="dlg-hint">
              This flag will have no action when clicked.
            </p>
          )}
        </div>

        <div className="dlg-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary">OK</button>
        </div>
      </form>
    </Modal>
  );
}
