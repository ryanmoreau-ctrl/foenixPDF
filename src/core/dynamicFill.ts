import { invoke } from "@tauri-apps/api/core";
import type { Point } from "../types";
import { isTauri } from "./commands";
import { nativeFor } from "./nativeRender";
import { readCanvasPixels } from "./glCompositor";

export interface DynamicFillWall {
  a: Point; // view-space PDF points
  b: Point;
}

export interface DynamicFillResult {
  polygons: Point[][];
  /** Total pixels filled (for diagnostics / preview). */
  filledPixels: number;
}

/**
 * Off-thread native Rust Dynamic Fill via PDFium: floods across the whole page
 * even when zoomed in or mid-gesture. Returns null when PDFium is unavailable.
 */
export async function dynamicFillNative(
  docId: string,
  page: number,
  seedsPt: Point[],
  wallsPt: DynamicFillWall[],
  tolerance = 24,
  gapPx = 1,
): Promise<DynamicFillResult | null> {
  if (!isTauri || seedsPt.length === 0) return null;
  let state = nativeFor(docId);
  if (state instanceof Promise) state = await state;
  if (state !== true) return null;
  try {
    return await invoke<DynamicFillResult>("dynamic_fill_native", {
      key: docId,
      page,
      seeds: seedsPt,
      walls: wallsPt,
      tolerance,
      gapPx,
    });
  } catch {
    return null;
  }
}

/**
 * Enhanced Dynamic Fill:
 * - Rasterizes user-drawn temporary **Boundary Walls** (closing open doorways/gaps)
 *   into the boundary mask before flooding.
 * - Supports **multi-region pouring** across multiple seed points (merging touching
 *   pours or producing one polygon per disjoint poured region).
 * - Live tunable `tolerance` (edge sensitivity) and `gapPx` (gap dilation).
 */
export function dynamicFillMulti(
  canvas: HTMLCanvasElement,
  seedsPt: Point[], // seed clicks in view-space PDF points
  wallsPt: DynamicFillWall[], // temporary boundary lines in view-space PDF points
  pxPerPoint: number, // device px per PDF point on this canvas
  originPt: Point, // view-space point at canvas top-left
  tolerance = 24,
  gapPx = 1,
): DynamicFillResult {
  if (seedsPt.length === 0) return { polygons: [], filledPixels: 0 };
  const W = canvas.width;
  const H = canvas.height;
  const data = readCanvasPixels(canvas, 0, 0, W, H);
  if (!data) return { polygons: [], filledPixels: 0 };

  // 1. Build wall mask from page pixels
  const isWall = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const a = data[i * 4 + 3];
    const lum = (r + g + b) / 3;
    isWall[i] = a > 16 && lum < 255 - tolerance ? 1 : 0;
  }

  // 2. Rasterize temporary user-drawn boundary walls (3px thick so diagonal lines never leak)
  for (const w of wallsPt) {
    const x0 = Math.round((w.a.x - originPt.x) * pxPerPoint);
    const y0 = Math.round((w.a.y - originPt.y) * pxPerPoint);
    const x1 = Math.round((w.b.x - originPt.x) * pxPerPoint);
    const y1 = Math.round((w.b.y - originPt.y) * pxPerPoint);
    drawWallSegment(isWall, W, H, x0, y0, x1, y1, Math.max(2, Math.round(pxPerPoint * 1.5)));
  }

  // 3. Close drafting gaps up to `gapPx` pixels wide via morphological closing (dilate then erode)
  if (gapPx > 0) closeWallGaps(isWall, W, H, Math.min(8, Math.round(gapPx)));

  // 4. Flood fill each seed point into disjoint or merged masks
  const globalVisited = new Uint8Array(W * H);
  const polygons: Point[][] = [];
  let totalPixels = 0;
  const maxFill = W * H * 0.9;

  for (const seedPt of seedsPt) {
    const sx = Math.round((seedPt.x - originPt.x) * pxPerPoint);
    const sy = Math.round((seedPt.y - originPt.y) * pxPerPoint);
    if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
    const startIdx = sy * W + sx;
    if (isWall[startIdx] || globalVisited[startIdx]) continue;

    const filled = new Uint8Array(W * H);
    const stack = [startIdx];
    filled[startIdx] = 1;
    globalVisited[startIdx] = 1;
    let count = 0;
    let bailed = false;

    while (stack.length) {
      const i = stack.pop()!;
      count++;
      if (count > maxFill) {
        bailed = true;
        break;
      }
      const x = i % W;
      const y = (i / W) | 0;
      if (x > 0 && !filled[i - 1] && !isWall[i - 1]) {
        filled[i - 1] = 1;
        globalVisited[i - 1] = 1;
        stack.push(i - 1);
      }
      if (x < W - 1 && !filled[i + 1] && !isWall[i + 1]) {
        filled[i + 1] = 1;
        globalVisited[i + 1] = 1;
        stack.push(i + 1);
      }
      if (y > 0 && !filled[i - W] && !isWall[i - W]) {
        filled[i - W] = 1;
        globalVisited[i - W] = 1;
        stack.push(i - W);
      }
      if (y < H - 1 && !filled[i + W] && !isWall[i + W]) {
        filled[i + W] = 1;
        globalVisited[i + W] = 1;
        stack.push(i + W);
      }
    }
    if (bailed || count < 8) continue;

    const outline = traceBoundary(filled, W, H);
    if (outline.length < 3) continue;
    const simplified = douglasPeucker(outline, Math.max(1, pxPerPoint * 0.75));
    polygons.push(simplified.map((p) => ({ x: originPt.x + p.x / pxPerPoint, y: originPt.y + p.y / pxPerPoint })));
    totalPixels += count;
  }

  return { polygons, filledPixels: totalPixels };
}

