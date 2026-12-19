import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_PREFERENCES,
  type Calibration,
  type Markup,
  type ScalePreset,
} from "../src/types";
import { GROUPED_SCALE_PRESETS, resolveSketchUnit, SCALE_PRESETS, sketchPointsPerUnitXY } from "../src/core/measure";
import {
  formatSketchDraftStatus,
  isSketchTool,
  parseSketchScaleValue,
  sanitizeSketchScale,
  sanitizeSketchUnit,
  SKETCH_TOOL_IDS,
  SKETCH_TOOLS,
  SKETCH_UNITS,
  sketchActiveScaleInfo,
  sketchDimsTarget,
  sketchEffectiveScale,
  sketchPageOptionLabel,
  sketchScaleValue,
} from "../src/core/sketch";
import {
  BUILTIN_TOOLBARS,
  COMMAND_BY_ID,
  COMMAND_GROUPS,
  COMMANDS,
  CONTROL_DEFS,
  DEFAULT_TOOLBAR_SETTINGS,
  describeItem,
  isToolbarVisible,
  itemKey,
  moveToolbarInRows,
  resolveToolbarRows,
  sanitizeToolbarItems,
  sanitizeToolbarSettings,
  toolbarLabel,
  toolbarMoveChangesLayout,
} from "../src/core/toolbars";
import { useAppStore } from "../src/store/appStore";
import { useDocStore, type OpenDoc } from "../src/store/docStore";
import { Toolbar } from "../src/components/Toolbar";
import { ToolbarBuilder } from "../src/components/ToolbarBuilder";
import { ScalePanel } from "../src/components/panels/ScalePanel";
import { MenuBar } from "../src/components/MenuBar";
import { Dialogs } from "../src/components/Dialogs";

function makeMarkup(partial: Partial<Markup> & Pick<Markup, "id" | "type" | "points">): Markup {
  return {
    page: 0,
    subject: "",
    author: "Test",
    createdAt: 0,
    modifiedAt: 0,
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

function makeDoc(partial: Partial<OpenDoc> = {}): OpenDoc {
  return {
    id: "doc1",
    name: "Plan.pdf",
    numPages: 2,
    pageSizes: [{ w: 612, h: 792 }, { w: 612, h: 792 }],
    pageRotations: [0, 0],
    pageLabels: ["1", "2"],
    currentPage: 0,
    zoom: 1,
    fitMode: "custom",
    viewMode: "single",
    markups: [],
    bookmarks: [],
    calibrations: [],
    layers: [],
    customColumns: [],
    customColumnDefs: [],
    spaces: [],
    flags: [],
    importedAnnotNms: [],
    quantityLinks: [],
    formFields: [],
    guides: [],
    meta: { title: "", author: "", subject: "", keywords: "", creator: "", producer: "" },
    dirty: false,
    ...partial,
  };
}

function resetStores() {
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => mem.set(k, String(v)),
      removeItem: (k: string) => mem.delete(k),
      clear: () => mem.clear(),
    },
  });
  useAppStore.setState({
    tool: "select",
    sketchMode: false,
    sketchScale: { kind: "page" },
    sketchUnit: "auto",
    customScalePresets: [],
    toolbars: DEFAULT_TOOLBAR_SETTINGS,
    preferences: { ...DEFAULT_PREFERENCES },
    panes: [{ id: "pane1", docId: null, zoom: 1, fitMode: "fit-page", currentPage: 0, scrollTop: 0 }],
    activePane: 0,
    pendingLeaderFor: null,
    pendingPreset: null,
    viewportDraft: null,
    scaleDraft: null,
    matchSource: null,
    dialog: "none",
    dialogData: undefined,
    statusMessage: "Ready",
  });
  useDocStore.setState({ docs: [], activeId: null, selection: [] });
}

test("core/sketch: units are Metric-first and tool definitions match SKETCH_TOOL_IDS", () => {
  assert.deepEqual(
    SKETCH_UNITS.map((u) => u.id),
    ["mm", "cm", "m", "in", "ft"],
  );
  assert.deepEqual(
    SKETCH_TOOLS.map((t) => t.id),
    [...SKETCH_TOOL_IDS],
  );
  for (const t of SKETCH_TOOLS) {
    assert.ok(isSketchTool(t.id));
    assert.equal(t.commandId, `sketch-${t.id}`);
    assert.equal(t.icon, `sketch-${t.id}`);
    assert.ok(t.statusHint.length > 0);
  }
  for (const nonSketch of ["select", "pen", "cloud", "textbox", "measure-length", "measure-area", ""]) {
    assert.equal(isSketchTool(nonSketch), false);
  }
});

