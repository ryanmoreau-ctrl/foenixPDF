import { AREA_UNITS, VOLUME_UNITS, type AreaUnit, type Calibration, type LengthUnit, type Markup, type Point, type Preferences, type ScalePreset, type VolumeUnit } from "../types";
import type { SketchScale, SketchUnit } from "../store/appStore";
import { angleAt, polygonArea } from "./geometry";

/** Unit → inches conversion factor. */
const TO_INCHES: Record<string, number> = {
  in: 1,
  ft: 12,
  "ft-in": 12,
  mm: 1 / 25.4,
  cm: 10 / 25.4,
  m: 1000 / 25.4,
};

export function toInches(v: number, unit: LengthUnit): number {
  return v * (TO_INCHES[unit] ?? 1);
}

export function fromInches(v: number, unit: LengthUnit): number {
  return v / (TO_INCHES[unit] ?? 1);
}

/** Find the page scale that applies to a page (page-specific wins over global). Viewports are not page scales. */
export function calibrationForPage(cals: Calibration[], page: number): Calibration | undefined {
  let best: Calibration | undefined;
  for (const c of cals) {
    if (c.viewport) continue;
    if (c.page === page) return c;
    if (c.page === -1) best = c;
  }
  return best;
}

/** The viewports drawn on a page, in the order they were made. */
export function viewportsOn(cals: Calibration[], page: number): Calibration[] {
  return cals.filter((c) => c.viewport && c.page === page);
}

/**
 * The viewport a point on a page falls in. Where viewports overlap the smaller
 * one wins — a detail drawn inside a bigger viewport is the more specific of
 * the two, as a page scale gives way to any viewport on it.
 */
export function viewportAt(cals: Calibration[], page: number, p: Point): Calibration | undefined {
  let best: Calibration | undefined;
  for (const c of cals) {
    const v = c.viewport;
    if (!v || c.page !== page) continue;
    if (p.x < v.x || p.x > v.x + v.w || p.y < v.y || p.y > v.y + v.h) continue;
    if (!best || v.w * v.h <= best.viewport!.w * best.viewport!.h) best = c;
  }
  return best;
}

/** The scale at a point: the viewport it is in, else the page's scale. */
export function calibrationAt(cals: Calibration[], page: number, p?: Point): Calibration | undefined {
  return (p && viewportAt(cals, page, p)) || calibrationForPage(cals, page);
}

/**
 * The scale a markup measures in. One pinned by `scaleId` keeps it; otherwise
 * it is the scale where the markup starts — its first point — which is how
 * AEC PDF decides it: a run that begins in a detail is a run in that detail.
 */
export function calibrationForMarkup(cals: Calibration[], m: Pick<Markup, "page" | "points" | "scaleId">): Calibration | undefined {
  const pinned = m.scaleId ? cals.find((c) => c.id === m.scaleId) : undefined;
  return pinned ?? calibrationAt(cals, m.page, m.points[0]);
}

/**
 * PDF points that stand for one real-world inch under a scale — the single
 * number that says how big a scale draws things. Comparing it between two scales
 * is what tells a tool chest shape how much to resize when it moves between
 * sheets (`core/toolShape.ts`). 0 when the scale is unusable.
 */
export function pointsPerRealInch(cal: { pdfDistance: number; realDistance: number; unit: LengthUnit }): number {
  const real = toInches(cal.realDistance, cal.unit);
  return real > 0 ? cal.pdfDistance / real : 0;
}

/** Convert a length in PDF points to real-world inches using the calibration (X axis). */
export function pointsToRealInches(pts: number, cal?: Calibration): number {
  if (!cal || cal.pdfDistance <= 0) return pts; // 1pt = 1pt fallback (uncalibrated)
  return (pts / cal.pdfDistance) * toInches(cal.realDistance, cal.unit);
}

/** Inches per PDF point along the X axis (1 when uncalibrated). */
export function realInchesPerPtX(cal?: Calibration): number {
  if (!cal || cal.pdfDistance <= 0) return 1;
  return toInches(cal.realDistance, cal.unit) / cal.pdfDistance;
}