/** Single-click backward-compatible entry point. */
export function dynamicFillRegion(
  canvas: HTMLCanvasElement,
  clickPx: Point,
  pxPerPoint: number,
  originPt: Point,
  tolerance = 24,
  gapPx = 1,
  wallsPt: DynamicFillWall[] = [],
): Point[] | null {
  const seedPt = { x: originPt.x + clickPx.x / pxPerPoint, y: originPt.y + clickPx.y / pxPerPoint };
  const res = dynamicFillMulti(canvas, [seedPt], wallsPt, pxPerPoint, originPt, tolerance, gapPx);
  return res.polygons[0] ?? null;
}

function drawWallSegment(mask: Uint8Array, W: number, H: number, x0: number, y0: number, x1: number, y1: number, radius: number) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let s = 0; s <= steps; s++) {
    const cx = Math.round(x0 + ((x1 - x0) * s) / steps);
    const cy = Math.round(y0 + ((y1 - y0) * s) / steps);
    for (let dy = -radius; dy <= radius; dy++) {
      const py = cy + dy;
      if (py < 0 || py >= H) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        const px = cx + dx;
        if (px >= 0 && px < W) mask[py * W + px] = 1;
      }
    }
  }
}

/**
 * Morphological closing using an 8-connected (3×3 square) structuring element:
 * dilate `radius` iterations then erode `radius` iterations. Seals drafting
 * gaps up to `2 * radius` px wide with a crisp 1px bridge while restoring
 * original wall thickness so room interiors do not shrink.
 */
function closeWallGaps(mask: Uint8Array, W: number, H: number, radius: number) {
  let buf = mask.slice();
  // Square (8-connected) dilation passes
  for (let pass = 0; pass < radius; pass++) {
    const src = pass === 0 ? mask : buf.slice();
    for (let y = 1; y < H - 1; y++) {
      const row = y * W;
      for (let x = 1; x < W - 1; x++) {
        const i = row + x;
        if (
          src[i] ||
          src[i - 1] || src[i + 1] ||
          src[i - W] || src[i + W] ||
          src[i - W - 1] || src[i - W + 1] ||
          src[i + W - 1] || src[i + W + 1]
        ) {
          buf[i] = 1;
        }
      }
    }
  }
  // Square (8-connected) erosion passes: preserves bridged gaps while restoring exact wall thickness
  for (let pass = 0; pass < radius; pass++) {
    const src = buf.slice();
    for (let y = 1; y < H - 1; y++) {
      const row = y * W;
      for (let x = 1; x < W - 1; x++) {
        const i = row + x;
        if (
          src[i] &&
          !(
            src[i - 1] && src[i + 1] &&
            src[i - W] && src[i + W] &&
            src[i - W - 1] && src[i - W + 1] &&
            src[i + W - 1] && src[i + W + 1]
          )
        ) {
          buf[i] = 0;
        }
      }
    }
  }
  mask.set(buf);
}

/** Moore-neighbor boundary tracing of the filled region. */
function traceBoundary(filled: Uint8Array, W: number, H: number): Point[] {
  let start = -1;
  outer: for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (filled[y * W + x]) {
        start = y * W + x;
        break outer;
      }
    }
  }
  if (start < 0) return [];
  const dirs = [
    [1, 0],
    [1, 1],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [-1, -1],
    [0, -1],
    [1, -1],
  ];
  const isF = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && filled[y * W + x] === 1;
  const pts: Point[] = [];
  let cx = start % W;
  let cy = (start / W) | 0;
  let dir = 0;
  const maxSteps = W * H;
  let steps = 0;
  const startX = cx,
    startY = cy;
  do {
    pts.push({ x: cx, y: cy });
    let found = false;
    for (let k = 0; k < 8; k++) {
      const nd = (dir + 6 + k) % 8;
      const nx = cx + dirs[nd][0];
      const ny = cy + dirs[nd][1];
      if (isF(nx, ny)) {
        cx = nx;
        cy = ny;
        dir = nd;
        found = true;
        break;
      }
    }
    if (!found) break;
    steps++;
  } while ((cx !== startX || cy !== startY) && steps < maxSteps);
  return pts;
}

function douglasPeucker(pts: Point[], eps: number): Point[] {
  if (pts.length < 4) return pts;
  const keep = new Array(pts.length).fill(false);
  keep[0] = keep[pts.length - 1] = true;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let maxD = 0,
      idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = perpDist(pts[i], pts[a], pts[b]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > eps && idx > 0) {
      keep[idx] = true;
      stack.push([a, idx], [idx, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

function perpDist(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l = Math.hypot(dx, dy);
  if (l === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / l;
}