test("core/sketch: sketchScaleValue and parseSketchScaleValue handle valid and invalid inputs", () => {
  assert.equal(sketchScaleValue({ kind: "page" }), "page");
  assert.equal(sketchScaleValue({ kind: "raw" }), "raw");
  assert.equal(sketchScaleValue({ kind: "preset", index: 0 }), "preset:0");
  assert.equal(sketchScaleValue({ kind: "preset", index: SCALE_PRESETS.length - 1 }), `preset:${SCALE_PRESETS.length - 1}`);
  const custom: ScalePreset[] = [
    { id: "cp1", label: "1:35", pdfDistance: 72 / 25.4, realDistance: 35, unit: "mm" },
  ];
  assert.equal(sketchScaleValue({ kind: "custom", id: "cp1" }, custom), "custom:cp1");
  assert.equal(sketchScaleValue({ kind: "custom", id: "deleted" }, custom), "page");
  assert.deepEqual(parseSketchScaleValue("custom:cp1", custom), { kind: "custom", id: "cp1" });
  assert.deepEqual(parseSketchScaleValue("custom:missing", custom), { kind: "page" });
  assert.deepEqual(parseSketchScaleValue("custom:", custom), { kind: "page" });

  // Corrupt / out-of-range preset indices safely fall back to "page"
  assert.equal(sketchScaleValue({ kind: "preset", index: -1 }), "page");
  assert.equal(sketchScaleValue({ kind: "preset", index: SCALE_PRESETS.length }), "page");
  assert.equal(sketchScaleValue({ kind: "preset", index: 1.5 }), "page");
  assert.equal(sketchScaleValue({ kind: "preset", index: Number.NaN }), "page");
  assert.deepEqual(sanitizeSketchScale(null), { kind: "page" });
  assert.deepEqual(sanitizeSketchScale({ kind: "bogus" }), { kind: "page" });
  assert.deepEqual(sanitizeSketchScale({ kind: "custom", id: "cp1" }, custom), { kind: "custom", id: "cp1" });
  assert.deepEqual(sanitizeSketchScale({ kind: "custom", id: "cp1" }, []), { kind: "page" });

  // Sketch unit sanitization: ft-in maps to ft; invalid falls back to auto
  assert.equal(sanitizeSketchUnit("ft-in"), "ft");
  assert.equal(sanitizeSketchUnit("mm"), "mm");
  assert.equal(sanitizeSketchUnit("bogus"), "auto");
  assert.equal(resolveSketchUnit("ft-in" as unknown as "ft", DEFAULT_PREFERENCES), "ft");

  assert.deepEqual(parseSketchScaleValue("page"), { kind: "page" });
  assert.deepEqual(parseSketchScaleValue("raw"), { kind: "raw" });
  assert.deepEqual(parseSketchScaleValue("preset:0"), { kind: "preset", index: 0 });
  assert.deepEqual(parseSketchScaleValue(`preset:${SCALE_PRESETS.length - 1}`), {
    kind: "preset",
    index: SCALE_PRESETS.length - 1,
  });
  for (const bad of ["", "preset:", "preset:-1", `preset:${SCALE_PRESETS.length}`, "preset:1.5", "preset:1abc", "preset:NaN", "bogus"]) {
    assert.deepEqual(parseSketchScaleValue(bad), { kind: "page" }, `expected fallback for ${JSON.stringify(bad)}`);
  }
});

test("core/sketch: sketchPageOptionLabel and sketchEffectiveScale report page/raw/preset states", () => {
  const cal: Calibration = { id: "c1", page: 0, label: "1:100", pdfDistance: 72 / 25.4, realDistance: 100, unit: "mm" };
  assert.equal(sketchPageOptionLabel(false, undefined), "Page scale");
  assert.equal(sketchPageOptionLabel(true, undefined), "⚠ Page (unset)");
  assert.equal(sketchPageOptionLabel(true, cal), "Page (1:100)");

  assert.deepEqual(sketchEffectiveScale({ kind: "page" }, undefined), {
    label: "no page scale (1 unit = 1 pt)",
    uncalibrated: true,
  });
  assert.deepEqual(sketchEffectiveScale({ kind: "page" }, cal), {
    label: "1:100",
    uncalibrated: false,
  });
  assert.deepEqual(sketchEffectiveScale({ kind: "raw" }, undefined), {
    label: "1 unit = 1 pt",
    uncalibrated: false,
  });
  const metric100 = SCALE_PRESETS.findIndex((p) => p.label === "1:100");
  assert.deepEqual(sketchEffectiveScale({ kind: "preset", index: metric100 }, undefined), {
    label: "1:100",
    uncalibrated: false,
  });
  // Corrupt / out-of-range preset normalizes to "page", matching sketchScaleValue and sketchPointsPerUnitXY
  assert.deepEqual(sketchEffectiveScale({ kind: "preset", index: 99999 }, undefined), {
    label: "no page scale (1 unit = 1 pt)",
    uncalibrated: true,
  });
  assert.deepEqual(sketchEffectiveScale({ kind: "preset", index: 99999 }, cal), {
    label: "1:100",
    uncalibrated: false,
  });
  const custom: ScalePreset[] = [
    { id: "cp-35", label: "1:35", pdfDistance: 72 / 25.4, realDistance: 35, unit: "mm" },
  ];
  assert.deepEqual(sketchEffectiveScale({ kind: "custom", id: "cp-35" }, undefined, custom), {
    label: "1:35",
    uncalibrated: false,
  });
  assert.deepEqual(sketchEffectiveScale({ kind: "custom", id: "gone" }, cal, custom), {
    label: "1:100",
    uncalibrated: false,
  });
});

