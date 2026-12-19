// Capture and replay of tool chest geometry. A tool chest entry in "drawing" mode
// stores the markups it was made from, so picking it stamps those exact shapes
// rather than just re-arming the drawing tool with its colors.
//
// A tool can hold more than one markup: capturing a group (or any multi-selection)
// keeps every member, normalized against one shared origin so they land back in
// the same arrangement. It can also remember the page scale it was drawn at, so
// placing it on a differently-scaled sheet resizes it to the same real-world size.

import type { Appearance, Calibration, Markup, Point, ToolPreset, ToolScale, ToolSet, ToolShape } from "../types";
import { pointsBBox } from "./geometry";
import { appearanceOf } from "./appearance";
import { pointsPerRealInch } from "./measure";

/** Markup types whose geometry is an anchor point plus an explicit width/height box. */
const BOX_TYPES = new Set(["textbox", "image", "stamp", "note"]);

/** Every point a shape occupies: its outline plus a callout's extra leader legs. */
const allPoints = (s: { points: Point[]; leaders?: Point[][] }): Point[] =>
  s.leaders?.length ? [...s.points, ...s.leaders.flat()] : s.points;

const shift = (pts: Point[], dx: number, dy: number): Point[] => pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));

const scalePts = (pts: Point[], k: number): Point[] => pts.map((p) => ({ x: p.x * k, y: p.y * k }));

// ------------------------------------------------------------------- capture

/** Capture one markup's geometry and content, measured from `origin`. */
function shapeFrom(m: Markup, origin: Point): ToolShape {
  return {
    type: m.type,
    points: shift(m.points, -origin.x, -origin.y),
    leaders: m.leaders?.map((l) => shift(l, -origin.x, -origin.y)),
    width: m.width,
    height: m.height,
    rotation: m.rotation,
    text: m.text,
    imageData: m.imageData,
    stampName: m.stampName,
    blendMode: m.blendMode,
    noteIcon: m.noteIcon,
    align: m.align,
    depth: m.depth,
    custom: { ...m.custom },
    appearance: appearanceOf(m),
    subject: m.subject,
    layer: m.layer,
    groupKey: m.groupId,
  };
}

/** Top-left of the box containing every markup in a capture. */
function captureOrigin(ms: Markup[]): Point {
  const bb = pointsBBox(ms.flatMap(allPoints));
  return { x: Number.isFinite(bb.minX) ? bb.minX : 0, y: Number.isFinite(bb.minY) ? bb.minY : 0 };
}

/**
 * Capture a set of markups, normalized so the box around all of them starts at
 * (0,0). The shared origin is the point: each shape keeps its offset from the
 * others, so placing the tool restores the arrangement rather than piling the
 * members on top of each other.
 */
export function shapesFromMarkups(ms: Markup[]): ToolShape[] {
  const o = captureOrigin(ms);
  return ms.map((m) => shapeFrom(m, o));
}

/** The scale to record on a tool captured under `cal`; undefined on an unscaled page. */
export function toolScaleFrom(cal?: Calibration): ToolScale | undefined {
  if (!cal || cal.pdfDistance <= 0) return undefined;
  return { label: cal.label, pdfDistance: cal.pdfDistance, realDistance: cal.realDistance, unit: cal.unit };
}

// -------------------------------------------------------------------- layout

/** Every shape a preset stamps, folding in the pre-multi-markup `shape` field. */
export function presetShapes(p: ToolPreset): ToolShape[] {
  if (p.shapes?.length) return p.shapes;
  return p.shape ? [p.shape] : [];
}

