/**
 * Pure core logic for the AEC-style Thumbnails panel:
 * - Resizable thumbnail sizing, fit-to-panel, multi-column grid calculation, and crisp canvas resolution
 * - 2D grid drop-target hit-testing (horizontal bar in single-column, vertical bar in multi-column)
 * - Multi-page drag reorder, reverse pages, and replace-pages index mappings
 * - Page Numbering & Labeling (Arabic, Roman, Alpha per ISO 32000 12.4.2), inline rename, and Create from Bookmarks
 * - Sheet dimension formatting and compact page-range string serialization
 */
import type { BookmarkNode } from "../types";
import { makeReplacePageMap } from "./repage";

/** Thumbnail width bounds (CSS px): compact contact-sheet tile up to large readable preview. */
export const THUMB_MIN = 56;
export const THUMB_MAX = 480;
export const THUMB_DEFAULT = 110;
export const THUMB_STEP = 24;

/** Layout constants mirrored in `.thumbnails` / `.thumb` CSS rules. */
export const THUMB_GAP = 10;
export const THUMB_PAD_X = 20; // 10px left + 10px right padding
export const THUMB_CHROME_W = 10; // 2px border + 3px padding on each side

export interface ThumbViewSettings {
  /** Show page label (e.g. "A1.01" or "1") beneath each thumbnail. */
  showLabels: boolean;
  /** Show calibrated page scale beneath each thumbnail. */
  showScale: boolean;
  /** Show physical page dimensions (e.g. 24 × 36") beneath each thumbnail. */
  showSize: boolean;
}

export const DEFAULT_THUMB_VIEW: ThumbViewSettings = {
  showLabels: true,
  showScale: true,
  showSize: false,
};

export function sanitizeThumbView(raw: unknown): ThumbViewSettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    showLabels: typeof o.showLabels === "boolean" ? o.showLabels : DEFAULT_THUMB_VIEW.showLabels,
    showScale: typeof o.showScale === "boolean" ? o.showScale : DEFAULT_THUMB_VIEW.showScale,
    showSize: typeof o.showSize === "boolean" ? o.showSize : DEFAULT_THUMB_VIEW.showSize,
  };
}

export function clampThumbSize(w: number): number {
  if (!Number.isFinite(w)) return THUMB_DEFAULT;
  return Math.max(THUMB_MIN, Math.min(THUMB_MAX, Math.round(w)));
}

/** Total horizontal space occupied by one thumbnail tile including its border/padding. */
export function thumbCardWidth(thumbWidth: number): number {
  return clampThumbSize(thumbWidth) + THUMB_CHROME_W;
}

/** How many thumbnail columns fit side-by-side inside a panel container of `containerWidth` px. */
export function computeThumbColumns(containerWidth: number, thumbWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 1;
  const avail = Math.max(0, containerWidth - THUMB_PAD_X);
  const card = thumbCardWidth(thumbWidth);
  return Math.max(1, Math.floor((avail + THUMB_GAP) / (card + THUMB_GAP)));
}

/** Thumbnail width that cleanly fills one column inside `containerWidth` without horizontal overflow. */
export function fitThumbWidth(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return THUMB_DEFAULT;
  // Reserve 14px for a vertical scrollbar so Fit never causes horizontal scrolling.
  return clampThumbSize(containerWidth - THUMB_PAD_X - THUMB_CHROME_W - 14);
}

/**
 * Backing canvas pixel dimensions for a thumbnail. Uses up to 2x device pixel ratio
 * so enlarged previews stay sharp on HiDPI displays, capped at 720px on the long edge
 * to keep memory and render latency bounded on large drawing sets.
 */
export function resolveThumbCanvasPx(
  cssWidth: number,
  cssHeight: number,
  dpr = 1,
): { w: number; h: number } {
  const safeW = Math.max(1, cssWidth);
  const safeH = Math.max(1, cssHeight);
  const ratio = Math.min(2, Math.max(1, Number.isFinite(dpr) ? dpr : 1));
  let w = safeW * ratio;
  let h = safeH * ratio;
  const maxEdge = Math.max(w, h);
  if (maxEdge > 720) {
    const k = 720 / maxEdge;
    w *= k;
    h *= k;
  }
  return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
}

/** View-oriented sheet dimensions in PDF points (swapping width & height for 90°/270° rotated pages). */
export function viewPageSize(size: { w: number; h: number } | undefined, rotation = 0): { w: number; h: number } {
  const base = size ?? { w: 612, h: 792 };
  const rot = ((rotation % 360) + 360) % 360;
  return rot === 90 || rot === 270 ? { w: base.h, h: base.w } : { w: base.w, h: base.h };
}

