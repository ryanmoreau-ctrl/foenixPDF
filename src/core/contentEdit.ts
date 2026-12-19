/**
 * Editing the page's own content from the frontend — the half of
 * `content_edit.rs` that lives on this side.
 *
 * Three jobs, and the first is the one that shapes everything else:
 *
 * 1. **Ask the engine what is under the cursor.** The item's identity is an
 *    ordinal the engine assigned, so the engine has to be the one that finds it.
 *    Hit-testing here against pdf.js's operator list would produce an index that
 *    means something different on the other side (see `content_edit.rs`). The
 *    query is bounded by a small rect around the pointer, which is what keeps it
 *    cheap on a sheet holding 44,480 path runs.
 * 2. **Convert coordinates.** The engine speaks PDF user space; the page speaks
 *    view space (points, top-left origin, y-down — the space markups live in).
 *    pdf.js's own viewport does both directions and gets `/Rotate` right, so no
 *    rotation maths appears anywhere in this feature.
 * 3. **Commit through `replaceBytes`**, so an edit to the content stream lands on
 *    the undo stack with the pre-edit bytes attached. Ctrl+Z has to restore the
 *    file, not just the markups — the change is *in* the page.
 */
import { contentItems, editContent, isTauri, type ContentEditOp, type RawContentItem } from "./commands";
import { docRegistry, docSource, useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { groupTextRuns, measureInField, type TextField } from "./contentText";
import { pageSpace, type PageSpace } from "./pageSpace";
import { uid } from "./id";
import type { ContentItem, ContentPath, ContentText } from "../types";

// Re-exported because this module's callers have always reached the page's
// coordinate spaces through here. They live in `pageSpace.ts` now: the region
// tools need them too, and having two features convert coordinates two ways is
// exactly how Snapshot came to take the wrong region.
export { pageSpace, type PageSpace };

/**
 * How far from the pointer to look, in points, when picking an item.
 *
 * A hairline has no area: a path drawn with `0 w` covers no pixels a point query
 * could land on, and CAD sheets are made of them. The query is therefore a small
 * box, and the engine returns everything that box touches.
 */
export const PICK_RADIUS_PT = 3;

/** Convert one engine item into the view-space form the UI draws with. */
function toViewItem(raw: RawContentItem, sp: PageSpace): ContentItem {
  const corners = (b: [number, number, number, number]) => {
    // a rotated page turns the user-space box into a rotated one; take the
    // extent of its mapped corners rather than assuming the axes survive
    const pts = [sp.toView(b[0], b[1]), sp.toView(b[2], b[1]), sp.toView(b[2], b[3]), sp.toView(b[0], b[3])];
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  };

  if (raw.kind === "path") {
    const item: ContentPath = {
      kind: "path",
      index: raw.index,
      subpaths: raw.subpaths.map((s) => ({ points: s.points.map(([x, y]) => sp.toView(x, y)), closed: s.closed })),
      bbox: corners(raw.bbox),
      clips: raw.clips,
      editable: raw.editable,
      note: raw.note ?? undefined,
    };
    return item;
  }
  // The engine sends vectors off the baseline; the viewport transform maps
  // points, so each is mapped as (origin + v) − origin. Doing it any other way
  // adds the page's own translation to a direction and the box lands off-sheet.
  const origin = sp.toView(raw.origin[0], raw.origin[1]);
  const end = sp.toView(raw.end[0], raw.end[1]);
  const vec = (v: [number, number]) => {
    const p = sp.toView(raw.origin[0] + v[0], raw.origin[1] + v[1]);
    return { x: p.x - origin.x, y: p.y - origin.y };
  };
  const up = vec(raw.up);
  const down = vec(raw.down);
  const em = vec(raw.em);
  const item: ContentText = {
    kind: "text",
    index: raw.index,
    text: raw.text,
    origin,
    end,
    up,
    down,
    bbox: corners(raw.bbox),
    // An empty run has no baseline to take a direction from, so it borrows one
    // from the ascent — which is still the right way up on a rotated page.
    angle:
      Math.hypot(end.x - origin.x, end.y - origin.y) > 1e-6
        ? Math.atan2(end.y - origin.y, end.x - origin.x)
        : Math.atan2(up.x, -up.y),
    width: Math.hypot(end.x - origin.x, end.y - origin.y),
    height: Math.hypot(up.x, up.y) + Math.hypot(down.x, down.y),
    emSize: Math.hypot(em.x, em.y),
    fontSize: raw.fontSize,
    fontRes: raw.fontRes,
    fontName: raw.fontName,
    bold: raw.bold,
    italic: raw.italic,
    serif: raw.serif,
    fixed: raw.fixed,
    color: raw.color,
    encoding: raw.encoding,
    editable: raw.editable,
    note: raw.note ?? undefined,
  };
  return item;
}

/** Square distance from a point to a segment — the metric a line is picked by. */
function segDist2(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2)) : 0;
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return dx * dx + dy * dy;
}

