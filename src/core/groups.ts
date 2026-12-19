import type { Markup, Point } from "../types";
import {
  drawnBBox,
  drawnGeomBBox,
  markupBBox,
  rectContainsMarkup,
  rectCrossesMarkup,
  rotatePoint,
  rotationCenter,
  type BBox,
} from "./geometry";

/** Platform name of the Alt/Option modifier, for status-bar hints. */
export const ALT_KEY =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
    ? "Option"
    : "Alt";

export type MarkupPredicate = (m: Markup) => boolean;

/**
 * Members of a group, in document order.
 *
 * A real group has at least two members: a lone markup still carrying a stale
 * `groupId` (from an older file or a hidden-layer sibling) behaves as an
 * ungrouped markup rather than trapping selection chrome or Tab cycling in a
 * one-element group.
 */
export function groupMembers(markups: readonly Markup[], groupId: string | undefined, visible?: MarkupPredicate): Markup[] {
  if (!groupId) return [];
  const members: Markup[] = [];
  for (const m of markups) {
    if (m.groupId === groupId && (!visible || visible(m))) members.push(m);
  }
  return members.length >= 2 ? members : [];
}

/** Whether `m` belongs to a real (≥ 2 member) group. */
export function isGrouped(markups: readonly Markup[], m: Markup, visible?: MarkupPredicate): boolean {
  return groupMembers(markups, m.groupId, visible).length >= 2;
}

/** All member IDs of `m`'s group if it is grouped, otherwise `[m.id]`. */
export function groupIdsFor(markups: readonly Markup[], m: Markup, visible?: MarkupPredicate): string[] {
  const members = groupMembers(markups, m.groupId, visible);
  return members.length >= 2 ? members.map((x) => x.id) : [m.id];
}

/** Expand every grouped ID in `ids` to include all members of its group. */
export function expandGroupIds(markups: readonly Markup[], ids: readonly string[], visible?: MarkupPredicate): string[] {
  const byId = new Map<string, Markup>();
  for (const m of markups) byId.set(m.id, m);
  const out = new Set<string>();
  for (const id of ids) {
    const m = byId.get(id);
    if (!m) continue;
    for (const gid of groupIdsFor(markups, m, visible)) out.add(gid);
  }
  return [...out];
}

/**
 * Clear `groupId` on any group reduced to a single leftover member (e.g. after
 * deleting one shape out of a two-shape group or regrouping part of a group).
 */
export function cleanOrphanGroups(markups: readonly Markup[]): Markup[] {
  const counts = new Map<string, number>();
  for (const m of markups) {
    if (m.groupId) counts.set(m.groupId, (counts.get(m.groupId) ?? 0) + 1);
  }
  let dirty = false;
  for (const n of counts.values()) {
    if (n < 2) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return markups as Markup[];
  return markups.map((m) => (m.groupId && (counts.get(m.groupId) ?? 0) < 2 ? { ...m, groupId: undefined } : m));
}

/**
 * Remap group IDs for a batch of copied/duplicated/placed markups.
 *
 * Groups with ≥ 2 members in the batch each receive one fresh ID so the copy
 * forms its own independent group rather than merging into the original. A
 * single member copied out of a group gets `undefined`, because one copied
 * shape is not a group on its own.
 */
export function remapGroupIds(
  items: readonly { groupId?: string }[],
  makeId: () => string,
): (string | undefined)[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.groupId) counts.set(item.groupId, (counts.get(item.groupId) ?? 0) + 1);
  }
  const map = new Map<string, string>();
  return items.map((item) => {
    const g = item.groupId;
    if (!g || (counts.get(g) ?? 0) < 2) return undefined;
    let next = map.get(g);
    if (!next) {
      next = makeId();
      map.set(g, next);
    }
    return next;
  });
}

/**
 * If `selection` is exactly one complete group (every visible member selected
 * and nothing else), return that group and its members.
 */
export function selectedWholeGroup(
  markups: readonly Markup[],
  selection: readonly string[],
  visible?: MarkupPredicate,
): { groupId: string; members: Markup[] } | null {
  if (selection.length < 2) return null;
  const selSet = new Set(selection);
  const selected = markups.filter((m) => selSet.has(m.id) && (!visible || visible(m)));
  if (selected.length !== selSet.size) return null;
  const gid = selected[0]?.groupId;
  if (!gid || selected.some((m) => m.groupId !== gid)) return null;
  const members = groupMembers(markups, gid, visible);
  if (members.length !== selected.length) return null;
  return { groupId: gid, members };
}

