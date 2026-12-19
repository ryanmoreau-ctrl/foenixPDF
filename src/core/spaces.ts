/**
 * Spaces (Spatial Zoning): named polygonal rooms/zones on pages so markups and
 * measurements located inside automatically populate the `Space` column in the
 * Markups List, Legends, Summaries, and Quantity Link exports.
 *
 * Supports nested Spaces (e.g., "Level 1 > Suite A > Kitchen") — when a point
 * falls inside multiple nested zones, the smallest (most specific) zone wins
 * and its full parent path is returned.
 */
import type { Markup, Point, SpaceZone } from "../types";
import { drawnBBox, polygonArea } from "./geometry";

/** Ray-casting point-in-polygon test. */
export function pointInPolygon(p: Point, poly: Point[]): boolean {
  if (poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x,
      yi = poly[i].y;
    const xj = poly[j].x,
      yj = poly[j].y;
    const intersect = yi > p.y !== yj > p.y && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Collect SpaceZones from both dedicated `doc.spaces` and any `"space"` markups. */
export function allSpacesOf(spaces: SpaceZone[] | undefined, markups: Markup[]): SpaceZone[] {
  const out: SpaceZone[] = [...(spaces ?? [])];
  const have = new Set(out.map((s) => s.id));
  for (const m of markups) {
    if (m.type === "space" && m.points.length >= 3 && !have.has(m.id)) {
      out.push({
        id: m.id,
        name: m.text?.trim() || m.subject || m.label || "Space",
        page: m.page,
        points: m.points,
        color: m.fillColor || m.color || "#3b82f6",
      });
      have.add(m.id);
    }
  }
  return out;
}

/** Resolve the full hierarchical path for a space (e.g., "Level 1 > Kitchen"). */
export function spaceHierarchyPath(space: SpaceZone, allSpaces: SpaceZone[]): string {
  const byId = new Map(allSpaces.map((s) => [s.id, s]));
  const chain: string[] = [space.name];
  const seen = new Set<string>([space.id]);
  let cur: SpaceZone | undefined = space;
  while (cur?.parentId && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    const parent = byId.get(cur.parentId);
    if (!parent) break;
    chain.unshift(parent.name);
    cur = parent;
  }
  // If no explicit parentId, detect geometric nesting on the same page
  if (chain.length === 1) {
    const c = spaceCentroid(space.points);
    const myArea = polygonArea(space.points);
    const containers = allSpaces
      .filter((o) => o.id !== space.id && o.page === space.page && polygonArea(o.points) > myArea * 1.02 && pointInPolygon(c, o.points))
      .sort((a, b) => polygonArea(b.points) - polygonArea(a.points));
    for (const parent of containers) {
      chain.unshift(parent.name);
    }
  }
  return chain.join(" > ");
}

export function spaceCentroid(pts: Point[]): Point {
  if (!pts.length) return { x: 0, y: 0 };
  let sx = 0,
    sy = 0;
  for (const p of pts) {
    sx += p.x;
    sy += p.y;
  }
  return { x: sx / pts.length, y: sy / pts.length };
}

/** Find the most specific Space containing `pt` on `page`. */
export function spaceAtPoint(spaces: SpaceZone[], page: number, pt: Point): SpaceZone | undefined {
  let best: SpaceZone | undefined;
  let bestArea = Infinity;
  for (const sp of spaces) {
    if (sp.page !== page) continue;
    if (!pointInPolygon(pt, sp.points)) continue;
    const area = polygonArea(sp.points);
    if (area < bestArea) {
      best = sp;
      bestArea = area;
    }
  }
  return best;
}

/** Resolve the hierarchical Space name a markup sits inside (empty string if outside all Spaces). */
export function spaceForMarkup(m: Markup, spaces: SpaceZone[]): string {
  if (m.type === "space" || spaces.length === 0) return "";
  const bb = drawnBBox(m);
  const anchor: Point = { x: (bb.minX + bb.maxX) / 2, y: (bb.minY + bb.maxY) / 2 };
  const hit = spaceAtPoint(spaces, m.page, anchor) ?? (m.points[0] ? spaceAtPoint(spaces, m.page, m.points[0]) : undefined);
  return hit ? spaceHierarchyPath(hit, spaces) : "";
}
