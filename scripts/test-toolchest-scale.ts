import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_PREFERENCES,
  type Calibration,
  type Markup,
  type ScalePreset,
  type ToolPreset,
  type ToolScale,
  type ToolSet,
} from "../src/types";
import {
  effectiveToolScale,
  sameToolScale,
  scaleShapes,
  toolScaleFactor,
} from "../src/core/toolShape";
import {
  applyCalibratedLineToToolSetDraft,
  createToolSetScaleDraft,
  resolveToolSetScaleDraft,
  switchToolSetScaleMode,
} from "../src/core/toolSetScale";
import { findSetForTool, resolveLivePreset, useToolChest } from "../src/store/toolchestStore";
import { useAppStore } from "../src/store/appStore";
import { useDocStore, type OpenDoc } from "../src/store/docStore";
import { createPresetMarkups } from "../src/core/markupFactory";
import { ToolChestPanel } from "../src/components/panels/ToolChestPanel";
import { ToolSetScaleDialog } from "../src/components/ToolSetScaleDialog";

const PT_PER_MM = 72 / 25.4;

const approx = (a: number, b: number, eps = 1e-5) => {
  assert.ok(Math.abs(a - b) <= eps, `expected ${a} ≈ ${b} (diff ${Math.abs(a - b)})`);
};

const scale1to20: ToolScale = { label: "1:20", pdfDistance: PT_PER_MM, realDistance: 20, unit: "mm" };
const scale1to100: ToolScale = { label: "1:100", pdfDistance: PT_PER_MM, realDistance: 100, unit: "mm" };
const scale1to5: ToolScale = { label: "1:5", pdfDistance: PT_PER_MM, realDistance: 5, unit: "mm" };
const scaleQuarterIn: ToolScale = { label: '1/4" = 1\'-0"', pdfDistance: 18, realDistance: 1, unit: "ft" };

function calFrom(s: ToolScale): Calibration {
  return { id: "cal-1", page: 0, ...s };
}

function makePreset(overrides: Partial<ToolPreset> = {}): ToolPreset {
  return {
    id: "t1",
    name: "610UB125",
    type: "stamp",
    mode: "drawing",
    version: 2,
    defaults: {
      color: "#ff0000",
      fillColor: "",
      opacity: 1,
      fillOpacity: 1,
      lineWidth: 1,
      lineStyle: "solid",
      fontSize: 12,
      fontFamily: "Helvetica",
      bold: false,
      italic: false,
      arrowStart: false,
      arrowEnd: false,
    },
    shapes: [
      {
        type: "rectangle",
        points: [
          { x: 0, y: 0 },
          { x: 30, y: 80 },
        ],
      },
    ],
    ...overrides,
  };
}

function makeMarkup(overrides: Partial<Markup> = {}): Markup {
  return {
    id: "m1",
    type: "rectangle",
    page: 0,
    points: [
      { x: 10, y: 20 },
      { x: 40, y: 60 },
    ],
    subject: "Beam",
    author: "Test",
    createdAt: 0,
    modifiedAt: 0,
    color: "#000000",
    fillColor: "",
    opacity: 1,
    fillOpacity: 1,
    lineWidth: 1,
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
    ...overrides,
  };
}