/**
 * If `selection` is a single individual markup inside a group (entered via Tab
 * or Alt/Option+click), return it alongside its parent group and index.
 */
export function selectedGroupSubMember(
  markups: readonly Markup[],
  selection: readonly string[],
  visible?: MarkupPredicate,
): { groupId: string; member: Markup; members: Markup[]; index: number } | null {
  if (selection.length !== 1) return null;
  const member = markups.find((m) => m.id === selection[0] && (!visible || visible(m)));
  if (!member?.groupId) return null;
  const members = groupMembers(markups, member.groupId, visible);
  if (members.length < 2) return null;
  const index = members.findIndex((m) => m.id === member.id);
  if (index < 0) return null;
  return { groupId: member.groupId, member, members, index };
}

/**
 * Step selection through individual members of a group on `Tab` / `Shift+Tab`.
 *
 * - From a whole-group selection (or multi-member subset of one group): `Tab`
 *   picks the first member, `Shift+Tab` picks the last.
 * - From a single member of a group: `Tab` advances to the next member (wrapping
 *   to the first), `Shift+Tab` steps backward (wrapping to the last).
 * - Returns `null` when the selection is not within a single group, so normal
 *   Tab handling is untouched outside grouped markups.
 */
export function tabCycleGroup(
  markups: readonly Markup[],
  selection: readonly string[],
  backwards: boolean,
  visible?: MarkupPredicate,
): { groupId: string; member: Markup; members: Markup[]; index: number } | null {
  if (selection.length === 0) return null;
  const selSet = new Set(selection);
  const selected = markups.filter((m) => selSet.has(m.id) && (!visible || visible(m)));
  if (selected.length === 0) return null;
  const gid = selected[0].groupId;
  if (!gid || selected.some((m) => m.groupId !== gid)) return null;
  const members = groupMembers(markups, gid, visible);
  if (members.length < 2) return null;

  let nextIndex: number;
  if (selected.length === 1) {
    const cur = members.findIndex((m) => m.id === selected[0].id);
    if (cur < 0) return null;
    nextIndex = backwards ? (cur - 1 + members.length) % members.length : (cur + 1) % members.length;
  } else {
    nextIndex = backwards ? members.length - 1 : 0;
  }
  return { groupId: gid, member: members[nextIndex], members, index: nextIndex };
}

/**
 * Whether Group is meaningful for `selection`: at least two selected markups on
 * the same page, and not already the exact members of one group.
 */
export function canGroupSelection(markups: readonly Markup[], selection: readonly string[]): boolean {
  if (selection.length < 2) return false;
  const selSet = new Set(selection);
  const selected = markups.filter((m) => selSet.has(m.id));
  if (selected.length < 2) return false;
  // Already a single complete group?
  if (selectedWholeGroup(markups, selection)) return false;
  // Must have at least one page with ≥ 2 selected markups.
  const perPage = new Map<number, number>();
  for (const m of selected) {
    const n = (perPage.get(m.page) ?? 0) + 1;
    if (n >= 2) return true;
    perPage.set(m.page, n);
  }
  return false;
}

/** Whether Ungroup is meaningful for `selection`: at least one selected markup is grouped. */
export function canUngroupSelection(markups: readonly Markup[], selection: readonly string[]): boolean {
  if (selection.length === 0) return false;
  const selSet = new Set(selection);
  for (const m of markups) {
    if (selSet.has(m.id) && isGrouped(markups, m)) return true;
  }
  return false;
}

