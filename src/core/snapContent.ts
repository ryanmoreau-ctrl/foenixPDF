// Content snapping: indexes the vector geometry already painted into a PDF page
// (i.e. flattened content, including previously flattened markups) so its corners
// and endpoints become snap targets.
//
// Points are produced in view space — `page.getViewport({ scale: 1 })` coordinates,
// top-left origin, y-down — matching how markups are stored.

import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./commands";
import { nativeFor } from "./nativeRender";
import { getPdfjs, type PDFPageProxy } from "./pdfjs";
import { PointIndex, SegmentIndex, type Seg } from "./snap";

/** Hard cap on indexed content points (very dense drawings). */
const MAX_CONTENT_POINTS = 250_000;
/** Segments cost more to index than points, so they get a tighter cap. */
const MAX_CONTENT_SEGMENTS = 120_000;

/** Anchor points and edges of a page's vector content. */
export interface ContentSnap {
  points: PointIndex;
  segments: SegmentIndex;
}
/** Quantization used to drop duplicate anchor points (in points). */
const QUANT = 10; // 0.1 pt

/**
 * Walk a page's operator list and collect the anchor points (corners/endpoints)
 * of every vector path, transformed into view space. Curve control points are
 * ignored — only the on-path anchors are snappable.
 */
export async function extractContentPoints(page: PDFPageProxy): Promise<ContentSnap> {
  const pdfjs = await getPdfjs();
  const OPS = pdfjs.OPS;
  const viewport = page.getViewport({ scale: 1 });
  const opList = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode.DISABLE });

  const coords: number[] = [];
  const seen = new Set<number>();
  let truncated = false;

  // Edges, so a line being drawn can snap to where it crosses page geometry.
  const segs: Seg[] = [];
  let segTruncated = false;
  let cur: { x: number; y: number } | null = null;
  let sub: { x: number; y: number } | null = null;
  const view = (x: number, y: number, ctm: number[]) => ({
    x: ctm[0] * x + ctm[2] * y + ctm[4],
    y: ctm[1] * x + ctm[3] * y + ctm[5],
  });
  const edge = (a: { x: number; y: number } | null, b: { x: number; y: number }) => {
    if (!a || segTruncated) return;
    if (!isFinite(a.x) || !isFinite(b.x) || (Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6)) return;
    segs.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y, id: "" });
    if (segs.length >= MAX_CONTENT_SEGMENTS) segTruncated = true;
  };

  const add = (x: number, y: number, ctm: number[]) => {
    if (truncated) return;
    const px = ctm[0] * x + ctm[2] * y + ctm[4];
    const py = ctm[1] * x + ctm[3] * y + ctm[5];
    if (!isFinite(px) || !isFinite(py)) return;
    const key = Math.round(px * QUANT) * 4_000_000 + Math.round(py * QUANT);
    if (seen.has(key)) return;
    seen.add(key);
    coords.push(px, py);
    if (coords.length >= MAX_CONTENT_POINTS * 2) truncated = true;
  };

  let ctm = viewport.transform.slice() as number[];
  const stack: number[][] = [];

  const fns = opList.fnArray;
  const args = opList.argsArray;
  for (let i = 0; i < fns.length && !truncated; i++) {
    switch (fns[i]) {
      case OPS.save:
      case OPS.beginGroup:
        stack.push(ctm.slice());
        break;
      case OPS.restore:
      case OPS.endGroup:
      case OPS.paintFormXObjectEnd:
        ctm = stack.pop() ?? ctm;
        break;
      case OPS.transform:
        ctm = pdfjs.Util.transform(ctm, args[i] as number[]) as number[];
        break;
      case OPS.paintFormXObjectBegin: {
        stack.push(ctm.slice());
        const matrix = (args[i] as unknown[])[0] as number[] | null;
        if (matrix) ctm = pdfjs.Util.transform(ctm, matrix) as number[];
        break;
      }
      case OPS.constructPath: {
        const a = args[i] as unknown[];
        const pathOps = a[0] as number[];
        const pathArgs = a[1] as number[];
        let j = 0;
        for (let k = 0; k < pathOps.length; k++) {
          switch (pathOps[k] | 0) {
            case OPS.rectangle: {
              const x = pathArgs[j++];
              const y = pathArgs[j++];
              const w = pathArgs[j++];
              const h = pathArgs[j++];
              add(x, y, ctm);
              add(x + w, y, ctm);
              add(x + w, y + h, ctm);
              add(x, y + h, ctm);
              const c = [view(x, y, ctm), view(x + w, y, ctm), view(x + w, y + h, ctm), view(x, y + h, ctm)];
              for (let q = 0; q < 4; q++) edge(c[q], c[(q + 1) % 4]);
              cur = null;
              sub = null;
              break;
            }
            case OPS.moveTo: {
              add(pathArgs[j], pathArgs[j + 1], ctm);
              cur = view(pathArgs[j], pathArgs[j + 1], ctm);
              sub = cur;
              j += 2;
              break;
            }
            case OPS.lineTo: {
              add(pathArgs[j], pathArgs[j + 1], ctm);
              const to = view(pathArgs[j], pathArgs[j + 1], ctm);
              edge(cur, to);
              cur = to;
              j += 2;
              break;
            }
            case OPS.curveTo: {
              add(pathArgs[j + 4], pathArgs[j + 5], ctm);
              const to = view(pathArgs[j + 4], pathArgs[j + 5], ctm);
              edge(cur, to); // chord approximation — good enough to snap against
              cur = to;
              j += 6;
              break;
            }
            case OPS.curveTo2:
            case OPS.curveTo3: {
              add(pathArgs[j + 2], pathArgs[j + 3], ctm);
              const to = view(pathArgs[j + 2], pathArgs[j + 3], ctm);
              edge(cur, to);
              cur = to;
              j += 4;
              break;
            }
            case OPS.closePath:
              edge(cur, sub ?? cur!);
              cur = sub;
              break;
            default:
              break;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  return { points: new PointIndex(coords, 16, truncated), segments: new SegmentIndex(segs, 24, segTruncated) };
}

// ---------------------------------------------------------------- cache

interface CacheEntry {
  key: string;
  promise: Promise<ContentSnap>;
}

const CACHE_LIMIT = 16;
const cache: CacheEntry[] = [];

/**
 * Fast native Rust vector extraction: parses the page content stream + nested
 * Form XObjects off the main thread and returns a compact binary `Float32Array`.
 */
async function extractContentPointsNative(docId: string, pageIndex: number): Promise<ContentSnap | null> {
  if (!isTauri) return null;
  let state = nativeFor(docId);
  if (state instanceof Promise) state = await state;
  if (state !== true) return null;
  try {
    const raw = await invoke<ArrayBuffer>("extract_content_snap", { key: docId, page: pageIndex });
    if (!(raw instanceof ArrayBuffer) || raw.byteLength < 12) return null;
    const view = new DataView(raw);
    const numPts = view.getUint32(0, true);
    const numSegs = view.getUint32(4, true);
    const ptsTrunc = view.getUint8(8) !== 0;
    const segsTrunc = view.getUint8(9) !== 0;
    const expected = 12 + (numPts * 2 + numSegs * 4) * 4;
    if (raw.byteLength < expected) return null;
    const pts = new Float32Array(raw, 12, numPts * 2);
    const segFloats = new Float32Array(raw, 12 + numPts * 8, numSegs * 4);
    const segs: Seg[] = new Array(numSegs);
    for (let i = 0; i < numSegs; i++) {
      const o = i * 4;
      segs[i] = { ax: segFloats[o], ay: segFloats[o + 1], bx: segFloats[o + 2], by: segFloats[o + 3], id: "" };
    }
    return {
      points: new PointIndex(pts, 16, ptsTrunc),
      segments: new SegmentIndex(segs, 24, segsTrunc),
    };
  } catch {
    return null;
  }
}

/**
 * Cached content index for a page. `version` participates in the key so a
 * re-rendered page (layer toggles, page ops) rebuilds its index.
 */
export function contentSnapIndex(docId: string, pageIndex: number, version: number, getPage: () => Promise<PDFPageProxy>): Promise<ContentSnap> {
  const key = `${docId}:${pageIndex}:${version}`;
  const hit = cache.find((c) => c.key === key);
  if (hit) return hit.promise;
  const promise = extractContentPointsNative(docId, pageIndex)
    .then((native) => native ?? getPage().then((page) => extractContentPoints(page)))
    .catch((e) => {
      console.warn("content snap index failed", e);
      dropCacheEntry(key);
      return { points: new PointIndex([]), segments: new SegmentIndex([]) };
    });
  cache.push({ key, promise });
  while (cache.length > CACHE_LIMIT) cache.shift();
  return promise;
}

function dropCacheEntry(key: string) {
  const i = cache.findIndex((c) => c.key === key);
  if (i >= 0) cache.splice(i, 1);
}

/** Drop cached indexes for a document (call when it is closed). */
export function clearContentSnapCache(docId?: string) {
  for (let i = cache.length - 1; i >= 0; i--) {
    if (!docId || cache[i].key.startsWith(`${docId}:`)) cache.splice(i, 1);
  }
}