test("core/sketch: sketchDimsTarget requires a single unlocked sketch-type markup", () => {
  const rect = makeMarkup({ id: "r1", type: "rectangle", points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] });
  const lockedRect = makeMarkup({ id: "r2", type: "rectangle", locked: true, points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] });
  const line = makeMarkup({ id: "l1", type: "line", points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] });
  const poly = makeMarkup({ id: "p1", type: "polygon", points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 10 }] });
  const text = makeMarkup({ id: "t1", type: "textbox", points: [{ x: 0, y: 0 }] });
  const all = [rect, lockedRect, line, poly, text];

  assert.equal(sketchDimsTarget(all, []), null);
  assert.equal(sketchDimsTarget(all, ["r1", "l1"]), null);
  assert.equal(sketchDimsTarget(all, ["missing"]), null);
  assert.equal(sketchDimsTarget(all, ["t1"]), null);
  assert.equal(sketchDimsTarget(all, ["r2"]), null); // locked
  assert.equal(sketchDimsTarget(all, ["r1"])?.id, "r1");
  assert.equal(sketchDimsTarget(all, ["l1"])?.id, "l1");
  assert.equal(sketchDimsTarget(all, ["p1"])?.id, "p1");
});

test("core/toolbars: Sketch to Scale is a built-in toolbar with valid registry references", () => {
  const sketchBar = BUILTIN_TOOLBARS.find((b) => b.id === "sketch");
  assert.ok(sketchBar, "expected built-in 'sketch' toolbar");
  assert.equal(sketchBar.label, "Sketch to Scale");

  const measureIdx = BUILTIN_TOOLBARS.findIndex((b) => b.id === "measure");
  const sketchIdx = BUILTIN_TOOLBARS.findIndex((b) => b.id === "sketch");
  assert.equal(sketchIdx, measureIdx + 1);

  assert.deepEqual(sketchBar.items, [
    { kind: "command", command: "sketch-line" },
    { kind: "command", command: "sketch-polyline" },
    { kind: "command", command: "sketch-polygon" },
    { kind: "command", command: "sketch-rectangle" },
    { kind: "command", command: "sketch-ellipse" },
    { kind: "command", command: "sketch-dims" },
    { kind: "control", control: "sketch-scale" },
  ]);

  // Every built-in toolbar item, command group entry, and control is known and unique
  const controlIds = new Set(CONTROL_DEFS.map((c) => c.id));
  const groupedCmds = new Set(COMMAND_GROUPS.flatMap((g) => g.ids));
  assert.equal(new Set(COMMANDS.map((c) => c.id)).size, COMMANDS.length);
  for (const c of COMMANDS) {
    assert.ok(groupedCmds.has(c.id), `command ${c.id} missing from COMMAND_GROUPS`);
  }
  for (const g of COMMAND_GROUPS) {
    for (const id of g.ids) {
      assert.ok(COMMAND_BY_ID[id], `unknown command ${id} in COMMAND_GROUPS.${g.group}`);
    }
  }
  for (const bar of BUILTIN_TOOLBARS) {
    for (const it of bar.items) {
      if (it.kind === "command") assert.ok(COMMAND_BY_ID[it.command], `unknown command ${it.command} in ${bar.id}`);
      if (it.kind === "control") assert.ok(controlIds.has(it.control), `unknown control ${it.control} in ${bar.id}`);
    }
  }

  // describeItem & itemKey for sketch items
  assert.equal(describeItem({ kind: "command", command: "sketch-rectangle" }).label, "Sketch Rectangle to Scale");
  assert.equal(describeItem({ kind: "control", control: "sketch-scale" }).label, "Sketch scale & unit");
  assert.equal(itemKey({ kind: "command", command: "sketch-line" }), "cmd:sketch-line");
  assert.equal(itemKey({ kind: "control", control: "sketch-scale" }), "ctl:sketch-scale");
});

test("core/toolbars: layout migration, visibility, row stacking, and custom-bar sanitization for Sketch to Scale", () => {
  assert.equal(isToolbarVisible(DEFAULT_TOOLBAR_SETTINGS, "sketch"), true);
  assert.equal(toolbarLabel(DEFAULT_TOOLBAR_SETTINGS, "sketch"), "Sketch to Scale");

  // Default layout includes 'sketch'
  const defRows = resolveToolbarRows(DEFAULT_TOOLBAR_SETTINGS);
  assert.equal(defRows.length, 1);
  assert.ok(defRows[0].includes("sketch"));

  // Legacy saved rows without 'sketch' automatically append 'sketch' so it is never lost
  const legacy = {
    hidden: [],
    custom: [],
    rows: [
      ["file", "edit", "select", "draw"],
      ["annotate", "content", "measure", "properties"],
    ],
  };
  const migrated = resolveToolbarRows(legacy);
  assert.equal(migrated.length, 2);
  assert.ok(migrated[1].includes("sketch"));

  // Stacking 'sketch' onto its own new row below
  const stacked = moveToolbarInRows(DEFAULT_TOOLBAR_SETTINGS, "sketch", { kind: "new-row", row: 1 });
  assert.equal(stacked.length, 2);
  assert.deepEqual(stacked[1], ["sketch"]);
  assert.equal(stacked[0].includes("sketch"), false);
  assert.equal(toolbarMoveChangesLayout(DEFAULT_TOOLBAR_SETTINGS, "sketch", { kind: "new-row", row: 1 }), true);

  // Sanitization preserves custom toolbars with sketch commands and sketch-scale control
  const sanitized = sanitizeToolbarItems([
    { kind: "command", command: "sketch-rectangle" },
    { kind: "control", control: "sketch-scale" },
    { kind: "command", command: "sketch-dims" },
    { kind: "command", command: "not-a-real-cmd" },
    { kind: "control", control: "not-a-real-ctl" },
  ]);
  assert.deepEqual(sanitized, [
    { kind: "command", command: "sketch-rectangle" },
    { kind: "control", control: "sketch-scale" },
    { kind: "command", command: "sketch-dims" },
  ]);

  const settings = sanitizeToolbarSettings({
    hidden: ["sketch"],
    custom: [{ id: "c1", name: "My Sketch", items: [{ kind: "command", command: "sketch-polygon" }, { kind: "control", control: "sketch-scale" }] }],
    rows: [["file"], ["sketch", "c1"]],
  });
  assert.equal(isToolbarVisible(settings, "sketch"), false);
  assert.equal(settings.custom[0].items.length, 2);
  assert.deepEqual(settings.rows, [["file"], ["sketch", "c1"]]);
});

