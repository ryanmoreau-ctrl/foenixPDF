import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_PREFERENCES,
  type ToolDefaults,
  type ToolPreset,
  type ToolScale,
  type ToolSet,
} from "../src/types";
import {
  effectiveSetView,
  isDrawingTool,
  matchesToolQuery,
  panelViewState,
  parseToolQuery,
  toolHint,
  toolListDetails,
  toolSwatch,
} from "../src/core/toolChestView";
import { useToolChest } from "../src/store/toolchestStore";
import { useAppStore } from "../src/store/appStore";
import { ToolChestPanel, ToolItem, ToolListHeader } from "../src/components/panels/ToolChestPanel";

const PT_PER_MM = 72 / 25.4;
const scale1to20: ToolScale = { label: "1:20", pdfDistance: PT_PER_MM, realDistance: 20, unit: "mm" };
const scale1to100: ToolScale = { label: "1:100", pdfDistance: PT_PER_MM, realDistance: 100, unit: "mm" };

const baseDefaults: ToolDefaults = {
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
};

function makePreset(overrides: Partial<ToolPreset> & { defaults?: Partial<ToolDefaults> } = {}): ToolPreset {
  const { defaults, ...rest } = overrides;
  return {
    id: "p1",
    name: "610UB125",
    type: "stamp",
    mode: "drawing",
    version: 2,
    defaults: { ...baseDefaults, ...defaults },
    shapes: [
      {
        type: "rectangle",
        points: [
          { x: 0, y: 0 },
          { x: 20, y: 40 },
        ],
      },
    ],
    ...rest,
  };
}

