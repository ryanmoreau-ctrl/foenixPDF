import React, { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { docRegistry, useDocStore } from "../../store/docStore";
import { getOptionalContentGroups, setOcgVisibility, type OcgGroup } from "../../core/pdfjs";
import { nativeDocInfo, nativeSetOcgVisibility, onDocInfoUpdated, useJsRenderer } from "../../core/nativeRender";
import { useRenderBus } from "../../store/renderBus";
import { Section } from "./Section";
import { askConfirm, askText } from "../../core/ask";

export function LayersPanel() {
  const doc = useDocStore(
    useShallow((s) => {
      const d = s.docs.find((x) => x.id === s.activeId);
      return d ? { id: d.id, layers: d.layers, markups: d.markups } : null;
    }),
  );
  const updateDoc = useDocStore((s) => s.updateDoc);
  const bump = useRenderBus((s) => s.bump);
  const [ocgs, setOcgs] = useState<OcgGroup[]>([]);

  useEffect(() => {
    setOcgs([]);
    if (!doc) return;
    let cancelled = false;
    const load = async () => {
      const info = await nativeDocInfo(doc.id);
      if (cancelled) return;
      if (info !== null) {
        setOcgs(info.ocgs);
        return;
      }
      const reg = docRegistry.get(doc.id);
      if (reg) {
        const pdf = await reg.getPdf();
        const list = await getOptionalContentGroups(pdf);
        if (!cancelled) setOcgs(list);
      }
    };
    void load();
    const off = onDocInfoUpdated((updatedId) => {
      if (updatedId === doc.id && !cancelled) void load();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [doc?.id]);

  if (!doc) return <div className="panel-empty">No document open</div>;

  const toggleLayer = (name: string) => {
    updateDoc(doc.id, { layers: doc.layers.map((l) => (l.name === name ? { ...l, visible: !l.visible } : l)) });
  };
  const toggleLock = (name: string) => {
    updateDoc(doc.id, { layers: doc.layers.map((l) => (l.name === name ? { ...l, locked: !l.locked } : l)) });
  };
  const addLayer = async () => {
    const name = await askText({ title: "New layer", message: "Name for the layer:", initial: "New Layer", confirmLabel: "Add" });
    if (name && !doc.layers.some((l) => l.name === name)) {
      updateDoc(doc.id, { layers: [...doc.layers, { name, visible: true, locked: false }] });
    }
  };
  const removeLayer = async (name: string) => {
    if (doc.layers.length <= 1) return;
    const fallback = doc.layers.find((l) => l.name !== name)!.name;
    const ok = await askConfirm({
      title: "Delete layer",
      message: `Delete the layer “${name}”?\n\nIts markups are not deleted — they move to “${fallback}”.`,
      confirmLabel: "Delete layer",
      danger: true,
    });
    if (!ok) return;
    updateDoc(doc.id, {
      layers: doc.layers.filter((l) => l.name !== name),
      markups: doc.markups.map((m) => (m.layer === name ? { ...m, layer: fallback } : m)),
    });
  };

  const counts = new Map<string, number>();
  for (const m of doc.markups) counts.set(m.layer, (counts.get(m.layer) ?? 0) + 1);

  return (
    <div className="layers">
      <Section
        id="layers:markup"
        title="Markup layers"
        count={doc.layers.length}
        actions={<button className="mini-btn" title="Add a markup layer" onClick={() => void addLayer()}>+ Layer</button>}
      >
      {doc.layers.map((l) => (
        <div key={l.name} className="layer-row">
          <button className={`eye ${l.visible ? "on" : ""}`} title={l.visible ? "Hide" : "Show"} onClick={() => toggleLayer(l.name)}>
            {l.visible ? "👁" : "–"}
          </button>
          <span className="layer-name" onDoubleClick={async () => {
            const n = await askText({ title: "Rename layer", message: "New name:", initial: l.name, confirmLabel: "Rename" });
            if (n && !doc.layers.some((x) => x.name === n)) {
              updateDoc(doc.id, {
                layers: doc.layers.map((x) => (x.name === l.name ? { ...x, name: n } : x)),
                markups: doc.markups.map((m) => (m.layer === l.name ? { ...m, layer: n } : m)),
              });
            }
          }}>
            {l.name}
          </span>
          <span className="layer-count">{counts.get(l.name) ?? 0}</span>
          <button className={`lock ${l.locked ? "on" : ""}`} title={l.locked ? "Unlock" : "Lock"} onClick={() => toggleLock(l.name)}>
            {l.locked ? "🔒" : "🔓"}
          </button>
          {doc.layers.length > 1 && (
            <button className="mini-btn" title="Delete layer" onClick={() => void removeLayer(l.name)}>×</button>
          )}
        </div>
      ))}
      </Section>

      {ocgs.length > 0 && (
        <Section id="layers:ocg" title="PDF content layers (OCG)" count={ocgs.length}>
          {ocgs.map((g) => (
            <div key={g.id} className="layer-row">
              <button
                className={`eye ${g.visible ? "on" : ""}`}
                onClick={async () => {
                  const next = ocgs.map((x) => (x.id === g.id ? { ...x, visible: !x.visible } : x));
                  const hiddenIds = next.filter((x) => !x.visible).map((x) => x.id);
                  // Prefer native PDFium OCG switching so the document keeps
                  // full native tile speed instead of falling back to pdf.js.
                  const okNative = await nativeSetOcgVisibility(doc.id, hiddenIds);
                  const reg = docRegistry.get(doc.id);
                  if (reg?.pdf) {
                    // Keep pdf.js OCG state in sync only if pdf.js was already loaded
                    await setOcgVisibility(reg.pdf, g.id, !g.visible).catch(() => void 0);
                  }
                  if (!okNative && reg) {
                    const pdf = await reg.getPdf();
                    await setOcgVisibility(pdf, g.id, !g.visible).catch(() => void 0);
                    useJsRenderer(doc.id);
                  }
                  setOcgs(next);
                  bump();
                }}
              >
                {g.visible ? "👁" : "–"}
              </button>
              <span className="layer-name">{g.name}</span>
            </div>
          ))}
        </Section>
      )}
    </div>
  );
}
