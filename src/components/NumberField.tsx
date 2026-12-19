import React, { useRef, useState } from "react";

/**
 * A number box that can be emptied while you type in it.
 *
 * A controlled `<input type="number">` that writes on every keystroke can never
 * be empty: select "12", backspace it, and the handler sees "" — NaN — falls
 * back to a default or refuses, and the field snaps straight back to a number,
 * so typing "8" produced "128" (or "18", or 12 again). That is how changing a
 * font size from 12 to 8 the ordinary way did not work.
 *
 * This keeps what is typed as a draft while the box has focus. Every keystroke
 * that reads as a number in range is applied at once, as before, so the markup
 * follows the typing; anything else — an empty box, a lone "-", a number past
 * the limits — simply waits. Leaving the box (or Enter) applies what is there,
 * clamped into range, or puts the real value back if there is nothing to read.
 * Esc abandons the draft.
 */
export function NumberField({
  value,
  onChange,
  min,
  max,
  step,
  className,
  title,
  style,
  disabled,
}: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  className?: string;
  title?: string;
  style?: React.CSSProperties;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  /** Set by Esc, so the blur that follows does not apply what Esc abandoned. */
  const abandon = useRef(false);
  /**
   * What the draft is for: the handler and value the box had when it took the
   * focus, moved on by each keystroke that applies. Leaving the box applies the
   * draft through this, never through the current props — the click that takes
   * the focus away can change the selection *first* (the page selects on
   * pointerdown, the blur follows on mousedown), and by then the props belong
   * to the markup just clicked, which was handed this one's number.
   */
  const target = useRef<{ onChange: (v: number) => void; value: number } | null>(null);
  const inRange = (n: number) => (min === undefined || n >= min) && (max === undefined || n <= max);
  const clamp = (n: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
  const parse = (s: string): number | null => {
    if (s.trim() === "") return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };
  const commit = (s: string) => {
    const t = target.current;
    target.current = null;
    const n = parse(s);
    if (t && n !== null && clamp(n) !== t.value) t.onChange(clamp(n));
    setDraft(null);
  };

  return (
    <input
      type="number"
      className={className}
      title={title}
      style={style}
      disabled={disabled}
      min={min}
      max={max}
      step={step}
      value={draft ?? String(value)}
      onFocus={() => {
        target.current = { onChange, value };
        setDraft(String(value));
      }}
      onChange={(e) => {
        setDraft(e.target.value);
        const n = parse(e.target.value);
        if (n !== null && inRange(n) && n !== value) {
          onChange(n);
          target.current = { onChange, value: n };
        }
      }}
      onBlur={(e) => {
        if (abandon.current) {
          abandon.current = false;
          target.current = null;
          setDraft(null);
        } else {
          commit(e.target.value);
        }
      }}
      onKeyDown={(e) => {
        // Enter and Esc both leave the box; the blur does the rest
        if (e.key === "Enter") {
          (e.target as HTMLInputElement).blur();
        } else if (e.key === "Escape") {
          abandon.current = true;
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}
