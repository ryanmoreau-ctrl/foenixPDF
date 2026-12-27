import React, { useMemo } from "react";
import type { Calibration, LineEnding, Markup, Point, Preferences } from "../types";
import { fillAlpha, lineEndings } from "../types";
import { centroid, markupBBox, pointsBBox, rotationCenter } from "../core/geometry";
import { measurementLabel, measurementLabelFontSize, measurementLabelHalo, segmentReadouts } from "../core/measure";
import { computeLegendRows } from "../core/legend";
import { hatchSegments, type Bounds } from "../core/hatch";
import { snapshotPreview } from "../core/snapshotPreview";
import { boxFirstBaselineOffset, boxLines, boxMinHeight, boxParagraphs, calloutBox, calloutLeaderEnds, cssFontFamily, decorationRules, lineColumns, lineMarkers, paragraphIndents, placeLines, segMeasure, shapeFrame, shapePolygon, shapeTextDy, textAlignOf, textColorOf, textColumn, textWidth } from "../core/textLayout";
import { inkPath } from "../core/ink";
import { dashArray } from "../core/lineStyles";
import { DEFAULT_FLAG_COLOR, flagBoxSize, flagInkColor } from "../core/flags";
import { adaptColorForDarkWorkspace, normalizeDarkBg } from "../core/workspaceDark";

/**
 * Markup lettering, set the way the engine sets it: no kerning, no ligatures.
 * Each line goes into the PDF as one plain `Tj` of the glyphs' own advances, and
 * `textWidth` measures it that way; drawn kerned here, the screen was narrower
 * than the file, so text that fitted its box on screen ran through the border in
 * the PDF, and centred lettering — a stamp's, a label's — sat off centre there.
 * It has to be the CSS property — WebKitGTK ignores the SVG `kerning` /
 * `font-kerning` attributes.
 */
const UNKERNED: React.CSSProperties = { fontKerning: "none", fontVariantLigatures: "none" };

/**
 * A text box's or callout's lettering: its lines set across the column by the
 * markup's alignment, with underline and strikethrough drawn as rules in the
 * text colour (not CSS `text-decoration`, whose position is the browser's own
 * and would not match the file). `placeLines` is the layout; annotate.rs
 * `place_lines` draws the same thing into the PDF.
 */
/**
 * A list's markers, each just left of where its paragraph's first line starts:
 * a dot for a bullet (drawn, not a glyph, so every font has one), the number
 * right-set against the text. Drawn apart from `BoxText` because the in-place
 * editor hides the lettering and shows its own, and has no markers of its own
 * to show. annotate.rs paints the same thing (`list_markers`).
 */
function ListMarkers({ m, boxX, boxW, firstBaseline, color }: { m: Markup; boxX: number; boxW: number; firstBaseline: number; color: string }) {
  if (!m.paraLists && !m.listStyle) return null;
  const { segs, paraEnds, para } = boxParagraphs(m);
  const markers = lineMarkers(m, para);
  if (!markers.some(Boolean)) return null;
  const placed = placeLines(segs, paraEnds, textAlignOf(m), lineColumns(m, boxX, boxW, para), segMeasure(m));
  const fs = m.fontSize;
  const indents = paragraphIndents(m);
  return (
    <>
      {markers.map((mk, i) => {
        if (!mk) return null;
        const y = firstBaseline + i * fs * 1.25;
        const x = placed[i].x0;
        return mk === "•" ? (
          <circle key={i} cx={x - indents[para[i]] * 0.55} cy={y - fs * 0.32} r={fs * 0.15} fill={color} />
        ) : (
          <text
            key={i}
            x={x - fs * 0.3}
            y={y}
            textAnchor="end"
            fontSize={fs}
            fontFamily={cssFontFamily(m.fontFamily)}
            fontWeight={m.bold ? "bold" : "normal"}
            fontStyle={m.italic ? "italic" : "normal"}
            fill={color}
            style={UNKERNED}
          >
            {mk}
          </text>
        );
      })}
    </>
  );
}

function BoxText({ m, boxX, boxW, firstBaseline, color }: { m: Markup; boxX: number; boxW: number; firstBaseline: number; color: string }) {
  const { segs, paraEnds, para } = boxParagraphs(m);
  const placed = placeLines(segs, paraEnds, textAlignOf(m), lineColumns(m, boxX, boxW, para), segMeasure(m));
  const leading = m.fontSize * 1.25;
  return (
    <>
      {placed.map((ln, i) => {
        const y = firstBaseline + i * leading;
        return (
          <g key={i}>
            <text
              y={y}
              fontSize={m.fontSize}
              fontFamily={cssFontFamily(m.fontFamily)}
              fontWeight={m.bold ? "bold" : "normal"}
              fontStyle={m.italic ? "italic" : "normal"}
              fill={color}
              style={UNKERNED}
              xmlSpace="preserve"
            >
              {/* each piece at its own place and in its own style */}
              {ln.pieces.map((w, j) => (
                <tspan key={j} x={w.x} fontWeight={w.bold ? "bold" : "normal"} fontStyle={w.italic ? "italic" : "normal"}>
                  {w.text}
                </tspan>
              ))}
            </text>
            {decorationRules(m.fontSize, ln).map((r, k) => (
              <line key={k} x1={r.x0} x2={r.x1} y1={y + r.dy} y2={y + r.dy} stroke={color} strokeWidth={r.weight} />
            ))}
          </g>
        );
      })}
    </>
  );
}

/**
 * Hatch fill for a closed shape. The pattern lines are generated across the
 * shape's bounding box and clipped to the shape itself, which keeps arbitrary
 * PAT geometry exact (an SVG <pattern> tile can't represent line families whose
 * spacings don't share a common period).
 */
function Hatch({
  m,
  shape,
  bounds,
  fillOpacity,
  colorOverride,
}: {
  m: Markup;
  shape: React.ReactElement;
  bounds: Bounds;
  /**
   * The fill's alpha — what the whole pattern is painted at, lines and solid
   * alike. A hatch is how an area is *filled*, so "Fill opacity" is the slider
   * that washes it back; its lines used to take the outline's alpha, so fading
   * the border faded the hatch and fading the fill did nothing to it.
   * `annotate.rs` (`mark_alphas`) paints it at the same alpha.
   */
  fillOpacity: number;
  colorOverride?: string;
}) {
  const h = m.hatch;
  // pad so lines reach the edges of shapes that bulge past their point bbox (clouds)
  const b: Bounds = { minX: bounds.minX - 4, minY: bounds.minY - 4, maxX: bounds.maxX + 4, maxY: bounds.maxY + 4 };
  const segs = useMemo(
    () => (h && !h.solid ? hatchSegments(h, b, { x: b.minX, y: b.minY }) : []),
    [h, b.minX, b.minY, b.maxX, b.maxY],
  );
  const pathD = useMemo(() => {
    if (segs.length === 0) return "";
    const parts: string[] = new Array(segs.length);
    for (let i = 0; i < segs.length; i++) {
      const [p, q] = segs[i];
      parts[i] = `M${p.x.toFixed(2)} ${p.y.toFixed(2)}L${q.x.toFixed(2)} ${q.y.toFixed(2)}`;
    }
    return parts.join("");
  }, [segs]);
  if (!h) return null;
  const color = colorOverride ?? (h.color || m.color);
  const clipId = `hatchclip-${m.id}`;
  if (h.solid) {
    return React.cloneElement(shape, { fill: color, fillOpacity, stroke: "none", key: "solid" });
  }
  if (!pathD) return null;
  return (
    <>
      <clipPath id={clipId}>{React.cloneElement(shape, { stroke: "none", fill: "#000", key: "clip" })}</clipPath>
      <g clipPath={`url(#${clipId})`} pointerEvents="none">
        <path
          d={pathD}
          fill="none"
          stroke={color}
          strokeWidth={h.lineWidth ?? 0.5}
          strokeOpacity={fillOpacity}
          strokeLinecap="round"
        />
      </g>
    </>
  );
}

/**
 * The point half-way *along* a polyline (not the centroid), plus the direction
 * of the segment it lands on. Used to sit a dimension label on its own line.
 */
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