test("appStore: selectSketchTool toggles sketchMode cleanly and clears transient modes", () => {
  resetStores();
  const st = useAppStore.getState();
  useAppStore.setState({
    pendingLeaderFor: "m1",
    matchSource: { color: "#000", fillColor: "", opacity: 1, fillOpacity: 1, lineWidth: 2, lineStyle: "solid", fontSize: 12, fontFamily: "Helvetica", bold: false, italic: false, arrowStart: false, arrowEnd: false, lineStart: "none", lineEnd: "none" },
  });

  st.selectSketchTool("rectangle");
  assert.equal(useAppStore.getState().tool, "rectangle");
  assert.equal(useAppStore.getState().sketchMode, true);
  assert.equal(useAppStore.getState().pendingLeaderFor, null);
  assert.equal(useAppStore.getState().matchSource, null);
  assert.ok(useAppStore.getState().statusMessage.includes("Sketch Rectangle"));

  // Switching to another sketch tool keeps sketchMode armed
  useAppStore.getState().selectSketchTool("polyline");
  assert.equal(useAppStore.getState().tool, "polyline");
  assert.equal(useAppStore.getState().sketchMode, true);

  // Clicking the active sketch tool toggles off to Select
  useAppStore.getState().selectSketchTool("polyline");
  assert.equal(useAppStore.getState().tool, "select");
  assert.equal(useAppStore.getState().sketchMode, false);

  // Picking a normal Drawing tool of the same shape exits sketchMode
  useAppStore.getState().selectSketchTool("line");
  assert.equal(useAppStore.getState().sketchMode, true);
  useAppStore.getState().setTool("line");
  assert.equal(useAppStore.getState().tool, "line");
  assert.equal(useAppStore.getState().sketchMode, false);
});

