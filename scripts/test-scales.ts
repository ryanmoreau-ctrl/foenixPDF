import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PREFERENCES,
  type Calibration,
  type Markup,
  type Preferences,
  type ScalePreset,
} from "../src/types";
import {
  calibrationForPage,
  computeMeasurement,
  formatFtIn,
  formatLength,
  GROUPED_SCALE_PRESETS,
  measurementLabel,
  SCALE_PRESETS,
  segmentToRealInches,
  sketchPointsPerUnitXY,
} from "../src/core/measure";
import {
  activeCalibrationAxis,
  applyCalibratedLineToDraft,
  applyPageScale,
  clearPageScale,
  companionUnitsFor,
  createScaleDraft,
  defaultPresetKeyForPrefs,
  fallbackDeletedPreset,
  formatAxisLabel,
  matchCalibrationPreset,
  normalizeSelectedPages,
  paperToPts,
  parseScaleNumber,
  prepareApplyToPagesDraft,
  prepareCalibrationDraft,
  ptsToPaper,
  REAL_SCALE_UNITS,
  resolveDraftScale,
  resolvePresetKey,
  resolveTargetPages,
  suggestedDisplayUnit,
  switchDraftMode,
  targetHasPageScale,
  toggleSeparateY,
} from "../src/core/scales";

const approx = (a: number, b: number, eps = 1e-6) => {
  assert.ok(Math.abs(a - b) <= eps, `expected ${a} ≈ ${b} (diff ${Math.abs(a - b)})`);
};

function makeMarkup(partial: Partial<Markup> & Pick<Markup, "type" | "points">): Markup {
  return {
    id: "m1",
    page: 0,
    subject: "",
    author: "Test",
    createdAt: 0,
    modifiedAt: 0,
    color: "#000",
    opacity: 1,
    lineWidth: 1,
    lineStyle: "solid",
    fontSize: 12,
    fontFamily: "Helvetica",
    bold: false,
    italic: false,
    align: "left",
    rotation: 0,
    layer: "",
    status: "",
    locked: false,
    label: "",
    custom: {},
    arrowStart: false,
    arrowEnd: false,
    ...partial,
  };
}

test("parseScaleNumber parses decimals, fractions, mixed numbers, and ft-in", () => {
  approx(parseScaleNumber("1"), 1);
  approx(parseScaleNumber("0.25"), 0.25);
  approx(parseScaleNumber(".5"), 0.5);
  approx(parseScaleNumber("1/4"), 0.25);
  approx(parseScaleNumber("3/16"), 3 / 16);
  approx(parseScaleNumber("3 / 32"), 3 / 32);
  approx(parseScaleNumber("1 1/2"), 1.5);
  approx(parseScaleNumber("1-1/2"), 1.5);
  approx(parseScaleNumber("2 3/8"), 2.375);

  // Feet-inches when allowFtIn=true
  approx(parseScaleNumber(`1'-0"`, true), 1);
  approx(parseScaleNumber(`10'-6"`, true), 10.5);
  approx(parseScaleNumber(`10' 3 1/2"`, true), 10 + 3.5 / 12);
  approx(parseScaleNumber(`12'`, true), 12);
  approx(parseScaleNumber(`6"`, true), 0.5);
  approx(parseScaleNumber(`6 1/2"`, true), 6.5 / 12);
  approx(parseScaleNumber(`1/2"`, true), 0.5 / 12);

  // Rejects ft-in syntax when allowFtIn=false
  assert.ok(Number.isNaN(parseScaleNumber(`10'-6"`, false)));

  // Rejects invalid, zero, negative, divide-by-zero, trailing junk
  for (const bad of ["", "   ", "0", "-1", "1/0", "1 1/0", "10abc", "abc", `'`, `"`, `0'-0"`, "1/2/3", "1..2"]) {
    assert.ok(Number.isNaN(parseScaleNumber(bad, true)), `expected NaN for ${JSON.stringify(bad)}`);
  }
});

test("paperToPts and ptsToPaper round-trip cleanly across all 4 paper units", () => {
  for (const unit of ["in", "mm", "cm", "pt"] as const) {
    approx(ptsToPaper(paperToPts(12.345, unit), unit), 12.345, 1e-9);
  }
  approx(paperToPts(1, "in"), 72);
  approx(paperToPts(25.4, "mm"), 72);
  approx(paperToPts(2.54, "cm"), 72);
  approx(paperToPts(72, "pt"), 72);
});