/**
 * A measurement label sitting centred on its own line and just clear of it,
 * rotated to follow the line and flipped so it never reads upside-down.
 */
function OnLineLabel({
  pts,
  text,
  color,
  fontSize,
  fontFamily,
  bold,
  italic,
  offset,
  halo = "#ffffff",
  haloWidth = 3,
}: {
  pts: Point[];
  text: string;
  color: string;
  fontSize: number;
  fontFamily: string;
  bold?: boolean;
  italic?: boolean;
  offset: number;
  halo?: string;
  haloWidth?: number;
}) {
  const { p, angle } = pathMidpoint(pts);
  let deg = (angle * 180) / Math.PI;
  if (deg > 90 || deg < -90) deg += 180; // keep it right-way-up
  const rad = (deg * Math.PI) / 180;
  // the text's own "up" once rotated, so the gap is measured off the line
  const ax = p.x + Math.sin(rad) * offset;
  const ay = p.y - Math.cos(rad) * offset;
  return (
    <text
      x={ax}
      y={ay}
      transform={`rotate(${deg.toFixed(2)} ${ax} ${ay})`}
      textAnchor="middle"
      fontSize={fontSize}
      fontFamily={fontFamily}
      fontWeight={bold ? "bold" : undefined}
      fontStyle={italic ? "italic" : undefined}
      fill={color}
      stroke={halo}
      strokeWidth={haloWidth}
      paintOrder="stroke"
      style={{ ...UNKERNED, userSelect: "none" }}
    >
      {text}
    </text>
  );
}

/** Generate SVG path data for a revision cloud through the given vertices. */
export function cloudPath(pts: Point[], closed = true): string {
  if (pts.length < 2) return "";
  const all = closed ? [...pts, pts[0]] : pts;
  let d = `M ${all[0].x} ${all[0].y}`;
  for (let i = 1; i < all.length; i++) {
    const a = all[i - 1];
    const b = all[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.01) continue;
    const r = Math.max(3, Math.min(14, len / 3));
    const arcs = Math.max(1, Math.round(len / (r * 1.6)));
    for (let k = 0; k < arcs; k++) {
      const t0 = k / arcs;
      const t1 = (k + 1) / arcs;
      const mx = a.x + (b.x - a.x) * ((t0 + t1) / 2);
      const my = a.y + (b.y - a.y) * ((t0 + t1) / 2);
      const ex = a.x + (b.x - a.x) * t1;
      const ey = a.y + (b.y - a.y) * t1;
      const rr = (len / arcs) / 1.6;
      d += ` A ${rr} ${rr} 0 0 1 ${ex} ${ey}`;
      void mx;
      void my;
    }
  }
  if (closed) d += " Z";
  return d;
}

export function squigglyPath(a: Point, b: Point, amp = 2.2, wave = 5): string {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 0.01) return "";
  const ux = (b.x - a.x) / len;
  const uy = (b.y - a.y) / len;
  const nx = -uy;
  const ny = ux;
  const steps = Math.max(2, Math.round(len / wave));
  let d = `M ${a.x} ${a.y}`;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const off = (i % 2 === 0 ? 1 : -1) * amp;
    d += ` L ${a.x + ux * len * t + nx * off} ${a.y + uy * len * t + ny * off}`;
  }
  return d;
}

function Arrow({ tip, from, color, size, fillColor }: { tip: Point; from: Point; color: string; size: number; fillColor?: string }) {
  return <Ending tip={tip} from={from} color={color} size={size} style="arrow" fillColor={fillColor} />;
}

/**
 * Line ending adornment drawn at `tip`, pointing away from `from`. Filled
 * variants paint with `fillColor` (the markup's endingFill) when given, so an
 * open outline and a coloured solid can share the same stroke colour.
 */
function Ending({
  tip,
  from,
  color,
  size,
  style,
  strokeW = 1,
  fillColor,
}: {
  tip: Point;
  from: Point;
  color: string;
  size: number;
  style: LineEnding;
  strokeW?: number;
  fillColor?: string;
}) {
  const ang = Math.atan2(tip.y - from.y, tip.x - from.x);
  const cos = Math.cos(ang);
  const sin = Math.sin(ang);
  const solid = fillColor || color;
  switch (style) {
    case "arrow": {
      const a1 = ang + Math.PI * 0.82;
      const a2 = ang - Math.PI * 0.82;
      const p1 = { x: tip.x + size * Math.cos(a1), y: tip.y + size * Math.sin(a1) };
      const p2 = { x: tip.x + size * Math.cos(a2), y: tip.y + size * Math.sin(a2) };
      return <polygon points={`${tip.x},${tip.y} ${p1.x},${p1.y} ${p2.x},${p2.y}`} fill={solid} stroke={color} strokeWidth={strokeW * 0.5} />;
    }
    case "openArrow": {
      const a1 = ang + Math.PI * 0.82;
      const a2 = ang - Math.PI * 0.82;
      const p1 = { x: tip.x + size * Math.cos(a1), y: tip.y + size * Math.sin(a1) };
      const p2 = { x: tip.x + size * Math.cos(a2), y: tip.y + size * Math.sin(a2) };
      return <polyline points={`${p1.x},${p1.y} ${tip.x},${tip.y} ${p2.x},${p2.y}`} fill="none" stroke={color} strokeWidth={strokeW} strokeLinecap="round" />;
    }
    case "slash": {
      // diagonal tick through the tip
      const a = ang + Math.PI / 4;
      const d = size * 0.75;
      return (
        <line
          x1={tip.x - d * Math.cos(a)}
          y1={tip.y - d * Math.sin(a)}
          x2={tip.x + d * Math.cos(a)}
          y2={tip.y + d * Math.sin(a)}
          stroke={color}
          strokeWidth={strokeW}
          strokeLinecap="round"
        />
      );
    }
    case "butt": {
      // perpendicular tick through the tip
      const a = ang + Math.PI / 2;
      const d = size * 0.75;
      return (
        <line
          x1={tip.x - d * Math.cos(a)}
          y1={tip.y - d * Math.sin(a)}
          x2={tip.x + d * Math.cos(a)}
          y2={tip.y + d * Math.sin(a)}
          stroke={color}
          strokeWidth={strokeW}
          strokeLinecap="round"
        />
      );
    }
    case "circle":
    case "circleFilled": {
      const r = size * 0.45;
      const filled = style === "circleFilled";
      return (
        <circle
          cx={tip.x - r * cos}
          cy={tip.y - r * sin}
          r={r}
          fill={filled ? solid : "none"}
          stroke={color}
          strokeWidth={strokeW}
        />
      );
    }
    case "square":
    case "squareFilled": {
      const s = size * 0.85;
      const cx = tip.x - (s / 2) * cos;
      const cy = tip.y - (s / 2) * sin;
      const deg = (ang * 180) / Math.PI;
      return (
        <rect
          x={cx - s / 2}
          y={cy - s / 2}
          width={s}
          height={s}
          transform={`rotate(${deg} ${cx} ${cy})`}
          fill={style === "squareFilled" ? solid : "none"}
          stroke={color}
          strokeWidth={strokeW}
        />
      );
    }
    case "diamond":
    case "diamondOpen": {
      const r = size * 0.55;
      const cx = tip.x - r * cos;
      const cy = tip.y - r * sin;
      const pts = [0, 1, 2, 3].map((k) => {
        const a = ang + (k * Math.PI) / 2;
        return `${cx + r * Math.cos(a)},${cy + r * Math.sin(a)}`;
      });
      return <polygon points={pts.join(" ")} fill={style === "diamond" ? solid : "none"} stroke={color} strokeWidth={strokeW} />;
    }
    default:
      return null;
  }
}

export interface MarkupRenderCtx {
  /** Called when an async preview (e.g. a snapshot raster) becomes available. */
  onAsyncReady?: () => void;
  /**
   * Device px per point that rasterised previews should be drawn at, from
   * `previewScaleFor(scale)`. Quantised by that helper — this value is part of
   * the context identity, so anything that moved with the zoom would re-render
   * every markup on the page.
   */
  previewScale?: number;
  /** Current viewport scale (used only for 1px hairline mode when Disable Line Weights is active). */
  scale?: number;
  calibrations: Calibration[];
  prefs: Preferences;
  showMeasurements: boolean;
  pageLabels: string[];
  /** All markups in the active document (used by live Dynamic Legend tables). */
  allMarkups?: Markup[];
}

