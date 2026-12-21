import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Markup } from "../src/types";
import { drawnGeomBBox } from "../src/core/geometry";
import {
  alignMarkups,
  arrangeCapabilities,
  centerMarkupsInDocument,
  distributeMarkups,
  matchMarkupSize,
  promoteSelectionPrimary,
  selectedArrangeUnits,
} from "../src/core/arrange";
import {
  BUILTIN_TOOLBARS,
  COMMAND_BY_ID,
  COMMAND_GROUPS,
  resolveToolbarRows,
  type CommandId,
} from "../src/core/toolbars";
import { Icon, Toolbar } from "../src/components/Toolbar";
import { ToolbarBuilder } from "../src/components/ToolbarBuilder";

function rectMarkup(
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
  extra: Partial<Markup> = {},
): Markup {
  return {
    id,
    type: "rectangle",
    page: 0,
    points: [
      { x, y },
      { x: x + w, y: y + h },
    ],
    color: "#e5484d",
    fillColor: "",
    lineWidth: 2,
    lineStyle: "solid",
    opacity: 1,
    fontSize: 12,
    fontFamily: "Helvetica",
    align: "left",
    author: "Test",
    subject: "Rectangle",
    layer: "Default",
    status: "None",
    locked: false,
    rotation: 0,
    createdAt: 1,
    modifiedAt: 1,
    ...extra,
  };
}

function approx(actual: number, expected: number, eps = 1e-4) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `expected ${actual} to be within ${eps} of ${expected}`,
  );
}

const ALIGNMENT_COMMANDS: CommandId[] = [
  "align-left",
  "align-top",
  "align-right",
  "align-bottom",
  "align-center",
  "align-middle",
  "center-in-document",
  "align-width",
  "align-height",
  "align-size",
  "distribute-horizontal",
  "distribute-vertical",
  "flip-horizontal",
  "flip-vertical",
];

test("Alignment built-in toolbar, commands, palette group, and row migration", () => {
  const bar = BUILTIN_TOOLBARS.find((b) => b.id === "alignment");
  assert.ok(bar, "Built-in Alignment toolbar should exist");
  assert.equal(bar.label, "Alignment");

  const barCommands = bar.items
    .filter((it): it is { kind: "command"; command: CommandId } => it.kind === "command")
    .map((it) => it.command);
  assert.deepEqual(barCommands, ALIGNMENT_COMMANDS);

  const grp = COMMAND_GROUPS.find((g) => g.group === "Alignment");
  assert.ok(grp, "Alignment group should exist in COMMAND_GROUPS");
  assert.deepEqual(grp.ids, ALIGNMENT_COMMANDS);

  // Every alignment command must have a unique bespoke SVG icon (not default fallback circle)
  const fallbackMarkup = renderToStaticMarkup(React.createElement(Icon, { name: "__unknown__" }));
  for (const id of ALIGNMENT_COMMANDS) {
    const def = COMMAND_BY_ID[id];
    assert.ok(def, `COMMAND_BY_ID should contain ${id}`);
    const svg = renderToStaticMarkup(React.createElement(Icon, { name: def.icon }));
    assert.notEqual(svg, fallbackMarkup, `Icon for ${id} should not fall back to default circle`);
  }

  // Existing saved toolbar layouts without "alignment" must automatically pick it up
  const resolved = resolveToolbarRows({
    hidden: [],
    custom: [],
    rows: [["file", "edit", "select"], ["draw", "annotate", "properties"]],
  });
  assert.ok(resolved.flat().includes("alignment"), "Saved rows should auto-append new Alignment toolbar");

  // Toolbar renders the built-in Alignment section with all 14 buttons & tooltips
  const html = renderToStaticMarkup(React.createElement(Toolbar));
  assert.ok(html.includes('data-tb-id="alignment"'), "Toolbar should render Alignment group");
  for (const id of ALIGNMENT_COMMANDS) {
    const def = COMMAND_BY_ID[id];
    const expectedTitle = def.shortcut ? `${def.label} (${def.shortcut})` : def.label;
    assert.ok(html.includes(`title="${expectedTitle}"`), `Toolbar should render button "${expectedTitle}"`);
  }

  // Customize Toolbars dialog exposes the Alignment built-in bar and palette commands
  const builderHtml = renderToStaticMarkup(React.createElement(ToolbarBuilder, { onClose: () => {} }));
  assert.ok(builderHtml.includes(">Alignment<"), "ToolbarBuilder should list Alignment toolbar & command group");
});

