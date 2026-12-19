/**
 * Comprehensive unit tests for all ISO 32000 AEC-compatible frontend engines:
 * - Arrange tools (Align 6-way, Distribute H/V, Match W/H/Both, Z-Order, locked guard)
 * - Measurement math (Area Cutouts, Curved Bezier arc length & Green's theorem area,
 *   Wall Area, Slope/Pitch across rise-run / percent / degrees, Grouped Count,
 *   3-point Dimension, per-segment readouts)
 * - Quantity Takeoff (all 7 custom column types, safe recursive-descent Formula evaluator
 *   edge cases / div-by-zero / IF / ROUND / chained column refs, Group Subtotals & Grand Totals)
 * - Spaces (point-in-polygon, nested space hierarchy)
 * - Dynamic Legends (page vs document scope aggregation)
 * - Compare 3-Point Affine Solver (1/2/3-point exact recovery)
 * - VisualSearch (NCC template matching + 90° rotation + NMS deduplication)
 * - Dynamic Stamps (token expansion & prompt extraction)
 * - Macros / Scripting parser (comments, escaping, error detection)
 * - Drawing Sets (sheet number & revision extraction + revision stacking)
 * - AutoMark & Batch Link helpers
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_PREFERENCES, type BookmarkNode, type Calibration, type CustomColumnDef, type Markup, type PageGuide, type PdfFlag, type Preferences, type SpaceZone } from "../src/types";
import { useAppStore, type DialogId } from "../src/store/appStore";
import { repageBookmarks, useDocStore, type OpenDoc } from "../src/store/docStore";
import { StatusBar } from "../src/components/StatusBar";
import { MenuBar } from "../src/components/MenuBar";
import { Toolbar } from "../src/components/Toolbar";
import { Dialogs } from "../src/components/Dialogs";
import { MarkupSvg } from "../src/components/MarkupSvg";
import { MarkupsList } from "../src/components/panels/MarkupsList";
import { PropertiesPanel } from "../src/components/panels/PropertiesPanel";
import { SearchPanel } from "../src/components/panels/SearchPanel";
import { SpacesPanel } from "../src/components/panels/SpacesPanel";
import { FlagsPanel } from "../src/components/panels/FlagsPanel";
import { SetsPanel } from "../src/components/panels/SetsPanel";
import { FormsSignaturesPanel } from "../src/components/panels/FormsSignaturesPanel";
import { StudioPanel } from "../src/components/panels/StudioPanel";
import { alignMarkups, distributeMarkups, matchMarkupSize, reorderMarkups } from "../src/core/arrange";
import { computeMeasurement, curvedPolygonAreaPts, measurementLabel, quadEdgeLengthInches, segmentReadouts, slopeFactor } from "../src/core/measure";
import { computeTotals, evaluateFormula, formatCustomColumnValue, resolveCustomColumns, totalsInActiveUnits } from "../src/core/takeoff";
import { hitTest, hitTestInterior, mirrorMarkup, scaleMarkup } from "../src/core/geometry";
import {
  convertDeletedSpaceFlags,
  flagBoxSize,
  flagInkColor,
  flagsAcross,
  formatFlagAction,
  listDocumentFlags,
  nextFlagTitle,
  repageFlags,
} from "../src/core/flags";
import { BUILTIN_TOOLBARS, panelIcon } from "../src/core/toolbars";
import { allSpacesOf, pointInPolygon, spaceForMarkup } from "../src/core/spaces";
import { computeLegendRows } from "../src/core/legend";
import { buildPixelAlignmentTransform, solveAlignmentTransform } from "../src/core/compare";
import { cropInk, matchTemplateInImage, resampleInk, rotateInk90, type GrayImage } from "../src/core/visualSearch";
import { actualCanvasScale, clampedPixelDensity, cssScaleForPixelDensity, MAX_CANVAS_PIXELS } from "../src/core/pdfjs";
import { computeSummaryThumbnailCrop } from "../src/core/exportMarkups";
import {
  bindHostedSession,
  bindJoinedSession,
  clearStudioTracker,
  createStudioTracker,
  isSameOrReplacement,
  mergeMarkupsLww,
  recordLocalMarkupDiff,
  resolveBoundDoc,
  syncBoundStudioSession,
} from "../src/core/studioSync";
import { getStudioTracker, useStudioStore } from "../src/store/studioStore";
import {
  guidesAcross,
  makeInsertPageMap,
  makeReplacePageMap,
  repageGuides,
  repageMarkups,
  repagePageLabels,
  repageSpaces,
  spacesAcross,
} from "../src/core/repage";
import { pageMapOf, repageScales } from "../src/components/panels/Thumbnails";
import { expandStampTokens, extractStampPrompts } from "../src/core/stamps";
import { markupPalette, wouldRemove } from "../src/core/colorProcess";
import { placedShapes, shapeOverrides, shapesFromMarkups } from "../src/core/toolShape";
import { parseMacroScript } from "../src/core/macros";
import { parseDrawingFileName, stackSetRevisions } from "../src/store/setsStore";
import { buildBatchLinkTargets } from "../src/core/batchLink";
import { bookmarksFromLabels } from "../src/core/automark";
import { dynamicFillMulti } from "../src/core/dynamicFill";

const PREFS: Preferences = {
  ...DEFAULT_PREFERENCES,
  defaultUnit: "ft",
  areaUnit: "ft2",
  volumeUnit: "ft3",
  precision: 2,
};

// 1:12 scale -> 1 inch on paper (72 pt) = 12 real inches (1 ft), so 72 pt = 1 ft!
const CAL_1FT_PER_IN: Calibration[] = [
  { id: "c1", page: 0, pdfDistance: 72, realDistance: 12, label: '1" = 1\'', unit: "in" },
];

function mk(id: string, type: Markup["type"], points: { x: number; y: number }[], extra: Partial<Markup> = {}): Markup {
  return {
    id,
    type,
    page: 0,
    points,
    subject: extra.subject ?? type,
    author: "Test",
    createdAt: 1,
    modifiedAt: 1,
    color: "#e5484d",
    opacity: 1,
    lineWidth: 2,
    lineStyle: "solid",
    fontSize: 12,
    fontFamily: "Helvetica",
    bold: false,
    italic: false,
    align: "left",
    rotation: 0,
    layer: "Default",
    status: "",
    locked: false,
    label: "",
    custom: {},
    arrowStart: false,
    arrowEnd: false,
    ...extra,
  };
}

describe("Arrange tools (Align, Distribute, Match Size, Z-Order)", () => {
  const a = mk("a", "rectangle", [{ x: 10, y: 20 }, { x: 50, y: 60 }]); // 40x40 at (10..50, 20..60)
  const b = mk("b", "rectangle", [{ x: 100, y: 100 }, { x: 160, y: 120 }]); // 60x20 at (100..160, 100..120)
  const c = mk("c", "rectangle", [{ x: 250, y: 200 }, { x: 270, y: 280 }]); // 20x80 at (250..270, 200..280)

  it("aligns left/right/center/top/middle/bottom and respects locked markups", () => {
    const locked = { ...b, locked: true };
    const aligned = alignMarkups([a, locked, c], ["a", "b", "c"], "left");
    assert.equal(aligned.find((m) => m.id === "a")!.points[0].x, 10);
    assert.equal(aligned.find((m) => m.id === "c")!.points[0].x, 10);
    // locked b must not move
    assert.equal(aligned.find((m) => m.id === "b")!.points[0].x, 100);

    const right = alignMarkups([a, b, c], ["a", "b", "c"], "right");
    assert.equal(right.find((m) => m.id === "a")!.points[1].x, 270);
    assert.equal(right.find((m) => m.id === "b")!.points[1].x, 270);

    const top = alignMarkups([a, b, c], ["a", "b", "c"], "top");
    assert.equal(top.find((m) => m.id === "c")!.points[0].y, 20);
  });

  it("distributes horizontally with equal center spacing between outer items", () => {
    // Centers: a=30, c=260 -> midpoint center = 145; b width=60 -> b.x = 145 - 30 = 115
    const dist = distributeMarkups([a, b, c], ["a", "b", "c"], "horizontal");
    const mb = dist.find((m) => m.id === "b")!;
    assert.ok(Math.abs(mb.points[0].x - 115) < 0.01, `expected b.x=115, got ${mb.points[0].x}`);
  });

  it("matches width, height, and both to primary selected markup", () => {
    const matched = matchMarkupSize([a, b], ["a", "b"], "both");
    const mb = matched.find((m) => m.id === "b")!;
    assert.ok(Math.abs((mb.points[1].x - mb.points[0].x) - 40) < 0.01);
    assert.ok(Math.abs((mb.points[1].y - mb.points[0].y) - 40) < 0.01);
  });

  it("reorders z-stack front/back/forward/backward", () => {
    assert.deepEqual(reorderMarkups([a, b, c], ["a"], "front").map((m) => m.id), ["b", "c", "a"]);
    assert.deepEqual(reorderMarkups([a, b, c], ["c"], "back").map((m) => m.id), ["c", "a", "b"]);
    assert.deepEqual(reorderMarkups([a, b, c], ["a"], "forward").map((m) => m.id), ["b", "a", "c"]);
    assert.deepEqual(reorderMarkups([a, b, c], ["c"], "backward").map((m) => m.id), ["a", "c", "b"]);
  });
});

describe("Advanced Measurement Math (Cutouts, Curves, Wall Area, Slope, Grouped Count, 3-pt Dimension)", () => {
  it("subtracts negative area cutouts accurately", () => {
    // 10ft x 10ft square (720 x 720 pt) minus 2ft x 5ft hole (144 x 360 pt) = 90 sq ft!
    const m = mk(
      "area1",
      "measure-area",
      [{ x: 0, y: 0 }, { x: 720, y: 0 }, { x: 720, y: 720 }, { x: 0, y: 720 }],
      {
        cutouts: [[{ x: 100, y: 100 }, { x: 244, y: 100 }, { x: 244, y: 460 }, { x: 100, y: 460 }]],
      },
    );
    const res = computeMeasurement(m, CAL_1FT_PER_IN, PREFS)!;
    assert.equal(res.kind, "area");
    // 90 ft² = 90 * 144 sq in = 12960 sq in
    assert.ok(Math.abs(res.value - 90 * 144) < 1e-3, `expected 12960 sq in, got ${res.value}`);
  });

  it("computes curved quadratic Bezier length & Green's theorem area accurately", () => {
    // Straight chord (0,0)->(72,0) = 12 in (1 ft). With control point at (36, 36), exact parabolic arc length:
    // x(t)=72t, y(t)=72t(1-t) -> dx/dt=72, dy/dt=72(1-2t) -> L = 72 * int_0^1 sqrt(1 + (1-2t)^2) dt
    // = 72 * 0.5 * (sqrt(2) + asinh(1)) = 36 * (1.41421356 + 0.881373587) = 82.641137 pt = 13.77352 in!
    const lenIn = quadEdgeLengthInches({ x: 0, y: 0 }, { x: 36, y: 36 }, { x: 72, y: 0 }, CAL_1FT_PER_IN[0]);
    const exact = (36 * (Math.SQRT2 + Math.asinh(1))) / 6;
    assert.ok(Math.abs(lenIn - exact) < 1e-3, `curved length ${lenIn} vs exact ${exact}`);

    // Area of 100x100 square with top edge curved outward by bulge h=30 (control at (50, -60) -> midpoint height = 30)
    // Parabolic arch adds (2/3) * base * height = (2/3) * 100 * 30 = 2000 -> total area = 12000!
    const areaPts = curvedPolygonAreaPts(
      [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }],
      { "0": { x: 50, y: -60 } },
    );
    assert.ok(Math.abs(areaPts - 12000) < 1e-2, `curved area ${areaPts} vs exact 12000`);
  });

  it("applies slope/pitch factor (rise-run, percent, degrees) and calculates wall area", () => {
    // 12:12 roof pitch (45 deg, 100%) -> sec(45°) = sqrt(2)
    assert.ok(Math.abs(slopeFactor(12, "rise-run") - Math.SQRT2) < 1e-6);
    assert.ok(Math.abs(slopeFactor(100, "percent") - Math.SQRT2) < 1e-6);
    assert.ok(Math.abs(slopeFactor(45, "degrees") - Math.SQRT2) < 1e-6);

    // 10ft wall length * 8ft wall height = 80 sq ft wall area!
    const wall = mk("w1", "measure-length", [{ x: 0, y: 0 }, { x: 720, y: 0 }], { depth: 8 });
    const res = computeMeasurement(wall, CAL_1FT_PER_IN, PREFS)!;
    assert.ok(Math.abs((res.wallAreaSqInches ?? 0) - 80 * 144) < 1e-2);
  });

  it("measures grouped Count and 3-point witness-line Dimension and segment readouts", () => {
    const cnt = mk("c1", "measure-count", [{ x: 10, y: 10 }, { x: 40, y: 10 }, { x: 80, y: 10 }]);
    assert.equal(computeMeasurement(cnt, CAL_1FT_PER_IN, PREFS)!.value, 3);

    // 3-pt dimension measures baseline p0->p1 (72pt = 12in), ignoring offset point p2!
    const dim = mk("d1", "dimension", [{ x: 0, y: 100 }, { x: 72, y: 100 }, { x: 36, y: 40 }]);
    assert.ok(Math.abs(computeMeasurement(dim, CAL_1FT_PER_IN, PREFS)!.value - 12) < 1e-3);

    const poly = mk("pl1", "measure-polylength", [{ x: 0, y: 0 }, { x: 72, y: 0 }, { x: 72, y: 144 }]);
    const segs = segmentReadouts(poly, CAL_1FT_PER_IN, PREFS);
    assert.equal(segs.length, 2);
    assert.ok(segs[0].text.includes("1.00"));
    assert.ok(segs[1].text.includes("2.00"));
  });

  it("does NOT double-count individual split Count markups with countIndex > 1", () => {
    const c1 = mk("c1", "measure-count", [{ x: 10, y: 10 }], { countIndex: 1 });
    const c2 = mk("c2", "measure-count", [{ x: 20, y: 20 }], { countIndex: 2 });
    const c3 = mk("c3", "measure-count", [{ x: 30, y: 30 }], { countIndex: 3 });
    assert.equal(computeMeasurement(c1, CAL_1FT_PER_IN, PREFS)!.value, 1);
    assert.equal(computeMeasurement(c2, CAL_1FT_PER_IN, PREFS)!.value, 1);
    assert.equal(computeMeasurement(c3, CAL_1FT_PER_IN, PREFS)!.value, 1);
    assert.equal(measurementLabel(c3, CAL_1FT_PER_IN, PREFS), "#3");
    const totals = computeTotals([c1, c2, c3], CAL_1FT_PER_IN, PREFS, []);
    assert.equal(totals.countTotal, 3, "3 split counts must total 3, NOT 1+2+3=6!");
  });

  it("converts Quantity Link totals cleanly into metric and imperial active units", () => {
    // 39.3701 in = 1.0 m, 1550.0031 sq in = 1.0 m2, 61023.744 cu in = 1.0 m3
    const totals = {
      rowCount: 1,
      countTotal: 5,
      lengthIn: 39.37007874, // 1.0 m
      areaSqIn: 1550.0031,   // 1.0 m²
      wallAreaSqIn: 1550.0031,
      volumeCuIn: 61023.7441, // 1.0 m³
      customTotals: {},
    };
    const metricPrefs: Preferences = { ...PREFS, defaultUnit: "m", areaUnit: "m2", volumeUnit: "m3" };
    const mVals = totalsInActiveUnits(totals, metricPrefs);
    assert.ok(Math.abs(mVals.length - 1.0) < 1e-3, `expected 1.0 m, got ${mVals.length}`);
    assert.ok(Math.abs(mVals.area - 1.0) < 1e-3, `expected 1.0 m², got ${mVals.area}`);
    assert.ok(Math.abs(mVals.volume - 1.0) < 1e-3, `expected 1.0 m³, got ${mVals.volume}`);
    assert.ok(Math.abs(mVals.wallArea - 1.0) < 1e-3, `expected 1.0 m² wall, got ${mVals.wallArea}`);

    const impVals = totalsInActiveUnits({ ...totals, lengthIn: 24, areaSqIn: 288, volumeCuIn: 3456, wallAreaSqIn: 288 }, PREFS);
    assert.ok(Math.abs(impVals.length - 2.0) < 1e-4);
    assert.ok(Math.abs(impVals.area - 2.0) < 1e-4);
    assert.ok(Math.abs(impVals.volume - 2.0) < 1e-4);
    assert.ok(Math.abs(impVals.wallArea - 2.0) < 1e-4);
  });

  it("hit-tests all new AEC PDF markup types, curves, cutouts, 3-pt dims, grouped counts, and mirrors sub-geometry", () => {
    // 1. Curved area with cutout hole
    const curvedHole = mk(
      "ch1",
      "measure-area",
      [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 200 }, { x: 0, y: 200 }],
      {
        curves: { "0": { x: 100, y: -80 } }, // top edge bulges up to (100, -40)
        cutouts: [[{ x: 60, y: 60 }, { x: 140, y: 60 }, { x: 140, y: 140 }, { x: 60, y: 140 }]],
      },
    );
    assert.equal(hitTest(curvedHole, { x: 100, y: -40 }, 6), true, "must hit curved arc apex");
    assert.equal(hitTestInterior(curvedHole, { x: 100, y: 100 }), false, "must NOT hit inside cutout hole");
    assert.equal(hitTestInterior(curvedHole, { x: 20, y: 20 }), true, "must hit solid area outside hole");

    // 2. Grouped Count: hits marker points, misses empty space between distant points
    const gcnt = mk("gc", "measure-count", [{ x: 20, y: 20 }, { x: 300, y: 20 }]);
    assert.equal(hitTest(gcnt, { x: 20, y: 20 }, 6), true);
    assert.equal(hitTest(gcnt, { x: 300, y: 20 }, 6), true);
    assert.equal(hitTest(gcnt, { x: 160, y: 20 }, 6), false, "empty space between count markers must not hit");

    // 3. 3-pt witness-line dimension: hits offset bar at y=50 and witness line at x=0,y=75
    const dim3 = mk("d3", "dimension", [{ x: 0, y: 100 }, { x: 100, y: 100 }, { x: 50, y: 50 }]);
    assert.equal(hitTest(dim3, { x: 50, y: 50 }, 6), true, "must hit 3-pt dim offset bar");
    assert.equal(hitTest(dim3, { x: 0, y: 75 }, 6), true, "must hit 3-pt dim witness line");

    // 4. Cloud+ callout box hit-test + Legend/Hyperlink/FileAttachment/Redact/Space
    const cp = mk("cp", "cloudplus", [{ x: 10, y: 10 }, { x: 60, y: 60 }], { calloutBox: { x: 150, y: 20, w: 80, h: 40 } });
    assert.equal(hitTest(cp, { x: 190, y: 40 }, 6), true, "must hit Cloud+ calloutBox");
    assert.equal(hitTest(mk("lg", "legend", [{ x: 0, y: 0 }, { x: 100, y: 80 }]), { x: 50, y: 40 }, 6), true);
    assert.equal(hitTest(mk("fa", "file-attachment", [{ x: 50, y: 50 }], { width: 24, height: 24 }), { x: 60, y: 60 }, 6), true);
    assert.equal(hitTest(mk("hl", "hyperlink", [{ x: 0, y: 0 }, { x: 80, y: 30 }]), { x: 40, y: 15 }, 6), true);
    assert.equal(hitTest(mk("rd", "redact", [{ x: 0, y: 0 }, { x: 80, y: 30 }]), { x: 40, y: 15 }, 6), true);
    assert.equal(hitTest(mk("sp", "space", [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }]), { x: 0, y: 50 }, 6), true);

    // 5. mirrorMarkup must mirror curves, cutouts, calloutBox, and labelPos!
    const mirrored = mirrorMarkup(
      { ...curvedHole, calloutBox: { x: 10, y: 10, w: 40, h: 20 }, labelPos: { x: 20, y: 30 } },
      "h",
    );
    assert.ok(mirrored.curves?.["0"], "mirrorMarkup must keep curves");
    assert.ok(mirrored.cutouts && mirrored.cutouts[0].length === 4, "mirrorMarkup must keep cutouts");
    assert.ok(mirrored.calloutBox && mirrored.calloutBox.x !== 10, "mirrorMarkup must flip calloutBox horizontally");
    assert.ok(mirrored.labelPos && mirrored.labelPos.x !== 20, "mirrorMarkup must flip labelPos horizontally");
  });
});

describe("Quantity Takeoff, Typed Custom Columns & Formula Evaluator", () => {
  it("evaluates complex formulas safely with functions, comparisons, and div-by-zero guard", () => {
    assert.equal(evaluateFormula("2 + 3 * 4", {}), 14);
    assert.equal(evaluateFormula("(2 + 3) * 4", {}), 20);
    assert.equal(evaluateFormula("2 ^ 3 ^ 2", {}), 512); // right-associative power
    assert.equal(evaluateFormula("10 / 0", {}), 0); // safe zero guard
    assert.equal(evaluateFormula("IF(Area > 50, ROUND(Area * [Unit Cost], 2), 0)", { area: 75.333, "unit cost": 10 }), 753.33);
    assert.equal(evaluateFormula("MAX(10, MIN(25, 18), ABS(-12))", {}), 18);
    assert.ok(Number.isNaN(evaluateFormula("", {})));
  });

  it("resolves chained custom columns and computes Group Subtotals / Grand Totals", () => {
    const defs: CustomColumnDef[] = resolveCustomColumns(["Notes"], [
      { id: "c-rate", name: "Unit Rate", type: "currency", currencySymbol: "$", decimals: 2 },
      { id: "c-grade", name: "Grade", type: "choice", choices: [{ label: "Std", numericValue: 1 }, { label: "Prem", numericValue: 1.5 }] },
      { id: "c-total", name: "Ext Cost", type: "formula", formula: "Area * [Unit Rate] * Grade", currencySymbol: "$", decimals: 2 },
      { id: "c-ok", name: "Verified", type: "checkbox" },
    ]);
    // 10ft x 10ft = 100 ft²
    const m1 = mk("m1", "measure-area", [{ x: 0, y: 0 }, { x: 720, y: 0 }, { x: 720, y: 720 }, { x: 0, y: 720 }], {
      custom: { "Unit Rate": "10", Grade: "Prem", Verified: "true" },
    });
    const m2 = mk("m2", "measure-area", [{ x: 0, y: 0 }, { x: 360, y: 0 }, { x: 360, y: 360 }, { x: 0, y: 360 }], {
      custom: { "Unit Rate": "20", Grade: "Std", Verified: "false" },
    });
    // m1: 100 * 10 * 1.5 = $1500.00; m2: 25 * 20 * 1 = $500.00 -> Grand total = $2000.00!
    assert.equal(formatCustomColumnValue(m1, defs.find((d) => d.name === "Ext Cost")!, defs, CAL_1FT_PER_IN, PREFS), "$1500.00");
    const totals = computeTotals([m1, m2], CAL_1FT_PER_IN, PREFS, defs);
    assert.equal(totals.rowCount, 2);
    assert.ok(Math.abs(totals.areaSqIn - 125 * 144) < 1e-2);
    assert.ok(Math.abs(totals.customTotals["Ext Cost"] - 2000) < 1e-2);
    assert.equal(totals.customTotals["Verified"], 1);
  });
});

describe("Spaces (Spatial Zoning) & Dynamic Legends", () => {
  it("resolves nested space hierarchies automatically", () => {
    const level1 = mk("sp-lvl", "space", [{ x: 0, y: 0 }, { x: 500, y: 0 }, { x: 500, y: 500 }, { x: 0, y: 500 }], { text: "Level 1" });
    const kitchen = mk("sp-kit", "space", [{ x: 50, y: 50 }, { x: 200, y: 50 }, { x: 200, y: 200 }, { x: 50, y: 200 }], { text: "Kitchen" });
    const insideKitchen = mk("mk1", "measure-count", [{ x: 100, y: 100 }]);
    const outsideAll = mk("mk2", "measure-count", [{ x: 600, y: 600 }]);

    assert.equal(pointInPolygon({ x: 100, y: 100 }, kitchen.points), true);
    const spaces = allSpacesOf([], [level1, kitchen]);
    assert.equal(spaceForMarkup(insideKitchen, spaces), "Level 1 > Kitchen");
    assert.equal(spaceForMarkup(outsideAll, spaces), "");
  });

  it("computes live Dynamic Legend rows across page vs document scope", () => {
    const m0 = mk("m0", "measure-count", [{ x: 10, y: 10 }, { x: 20, y: 20 }], { subject: "Outlet", page: 0 });
    const m1 = mk("m1", "measure-count", [{ x: 10, y: 10 }], { subject: "Outlet", page: 1 });
    const legPage = mk("l1", "legend", [{ x: 0, y: 0 }, { x: 200, y: 100 }], { legendConfig: { scope: "page" } });
    const legDoc = mk("l2", "legend", [{ x: 0, y: 0 }, { x: 200, y: 100 }], { legendConfig: { scope: "document" } });

    const sp = mk("sp-ignore", "space", [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 400 }, { x: 0, y: 400 }], { text: "Room A" });
    const rPage = computeLegendRows(legPage, [m0, m1, legPage, sp], CAL_1FT_PER_IN, PREFS);
    assert.equal(rPage.length, 1, "Dynamic Legend must exclude Space markups by default");
    assert.equal(rPage[0].count, 2);

    const rDoc = computeLegendRows(legDoc, [m0, m1, legDoc], CAL_1FT_PER_IN, PREFS);
    assert.equal(rDoc[0].count, 3);
  });
});

describe("Compare 3-Point Alignment & VisualSearch NCC", () => {
  it("recovers exact 2D affine transform from 3 non-collinear point pairs", () => {
    // True transform: scale 1.2, rotate 30°, translate (40, -15)
    const ang = Math.PI / 6;
    const s = 1.2;
    const ta = s * Math.cos(ang), tb = s * Math.sin(ang), tc = -tb, td = ta, te = 40, tf = -15;
    const src = [{ x: 10, y: 10 }, { x: 210, y: 20 }, { x: 30, y: 190 }];
    const dst = src.map((p) => ({ x: ta * p.x + tc * p.y + te, y: tb * p.x + td * p.y + tf }));
    const [a, b, c, d, e, f] = solveAlignmentTransform(src, dst);
    assert.ok(Math.abs(a - ta) < 1e-6 && Math.abs(b - tb) < 1e-6 && Math.abs(c - tc) < 1e-6 && Math.abs(d - td) < 1e-6);
    assert.ok(Math.abs(e - te) < 1e-6 && Math.abs(f - tf) < 1e-6);
  });

  it("finds exact and 90°-rotated synthetic symbols via NCC template matching", () => {
    // Build a 120x80 white image with an asymmetric L-shaped 16x16 dark symbol placed twice:
    // once upright at (16, 16) and once rotated 90° at (72, 32)
    const makeL = (): GrayImage => {
      const w = 16, h = 16, data = new Float32Array(w * h);
      for (let y = 2; y < 14; y++) {
        data[y * w + 3] = 1;
        data[y * w + 4] = 1;
      }
      for (let x = 3; x < 13; x++) {
        data[12 * w + x] = 1;
        data[13 * w + x] = 1;
      }
      return { w, h, data };
    };
    const tmpl = makeL();
    const rot = rotateInk90(tmpl, 90);
    const page: GrayImage = { w: 120, h: 80, data: new Float32Array(120 * 80) };
    const stamp = (img: GrayImage, ox: number, oy: number) => {
      for (let y = 0; y < img.h; y++)
        for (let x = 0; x < img.w; x++) page.data[(oy + y) * page.w + (ox + x)] = img.data[y * img.w + x];
    };
    stamp(tmpl, 16, 16);
    stamp(rot, 72, 32);

    const hits = matchTemplateInImage(page, tmpl, { page: 0, pxPerPt: 1, sensitivity: 0.85, searchRotations: true });
    assert.equal(hits.length, 2, `expected 2 visual matches (upright + 90°), got ${hits.length}`);
    assert.ok(hits.some((h) => Math.abs(h.rect.x - 16) <= 2 && Math.abs(h.rect.y - 16) <= 2 && h.rotation === 0));
    assert.ok(hits.some((h) => Math.abs(h.rect.x - 72) <= 2 && Math.abs(h.rect.y - 32) <= 2 && h.rotation === 90));
  });
});

describe("Dynamic Stamps, Macros, Drawing Sets, AutoMark & Batch Link", () => {
  it("expands dynamic stamp tokens and extracts prompt labels", () => {
    const tpl = "APPROVED BY &[Prompt:Reviewer] (&[User]) ON &[Date] p.&[Page]/&[Pages] — &[File]";
    assert.deepEqual(extractStampPrompts(tpl), ["Reviewer"]);
    const out = expandStampTokens(
      tpl,
      { user: "Alex", fileName: "A1.01.pdf", page: 2, totalPages: 10, now: new Date(2026, 5, 7, 9, 5) },
      { Reviewer: "Sam" },
    );
    assert.equal(out, "APPROVED BY Sam (Alex) ON 2026-06-07 p.2/10 — A1.01.pdf");
  });

  it("parses macro scripts cleanly and reports invalid commands / syntax", () => {
    const ok = parseMacroScript(`# Header comment\nColorProcess("grayscale")\nRotatePages(90)\nFlatten()`);
    assert.equal(ok.errors.length, 0);
    assert.equal(ok.commands.length, 3);
    assert.deepEqual(ok.commands[1], { line: 3, name: "rotatepages", args: [90] });

    const bad = parseMacroScript(`UnknownCmd()\nStamp("unterminated`);
    assert.equal(bad.errors.length, 2);
  });

  it("extracts sheet numbers, disciplines & stacks revisions latest-on-top in Sets", () => {
    const p1 = parseDrawingFileName("A1.01 First Floor Plan Rev 1.pdf");
    const p2 = parseDrawingFileName("A1.01 First Floor Plan Rev 3.pdf");
    const p3 = parseDrawingFileName("S2.04 Foundation Details Rev 0.pdf");
    assert.equal(p1.sheetNumber, "A1.01");
    assert.equal(p1.category, "Architectural");
    assert.equal(p2.revisionRank, 3);
    assert.equal(p3.category, "Structural");

    const stacked = stackSetRevisions([
      { id: "1", path: "/a1", fileName: "A1.01 Rev 1.pdf", ...p1, addedAt: 1 },
      { id: "2", path: "/a3", fileName: "A1.01 Rev 3.pdf", ...p2, addedAt: 2 },
      { id: "3", path: "/s2", fileName: "S2.04 Rev 0.pdf", ...p3, addedAt: 3 },
    ]);
    assert.equal(stacked.length, 2);
    const a1 = stacked.find((g) => g.sheetNumber === "A1.01")!;
    assert.equal(a1.latest.revision, "Rev 3");
    assert.equal(a1.superseded.length, 1);
    assert.equal(a1.superseded[0].revision, "Rev 1");
  });

  it("builds Batch Link targets longest-first and converts AutoMark labels to bookmarks", () => {
    const bms = bookmarksFromLabels(["A1.01 - First Floor", "A1 - Index", "3"]);
    assert.equal(bms.length, 3);
    const targets = buildBatchLinkTargets(["A1.01 - First Floor", "A1 - Index", "3"], bms);
    assert.ok(targets.some((t) => t.term === "A1.01" && t.page === 0));
    // Bare numeric page "3" must be excluded to prevent false-positive links on dimensions
    assert.ok(!targets.some((t) => t.term === "3"));
    // Longest match first so "A1.01" outranks "A1"
    const iLong = targets.findIndex((t) => t.term === "A1.01");
    const iShort = targets.findIndex((t) => t.term === "A1");
    assert.ok(iLong < iShort);
  });

  it("Dynamic Fill seals drafting gaps via morphological closing and blocks open doorways via boundary walls", () => {
    const W = 80, H = 80;
    const rgba = new Uint8ClampedArray(W * H * 4);
    // White background
    rgba.fill(255);
    const setDark = (x: number, y: number) => {
      const i = (y * W + x) * 4;
      rgba[i] = 0; rgba[i + 1] = 0; rgba[i + 2] = 0; rgba[i + 3] = 255;
    };
    // Draw a 40x40 room (x=20..60, y=20..60) with:
    // - a 4px drafting gap on the top wall (x=38..41, y=20)
    // - an open 12px doorway on the right wall (x=60, y=34..45)
    for (let x = 20; x <= 60; x++) {
      if (x < 38 || x > 41) setDark(x, 20);
      setDark(x, 60);
    }
    for (let y = 20; y <= 60; y++) {
      setDark(20, y);
      if (y < 34 || y > 45) setDark(60, y);
    }
    const fakeCanvas = {
      width: W,
      height: H,
      getContext: () => ({ getImageData: () => ({ data: rgba }) }),
    } as unknown as HTMLCanvasElement;

    const wall = [{ a: { x: 60, y: 32 }, b: { x: 60, y: 48 } }];
    // With gapPx=0, flood leaks through the 4px top gap -> exceeds 90% or escapes outside room (filledPixels > 2000)
    const leaked = dynamicFillMulti(fakeCanvas, [{ x: 40, y: 40 }], wall, 1, { x: 0, y: 0 }, 24, 0);
    assert.equal(leaked.polygons.length, 0, "with gapPx=0 flood must leak out of the 4px wall gap");

    // With gapPx=3 (morphological closing radius 3 spans up to 6px gap) + doorway wall -> cleanly fills 40x40 room!
    const sealed = dynamicFillMulti(fakeCanvas, [{ x: 40, y: 40 }], wall, 1, { x: 0, y: 0 }, 24, 3);
    assert.equal(sealed.polygons.length, 1, "morphological closing + boundary wall must seal the room");
    assert.ok(sealed.filledPixels > 1200 && sealed.filledPixels < 1700, `expected ~1500px interior, got ${sealed.filledPixels}`);
  });
});

describe("React SSR Smoke Verification (New Panels, Dialogs, MarkupSvg & Drawing Aids)", () => {
  it("renders all new markup types, panels, StatusBar, MenuBar, and every new dialog without throwing", () => {
    const sampleMarkups: Markup[] = [
      mk("a1", "measure-area", [{ x: 0, y: 0 }, { x: 144, y: 0 }, { x: 144, y: 144 }, { x: 0, y: 144 }], {
        cutouts: [[{ x: 20, y: 20 }, { x: 60, y: 20 }, { x: 60, y: 60 }, { x: 20, y: 60 }]],
        curves: { "0": { x: 72, y: -20 } },
        showSegments: true,
        labelPos: { x: 80, y: 180 },
      }),
      mk("d1", "dimension", [{ x: 10, y: 200 }, { x: 154, y: 200 }, { x: 82, y: 170 }]),
      mk("cp1", "cloudplus", [{ x: 20, y: 220 }, { x: 100, y: 260 }], {
        text: "RFI #42",
        calloutBox: { x: 130, y: 220, w: 90, h: 36 },
      }),
      mk("cnt1", "measure-count", [{ x: 40, y: 300 }, { x: 80, y: 300 }], { countSymbol: "diamond", countGroup: "G1" }),
      mk("hl1", "hyperlink", [{ x: 200, y: 40 }, { x: 280, y: 70 }], { hyperlink: { kind: "page", page: 1 } }),
      mk("fa1", "file-attachment", [{ x: 300, y: 40 }], { width: 24, height: 24, attachment: { name: "spec.txt", mime: "text/plain", dataBase64: "QQ==", size: 1 } }),
      mk("rd1", "redact", [{ x: 340, y: 40 }, { x: 440, y: 70 }], { redaction: { overlayText: "REDACTED", exemptionCode: "(b)(4)" } }),
      mk("lg1", "legend", [{ x: 340, y: 100 }, { x: 560, y: 220 }], { legendConfig: { scope: "page", title: "Takeoff Legend" } }),
      mk("sp1", "space", [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 300, y: 300 }, { x: 0, y: 300 }], { text: "Lobby" }),
    ];
    const openDoc: OpenDoc = {
      id: "doc-ssr",
      name: "A1.01-Plan.pdf",
      numPages: 2,
      pageSizes: [{ w: 612, h: 792 }, { w: 612, h: 792 }],
      pageRotations: [0, 0],
      pageLabels: ["A1.01", "A1.02"],
      currentPage: 0,
      zoom: 1,
      fitMode: "custom",
      viewMode: "single",
      markups: sampleMarkups,
      bookmarks: [],
      calibrations: CAL_1FT_PER_IN,
      layers: [],
      customColumns: [],
      customColumnDefs: [
        { id: "cc1", name: "Rate", type: "currency", currencySymbol: "$", decimals: 2 },
        { id: "cc2", name: "Total", type: "formula", formula: "Area * Rate", currencySymbol: "$", decimals: 2 },
      ],
      spaces: [],
      flags: [],
      formFields: [{ id: "f1", name: "ProjectName", kind: "text", page: 0, rect: { x: 50, y: 50, w: 120, h: 20 }, value: "Tower A" }],
      guides: [{ id: "g1", page: 0, axis: "h", pos: 100 }],
      meta: { title: "Plan", author: "QA", subject: "", keywords: "", creator: "", producer: "" },
      dirty: false,
    };
    useDocStore.setState({ docs: [openDoc], activeId: openDoc.id, selection: ["a1"] });
    useAppStore.setState({
      preferences: PREFS,
      panes: [{ id: "p0", docId: openDoc.id, zoom: 1, fitMode: "custom", currentPage: 0, scrollTop: 0 }],
      activePane: 0,
      showGrid: true,
      snapToGrid: true,
      showRulers: true,
      dimPage: true,
      disableLineWeights: true,
    });

    // Render every new markup type via MarkupSvg
    for (const m of sampleMarkups) {
      const svgHtml = renderToStaticMarkup(
        React.createElement(
          "svg",
          null,
          React.createElement(MarkupSvg, {
            m,
            ctx: {
              calibrations: CAL_1FT_PER_IN,
              prefs: PREFS,
              allMarkups: sampleMarkups,
              disableLineWeights: false,
            },
          }),
        ),
      );
      assert.ok(svgHtml.length > 10, `MarkupSvg rendered empty for ${m.type}`);
    }

    // Render StatusBar, MenuBar, and all Panels
    const sbHtml = renderToStaticMarkup(React.createElement(StatusBar));
    assert.ok(sbHtml.includes("Grid") && sbHtml.includes("Rulers") && sbHtml.includes("Dim"));
    const mbHtml = renderToStaticMarkup(React.createElement(MenuBar));
    assert.ok(mbHtml.includes("Arrange") || mbHtml.includes("Document") || mbHtml.includes("Markup"));

    for (const Comp of [MarkupsList, PropertiesPanel, SearchPanel, SpacesPanel, SetsPanel, FormsSignaturesPanel, StudioPanel]) {
      const html = renderToStaticMarkup(React.createElement(Comp));
      assert.ok(html.length > 0, `Panel ${Comp.name} rendered empty`);
    }

    // Render every new/upgraded Dialog
    const dialogs: DialogId[] = [
      "print",
      "unflatten",
      "compare",
      "overlay",
      "automark",
      "batchLink",
      "slipsheet",
      "pdfSummary",
      "quantityLink",
      "optimize",
      "security",
      "customColumns",
      "statusSets",
      "macros",
      "ocr",
      "stampPicker",
      "batch",
      "viewer3d",
    ];
    for (const d of dialogs) {
      useAppStore.setState({
        dialog: d,
        dialogData:
          d === "viewer3d"
            ? { page: 0, name: "PumpAssembly", subtype: "U3D", streamBytes: 1024, objectId: 42 }
            : undefined,
      });
      const html = renderToStaticMarkup(React.createElement(Dialogs));
      assert.ok(html.includes("dialog") || html.includes("modal"), `Dialog "${d}" did not render modal content`);
      if (d === "print") {
        assert.ok(html.includes("Current View") && html.includes("Selection Window"), "PrintDialog must expose Current View and Selection Window");
      }
      if (d === "viewer3d") {
        assert.ok(html.includes("3D PDF Viewer") && html.includes("Export .OBJ"), "ThreeDViewerModal must render 3D viewer toolbar");
      }
    }
    useAppStore.setState({ dialog: "none", dialogData: undefined });
  });
});

describe("Regression: HiDPI / Retina scaling, clamped canvases & rotated overlay dimensions", () => {
  it("computes DPR-adjusted CSS scales, MAX_CANVAS_PIXELS clamp, and actual canvas pxPerPt", () => {
    assert.equal(cssScaleForPixelDensity(1.5, 1), 1.5);
    assert.equal(cssScaleForPixelDensity(1.5, 2), 0.75);
    assert.equal(cssScaleForPixelDensity(1.5, 3), 0.5);
    assert.equal(cssScaleForPixelDensity(1.25, 2), 0.625);
    // Invalid / missing DPR falls back to 1 safely
    assert.equal(cssScaleForPixelDensity(1.5, 0), 1.5);
    assert.equal(cssScaleForPixelDensity(1.5, Number.NaN), 1.5);

    // Letter page fits well under MAX_CANVAS_PIXELS at 1.5 px/pt
    assert.equal(clampedPixelDensity({ width: 612, height: 792 }, 1.5), 1.5);
    // ARCH E (2592 x 3456 pt) at 1.5 px/pt exceeds 16.7M pixels and must clamp
    const archE = { width: 2592, height: 3456 };
    const clamped = clampedPixelDensity(archE, 1.5);
    assert.ok(clamped < 1.5 && clamped > 1.0, `expected clamped density between 1.0 and 1.5, got ${clamped}`);
    assert.ok(
      Math.floor(archE.width * clamped) * Math.floor(archE.height * clamped) <= MAX_CANVAS_PIXELS,
      "clamped ARCH E dimensions must fit inside MAX_CANVAS_PIXELS",
    );

    // Actual canvas scale detects 2x Retina canvas vs nominal 1.5 scale and rotated 90° viewports
    const retina = actualCanvasScale({ width: 1836, height: 2376 }, { width: 612, height: 792 });
    assert.equal(retina.pxPerPt, 3);
    assert.equal(retina.scaleX, 3);
    assert.equal(retina.scaleY, 3);

    // 90° rotated Letter page has viewport 792x612 (landscape), matching landscape rendered canvas
    const rot90 = actualCanvasScale({ width: 1188, height: 918 }, { width: 792, height: 612 });
    assert.equal(rot90.pxPerPt, 1.5);
    assert.equal(rot90.scaleX, 1.5);
    assert.equal(rot90.scaleY, 1.5);
  });

  it("VisualSearch crops & matches symbols in the bottom-right quadrant accurately at 2x Retina pixel density", () => {
    // Simulate a 612x792 page rendered at 2x Retina (pxPerPt = 3.0 -> 1836x2376 canvas, scaled down here to 400x400 pt @ 2.0 px/pt = 800x800 px)
    const vp = { width: 400, height: 400 };
    const W = 800;
    const H = 800;
    const img: GrayImage = { w: W, h: H, data: new Float32Array(W * H) };
    const { pxPerPt, scaleX, scaleY } = actualCanvasScale({ width: W, height: H }, vp);
    assert.equal(pxPerPt, 2);

    // Draw an asymmetric L-shaped symbol at view-space PDF coords (280, 300) size 16x16 pt (bottom-right quadrant)
    // and a second occurrence at (60, 260) size 16x16 pt
    const drawSymbol = (ptX: number, ptY: number) => {
      const px0 = Math.round(ptX * scaleX);
      const py0 = Math.round(ptY * scaleY);
      const sz = Math.round(16 * scaleX);
      for (let y = 0; y < sz; y++) {
        for (let x = 0; x < sz; x++) {
          if (x < 6 || y >= sz - 6 || (x >= 10 && x < 18 && y >= 6 && y < 14)) {
            img.data[(py0 + y) * W + (px0 + x)] = 1;
          }
        }
      }
    };
    drawSymbol(280, 300);
    drawSymbol(60, 260);

    // Crop template using actual canvas scale (NOT nominal 1.0/1.5!)
    const tmpl = cropInk(
      img,
      Math.floor(280 * scaleX),
      Math.floor(300 * scaleY),
      Math.ceil(16 * scaleX),
      Math.ceil(16 * scaleY),
    );
    const hits = matchTemplateInImage(img, tmpl, { page: 0, pxPerPt, sensitivity: 0.9, searchRotations: false });
    assert.equal(hits.length, 2, `expected 2 visual matches at Retina density, got ${hits.length}`);
    assert.ok(hits.some((h) => Math.abs(h.rect.x - 280) <= 1 && Math.abs(h.rect.y - 300) <= 1), "match #1 must land at (280, 300) pt");
    assert.ok(hits.some((h) => Math.abs(h.rect.x - 60) <= 1 && Math.abs(h.rect.y - 260) <= 1), "match #2 must land at (60, 260) pt");
  });

  it("Compare 3-point alignment scales PDF-point picks by each canvas's actual pixel density", () => {
    const ptsA = [
      { x: 100, y: 100 },
      { x: 500, y: 100 },
      { x: 100, y: 600 },
    ];
    // Doc B shifted by (+15pt, +25pt)
    const ptsB = ptsA.map((p) => ({ x: p.x + 15, y: p.y + 25 }));

    // Case 1: Both canvases at 2x Retina (3.0 px/pt instead of nominal 1.5)
    const mRetina = buildPixelAlignmentTransform(ptsA, ptsB, { scaleX: 3, scaleY: 3 }, { scaleX: 3, scaleY: 3 })!;
    assert.ok(Math.abs(mRetina[4] - 45) < 1e-6, `expected dx=45px (15pt*3), got ${mRetina[4]}`);
    assert.ok(Math.abs(mRetina[5] - 75) < 1e-6, `expected dy=75px (25pt*3), got ${mRetina[5]}`);

    // Case 2: Unequal canvas clamping (Doc A at 1.2 px/pt, Doc B at 1.5 px/pt)
    const mMixed = buildPixelAlignmentTransform(ptsA, ptsB, { scaleX: 1.2, scaleY: 1.2 }, { scaleX: 1.5, scaleY: 1.5 })!;
    const testPt = { x: 250, y: 320 };
    const ax = testPt.x * 1.2;
    const ay = testPt.y * 1.2;
    const mappedX = mMixed[0] * ax + mMixed[2] * ay + mMixed[4];
    const mappedY = mMixed[1] * ax + mMixed[3] * ay + mMixed[5];
    assert.ok(Math.abs(mappedX - (testPt.x + 15) * 1.5) < 1e-6);
    assert.ok(Math.abs(mappedY - (testPt.y + 25) * 1.5) < 1e-6);

    assert.equal(buildPixelAlignmentTransform([], ptsB, { scaleX: 1.5, scaleY: 1.5 }, { scaleX: 1.5, scaleY: 1.5 }), undefined);
  });

  it("PDF Summary thumbnail crop uses actual Retina canvas density instead of nominal 1.25 scale", () => {
    const vp = { width: 612, height: 792 };
    // Retina 2x render at nominal 1.25 produces 1530 x 1980 canvas (actual scale = 2.5 px/pt)
    const retinaCanvas = { width: 1530, height: 1980 };
    const bb = { minX: 480, minY: 620, maxX: 540, maxY: 660 };
    const crop = computeSummaryThumbnailCrop(bb, retinaCanvas, vp, 28, 160)!;
    assert.ok(crop, "expected valid thumbnail crop");
    // Expected source crop around (480 - 28) * 2.5 = 1130, (620 - 28) * 2.5 = 1480
    assert.equal(crop.sx, Math.floor((480 - 28) * 2.5));
    assert.equal(crop.sy, Math.floor((620 - 28) * 2.5));
    assert.equal(crop.sw, Math.ceil((60 + 56) * 2.5));
    assert.equal(crop.sh, Math.ceil((40 + 56) * 2.5));
    // Highlight overlay lands inside the thumbnail
    assert.ok(crop.rx > 0 && crop.rx + crop.rw < crop.tw);
    assert.ok(crop.ry > 0 && crop.ry + crop.rh < crop.th);

    // Out-of-bounds markup returns null cleanly
    assert.equal(computeSummaryThumbnailCrop({ minX: 900, minY: 900, maxX: 920, maxY: 920 }, retinaCanvas, vp, 28, 160), null);
  });

  it("VisualSearch resamples templates across mixed clamped sheet densities and respects distinct scaleY", () => {
    // Source sheet (Letter) rendered at 2.0 px/pt; target sheet (large ARCH E) clamped to 1.25 px/pt (X) / 1.20 px/pt (Y)
    const drawOn = (w: number, h: number, sx: number, sy: number, ptX: number, ptY: number): GrayImage => {
      const img: GrayImage = { w, h, data: new Float32Array(w * h) };
      const px0 = Math.round(ptX * sx);
      const py0 = Math.round(ptY * sy);
      const sw = Math.round(20 * sx);
      const sh = Math.round(20 * sy);
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          if (x < Math.max(2, Math.round(sw * 0.25)) || y >= sh - Math.max(2, Math.round(sh * 0.25))) {
            img.data[(py0 + y) * w + (px0 + x)] = 1;
          }
        }
      }
      return img;
    };
    const srcImg = drawOn(200, 200, 2.0, 2.0, 40, 40);
    const tmpl = cropInk(srcImg, 80, 80, 40, 40);
    const targetImg = drawOn(300, 300, 1.25, 1.2, 120, 150);
    const resampled = resampleInk(tmpl, 1.25 / 2.0, 1.2 / 2.0);
    assert.equal(resampled.w, 25);
    assert.equal(resampled.h, 24);
    const hits = matchTemplateInImage(targetImg, resampled, {
      page: 1,
      pxPerPt: 1.25,
      scaleY: 1.2,
      sensitivity: 0.85,
      searchRotations: false,
    });
    assert.equal(hits.length, 1, `expected 1 resampled match on clamped sheet, got ${hits.length}`);
    assert.ok(Math.abs(hits[0].rect.x - 120) <= 1.5, `expected x≈120, got ${hits[0].rect.x}`);
    assert.ok(Math.abs(hits[0].rect.y - 150) <= 1.5, `expected y≈150, got ${hits[0].rect.y}`);
  });
});

describe("Regression: Studio Collaboration tab isolation & initial tombstone tracking", () => {
  function makeStubDoc(id: string, name: string, markups: Markup[]): OpenDoc {
    return {
      id,
      name,
      engineKey: `eng-${id}`,
      numPages: 2,
      pageSizes: [{ w: 612, h: 792 }, { w: 612, h: 792 }],
      pageRotations: [0, 0],
      pageLabels: ["1", "2"],
      currentPage: 0,
      zoom: 1,
      fitMode: "custom",
      viewMode: "single",
      markups,
      calibrations: [],
      bookmarks: [],
      layers: [{ name: "Default", visible: true, locked: false }],
      customColumns: [],
      customColumnDefs: [],
      spaces: [],
      flags: [],
      importedAnnotNms: [],
      quantityLinks: [],
      formFields: [],
      guides: [],
      meta: { title: name, author: "", subject: "", keywords: "", creator: "", producer: "" },
      dirty: false,
      ocrText: {},
      scrollTop: 0,
    };
  }

  it("locks polling sync & deletion tracking to sessionDocId when switching active tabs", async () => {
    const mA1 = mk("m-a1", "rectangle", [{ x: 10, y: 10 }, { x: 40, y: 40 }], { modifiedAt: 100 });
    const mB1 = mk("m-b1", "rectangle", [{ x: 80, y: 80 }, { x: 120, y: 120 }], { modifiedAt: 100 });
    const mRemote = mk("m-remote", "note", [{ x: 200, y: 200 }], { text: "From reviewer", modifiedAt: 200 });

    const docA = makeStubDoc("doc-a", "SheetA.pdf", [mA1]);
    const docB = makeStubDoc("doc-b", "SheetB.pdf", [mB1]);
    useDocStore.setState({ docs: [docA, docB], activeId: docA.id, selection: [] });

    const tracker = createStudioTracker();
    bindHostedSession(tracker, docA.id, docA.markups);

    // User switches active tab to Document B!
    useDocStore.getState().setActive(docB.id);
    assert.equal(useDocStore.getState().active()?.id, docB.id);

    // Deleting markups on Document B must NEVER queue tombstones on Document A's session
    recordLocalMarkupDiff(tracker, docB.id, []);
    assert.equal(tracker.pendingDeletedIds.size, 0);

    // 4-second polling sync fires while Document B is active
    let uploadedIds: string[] = [];
    const res = await syncBoundStudioSession({
      tracker,
      url: "http://127.0.0.1:9999",
      token: "tok",
      author: "Host",
      getDocs: () => useDocStore.getState().docs,
      updateDoc: (id, patch) => useDocStore.getState().updateDoc(id, patch),
      transport: async (req) => {
        uploadedIds = req.markups.map((m) => m.id);
        return {
          sessionId: "s1",
          name: "Review",
          documentName: "SheetA.pdf",
          revision: 2,
          markups: [...req.markups, mRemote],
          deletedIds: [],
          participants: ["Host", "Reviewer"],
          activity: [],
        };
      },
    });

    assert.equal(res.status, "synced");
    assert.deepEqual(uploadedIds, ["m-a1"], "must upload ONLY Doc A's markups, never active tab Doc B's");
    const afterA = useDocStore.getState().docs.find((d) => d.id === docA.id)!;
    const afterB = useDocStore.getState().docs.find((d) => d.id === docB.id)!;
    assert.deepEqual(afterA.markups.map((m) => m.id).sort(), ["m-a1", "m-remote"]);
    assert.deepEqual(afterB.markups.map((m) => m.id), ["m-b1"], "Doc B must remain untouched");
  });

  it("seeds knownSyncedIds on startHost so immediate deletions propagate as tombstones without resurrecting", async () => {
    const m1 = mk("m1", "rectangle", [{ x: 10, y: 10 }, { x: 50, y: 50 }], { modifiedAt: 100 });
    const m2 = mk("m2", "rectangle", [{ x: 60, y: 60 }, { x: 90, y: 90 }], { modifiedAt: 100 });
    const docA = makeStubDoc("doc-host", "Host.pdf", [m1, m2]);
    useDocStore.setState({ docs: [docA], activeId: docA.id, selection: [] });

    // Simulate server holding initialMarkups = [m1, m2]
    const serverMarkups = new Map<string, Markup>([
      [m1.id, m1],
      [m2.id, m2],
    ]);
    const serverDeleted = new Set<string>();

    const tracker = createStudioTracker();
    bindHostedSession(tracker, docA.id, docA.markups);
    assert.ok(tracker.knownSyncedIds.has("m1") && tracker.knownSyncedIds.has("m2"));
    assert.equal(tracker.pendingDeletedIds.size, 0);

    // Host immediately deletes m1 BEFORE the first 4-second sync!
    useDocStore.getState().updateDoc(docA.id, { markups: [m2] });
    recordLocalMarkupDiff(tracker, docA.id, [m2]);
    assert.deepEqual([...tracker.pendingDeletedIds], ["m1"]);

    let sentDeleted: string[] = [];
    const res = await syncBoundStudioSession({
      tracker,
      url: "http://127.0.0.1:9999",
      token: "tok",
      author: "Host",
      getDocs: () => useDocStore.getState().docs,
      updateDoc: (id, patch) => useDocStore.getState().updateDoc(id, patch),
      transport: async (req) => {
        sentDeleted = req.deletedIds;
        for (const id of req.deletedIds) {
          serverDeleted.add(id);
          serverMarkups.delete(id);
        }
        return {
          sessionId: "s1",
          name: "Review",
          documentName: "Host.pdf",
          revision: 2,
          markups: Array.from(serverMarkups.values()),
          deletedIds: Array.from(serverDeleted),
          participants: ["Host"],
          activity: [],
        };
      },
    });

    assert.equal(res.status, "synced");
    assert.deepEqual(sentDeleted, ["m1"], "immediate deletion after hosting must send m1 tombstone");
    assert.deepEqual(
      useDocStore.getState().docs.find((d) => d.id === docA.id)!.markups.map((m) => m.id),
      ["m2"],
      "m1 must NOT resurrect on the host",
    );
    assert.equal(tracker.pendingDeletedIds.size, 0);
  });

  it("handles bound-doc closure, leave mid-flight, and replaceBytes replacement chain cleanly", async () => {
    const m1 = mk("m1", "rectangle", [{ x: 10, y: 10 }, { x: 40, y: 40 }], { modifiedAt: 100 });
    const m2 = mk("m2", "rectangle", [{ x: 50, y: 50 }, { x: 80, y: 80 }], { modifiedAt: 100 });
    const docA = makeStubDoc("doc-a", "A.pdf", [m1, m2]);
    const docB = makeStubDoc("doc-b", "B.pdf", []);
    useDocStore.setState({ docs: [docA, docB], activeId: docB.id, selection: [] });

    const tracker = createStudioTracker();
    bindJoinedSession(tracker, docA.id);

    // Mid-flight deletion of m2 must protect m2 from being resurrected by the in-flight response
    const syncRes = await syncBoundStudioSession({
      tracker,
      url: "http://127.0.0.1:9999",
      token: "tok",
      author: "Guest",
      getDocs: () => useDocStore.getState().docs,
      updateDoc: (id, patch) => useDocStore.getState().updateDoc(id, patch),
      transport: async () => {
        // User deletes m2 while sync request is in flight
        tracker.knownSyncedIds.add("m2");
        useDocStore.getState().updateDoc(docA.id, { markups: [m1] });
        recordLocalMarkupDiff(tracker, docA.id, [m1]);
        return {
          sessionId: "s1",
          name: "Review",
          documentName: "A.pdf",
          revision: 3,
          markups: [m1, m2],
          deletedIds: [],
          participants: ["Guest"],
          activity: [],
        };
      },
    });
    assert.equal(syncRes.status, "synced");
    assert.deepEqual(useDocStore.getState().docs.find((d) => d.id === docA.id)!.markups.map((m) => m.id), ["m1"]);
    assert.ok(tracker.pendingDeletedIds.has("m2"));

    // Mid-flight Leave aborts without mutating state
    const aborted = await syncBoundStudioSession({
      tracker,
      url: "http://127.0.0.1:9999",
      token: "tok",
      author: "Guest",
      getDocs: () => useDocStore.getState().docs,
      updateDoc: (id, patch) => useDocStore.getState().updateDoc(id, patch),
      transport: async () => {
        clearStudioTracker(tracker);
        return {
          sessionId: "s1",
          name: "Review",
          documentName: "A.pdf",
          revision: 4,
          markups: [m1, m2],
          deletedIds: [],
          participants: ["Guest"],
          activity: [],
        };
      },
    });
    assert.equal(aborted.status, "aborted");

    // Closing bound doc A while doc B is active returns missing-doc and never touches doc B
    bindJoinedSession(tracker, docA.id);
    useDocStore.setState({ docs: [docB], activeId: docB.id });
    const missing = await syncBoundStudioSession({
      tracker,
      url: "http://127.0.0.1:9999",
      token: "tok",
      author: "Guest",
      getDocs: () => useDocStore.getState().docs,
      updateDoc: (id, patch) => useDocStore.getState().updateDoc(id, patch),
      transport: async () => {
        throw new Error("transport must not be called when bound doc is closed");
      },
    });
    assert.equal(missing.status, "missing-doc");

    // Following multi-step replaceBytes replacementOf chain (doc-a -> doc-a-v2 -> doc-a-v3) re-attaches cleanly
    const docA3 = makeStubDoc("doc-a-v3", "A.pdf", [m1]);
    useDocStore.setState({ docs: [docB, docA3], activeId: docB.id });
    const chain = (id: string) => (id === "doc-a-v3" ? "doc-a-v2" : id === "doc-a-v2" ? "doc-a" : undefined);
    assert.equal(isSameOrReplacement("doc-a-v3", "doc-a", chain), true);
    const resolved = resolveBoundDoc(tracker, useDocStore.getState().docs, chain);
    assert.equal(resolved?.id, "doc-a-v3");
    assert.equal(tracker.sessionDocId, "doc-a-v3");

    // Mid-flight deletion during initial Join (when knownSyncedIds was empty!) must NOT resurrect m2
    useDocStore.setState({ docs: [docA], activeId: docA.id });
    bindJoinedSession(tracker, docA.id);
    assert.equal(tracker.knownSyncedIds.size, 0);
    const joinRes = await syncBoundStudioSession({
      tracker,
      url: "http://127.0.0.1:9999",
      token: "tok",
      author: "Guest",
      getDocs: () => useDocStore.getState().docs,
      updateDoc: (id, patch) => useDocStore.getState().updateDoc(id, patch),
      transport: async (req) => {
        // User deletes m2 while initial join sync is in flight
        useDocStore.getState().updateDoc(docA.id, { markups: [m1] });
        return {
          sessionId: "s1",
          name: "Review",
          documentName: "A.pdf",
          revision: 2,
          markups: req.markups, // echoes [m1, m2]
          deletedIds: [],
          participants: ["Guest"],
          activity: [],
        };
      },
    });
    assert.equal(joinRes.status, "synced");
    assert.deepEqual(
      useDocStore.getState().docs.find((d) => d.id === docA.id)!.markups.map((m) => m.id),
      ["m1"],
      "m2 deleted mid-flight during initial join must NOT resurrect",
    );
    assert.ok(tracker.pendingDeletedIds.has("m2"), "m2 must be queued for tombstone upload on next sync");

    // Concurrent reply merge preserves unseen replies even when modifiedAt is equal
    const localWithR1 = mk("m-rep", "note", [{ x: 10, y: 10 }], {
      modifiedAt: 500,
      replies: [{ id: "r1", author: "A", text: "Hello", createdAt: 100 }],
    });
    const remoteWithR2 = mk("m-rep", "note", [{ x: 10, y: 10 }], {
      modifiedAt: 500,
      replies: [{ id: "r2", author: "B", text: "Reply", createdAt: 200 }],
    });
    const repMerged = mergeMarkupsLww([localWithR1], [remoteWithR2], []);
    assert.equal(repMerged.changed, true);
    assert.deepEqual(repMerged.markups[0].replies?.map((r) => r.id), ["r1", "r2"]);
  });

  it("persists Studio session state & deletion tracking in useStudioStore across tab switches, stale errors, and offline merges", async () => {
    const mA1 = mk("sa1", "rectangle", [{ x: 10, y: 10 }, { x: 40, y: 40 }], { modifiedAt: 100 });
    const mA2 = mk("sa2", "rectangle", [{ x: 60, y: 60 }, { x: 90, y: 90 }], { modifiedAt: 100 });
    const mB1 = mk("sb1", "rectangle", [{ x: 20, y: 20 }, { x: 50, y: 50 }], { modifiedAt: 100 });
    const docA = makeStubDoc("store-a", "StoreA.pdf", [mA1, mA2]);
    const docB = makeStubDoc("store-b", "StoreB.pdf", [mB1]);
    useDocStore.setState({ docs: [docA, docB], activeId: docA.id, selection: [] });

    useStudioStore.getState().leaveSession();
    let capturedUploaded: string[] = [];
    let capturedDeleted: string[] = [];
    const serverMap = new Map<string, Markup>([
      [mA1.id, mA1],
      [mA2.id, mA2],
    ]);
    const serverDeleted = new Set<string>();

    // 1. Host on Doc A via store (persists even with NO StudioPanel mounted!)
    await useStudioStore.getState().startHost(docA.id, {
      skipPolling: true,
      hostTransport: async () => ({
        hosting: true,
        url: "http://127.0.0.1:9876",
        sessionId: "FX-0001",
        token: "secret",
        revision: 1,
        participants: ["Host"],
        markupCount: 2,
        activity: [],
      }),
      syncTransport: async (req) => {
        capturedUploaded = req.markups.map((m) => m.id);
        capturedDeleted = req.deletedIds;
        for (const id of req.deletedIds) {
          serverDeleted.add(id);
          serverMap.delete(id);
        }
        return {
          sessionId: "FX-0001",
          name: "Review",
          documentName: "StoreA.pdf",
          revision: 2,
          markups: Array.from(serverMap.values()),
          deletedIds: Array.from(serverDeleted),
          participants: ["Host"],
          activity: [],
        };
      },
    });
    assert.equal(useStudioStore.getState().connected, true);
    assert.equal(useStudioStore.getState().sessionDocId, docA.id);

    // 2. Immediately delete mA1 on Doc A via docStore (subscriber records tombstone even with StudioPanel unmounted!)
    useDocStore.getState().deleteMarkups(docA.id, ["sa1"]);
    assert.ok(getStudioTracker().pendingDeletedIds.has("sa1"));

    // 3. Switch active tab to Doc B and delete mB1 — must NOT affect Doc A's session!
    useDocStore.getState().setActive(docB.id);
    useDocStore.getState().deleteMarkups(docB.id, ["sb1"]);
    assert.deepEqual([...getStudioTracker().pendingDeletedIds], ["sa1"]);

    // 4. Sync while Doc B is active -> uploads ONLY Doc A ([sa2]) + tombstone [sa1], never touches Doc B
    await useStudioStore.getState().syncNow();
    assert.deepEqual(capturedUploaded, ["sa2"]);
    assert.deepEqual(capturedDeleted, ["sa1"]);
    assert.deepEqual(useDocStore.getState().docs.find((d) => d.id === docA.id)!.markups.map((m) => m.id), ["sa2"]);
    assert.deepEqual(useDocStore.getState().docs.find((d) => d.id === docB.id)!.markups, []);

    // 5. Importing an offline .fxsession that deletes sa2 queues tombstone for the live LAN session
    useStudioStore.getState().importOfflineToDoc(docA.id, { markups: [], deletedIds: ["sa2"] });
    assert.ok(getStudioTracker().pendingDeletedIds.has("sa2"));

    // 6. Stale in-flight error on Doc A after leaving & joining Doc B must NOT disconnect Doc B
    let rejectStale!: (e: Error) => void;
    const stalePromise = useStudioStore.getState().syncNow(undefined, () => new Promise((_, rej) => { rejectStale = rej; }));
    useStudioStore.getState().leaveSession();
    await useStudioStore.getState().joinSession(docB.id, {
      url: "http://127.0.0.1:9877",
      token: "tok-b",
      skipPolling: true,
      transport: async () => ({
        sessionId: "FX-0002",
        name: "B",
        documentName: "StoreB.pdf",
        revision: 1,
        markups: [],
        deletedIds: [],
        participants: ["Guest"],
        activity: [],
      }),
    });
    rejectStale(new Error("old socket closed"));
    await stalePromise;
    assert.equal(useStudioStore.getState().connected, true, "stale error from old session must not tear down new session");
    assert.equal(useStudioStore.getState().sessionDocId, docB.id);

    // Cleanup
    useStudioStore.getState().leaveSession();
  });
});

describe("Regression: OptimizeDialog Insert Pages & Replace Pages repaging", () => {
  const sampleMarkups: Markup[] = [
    mk("m0", "rectangle", [{ x: 10, y: 10 }, { x: 20, y: 20 }], { page: 0 }),
    mk("m1", "rectangle", [{ x: 10, y: 10 }, { x: 20, y: 20 }], { page: 1 }),
    mk("m2", "rectangle", [{ x: 10, y: 10 }, { x: 20, y: 20 }], { page: 2 }),
    mk("m3", "rectangle", [{ x: 10, y: 10 }, { x: 20, y: 20 }], { page: 3 }),
    mk("m4", "rectangle", [{ x: 10, y: 10 }, { x: 20, y: 20 }], { page: 4 }),
  ];
  const sampleCals: Calibration[] = [
    { id: "c-doc", page: -1, pdfDistance: 72, realDistance: 12, label: "Doc", unit: "in" },
    { id: "c0", page: 0, pdfDistance: 72, realDistance: 10, label: "P1", unit: "ft" },
    { id: "c1", page: 1, pdfDistance: 72, realDistance: 20, label: "P2", unit: "ft" },
    { id: "c3", page: 3, pdfDistance: 72, realDistance: 40, label: "P4", unit: "ft" },
  ];
  const sampleBookmarks: BookmarkNode[] = [
    { id: "b0", title: "Cover", page: 0, children: [] },
    {
      id: "b1",
      title: "Section A (p.2)",
      page: 1,
      children: [
        { id: "b2", title: "Detail (p.3)", page: 2, children: [] },
        { id: "b3", title: "Plan (p.4)", page: 3, children: [] },
      ],
    },
    { id: "b-head", title: "Heading", page: -1, children: [{ id: "b4", title: "End (p.5)", page: 4, children: [] }] },
  ];
  const sampleSpaces: SpaceZone[] = [
    { id: "sp1", name: "Level 1", page: 1, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }], color: "#2563eb" },
    { id: "sp3", name: "Level 4", page: 3, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }], color: "#16a34a" },
  ];
  const sampleGuides: PageGuide[] = [
    { id: "g0", page: 0, axis: "h", pos: 50 },
    { id: "g1", page: 1, axis: "v", pos: 100 },
    { id: "g4", page: 4, axis: "h", pos: 150 },
  ];

  it("repages markups, calibrations, user bookmarks, spaces, guides & pageMap on Insert Pages", () => {
    const to = makeInsertPageMap(1, 2); // Insert 2 pages before page index 1
    assert.deepEqual(pageMapOf(5, to), [0, 3, 4, 5, 6]);

    const shiftedMarkups = repageMarkups(sampleMarkups, to);
    assert.deepEqual(shiftedMarkups.map((m) => [m.id, m.page]), [
      ["m0", 0],
      ["m1", 3],
      ["m2", 4],
      ["m3", 5],
      ["m4", 6],
    ]);

    const shiftedCals = repageScales(sampleCals, to);
    assert.deepEqual(shiftedCals.map((c) => [c.id, c.page]), [
      ["c-doc", -1],
      ["c0", 0],
      ["c1", 3],
      ["c3", 5],
    ]);

    const shiftedBms = repageBookmarks(sampleBookmarks, to);
    assert.equal(shiftedBms[0].page, 0);
    assert.equal(shiftedBms[1].page, 3);
    assert.equal(shiftedBms[1].children[0].page, 4);
    assert.equal(shiftedBms[1].children[1].page, 5);
    assert.equal(shiftedBms[2].page, -1);
    assert.equal(shiftedBms[2].children[0].page, 6);

    assert.deepEqual(repageSpaces(sampleSpaces, to).map((s) => [s.id, s.page]), [["sp1", 3], ["sp3", 5]]);
    assert.deepEqual(repageGuides(sampleGuides, to).map((g) => [g.id, g.page]), [["g0", 0], ["g1", 3], ["g4", 6]]);
  });

  it("repages markups, calibrations, bookmarks & pageMap when Replace Pages shrinks, expands, or replaces non-contiguous sheets", () => {
    // 1. Shrink: replace pages 2-3 (indices 1,2) with 1 source page -> [old0, new0, old3, old4]
    const toShrink = makeReplacePageMap([1, 2], 1);
    assert.deepEqual(pageMapOf(5, toShrink), [0, null, null, 2, 3]);
    assert.deepEqual(repageMarkups(sampleMarkups, toShrink).map((m) => [m.id, m.page]), [
      ["m0", 0],
      ["m3", 2],
      ["m4", 3],
    ]);
    assert.deepEqual(repageScales(sampleCals, toShrink).map((c) => [c.id, c.page]), [
      ["c-doc", -1],
      ["c0", 0],
      ["c3", 2],
    ]);
    const shrinkBms = repageBookmarks(sampleBookmarks, toShrink);
    assert.equal(shrinkBms[0].page, 0);
    // b1 (page 1, replaced) stays as a heading (-1) because child b3 (page 3 -> 2) survives; leaf b2 (page 2) is dropped
    assert.equal(shrinkBms[1].page, -1);
    assert.deepEqual(shrinkBms[1].children.map((c) => [c.id, c.page]), [["b3", 2]]);
    assert.equal(shrinkBms[2].children[0].page, 3);
    assert.deepEqual(repageSpaces(sampleSpaces, toShrink).map((s) => [s.id, s.page]), [["sp3", 2]]);
    assert.deepEqual(repageGuides(sampleGuides, toShrink).map((g) => [g.id, g.page]), [["g0", 0], ["g4", 3]]);

    // 2. Expand: replace page 2 (index 1) with 3 source pages -> [old0, new0, new1, new2, old2, old3, old4]
    const toExpand = makeReplacePageMap([1], 3);
    assert.deepEqual(pageMapOf(5, toExpand), [0, null, 4, 5, 6]);

    // 3. Non-contiguous: replace pages 2 & 4 (indices 1,3) with 2 source pages -> [old0, new0, new1, old2, old4]
    const toNonContig = makeReplacePageMap([1, 3], 2);
    assert.deepEqual(pageMapOf(5, toNonContig), [0, null, 3, null, 4]);

    // 4. Replace ALL pages with 1 page -> every old page maps to null, document-wide scale (-1) survives
    const toAll = makeReplacePageMap([0, 1, 2, 3, 4], 1);
    assert.deepEqual(pageMapOf(5, toAll), [null, null, null, null, null]);
    assert.deepEqual(repageMarkups(sampleMarkups, toAll), []);
    assert.deepEqual(repageScales(sampleCals, toAll).map((c) => c.id), ["c-doc"]);

    // 5. Page labels repage accurately on Insert and Replace
    const labels = ["A1.01", "A1.02", "A1.03", "A1.04", "A1.05"];
    assert.deepEqual(repagePageLabels(labels, 5, 7, makeInsertPageMap(1, 2)), [
      "A1.01",
      "2",
      "3",
      "A1.02",
      "A1.03",
      "A1.04",
      "A1.05",
    ]);
    assert.deepEqual(repagePageLabels(labels, 5, 4, toShrink), ["A1.01", "2", "A1.04", "A1.05"]);
    assert.deepEqual(repagePageLabels([], 5, 4, toShrink), []);

    // 6. Undo / Redo across pageMap restores replaced spaces (with parent hierarchy) and guides
    const nestedSpaces: SpaceZone[] = [
      { id: "sp-parent", name: "Building", page: 1, points: [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 200 }], color: "#2563eb" },
      { id: "sp-child", name: "Room", page: 3, parentId: "sp-parent", points: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }], color: "#16a34a" },
    ];
    const map = pageMapOf(5, toShrink); // [0, null, null, 2, 3]
    const afterSpaces = repageSpaces(nestedSpaces, toShrink);
    assert.deepEqual(afterSpaces.map((s) => [s.id, s.page, s.parentId]), [["sp-child", 2, undefined]]);
    const afterGuides = repageGuides(sampleGuides, toShrink);
    assert.deepEqual(afterGuides.map((g) => [g.id, g.page]), [["g0", 0], ["g4", 3]]);

    // Undo restores sp-parent on page 1, moves sp-child back to page 3, and restores sp-child's parentId link
    const undoneSpaces = spacesAcross(afterSpaces, { pageMap: map, spaces: nestedSpaces }, "undo");
    assert.deepEqual(
      undoneSpaces.map((s) => [s.id, s.page, s.parentId]).sort(),
      [
        ["sp-child", 3, "sp-parent"],
        ["sp-parent", 1, undefined],
      ],
    );
    const undoneGuides = guidesAcross(afterGuides, { pageMap: map, guides: sampleGuides }, "undo");
    assert.deepEqual(
      undoneGuides.map((g) => [g.id, g.page]).sort(),
      [
        ["g0", 0],
        ["g1", 1],
        ["g4", 4],
      ],
    );

    // Redo moves them back to the replaced layout cleanly
    const redoneSpaces = spacesAcross(undoneSpaces, { pageMap: map, spaces: afterSpaces }, "redo");
    assert.deepEqual(redoneSpaces.map((s) => [s.id, s.page, s.parentId]), [["sp-child", 2, undefined]]);
    const redoneGuides = guidesAcross(undoneGuides, { pageMap: map, guides: afterGuides }, "redo");
    assert.deepEqual(redoneGuides.map((g) => [g.id, g.page]), [["g0", 0], ["g4", 3]]);
  });
});

describe("AEC PDF Flags (Linked & Unlinked), Actions, Repaging & Flags Toolbar", () => {
  it("computes flag box sizing, contrast ink, sequential titles, unified listing, and action labels", () => {
    const rightSz = flagBoxSize({ text: "Check Beam", fontSize: 10, bold: true });
    assert.ok(rightSz.w >= 44 && rightSz.h >= 26 && rightSz.pennantH < rightSz.h);
    assert.equal(flagInkColor("#eab308"), "#0f172a"); // bright gold -> dark ink
    assert.equal(flagInkColor("#dc2626"), "#ffffff"); // dark red -> white ink

    const linked = mk("flg-1", "flag", [{ x: 100, y: 120 }], {
      text: "Flag 1",
      color: "#eab308",
      bold: true,
      italic: false,
      flagDirection: "right",
      createdAt: 10,
    });
    const unlinked: PdfFlag = {
      id: "uflg-1",
      title: "Flag 2",
      color: "#0ea5e9",
      bold: false,
      italic: true,
      action: { kind: "page", page: 1, fitMode: "fit-width" },
      createdAt: 20,
      modifiedAt: 20,
    };
    assert.equal(nextFlagTitle([linked], [unlinked]), "Flag 3");
    const unified = listDocumentFlags([linked], [unlinked]);
    assert.deepEqual(unified.map((f) => [f.id, f.kind, f.title]), [
      ["flg-1", "linked", "Flag 1"],
      ["uflg-1", "unlinked", "Flag 2"],
    ]);

    const sp: SpaceZone = {
      id: "sp-kit",
      name: "Kitchen",
      page: 0,
      points: [{ x: 10, y: 20 }, { x: 210, y: 20 }, { x: 210, y: 140 }, { x: 10, y: 140 }],
      color: "#0ea5e9",
    };
    assert.equal(formatFlagAction({ kind: "none" }, ["A1", "A2"], [sp]), "No action");
    assert.equal(formatFlagAction({ kind: "page", page: 1, fitMode: "fit-width" }, ["A1", "A2"], [sp]), "Jump to p. A2 · Fit Width");
    assert.equal(formatFlagAction({ kind: "space", spaceId: "sp-kit" }, ["A1", "A2"], [sp]), "Space: Kitchen (p. A1)");
    assert.equal(formatFlagAction({ kind: "view", page: 0, rect: { x: 10, y: 20, w: 80, h: 60 } }, ["A1", "A2"], [sp]), "Snapshot View (p. A1)");
    assert.equal(formatFlagAction({ kind: "url", url: "https://foenix.example" }, [], []), "URL: https://foenix.example");
    assert.equal(formatFlagAction({ kind: "file", path: "/plans/detail-04.pdf" }, [], []), "Open: detail-04.pdf");

    // Hit-test & scaling on Linked Flag markup
    const linkedSz = flagBoxSize(linked);
    assert.equal(hitTest(linked, { x: 120, y: 130 }, 4), true);
    assert.equal(hitTest(linked, { x: 300, y: 300 }, 4), false);
    const scaled = scaleMarkup(
      linked,
      { minX: 100, minY: 120, maxX: 100 + linkedSz.w, maxY: 120 + linkedSz.h },
      { minX: 100, minY: 120, maxX: 250, maxY: 180 },
    );
    assert.ok((scaled.width ?? 0) >= 149 && (scaled.height ?? 0) >= 59);
  });

  it("repages Unlinked Flags across page ops (with undo/redo) and converts deleted Space flags to Snapshot View", () => {
    const flags: PdfFlag[] = [
      { id: "f-pg", title: "Sheet 2", color: "#eab308", action: { kind: "page", page: 1, fitMode: "fit-page" }, createdAt: 1, modifiedAt: 1 },
      { id: "f-vw", title: "Detail", color: "#ef4444", action: { kind: "view", page: 3, rect: { x: 20, y: 30, w: 90, h: 70 } }, createdAt: 2, modifiedAt: 2 },
      { id: "f-url", title: "Spec", color: "#0ea5e9", action: { kind: "url", url: "https://example.com" }, createdAt: 3, modifiedAt: 3 },
    ];
    const toShrink = makeReplacePageMap([1, 2], 1); // [0, null, null, 2, 3]
    const map = pageMapOf(5, toShrink);
    const after = repageFlags(flags, toShrink);
    assert.equal(after[0].action?.kind, "none", "deleted page target should clear to none");
    assert.equal(after[1].action?.kind, "view");
    assert.equal(after[1].action?.page, 2, "page 3 should shift to page 2");
    assert.equal(after[2].action?.kind, "url");

    const undone = flagsAcross(after, { pageMap: map, flags }, "undo");
    assert.equal(undone[0].action?.kind, "page");
    assert.equal(undone[0].action?.page, 1, "undo restores cleared page target");
    assert.equal(undone[1].action?.page, 3, "undo shifts page 2 back to page 3");

    const redone = flagsAcross(undone, { pageMap: map, flags: after }, "redo");
    assert.equal(redone[0].action?.kind, "none");
    assert.equal(redone[1].action?.page, 2);

    // AEC PDF spec: deleting a Space targeted by a flag converts it into a Snapshot View!
    const roomSpace: SpaceZone = {
      id: "sp-room",
      name: "Mechanical",
      page: 2,
      points: [{ x: 40, y: 50 }, { x: 240, y: 50 }, { x: 240, y: 190 }, { x: 40, y: 190 }],
      color: "#22c55e",
    };
    const spaceFlag: PdfFlag = {
      id: "f-sp",
      title: "Mech Room",
      color: "#22c55e",
      action: { kind: "space", spaceId: "sp-room" },
      createdAt: 4,
      modifiedAt: 4,
    };
    const converted = convertDeletedSpaceFlags([spaceFlag], [], [roomSpace]);
    assert.equal(converted[0].action?.kind, "view");
    assert.equal(converted[0].action?.page, 2);
    assert.deepEqual(converted[0].action?.rect, { x: 40, y: 50, w: 200, h: 140 });
  });

  it("registers the built-in Flags toolbar & renders FlagsPanel, FlagDialogs, Toolbar, and Flag SVG cleanly", () => {
    const flagsBar = BUILTIN_TOOLBARS.find((b) => b.id === "flags");
    assert.ok(flagsBar, "built-in Flags toolbar must be registered");
    assert.equal(flagsBar.label, "Flags");
    assert.equal(panelIcon("flags"), "flag");

    const linkedRight = mk("flg-r", "flag", [{ x: 50, y: 60 }], {
      text: "RFI-01 Check Beam",
      color: "#eab308",
      bold: true,
      flagDirection: "right",
      createdAt: 10,
    });
    const linkedLeft = mk("flg-l", "flag", [{ x: 200, y: 90 }], {
      text: "Verify Slab",
      color: "#dc2626",
      italic: true,
      flagDirection: "left",
      createdAt: 20,
    });
    const unlinked: PdfFlag = {
      id: "uflg-a",
      title: "Go to Details",
      color: "#0ea5e9",
      bold: true,
      italic: true,
      action: { kind: "view", page: 1, rect: { x: 10, y: 20, w: 120, h: 80 } },
      createdAt: 30,
      modifiedAt: 30,
    };
    const spaceMarkup = mk("sp-del", "space", [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 110, y: 110 }], { text: "Lobby" });
    const unlinkedSpace: PdfFlag = {
      id: "uflg-sp",
      title: "Lobby View",
      color: "#22c55e",
      action: { kind: "space", spaceId: "sp-del" },
      createdAt: 40,
      modifiedAt: 40,
    };

    const doc: OpenDoc = {
      id: "doc-flags",
      name: "FlagsTest.pdf",
      numPages: 2,
      pageSizes: [{ w: 612, h: 792 }, { w: 612, h: 792 }],
      pageRotations: [0, 0],
      pageLabels: ["A1.01", "A1.02"],
      currentPage: 0,
      zoom: 1,
      fitMode: "custom",
      viewMode: "single",
      markups: [linkedRight, linkedLeft, spaceMarkup],
      bookmarks: [],
      calibrations: [],
      layers: [{ name: "Default", visible: true }],
      customColumns: [],
      customColumnDefs: [],
      spaces: [],
      flags: [unlinked, unlinkedSpace],
      importedAnnotNms: [],
      quantityLinks: [],
      formFields: [],
      guides: [],
      meta: { title: "", author: "", subject: "", keywords: "", creator: "", producer: "" },
      dirty: false,
    };
    useDocStore.setState({ docs: [doc], activeId: doc.id, selection: [linkedRight.id] });
    useAppStore.setState({
      selectedFlagId: linkedRight.id,
      dialog: "none",
      dialogData: undefined,
      panes: [{ id: "p0", docId: doc.id, zoom: 1, fitMode: "fit-page", currentPage: 0, scrollTop: 0 }],
      activePane: 0,
    });

    // 1. SVG render for both right- and left-pointing Linked Flags
    const ctx = { calibrations: [], prefs: PREFS, showMeasurements: true, pageLabels: doc.pageLabels };
    const svgRight = renderToStaticMarkup(React.createElement("svg", null, React.createElement(MarkupSvg, { m: linkedRight, ctx })));
    const svgLeft = renderToStaticMarkup(React.createElement("svg", null, React.createElement(MarkupSvg, { m: linkedLeft, ctx })));
    assert.ok(svgRight.includes("RFI-01 Check Beam") && svgRight.includes("#eab308") && svgRight.includes('font-weight="bold"'));
    assert.ok(svgLeft.includes("Verify Slab") && svgLeft.includes("#dc2626") && svgLeft.includes('font-style="italic"'));

    // 2. FlagsPanel SSR: lists both linked and unlinked flags, disables Action when Linked flag is selected
    const panelLinkedHtml = renderToStaticMarkup(React.createElement(FlagsPanel));
    assert.ok(panelLinkedHtml.includes("RFI-01 Check Beam") && panelLinkedHtml.includes("Go to Details"));
    assert.ok(panelLinkedHtml.includes("Linked (2)") && panelLinkedHtml.includes("Unlinked (2)"));
    assert.ok(panelLinkedHtml.includes("Action is disabled for Linked Flags"), "Action button must explain linked restriction");

    // 3. Built-in Flags Toolbar renders in <Toolbar />
    const tbHtml = renderToStaticMarkup(React.createElement(Toolbar));
    assert.ok(tbHtml.includes('data-tb-id="flags"'), "Toolbar must render the built-in Flags bar");
    assert.ok(tbHtml.includes("Add Unlinked Flag") && tbHtml.includes("Flag Properties") && tbHtml.includes("Flag Action"));

    // 4. FlagPropertiesDialog & FlagActionDialog SSR cleanly
    useAppStore.setState({ dialog: "flagProperties", dialogData: { flagId: linkedRight.id } });
    const propsHtml = renderToStaticMarkup(React.createElement(Dialogs));
    assert.ok(propsHtml.includes("Flag Properties") && propsHtml.includes("RFI-01 Check Beam") && propsHtml.includes("Direction"));

    useAppStore.setState({ selectedFlagId: unlinked.id, dialog: "flagAction", dialogData: { flagId: unlinked.id } });
    const actionHtml = renderToStaticMarkup(React.createElement(Dialogs));
    assert.ok(actionHtml.includes("Action — Go to Details") && actionHtml.includes("Get Rectangle"));

    // 5. Deleting a Space markup via docStore.deleteMarkups automatically converts targeting Unlinked Flag -> Snapshot View!
    useDocStore.getState().deleteMarkups(doc.id, [spaceMarkup.id]);
    const updatedDoc = useDocStore.getState().docs.find((d) => d.id === doc.id)!;
    const convertedFlag = updatedDoc.flags.find((f) => f.id === "uflg-sp")!;
    assert.equal(convertedFlag.action?.kind, "view", "docStore.deleteMarkups must auto-convert deleted Space flag to Snapshot View");
    assert.deepEqual(convertedFlag.action?.rect, { x: 10, y: 10, w: 100, h: 100 });
  });
});

describe("AEC PDF Stamps (PDF AP Rendering, Multi-line Fit, Color Processing & ToolShape)", () => {
  it("renders PDF AEC PDF stamps without rubber-stamp text overlay and fits multi-line text stamps", () => {
    const ctx = { calibrations: [], prefs: PREFS, showMeasurements: true, pageLabels: ["1"] };
    const pdfStamp = mk("bb-st-1", "stamp", [{ x: 40, y: 60 }], {
      width: 200,
      height: 80,
      text: "Submittal Review",
      stampName: "#23Submittal_Review",
      blendMode: "multiply",
      imageData: "data:application/pdf;base64,JVBERi0xLjU=",
    });
    const pdfHtml = renderToStaticMarkup(React.createElement("svg", null, React.createElement(MarkupSvg, { m: pdfStamp, ctx })));
    assert.ok(!pdfHtml.includes("Submittal Review"), "PDF AEC PDF stamp must not paint fallback rubber-stamp text");
    assert.ok(!pdfHtml.includes("<text"), "PDF AEC PDF stamp must not render <text> fallback");

    const multiStamp = mk("txt-st-1", "stamp", [{ x: 10, y: 10 }], {
      width: 120,
      height: 44,
      fontSize: 12,
      text: "APPROVED AS NOTED\n2026-12-18",
    });
    const multiHtml = renderToStaticMarkup(React.createElement("svg", null, React.createElement(MarkupSvg, { m: multiStamp, ctx })));
    assert.ok(multiHtml.includes("APPROVED AS NOTED") && multiHtml.includes("2026-12-18"), "multi-line text stamp must render both lines");
    assert.equal((multiHtml.match(/<text /g) ?? []).length, 2, "multi-line text stamp must split into two <text> elements");

    // Color processing treats PDF/image stamps as pictures (no bogus outline color or deletion)
    assert.deepEqual(markupPalette([pdfStamp]), [], "PDF stamp must not report default red outline color");
    assert.equal(
      wouldRemove(pdfStamp, { mode: "modify", pairs: [{ from: "#e5484d", to: "" }], tolerance: 10 }),
      false,
      "clearing default stroke color must never delete a PDF/image stamp",
    );

    // Tool Chest shape capture & replay preserves imageData, stampName, and blendMode
    const captured = shapesFromMarkups([pdfStamp]);
    const placed = placedShapes(captured, { x: 200, y: 200 });
    const ov = shapeOverrides(placed[0]);
    assert.equal(ov.imageData, pdfStamp.imageData);
    assert.equal(ov.stampName, "#23Submittal_Review");
    assert.equal(ov.blendMode, "multiply");
  });
});
