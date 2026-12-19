/**
 * AutoMark: extract Page Labels & Auto-Bookmarks from one or more rectangular
 * title-block regions across every page of an open PDF (e.g., Sheet Number +
 * Sheet Title -> "A1.01 - First Floor Plan").
 */
import type { PDFDocumentProxy } from "./pdfjs";
import { getTextBoxes } from "./pdfjs";
import { nativeAutomarkRegions, nativePageTextBoxes } from "./nativeRender";
import type { BookmarkNode } from "../types";
import { uid } from "./id";

export interface AutoMarkRegion {
  id: string;
  name: string;
  /** View-space PDF point rectangle (top-left origin). */
  rect: { x: number; y: number; w: number; h: number };
}

type TextBoxLike = { str: string; x: number; y: number; w: number; h: number };

function textInRegion(boxes: TextBoxLike[], rect: { x: number; y: number; w: number; h: number }): string {
  const hits = boxes
    .filter((b) => {
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      return cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h;
    })
    .sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));
  return hits
    .map((b) => b.str.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extract concatenated text lying inside `region.rect` on 0-based `pageIndex`. */
export async function extractRegionText(
  pdf: PDFDocumentProxy | null,
  pageIndex: number,
  rect: { x: number; y: number; w: number; h: number },
  docId?: string,
): Promise<string> {
  const native = docId ? await nativePageTextBoxes(docId, pageIndex) : null;
  if (native) return textInRegion(native, rect);
  if (!pdf) return "";
  const page = await pdf.getPage(pageIndex + 1);
  const boxes = await getTextBoxes(page, 1);
  return textInRegion(boxes, rect);
}

/** Run AutoMark across all pages (or a subset) using one or more regions joined by `separator`. */
export async function runAutoMark(
  pdf: PDFDocumentProxy | null,
  regions: AutoMarkRegion[],
  opts?: {
    separator?: string;
    prefix?: string;
    pages?: number[];
    docId?: string;
    numPages?: number;
    getPdf?: () => Promise<PDFDocumentProxy>;
  },
): Promise<string[]> {
  const sep = opts?.separator ?? " - ";
  const prefix = opts?.prefix ?? "";
  let lazyPdf = pdf;
  const pageCount = opts?.numPages ?? pdf?.numPages ?? 0;
  const targets = opts?.pages ?? Array.from({ length: pageCount }, (_, i) => i);
  const labels = Array.from({ length: pageCount }, (_, i) => String(i + 1));

  // Fast path: extract all regions across all pages in ONE native PDFium call.
  if (opts?.docId && regions.length > 0 && targets.length > 0) {
    const validTargets = targets.filter((p) => p >= 0 && p < pageCount);
    const batch = await nativeAutomarkRegions(
      opts.docId,
      validTargets,
      regions.map((r) => r.rect),
    );
    if (batch) {
      for (const [p, parts] of batch) {
        const nonEmpty = parts.filter(Boolean);
        if (nonEmpty.length > 0 && p >= 0 && p < pageCount) {
          labels[p] = `${prefix}${nonEmpty.join(sep)}`;
        }
      }
      return labels;
    }
  }

  for (const p of targets) {
    if (p < 0 || p >= pageCount) continue;
    let boxes: TextBoxLike[] | null = opts?.docId ? await nativePageTextBoxes(opts.docId, p) : null;
    if (!boxes) {
      if (!lazyPdf && opts?.getPdf) lazyPdf = await opts.getPdf();
      if (!lazyPdf) continue;
      const page = await lazyPdf.getPage(p + 1);
      boxes = await getTextBoxes(page, 1);
    }
    const parts: string[] = [];
    for (const r of regions) {
      const txt = textInRegion(boxes, r.rect);
      if (txt) parts.push(txt);
    }
    if (parts.length > 0) {
      labels[p] = `${prefix}${parts.join(sep)}`;
    }
  }
  return labels;
}

/** Build a flat BookmarkNode list from extracted page labels. */
export function bookmarksFromLabels(labels: string[]): BookmarkNode[] {
  return labels.map((title, page) => ({
    id: uid(),
    title: title || `Page ${page + 1}`,
    page,
    children: [],
  }));
}
