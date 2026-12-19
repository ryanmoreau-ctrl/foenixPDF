/**
 * VisualSearch & Auto-Count:
 * Finds occurrences of a selected visual symbol template across rendered PDF
 * pages using coarse-to-fine Normalized Cross-Correlation (NCC) with non-maximum
 * suppression, optional 90° rotation sweeps, and thumbnail cropping.
 */
import { invoke } from "@tauri-apps/api/core";
import type { Point } from "../types";
import { isTauri } from "./commands";
import { nativeFor } from "./nativeRender";

export interface VisualMatch {
  id: string;
  page: number; // 0-based
  /** Bounding box in view-space PDF points. */
  rect: { x: number; y: number; w: number; h: number };
  /** Center point in view-space PDF points. */
  center: Point;
  /** Correlation score 0..1. */
  score: number;
  /** Matched rotation in degrees (0, 90, 180, 270). */
  rotation: number;
  /** Checked in review list for bulk markup creation. */
  checked: boolean;
  thumbnail?: string;
}

export interface GrayImage {
  w: number;
  h: number;
  data: Float32Array; // 0..1 inverted ink intensity (1 = dark ink, 0 = white paper)
}

/** Extract inverted grayscale ink buffer from a canvas (1 = black ink, 0 = white). */
export function canvasToInk(canvas: HTMLCanvasElement): GrayImage {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { w: 0, h: 0, data: new Float32Array(0) };
  const { width: w, height: h } = canvas;
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const lum = (0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]) / 255;
    out[i] = 1 - lum;
  }
  return { w, h, data: out };
}

/** Downsample a GrayImage by integer factor `f` using box averaging. */
export function downsampleInk(img: GrayImage, f: number): GrayImage {
  if (f <= 1) return img;
  const nw = Math.max(1, Math.floor(img.w / f));
  const nh = Math.max(1, Math.floor(img.h / f));
  const out = new Float32Array(nw * nh);
  const inv = 1 / (f * f);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      let sum = 0;
      for (let dy = 0; dy < f; dy++) {
        const row = (y * f + dy) * img.w + x * f;
        for (let dx = 0; dx < f; dx++) sum += img.data[row + dx];
      }
      out[y * nw + x] = sum * inv;
    }
  }
  return { w: nw, h: nh, data: out };
}