/** Inches per PDF point along the Y axis (uses `yScale` when Separate Y Scale is active). */
export function realInchesPerPtY(cal?: Calibration): number {
  if (!cal || cal.pdfDistance <= 0) return 1;
  if (cal.yScale && cal.yScale.pdfDistance > 0 && cal.yScale.realDistance > 0) {
    return toInches(cal.yScale.realDistance, cal.yScale.unit) / cal.yScale.pdfDistance;
  }
  return realInchesPerPtX(cal);
}

/** Real-world length in inches of the segment `a -> b` (respects Separate Y Scale). */
export function segmentToRealInches(a: Point, b: Point, cal?: Calibration): number {
  const sx = realInchesPerPtX(cal);
  const sy = realInchesPerPtY(cal);
  return Math.hypot((b.x - a.x) * sx, (b.y - a.y) * sy);
}

/** Slope multiplier (`sec(theta)`) from rise:12, percent, or degrees. */
export function slopeFactor(slope?: number, mode?: "rise-run" | "percent" | "degrees"): number {
  if (!slope || !Number.isFinite(slope) || slope <= 0) return 1;
  switch (mode ?? "rise-run") {
    case "rise-run": {
      const r = slope / 12;
      return Math.sqrt(1 + r * r);
    }
    case "percent": {
      const r = slope / 100;
      return Math.sqrt(1 + r * r);
    }
    case "degrees": {
      const clamped = Math.min(89, Math.max(0, slope));
      return 1 / Math.cos((clamped * Math.PI) / 180);
    }
  }
}

/** 5-point Gauss-Legendre quadrature for exact quadratic Bezier arc length in scaled inches. */
const GL5_X = [-0.9061798459, -0.5384693101, 0, 0.5384693101, 0.9061798459];
const GL5_W = [0.2369268851, 0.4786286705, 0.5688888889, 0.4786286705, 0.2369268851];

export function quadEdgeLengthInches(a: Point, ctrl: Point, b: Point, cal?: Calibration): number {
  const sx = realInchesPerPtX(cal);
  const sy = realInchesPerPtY(cal);
  let sum = 0;
  for (let i = 0; i < 5; i++) {
    const t = 0.5 * (GL5_X[i] + 1);
    const dx = 2 * (1 - t) * (ctrl.x - a.x) + 2 * t * (b.x - ctrl.x);
    const dy = 2 * (1 - t) * (ctrl.y - a.y) + 2 * t * (b.y - ctrl.y);
    sum += GL5_W[i] * Math.hypot(dx * sx, dy * sy);
  }
  return 0.5 * sum;
}

/** Real-world length in inches of a polyline (optionally closed), supporting curved edges & Separate Y Scale. */
export function polylineToRealInches(
  pts: Point[],
  closed: boolean,
  cal?: Calibration,
  curves?: Record<string, Point>,
): number {
  if (pts.length < 2) return 0;
  let total = 0;
  const edges = closed && pts.length > 2 ? pts.length : pts.length - 1;
  for (let i = 0; i < edges; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const ctrl = curves?.[String(i)];
    total += ctrl ? quadEdgeLengthInches(a, ctrl, b, cal) : segmentToRealInches(a, b, cal);
  }
  return total;
}

/**
 * Exact signed area in PDF sq points of a closed polygon with optional quadratic
 * Bezier curved edges, via Green's theorem:
 * For a straight edge (a->b): 0.5 * (a.x*b.y - b.x*a.y).
 * For a quadratic Bezier (a, c, b), the added parabolic cap area over chord (a->b)
 * is exactly (2/3) * signedArea(triangle a, c, b)!
 */
export function curvedPolygonAreaPts(pts: Point[], curves?: Record<string, Point>): number {
  if (pts.length < 3) return 0;
  let signed2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    signed2 += a.x * b.y - b.x * a.y;
    const c = curves?.[String(i)];
    if (c) {
      // signed area of triangle (a, c, b) = 0.5 * ((c-a) x (b-a)), parabolic cap = 2/3 of triangle -> 2*cap = 4/3 * 0.5 * cross = (2/3) * cross
      const tri2 = (c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x);
      signed2 += (2 / 3) * tri2;
    }
  }
  return Math.abs(signed2) / 2;
}