test("React render: Toolbar renders Sketch to Scale bar with isolated active state, Metric-first selects, warning & dims enablement", () => {
  resetStores();
  const rect = makeMarkup({ id: "m-rect", type: "rectangle", points: [{ x: 0, y: 0 }, { x: 72, y: 36 }] });
  const lockedRect = makeMarkup({ id: "m-locked", type: "rectangle", locked: true, points: [{ x: 0, y: 0 }, { x: 72, y: 36 }] });
  const note = makeMarkup({ id: "m-note", type: "note", points: [{ x: 10, y: 10 }] });
  const doc = makeDoc({ markups: [rect, lockedRect, note], calibrations: [] });
  useDocStore.setState({ docs: [doc], activeId: doc.id, selection: [] });
  useAppStore.setState({ panes: [{ id: "pane1", docId: doc.id, zoom: 1, fitMode: "fit-page", currentPage: 0, scrollTop: 0 }] });

  // 1. Uncalibrated page + Sketch Rectangle active
  useAppStore.getState().selectSketchTool("rectangle");
  const html1 = renderToStaticMarkup(React.createElement(Toolbar));

  assert.ok(html1.includes('data-tb-id="sketch"'), "Sketch to Scale toolbar group rendered");
  assert.ok(html1.includes('aria-label="Move Sketch to Scale toolbar"'));
  assert.ok(html1.includes('title="Sketch Line to Scale"'));
  assert.ok(html1.includes('title="Sketch Polyline to Scale"'));
  assert.ok(html1.includes('title="Sketch Polygon to Scale"'));
  assert.ok(html1.includes('title="Sketch Rectangle to Scale"'));
  assert.ok(html1.includes('title="Sketch Ellipse to Scale"'));
  assert.ok(html1.includes('title="Edit Sketch Dimensions"'));

  // Sketch Rectangle is active, regular Drawing Rectangle is NOT active
  assert.match(html1, /class="tb-btn active" title="Sketch Rectangle to Scale"/);
  assert.match(html1, /class="tb-btn " title="Rectangle \(R\)"/);

  // Uncalibrated warning class & label present, Edit Dimensions disabled with empty selection
  assert.ok(html1.includes('class="tb-sketch-scale tb-sketch-warn"'));
  assert.ok(html1.includes("⚠ Page (unset)"));
  assert.match(html1, /title="Edit Sketch Dimensions" disabled=""/);

  // Metric optgroup precedes Architectural & Engineering in toolbar scale dropdown
  const metricPos = html1.indexOf('label="Metric"');
  const archPos = html1.indexOf('label="Architectural"');
  const engPos = html1.indexOf('label="Engineering"');
  assert.ok(metricPos > 0 && metricPos < archPos && archPos < engPos, "Metric should come first in Sketch scale dropdown");
  assert.equal(GROUPED_SCALE_PRESETS[0].group, "Metric");

  // 2. Regular Drawing Rectangle active -> Sketch Rectangle NOT active
  useAppStore.getState().setTool("rectangle");
  const html2 = renderToStaticMarkup(React.createElement(Toolbar));
  assert.match(html2, /class="tb-btn " title="Sketch Rectangle to Scale"/);
  assert.match(html2, /class="tb-btn active" title="Rectangle \(R\)"/);

  // 3. Calibrated page + single unlocked rectangle selected -> warning gone & Edit Sketch Dimensions enabled
  useDocStore.setState({
    docs: [{ ...doc, calibrations: [{ id: "cal1", page: 0, label: "1:50", pdfDistance: 72 / 25.4, realDistance: 50, unit: "mm" }] }],
    activeId: doc.id,
    selection: ["m-rect"],
  });
  const html3 = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(html3.includes('class="tb-sketch-scale"'));
  assert.equal(html3.includes("tb-sketch-warn"), false);
  assert.ok(html3.includes("Page (1:50)"));
  assert.match(html3, /title="Edit Sketch Dimensions"(?! disabled)/);

  // 4. Locked rectangle or Note selected -> Edit Sketch Dimensions disabled
  useDocStore.setState({ selection: ["m-locked"] });
  assert.match(renderToStaticMarkup(React.createElement(Toolbar)), /title="Edit Sketch Dimensions" disabled=""/);
  useDocStore.setState({ selection: ["m-note"] });
  assert.match(renderToStaticMarkup(React.createElement(Toolbar)), /title="Edit Sketch Dimensions" disabled=""/);

  // 5. Hiding Sketch to Scale removes it from Toolbar
  useAppStore.getState().setToolbarVisible("sketch", false);
  const htmlHidden = renderToStaticMarkup(React.createElement(Toolbar));
  assert.equal(htmlHidden.includes('data-tb-id="sketch"'), false);

  // 6. ToolbarBuilder exposes Sketch to Scale built-in checkbox, commands, and sketch-scale widget
  const builderHtml = renderToStaticMarkup(React.createElement(ToolbarBuilder, { onClose: () => {} }));
  assert.ok(builderHtml.includes("Sketch to Scale"));
  assert.ok(builderHtml.includes("Sketch Rectangle to Scale"));
  assert.ok(builderHtml.includes("Sketch scale &amp; unit"));

  // 7. ScalePanel stays in sync with Sketch to Scale state
  useAppStore.getState().selectSketchTool("ellipse");
  const panelHtml = renderToStaticMarkup(React.createElement(ScalePanel));
  assert.ok(panelHtml.includes('class="scale-tool active" title="Sketch an ellipse at an exact width × height"'));
  assert.ok(panelHtml.includes("Drawing at: 1:50"));

  // 8. MenuBar renders cleanly with Sketch to Scale in Tools & Toolbars
  const menuHtml = renderToStaticMarkup(React.createElement(MenuBar));
  assert.ok(menuHtml.includes(">Toolbars<"));
  assert.ok(menuHtml.includes(">Tools<"));
});

