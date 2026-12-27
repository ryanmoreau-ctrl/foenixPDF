/**
 * Hardware-accelerated Canvas2D renderer for dense static geometry & hatch markups.
 *
 * When a page carries many markups (e.g. structural/MEP takeoff sheets with
 * hundreds or thousands of lines, polygons, clouds, pen strokes, measurements,
 * and CAD `.pat` hatches), mounting thousands of SVG DOM nodes stalls
 * browser layout and compositing on every zoom/pan tick.
 *
 * This module partitions `shownMarkups` with exact z-order preservation:
 * eligible unselected/non-editing geometry markups render onto a single
 * device-pixel-aligned `<canvas>` synced with the page raster slice, while
 * selected, dragged, editing, and complex rich-text/image/stamp markups stay
 * in the SVG layer above.
 */
import type { LineEnding, Markup, Point } from "../types";
import { fillAlpha, lineEndings } from "../types";
import { centroid, pointsBBox, rotationCenter, type BBox } from "./geometry";
import { flagInkColor } from "./flags";
import { hatchSegments } from "./hatch";
import { inkPath } from "./ink";
import { dashArray } from "./lineStyles";
import { BBoxGrid, bboxesOverlap, cachedDrawnBBox, cachedRenderBBox, type MarkupSpatialIndex } from "./markupIndex";
import { measurementLabel, measurementLabelFontSize, measurementLabelHalo, segmentReadouts } from "./measure";
import { cssFontFamily } from "./textLayout";
import { adaptColorForDarkWorkspace, normalizeDarkBg } from "./workspaceDark";
import { cloudPath, curvedPathD, squigglyPath, type MarkupRenderCtx } from "../components/MarkupSvg";

/** Activate Canvas2D offloading once a page has at least this many eligible static markups. */
export const CANVAS_MARKUP_THRESHOLD = 40;

const CANVAS_ELIGIBLE_TYPES = new Set<string>([
  "pen",
  "highlighter",
  "line",
  "polyline",
  "leader",
  "dimension",
  "polygon",
  "cloud",
  "rectangle",
  "ellipse",
  "arc",
  "underline",
  "strikeout",
  "squiggly",
  "measure-length",
  "measure-polylength",
  "measure-area",
  "measure-perimeter",
  "measure-volume",
  "measure-radius",
  "measure-angle",
  "measure-count",
  "dynamic-fill",
  "space",
]);

export interface CanvasPartition {
  /** Static geometry markups painted on the back GPU `<canvas>` (below static SVG). */
  canvasMarkups: Markup[];
  /** Static geometry markups painted on the front GPU `<canvas>` (above static SVG, below selection/chrome). */
  canvasFrontMarkups: Markup[];
  /** Non-interactive SVG markups (between `canvasMarkups` and `canvasFrontMarkups`). */
  svgStaticMarkups: Markup[];
  /** Selected, dragged, or actively edited markups (always topmost SVG, right below selection chrome). */
  svgInteractiveMarkups: Markup[];
  /** Combined SVG markups (`svgStaticMarkups` + `svgInteractiveMarkups`), convenient when a caller only uses one SVG layer. */
  svgMarkups: Markup[];
}

/**
 * Two-pass z-order-exact partition into `(canvasBack, svgStatic, canvasFront, svgInteractive)`.
 *
 * - Pass 1 (bottom → top): eligible static geometry markups with no earlier overlapping
 *   static SVG markup go to `canvasMarkups` (below SVG).
 * - Pass 2 (top → bottom): remaining eligible static geometry markups with no later
 *   overlapping static SVG markup go to `canvasFrontMarkups` (above static SVG, below
 *   interactive/selected SVG & selection chrome). This ensures a single background stamp
 *   or image at z=0 never kicks 4,000 markups drawn above it back into SVG DOM!
 * - Interactive markups (`keepInSvgIds`: selected/dragged/editing) go to `svgInteractiveMarkups`
 *   without poisoning either blocker grid.
 *
 * Both passes use `BBoxGrid` so partitioning runs in `O(N)` even on 5,000+ markup sheets.
 */