describe("Tool Chest view resolution (per-set AEC PDF Symbol/Detail + panel-wide)", () => {
  it("inherits global view when set.view is omitted and respects per-set overrides", () => {
    const plain: ToolSet = { id: "s1", name: "UB's", tools: [] };
    const pinnedList: ToolSet = { id: "s2", name: "EQ Markup", tools: [], view: "list" };
    const pinnedIcons: ToolSet = { id: "s3", name: "QPOD", tools: [], view: "icons" };

    assert.equal(effectiveSetView(undefined, "icons"), "icons");
    assert.equal(effectiveSetView(undefined, "list"), "list");
    assert.equal(effectiveSetView(plain, "icons"), "icons");
    assert.equal(effectiveSetView(plain, "list"), "list");
    assert.equal(effectiveSetView(pinnedList, "icons"), "list");
    assert.equal(effectiveSetView(pinnedIcons, "list"), "icons");
  });

  it("reports mixed panelViewState when any set diverges from globalView", () => {
    const sets: ToolSet[] = [
      { id: "s1", name: "A", tools: [] },
      { id: "s2", name: "B", tools: [], view: "list" },
    ];
    assert.equal(panelViewState([], "icons"), "icons");
    assert.equal(panelViewState([], "list"), "list");
    assert.equal(panelViewState(sets, "icons"), "mixed");
    // When global is "list" and s2 is explicitly "list", every set resolves to "list"
    assert.equal(panelViewState(sets, "list"), "list");
    // When every set is explicitly "list" even while globalView is "icons", the panel is unanimously "list"
    assert.equal(panelViewState([{ view: "list" }, { view: "list" }], "icons"), "list");
    // When a visible Recent section disagrees with the sets, the panel is "mixed"
    assert.equal(panelViewState([{ view: "list" }], "icons", "icons"), "mixed");
    assert.equal(panelViewState([{ view: "list" }], "icons", "list"), "list");
  });

  it("keeps Recent view independent from per-set views and clears activeToolChestKey on setTool / setToolDefault", () => {
    const app = useAppStore.getState();
    app.setToolChestView("icons");
    useToolChest.setState({
      loaded: true,
      recentTools: [],
      sets: [
        { id: "s1", name: "UB's", tools: [makePreset({ id: "t1" })], view: "list" },
        { id: "s2", name: "QPOD", tools: [makePreset({ id: "t2" })], view: "icons" },
      ],
    });

    // Changing Recent's view must not clobber any tool set's per-set view
    app.setToolChestRecentView("list");
    assert.equal(useAppStore.getState().toolChestRecentView, "list");
    assert.equal(useToolChest.getState().sets.find((s) => s.id === "s1")?.view, "list");
    assert.equal(useToolChest.getState().sets.find((s) => s.id === "s2")?.view, "icons");

    // Global setToolChestView resets the Recent override too
    app.setToolChestView("list");
    assert.equal(useAppStore.getState().toolChestRecentView, null);

    // Active properties-mode Tool Chest highlight must clear on Escape (setTool("select")),
    // must NOT return on re-selecting the same tool type from the toolbar, and must clear on setToolDefault
    app.setTool("textbox");
    app.setActiveToolChestKey("s1:t1");
    assert.equal(useAppStore.getState().activeToolChestKey, "s1:t1");
    app.setTool("select");
    assert.equal(useAppStore.getState().activeToolChestKey, null);
    app.setTool("textbox");
    assert.equal(useAppStore.getState().activeToolChestKey, null);

    app.setActiveToolChestKey("s1:t1");
    app.setToolDefault("textbox", { color: "#00ff00" });
    assert.equal(useAppStore.getState().activeToolChestKey, null);
  });

  it("persists per-set view via setSetView, clears overrides via clearSetViews, and preserves view on re-import", () => {
    useToolChest.setState({
      loaded: true,
      recentTools: [],
      sets: [
        { id: "s1", name: "UB's", tools: [makePreset({ id: "t1" })] },
        { id: "s2", name: "Drafting", tools: [makePreset({ id: "t2" })] },
      ],
    });

    const tc = useToolChest.getState();
    tc.setSetView("s1", "list");
    assert.equal(useToolChest.getState().sets.find((s) => s.id === "s1")?.view, "list");
    assert.equal(useToolChest.getState().sets.find((s) => s.id === "s2")?.view, undefined);

    // Re-importing a toolset with the same name preserves its per-set view if incoming omits it
    tc.importSet({ id: "ext-ub", name: "UB's", tools: [makePreset({ id: "t1", name: "610UB113" })] });
    const reimported = useToolChest.getState().sets.find((s) => s.name === "UB's")!;
    assert.equal(reimported.view, "list");

    // Global switch clears all per-set overrides
    tc.clearSetViews();
    assert.equal(useToolChest.getState().sets.every((s) => s.view === undefined), true);
  });
});

