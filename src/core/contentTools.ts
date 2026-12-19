/**
 * Snapshot / Erase Content / Cut Content — the region tools that read or rewrite
 * the page's own content stream (as opposed to markups, which sit over it).
 *
 * All three drag out a rectangle in view space (page points, top-left origin)
 * and hand it to the Rust content-stream editor. Snapshot keeps what is inside
 * as vector/text; Erase removes it from the file; Cut does both.
 *
 * **The rectangle is converted to PDF user space here, with pdf.js's own
 * viewport** (`toUserRect`), and never by the engine. The engine used to do it
 * with `h - y` against the media height, which assumed the page's box starts at
 * the origin, that no `/CropBox` narrows it and that `/Rotate` is 0 — and on any
 * file where one of those does not hold, all three tools operated on a region
 * the user had not selected. Many CAD-exported PDFs use an origin-centred
 * `/MediaBox` such as `[-1191.97 -841.89 1191.97 841.89]`, so every capture off
 * them came from half a page away. See `core/pageSpace.ts`.
 */
import { eraseRegion, isTauri, snapshotRegion } from "./commands";
import { docRegistry, docSource, useDocStore, type OpenDoc } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { drawnBBox, pointsBBox, polyCrossesMarkup, polygonHasArea } from "./geometry";
import { onSharedClip, setOsStamp } from "./osClipboard";
import { pageSpace, toUserPolygon, toUserRect, userPolyBounds } from "./pageSpace";
import { uid } from "./id";
import { showAlert } from "./ask";
import type { Markup, Point } from "../types";
import { record } from "./perfProbe";
import { withLayout } from "./textLayout";

export type Region = { x0: number; y0: number; x1: number; y1: number };

const rectOf = (r: Region): [number, number, number, number] => [
  Math.min(r.x0, r.x1),
  Math.min(r.y0, r.y1),
  Math.max(r.x0, r.x1),
  Math.max(r.y0, r.y1),
];

/**
 * The dragged region in the space the engine works in.
 *
 * Fails loudly rather than falling back to the view-space rect: a fallback here
 * would be the old bug, silently, on exactly the files that need this most.
 */
async function engineRect(docId: string, page: number, region: Region): Promise<[number, number, number, number] | null> {
  const sp = await pageSpace(docId, page);
  if (!sp) {
    useAppStore.getState().setStatus("That page is not loaded yet — try again in a moment");
    return null;
  }
  const [x0, y0, x1, y1] = rectOf(region);
  return toUserRect(sp, { x0, y0, x1, y1 });
}

function bytesToDataUrl(bytes: Uint8Array | number[]): string {
  let bin = "";
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return `data:application/pdf;base64,${btoa(bin)}`;
}

/** The region tools, which drag out a rectangle over the page rather than draw. */
export const CONTENT_REGION_TOOLS: readonly string[] = ["snapshot", "erase-content", "cut-content"];

/** The captured region. It is a clipboard: it lives until something replaces it. */
export interface SnapshotClip {
  dataUrl: string;
  width: number;
  height: number;
  ops: number;
  /**
   * Top-left of the region it was captured from, in the source page's points.
   * This is what "paste in place" means for a capture: the same coordinates on
   * whatever page it is pasted onto, which is how a detail is carried across to
   * the matching spot on another sheet or another revision of the same one.
   */
  origin: { x: number; y: number };
  /** Page it came from, for the status line — the paste can go anywhere. */
  page: number;
}

/**
 * The held capture.
 *
 * Nothing empties this except another capture or an explicit discard —
 * *especially not leaving the tool*. Esc used to throw the capture away, which
 * meant the obvious way out of the Snapshot tool was also the way to lose what
 * you had just captured, and a Ctrl+V later on had nothing to paste.
 */
let clip: SnapshotClip | null = null;
export const snapshotClip = () => clip;
export function clearSnapshot(): void {
  clip = null;
}

/**
 * Which clipboard Ctrl+V should draw from. A capture and a markup copy are two
 * different clipboards; pasting follows whichever you filled most recently, the
 * way a single system clipboard behaves.
 */
let lastCopy: "markup" | "snapshot" = "markup";
export const lastCopyKind = () => lastCopy;
export function markMarkupCopy(): void {
  lastCopy = "markup";
}