describe("Tool Chest Dynamic Scale math (effectiveToolScale & toolScaleFactor)", () => {
  it("inherits Tool Set scale when active and scales geometry accurately across sheets", () => {
    const set: ToolSet = { id: "s1", name: "UB's", tools: [makePreset()], scale: scale1to20, scaleEnabled: true };
    const p = set.tools[0];
    assert.deepEqual(effectiveToolScale(p, set), scale1to20);
    // 1:20 symbol placed onto a 1:100 sheet shrinks to 0.2x on paper
    approx(toolScaleFactor(p, calFrom(scale1to100), set), 0.2);
    // 1:20 symbol placed onto a 1:5 detail enlarges to 4.0x on paper
    approx(toolScaleFactor(p, calFrom(scale1to5), set), 4.0);
    // Same scale -> 1.0x
    approx(toolScaleFactor(p, calFrom(scale1to20), set), 1.0);
    // Metric 1:20 placed onto architectural 1/4" = 1'-0" (1:48) -> 20 / 48
    approx(toolScaleFactor(p, calFrom(scaleQuarterIn), set), 20 / 48);
    // Uncalibrated page -> 1.0x
    assert.equal(toolScaleFactor(p, undefined, set), 1);

    const scaled = scaleShapes(p.shapes!, toolScaleFactor(p, calFrom(scale1to100), set));
    approx(scaled[0].points[1].x, 6);
    approx(scaled[0].points[1].y, 16);
  });

  it("treats omitted scaleEnabled as active when set.scale is present", () => {
    const set: ToolSet = { id: "s1", name: "UB's", tools: [makePreset()], scale: scale1to20 };
    assert.deepEqual(effectiveToolScale(set.tools[0], set), scale1to20);
    approx(toolScaleFactor(set.tools[0], calFrom(scale1to100), set), 0.2);
  });

  it("suspends scaling when Tool Set scaleEnabled is false", () => {
    const set: ToolSet = { id: "s1", name: "UB's", tools: [makePreset()], scale: scale1to20, scaleEnabled: false };
    assert.equal(effectiveToolScale(set.tools[0], set), undefined);
    assert.equal(toolScaleFactor(set.tools[0], calFrom(scale1to100), set), 1);
  });

  it("honors paper-sized tools even inside an active scaled Tool Set", () => {
    const p = makePreset({ scaleMode: "paper" });
    const set: ToolSet = { id: "s1", name: "UB's", tools: [p], scale: scale1to20, scaleEnabled: true };
    assert.equal(effectiveToolScale(p, set), undefined);
    assert.equal(toolScaleFactor(p, calFrom(scale1to100), set), 1);
  });

  it("preserves backward compatibility with per-tool scales in unscaled sets", () => {
    const p = makePreset({ scale: scale1to100 });
    const set: ToolSet = { id: "s1", name: "My Tools", tools: [p] };
    assert.deepEqual(effectiveToolScale(p, set), scale1to100);
    approx(toolScaleFactor(p, calFrom(scale1to20), set), 5.0);
  });

  it("handles degenerate/zero scale values safely without NaN or Infinity", () => {
    const bad: ToolScale = { label: "bad", pdfDistance: 0, realDistance: 10, unit: "mm" };
    const set: ToolSet = { id: "s1", name: "Bad", tools: [makePreset()], scale: bad, scaleEnabled: true };
    assert.equal(toolScaleFactor(set.tools[0], calFrom(scale1to20), set), 1);
    assert.equal(sameToolScale(bad, scale1to20), false);
    assert.equal(sameToolScale(scale1to20, { label: "1 cm = 200 mm", pdfDistance: PT_PER_MM * 10, realDistance: 200, unit: "mm" }), true);
  });
});

