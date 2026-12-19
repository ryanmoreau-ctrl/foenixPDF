import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Provide an in-memory localStorage for Node test runs so persistSettings/loadSettings round-trips work.
const memStorage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => memStorage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memStorage.set(k, String(v));
    },
    removeItem: (k: string) => {
      memStorage.delete(k);
    },
    clear: () => memStorage.clear(),
  },
});
import {
  applyPageNumbering,
  buildReorderPermutation,
  buildReplacePageMap,
  buildReplacePlan,
  buildReversePermutation,
  clampThumbSize,
  computeThumbColumns,
  DEFAULT_THUMB_VIEW,
  fitThumbWidth,
  formatPageNumeral,
  formatPagesSpec,
  formatPasteLocation,
  formatSheetSize,
  hasCustomPageLabels,
  normalizePageLabels,
  pageLabelsFromBookmarks,
  resolveGridDrop,
  resolveThumbCanvasPx,
  sanitizeThumbView,
  THUMB_MAX,
  THUMB_MIN,
  toAlpha,
  toRoman,
  updateSinglePageLabel,
  viewPageSize,
  type BoxRect,
} from "../src/core/thumbnails";
import { guidesAcross, repagePageLabels, spacesAcross } from "../src/core/repage";
import { useAppStore } from "../src/store/appStore";
import { docRegistry, scalesAcross, useDocStore, type OpenDoc } from "../src/store/docStore";
import { Thumbnails } from "../src/components/panels/Thumbnails";
import {
  ExtractPagesDialog,
  InsertBlankDialog,
  NumberPagesDialog,
  ReplacePagesDialog,
} from "../src/components/ThumbnailDialogs";
import type { BookmarkNode, Calibration } from "../src/types";

function makeDoc(overrides: Partial<OpenDoc> = {}): OpenDoc {
  return {
    id: "doc-thumb-test",
    name: "ArchitecturalSet.pdf",
    engineKey: "eng-thumb-test",
    numPages: 4,
    pageSizes: [
      { w: 612, h: 792 },
      { w: 792, h: 612 },
      { w: 1728, h: 2592 },
      { w: 595.28, h: 841.89 },
    ],
    pageRotations: [0, 0, 90, 0],
    pageLabels: ["A1.01", "A1.02", "A2.01", "A2.02"],
    currentPage: 0,
    zoom: 1,
    fitMode: "fit-page",
    viewMode: "continuous",
    markups: [],
    calibrations: [
      { id: "cal-1", page: 0, label: "1:100", pdfDistance: 72 / 25.4, realDistance: 100, unit: "mm" },
      { id: "cal-2", page: 2, label: '1/4" = 1\'-0"', pdfDistance: 18, realDistance: 1, unit: "ft-in" },
    ],
    bookmarks: [],
    layers: [{ name: "Default", visible: true, locked: false }],
    customColumns: [],
    customColumnDefs: [],
    spaces: [],
    importedAnnotNms: [],
    quantityLinks: [],
    formFields: [],
    flags: [],
    guides: [],
    meta: { title: "Set", author: "", subject: "", keywords: "", creator: "", producer: "" },
    dirty: false,
    ocrText: {},
    scrollTop: 0,
    ...overrides,
  };
}

