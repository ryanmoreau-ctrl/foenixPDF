import type { HatchFill, PatLine, Point } from "../types";

/**
 * Hatch patterns in the CAD PAT model, which is also what AEC PDF
 * reads. A pattern is a set of infinite line families; each family is
 *
 *     angle, x-origin, y-origin, delta-x, delta-y [, dash-1, dash-2, ...]
 *
 * where `delta-y` is the perpendicular distance between successive lines,
 * `delta-x` staggers each successive line along its own direction, and the dash
 * list alternates pen-down (positive) / pen-up (negative) lengths, 0 meaning a
 * dot. All lengths are in pattern units and get multiplied by the hatch scale.
 *
 * This file is the engine. The built-in library itself is `hatchPatterns.ts`,
 * and anything not in it can be loaded from a .pat file with `parsePat`.
 */

export interface HatchDef {
  name: string;
  description: string;
  /** Section heading in the pattern picker. */
  group?: string;
  /** "solid" fills the region rather than stroking lines. */
  solid?: boolean;
  lines: PatLine[];
}

/**
 * Parse an CAD/AEC PDF `.pat` file. Comments start with `;`, each pattern
 * begins with `*name, description` and is followed by one line per family.
 * Returns every pattern the file defines.
 */
export function parsePat(text: string): HatchDef[] {
  const out: HatchDef[] = [];
  let cur: HatchDef | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split(";")[0].trim();
    if (!line) continue;
    if (line.startsWith("*")) {
      if (cur && (cur.lines.length > 0 || cur.solid)) out.push(cur);
      const comma = line.indexOf(",");
      const name = (comma === -1 ? line.slice(1) : line.slice(1, comma)).trim().toUpperCase();
      const description = comma === -1 ? "" : line.slice(comma + 1).trim();
      cur = { name, description, lines: [] };
      continue;
    }
    if (!cur) continue;
    const nums = line
      .split(",")
      .map((s) => parseFloat(s.trim()))
      .filter((n) => !isNaN(n));
    if (nums.length < 5) continue;
    cur.lines.push({ angle: nums[0], x: nums[1], y: nums[2], dx: nums[3], dy: nums[4], dash: nums.slice(5) });
  }
  if (cur && (cur.lines.length > 0 || cur.solid)) out.push(cur);
  return out;
}