/** Human-readable paste position label for Thumbnail menus (avoids "before page N+1" at the end). */
export function formatPasteLocation(pasteAt: number, numPages: number): string {
  const clamped = Math.max(0, Math.min(numPages, Math.round(pasteAt)));
  return clamped >= numPages ? "at end" : `before page ${clamped + 1}`;
}

/** Format a sheet's physical dimensions in view orientation (mm for metric, inches for imperial). */
export function formatSheetSize(wPts: number, hPts: number, rotation: number, metric: boolean): string {
  const { w: vw, h: vh } = viewPageSize({ w: wPts, h: hPts }, rotation);
  if (metric) {
    const mw = Math.round((vw * 25.4) / 72);
    const mh = Math.round((vh * 25.4) / 72);
    return `${mw} × ${mh} mm`;
  }
  const trim = (n: number) => n.toFixed(1).replace(/\.0$/, "");
  return `${trim(vw / 72)} × ${trim(vh / 72)}"`;
}

export interface BoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface GridDropTarget {
  /** Insertion gap index in `0..rects.length`. */
  index: number;
  /** Index of the thumbnail card (`0..rects.length - 1`) to draw the caret against. */
  anchor: number;
  /** Which edge of `anchor` to highlight (`before` = top/left, `after` = bottom/right). */
  side: "before" | "after";
  /** True in multi-column layouts (vertical bar), false in single-column (horizontal bar). */
  verticalBar: boolean;
}

/**
 * Resolve which insertion gap `(x, y)` points at in either a 1-column vertical stack
 * or a multi-column wrapped thumbnail grid.
 */
export function resolveGridDrop(
  rects: BoxRect[],
  x: number,
  y: number,
  multiCol: boolean,
): GridDropTarget | null {
  const n = rects.length;
  if (n === 0) return null;

  if (!multiCol) {
    for (let i = 0; i < n; i++) {
      const r = rects[i];
      if (y < r.top + r.height / 2) {
        return { index: i, anchor: i, side: "before", verticalBar: false };
      }
    }
    return { index: n, anchor: n - 1, side: "after", verticalBar: false };
  }

  // Group tiles into visual rows: within a flex-wrap row `left` strictly increases;
  // wrapping to the next row resets `left` back toward the left edge (or moves below).
  type Row = { start: number; end: number; top: number; bottom: number };
  const rows: Row[] = [];
  for (let i = 0; i < n; i++) {
    const r = rects[i];
    const rBottom = r.top + r.height;
    const prev = i > 0 ? rects[i - 1] : null;
    const cur = rows[rows.length - 1];
    if (!cur || !prev || r.left <= prev.left || r.top >= cur.bottom - 2) {
      rows.push({ start: i, end: i, top: r.top, bottom: rBottom });
    } else {
      cur.end = i;
      cur.top = Math.min(cur.top, r.top);
      cur.bottom = Math.max(cur.bottom, rBottom);
    }
  }

  const lastRow = rows[rows.length - 1];
  if (y > lastRow.bottom + 8) {
    return { index: n, anchor: n - 1, side: "after", verticalBar: true };
  }

  // Pick the row containing `y`, or the row with the nearest vertical edge when `y` is in a gap.
  // Using edge distance (not midpoint) avoids mis-selecting a shorter adjacent row next to a tall portrait row.
  let chosen = rows[0];
  let bestDist = Infinity;
  for (const row of rows) {
    if (y >= row.top && y <= row.bottom) {
      chosen = row;
      break;
    }
    const d = y < row.top ? row.top - y : y - row.bottom;
    if (d < bestDist) {
      bestDist = d;
      chosen = row;
    }
  }

  for (let i = chosen.start; i <= chosen.end; i++) {
    const r = rects[i];
    if (x < r.left + r.width / 2) {
      return { index: i, anchor: i, side: "before", verticalBar: true };
    }
  }
  return {
    index: chosen.end + 1,
    anchor: chosen.end,
    side: "after",
    verticalBar: true,
  };
}

// ---------------- Multi-page reorder, reverse & replace ----------------

/**
 * Compute the new 0-based page permutation after dragging `movingPages` as a block
 * (preserving their relative order) into pre-move gap `dropGap` (`0..numPages`).
 * Returns `null` when the drop leaves the page order unchanged.
 */