describe("ToolSetScaleDraft pure logic (Preset, Custom, Calibrate)", () => {
  const customPresets: ScalePreset[] = [
    { id: "cp-1", label: "1:33.33", pdfDistance: PT_PER_MM, realDistance: 33.33, unit: "mm" },
  ];

  it("matches existing built-in preset scales cleanly on open", () => {
    const draft = createToolSetScaleDraft({
      setId: "s1",
      setName: "UB's",
      scale: scale1to20,
      customPresets,
      prefs: DEFAULT_PREFERENCES,
    });
    assert.equal(draft.mode, "preset");
    const resolved = resolveToolSetScaleDraft(draft, customPresets);
    assert.notEqual(typeof resolved, "string");
    if (typeof resolved !== "string") {
      assert.equal(resolved.label, "1:20");
      assert.equal(sameToolScale(resolved, scale1to20), true);
    }
  });

  it("switches Preset <-> Custom cleanly and supports fractions & ft-in", () => {
    const draft = createToolSetScaleDraft({
      setId: "s1",
      setName: "Details",
      scale: scale1to20,
      customPresets,
      prefs: DEFAULT_PREFERENCES,
    });
    const custom = switchToolSetScaleMode(draft, "custom", customPresets);
    assert.equal(custom.mode, "custom");
    assert.equal(custom.paperUnit, "mm");
    assert.equal(custom.real, "20");

    const archDraft = { ...custom, paper: "1/4", paperUnit: "in" as const, real: "1'-0\"", realUnit: "ft-in" as const };
    const archRes = resolveToolSetScaleDraft(archDraft, customPresets);
    assert.notEqual(typeof archRes, "string");
    if (typeof archRes !== "string") {
      approx(archRes.pdfDistance, 18);
      approx(archRes.realDistance, 1);
      assert.equal(sameToolScale(archRes, scaleQuarterIn), true);
    }

    const backToPreset = switchToolSetScaleMode(archDraft, "preset", customPresets);
    assert.equal(backToPreset.mode, "preset");
    const backRes = resolveToolSetScaleDraft(backToPreset, customPresets);
    assert.notEqual(typeof backRes, "string");
    if (typeof backRes !== "string") {
      assert.equal(sameToolScale(backRes, scaleQuarterIn), true);
    }
  });

  it("applies calibrated paper length exactly and rejects invalid inputs", () => {
    const base = createToolSetScaleDraft({
      setId: "s1",
      setName: "Site",
      customPresets,
      prefs: DEFAULT_PREFERENCES,
    });
    const calDraft = applyCalibratedLineToToolSetDraft(base, 141.73228346); // exactly 50 mm
    assert.equal(calDraft.mode, "custom");
    assert.equal(calDraft.focusReal, true);
    const withReal = { ...calDraft, real: "5000", realUnit: "mm" as const }; // 50 mm = 5000 mm -> 1:100
    const res = resolveToolSetScaleDraft(withReal, customPresets);
    assert.notEqual(typeof res, "string");
    if (typeof res !== "string") {
      assert.equal(res.label, "1:100");
      assert.equal(sameToolScale(res, scale1to100), true);
    }

    assert.equal(typeof resolveToolSetScaleDraft({ ...withReal, real: "0" }, customPresets), "string");
    assert.equal(typeof resolveToolSetScaleDraft({ ...withReal, paper: "-5" }, customPresets), "string");
    assert.equal(typeof resolveToolSetScaleDraft({ ...withReal, real: "abc" }, customPresets), "string");
  });
});