/** Build an SVG path string for a polyline/polygon that may have quadratic Bezier curved edges and/or cutout holes. */
export function curvedPathD(pts: Point[], curves: Record<string, Point> | undefined, closed: boolean, cutouts?: Point[][]): string {
  if (pts.length === 0) return "";
  let d = `M ${pts[0].x} ${pts[0].y}`;
  const edgeCount = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < edgeCount; i++) {
    const b = pts[(i + 1) % pts.length];
    const ctrl = curves?.[String(i)];
    if (ctrl) d += ` Q ${ctrl.x} ${ctrl.y} ${b.x} ${b.y}`;
    else d += ` L ${b.x} ${b.y}`;
  }
  if (closed) d += " Z";
  if (closed && cutouts?.length) {
    for (const hole of cutouts) {
      if (hole.length < 3) continue;
      d += ` M ${hole[0].x} ${hole[0].y}`;
      for (let i = 1; i < hole.length; i++) d += ` L ${hole[i].x} ${hole[i].y}`;
      d += " Z";
    }
  }
  return d;
}

/** Draw one Count symbol marker at `(x, y)` in the chosen AEC-style Count symbol shape. */
function CountGlyph({
  x,
  y,
  r,
  symbol,
  stroke,
  fill,
  fillOpacity,
  sw,
}: {
  x: number;
  y: number;
  r: number;
  symbol: Markup["countSymbol"];
  stroke: string;
  fill: string;
  fillOpacity: number;
  sw: number;
}) {
  switch (symbol) {
    case "square":
      return <rect x={x - r} y={y - r} width={r * 2} height={r * 2} fill={fill} fillOpacity={fillOpacity} stroke={stroke} strokeWidth={sw} />;
    case "triangle":
      return (
        <polygon
          points={`${x},${y - r * 1.15} ${x + r * 1.05},${y + r * 0.9} ${x - r * 1.05},${y + r * 0.9}`}
          fill={fill}
          fillOpacity={fillOpacity}
          stroke={stroke}
          strokeWidth={sw}
        />
      );
    case "diamond":
      return (
        <polygon
          points={`${x},${y - r * 1.15} ${x + r * 1.15},${y} ${x},${y + r * 1.15} ${x - r * 1.15},${y}`}
          fill={fill}
          fillOpacity={fillOpacity}
          stroke={stroke}
          strokeWidth={sw}
        />
      );
    case "check":
      return (
        <g>
          <circle cx={x} cy={y} r={r} fill={fill} fillOpacity={fillOpacity} stroke={stroke} strokeWidth={sw} />
          <polyline
            points={`${x - r * 0.48},${y + r * 0.05} ${x - r * 0.12},${y + r * 0.42} ${x + r * 0.52},${y - r * 0.4}`}
            fill="none"
            stroke="#ffffff"
            strokeWidth={Math.max(1.5, r * 0.22)}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      );
    case "cross":
      return (
        <g>
          <line x1={x - r * 0.85} y1={y - r * 0.85} x2={x + r * 0.85} y2={y + r * 0.85} stroke={stroke} strokeWidth={Math.max(2, sw * 1.4)} strokeLinecap="round" />
          <line x1={x + r * 0.85} y1={y - r * 0.85} x2={x - r * 0.85} y2={y + r * 0.85} stroke={stroke} strokeWidth={Math.max(2, sw * 1.4)} strokeLinecap="round" />
        </g>
      );
    case "star": {
      const pts: string[] = [];
      for (let i = 0; i < 10; i++) {
        const rad = i % 2 === 0 ? r * 1.15 : r * 0.5;
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        pts.push(`${x + Math.cos(a) * rad},${y + Math.sin(a) * rad}`);
      }
      return <polygon points={pts.join(" ")} fill={fill} fillOpacity={fillOpacity} stroke={stroke} strokeWidth={sw} />;
    }
    default:
      return <circle cx={x} cy={y} r={r} fill={fill} fillOpacity={fillOpacity} stroke={stroke} strokeWidth={sw} />;
  }
}

/**
 * One callout leader (bent polyline + tip ending), drawn in the callout's own
 * appearance (`color`, `leaderWidth ?? lineWidth`, `lineStyle`, `opacity`,
 * `lineStart ?? "arrow"`, `endingFill`). Shared by `MarkupSvg`'s callout arm
 * and `PageView`'s live "Add leader…" preview so the preview is identical to
 * the leader that lands on click.
 */
export function CalloutLeader({
  m,
  leader,
  opacity = m.opacity,
  colorOverride,
  endingFillOverride,
}: {
  m: Markup;
  leader: Point[];
  opacity?: number;
  colorOverride?: string;
  endingFillOverride?: string;
}) {
  if (leader.length === 0 || m.points.length < 2) return null;
  const rawLw = m.leaderWidth ?? m.lineWidth; // leader weight is its own
  if (!(rawLw > 0)) return null;
  const lw = Math.max(0.05, rawLw);
  const tip = leader[0];
  const knees = leader.slice(1);
  // meet the box on whichever side the tip is on
  const { anchor, knee } = calloutLeaderEnds(m, tip);
  const mid = knees.length ? knees : [knee];
  const path = [tip, ...mid, anchor];
  const tipStyle: LineEnding = m.lineStart ?? "arrow";
  const c = colorOverride ?? m.color;
  const ef = endingFillOverride !== undefined ? endingFillOverride : m.endingFill;
  return (
    <g>
      <polyline
        points={path.map((p) => `${p.x},${p.y}`).join(" ")}
        fill="none"
        stroke={c}
        strokeWidth={lw}
        strokeOpacity={opacity}
        strokeDasharray={dashArray(m.lineStyle, lw, true)}
        strokeLinejoin="round"
      />
      <Ending tip={tip} from={path[1]} color={c} fillColor={ef} size={4 + lw * 2.5} style={tipStyle} strokeW={lw} />
    </g>
  );
}

/**
 * Renders a single markup as SVG element(s).
 *
 * `rotation` is applied here, once, around the whole body — not inside the arms
 * below. It used to be attached to the shared `common` props (turning about the
 * centroid of the points) and separately to the textbox and note groups (turning
 * about their top-left corner), which meant a shape and the handles drawn over
 * it could not agree on where its centre was, and a picture or a stamp did not
 * turn at all. The pivot is `rotationCenter`, which PageView's chrome and the
 * appearance stream both work from.
 */
export const MarkupSvg = React.memo(function MarkupSvg({
  m,
  ctx,
  dimmed,
  hideText,
}: {
  m: Markup;
  ctx: MarkupRenderCtx;
  dimmed?: boolean;
  /** The text is being typed over it in place: draw the box, not the lettering. */
  hideText?: boolean;
}) {
  const body = markupBody(m, ctx, dimmed, hideText);
  if (!body || !m.rotation) return body;
  const c = rotationCenter(m);
  return <g transform={`rotate(${m.rotation} ${c.x} ${c.y})`}>{body}</g>;
});

