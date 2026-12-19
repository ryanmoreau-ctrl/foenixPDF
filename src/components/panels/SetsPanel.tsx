import React, { useMemo, useState } from "react";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { stackSetRevisions, useSetsStore } from "../../store/setsStore";
import { useAppStore } from "../../store/appStore";
import { isTauri } from "../../core/commands";
import { openPath } from "../../core/actions";
import { askText } from "../../core/ask";

export function SetsPanel() {
  const sets = useSetsStore((s) => s.sets);
  const activeSetId = useSetsStore((s) => s.activeSetId);
  const createSet = useSetsStore((s) => s.createSet);
  const deleteSet = useSetsStore((s) => s.deleteSet);
  const setActiveSet = useSetsStore((s) => s.setActiveSet);
  const addFilesToSet = useSetsStore((s) => s.addFilesToSet);
  const removeSheet = useSetsStore((s) => s.removeSheet);
  const setStatus = useAppStore((s) => s.setStatus);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [filterDisc, setFilterDisc] = useState("*");

  const activeSet = sets.find((s) => s.id === activeSetId) ?? sets[0] ?? null;
  const stacks = useMemo(() => (activeSet ? stackSetRevisions(activeSet.sheets) : []), [activeSet]);
  const disciplines = useMemo(() => [...new Set(stacks.map((s) => s.category))], [stacks]);
  const visible = filterDisc === "*" ? stacks : stacks.filter((s) => s.category === filterDisc);

  const handleAddFiles = async () => {
    let targetId = activeSet?.id;
    if (!targetId) {
      targetId = createSet("Drawing Set 1");
    }
    if (!isTauri) {
      setStatus("Adding files to a Drawing Set requires the desktop app");
      return;
    }
    const picked = await dialogOpen({ multiple: true, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    addFilesToSet(targetId, paths);
    setStatus(`Added ${paths.length} drawing${paths.length === 1 ? "" : "s"} to Set (revisions stacked automatically)`);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", padding: 8, gap: 8 }}>
      <div style={{ display: "flex", gap: 4 }}>
        <select
          value={activeSet?.id ?? ""}
          style={{ flex: 1 }}
          onChange={(e) => setActiveSet(e.target.value || null)}
        >
          {sets.length === 0 && <option value="">(No Sets)</option>}
          {sets.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} ({s.sheets.length})
            </option>
          ))}
        </select>
        <button
          className="mini-btn"
          title="New Drawing Set"
          onClick={async () => {
            const name = await askText({ title: "New Drawing Set", message: "Set name:", initial: `Project Set ${sets.length + 1}`, confirmLabel: "Create" });
            if (name?.trim()) createSet(name.trim());
          }}
        >
          + Set
        </button>
        {activeSet && (
          <button className="mini-btn" title="Delete Set" onClick={() => deleteSet(activeSet.id)}>
            ×
          </button>
        )}
      </div>

      <div style={{ display: "flex", gap: 4 }}>
        <button className="btn-sm btn-primary" style={{ flex: 1 }} onClick={() => void handleAddFiles()}>
          + Add PDFs to Set…
        </button>
        {disciplines.length > 1 && (
          <select value={filterDisc} onChange={(e) => setFilterDisc(e.target.value)}>
            <option value="*">All Disciplines</option>
            {disciplines.map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
        )}
      </div>

      <div style={{ fontSize: 11, opacity: 0.75 }}>
        Multi-file virtual Drawing Sets automatically group sheets by discipline and stack revisions (e.g. <code>A1.01 Rev2.pdf</code> over <code>A1.01 Rev1.pdf</code>).
      </div>

      {visible.length === 0 ? (
        <div className="panel-empty">Add PDF sheets to organize a virtual drawing set with automatic revision stacking.</div>
      ) : (
        <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
          {visible.map((st) => {
            const isOpen = !!expanded[st.sheetNumber];
            return (
              <div key={st.sheetNumber} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "6px 8px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                  <div
                    style={{ flex: 1, minWidth: 0, cursor: "pointer" }}
                    onClick={() => void openPath(st.latest.path)}
                    title={st.latest.path}
                  >
                    <div style={{ fontWeight: 600, fontSize: 12 }}>
                      <span style={{ color: "var(--accent)", marginRight: 4 }}>{st.sheetNumber}</span>
                      <span style={{ fontSize: 10, opacity: 0.7 }}>{st.category}</span>
                    </div>
                    <div style={{ fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {st.latest.title || st.latest.fileName} · <b>Rev {st.latest.revision}</b>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 2 }}>
                    {st.superseded.length > 0 && (
                      <button
                        className="mini-btn"
                        title="Show/hide superseded revisions"
                        onClick={() => setExpanded((p) => ({ ...p, [st.sheetNumber]: !p[st.sheetNumber] }))}
                      >
                        {isOpen ? "▾" : "▸"} +{st.superseded.length}
                      </button>
                    )}
                    <button
                      className="mini-btn"
                      title="Remove from set"
                      onClick={() => activeSet && removeSheet(activeSet.id, st.latest.id)}
                    >
                      ×
                    </button>
                  </div>
                </div>
                {isOpen && st.superseded.length > 0 && (
                  <div style={{ marginTop: 6, paddingLeft: 10, borderLeft: "2px solid var(--border)", display: "flex", flexDirection: "column", gap: 4 }}>
                    {st.superseded.map((old) => (
                      <div
                        key={old.id}
                        style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11, opacity: 0.75, cursor: "pointer" }}
                        onClick={() => void openPath(old.path)}
                      >
                        <span>
                          <s>Rev {old.revision}</s> — {old.fileName}
                        </span>
                        <button
                          className="mini-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (activeSet) removeSheet(activeSet.id, old.id);
                          }}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
