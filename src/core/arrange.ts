/**
 * Arrange & Alignment operations for selected markups:
 * - Align (left, center, right, top, middle, bottom) relative to the primary
 *   (first-selected) markup or group — matching AEC/Bluebeam Revu conventions
 * - Center in Document (centers selected markup(s) on their PDF page)
 * - Match / Align size (width, height, both) to the primary markup or group
 * - Distribute (horizontal, vertical) evenly across 3+ selected units
 * - Z-order (bring to front, bring forward, send backward, send to back)
 *
 * Whole selected groups are treated as single atomic units so aligning,
 * distributing, centering, or resizing never tears a group apart.
 */
import type { Markup } from "../types";
import { canMirror, drawnGeomBBox, scaleMarkup, translateMarkup, type BBox } from "./geometry";
import { groupGeomBBox, scaleGroupMarkup } from "./groups";

export type AlignMode = "left" | "center" | "right" | "top" | "middle" | "bottom";
export type DistributeAxis = "horizontal" | "vertical";
export type MatchSizeMode = "width" | "height" | "both";
export type OrderOp = "front" | "forward" | "backward" | "back";

export interface ArrangeUnit {
  /** Stable key: group ID for a whole selected group, or markup ID for a single. */
  key: string;
  page: number;
  members: Markup[];
  /** True when any member in the unit is locked (unit cannot be moved/resized). */
  locked: boolean;
  bbox: BBox;
}

export interface ArrangeCapabilities {
  /** Number of atomic selected units (each whole group counts as 1). */
  unitCount: number;
  /** Align Left/Top/Right/Bottom/Center/Middle: ≥ 2 units on a page with ≥ 1 unlocked secondary. */
  canAlign: boolean;
  /** Center in Document: ≥ 1 unlocked selected unit. */
  canCenterInDoc: boolean;
  /** Align Width/Height/Size: ≥ 2 units with ≥ 1 unlocked secondary. */
  canMatchSize: boolean;
  /** Distribute Horizontally/Vertically: ≥ 3 units on a page with ≥ 1 unlocked middle unit. */
  canDistribute: boolean;
  /** Flip Horizontal/Vertical: ≥ 1 selected mirrorable unlocked markup. */
  canFlip: boolean;
}

function boxOf(m: Markup): BBox {
  return drawnGeomBBox(m);
}

/**
 * Partition `selectedIds` into atomic units in **selection order** (so `units[0]`
 * is always the primary/first-selected markup or group).
 *
 * A group collapses into one unit whenever it has ≥ 2 members on a page and
 * every member of that group is present in `selectedIds`; otherwise each
 * selected markup is its own unit (supporting sub-selecting inside a group).
 */
export function selectedArrangeUnits(markups: readonly Markup[], selectedIds: readonly string[]): ArrangeUnit[] {
  if (selectedIds.length === 0) return [];
  const selSet = new Set(selectedIds);
  const byId = new Map<string, Markup>();
  const membersByGroup = new Map<string, Markup[]>();
  for (const m of markups) {
    byId.set(m.id, m);
    if (m.groupId) {
      let list = membersByGroup.get(m.groupId);
      if (!list) {
        list = [];
        membersByGroup.set(m.groupId, list);
      }
      list.push(m);
    }
  }

  const wholeGroups = new Set<string>();
  for (const [gid, members] of membersByGroup) {
    if (members.length >= 2 && members.every((m) => selSet.has(m.id))) {
      wholeGroups.add(gid);
    }
  }

  const seen = new Set<string>();
  const units: ArrangeUnit[] = [];
  for (const id of selectedIds) {
    const m = byId.get(id);
    if (!m) continue;
    if (m.groupId && wholeGroups.has(m.groupId)) {
      if (seen.has(m.groupId)) continue;
      seen.add(m.groupId);
      const members = membersByGroup.get(m.groupId)!;
      units.push({
        key: m.groupId,
        page: members[0].page,
        members,
        locked: members.some((x) => !!x.locked),
        bbox: groupGeomBBox(members),
      });
    } else {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      units.push({
        key: m.id,
        page: m.page,
        members: [m],
        locked: !!m.locked,
        bbox: boxOf(m),
      });
    }
  }
  return units;
}

/**
 * Evaluate which Alignment toolbar & menu commands can act on the current
 * selection. Shared by Toolbar, MenuBar, and PageView context menu so button
 * enable states never disagree.
 */