test("SCALE_PRESETS preserves legacy indices 0..27 and GROUPED_SCALE_PRESETS covers all presets", () => {
  assert.equal(SCALE_PRESETS[0].label, '1/8" = 1\'-0"');
  assert.equal(SCALE_PRESETS[1].label, '1/4" = 1\'-0"');
  assert.equal(SCALE_PRESETS[8].label, "1:1");
  assert.equal(SCALE_PRESETS[15].label, "1:100");
  assert.equal(SCALE_PRESETS[22].label, '1" = 10\'');
  assert.equal(SCALE_PRESETS[27].label, '1" = 100\'');

  const allGroupedIndices = GROUPED_SCALE_PRESETS.flatMap((g) => g.items.map((x) => x.index));
  assert.equal(allGroupedIndices.length, SCALE_PRESETS.length);
  assert.equal(new Set(allGroupedIndices).size, SCALE_PRESETS.length);
  // Metric appears first in preset and unit dropdowns
  assert.equal(GROUPED_SCALE_PRESETS[0].group, "Metric");
  assert.deepEqual(REAL_SCALE_UNITS.slice(0, 3).map((u) => u.id), ["mm", "cm", "m"]);
  // Sorted strictly ascending within each group
  const arch = GROUPED_SCALE_PRESETS.find((g) => g.group === "Architectural")!;
  for (let i = 1; i < arch.items.length; i++) {
    assert.ok(arch.items[i].preset.pdfDistance > arch.items[i - 1].preset.pdfDistance);
  }
  const metric = GROUPED_SCALE_PRESETS.find((g) => g.group === "Metric")!;
  for (let i = 1; i < metric.items.length; i++) {
    assert.ok(metric.items[i].preset.realDistance > metric.items[i - 1].preset.realDistance);
  }
});

test("Separate Y Scale accurately measures horizontal, vertical, diagonal, area, perimeter, volume, radius and sketch", () => {
  const cal: Calibration = {
    id: "c-xy",
    page: 0,
    label: `X: 1" = 10', Y: 1" = 2'`,
    pdfDistance: 72,
    realDistance: 10,
    unit: "ft",
    yScale: {
      label: `1" = 2'`,
      pdfDistance: 72,
      realDistance: 2,
      unit: "ft",
    },
  };
  const prefs: Preferences = { ...DEFAULT_PREFERENCES, defaultUnit: "ft", areaUnit: "ft2", volumeUnit: "ft3", precision: 2 };

  // Horizontal 72 pt = 10 ft = 120 in
  approx(segmentToRealInches({ x: 0, y: 0 }, { x: 72, y: 0 }, cal), 120);
  // Vertical 72 pt = 2 ft = 24 in
  approx(segmentToRealInches({ x: 0, y: 0 }, { x: 0, y: 72 }, cal), 24);
  // Diagonal: 21.6 pt X (= 3 ft) & 144 pt Y (= 4 ft) -> 5 ft = 60 in
  approx(segmentToRealInches({ x: 0, y: 0 }, { x: 21.6, y: 144 }, cal), 60);

  // Length markup
  const diag = makeMarkup({ type: "measure-length", points: [{ x: 0, y: 0 }, { x: 21.6, y: 144 }] });
  assert.equal(measurementLabel(diag, [cal], prefs), "5.00'");

  // Area & Perimeter: 72 pt × 72 pt = 10 ft × 2 ft = 20 ft², perimeter = 24 ft
  const rectPts = [{ x: 0, y: 0 }, { x: 72, y: 0 }, { x: 72, y: 72 }, { x: 0, y: 72 }];
  const area = computeMeasurement(makeMarkup({ type: "measure-area", points: rectPts }), [cal], prefs)!;
  approx(area.value, 20 * 144);
  approx(area.perimeterInches!, 24 * 12);
  assert.equal(measurementLabel(makeMarkup({ type: "measure-area", points: rectPts }), [cal], prefs), "20.00 ft²");

  // Volume: 20 ft² × 3 ft = 60 ft³
  const vol = makeMarkup({ type: "measure-volume", points: rectPts, depth: 3 });
  assert.equal(measurementLabel(vol, [cal], prefs), "60.00 ft³");

  // Radius: 72 pt × 72 pt -> rx = 5', ry = 1' -> max = 5'
  const rad = makeMarkup({ type: "measure-radius", points: [{ x: 0, y: 0 }, { x: 72, y: 72 }] });
  assert.equal(measurementLabel(rad, [cal], prefs), "R 5.00'");

  // Sketch-to-scale X/Y points per foot
  const ppu = sketchPointsPerUnitXY([cal], 0, { kind: "page" }, "ft");
  approx(ppu.x, 7.2); // 72 pt / 10 ft
  approx(ppu.y, 36); // 72 pt / 2 ft
});