/** Union of padded drawn bounding boxes for a group (what the unified chrome box sits on). */
export function groupBBox(members: readonly Markup[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const m of members) {
    const bb = drawnBBox(m);
    if (bb.minX < minX) minX = bb.minX;
    if (bb.minY < minY) minY = bb.minY;
    if (bb.maxX > maxX) maxX = bb.maxX;
    if (bb.maxY > maxY) maxY = bb.maxY;
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return { minX, minY, maxX, maxY };
}

/** Union of unpadded drawn geometry boxes for a group (for anchor-pinned resizing). */
export function groupGeomBBox(members: readonly Markup[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const m of members) {
    const bb = drawnGeomBBox(m);
    if (bb.minX < minX) minX = bb.minX;
    if (bb.minY < minY) minY = bb.minY;
    if (bb.maxX > maxX) maxX = bb.maxX;
    if (bb.maxY > maxY) maxY = bb.maxY;
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return { minX, minY, maxX, maxY };
}

/**
 * Convert a handle-box resize (`fromBox -> toBox`) into the corresponding
 * unpadded geometry resize (`fromGeom -> toGeom`) so the opposite anchor edge
 * stays pinned and grabbing a handle introduces zero jump.
 */
export function resizeGroupTarget(
  fromBox: BBox,
  fromGeom: BBox,
  toBox: BBox,
  handle: string,
  lockRatio: boolean,
): { from: BBox; to: BBox } {
  const padL = Math.max(0, fromGeom.minX - fromBox.minX);
  const padR = Math.max(0, fromBox.maxX - fromGeom.maxX);
  const padT = Math.max(0, fromGeom.minY - fromBox.minY);
  const padB = Math.max(0, fromBox.maxY - fromGeom.maxY);
  const fw = fromGeom.maxX - fromGeom.minX;
  const fh = fromGeom.maxY - fromGeom.minY;
  const minW = fw < 1e-3 ? 0 : 2;
  const minH = fh < 1e-3 ? 0 : 2;

  let minX = toBox.minX + padL;
  let maxX = toBox.maxX - padR;
  let minY = toBox.minY + padT;
  let maxY = toBox.maxY - padB;

  if (maxX - minX < minW) {
    if (handle.includes("w")) minX = maxX - minW;
    else maxX = minX + minW;
  }
  if (maxY - minY < minH) {
    if (handle.includes("n")) minY = maxY - minH;
    else maxY = minY + minH;
  }

  if (lockRatio && handle.length === 2 && fw > 1e-3 && fh > 1e-3) {
    const s = Math.max((maxX - minX) / fw, (maxY - minY) / fh);
    const w = fw * s;
    const h = fh * s;
    if (handle.includes("w")) minX = maxX - w;
    else maxX = minX + w;
    if (handle.includes("n")) minY = maxY - h;
    else maxY = minY + h;
  }

  return { from: fromGeom, to: { minX, minY, maxX, maxY } };
}

/**
 * Scale one member of a group from `from` to `to`, handling both unrotated
 * shapes and members carrying their own `rotation`.
 */
export function scaleGroupMarkup(m: Markup, from: BBox, to: BBox): Markup {
  const fw = from.maxX - from.minX;
  const fh = from.maxY - from.minY;
  const flatX = Math.abs(fw) < 1e-6;
  const flatY = Math.abs(fh) < 1e-6;
  const sx = flatX ? 1 : (to.maxX - to.minX) / fw;
  const sy = flatY ? 1 : (to.maxY - to.minY) / fh;
  const shiftX = (to.minX + to.maxX) / 2 - (from.minX + from.maxX) / 2;
  const shiftY = (to.minY + to.maxY) / 2 - (from.minY + from.maxY) / 2;

  const mapPt = (p: Point): Point => ({
    x: flatX ? p.x + shiftX : to.minX + (p.x - from.minX) * sx,
    y: flatY ? p.y + shiftY : to.minY + (p.y - from.minY) * sy,
  });

  if (!m.rotation) {
    const out: Markup = { ...m, points: m.points.map(mapPt) };
    if (m.leaders) out.leaders = m.leaders.map((l) => l.map(mapPt));
    if (m.width != null) out.width = Math.max(4, m.width * sx);
    if (m.height != null) out.height = Math.max(4, m.height * sy);
    return out;
  }

  // Rotated member: move its pivot by the group transform and scale its local
  // axes by how far the non-uniform scale stretches each rotated basis vector.
  const c = rotationCenter(m);
  const nc = mapPt(c);
  const rad = (m.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const lsx = Math.hypot(sx * cos, sy * sin);
  const lsy = Math.hypot(sx * sin, sy * cos);
  const nextRot = Math.abs(sx - sy) < 1e-9 ? m.rotation : (Math.atan2(sy * sin, sx * cos) * 180) / Math.PI;
  const mapLocal = (p: Point): Point => ({
    x: nc.x + (p.x - c.x) * lsx,
    y: nc.y + (p.y - c.y) * lsy,
  });

  const out: Markup = {
    ...m,
    points: m.points.map(mapLocal),
    rotation: nextRot,
  };
  if (m.leaders) out.leaders = m.leaders.map((l) => l.map(mapLocal));
  if (m.width != null) out.width = Math.max(4, m.width * lsx);
  if (m.height != null) out.height = Math.max(4, m.height * lsy);
  return out;
}

/**
 * Rotate one member of a group rigidly around `center` by `deltaDeg`.
 *
 * Rotating a member's own pivot `oc` around `center` to `nc`, shifting its
 * stored geometry by `nc - oc`, and adding `deltaDeg` to `rotation` is an
 * exact rigid rotation of the rendered shape about `center`.
 */
export function rotateGroupMarkup(m: Markup, center: Point, deltaDeg: number): Markup {
  const oc = rotationCenter(m);
  const nc = rotatePoint(oc, center, deltaDeg);
  const dx = nc.x - oc.x;
  const dy = nc.y - oc.y;
  const nextRot = ((m.rotation || 0) + deltaDeg) % 360;
  const out: Markup = {
    ...m,
    points: m.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
    rotation: Object.is(nextRot, -0) ? 0 : nextRot,
  };
  if (m.leaders) {
    out.leaders = m.leaders.map((l) => l.map((p) => ({ x: p.x + dx, y: p.y + dy })));
  }
  return out;
}

export type SelectionChromeItem =
  | { kind: "group"; groupId: string; members: Markup[]; bbox: BBox }
  | { kind: "single"; markup: Markup; bbox: BBox };

/**
 * Selection boxes to draw on a page: each completely selected group collapses
 * into ONE unified bounding box, while ungrouped or individually sub-selected
 * markups each get their own box.
 */
export function selectionChromeItems(pageMarkups: readonly Markup[], selection: readonly string[]): SelectionChromeItem[] {
  if (selection.length === 0) return [];
  const selSet = new Set(selection);
  const selected = pageMarkups.filter((m) => selSet.has(m.id));
  if (selected.length === 0) return [];

  // Count total visible members per group on this page and how many are selected.
  const totalByGroup = new Map<string, Markup[]>();
  for (const m of pageMarkups) {
    if (!m.groupId) continue;
    let list = totalByGroup.get(m.groupId);
    if (!list) {
      list = [];
      totalByGroup.set(m.groupId, list);
    }
    list.push(m);
  }

  const wholeGroups = new Set<string>();
  for (const [gid, members] of totalByGroup) {
    if (members.length >= 2 && members.every((m) => selSet.has(m.id))) {
      wholeGroups.add(gid);
    }
  }

  const emittedGroups = new Set<string>();
  const out: SelectionChromeItem[] = [];
  for (const m of selected) {
    if (m.groupId && wholeGroups.has(m.groupId)) {
      if (emittedGroups.has(m.groupId)) continue;
      emittedGroups.add(m.groupId);
      const members = totalByGroup.get(m.groupId)!;
      out.push({ kind: "group", groupId: m.groupId, members, bbox: groupBBox(members) });
    } else {
      out.push({ kind: "single", markup: m, bbox: markupBBox(m) });
    }
  }
  return out;
}

/** Partition visible page markups into atomic units (whole groups and singles). */
function atomicUnits(pageMarkups: readonly Markup[]): Markup[][] {
  const byGroup = new Map<string, Markup[]>();
  for (const m of pageMarkups) {
    if (!m.groupId) continue;
    let list = byGroup.get(m.groupId);
    if (!list) {
      list = [];
      byGroup.set(m.groupId, list);
    }
    list.push(m);
  }
  const seen = new Set<string>();
  const units: Markup[][] = [];
  for (const m of pageMarkups) {
    if (m.groupId) {
      const members = byGroup.get(m.groupId)!;
      if (members.length >= 2) {
        if (seen.has(m.groupId)) continue;
        seen.add(m.groupId);
        units.push(members);
        continue;
      }
    }
    units.push([m]);
  }
  return units;
}

/**
 * Marquee selection treating each group as one atomic object:
 * - Window select (drag right): every member of a group must lie inside `rect`.
 * - Crossing select (drag left): any member touching `rect` selects the whole group.
 */
export function marqueeSelectIds(pageMarkups: readonly Markup[], rect: BBox, mode: "window" | "crossing"): string[] {
  const out: string[] = [];
  for (const unit of atomicUnits(pageMarkups)) {
    const hit =
      mode === "window"
        ? unit.every((m) => rectContainsMarkup(m, rect))
        : unit.some((m) => rectCrossesMarkup(m, rect));
    if (hit) {
      for (const m of unit) out.push(m.id);
    }
  }
  return out;
}

/** Lasso selection treating each group as one atomic object. */
export function lassoSelectIds(
  pageMarkups: readonly Markup[],
  poly: Point[],
  pointInPoly: (p: Point, poly: Point[]) => boolean,
): string[] {
  const out: string[] = [];
  for (const unit of atomicUnits(pageMarkups)) {
    if (unit.some((m) => pointInPoly(rotationCenter(m), poly))) {
      for (const m of unit) out.push(m.id);
    }
  }
  return out;
}
