/**
 * Page-range parsing, shared by every dialog that takes one.
 *
 * In `core/` rather than beside the first dialog that needed it: Paste to Pages,
 * Color Processing and anything else with an "apply to pages" box must agree on
 * what "1-5, 8, 11-13" means, and a second implementation is a second answer.
 */

/**
 * Parse a page-range string like "1-5, 8, 11-13" into 0-based page indices,
 * de-duplicated and in order. Out-of-range numbers are dropped by the caller.
 */
export function parsePageRange(text: string, numPages: number): number[] {
  const out = new Set<number>();
  for (const part of text.split(/[,;]/)) {
    const s = part.trim();
    if (!s) continue;
    if (/^all$/i.test(s)) {
      for (let i = 0; i < numPages; i++) out.add(i);
      continue;
    }
    const m = s.match(/^(\d+)\s*(?:-|–|\.\.)\s*(\d+)$/);
    if (m) {
      let a = parseInt(m[1], 10);
      let b = parseInt(m[2], 10);
      if (a > b) [a, b] = [b, a];
      for (let i = a; i <= b; i++) if (i >= 1 && i <= numPages) out.add(i - 1);
      continue;
    }
    const n = parseInt(s, 10);
    if (!isNaN(n) && n >= 1 && n <= numPages) out.add(n - 1);
  }
  return [...out].sort((a, b) => a - b);
}