/** Real-world area in square inches of a polygon (respecting Separate Y Scale, curves, and negative cutouts). */
export function areaToRealSqInches(
  pts: Point[],
  cal?: Calibration,
  curves?: Record<string, Point>,
  cutouts?: Point[][],
): number {
  const scaleArea = realInchesPerPtX(cal) * realInchesPerPtY(cal);
  const outer = (curves && Object.keys(curves).length > 0 ? curvedPolygonAreaPts(pts, curves) : polygonArea(pts)) * scaleArea;
  let holeArea = 0;
  if (cutouts) {
    for (const h of cutouts) {
      if (h.length >= 3) holeArea += polygonArea(h) * scaleArea;
    }
  }
  return Math.max(0, outer - holeArea);
}

/** Per-segment lengths (with midpoint & angle) for toggleable segment length labels. */
export function segmentReadouts(
  m: Markup,
  cals: Calibration[],
  prefs: Preferences,
): { mid: Point; angle: number; text: string }[] {
  const pts = m.points;
  if (pts.length < 2) return [];
  const cal = calibrationForMarkup(cals, m);
  const closed = m.type === "measure-area" || m.type === "measure-perimeter" || m.type === "measure-volume" || m.type === "dynamic-fill";
  const sf = slopeFactor(m.slope, m.slopeMode);
  const edges = closed && pts.length > 2 ? pts.length : pts.length - 1;
  const out: { mid: Point; angle: number; text: string }[] = [];
  for (let i = 0; i < edges; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const ctrl = m.curves?.[String(i)];
    const lenIn = (ctrl ? quadEdgeLengthInches(a, ctrl, b, cal) : segmentToRealInches(a, b, cal)) * sf;
    const mid = ctrl
      ? { x: 0.25 * a.x + 0.5 * ctrl.x + 0.25 * b.x, y: 0.25 * a.y + 0.5 * ctrl.y + 0.25 * b.y }
      : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    out.push({
      mid,
      angle: Math.atan2(b.y - a.y, b.x - a.x),
      text: cal ? formatLength(lenIn, prefs, cal) : `${lenIn.toFixed(1)} pt`,
    });
  }
  return out;
}

/**
 * The unit typed sketch dimensions are actually in. "auto" follows the
 * measurement length unit so the two can never silently disagree; ft-in is a
 * display format, so it types as plain feet.
 */
export function resolveSketchUnit(u: SketchUnit | LengthUnit, prefs?: Preferences): Exclude<LengthUnit, "ft-in"> {
  const picked = u === "auto" ? (prefs?.defaultUnit ?? "mm") : u;
  if (picked === "ft-in") return "ft";
  if (picked === "mm" || picked === "cm" || picked === "m" || picked === "in" || picked === "ft") return picked;
  return "mm";
}

/** PDF points represented by 1 typed sketch unit, per the given sketch scale (X axis). */
export function sketchPointsPerUnit(
  cals: Calibration[] | undefined,
  page: number,
  scale: SketchScale,
  unit: LengthUnit,
  at?: Point,
  customPresets?: readonly ScalePreset[],
): number {
  return sketchPointsPerUnitXY(cals, page, scale, unit, at, customPresets).x;
}

/** PDF points represented by 1 typed sketch unit along X and Y (differs when Separate Y Scale is set). */
export function sketchPointsPerUnitXY(
  cals: Calibration[] | undefined,
  page: number,
  scale: SketchScale,
  unit: LengthUnit,
  at?: Point,
  customPresets?: readonly ScalePreset[],
): { x: number; y: number } {
  const unitInches = toInches(1, unit);
  if (scale.kind === "raw") return { x: 1, y: 1 }; // 1 typed unit = 1 pt
  if (scale.kind === "preset") {
    const p = Number.isInteger(scale.index) ? SCALE_PRESETS[scale.index] : undefined;
    if (p) {
      const k = (p.pdfDistance * unitInches) / toInches(p.realDistance, p.unit);
      return { x: k, y: k };
    }
    // Missing/corrupt preset falls back to page calibration so geometry matches the UI dropdown.
  } else if (scale.kind === "custom") {
    const p = customPresets?.find((x) => x.id === scale.id);
    if (p && p.pdfDistance > 0 && p.realDistance > 0) {
      const x = (p.pdfDistance * unitInches) / toInches(p.realDistance, p.unit);
      const y =
        p.yScale && p.yScale.pdfDistance > 0 && p.yScale.realDistance > 0
          ? (p.yScale.pdfDistance * unitInches) / toInches(p.yScale.realDistance, p.yScale.unit)
          : x;
      return { x, y };
    }
    // Deleted/missing custom preset falls back to page calibration so geometry matches the UI dropdown.
  }
  const cal = cals ? calibrationAt(cals, page, at) : undefined;
  if (!cal || cal.pdfDistance <= 0 || cal.realDistance <= 0) return { x: 1, y: 1 }; // uncalibrated → treat units as points
  const x = (cal.pdfDistance * unitInches) / toInches(cal.realDistance, cal.unit);
  const y =
    cal.yScale && cal.yScale.pdfDistance > 0 && cal.yScale.realDistance > 0
      ? (cal.yScale.pdfDistance * unitInches) / toInches(cal.yScale.realDistance, cal.yScale.unit)
      : x;
  return { x, y };
}

