/**
 * Production Document Compare, 3-Point Affine Alignment, Revision Cloud Diff
 * Clustering, Multi-Sheet Overlay Pages, and Scan Deskew Angle Estimation.
 */
import { invoke } from "@tauri-apps/api/core";
import type { Markup, Point } from "../types";
import { isTauri } from "./commands";
import { uid } from "./id";
import { nativeFor } from "./nativeRender";

/** 2D affine matrix `[a, b, c, d, e, f]` mapping `(x, y) -> (a*x + c*y + e, b*x + d*y + f)`. */
export type Affine2D = [number, number, number, number, number, number];

/**
 * Solve an exact 2D affine transform mapping 3 reference points `src` on Doc B
 * onto 3 corresponding points `dst` on Doc A (AEC PDF "Pick 3 Points" alignment).
 * Also supports 2 points (similarity: scale + rotation + translation) and 1 point (translation).
 */
export function solveAlignmentTransform(src: Point[], dst: Point[]): Affine2D {
  const n = Math.min(src.length, dst.length);
  if (n <= 0) return [1, 0, 0, 1, 0, 0];
  if (n === 1) {
    return [1, 0, 0, 1, dst[0].x - src[0].x, dst[0].y - src[0].y];
  }
  if (n === 2) {
    const sdx = src[1].x - src[0].x;
    const sdy = src[1].y - src[0].y;
    const ddx = dst[1].x - dst[0].x;
    const ddy = dst[1].y - dst[0].y;
    const den = sdx * sdx + sdy * sdy;
    if (den < 1e-6) return [1, 0, 0, 1, dst[0].x - src[0].x, dst[0].y - src[0].y];
    const a = (sdx * ddx + sdy * ddy) / den;
    const b = (sdx * ddy - sdy * ddx) / den;
    const e = dst[0].x - (a * src[0].x - b * src[0].y);
    const f = dst[0].y - (b * src[0].x + a * src[0].y);
    return [a, b, -b, a, e, f];
  }
  // 3-point exact affine solve: M * [x, y, 1]^T = [x', y']^T
  const [p0, p1, p2] = src;
  const [q0, q1, q2] = dst;
  const det = p0.x * (p1.y - p2.y) - p0.y * (p1.x - p2.x) + (p1.x * p2.y - p2.x * p1.y);
  if (Math.abs(det) < 1e-6) return solveAlignmentTransform(src.slice(0, 2), dst.slice(0, 2));
  const inv = 1 / det;
  // Row 0 of inverse matrix
  const i00 = (p1.y - p2.y) * inv;
  const i01 = (p2.y - p0.y) * inv;
  const i02 = (p0.y - p1.y) * inv;
  // Row 1
  const i10 = (p2.x - p1.x) * inv;
  const i11 = (p0.x - p2.x) * inv;
  const i12 = (p1.x - p0.x) * inv;
  // Row 2
  const i20 = (p1.x * p2.y - p2.x * p1.y) * inv;
  const i21 = (p2.x * p0.y - p0.x * p2.y) * inv;
  const i22 = (p0.x * p1.y - p1.x * p0.y) * inv;

  const a = i00 * q0.x + i01 * q1.x + i02 * q2.x;
  const c = i10 * q0.x + i11 * q1.x + i12 * q2.x;
  const e = i20 * q0.x + i21 * q1.x + i22 * q2.x;
  const b = i00 * q0.y + i01 * q1.y + i02 * q2.y;
  const d = i10 * q0.y + i11 * q1.y + i12 * q2.y;
  const f = i20 * q0.y + i21 * q1.y + i22 * q2.y;
  return [a, b, c, d, e, f];
}

/**
 * Build a canvas-pixel 2D affine transform mapping PDF-point reference picks
 * on Doc A (`ptsA`) onto PDF-point picks on Doc B (`ptsB`), scaling each set
 * by its canvas's actual rendered pixel density (`scaleA`, `scaleB`).
 */
export function buildPixelAlignmentTransform(
  ptsA: Point[],
  ptsB: Point[],
  scaleA: { scaleX: number; scaleY: number },
  scaleB: { scaleX: number; scaleY: number },
): Affine2D | undefined {
  if (ptsA.length === 0 || ptsB.length === 0) return undefined;
  const pa = ptsA.map((p) => ({ x: p.x * scaleA.scaleX, y: p.y * scaleA.scaleY }));
  const pb = ptsB.map((p) => ({ x: p.x * scaleB.scaleX, y: p.y * scaleB.scaleY }));
  return solveAlignmentTransform(pa, pb);
}