test("Per-scale precision and fractional denom=1 formatting work accurately", () => {
  assert.equal(formatFtIn(14.7, 1), `1'-3"`);
  assert.equal(formatFtIn(14.3, 1), `1'-2"`);
  assert.equal(formatFtIn(23.7, 1), `2'-0"`);
  assert.equal(formatFtIn(12.25, 16), `1'-0 1/4"`);

  const prefsMetric: Preferences = { ...DEFAULT_PREFERENCES, defaultUnit: "m", precision: 1 };
  const calPrec3: Calibration = { id: "c1", page: 0, label: "1:100", pdfDistance: 72 / 25.4, realDistance: 100, unit: "mm", precision: 3 };
  const calPrec0: Calibration = { id: "c2", page: 1, label: "1:100", pdfDistance: 72 / 25.4, realDistance: 100, unit: "mm", precision: 0 };
  const seg = (page: number) => makeMarkup({ type: "measure-length", page, points: [{ x: 0, y: 0 }, { x: (72 / 25.4) * 12.34, y: 0 }] });

  assert.equal(measurementLabel(seg(0), [calPrec3, calPrec0], prefsMetric), "1.234 m");
  assert.equal(measurementLabel(seg(1), [calPrec3, calPrec0], prefsMetric), "1 m");
  // Fallback to prefs when calibration carries no precision override
  assert.equal(formatLength(39.37007874, prefsMetric, undefined), "1.0 m");

  const prefsFtIn: Preferences = { ...DEFAULT_PREFERENCES, defaultUnit: "ft-in", fractionPrecision: 8 };
  const calFrac16: Calibration = { id: "c3", page: 0, label: '1/4" = 1\'-0"', pdfDistance: 18, realDistance: 1, unit: "ft", fractionPrecision: 16 };
  assert.equal(formatLength(12 + 3 / 16, prefsFtIn, calFrac16), `1'-0 3/16"`);
});

test("Calibrate line preserves exact unrounded float pdfDistance until user edits paper field", () => {
  const draft0 = createScaleDraft({
    docId: "d1",
    page: 0,
    customPresets: [],
    prefs: DEFAULT_PREFERENCES,
  });
  const exactPts = 142.3456789;
  const afterCal = applyCalibratedLineToDraft(draft0, 2, exactPts);
  assert.equal(afterCal.mode, "custom");
  assert.equal(afterCal.page, 2);
  assert.equal(afterCal.focusAxis, "x");

  const resolved1 = resolveDraftScale({ ...afterCal, real: "5", realUnit: "m" }, []);
  assert.ok(typeof resolved1 !== "string");
  assert.equal(resolved1.pdfDistance, exactPts); // exact, NOT rounded via paper text!

  // Once user manually edits paper field, parsed paper value takes over
  const resolved2 = resolveDraftScale({ ...afterCal, paper: "50", paperUnit: "mm", real: "5", realUnit: "m" }, []);
  assert.ok(typeof resolved2 !== "string");
  approx(resolved2.pdfDistance, paperToPts(50, "mm"));
  assert.equal(resolved2.label, "1:100");

  // Calibrate Y axis keeps X untouched and sets separateY=true
  const afterCalY = applyCalibratedLineToDraft({ ...afterCal, calibratingAxis: "y" }, 2, 71.12345);
  assert.equal(afterCalY.separateY, true);
  assert.equal(afterCalY.focusAxis, "y");
  assert.equal(afterCalY.measuredPts, exactPts);
  assert.equal(afterCalY.yMeasuredPts, 71.12345);
  const resolvedXY = resolveDraftScale({ ...afterCalY, real: "5", realUnit: "m", yReal: "1", yRealUnit: "m" }, []);
  assert.ok(typeof resolvedXY !== "string");
  assert.equal(resolvedXY.pdfDistance, exactPts);
  assert.equal(resolvedXY.yScale?.pdfDistance, 71.12345);
  assert.ok(resolvedXY.label.startsWith("X: ") && resolvedXY.label.includes(", Y: "));
});

test("Custom preset matching and validation errors", () => {
  const custom: ScalePreset[] = [
    {
      id: "up1",
      label: `3/16" = 1'-0"`,
      pdfDistance: (72 * 3) / 16,
      realDistance: 1,
      unit: "ft",
      fractionPrecision: 16,
    },
    {
      id: "up2",
      label: "X: 1:100, Y: 1:20",
      pdfDistance: 72 / 25.4,
      realDistance: 100,
      unit: "mm",
      yScale: { label: "1:20", pdfDistance: 72 / 25.4, realDistance: 20, unit: "mm" },
    },
  ];
  const cal1: Calibration = { id: "x", page: 0, label: "custom", pdfDistance: (72 * 3) / 16, realDistance: 1, unit: "ft" };
  assert.equal(matchCalibrationPreset(cal1, custom)?.xKey, "custom:up1");

  const cal2: Calibration = {
    id: "y",
    page: 0,
    label: "xy",
    pdfDistance: 72 / 25.4,
    realDistance: 100,
    unit: "mm",
    yScale: { label: "1:20", pdfDistance: 72 / 25.4, realDistance: 20, unit: "mm" },
  };
  assert.deepEqual(matchCalibrationPreset(cal2, custom), { xKey: "custom:up2", combinedCustom: true });

  // Format axis label handles ft-in input without doubling quotes
  assert.equal(
    formatAxisLabel(18, 1.5, "ft-in", { paperText: "1/4", paperUnit: "in", realText: `1'-6"`, calibrated: false }),
    `1/4" = 1'-6"`,
  );
  assert.equal(
    formatAxisLabel(18, 1, "ft-in", { paperText: "1/4", paperUnit: "in", realText: "1", calibrated: false }),
    `1/4" = 1'-0"`,
  );

  // Validation rejects zero/invalid inputs
  const base = createScaleDraft({ docId: "d", page: 0, customPresets: [], prefs: DEFAULT_PREFERENCES, initialMode: "custom" });
  assert.equal(typeof resolveDraftScale({ ...base, paper: "0" }, []), "string");
  assert.equal(typeof resolveDraftScale({ ...base, real: "" }, []), "string");
  assert.equal(typeof resolveDraftScale({ ...base, separateY: true, yReal: "-5" }, []), "string");
});