describe("useToolChest store Tool Set Scale actions", () => {
  it("sets, toggles, removes set scale and preserves scales across copy/move/capture", () => {
    const pPaper = makePreset({ id: "t-paper", scale: scale1to5, scaleMode: "paper" });
    const pScaled = makePreset({ id: "t-scaled", scale: scale1to5, scaleMode: "scaled" });
    useToolChest.setState({
      loaded: true,
      recentTools: [],
      sets: [
        { id: "set-a", name: "Steel", tools: [pPaper, pScaled] },
        { id: "set-b", name: "My Tools", tools: [] },
      ],
    });

    const tc = useToolChest.getState();
    tc.setSetScale("set-a", scale1to20);
    let setA = useToolChest.getState().sets.find((s) => s.id === "set-a")!;
    assert.deepEqual(setA.scale, scale1to20);
    assert.equal(setA.scaleEnabled, true);
    // Per-tool override cleared, but paper pin preserved
    assert.equal(setA.tools[0].scale, undefined);
    assert.equal(setA.tools[0].scaleMode, "paper");
    assert.equal(setA.tools[1].scale, undefined);
    assert.equal(setA.tools[1].scaleMode, "scaled");

    // Toggle OFF preserves baseline scale
    tc.toggleSetScale("set-a");
    setA = useToolChest.getState().sets.find((s) => s.id === "set-a")!;
    assert.deepEqual(setA.scale, scale1to20);
    assert.equal(setA.scaleEnabled, false);

    // Toggle back ON
    tc.toggleSetScale("set-a");
    setA = useToolChest.getState().sets.find((s) => s.id === "set-a")!;
    assert.equal(setA.scaleEnabled, true);

    // Capture markup matching set-a's scale (1:20) -> inherits set scale (tool.scale undefined)
    tc.addMarkupsToSet("set-a", [makeMarkup()], scale1to20);
    setA = useToolChest.getState().sets.find((s) => s.id === "set-a")!;
    const capturedMatch = setA.tools[setA.tools.length - 1];
    assert.equal(capturedMatch.scale, undefined);

    // Copy tool from scaled set-a into unscaled set-b -> carries 1:20 onto the copy!
    tc.copyToolToSet(capturedMatch, "set-b", "set-a");
    let setB = useToolChest.getState().sets.find((s) => s.id === "set-b")!;
    assert.equal(setB.tools.length, 1);
    assert.equal(sameToolScale(setB.tools[0].scale, scale1to20), true);

    // Move tool from scaled set-a into unscaled set-b -> carries 1:20 onto moved tool!
    tc.moveToolToSet("set-a", "t-scaled", "set-b");
    setB = useToolChest.getState().sets.find((s) => s.id === "set-b")!;
    const moved = setB.tools.find((t) => t.id === "t-scaled")!;
    assert.equal(sameToolScale(moved.scale, scale1to20), true);
    assert.equal(findSetForTool(useToolChest.getState().sets, "t-scaled")?.id, "set-b");

    // Remove scale clears both scale and scaleEnabled
    tc.removeSetScale("set-a");
    setA = useToolChest.getState().sets.find((s) => s.id === "set-a")!;
    assert.equal(setA.scale, undefined);
    assert.equal(setA.scaleEnabled, undefined);
  });
});