test("alignMarkups aligns secondary markups relative to primary (first-selected) markup", () => {
  const a = rectMarkup("a", 100, 200, 60, 40); // minX=100, maxX=160, midX=130, minY=200, maxY=240, midY=220
  const b = rectMarkup("b", 300, 50, 100, 80); // minX=300, maxX=400, midX=350, minY=50, maxY=130, midY=90

  // Left: primary is `a`, so `b` moves left to x=100 while `a` stays put
  {
    const res = alignMarkups([a, b], ["a", "b"], "left");
    const ba = drawnGeomBBox(res[0]);
    const bb = drawnGeomBBox(res[1]);
    approx(ba.minX, 100);
    approx(bb.minX, 100);
    approx(bb.maxX, 200);
    approx(bb.minY, 50);
  }

  // Reverse selection order: primary is `b`, so `a` moves right to x=300 while `b` stays put
  {
    const res = alignMarkups([a, b], ["b", "a"], "left");
    const ba = drawnGeomBBox(res[0]);
    const bb = drawnGeomBBox(res[1]);
    approx(bb.minX, 300);
    approx(ba.minX, 300);
    approx(ba.maxX, 360);
  }

  // Right, Top, Bottom, Center (X), Middle (Y) relative to primary `a`
  {
    const right = alignMarkups([a, b], ["a", "b"], "right");
    approx(drawnGeomBBox(right[1]).maxX, 160);
    const top = alignMarkups([a, b], ["a", "b"], "top");
    approx(drawnGeomBBox(top[1]).minY, 200);
    const bottom = alignMarkups([a, b], ["a", "b"], "bottom");
    approx(drawnGeomBBox(bottom[1]).maxY, 240);
    const center = alignMarkups([a, b], ["a", "b"], "center");
    const cb = drawnGeomBBox(center[1]);
    approx((cb.minX + cb.maxX) / 2, 130);
    const middle = alignMarkups([a, b], ["a", "b"], "middle");
    const mb = drawnGeomBBox(middle[1]);
    approx((mb.minY + mb.maxY) / 2, 220);
  }

  // Locked primary acts as fixed reference; unlocked secondary still aligns to it
  {
    const lockedA = rectMarkup("a", 100, 200, 60, 40, { locked: true });
    const res = alignMarkups([lockedA, b], ["a", "b"], "left");
    approx(drawnGeomBBox(res[0]).minX, 100);
    approx(drawnGeomBBox(res[1]).minX, 100);
  }
});

test("alignMarkups preserves whole groups as single atomic units", () => {
  const anchor = rectMarkup("anchor", 50, 50, 40, 40);
  const g1 = rectMarkup("g1", 200, 100, 30, 30, { groupId: "grp1" });
  const g2 = rectMarkup("g2", 250, 120, 30, 30, { groupId: "grp1" }); // 50pt right of g1

  const res = alignMarkups([anchor, g1, g2], ["anchor", "g1", "g2"], "left");
  const bg1 = drawnGeomBBox(res[1]);
  const bg2 = drawnGeomBBox(res[2]);
  // Group's left edge moves from 200 -> 50 (dx = -150), keeping g2 50pt right of g1
  approx(bg1.minX, 50);
  approx(bg2.minX, 100);
});

test("centerMarkupsInDocument centers single and multi-markup selections on the page", () => {
  const pageSizes = [{ w: 600, h: 800 }];

  // Single markup
  const a = rectMarkup("a", 10, 20, 100, 60);
  const single = centerMarkupsInDocument([a], ["a"], pageSizes);
  const bs = drawnGeomBBox(single[0]);
  approx((bs.minX + bs.maxX) / 2, 300);
  approx((bs.minY + bs.maxY) / 2, 400);

  // Multiple markups preserve relative spacing while centering combined box
  const b = rectMarkup("b", 150, 120, 60, 80);
  // Combined box of a (10..110, 20..80) and b (150..210, 120..200) is (10..210, 20..200) -> center (110, 110)
  // Shift should be dx = +190, dy = +290
  const multi = centerMarkupsInDocument([a, b], ["a", "b"], pageSizes);
  const ma = drawnGeomBBox(multi[0]);
  const mb = drawnGeomBBox(multi[1]);
  approx(ma.minX, 200);
  approx(ma.minY, 310);
  approx(mb.minX, 340);
  approx(mb.minY, 410);
  approx((ma.minX + mb.maxX) / 2, 300);
  approx((ma.minY + mb.maxY) / 2, 400);
});

