/**
 * ISO 32000 AEC-compatible **Flags** model & pure helpers.
 *
 * Flags come in two distinct forms matching AEC PDF:
 *  - **Linked Flags** (`Markup` with `type: "flag"`): visible on the PDF page,
 *    tracked in the Markups List, and listed in the Flags panel. Their action
 *    is predefined (jump straight to the flag's position on its PDF page).
 *  - **Unlinked Flags** (`PdfFlag` in `doc.flags`): live solely in the Flags
 *    panel (not drawn on the PDF page and not in the Markups List), and carry
 *    an editable Action (Jump to Page, Jump to Space, Snapshot View, Hyperlink,
 *    or Open File).
 */
import type { FlagAction, FlagDirection, Markup, PdfFlag, Point, SpaceZone } from "../types";

export const DEFAULT_FLAG_COLOR = "#eab308";

export const FLAG_COLOR_PRESETS: { hex: string; name: string }[] = [
  { hex: "#eab308", name: "Gold" },
  { hex: "#ef4444", name: "Red" },
  { hex: "#f97316", name: "Orange" },
  { hex: "#22c55e", name: "Green" },
  { hex: "#0ea5e9", name: "Blue" },
  { hex: "#8b5cf6", name: "Purple" },
  { hex: "#ec4899", name: "Pink" },
  { hex: "#64748b", name: "Slate" },
];

/** Unified representation shown in the Flags panel (linked + unlinked). */
export interface UnifiedFlag {
  id: string;
  kind: "linked" | "unlinked";
  title: string;
  color: string;
  bold: boolean;
  italic: boolean;
  /** 0-based page index when linked (or when an unlinked action targets a page). */
  page?: number;
  /** Anchor point in view space for linked flags. */
  point?: Point;
  /** Direction on page for linked flags. */
  direction?: FlagDirection;
  /** Editable action (unlinked flags only). */
  action?: FlagAction;
  createdAt: number;
  modifiedAt: number;
}

/**
 * Compute the bounding box dimensions `(w, h)` of a Linked Flag markup in view
 * points, mirroring `annotate.rs` `flag_box_size` so Screen, Save, Flatten and
 * hit-testing stay in exact step.
 *
 * `points[0]` is the **top-left** of the bounding box; the flagpole base sits
 * at bottom-left (`x`, `y + h`) when `flagDirection !== "left"`, or bottom-right
 * (`x + w`, `y + h`) when `flagDirection === "left"`.
 */
export function flagBoxSize(
  m: Pick<Markup, "text" | "fontSize" | "width" | "height" | "bold">,
): { w: number; h: number; pennantH: number; poleH: number } {
  const fs = Math.max(8, Math.min(24, m.fontSize || 10));
  const title = (m.text || "").trim();
  const charW = fs * (m.bold ? 0.62 : 0.56);
  const pennantH = Math.max(18, fs * 1.75);
  const poleH = Math.max(26, pennantH + 10);
  const autoW = Math.max(44, Math.min(260, title.length * charW + 22));
  const w = Math.max(36, m.width ?? autoW);
  const h = Math.max(poleH, m.height ?? poleH);
  return { w, h, pennantH: Math.min(pennantH, h - 6), poleH: h };
}

/** Compute contrast ink (`#ffffff` or `#0f172a`) for text on a colored flag pennant. */
export function flagInkColor(bgHex: string): string {
  const h = bgHex.replace("#", "").trim();
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  if (full.length !== 6) return "#0f172a";
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return "#0f172a";
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.58 ? "#0f172a" : "#ffffff";
}

/** Merge Linked Flag markups (`type === "flag"`) and Unlinked Flags (`doc.flags`). */
export function listDocumentFlags(markups: Markup[], unlinked: PdfFlag[]): UnifiedFlag[] {
  const out: UnifiedFlag[] = [];
  for (const m of markups) {
    if (m.type !== "flag") continue;
    out.push({
      id: m.id,
      kind: "linked",
      title: m.text?.trim() || m.subject?.trim() || "Flag",
      color: m.color || DEFAULT_FLAG_COLOR,
      bold: !!m.bold,
      italic: !!m.italic,
      page: m.page,
      point: m.points[0],
      direction: m.flagDirection ?? "right",
      createdAt: m.createdAt,
      modifiedAt: m.modifiedAt,
    });
  }
  for (const f of unlinked) {
    out.push({
      id: f.id,
      kind: "unlinked",
      title: f.title.trim() || "Flag",
      color: f.color || DEFAULT_FLAG_COLOR,
      bold: !!f.bold,
      italic: !!f.italic,
      page: f.action?.kind === "page" || f.action?.kind === "view" ? f.action.page : undefined,
      action: f.action,
      createdAt: f.createdAt,
      modifiedAt: f.modifiedAt,
    });
  }
  out.sort((a, b) => a.createdAt - b.createdAt);
  return out;
}

