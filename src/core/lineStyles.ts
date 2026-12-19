import type { LineStyle } from "../types";

/**
 * The line styles, as the eye sees them.
 *
 * A pattern is what shows on the page, in multiples of the dash unit
 * (`max(width, 1)`): `[dash, gap, dash, gap, …]`, with `DOT` meaning a round
 * dot the line's own width across. **annotate.rs `dash_pattern` holds the same
 * table and must stay in step with it** — the screen, the appearance stream,
 * Flatten and `/BS` all read these numbers.
 *
 * They are stated as *visible* lengths because almost everything is stroked
 * with round caps, and a round cap adds half a line width to each end of every
 * dash. Written straight into a dash array, a gap of one width is closed
 * completely — which is how Dash-dot used to come out as a solid line.
 * `dashPattern` does the conversion.
 */
export const DOT = 0;

export interface LineStyleDef {
  id: LineStyle;
  label: string;
  pattern: number[];
}

export const LINE_STYLES: LineStyleDef[] = [
  { id: "solid", label: "Solid", pattern: [] },
  { id: "dashed", label: "Dashed", pattern: [4, 2.5] },
  { id: "shortdash", label: "Short dash", pattern: [2, 2] },
  { id: "longdash", label: "Long dash", pattern: [9, 3] },
  { id: "dotted", label: "Dotted", pattern: [DOT, 2.5] },
  { id: "dashdot", label: "Dash-dot", pattern: [6, 2.5, DOT, 2.5] },
  { id: "dashdotdot", label: "Dash-dot-dot", pattern: [6, 2.5, DOT, 2.5, DOT, 2.5] },
  { id: "center", label: "Centre (long-short)", pattern: [12, 2.5, 3, 2.5] },
  { id: "phantom", label: "Phantom (long-short-short)", pattern: [12, 2.5, 3, 2.5, 3, 2.5] },
];

/**
 * The dash array to stroke `style` with at width `w`. With `roundCap` (the
 * default — every outline but the highlighter's) each dash is shortened and
 * each gap lengthened by the width the caps add, and a dot becomes a
 * near-zero dash that the cap turns into a circle. Without it the visible
 * lengths go in as they are. `null` is solid.
 */
export function dashPattern(style: string, w: number, roundCap = true): number[] | null {
  const def = LINE_STYLES.find((s) => s.id === style);
  if (!def || def.pattern.length === 0) return null;
  const u = Math.max(w, 1);
  return def.pattern.map((v, i) => {
    const isDash = i % 2 === 0;
    const len = isDash ? (v === DOT ? w : v * u) : v * u;
    if (!roundCap) return len;
    return isDash ? Math.max(len - w, 0.001) : len + w;
  });
}

export function dashArray(style: string, w: number, roundCap = true): string | undefined {
  const d = dashPattern(style, w, roundCap);
  return d ? d.map((v) => +v.toFixed(3)).join(" ") : undefined;
}
