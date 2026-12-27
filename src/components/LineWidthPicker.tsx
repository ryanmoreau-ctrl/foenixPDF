import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** 0 is "no line" — a fill or a hatch with no outline, a text box with no border. */
export const LINE_WIDTHS = [0, 0.2, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12];

/** Accept bare numbers and (out of habit) a trailing "pt", without displaying a unit. */
function parseWidth(s: string): number | null {
  const cleaned = s.trim().replace(/\s*pt$/i, "");
  if (cleaned === "") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** Miniature horizontal stroke preview for a preset width. */
function LineWidthSwatch({ width, w = 38, h = 14 }: { width: number; w?: number; h?: number }) {
  return (
    <svg className="lw-swatch" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      {width > 0 ? (
        <line x1={0} x2={w} y1={h / 2} y2={h / 2} stroke="currentColor" strokeWidth={Math.min(width, h - 2)} />
      ) : (
        <line x1={w / 2 - 6} y1={h - 2} x2={w / 2 + 6} y2={2} stroke="currentColor" strokeWidth={1} opacity={0.4} />
      )}
    </svg>
  );
}

/**
 * Editable line-width combobox: a single box that accepts any typed number
 * directly and opens the preset list from its dropdown arrow.
 *
 * Uses the same draft-and-target discipline as `NumberField` so clearing the
 * box mid-edit never snaps back, and leaving the box after clicking another
 * markup on the page cannot hand the old markup's width to the new selection.
 * The menu is positioned `fixed` off the box so neither the toolbar nor the
 * scrolling Properties panel clips it.
 */
export function LineWidthPicker({
  value,
  onChange,
  min = 0,
  max = 96,
  step = 0.1,
  className,
  title = "Line width — type any value (0 for no line) or pick a preset",
}: {
  value: number;
  onChange: (w: number) => void;
  min?: number;
  max?: number;
  step?: number;
  className?: string;
  title?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);

  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Set by Esc so the blur that follows does not apply what Esc abandoned. */
  const abandon = useRef(false);
  /** Preserve select-all on the first click that focuses the box. */
  const justFocused = useRef(false);
  /** Handler and value captured when the box took focus (see NumberField). */
  const target = useRef<{ onChange: (w: number) => void; value: number } | null>(null);

  const inRange = (n: number) => n >= min && n <= max;
  const clamp = (n: number) => Math.min(max, Math.max(min, n));

  const commit = (s: string) => {
    const t = target.current;
    target.current = null;
    const n = parseWidth(s);
    if (t && n !== null) {
      const c = clamp(n);
      if (c !== t.value) t.onChange(c);
    }
    setDraft(null);
  };

  const pick = (w: number) => {
    abandon.current = false;
    const t = target.current;
    target.current = null;
    setDraft(null);
    setOpen(false);
    setActiveIdx(-1);
    const cur = t ? t.value : value;
    const fn = t ? t.onChange : onChange;
    if (w !== cur) fn(w);
    inputRef.current?.blur();
  };

  const nudge = (delta: number) => {
    const cur = parseWidth(draft ?? String(value)) ?? value;
    const next = clamp(Math.round((cur + delta) * 10000) / 10000);
    setDraft(String(next));
    const curVal = target.current ? target.current.value : value;
    if (next !== curVal) {
      onChange(next);
      target.current = { onChange, value: next };
    }
  };

  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const menuW = Math.max(136, Math.round(r.width));
    const menuH = LINE_WIDTHS.length * 26 + 10;
    const left = Math.max(4, Math.min(r.left, window.innerWidth - menuW - 4));
    const below = r.bottom + 3;
    const top = below + menuH > window.innerHeight ? Math.max(4, r.top - menuH - 3) : below;
    setPos({ left, top, width: menuW });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setActiveIdx(-1);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setActiveIdx(-1);
      }
    };
    const onScroll = (e: Event) => {
      if (ref.current && ref.current.contains(e.target as Node)) return;
      setOpen(false);
      setActiveIdx(-1);
    };
    const close = () => {
      setOpen(false);
      setActiveIdx(-1);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <div className={`lw-picker${open ? " open" : ""}${className ? ` ${className}` : ""}`} ref={ref}>
      <input
        ref={inputRef}
        type="text"
        inputMode="decimal"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        aria-label="Line width"
        className="lw-input"
        title={title}
        value={draft ?? String(value)}
        onFocus={(e) => {
          target.current = { onChange, value };
          setDraft(String(value));
          justFocused.current = true;
          e.target.select();
        }}
        onMouseUp={(e) => {
          if (justFocused.current) {
            justFocused.current = false;
            e.preventDefault();
          }
        }}
        onChange={(e) => {
          const s = e.target.value;
          setDraft(s);
          setActiveIdx(-1);
          const n = parseWidth(s);
          if (n !== null && inRange(n) && n !== value) {
            onChange(n);
            target.current = { onChange, value: n };
          }
        }}
        onBlur={(e) => {
          justFocused.current = false;
          setOpen(false);
          setActiveIdx(-1);
          if (abandon.current) {
            abandon.current = false;
            target.current = null;
            setDraft(null);
          } else {
            commit(e.target.value);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            e.stopPropagation();
            if (open) {
              setActiveIdx((i) => (i + 1) % LINE_WIDTHS.length);
            } else if (e.altKey) {
              setActiveIdx(LINE_WIDTHS.indexOf(value));
              setOpen(true);
            } else {
              nudge(-step);
            }
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            if (open) {
              setActiveIdx((i) => (i <= 0 ? LINE_WIDTHS.length - 1 : i - 1));
            } else {
              nudge(step);
            }
          } else if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            if (open && activeIdx >= 0) {
              pick(LINE_WIDTHS[activeIdx]);
            } else {
              setOpen(false);
              setActiveIdx(-1);
              inputRef.current?.blur();
            }
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (open) {
              setOpen(false);
              setActiveIdx(-1);
            } else {
              abandon.current = true;
              inputRef.current?.blur();
            }
          }
        }}
      />
      <button
        type="button"
        className="lw-toggle"
        tabIndex={-1}
        aria-label="Line width presets"
        title="Line width presets"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setActiveIdx(-1);
          setOpen((o) => !o);
        }}
      >
        ▾
      </button>
      {open && pos && (
        <div
          className="lw-menu"
          role="listbox"
          style={{ left: pos.left, top: pos.top, width: pos.width }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            if (e.target === e.currentTarget) e.preventDefault();
          }}
        >
          {LINE_WIDTHS.map((w, i) => (
            <button
              key={w}
              type="button"
              role="option"
              aria-selected={w === value}
              className={`lw-opt${w === value ? " active" : ""}${i === activeIdx ? " kbd" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActiveIdx(i)}
              onClick={() => pick(w)}
            >
              <LineWidthSwatch width={w} />
              <span>
                {w}
                {w === 0 && <span className="lw-opt-hint"> (no line)</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