test("applyPageScale and clearPageScale handle Current, All Pages, Selected, Custom, global expansion, and keep viewports", () => {
  const vp: Calibration = {
    id: "vp1",
    page: 1,
    name: "Detail A",
    viewport: { x: 10, y: 10, w: 100, h: 100 },
    label: "1:20",
    pdfDistance: 72 / 25.4,
    realDistance: 20,
    unit: "mm",
  };
  const scale100 = { label: "1:100", pdfDistance: 72 / 25.4, realDistance: 100, unit: "mm" as const };
  const scale50 = { label: "1:50", pdfDistance: 72 / 25.4, realDistance: 50, unit: "mm" as const };

  // Apply to All Pages creates one page=-1 entry and preserves viewport
  const r1 = applyPageScale([vp], 5, { kind: "all", page: 0, selectedPages: [], customText: "" }, scale100);
  assert.equal(r1.allPages, true);
  assert.equal(r1.calibrations.length, 2);
  assert.ok(r1.calibrations.some((c) => c.id === "vp1"));
  assert.ok(r1.calibrations.some((c) => c.page === -1 && c.label === "1:100"));

  // Apply 1:50 to Custom range "2, 4" (0-based pages 1 and 3)
  const r2 = applyPageScale(r1.calibrations, 5, { kind: "custom", page: 0, selectedPages: [], customText: "2, 4" }, scale50);
  assert.equal(calibrationForPage(r2.calibrations, 0)?.label, "1:100");
  assert.equal(calibrationForPage(r2.calibrations, 1)?.label, "1:50");
  assert.equal(calibrationForPage(r2.calibrations, 2)?.label, "1:100");
  assert.equal(calibrationForPage(r2.calibrations, 3)?.label, "1:50");
  assert.equal(calibrationForPage(r2.calibrations, 4)?.label, "1:100");
  assert.ok(r2.calibrations.some((c) => c.id === "vp1"));

  // Clear Current (page 0) when global -1 exists AND page 1 & 3 have explicit 1:50:
  // Page 0 becomes uncalibrated, pages 2 & 4 keep 1:100 (expanded), pages 1 & 3 keep 1:50, viewport kept!
  const r3 = clearPageScale(r2.calibrations, 5, { kind: "current", page: 0, selectedPages: [], customText: "" });
  assert.equal(calibrationForPage(r3.calibrations, 0), undefined);
  assert.equal(calibrationForPage(r3.calibrations, 1)?.label, "1:50");
  assert.equal(calibrationForPage(r3.calibrations, 2)?.label, "1:100");
  assert.equal(calibrationForPage(r3.calibrations, 3)?.label, "1:50");
  assert.equal(calibrationForPage(r3.calibrations, 4)?.label, "1:100");
  assert.ok(r3.calibrations.some((c) => c.id === "vp1"));
  assert.equal(targetHasPageScale(r3.calibrations, 5, { kind: "current", page: 0, selectedPages: [], customText: "" }), false);
  assert.equal(targetHasPageScale(r3.calibrations, 5, { kind: "current", page: 1, selectedPages: [], customText: "" }), true);

  // Selected pages out-of-range / deduplication
  assert.deepEqual(resolveTargetPages(5, { kind: "selected", page: 0, selectedPages: [3, 1, 1, 99, -2], customText: "" }), [1, 3]);

  // Empty custom range is a safe no-op
  const rEmpty = applyPageScale(r3.calibrations, 5, { kind: "custom", page: 0, selectedPages: [], customText: "99-100" }, scale50);
  assert.deepEqual(rEmpty.appliedPages, []);
  assert.equal(rEmpty.calibrations, r3.calibrations);

  // Clear All removes all page scales and preserves viewport
  const rCleared = clearPageScale(r3.calibrations, 5, { kind: "all", page: 0, selectedPages: [], customText: "" });
  assert.equal(rCleared.calibrations.length, 1);
  assert.equal(rCleared.calibrations[0].id, "vp1");
});

