import React, { useMemo } from "react";
import { useDocStore } from "../../store/docStore";
import { useAppStore } from "../../store/appStore";
import { allSpacesOf, spaceForMarkup, spaceHierarchyPath } from "../../core/spaces";
import { computeTotals, formatTotalsSummary, resolveCustomColumns } from "../../core/takeoff";
import { navigate } from "../Viewport";
import { askText } from "../../core/ask";

export function SpacesPanel() {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const prefs = useAppStore((s) => s.preferences);
  const setTool = useAppStore((s) => s.setTool);
  const setStatus = useAppStore((s) => s.setStatus);

  const spaces = useMemo(() => (doc ? allSpacesOf(doc.spaces, doc.markups) : []), [doc]);
  const colDefs = useMemo(() => (doc ? resolveCustomColumns(doc.customColumns, doc.customColumnDefs) : []), [doc]);

  if (!doc) return <div className="panel-empty">No document open</div>;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", padding: 8, gap: 8 }}>
      <div style={{ display: "flex", gap: 6 }}>
        <button
          className="btn-sm btn-primary"
          style={{ flex: 1 }}
          onClick={() => {
            setTool("space");
            setStatus("Space Zone: trace a room or area polygon on the page · click start or Enter to finish");
          }}
        >
          + Draw Space
        </button>
      </div>
      <div style={{ fontSize: 11, opacity: 0.75 }}>
        Markups and measurements drawn inside a Space automatically inherit its name (and parent hierarchy) in the Markups List, Legends, and Excel exports.
      </div>
      {spaces.length === 0 ? (
        <div className="panel-empty">No Spaces defined yet. Click "+ Draw Space" or use Dynamic Fill → Space.</div>
      ) : (
        <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
          {spaces.map((sp) => {
            const path = spaceHierarchyPath(sp, spaces);
            const inside = doc.markups.filter((m) => m.type !== "space" && spaceForMarkup(m, spaces) === path);
            const tot = computeTotals(inside, doc.calibrations, prefs, colDefs);
            const sum = formatTotalsSummary(tot, prefs);
            return (
              <div
                key={sp.id}
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  padding: "6px 8px",
                  cursor: "pointer",
                  background: "var(--bg-hover)",
                }}
                onClick={() => {
                  navigate(sp.page);
                  useDocStore.getState().setSelection([sp.id]);
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <span style={{ width: 10, height: 10, borderRadius: 2, background: sp.color, flexShrink: 0 }} />
                    <strong style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {path}
                    </strong>
                  </div>
                  <div style={{ display: "flex", gap: 2 }}>
                    <button
                      className="mini-btn"
                      title="Rename Space"
                      onClick={async (e) => {
                        e.stopPropagation();
                        const next = await askText({ title: "Rename Space", message: "Space name:", initial: sp.name, confirmLabel: "Rename" });
                        if (!next?.trim()) return;
                        const st = useDocStore.getState();
                        if (doc.markups.some((m) => m.id === sp.id)) {
                          st.updateMarkup(doc.id, sp.id, { text: next.trim(), subject: next.trim() });
                        } else {
                          st.updateDoc(doc.id, {
                            spaces: (doc.spaces ?? []).map((x) => (x.id === sp.id ? { ...x, name: next.trim() } : x)),
                            dirty: true,
                          });
                        }
                      }}
                    >
                      ✎
                    </button>
                    <button
                      className="mini-btn"
                      title="Delete Space"
                      onClick={(e) => {
                        e.stopPropagation();
                        const st = useDocStore.getState();
                        if (doc.markups.some((m) => m.id === sp.id)) {
                          st.deleteMarkups(doc.id, [sp.id]);
                        } else {
                          st.updateDoc(doc.id, { spaces: (doc.spaces ?? []).filter((x) => x.id !== sp.id), dirty: true });
                        }
                      }}
                    >
                      ×
                    </button>
                  </div>
                </div>
                <div style={{ fontSize: 11, opacity: 0.75, marginTop: 2 }}>
                  Page {doc.pageLabels[sp.page] ?? sp.page + 1} · {inside.length} markup{inside.length === 1 ? "" : "s"}
                </div>
                {sum && <div style={{ fontSize: 11, marginTop: 2, color: "var(--accent)" }}>{sum}</div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
