import React, { useEffect, useState } from "react";
import { save as dialogSave } from "@tauri-apps/plugin-dialog";
import { docSource, useDocStore } from "../../store/docStore";
import { useAppStore } from "../../store/appStore";
import {
  extract3dStream,
  isTauri,
  list3dAnnots,
  listSignatures,
  type SignatureInfo,
  type ThreeDAnnotInfo,
} from "../../core/commands";
import { saveActiveDocument } from "../../core/actions";
import { navigate } from "../Viewport";

export function FormsSignaturesPanel() {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const setTool = useAppStore((s) => s.setTool);
  const openDialog = useAppStore((s) => s.openDialog);
  const setStatus = useAppStore((s) => s.setStatus);

  const [sigs, setSigs] = useState<SignatureInfo[]>([]);
  const [models3d, setModels3d] = useState<ThreeDAnnotInfo[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!doc || !isTauri) {
      setSigs([]);
      setModels3d([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const src = docSource(doc);
    Promise.all([
      listSignatures(src).catch(() => []),
      list3dAnnots(src).catch(() => []),
    ]).then(([s, m3d]) => {
      if (cancelled) return;
      setSigs(s);
      setModels3d(m3d);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [doc?.id, doc?.bytesDiverged]);

  if (!doc) return <div className="panel-empty">No document open</div>;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", padding: 8, gap: 12, overflowY: "auto" }}>
      {/* AcroForms */}
      <div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
          <strong style={{ fontSize: 12 }}>Interactive Form Fields ({(doc.formFields ?? []).length})</strong>
          <button className="mini-btn" onClick={() => void saveActiveDocument(false)}>Save Form</button>
        </div>
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 6 }}>
          <button className="mini-btn" onClick={() => setTool("form-text")}>+ Text</button>
          <button className="mini-btn" onClick={() => setTool("form-checkbox")}>+ Checkbox</button>
          <button className="mini-btn" onClick={() => setTool("form-dropdown")}>+ Dropdown</button>
          <button className="mini-btn" onClick={() => setTool("form-signature")}>+ Signature</button>
        </div>
        {(doc.formFields ?? []).length === 0 ? (
          <div style={{ fontSize: 11, opacity: 0.7 }}>
            No AcroForm fields on this PDF. Click a button above and drag on the sheet to author a new form field.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {(doc.formFields ?? []).map((f) => (
              <div
                key={f.id}
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 4,
                  padding: "4px 6px",
                  fontSize: 11,
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 6,
                  cursor: "pointer",
                }}
                onClick={() => navigate(f.page)}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {f.name} <span style={{ opacity: 0.6, fontWeight: 400 }}>({f.kind}, p.{f.page + 1})</span>
                  </div>
                  <div style={{ opacity: 0.75, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {f.kind === "checkbox" || f.kind === "radio" ? (f.checked ? "☑ Checked" : "☐ Unchecked") : f.value || "(empty)"}
                  </div>
                </div>
                {f.isNew && (
                  <button
                    className="mini-btn"
                    title="Delete authored field"
                    onClick={(e) => {
                      e.stopPropagation();
                      useDocStore.getState().updateDoc(doc.id, {
                        formFields: (doc.formFields ?? []).filter((x) => x.id !== f.id),
                        dirty: true,
                      });
                    }}
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Digital Signatures */}
      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
          <strong style={{ fontSize: 12 }}>Digital Signatures ({sigs.length})</strong>
          <button className="btn-sm btn-primary" onClick={() => openDialog("security", { tab: "sign" })}>
            Sign &amp; Seal…
          </button>
        </div>
        {loading && <div style={{ fontSize: 11, opacity: 0.7 }}>Checking signatures…</div>}
        {!loading && sigs.length === 0 && (
          <div style={{ fontSize: 11, opacity: 0.7 }}>No cryptographic signatures embedded in this PDF.</div>
        )}
        {sigs.map((s, i) => (
          <div key={i} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "6px 8px", marginBottom: 6, fontSize: 11 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>{s.signerName || s.fieldName}</strong>
              <span
                style={{
                  padding: "1px 6px",
                  borderRadius: 10,
                  fontSize: 10,
                  fontWeight: 600,
                  background: s.validCrypto === true ? "#dcfce7" : s.validCrypto === false ? "#fee2e2" : "#fef3c7",
                  color: s.validCrypto === true ? "#166534" : s.validCrypto === false ? "#991b1b" : "#92400e",
                }}
              >
                {s.validCrypto === true ? "✓ Valid" : s.validCrypto === false ? "✗ Invalid" : "Unverified"}
              </span>
            </div>
            {s.reason && <div>Reason: {s.reason}</div>}
            {s.location && <div>Location: {s.location}</div>}
            {s.signingTime && <div style={{ opacity: 0.7 }}>Signed: {s.signingTime}</div>}
            {s.verifyDetail && <div style={{ opacity: 0.7, fontSize: 10, marginTop: 2 }}>{s.verifyDetail}</div>}
          </div>
        ))}
        <button className="mini-btn" style={{ width: "100%" }} onClick={() => openDialog("security", { tab: "encrypt" })}>
          PDF Security &amp; Passwords…
        </button>
      </div>

      {/* 3D PDF Assets (U3D / PRC inspection & extraction) */}
      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
        <strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>3D PDF Models ({models3d.length})</strong>
        {models3d.length === 0 ? (
          <div style={{ fontSize: 11, opacity: 0.7 }}>No embedded U3D/PRC 3D annotations detected in this PDF.</div>
        ) : (
          models3d.map((m, i) => (
            <div key={i} style={{ border: "1px solid var(--border)", borderRadius: 4, padding: "6px 8px", marginBottom: 6, fontSize: 11 }}>
              <div style={{ fontWeight: 600 }}>{m.name} ({m.subtype})</div>
              <div style={{ opacity: 0.7, marginBottom: 6 }}>
                Page {m.page + 1} · {Math.max(1, Math.round(m.byteSize / 1024))} KB
              </div>
              <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                <button
                  className="btn-sm btn-primary"
                  onClick={() => openDialog("viewer3d", m)}
                >
                  Open 3D Viewer…
                </button>
                <button
                  className="mini-btn"
                  onClick={async () => {
                    const ext = m.subtype.toLowerCase().includes("prc") ? "prc" : "u3d";
                    const out = await dialogSave({ defaultPath: `${m.name}.${ext}` });
                    if (!out) return;
                    try {
                      const n = await extract3dStream(docSource(doc), m.objectId, out);
                      setStatus(`Extracted 3D model (${Math.round(n / 1024)} KB) to ${out}`);
                    } catch (e) {
                      setStatus(`3D extraction failed: ${e}`);
                    }
                  }}
                >
                  Extract .{m.subtype.toLowerCase()}…
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