/** Bilinearly resample a GrayImage by `(scaleX, scaleY)` (used when multi-page VisualSearch hits MAX_CANVAS_PIXELS clamping on a larger sheet). */
export function resampleInk(img: GrayImage, scaleX: number, scaleY = scaleX): GrayImage {
  if (!(scaleX > 0) || !(scaleY > 0) || (Math.abs(scaleX - 1) < 1e-3 && Math.abs(scaleY - 1) < 1e-3)) return img;
  const nw = Math.max(1, Math.round(img.w * scaleX));
  const nh = Math.max(1, Math.round(img.h * scaleY));
  if (nw === img.w && nh === img.h) return img;
  const out = new Float32Array(nw * nh);
  const rx = img.w / nw;
  const ry = img.h / nh;
  for (let y = 0; y < nh; y++) {
    const sy = Math.max(0, Math.min(img.h - 1, (y + 0.5) * ry - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(img.h - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < nw; x++) {
      const sx = Math.max(0, Math.min(img.w - 1, (x + 0.5) * rx - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(img.w - 1, x0 + 1);
      const fx = sx - x0;
      const v00 = img.data[y0 * img.w + x0];
      const v10 = img.data[y0 * img.w + x1];
      const v01 = img.data[y1 * img.w + x0];
      const v11 = img.data[y1 * img.w + x1];
      out[y * nw + x] = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    }
  }
  return { w: nw, h: nh, data: out };
}

/** Crop a sub-region from a GrayImage. */
export function cropInk(img: GrayImage, x: number, y: number, w: number, h: number): GrayImage {
  const cx = Math.max(0, Math.min(img.w - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(img.h - 1, Math.round(y)));
  const cw = Math.max(1, Math.min(img.w - cx, Math.round(w)));
  const ch = Math.max(1, Math.min(img.h - cy, Math.round(h)));
  const out = new Float32Array(cw * ch);
  for (let row = 0; row < ch; row++) {
    out.set(img.data.subarray((cy + row) * img.w + cx, (cy + row) * img.w + cx + cw), row * cw);
  }
  return { w: cw, h: ch, data: out };
}

/** Rotate a GrayImage clockwise by 90, 180, or 270 degrees. */
export function rotateInk90(img: GrayImage, deg: 0 | 90 | 180 | 270): GrayImage {
  if (deg === 0) return img;
  const { w, h, data } = img;
  if (deg === 180) {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) out[(h - 1 - y) * w + (w - 1 - x)] = data[y * w + x];
    return { w, h, data: out };
  }
  const nw = h,
    nh = w;
  const out = new Float32Array(nw * nh);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = data[y * w + x];
      if (deg === 90) out[x * nw + (h - 1 - y)] = v;
      else out[(w - 1 - x) * nw + y] = v;
    }
  }
  return { w: nw, h: nh, data: out };
}

/** Compute zero-mean normalized cross-correlation between `tpl` and `img` at `(ox, oy)`. */
function nccAt(img: GrayImage, tpl: GrayImage, ox: number, oy: number, tplMean: number, tplStd: number): number {
  const n = tpl.w * tpl.h;
  let sum = 0;
  for (let y = 0; y < tpl.h; y++) {
    const row = (oy + y) * img.w + ox;
    for (let x = 0; x < tpl.w; x++) sum += img.data[row + x];
  }
  const mean = sum / n;
  let num = 0,
    den = 0;
  for (let y = 0; y < tpl.h; y++) {
    const iRow = (oy + y) * img.w + ox;
    const tRow = y * tpl.w;
    for (let x = 0; x < tpl.w; x++) {
      const di = img.data[iRow + x] - mean;
      const dt = tpl.data[tRow + x] - tplMean;
      num += di * dt;
      den += di * di;
    }
  }
  const denom = Math.sqrt(den) * tplStd;
  if (denom < 1e-6) return 0;
  return num / denom;
}

function templateStats(tpl: GrayImage): { mean: number; std: number; inkEnergy: number } {
  const n = tpl.w * tpl.h;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += tpl.data[i];
  const mean = sum / n;
  let v = 0;
  for (let i = 0; i < n; i++) {
    const d = tpl.data[i] - mean;
    v += d * d;
  }
  return { mean, std: Math.sqrt(v), inkEnergy: sum };
}

/**
 * Search `haystack` (a rendered page ink buffer) for occurrences of `template`.
 * Uses 2x coarse screening + full-res refinement + IoU non-maximum suppression.
 */
export function matchTemplateInImage(
  haystack: GrayImage,
  template: GrayImage,
  opts: {
    page: number;
    pxPerPt: number;
    /** Optional Y pixel density (`canvas.height / vp.height`); defaults to `pxPerPt`. */
    scaleY?: number;
    sensitivity?: number; // 0.5..0.98 (default 0.78)
    searchRotations?: boolean;
    maxMatches?: number;
  },
): VisualMatch[] {
  const threshold = Math.max(0.45, Math.min(0.99, opts.sensitivity ?? 0.78));
  const maxMatches = opts.maxMatches ?? 250;
  if (template.w < 4 || template.h < 4 || haystack.w < template.w || haystack.h < template.h) return [];

  const rots: (0 | 90 | 180 | 270)[] = opts.searchRotations ? [0, 90, 180, 270] : [0];
  const factor = template.w >= 24 && template.h >= 24 ? 2 : 1;
  const coarseHay = downsampleInk(haystack, factor);
  const coarseThresh = Math.max(0.35, threshold - 0.14);

  const rawHits: { x: number; y: number; w: number; h: number; score: number; rot: number }[] = [];

  for (const rot of rots) {
    const tplFull = rotateInk90(template, rot);
    const fullStats = templateStats(tplFull);
    if (fullStats.std < 1e-4) continue;

    const tplCoarse = downsampleInk(tplFull, factor);
    const coarseStats = templateStats(tplCoarse);
    if (coarseStats.std < 1e-4) continue;

    const maxX = coarseHay.w - tplCoarse.w;
    const maxY = coarseHay.h - tplCoarse.h;
    const step = Math.max(1, Math.floor(Math.min(tplCoarse.w, tplCoarse.h) / 10));

    for (let cy = 0; cy <= maxY; cy += step) {
      for (let cx = 0; cx <= maxX; cx += step) {
        const cs = nccAt(coarseHay, tplCoarse, cx, cy, coarseStats.mean, coarseStats.std);
        if (cs < coarseThresh) continue;

        // Refine at full resolution around (cx*factor, cy*factor)
        const baseX = cx * factor;
        const baseY = cy * factor;
        let bestS = -1,
          bestX = baseX,
          bestY = baseY;
        const rRad = factor * step;
        const x0 = Math.max(0, baseX - rRad);
        const y0 = Math.max(0, baseY - rRad);
        const x1 = Math.min(haystack.w - tplFull.w, baseX + rRad);
        const y1 = Math.min(haystack.h - tplFull.h, baseY + rRad);
        for (let ry = y0; ry <= y1; ry += Math.max(1, Math.floor(factor))) {
          for (let rx = x0; rx <= x1; rx += Math.max(1, Math.floor(factor))) {
            const s = nccAt(haystack, tplFull, rx, ry, fullStats.mean, fullStats.std);
            if (s > bestS) {
              bestS = s;
              bestX = rx;
              bestY = ry;
            }
          }
        }
        if (bestS >= threshold) {
          rawHits.push({ x: bestX, y: bestY, w: tplFull.w, h: tplFull.h, score: bestS, rot });
        }
      }
    }
  }

  // Non-maximum suppression (keep strongest hit within overlapping boxes)
  rawHits.sort((a, b) => b.score - a.score);
  const kept: typeof rawHits = [];
  for (const h of rawHits) {
    const overlaps = kept.some((k) => {
      const ix = Math.max(0, Math.min(h.x + h.w, k.x + k.w) - Math.max(h.x, k.x));
      const iy = Math.max(0, Math.min(h.y + h.h, k.y + k.h) - Math.max(h.y, k.y));
      const inter = ix * iy;
      const minArea = Math.min(h.w * h.h, k.w * k.h);
      return inter > minArea * 0.3;
    });
    if (!overlaps) {
      kept.push(h);
      if (kept.length >= maxMatches) break;
    }
  }

  const sx = opts.pxPerPt;
  const sy = opts.scaleY ?? opts.pxPerPt;
  return kept.map((h, i) => {
    const rx = h.x / sx;
    const ry = h.y / sy;
    const rw = h.w / sx;
    const rh = h.h / sy;
    return {
      id: `vm-${opts.page}-${i}`,
      page: opts.page,
      rect: { x: rx, y: ry, w: rw, h: rh },
      center: { x: rx + rw / 2, y: ry + rh / 2 },
      score: h.score,
      rotation: h.rot,
      checked: true,
    };
  });
}

/** Multi-threaded native Rust + PDFium VisualSearch across pages. */
export async function visualSearchNative(
  srcDocId: string,
  srcPage: number,
  srcRect: { x: number; y: number; w: number; h: number },
  dstDocId: string,
  pages: number[],
  opts: { sensitivity: number; searchRotations: boolean; maxMatches?: number },
): Promise<VisualMatch[] | null> {
  if (!isTauri || pages.length === 0) return null;
  let s1 = nativeFor(srcDocId);
  let s2 = nativeFor(dstDocId);
  if (s1 instanceof Promise) s1 = await s1;
  if (s2 instanceof Promise) s2 = await s2;
  if (s1 !== true || s2 !== true) return null;
  try {
    return await invoke<VisualMatch[]>("visual_search_native", {
      srcKey: srcDocId,
      srcPage,
      srcRect,
      dstKey: dstDocId,
      pages,
      sensitivity: opts.sensitivity,
      searchRotations: opts.searchRotations,
      maxMatches: opts.maxMatches ?? 250,
    });
  } catch {
    return null;
  }
}
