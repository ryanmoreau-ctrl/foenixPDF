/**
 * pdf.js operator-list extraction of embedded raster photograph quads for
 * Workspace Dark Mode's "preserve photographs" overlay (default behavior,
 * matching AEC PDF).
 */

import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./commands";
import { nativeFor } from "./nativeRender";
import { getPdfjs, type PDFDocumentProxy, type PDFPageProxy } from "./pdfjs";
import type { Point } from "../types";
import type { PhotoQuad } from "./workspaceDark";

const photoCache = new WeakMap<PDFDocumentProxy, Map<number, PhotoQuad[]>>();
const photoInflight = new WeakMap<PDFDocumentProxy, Map<number, Promise<PhotoQuad[]>>>();
const nativePhotoCache = new Map<string, Map<number, PhotoQuad[]>>();
const nativePhotoInflight = new Map<string, Map<number, Promise<PhotoQuad[]>>>();

export function clearPhotoQuadsCache(docId: string): void {
  nativePhotoCache.delete(docId);
  nativePhotoInflight.delete(docId);
}

/**
 * Walk a PDF page's operator list and collect the view-space quads of embedded
 * raster images (`paintImageXObject` / `paintInlineImageXObject`). 1-bit stencil
 * masks (`paintImageMaskXObject`) are intentionally excluded because scanned B&W
 * text/line masks should invert to white-on-black in Workspace Dark Mode.
 */
export async function extractPagePhotoQuads(page: PDFPageProxy): Promise<PhotoQuad[]> {
  const pdfjs = await getPdfjs();
  const OPS = pdfjs.OPS;
  const viewport = page.getViewport({ scale: 1 });
  const opList = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode.DISABLE });

  let ctm = viewport.transform.slice() as number[];
  const stack: number[][] = [];
  const quads: PhotoQuad[] = [];

  const pt = (x: number, y: number): Point => ({
    x: ctm[0] * x + ctm[2] * y + ctm[4],
    y: ctm[1] * x + ctm[3] * y + ctm[5],
  });

  const pushUnitQuad = () => {
    const p0 = pt(0, 0);
    const p1 = pt(1, 0);
    const p2 = pt(1, 1);
    const p3 = pt(0, 1);
    if (![p0, p1, p2, p3].every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) return;
    // Skip tiny 1px gradient slices / hairline spacer images
    const w = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const h = Math.hypot(p3.x - p0.x, p3.y - p0.y);
    if (w < 6 || h < 6) return;
    quads.push([p0, p1, p2, p3]);
  };

  const fns = opList.fnArray;
  const args = opList.argsArray;
  for (let i = 0; i < fns.length; i++) {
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
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageXObjectRepeat:
        pushUnitQuad();
        break;
      default:
        break;
    }
  }
  return quads;
}

/** Cached lookup of embedded raster photo quads for a page. */
export function getCachedPagePhotoQuads(pdf: PDFDocumentProxy | null, pageIndex: number, docId?: string): PhotoQuad[] | undefined {
  if (docId) {
    const nh = nativePhotoCache.get(docId)?.get(pageIndex);
    if (nh) return nh;
  }
  return pdf ? photoCache.get(pdf)?.get(pageIndex) : undefined;
}

async function extractPagePhotoQuadsNative(docId: string, pageIndex: number): Promise<PhotoQuad[] | null> {
  if (!isTauri) return null;
  let state = nativeFor(docId);
  if (state instanceof Promise) state = await state;
  if (state !== true) return null;
  try {
    return await invoke<PhotoQuad[]>("extract_photo_quads", { key: docId, page: pageIndex });
  } catch {
    return null;
  }
}

/** Lazily compute and cache embedded raster photo quads for `(docId, pageIndex)` without eagerly booting `pdf.js`. */
export function loadPagePhotoQuads(
  getPdf: (() => Promise<PDFDocumentProxy>) | PDFDocumentProxy,
  pageIndex: number,
  docId?: string,
): Promise<PhotoQuad[]> {
  if (docId) {
    const hit = nativePhotoCache.get(docId)?.get(pageIndex);
    if (hit) return Promise.resolve(hit);
    let inflight = nativePhotoInflight.get(docId);
    if (!inflight) {
      inflight = new Map();
      nativePhotoInflight.set(docId, inflight);
    }
    const existing = inflight.get(pageIndex);
    if (existing) return existing;

    const p = extractPagePhotoQuadsNative(docId, pageIndex)
      .then(async (native) => {
        if (native !== null) return native;
        const pdf = typeof getPdf === "function" ? await getPdf() : getPdf;
        const page = await pdf.getPage(pageIndex + 1);
        return extractPagePhotoQuads(page);
      })
      .catch(() => [] as PhotoQuad[])
      .then((quads) => {
        let map = nativePhotoCache.get(docId);
        if (!map) {
          map = new Map();
          nativePhotoCache.set(docId, map);
        }
        map.set(pageIndex, quads);
        inflight?.delete(pageIndex);
        return quads;
      });
    inflight.set(pageIndex, p);
    return p;
  }

  const pdf = typeof getPdf === "function" ? null : getPdf;
  if (!pdf) {
    return (typeof getPdf === "function" ? getPdf() : Promise.reject(new Error("no pdf")))
      .then((d) => loadPagePhotoQuads(d, pageIndex))
      .catch(() => [] as PhotoQuad[]);
  }
  const hit = photoCache.get(pdf)?.get(pageIndex);
  if (hit) return Promise.resolve(hit);
  let inflight = photoInflight.get(pdf);
  if (!inflight) {
    inflight = new Map();
    photoInflight.set(pdf, inflight);
  }
  const existing = inflight.get(pageIndex);
  if (existing) return existing;

  const p = pdf
    .getPage(pageIndex + 1)
    .then((page) => extractPagePhotoQuads(page))
    .catch(() => [] as PhotoQuad[])
    .then((quads) => {
      let map = photoCache.get(pdf);
      if (!map) {
        map = new Map();
        photoCache.set(pdf, map);
      }
      map.set(pageIndex, quads);
      inflight?.delete(pageIndex);
      return quads;
    });
  inflight.set(pageIndex, p);
  return p;
}