test("React render: edge cases — no doc, split-pane page scale, preset scale, ft-in Auto unit, custom toolbar, own row", () => {
  resetStores();

  // 1. No document open: "Page scale" label, no uncalibrated warning, Edit Dimensions disabled
  const noDocHtml = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(noDocHtml.includes('data-tb-id="sketch"'));
  assert.ok(noDocHtml.includes(">Page scale<"));
  assert.equal(noDocHtml.includes("tb-sketch-warn"), false);
  assert.match(noDocHtml, /title="Edit Sketch Dimensions" disabled=""/);

  // 2. Unit dropdown: ft-in preference resolves Auto -> ft, and Metric units precede Imperial
  useAppStore.setState({ preferences: { ...DEFAULT_PREFERENCES, defaultUnit: "ft-in" }, sketchUnit: "auto" });
  const unitHtml = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(unitHtml.includes(">Auto (ft)<"));
  const unitStart = unitHtml.indexOf('aria-label="Sketch unit"');
  const unitEnd = unitHtml.indexOf("</select>", unitStart);
  const unitSelect = unitHtml.slice(unitStart, unitEnd);
  const posMm = unitSelect.indexOf('value="mm"');
  const posCm = unitSelect.indexOf('value="cm"');
  const posM = unitSelect.indexOf('value="m"');
  const posIn = unitSelect.indexOf('value="in"');
  const posFt = unitSelect.indexOf('value="ft"');
  assert.ok(posMm > 0 && posMm < posCm && posCm < posM && posM < posIn && posIn < posFt, "Metric units should appear before Imperial");

  // 3. Split panes on different pages: Toolbar follows the focused pane's page calibration
  const doc = makeDoc({
    calibrations: [{ id: "cal-p2", page: 1, label: "1:200", pdfDistance: 72 / 25.4, realDistance: 200, unit: "mm" }],
  });
  useDocStore.setState({ docs: [doc], activeId: doc.id, selection: [] });
  useAppStore.setState({
    panes: [
      { id: "p0", docId: doc.id, zoom: 1, fitMode: "fit-page", currentPage: 0, scrollTop: 0 },
      { id: "p1", docId: doc.id, zoom: 1, fitMode: "fit-page", currentPage: 1, scrollTop: 0 },
    ],
    activePane: 1,
  });
  const pane1Html = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(pane1Html.includes("Page (1:200)"));
  assert.equal(pane1Html.includes("tb-sketch-warn"), false);

  useAppStore.setState({ activePane: 0 });
  const pane0Html = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(pane0Html.includes("⚠ Page (unset)"));
  assert.ok(pane0Html.includes("tb-sketch-warn"));

  // 4. Choosing a preset scale suppresses the uncalibrated page warning
  const preset100 = SCALE_PRESETS.findIndex((p) => p.label === "1:100");
  useAppStore.setState({ sketchScale: { kind: "preset", index: preset100 } });
  const presetHtml = renderToStaticMarkup(React.createElement(Toolbar));
  assert.equal(presetHtml.includes("tb-sketch-warn"), false);

  // 5. Moving Sketch to Scale onto its own dedicated row renders two .tb-row containers
  useAppStore.getState().moveToolbar("sketch", { kind: "new-row", row: 1 });
  const twoRowHtml = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(twoRowHtml.includes('data-tb-row="0"'));
  assert.ok(twoRowHtml.includes('data-tb-row="1"'));
  const row1Start = twoRowHtml.indexOf('data-tb-row="1"');
  assert.ok(twoRowHtml.indexOf('data-tb-id="sketch"') > row1Start, "sketch bar should live on row 1");

  // 6. Custom toolbar with sketch command & sketch-scale control renders cleanly even when built-in sketch bar is hidden
  const customId = useAppStore.getState().addCustomToolbar("Quick Sketch", [
    { kind: "command", command: "sketch-polygon" },
    { kind: "control", control: "sketch-scale" },
  ]);
  useAppStore.getState().setToolbarVisible("sketch", false);
  useAppStore.getState().selectSketchTool("polygon");
  const customHtml = renderToStaticMarkup(React.createElement(Toolbar));
  assert.equal(customHtml.includes('data-tb-id="sketch"'), false);
  assert.ok(customHtml.includes(`data-tb-id="${customId}"`));
  assert.match(customHtml, /class="tb-btn active" title="Sketch Polygon to Scale"/);
  assert.ok(customHtml.includes('aria-label="Sketch scale"'));
});

test("Regression: Auto unit option always reflects measurement preference even when an explicit sketch unit is picked", () => {
  resetStores();
  const doc = makeDoc({
    calibrations: [{ id: "cal1", page: 0, label: "1:100", pdfDistance: 72 / 25.4, realDistance: 100, unit: "mm" }],
  });
  useDocStore.setState({ docs: [doc], activeId: doc.id, selection: [] });
  useAppStore.setState({
    panes: [{ id: "p0", docId: doc.id, zoom: 1, fitMode: "fit-page", currentPage: 0, scrollTop: 0 }],
    preferences: { ...DEFAULT_PREFERENCES, defaultUnit: "mm" },
    sketchUnit: "ft",
  });

  const tbHtml = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(tbHtml.includes(">Auto (mm)<"), "Toolbar Auto option must show measurement preference (mm), not active sketchUnit (ft)");
  assert.equal(tbHtml.includes(">Auto (ft)<"), false);

  const panelHtml = renderToStaticMarkup(React.createElement(ScalePanel));
  assert.ok(panelHtml.includes(">Same as measurements (mm)<"), "ScalePanel Auto option must show mm, not ft");
  assert.ok(panelHtml.includes("Drawing at: 1:100 · typing in ft"), "Readout still shows active typed unit ft");
});