export function buildReorderPermutation(
  numPages: number,
  movingPages: number[],
  dropGap: number,
): number[] | null {
  if (numPages < 2) return null;
  const sorted = [...new Set(movingPages)]
    .filter((p) => Number.isInteger(p) && p >= 0 && p < numPages)
    .sort((a, b) => a - b);
  if (sorted.length === 0 || sorted.length >= numPages) return null;

  const movingSet = new Set(sorted);
  const gap = Math.max(0, Math.min(numPages, Math.round(dropGap)));
  let before = 0;
  for (const p of sorted) {
    if (p < gap) before++;
  }
  const rest: number[] = [];
  for (let i = 0; i < numPages; i++) {
    if (!movingSet.has(i)) rest.push(i);
  }
  const insertAt = Math.max(0, Math.min(rest.length, gap - before));
  rest.splice(insertAt, 0, ...sorted);

  if (rest.every((p, i) => p === i)) return null;
  return rest;
}

/**
 * Compute a permutation that reverses `selectedPages` in place when 2+ pages are
 * selected, or reverses the entire document when 0 or 1 page is selected.
 * Returns `null` for single-page documents.
 */
export function buildReversePermutation(numPages: number, selectedPages?: number[]): number[] | null {
  if (numPages < 2) return null;
  const sel = [...new Set(selectedPages ?? [])]
    .filter((p) => Number.isInteger(p) && p >= 0 && p < numPages)
    .sort((a, b) => a - b);

  const order = Array.from({ length: numPages }, (_, i) => i);
  if (sel.length >= 2) {
    for (let i = 0; i < sel.length; i++) {
      order[sel[i]] = sel[sel.length - 1 - i];
    }
  } else {
    order.reverse();
  }
  return order.every((p, i) => p === i) ? null : order;
}

export interface ReplacePagesPlan {
  /** Whether `targets` form a single contiguous block (allows 2-step insert+delete without reorder). */
  contiguous: boolean;
  /**
   * When `contiguous` is false, the 0-based reorder permutation to apply AFTER
   * appending `insertedCount` new pages at the end and deleting `targets`.
   * Untouched pages remain in place; each replacement sheet lands in its target's slot.
   */
  reorderAfterAppendDelete: number[] | null;
  /** Final page count after replacement. */
  newNumPages: number;
  /** Page-index mapper from old 0-based page indices to final 0-based indices (`null` = removed). */
  map: (page: number) => number | null;
}

/**
 * Plan in-place replacement of `targets` (0-based) with `insertedCount` new sheets.
 *
 * - Contiguous targets (e.g. `[1, 2]`): identical to inserting at `targets[0]` and deleting shifted targets.
 * - Non-contiguous targets (e.g. `[1, 3]` with 2 sheets): replaces page 1 with new[0] and page 3 with new[1]
 *   in place, keeping untouched page 2 at index 2 rather than clumping replacements together.
 * - When `preserveMarkups` is true (AEC PDF "Replace Page Content Only"), each replaced target `targets[k]`
 *   for `k < insertedCount` maps onto the slot of `new[k]` so markups, scales, spaces, guides, bookmarks, and
 *   custom labels survive on the revised sheet.
 */