// A capture made in another window, on its way to being pasted in this one.
onSharedClip("snapshot", (payload) => {
  clip = payload as SnapshotClip;
  lastCopy = "snapshot";
});

/**
 * Top-left corner for a box of `w`x`h` centred on `at`, kept on the sheet.
 *
 * Clamping matters because the paste follows the cursor: aim near an edge with
 * a big capture and an un-clamped placement puts most of it — sometimes all of
 * it — off the page, where it is invisible and awkward to drag back. A capture
 * larger than the page simply starts at the corner.
 */
function placeOrigin(doc: { pageSizes: { w: number; h: number }[]; pageRotations: number[] }, page: number, at: { x: number; y: number }, w: number, h: number) {
  const size = doc.pageSizes[page] ?? { w: 612, h: 792 };
  const rotated = Math.abs((doc.pageRotations[page] ?? 0) % 180) === 90;
  // markup coords live in the rotated view space, so the page box does too
  const pw = rotated ? size.h : size.w;
  const ph = rotated ? size.w : size.h;
  const clamp = (v: number, span: number, limit: number) => (span >= limit ? 0 : Math.min(Math.max(0, v), limit - span));
  return { x: clamp(at.x - w / 2, w, pw), y: clamp(at.y - h / 2, h, ph) };
}

/**
 * The markups a capture of `region` should include: on this page, on a visible
 * layer, and actually overlapping the region.
 *
 * Filtered here rather than in Rust because the geometry rules for "where is
 * this markup" already live on this side, in `drawnBBox` — and a capture that
 * shipped the whole page's markups would carry appearance streams for things
 * nowhere near it.
 */
function capturedMarkups(doc: OpenDoc, page: number, region: Region): Markup[] {
  if (!useAppStore.getState().preferences.snapshotIncludeMarkups) return [];
  const [x0, y0, x1, y1] = rectOf(region);
  return doc.markups.filter((m) => {
    if (m.page !== page) return false;
    if (doc.layers.find((l) => l.name === m.layer)?.visible === false) return false;
    const bb = drawnBBox(m);
    return !(bb.maxX < x0 || bb.minX > x1 || bb.maxY < y0 || bb.minY > y1);
  });
}

function capturedMarkupsInPolygon(doc: OpenDoc, page: number, polygon: Point[]): Markup[] {
  if (!useAppStore.getState().preferences.snapshotIncludeMarkups) return [];
  return doc.markups.filter((m) => {
    if (m.page !== page) return false;
    if (doc.layers.find((l) => l.name === m.layer)?.visible === false) return false;
    return polyCrossesMarkup(m, polygon);
  });
}

function requireTauri(): boolean {
  if (isTauri) return true;
  useAppStore.getState().setStatus("Content tools need the desktop app (the PDF engine is not available in the browser)");
  return false;
}

/** Shared capture implementation for rectangular and polygonal snapshots. */
async function runSnapshotCapture(
  doc: OpenDoc,
  page: number,
  rect: [number, number, number, number],
  polygon: [number, number][] | undefined,
  marks: Markup[],
  origin: { x: number; y: number },
): Promise<SnapshotClip | null> {
  const app = useAppStore.getState();
  const tSnap = performance.now();
  const out = await snapshotRegion(
    docSource(doc),
    page,
    rect,
    {
      // text boxes with the lines the screen broke them into, as a save sends them
      markups: withLayout(marks, doc.calibrations, app.preferences),
      calibrations: doc.calibrations,
      annotations: app.preferences.snapshotIncludeAnnotations,
    },
    polygon,
  );
  record("snapshot.engine", performance.now() - tSnap);
  if (out.ops === 0) {
    // An empty capture leaves any earlier capture alone rather than destroying it
    app.setStatus(
      clip ? "Nothing in that region — the previous snapshot is still on the clipboard" : "Nothing to capture in that region",
    );
    return null;
  }
  clip = { dataUrl: bytesToDataUrl(out.pdf), width: out.width, height: out.height, ops: out.ops, origin, page };
  lastCopy = "snapshot";
  // Take the OS clipboard too, or a stale copy from another program would look
  // newer than the capture and Ctrl+V would paste that instead. A capture ends
  // in a pointer event rather than a Ctrl+C, so ask for the copy event.
  setOsStamp(`[foenixPDF: snapshot of page ${page + 1} of ${doc.name}]`, true, { kind: "snapshot", payload: clip });
  const withMarks = marks.length ? `, incl. ${marks.length} markup${marks.length === 1 ? "" : "s"}` : "";
  app.setStatus(
    `Snapshot captured (${out.ops} objects, vector${withMarks}) — Ctrl+V pastes it, as often as you like; ` +
      "it stays on the clipboard until you capture again, even after leaving the tool",
  );
  return clip;
}