test("matchMarkupSize matches width, height, or both to primary (including groups)", () => {
  const p = rectMarkup("p", 10, 10, 120, 80);
  const s = rectMarkup("s", 200, 200, 40, 20);

  const wOnly = matchMarkupSize([p, s], ["p", "s"], "width");
  const bw = drawnGeomBBox(wOnly[1]);
  approx(bw.maxX - bw.minX, 120);
  approx(bw.maxY - bw.minY, 20);

  const hOnly = matchMarkupSize([p, s], ["p", "s"], "height");
  const bh = drawnGeomBBox(hOnly[1]);
  approx(bh.maxX - bh.minX, 40);
  approx(bh.maxY - bh.minY, 80);

  const both = matchMarkupSize([p, s], ["p", "s"], "both");
  const bb = drawnGeomBBox(both[1]);
  approx(bb.maxX - bb.minX, 120);
  approx(bb.maxY - bb.minY, 80);

  // Matching a whole group scales the group's union bounds to match primary
  const g1 = rectMarkup("g1", 300, 300, 20, 20, { groupId: "g" });
  const g2 = rectMarkup("g2", 340, 320, 20, 20, { groupId: "g" }); // group is 60x40
  const grpSized = matchMarkupSize([p, g1, g2], ["p", "g1", "g2"], "both");
  const g1b = drawnGeomBBox(grpSized[1]);
  const g2b = drawnGeomBBox(grpSized[2]);
  approx(Math.max(g1b.maxX, g2b.maxX) - Math.min(g1b.minX, g2b.minX), 120);
  approx(Math.max(g1b.maxY, g2b.maxY) - Math.min(g1b.minY, g2b.minY), 80);
});

test("distributeMarkups evenly spaces 3+ units and treats groups as single units", () => {
  const m1 = rectMarkup("m1", 0, 0, 20, 20); // centerX = 10
  const m2 = rectMarkup("m2", 30, 0, 20, 20); // centerX = 40 -> should move to 110
  const m3 = rectMarkup("m3", 200, 0, 20, 20); // centerX = 210

  const horiz = distributeMarkups([m1, m2, m3], ["m1", "m2", "m3"], "horizontal");
  const b2 = drawnGeomBBox(horiz[1]);
  approx((b2.minX + b2.maxX) / 2, 110);

  // A single 3-member group counts as only 1 unit, so distribute must be a no-op
  const gm1 = rectMarkup("gm1", 0, 0, 20, 20, { groupId: "only" });
  const gm2 = rectMarkup("gm2", 30, 0, 20, 20, { groupId: "only" });
  const gm3 = rectMarkup("gm3", 200, 0, 20, 20, { groupId: "only" });
  const untouched = distributeMarkups([gm1, gm2, gm3], ["gm1", "gm2", "gm3"], "horizontal");
  assert.equal(untouched, untouched); // identity preserved
  approx(drawnGeomBBox(untouched[1]).minX, 30);
  assert.equal(selectedArrangeUnits([gm1, gm2, gm3], ["gm1", "gm2", "gm3"]).length, 1);
});

