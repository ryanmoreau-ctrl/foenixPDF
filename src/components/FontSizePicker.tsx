import { useEffect, useLayoutEffect, useRef, useState } from "react";

export const FONT_SIZES = [6, 8, 9, 10, 11, 12, 14, 16, 18, 24, 36, 48, 72];

/** Accept bare numbers and (out of habit) a trailing "pt", without displaying a unit. */
function parseSize(s: string): number | null {
  const cleaned = s.trim().replace(/\s*pt$/i, "");
  if (cleaned === "") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Editable font-size combobox: lets the user type any size directly into the
 * box or pick a preset from the dropdown arrow.
 *
 * Uses the same draft-and-target discipline as `LineWidthPicker` and
 * `NumberField` so clearing the box mid-edit never snaps back, Esc restores
 * the original value, and clicking another markup on the page cannot hand the
 * old markup's size to the new selection.
 */
export function FontSizePicker({
  value,
  onChange,
  min = 1,
  max = 400,
  step = 1,
  className,
  title = "Font size (pt) — type any number or pick a preset",
}: {
  value: number;
  onChange: (size: number) => void;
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
  /** Set by Esc so the blur that follows restores initialValue instead of committing. */
  const abandon = useRef(false);
  /** Preserve select-all on the first click that focuses the box. */
  const justFocused = useRef(false);
  /** Handler and values captured when the box took focus (see NumberField). */
  const target = useRef<{ onChange: (z: number) => void; value: number; initialValue: number } | null>(null);

  const inRange = (n: number) => n >= min && n <= max;
  const clamp = (n: number) => Math.min(max, Math.max(min, n));

  const commit = (s: string) => {
    const t = target.current;
    target.current = null;
    const n = parseSize(s);
    if (t && n !== null) {
      const c = clamp(n);
      if (c !== t.value) t.onChange(c);
    }
    setDraft(null);
  };

  const pick = (z: number) => {
    abandon.current = false;
    const t = target.current;
    target.current = null;
    setDraft(null);
    setOpen(false);
    setActiveIdx(-1);
    const cur = t ? t.value : value;
    const fn = t ? t.onChange : onChange;
    if (z !== cur) fn(z);
    inputRef.current?.blur();
  };

  const nudge = (delta: number) => {
    const cur = parseSize(draft ?? String(value)) ?? value;
    const next = clamp(Math.round((cur + delta) * 10000) / 10000);
    setDraft(String(next));
    const curVal = target.current ? target.current.value : value;
    if (next !== curVal) {
      onChange(next);
      target.current = {
        onChange,
        value: next,
        initialValue: target.current ? target.current.initialValue : value,
      };
    }
  };

  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const menuW = Math.max(76, Math.round(r.width));
    const menuH = Math.min(320, FONT_SIZES.length * 26 + 10);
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
        aria-label="Font size"
        className="lw-input"
        title={title}
        value={draft ?? String(value)}
        onFocus={(e) => {
          target.current = { onChange, value, initialValue: value };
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
          const n = parseSize(s);
          if (n !== null && inRange(n) && n !== value) {
            onChange(n);
            target.current = {
              onChange,
              value: n,
              initialValue: target.current ? target.current.initialValue : value,
            };
          }
        }}
        onBlur={(e) => {
          justFocused.current = false;
          setOpen(false);
          setActiveIdx(-1);
          if (abandon.current) {
            abandon.current = false;
            const t = target.current;
            target.current = null;
            if (t && t.value !== t.initialValue) t.onChange(t.initialValue);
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
              setActiveIdx((i) => (i + 1) % FONT_SIZES.length);
            } else if (e.altKey) {
              setActiveIdx(FONT_SIZES.indexOf(value));
              setOpen(true);
            } else {
              nudge(-step);
            }
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            if (open) {
              setActiveIdx((i) => (i <= 0 ? FONT_SIZES.length - 1 : i - 1));
            } else {
              nudge(step);
            }
          } else if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            if (open && activeIdx >= 0) {
              pick(FONT_SIZES[activeIdx]);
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
        aria-label="Font size presets"
        title="Font size presets"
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
          className="lw-menu fs-menu"
          role="listbox"
          style={{ left: pos.left, top: pos.top, width: pos.width }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            if (e.target === e.currentTarget) e.preventDefault();
          }}
        >
          {FONT_SIZES.map((z, i) => (
            <button
              key={z}
              type="button"
              role="option"
              aria-selected={z === value}
              className={`lw-opt fs-opt${z === value ? " active" : ""}${i === activeIdx ? " kbd" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActiveIdx(i)}
              onClick={() => pick(z)}
            >
              <span>{z}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