describe("End-to-end placement via createPresetMarkups with Tool Set Scale, Viewports & Groups", () => {
  it("resizes stamps and multi-markup groups across page scales, viewports, toggle ON/OFF, and Remove Scale", () => {
    const doc: OpenDoc = {
      id: "doc-tc-scale",
      name: "Structural.pdf",
      numPages: 1,
      pageSizes: [{ w: 842, h: 595 }],
      pageRotations: [0],
      pageLabels: ["S-101"],
      currentPage: 0,
      zoom: 1,
      fitMode: "custom",
      viewMode: "single",
      markups: [],
      bookmarks: [],
      calibrations: [
        // Page scale: 1:100
        { id: "c-page", page: 0, ...scale1to100 },
        // Detail viewport at (500..800, 50..350) at 1:5
        { id: "c-vp", page: 0, ...scale1to5, name: "Detail A", viewport: { x: 500, y: 50, w: 300, h: 300 } },
      ],
      layers: [{ name: "Default", visible: true, locked: false }],
      customColumns: [],
      spaces: [],
      flags: [],
      formFields: [],
      guides: [],
      meta: { title: "", author: "", subject: "", keywords: "", creator: "", producer: "" },
      dirty: false,
    };
    useDocStore.setState({ docs: [doc], activeId: doc.id, selection: [] });

    const ubStamp = makePreset({
      id: "ub-610",
      name: "610UB125",
      type: "stamp",
      shapes: [
        {
          type: "stamp",
          points: [{ x: 0, y: 0 }],
          width: 34,
          height: 88,
          imageData: "data:application/pdf;base64,JVBERi0xLjU=",
        },
      ],
    });
    const timberGroup = makePreset({
      id: "timber-90x45",
      name: "90x45",
      type: "polygon",
      shapes: [
        {
          type: "polygon",
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
            { x: 10, y: 5 },
            { x: 0, y: 5 },
          ],
          groupKey: "btx-grp-0",
        },
        {
          type: "line",
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 5 },
          ],
          groupKey: "btx-grp-0",
        },
        {
          type: "line",
          points: [
            { x: 10, y: 0 },
            { x: 0, y: 5 },
          ],
          groupKey: "btx-grp-0",
        },
      ],
    });

    useToolChest.setState({
      loaded: true,
      recentTools: [],
      sets: [
        { id: "set-ub", name: "UB's", tools: [ubStamp], scale: scale1to20, scaleEnabled: true },
        { id: "set-timber", name: "Timber Sections", tools: [timberGroup], scale: scale1to100, scaleEnabled: true },
      ],
    });
    useAppStore.getState().setPendingPreset(ubStamp, "set-ub");

    // 1. Place 1:20 UB stamp onto 1:100 page -> 0.2x size
    const onPlan = createPresetMarkups(doc.id, 0, ubStamp, { x: 200, y: 200 });
    approx(onPlan.scale, 0.2);
    assert.equal(onPlan.sourceScale?.label, "1:20");
    assert.equal(onPlan.markups.length, 1);
    approx(onPlan.markups[0].width!, 34 * 0.2);
    approx(onPlan.markups[0].height!, 88 * 0.2);

    // 2. Place same 1:20 UB stamp inside 1:5 Detail Viewport -> 4.0x size
    const onDetail = createPresetMarkups(doc.id, 0, ubStamp, { x: 650, y: 200 });
    approx(onDetail.scale, 4.0);
    assert.equal(onDetail.sourceScale?.label, "1:20");
    approx(onDetail.markups[0].width!, 34 * 4.0);
    approx(onDetail.markups[0].height!, 88 * 4.0);

    // 3. Toggle Tool Set Scale OFF -> places at 1.0x native size even inside 1:5 viewport
    useToolChest.getState().toggleSetScale("set-ub", false);
    const paused = createPresetMarkups(doc.id, 0, ubStamp, { x: 650, y: 200 });
    assert.equal(paused.scale, 1);
    assert.equal(paused.sourceScale, undefined);
    approx(paused.markups[0].width!, 34);
    approx(paused.markups[0].height!, 88);

    // 4. Toggle back ON -> 4.0x resumes immediately
    useToolChest.getState().toggleSetScale("set-ub", true);
    const resumed = createPresetMarkups(doc.id, 0, ubStamp, { x: 650, y: 200 });
    approx(resumed.scale, 4.0);

    // 5. Place 3-markup grouped Timber Section (1:100) into 1:5 Detail Viewport -> 20x size, all 3 grouped
    useAppStore.getState().setPendingPreset(timberGroup, "set-timber");
    const grp = createPresetMarkups(doc.id, 0, timberGroup, { x: 650, y: 200 });
    approx(grp.scale, 20.0);
    assert.equal(grp.markups.length, 3);
    const gid = grp.markups[0].groupId;
    assert.ok(gid && gid.length > 0, "multi-markup tool must stamp a grouped set");
    assert.equal(grp.markups[1].groupId, gid);
    assert.equal(grp.markups[2].groupId, gid);
    const polyXs = grp.markups[0].points.map((p) => p.x);
    approx(Math.max(...polyXs) - Math.min(...polyXs), 10 * 20.0);

    // 6. Remove Scale from Timber Sections -> reverts to 1.0x native size
    useToolChest.getState().removeSetScale("set-timber");
    const unscaled = createPresetMarkups(doc.id, 0, timberGroup, { x: 650, y: 200 });
    assert.equal(unscaled.scale, 1);
    assert.equal(unscaled.sourceScale, undefined);
    const polyXs2 = unscaled.markups[0].points.map((p) => p.x);
    approx(Math.max(...polyXs2) - Math.min(...polyXs2), 10);
  });

  it("mounts ToolChestPanel and ToolSetScaleDialog without throwing during SSR", () => {
    const panelHtml = renderToStaticMarkup(React.createElement(ToolChestPanel));
    assert.ok(panelHtml.includes("toolchest"), "ToolChestPanel root container rendered");
    const dlgHtml = renderToStaticMarkup(React.createElement(ToolSetScaleDialog, { onClose: () => {} }));
    assert.equal(typeof dlgHtml, "string");
  });

  it("regression: live preset resolution prevents stale armed preset scale, importSet deduplicates tool IDs, and sketch/section state stay clean", () => {
    const doc: OpenDoc = {
      id: "doc-tc-live",
      name: "Live.pdf",
      numPages: 1,
      pageSizes: [{ w: 842, h: 595 }],
      pageRotations: [0],
      pageLabels: ["1"],
      currentPage: 0,
      zoom: 1,
      fitMode: "custom",
      viewMode: "single",
      markups: [],
      bookmarks: [],
      calibrations: [{ id: "c-p0", page: 0, ...scale1to100 }],
      layers: [{ name: "Default", visible: true, locked: false }],
      customColumns: [],
      spaces: [],
      flags: [],
      formFields: [],
      guides: [],
      meta: { title: "", author: "", subject: "", keywords: "", creator: "", producer: "" },
      dirty: false,
    };
    useDocStore.setState({ docs: [doc], activeId: doc.id, selection: [] });

    // Tool initially carries explicit per-tool scale 1:5
    const armedSnap = makePreset({ id: "live-t1", scale: scale1to5, scaleMode: "scaled" });
    useToolChest.setState({
      loaded: true,
      recentTools: [],
      sets: [{ id: "set-live", name: "Steel", tools: [armedSnap] }],
    });
    useAppStore.getState().setPendingPreset(armedSnap, "set-live");

    // While armed, user changes the Tool Set's scale to 1:20 (clearing per-tool override in store)
    useToolChest.getState().setSetScale("set-live", scale1to20);
    const live = resolveLivePreset(useToolChest.getState().sets, armedSnap, "set-live");
    assert.equal(live.preset.scale, undefined);
    // Placing the previously-armed snapshot MUST use the live 1:20 scale (0.2x on 1:100 page), NOT stale 1:5 (0.05x)!
    const placedAfterSetScale = createPresetMarkups(doc.id, 0, armedSnap, { x: 100, y: 100 });
    approx(placedAfterSetScale.scale, 0.2);
    assert.equal(placedAfterSetScale.sourceScale?.label, "1:20");

    // While still armed, user switches the tool to paper-size mode -> MUST place at 1.0x
    useToolChest.getState().setToolScaleMode("set-live", "live-t1", "paper");
    const placedPaper = createPresetMarkups(doc.id, 0, armedSnap, { x: 100, y: 100 });
    assert.equal(placedPaper.scale, 1);

    // importSet must deduplicate colliding tool IDs from legacy/foreign sets
    useToolChest.getState().importSet({
      id: "ext-dup",
      name: "Imported Colliding",
      tools: [makePreset({ id: "live-t1", name: "Colliding Tool" })],
      scale: scale1to20,
      scaleEnabled: true,
    });
    const allIds = useToolChest.getState().sets.flatMap((s) => s.tools.map((t) => t.id));
    assert.equal(new Set(allIds).size, allIds.length, "importSet must never produce duplicate tool IDs across sets");

    // selectSketchTool must clear pendingPresetSetId & toolSetScaleDraft
    useAppStore.getState().setPendingPreset(armedSnap, "set-live");
    useAppStore.getState().setToolSetScaleDraft(
      createToolSetScaleDraft({ setId: "set-live", setName: "Steel", customPresets: [], prefs: DEFAULT_PREFERENCES }),
    );
    useAppStore.getState().selectSketchTool("rectangle");
    assert.equal(useAppStore.getState().pendingPresetSetId, null);
    assert.equal(useAppStore.getState().toolSetScaleDraft, null);

    // toggleSection with defaultCollapsed=true persists explicit false when expanded
    useAppStore.setState({ collapsedSections: {} });
    useAppStore.getState().toggleSection("toolchest:set:s1", true);
    assert.equal(useAppStore.getState().collapsedSections["toolchest:set:s1"], false);
    useAppStore.getState().toggleSection("toolchest:set:s1", true);
    assert.equal(useAppStore.getState().collapsedSections["toolchest:set:s1"], true);
  });
});