/** Rotate by `deg` counter-clockwise as it appears on screen (page Y grows down). */
function rot(p: Point, deg: number): Point {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { x: p.x * c + p.y * s, y: -p.x * s + p.y * c };
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export type Segment = [Point, Point];

/** Guard against pathological scale/spacing combinations producing millions of lines. */
export const MAX_HATCH_SEGMENTS = 6000;

/**
 * Clip the parametric line `p + s*d` to `b`, returning the [s0, s1] interval it
 * spans, or null when it misses. (Liang–Barsky against an axis-aligned box.)
 */
function clipToBox(p: Point, d: Point, b: Bounds): [number, number] | null {
  let s0 = -Infinity;
  let s1 = Infinity;
  const tests: [number, number][] = [
    [-d.x, p.x - b.minX],
    [d.x, b.maxX - p.x],
    [-d.y, p.y - b.minY],
    [d.y, b.maxY - p.y],
  ];
  for (const [den, num] of tests) {
    if (Math.abs(den) < 1e-12) {
      if (num < 0) return null; // parallel and outside
      continue;
    }
    const t = num / den;
    if (den < 0) s0 = Math.max(s0, t);
    else s1 = Math.min(s1, t);
  }
  return s1 > s0 ? [s0, s1] : null;
}

/**
 * Generate the hatch line segments for `fill` covering `bounds`, in page points.
 * `origin` anchors the pattern so that hatching stays put when a shape moves —
 * pass the shape's top-left corner.
 */
export function hatchSegments(fill: HatchFill, bounds: Bounds, origin: Point = { x: 0, y: 0 }): Segment[] {
  const out: Segment[] = [];
  const scale = fill.scale > 0 ? fill.scale : 1;
  // Pattern units are inches at scale 1; PDF user space is 72 units per inch.
  const u = scale * 72;

  for (const fam of fill.lines) {
    if (out.length >= MAX_HATCH_SEGMENTS) break;
    const angle = fam.angle + fill.angle;
    const dir = rot({ x: 1, y: 0 }, angle);
    // A PAT file is y-up and the page is y-down, so the pattern's "up" is the
    // screen's -y: the perpendicular is `dir` turned a quarter *counter*-clockwise
    // on screen, and a family's y-origin is negated. Getting this half-right —
    // turning the angle but not flipping y — mirrors every family's offsets
    // about its own line, which hides in symmetric patterns and shatters
    // AR-CONC, whose stones are three dashes that only meet if every family
    // lands exactly where the file put it. `paint_hatch` must agree.
    const perp = rot({ x: 0, y: -1 }, angle);
    const spacing = Math.abs(fam.dy) * u;
    if (spacing < 0.05) continue; // would be a solid smear; skip rather than hang
    const stagger = fam.dx * u;

    // family base point, carried through the pattern rotation
    const base0 = rot({ x: fam.x * u, y: -fam.y * u }, fill.angle);
    const base = { x: origin.x + base0.x, y: origin.y + base0.y };

    // how many lines away from the base the box reaches, measured along perp
    let nMin = Infinity;
    let nMax = -Infinity;
    for (const c of [
      { x: bounds.minX, y: bounds.minY },
      { x: bounds.maxX, y: bounds.minY },
      { x: bounds.minX, y: bounds.maxY },
      { x: bounds.maxX, y: bounds.maxY },
    ]) {
      const t = ((c.x - base.x) * perp.x + (c.y - base.y) * perp.y) / (fam.dy * u);
      nMin = Math.min(nMin, t);
      nMax = Math.max(nMax, t);
    }
    const from = Math.floor(nMin) - 1;
    const to = Math.ceil(nMax) + 1;
    if (!isFinite(from) || !isFinite(to) || to - from > 20000) continue;

    const cycle = fam.dash.reduce((a, d) => a + Math.abs(d) * u, 0);
    for (let n = from; n <= to; n++) {
      if (out.length >= MAX_HATCH_SEGMENTS) break;
      const p = {
        x: base.x + n * fam.dy * u * perp.x + n * stagger * dir.x,
        y: base.y + n * fam.dy * u * perp.y + n * stagger * dir.y,
      };
      const span = clipToBox(p, dir, bounds);
      if (!span) continue;
      const [s0, s1] = span;

      if (fam.dash.length === 0 || cycle <= 1e-6) {
        out.push([
          { x: p.x + s0 * dir.x, y: p.y + s0 * dir.y },
          { x: p.x + s1 * dir.x, y: p.y + s1 * dir.y },
        ]);
        continue;
      }

      // walk the dash cycle, anchored to the line's own origin so runs line up
      let s = Math.floor(s0 / cycle) * cycle;
      let i = 0;
      let guard = 0;
      while (s < s1 && guard++ < 10000 && out.length < MAX_HATCH_SEGMENTS) {
        const d = fam.dash[i % fam.dash.length];
        const len = Math.abs(d) * u;
        // A 0 in the dash list is a dot. Give it a short length that scales with
        // the pattern so it stays a visible dot at any hatch scale; the renderer
        // draws hatch strokes round-capped, which turns it into a round mark.
        const dot = Math.max(0.25, 0.008 * u);
        if (d >= 0) {
          const a = Math.max(s, s0);
          const b = Math.min(s + (d === 0 ? dot : len), s1);
          if (b > a) {
            out.push([
              { x: p.x + a * dir.x, y: p.y + a * dir.y },
              { x: p.x + b * dir.x, y: p.y + b * dir.y },
            ]);
          }
        }
        s += len > 1e-6 ? len : dot;
        i++;
      }
    }
  }
  return out;
}

/**
 * A scale that makes any pattern legible in a tile `px` points tall — roughly
 * `rows` repeats of its tightest line family. Patterns are authored at wildly
 * different spacings, so previews need normalising or the coarse ones show a
 * single line and the fine ones turn into a solid block.
 */
export function previewScale(def: HatchDef, px = 34, rows = 4.5): number {
  let min = Infinity;
  for (const l of def.lines) {
    const dy = Math.abs(l.dy);
    if (dy > 1e-6) min = Math.min(min, dy);
  }
  if (!isFinite(min)) return 1;
  return px / rows / (min * 72);
}

/** Build a HatchFill from a definition plus the user's scale/angle/colour. */
export function makeHatchFill(def: HatchDef, scale = 1, angle = 0, color?: string): HatchFill {
  return { name: def.name, solid: def.solid, scale, angle, color, lines: def.lines.map((l) => ({ ...l, dash: [...l.dash] })) };
}