export interface MeasurementResult {
  kind: "length" | "area" | "volume" | "count" | "angle" | "radius";
  /** primary value in real-world base unit (inches for length, sq-in area, cu-in volume, degrees) */
  value: number;
  perimeterInches?: number; // for area/volume measurements
  areaSqInches?: number; // net area for volume measurements
  wallAreaSqInches?: number; // length or perimeter * wall height (m.depth)
  calibrated: boolean;
}

/** The unit a volume/wall markup's `depth` is entered in (ft-in falls back to whole feet). */
export function depthUnit(prefs?: Preferences): LengthUnit {
  const u = prefs?.defaultUnit ?? "ft";
  return u === "ft-in" ? "ft" : u;
}

/** Compute the measurement for a markup using the calibration that applies (supports cutouts, curves, slope/pitch, wall area, grouped count). */
export function computeMeasurement(m: Markup, cals: Calibration[], prefs?: Preferences): MeasurementResult | null {
  const cal = calibrationForMarkup(cals, m);
  const sf = slopeFactor(m.slope, m.slopeMode);
  const depthIn = m.depth && m.depth > 0 ? toInches(m.depth, depthUnit(prefs)) : 0;

  switch (m.type) {
    case "measure-length":
    case "measure-polylength":
    case "measure-perimeter":
    case "dimension": {
      // 3-point witness-line dimension only measures p0 -> p1 (p2 is the offset handle)
      const geomPts = m.type === "dimension" && m.points.length >= 2 ? [m.points[0], m.points[1]] : m.points;
      const closed = m.type === "measure-perimeter";
      const len = polylineToRealInches(geomPts, closed, cal, m.curves) * sf;
      return {
        kind: "length",
        value: len,
        wallAreaSqInches: depthIn > 0 ? len * depthIn : undefined,
        calibrated: !!cal,
      };
    }
    case "measure-area":
    case "dynamic-fill": {
      const areaSqIn = areaToRealSqInches(m.points, cal, m.curves, m.cutouts) * sf;
      let perim = polylineToRealInches(m.points, true, cal, m.curves);
      if (m.cutouts) {
        for (const h of m.cutouts) perim += polylineToRealInches(h, true, cal);
      }
      perim *= sf;
      return {
        kind: "area",
        value: areaSqIn,
        perimeterInches: perim,
        wallAreaSqInches: depthIn > 0 ? perim * depthIn : undefined,
        calibrated: !!cal,
      };
    }
    case "measure-volume": {
      const areaSqIn = areaToRealSqInches(m.points, cal, m.curves, m.cutouts) * sf;
      let perim = polylineToRealInches(m.points, true, cal, m.curves);
      if (m.cutouts) {
        for (const h of m.cutouts) perim += polylineToRealInches(h, true, cal);
      }
      return {
        kind: "volume",
        value: areaSqIn * depthIn,
        areaSqInches: areaSqIn,
        perimeterInches: perim * sf,
        wallAreaSqInches: depthIn > 0 ? perim * sf * depthIn : undefined,
        calibrated: !!cal,
      };
    }
    case "measure-count":
      // A single 1-point Count markup is ALWAYS quantity 1 (its `countIndex` is only its display
      // badge number, so splitting a 3-item count into 3 individual marks #1, #2, #3 sums to 3, NOT 6!).
      return { kind: "count", value: Math.max(1, m.points.length), calibrated: true };
    case "measure-angle": {
      if (m.points.length < 3) return null;
      return { kind: "angle", value: angleAt(m.points[0], m.points[1], m.points[2]), calibrated: true };
    }
    case "measure-radius": {
      if (m.points.length < 2) return null;
      const rx = Math.abs(m.points[1].x - m.points[0].x) / 2;
      const ry = Math.abs(m.points[1].y - m.points[0].y) / 2;
      return {
        kind: "radius",
        value: Math.max(rx * realInchesPerPtX(cal), ry * realInchesPerPtY(cal)),
        calibrated: !!cal,
      };
    }
    default:
      return null;
  }
}