test("suggestedDisplayUnit and companionUnitsFor respect metric/imperial boundaries", () => {
  // Metric user on 'm' picking metric preset keeps 'm'
  assert.equal(suggestedDisplayUnit("mm", "mm", "m"), "m");
  // Metric user on 'mm' picking architectural preset switches to 'ft-in'
  assert.equal(suggestedDisplayUnit("ft", "ft-in", "mm"), "ft-in");
  // Imperial user on 'ft-in' picking metric preset switches to 'mm'
  assert.equal(suggestedDisplayUnit("mm", "mm", "ft-in"), "mm");
  // Imperial user on 'ft' picking engineering preset keeps 'ft'
  assert.equal(suggestedDisplayUnit("ft", "ft", "ft"), "ft");

  // Companion units switch area/volume when crossing metric <-> imperial, and stay put within same system
  assert.deepEqual(companionUnitsFor("ft-in", DEFAULT_PREFERENCES), {
    defaultUnit: "ft-in",
    areaUnit: "ft2",
    volumeUnit: "ft3",
  });
  assert.deepEqual(companionUnitsFor("m", DEFAULT_PREFERENCES), { defaultUnit: "m" });
  assert.deepEqual(companionUnitsFor("mm", DEFAULT_PREFERENCES), {});
});

test("switchDraftMode syncs Preset <-> Custom without clobbering calibrated lines", () => {
  // Preset (1/4" = 1'-0") -> Custom prefills 0.25 in = 1 ft-in
  const d0 = createScaleDraft({ docId: "d1", page: 0, customPresets: [], prefs: DEFAULT_PREFERENCES });
  const quarterIdx = SCALE_PRESETS.findIndex((p) => p.label === '1/4" = 1\'-0"');
  const dCustom = switchDraftMode({ ...d0, presetKey: `builtin:${quarterIdx}` }, "custom", []);
  assert.equal(dCustom.mode, "custom");
  assert.equal(dCustom.paperUnit, "in");
  assert.equal(dCustom.paper, "0.25");
  assert.equal(dCustom.real, "1");
  assert.equal(dCustom.realUnit, "ft-in");

  // Custom (1 mm = 50 mm) -> Preset highlights 1:50
  const fiftyIdx = SCALE_PRESETS.findIndex((p) => p.label === "1:50");
  const dBack = switchDraftMode({ ...dCustom, paper: "1", paperUnit: "mm", real: "50", realUnit: "mm" }, "preset", []);
  assert.equal(dBack.mode, "preset");
  assert.equal(dBack.presetKey, `builtin:${fiftyIdx}`);

  // Calibrated line stays intact across Custom -> Preset -> Custom
  const calLine = applyCalibratedLineToDraft(d0, 0, 142.3456);
  const toPreset = switchDraftMode(calLine, "preset", []);
  const backToCustom = switchDraftMode(toPreset, "custom", []);
  assert.equal(backToCustom.measuredPts, 142.3456);
  assert.equal(backToCustom.paper, calLine.paper);
});

test("Regression: smart quotes, inch marks, ft-in formatting, metric ratios, and ft-in preset round-trip", () => {
  // Smart quotes and optional trailing inch marks
  approx(parseScaleNumber("10’-6”", true), 10.5);
  approx(parseScaleNumber("10′-6″", true), 10.5);
  approx(parseScaleNumber(`1/4"`, false, true), 0.25);
  approx(parseScaleNumber(`6"`, false, true), 6);
  assert.ok(Number.isNaN(parseScaleNumber(`1/4"`, false, false)));
  assert.ok(Number.isNaN(parseScaleNumber(`"`, false, true)));

  // Non-integer ft-in formats as proper feet-inches (not "1.5'-0\"")
  assert.equal(
    formatAxisLabel(18, 1.5, "ft-in", { paperText: "1/4", paperUnit: "in", realText: "1.5", calibrated: false }),
    `1/4" = 1'-6"`,
  );
  // Metric non-integer ratio >= 20 keeps precision, and enlargement scales format as N:1
  assert.equal(
    formatAxisLabel(paperToPts(1, "mm"), 25.25, "mm", { paperText: "1", paperUnit: "mm", realText: "25.25", calibrated: false }),
    "1:25.25",
  );
  assert.equal(
    formatAxisLabel(paperToPts(2, "mm"), 1, "mm", { paperText: "2", paperUnit: "mm", realText: "1", calibrated: false }),
    "2:1",
  );

  // Preset (1/4" = 1'-0") -> Custom (realUnit="ft-in") -> Preset round-trips back to 1/4" = 1'-0"
  const quarterIdx = SCALE_PRESETS.findIndex((p) => p.label === '1/4" = 1\'-0"');
  const d0 = createScaleDraft({ docId: "d1", page: 0, customPresets: [], prefs: DEFAULT_PREFERENCES });
  const dCustom = switchDraftMode({ ...d0, presetKey: `builtin:${quarterIdx}` }, "custom", []);
  const dRoundTrip = switchDraftMode(dCustom, "preset", []);
  assert.equal(dRoundTrip.presetKey, `builtin:${quarterIdx}`);

  // 1 cm = 1 m matches built-in 1:100
  const hundredIdx = SCALE_PRESETS.findIndex((p) => p.label === "1:100");
  const dCmM = switchDraftMode({ ...dCustom, paper: "1", paperUnit: "cm", real: "1", realUnit: "m" }, "preset", []);
  assert.equal(dCmM.presetKey, `builtin:${hundredIdx}`);
});