describe("Thumbnail sizing, multi-column grid & canvas resolution", () => {
  it("clamps thumbnail size and handles non-finite inputs", () => {
    assert.equal(clampThumbSize(10), THUMB_MIN);
    assert.equal(clampThumbSize(999), THUMB_MAX);
    assert.equal(clampThumbSize(150.6), 151);
    assert.equal(clampThumbSize(NaN), 110);
  });

  it("computes multi-column count accurately as panel widens or thumbnails shrink", () => {
    assert.equal(computeThumbColumns(0, 110), 1);
    assert.equal(computeThumbColumns(240, 110), 1); // 220px avail, card=120 -> 1 col
    assert.equal(computeThumbColumns(270, 110), 2); // 250px avail, 2*120+10=250 -> 2 cols
    assert.equal(computeThumbColumns(500, 110), 3); // 480px avail, 3*120+20=380 -> 3 cols
    assert.equal(computeThumbColumns(500, 70), 5); // 480px avail, card=80, 5*80+40=440 -> 5 cols
    assert.equal(computeThumbColumns(600, 320), 1); // huge thumbs drop back to 1 col
  });

  it("fitThumbWidth cleanly fits one column with scrollbar margin", () => {
    const fitted = fitThumbWidth(300);
    assert.equal(fitted, 300 - 20 - 10 - 14);
    assert.equal(computeThumbColumns(300, fitted), 1);
    assert.equal(fitThumbWidth(60), THUMB_MIN);
    assert.equal(fitThumbWidth(1200), THUMB_MAX);
  });

  it("resolveThumbCanvasPx scales for HiDPI and caps long edge at 720px", () => {
    assert.deepEqual(resolveThumbCanvasPx(110, 142, 2), { w: 220, h: 284 });
    assert.deepEqual(resolveThumbCanvasPx(110, 142, 1), { w: 110, h: 142 });
    // 480x620 @ 2x would be 960x1240 -> capped to 720 on long edge
    const capped = resolveThumbCanvasPx(480, 620, 2);
    assert.equal(capped.h, 720);
    assert.ok(capped.w >= 556 && capped.w <= 558);
    // Clamps weird DPR and tiny sizes
    assert.deepEqual(resolveThumbCanvasPx(0, -5, 5), { w: 2, h: 2 });
  });

  it("formatSheetSize respects rotation and metric vs imperial units", () => {
    assert.equal(formatSheetSize(612, 792, 0, false), '8.5 × 11"');
    assert.equal(formatSheetSize(612, 792, 90, false), '11 × 8.5"');
    assert.equal(formatSheetSize(612, 792, 270, false), '11 × 8.5"');
    assert.equal(formatSheetSize(595.28, 841.89, 0, true), "210 × 297 mm");
    assert.equal(formatSheetSize(1728, 2592, 90, false), '36 × 24"');
    assert.deepEqual(viewPageSize({ w: 1728, h: 2592 }, 90), { w: 2592, h: 1728 });
    assert.deepEqual(viewPageSize({ w: 1728, h: 2592 }, 180), { w: 1728, h: 2592 });
    assert.equal(formatPasteLocation(0, 4), "before page 1");
    assert.equal(formatPasteLocation(3, 4), "before page 4");
    assert.equal(formatPasteLocation(4, 4), "at end");
    assert.equal(formatPasteLocation(9, 4), "at end");
  });

  it("sanitizeThumbView preserves booleans and fills defaults", () => {
    assert.deepEqual(sanitizeThumbView(null), DEFAULT_THUMB_VIEW);
    assert.deepEqual(sanitizeThumbView({ showLabels: false, showSize: true }), {
      showLabels: false,
      showScale: true,
      showSize: true,
    });
  });
});