/** How far the pointer is from an item, in view-space points. */
function distanceTo(item: ContentItem, x: number, y: number): number {
  if (item.kind === "text") {
    const b = item.bbox;
    const dx = Math.max(b.x - x, 0, x - (b.x + b.w));
    const dy = Math.max(b.y - y, 0, y - (b.y + b.h));
    return Math.hypot(dx, dy);
  }
  // a path is picked by its edges, not its box: a diagonal must not be caught
  // by a click in the empty corner of the rectangle that bounds it
  let best = Infinity;
  for (const sub of item.subpaths) {
    const pts = sub.points;
    if (pts.length === 1) {
      best = Math.min(best, Math.hypot(pts[0].x - x, pts[0].y - y));
      continue;
    }
    for (let i = 0; i + 1 < pts.length; i++) {
      best = Math.min(best, Math.sqrt(segDist2(x, y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y)));
    }
    if (sub.closed && pts.length > 2) {
      const a = pts[pts.length - 1];
      const b = pts[0];
      best = Math.min(best, Math.sqrt(segDist2(x, y, a.x, a.y, b.x, b.y)));
    }
  }
  return best;
}

/**
 * The content item nearest `at` (view space), or null.
 *
 * Text wins ties against a path at the same distance: a label sitting on a
 * leader line is what the user meant to click, and the line is still reachable
 * by its far end.
 */
export async function pickContentItem(
  docId: string,
  page: number,
  at: { x: number; y: number },
  want: { text: boolean; paths: boolean },
  radiusPt = PICK_RADIUS_PT,
): Promise<ContentItem | null> {
  if (!isTauri || (!want.text && !want.paths)) return null;
  const sp = await pageSpace(docId, page);
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc || !sp) return null;

  // the query box is built in user space from the view-space pick box, so it is
  // still the right region on a rotated page
  const cs = [
    sp.toUser(at.x - radiusPt, at.y - radiusPt),
    sp.toUser(at.x + radiusPt, at.y - radiusPt),
    sp.toUser(at.x + radiusPt, at.y + radiusPt),
    sp.toUser(at.x - radiusPt, at.y + radiusPt),
  ];
  const rect: [number, number, number, number] = [
    Math.min(...cs.map((c) => c.x)),
    Math.min(...cs.map((c) => c.y)),
    Math.max(...cs.map((c) => c.x)),
    Math.max(...cs.map((c) => c.y)),
  ];

  const raw = await contentItems(docSource(doc), page, { rect, text: want.text, paths: want.paths });
  let best: ContentItem | null = null;
  let bestD = Infinity;
  for (const r of raw) {
    const item = toViewItem(r, sp);
    const d = distanceTo(item, at.x, at.y);
    if (d > radiusPt) continue;
    // strict `<` keeps the earlier item on a tie, and text is queried alongside
    // paths, so prefer it explicitly rather than relying on stream order
    if (d < bestD || (d === bestD && item.kind === "text")) {
      best = item;
      bestD = d;
    }
  }
  return best;
}

/**
 * Every text field on a page, cached.
 *
 * Text is listed **whole-page and up front** rather than one click at a time,
 * which is the opposite of how paths are handled and for a good reason: a page
 * holds tens of thousands of path runs and a few hundred text ones, and having
 * them all in hand is what lets the mode behave like a page of text boxes —
 * every run outlined, the one under the pointer lit, a caret in it on the first
 * click with no round trip to the engine in between.
 *
 * Keyed by document id, and every edit reopens the document under a new one, so
 * an entry is never stale: it belongs to bytes that cannot change.
 */
const fieldCache = new Map<string, Promise<TextField[]>>();

/**
 * Past this many runs the outlines are not drawn — one SVG rect per run stops
 * being free somewhere around here, and a sheet with this much text on it is a
 * table, not a drawing. Editing still works; only the outlines go.
 */
export const MAX_OUTLINED_FIELDS = 1500;

export async function textFields(docId: string, page: number): Promise<TextField[]> {
  const key = `${docId}|${page}`;
  const hit = fieldCache.get(key);
  if (hit) return hit;
  const job = (async () => {
    if (!isTauri) return [];
    const sp = await pageSpace(docId, page);
    const doc = useDocStore.getState().docs.find((d) => d.id === docId);
    if (!doc || !sp) return [];
    const raw = await contentItems(docSource(doc), page, { text: true, paths: false });
    const runs = raw.filter((r): r is Extract<RawContentItem, { kind: "text" }> => r.kind === "text").map((r) => toViewItem(r, sp) as ContentText);
    return groupTextRuns(runs);
  })();
  fieldCache.set(key, job);
  // a failed listing must not be remembered as "this page has no text"
  void job.catch(() => fieldCache.delete(key));
  // Every commit reopens the document under a new id, so a session of retyping
  // leaves an entry per keystroke-worth-of-edit behind. Insertion order is the
  // eviction order, and the entries being dropped name documents that no longer
  // exist.
  while (fieldCache.size > 12) {
    const oldest = fieldCache.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    fieldCache.delete(oldest);
  }
  return job;
}