/**
 * Estimate translational offset `(dx, dy)` between two rendered canvases by
 * comparing horizontal & vertical ink projection profiles (fast auto-align).
 */
export function estimateAutoOffset(ca: HTMLCanvasElement, cb: HTMLCanvasElement, maxShiftPx = 40): { dx: number; dy: number } {
  const aCtx = ca.getContext("2d", { willReadFrequently: true });
  const bCtx = cb.getContext("2d", { willReadFrequently: true });
  if (!aCtx || !bCtx) return { dx: 0, dy: 0 };
  const w = Math.min(ca.width, cb.width);
  const h = Math.min(ca.height, cb.height);
  if (w < 16 || h < 16) return { dx: 0, dy: 0 };

  const da = aCtx.getImageData(0, 0, w, h).data;
  const db = bCtx.getImageData(0, 0, w, h).data;
  const projXa = new Float64Array(w),
    projXb = new Float64Array(w);
  const projYa = new Float64Array(h),
    projYb = new Float64Array(h);

  const step = Math.max(1, Math.floor(Math.min(w, h) / 400));
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const ia = 255 - (da[i] + da[i + 1] + da[i + 2]) / 3;
      const ib = 255 - (db[i] + db[i + 1] + db[i + 2]) / 3;
      if (ia > 35) {
        projXa[x] += ia;
        projYa[y] += ia;
      }
      if (ib > 35) {
        projXb[x] += ib;
        projYb[y] += ib;
      }
    }
  }

  const bestShift = (pa: Float64Array, pb: Float64Array): number => {
    let bestS = 0,
      bestScore = -1;
    const lim = Math.min(maxShiftPx, Math.floor(pa.length / 4));
    for (let s = -lim; s <= lim; s++) {
      let score = 0;
      const start = Math.max(0, -s);
      const end = Math.min(pa.length, pa.length - s);
      for (let i = start; i < end; i++) score += pa[i] * pb[i + s];
      if (score > bestScore) {
        bestScore = score;
        bestS = s;
      }
    }
    return -bestS;
  };

  return { dx: bestShift(projXa, projXb), dy: bestShift(projYa, projYb) };
}

export interface DiffRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  addedPixels: number;
  removedPixels: number;
}

/**
 * Compare two rendered canvases (`ca` = Old Doc A, `cb` = Revised Doc B).
 * Aligns Old Doc A onto Revised Doc B's coordinate frame (via 3-point affine
 * `align` or projection-profile `autoAlign`) so every emitted difference region
 * lands directly on Revised Doc B's sheet coordinates!
 */