/** The appearance a member is drawn with: its own, or the preset's if it predates per-member ones. */
export function shapeAppearance(p: ToolPreset, s: ToolShape): Appearance {
  return appearanceOf(s.appearance ?? p.defaults);
}

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Box a captured shape occupies, including any box it hangs off its anchor point. */
export function shapeBox(s: ToolShape): Box {
  if (s.points.length === 0) return { minX: 0, minY: 0, maxX: s.width ?? 0, maxY: s.height ?? 0 };
  const bb = pointsBBox(allPoints(s));
  let maxX = bb.maxX;
  let maxY = bb.maxY;
  if (s.width && s.height) {
    // callout hangs its box off the last point (the box corner); box types off points[0]
    const anchor = s.type === "callout" ? s.points[s.points.length - 1] : BOX_TYPES.has(s.type) ? s.points[0] : null;
    if (anchor) {
      maxX = Math.max(maxX, anchor.x + s.width);
      maxY = Math.max(maxY, anchor.y + s.height);
    }
  }
  return { minX: bb.minX, minY: bb.minY, maxX, maxY };
}

/** Box containing every shape a tool stamps. */
export function shapesBox(list: ToolShape[]): Box {
  if (list.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const boxes = list.map(shapeBox);
  return {
    minX: Math.min(...boxes.map((b) => b.minX)),
    minY: Math.min(...boxes.map((b) => b.minY)),
    maxX: Math.max(...boxes.map((b) => b.maxX)),
    maxY: Math.max(...boxes.map((b) => b.maxY)),
  };
}

// --------------------------------------------------------------------- scale

/** True when two `ToolScale` values represent the same drawing ratio (within 0.01%). */
export function sameToolScale(a?: ToolScale, b?: ToolScale): boolean {
  if (!a || !b) return false;
  const pa = pointsPerRealInch(a);
  const pb = pointsPerRealInch(b);
  if (!(pa > 0) || !(pb > 0)) return false;
  return Math.abs(pa - pb) / Math.max(pa, pb) < 1e-4;
}

/**
 * The effective baseline drawing scale for a tool when placed onto a calibrated
 * page or viewport:
 * - A tool pinned to paper size (`scaleMode === "paper"`) never scales.
 * - When its owning Tool Set has a Dynamic Tool Set Scale configured:
 *   - if the set's scale toggle is OFF (`scaleEnabled === false`), scaling is paused;
 *   - if ON (`scaleEnabled !== false`), an explicit per-tool scale wins, otherwise
 *     the Tool Set's baseline scale applies.
 * - In an unscaled Tool Set, any per-tool captured scale applies as before.
 */
export function effectiveToolScale(
  p: ToolPreset,
  toolSet?: Pick<ToolSet, "scale" | "scaleEnabled">,
): ToolScale | undefined {
  if ((p.scaleMode ?? "scaled") !== "scaled") return undefined;
  if (toolSet?.scale) {
    if (toolSet.scaleEnabled === false) return undefined;
    return p.scale ?? toolSet.scale;
  }
  return p.scale;
}

/**
 * How much to resize a tool's geometry for the page it is being placed on.
 *
 * A symbol drawn on a 1:100 sheet has to come out twice as big on paper on a
 * 1:50 one to still mean the same real-world size, so the factor is the ratio of
 * how many PDF points each scale spends on a real inch. Returns 1 — placement
 * at its native drawn size — whenever there is nothing to convert between: no
 * active tool or tool-set scale, scaling toggled off on the tool set, no scale
 * on the target page, a tool marked paper-sized, or two scales that already agree.
 */
export function toolScaleFactor(
  p: ToolPreset,
  target?: Calibration,
  toolSet?: Pick<ToolSet, "scale" | "scaleEnabled">,
): number {
  const source = effectiveToolScale(p, toolSet);
  if (!source || !target) return 1;
  const from = pointsPerRealInch(source);
  const to = pointsPerRealInch(target);
  if (!(from > 0) || !(to > 0)) return 1;
  const k = to / from;
  return Number.isFinite(k) && k > 0 ? k : 1;
}

/**
 * Resize captured geometry about the tool's origin, which every shape is already
 * normalized against — so the members keep their spacing as well as their size.
 *
 * Only geometry scales. Line widths, fonts and arrowheads are properties of the
 * paper, not of the thing being drawn, and a real-world `depth` is already in
 * real-world units; all of them stay as captured.
 */
export function scaleShapes(list: ToolShape[], k: number): ToolShape[] {
  if (k === 1) return list;
  return list.map((s) => ({
    ...s,
    points: scalePts(s.points, k),
    leaders: s.leaders?.map((l) => scalePts(l, k)),
    width: s.width === undefined ? undefined : s.width * k,
    height: s.height === undefined ? undefined : s.height * k,
  }));
}

// ----------------------------------------------------------------- placement

export interface PlacedShape {
  shape: ToolShape;
  /** Position in the tool's shape list — the identity `shape` loses when it is rescaled. */
  index: number;
  points: Point[];
  leaders?: Point[][];
}

/**
 * Geometry for a copy of each shape, with the tool as a whole centered on `at`;
 * omit `at` for the shapes as captured. Every shape moves by the same offset,
 * measured from the box around all of them, so a multi-markup tool arrives
 * intact rather than with each member centered on the cursor.
 */
export function placedShapes(list: ToolShape[], at?: Point): PlacedShape[] {
  let dx = 0;
  let dy = 0;
  if (at) {
    const b = shapesBox(list);
    dx = at.x - (b.minX + b.maxX) / 2;
    dy = at.y - (b.minY + b.maxY) / 2;
  }
  return list.map((s, index) => ({
    shape: s,
    index,
    points: shift(s.points, dx, dy),
    leaders: s.leaders?.map((l) => shift(l, dx, dy)),
  }));
}

/**
 * Everything a placed copy contributes on top of the tool's appearance: its
 * geometry and the content the capture carried. Undefined fields are omitted so
 * they don't clobber factory values — `layer` especially, which the factory
 * fills from the target document when the capture has nothing to say.
 *
 * Geometry and content are assembled here together on purpose — they used to be
 * split between this and a separate `placedPoints`, and a callout's extra leaders
 * fell through the gap between them.
 */
export function shapeOverrides(g: PlacedShape): Partial<Markup> & { points: Point[] } {
  const s = g.shape;
  const o: Partial<Markup> & { points: Point[] } = {
    points: g.points,
    rotation: s.rotation ?? 0,
    align: s.align ?? "left",
    custom: { ...(s.custom ?? {}) },
  };
  if (g.leaders?.length) o.leaders = g.leaders;
  if (s.width !== undefined) o.width = s.width;
  if (s.height !== undefined) o.height = s.height;
  if (s.text !== undefined) o.text = s.text;
  if (s.imageData !== undefined) o.imageData = s.imageData;
  if (s.stampName !== undefined) o.stampName = s.stampName;
  if (s.blendMode !== undefined) o.blendMode = s.blendMode;
  if (s.noteIcon !== undefined) o.noteIcon = s.noteIcon;
  if (s.depth !== undefined) o.depth = s.depth;
  if (s.subject !== undefined) o.subject = s.subject;
  if (s.layer) o.layer = s.layer;
  return o;
}

/**
 * A display-only Markup for one of a preset's captured shapes at `geom` — used by
 * the placement ghost and the tool chest thumbnails. Never added to a document.
 */
export function presetPreviewMarkup(preset: ToolPreset, g: PlacedShape): Markup {
  const s = g.shape;
  const d = preset.defaults;
  return {
    id: `preset-${preset.id}-${g.index}`,
    type: s.type,
    page: 0,
    points: g.points,
    leaders: g.leaders,
    subject: "",
    author: "",
    createdAt: 0,
    modifiedAt: 0,
    ...shapeAppearance(preset, s),
    align: s.align ?? "left",
    rotation: s.rotation ?? 0,
    layer: "",
    status: "",
    locked: false,
    label: "",
    custom: {},
    text: s.text ?? d.text,
    width: s.width ?? d.width,
    height: s.height ?? d.height,
    imageData: s.imageData,
    stampName: s.stampName,
    blendMode: s.blendMode,
    noteIcon: s.noteIcon,
    depth: s.depth ?? d.depth,
  };
}