function markupBody(m: Markup, ctx: MarkupRenderCtx, dimmed?: boolean, hideText?: boolean): React.ReactElement | null {
  const dark = !!ctx.prefs.workspaceDarkMode;
  const darkBg = dark ? normalizeDarkBg(ctx.prefs.workspaceDarkBg) : "#ffffff";
  const invertPhotos = !!ctx.prefs.workspaceDarkInvertPhotos;
  const dcStroke = (col: string) => (dark ? adaptColorForDarkWorkspace(col, darkBg, "stroke") : col);
  const dcFill = (col: string) => (dark ? adaptColorForDarkWorkspace(col, darkBg, "fill") : col);
  const halo = dark ? darkBg : "#ffffff";

  const stroke = dcStroke(m.color);
  // A width of zero is "no line": the outline, and a line's endings, are not
  // drawn at all (annotate.rs's `stroke_on` says the same for the file).
  const noLine = !(m.lineWidth > 0);
  const disableLw = !!ctx.prefs.disableLineWeights;
  const sw = disableLw ? Math.max(0.05, 1 / (ctx.scale ?? 1)) : Math.max(0.05, m.lineWidth);
  // the highlighter's nib is butt-capped, so its dashes need no cap allowance
  const dash = dashArray(m.lineStyle, sw, m.type !== "highlighter");
  const fill = m.fillColor ? dcFill(m.fillColor) : "none";
  const endingFill = m.endingFill ? dcFill(m.endingFill) : undefined;
  const textColor = dcStroke(textColorOf(m));
  const hatchColor = m.hatch ? dcStroke(m.hatch.color || m.color) : undefined;
  const opacity = (dimmed ? 0.25 : 1) * m.opacity;
  // The fill's alpha is its own. It used to be `opacity * 0.55`, so a fill could
  // never be solid however the slider was set, and it changed whenever the
  // outline's did — while the saved PDF painted the same fill at full strength,
  // so the file never looked like the screen.
  const fillOp = (dimmed ? 0.25 : 1) * fillAlpha(m);
  const bb = pointsBBox(m.points);
  const c = centroid(m.points);
  const label = ctx.showMeasurements ? measurementLabel(m, ctx.calibrations, ctx.prefs) : "";
  const labelFs = measurementLabelFontSize(m);
  const labelHaloW = measurementLabelHalo(labelFs);
  const labelFont = cssFontFamily(m.fontFamily);
  const labelWeight = m.bold ? "bold" : undefined;
  const labelStyle = m.italic ? "italic" : undefined;
  const labelEl = label ? (
    <text
      x={m.labelPos ? m.labelPos.x : c.x}
      y={m.labelPos ? m.labelPos.y : bb.minY - 4}
      textAnchor="middle"
      fontSize={labelFs}
      fontFamily={labelFont}
      fontWeight={labelWeight}
      fontStyle={labelStyle}
      fill={stroke}
      stroke={halo}
      strokeWidth={labelHaloW}
      paintOrder="stroke"
      style={{ ...UNKERNED, userSelect: "none" }}
    >
      {label}
    </text>
  ) : null;

  const segLabelsEl =
    m.showSegments && ctx.showMeasurements ? (
      <g pointerEvents="none">
        {segmentReadouts(m, ctx.calibrations, ctx.prefs).map((seg, i) => (
          <text
            key={i}
            x={seg.mid.x}
            y={seg.mid.y - 3}
            textAnchor="middle"
            fontSize={Math.max(3, labelFs * 0.82)}
            fontFamily={labelFont}
            fontWeight={labelWeight}
            fontStyle={labelStyle}
            fill={stroke}
            stroke={halo}
            strokeWidth={Math.min(2.5, labelHaloW)}
            paintOrder="stroke"
            style={{ ...UNKERNED, userSelect: "none" }}
          >
            {seg.text}
          </text>
        ))}
      </g>
    ) : null;

  const captureBadge =
    m.captures && m.captures.length > 0 ? (
      <g transform={`translate(${bb.maxX + 2}, ${bb.minY - 2})`} pointerEvents="none">
        <rect x={0} y={-10} width={22} height={11} rx={3} fill="#0ea5e9" stroke="#ffffff" strokeWidth={0.8} />
        <text x={11} y={-2} textAnchor="middle" fontSize={7.5} fontFamily="Helvetica, sans-serif" fontWeight="bold" fill="#ffffff">
          📷{m.captures.length}
        </text>
      </g>
    ) : null;

  const common = {
    stroke: noLine ? "none" : stroke,
    strokeWidth: sw,
    strokeDasharray: dash,
    fill,
    fillOpacity: m.fillColor ? fillOp : undefined,
    strokeOpacity: opacity,
    strokeLinejoin: "round" as const,
    strokeLinecap: "round" as const,
  };

  /** Wrap a closed shape with its hatch fill (clipped to the shape itself). */
  const hatched = (shape: React.ReactElement, extra?: React.ReactNode) => (
    <g>
      {shape}
      <Hatch m={m} shape={shape} bounds={bb} fillOpacity={fillOp} colorOverride={hatchColor} />
      {extra}
      {captureBadge}
    </g>
  );

  switch (m.type) {
    case "pen":
    case "highlighter":
      // Freehand ink. The stroke is stored as the points that were captured and
      // drawn as a curve through their midpoints (core/ink.ts) — Rust's
      // appearance stream emits the cubic form of the same curve, so a saved
      // stroke keeps its shape in every other viewer.
      //
      // The highlighter is the same stroke with a broad flat nib: butt caps, so
      // a swipe over a line of text ends where the hand stopped rather than
      // half a nib-width past it, which is what a round cap on a 12pt stroke
      // looks like.
      return (
        <g>
          <path
            d={inkPath(m.points)}
            {...common}
            fill="none"
            strokeLinecap={m.type === "highlighter" ? "butt" : "round"}
          />
          {labelEl}
        </g>
      );
    case "line": {
      const ends = lineEndings(m);
      return (
        <g opacity={1}>
          <polyline points={m.points.map((p) => `${p.x},${p.y}`).join(" ")} {...common} fill="none" />
          {!noLine && (
            <>
              <Ending tip={m.points[0]} from={m.points[1]} color={stroke} fillColor={endingFill} size={4 + sw * 2.5} style={ends.start} strokeW={sw} />
              <Ending tip={m.points[m.points.length - 1]} from={m.points[m.points.length - 2]} color={stroke} fillColor={endingFill} size={4 + sw * 2.5} style={ends.end} strokeW={sw} />
            </>
          )}
        </g>
      );
    }
    case "polyline":
    case "measure-length":
    case "measure-polylength":
    case "leader": {
      const hasCurves = m.curves && Object.keys(m.curves).length > 0;
      const pts = m.points.map((p) => `${p.x},${p.y}`).join(" ");
      const resolved = lineEndings(m);
      // leaders always end in an arrow unless explicitly overridden
      const ends = { start: resolved.start, end: m.type === "leader" && m.lineEnd == null && !m.arrowEnd ? "arrow" : resolved.end };
      return (
        <g>
          {hasCurves ? (
            <path d={curvedPathD(m.points, m.curves, false)} {...common} fill="none" />
          ) : (
            <polyline points={pts} {...common} fill="none" />
          )}
          {m.points.length > 1 && !noLine && (
            <>
              <Ending tip={m.points[0]} from={m.curves?.["0"] ?? m.points[1]} color={stroke} fillColor={endingFill} size={4 + sw * 2.5} style={ends.start} strokeW={sw} />
              <Ending
                tip={m.points[m.points.length - 1]}
                from={m.curves?.[String(m.points.length - 2)] ?? m.points[m.points.length - 2]}
                color={stroke}
                fillColor={endingFill}
                size={4 + sw * 2.5}
                style={ends.end}
                strokeW={sw}
              />
            </>
          )}
          {(m.type === "measure-length" || m.type === "measure-polylength") && label && !m.labelPos ? (
            <OnLineLabel
              pts={m.points}
              text={label}
              color={stroke}
              fontSize={labelFs}
              fontFamily={labelFont}
              bold={m.bold}
              italic={m.italic}
              offset={Math.max(4, labelFs * 0.45 + sw)}
              halo={halo}
              haloWidth={labelHaloW}
            />
          ) : (
            labelEl
          )}
          {segLabelsEl}
          {captureBadge}
        </g>
      );
    }
    case "dimension": {
      if (m.points.length < 2) return null;
      const [a, b] = m.points;
      const resolved = lineEndings(m);
      // dimensions default to arrows on both ends unless explicitly overridden
      const ends = {
        start: m.lineStart == null && !m.arrowStart ? "arrow" : resolved.start,
        end: m.lineEnd == null && !m.arrowEnd ? "arrow" : resolved.end,
      };
      // 3-point witness-line dimension: points[2] defines perpendicular offset from baseline a->b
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
      return (
        <g>
          {extA && !noLine && (
            <line
              x1={extA[0].x}
              y1={extA[0].y}
              x2={extA[1].x}
              y2={extA[1].y}
              stroke={stroke}
              strokeWidth={Math.max(0.1, sw * 0.7)}
              strokeOpacity={opacity * 0.85}
            />
          )}
          {extB && !noLine && (
            <line
              x1={extB[0].x}
              y1={extB[0].y}
              x2={extB[1].x}
              y2={extB[1].y}
              stroke={stroke}
              strokeWidth={Math.max(0.1, sw * 0.7)}
              strokeOpacity={opacity * 0.85}
            />
          )}
          <line x1={da.x} y1={da.y} x2={db.x} y2={db.y} {...common} fill="none" />
          {!noLine && (
            <>
              <Ending tip={da} from={db} color={stroke} fillColor={endingFill} size={4 + sw * 2.5} style={ends.start} strokeW={sw} />
              <Ending tip={db} from={da} color={stroke} fillColor={endingFill} size={4 + sw * 2.5} style={ends.end} strokeW={sw} />
            </>
          )}
          {label && !m.labelPos ? (
            <OnLineLabel
              pts={[da, db]}
              text={label}
              color={stroke}
              fontSize={labelFs}
              fontFamily={labelFont}
              bold={m.bold}
              italic={m.italic}
              offset={Math.max(4, labelFs * 0.45 + sw)}
              halo={halo}
              haloWidth={labelHaloW}
            />
          ) : (
            labelEl
          )}
          {captureBadge}
        </g>
      );
    }
    case "polygon":
    case "measure-area":
    case "measure-perimeter":
    case "measure-volume":
    case "dynamic-fill": {
      const hasComplex = (m.curves && Object.keys(m.curves).length > 0) || (m.cutouts && m.cutouts.length > 0);
      const shape = hasComplex ? (
        <path d={curvedPathD(m.points, m.curves, true, m.cutouts)} fillRule="evenodd" {...common} />
      ) : (
        <polygon points={m.points.map((p) => `${p.x},${p.y}`).join(" ")} {...common} />
      );
      return hatched(
        shape,
        <>
          {labelEl}
          {segLabelsEl}
        </>,
      );
    }
    case "cloud":
      return hatched(<path d={cloudPath(m.points, true)} {...common} />);
    case "cloudplus": {
      const cloudShape = <path d={cloudPath(m.points, true)} {...common} />;
      const cb = m.calloutBox;
      if (!cb) return hatched(cloudShape);
      const boxCx = cb.x + cb.w / 2;
      const boxCy = cb.y + cb.h / 2;
      // Find closest vertex on cloud to callout box
      let anchor = c;
      let bestD = Infinity;
      for (const p of m.points) {
        const d = Math.hypot(p.x - boxCx, p.y - boxCy);
        if (d < bestD) {
          bestD = d;
          anchor = p;
        }
      }
      const boxEdgeX = boxCx >= anchor.x ? cb.x : cb.x + cb.w;
      const boxEdgeY = Math.max(cb.y + 6, Math.min(cb.y + cb.h - 6, anchor.y));
      const boxed = m.calloutBoxed !== false;
      const pseudoBox: Markup = { ...m, type: "textbox", points: [{ x: cb.x, y: cb.y }], width: cb.w, height: cb.h };
      return hatched(
        cloudShape,
        <g>
          {!noLine && (
            <>
              <polyline
                points={`${anchor.x},${anchor.y} ${boxEdgeX + (boxEdgeX === cb.x ? -10 : 10)},${boxEdgeY} ${boxEdgeX},${boxEdgeY}`}
                fill="none"
                stroke={stroke}
                strokeWidth={Math.max(0.05, m.leaderWidth ?? sw)}
                strokeOpacity={opacity}
              />
              <Ending
                tip={anchor}
                from={{ x: boxEdgeX, y: boxEdgeY }}
                color={stroke}
                fillColor={endingFill}
                size={4 + sw * 2}
                style={m.lineStart ?? "arrow"}
                strokeW={sw}
              />
            </>
          )}
          <rect
            x={cb.x}
            y={cb.y}
            width={cb.w}
            height={cb.h}
            rx={2}
            fill={fill}
            fillOpacity={m.fillColor ? fillOp : 0}
            stroke={boxed && !noLine ? stroke : "none"}
            strokeWidth={sw}
            strokeOpacity={opacity}
            strokeDasharray={dash}
          />
          {!hideText && (
            <BoxText
              m={pseudoBox}
              boxX={cb.x}
              boxW={cb.w}
              firstBaseline={cb.y + (m.textMargin !== undefined ? boxFirstBaselineOffset(pseudoBox) : m.fontSize * 1.15)}
              color={textColor}
            />
          )}
        </g>,
      );
    }
    case "rectangle": {
      if (m.points.length < 2) return null;
      const x = Math.min(m.points[0].x, m.points[1].x);
      const y = Math.min(m.points[0].y, m.points[1].y);
      const w = Math.abs(m.points[1].x - m.points[0].x);
      const h = Math.abs(m.points[1].y - m.points[0].y);
      return hatched(<rect x={x} y={y} width={w} height={h} {...common} />);
    }
    case "ellipse":
    case "measure-radius": {
      if (m.points.length < 2) return null;
      const cx = (m.points[0].x + m.points[1].x) / 2;
      const cy = (m.points[0].y + m.points[1].y) / 2;
      const rx = Math.abs(m.points[1].x - m.points[0].x) / 2;
      const ry = Math.abs(m.points[1].y - m.points[0].y) / 2;
      return hatched(<ellipse cx={cx} cy={cy} rx={rx} ry={ry} {...common} />, m.type === "measure-radius" ? labelEl : null);
    }
    case "arc": {
      if (m.points.length < 3) {
        return m.points.length === 2 ? <line x1={m.points[0].x} y1={m.points[0].y} x2={m.points[1].x} y2={m.points[1].y} {...common} fill="none" /> : null;
      }
      const [p1, p2, p3] = m.points;
      return <path d={`M ${p1.x} ${p1.y} Q ${p2.x} ${p2.y} ${p3.x} ${p3.y}`} {...common} fill="none" />;
    }
    case "highlight": {
      if (m.points.length < 2) return null;
      const x = Math.min(m.points[0].x, m.points[1].x);
      const y = Math.min(m.points[0].y, m.points[1].y);
      const w = Math.abs(m.points[1].x - m.points[0].x);
      const h = Math.abs(m.points[1].y - m.points[0].y);
      return (
        <rect
          x={x}
          y={y}
          width={w}
          height={h}
          fill={stroke}
          fillOpacity={0.35 * opacity}
          stroke="none"
          style={{ mixBlendMode: dark ? "screen" : "multiply" }}
        />
      );
    }
    case "underline":
    case "strikeout": {
      if (m.points.length < 2) return null;
      return <line x1={m.points[0].x} y1={m.points[0].y} x2={m.points[1].x} y2={m.points[1].y} {...common} fill="none" />;
    }
    case "squiggly": {
      if (m.points.length < 2) return null;
      return <path d={squigglyPath(m.points[0], m.points[1])} {...common} fill="none" />;
    }
    case "textbox": {
      const p = m.points[0];
      if (!p) return null;
      const w = m.width ?? 120;
      const lines = boxLines(m);
      // Off, the box outline goes and the text stands on the page. Fill is
      // strictly opt-in (no hidden white backing when Fill is "(none)"). The
      // lettering is never faded by the line's opacity, here or in the file
      // (annotate.rs `mark_alphas`).
      const boxed = m.calloutBoxed !== false;
      // at least as tall as its lines, as a callout is: a box sized to its
      // text by an older version can need one more line now
      const h = Math.max(m.height ?? 0, boxMinHeight(m, lines.length));
      const shapeProps = {
        fill,
        fillOpacity: m.fillColor ? fillOp : 0,
        stroke: boxed && !noLine ? stroke : "none",
        strokeWidth: sw,
        strokeOpacity: opacity,
        strokeDasharray: dash,
        strokeLinejoin: "round" as const,
      };
      const poly = shapePolygon(m.boxShape, p.x, p.y, w, h);
      // a shaped box centres its text block (textLayout `shapeTextDy`, annotate.rs `shape_layout`)
      const dy = shapeTextDy(m, w, h, lines.length);
      const frame = shapeFrame(m.boxShape, p.x, p.y, w, h);
      const firstBaseline = p.y + dy + boxFirstBaselineOffset(m);
      return (
        <g>
          {m.boxShape === "circle" ? (
            <circle cx={frame.x + frame.w / 2} cy={frame.y + frame.h / 2} r={frame.w / 2} {...shapeProps} />
          ) : poly ? (
            <polygon points={poly.map((q) => `${q.x},${q.y}`).join(" ")} {...shapeProps} />
          ) : (
            <rect x={p.x} y={p.y} width={w} height={h} rx={1.5} {...shapeProps} />
          )}
          {!hideText && <BoxText m={m} boxX={p.x} boxW={w} firstBaseline={firstBaseline} color={textColor} />}
          <ListMarkers m={m} boxX={p.x} boxW={w} firstBaseline={firstBaseline} color={textColor} />
        </g>
      );
    }
    case "callout": {
      if (m.points.length < 2) return null;
      const box = calloutBox(m);
      const boxTL = { x: box.minX, y: box.minY };
      const w = box.maxX - box.minX;
      const boxH = box.maxY - box.minY;
      const boxed = m.calloutBoxed !== false;

      // every leader: the primary one held in `points`, plus any extras
      const primary = m.points.slice(0, -1);
      const all = [primary, ...(m.leaders ?? [])].filter((l) => l.length > 0);

      return (
        <g>
          {all.map((leader, li) => (
            <CalloutLeader key={li} m={m} leader={leader} opacity={opacity} colorOverride={stroke} endingFillOverride={endingFill} />
          ))}
          <rect
            x={boxTL.x}
            y={boxTL.y}
            width={w}
            height={boxH}
            fill={fill}
            fillOpacity={m.fillColor ? fillOp : 0}
            stroke={boxed && !noLine ? stroke : "none"}
            strokeWidth={sw}
            strokeOpacity={opacity}
            strokeDasharray={dash}
            rx={2}
          />
          {!hideText && <BoxText m={m} boxX={boxTL.x} boxW={w} firstBaseline={boxTL.y + boxFirstBaselineOffset(m)} color={textColor} />}
          <ListMarkers m={m} boxX={boxTL.x} boxW={w} firstBaseline={boxTL.y + boxFirstBaselineOffset(m)} color={textColor} />
        </g>
      );
    }
    case "note": {
      const p = m.points[0];
      if (!p) return null;
      const s = 16;
      return (
        <g>
          <path d={`M ${p.x} ${p.y} h ${s} v ${s - 5} l -5 5 h ${-s} z M ${p.x + s - 5} ${p.y + s - 5} v 5 h 5`} fill={m.fillColor ? dcFill(m.fillColor) : "#ffd54f"} fillOpacity={m.fillColor ? fillOp : 0.95} stroke={stroke} strokeWidth={Math.max(1, sw * 0.75)} />
          {m.text && (
            <title>{m.text}</title>
          )}
        </g>
      );
    }
    case "flag": {
      const p = m.points[0];
      if (!p) return null;
      const { w, h, pennantH } = flagBoxSize(m);
      const fs = Math.max(8, Math.min(24, m.fontSize || 10));
      const left = m.flagDirection === "left";
      const notch = Math.min(8, w * 0.18, pennantH * 0.45);
      const flagColor = m.color || DEFAULT_FLAG_COLOR;
      const ink = flagInkColor(flagColor);
      const poleColor = dark ? "#cbd5e1" : "#1e293b";
      const title = (m.text || m.subject || "Flag").trim();
      const poleX = left ? p.x + w - 1 : p.x + 1;
      const pennantPts = left
        ? `${poleX},${p.y} ${p.x},${p.y} ${p.x + notch},${p.y + pennantH / 2} ${p.x},${p.y + pennantH} ${poleX},${p.y + pennantH}`
        : `${poleX},${p.y} ${p.x + w},${p.y} ${p.x + w - notch},${p.y + pennantH / 2} ${p.x + w},${p.y + pennantH} ${poleX},${p.y + pennantH}`;
      const textCx = left ? (p.x + notch + 2 + poleX - 4) / 2 : (poleX + 4 + p.x + w - notch - 2) / 2;
      const clipId = `flagclip-${m.id}`;
      return (
        <g opacity={opacity}>
          <clipPath id={clipId}>
            <polygon points={pennantPts} />
          </clipPath>
          {/* Notched pennant */}
          <polygon points={pennantPts} fill={flagColor} stroke={poleColor} strokeOpacity={0.35} strokeWidth={0.75} strokeLinejoin="round" />
          {/* Flagpole + anchor pin */}
          <line x1={poleX} y1={p.y} x2={poleX} y2={p.y + h} stroke={poleColor} strokeWidth={1.6} strokeLinecap="round" />
          <circle cx={poleX} cy={p.y + h} r={2.2} fill={poleColor} />
          {/* Flag title */}
          {title && (
            <text
              x={textCx}
              y={p.y + pennantH / 2 + fs * 0.35}
              textAnchor="middle"
              fontSize={fs}
              fontFamily="Helvetica, sans-serif"
              fontWeight={m.bold ? "bold" : "normal"}
              fontStyle={m.italic ? "italic" : "normal"}
              fill={ink}
              clipPath={`url(#${clipId})`}
              style={{ ...UNKERNED, userSelect: "none" }}
            >
              {title}
            </text>
          )}
          <title>{`Flag: ${title}`}</title>
          {captureBadge}
        </g>
      );
    }
    case "stamp": {
      const p = m.points[0];
      if (!p) return null;
      const w = m.width ?? 110;
      const h = m.height ?? 34;
      if (m.imageData) {
        if (m.imageData.startsWith("data:application/pdf")) {
          // Imported external AEC PDF stamp or custom PDF stamp: vector artwork lives in
          // `imageData` as a 1-page PDF and renders zoom-sharply via `snapshotPreview`.
          const src = snapshotPreview(m.imageData, ctx.previewScale ?? 2, ctx.onAsyncReady ?? (() => {}));
          const bm = m.blendMode as React.CSSProperties["mixBlendMode"] | undefined;
          const imgStyle: React.CSSProperties | undefined = dark
            ? { filter: "invert(1) hue-rotate(180deg)", ...(bm === "multiply" ? { mixBlendMode: "screen" as const } : {}) }
            : bm
              ? { mixBlendMode: bm }
              : undefined;
          return (
            <g opacity={opacity}>
              {src ? (
                <image
                  href={src}
                  x={p.x}
                  y={p.y}
                  width={w}
                  height={h}
                  preserveAspectRatio="none"
                  style={imgStyle}
                />
              ) : (
                <rect
                  x={p.x}
                  y={p.y}
                  width={w}
                  height={h}
                  rx={3}
                  fill="rgba(100,116,139,0.08)"
                  stroke="rgba(100,116,139,0.35)"
                  strokeWidth={0.75}
                  strokeDasharray="3 3"
                />
              )}
            </g>
          );
        }
        const imgBm = m.blendMode as React.CSSProperties["mixBlendMode"] | undefined;
        return (
          <image
            href={m.imageData}
            x={p.x}
            y={p.y}
            width={w}
            height={h}
            opacity={opacity}
            preserveAspectRatio="xMidYMid meet"
            style={{
              ...(dark && invertPhotos ? { filter: "invert(1) hue-rotate(180deg)" } : {}),
              ...(imgBm ? { mixBlendMode: dark && imgBm === "multiply" ? "screen" : imgBm } : {}),
            }}
          />
        );
      }
      const rawText = (m.text || "STAMP").replace(/\r\n?/g, "\n");
      const lines = rawText.split("\n");
      const baseSize = m.fontSize * 1.15;
      const availW = Math.max(8, w - 10);
      const availH = Math.max(8, h - 8);
      const maxLineW = Math.max(...lines.map((l) => l.length * baseSize * 0.64), 0);
      const totalH = lines.length <= 1 ? baseSize : baseSize * 1.2 * lines.length;
      let k = 1;
      if (maxLineW > availW) k = Math.min(k, availW / maxLineW);
      if (totalH > availH) k = Math.min(k, availH / totalH);
      const fontSize = Math.max(4, baseSize * k);
      const step = fontSize * 1.2;
      const topY = p.y + (h - step * lines.length) / 2;
      const textBm = m.blendMode as React.CSSProperties["mixBlendMode"] | undefined;
      return (
        <g style={textBm ? { mixBlendMode: dark && textBm === "multiply" ? "screen" : textBm } : undefined}>
          <rect
            x={p.x}
            y={p.y}
            width={w}
            height={h}
            rx={4}
            fill={fill}
            fillOpacity={m.fillColor ? fillOp : undefined}
            stroke={stroke}
            strokeOpacity={opacity}
            strokeWidth={Math.max(1.5, sw)}
          />
          <rect
            x={p.x + 2.5}
            y={p.y + 2.5}
            width={Math.max(0, w - 5)}
            height={Math.max(0, h - 5)}
            rx={3}
            fill="none"
            stroke={stroke}
            strokeOpacity={opacity}
            strokeWidth={Math.max(0.75, sw * 0.5)}
          />
          {lines.length <= 1 ? (
            <text
              x={p.x + w / 2}
              y={p.y + h / 2 + (Math.abs(k - 1) < 1e-6 ? m.fontSize * 0.36 : fontSize * 0.32)}
              textAnchor="middle"
              fontSize={fontSize}
              fontFamily="Helvetica, sans-serif"
              fontWeight="bold"
              fill={stroke}
              fillOpacity={opacity}
              style={UNKERNED}
            >
              {lines[0] || "STAMP"}
            </text>
          ) : (
            lines.map((line, i) => (
              <text
                key={i}
                x={p.x + w / 2}
                y={topY + (i + 0.5) * step + fontSize * 0.32}
                textAnchor="middle"
                fontSize={fontSize}
                fontFamily="Helvetica, sans-serif"
                fontWeight="bold"
                fill={stroke}
                fillOpacity={opacity}
                style={UNKERNED}
              >
                {line}
              </text>
            ))
          )}
        </g>
      );
    }
    case "snapshot": {
      // Vector data lives in `imageData` (a PDF); this draws its raster preview.
      const p = m.points[0];
      if (!p) return null;
      const w = m.width ?? 100;
      const h = m.height ?? 100;
      const src = m.imageData ? snapshotPreview(m.imageData, ctx.previewScale ?? 2, ctx.onAsyncReady ?? (() => {})) : null;
      return (
        <g opacity={opacity}>
          {src ? (
            <image
              href={src}
              x={p.x}
              y={p.y}
              width={w}
              height={h}
              preserveAspectRatio="none"
              style={dark ? { filter: "invert(1) hue-rotate(180deg)", mixBlendMode: "screen" } : undefined}
            />
          ) : (
            <rect x={p.x} y={p.y} width={w} height={h} fill="rgba(37,99,235,0.06)" stroke="#2563eb" strokeWidth={sw || 1} strokeDasharray="4 3" />
          )}
        </g>
      );
    }
    case "image": {
      const p = m.points[0];
      if (!p || !m.imageData) return null;
      return (
        <image
          href={m.imageData}
          x={p.x}
          y={p.y}
          width={m.width ?? 100}
          height={m.height ?? 100}
          opacity={opacity}
          preserveAspectRatio="none"
          style={dark && invertPhotos ? { filter: "invert(1) hue-rotate(180deg)" } : undefined}
        />
      );
    }
    case "measure-count": {
      if (m.points.length === 0) return null;
      const r = Math.max(7, m.fontSize * 0.72);
      const fillC = m.fillColor ? dcFill(m.fillColor) : stroke;
      const fillO = m.fillColor ? fillOp : 0.88;
      const numInk = flagInkColor(fillC);
      const isGrouped = m.points.length > 1;
      return (
        <g opacity={opacity}>
          {m.points.map((p, idx) => (
            <g key={idx}>
              <CountGlyph x={p.x} y={p.y} r={r} symbol={m.countSymbol} stroke={stroke} fill={fillC} fillOpacity={fillO} sw={sw} />
              {m.countSymbol !== "check" && m.countSymbol !== "cross" && (
                <text
                  x={p.x}
                  y={p.y + m.fontSize * 0.34}
                  textAnchor="middle"
                  fontSize={Math.max(8, m.fontSize * 0.85)}
                  fontFamily="Helvetica, sans-serif"
                  fontWeight="bold"
                  fill={numInk}
                  style={UNKERNED}
                >
                  {isGrouped ? idx + 1 : m.countIndex ?? m.text ?? 1}
                </text>
              )}
            </g>
          ))}
          {isGrouped && label && (
            <text
              x={m.labelPos ? m.labelPos.x : bb.maxX + 6}
              y={m.labelPos ? m.labelPos.y : bb.minY + 4}
              fontSize={labelFs}
              fontFamily={labelFont}
              fontWeight={labelWeight ?? "bold"}
              fontStyle={labelStyle}
              fill={stroke}
              stroke={halo}
              strokeWidth={labelHaloW}
              paintOrder="stroke"
              style={UNKERNED}
            >
              {`${m.subject || "Count"}: ${m.points.length}`}
            </text>
          )}
          {captureBadge}
        </g>
      );
    }
    case "hyperlink": {
      if (m.points.length < 2) return null;
      const x = Math.min(m.points[0].x, m.points[1].x);
      const y = Math.min(m.points[0].y, m.points[1].y);
      const w = Math.max(8, Math.abs(m.points[1].x - m.points[0].x));
      const h = Math.max(8, Math.abs(m.points[1].y - m.points[0].y));
      const desc =
        m.hyperlink?.kind === "url"
          ? m.hyperlink.url
          : m.hyperlink?.kind === "file"
            ? m.hyperlink.path
            : m.hyperlink?.kind === "space"
              ? `Space: ${m.hyperlink.label || m.hyperlink.spaceId}`
              : `Page ${(m.hyperlink?.page ?? 0) + 1}`;
      return (
        <g>
          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            rx={2}
            fill={m.fillColor ? dcFill(m.fillColor) : stroke}
            fillOpacity={Math.min(0.22, fillOp)}
            stroke={noLine ? "none" : stroke}
            strokeWidth={sw}
            strokeOpacity={opacity}
            strokeDasharray={dash || "4 2"}
          />
          <rect x={x + w - 16} y={y - 7} width={16} height={11} rx={3} fill={stroke} opacity={0.9} />
          <text x={x + w - 8} y={y + 1} textAnchor="middle" fontSize={7.5} fontFamily="Helvetica, sans-serif" fontWeight="bold" fill="#ffffff">
            ↗
          </text>
          <title>{`Hyperlink: ${m.text || desc || "Link"} (click to follow)`}</title>
        </g>
      );
    }
    case "file-attachment": {
      const p = m.points[0];
      if (!p) return null;
      const s = 18;
      const fname = m.attachment?.name || m.text || "Attachment";
      return (
        <g opacity={opacity}>
          <rect x={p.x} y={p.y} width={s} height={s} rx={4} fill={m.fillColor ? dcFill(m.fillColor) : dcFill("#ccfbf1")} fillOpacity={fillOp} stroke={stroke} strokeWidth={Math.max(1, sw * 0.8)} />
          <path
            d={`M ${p.x + 12.5} ${p.y + 7.5} l -4.5 4.5 a 2.5 2.5 0 0 1 -3.5 -3.5 l 5 -5 a 1.7 1.7 0 0 1 2.4 2.4 l -4.4 4.4 a 0.9 0.9 0 0 1 -1.3 -1.3 l 3.8 -3.8`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.3}
            strokeLinecap="round"
          />
          <text
            x={p.x + s + 4}
            y={p.y + 12}
            fontSize={Math.max(8, m.fontSize * 0.85)}
            fontFamily="Helvetica, sans-serif"
            fill={stroke}
            stroke={halo}
            strokeWidth={2.5}
            paintOrder="stroke"
            style={UNKERNED}
          >
            {fname}
          </text>
          <title>{`File attachment: ${fname} (double-click to save)`}</title>
        </g>
      );
    }
    case "redact": {
      if (m.points.length < 2) return null;
      const x = Math.min(m.points[0].x, m.points[1].x);
      const y = Math.min(m.points[0].y, m.points[1].y);
      const w = Math.max(4, Math.abs(m.points[1].x - m.points[0].x));
      const h = Math.max(4, Math.abs(m.points[1].y - m.points[0].y));
      const overlay = [m.redaction?.overlayText || m.text || "REDACT", m.redaction?.exemptionCode].filter(Boolean).join(" ");
      return (
        <g>
          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            fill={m.redaction?.fillColor || "#111827"}
            fillOpacity={0.42}
            stroke={stroke || "#dc2626"}
            strokeWidth={Math.max(1.2, sw)}
            strokeDasharray="4 2"
          />
          <line x1={x} y1={y} x2={x + w} y2={y + h} stroke={stroke || "#dc2626"} strokeWidth={0.8} strokeOpacity={0.7} />
          <line x1={x + w} y1={y} x2={x} y2={y + h} stroke={stroke || "#dc2626"} strokeWidth={0.8} strokeOpacity={0.7} />
          <text
            x={x + w / 2}
            y={y + h / 2 + 3.5}
            textAnchor="middle"
            fontSize={Math.max(8, Math.min(12, h * 0.45))}
            fontFamily="Helvetica, sans-serif"
            fontWeight="bold"
            fill={m.redaction?.textColor || "#ffffff"}
            style={UNKERNED}
          >
            {overlay}
          </text>
        </g>
      );
    }
    case "space": {
      if (m.points.length < 3) return null;
      const name = m.text?.trim() || m.subject || "Space";
      return (
        <g>
          <polygon
            points={m.points.map((p) => `${p.x},${p.y}`).join(" ")}
            fill={m.fillColor ? dcFill(m.fillColor) : "#38bdf8"}
            fillOpacity={Math.min(0.28, fillOp)}
            stroke={noLine ? "none" : stroke}
            strokeWidth={sw}
            strokeDasharray={dash || "6 3"}
            strokeOpacity={opacity}
          />
          <text
            x={c.x}
            y={c.y + m.fontSize * 0.35}
            textAnchor="middle"
            fontSize={Math.max(10, m.fontSize)}
            fontFamily="Helvetica, sans-serif"
            fontWeight="bold"
            fill={stroke}
            stroke={halo}
            strokeWidth={3.5}
            paintOrder="stroke"
            style={{ ...UNKERNED, userSelect: "none" }}
          >
            {name}
          </text>
        </g>
      );
    }
    case "legend": {
      if (m.points.length < 2) return null;
      const x = Math.min(m.points[0].x, m.points[1].x);
      const y = Math.min(m.points[0].y, m.points[1].y);
      const w = Math.max(160, Math.abs(m.points[1].x - m.points[0].x));
      const rows = computeLegendRows(m, ctx.allMarkups ?? [], ctx.calibrations, ctx.prefs);
      const fs = Math.max(8, Math.min(12, m.fontSize || 10));
      const headerH = fs * 2.1;
      const colHeaderH = fs * 1.65;
      const rowH = fs * 1.85;
      const h = Math.max(Math.abs(m.points[1].y - m.points[0].y), headerH + colHeaderH + Math.max(1, rows.length) * rowH + 6);
      const title = m.legendConfig?.title || m.text || "Markup Legend";
      const legBg = dcFill(m.fillColor || "#ffffff");
      const legHdr = stroke || dcStroke("#334155");
      const legHdrInk = flagInkColor(legHdr);
      const legColBg = dcFill("#f1f5f9");
      const legColInk = dcStroke("#334155");
      const legRowInk = dcStroke("#0f172a");
      const legDiv = dcFill("#e2e8f0");
      return (
        <g opacity={opacity}>
          <rect x={x} y={y} width={w} height={h} rx={2} fill={legBg} fillOpacity={fillOp} stroke={legHdr} strokeWidth={Math.max(0.8, sw)} />
          <rect x={x} y={y} width={w} height={headerH} fill={legHdr} />
          <text x={x + 8} y={y + headerH * 0.68} fontSize={fs * 1.05} fontFamily="Helvetica, sans-serif" fontWeight="bold" fill={legHdrInk} style={UNKERNED}>
            {title}
          </text>
          <rect x={x} y={y + headerH} width={w} height={colHeaderH} fill={legColBg} />
          <text x={x + 26} y={y + headerH + colHeaderH * 0.72} fontSize={fs * 0.85} fontFamily="Helvetica, sans-serif" fontWeight="bold" fill={legColInk} style={UNKERNED}>
            Subject
          </text>
          <text x={x + w * 0.62} y={y + headerH + colHeaderH * 0.72} textAnchor="end" fontSize={fs * 0.85} fontFamily="Helvetica, sans-serif" fontWeight="bold" fill={legColInk} style={UNKERNED}>
            Qty
          </text>
          <text x={x + w - 8} y={y + headerH + colHeaderH * 0.72} textAnchor="end" fontSize={fs * 0.85} fontFamily="Helvetica, sans-serif" fontWeight="bold" fill={legColInk} style={UNKERNED}>
            Measurement
          </text>
          {rows.length === 0 ? (
            <text x={x + w / 2} y={y + headerH + colHeaderH + rowH * 0.7} textAnchor="middle" fontSize={fs * 0.85} fontFamily="Helvetica, sans-serif" fill="#94a3b8" style={UNKERNED}>
              No matching markups
            </text>
          ) : (
            rows.map((r, i) => {
              const ry = y + headerH + colHeaderH + i * rowH;
              const qtyText = [r.length, r.area, r.volume].filter(Boolean).join(" / ") || "—";
              const swStroke = dcStroke(r.color);
              const swFill = r.fillColor ? dcFill(r.fillColor) : swStroke;
              return (
                <g key={r.key}>
                  {i > 0 && <line x1={x} y1={ry} x2={x + w} y2={ry} stroke={legDiv} strokeWidth={0.6} />}
                  <rect x={x + 8} y={ry + rowH * 0.25} width={10} height={rowH * 0.5} rx={1.5} fill={swFill} stroke={swStroke} strokeWidth={1.1} />
                  <text x={x + 26} y={ry + rowH * 0.68} fontSize={fs * 0.88} fontFamily="Helvetica, sans-serif" fill={legRowInk} style={UNKERNED}>
                    {r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label}
                  </text>
                  <text x={x + w * 0.62} y={ry + rowH * 0.68} textAnchor="end" fontSize={fs * 0.88} fontFamily="Helvetica, sans-serif" fill={legRowInk} style={UNKERNED}>
                    {r.count}
                  </text>
                  <text x={x + w - 8} y={ry + rowH * 0.68} textAnchor="end" fontSize={fs * 0.88} fontFamily="Helvetica, sans-serif" fill={legColInk} style={UNKERNED}>
                    {qtyText}
                  </text>
                </g>
              );
            })
          )}
        </g>
      );
    }
    case "measure-angle": {
      if (m.points.length < 3) return null;
      const [a, v, bpt] = m.points;
      const r = 20;
      const a1 = Math.atan2(a.y - v.y, a.x - v.x);
      const a2 = Math.atan2(bpt.y - v.y, bpt.x - v.x);
      const p1 = { x: v.x + r * Math.cos(a1), y: v.y + r * Math.sin(a1) };
      const p2 = { x: v.x + r * Math.cos(a2), y: v.y + r * Math.sin(a2) };
      const sweep = sweepFlag(a1, a2);
      return (
        <g>
          <line x1={v.x} y1={v.y} x2={a.x} y2={a.y} {...common} fill="none" />
          <line x1={v.x} y1={v.y} x2={bpt.x} y2={bpt.y} {...common} fill="none" />
          <path d={`M ${p1.x} ${p1.y} A ${r} ${r} 0 0 ${sweep} ${p2.x} ${p2.y}`} fill="none" stroke={stroke} strokeWidth={sw} />
          {labelEl}
        </g>
      );
    }
    default:
      return null;
  }
}

function sweepFlag(a1: number, a2: number): number {
  let d = a2 - a1;
  while (d < 0) d += Math.PI * 2;
  while (d > Math.PI * 2) d -= Math.PI * 2;
  return d <= Math.PI ? 1 : 0;
}