export function buildReplacePlan(
  numPages: number,
  targets: number[],
  insertedCount: number,
  preserveMarkups: boolean,
): ReplacePagesPlan {
  const n = Math.max(0, Math.floor(numPages));
  const sorted = [...new Set(targets)].filter((t) => Number.isInteger(t) && t >= 0 && t < n).sort((a, b) => a - b);
  const shift = Math.max(0, Math.floor(insertedCount));
  if (!sorted.length) {
    return { contiguous: true, reorderAfterAppendDelete: null, newNumPages: n, map: (p) => p };
  }

  const contiguous = sorted[sorted.length - 1] - sorted[0] + 1 === sorted.length;
  const targetSlot = new Map<number, number>();
  sorted.forEach((t, k) => targetSlot.set(t, k));

  // Build desired sequence of items: either surviving old page `{ kind: "old", p }` or inserted `{ kind: "new", k }`.
  type Slot = { kind: "old"; p: number } | { kind: "new"; k: number };
  const seq: Slot[] = [];
  for (let p = 0; p < n; p++) {
    const k = targetSlot.get(p);
    if (k === undefined) {
      seq.push({ kind: "old", p });
    } else {
      if (k < shift) seq.push({ kind: "new", k });
      if (k === sorted.length - 1 && shift > sorted.length) {
        for (let extra = sorted.length; extra < shift; extra++) {
          seq.push({ kind: "new", k: extra });
        }
      }
    }
  }

  // Surviving old pages in order after appending new[0..shift-1] and deleting `sorted`.
  const survivingOldPos = new Map<number, number>();
  let sIdx = 0;
  for (let p = 0; p < n; p++) {
    if (!targetSlot.has(p)) survivingOldPos.set(p, sIdx++);
  }
  const survivingCount = sIdx;

  // Map old page -> final index, and build reorder permutation for append+delete layout.
  const oldToFinal = new Map<number, number>();
  const newToFinal = new Map<number, number>();
  const order: number[] = [];
  seq.forEach((slot, finalIdx) => {
    if (slot.kind === "old") {
      oldToFinal.set(slot.p, finalIdx);
      order.push(survivingOldPos.get(slot.p)!);
    } else {
      newToFinal.set(slot.k, finalIdx);
      order.push(survivingCount + slot.k);
    }
  });

  const isIdentity = order.every((v, i) => v === i);
  const map = (p: number): number | null => {
    const k = targetSlot.get(p);
    if (k !== undefined) {
      if (!preserveMarkups) return null;
      return k < shift ? (newToFinal.get(k) ?? null) : null;
    }
    if (p >= 0 && p < n) return oldToFinal.get(p) ?? null;
    // Fallback for pages beyond `numPages` when called via `buildReplacePageMap` without explicit `numPages`
    if (p < sorted[0]) return p;
    let removedBefore = 0;
    for (const t of sorted) {
      if (t < p) removedBefore++;
      else break;
    }
    return p + shift - removedBefore;
  };

  return {
    contiguous,
    reorderAfterAppendDelete: contiguous || isIdentity ? null : order,
    newNumPages: seq.length,
    map,
  };
}

/**
 * Page index mapper for Replace Pages (`targets` replaced in-place by `insertedCount` new sheets).
 * When `preserveMarkups` is true (AEC PDF "Replace Page Content Only"), the first
 * `min(targets.length, insertedCount)` replaced pages map onto their corresponding replacement slots
 * so their markups, scales, spaces, flags, guides, bookmarks, and labels survive on the new sheet.
 */
export function buildReplacePageMap(
  targets: number[],
  insertedCount: number,
  preserveMarkups: boolean,
): (page: number) => number | null {
  const sorted = [...new Set(targets)].filter((t) => Number.isInteger(t) && t >= 0).sort((a, b) => a - b);
  if (!sorted.length) return (p: number) => p;
  const maxTarget = sorted[sorted.length - 1];
  const contiguous = maxTarget - sorted[0] + 1 === sorted.length;
  if (!preserveMarkups && contiguous) return makeReplacePageMap(sorted, insertedCount);
  const plan = buildReplacePlan(maxTarget + 1, sorted, insertedCount, preserveMarkups);
  return plan.map;
}

// ---------------- Page Numbering & Page Labels ----------------

export type PageNumberStyle = "decimal" | "roman-lower" | "roman-upper" | "alpha-lower" | "alpha-upper" | "none";

export const PAGE_NUMBER_STYLES: { id: PageNumberStyle; label: string }[] = [
  { id: "decimal", label: "1, 2, 3" },
  { id: "roman-lower", label: "i, ii, iii" },
  { id: "roman-upper", label: "I, II, III" },
  { id: "alpha-lower", label: "a, b, c" },
  { id: "alpha-upper", label: "A, B, C" },
  { id: "none", label: "None (Prefix only)" },
];