describe("2D grid drop target resolution (resolveGridDrop)", () => {
  it("handles empty list", () => {
    assert.equal(resolveGridDrop([], 50, 50, false), null);
    assert.equal(resolveGridDrop([], 50, 50, true), null);
  });

  it("resolves 1-column horizontal carets at top, middle, and bottom", () => {
    const rects: BoxRect[] = [
      { left: 20, top: 10, width: 100, height: 120 },
      { left: 20, top: 140, width: 100, height: 120 },
      { left: 20, top: 270, width: 100, height: 120 },
    ];
    assert.deepEqual(resolveGridDrop(rects, 70, 20, false), { index: 0, anchor: 0, side: "before", verticalBar: false });
    assert.deepEqual(resolveGridDrop(rects, 70, 135, false), { index: 1, anchor: 1, side: "before", verticalBar: false });
    assert.deepEqual(resolveGridDrop(rects, 70, 210, false), { index: 2, anchor: 2, side: "before", verticalBar: false });
    assert.deepEqual(resolveGridDrop(rects, 70, 350, false), { index: 3, anchor: 2, side: "after", verticalBar: false });
  });

  it("resolves 2D multi-column vertical carets across rows and edges", () => {
    // 3 columns x 2 rows (row 1: 0,1,2; row 2: 3,4)
    const rects: BoxRect[] = [
      { left: 10, top: 10, width: 100, height: 120 },
      { left: 120, top: 10, width: 100, height: 120 },
      { left: 230, top: 10, width: 100, height: 120 },
      { left: 10, top: 140, width: 100, height: 120 },
      { left: 120, top: 140, width: 100, height: 120 },
    ];
    // Left half of item 0 -> before 0
    assert.deepEqual(resolveGridDrop(rects, 25, 60, true), { index: 0, anchor: 0, side: "before", verticalBar: true });
    // Left half of item 1 -> before 1
    assert.deepEqual(resolveGridDrop(rects, 130, 60, true), { index: 1, anchor: 1, side: "before", verticalBar: true });
    // Right half of item 2 (end of row 1) -> after item 2 (index 3)
    assert.deepEqual(resolveGridDrop(rects, 310, 60, true), { index: 3, anchor: 2, side: "after", verticalBar: true });
    // Left half of item 3 (start of row 2) -> before item 3 (index 3)
    assert.deepEqual(resolveGridDrop(rects, 20, 190, true), { index: 3, anchor: 3, side: "before", verticalBar: true });
    // Right of item 4 (empty space at end of row 2) -> after item 4 (index 5)
    assert.deepEqual(resolveGridDrop(rects, 260, 190, true), { index: 5, anchor: 4, side: "after", verticalBar: true });
    // Well below row 2 -> after last item
    assert.deepEqual(resolveGridDrop(rects, 20, 320, true), { index: 5, anchor: 4, side: "after", verticalBar: true });
  });

  it("picks the truly closer row edge in gaps between mismatched tall portrait and short landscape rows", () => {
    const rects: BoxRect[] = [
      // Tall portrait row 1: top=10..160
      { left: 10, top: 10, width: 100, height: 150 },
      { left: 120, top: 10, width: 100, height: 150 },
      // Short landscape row 2: top=170..250
      { left: 10, top: 170, width: 100, height: 80 },
      { left: 120, top: 170, width: 100, height: 80 },
    ];
    // y=162 is 2px below row 1 and 8px above row 2 -> must pick row 1 (item 0), not row 2!
    assert.deepEqual(resolveGridDrop(rects, 25, 162, true), { index: 0, anchor: 0, side: "before", verticalBar: true });
    // y=168 is 8px below row 1 and 2px above row 2 -> must pick row 2 (item 2)
    assert.deepEqual(resolveGridDrop(rects, 25, 168, true), { index: 2, anchor: 2, side: "before", verticalBar: true });
  });
});

