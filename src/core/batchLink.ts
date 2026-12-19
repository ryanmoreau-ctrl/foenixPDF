/**
 * Batch Link: automatically scans every page's text for references matching
 * other sheets' Page Labels, Sheet Numbers, or Bookmarks (e.g., "A1.01", "S2.03",
 * "Detail 4/A5.01") and creates clickable ISO 32000 Hyperlink markups jumping
 * straight to the target page!
 */
import type { PDFDocumentProxy } from "./pdfjs";
import { getTextBoxes } from "./pdfjs";
import { nativeBatchLinkScan, nativePageTextBoxes } from "./nativeRender";
import type { BookmarkNode, Markup } from "../types";
import { uid } from "./id";

export interface BatchLinkTarget {
  term: string;
  page: number; // 0-based target page
  label: string;
}

export interface BatchLinkMatch {
  sourcePage: number;
  targetPage: number;
  term: string;
  rect: { x: number; y: number; w: number; h: number };
}

/** Collect candidate sheet numbers / labels to hyperlink from page labels and bookmarks. */
export function buildBatchLinkTargets(
  pageLabels: string[],
  bookmarks: BookmarkNode[],
  minLen = 2,
): BatchLinkTarget[] {
  const seen = new Map<string, BatchLinkTarget>();
  const add = (term: string, page: number, label: string) => {
    const clean = term.trim();
    if (clean.length < minLen || /^\d+$/.test(clean)) return; // skip bare single page numbers like "1"
    const key = clean.toUpperCase();
    if (!seen.has(key)) seen.set(key, { term: clean, page, label });
  };

  pageLabels.forEach((lbl, page) => {
    if (!lbl) return;
    add(lbl, page, lbl);
    // Also extract leading sheet number token before space/dash (e.g. "A1.01 - Plan" -> "A1.01")
    const lead = lbl.split(/[\s\-–—]+/)[0];
    if (lead && lead !== lbl) add(lead, page, lbl);
  });

  const walkBm = (nodes: BookmarkNode[]) => {
    for (const b of nodes) {
      if (b.page >= 0 && b.title.trim()) {
        add(b.title, b.page, b.title);
        const lead = b.title.split(/[\s\-–—]+/)[0];
        if (lead && lead !== b.title) add(lead, b.page, b.title);
      }
      walkBm(b.children);
    }
  };
  walkBm(bookmarks);

  // Match longer sheet numbers first so "A1.01" matches before "A1"
  return Array.from(seen.values()).sort((a, b) => b.term.length - a.term.length);
}

/** Scan all pages of `pdf` (or native PDFium via `opts.docId`) and return discovered cross-sheet hyperlink locations. */
export async function findBatchLinks(
  pdf: PDFDocumentProxy | null,
  targets: BatchLinkTarget[],
  opts?: {
    skipSelfPage?: boolean;
    maxLinks?: number;
    docId?: string;
    numPages?: number;
    getPdf?: () => Promise<PDFDocumentProxy>;
  },
): Promise<BatchLinkMatch[]> {
  if (targets.length === 0) return [];
  const skipSelf = opts?.skipSelfPage ?? true;
  const maxLinks = opts?.maxLinks ?? 1000;
  let lazyPdf = pdf;
  const pageCount = opts?.numPages ?? pdf?.numPages ?? 0;
  // Fast path: scan all pages in ONE native PDFium call (100 pages in tens of ms).
  if (opts?.docId) {
    const nativeMatches = await nativeBatchLinkScan(
      opts.docId,
      targets.map((t) => ({ term: t.term, page: t.page })),
      skipSelf,
      maxLinks,
    );
    if (nativeMatches) return nativeMatches;
  }

  const upperTargets = targets.map((t) => ({ ...t, upper: t.term.toUpperCase() }));
  const matches: BatchLinkMatch[] = [];

  for (let p = 0; p < pageCount; p++) {
    if (matches.length >= maxLinks) break;
    let boxes: { str: string; x: number; y: number; w: number; h: number }[] | null = opts?.docId
      ? await nativePageTextBoxes(opts.docId, p)
      : null;
    if (!boxes) {
      if (!lazyPdf && opts?.getPdf) lazyPdf = await opts.getPdf();
      if (!lazyPdf) break;
      const page = await lazyPdf.getPage(p + 1);
      boxes = await getTextBoxes(page, 1);
    }
    for (const b of boxes) {
      const upper = b.str.toUpperCase();
      for (const t of upperTargets) {
        if (skipSelf && t.page === p) continue;
        const idx = upper.indexOf(t.upper);
        if (idx < 0) continue;
        // Require word boundary so "A1" doesn't fire inside "A10"
        const before = idx > 0 ? upper[idx - 1] : " ";
        const after = idx + t.upper.length < upper.length ? upper[idx + t.upper.length] : " ";
        if (/[A-Z0-9]/.test(before) || /[A-Z0-9]/.test(after)) continue;
        matches.push({
          sourcePage: p,
          targetPage: t.page,
          term: t.term,
          rect: { x: b.x - 1, y: b.y - 1, w: Math.max(8, b.w + 2), h: Math.max(8, b.h + 2) },
        });
        break;
      }
      if (matches.length >= maxLinks) break;
    }
  }
  return matches;
}

/** Convert discovered Batch Link matches into clickable `hyperlink` markups. */
export function batchLinksToMarkups(matches: BatchLinkMatch[], author: string, color = "#2563eb"): Markup[] {
  const now = Date.now();
  return matches.map((m, i) => ({
    id: uid(),
    type: "hyperlink",
    page: m.sourcePage,
    points: [
      { x: m.rect.x, y: m.rect.y },
      { x: m.rect.x + m.rect.w, y: m.rect.y + m.rect.h },
    ],
    subject: `Link → ${m.term}`,
    text: m.term,
    author,
    createdAt: now,
    modifiedAt: now,
    color,
    fillColor: color,
    opacity: 0.75,
    fillOpacity: 0.1,
    lineWidth: 1,
    lineStyle: "dashed",
    fontSize: 10,
    fontFamily: "Helvetica",
    bold: false,
    italic: false,
    align: "left",
    rotation: 0,
    layer: "Hyperlinks",
    status: "",
    locked: false,
    label: `LNK-${i + 1}`,
    custom: {},
    arrowStart: false,
    arrowEnd: false,
    hyperlink: {
      kind: "page",
      page: m.targetPage,
      label: m.term,
    },
  }));
}