test("Regression: toggleSeparateY splits combined presets and seeds Y from X, and full-doc custom range drops shadowed page=-1", () => {
  const fiftyIdx = SCALE_PRESETS.findIndex((p) => p.label === "1:50");
  const hundredIdx = SCALE_PRESETS.findIndex((p) => p.label === "1:100");
  const twentyIdx = SCALE_PRESETS.findIndex((p) => p.label === "1:20");

  // Normal preset 1:50 -> toggle Separate Y ON seeds Y to 1:50 (same as X)
  const d0 = createScaleDraft({ docId: "d1", page: 0, customPresets: [], prefs: DEFAULT_PREFERENCES });
  const d50 = { ...d0, presetKey: `builtin:${fiftyIdx}` };
  const dSep = toggleSeparateY(d50, true, []);
  assert.equal(dSep.separateY, true);
  assert.equal(dSep.presetKey, `builtin:${fiftyIdx}`);
  assert.equal(dSep.yPresetKey, `builtin:${fiftyIdx}`);

  // Combined custom preset (X: 1:100, Y: 1:20) -> toggle Separate Y ON splits to standalone X and Y presets
  const combined: ScalePreset[] = [
    {
      id: "comb1",
      label: "X: 1:100, Y: 1:20",
      pdfDistance: paperToPts(1, "mm"),
      realDistance: 100,
      unit: "mm",
      yScale: { label: "1:20", pdfDistance: paperToPts(1, "mm"), realDistance: 20, unit: "mm" },
    },
  ];
  const dSplit = toggleSeparateY({ ...d0, presetKey: "custom:comb1" }, true, combined);
  assert.equal(dSplit.mode, "preset");
  assert.equal(dSplit.separateY, true);
  assert.equal(dSplit.presetKey, `builtin:${hundredIdx}`);
  assert.equal(dSplit.yPresetKey, `builtin:${twentyIdx}`);

  // Applying a Custom range that covers ALL pages drops any shadowed page=-1 global scale
  const scale100 = { label: "1:100", pdfDistance: paperToPts(1, "mm"), realDistance: 100, unit: "mm" as const };
  const scale50 = { label: "1:50", pdfDistance: paperToPts(1, "mm"), realDistance: 50, unit: "mm" as const };
  const rAll = applyPageScale([], 3, { kind: "all", page: 0, selectedPages: [], customText: "" }, scale100);
  const rCustomAll = applyPageScale(rAll.calibrations, 3, { kind: "custom", page: 0, selectedPages: [], customText: "1-3" }, scale50);
  assert.equal(rCustomAll.calibrations.some((c) => c.page === -1), false);
  assert.equal(rCustomAll.calibrations.length, 3);
  assert.equal(calibrationForPage(rCustomAll.calibrations, 0)?.label, "1:50");
  assert.equal(calibrationForPage(rCustomAll.calibrations, 2)?.label, "1:50");
});

test("prepareApplyToPagesDraft carries unapplied ScalePanel edits and picks Selected vs All Pages", () => {
  const base = createScaleDraft({
    docId: "d1",
    page: 1,
    customPresets: [],
    prefs: DEFAULT_PREFERENCES,
    initialMode: "custom",
  });
  const edited = {
    ...base,
    paper: "1/4",
    paperUnit: "in" as const,
    real: `10'-6"`,
    realUnit: "ft-in" as const,
    separateY: true,
    yPaper: "1/2",
    yPaperUnit: "in" as const,
    yReal: "5",
    yRealUnit: "ft" as const,
    calibratingAxis: "y" as const,
    focusAxis: "y" as const,
  };

  // No multi-selection -> defaults to All Pages while preserving all unapplied edits & pending display unit
  const toAll = prepareApplyToPagesDraft({
    draft: edited,
    page: 1,
    presetMatched: false,
    pendingDisplayUnit: "ft-in",
    selectedPages: [1],
  });
  assert.equal(toAll.title, "Apply Scale to Pages");
  assert.equal(toAll.mode, "custom");
  assert.equal(toAll.pageRangeKind, "all");
  assert.deepEqual(toAll.selectedPages, [1]);
  assert.equal(toAll.paper, "1/4");
  assert.equal(toAll.real, `10'-6"`);
  assert.equal(toAll.separateY, true);
  assert.equal(toAll.yPaper, "1/2");
  assert.equal(toAll.yReal, "5");
  assert.equal(toAll.displayUnit, "ft-in");
  assert.equal(toAll.calibratingAxis, undefined);
  assert.equal(toAll.focusAxis, undefined);

  // >1 thumbnails selected -> defaults to Selected (sorted & deduplicated)
  const toSelected = prepareApplyToPagesDraft({
    draft: edited,
    page: 1,
    presetMatched: false,
    selectedPages: [4, 1, 4, 2],
  });
  assert.equal(toSelected.pageRangeKind, "selected");
  assert.deepEqual(toSelected.selectedPages, [1, 2, 4]);

  // Active non-preset calibration when user clicked Preset tab without picking a preset:
  // carries Custom mode instead of silently replacing the page's custom scale with fallback preset.
  const customCal: Calibration = {
    id: "cal-custom",
    page: 1,
    label: "1:98",
    pdfDistance: paperToPts(1, "mm"),
    realDistance: 98,
    unit: "mm",
  };
  const customPanelDraft = {
    ...createScaleDraft({ docId: "d1", page: 1, cal: customCal, customPresets: [], prefs: DEFAULT_PREFERENCES }),
    mode: "preset" as const,
  };
  const preserved = prepareApplyToPagesDraft({
    draft: customPanelDraft,
    page: 1,
    pageCal: customCal,
    presetMatched: false,
  });
  assert.equal(preserved.mode, "custom");
  assert.equal(preserved.real, "98");
  assert.equal(preserved.pageRangeKind, "all");
});