/** Format a length given in real-world inches per preferences (and optional per-scale precision). */
export function formatLength(
  inches: number,
  prefs: Preferences,
  cal?: Pick<Calibration, "precision" | "fractionPrecision">,
): string {
  const u = prefs.defaultUnit;
  if (u === "ft-in") return formatFtIn(inches, cal?.fractionPrecision ?? prefs.fractionPrecision);
  const v = fromInches(inches, u);
  const sym = u === "in" ? '"' : u === "ft" ? "'" : u;
  const dp = cal?.precision ?? prefs.precision;
  return `${v.toFixed(dp)}${sym === "'" || sym === '"' ? sym : " " + sym}`;
}

/** Format inches as fractional feet-inches: 5'-3 1/2" */
export function formatFtIn(inches: number, denom = 8): string {
  const neg = inches < 0;
  const abs = Math.abs(inches);
  const ft = Math.floor(abs / 12);
  let rem = abs - ft * 12;
  let whole = Math.floor(rem);
  let frac = rem - whole;
  let num = Math.round(frac * denom);
  if (num === denom) {
    whole += 1;
    num = 0;
  }
  if (whole === 12) {
    return `${neg ? "-" : ""}${ft + 1}'-0"`;
  }
  const fracStr = num > 0 ? ` ${reduce(num, denom)}` : "";
  return `${neg ? "-" : ""}${ft}'-${whole}${fracStr}"`;
}

function reduce(num: number, den: number): string {
  let g = gcd(num, den);
  return `${num / g}/${den / g}`;
}
function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** Square inches contained in one unit of each area unit. */
const SQ_IN_PER: Record<AreaUnit, number> = {
  mm2: (1 / 25.4) ** 2,
  cm2: (10 / 25.4) ** 2,
  m2: (1000 / 25.4) ** 2,
  ha: (1000 / 25.4) ** 2 * 10000,
  in2: 1,
  ft2: 144,
  yd2: 1296,
  acre: 6272640,
};

/** Cubic inches contained in one unit of each volume unit. */
const CU_IN_PER: Record<VolumeUnit, number> = {
  mm3: (1 / 25.4) ** 3,
  cm3: (10 / 25.4) ** 3,
  m3: (1000 / 25.4) ** 3,
  l: (100 / 25.4) ** 3, // 1 litre = 1000 cm³
  in3: 1,
  ft3: 1728,
  yd3: 46656,
};

/** Format an area given in square inches, using the area unit from preferences. */
export function formatArea(sqInches: number, prefs: Preferences): string {
  const u = prefs.areaUnit ?? "m2";
  const label = AREA_UNITS.find((a) => a.id === u)?.label ?? u;
  const v = sqInches / SQ_IN_PER[u];
  return `${v.toFixed(prefs.areaPrecision ?? prefs.precision)} ${label}`;
}

/** Format a volume given in cubic inches, using the volume unit from preferences. */
export function formatVolume(cuInches: number, prefs: Preferences): string {
  const u = prefs.volumeUnit ?? "m3";
  const label = VOLUME_UNITS.find((a) => a.id === u)?.label ?? u;
  const v = cuInches / CU_IN_PER[u];
  return `${v.toFixed(prefs.volumePrecision ?? prefs.precision)} ${label}`;
}

/** Format an angle given in degrees, in whichever angle unit is selected. */
export function formatAngle(degrees: number, prefs: Preferences): string {
  const dp = prefs.anglePrecision ?? 1;
  if ((prefs.angleUnit ?? "deg") === "rad") return `${((degrees * Math.PI) / 180).toFixed(Math.max(dp, 3))} rad`;
  return `${degrees.toFixed(dp)}°`;
}