export function arrangeCapabilities(markups: readonly Markup[], selectedIds: readonly string[]): ArrangeCapabilities {
  const units = selectedArrangeUnits(markups, selectedIds);
  const byPage = new Map<number, ArrangeUnit[]>();
  for (const u of units) {
    let list = byPage.get(u.page);
    if (!list) {
      list = [];
      byPage.set(u.page, list);
    }
    list.push(u);
  }

  let canAlign = false;
  let canDistribute = false;
  for (const pageUnits of byPage.values()) {
    if (pageUnits.length >= 2 && pageUnits.slice(1).some((u) => !u.locked)) {
      canAlign = true;
    }
    if (pageUnits.length >= 3 && pageUnits.some((u) => !u.locked)) {
      canDistribute = true;
    }
  }

  const canMatchSize = units.length >= 2 && units.slice(1).some((u) => !u.locked);
  const canCenterInDoc = units.some((u) => !u.locked);
  const selSet = new Set(selectedIds);
  const canFlip = markups.some((m) => selSet.has(m.id) && canMirror(m));

  return {
    unitCount: units.length,
    canAlign,
    canCenterInDoc,
    canMatchSize,
    canDistribute,
    canFlip,
  };
}

/**
 * Promote the selected unit (single markup or whole group) containing
 * `targetIds` to the front of `selection` so it becomes the primary alignment
 * & sizing anchor (`units[0]`), keeping every other selected ID in place.
 *
 * Returns `selection` unchanged when fewer than 2 units are selected or the
 * target unit is already primary.
 */
export function promoteSelectionPrimary(
  markups: readonly Markup[],
  selection: readonly string[],
  targetIds: readonly string[],
): string[] {
  if (selection.length < 2 || targetIds.length === 0) return selection as string[];
  const units = selectedArrangeUnits(markups, selection);
  if (units.length < 2) return selection as string[];
  const want = new Set(targetIds);
  const idx = units.findIndex((u) => u.members.some((m) => want.has(m.id)));
  if (idx <= 0) return selection as string[];
  const frontIds = new Set(units[idx].members.map((m) => m.id));
  const front = selection.filter((id) => frontIds.has(id));
  const rest = selection.filter((id) => !frontIds.has(id));
  return [...front, ...rest];
}

/**
 * Align selected markups (or whole groups) relative to the **primary**
 * (first-selected) unit on each page. Secondary units move; the primary anchor
 * stays fixed (and may even be locked so unlocked markups can align to it).
 */
export function alignMarkups(markups: Markup[], selectedIds: string[], mode: AlignMode): Markup[] {
  const units = selectedArrangeUnits(markups, selectedIds);
  if (units.length < 2) return markups;

  const byPage = new Map<number, ArrangeUnit[]>();
  for (const u of units) {
    let list = byPage.get(u.page);
    if (!list) {
      list = [];
      byPage.set(u.page, list);
    }
    list.push(u);
  }

  const shifts = new Map<string, { dx: number; dy: number }>();
  for (const pageUnits of byPage.values()) {
    if (pageUnits.length < 2) continue;
    const primary = pageUnits[0].bbox;
    const refMidX = (primary.minX + primary.maxX) / 2;
    const refMidY = (primary.minY + primary.maxY) / 2;

    for (let i = 1; i < pageUnits.length; i++) {
      const u = pageUnits[i];
      if (u.locked) continue;
      const b = u.bbox;
      let dx = 0;
      let dy = 0;
      switch (mode) {
        case "left":
          dx = primary.minX - b.minX;
          break;
        case "center":
          dx = refMidX - (b.minX + b.maxX) / 2;
          break;
        case "right":
          dx = primary.maxX - b.maxX;
          break;
        case "top":
          dy = primary.minY - b.minY;
          break;
        case "middle":
          dy = refMidY - (b.minY + b.maxY) / 2;
          break;
        case "bottom":
          dy = primary.maxY - b.maxY;
          break;
      }
      if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) continue;
      for (const m of u.members) shifts.set(m.id, { dx, dy });
    }
  }

  if (shifts.size === 0) return markups;
  const now = Date.now();
  return markups.map((m) => {
    const s = shifts.get(m.id);
    if (!s) return m;
    return { ...translateMarkup(m, s.dx, s.dy), modifiedAt: now };
  });
}

/**
 * Center selected unlocked markups on their PDF page. When multiple markups are
 * selected on a page, their combined bounding box is centered as a unit so
 * their relative layout is preserved.
 */
export function centerMarkupsInDocument(
  markups: Markup[],
  selectedIds: string[],
  pageSizes: readonly { w: number; h: number }[],
): Markup[] {
  const units = selectedArrangeUnits(markups, selectedIds).filter((u) => !u.locked);
  if (units.length === 0) return markups;

  const byPage = new Map<number, ArrangeUnit[]>();
  for (const u of units) {
    let list = byPage.get(u.page);
    if (!list) {
      list = [];
      byPage.set(u.page, list);
    }
    list.push(u);
  }

  const shifts = new Map<string, { dx: number; dy: number }>();
  for (const [page, pageUnits] of byPage) {
    const sz = pageSizes[page];
    if (!sz || sz.w <= 0 || sz.h <= 0) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const u of pageUnits) {
      minX = Math.min(minX, u.bbox.minX);
      minY = Math.min(minY, u.bbox.minY);
      maxX = Math.max(maxX, u.bbox.maxX);
      maxY = Math.max(maxY, u.bbox.maxY);
    }
    const dx = sz.w / 2 - (minX + maxX) / 2;
    const dy = sz.h / 2 - (minY + maxY) / 2;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) continue;
    for (const u of pageUnits) {
      for (const m of u.members) shifts.set(m.id, { dx, dy });
    }
  }

  if (shifts.size === 0) return markups;
  const now = Date.now();
  return markups.map((m) => {
    const s = shifts.get(m.id);
    if (!s) return m;
    return { ...translateMarkup(m, s.dx, s.dy), modifiedAt: now };
  });
}