describe("Multi-page reorder, reverse & replace mappings", () => {
  it("buildReorderPermutation handles single-page moves and no-op gaps", () => {
    assert.equal(buildReorderPermutation(4, [1], 1), null);
    assert.equal(buildReorderPermutation(4, [1], 2), null);
    assert.deepEqual(buildReorderPermutation(4, [1], 0), [1, 0, 2, 3]);
    assert.deepEqual(buildReorderPermutation(4, [1], 4), [0, 2, 3, 1]);
    assert.deepEqual(buildReorderPermutation(4, [3], 1), [0, 3, 1, 2]);
  });

  it("buildReorderPermutation moves contiguous and non-contiguous multi-page blocks cleanly", () => {
    // Contiguous [1, 2] dropped into gaps 1, 2, or 3 is a no-op
    assert.equal(buildReorderPermutation(4, [1, 2], 1), null);
    assert.equal(buildReorderPermutation(4, [1, 2], 2), null);
    assert.equal(buildReorderPermutation(4, [1, 2], 3), null);
    assert.deepEqual(buildReorderPermutation(4, [1, 2], 0), [1, 2, 0, 3]);
    assert.deepEqual(buildReorderPermutation(4, [1, 2], 4), [0, 3, 1, 2]);

    // Non-contiguous [0, 2] in 5-page doc
    assert.deepEqual(buildReorderPermutation(5, [2, 0], 5), [1, 3, 4, 0, 2]);
    assert.deepEqual(buildReorderPermutation(5, [0, 2], 2), [1, 0, 2, 3, 4]);
    // Edge cases
    assert.equal(buildReorderPermutation(1, [0], 0), null);
    assert.equal(buildReorderPermutation(3, [0, 1, 2], 1), null);
  });

  it("buildReversePermutation reverses selected subset in place or whole document", () => {
    assert.equal(buildReversePermutation(1), null);
    assert.deepEqual(buildReversePermutation(4), [3, 2, 1, 0]);
    assert.deepEqual(buildReversePermutation(4, [2]), [3, 2, 1, 0]); // single selection -> all
    assert.deepEqual(buildReversePermutation(5, [1, 2, 3]), [0, 3, 2, 1, 4]);
    assert.deepEqual(buildReversePermutation(5, [0, 2, 4]), [4, 1, 2, 3, 0]);
  });

  it("buildReplacePlan and buildReplacePageMap replace contiguous and non-contiguous targets in place", () => {
    // Replace contiguous [1, 2] with 2 pages, keeping markups
    const keep = buildReplacePageMap([1, 2], 2, true);
    assert.deepEqual([0, 1, 2, 3].map(keep), [0, 1, 2, 3]);

    // Replace non-contiguous [1, 3] with 2 pages -> untouched page 2 stays at index 2!
    const planNonContig = buildReplacePlan(4, [1, 3], 2, true);
    assert.equal(planNonContig.contiguous, false);
    assert.equal(planNonContig.newNumPages, 4);
    // After appending [N0, N1] and deleting [1, 3], layout is [P0, P2, N0, N1] -> reorder [0, 2, 1, 3] = [P0, N0, P2, N1]
    assert.deepEqual(planNonContig.reorderAfterAppendDelete, [0, 2, 1, 3]);
    assert.deepEqual([0, 1, 2, 3].map(planNonContig.map), [0, 1, 2, 3]);

    // Non-contiguous [1, 3] NOT preserving markups -> untouched page 2 still stays at 2
    const dropNonContig = buildReplacePageMap([1, 3], 2, false);
    assert.deepEqual([0, 1, 2, 3].map(dropNonContig), [0, null, 2, null]);

    // Non-contiguous [1, 3] with 1 replacement page -> P1->N0 at 1, P2 stays at 2, P3 removed
    const shrinkNonContig = buildReplacePlan(4, [1, 3], 1, true);
    assert.deepEqual(shrinkNonContig.reorderAfterAppendDelete, [0, 2, 1]);
    assert.deepEqual([0, 1, 2, 3].map(shrinkNonContig.map), [0, 1, 2, null]);

    // Non-contiguous [1, 3] with 3 replacement pages -> [P0, N0, P2, N1, N2], P4 shifts to 5
    const growNonContig = buildReplacePlan(5, [1, 3], 3, true);
    assert.equal(growNonContig.newNumPages, 6);
    assert.deepEqual([0, 1, 2, 3, 4].map(growNonContig.map), [0, 1, 2, 3, 5]);

    // Replace [1, 2] with 1 page, keeping markups -> page 1 survives at 1, page 2 drops, page 3 shifts to 2
    const shrink = buildReplacePageMap([1, 2], 1, true);
    assert.deepEqual([0, 1, 2, 3].map(shrink), [0, 1, null, 2]);

    // Replace [1] with 3 pages, keeping markups -> page 1 stays at 1, page 2 shifts to 4
    const grow = buildReplacePageMap([1], 3, true);
    assert.deepEqual([0, 1, 2, 3].map(grow), [0, 1, 4, 5]);

    // Replace [1, 2] with 2 pages, NOT preserving markups -> replaced pages map to null
    const drop = buildReplacePageMap([1, 2], 2, false);
    assert.deepEqual([0, 1, 2, 3].map(drop), [0, null, null, 3]);
  });

  it("scalesAcross, spacesAcross & guidesAcross preserve pasted/duplicated items across undo and redo", () => {
    // Duplicating page 0 in a 2-page doc inserts copy at index 1 -> pageMap = [0, 2]
    const pageMap: (number | null)[] = [0, 2];
    const origCal: Calibration = { id: "c0", page: 0, label: "1:100", pdfDistance: 10, realDistance: 100, unit: "mm" };
    const dupCal: Calibration = { id: "c1", page: 1, label: "1:100", pdfDistance: 10, realDistance: 100, unit: "mm" };
    const origSpace = { id: "s0", name: "Room A", page: 0, points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }], color: "#0284c7" };
    const dupSpace = { id: "s1", name: "Room A", page: 1, points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }], color: "#0284c7" };
    const origGuide = { id: "g0", page: 0, axis: "h" as const, pos: 50 };
    const dupGuide = { id: "g1", page: 1, axis: "h" as const, pos: 50 };

    // Undo removes duplicated items on page 1 (not in map targets)
    const undoneCals = scalesAcross([origCal, dupCal], { markups: [], pageMap, calibrations: [origCal] }, "undo");
    assert.deepEqual(undoneCals.map((c) => [c.id, c.page]), [["c0", 0]]);
    const undoneSpaces = spacesAcross([origSpace, dupSpace], { pageMap, spaces: [origSpace] }, "undo");
    assert.deepEqual(undoneSpaces.map((s) => [s.id, s.page]), [["s0", 0]]);
    const undoneGuides = guidesAcross([origGuide, dupGuide], { pageMap, guides: [origGuide] }, "undo");
    assert.deepEqual(undoneGuides.map((g) => [g.id, g.page]), [["g0", 0]]);

    // Redo must restore the duplicated/pasted items on newly inserted page 1!
    const redoneCals = scalesAcross(undoneCals, { markups: [], pageMap, calibrations: [origCal, dupCal] }, "redo");
    assert.deepEqual(redoneCals.map((c) => [c.id, c.page]), [["c0", 0], ["c1", 1]]);
    const redoneSpaces = spacesAcross(undoneSpaces, { pageMap, spaces: [origSpace, dupSpace] }, "redo");
    assert.deepEqual(redoneSpaces.map((s) => [s.id, s.page]), [["s0", 0], ["s1", 1]]);
    const redoneGuides = guidesAcross(undoneGuides, { pageMap, guides: [origGuide, dupGuide] }, "redo");
    assert.deepEqual(redoneGuides.map((g) => [g.id, g.page]), [["g0", 0], ["g1", 1]]);
  });
});