/** Keys whose cached list is a replayed guess rather than the engine's answer. */
const seeded = new Set<string>();

/**
 * Replace a seeded list with the engine's own.
 *
 * Called after a text commit, where the cache holds the guess from
 * [`seedEditedFields`] — right about the words, close about the width. If the
 * document was listed for real in the meantime (the reopen races this) there is
 * nothing to replace and the listing is not repeated: on a dense sheet that is
 * the most expensive call this feature makes.
 */
export async function refreshTextFields(docId: string, page: number): Promise<TextField[]> {
  const key = `${docId}|${page}`;
  if (seeded.delete(key)) fieldCache.delete(key);
  return textFields(docId, page);
}

/**
 * The field list a text edit produces, without asking the engine for it.
 *
 * The engine's answer is authoritative and is fetched right after, but it costs
 * a full reparse of the file and the caret has to be back in the page before
 * then — the user is mid-sentence. So the edit is replayed onto the fields we
 * already have: the line keeps its origin, gains the text that was typed, and
 * its width is re-measured from the glyphs. Everything else on the page is
 * untouched, which is exactly what the rewrite did.
 */
export function seedEditedFields(docId: string, page: number, fields: TextField[], index: number, text: string) {
  const next = fields.flatMap((f) => {
    if (f.index !== index) return [f];
    // An emptied line is dropped by `groupTextRuns` on the engine re-listing too.
    if (!text.length) return [];
    // scaled by what the line measured before, so a font the web view does not
    // have still gives a box the width the page will draw
    const before = measureInField(f, f.text);
    const after = measureInField(f, text);
    const width = before > 0.01 && f.width > 0 ? (f.width * after) / before : after;
    const d = { x: Math.cos(f.angle), y: Math.sin(f.angle) };
    return [{
      ...f,
      text,
      // the line is one run now — the others were emptied to make room for it
      runs: [{ ...f.runs[0], text }],
      starts: [0],
      width,
      end: { x: f.origin.x + d.x * width, y: f.origin.y + d.y * width },
    }];
  });
  const key = `${docId}|${page}`;
  // Only if nothing has listed this document for real yet — the reopen races
  // this, and the engine's answer must not be replaced by the guess.
  if (!fieldCache.has(key)) {
    fieldCache.set(key, Promise.resolve(next));
    seeded.add(key);
  }
  return next;
}

/** Re-read one item by index — after an edit, to refresh the handles. */
export async function refetchContentItem(docId: string, page: number, index: number): Promise<ContentItem | null> {
  if (!isTauri) return null;
  const sp = await pageSpace(docId, page);
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc || !sp) return null;
  const raw = await contentItems(docSource(doc), page, { index });
  const hit = raw.find((r) => r.index === index);
  return hit ? toViewItem(hit, sp) : null;
}

/**
 * Apply one edit and swap the rewritten PDF in.
 *
 * Returns the new document id, because `replaceBytes` reopens under a fresh one
 * — the caller's `docId` is dead the moment this resolves, which is the trap
 * every other byte-level edit in this app has had to learn about.
 */
export async function applyContentEdit(docId: string, page: number, edit: ContentEditOp): Promise<string | null> {
  const app = useAppStore.getState();
  if (!isTauri) {
    app.setStatus("Editing page content needs the desktop app (the PDF engine is not available in the browser)");
    return null;
  }
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return null;

  try {
    // See `contentTools.eraseContent` — one key for the call and the reopen, so
    // the engine keeps the parse it just rewrote. A content edit is a content-only
    // rewrite by definition, so the reload skips rediscovering the document.
    const nextKey = uid();
    const bytes = await editContent(docSource(doc), page, edit, nextKey);
    const newId = await store.replaceBytes(
      docId,
      bytes,
      {
        markups: doc.markups,
        calibrations: doc.calibrations,
        bookmarks: doc.bookmarks,
        customColumns: doc.customColumns,
        layers: doc.layers,
        meta: doc.meta,
      },
      { engineKey: nextKey, contentOnly: true, changedPages: [page] },
    );
    return newId;
  } catch (e) {
    app.setStatus(`Content edit failed: ${e}`);
    return null;
  }
}

/** Convert a view-space drag delta to the user-space one the engine wants. */
export function deltaToUser(sp: PageSpace, from: { x: number; y: number }, to: { x: number; y: number }): { dx: number; dy: number } {
  const a = sp.toUser(from.x, from.y);
  const b = sp.toUser(to.x, to.y);
  return { dx: b.x - a.x, dy: b.y - a.y };
}

/** Flatten a path's anchors so a node can be named by one number. */
export function flatAnchors(item: ContentPath): { subpath: number; anchor: number; x: number; y: number }[] {
  const out: { subpath: number; anchor: number; x: number; y: number }[] = [];
  item.subpaths.forEach((s, si) => s.points.forEach((p, ai) => out.push({ subpath: si, anchor: ai, x: p.x, y: p.y })));
  return out;
}