/**
 * Distribute 3+ selected units evenly by center spacing along `axis`, keeping
 * the outermost units on each page pinned and moving each group rigidly.
 */
export function distributeMarkups(markups: Markup[], selectedIds: string[], axis: DistributeAxis): Markup[] {
  const units = selectedArrangeUnits(markups, selectedIds);
  if (units.length < 3) return markups;

  const byPage = new Map<number, ArrangeUnit[]>();
  for (const u of units) {
    let list = byPage.get(u.page);
    if (!list) {
      list = [];
      byPage.set(u.page, list);
    }
    list.push(u);
  }

  const shifts = new Map<string, { dx: number; dy: number }>();
  for (const pageUnits of byPage.values()) {
    if (pageUnits.length < 3) continue;
    const sorted = [...pageUnits].sort((a, b) =>
      axis === "horizontal"
        ? (a.bbox.minX + a.bbox.maxX) / 2 - (b.bbox.minX + b.bbox.maxX) / 2
        : (a.bbox.minY + a.bbox.maxY) / 2 - (b.bbox.minY + b.bbox.maxY) / 2,
    );
    const first = sorted[0].bbox;
    const last = sorted[sorted.length - 1].bbox;
    const startCenter = axis === "horizontal" ? (first.minX + first.maxX) / 2 : (first.minY + first.maxY) / 2;
    const endCenter = axis === "horizontal" ? (last.minX + last.maxX) / 2 : (last.minY + last.maxY) / 2;
    const step = (endCenter - startCenter) / (sorted.length - 1);

    sorted.forEach((u, idx) => {
      if (u.locked) return;
      const targetCenter = startCenter + step * idx;
      const dx = axis === "horizontal" ? targetCenter - (u.bbox.minX + u.bbox.maxX) / 2 : 0;
      const dy = axis === "vertical" ? targetCenter - (u.bbox.minY + u.bbox.maxY) / 2 : 0;
      if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return;
      for (const m of u.members) shifts.set(m.id, { dx, dy });
    });
  }

  if (shifts.size === 0) return markups;
  const now = Date.now();
  return markups.map((m) => {
    const s = shifts.get(m.id);
    if (!s) return m;
    return { ...translateMarkup(m, s.dx, s.dy), modifiedAt: now };
  });
}

/**
 * Match width, height, or both of selected secondary units to the primary
 * (first-selected) unit. Whole groups scale together cleanly.
 */
export function matchMarkupSize(markups: Markup[], selectedIds: string[], mode: MatchSizeMode): Markup[] {
  const units = selectedArrangeUnits(markups, selectedIds);
  if (units.length < 2) return markups;

  const ref = units[0].bbox;
  const refW = ref.maxX - ref.minX;
  const refH = ref.maxY - ref.minY;
  if (refW <= 0.1 && refH <= 0.1) return markups;

  const resized = new Map<string, Markup>();
  const now = Date.now();

  for (let i = 1; i < units.length; i++) {
    const u = units[i];
    if (u.locked) continue;
    const b = u.bbox;
    const bw = b.maxX - b.minX;
    const bh = b.maxY - b.minY;
    const nextW = mode === "width" || mode === "both" ? refW : bw;
    const nextH = mode === "height" || mode === "both" ? refH : bh;
    if (Math.abs(nextW - bw) < 1e-4 && Math.abs(nextH - bh) < 1e-4) continue;
    const target: BBox = {
      minX: b.minX,
      minY: b.minY,
      maxX: b.minX + (mode === "width" || mode === "both" ? Math.max(2, nextW) : bw),
      maxY: b.minY + (mode === "height" || mode === "both" ? Math.max(2, nextH) : bh),
    };
    const singleUnrotated = u.members.length === 1 && !u.members[0].rotation;
    for (const m of u.members) {
      const scaled = singleUnrotated ? scaleMarkup(m, b, target) : scaleGroupMarkup(m, b, target);
      resized.set(m.id, { ...scaled, modifiedAt: now });
    }
  }

  if (resized.size === 0) return markups;
  return markups.map((m) => resized.get(m.id) ?? m);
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