test("Regression: user-saved customScalePresets work end-to-end in Sketch to Scale (toolbar, panel, geometry, Separate Y, replace/delete)", () => {
  resetStores();
  const ptPerMm = 72 / 25.4;
  const saved = useAppStore.getState().addScalePreset({
    label: "X: 1:50 · Y: 1:25",
    pdfDistance: ptPerMm,
    realDistance: 50,
    unit: "mm",
    yScale: { label: "1:25", pdfDistance: ptPerMm, realDistance: 25, unit: "mm" },
  });
  useAppStore.getState().setSketchScale({ kind: "custom", id: saved.id });
  assert.deepEqual(useAppStore.getState().sketchScale, { kind: "custom", id: saved.id });

  // Geometry calculation uses custom preset's X and Separate Y scales
  const ppu = sketchPointsPerUnitXY([], 0, { kind: "custom", id: saved.id }, "m", undefined, useAppStore.getState().customScalePresets);
  assert.ok(Math.abs(ppu.x - (ptPerMm * 1000) / 50) < 1e-6);
  assert.ok(Math.abs(ppu.y - (ptPerMm * 1000) / 25) < 1e-6);

  // Toolbar & ScalePanel render Custom Presets optgroup before Metric, suppress uncalibrated warning
  const rect = makeMarkup({ id: "r1", type: "rectangle", points: [{ x: 0, y: 0 }, { x: ppu.x * 2, y: ppu.y * 3 }] });
  const doc = makeDoc({ markups: [rect], calibrations: [] });
  useDocStore.setState({ docs: [doc], activeId: doc.id, selection: ["r1"] });
  useAppStore.setState({
    panes: [{ id: "p0", docId: doc.id, zoom: 1, fitMode: "fit-page", currentPage: 0, scrollTop: 0 }],
    sketchUnit: "m",
  });

  const tbHtml = renderToStaticMarkup(React.createElement(Toolbar));
  const customPos = tbHtml.indexOf('label="Custom Presets"');
  const metricPos = tbHtml.indexOf('label="Metric"');
  assert.ok(customPos > 0 && customPos < metricPos, "Custom Presets optgroup should precede Metric");
  assert.ok(tbHtml.includes(`value="custom:${saved.id}"`));
  assert.equal(tbHtml.includes("tb-sketch-warn"), false);

  const panelHtml = renderToStaticMarkup(React.createElement(ScalePanel));
  assert.ok(panelHtml.includes('label="Custom Presets"'));
  assert.ok(panelHtml.includes("Drawing at: X: 1:50 · Y: 1:25 · typing in m"));

  // SketchDimsDialog shows custom preset label and exact X/Y dimensions (2 m × 3 m)
  useAppStore.getState().openDialog("sketchDims", { markupId: "r1" });
  const dlgHtml = renderToStaticMarkup(React.createElement(Dialogs));
  assert.ok(dlgHtml.includes("X: 1:50 · Y: 1:25"));
  assert.ok(dlgHtml.includes('value="2"'));
  assert.ok(dlgHtml.includes('value="3"'));

  // Re-saving a preset with the same label migrates sketchScale to the new preset ID
  const replaced = useAppStore.getState().addScalePreset({
    label: "X: 1:50 · Y: 1:25",
    pdfDistance: ptPerMm,
    realDistance: 50,
    unit: "mm",
  });
  assert.notEqual(replaced.id, saved.id);
  assert.deepEqual(useAppStore.getState().sketchScale, { kind: "custom", id: replaced.id });

  // Deleting the active custom preset resets sketchScale back to { kind: "page" }
  useAppStore.getState().deleteScalePreset(replaced.id);
  assert.deepEqual(useAppStore.getState().sketchScale, { kind: "page" });
});

test("Regression: corrupt/stale sketchScale agrees across dropdown, warning, label, and geometry; split-pane doc mismatch guarded", () => {
  resetStores();
  const ptPerMm = 72 / 25.4;
  const cal100: Calibration = { id: "c1", page: 0, label: "1:100", pdfDistance: ptPerMm, realDistance: 100, unit: "mm" };
  const vp: Calibration = {
    id: "vp1",
    page: 0,
    label: "1:20",
    name: "Detail A",
    pdfDistance: ptPerMm,
    realDistance: 20,
    unit: "mm",
    viewport: { x: 10, y: 10, w: 100, h: 100 },
  };
  const corrupt = { kind: "preset" as const, index: 9999 };
  useAppStore.setState({ sketchScale: corrupt });

  // Geometry, label, and dropdown all fall back to page calibration (1:100 outside viewport, 1:20 inside viewport)
  const ppuPage = sketchPointsPerUnitXY([cal100, vp], 0, corrupt, "m", { x: 200, y: 200 }, []);
  assert.ok(Math.abs(ppuPage.x - (ptPerMm * 1000) / 100) < 1e-6);
  const infoOutside = sketchActiveScaleInfo([cal100, vp], 0, corrupt, [], { x: 200, y: 200 });
  assert.deepEqual(infoOutside, { label: "1:100", uncalibrated: false, usesPage: true });
  const infoInside = sketchActiveScaleInfo([cal100, vp], 0, corrupt, [], { x: 50, y: 50 });
  assert.deepEqual(infoInside, { label: "1:20 (viewport Detail A)", uncalibrated: false, usesPage: true });

  // On an uncalibrated doc with a corrupt preset, Toolbar shows the uncalibrated warning (consistent with "page" fallback)
  const uncalDoc = makeDoc({ id: "doc-uncal", calibrations: [] });
  useDocStore.setState({ docs: [uncalDoc], activeId: uncalDoc.id, selection: [] });
  useAppStore.setState({ panes: [{ id: "p0", docId: uncalDoc.id, zoom: 1, fitMode: "fit-page", currentPage: 0, scrollTop: 0 }] });
  const warnHtml = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(warnHtml.includes("tb-sketch-warn"));

  // Split-pane docId mismatch: active pane still points at doc-other on page 1, active doc is doc-main on page 0
  const docMain = makeDoc({ id: "doc-main", currentPage: 0, calibrations: [cal100] });
  useDocStore.setState({ docs: [docMain], activeId: docMain.id, selection: [] });
  useAppStore.setState({
    sketchScale: { kind: "page" },
    panes: [{ id: "p0", docId: "doc-other", zoom: 1, fitMode: "fit-page", currentPage: 1, scrollTop: 0 }],
  });
  const guardHtml = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(guardHtml.includes("Page (1:100)"), "Toolbar must fall back to doc.currentPage when pane.docId !== doc.id");
  const guardPanel = renderToStaticMarkup(React.createElement(ScalePanel));
  assert.ok(guardPanel.includes("Drawing at: 1:100"), "ScalePanel must fall back to doc.currentPage when pane.docId !== doc.id");
});