describe("toolListDetails, toolHint & toolSwatch formatting", () => {
  it("deduplicates identical name/subject/text on steel stamps while showing layer and scale", () => {
    const p = makePreset({
      name: "610UB125",
      type: "stamp",
      defaults: { subject: "610UB125", text: "610UB125", layer: "Section" },
    });
    const set: ToolSet = { id: "ub", name: "UB's", tools: [p], scale: scale1to20, scaleEnabled: true };
    const d = toolListDetails(p, set);
    assert.equal(d.name, "610UB125");
    assert.equal(d.detail, "");
    assert.equal(d.meta, "Stamp · Section · 1:20");
  });

  it("surfaces distinct Subject and Comment on external AEC EQ Markup tools", () => {
    const slope = makePreset({
      name: "x.x%",
      type: "dimension",
      mode: "properties",
      shapes: [],
      defaults: { subject: "Floor slope measurement", text: "x.x% 2.1 m", layer: "" },
    });
    const dSlope = toolListDetails(slope);
    assert.equal(dSlope.name, "x.x%");
    assert.equal(dSlope.detail, "Floor slope measurement — x.x% 2.1 m");
    assert.equal(dSlope.meta, "Dimension");
    assert.equal(isDrawingTool(slope), false);

    const crack = makePreset({
      name: "PolyLine",
      type: "polyline",
      defaults: { subject: "PolyLine", text: "Hair Line Foundation Crack" },
    });
    const dCrack = toolListDetails(crack);
    assert.equal(dCrack.name, "PolyLine");
    assert.equal(dCrack.detail, "Hair Line Foundation Crack");
    assert.equal(dCrack.meta, "Polyline");
  });

  it("omits noisy generic subjects and zero-area auto captions on named sketch groups", () => {
    const timber = makePreset({
      name: "90x45",
      type: "polygon",
      defaults: { subject: "Rectangle Sketch to Scale", text: "0 sq m", layer: "Default" },
      shapes: [
        { type: "polygon", points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] },
        { type: "line", points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] },
        { type: "line", points: [{ x: 10, y: 0 }, { x: 0, y: 10 }] },
      ],
    });
    const set: ToolSet = { id: "tim", name: "Timber Sections", tools: [timber], scale: scale1to100, scaleEnabled: true };
    const d = toolListDetails(timber, set);
    assert.equal(d.name, "90x45");
    assert.equal(d.detail, "");
    assert.equal(d.meta, "Polygon · 3 markups · 1:100");
  });

  it("handles edge cases: empty name, multiline long comment, paper-size & paused scales, fill+stroke swatch", () => {
    const longMultiline = "Line one\n\n" + "A".repeat(140);
    const weird = makePreset({
      name: "   ",
      type: "callout",
      scaleMode: "paper",
      defaults: { subject: "", text: longMultiline, color: "#ffffff", fillColor: "#ff0000" },
    });
    const set: ToolSet = { id: "s", name: "S", tools: [weird], scale: scale1to20, scaleEnabled: true };
    const d = toolListDetails(weird, set);
    assert.equal(d.name, "Callout");
    assert.ok(d.detail.startsWith("Line one AAAA"));
    assert.ok(d.detail.endsWith("…"));
    assert.ok(d.detail.length <= 120);
    assert.ok(d.meta.includes("1:20 (paper size)"));

    const pausedSet: ToolSet = { id: "s", name: "S", tools: [makePreset()], scale: scale1to20, scaleEnabled: false };
    assert.ok(toolListDetails(pausedSet.tools[0], pausedSet).meta.includes("1:20 (off)"));

    const listSw = toolSwatch(weird, "list");
    assert.equal(listSw.hasFill, true);
    assert.equal(listSw.background, "#ff0000");
    assert.equal(listSw.borderColor, "#ffffff");

    const iconSw = toolSwatch(weird, "icons");
    assert.equal(iconSw.hasFill, false);
    assert.equal(iconSw.background, "#ffffff");

    const hint = toolHint(weird, set);
    assert.ok(hint.includes("Callout"));
    assert.ok(hint.includes("drawn size"));
  });

  it("strips redundant leading line from multiline captions, surfaces child shape text, filters Arrow noise, and renders hatch swatches", () => {
    const bSlope = makePreset({
      name: "B - 1.0%",
      type: "dimension",
      defaults: { subject: "Slope Measurement", text: "B - 1.0%\n1.2 m" },
    });
    assert.equal(toolListDetails(bSlope).detail, "Slope Measurement — 1.2 m");

    const wallSlope = makePreset({
      name: "Wall Slope",
      type: "line",
      defaults: { subject: "Arrow", text: undefined },
      shapes: [
        { type: "line", points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
        { type: "textbox", points: [{ x: 0, y: 0 }, { x: 10, y: 10 }], text: "0.4%" },
      ],
    });
    assert.equal(toolListDetails(wallSlope).detail, "0.4%");

    const bubble = makePreset({
      name: "Ellipse",
      type: "ellipse",
      defaults: { subject: "Ellipse", text: undefined },
      shapes: [
        { type: "ellipse", points: [{ x: 0, y: 0 }, { x: 20, y: 20 }] },
        { type: "textbox", points: [{ x: 2, y: 2 }, { x: 18, y: 10 }], text: "B" },
        { type: "textbox", points: [{ x: 2, y: 10 }, { x: 18, y: 18 }], text: "S102" },
        { type: "polygon", points: [{ x: 0, y: 0 }, { x: 5, y: 5 }], text: "0 sq m" },
        { type: "stamp", points: [{ x: 0, y: 0 }], text: "Snapshot" },
      ],
    });
    assert.equal(toolListDetails(bubble).detail, "B · S102");

    const hatched = makePreset({
      name: "Relevelling location / floor repair",
      type: "polygon",
      mode: "properties",
      shapes: [],
      defaults: {
        color: "#ffffff",
        fillColor: "",
        hatch: { name: "Diagonal Up", color: "#ff0000", scale: 0.5, angle: 0, lineWidth: 0.5, lines: [] },
      },
    });
    const hatchSw = toolSwatch(hatched, "list");
    assert.equal(hatchSw.hasFill, true);
    assert.equal(hatchSw.hatched, true);
    assert.equal(hatchSw.borderColor, "#ffffff");
    assert.ok(hatchSw.background.includes("#ff0000"));
  });
});

