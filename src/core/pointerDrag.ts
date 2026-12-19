/**
 * Drag-to-arrange, driven by pointer events.
 *
 * WHY THIS EXISTS
 * **HTML5 drag-and-drop does not work in this window**, and every rearrangeable
 * list in the app was written against it. Two independent things break it:
 *
 *   - the window runs with Tauri's `dragDropEnabled`, which is what lets a PDF
 *     be dropped onto it to open (`App.tsx`). That native handler claims the
 *     webview's drag events, so `dragstart` never reaches the page. Turning it
 *     off would fix the lists and lose drop-a-file-to-open — the two cannot both
 *     be had through the native API;
 *   - and where the draggable element is a `<button>` — a file row, a sidebar
 *     tab, a palette entry — WebKit declines to begin a drag inside a form
 *     control from a `draggable` attribute at all. This is the engine Tauri uses
 *     on macOS and Linux, so it is not an edge case here.
 *
 * Pointer events answer to neither. They are ordinary input: no `dataTransfer`,
 * nothing for the native layer to intercept, and no opinion about what kind of
 * element is under the finger.
 *
 * WHAT A CALLER SUPPLIES
 * Two selectors — the containers a drag may land in, and the items inside one —
 * and what to do when it lands. Naming *containers* in the plural is what lets a
 * drag cross from one list to another (a file into a category, a tab onto the
 * other rail); a list that cannot be left just names one.
 */
import type React from "react";

/**
 * How far the pointer must travel before a press counts as a drag.
 *
 * Under this it is a click and the element's own `onClick` runs untouched, which
 * is what keeps a tab that is also a button, or a file row that is also an open
 * command, from becoming undraggable or unclickable.
 */
export const DRAG_THRESHOLD = 4;

export interface DropAt {
  /** The container under the pointer. */
  container: HTMLElement;
  /** The gap in it: 0 = before the first item, `items.length` = after the last. */
  index: number;
}

export interface PointerDragOpts {
  /** Selector for every container this drag may land in. */
  containers: string;
  /** Selector for the arrangeable items within a container. */
  items: string;
  /** Items run left-to-right rather than top-to-bottom. */
  horizontal?: boolean;
  /**
   * How far outside a container still counts as being over it, in px. A sidebar
   * rail is 34px wide, and a pointer a little off it is still plainly aiming at
   * it; a wide list wants less.
   */
  slack?: number;
  /** The threshold was passed — the press has become a drag. */
  onStart?: () => void;
  /** The pointer moved during a live drag. `at` is null when it is over no container. */
  onMove?: (at: DropAt | null, e: PointerEvent) => void;
  /**
   * Released after a real drag. `at` is null when released over no container,
   * which callers should treat as abandoning the drag rather than as a drop
   * somewhere arbitrary — unless the caller gives that a meaning of its own, as
   * the tab bar does for a tab dragged clear of it.
   */
  onDrop: (at: DropAt | null, e: PointerEvent) => void;
  /**
   * The gesture is over, however it ended — dropped, cancelled with Escape, or
   * released without ever crossing the threshold. Always runs, and always before
   * `onDrop`, so it is the place to clear the drag's visual state.
   */
  onEnd?: () => void;
}

/**
 * Track a press and turn it into a drag if the pointer travels far enough.
 *
 * Listeners go on `window`, not the element: a drag that leaves the element —
 * which is every drag that lands anywhere else — must keep being tracked, and
 * the release very often happens over something entirely different.
 */
export function beginPointerDrag(e: React.PointerEvent | PointerEvent, o: PointerDragOpts): void {
  if (e.button !== 0) return;
  const startX = e.clientX;
  const startY = e.clientY;
  const slack = o.slack ?? 12;
  let active = false;

  /** The container under (x, y) and the gap in it, by item midpoints. */
  const hit = (x: number, y: number): DropAt | null => {
    for (const c of document.querySelectorAll<HTMLElement>(o.containers)) {
      const r = c.getBoundingClientRect();
      if (x < r.left - slack || x > r.right + slack || y < r.top - slack || y > r.bottom + slack) continue;
      const items = c.querySelectorAll<HTMLElement>(o.items);
      // Past every midpoint means past the end, which is the gap after the last
      // item — so the count is the right default rather than a miss.
      let index = items.length;
      for (let i = 0; i < items.length; i++) {
        const ir = items[i].getBoundingClientRect();
        const along = o.horizontal ? x : y;
        const mid = o.horizontal ? ir.left + ir.width / 2 : ir.top + ir.height / 2;
        if (along < mid) {
          index = i;
          break;
        }
      }
      return { container: c, index };
    }
    return null;
  };

  const stop = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("keydown", key);
  };
  const move = (ev: PointerEvent) => {
    if (!active) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
      active = true;
      o.onStart?.();
    }
    o.onMove?.(hit(ev.clientX, ev.clientY), ev);
  };
  const up = (ev: PointerEvent) => {
    stop();
    // A press that never became a drag is a click; leave it entirely alone.
    if (!active) return;
    const landed = hit(ev.clientX, ev.clientY);
    o.onEnd?.();
    o.onDrop(landed, ev);
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !active) return;
    stop();
    o.onEnd?.();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("keydown", key);
}

/**
 * Where an item lands when it is dragged within its own list.
 *
 * The gap was measured against a list that still showed the item being dragged,
 * so every gap below it is one too high once the item is taken out. Callers that
 * move an item between lists pass `from = -1`: it was never in that count.
 */
export const dropIndex = (from: number, gap: number): number => (from >= 0 && from < gap ? gap - 1 : gap);