test("fallbackDeletedPreset resets deleted custom X/Y preset keys to a valid built-in fallback", () => {
  const fallback = defaultPresetKeyForPrefs(DEFAULT_PREFERENCES);
  assert.ok(resolvePresetKey(fallback, []));

  const d0 = createScaleDraft({ docId: "d1", page: 0, customPresets: [], prefs: DEFAULT_PREFERENCES });
  const fiftyIdx = SCALE_PRESETS.findIndex((p) => p.label === "1:50");
  const dCustomY = { ...d0, separateY: true, presetKey: `builtin:${fiftyIdx}`, yPresetKey: "custom:y1" };

  // Deleting custom Y preset resets yPresetKey to fallback without touching X
  const resY = fallbackDeletedPreset(dCustomY, "custom:y1", DEFAULT_PREFERENCES);
  assert.equal(resY.xReset, false);
  assert.equal(resY.yReset, true);
  assert.equal(resY.draft.presetKey, `builtin:${fiftyIdx}`);
  assert.equal(resY.draft.yPresetKey, fallback);

  // Deleting a custom preset bound to BOTH X and Y resets both
  const dBoth = { ...d0, separateY: true, presetKey: "custom:shared", yPresetKey: "custom:shared" };
  const resBoth = fallbackDeletedPreset(dBoth, "custom:shared", DEFAULT_PREFERENCES);
  assert.equal(resBoth.xReset, true);
  assert.equal(resBoth.yReset, true);
  assert.equal(resBoth.draft.presetKey, fallback);
  assert.equal(resBoth.draft.yPresetKey, fallback);

  // Deleting an unrelated preset is a no-op
  const resNone = fallbackDeletedPreset(dCustomY, "custom:other", DEFAULT_PREFERENCES);
  assert.equal(resNone.xReset, false);
  assert.equal(resNone.yReset, false);
  assert.equal(resNone.draft, dCustomY);

  // REAL_SCALE_UNITS includes ft-in (shared with ViewportDialog)
  assert.ok(REAL_SCALE_UNITS.some((u) => u.id === "ft-in"));
});

test("activeCalibrationAxis isolates X vs Y and suppresses highlights during viewport or dialog states", () => {
  const baseDraft = createScaleDraft({ docId: "docA", page: 0, customPresets: [], prefs: DEFAULT_PREFERENCES });

  assert.equal(
    activeCalibrationAxis({ tool: "select", docId: "docA", dialog: "none", viewportDraft: null, scaleDraft: baseDraft }),
    null,
  );
  assert.equal(
    activeCalibrationAxis({
      tool: "calibrate",
      docId: "docA",
      dialog: "none",
      viewportDraft: null,
      scaleDraft: { ...baseDraft, calibratingAxis: "x" },
    }),
    "x",
  );
  assert.equal(
    activeCalibrationAxis({
      tool: "calibrate",
      docId: "docA",
      dialog: "none",
      viewportDraft: null,
      scaleDraft: { ...baseDraft, calibratingAxis: "y" },
    }),
    "y",
  );
  // Viewport calibration must not highlight page-scale Calibrate buttons
  assert.equal(
    activeCalibrationAxis({
      tool: "calibrate",
      docId: "docA",
      dialog: "none",
      viewportDraft: { docId: "docA" },
      scaleDraft: { ...baseDraft, calibratingAxis: "y" },
    }),
    null,
  );
  // Open SetScale / calibrate / pageScales dialogs must not highlight page-scale buttons
  for (const dialog of ["setScale", "calibrate", "pageScales"]) {
    assert.equal(
      activeCalibrationAxis({
        tool: "calibrate",
        docId: "docA",
        dialog,
        viewportDraft: null,
        scaleDraft: { ...baseDraft, calibratingAxis: "x" },
      }),
      null,
    );
  }
  // Calibration started without a draft (or from another doc) falls back to X axis
  assert.equal(
    activeCalibrationAxis({ tool: "calibrate", docId: "docA", dialog: "none", viewportDraft: null, scaleDraft: null }),
    "x",
  );
  assert.equal(
    activeCalibrationAxis({
      tool: "calibrate",
      docId: "docB",
      dialog: "none",
      viewportDraft: null,
      scaleDraft: { ...baseDraft, calibratingAxis: "y" },
    }),
    "x",
  );
});