/**
 * Capture a rectangular region. This only ever *captures* — placing is a
 * separate, explicit paste, so repeated drags with the Snapshot tool keep
 * replacing the capture instead of stamping the previous one down.
 */
export async function captureSnapshot(docId: string, page: number, region: Region): Promise<SnapshotClip | null> {
  if (!requireTauri()) return null;
  const app = useAppStore.getState();
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return null;
  try {
    app.setStatus("Capturing snapshot…");
    const rect = await engineRect(docId, page, region);
    if (!rect) return null;
    const marks = capturedMarkups(doc, page, region);
    const [x0, y0] = rectOf(region);
    return await runSnapshotCapture(doc, page, rect, undefined, marks, { x: x0, y: y0 });
  } catch (e) {
    app.setStatus(`Snapshot failed: ${e}`);
    return null;
  }
}

/**
 * Capture everything encased inside a closed view-space polygon.
 *
 * The vertices are converted through `pageSpace` into PDF user space and handed
 * to the engine, which filters operators against the polygon and clips the
 * resulting snapshot PDF (`W* n`) to the polygon itself so corners outside it
 * stay transparent.
 */
export async function captureSnapshotPolygon(docId: string, page: number, points: Point[]): Promise<SnapshotClip | null> {
  if (!requireTauri()) return null;
  const app = useAppStore.getState();
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return null;
  if (!polygonHasArea(points)) {
    app.setStatus("Snapshot polygon has no area — click at least 3 points forming a closed shape");
    return null;
  }
  try {
    app.setStatus("Capturing snapshot…");
    const sp = await pageSpace(docId, page);
    if (!sp) {
      app.setStatus("That page is not loaded yet — try again in a moment");
      return null;
    }
    const userPoly = toUserPolygon(sp, points);
    const userRect = userPolyBounds(userPoly);
    const marks = capturedMarkupsInPolygon(doc, page, points);
    const bb = pointsBBox(points);
    return await runSnapshotCapture(doc, page, userRect, userPoly, marks, { x: bb.minX, y: bb.minY });
  } catch (e) {
    app.setStatus(`Snapshot failed: ${e}`);
    return null;
  }
}

/**
 * Place the held capture centred on `at` (page points), which is where the
 * cursor is for a Ctrl+V or a context-menu paste.
 *
 * Centred, not anchored top-left, because `docStore.pasteAt` centres a markup
 * paste on the cursor and both are bound to Ctrl+V — anchoring the corner meant
 * the same keystroke put the thing somewhere else depending on which of the two
 * clipboards it came from, and a large capture landed well off to the
 * bottom-right of the point being aimed at.
 */
export function placeSnapshot(docId: string, page: number, at: { x: number; y: number }): void {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!clip || !doc) return;
  dropSnapshot(docId, page, placeOrigin(doc, page, at, clip.width, clip.height), "at its original size");
}

/**
 * Place the held capture at the coordinates it was captured from — the same spot
 * on whatever page it is pasted onto.
 *
 * Deliberately **not** clamped onto the sheet, unlike the cursor paste: exact
 * coordinates are the entire contract here, and silently nudging a capture onto
 * a smaller page would break the one thing this is for — carrying a detail
 * across to the matching position on another sheet or another revision.
 */
export function placeSnapshotInPlace(docId: string, page: number): void {
  if (!clip) return;
  dropSnapshot(docId, page, { x: clip.origin.x, y: clip.origin.y }, `in place, from page ${clip.page + 1}`);
}