/** Generate the next sequential default title ("Flag 1", "Flag 2", ...). */
export function nextFlagTitle(markups: Markup[], unlinked: PdfFlag[]): string {
  const existing = new Set(
    listDocumentFlags(markups, unlinked).map((f) => f.title.toLowerCase()),
  );
  let n = existing.size + 1;
  while (existing.has(`flag ${n}`)) n++;
  return `Flag ${n}`;
}

/** Human-readable summary of an unlinked flag's action (shown as subtitle in Flags panel). */
export function formatFlagAction(
  action: FlagAction | undefined,
  pageLabels: string[],
  spaces: SpaceZone[],
): string {
  if (!action || action.kind === "none") return "No action";
  const pageText = (p: number | undefined) => {
    if (p == null || p < 0) return "?";
    return pageLabels[p] ? `p. ${pageLabels[p]}` : `p. ${p + 1}`;
  };
  switch (action.kind) {
    case "page": {
      const z =
        action.fitMode === "fit-page"
          ? " · Fit Page"
          : action.fitMode === "fit-width"
            ? " · Fit Width"
            : action.fitMode === "actual"
              ? " · 100%"
              : action.zoom
                ? ` · ${Math.round(action.zoom * 100)}%`
                : "";
      return `Jump to ${pageText(action.page)}${z}`;
    }
    case "space": {
      const sp = spaces.find((s) => s.id === action.spaceId);
      return sp ? `Space: ${sp.name} (${pageText(sp.page)})` : "Space (missing)";
    }
    case "view":
      return `Snapshot View (${pageText(action.page)})`;
    case "url":
      return action.url?.trim() ? `URL: ${action.url.trim()}` : "Hyperlink (unset)";
    case "file": {
      const p = action.path?.trim() ?? "";
      if (!p) return "Open File (unset)";
      const base = p.split(/[\\/]/).pop() || p;
      return `Open: ${base}`;
    }
  }
}

/**
 * Repage Unlinked Flags whose `action` targets a page (`page` or `view`).
 * Flags whose target page was removed have their action cleared to `none`
 * (the flag itself stays in the panel rather than vanishing silently).
 */
export function repageFlags(flags: PdfFlag[], to: (page: number) => number | null): PdfFlag[] {
  return flags.map((f) => {
    const a = f.action;
    if (!a || (a.kind !== "page" && a.kind !== "view") || a.page == null) return f;
    const np = to(a.page);
    if (np === null) {
      return { ...f, action: { kind: "none" } };
    }
    if (np === a.page) return f;
    return { ...f, action: { ...a, page: np } };
  });
}

/**
 * Undo/redo counterpart to `repageFlags` across a page operation's `pageMap`,
 * restoring actions that were cleared when their target page was deleted.
 */
export function flagsAcross(
  live: PdfFlag[],
  snap: { pageMap?: (number | null)[]; flags?: PdfFlag[] },
  dir: "undo" | "redo",
): PdfFlag[] {
  const map = snap.pageMap ?? [];
  const prevById = dir === "undo" && snap.flags ? new Map(snap.flags.map((f) => [f.id, f])) : null;
  return live.map((f) => {
    const a = f.action;
    if (dir === "undo" && (!a || a.kind === "none") && prevById) {
      const orig = prevById.get(f.id);
      if (orig?.action && (orig.action.kind === "page" || orig.action.kind === "view") && orig.action.page != null && map[orig.action.page] === null) {
        return { ...f, action: orig.action };
      }
      return f;
    }
    if (!a || (a.kind !== "page" && a.kind !== "view") || a.page == null) return f;
    const p = dir === "undo" ? map.indexOf(a.page) : map[a.page];
    if (p === undefined) return f;
    if (p === null || p < 0) return { ...f, action: { kind: "none" } };
    return p === a.page ? f : { ...f, action: { ...a, page: p } };
  });
}

/**
 * AEC PDF spec: when a Space targeted by an Unlinked Flag's `Jump to Space`
 * action is deleted, automatically convert that action into a `Snapshot View`
 * pointing at the deleted Space's page and bounding box so the flag still jumps
 * to the exact same area!
 */
export function convertDeletedSpaceFlags(
  flags: PdfFlag[],
  remainingSpaces: SpaceZone[],
  previousSpaces: SpaceZone[],
): PdfFlag[] {
  const liveIds = new Set(remainingSpaces.map((s) => s.id));
  const prevById = new Map(previousSpaces.map((s) => [s.id, s]));
  let changed = false;
  const next = flags.map((f) => {
    if (f.action?.kind !== "space" || !f.action.spaceId) return f;
    if (liveIds.has(f.action.spaceId)) return f;
    const gone = prevById.get(f.action.spaceId);
    if (!gone || gone.points.length === 0) return f;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pt of gone.points) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
    changed = true;
    return {
      ...f,
      action: {
        kind: "view" as const,
        page: gone.page,
        rect: {
          x: minX,
          y: minY,
          w: Math.max(20, maxX - minX),
          h: Math.max(20, maxY - minY),
        },
      },
    };
  });
  return changed ? next : flags;
}