describe("Page numbering, labels & bookmarks", () => {
  it("formats Roman numerals and ISO 32000 12.4.2 alphabetic letters", () => {
    assert.equal(toRoman(1), "I");
    assert.equal(toRoman(4), "IV");
    assert.equal(toRoman(9), "IX");
    assert.equal(toRoman(42), "XLII");
    assert.equal(toRoman(1999), "MCMXCIX");
    assert.equal(toRoman(3999), "MMMCMXCIX");
    assert.equal(toRoman(4000), "4000");
    assert.equal(toRoman(0), "");

    assert.equal(toAlpha(1), "A");
    assert.equal(toAlpha(26), "Z");
    assert.equal(toAlpha(27), "AA");
    assert.equal(toAlpha(28), "BB");
    assert.equal(toAlpha(52), "ZZ");
    assert.equal(toAlpha(53), "AAA");
    assert.equal(toAlpha(0), "");
  });

  it("formatPageNumeral supports all styles and decimal zero-padding", () => {
    assert.equal(formatPageNumeral(1, "decimal", 1), "1");
    assert.equal(formatPageNumeral(1, "decimal", 3), "001");
    assert.equal(formatPageNumeral(12, "decimal", 2), "12");
    assert.equal(formatPageNumeral(4, "roman-lower"), "iv");
    assert.equal(formatPageNumeral(4, "roman-upper"), "IV");
    assert.equal(formatPageNumeral(2, "alpha-lower"), "b");
    assert.equal(formatPageNumeral(27, "alpha-upper"), "AA");
    assert.equal(formatPageNumeral(5, "none"), "");
  });

  it("applyPageNumbering updates target range only and preserves trailing spaces in prefix", () => {
    const out = applyPageNumbering(["Cover", "2", "3", "4", "5"], 5, [1, 2, 3], {
      style: "decimal",
      prefix: "A-",
      start: 1,
      padDigits: 2,
    });
    assert.deepEqual(out, ["Cover", "A-01", "A-02", "A-03", "5"]);

    const withSpace = applyPageNumbering([], 3, [0, 1, 2], {
      style: "roman-lower",
      prefix: "Page ",
      start: 1,
    });
    assert.deepEqual(withSpace, ["Page i", "Page ii", "Page iii"]);

    // Style "none" with empty prefix falls back to 1-based page numbers
    const fallback = applyPageNumbering(["X", "Y"], 2, [0, 1], { style: "none", prefix: "", start: 1 });
    assert.deepEqual(fallback, ["1", "2"]);
  });

  it("updateSinglePageLabel and hasCustomPageLabels behave cleanly", () => {
    assert.equal(hasCustomPageLabels([]), false);
    assert.equal(hasCustomPageLabels(["1", "2", "3"]), false);
    assert.equal(hasCustomPageLabels(["A1.01", "2", "3"]), true);

    const renamed = updateSinglePageLabel(["1", "2", "3"], 3, 1, "  A1.02  ");
    assert.deepEqual(renamed, ["1", "A1.02", "3"]);
    assert.equal(hasCustomPageLabels(renamed), true);

    // Blank label resets that page to its 1-based number
    const reset = updateSinglePageLabel(renamed, 3, 1, "   ");
    assert.deepEqual(reset, ["1", "2", "3"]);
    assert.equal(hasCustomPageLabels(reset), false);

    assert.deepEqual(normalizePageLabels(["", "B"], 3), ["1", "B", "3"]);
  });

  it("repagePageLabels follows custom labels on reorder and delete", () => {
    const labels = ["A1.01", "A1.02", "A1.03", "A1.04"];
    // Move page 0 to end -> [1, 2, 3, 0]
    const order = [1, 2, 3, 0];
    const idx = new Map(order.map((old, i) => [old, i]));
    assert.deepEqual(
      repagePageLabels(labels, 4, 4, (p) => idx.get(p) ?? p),
      ["A1.02", "A1.03", "A1.04", "A1.01"],
    );
  });

  it("pageLabelsFromBookmarks extracts first bookmark title per page across nested tree", () => {
    const bookmarks: BookmarkNode[] = [
      {
        id: "b1",
        title: "Cover Sheet",
        page: 0,
        children: [
          { id: "b1a", title: "Subheading Same Page", page: 0, children: [] },
          { id: "b1b", title: "A1.01 Floor Plan", page: 1, children: [] },
        ],
      },
      { id: "b2", title: "Heading Without Dest", page: -1, children: [] },
      { id: "b3", title: "S1.01 Foundation", page: 3, children: [] },
    ];
    const res = pageLabelsFromBookmarks(bookmarks, 4, []);
    assert.equal(res.matched, 3);
    assert.deepEqual(res.labels, ["Cover Sheet", "A1.01 Floor Plan", "3", "S1.01 Foundation"]);
  });

  it("formatPagesSpec formats compact 1-based ranges", () => {
    assert.equal(formatPagesSpec([]), "");
    assert.equal(formatPagesSpec([0]), "1");
    assert.equal(formatPagesSpec([0, 1, 2, 4, 6, 7, 7, 2]), "1-3, 5, 7-8");
  });
});

