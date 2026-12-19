import type { Point } from "../types";

/**
 * Last position the pointer was seen over a page, in PDF points. Paste uses this
 * to drop the clipboard under the cursor. Kept as a plain module value rather
 * than store state because it changes on every pointermove and nothing should
 * re-render because of it.
 */
let last: { page: number; point: Point } | null = null;

export function setCursorPos(page: number, point: Point): void {
  last = { page, point };
}

export function getCursorPos(): { page: number; point: Point } | null {
  return last;
}