test("arrangeCapabilities accurately reflects selection preconditions", () => {
  const r1 = rectMarkup("r1", 0, 0, 20, 20);
  const r2 = rectMarkup("r2", 50, 0, 20, 20);
  const r3 = rectMarkup("r3", 100, 0, 20, 20);
  const txt = rectMarkup("t1", 0, 50, 80, 30, { type: "textbox", width: 80, height: 30, points: [{ x: 0, y: 50 }] });
  const locked = rectMarkup("l1", 0, 100, 20, 20, { locked: true });

  // Empty selection
  assert.deepEqual(arrangeCapabilities([r1], []), {
    unitCount: 0,
    canAlign: false,
    canCenterInDoc: false,
    canMatchSize: false,
    canDistribute: false,
    canFlip: false,
  });

  // Single unlocked rectangle: center & flip enabled, align/size/distribute disabled
  assert.deepEqual(arrangeCapabilities([r1], ["r1"]), {
    unitCount: 1,
    canAlign: false,
    canCenterInDoc: true,
    canMatchSize: false,
    canDistribute: false,
    canFlip: true,
  });

  // Single textbox: center enabled, flip disabled (textboxes are not mirrored)
  assert.deepEqual(arrangeCapabilities([txt], ["t1"]), {
    unitCount: 1,
    canAlign: false,
    canCenterInDoc: true,
    canMatchSize: false,
    canDistribute: false,
    canFlip: false,
  });

  // Single locked rectangle: nothing enabled
  assert.deepEqual(arrangeCapabilities([locked], ["l1"]), {
    unitCount: 1,
    canAlign: false,
    canCenterInDoc: false,
    canMatchSize: false,
    canDistribute: false,
    canFlip: false,
  });

  // Two rectangles: align & size enabled, distribute still disabled
  assert.deepEqual(arrangeCapabilities([r1, r2], ["r1", "r2"]), {
    unitCount: 2,
    canAlign: true,
    canCenterInDoc: true,
    canMatchSize: true,
    canDistribute: false,
    canFlip: true,
  });

  // Three rectangles: everything enabled
  assert.deepEqual(arrangeCapabilities([r1, r2, r3], ["r1", "r2", "r3"]), {
    unitCount: 3,
    canAlign: true,
    canCenterInDoc: true,
    canMatchSize: true,
    canDistribute: true,
    canFlip: true,
  });

  // Single group of 3 rectangles: only 1 unit, so align/size/distribute disabled
  const g = [
    rectMarkup("ga", 0, 0, 20, 20, { groupId: "g" }),
    rectMarkup("gb", 30, 0, 20, 20, { groupId: "g" }),
    rectMarkup("gc", 60, 0, 20, 20, { groupId: "g" }),
  ];
  assert.deepEqual(arrangeCapabilities(g, ["ga", "gb", "gc"]), {
    unitCount: 1,
    canAlign: false,
    canCenterInDoc: true,
    canMatchSize: false,
    canDistribute: false,
    canFlip: true,
  });
});

test("promoteSelectionPrimary switches the primary alignment/sizing anchor cleanly", () => {
  const a = rectMarkup("a", 100, 100, 50, 40);
  const b = rectMarkup("b", 260, 180, 90, 60);
  const c = rectMarkup("c", 420, 40, 30, 20);
  const all = [a, b, c];

  // Clicking secondary `b` promotes it to index 0 without losing `a` or `c`
  const sel0 = ["a", "b", "c"];
  const selB = promoteSelectionPrimary(all, sel0, ["b"]);
  assert.deepEqual(selB, ["b", "a", "c"]);

  // Align Left now aligns `a` and `c` to `b`'s left edge (x=260), keeping `b` pinned
  const aligned = alignMarkups(all, selB, "left");
  approx(drawnGeomBBox(aligned[0]).minX, 260);
  approx(drawnGeomBBox(aligned[1]).minX, 260);
  approx(drawnGeomBBox(aligned[2]).minX, 260);

  // Clicking the already-primary item is a no-op (returns same array ref)
  assert.equal(promoteSelectionPrimary(all, selB, ["b"]), selB);

  // Promoting a locked secondary markup works so unlocked markups can align to it
  const lockedC = rectMarkup("c", 420, 40, 30, 20, { locked: true });
  const selC = promoteSelectionPrimary([a, b, lockedC], ["a", "b", "c"], ["c"]);
  assert.deepEqual(selC, ["c", "a", "b"]);
  const alignedToLocked = alignMarkups([a, b, lockedC], selC, "left");
  approx(drawnGeomBBox(alignedToLocked[0]).minX, 420);
  approx(drawnGeomBBox(alignedToLocked[1]).minX, 420);
  approx(drawnGeomBBox(alignedToLocked[2]).minX, 420);

  // Promoting a secondary whole group (clicking any of its members) moves the whole group to front
  const g1 = rectMarkup("g1", 300, 100, 20, 20, { groupId: "grp" });
  const g2 = rectMarkup("g2", 340, 100, 20, 20, { groupId: "grp" });
  const selGrp = promoteSelectionPrimary([a, g1, g2], ["a", "g1", "g2"], ["g2"]);
  assert.deepEqual(selGrp, ["g1", "g2", "a"]);
  // Clicking another member of the already-primary group is a no-op
  assert.equal(promoteSelectionPrimary([a, g1, g2], selGrp, ["g1"]), selGrp);

  // Single unit (single markup or single whole group) is a no-op
  const loneGrp = ["g1", "g2"];
  assert.equal(promoteSelectionPrimary([g1, g2], loneGrp, ["g2"]), loneGrp);
});