describe("Multi-token Tool Chest search (matchesToolQuery)", () => {
  const bracket = makePreset({
    name: "140mm Angle Bracket Section",
    type: "stamp",
    defaults: { subject: "140mm Angle Bracket Section", text: "140mm Angle Bracket Section", layer: "Bolts" },
  });
  const slope = makePreset({
    name: "x.x%",
    type: "dimension",
    defaults: { subject: "Floor slope measurement", text: "x.x% 2.1 m", layer: "" },
  });
  const timber = makePreset({
    name: "190x45",
    type: "polygon",
    defaults: { subject: "Rectangle Sketch to Scale", text: "0 sq m" },
  });

  it("matches across name, subject, comment, layer, type, and owning set name", () => {
    assert.equal(parseToolQuery("   ").length, 0);
    assert.equal(matchesToolQuery(bracket, parseToolQuery("140 section")), true);
    assert.equal(matchesToolQuery(bracket, parseToolQuery("bolts angle")), true);
    assert.equal(matchesToolQuery(bracket, parseToolQuery("140 plan")), false);
    assert.equal(matchesToolQuery(slope, parseToolQuery("floor slope")), true);
    assert.equal(matchesToolQuery(slope, parseToolQuery("2.1 dimension")), true);
    assert.equal(matchesToolQuery(timber, parseToolQuery("timber 190"), "Timber Sections"), true);
    assert.equal(matchesToolQuery(timber, parseToolQuery("timber 240"), "Timber Sections"), false);
    assert.equal(matchesToolQuery(timber, parseToolQuery("timber"), "Timber Sections"), true);

    // Searches embedded child shape text and tool/set scale labels
    const detailBubble = makePreset({
      name: "Ellipse",
      type: "ellipse",
      defaults: { subject: "Ellipse", text: undefined },
      shapes: [
        { type: "ellipse", points: [{ x: 0, y: 0 }, { x: 20, y: 20 }] },
        { type: "textbox", points: [{ x: 2, y: 10 }, { x: 18, y: 18 }], text: "SK02" },
      ],
    });
    assert.equal(matchesToolQuery(detailBubble, parseToolQuery("sk02"), "Tools"), true);
    const ubSet: ToolSet = { id: "ub", name: "UB's", tools: [bracket], scale: scale1to20, scaleEnabled: true };
    assert.equal(matchesToolQuery(bracket, parseToolQuery("1:20 section"), ubSet.name, ubSet), true);
    assert.equal(matchesToolQuery(bracket, parseToolQuery("1:100"), ubSet.name, ubSet), false);
  });
});

