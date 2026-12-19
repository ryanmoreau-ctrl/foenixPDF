import React, { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { Viewport } from "./Viewport";

/**
 * The document area, split into panes (external AEC MultiView). One pane is the
 * ordinary unsplit case; beyond that the panes lie along a single axis with
 * draggable dividers between them, and each keeps its own zoom and page.
 */
export const SplitWorkspace = React.memo(function SplitWorkspace() {
  // Subscribe only to pane identity/document bindings, NOT zoom or scroll, so
  // zooming one pane never re-renders the workspace shell or sibling panes.
  const paneSlots = useAppStore(
    useShallow((s) => s.panes.map((p) => `${p.id}\0${p.docId ?? ""}`)),
  );
  const axis = useAppStore((s) => s.paneAxis);
  const sizes = useAppStore((s) => s.paneSizes);
  const activePane = useAppStore((s) => s.activePane);
  const setActivePane = useAppStore((s) => s.setActivePane);
  const setPaneSizes = useAppStore((s) => s.setPaneSizes);
  const reconcilePanes = useAppStore((s) => s.reconcilePanes);
  const docs = useDocStore((s) => s.docs);
  const activeId = useDocStore((s) => s.activeId);
  const setActive = useDocStore((s) => s.setActive);
  const ref = useRef<HTMLDivElement>(null);

  // Keep panes pointing at documents that are actually open, and let the tab
  // bar's selection land in the focused pane.
  useEffect(() => {
    reconcilePanes(docs.map((d) => d.id), activeId);
  }, [docs, activeId, reconcilePanes]);

  const vertical = axis === "vertical";

  const startResize = (e: React.PointerEvent, i: number) => {
    e.preventDefault();
    const host = ref.current;
    if (!host) return;
    const total = vertical ? host.clientWidth : host.clientHeight;
    const start = vertical ? e.clientX : e.clientY;
    const before = sizes[i];
    const after = sizes[i + 1];
    const move = (ev: PointerEvent) => {
      const delta = ((vertical ? ev.clientX : ev.clientY) - start) / total;
      // a divider only moves the two panes it sits between
      const min = 0.05;
      const d = Math.max(-before + min, Math.min(after - min, delta));
      const next = [...sizes];
      next[i] = before + d;
      next[i + 1] = after - d;
      setPaneSizes(next);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div ref={ref} className={`splits splits-${axis}`}>
      {paneSlots.map((slot, i) => {
        const sep = slot.indexOf("\0");
        const paneId = slot.slice(0, sep);
        const docId = slot.slice(sep + 1) || null;
        const doc = docs.find((d) => d.id === docId);
        const frac = sizes[i] ?? 1 / paneSlots.length;
        return (
          <React.Fragment key={paneId}>
            {i > 0 && (
              <div
                className="split-divider"
                title="Drag to resize the splits"
                onPointerDown={(e) => startResize(e, i - 1)}
              />
            )}
            <div
              className={`split-pane ${paneSlots.length > 1 && i === activePane ? "active" : ""}`}
              style={{ flex: `${frac} 1 0` }}
              onPointerDownCapture={() => {
                if (i !== activePane) setActivePane(i);
                // the focused split drives everything that acts on "the
                // document": markups list, properties, save, page ops
                if (docId && docId !== activeId) setActive(docId);
              }}
            >
              {doc ? <Viewport doc={doc} paneIndex={i} /> : <div className="panel-empty">No document in this split</div>}
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );
});