/** Human-readable label for a measurement markup. */
export function measurementLabel(m: Markup, cals: Calibration[], prefs: Preferences): string {
  const r = computeMeasurement(m, cals, prefs);
  if (!r) return "";
  const cal = calibrationForMarkup(cals, m);
  // Without a page scale the "real" values are just raw points, so report them
  // as points rather than dressing them up in a unit they are not in.
  switch (r.kind) {
    case "length":
      return r.calibrated ? formatLength(r.value, prefs, cal) : `${r.value.toFixed(1)} pt (no scale)`;
    case "area":
      return r.calibrated ? formatArea(r.value, prefs) : `${r.value.toFixed(0)} pt² (no scale)`;
    case "volume":
      return r.calibrated ? formatVolume(r.value, prefs) : `${r.value.toFixed(0)} pt³ (no scale)`;
    case "count":
      return `#${m.points.length > 1 ? m.points.length : (m.countIndex ?? 1)}`;
    case "angle":
      return formatAngle(r.value, prefs);
    case "radius":
      return r.calibrated ? `R ${formatLength(r.value, prefs, cal)}` : `R ${r.value.toFixed(1)} pt (no scale)`;
  }
}

/**
 * Page-space (1:1) reporting. These deliberately ignore the drawing scale: they
 * describe where things sit on the sheet, which is what an exported coordinate
 * list has to mean for another program to place it. ft-in is a display format,
 * so page coordinates fall back to plain inches.
 */
export function pageUnit(prefs?: Preferences): LengthUnit {
  const u = prefs?.defaultUnit ?? "mm";
  return u === "ft-in" ? "in" : u;
}

function pageDecimals(u: LengthUnit): number {
  return u === "mm" ? 1 : u === "cm" ? 2 : u === "m" ? 3 : 2;
}

/** A length in PDF points as a page-space number in the preference unit. */
export function pageLength(pts: number, prefs?: Preferences): number {
  return fromInches(pts / 72, pageUnit(prefs));
}

/** "(x, y); (x, y); …" in page space — the coordinate list for export. */
export function formatPagePoints(pts: Point[], prefs?: Preferences): string {
  const u = pageUnit(prefs);
  const dp = pageDecimals(u);
  return pts.map((p) => `(${pageLength(p.x, prefs).toFixed(dp)}, ${pageLength(p.y, prefs).toFixed(dp)})`).join("; ");
}

/** An area in square PDF points, as a page-space number in the preference unit². */
export function pageArea(sqPts: number, prefs?: Preferences): number {
  const perPt = fromInches(1 / 72, pageUnit(prefs)); // unit per point
  return sqPts * perPt * perPt;
}

export function formatPageArea(sqPts: number, prefs?: Preferences): string {
  const u = pageUnit(prefs);
  const dp = u === "m" ? 4 : u === "mm" ? 0 : 2;
  return `${pageArea(sqPts, prefs).toFixed(dp)} ${u}²`;
}

/** PDF points in one millimetre of paper. */
const PT_PER_MM = 72 / 25.4;

export type ScalePresetGroup = "Architectural" | "Engineering" | "Metric";

export interface BuiltinScalePreset {
  label: string;
  realDistance: number;
  unit: LengthUnit;
  pdfDistance: number;
  group: ScalePresetGroup;
  /** Suggested display unit for this preset family (e.g. `ft-in` for architectural). */
  displayUnit: LengthUnit;
}

/**
 * Standard scale presets. `pdfDistance` is always in PDF points — 72 points is
 * one inch of paper, PT_PER_MM points is one millimetre. A metric 1:R scale is
 * "1 mm of paper represents R mm of the real world", so it must be written as
 * pdfDistance: PT_PER_MM / realDistance: R — writing pdfDistance: 1 there would
 * mean one *point* of paper and draw everything 2.83x too small.
 *
 * NOTE: The original 28 entries keep indices 0..27 so saved `sketchScale`
 * preset indices in user settings continue to point to the exact same scale.
 * Use `GROUPED_SCALE_PRESETS` for ordered UI menus.
 */