describe("ToolChestPanel & ToolItem SSR rendering across Icons and List views", () => {
  it("renders ToolChestPanel pinned header with labeled Icons/List segmented switcher during SSR", () => {
    const html = renderToStaticMarkup(React.createElement(ToolChestPanel));
    assert.ok(html.includes("toolchest"), "ToolChestPanel root container rendered");
    assert.ok(html.includes("tc-header"), "pinned header rendered");
    assert.ok(html.includes("tc-body"), "scrollable body rendered");
    assert.ok(html.includes("tc-view-seg"), "Icons/List segmented switcher rendered");
    assert.ok(html.includes(">Icons<"), "Icons label rendered");
    assert.ok(html.includes(">List<"), "List label rendered");
    assert.ok(html.includes('aria-label="Tool Chest view"'), "view group ARIA label rendered");
    assert.ok(html.includes('aria-label="Icon view"'), "Icon view ARIA label rendered");
    assert.ok(html.includes('aria-label="List view"'), "List view ARIA label rendered");
  });

  it("renders ToolItem cleanly in both Icons and List/Detail views with details, fill+stroke swatch, and active state", () => {
    const eqSlope = makePreset({
      id: "eq-1",
      name: "x.x%",
      type: "dimension",
      mode: "properties",
      shapes: [],
      defaults: { subject: "Floor slope measurement", text: "x.x% 2.1 m", color: "#ffffff", fillColor: "#ff0000" },
    });
    const ubBeam = makePreset({
      id: "ub-1",
      name: "610UB125",
      type: "stamp",
      mode: "drawing",
      defaults: { subject: "610UB125", text: "610UB125", layer: "Section" },
    });
    const ubSet: ToolSet = { id: "set-ub", name: "UB's", tools: [ubBeam], scale: scale1to20, scaleEnabled: true, view: "list" };
    const ctx = { calibrations: [], prefs: DEFAULT_PREFERENCES, showMeasurements: false, pageLabels: [] };
    const noop = () => {};

    const headHtml = renderToStaticMarkup(React.createElement(ToolListHeader));
    assert.ok(headHtml.includes("tc-list-head"));
    assert.ok(headHtml.includes("Comment / Subject"));

    const eqListHtml = renderToStaticMarkup(
      React.createElement(ToolItem, {
        p: eqSlope,
        setId: "set-eq",
        ctx,
        view: "list",
        active: false,
        onUse: noop,
        onMenu: noop,
      }),
    );
    assert.ok(eqListHtml.includes("x.x%"), "tool name rendered");
    assert.ok(eqListHtml.includes("Floor slope measurement — x.x% 2.1 m"), "distinct subject & comment rendered in list view");
    assert.ok(eqListHtml.includes("Dimension"), "tool type metadata rendered in list view");
    assert.ok(eqListHtml.includes("tc-swatch has-fill"), "fill+stroke swatch rendered in list view");

    const eqIconHtml = renderToStaticMarkup(
      React.createElement(ToolItem, {
        p: eqSlope,
        setId: "set-eq",
        ctx,
        view: "icons",
        active: false,
        onUse: noop,
        onMenu: noop,
      }),
    );
    assert.ok(eqIconHtml.includes("x.x%"), "tool name rendered in icon view");
    assert.equal(eqIconHtml.includes("tc-sub"), false, "list detail sub-row omitted in icon view");
    assert.equal(eqIconHtml.includes("has-fill"), false, "icon view keeps simple stroke swatch");

    const ubActiveListHtml = renderToStaticMarkup(
      React.createElement(ToolItem, {
        p: ubBeam,
        setId: ubSet.id,
        toolSet: ubSet,
        ctx,
        view: "list",
        active: true,
        onUse: noop,
        onMenu: noop,
      }),
    );
    assert.ok(ubActiveListHtml.includes("tc-tool active"), "active preset highlighted");
    assert.ok(ubActiveListHtml.includes('aria-pressed="true"'), "active preset marks aria-pressed");
    assert.ok(ubActiveListHtml.includes("Stamp · Section · 1:20"), "UB stamp metadata includes layer and active set scale");
    assert.equal(ubActiveListHtml.includes("tc-detail"), false, "identical subject/text deduplicated out of detail");
  });
});