test("Regression: formatSketchDraftStatus uses active sketch scale, unit, W×H for boxes, and 0°=right / 90°=up bearing for lines", () => {
  const ptPerMm = 72 / 25.4;
  const ppu100 = { x: (ptPerMm * 1000) / 100, y: (ptPerMm * 1000) / 100 }; // 1 m = 10 mm on paper
  const ppuSep = { x: (ptPerMm * 1000) / 100, y: (ptPerMm * 1000) / 50 }; // X 1:100, Y 1:50

  // Rectangle & Ellipse report W × H in sketch unit
  assert.equal(
    formatSketchDraftStatus("rectangle", { x: 100, y: 100 }, { x: 100 + ppu100.x * 4, y: 100 + ppu100.y * 2.5 }, ppu100, "m", 2),
    "Sketch rectangle: 4.00 × 2.50 m",
  );
  assert.equal(
    formatSketchDraftStatus("ellipse", { x: 100, y: 100 }, { x: 100 + ppuSep.x * 3, y: 100 - ppuSep.y * 2 }, ppuSep, "m", 1),
    "Sketch ellipse: 3.0 × 2.0 m",
  );

  // Line going straight UP (y decreases in PDF view space) reports +90.0° (matching SketchDimBox)
  assert.equal(
    formatSketchDraftStatus("line", { x: 100, y: 200 }, { x: 100, y: 200 - ppu100.y * 5 }, ppu100, "m", 2),
    "Sketch line: 5.00 m @ 90.0°",
  );
  // Line going straight RIGHT reports 0.0° (never -0.0°)
  assert.equal(
    formatSketchDraftStatus("polyline", { x: 100, y: 200 }, { x: 100 + ppu100.x * 12, y: 200 }, ppu100, "m", 0),
    "Sketch polyline: 12 m @ 0.0°",
  );
  // Line going down-right reports -53.1°
  assert.equal(
    formatSketchDraftStatus("polygon", { x: 0, y: 0 }, { x: ppu100.x * 3, y: ppu100.y * 4 }, ppu100, "m", 2),
    "Sketch polygon: 5.00 m @ -53.1°",
  );
});

test("Regression: loadSettings preserves saved custom sketchScale, sanitizes corrupt values, and selectSketchTool toggle-off clears drafts", async () => {
  resetStores();
  // 1. Valid custom preset survives persist -> reset -> loadSettings round-trip
  const cp = useAppStore.getState().addScalePreset({
    label: "1:35",
    pdfDistance: 72 / 25.4,
    realDistance: 35,
    unit: "mm",
  });
  useAppStore.getState().setSketchScale({ kind: "custom", id: cp.id });
  useAppStore.getState().setSketchUnit("m");
  await useAppStore.getState().persistSettings();

  useAppStore.setState({ customScalePresets: [], sketchScale: { kind: "page" }, sketchUnit: "auto" });
  await useAppStore.getState().loadSettings();
  assert.deepEqual(useAppStore.getState().sketchScale, { kind: "custom", id: cp.id });
  assert.equal(useAppStore.getState().sketchUnit, "m");

  // 2. Corrupt sketchScale + ft-in sketchUnit in settings.json are sanitized on load
  globalThis.localStorage.setItem(
    "foenix.file.settings.json",
    JSON.stringify({
      settingsVersion: 4,
      customScalePresets: [],
      sketchScale: { kind: "custom", id: "nonexistent" },
      sketchUnit: "ft-in",
    }),
  );
  await useAppStore.getState().loadSettings();
  assert.deepEqual(useAppStore.getState().sketchScale, { kind: "page" });
  assert.equal(useAppStore.getState().sketchUnit, "ft");

  // 3. selectSketchTool toggle-off also clears viewportDraft & scaleDraft
  useAppStore.getState().selectSketchTool("line");
  useAppStore.setState({
    viewportDraft: { docId: "d", page: 0, rect: { x: 0, y: 0, w: 10, h: 10 }, name: "V", mode: "preset", presetIdx: 0, paper: "1", real: "1", unit: "m" },
  });
  useAppStore.getState().selectSketchTool("line");
  assert.equal(useAppStore.getState().tool, "select");
  assert.equal(useAppStore.getState().sketchMode, false);
  assert.equal(useAppStore.getState().viewportDraft, null);
  assert.equal(useAppStore.getState().scaleDraft, null);
});
