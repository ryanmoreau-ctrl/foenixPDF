import React, { useEffect, useMemo, useRef, useState } from "react";
import { save as dialogSave } from "@tauri-apps/plugin-dialog";
import { Modal } from "./Modal";
import { docSource, useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import {
  export3dObj,
  extract3dStream,
  isTauri,
  parse3dModel,
  type ParsedThreeDModel,
  type ThreeDAnnotInfo,
} from "../core/commands";

type RenderMode = "solid" | "solid-wire" | "wireframe" | "xray";

interface Camera {
  yaw: number;   // radians around Z/Y
  pitch: number; // radians elevation
  dist: number;  // distance multiplier from target
  panX: number;  // screen px
  panY: number;  // screen px
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(full, 16);
  if (!Number.isFinite(n)) return [59, 130, 246];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function ThreeDViewerModal({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const setStatus = useAppStore((s) => s.setStatus);
  const annot = useAppStore((s) => s.dialogData) as ThreeDAnnotInfo | undefined;

  const [model, setModel] = useState<ParsedThreeDModel | null>(null);
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [renderMode, setRenderMode] = useState<RenderMode>("solid-wire");
  const [hiddenMeshes, setHiddenMeshes] = useState<Set<number>>(new Set());
  const [cam, setCam] = useState<Camera>({ yaw: 0.72, pitch: 0.45, dist: 2.6, panX: 0, panY: 0 });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ mode: "orbit" | "pan"; x: number; y: number; cam: Camera } | null>(null);

  useEffect(() => {
    if (!doc || !annot) {
      setLoading(false);
      return;
    }
    if (!isTauri) {
      setLoading(false);
      setError("3D stream decoding requires the desktop app.");
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    parse3dModel(docSource(doc), annot.objectId)
      .then((res) => {
        if (!cancelled) {
          setModel(res);
          setHiddenMeshes(new Set());
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(String(e));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [doc?.id, annot]);

  const geomMeta = useMemo(() => {
    if (!model) return { cx: 0, cy: 0, cz: 0, radius: 1 };
    const [minX, minY, minZ, maxX, maxY, maxZ] = model.bounds;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const cz = (minZ + maxZ) / 2;
    const radius = Math.max(0.001, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2);
    return { cx, cy, cz, radius };
  }, [model]);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || !model) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const cssW = cv.clientWidth || 640;
    const cssH = cv.clientHeight || 420;
    if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
      cv.width = Math.round(cssW * dpr);
      cv.height = Math.round(cssH * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // CAD viewport gradient background
    const bg = ctx.createLinearGradient(0, 0, 0, cssH);
    bg.addColorStop(0, "#0f172a");
    bg.addColorStop(1, "#1e293b");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cssW, cssH);

    const { cx, cy, cz, radius } = geomMeta;
    const cyaw = Math.cos(cam.yaw);
    const syaw = Math.sin(cam.yaw);
    const cpitch = Math.cos(cam.pitch);
    const spitch = Math.sin(cam.pitch);
    const camZDist = cam.dist * radius * 2.2;
    const focal = Math.min(cssW, cssH) * 0.92;
    const ox = cssW / 2 + cam.panX;
    const oy = cssH / 2 + cam.panY;

    const toView = (x: number, y: number, z: number): [number, number, number] => {
      const dx = x - cx;
      const dy = y - cy;
      const dz = z - cz;
      // Rotate around Y (yaw), then X (pitch)
      const x1 = dx * cyaw + dz * syaw;
      const z1 = -dx * syaw + dz * cyaw;
      const y2 = dy * cpitch - z1 * spitch;
      const z2 = dy * spitch + z1 * cpitch;
      return [x1, y2, z2 - camZDist];
    };

    const project = (vx: number, vy: number, vz: number): [number, number, number] | null => {
      const depth = -vz;
      if (depth < 0.01) return null;
      const k = focal / depth;
      return [ox + vx * k, oy - vy * k, depth];
    };

    // Ground reference grid at minY
    const gridY = model.bounds[1];
    const gridStep = Math.max(0.1, radius * 0.35);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = -5; i <= 5; i++) {
      const a = project(...toView(cx + i * gridStep, gridY, cz - 5 * gridStep));
      const b = project(...toView(cx + i * gridStep, gridY, cz + 5 * gridStep));
      if (a && b) {
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
      }
      const c = project(...toView(cx - 5 * gridStep, gridY, cz + i * gridStep));
      const d = project(...toView(cx + 5 * gridStep, gridY, cz + i * gridStep));
      if (c && d) {
        ctx.moveTo(c[0], c[1]);
        ctx.lineTo(d[0], d[1]);
      }
    }
    ctx.stroke();

    // Collect projected triangles for depth-sorted shading
    interface TriDraw {
      p0: [number, number];
      p1: [number, number];
      p2: [number, number];
      depth: number;
      fill: string;
      stroke: string;
    }
    const tris: TriDraw[] = [];
    const lightDir = [0.45, 0.72, 0.53];

    model.meshes.forEach((mesh, mIdx) => {
      if (hiddenMeshes.has(mIdx)) return;
      const [br, bgc, bb] = hexToRgb(mesh.color);
      const viewVerts = mesh.vertices.map(([x, y, z]) => toView(x, y, z));
      const projVerts = viewVerts.map(([vx, vy, vz]) => project(vx, vy, vz));

      for (const [i0, i1, i2] of mesh.faces) {
        const v0 = viewVerts[i0];
        const v1 = viewVerts[i1];
        const v2 = viewVerts[i2];
        const p0 = projVerts[i0];
        const p1 = projVerts[i1];
        const p2 = projVerts[i2];
        if (!v0 || !v1 || !v2 || !p0 || !p1 || !p2) continue;

        const ux = v1[0] - v0[0], uy = v1[1] - v0[1], uz = v1[2] - v0[2];
        const wx = v2[0] - v0[0], wy = v2[1] - v0[1], wz = v2[2] - v0[2];
        const nx = uy * wz - uz * wy;
        const ny = uz * wx - ux * wz;
        const nz = ux * wy - uy * wx;
        const nlen = Math.hypot(nx, ny, nz) || 1;
        const ndot = Math.abs((nx * lightDir[0] + ny * lightDir[1] + nz * lightDir[2]) / nlen);
        const shade = 0.28 + 0.72 * ndot;
        const r = Math.min(255, Math.round(br * shade));
        const g = Math.min(255, Math.round(bgc * shade));
        const b = Math.min(255, Math.round(bb * shade));
        const alpha = renderMode === "xray" ? 0.32 : 0.96;

        tris.push({
          p0: [p0[0], p0[1]],
          p1: [p1[0], p1[1]],
          p2: [p2[0], p2[1]],
          depth: (p0[2] + p1[2] + p2[2]) / 3,
          fill: `rgba(${r},${g},${b},${alpha})`,
          stroke: renderMode === "wireframe" ? `rgb(${br},${bgc},${bb})` : "rgba(15,23,42,0.45)",
        });
      }

      // Draw standalone 3D line-set edges if present
      if (mesh.edges.length > 0) {
        ctx.strokeStyle = mesh.color;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        for (const [a, b] of mesh.edges) {
          const pa = projVerts[a];
          const pb = projVerts[b];
          if (pa && pb) {
            ctx.moveTo(pa[0], pa[1]);
            ctx.lineTo(pb[0], pb[1]);
          }
        }
        ctx.stroke();
      }
    });

    tris.sort((a, b) => b.depth - a.depth);
    for (const t of tris) {
      ctx.beginPath();
      ctx.moveTo(t.p0[0], t.p0[1]);
      ctx.lineTo(t.p1[0], t.p1[1]);
      ctx.lineTo(t.p2[0], t.p2[1]);
      ctx.closePath();
      if (renderMode !== "wireframe") {
        ctx.fillStyle = t.fill;
        ctx.fill();
      }
      if (renderMode !== "solid") {
        ctx.strokeStyle = t.stroke;
        ctx.lineWidth = renderMode === "wireframe" ? 1.1 : 0.6;
        ctx.stroke();
      }
    }

    // Corner XYZ axis triad
    const triadCx = 42;
    const triadCy = cssH - 42;
    const triadLen = 24;
    const axes: [string, string, [number, number, number]][] = [
      ["X", "#ef4444", [1, 0, 0]],
      ["Y", "#22c55e", [0, 1, 0]],
      ["Z", "#3b82f6", [0, 0, 1]],
    ];
    ctx.font = "bold 10px monospace";
    for (const [lbl, col, [ax, ay, az]] of axes) {
      const x1 = ax * cyaw + az * syaw;
      const z1 = -ax * syaw + az * cyaw;
      const y2 = ay * cpitch - z1 * spitch;
      const ex = triadCx + x1 * triadLen;
      const ey = triadCy - y2 * triadLen;
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(triadCx, triadCy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.fillStyle = col;
      ctx.fillText(lbl, ex + 3, ey + 3);
    }
  }, [model, cam, renderMode, hiddenMeshes, geomMeta]);

  const setPresetView = (view: "iso" | "top" | "front" | "right") => {
    if (view === "iso") setCam({ yaw: 0.72, pitch: 0.45, dist: 2.6, panX: 0, panY: 0 });
    else if (view === "top") setCam({ yaw: 0, pitch: 1.54, dist: 2.6, panX: 0, panY: 0 });
    else if (view === "front") setCam({ yaw: 0, pitch: 0, dist: 2.6, panX: 0, panY: 0 });
    else setCam({ yaw: Math.PI / 2, pitch: 0, dist: 2.6, panX: 0, panY: 0 });
  };

  if (!doc || !annot) return null;

  return (
    <Modal title={`3D PDF Viewer — ${annot.name} (${annot.subtype})`} onClose={onClose} wide>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="form-row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <button className="mini-btn" onClick={() => setPresetView("iso")}>Iso</button>
          <button className="mini-btn" onClick={() => setPresetView("top")}>Top</button>
          <button className="mini-btn" onClick={() => setPresetView("front")}>Front</button>
          <button className="mini-btn" onClick={() => setPresetView("right")}>Right</button>
          <span style={{ opacity: 0.4 }}>|</span>
          {(["solid", "solid-wire", "wireframe", "xray"] as const).map((m) => (
            <button
              key={m}
              className={`mini-btn ${renderMode === m ? "active" : ""}`}
              onClick={() => setRenderMode(m)}
            >
              {m === "solid" ? "Solid" : m === "solid-wire" ? "Shaded+Wire" : m === "wireframe" ? "Wireframe" : "X-Ray"}
            </button>
          ))}
          <span style={{ flex: 1 }} />
          <button
            className="mini-btn"
            disabled={!isTauri}
            onClick={async () => {
              const out = await dialogSave({ defaultPath: `${annot.name}.obj`, filters: [{ name: "Wavefront OBJ", extensions: ["obj"] }] });
              if (!out) return;
              try {
                const n = await export3dObj(docSource(doc), annot.objectId, out);
                setStatus(`Exported 3D OBJ (${Math.max(1, Math.round(n / 1024))} KB) → ${out}`);
              } catch (e) {
                setStatus(`OBJ export failed: ${e}`);
              }
            }}
          >
            Export .OBJ…
          </button>
          <button
            className="mini-btn"
            disabled={!isTauri}
            onClick={async () => {
              const ext = annot.subtype.toLowerCase().includes("prc") ? "prc" : "u3d";
              const out = await dialogSave({ defaultPath: `${annot.name}.${ext}` });
              if (!out) return;
              try {
                const n = await extract3dStream(docSource(doc), annot.objectId, out);
                setStatus(`Extracted .${ext} (${Math.max(1, Math.round(n / 1024))} KB) → ${out}`);
              } catch (e) {
                setStatus(`3D extraction failed: ${e}`);
              }
            }}
          >
            Extract .{annot.subtype.toLowerCase()}…
          </button>
        </div>

        <div style={{ display: "flex", gap: 8, height: 390 }}>
          <div style={{ flex: 1, position: "relative", border: "1px solid var(--border)", borderRadius: 6, overflow: "hidden" }}>
            {loading && <div className="panel-empty">Decoding 3D stream…</div>}
            {!loading && error && <div className="panel-empty">{error}</div>}
            {!loading && !error && (
              <canvas
                ref={canvasRef}
                style={{ width: "100%", height: "100%", display: "block", cursor: "grab" }}
                onContextMenu={(e) => e.preventDefault()}
                onPointerDown={(e) => {
                  (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
                  const mode = e.button === 2 || e.shiftKey ? "pan" : "orbit";
                  dragRef.current = { mode, x: e.clientX, y: e.clientY, cam: { ...cam } };
                }}
                onPointerMove={(e) => {
                  const d = dragRef.current;
                  if (!d) return;
                  const dx = e.clientX - d.x;
                  const dy = e.clientY - d.y;
                  if (d.mode === "orbit") {
                    setCam({
                      ...d.cam,
                      yaw: d.cam.yaw + dx * 0.01,
                      pitch: Math.max(-1.54, Math.min(1.54, d.cam.pitch + dy * 0.01)),
                    });
                  } else {
                    setCam({ ...d.cam, panX: d.cam.panX + dx, panY: d.cam.panY + dy });
                  }
                }}
                onPointerUp={() => {
                  dragRef.current = null;
                }}
                onWheel={(e) => {
                  e.preventDefault();
                  const factor = e.deltaY > 0 ? 1.1 : 0.9;
                  setCam((c) => ({ ...c, dist: Math.max(0.4, Math.min(14, c.dist * factor)) }));
                }}
              />
            )}
            <div style={{ position: "absolute", bottom: 6, right: 8, fontSize: 10, color: "#cbd5e1", pointerEvents: "none" }}>
              Drag: Orbit · Shift/Right-Drag: Pan · Wheel: Zoom
            </div>
          </div>

          {/* Model Tree */}
          <div style={{ width: 190, border: "1px solid var(--border)", borderRadius: 6, padding: 6, overflowY: "auto", fontSize: 11 }}>
            <strong style={{ display: "block", marginBottom: 4 }}>Model Tree ({model?.meshes.length ?? 0})</strong>
            {model?.meshes.map((m, idx) => (
              <label key={idx} style={{ display: "flex", gap: 6, alignItems: "center", padding: "2px 0", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={!hiddenMeshes.has(idx)}
                  onChange={(e) => {
                    const next = new Set(hiddenMeshes);
                    if (e.target.checked) next.delete(idx);
                    else next.add(idx);
                    setHiddenMeshes(next);
                  }}
                />
                <span style={{ width: 9, height: 9, borderRadius: 2, background: m.color, flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.name}</span>
              </label>
            ))}
            {model && model.nodes.length > 0 && (
              <div style={{ borderTop: "1px solid var(--border)", marginTop: 6, paddingTop: 6 }}>
                <strong style={{ display: "block", marginBottom: 4 }}>Scene Nodes ({model.nodes.length})</strong>
                {model.nodes.map((n, i) => (
                  <div key={i} style={{ opacity: 0.8, fontSize: 10 }}>
                    [{n.kind}] {n.name}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {model && (
          <div style={{ fontSize: 11, opacity: 0.8 }}>
            <b>{model.version}</b> · {model.notes}
          </div>
        )}
      </div>
    </Modal>
  );
}
