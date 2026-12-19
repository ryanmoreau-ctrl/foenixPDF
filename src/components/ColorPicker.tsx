import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  getRecentColors,
  hexToHsv,
  hsvToHex,
  normalizeHex,
  pickColorFromScreenOrPage,
  recordRecentColor,
  subscribeRecentColors,
  type Hsv,
} from "../core/eyedropper";

/** Curated 8×3 swatch grid: neutrals (pure white first), vivid markups, soft fills. */
const PALETTE: readonly { hex: string; name: string }[] = [
  // Neutrals
  { hex: "#ffffff", name: "White" },
  { hex: "#f3f4f6", name: "Off-white" },
  { hex: "#d1d5db", name: "Light grey" },
  { hex: "#9ca3af", name: "Silver" },
  { hex: "#6b7280", name: "Grey" },
  { hex: "#374151", name: "Charcoal" },
  { hex: "#1f2937", name: "Dark slate" },
  { hex: "#000000", name: "Black" },
  // Standard markup colours
  { hex: "#e5484d", name: "Red" },
  { hex: "#f97316", name: "Orange" },
  { hex: "#eab308", name: "Yellow" },
  { hex: "#22c55e", name: "Green" },
  { hex: "#06b6d4", name: "Cyan" },
  { hex: "#2563eb", name: "Blue" },
  { hex: "#8b5cf6", name: "Purple" },
  { hex: "#ec4899", name: "Magenta" },
  // Architectural fill tints
  { hex: "#fee2e2", name: "Light red" },
  { hex: "#ffedd5", name: "Light orange" },
  { hex: "#fef9c3", name: "Light yellow" },
  { hex: "#dcfce7", name: "Light green" },
  { hex: "#cffafe", name: "Light cyan" },
  { hex: "#dbeafe", name: "Light blue" },
  { hex: "#ede9fe", name: "Light purple" },
  { hex: "#fce7f3", name: "Light pink" },
];

export function EyedropperIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M13.5 2.5a1.8 1.8 0 00-2.55 0L8.8 4.65l2.55 2.55 2.15-2.15a1.8 1.8 0 000-2.55z" />
      <path d="M8.1 3.95l3.95 3.95" />
      <path d="M9.65 5.5L4.3 10.85a1.2 1.2 0 00-.32.58L3.4 13.4l1.97-.58a1.2 1.2 0 00.58-.32L11.3 7.15" />
      <path d="M2.2 13.8h2" />
    </svg>
  );
}

function NoFillSwatch() {
  return (
    <span className="cpick-none-swatch" aria-hidden>
      <svg viewBox="0 0 20 16" preserveAspectRatio="none">
        <line x1={1} y1={15} x2={19} y2={1} stroke="#e5484d" strokeWidth={1.8} />
      </svg>
    </span>
  );
}

export interface ColorDragHooks {
  start: () => void;
  move: (hex: string) => void;
  end: (hex: string) => void;
}

export interface ColorPickerProps {
  /** Current `#rrggbb` hex colour, or `""` when unset (`allowNone`). */
  value: string;
  /** Called for discrete picks (swatch, None, eyedropper, typed hex, click). */
  onChange: (hex: string) => void;
  /** Optional hooks so dragging the SV/Hue controls previews live as one undo step. */
  onDrag?: ColorDragHooks;
  /** Allow clearing to `""` (no fill) and show a no-fill slash when empty. */
  allowNone?: boolean;
  noneLabel?: string;
  title?: string;
  size?: "toolbar" | "panel";
  /** Initial HSV colour when `value` is `""` (visual picker seed only). */
  fallbackColor?: string;
}

/**
 * Colour swatch + popover picker with palette swatches, interactive 2D HSV
 * colour field, hex entry, recent colours, and a screen/PDF eyedropper.
 *
 * Replaces native `<input type="color">` for markup colours for two reasons:
 *  1. An unfilled shape (`fillColor === ""`) previously passed `value="#ffffff"`
 *     to `<input type="color">`, so picking white never fired `onChange` and
 *     left the shape unfilled/transparent. Here "no fill" has its own visual
 *     state (a red diagonal slash) and choosing `#ffffff` always commits white.
 *  2. Native OS colour panels cannot host our PDF/screen eyedropper button.
 */
