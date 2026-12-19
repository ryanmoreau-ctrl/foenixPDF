/**
 * Arrange operations for selected markups:
 * - Align (left, center, right, top, middle, bottom)
 * - Distribute (horizontal, vertical)
 * - Match size (width, height, both)
 * - Z-order (bring to front, bring forward, send backward, send to back)
 */
import type { Markup } from "../types";
import { drawnGeomBBox, scaleMarkup, translateMarkup, type BBox } from "./geometry";

export type AlignMode = "left" | "center" | "right" | "top" | "middle" | "bottom";
export type DistributeAxis = "horizontal" | "vertical";
export type MatchSizeMode = "width" | "height" | "both";
export type OrderOp = "front" | "forward" | "backward" | "back";

function boxOf(m: Markup): BBox {
  return drawnGeomBBox(m);
}

/** Align `selected` markups relative to their combined bounding box. */
export function alignMarkups(markups: Markup[], selectedIds: string[], mode: AlignMode): Markup[] {
  const sel = new Set(selectedIds);
  const targets = markups.filter((m) => sel.has(m.id) && !m.locked);
  if (targets.length < 2) return markups;

  const boxes = new Map<string, BBox>();
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const m of targets) {
    const b = boxOf(m);
    boxes.set(m.id, b);
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
  }
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  const now = Date.now();

  return markups.map((m) => {
    const b = boxes.get(m.id);
    if (!b) return m;
    let dx = 0,
      dy = 0;
    switch (mode) {
      case "left":
        dx = minX - b.minX;
        break;
      case "center":
        dx = midX - (b.minX + b.maxX) / 2;
        break;
      case "right":
        dx = maxX - b.maxX;
        break;
      case "top":
        dy = minY - b.minY;
        break;
      case "middle":
        dy = midY - (b.minY + b.maxY) / 2;
        break;
      case "bottom":
        dy = maxY - b.maxY;
        break;
    }
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return m;
    return { ...translateMarkup(m, dx, dy), modifiedAt: now };
  });
}

/** Distribute 3+ selected markups evenly by center spacing along `axis`. */
export function distributeMarkups(markups: Markup[], selectedIds: string[], axis: DistributeAxis): Markup[] {
  const sel = new Set(selectedIds);
  const targets = markups.filter((m) => sel.has(m.id) && !m.locked);
  if (targets.length < 3) return markups;

  const entries = targets
    .map((m) => ({ m, b: boxOf(m) }))
    .sort((a, b) =>
      axis === "horizontal"
        ? (a.b.minX + a.b.maxX) / 2 - (b.b.minX + b.b.maxX) / 2
        : (a.b.minY + a.b.maxY) / 2 - (b.b.minY + b.b.maxY) / 2,
    );

  const first = entries[0].b;
  const last = entries[entries.length - 1].b;
  const startCenter = axis === "horizontal" ? (first.minX + first.maxX) / 2 : (first.minY + first.maxY) / 2;
  const endCenter = axis === "horizontal" ? (last.minX + last.maxX) / 2 : (last.minY + last.maxY) / 2;
  const step = (endCenter - startCenter) / (entries.length - 1);

  const shifts = new Map<string, { dx: number; dy: number }>();
  entries.forEach(({ m, b }, idx) => {
    const targetCenter = startCenter + step * idx;
    if (axis === "horizontal") {
      shifts.set(m.id, { dx: targetCenter - (b.minX + b.maxX) / 2, dy: 0 });
    } else {
      shifts.set(m.id, { dx: 0, dy: targetCenter - (b.minY + b.maxY) / 2 });
    }
  });

  const now = Date.now();
  return markups.map((m) => {
    const s = shifts.get(m.id);
    if (!s || (Math.abs(s.dx) < 1e-6 && Math.abs(s.dy) < 1e-6)) return m;
    return { ...translateMarkup(m, s.dx, s.dy), modifiedAt: now };
  });
}

/** Match width, height, or both of selected markups to the first selected markup. */
export function matchMarkupSize(markups: Markup[], selectedIds: string[], mode: MatchSizeMode): Markup[] {
  if (selectedIds.length < 2) return markups;
  const primary = markups.find((m) => m.id === selectedIds[0]);
  if (!primary) return markups;
  const ref = boxOf(primary);
  const refW = ref.maxX - ref.minX;
  const refH = ref.maxY - ref.minY;
  if (refW <= 0.1 && refH <= 0.1) return markups;
  const sel = new Set(selectedIds.slice(1));
  const now = Date.now();

  return markups.map((m) => {
    if (!sel.has(m.id) || m.locked) return m;
    const b = boxOf(m);
    const bw = b.maxX - b.minX;
    const bh = b.maxY - b.minY;
    const nextW = mode === "width" || mode === "both" ? refW : bw;
    const nextH = mode === "height" || mode === "both" ? refH : bh;
    if (Math.abs(nextW - bw) < 1e-4 && Math.abs(nextH - bh) < 1e-4) return m;
    const target: BBox = {
      minX: b.minX,
      minY: b.minY,
      maxX: b.minX + Math.max(2, nextW),
      maxY: b.minY + Math.max(2, nextH),
    };
    return { ...scaleMarkup(m, b, target), modifiedAt: now };
  });
}

/** Reorder Z-index of selected markups within `markups` (later = drawn on top). */
export function reorderMarkups(markups: Markup[], selectedIds: string[], op: OrderOp): Markup[] {
  const sel = new Set(selectedIds);
  if (sel.size === 0) return markups;
  const list = [...markups];
  switch (op) {
    case "front": {
      const rest = list.filter((m) => !sel.has(m.id));
      const picked = list.filter((m) => sel.has(m.id));
      return [...rest, ...picked];
    }
    case "back": {
      const picked = list.filter((m) => sel.has(m.id));
      const rest = list.filter((m) => !sel.has(m.id));
      return [...picked, ...rest];
    }
    case "forward": {
      for (let i = list.length - 2; i >= 0; i--) {
        if (sel.has(list[i].id) && !sel.has(list[i + 1].id)) {
          [list[i], list[i + 1]] = [list[i + 1], list[i]];
        }
      }
      return list;
    }
    case "backward": {
      for (let i = 1; i < list.length; i++) {
        if (sel.has(list[i].id) && !sel.has(list[i - 1].id)) {
          [list[i], list[i - 1]] = [list[i - 1], list[i]];
        }
      }
      return list;
    }
  }
}