export function partitionMarkupsForCanvas(
  markups: Markup[],
  keepInSvgIds: Set<string>,
  threshold = CANVAS_MARKUP_THRESHOLD,
): CanvasPartition {
  if (markups.length < threshold) {
    return {
      canvasMarkups: [],
      canvasFrontMarkups: [],
      svgStaticMarkups: markups,
      svgInteractiveMarkups: [],
      svgMarkups: markups,
    };
  }
  // Quick count before allocating grids
  let eligibleCount = 0;
  for (let i = 0; i < markups.length; i++) {
    const m = markups[i];
    if (!keepInSvgIds.has(m.id) && CANVAS_ELIGIBLE_TYPES.has(m.type) && !(m.captures && m.captures.length > 0)) {
      eligibleCount++;
    }
  }
  if (eligibleCount < threshold) {
    return {
      canvasMarkups: [],
      canvasFrontMarkups: [],
      svgStaticMarkups: markups,
      svgInteractiveMarkups: [],
      svgMarkups: markups,
    };
  }

  const n = markups.length;
  // 0 = undecided/svgStatic, 1 = canvasBack, 2 = canvasFront, 3 = svgInteractive
  const bucket = new Uint8Array(n);
  const backBlocker = new BBoxGrid(96);
  let hasBackBlocker = false;

  // Pass 1 (bottom -> top): offload everything unobstructed from below onto canvasBack.
  for (let i = 0; i < n; i++) {
    const m = markups[i];
    if (keepInSvgIds.has(m.id)) {
      bucket[i] = 3;
      continue;
    }
    const eligible = CANVAS_ELIGIBLE_TYPES.has(m.type) && !(m.captures && m.captures.length > 0);
    if (eligible) {
      if (!hasBackBlocker) {
        bucket[i] = 1;
        continue;
      }
      const bb = cachedDrawnBBox(m);
      if (!backBlocker.overlapsAny(bb)) {
        bucket[i] = 1;
        continue;
      }
      backBlocker.insert(bb);
    } else {
      backBlocker.insert(cachedDrawnBBox(m));
      hasBackBlocker = true;
    }
  }

  // Pass 2 (top -> bottom): among remaining static candidates (bucket === 0), offload
  // eligible geometry unobstructed from above onto canvasFront.
  if (hasBackBlocker) {
    const frontBlocker = new BBoxGrid(96);
    let hasFrontBlocker = false;
    for (let i = n - 1; i >= 0; i--) {
      if (bucket[i] !== 0) continue;
      const m = markups[i];
      const eligible = CANVAS_ELIGIBLE_TYPES.has(m.type) && !(m.captures && m.captures.length > 0);
      if (eligible) {
        if (!hasFrontBlocker) {
          bucket[i] = 2;
          continue;
        }
        const bb = cachedDrawnBBox(m);
        if (!frontBlocker.overlapsAny(bb)) {
          bucket[i] = 2;
          continue;
        }
        frontBlocker.insert(bb);
      } else {
        frontBlocker.insert(cachedDrawnBBox(m));
        hasFrontBlocker = true;
      }
    }
  }

  const canvasMarkups: Markup[] = [];
  const canvasFrontMarkups: Markup[] = [];
  const svgStaticMarkups: Markup[] = [];
  const svgInteractiveMarkups: Markup[] = [];
  const svgMarkups: Markup[] = [];

  for (let i = 0; i < n; i++) {
    const m = markups[i];
    const b = bucket[i];
    if (b === 1) canvasMarkups.push(m);
    else if (b === 2) canvasFrontMarkups.push(m);
    else if (b === 3) {
      svgInteractiveMarkups.push(m);
      svgMarkups.push(m);
    } else {
      svgStaticMarkups.push(m);
      svgMarkups.push(m);
    }
  }
  return { canvasMarkups, canvasFrontMarkups, svgStaticMarkups, svgInteractiveMarkups, svgMarkups };
}

// ------------------------------------------------------------------ Geometry & path caches

const hatchCache = new WeakMap<Markup, { key: string; path: Path2D }>();
const shapePathCache = new WeakMap<Markup, Path2D | null>();
const dashParseCache = new Map<string, number[]>();

function cachedShapePath(m: Markup, build: () => Path2D | null): Path2D | null {
  const cached = shapePathCache.get(m);
  if (cached !== undefined) return cached;
  const built = build();
  shapePathCache.set(m, built);
  return built;
}

function cachedHatchPath(m: Markup, bb: BBox): Path2D | null {
  const h = m.hatch;
  if (!h || h.solid) return null;
  const b = { minX: bb.minX - 4, minY: bb.minY - 4, maxX: bb.maxX + 4, maxY: bb.maxY + 4 };
  const key = `${h.name}|${h.scale}|${h.angle}|${b.minX.toFixed(1)},${b.minY.toFixed(1)},${b.maxX.toFixed(1)},${b.maxY.toFixed(1)}`;
  const prev = hatchCache.get(m);
  if (prev && prev.key === key) return prev.path;
  const segs = hatchSegments(h, b, { x: b.minX, y: b.minY });
  const p2d = new Path2D();
  for (let i = 0; i < segs.length; i++) {
    const [a, q] = segs[i];
    p2d.moveTo(a.x, a.y);
    p2d.lineTo(q.x, q.y);
  }
  hatchCache.set(m, { key, path: p2d });
  return p2d;
}

// ------------------------------------------------------------------ Drawing primitives

function parseDash(dashStr: string | undefined): number[] {
  if (!dashStr) return [];
  let cached = dashParseCache.get(dashStr);
  if (!cached) {
    cached = dashStr
      .split(/[\s,]+/)
      .map(Number)
      .filter((n) => Number.isFinite(n) && n >= 0);
    if (dashParseCache.size > 256) dashParseCache.clear();
    dashParseCache.set(dashStr, cached);
  }
  return cached;
}

function drawCountGlyphCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  symbol: Markup["countSymbol"],
  stroke: string,
  fill: string,
  fillOpacity: number,
  sw: number,
): void {
  const paintShape = (build: () => void) => {
    ctx.save();
    ctx.globalAlpha = fillOpacity;
    ctx.fillStyle = fill;
    ctx.beginPath();
    build();
    ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = sw;
    ctx.setLineDash([]);
    ctx.beginPath();
    build();
    ctx.stroke();
    ctx.restore();
  };
  switch (symbol) {
    case "square":
      paintShape(() => ctx.rect(x - r, y - r, r * 2, r * 2));
      return;
    case "triangle":
      paintShape(() => {
        ctx.moveTo(x, y - r * 1.15);
        ctx.lineTo(x + r * 1.05, y + r * 0.9);
        ctx.lineTo(x - r * 1.05, y + r * 0.9);
        ctx.closePath();
      });
      return;
    case "diamond":
      paintShape(() => {
        ctx.moveTo(x, y - r * 1.15);
        ctx.lineTo(x + r * 1.15, y);
        ctx.lineTo(x, y + r * 1.15);
        ctx.lineTo(x - r * 1.15, y);
        ctx.closePath();
      });
      return;
    case "check":
      paintShape(() => ctx.arc(x, y, r, 0, Math.PI * 2));
      ctx.save();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(1.5, r * 0.22);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(x - r * 0.48, y + r * 0.05);
      ctx.lineTo(x - r * 0.12, y + r * 0.42);
      ctx.lineTo(x + r * 0.52, y - r * 0.4);
      ctx.stroke();
      ctx.restore();
      return;
    case "cross":
      ctx.save();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = Math.max(2, sw * 1.4);
      ctx.lineCap = "round";
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(x - r * 0.85, y - r * 0.85);
      ctx.lineTo(x + r * 0.85, y + r * 0.85);
      ctx.moveTo(x + r * 0.85, y - r * 0.85);
      ctx.lineTo(x - r * 0.85, y + r * 0.85);
      ctx.stroke();
      ctx.restore();
      return;
    case "star":
      paintShape(() => {
        for (let i = 0; i < 10; i++) {
          const rad = i % 2 === 0 ? r * 1.15 : r * 0.5;
          const a = -Math.PI / 2 + (i * Math.PI) / 5;
          const px = x + Math.cos(a) * rad;
          const py = y + Math.sin(a) * rad;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
      });
      return;
    default:
      paintShape(() => ctx.arc(x, y, r, 0, Math.PI * 2));
  }
}

function drawEnding(
  ctx: CanvasRenderingContext2D,
  tip: Point,
  from: Point,
  color: string,
  size: number,
  style: LineEnding,
  sw: number,
  opacity: number,
  fillColor?: string,
): void {
  if (!style || style === "none") return;
  const ang = Math.atan2(tip.y - from.y, tip.x - from.x);
  const cos = Math.cos(ang);
  const sin = Math.sin(ang);
  const solid = fillColor || color;

  ctx.save();
  ctx.setLineDash([]);
  ctx.globalAlpha = opacity;
  ctx.strokeStyle = color;
  ctx.fillStyle = solid;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (style) {
    case "arrow": {
      const a1 = ang + Math.PI * 0.82;
      const a2 = ang - Math.PI * 0.82;
      ctx.beginPath();
      ctx.moveTo(tip.x, tip.y);
      ctx.lineTo(tip.x + size * Math.cos(a1), tip.y + size * Math.sin(a1));
      ctx.lineTo(tip.x + size * Math.cos(a2), tip.y + size * Math.sin(a2));
      ctx.closePath();
      ctx.fill();
      ctx.lineWidth = sw * 0.5;
      ctx.stroke();
      break;
    }
    case "openArrow": {
      const a1 = ang + Math.PI * 0.82;
      const a2 = ang - Math.PI * 0.82;
      ctx.beginPath();
      ctx.moveTo(tip.x + size * Math.cos(a1), tip.y + size * Math.sin(a1));
      ctx.lineTo(tip.x, tip.y);
      ctx.lineTo(tip.x + size * Math.cos(a2), tip.y + size * Math.sin(a2));
      ctx.lineWidth = sw;
      ctx.stroke();
      break;
    }
    case "slash": {
      const a = ang + Math.PI / 4;
      const d = size * 0.75;
      ctx.beginPath();
      ctx.moveTo(tip.x - d * Math.cos(a), tip.y - d * Math.sin(a));
      ctx.lineTo(tip.x + d * Math.cos(a), tip.y + d * Math.sin(a));
      ctx.lineWidth = sw;
      ctx.stroke();
      break;
    }
    case "butt": {
      const a = ang + Math.PI / 2;
      const d = size * 0.75;
      ctx.beginPath();
      ctx.moveTo(tip.x - d * Math.cos(a), tip.y - d * Math.sin(a));
      ctx.lineTo(tip.x + d * Math.cos(a), tip.y + d * Math.sin(a));
      ctx.lineWidth = sw;
      ctx.stroke();
      break;
    }
    case "circle":
    case "circleFilled": {
      const r = size * 0.45;
      ctx.beginPath();
      ctx.arc(tip.x - r * cos, tip.y - r * sin, r, 0, Math.PI * 2);
      if (style === "circleFilled") ctx.fill();
      ctx.lineWidth = sw;
      ctx.stroke();
      break;
    }
    case "square":
    case "squareFilled": {
      const s = size * 0.85;
      const cx = tip.x - (s / 2) * cos;
      const cy = tip.y - (s / 2) * sin;
      ctx.translate(cx, cy);
      ctx.rotate(ang);
      if (style === "squareFilled") ctx.fillRect(-s / 2, -s / 2, s, s);
      ctx.lineWidth = sw;
      ctx.strokeRect(-s / 2, -s / 2, s, s);
      break;
    }
    case "diamond":
    case "diamondOpen": {
      const r = size * 0.55;
      const cx = tip.x - r * cos;
      const cy = tip.y - r * sin;
      ctx.beginPath();
      for (let k = 0; k < 4; k++) {
        const a = ang + (k * Math.PI) / 2;
        const px = cx + r * Math.cos(a);
        const py = cy + r * Math.sin(a);
        if (k === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      if (style === "diamond") ctx.fill();
      ctx.lineWidth = sw;
      ctx.stroke();
      break;
    }
  }
  ctx.restore();
}

function drawHaloText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fontSize: number,
  color: string,
  halo: string,
  haloWidth = 3,
  fontFamily = "Helvetica, sans-serif",
  bold = false,
  italic = false,
): void {
  ctx.save();
  const style = italic ? "italic " : "";
  const weight = bold ? "bold " : "";
  ctx.font = `${style}${weight}${fontSize}px ${fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.lineJoin = "round";
  ctx.strokeStyle = halo;
  ctx.lineWidth = haloWidth;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

function pathMidpoint(pts: Point[]): { p: Point; angle: number } {
  if (pts.length < 2) return { p: pts[0] ?? { x: 0, y: 0 }, angle: 0 };
  const segs: number[] = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    segs.push(d);
    total += d;
  }
  let half = total / 2;
  for (let i = 0; i < segs.length; i++) {
    if (half <= segs[i] || i === segs.length - 1) {
      const a = pts[i];
      const b = pts[i + 1];
      const t = segs[i] > 0.001 ? half / segs[i] : 0;
      return { p: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, angle: Math.atan2(b.y - a.y, b.x - a.x) };
    }
    half -= segs[i];
  }
  return { p: pts[0], angle: 0 };
}

function drawOnLineLabel(
  ctx: CanvasRenderingContext2D,
  pts: Point[],
  text: string,
  color: string,
  fontSize: number,
  offset: number,
  halo: string,
  haloWidth: number,
  fontFamily: string,
  bold: boolean,
  italic: boolean,
): void {
  const { p, angle } = pathMidpoint(pts);
  let deg = (angle * 180) / Math.PI;
  if (deg > 90 || deg < -90) deg += 180;
  const rad = (deg * Math.PI) / 180;
  const ax = p.x + Math.sin(rad) * offset;
  const ay = p.y - Math.cos(rad) * offset;
  ctx.save();
  ctx.translate(ax, ay);
  ctx.rotate(rad);
  drawHaloText(ctx, text, 0, 0, fontSize, color, halo, haloWidth, fontFamily, bold, italic);
  ctx.restore();
}

function drawClosedShapeWithHatch(
  ctx: CanvasRenderingContext2D,
  m: Markup,
  path: Path2D,
  fillRule: CanvasFillRule,
  bb: BBox,
  stroke: string,
  noLine: boolean,
  sw: number,
  dash: number[],
  fill: string | null,
  opacity: number,
  fillOp: number,
  hatchColor: string | undefined,
): void {
  if (fill) {
    ctx.save();
    ctx.globalAlpha = fillOp;
    ctx.fillStyle = fill;
    ctx.fill(path, fillRule);
    ctx.restore();
  }
  if (m.hatch) {
    const hc = hatchColor ?? m.color;
    if (m.hatch.solid) {
      ctx.save();
      ctx.globalAlpha = fillOp;
      ctx.fillStyle = hc;
      ctx.fill(path, fillRule);
      ctx.restore();
    } else {
      const hp = cachedHatchPath(m, bb);
      if (hp) {
        ctx.save();
        ctx.clip(path, fillRule);
        ctx.globalAlpha = fillOp;
        ctx.strokeStyle = hc;
        ctx.lineWidth = m.hatch.lineWidth ?? 0.5;
        ctx.lineCap = "round";
        ctx.setLineDash([]);
        ctx.stroke(hp);
        ctx.restore();
      }
    }
  }
  if (!noLine) {
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = sw;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.setLineDash(dash);
    ctx.stroke(path);
    ctx.restore();
  }
}

/**
 * Paint `markups` onto `canvas` covering the page CSS box `box` at zoom `scale`
 * and display ratio `dpr`. When `spatialIndex` is provided, queries only the
 * visible slice in O(k) instead of scanning all markups on the page.
 */
export function drawMarkupsCanvas(
  canvas: HTMLCanvasElement,
  markups: Markup[],
  renderCtx: MarkupRenderCtx,
  box: { x: number; y: number; w: number; h: number },
  scale: number,
  dpr: number,
  spatialIndex?: MarkupSpatialIndex | null,
): void {
  const devW = Math.max(1, Math.round(box.w * dpr));
  const devH = Math.max(1, Math.round(box.h * dpr));
  if (canvas.width !== devW || canvas.height !== devH) {
    canvas.width = devW;
    canvas.height = devH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, devW, devH);
  if (markups.length === 0) return;

  const k = scale * dpr;
  // Visible rect in PDF points (padded slightly for strokes/labels)
  const vis: BBox = {
    minX: box.x / scale - 32,
    minY: box.y / scale - 32,
    maxX: (box.x + box.w) / scale + 32,
    maxY: (box.y + box.h) / scale + 32,
  };
  const visibleMarkups = spatialIndex ? spatialIndex.queryRect(vis) : markups;
  if (visibleMarkups.length === 0) return;

  ctx.save();
  ctx.setTransform(k, 0, 0, k, -Math.round(box.x * dpr), -Math.round(box.y * dpr));

  const dark = !!renderCtx.prefs.workspaceDarkMode;
  const darkBg = dark ? normalizeDarkBg(renderCtx.prefs.workspaceDarkBg) : "#ffffff";
  const dcStroke = (col: string) => (dark ? adaptColorForDarkWorkspace(col, darkBg, "stroke") : col);
  const dcFill = (col: string) => (dark ? adaptColorForDarkWorkspace(col, darkBg, "fill") : col);
  const halo = dark ? darkBg : "#ffffff";
  const disableLw = !!renderCtx.prefs.disableLineWeights;

  for (let i = 0; i < visibleMarkups.length; i++) {
    const m = visibleMarkups[i];
    if (!m.points.length) continue;
    if (!spatialIndex && !bboxesOverlap(cachedRenderBBox(m), vis)) continue;

    ctx.save();
    if (m.rotation) {
      const rc = rotationCenter(m);
      ctx.translate(rc.x, rc.y);
      ctx.rotate((m.rotation * Math.PI) / 180);
      ctx.translate(-rc.x, -rc.y);
    }

    const lockMul = m.locked ? 0.75 : 1;
    const stroke = dcStroke(m.color);
    const noLine = !(m.lineWidth > 0);
    const sw = disableLw ? Math.max(0.05, 1 / scale) : Math.max(0.05, m.lineWidth);
    const dash = parseDash(dashArray(m.lineStyle, sw, m.type !== "highlighter"));
    const fill = m.fillColor ? dcFill(m.fillColor) : null;
    const endingFill = m.endingFill ? dcFill(m.endingFill) : undefined;
    const hatchColor = m.hatch ? dcStroke(m.hatch.color || m.color) : undefined;
    const opacity = lockMul * m.opacity;
    const fillOp = lockMul * fillAlpha(m);
    const bb = pointsBBox(m.points);
    const c = centroid(m.points);
    const label = renderCtx.showMeasurements ? measurementLabel(m, renderCtx.calibrations, renderCtx.prefs) : "";
    const labelFs = measurementLabelFontSize(m);
    const labelHaloW = measurementLabelHalo(labelFs);
    const labelFont = cssFontFamily(m.fontFamily);
    const labelBold = !!m.bold;
    const labelItalic = !!m.italic;

    const drawLabel = () => {
      if (!label) return;
      ctx.save();
      ctx.globalAlpha = lockMul;
      const lx = m.labelPos ? m.labelPos.x : c.x;
      const ly = m.labelPos ? m.labelPos.y : bb.minY - 4;
      drawHaloText(ctx, label, lx, ly, labelFs, stroke, halo, labelHaloW, labelFont, labelBold, labelItalic);
      ctx.restore();
    };

    const drawSegLabels = () => {
      if (!m.showSegments || !renderCtx.showMeasurements) return;
      ctx.save();
      ctx.globalAlpha = lockMul;
      const fs = Math.max(3, labelFs * 0.82);
      for (const seg of segmentReadouts(m, renderCtx.calibrations, renderCtx.prefs)) {
        drawHaloText(ctx, seg.text, seg.mid.x, seg.mid.y - 3, fs, stroke, halo, Math.min(2.5, labelHaloW), labelFont, labelBold, labelItalic);
      }
      ctx.restore();
    };

    switch (m.type) {
      case "pen":
      case "highlighter": {
        if (!noLine) {
          const p2d = cachedShapePath(m, () => new Path2D(inkPath(m.points)));
          if (p2d) {
            ctx.globalAlpha = opacity;
            ctx.strokeStyle = stroke;
            ctx.lineWidth = sw;
            ctx.lineJoin = "round";
            ctx.lineCap = m.type === "highlighter" ? "butt" : "round";
            ctx.setLineDash(dash);
            ctx.stroke(p2d);
          }
        }
        drawLabel();
        break;
      }
      case "line": {
        if (m.points.length >= 2 && !noLine) {
          ctx.globalAlpha = opacity;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = sw;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.setLineDash(dash);
          ctx.beginPath();
          ctx.moveTo(m.points[0].x, m.points[0].y);
          for (let j = 1; j < m.points.length; j++) ctx.lineTo(m.points[j].x, m.points[j].y);
          ctx.stroke();
          const ends = lineEndings(m);
          drawEnding(ctx, m.points[0], m.points[1], stroke, 4 + sw * 2.5, ends.start, sw, lockMul, endingFill);
          drawEnding(ctx, m.points[m.points.length - 1], m.points[m.points.length - 2], stroke, 4 + sw * 2.5, ends.end, sw, lockMul, endingFill);
        }
        break;
      }
      case "polyline":
      case "measure-length":
      case "measure-polylength":
      case "leader": {
        if (m.points.length >= 2 && !noLine) {
          const hasCurves = m.curves && Object.keys(m.curves).length > 0;
          ctx.globalAlpha = opacity;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = sw;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.setLineDash(dash);
          if (hasCurves) {
            const p2d = cachedShapePath(m, () => new Path2D(curvedPathD(m.points, m.curves, false)));
            if (p2d) ctx.stroke(p2d);
          } else {
            ctx.beginPath();
            ctx.moveTo(m.points[0].x, m.points[0].y);
            for (let j = 1; j < m.points.length; j++) ctx.lineTo(m.points[j].x, m.points[j].y);
            ctx.stroke();
          }
          const resolved = lineEndings(m);
          const ends = {
            start: resolved.start,
            end: m.type === "leader" && m.lineEnd == null && !m.arrowEnd ? "arrow" : resolved.end,
          };
          drawEnding(ctx, m.points[0], m.curves?.["0"] ?? m.points[1], stroke, 4 + sw * 2.5, ends.start, sw, lockMul, endingFill);
          drawEnding(
            ctx,
            m.points[m.points.length - 1],
            m.curves?.[String(m.points.length - 2)] ?? m.points[m.points.length - 2],
            stroke,
            4 + sw * 2.5,
            ends.end,
            sw,
            lockMul,
            endingFill,
          );
        }
        if ((m.type === "measure-length" || m.type === "measure-polylength") && label && !m.labelPos) {
          ctx.globalAlpha = lockMul;
          drawOnLineLabel(ctx, m.points, label, stroke, labelFs, Math.max(4, labelFs * 0.45 + sw), halo, labelHaloW, labelFont, labelBold, labelItalic);
        } else {
          drawLabel();
        }
        drawSegLabels();
        break;
      }
      case "dimension": {
        if (m.points.length < 2) break;
        const [a, b] = m.points;
        const resolved = lineEndings(m);
        const ends = {
          start: m.lineStart == null && !m.arrowStart ? "arrow" : resolved.start,
          end: m.lineEnd == null && !m.arrowEnd ? "arrow" : resolved.end,
        };
        let da = a;
        let db = b;
        let extA: [Point, Point] | null = null;
        let extB: [Point, Point] | null = null;
        if (m.points.length >= 3) {
          const offPt = m.points[2];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy);
          if (len > 0.5) {
            const nx = -dy / len;
            const ny = dx / len;
            const dist = (offPt.x - a.x) * nx + (offPt.y - a.y) * ny;
            if (Math.abs(dist) > 2) {
              const sign = dist >= 0 ? 1 : -1;
              const gap = 3 * sign;
              const over = 5 * sign;
              da = { x: a.x + nx * dist, y: a.y + ny * dist };
              db = { x: b.x + nx * dist, y: b.y + ny * dist };
              extA = [
                { x: a.x + nx * gap, y: a.y + ny * gap },
                { x: da.x + nx * over, y: da.y + ny * over },
              ];
              extB = [
                { x: b.x + nx * gap, y: b.y + ny * gap },
                { x: db.x + nx * over, y: db.y + ny * over },
              ];
            }
          }
        }
        if (!noLine) {
          if (extA) {
            ctx.save();
            ctx.globalAlpha = opacity * 0.85;
            ctx.strokeStyle = stroke;
            ctx.lineWidth = Math.max(0.1, sw * 0.7);
            ctx.beginPath();
            ctx.moveTo(extA[0].x, extA[0].y);
            ctx.lineTo(extA[1].x, extA[1].y);
            ctx.stroke();
            ctx.restore();
          }
          if (extB) {
            ctx.save();
            ctx.globalAlpha = opacity * 0.85;
            ctx.strokeStyle = stroke;
            ctx.lineWidth = Math.max(0.1, sw * 0.7);
            ctx.beginPath();
            ctx.moveTo(extB[0].x, extB[0].y);
            ctx.lineTo(extB[1].x, extB[1].y);
            ctx.stroke();
            ctx.restore();
          }
          ctx.globalAlpha = opacity;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = sw;
          ctx.lineCap = "round";
          ctx.setLineDash(dash);
          ctx.beginPath();
          ctx.moveTo(da.x, da.y);
          ctx.lineTo(db.x, db.y);
          ctx.stroke();
          drawEnding(ctx, da, db, stroke, 4 + sw * 2.5, ends.start, sw, lockMul, endingFill);
          drawEnding(ctx, db, da, stroke, 4 + sw * 2.5, ends.end, sw, lockMul, endingFill);
        }
        if (label && !m.labelPos) {
          ctx.globalAlpha = lockMul;
          drawOnLineLabel(ctx, [da, db], label, stroke, labelFs, Math.max(4, labelFs * 0.45 + sw), halo, labelHaloW, labelFont, labelBold, labelItalic);
        } else {
          drawLabel();
        }
        break;
      }
      case "polygon":
      case "measure-area":
      case "measure-perimeter":
      case "measure-volume":
      case "dynamic-fill": {
        const hasComplex = (m.curves && Object.keys(m.curves).length > 0) || (m.cutouts && m.cutouts.length > 0);
        const path = cachedShapePath(m, () =>
          hasComplex
            ? new Path2D(curvedPathD(m.points, m.curves, true, m.cutouts))
            : (() => {
                const p = new Path2D();
                p.moveTo(m.points[0].x, m.points[0].y);
                for (let j = 1; j < m.points.length; j++) p.lineTo(m.points[j].x, m.points[j].y);
                p.closePath();
                return p;
              })(),
        );
        if (path) {
          drawClosedShapeWithHatch(
            ctx,
            m,
            path,
            hasComplex ? "evenodd" : "nonzero",
            bb,
            stroke,
            noLine,
            sw,
            dash,
            fill,
            opacity,
            fillOp,
            hatchColor,
          );
        }
        drawLabel();
        drawSegLabels();
        break;
      }
      case "cloud": {
        const path = cachedShapePath(m, () => {
          const d = cloudPath(m.points, true);
          return d ? new Path2D(d) : null;
        });
        if (path) {
          drawClosedShapeWithHatch(ctx, m, path, "nonzero", bb, stroke, noLine, sw, dash, fill, opacity, fillOp, hatchColor);
        }
        break;
      }
      case "rectangle": {
        if (m.points.length < 2) break;
        const x = Math.min(m.points[0].x, m.points[1].x);
        const y = Math.min(m.points[0].y, m.points[1].y);
        const w = Math.abs(m.points[1].x - m.points[0].x);
        const h = Math.abs(m.points[1].y - m.points[0].y);
        const path = new Path2D();
        path.rect(x, y, w, h);
        drawClosedShapeWithHatch(ctx, m, path, "nonzero", bb, stroke, noLine, sw, dash, fill, opacity, fillOp, hatchColor);
        break;
      }
      case "ellipse":
      case "measure-radius": {
        if (m.points.length < 2) break;
        const cx = (m.points[0].x + m.points[1].x) / 2;
        const cy = (m.points[0].y + m.points[1].y) / 2;
        const rx = Math.abs(m.points[1].x - m.points[0].x) / 2;
        const ry = Math.abs(m.points[1].y - m.points[0].y) / 2;
        if (rx > 0 && ry > 0) {
          const path = new Path2D();
          path.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
          drawClosedShapeWithHatch(ctx, m, path, "nonzero", bb, stroke, noLine, sw, dash, fill, opacity, fillOp, hatchColor);
        }
        if (m.type === "measure-radius") drawLabel();
        break;
      }
      case "arc": {
        if (noLine) break;
        ctx.globalAlpha = opacity;
        ctx.strokeStyle = stroke;
        ctx.lineWidth = sw;
        ctx.lineCap = "round";
        ctx.setLineDash(dash);
        ctx.beginPath();
        if (m.points.length >= 3) {
          const [p1, p2, p3] = m.points;
          ctx.moveTo(p1.x, p1.y);
          ctx.quadraticCurveTo(p2.x, p2.y, p3.x, p3.y);
        } else if (m.points.length === 2) {
          ctx.moveTo(m.points[0].x, m.points[0].y);
          ctx.lineTo(m.points[1].x, m.points[1].y);
        }
        ctx.stroke();
        break;
      }
      case "underline":
      case "strikeout": {
        if (m.points.length < 2 || noLine) break;
        ctx.globalAlpha = opacity;
        ctx.strokeStyle = stroke;
        ctx.lineWidth = sw;
        ctx.lineCap = "round";
        ctx.setLineDash(dash);
        ctx.beginPath();
        ctx.moveTo(m.points[0].x, m.points[0].y);
        ctx.lineTo(m.points[1].x, m.points[1].y);
        ctx.stroke();
        break;
      }
      case "squiggly": {
        if (m.points.length < 2 || noLine) break;
        const path = cachedShapePath(m, () => {
          const d = squigglyPath(m.points[0], m.points[1]);
          return d ? new Path2D(d) : null;
        });
        if (path) {
          ctx.globalAlpha = opacity;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = sw;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.setLineDash(dash);
          ctx.stroke(path);
        }
        break;
      }
      case "measure-count": {
        const r = Math.max(7, m.fontSize * 0.72);
        const fillC = m.fillColor ? dcFill(m.fillColor) : stroke;
        const fillO = m.fillColor ? fillOp : 0.88 * lockMul;
        const numInk = flagInkColor(fillC);
        const isGrouped = m.points.length > 1;
        const numFs = Math.max(8, m.fontSize * 0.85);
        ctx.save();
        ctx.globalAlpha = opacity;
        for (let idx = 0; idx < m.points.length; idx++) {
          const p = m.points[idx];
          drawCountGlyphCanvas(ctx, p.x, p.y, r, m.countSymbol, stroke, fillC, fillO, sw);
          if (m.countSymbol !== "check" && m.countSymbol !== "cross") {
            ctx.save();
            ctx.globalAlpha = opacity;
            ctx.font = `bold ${numFs}px Helvetica, sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "alphabetic";
            ctx.fillStyle = numInk;
            ctx.fillText(String(isGrouped ? idx + 1 : m.countIndex ?? m.text ?? 1), p.x, p.y + m.fontSize * 0.34);
            ctx.restore();
          }
        }
        if (isGrouped && label) {
          ctx.save();
          ctx.globalAlpha = opacity;
          ctx.font = `bold ${labelFs}px Helvetica, sans-serif`;
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";
          ctx.lineJoin = "round";
          ctx.lineWidth = 3;
          ctx.strokeStyle = halo;
          const lx = m.labelPos ? m.labelPos.x : bb.maxX + 6;
          const ly = m.labelPos ? m.labelPos.y : bb.minY + 4;
          const txt = `${m.subject || "Count"}: ${m.points.length}`;
          ctx.strokeText(txt, lx, ly);
          ctx.fillStyle = stroke;
          ctx.fillText(txt, lx, ly);
          ctx.restore();
        }
        ctx.restore();
        break;
      }
      case "space": {
        if (m.points.length < 3) break;
        const path = cachedShapePath(m, () => {
          const p = new Path2D();
          p.moveTo(m.points[0].x, m.points[0].y);
          for (let j = 1; j < m.points.length; j++) p.lineTo(m.points[j].x, m.points[j].y);
          p.closePath();
          return p;
        });
        if (path) {
          ctx.save();
          ctx.globalAlpha = Math.min(0.28, fillOp);
          ctx.fillStyle = m.fillColor ? dcFill(m.fillColor) : "#38bdf8";
          ctx.fill(path);
          ctx.restore();
          if (!noLine) {
            ctx.save();
            ctx.globalAlpha = opacity;
            ctx.strokeStyle = stroke;
            ctx.lineWidth = sw;
            ctx.setLineDash(dash.length ? dash : [6, 3]);
            ctx.stroke(path);
            ctx.restore();
          }
        }
        const name = m.text?.trim() || m.subject || "Space";
        ctx.save();
        ctx.globalAlpha = lockMul;
        drawHaloText(ctx, name, c.x, c.y + m.fontSize * 0.35, Math.max(10, m.fontSize), stroke, halo, 3.5);
        ctx.restore();
        break;
      }
      case "measure-angle": {
        if (m.points.length < 3) break;
        const [a, v, bpt] = m.points;
        const r = 20;
        const a1 = Math.atan2(a.y - v.y, a.x - v.x);
        const a2 = Math.atan2(bpt.y - v.y, bpt.x - v.x);
        let diff = a2 - a1;
        while (diff < 0) diff += Math.PI * 2;
        while (diff > Math.PI * 2) diff -= Math.PI * 2;
        const anticlockwise = diff > Math.PI;
        if (!noLine) {
          ctx.globalAlpha = opacity;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = sw;
          ctx.lineCap = "round";
          ctx.setLineDash(dash);
          ctx.beginPath();
          ctx.moveTo(v.x, v.y);
          ctx.lineTo(a.x, a.y);
          ctx.moveTo(v.x, v.y);
          ctx.lineTo(bpt.x, bpt.y);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.arc(v.x, v.y, r, a1, a2, anticlockwise);
          ctx.stroke();
        }
        drawLabel();
        break;
      }
    }

    ctx.restore();
  }

  ctx.restore();
}