export const SCALE_PRESETS: BuiltinScalePreset[] = [
  // Original 0..7: Architectural
  { label: '1/8" = 1\'-0"', pdfDistance: 72 / 8, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '1/4" = 1\'-0"', pdfDistance: 72 / 4, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '3/8" = 1\'-0"', pdfDistance: (72 * 3) / 8, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '1/2" = 1\'-0"', pdfDistance: 72 / 2, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '3/4" = 1\'-0"', pdfDistance: (72 * 3) / 4, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '1" = 1\'-0"', pdfDistance: 72, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '1 1/2" = 1\'-0"', pdfDistance: 72 * 1.5, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '3" = 1\'-0"', pdfDistance: 72 * 3, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  // Original 8..21: Metric
  { label: "1:1", pdfDistance: PT_PER_MM, realDistance: 1, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:2", pdfDistance: PT_PER_MM, realDistance: 2, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:5", pdfDistance: PT_PER_MM, realDistance: 5, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:10", pdfDistance: PT_PER_MM, realDistance: 10, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:20", pdfDistance: PT_PER_MM, realDistance: 20, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:25", pdfDistance: PT_PER_MM, realDistance: 25, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:50", pdfDistance: PT_PER_MM, realDistance: 50, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:100", pdfDistance: PT_PER_MM, realDistance: 100, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:200", pdfDistance: PT_PER_MM, realDistance: 200, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:250", pdfDistance: PT_PER_MM, realDistance: 250, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:500", pdfDistance: PT_PER_MM, realDistance: 500, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:1000", pdfDistance: PT_PER_MM, realDistance: 1000, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:1250", pdfDistance: PT_PER_MM, realDistance: 1250, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:2500", pdfDistance: PT_PER_MM, realDistance: 2500, unit: "mm", group: "Metric", displayUnit: "mm" },
  // Original 22..27: Engineering
  { label: '1" = 10\'', pdfDistance: 72, realDistance: 10, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 20\'', pdfDistance: 72, realDistance: 20, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 30\'', pdfDistance: 72, realDistance: 30, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 40\'', pdfDistance: 72, realDistance: 40, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 50\'', pdfDistance: 72, realDistance: 50, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 100\'', pdfDistance: 72, realDistance: 100, unit: "ft", group: "Engineering", displayUnit: "ft" },
  // Appended AEC PDF standard presets (indices 28+)
  { label: '1/32" = 1\'-0"', pdfDistance: 72 / 32, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '1/16" = 1\'-0"', pdfDistance: 72 / 16, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '3/32" = 1\'-0"', pdfDistance: (72 * 3) / 32, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '3/16" = 1\'-0"', pdfDistance: (72 * 3) / 16, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '6" = 1\'-0"', pdfDistance: 72 * 6, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '12" = 1\'-0"', pdfDistance: 72 * 12, realDistance: 1, unit: "ft", group: "Architectural", displayUnit: "ft-in" },
  { label: '1" = 60\'', pdfDistance: 72, realDistance: 60, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 200\'', pdfDistance: 72, realDistance: 200, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 400\'', pdfDistance: 72, realDistance: 400, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 500\'', pdfDistance: 72, realDistance: 500, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: '1" = 1000\'', pdfDistance: 72, realDistance: 1000, unit: "ft", group: "Engineering", displayUnit: "ft" },
  { label: "1:75", pdfDistance: PT_PER_MM, realDistance: 75, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:125", pdfDistance: PT_PER_MM, realDistance: 125, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:150", pdfDistance: PT_PER_MM, realDistance: 150, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:750", pdfDistance: PT_PER_MM, realDistance: 750, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:2000", pdfDistance: PT_PER_MM, realDistance: 2000, unit: "mm", group: "Metric", displayUnit: "mm" },
  { label: "1:5000", pdfDistance: PT_PER_MM, realDistance: 5000, unit: "mm", group: "Metric", displayUnit: "mm" },
];

/** Built-in presets grouped with Metric first, preserving each entry's index into `SCALE_PRESETS`. */
export const GROUPED_SCALE_PRESETS: { group: ScalePresetGroup; items: { index: number; preset: BuiltinScalePreset }[] }[] = (
  ["Metric", "Architectural", "Engineering"] as ScalePresetGroup[]
).map((group) => ({
  group,
  items: SCALE_PRESETS.map((preset, index) => ({ index, preset }))
    .filter((x) => x.preset.group === group)
    .sort((a, b) => {
      // Architectural sorts small-to-large paper fraction (1/32" up to 12");
      // Engineering & Metric sort small-to-large denominator (1"=10' to 1"=1000', 1:1 to 1:5000).
      if (group === "Architectural") return a.preset.pdfDistance - b.preset.pdfDistance;
      return a.preset.realDistance - b.preset.realDistance;
    }),
}));