export function compareCanvasesAndCluster(
  ca: HTMLCanvasElement,
  cb: HTMLCanvasElement,
  pxPerPt: number,
  opts?: {
    /** Affine matrix mapping Doc A coordinates -> Doc B coordinates. */
    align?: Affine2D;
    autoAlign?: boolean;
    /** Optional vertical pixel density (`cb.height / vp.height`); defaults to `pxPerPt`. */
    scaleY?: number;
    gridPx?: number;
    minDiffPixels?: number;
    cloudPadPt?: number;
  },
): { previewDataUrl: string; regions: DiffRegion[] } {
  const W = Math.max(ca.width, cb.width);
  const H = Math.max(ca.height, cb.height);
  const alignedA = document.createElement("canvas");
  alignedA.width = W;
  alignedA.height = H;
  const aCtx = alignedA.getContext("2d", { willReadFrequently: true })!;
  aCtx.fillStyle = "#ffffff";
  aCtx.fillRect(0, 0, W, H);
  if (opts?.align) {
    const [a, b, c, d, e, f] = opts.align;
    aCtx.setTransform(a, b, c, d, e, f);
  } else if (opts?.autoAlign) {
    // estimateAutoOffset(cb, ca) yields shift taking ca -> cb
    const { dx, dy } = estimateAutoOffset(cb, ca);
    aCtx.translate(dx, dy);
  }
  aCtx.drawImage(ca, 0, 0);

  const out = document.createElement("canvas");
  out.width = W;
  out.height = H;
  const ctx = out.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);

  const ta = aCtx.getImageData(0, 0, W, H);
  const tb = cb.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, cb.width, cb.height);
  const img = ctx.getImageData(0, 0, W, H);

  const cell = Math.max(6, opts?.gridPx ?? Math.round(14 * pxPerPt));
  const gw = Math.ceil(W / cell);
  const gh = Math.ceil(H / cell);
  const cellAdded = new Uint32Array(gw * gh);
  const cellRemoved = new Uint32Array(gw * gh);

  for (let y = 0; y < H; y++) {
    const gy = Math.floor(y / cell);
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const inB = x < cb.width && y < cb.height;
      const ib = (y * cb.width + x) * 4;
      const la = 0.299 * ta.data[i] + 0.587 * ta.data[i + 1] + 0.114 * ta.data[i + 2];
      const lb = inB ? 0.299 * tb.data[ib] + 0.587 * tb.data[ib + 1] + 0.114 * tb.data[ib + 2] : 255;
      const inkA = la < 205;
      const inkB = lb < 205;
      if (inkA && inkB) {
        img.data[i] = 75;
        img.data[i + 1] = 75;
        img.data[i + 2] = 75;
      } else if (inkA) {
        img.data[i] = 220;
        img.data[i + 1] = 38;
        img.data[i + 2] = 38;
        cellRemoved[gy * gw + Math.floor(x / cell)]++;
      } else if (inkB) {
        img.data[i] = 22;
        img.data[i + 1] = 163;
        img.data[i + 2] = 74;
        cellAdded[gy * gw + Math.floor(x / cell)]++;
      } else {
        img.data[i] = 255;
        img.data[i + 1] = 255;
        img.data[i + 2] = 255;
      }
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // Connected-component BFS over grid cells containing >= minCellPx changed pixels
  const minCellPx = Math.max(3, Math.round(cell * 0.25));
  const visited = new Uint8Array(gw * gh);
  const regions: DiffRegion[] = [];
  const padPt = opts?.cloudPadPt ?? 6;
  const minRegionPx = opts?.minDiffPixels ?? 18;

  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const start = gy * gw + gx;
      if (visited[start] || cellAdded[start] + cellRemoved[start] < minCellPx) continue;
      const q = [start];
      visited[start] = 1;
      let minX = gx,
        maxX = gx,
        minY = gy,
        maxY = gy;
      let added = 0,
        removed = 0;
      while (q.length) {
        const idx = q.pop()!;
        const cx = idx % gw;
        const cy = (idx / gw) | 0;
        added += cellAdded[idx];
        removed += cellRemoved[idx];
        minX = Math.min(minX, cx);
        maxX = Math.max(maxX, cx);
        minY = Math.min(minY, cy);
        maxY = Math.max(maxY, cy);
        // 8-connected + 1-cell bridge so closely spaced changes become one cloud
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx,
              ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            const ni = ny * gw + nx;
            if (!visited[ni] && cellAdded[ni] + cellRemoved[ni] >= minCellPx) {
              visited[ni] = 1;
              q.push(ni);
            }
          }
        }
      }
      if (added + removed < minRegionPx) continue;
      const sx = pxPerPt;
      const sy = opts?.scaleY ?? pxPerPt;
      const rx = Math.max(0, (minX * cell) / sx - padPt);
      const ry = Math.max(0, (minY * cell) / sy - padPt);
      const rw = ((maxX - minX + 1) * cell) / sx + padPt * 2;
      const rh = ((maxY - minY + 1) * cell) / sy + padPt * 2;
      regions.push({ x: rx, y: ry, w: rw, h: rh, addedPixels: added, removedPixels: removed });
    }
  }

  const previewDataUrl = out.toDataURL("image/png");
  alignedA.width = 0;
  alignedA.height = 0;
  out.width = 0;
  out.height = 0;
  return { previewDataUrl, regions };
}