/**
 * Render a React element via SSR reading live Zustand state.
 * Zustand v4's `useSyncExternalStoreWithSelector` reads `api.getInitialState()` on the server,
 * which returns the same mutable initial-state object reference; temporarily syncing it with
 * `getState()` lets us assert real rendered markup without altering production code.
 */
function renderWithLiveStores(el: React.ReactElement): string {
  const docInit = useDocStore.getInitialState() as unknown as Record<string, unknown>;
  const appInit = useAppStore.getInitialState() as unknown as Record<string, unknown>;
  const savedDoc = { ...docInit };
  const savedApp = { ...appInit };
  Object.assign(docInit, useDocStore.getState());
  Object.assign(appInit, useAppStore.getState());
  try {
    return renderToStaticMarkup(el);
  } finally {
    Object.assign(docInit, savedDoc);
    Object.assign(appInit, savedApp);
  }
}

describe("Store & SSR integration for Thumbnails panel and dialogs", () => {
  it("appStore persists and reloads thumbSize, thumbView, and supports wide sidebar widths", async () => {
    const ap = useAppStore.getState();
    ap.setThumbSize(240);
    assert.equal(useAppStore.getState().thumbSize, 240);
    ap.setThumbSize(10);
    assert.equal(useAppStore.getState().thumbSize, THUMB_MIN);
    ap.setThumbSize(900);
    assert.equal(useAppStore.getState().thumbSize, THUMB_MAX);

    ap.setThumbSize(215);
    ap.setThumbView({ showScale: false, showSize: true });
    assert.deepEqual(useAppStore.getState().thumbView, {
      showLabels: true,
      showScale: false,
      showSize: true,
    });
    await useAppStore.getState().persistSettings();

    // Reset in-memory state and confirm loadSettings restores both thumbSize and thumbView
    useAppStore.setState({ thumbSize: 110, thumbView: { ...DEFAULT_THUMB_VIEW } });
    await useAppStore.getState().loadSettings();
    assert.equal(useAppStore.getState().thumbSize, 215);
    assert.deepEqual(useAppStore.getState().thumbView, {
      showLabels: true,
      showScale: false,
      showSize: true,
    });

    ap.setThumbView(DEFAULT_THUMB_VIEW);

    // Wide sidebar resize (multi-column light-table view)
    ap.setSideWidth("left", 820);
    assert.equal(useAppStore.getState().leftWidth, 820);
    ap.setSideWidth("left", 100);
    assert.equal(useAppStore.getState().leftWidth, 180);
  });

  it("docStore.copyPages carries custom labels and page scales only when present", () => {
    const doc = makeDoc();
    const fakeBuf = new ArrayBuffer(16);
    docRegistry.set(doc.id, {
      pdf: null,
      bytes: fakeBuf,
      numPages: doc.numPages,
      getBytes: async () => fakeBuf,
      getPdf: async () => {
        throw new Error("unused");
      },
    });
    useDocStore.setState({ docs: [doc], activeId: doc.id });
    // Out-of-range page indices are sanitized out cleanly
    useDocStore.getState().copyPages(doc.id, [-1, 2, 0, 99]);
    const clip = useDocStore.getState().pageClipboard;
    assert.ok(clip);
    assert.deepEqual(clip.pages, [0, 2]);
    assert.deepEqual(clip.pageLabels, ["A1.01", "A2.01"]);
    assert.equal(clip.calibrations?.length, 2);
    assert.deepEqual(
      clip.calibrations?.map((c: Calibration) => [c.page, c.label]),
      [
        [0, "1:100"],
        [1, '1/4" = 1\'-0"'],
      ],
    );

    // Unlabeled doc -> pageLabels omitted from clipboard so pasted pages number naturally
    const plain = makeDoc({ id: "doc-plain", pageLabels: ["1", "2", "3", "4"], calibrations: [] });
    docRegistry.set(plain.id, {
      pdf: null,
      bytes: fakeBuf,
      numPages: plain.numPages,
      getBytes: async () => fakeBuf,
      getPdf: async () => {
        throw new Error("unused");
      },
    });
    useDocStore.setState({ docs: [plain], activeId: plain.id });
    useDocStore.getState().copyPages(plain.id, [1]);
    assert.equal(useDocStore.getState().pageClipboard?.pageLabels, undefined);
    docRegistry.delete(doc.id);
    docRegistry.delete(plain.id);
  });

  it("Thumbnails renders toolbar, labels, page scales, sheet sizes, and bottom resize bar", () => {
    useDocStore.setState({ docs: [], activeId: null });
    assert.match(renderWithLiveStores(React.createElement(Thumbnails)), /No document open/);

    const doc = makeDoc();
    useDocStore.setState({ docs: [doc], activeId: doc.id });
    useAppStore.setState({
      thumbSize: 140,
      thumbView: { showLabels: true, showScale: true, showSize: true },
    });

    const html = renderWithLiveStores(React.createElement(Thumbnails));
    assert.match(html, /role="toolbar"/);
    assert.match(html, /Labels/);
    assert.match(html, /A1\.01/);
    assert.match(html, /A2\.02/);
    assert.match(html, /1:100/);
    assert.match(html, /Scale not set/);
    // Default unit is metric (mm): Letter -> 216 x 279 mm, A4 -> 210 x 297 mm
    assert.match(html, /216 × 279 mm/);
    assert.match(html, /210 × 297 mm/);
    assert.match(html, /thumb-sizer-bottom/);
    assert.match(html, new RegExp(`min="${THUMB_MIN}"`));
    assert.match(html, new RegExp(`max="${THUMB_MAX}"`));
    assert.match(html, /Fit thumbnail width to panel/);

    // Switching defaultUnit to imperial renders inch dimensions
    const prevPrefs = useAppStore.getState().preferences;
    useAppStore.setState({ preferences: { ...prevPrefs, defaultUnit: "ft-in" } });
    const impHtml = renderWithLiveStores(React.createElement(Thumbnails));
    assert.match(impHtml, /8\.5 × 11&quot;/);
    useAppStore.setState({ preferences: prevPrefs });

    // Hiding labels & scales removes them cleanly from the DOM
    useAppStore.setState({
      thumbView: { showLabels: false, showScale: false, showSize: false },
    });
    const minimal = renderWithLiveStores(React.createElement(Thumbnails));
    assert.doesNotMatch(minimal, /thumb-label/);
    assert.doesNotMatch(minimal, /thumb-scale/);
    assert.doesNotMatch(minimal, /thumb-size"/);
  });

  it("Thumbnail dialogs render cleanly via SSR", () => {
    const doc = makeDoc();
    useDocStore.setState({ docs: [doc], activeId: doc.id });
    useAppStore.setState({ thumbSelection: { docId: doc.id, pages: [0, 1] }, dialogData: { pages: [0, 1] } });

    const numHtml = renderWithLiveStores(React.createElement(NumberPagesDialog, { onClose: () => {} }));
    assert.match(numHtml, /Number Pages/);
    assert.match(numHtml, /Reset to 1, 2, 3/);
    assert.match(numHtml, /i, ii, iii/);
    assert.match(numHtml, /A, B, C/);

    const extHtml = renderWithLiveStores(
      React.createElement(ExtractPagesDialog, { docId: doc.id, initialPages: [0, 1], onClose: () => {} }),
    );
    assert.match(extHtml, /Extract Pages/);
    assert.match(extHtml, /Delete pages from this document after extracting/);

    const insHtml = renderWithLiveStores(
      React.createElement(InsertBlankDialog, { docId: doc.id, initialPage: 2, onClose: () => {} }),
    );
    assert.match(insHtml, /Insert Blank Pages/);
    assert.match(insHtml, /Match Target Page/);
    // Page 2 is 1728x2592 rotated 90° -> Match Target Page must show landscape 2592 × 1728 pt!
    assert.match(insHtml, /2592 × 1728 pt/);

    const repHtml = renderWithLiveStores(
      React.createElement(ReplacePagesDialog, { docId: doc.id, initialPages: [1], onClose: () => {} }),
    );
    assert.match(repHtml, /Replace Pages/);
    assert.match(repHtml, /Replace Page Content Only/);
  });
});