test("prepareApplyToPagesDraft preserves unmatched Y calibration after custom Y deletion and clamps page range", () => {
  const fiftyIdx = SCALE_PRESETS.findIndex((p) => p.label === "1:50");
  const calWithCustomY: Calibration = {
    id: "c-xy-del",
    page: 0,
    label: "X: 1:50, Y: 1:33",
    pdfDistance: paperToPts(1, "mm"),
    realDistance: 50,
    unit: "mm",
    yScale: { label: "1:33", pdfDistance: paperToPts(1, "mm"), realDistance: 33, unit: "mm" },
  };
  const customY: ScalePreset = {
    id: "y33",
    label: "1:33",
    pdfDistance: paperToPts(1, "mm"),
    realDistance: 33,
    unit: "mm",
  };
  const matchedDraft = createScaleDraft({
    docId: "d1",
    page: 0,
    cal: calWithCustomY,
    customPresets: [customY],
    prefs: DEFAULT_PREFERENCES,
  });
  assert.equal(matchedDraft.mode, "preset");
  assert.equal(matchedDraft.presetKey, `builtin:${fiftyIdx}`);
  assert.equal(matchedDraft.yPresetKey, "custom:y33");

  // Simulate deleting custom:y33: yPresetKey falls back, yPresetMatched becomes false
  const { draft: afterDel, xReset, yReset } = fallbackDeletedPreset(matchedDraft, "custom:y33", DEFAULT_PREFERENCES);
  assert.equal(xReset, false);
  assert.equal(yReset, true);

  // Apply Scale to Pages must switch to Custom so Y=1:33 isn't silently replaced by fallback 1:100
  const applyDraft = prepareApplyToPagesDraft({
    draft: afterDel,
    docId: "d1",
    page: 0,
    numPages: 3,
    pageCal: calWithCustomY,
    presetMatched: true,
    yPresetMatched: false,
    selectedPages: [0, 99, -1],
  });
  assert.equal(applyDraft.mode, "custom");
  assert.equal(applyDraft.real, "50");
  assert.equal(applyDraft.yReal, "33");
  assert.equal(applyDraft.separateY, true);
  // Out-of-range pages are stripped before deciding Selected vs All Pages
  assert.deepEqual(applyDraft.selectedPages, [0]);
  assert.equal(applyDraft.pageRangeKind, "all");
  assert.deepEqual(normalizeSelectedPages([3, 1, 1, -2, 10], 4), [1, 3]);
});

test("prepareCalibrationDraft carries selected Preset units and Separate Y preset into Custom calibration", () => {
  const quarterIdx = SCALE_PRESETS.findIndex((p) => p.label === '1/4" = 1\'-0"');
  const eighthIdx = SCALE_PRESETS.findIndex((p) => p.label === '1/8" = 1\'-0"');
  const d0 = createScaleDraft({ docId: "d1", page: 0, customPresets: [], prefs: DEFAULT_PREFERENCES });
  // Metric defaults initially: mm / 100 mm
  assert.equal(d0.paperUnit, "mm");
  assert.equal(d0.realUnit, "mm");

  // User picks imperial presets on Preset tab (with Separate Y) then clicks Calibrate X
  const presetDraft = {
    ...d0,
    mode: "preset" as const,
    separateY: true,
    presetKey: `builtin:${quarterIdx}`,
    yPresetKey: `builtin:${eighthIdx}`,
  };
  const calX = prepareCalibrationDraft(presetDraft, "x", []);
  assert.equal(calX.mode, "custom");
  assert.equal(calX.calibratingAxis, "x");
  assert.equal(calX.paperUnit, "in");
  assert.equal(calX.realUnit, "ft-in");
  assert.equal(calX.separateY, true);
  assert.equal(calX.yPaperUnit, "in");
  assert.equal(calX.yPaper, "0.125");
  assert.equal(calX.yReal, "1");
  assert.equal(calX.yRealUnit, "ft-in");

  // Calibrating Y from a uniform Preset seeds Y's units from X
  const uniformArch = { ...d0, mode: "preset" as const, separateY: false, presetKey: `builtin:${quarterIdx}` };
  const calY = prepareCalibrationDraft(uniformArch, "y", []);
  assert.equal(calY.mode, "custom");
  assert.equal(calY.separateY, true);
  assert.equal(calY.calibratingAxis, "y");
  assert.equal(calY.paperUnit, "in");
  assert.equal(calY.yPaperUnit, "in");
  assert.equal(calY.yRealUnit, "ft-in");
});