/** Convert clustered diff regions on `page` into editable Revision Cloud markups. */
export function diffRegionsToCloudMarkups(
  regions: DiffRegion[],
  page: number,
  author: string,
  color = "#dc2626",
): Markup[] {
  const now = Date.now();
  return regions.map((r, i) => {
    const kind =
      r.addedPixels > r.removedPixels * 2
        ? "Added"
        : r.removedPixels > r.addedPixels * 2
          ? "Removed"
          : "Changed";
    return {
      id: uid(),
      type: "cloud",
      page,
      points: [
        { x: r.x, y: r.y },
        { x: r.x + r.w, y: r.y },
        { x: r.x + r.w, y: r.y + r.h },
        { x: r.x, y: r.y + r.h },
      ],
      subject: `Difference (${kind})`,
      text: `Revision change #${i + 1}: ${kind} (+${r.addedPixels} / -${r.removedPixels} px)`,
      author,
      createdAt: now,
      modifiedAt: now,
      color,
      fillColor: color,
      opacity: 0.95,
      fillOpacity: 0.08,
      lineWidth: 1.8,
      lineStyle: "solid",
      fontSize: 11,
      fontFamily: "Helvetica",
      bold: false,
      italic: false,
      align: "left",
      rotation: 0,
      layer: "Compare Differences",
      status: "",
      locked: false,
      label: `DIFF-${page + 1}-${i + 1}`,
      custom: {},
      arrowStart: false,
      arrowEnd: false,
    };
  });
}

/**
 * Tint a rendered canvas's dark ink pixels to `tintHex` (white stays white) for
 * multi-discipline Overlay Pages (e.g. Arch = Red, Struct = Blue, MEP = Green).
 */
export function tintCanvasToDataUrl(canvas: HTMLCanvasElement, tintHex: string, align?: Affine2D): string {
  const W = canvas.width;
  const H = canvas.height;
  const out = document.createElement("canvas");
  out.width = W;
  out.height = H;
  const ctx = out.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  if (align) {
    const [a, b, c, d, e, f] = align;
    ctx.setTransform(a, b, c, d, e, f);
  }
  ctx.drawImage(canvas, 0, 0);
  const img = ctx.getImageData(0, 0, W, H);
  const h = tintHex.replace("#", "");
  const tr = parseInt(h.slice(0, 2), 16) || 0;
  const tg = parseInt(h.slice(2, 4), 16) || 0;
  const tb = parseInt(h.slice(4, 6), 16) || 0;
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
    const ink = 1 - lum;
    // White -> white, black -> tintHex
    d[i] = Math.round(255 - ink * (255 - tr));
    d[i + 1] = Math.round(255 - ink * (255 - tg));
    d[i + 2] = Math.round(255 - ink * (255 - tb));
    d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return out.toDataURL("image/png");
}

/**
 * Estimate the dominant skew angle (in degrees, -8°..+8°) of a scanned page
 * canvas using horizontal projection-profile variance maximization (Radon-like
 * text-line alignment). Returns the corrective angle to straighten the page.
 */
export function detectSkewAngleDegrees(canvas: HTMLCanvasElement): number {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return 0;
  const W = canvas.width;
  const H = canvas.height;
  const data = ctx.getImageData(0, 0, W, H).data;
  // Collect sampled dark ink coordinates (downsampled to keep < 15ms)
  const step = Math.max(1, Math.floor(Math.max(W, H) / 360));
  const ptsX: number[] = [];
  const ptsY: number[] = [];
  const cx = W / 2,
    cy = H / 2;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4;
      const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
      if (lum < 170) {
        ptsX.push(x - cx);
        ptsY.push(y - cy);
      }
    }
  }
  if (ptsX.length < 30) return 0;

  const scoreAngle = (deg: number): number => {
    const rad = (deg * Math.PI) / 180;
    const s = Math.sin(rad);
    const c = Math.cos(rad);
    const bins = new Int32Array(Math.ceil(H / step) + 4);
    const offset = Math.floor(bins.length / 2);
    for (let i = 0; i < ptsX.length; i++) {
      const ry = ptsX[i] * s + ptsY[i] * c;
      const b = Math.round(ry / step) + offset;
      if (b >= 0 && b < bins.length) bins[b]++;
    }
    let energy = 0;
    for (let i = 0; i < bins.length; i++) energy += bins[i] * bins[i];
    return energy;
  };

  // Coarse sweep -8..+8 by 0.5°, then refine ±0.6° by 0.1°
  let bestAngle = 0;
  let bestScore = -1;
  for (let a = -8; a <= 8; a += 0.5) {
    const sc = scoreAngle(a);
    if (sc > bestScore) {
      bestScore = sc;
      bestAngle = a;
    }
  }
  const coarse = bestAngle;
  for (let a = coarse - 0.6; a <= coarse + 0.6; a += 0.1) {
    const sc = scoreAngle(a);
    if (sc > bestScore) {
      bestScore = sc;
      bestAngle = a;
    }
  }
  return Math.round(bestAngle * 10) / 10;
}

