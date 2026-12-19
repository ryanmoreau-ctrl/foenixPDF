/**
 * Turning a search query into the rectangles to paint on a page.
 *
 * A PDF's text arrives as *runs* — pdf.js hands back one item per string the
 * page draws in one go, which on a drawing is typically a whole field: a title
 * block cell, a note, a label. Highlighting the run that contains the query is
 * why a search for one word used to light up the entire field around it. What
 * a reader wants is the word, so the match is resolved down to the characters
 * that actually matched and only those are painted.
 *
 * Runs are also joined before matching, so a phrase split across two of them
 * ("123 Main" + " Road") is still found — it then paints one rectangle per run
 * it crosses, because the two halves need not be adjacent on the page.
 *
 * Deliberately free of pdf.js imports so it can be unit-tested in node, the
 * same rule `snap.ts` follows.
 */

/** The part of a text run this module needs — `core/pdfjs.ts`'s `TextItemBox`. */
export interface SearchTextBox {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Character start offsets in css px from the run's left edge, `str.length + 1` of them. */
  charX?: number[];
}

export interface SearchRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Lower-case without changing length. `String.toLowerCase` is not
 * length-preserving for every character ("İ" becomes two), and a single
 * character of drift would slide every rectangle after it along the line, so
 * anything that does not fold to exactly one character is left alone.
 */
function foldCase(s: string): string {
  let out = "";
  for (const ch of s) {
    const lower = ch.toLowerCase();
    out += lower.length === ch.length ? lower : ch;
  }
  return out;
}

/**
 * Whether two runs read as separated on the page. Runs are not words: a CAD
 * export routinely emits one per *glyph* ("P" "I" "O" "N" "EE" "R"), so a
 * separator between every pair would make "PIONEER" unfindable, while no
 * separator at all would fuse a title block's neighbouring cells into words
 * that are not there. The page's own geometry settles it — glyphs that carry
 * straight on are one word, a line break or a space-sized gap is not.
 */
function separates(prev: SearchTextBox, next: SearchTextBox): boolean {
  const lineH = Math.max(prev.h, next.h, 1);
  // Different line.
  if (Math.abs(next.y - prev.y) > lineH * 0.5) return true;
  const gap = next.x - (prev.x + prev.w);
  // A space is around a quarter of the line height in most faces. A large
  // negative gap means the runs are not laid out left to right at all, and
  // joining those would invent words.
  return gap > lineH * 0.25 || gap < -lineH;
}

/** Where a character of the joined text came from. */
interface Origin {
  /** Index into `boxes`, or -1 for a separator this module inserted. */
  box: number;
  /** Index into that run's `str`. */
  ch: number;
}

function offsetAt(box: SearchTextBox, i: number): number {
  const cx = box.charX;
  const n = box.str.length;
  const clamped = Math.min(Math.max(i, 0), n);
  // Proportional fallback for a box measured before `charX` existed, or one
  // whose measurement did not survive a round-trip.
  if (!cx || cx.length !== n + 1) return n === 0 ? 0 : (box.w * clamped) / n;
  return cx[clamped];
}

/**
 * Every rectangle to paint for `query` across `boxes`. Case-insensitive, and
 * empty for an empty query. Overlapping occurrences are not reported twice:
 * the scan resumes past each match.
 */
export function searchHitRects(boxes: SearchTextBox[], query: string): SearchRect[] {
  const q = foldCase(query.trim());
  if (!q) return [];

  // The page's text as one string, with an index back to the run each
  // character came from.
  let text = "";
  const origin: Origin[] = [];
  let prev: SearchTextBox | null = null;
  for (let b = 0; b < boxes.length; b++) {
    const box = boxes[b];
    const str = box.str;
    if (!str) continue;
    // A separator only where the page itself breaks — see `separates`. Skipped
    // where the text already has whitespace, so a phrase typed with single
    // spaces still matches text that was split mid-space.
    if (prev && !/\s$/.test(text) && !/^\s/.test(str) && separates(prev, box)) {
      text += " ";
      origin.push({ box: -1, ch: -1 });
    }
    for (let i = 0; i < str.length; i++) origin.push({ box: b, ch: i });
    text += str;
    prev = box;
  }

  const hay = foldCase(text);
  const out: SearchRect[] = [];
  for (let at = hay.indexOf(q); at >= 0; at = hay.indexOf(q, at + q.length)) {
    pushRects(boxes, origin, at, at + q.length, out);
  }
  return out;
}

/**
 * One rectangle per run the match `[start, end)` covers. A match that spans
 * runs cannot be a single rectangle — the runs may sit on different lines, or
 * at opposite ends of a title block.
 */
function pushRects(boxes: SearchTextBox[], origin: Origin[], start: number, end: number, out: SearchRect[]): void {
  let i = start;
  while (i < end) {
    const b = origin[i]?.box ?? -1;
    if (b < 0) {
      i++; // an inserted separator matched the query's own whitespace
      continue;
    }
    let j = i;
    while (j < end && origin[j].box === b) j++;
    const box = boxes[b];
    const x0 = offsetAt(box, origin[i].ch);
    const x1 = offsetAt(box, origin[j - 1].ch + 1);
    out.push({ x: box.x + x0, y: box.y, w: Math.max(1, x1 - x0), h: box.h });
    i = j;
  }
}
