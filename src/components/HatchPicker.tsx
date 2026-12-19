import React, { useEffect, useMemo, useRef, useState } from "react";
import { hatchSegments, previewScale, type HatchDef } from "../core/hatch";
import { BUILTIN_HATCHES } from "../core/hatchPatterns";
import { useAppStore } from "../store/appStore";

/**
 * A miniature of a pattern, drawn with the same generator that paints it on the
 * page. The scale is normalised per pattern so coarse and fine patterns are
 * equally readable at tile size.
 */
// swatch tiles always sit on a light background, so the ink is fixed rather
// than inherited — inheriting the dim label colour washed the patterns out
export function HatchSwatch({ def, w = 46, h = 34, color = "#1f2937" }: { def: HatchDef | null; w?: number; h?: number; color?: string }) {
  const segs = useMemo(() => {
    if (!def || def.solid || def.lines.length === 0) return [];
    return hatchSegments(
      { name: def.name, scale: previewScale(def, h), angle: 0, lines: def.lines },
      { minX: 0, minY: 0, maxX: w, maxY: h },
      { x: 0, y: 0 },
    );
  }, [def, w, h]);

  return (
    <svg className="hatch-swatch" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      <rect x={0} y={0} width={w} height={h} className="hatch-swatch-bg" />
      {def?.solid && <rect x={0} y={0} width={w} height={h} fill={color} />}
      {!def && <line x1={2} y1={h - 2} x2={w - 2} y2={2} stroke="#9ca3af" strokeWidth={1} />}
      {segs.map(([p, q], i) => (
        <line key={i} x1={p.x} y1={p.y} x2={q.x} y2={q.y} stroke={color} strokeWidth={0.8} strokeLinecap="round" />
      ))}
    </svg>
  );
}

/**
 * Pattern chooser. A native <select> can only show text, which is useless for
 * hatches — this shows the actual pattern for every choice.
 */
export function HatchPicker({ value, onPick }: { value: string | undefined; onPick: (def: HatchDef | null) => void }) {
  const customHatches = useAppStore((s) => s.customHatches);
  const [open, setOpen] = useState(false);
  // The library runs to a hundred-odd patterns across nine groups, which is
  // more than anyone wants to scroll a two-column menu for.
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  const patterns = useMemo(() => {
    const byName = new Map(BUILTIN_HATCHES.map((h) => [h.name, h]));
    for (const h of customHatches) byName.set(h.name, { ...h, group: h.group ?? "Imported" });
    return [...byName.values()];
  }, [customHatches]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const g = new Map<string, HatchDef[]>();
    for (const p of patterns) {
      const key = p.group ?? "Standard";
      if (q && !`${p.name} ${p.description} ${key}`.toLowerCase().includes(q)) continue;
      if (!g.has(key)) g.set(key, []);
      g.get(key)!.push(p);
    }
    return [...g.entries()];
  }, [patterns, query]);

  const current = patterns.find((p) => p.name === value) ?? null;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const choose = (def: HatchDef | null) => {
    onPick(def);
    setOpen(false);
    setQuery("");
  };

  return (
    <div className="hatch-picker" ref={ref}>
      <button
        className="hatch-current"
        onClick={() => {
          setQuery("");
          setOpen(!open);
        }}
        title={current ? current.description : "No hatch"}
      >
        <HatchSwatch def={current} w={34} h={20} />
        <span className="hatch-current-name">{current ? current.name : "None"}</span>
        <span className="hatch-caret">▾</span>
      </button>
      {open && (
        <div className="hatch-menu" role="listbox">
          <input
            className="hatch-search"
            autoFocus
            placeholder="Search patterns…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button className={`hatch-opt ${!current ? "active" : ""}`} onClick={() => choose(null)}>
            <HatchSwatch def={null} />
            <span>None</span>
          </button>
          {groups.map(([group, defs]) => (
            <React.Fragment key={group}>
              <div className="hatch-group">{group}</div>
              {defs.map((d) => (
                <button
                  key={d.name}
                  className={`hatch-opt ${current?.name === d.name ? "active" : ""}`}
                  title={d.description}
                  onClick={() => choose(d)}
                >
                  <HatchSwatch def={d} />
                  <span>{d.name}</span>
                </button>
              ))}
            </React.Fragment>
          ))}
          {groups.length === 0 && <div className="hatch-empty">No pattern matches “{query.trim()}”</div>}
        </div>
      )}
    </div>
  );
}