/** Native multi-page Rust + PDFium comparison in ONE parallel call (encodes only page 0 preview). */
export async function compareDocumentNative(
  docIdA: string,
  docIdB: string,
  pages: number[],
  ptsA: Point[],
  ptsB: Point[],
  autoAlign: boolean,
  desiredDensity = 1.5,
): Promise<{ previewDataUrl: string; pages: { page: number; regions: DiffRegion[] }[] } | null> {
  if (!isTauri) return null;
  let sa = nativeFor(docIdA);
  let sb = nativeFor(docIdB);
  if (sa instanceof Promise) sa = await sa;
  if (sb instanceof Promise) sb = await sb;
  if (sa !== true || sb !== true) return null;
  try {
    return await invoke<{ previewDataUrl: string; pages: { page: number; regions: DiffRegion[] }[] }>(
      "compare_document_native",
      {
        keyA: docIdA,
        keyB: docIdB,
        pages,
        ptsA,
        ptsB,
        autoAlign,
        desiredDensity,
      },
    );
  } catch {
    return null;
  }
}

/** Native multi-core Rust + PDFium OCG Overlay PDF builder — zero PNG/base64 IPC round-trips. */
export async function createOverlayPdfNative(
  layers: { key: string; label: string; color: string }[],
  pages: number[],
  desiredDensity = 1.5,
): Promise<ArrayBuffer | null> {
  if (!isTauri || layers.length < 2 || pages.length === 0) return null;
  for (const l of layers) {
    let st = nativeFor(l.key);
    if (st instanceof Promise) st = await st;
    if (st !== true) return null;
  }
  try {
    const res = await invoke<ArrayBuffer | Uint8Array | number[]>("create_overlay_pdf_native", {
      layers,
      pages,
      desiredDensity,
    });
    if (res instanceof ArrayBuffer) return res;
    if (res instanceof Uint8Array) return res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength) as ArrayBuffer;
    return new Uint8Array(res).buffer;
  } catch {
    return null;
  }
}

/** Native multi-threaded Rust + PDFium page comparison & revision-cloud clustering. */
export async function comparePagesNative(
  docIdA: string,
  docIdB: string,
  page: number,
  ptsA: Point[],
  ptsB: Point[],
  autoAlign: boolean,
  desiredDensity = 1.5,
): Promise<{ previewDataUrl: string; regions: DiffRegion[] } | null> {
  if (!isTauri) return null;
  let sa = nativeFor(docIdA);
  let sb = nativeFor(docIdB);
  if (sa instanceof Promise) sa = await sa;
  if (sb instanceof Promise) sb = await sb;
  if (sa !== true || sb !== true) return null;
  try {
    return await invoke<{ previewDataUrl: string; regions: DiffRegion[] }>("compare_pages_native", {
      keyA: docIdA,
      keyB: docIdB,
      page,
      ptsA,
      ptsB,
      autoAlign,
      desiredDensity,
    });
  } catch {
    return null;
  }
}

/** Native Rust + PDFium discipline tinting for Overlay Pages. */
export async function overlayTintPageNative(
  docId: string,
  page: number,
  tintHex: string,
  desiredDensity = 1.5,
): Promise<{ pngDataUrl: string; widthPt: number; heightPt: number } | null> {
  if (!isTauri) return null;
  let state = nativeFor(docId);
  if (state instanceof Promise) state = await state;
  if (state !== true) return null;
  try {
    return await invoke<{ pngDataUrl: string; widthPt: number; heightPt: number }>("overlay_tint_page_native", {
      key: docId,
      page,
      tintHex,
      desiredDensity,
    });
  } catch {
    return null;
  }
}

/** Native Rust + PDFium scan skew angle detection (-8°..+8°). */
export async function detectSkewAngleNative(docId: string, page: number): Promise<number | null> {
  if (!isTauri) return null;
  let state = nativeFor(docId);
  if (state instanceof Promise) state = await state;
  if (state !== true) return null;
  try {
    return await invoke<number>("detect_skew_native", { key: docId, page });
  } catch {
    return null;
  }
}