/** Build and add the markup. `where` is the top-left corner, already decided. */
function dropSnapshot(docId: string, page: number, where: { x: number; y: number }, how: string): void {
  if (!clip) return;
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc) return;
  const m: Markup = {
    id: uid(),
    type: "snapshot",
    page,
    points: [where],
    // pasted at its original size, as a snapshot should be
    width: clip.width,
    height: clip.height,
    imageData: clip.dataUrl,
    subject: "Snapshot",
    author: useAppStore.getState().preferences.author || "User", // same fallback as createMarkup
    createdAt: Date.now(),
    modifiedAt: Date.now(),
    color: "#2563eb",
    fillColor: "",
    opacity: 1,
    lineWidth: 0,
    lineStyle: "solid",
    fontSize: 12,
    fontFamily: "Helvetica",
    bold: false,
    italic: false,
    align: "left",
    rotation: 0,
    layer: doc.layers[0]?.name ?? "Default",
    status: "",
    locked: false,
    label: store.nextLabel(docId, "snapshot"),
    custom: {},
    arrowStart: false,
    arrowEnd: false,
  };
  store.addMarkup(docId, m);
  store.setSelection([m.id]);
  const app = useAppStore.getState();
  // Drop back to Select so the thing just pasted can be dragged straight away —
  // with a region tool still armed the first drag over it would start capturing
  // another region instead of moving it.
  if (CONTENT_REGION_TOOLS.includes(app.tool)) app.setTool("select");
  app.setStatus(
    `Snapshot pasted ${how} (${Math.round(clip.width)}×${Math.round(clip.height)} pt) — ` +
      "drag it anywhere inside its box to move it, or the handles to resize",
  );
}

/**
 * Erase Content. The operators are removed from the file, not hidden; the undo
 * step `replaceBytes` records is what brings them back.
 */
export async function eraseContent(docId: string, page: number, region: Region): Promise<boolean> {
  if (!requireTauri()) return false;
  const app = useAppStore.getState();
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  const reg = docRegistry.get(docId);
  if (!doc || !reg) return false;
  try {
    app.setStatus("Erasing content…");
    const rect = await engineRect(docId, page, region);
    if (!rect) return false;
    // The key the rewritten document will be opened under, minted here so the
    // engine can hold on to the parse it just produced instead of re-reading the
    // file for the next erase. Both halves have to agree, so one value is used
    // for the call and the reopen.
    const nextKey = uid();
    let t = performance.now();
    const bytes = await eraseRegion(docSource(doc), page, rect, nextKey);
    record("erase.engine", performance.now() - t);
    t = performance.now();
    await reloadWithBytes(docId, bytes, nextKey, page);
    record("erase.reload", performance.now() - t);
    app.setStatus("Content erased — only what was inside the region, and removed from the PDF, not hidden");
    return true;
  } catch (e) {
    app.setStatus(`Erase failed: ${e}`);
    void showAlert("Erase failed", String(e));
    return false;
  }
}

/** Cut Content: capture the region, then erase it. */
export async function cutContent(docId: string, page: number, region: Region): Promise<boolean> {
  const snap = await captureSnapshot(docId, page, region);
  if (!snap) return false;
  const ok = await eraseContent(docId, page, region);
  if (ok) useAppStore.getState().setStatus(`Cut ${snap.ops} objects — click to place them somewhere else`);
  return ok;
}

/**
 * Swap in a rewritten PDF, keeping the markups. Mirrors the thumbnail panel's
 * reload: a new document id, and `bytesDiverged` so later engine calls read the
 * in-memory bytes rather than the now-stale file.
 *
 * `contentOnly` is safe to claim here and worth a lot. An erase rewrites one
 * page's operator stream and touches nothing else, so the reload has no need to
 * re-measure every page, re-walk the outline or re-read the embedded markup
 * layer — on a 296-page set that rediscovery was most of the wait, and none of
 * it could have come back different.
 */
async function reloadWithBytes(docId: string, bytes: ArrayBuffer, engineKey?: string, page?: number): Promise<void> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc) return;
  // replaceBytes carries the undo history over and records the outgoing bytes,
  // so an erase or cut is undoable like any other edit
  await store.replaceBytes(
    docId,
    bytes,
    {
      markups: doc.markups,
      calibrations: doc.calibrations,
      customColumns: doc.customColumns,
      layers: doc.layers,
    },
    { engineKey, contentOnly: true, changedPages: page === undefined ? undefined : [page] },
  );
}
