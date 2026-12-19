/**
 * Verification & benchmark suite for ultra-dense sheets (5,000+ markups)
 * and large drawing-set thumbnail caching:
 * - MarkupSpatialIndex exactness vs brute-force + overflow full-sheet lines
 * - partitionMarkupsForCanvas O(N) spatial grid z-order invariant + measure-count/space offloading
 * - SnapCandidateIndex & SegmentIndex exactness + overflow diagonal segments
 * - ThumbBitmapCache LRU eviction, fallback stretch, deduplication, and invalidation
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Markup, MarkupType } from "../src/types";
import { bboxesOverlap, cachedDrawnBBox, cachedRenderBBox, MarkupSpatialIndex } from "../src/core/markupIndex";
import { partitionMarkupsForCanvas } from "../src/core/markupCanvas";
import {
  buildMarkupSegments,
  buildMarkupSnapPoints,
  nearestMarkupPoint,
  SegmentIndex,
  SnapCandidateIndex,
} from "../src/core/snap";
import { ThumbBitmapCache, type CachedThumbBitmap } from "../src/core/thumbCache";

/** Deterministic PRNG (Mulberry32) so tests & timings are reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDenseSheet(count: number): Markup[] {
  const next = rng(42);
  const W = 2384; // A1 landscape width in pt
  const H = 1684; // A1 landscape height in pt
  const geomTypes: MarkupType[] = [
    "line",
    "rectangle",
    "ellipse",
    "polyline",
    "polygon",
    "cloud",
    "measure-length",
    "measure-area",
    "measure-count",
    "space",
  ];
  const svgTypes: MarkupType[] = ["textbox", "callout", "stamp", "flag", "highlight"];
  const out: Markup[] = [];

  for (let i = 0; i < count; i++) {
    const isOverflow = i < 25;
    const isSvg = !isOverflow && i % 4 === 0;
    const type: MarkupType = isOverflow
      ? "line"
      : isSvg
        ? svgTypes[i % svgTypes.length]
        : geomTypes[i % geomTypes.length];

    const x = next() * (W - 120) + 40;
    const y = next() * (H - 120) + 40;
    const dx = 15 + next() * 75;
    const dy = 15 + next() * 65;

    let points = [
      { x, y },
      { x: x + dx, y: y + dy },
    ];
    if (isOverflow) {
      points = [
        { x: 10 + next() * 100, y: 10 + next() * (H - 20) },
        { x: W - 10 - next() * 100, y: 10 + next() * (H - 20) },
      ];
    } else if (type === "polygon" || type === "cloud" || type === "measure-area" || type === "space") {
      points = [
        { x, y },
        { x: x + dx, y: y + dy * 0.2 },
        { x: x + dx * 0.8, y: y + dy },
        { x: x - dx * 0.1, y: y + dy * 0.85 },
      ];
    } else if (type === "measure-count") {
      points = [{ x, y }];
    } else if (type === "textbox" || type === "stamp" || type === "flag") {
      points = [{ x, y }];
    }

    const m: Markup = {
      id: `m-${i}`,
      type,
      page: 0,
      points,
      color: "#e5484d",
      fillColor: type === "space" || type === "measure-count" ? "#38bdf8" : undefined,
      opacity: 1,
      lineWidth: 1.5,
      lineStyle: "solid",
      fontSize: 11,
      fontFamily: "Helvetica",
      rotation: i % 7 === 0 ? (i * 37) % 360 : 0,
      width: type === "textbox" || type === "stamp" ? 80 : undefined,
      height: type === "textbox" || type === "stamp" ? 28 : undefined,
      text: type === "textbox" || type === "callout" || type === "space" || type === "flag" ? `Item ${i}` : undefined,
      subject: type,
      author: "QA",
      createdAt: 0,
      modifiedAt: 0,
      labelPos: i % 19 === 0 ? { x: x + dx + 60, y: y - 40 } : undefined,
      leaders: type === "callout" && i % 3 === 0 ? [[{ x: x - 45, y: y + 35 }]] : undefined,
    };
    out.push(m);
  }
  return out;
}

describe("Dense Sheet Performance & Spatial Indexing (5,000 markups)", () => {
  const sheet = makeDenseSheet(5000);

  it("MarkupSpatialIndex matches brute-force exactly in z-order and reverse z-order", () => {
    const t0 = performance.now();
    const idx = new MarkupSpatialIndex(sheet, 96, true);
    const buildMs = performance.now() - t0;

    const next = rng(101);
    const tRect0 = performance.now();
    for (let q = 0; q < 20; q++) {
      const rx = next() * 2000;
      const ry = next() * 1400;
      const rw = q === 0 ? 2500 : 120 + next() * 420;
      const rh = q === 0 ? 1800 : 120 + next() * 340;
      const rect = { minX: rx, minY: ry, maxX: rx + rw, maxY: ry + rh };

      const got = idx.queryRect(rect);
      const expected = sheet.filter((m) => bboxesOverlap(cachedRenderBBox(m), rect));
      assert.equal(got.length, expected.length, `query ${q} count mismatch`);
      for (let i = 0; i < got.length; i++) {
        assert.equal(got[i].id, expected[i].id, `query ${q} z-order mismatch at ${i}`);
      }
    }
    const rectMs = performance.now() - tRect0;

    const tPt0 = performance.now();
    for (let q = 0; q < 100; q++) {
      const p = { x: next() * 2384, y: next() * 1684 };
      const tol = 5;
      const got = idx.queryPointRev(p, tol);
      const box = { minX: p.x - tol, minY: p.y - tol, maxX: p.x + tol, maxY: p.y + tol };
      const expected = sheet.filter((m) => bboxesOverlap(cachedRenderBBox(m), box)).reverse();
      assert.equal(got.length, expected.length, `point query ${q} count mismatch`);
      for (let i = 0; i < got.length; i++) {
        assert.equal(got[i].id, expected[i].id, `point query ${q} reverse z-order mismatch at ${i}`);
      }
    }
    const ptMs = performance.now() - tPt0;

    console.log(
      `[bench] MarkupSpatialIndex (5000 markups): build=${buildMs.toFixed(2)}ms, 20 rect queries=${rectMs.toFixed(2)}ms, 100 point queries=${ptMs.toFixed(2)}ms`,
    );
    assert.ok(buildMs < 100, `build too slow: ${buildMs}ms`);
  });

  it("partitionMarkupsForCanvas runs in O(N), preserves exact two-pass z-order, and offloads above background stamps", () => {
    const keep = new Set<string>(["m-10", "m-500"]);
    const t0 = performance.now();
    const part = partitionMarkupsForCanvas(sheet, keep);
    const partMs = performance.now() - t0;

    const totalCanvas = part.canvasMarkups.length + part.canvasFrontMarkups.length;
    assert.equal(totalCanvas + part.svgMarkups.length, sheet.length);
    assert.ok(totalCanvas > 1000, `expected >1000 canvas markups across back+front, got ${totalCanvas}`);
    assert.ok(
      part.canvasMarkups.some((m) => m.type === "measure-count") ||
        part.canvasFrontMarkups.some((m) => m.type === "measure-count"),
      "measure-count should offload to canvas",
    );
    assert.ok(
      part.canvasMarkups.some((m) => m.type === "space") || part.canvasFrontMarkups.some((m) => m.type === "space"),
      "space should offload to canvas",
    );
    assert.ok(!part.canvasMarkups.some((m) => keep.has(m.id)) && !part.canvasFrontMarkups.some((m) => keep.has(m.id)));
    assert.equal(part.svgInteractiveMarkups.length, keep.size);

    // Verify exact painter's-order invariants across back canvas, static SVG, and front canvas
    const indexById = new Map(sheet.map((m, i) => [m.id, i]));
    const staticSvgWithIdx = part.svgStaticMarkups.map((m) => ({ idx: indexById.get(m.id)!, bb: cachedDrawnBBox(m) }));
    for (const cm of part.canvasMarkups) {
      const cIdx = indexById.get(cm.id)!;
      const cbb = cachedDrawnBBox(cm);
      for (const s of staticSvgWithIdx) {
        if (s.idx < cIdx) {
          assert.equal(bboxesOverlap(cbb, s.bb), false, `back canvas ${cm.id} overlaps earlier SVG (${s.idx})`);
        }
      }
    }
    for (const fm of part.canvasFrontMarkups) {
      const fIdx = indexById.get(fm.id)!;
      const fbb = cachedDrawnBBox(fm);
      for (const s of staticSvgWithIdx) {
        if (s.idx > fIdx) {
          assert.equal(bboxesOverlap(fbb, s.bb), false, `front canvas ${fm.id} overlaps later SVG (${s.idx})`);
        }
      }
    }

    // Realistic AEC sheet: 1 huge full-sheet stamp at z=0 + 4,000 geometry markups drawn on top!
    const bgStamp: Markup = {
      ...sheet[0],
      id: "bg-stamp",
      type: "stamp",
      points: [{ x: 0, y: 0 }],
      width: 2384,
      height: 1684,
      rotation: 0,
    };
    const geomOnly = sheet.filter((m) => m.type === "line" || m.type === "rectangle" || m.type === "measure-count" || m.type === "space");
    const layered = [bgStamp, ...geomOnly];
    const lp = partitionMarkupsForCanvas(layered, new Set());
    assert.equal(lp.svgStaticMarkups.length, 1, "only the background stamp stays in SVG");
    assert.equal(lp.canvasFrontMarkups.length, geomOnly.length, "100% of geometry markups above the stamp offload to canvasFront");

    console.log(
      `[bench] partitionMarkupsForCanvas (5000 random interleaved): ${partMs.toFixed(2)}ms (back=${part.canvasMarkups.length}, front=${part.canvasFrontMarkups.length}, svgStatic=${part.svgStaticMarkups.length}, svgInteractive=${part.svgInteractiveMarkups.length})`,
    );
    assert.ok(partMs < 100, `partition too slow: ${partMs}ms`);
  });

  it("SnapCandidateIndex & SegmentIndex match brute-force on 5,000 markups including full-sheet diagonals", () => {
    const cands = buildMarkupSnapPoints(sheet);
    const segs = buildMarkupSegments(sheet);
    const t0 = performance.now();
    const ptIdx = new SnapCandidateIndex(cands);
    const segIdx = new SegmentIndex(segs);
    const buildMs = performance.now() - t0;

    const next = rng(202);
    const exclude = new Set<string>(["m-0", "m-1", "m-50"]);
    const tQuery0 = performance.now();
    for (let q = 0; q < 100; q++) {
      const p = { x: next() * 2384, y: next() * 1684 };
      const tol = 9;
      const got = ptIdx.nearest(p, tol, exclude);
      const expected = nearestMarkupPoint(cands, p, tol, exclude);
      if (expected === null) {
        assert.equal(got, null);
      } else {
        assert.ok(got !== null);
        const dg = Math.hypot(got.x - p.x, got.y - p.y);
        const de = Math.hypot(expected.x - p.x, expected.y - p.y);
        assert.ok(Math.abs(dg - de) < 1e-9, `snap distance mismatch: ${dg} vs ${de}`);
      }
    }
    const queryMs = performance.now() - tQuery0;

    // Verify full-sheet overflow line (m-0) is found at its midpoint by SegmentIndex
    const line0 = sheet[0];
    const mid = {
      x: (line0.points[0].x + line0.points[1].x) / 2,
      y: (line0.points[0].y + line0.points[1].y) / 2,
    };
    const nearSegs = segIdx.near(mid, 10);
    assert.ok(nearSegs.some((s) => s.id === line0.id), "SegmentIndex must include full-sheet overflow segments");

    console.log(
      `[bench] Snap indices (${cands.length} pts, ${segs.length} segs): build=${buildMs.toFixed(2)}ms, 100 snap queries=${queryMs.toFixed(2)}ms`,
    );
    assert.ok(queryMs < 50, `snap queries too slow: ${queryMs}ms`);
  });
});

describe("ThumbBitmapCache LRU, Fallback, Deduplication & Invalidation", () => {
  function fakeBmp(w: number, h: number): CachedThumbBitmap & { closed: boolean } {
    return {
      width: w,
      height: h,
      closed: false,
      close() {
        this.closed = true;
      },
    };
  }

  it("evicts LRU bitmaps past pixel budget and closes GPU resources cleanly", () => {
    const cache = new ThumbBitmapCache(25_000, 10);
    const b0 = fakeBmp(100, 100); // 10k px
    const b1 = fakeBmp(100, 100); // 10k px
    const b2 = fakeBmp(100, 100); // 10k px -> total 30k > 25k, evicts oldest

    cache.put("d1", 0, 0, 100, 100, 1, b0);
    cache.put("d1", 1, 0, 100, 100, 1, b1);
    // Touch page 0 so page 1 becomes LRU
    assert.equal(cache.get("d1", 0, 0, 100, 100, 1), b0);
    cache.put("d1", 2, 0, 100, 100, 1, b2);

    assert.equal(b1.closed, true, "LRU page 1 bitmap should be evicted & closed");
    assert.equal(b0.closed, false, "MRU page 0 bitmap should stay resident");
    assert.equal(cache.size, 2);
    assert.equal(cache.cachedPixels, 20_000);
  });

  it("returns fallback resolution while resizing, deduplicates in-flight fetches, and invalidates by page/doc", async () => {
    const cache = new ThumbBitmapCache(1_000_000, 100);
    const lo = fakeBmp(110, 140);
    const hi = fakeBmp(220, 280);
    cache.put("d1", 3, 0, 110, 140, 1, lo);
    assert.equal(cache.getFallback("d1", 3, 0, 1), lo);

    let fetchCalls = 0;
    const fetcher = async () => {
      fetchCalls++;
      await new Promise((r) => setTimeout(r, 5));
      return hi;
    };
    const [r1, r2] = await Promise.all([
      cache.getOrFetch("d1", 3, 0, 220, 280, 1, fetcher),
      cache.getOrFetch("d1", 3, 0, 220, 280, 1, fetcher),
    ]);
    assert.equal(fetchCalls, 1, "concurrent fetches for identical thumb key must coalesce");
    assert.equal(r1, hi);
    assert.equal(r2, hi);
    assert.equal(cache.getFallback("d1", 3, 0, 1), hi, "fallback prefers highest cached resolution");

    cache.invalidatePage("d1", 3);
    assert.equal(lo.closed, true);
    assert.equal(hi.closed, true);
    assert.equal(cache.size, 0);

    const other = fakeBmp(100, 100);
    cache.put("d2", 0, 0, 100, 100, 1, other);
    cache.invalidateDoc("d2");
    assert.equal(other.closed, true);
    assert.equal(cache.size, 0);
  });
});
