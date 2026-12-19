import type { Markup, PageGuide, SpaceZone } from "../types";
import { cleanOrphanGroups } from "./groups";
export { repageFlags, flagsAcross } from "./flags";

/**
 * Page index mapper for inserting `insertedCount` pages before 0-based page `at`.
 * Every existing page at or after `at` shifts down by `insertedCount`.
 */
export function makeInsertPageMap(at: number, insertedCount: number): (page: number) => number {
  const safeAt = Math.max(0, Math.floor(at));
  const shift = Math.max(0, Math.floor(insertedCount));
  return (p: number) => (p >= safeAt ? p + shift : p);
}

/**
 * Page index mapper for replacing `targets` (0-based page indices) by inserting
 * `insertedCount` pages at `min(targets)` and deleting the shifted `targets`.
 *
 * - Replaced pages (`p` in `targets`) map to `null` (removed; undo restores them via `pageMap`).
 * - Surviving pages before `min(targets)` stay at `p`.
 * - Surviving pages after `min(targets)` shift by `insertedCount - count(t in targets where t < p)`.
 */
export function makeReplacePageMap(targets: number[], insertedCount: number): (page: number) => number | null {
  const sorted = [...new Set(targets)].filter((t) => Number.isInteger(t) && t >= 0).sort((a, b) => a - b);
  if (!sorted.length) return (p: number) => p;
  const at = sorted[0];
  const gone = new Set(sorted);
  const shift = Math.max(0, Math.floor(insertedCount));
  return (p: number) => {
    if (gone.has(p)) return null;
    if (p < at) return p;
    let removedBefore = 0;
    for (const t of sorted) {
      if (t < p) removedBefore++;
      else break;
    }
    return p + shift - removedBefore;
  };
}

/** Repage markups through `to`, dropping any whose page mapped to `null` and cleaning orphan groups. */
export function repageMarkups(markups: Markup[], to: (page: number) => number | null): Markup[] {
  const out: Markup[] = [];
  for (const m of markups) {
    const np = to(m.page);
    if (np === null) continue;
    out.push(np === m.page ? m : { ...m, page: np });
  }
  return cleanOrphanGroups(out);
}

/** Repage Space zones through `to`, dropping zones on removed pages and clearing dangling parent references. */
export function repageSpaces(spaces: SpaceZone[], to: (page: number) => number | null): SpaceZone[] {
  const out: SpaceZone[] = [];
  for (const sp of spaces) {
    const np = to(sp.page);
    if (np === null) continue;
    out.push(np === sp.page ? sp : { ...sp, page: np });
  }
  const keptIds = new Set(out.map((s) => s.id));
  return out.map((s) => (s.parentId && !keptIds.has(s.parentId) ? { ...s, parentId: undefined } : s));
}

/** Repage ruler guides through `to`, dropping guides on removed pages. */
export function repageGuides(guides: PageGuide[], to: (page: number) => number | null): PageGuide[] {
  const out: PageGuide[] = [];
  for (const g of guides) {
    const np = to(g.page);
    if (np === null) continue;
    out.push(np === g.page ? g : { ...g, page: np });
  }
  return out;
}

/**
 * Repage custom page labels through `to`. Returns `[]` when the document has
 * no custom page labels; otherwise preserves each surviving sheet's label at
 * its new index and fills newly inserted slots with 1-based page numbers.
 */
export function repagePageLabels(
  labels: string[],
  oldNumPages: number,
  newNumPages: number,
  to: (page: number) => number | null,
): string[] {
  if (!labels.length || newNumPages <= 0) return [];
  const out = Array.from({ length: newNumPages }, (_, i) => String(i + 1));
  const limit = Math.min(oldNumPages, labels.length);
  for (let p = 0; p < limit; p++) {
    const np = to(p);
    if (np !== null && np >= 0 && np < out.length) out[np] = labels[p];
  }
  return out;
}

/**
 * Move live Space zones across a page operation's `pageMap` on undo/redo,
 * restoring zones from `snap.spaces` that were removed on deleted/replaced pages.
 */
export function spacesAcross(
  live: SpaceZone[],
  snap: { pageMap?: (number | null)[]; spaces?: SpaceZone[] },
  dir: "undo" | "redo",
): SpaceZone[] {
  const map = snap.pageMap ?? [];
  const out: SpaceZone[] = [];
  for (const sp of live) {
    const p = dir === "undo" ? map.indexOf(sp.page) : map[sp.page];
    if (p === undefined) out.push(sp);
    else if (p !== null && p >= 0) out.push(p === sp.page ? sp : { ...sp, page: p });
  }
  if (dir === "undo") {
    for (const sp of snap.spaces ?? []) {
      if (sp.page >= 0 && map[sp.page] === null && !out.some((o) => o.id === sp.id)) out.push(sp);
    }
  } else {
    // Redo of paste/duplicate: restore Space zones created on brand-new inserted pages
    // (pages that do not appear as targets of `map`).
    const mappedTargets = new Set<number>();
    for (const t of map) if (t !== null && t >= 0) mappedTargets.add(t);
    for (const sp of snap.spaces ?? []) {
      if (sp.page >= 0 && !mappedTargets.has(sp.page) && !out.some((o) => o.id === sp.id)) out.push(sp);
    }
  }
  const keptIds = new Set(out.map((s) => s.id));
  const prevParent = snap.spaces ? new Map(snap.spaces.map((s) => [s.id, s.parentId])) : null;
  return out.map((s) => {
    if (s.parentId && !keptIds.has(s.parentId)) return { ...s, parentId: undefined };
    if (!s.parentId && prevParent) {
      const oldPid = prevParent.get(s.id);
      if (oldPid && keptIds.has(oldPid)) return { ...s, parentId: oldPid };
    }
    return s;
  });
}

/**
 * Move live ruler guides across a page operation's `pageMap` on undo/redo,
 * restoring guides from `snap.guides` that were removed on deleted/replaced pages.
 */
export function guidesAcross(
  live: PageGuide[],
  snap: { pageMap?: (number | null)[]; guides?: PageGuide[] },
  dir: "undo" | "redo",
): PageGuide[] {
  const map = snap.pageMap ?? [];
  const out: PageGuide[] = [];
  for (const g of live) {
    const p = dir === "undo" ? map.indexOf(g.page) : map[g.page];
    if (p === undefined) out.push(g);
    else if (p !== null && p >= 0) out.push(p === g.page ? g : { ...g, page: p });
  }
  if (dir === "undo") {
    for (const g of snap.guides ?? []) {
      if (g.page >= 0 && map[g.page] === null && !out.some((o) => o.id === g.id)) out.push(g);
    }
  } else {
    const mappedTargets = new Set<number>();
    for (const t of map) if (t !== null && t >= 0) mappedTargets.add(t);
    for (const g of snap.guides ?? []) {
      if (g.page >= 0 && !mappedTargets.has(g.page) && !out.some((o) => o.id === g.id)) out.push(g);
    }
  }
  return out;
}