/** Convert a positive integer (1..3999) to uppercase Roman numerals. */
export function toRoman(n: number): string {
  const num = Math.floor(n);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num > 3999) return String(num);
  const table: [number, string][] = [
    [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"],
    [100, "C"], [90, "XC"], [50, "L"], [40, "XL"],
    [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
  ];
  let rem = num;
  let out = "";
  for (const [val, sym] of table) {
    while (rem >= val) {
      out += sym;
      rem -= val;
    }
  }
  return out;
}

/**
 * Convert a positive integer to PDF ISO 32000 12.4.2 alphabetic page label letters:
 * 1..26 -> A..Z, 27..52 -> AA..ZZ, 53..78 -> AAA..ZZZ, etc.
 */
export function toAlpha(n: number): string {
  const num = Math.floor(n);
  if (!Number.isFinite(num) || num <= 0) return "";
  const letter = String.fromCharCode(65 + ((num - 1) % 26));
  const repeat = Math.floor((num - 1) / 26) + 1;
  return letter.repeat(repeat);
}

/** Format a single page numeral according to `style` (and optional zero-padding for decimal). */
export function formatPageNumeral(n: number, style: PageNumberStyle, padDigits = 1): string {
  if (style === "none") return "";
  const num = Math.max(1, Math.floor(Number.isFinite(n) ? n : 1));
  switch (style) {
    case "decimal": {
      const digits = Math.max(1, Math.min(8, Math.floor(padDigits || 1)));
      return String(num).padStart(digits, "0");
    }
    case "roman-lower":
      return toRoman(num).toLowerCase();
    case "roman-upper":
      return toRoman(num);
    case "alpha-lower":
      return toAlpha(num).toLowerCase();
    case "alpha-upper":
      return toAlpha(num);
  }
}

export interface PageNumberingOptions {
  style: PageNumberStyle;
  prefix: string;
  start: number;
  padDigits?: number;
}

/**
 * True when `labels` contains at least one custom page label differing from
 * default 1-based page numbering (`"1"`, `"2"`, …). Native PDFium populates
 * `pageLabels` with `["1", "2", ...]` even for unlabeled PDFs, so page
 * operations check this before carrying old numeric strings onto shifted pages.
 */
export function hasCustomPageLabels(labels: string[]): boolean {
  return labels.some((l, i) => {
    const t = l.trim();
    return t !== "" && t !== String(i + 1);
  });
}

/** Ensure a dense `numPages`-length page label array (falling back to 1-based page numbers). */
export function normalizePageLabels(currentLabels: string[], numPages: number): string[] {
  return Array.from({ length: Math.max(0, numPages) }, (_, i) => {
    const existing = currentLabels[i];
    return existing && existing.trim() !== "" ? existing : String(i + 1);
  });
}

/** Apply sequential numbering/labeling to `targetPages`, preserving labels on untouched pages. */
export function applyPageNumbering(
  currentLabels: string[],
  numPages: number,
  targetPages: number[],
  opts: PageNumberingOptions,
): string[] {
  const out = normalizePageLabels(currentLabels, numPages);
  const targets = [...new Set(targetPages)]
    .filter((p) => Number.isInteger(p) && p >= 0 && p < numPages)
    .sort((a, b) => a - b);
  const start = Math.max(1, Math.floor(Number.isFinite(opts.start) ? opts.start : 1));
  const prefix = opts.prefix ?? "";

  targets.forEach((page, i) => {
    const numeral = formatPageNumeral(start + i, opts.style, opts.padDigits ?? 1);
    const combined = `${prefix}${numeral}`;
    out[page] = combined.trim() === "" ? String(page + 1) : combined;
  });
  return out;
}

/** Update a single page's label (blank input resets that page back to its 1-based number). */
export function updateSinglePageLabel(
  currentLabels: string[],
  numPages: number,
  page: number,
  rawLabel: string,
): string[] {
  const out = normalizePageLabels(currentLabels, numPages);
  if (page < 0 || page >= numPages) return out;
  const trimmed = rawLabel.trim();
  out[page] = trimmed || String(page + 1);
  return out;
}

/**
 * Derive page labels from the document's bookmarks tree (depth-first, first bookmark per page wins).
 * Unmatched pages retain their existing label (or 1-based page number).
 */
export function pageLabelsFromBookmarks(
  bookmarks: BookmarkNode[],
  numPages: number,
  currentLabels: string[] = [],
): { labels: string[]; matched: number } {
  const out = normalizePageLabels(currentLabels, numPages);
  const seen = new Set<number>();
  const walk = (nodes: BookmarkNode[]) => {
    for (const n of nodes) {
      const title = n.title.trim();
      if (title && n.page >= 0 && n.page < numPages && !seen.has(n.page)) {
        seen.add(n.page);
        out[n.page] = title;
      }
      if (n.children.length) walk(n.children);
    }
  };
  walk(bookmarks);
  return { labels: out, matched: seen.size };
}

/** Format 0-based page indices as a compact 1-based range spec like `"1-3, 5, 8-10"`. */
export function formatPagesSpec(pages: number[]): string {
  const sorted = [...new Set(pages)].filter((p) => Number.isInteger(p) && p >= 0).sort((a, b) => a - b);
  if (!sorted.length) return "";
  const parts: string[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i];
    } else {
      parts.push(start === end ? String(start + 1) : `${start + 1}-${end + 1}`);
      start = end = sorted[i];
    }
  }
  parts.push(start === end ? String(start + 1) : `${start + 1}-${end + 1}`);
  return parts.join(", ");
}
