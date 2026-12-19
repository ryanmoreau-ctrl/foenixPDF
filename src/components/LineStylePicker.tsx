import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { dashArray, LINE_STYLES } from "../core/lineStyles";
import type { LineStyle } from "../types";

/** The line itself, drawn with the same dash maths the page uses. */
export function LineStyleSwatch({ style, w = 60, h = 12, width = 2 }: { style: string; w?: number; h?: number; width?: number }) {
  return (
    <svg className="ls-swatch" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      <line
        x1={width}
        y1={h / 2}
        x2={w - width}
        y2={h / 2}
        stroke="currentColor"
        strokeWidth={width}
        strokeLinecap="round"
        strokeDasharray={dashArray(style, width)}
      />
    </svg>
  );
}

/**
 * Line style chooser. A native <select> can only print the style's name, and
 * "Dash-dot-dot" or "Phantom" means nothing until you have seen it — so every
 * choice is drawn. The menu is positioned `fixed` off the button, because the
 * toolbar row and the Properties panel both clip what overflows them.
 */
export function LineStylePicker({ value, onPick, title = "Line style" }: { value: string | undefined; onPick: (s: LineStyle) => void; title?: string }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const current = LINE_STYLES.find((s) => s.id === value) ?? LINE_STYLES[0];

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const menuW = 210;
    const menuH = LINE_STYLES.length * 26 + 10;
    const left = Math.max(4, Math.min(r.left, window.innerWidth - menuW - 4));
    const below = r.bottom + 3;
    const top = below + menuH > window.innerHeight ? Math.max(4, r.top - menuH - 3) : below;
    setPos({ left, top });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const close = () => setOpen(false);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <div className="ls-picker" ref={ref}>
      <button ref={btnRef} className="ls-current" title={`${title}: ${current.label}`} onClick={() => setOpen(!open)}>
        <LineStyleSwatch style={current.id} w={46} />
        <span className="ls-caret">▾</span>
      </button>
      {open && pos && (
        <div className="ls-menu" role="listbox" style={{ left: pos.left, top: pos.top }}>
          {LINE_STYLES.map((s) => (
            <button
              key={s.id}
              role="option"
              aria-selected={s.id === current.id}
              className={`ls-opt ${s.id === current.id ? "active" : ""}`}
              onClick={() => {
                onPick(s.id);
                setOpen(false);
              }}
            >
              <LineStyleSwatch style={s.id} w={64} />
              <span>{s.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