export function ColorPicker({
  value,
  onChange,
  onDrag,
  allowNone = false,
  noneLabel = "No fill",
  title = "Colour",
  size = "panel",
  fallbackColor = "#2563eb",
}: ColorPickerProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const svRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);

  // Keep latest callbacks in refs so an async eyedropper pick applies cleanly.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onDragRef = useRef(onDrag);
  onDragRef.current = onDrag;

  const normValue = normalizeHex(value) ?? "";
  const isNone = allowNone && !normValue;
  const effectiveHex = normValue || normalizeHex(fallbackColor) || "#ffffff";

  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(effectiveHex));
  const [hexDraft, setHexDraft] = useState<string>(() => (isNone ? "" : effectiveHex));
  const draggingRef = useRef(false);

  const recent = useSyncExternalStore(subscribeRecentColors, getRecentColors, getRecentColors);

  // Sync local HSV + hex draft when opening or when external value changes (not mid-drag).
  useEffect(() => {
    if (draggingRef.current) return;
    if (isNone) {
      setHexDraft("");
      if (open) setHsv(hexToHsv(fallbackColor));
    } else {
      setHexDraft(normValue);
      setHsv((prev) => {
        // Preserve hue when the external colour is achromatic (white/grey/black)
        // so dragging the hue slider or saturation does not jump to red.
        const next = hexToHsv(normValue);
        if (next.s < 1e-4) return { h: prev.h, s: next.s, v: next.v };
        return next;
      });
    }
  }, [normValue, isNone, open, fallbackColor]);

  // Anchor fixed popover near trigger button, flipping above if near bottom edge.
  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const menuW = 228;
    const menuH = menuRef.current?.offsetHeight || (recent.length ? 330 : 292);
    const left = Math.max(4, Math.min(r.left, window.innerWidth - menuW - 4));
    const below = r.bottom + 4;
    const top = below + menuH > window.innerHeight - 4 ? Math.max(4, r.top - menuH - 4) : below;
    setPos({ left, top });
  }, [open, recent.length]);

  // Close on outside click, Escape, or window resize.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    const close = () => setOpen(false);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  const commitColor = (hex: string, closeMenu = false) => {
    const norm = normalizeHex(hex);
    if (!norm) return;
    recordRecentColor(norm);
    onChangeRef.current(norm);
    if (closeMenu) setOpen(false);
  };

  const commitNone = () => {
    onChangeRef.current("");
    setOpen(false);
  };

  const startEyedropper = async () => {
    setOpen(false);
    const picked = await pickColorFromScreenOrPage();
    if (picked) {
      onChangeRef.current(picked);
    }
  };

  // Drag handler shared by the 2D SV square and the 1D Hue bar.
  const beginSliderDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    compute: (ev: PointerEvent | React.PointerEvent<HTMLDivElement>) => Hsv,
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    const hooks = onDragRef.current;
    hooks?.start();

    let latestHex = hsvToHex(hsv.h, hsv.s, hsv.v);
    const applyEv = (ev: PointerEvent | React.PointerEvent<HTMLDivElement>) => {
      const next = compute(ev);
      setHsv(next);
      latestHex = hsvToHex(next.h, next.s, next.v);
      setHexDraft(latestHex);
      if (hooks) hooks.move(latestHex);
      else onChangeRef.current(latestHex);
    };
    applyEv(e);

    const onMove = (ev: PointerEvent) => applyEv(ev);
    const onEnd = () => {
      draggingRef.current = false;
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onEnd);
      target.removeEventListener("pointercancel", onEnd);
      recordRecentColor(latestHex);
      if (hooks) hooks.end(latestHex);
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onEnd);
    target.addEventListener("pointercancel", onEnd);
  };

  const svFromEvent = (ev: PointerEvent | React.PointerEvent<HTMLDivElement>): Hsv => {
    const r = svRef.current!.getBoundingClientRect();
    const s = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
    const v = 1 - Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height)));
    return { h: hsv.h, s, v };
  };

  const hueFromEvent = (ev: PointerEvent | React.PointerEvent<HTMLDivElement>): Hsv => {
    const r = hueRef.current!.getBoundingClientRect();
    const t = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
    // If picking a hue while currently unfilled/achromatic, keep s/v if already set,
    // otherwise bump saturation so dragging the hue strip visibly selects that hue.
    const s = isNone && hsv.s < 0.05 ? 0.85 : hsv.s;
    const v = isNone && hsv.v < 0.05 ? 0.9 : hsv.v;
    return { h: t * 360, s, v };
  };

  const handleHexChange = (raw: string) => {
    setHexDraft(raw);
    const cleaned = raw.trim().replace(/^#/, "");
    if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
      const norm = `#${cleaned.toLowerCase()}`;
      setHsv(hexToHsv(norm));
      onChangeRef.current(norm);
    }
  };

  const handleHexCommit = () => {
    const trimmed = hexDraft.trim();
    if (!trimmed) {
      if (allowNone) onChangeRef.current("");
      else setHexDraft(normValue);
      return;
    }
    const norm = normalizeHex(trimmed);
    if (norm) {
      setHsv(hexToHsv(norm));
      setHexDraft(norm);
      commitColor(norm);
    } else {
      setHexDraft(isNone ? "" : normValue);
    }
  };

  const displayLabel = isNone ? `${title}: None` : `${title}: ${normValue}`;
  const previewHex = hexDraft && normalizeHex(hexDraft) ? normalizeHex(hexDraft)! : isNone ? "" : normValue;

  return (
    <div className={`cpick cpick-${size}`}>
      <button
        ref={btnRef}
        type="button"
        className={`cpick-trigger ${open ? "open" : ""}`}
        title={displayLabel}
        aria-label={displayLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {isNone ? (
          <NoFillSwatch />
        ) : (
          <span className="cpick-fill" style={{ background: normValue || effectiveHex }} />
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="cpick-menu"
            role="dialog"
            aria-label={title}
            style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, visibility: pos ? "visible" : "hidden" }}
          >
            {/* Action row: Eyedropper + optional No fill */}
            <div className="cpick-actions">
              <button
                type="button"
                className="cpick-action cpick-dropper"
                title="Pick a colour from the PDF or anywhere on screen"
                onClick={() => void startEyedropper()}
              >
                <EyedropperIcon size={14} />
                <span>Pick colour</span>
              </button>
              {allowNone && (
                <button
                  type="button"
                  className={`cpick-action cpick-clear ${isNone ? "active" : ""}`}
                  title="Remove fill colour"
                  onClick={commitNone}
                >
                  <NoFillSwatch />
                  <span>{noneLabel}</span>
                </button>
              )}
            </div>

            {/* 2D Saturation / Value colour field */}
            <div
              ref={svRef}
              className="cpick-sv"
              style={{ backgroundColor: `hsl(${hsv.h}, 100%, 50%)` }}
              onPointerDown={(e) => beginSliderDrag(e, svFromEvent)}
            >
              <div className="cpick-sv-white" />
              <div className="cpick-sv-black" />
              <div
                className="cpick-sv-thumb"
                style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }}
              />
            </div>

            {/* Hue slider */}
            <div
              ref={hueRef}
              className="cpick-hue"
              onPointerDown={(e) => beginSliderDrag(e, hueFromEvent)}
            >
              <div className="cpick-hue-thumb" style={{ left: `${(hsv.h / 360) * 100}%` }} />
            </div>

            {/* Preview + Hex input */}
            <div className="cpick-hex-row">
              <span className="cpick-preview">
                {previewHex ? <span className="cpick-fill" style={{ background: previewHex }} /> : <NoFillSwatch />}
              </span>
              <input
                type="text"
                className="cpick-hex-input"
                value={hexDraft}
                placeholder={allowNone ? "none" : "#000000"}
                spellCheck={false}
                maxLength={7}
                aria-label="Hex colour"
                onChange={(e) => handleHexChange(e.target.value)}
                onBlur={handleHexCommit}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    handleHexCommit();
                    setOpen(false);
                  } else if (e.key === "Escape") {
                    setOpen(false);
                  }
                }}
              />
            </div>

            {/* Palette swatches */}
            <div className="cpick-grid" role="listbox" aria-label="Colour swatches">
              {PALETTE.map((s) => (
                <button
                  key={s.hex}
                  type="button"
                  role="option"
                  aria-selected={!isNone && normValue === s.hex}
                  className={`cpick-swatch ${!isNone && normValue === s.hex ? "active" : ""}`}
                  style={{ background: s.hex }}
                  title={`${s.name} (${s.hex})`}
                  onClick={() => commitColor(s.hex, true)}
                />
              ))}
            </div>

            {/* Recent colours */}
            {recent.length > 0 && (
              <div className="cpick-recent">
                <span className="cpick-section-label">Recent</span>
                <div className="cpick-grid">
                  {recent.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      className={`cpick-swatch ${!isNone && normValue === hex ? "active" : ""}`}
                      style={{ background: hex }}
                      title={hex}
                      onClick={() => commitColor(hex, true)}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
