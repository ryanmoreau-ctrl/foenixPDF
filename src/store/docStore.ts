import { create } from "zustand";
import type { PDFDocumentProxy } from "../core/pdfjs";
import { loadPdf, getOutline, resolveDestPage, closingPdf } from "../core/pdfjs";
import {
  checkPdfSecurity,
  extractFoenixData,
  hydratePdfFile,
  importExternalAnnots,
  isTauri,
  openPdfFast,
  readFileBytes,
  readFormFields,
  releaseDoc,
  stripImportedAnnots,
  stripMarkupAnnots,
  unlockPdf,
  vaultOpenDoc,
  vaultRelease,
  vaultSnapshotDoc,
  type DocSource,
} from "../core/commands";
import { askText } from "../core/ask";
import { computeLegendRows } from "../core/legend";
import {
  alignMarkups,
  centerMarkupsInDocument,
  distributeMarkups,
  matchMarkupSize,
  reorderMarkups,
  type AlignMode,
  type DistributeAxis,
  type MatchSizeMode,
  type OrderOp,
} from "../core/arrange";
import { clearContentSnapCache } from "../core/snapContent";
import { resolveRenderBackend } from "../core/glCompositor";
import { setTileSharpening } from "../core/tileCache";
import { clearPhotoQuadsCache } from "../core/workspaceDarkPhotos";
import { carryTiles, invalidateDoc, markPagesStale } from "../core/tileCache";
import {
  nativeClose,
  nativeDocInfo,
  nativeFor,
  nativeGetBytes,
  nativeOpen,
  registerNativeOpen,
  updateNativeDocInfo,
  useJsRenderer,
  type NativeBookmark,
  type NativeDocInfo,
} from "../core/nativeRender";
import { onSharedClip, setOsStamp } from "../core/osClipboard";
import { useAppStore } from "./appStore";
import { appearanceOf } from "../core/appearance";
import { TOOL_LABELS } from "../core/toolbars";
import type {
  BookmarkNode,
  Calibration,
  CustomColumnDef,
  DocMeta,
  Markup,
  PageGuide,
  PdfFlag,
  PdfFormField,
  Point,
  QuantityLinkBinding,
  SavePayload,
  SpaceZone,
  StatusSet,
  ViewMode,
} from "../types";
import { uid } from "../core/id";
import { withLayout } from "../core/textLayout";
import { ALT_KEY, canGroupSelection, cleanOrphanGroups, remapGroupIds } from "../core/groups";
import { flagsAcross, guidesAcross, spacesAcross } from "../core/repage";
import { convertDeletedSpaceFlags } from "../core/flags";
import { allSpacesOf } from "../core/spaces";
import type { StampEditSession } from "../core/stampEditor";

export interface MarkupLayer {
  name: string;
  visible: boolean;
  locked: boolean;
}

export interface OpenDoc {
  id: string;
  name: string;
  /**
   * The key the PDF engine holds this document's parse under, so a content tool
   * can name it instead of shipping the file. Minted per document *instance*: a
   * rewrite opens under a new one, which is what keeps a key naming exactly one
   * set of bytes. See `src-tauri/src/doccache.rs`.
   */
  engineKey: string;
  path?: string;
  numPages: number;
  pageSizes: { w: number; h: number }[]; // PDF points (unrotated)
  pageRotations: number[];
  pageLabels: string[];
  currentPage: number; // 0-based
  zoom: number; // 1 = 100%
  fitMode: "custom" | "fit-page" | "fit-width";
  viewMode: ViewMode;
  markups: Markup[];
  calibrations: Calibration[];
  bookmarks: BookmarkNode[];
  layers: MarkupLayer[];
  customColumns: string[];
  customColumnDefs: CustomColumnDef[];
  spaces: SpaceZone[];
  importedAnnotNms: string[];
  statusSets?: StatusSet[];
  quantityLinks: QuantityLinkBinding[];
  formFields: PdfFormField[];
  flags: PdfFlag[];
  guides: PageGuide[];
  meta: DocMeta;
  dirty: boolean;
  /**
   * The in-memory PDF no longer matches the file at `path` — a page operation
   * (paste/reorder/insert/delete/rotate/crop) rewrote it. Set by the op that
   * rewrote it, cleared by a save. See `docSource`.
   */
  bytesDiverged?: boolean;
  /** Present when this tab is an active Bluebeam-style Visual Stamp Editor session. */
  stampEdit?: StampEditSession;
  ocrText: Record<number, string>;
  scrollTop: number; // viewport scroll restore
}

/** Non-reactive registry of heavy objects (with lazy `bytes` and lazy `pdf.js` boot). */
export interface DocRegistryEntry {
  pdf: PDFDocumentProxy | null;
  bytes: ArrayBuffer | null;
  numPages: number;
  /** Lazily fetch raw PDF bytes from Rust RAM (`render_get_bytes`) when opened disk-direct. */
  getBytes: () => Promise<ArrayBuffer>;
  /** Lazily boot `pdf.js` ONLY if a fallback or legacy feature actually needs it. */
  getPdf: () => Promise<PDFDocumentProxy>;
}

export const docRegistry = new Map<string, DocRegistryEntry>();

/**
 * In-flight background hydration promises for documents opened via `openPdfFast`.
 * Save / byte-rewrite / tab-move await this so XMP markups, external annotations,
 * form fields, and `DocCache` are guaranteed complete before mutating or saving.
 */
const pendingHydrations = new Map<string, Promise<void>>();
export async function awaitHydration(docId: string): Promise<void> {
  const p = pendingHydrations.get(docId);
  if (p) await p;
}

function createRegistryEntry(
  id: string,
  numPages: number,
  initialBytes: ArrayBuffer | null,
  initialPdf: PDFDocumentProxy | null,
): DocRegistryEntry {
  let bytesPromise: Promise<ArrayBuffer> | null = null;
  let pdfPromise: Promise<PDFDocumentProxy> | null = null;
  const entry: DocRegistryEntry = {
    pdf: initialPdf,
    bytes: initialBytes,
    numPages,
    getBytes() {
      if (entry.bytes) return Promise.resolve(entry.bytes);
      if (!bytesPromise) {
        bytesPromise = nativeGetBytes(id).then((buf) => {
          entry.bytes = buf;
          return buf;
        });
      }
      return bytesPromise;
    },
    getPdf() {
      if (entry.pdf) return Promise.resolve(entry.pdf);
      if (!pdfPromise) {
        pdfPromise = entry
          .getBytes()
          .then((buf) => loadPdf(buf))
          .then((pdf) => {
            entry.pdf = pdf;
            return pdf;
          });
      }
      return pdfPromise;
    },
  };
  return entry;
}

/**
 * New document id -> the id it replaced, for byte-level reopens (`replaceBytes`,
 * `restoreSnapshot`). The viewport asks this to tell "the same document,
 * edited" — keep the zoom and scroll — from "a different document" — restore
 * that one's own view, or fit a new one.
 */
const replacedFrom = new Map<string, string>();
export const replacementOf = (id: string): string | undefined => replacedFrom.get(id);

/**
 * Where the PDF engine should read this document from.
 *
 * Reading by path is far cheaper than shipping megabytes over IPC, but it is
 * only correct while the file still matches what is open. Once a page
 * operation has rewritten the document in memory, the path points at a stale
 * PDF — a reorder computed against 7 in-memory pages would be applied to the 6
 * on disk, and a save would write the old page set back out. After that, only
 * the registry bytes will do.
 */
export function docSource(doc: OpenDoc): DocSource {
  if (!doc.bytesDiverged && doc.path) return { path: doc.path, memKey: doc.id };
  // `engineKey` rides along only on this branch, and deliberately so: it is the
  // branch where the alternative is shipping the whole file over IPC as a JSON
  // number array (see `commands.withSource`), and the branch above is the one
  // where the file on disk — not the engine's parse — is the truth, because a
  // save writes the markup layer into it that the parse knows nothing about.
  return { key: doc.engineKey, memKey: doc.id, bytes: docRegistry.get(doc.id)?.bytes ?? undefined };
}

/**
 * Everything a **content-only** rewrite cannot have changed, carried across the
 * reload rather than derived from the new bytes all over again.
 *
 * Erase, Cut and the content editor rewrite one page's operators. The page
 * count, every page's size and rotation, the labels, the outline and the
 * embedded foenix layer are all untouched — but reopening rediscovered all of
 * them, and on a 296-page set that is 296 sequential `getPage` round trips, a
 * full outline walk, and *another* whole-file IPC upload for
 * `extract_foenix_data`. All of it to redraw one rectangle.
 */
export type DocCarry = Pick<
  OpenDoc,
  | "pageSizes"
  | "pageRotations"
  | "pageLabels"
  | "bookmarks"
  | "meta"
  | "markups"
  | "calibrations"
  | "layers"
  | "customColumns"
  | "customColumnDefs"
  | "spaces"
  | "importedAnnotNms"
  | "statusSets"
  | "quantityLinks"
  | "formFields"
  | "flags"
  | "guides"
>;

/** Optional wiring for a reload that is standing in for an edit, not a fresh open. */
export interface OpenOpts {
  /** Key to open under, when the engine is already holding this exact parse. */
  engineKey?: string;
  /** Skip rediscovery — only valid when nothing but page content changed. */
  carry?: DocCarry;
  /**
   * Take over this document's rendered tiles (see `tileCache.carryTiles`), the
   * listed pages — or all, when absent — as stand-ins to be re-rendered.
   * Only with `carry`: the page geometry must be unchanged.
   */
  tilesFrom?: { docId: string; changedPages?: number[] };
  /**
   * The bytes are an *edit* of the file at `path`, not the file itself, so
   * nothing may be read back from `path` — it holds the version before the edit.
   */
  edited?: boolean;
  /** The document these bytes are an edit of — see `replacementOf`. */
  replaces?: string;
  /** The page to open on, for a document arriving from another window. */
  currentPage?: number;
}

/**
 * One undoable step.
 *
 * `bytes` is present only for steps that rewrote the PDF itself — flatten, erase
 * or cut content, page operations. Undoing one of those has to put the file back
 * as well as the markups: restoring the markup alone leaves it sitting on top of
 * paint that is still in the content stream, and it draws twice.
 */
export interface Snapshot {
  markups: Markup[];
  /** Browser-dev / pdf.js-only fallback byte buffer. Desktop holds snapshots in Rust `vaultId` (0 JS heap). */
  bytes?: ArrayBuffer;
  /** Process-wide Rust `Arc<Vec<u8>>` vault handle (`vault.rs`). Zero JS heap, zero IPC copy! */
  vaultId?: string;
  /**
   * The page scales, only on a byte step that moved them — a page operation
   * re-pages them with the markups. Undoing it without them brings the old pages
   * back with the scales still shifted onto the wrong sheets. Absent, the scales
   * are left as they are, so a scale set after a flatten survives undoing it.
   */
  calibrations?: Calibration[];
  /**
   * On a page operation: where each page of the snapshot's document went in
   * the next one (old index → new, `null` for a deleted page). Undo and redo
   * carry the scales *as they are now* across it (`scalesAcross`) instead of
   * putting `calibrations` back wholesale — scales are not undo steps, so a
   * scale set after the page op used to vanish when the op was undone.
   */
  pageMap?: (number | null)[];
  /**
   * On a page operation: the user's bookmarks before it. Like the scales, they
   * are not undo steps — undo and redo carry the live ones across `pageMap`
   * (`bookmarksAcross`) — but undoing a delete needs the ones that went with
   * its pages.
   */
  bookmarks?: BookmarkNode[];
  /** On a page operation: Space zones before it (restored across `pageMap` on undo/redo). */
  spaces?: SpaceZone[];
  /** On a page operation: Unlinked Flags before it (restored across `pageMap` on undo/redo). */
  flags?: PdfFlag[];
  /** On a page operation: ruler guides before it (restored across `pageMap` on undo/redo). */
  guides?: PageGuide[];
  /** On a page operation: custom page labels before it. */
  pageLabels?: string[];
}

/**
 * The user's bookmarks after a page operation: each pointing where its page
 * went. One on a deleted page goes with it — unless bookmarks under it stay,
 * when it is kept as a heading pointing nowhere (-1). The file's own outline is
 * not in here; it is read again from the rewritten bytes.
 */
export function repageBookmarks(nodes: BookmarkNode[], to: (page: number) => number | null): BookmarkNode[] {
  const out: BookmarkNode[] = [];
  for (const b of nodes) {
    const children = repageBookmarks(b.children, to);
    const p = b.page < 0 ? b.page : to(b.page);
    if (p === null && !children.length) continue;
    out.push({ ...b, page: p ?? -1, children });
  }
  return out;
}

/**
 * The user's bookmarks after undoing (or redoing) a page operation: the live
 * ones moved back (or forward) through `snap.pageMap`, and — undoing — the ones
 * the operation took away put back where they were.
 */
function bookmarksAcross(live: BookmarkNode[], snap: Snapshot, dir: "undo" | "redo"): BookmarkNode[] {
  const map = snap.pageMap ?? [];
  const moved = repageBookmarks(live, (p) => {
    if (dir === "redo") return p < map.length ? map[p] : p;
    const i = map.indexOf(p);
    return i < 0 ? null : i;
  });
  return dir === "undo" && snap.bookmarks ? putBack(moved, snap.bookmarks) : moved;
}

/** `was`'s bookmarks missing from `live` restored at their old place in the tree. */
function putBack(live: BookmarkNode[], was: BookmarkNode[]): BookmarkNode[] {
  const have = new Set<string>();
  const note = (ns: BookmarkNode[]) => ns.forEach((b) => (have.add(b.id), note(b.children)));
  note(live);
  // a restored subtree leaves out anything the user has since put elsewhere
  const fresh = (b: BookmarkNode): BookmarkNode => ({ ...b, children: b.children.filter((c) => !have.has(c.id)).map(fresh) });
  const merge = (into: BookmarkNode[], from: BookmarkNode[]): BookmarkNode[] => {
    const out = [...into];
    from.forEach((b, i) => {
      const at = out.findIndex((o) => o.id === b.id);
      if (at >= 0) {
        const o = out[at];
        // a heading left pointing nowhere gets its page back
        out[at] = { ...o, page: o.page < 0 && b.page >= 0 ? b.page : o.page, children: merge(o.children, b.children) };
      } else if (!have.has(b.id)) {
        out.splice(Math.min(i, out.length), 0, fresh(b));
      }
    });
    return out;
  };
  return merge(live, was);
}

/**
 * The page scales after undoing (or redoing) a page operation: the live ones
 * moved back (or forward) through `snap.pageMap`, plus — undoing — the ones the
 * operation took away with the pages it deleted. Document-wide scales stay.
 */
export function scalesAcross(live: Calibration[], snap: Snapshot, dir: "undo" | "redo"): Calibration[] {
  const map = snap.pageMap ?? [];
  const out: Calibration[] = [];
  for (const c of live) {
    if (c.page < 0) {
      out.push(c);
      continue;
    }
    // undo: the page that became this one; redo: where this one goes
    const p = dir === "undo" ? map.indexOf(c.page) : map[c.page];
    if (p === undefined) out.push(c); // past the map: leave it
    else if (p !== null && p >= 0) out.push(p === c.page ? c : { ...c, page: p });
    // else: the page is not in the document being restored
  }
  if (dir === "undo") {
    for (const c of snap.calibrations ?? []) {
      if (c.page >= 0 && map[c.page] === null && !out.some((o) => o.id === c.id)) out.push(c);
    }
  } else {
    // Redo of paste/duplicate: restore calibrations that lived on brand-new inserted pages.
    const mappedTargets = new Set<number>();
    for (const t of map) if (t !== null && t >= 0) mappedTargets.add(t);
    for (const c of snap.calibrations ?? []) {
      if (c.page >= 0 && !mappedTargets.has(c.page) && !out.some((o) => o.id === c.id)) out.push(c);
    }
  }
  return out;
}

export interface DocHistory {
  past: Snapshot[];
  future: Snapshot[];
}

/** Steps kept per document. */
const MAX_UNDO = 100;

/**
 * How many *byte* snapshots to hold. Each is a whole copy of the PDF — a few MB
 * for a drawing set — so they cannot be kept for all hundred steps.
 *
 * When the limit is passed the history is **truncated**, not thinned: a step
 * older than a byte snapshot can only be reached by first undoing that byte
 * step, so dropping the bytes but keeping the steps behind them would leave undo
 * able to walk into a state it cannot actually reconstruct.
 */
const MAX_BYTE_SNAPSHOTS = 3;
/** Desktop vault snapshots hold ref-counted `Arc<Vec<u8>>` in Rust RAM (0 JS heap), so we can safely keep more steps. */
const MAX_VAULT_SNAPSHOTS = 10;

function collectVaultIds(snaps: Snapshot[]): string[] {
  const out: string[] = [];
  for (const s of snaps) if (s.vaultId) out.push(s.vaultId);
  return out;
}

function releaseSnapshotVaults(snaps: Snapshot[]): void {
  const ids = collectVaultIds(snaps);
  if (ids.length) void vaultRelease(ids).catch(() => void 0);
}

function trimHistory(past: Snapshot[]): Snapshot[] {
  const byteAt: number[] = [];
  const vaultAt: number[] = [];
  past.forEach((e, i) => {
    if (e.bytes) byteAt.push(i);
    if (e.vaultId) vaultAt.push(i);
  });
  const cutBytes = byteAt.length > MAX_BYTE_SNAPSHOTS ? byteAt[byteAt.length - MAX_BYTE_SNAPSHOTS - 1] + 1 : 0;
  const cutVault = vaultAt.length > MAX_VAULT_SNAPSHOTS ? vaultAt[vaultAt.length - MAX_VAULT_SNAPSHOTS - 1] + 1 : 0;
  const cutLen = Math.max(0, past.length - MAX_UNDO);
  const cut = Math.max(cutBytes, cutVault, cutLen);
  if (cut > 0) releaseSnapshotVaults(past.slice(0, cut));
  return past.slice(cut);
}

interface DocStore {
  docs: OpenDoc[];
  activeId: string | null;
  selection: string[]; // markup ids in active doc
  histories: Record<string, DocHistory>;

  /** `viewMode` overrides the preference — pass the outgoing doc's mode when reloading one. */
  openDocument: (name: string, bytes: ArrayBuffer, path?: string, viewMode?: ViewMode, opts?: OpenOpts) => Promise<string>;
  /** Disk-direct zero-copy PDF open (reads & parses once in Rust, 0 PDF bytes sent to JS). */
  openDocumentFromPath: (path: string, viewMode?: ViewMode) => Promise<string>;
  /** Zero-copy open directly from a Rust `DocVault` handle (0 PDF bytes cross IPC). */
  openDocumentFromVault: (name: string, vaultId: string, path?: string, viewMode?: ViewMode, opts?: OpenOpts) => Promise<string>;
  closeDocument: (id: string, opts?: { keepVaultSnapshots?: boolean }) => void;
  setActive: (id: string) => void;
  reorderTabs: (from: number, to: number) => void;
  updateDoc: (id: string, patch: Partial<OpenDoc>) => void;

  active: () => OpenDoc | undefined;

  // markup ops (all push undo)
  commit: (docId: string, next: Markup[]) => void;
  addMarkup: (docId: string, m: Markup) => void;
  updateMarkup: (docId: string, id: string, patch: Partial<Markup>, withUndo?: boolean) => void;
  updateMarkups: (docId: string, ids: string[], fn: (m: Markup) => Markup, withUndo?: boolean) => void;
  deleteMarkups: (docId: string, ids: string[]) => void;
  /** Push `before` onto the undo stack (markups were already mutated via no-undo updates during a drag gesture). */
  commitGesture: (docId: string, before: Markup[]) => void;
  /**
   * Swap in a rewritten PDF, keeping the document's identity from the user's
   * point of view: its undo history comes across, and the step is itself
   * undoable because the outgoing bytes are captured first.
   *
   * Every operation that rewrites the file goes through here — flatten, erase
   * and cut content, page operations. Reopening by hand instead loses the
   * history, because the document comes back under a new id and
   * `closeDocument` takes the old one's history with it.
   */
  replaceBytes: (
    docId: string,
    bytes: ArrayBuffer,
    patch: Partial<OpenDoc>,
    opts?: {
      /** Key the engine is already holding these exact bytes under. */
      engineKey?: string;
      /** Only one page's content changed — skip rediscovering the rest. */
      contentOnly?: boolean;
      /** With `contentOnly`: the pages whose content changed, so the others keep their rendered tiles as-is. */
      changedPages?: number[];
      /** A page operation: where each page went (`Snapshot.pageMap`). */
      pageMap?: (number | null)[];
    },
  ) => Promise<string>;
  /** Move to a stored snapshot, reloading the PDF. Internal to undo/redo. */
  restoreSnapshot: (docId: string, snap: Snapshot, dir: "undo" | "redo") => Promise<void>;
  undo: (docId: string) => void;
  redo: (docId: string) => void;

  setSelection: (ids: string[]) => void;

  copySelection: () => void;
  cutSelection: () => void;
  /** Paste so the clipboard's bounding box is centred on `at` (page coords). */
  pasteAt: (page: number, at: Point) => void;
  /** Paste at the coordinates the markups were copied from, onto the current page. */
  pasteInPlace: () => void;
  /** Paste in place on every page in `pages` (0-based). */
  pasteToPages: (pages: number[]) => number;
  /** True when there is something on the clipboard. */
  hasClipboard: () => boolean;
  paste: () => void;
  duplicateSelection: (dx?: number, dy?: number) => void;
  groupSelection: () => void;
  ungroupSelection: () => void;
  alignSelection: (mode: AlignMode) => void;
  centerSelectionInDocument: () => void;
  distributeSelection: (axis: DistributeAxis) => void;
  matchSelectionSize: (mode: MatchSizeMode) => void;
  reorderSelection: (op: OrderOp) => void;

  nextLabel: (docId: string, type: string) => string;

  // Unlinked Flag ops (Flags panel)
  addFlag: (docId: string, flag: PdfFlag) => void;
  updateFlag: (docId: string, id: string, patch: Partial<PdfFlag>) => void;
  deleteFlag: (docId: string, id: string) => void;

  /** Whole pages copied from a thumbnail, ready to paste into any open doc. */
  pageClipboard: PageClipboard | null;
  copyPages: (docId: string, pages: number[], vaultId?: string) => void;
}

/**
 * A page copy carries either a zero-copy Rust `vaultId` (desktop) or detached
 * `bytes` (browser fallback), because the pages are spliced by the PDF engine
 * rather than reconstructed.
 */
export interface PageClipboard {
  docName: string;
  pages: number[];
  bytes?: ArrayBuffer;
  vaultId?: string;
  markups: Markup[];
  /** Custom page labels for the copied pages (same length as `pages`), when set. */
  pageLabels?: string[];
  /** Page-specific calibrations for the copied pages, re-indexed to `0..pages.length-1`. */
  calibrations?: Calibration[];
}

let clipboard: Markup[] = [];
let pasteCount = 0;

// Markups copied in another window, on their way to being pasted in this one.
// Awaited, so that the paste this is for sees them as the most recent copy.
onSharedClip("markups", async (payload) => {
  clipboard = payload as Markup[];
  pasteCount = 0;
  (await import("../core/contentTools")).markMarkupCopy();
});

/**
 * What another program gets when markups are copied here and pasted there — and,
 * because it is what marks the OS clipboard as ours, what tells Ctrl+V later on
 * that nothing has been copied since (see `core/osClipboard.ts`). The markups'
 * own text is the useful rendering; shapes that carry none are described instead
 * so the stamp is never empty.
 */
function clipboardStamp(markups: Markup[]): string {
  const text = markups
    .map((m) => (m.text ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
  if (text) return text;
  const kinds = [...new Set(markups.map((m) => m.type))].join(", ");
  return `[foenixPDF: ${markups.length} markup${markups.length === 1 ? "" : "s"} — ${kinds}]`;
}

/**
 * Clone the clipboard, shifted by (dx, dy). `page` of null keeps each markup on
 * the page it was copied from. Group ids are remapped consistently so a copied
 * group stays a single group rather than merging with the original.
 */
function cloneClipboard(page: number | null, dx: number, dy: number, numPages: number): Markup[] {
  const groupIds = remapGroupIds(clipboard, uid);
  const now = Date.now();
  return clipboard.map((m, i) => ({
    ...m,
    id: uid(),
    page: Math.max(0, Math.min(page ?? m.page, numPages - 1)),
    points: m.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
    ...(m.leaders ? { leaders: m.leaders.map((l) => l.map((p) => ({ x: p.x + dx, y: p.y + dy }))) } : {}),
    ...(m.cutouts ? { cutouts: m.cutouts.map((h) => h.map((p) => ({ x: p.x + dx, y: p.y + dy }))) } : {}),
    ...(m.curves
      ? {
          curves: Object.fromEntries(
            Object.entries(m.curves).map(([k, p]) => [k, { x: p.x + dx, y: p.y + dy }]),
          ),
        }
      : {}),
    ...(m.calloutBox ? { calloutBox: { ...m.calloutBox, x: m.calloutBox.x + dx, y: m.calloutBox.y + dy } } : {}),
    ...(m.labelPos ? { labelPos: { x: m.labelPos.x + dx, y: m.labelPos.y + dy } } : {}),
    createdAt: now,
    modifiedAt: now,
    groupId: groupIds[i],
  }));
}

const LABEL_PREFIX: Record<string, string> = {
  "measure-length": "L",
  "measure-polylength": "PL",
  "measure-area": "A",
  "measure-perimeter": "P",
  "measure-volume": "V",
  "measure-count": "C",
  "dynamic-fill": "F",
  dimension: "D",
  "measure-angle": "G",
  "measure-radius": "R",
  hyperlink: "LNK",
  "file-attachment": "ATT",
  legend: "LEG",
  redact: "RED",
  space: "SP",
};

export const useDocStore = create<DocStore>((set, get) => ({
  docs: [],
  activeId: null,
  selection: [],
  histories: {},

  async openDocument(name, bytes, path, viewMode, opts) {
    let unlocked = false;
    // Handle password-protected PDFs transparently before stripping/rendering
    if (!opts?.carry && isTauri) {
      try {
        const sec = await checkPdfSecurity(opts?.edited || !path ? { bytes } : { path });
        if (sec.encrypted && sec.requiresUserPassword) {
          let ok = false;
          for (let tries = 0; tries < 3; tries++) {
            const pw = await askText({
              title: "Password-protected PDF",
              message: tries === 0 ? `“${name}” requires a password to open:` : `Incorrect password. Try again for “${name}”:`,
              initial: "",
              confirmLabel: "Unlock",
            });
            if (pw === null) throw new Error("Cancelled opening password-protected PDF");
            try {
              bytes = await unlockPdf(opts?.edited || !path ? { bytes } : { path }, pw);
              unlocked = true;
              ok = true;
              break;
            } catch {
              /* retry */
            }
          }
          if (!ok) throw new Error("Could not unlock password-protected PDF");
        }
      } catch (e) {
        if (String(e).includes("password") || String(e).includes("Cancelled")) throw e;
      }
    }

    // Read foenix XMP payload AND external ISO 32000 markups (AEC PDF/external PDF viewers) + AcroForm fields
    // BEFORE stripping annotations for view.
    let payload: SavePayload | null = null;
    let importedMarkups: Markup[] = [];
    let importedAnnotNms: string[] = [];
    let importedScales: Calibration[] = [];
    let formFields: PdfFormField[] = [];
    const readSrc = unlocked || opts?.edited || !path ? { bytes } : { path };
    if (!opts?.carry) {
      try {
        payload = await extractFoenixData(readSrc);
      } catch (e) {
        console.warn("extract_foenix_data failed", e);
      }
      if (isTauri) {
        try {
          const existingIds = (payload?.markups ?? []).map((m) => m.id);
          const ext = await importExternalAnnots(readSrc, existingIds);
          importedMarkups = ext.markups ?? [];
          importedAnnotNms = ext.importedNms ?? [];
          importedScales = ext.scales ?? [];
        } catch (e) {
          console.warn("import_external_annots failed", e);
        }
        try {
          formFields = await readFormFields(readSrc);
        } catch (e) {
          console.warn("read_form_fields failed", e);
        }
      }
    }

    // The app draws its own markups; pdf.js/PDFium must not draw them again out of
    // `/Annots`. Strip ours — and if external AEC PDF/external PDF viewers markups were adopted
    // into our editable layer, strip those from the view canvas too (keeping /Link
    // and /Widget intact).
    if (!opts?.carry) {
      try {
        const cleaned = await stripMarkupAnnots(readSrc);
        if (cleaned) bytes = cleaned;
        if (importedMarkups.length > 0) {
          const strippedExt = await stripImportedAnnots({ bytes });
          if (strippedExt) bytes = strippedExt;
        }
      } catch (e) {
        console.warn("strip_markup_annots failed", e);
      }
    }
    const id = uid();
    // Try native PDFium first — when available we skip booting the pdf.js
    // WebWorker and skip cloning the whole PDF into JS worker memory altogether!
    const nativeOk = await nativeOpen(id, bytes);
    let info: NativeDocInfo | null = null;
    if (nativeOk) {
      info = await nativeDocInfo(id);
      if (!info) useJsRenderer(id);
    }

    let pdf: PDFDocumentProxy | null = null;
    if (!info) {
      pdf = await loadPdf(bytes);
    }
    const numPages = info ? info.numPages : pdf!.numPages;

    // recorded before the document appears, so the viewport sees it on its first render
    if (opts?.replaces) replacedFrom.set(id, opts.replaces);
    // before anything can paint under the new id, so the page never shows blank
    if (opts?.tilesFrom && opts.carry) carryTiles(opts.tilesFrom.docId, id, opts.tilesFrom.changedPages);
    docRegistry.set(id, createRegistryEntry(id, numPages, bytes, pdf));

    // A carry is only honoured if it still describes this file. The page count
    // is the cheap thing that proves it: a caller that thought its rewrite was
    // content-only but actually added or dropped a page would otherwise install
    // page geometry that is off by one for every page after the change.
    const carry = opts?.carry && opts.carry.pageSizes.length === numPages ? opts.carry : undefined;

    const pageSizes: { w: number; h: number }[] = carry?.pageSizes ?? [];
    const pageRotations: number[] = carry?.pageRotations ?? [];
    if (!carry) {
      if (info && info.pageSizes.length === numPages && info.pageRotations.length === numPages) {
        for (let i = 0; i < numPages; i++) {
          pageSizes.push(info.pageSizes[i]);
          pageRotations.push(info.pageRotations[i]);
        }
      } else {
        const p = pdf ?? (await docRegistry.get(id)!.getPdf());
        for (let i = 1; i <= numPages; i++) {
          const page = await p.getPage(i);
          const vp = page.getViewport({ scale: 1, rotation: 0 });
          pageSizes.push({ w: vp.width, h: vp.height });
          pageRotations.push(page.rotate);
        }
      }
    }

    let pageLabels: string[] = carry?.pageLabels ?? [];
    if (!carry) {
      if (payload?.pageLabels && payload.pageLabels.length === numPages) {
        pageLabels = payload.pageLabels;
      } else if (info && info.pageLabels.length === numPages) {
        pageLabels = info.pageLabels;
      } else {
        try {
          const p = pdf ?? (await docRegistry.get(id)!.getPdf());
          const labels = await p.getPageLabels();
          if (labels) pageLabels = labels.map((l, i) => l ?? String(i + 1));
        } catch {
          /* no labels */
        }
      }
    }

    // PDF outline → read-only bookmarks
    let outlineBookmarks: BookmarkNode[] = [];
    if (!carry) {
      if (info) {
        const convertNative = (nodes: NativeBookmark[]): BookmarkNode[] =>
          nodes.map((n) => ({
            id: uid(),
            title: n.title,
            page: n.page,
            children: convertNative(n.children),
            isPdfOutline: true,
          }));
        outlineBookmarks = convertNative(info.outline);
      } else {
        const p = pdf ?? (await docRegistry.get(id)!.getPdf());
        const outline = await getOutline(p);
        const convert = async (nodes: typeof outline): Promise<BookmarkNode[]> => {
          const out: BookmarkNode[] = [];
          for (const n of nodes) {
            out.push({
              id: uid(),
              title: n.title,
              page: await resolveDestPage(p, n.dest),
              children: await convert(n.items),
              isPdfOutline: true,
            });
          }
          return out;
        };
        outlineBookmarks = await convert(outline);
      }
    }

    const meta: DocMeta = carry?.meta ?? payload?.meta ?? { title: name, author: "", subject: "", keywords: "", creator: "", producer: "" };
    if (!carry && !payload?.meta) {
      if (info) {
        meta.title = info.meta.title || name;
        meta.author = info.meta.author;
        meta.subject = info.meta.subject;
        meta.keywords = info.meta.keywords;
        meta.creator = info.meta.creator;
        meta.producer = info.meta.producer;
      } else {
        try {
          const p = pdf ?? (await docRegistry.get(id)!.getPdf());
          const pdfMeta = await p.getMetadata();
          const infoObj = (pdfMeta?.info ?? {}) as Record<string, unknown>;
          meta.title = String(infoObj.Title ?? name);
          meta.author = String(infoObj.Author ?? "");
          meta.subject = String(infoObj.Subject ?? "");
          meta.keywords = String(infoObj.Keywords ?? "");
          meta.creator = String(infoObj.Creator ?? "");
          meta.producer = String(infoObj.Producer ?? "");
        } catch {
          /* ignore */
        }
      }
    }

    const mergedMarkups = carry?.markups ?? [...(payload?.markups ?? []), ...importedMarkups];
    const mergedImportedNms = carry?.importedAnnotNms ?? [
      ...new Set([...(payload?.importedAnnotNms ?? []), ...importedAnnotNms]),
    ];

    const doc: OpenDoc = {
      id,
      name,
      engineKey: opts?.engineKey ?? uid(),
      path,
      numPages,
      pageSizes,
      pageRotations,
      pageLabels,
      currentPage: opts?.currentPage ?? 0,
      zoom: 1,
      fitMode: "fit-page",
      viewMode: viewMode ?? useAppStore.getState().preferences.viewMode,
      markups: mergedMarkups,
      calibrations:
        carry?.calibrations ??
        (payload?.calibrations && payload.calibrations.length > 0 ? payload.calibrations : importedScales),
      bookmarks: carry?.bookmarks ?? [...outlineBookmarks, ...(payload?.bookmarks ?? [])],
      layers: carry?.layers ?? payload?.layers ?? [{ name: "Default", visible: true, locked: false }],
      customColumns: carry?.customColumns ?? payload?.customColumns ?? [],
      customColumnDefs: carry?.customColumnDefs ?? payload?.customColumnDefs ?? [],
      spaces: carry?.spaces ?? payload?.spaces ?? [],
      importedAnnotNms: mergedImportedNms,
      statusSets: carry?.statusSets ?? payload?.statusSets,
      quantityLinks: carry?.quantityLinks ?? payload?.quantityLinks ?? [],
      formFields:
        carry?.formFields ??
        (formFields.length > 0 ? formFields : (payload?.formFields ?? [])).map((f) =>
          f.modified ? { ...f, modified: undefined } : f,
        ),
      flags: carry?.flags ?? payload?.flags ?? [],
      guides: carry?.guides ?? [],
      meta,
      dirty: false,
      bytesDiverged: opts?.edited || unlocked || importedMarkups.length > 0 ? true : undefined,
      ocrText: {},
      scrollTop: 0,
    };

    set((s) => ({ docs: [...s.docs, doc], activeId: id, selection: [], histories: { ...s.histories, [id]: { past: [], future: [] } } }));
    if (importedMarkups.length > 0) {
      useAppStore.getState().setStatus(`Imported ${importedMarkups.length} external PDF markup${importedMarkups.length === 1 ? "" : "s"} for editing`);
    }
    return id;
  },

  async openDocumentFromPath(path, viewMode) {
    const name = path.split(/[\\/]/).pop() ?? path;
    if (!isTauri) {
      const bytes = await readFileBytes(path);
      return get().openDocument(name, bytes, path, viewMode);
    }
    const id = uid();
    const engineKey = id;
    try {
      // Measure the live viewport (or welcome container) so Rust can start
      // rasterising Page 0 speculatively at exact fit-page scale while React mounts.
      let prefetch: { availW: number; availH: number; dpr: number; sharpen: boolean } | undefined;
      if (typeof document !== "undefined" && typeof window !== "undefined") {
        const vpEl = document.querySelector(".viewport") as HTMLElement | null;
        const hostEl = vpEl ?? (document.querySelector(".welcome") as HTMLElement | null);
        if (hostEl) {
          const ap = useAppStore.getState();
          const drawerH = !vpEl && ap.markupsOpen ? ap.markupsHeight : 0;
          const availW = hostEl.clientWidth - 40;
          const availH = hostEl.clientHeight - drawerH - 40;
          const gpuActive = resolveRenderBackend(ap.preferences.renderBackend) === "gpu";
          const cpuSharpen = !gpuActive && !!ap.preferences.sharpen;
          setTileSharpening(cpuSharpen);
          if (availW > 16 && availH > 16) {
            prefetch = {
              availW,
              availH,
              dpr: window.devicePixelRatio || 1,
              sharpen: cpuSharpen,
            };
          }
        }
      }
      // Phase 1 (instant, ~5–25 ms): open lazily straight into PDFium with ZERO
      // full-file read and ZERO lopdf parse, starting Page 0 rasterisation immediately.
      const res = await openPdfFast(id, path, prefetch);
      if (res.locked) {
        let unlockedBytes: ArrayBuffer | null = null;
        for (let tries = 0; tries < 3; tries++) {
          const pw = await askText({
            title: "Password-protected PDF",
            message: tries === 0 ? `“${name}” requires a password to open:` : `Incorrect password. Try again for “${name}”:`,
            initial: "",
            confirmLabel: "Unlock",
          });
          if (pw === null) throw new Error("Cancelled opening password-protected PDF");
          try {
            unlockedBytes = await unlockPdf({ path }, pw);
            break;
          } catch {
            /* retry */
          }
        }
        if (!unlockedBytes) throw new Error("Could not unlock password-protected PDF");
        return get().openDocument(name, unlockedBytes, path, viewMode, { edited: true });
      }
      if (!res.docInfo) {
        throw new Error("missing native docInfo");
      }
      const info = res.docInfo as NativeDocInfo;
      registerNativeOpen(id, info);
      docRegistry.set(id, createRegistryEntry(id, info.numPages, null, null));

      const convertNative = (nodes: NativeBookmark[]): BookmarkNode[] =>
        nodes.map((n) => ({
          id: uid(),
          title: n.title,
          page: n.page,
          children: convertNative(n.children),
          isPdfOutline: true,
        }));
      const outlineBookmarks = convertNative(info.outline);

      const meta: DocMeta = {
        title: info.meta.title || name,
        author: info.meta.author,
        subject: info.meta.subject,
        keywords: info.meta.keywords,
        creator: info.meta.creator,
        producer: info.meta.producer,
      };

      const doc: OpenDoc = {
        id,
        name,
        engineKey,
        path,
        numPages: info.numPages,
        pageSizes: info.pageSizes,
        pageRotations: info.pageRotations,
        pageLabels: info.pageLabels,
        currentPage: 0,
        zoom: 1,
        fitMode: "fit-page",
        viewMode: viewMode ?? useAppStore.getState().preferences.viewMode,
        markups: [],
        calibrations: [],
        bookmarks: outlineBookmarks,
        layers: [{ name: "Default", visible: true, locked: false }],
        customColumns: [],
        customColumnDefs: [],
        spaces: [],
        importedAnnotNms: [],
        statusSets: undefined,
        quantityLinks: [],
        formFields: [],
        flags: [],
        guides: [],
        meta,
        dirty: false,
        bytesDiverged: undefined,
        ocrText: {},
        scrollTop: 0,
      };

      set((s) => ({
        docs: [...s.docs, doc],
        activeId: id,
        selection: [],
        histories: { ...s.histories, [id]: { past: [], future: [] } },
      }));

      // Phase 2 (background, non-blocking): parse once with `lopdf` from PDFium's
      // RAM buffer, fill `DocCache`, hydrate XMP/external markups/forms/OCGs/
      // rotations, and swap PDFium's view copy in-place if annotations were adopted.
      const hydratePromise = hydratePdfFile(id, engineKey)
        .then((h) => {
          const live = get().docs.find((d) => d.id === id);
          if (!live) return;

          const payload = h.payload;
          const importedMarkups = h.importedMarkups ?? [];
          const importedAnnotNms = h.importedAnnotNms ?? [];
          const importedScales = h.importedScales ?? [];
          const formFields = h.formFields ?? [];

          // Reconcile exact unrotated pageSizes & rotations for pages > 0 (page 0 was already exact).
          let nextSizes = live.pageSizes;
          let nextRots = live.pageRotations;
          if (h.pageRotations && h.pageRotations.length === live.numPages) {
            let rotChanged = false;
            const sizesCopy = live.pageSizes.slice();
            const rotsCopy = live.pageRotations.slice();
            for (let i = 0; i < live.numPages; i++) {
              const oldRot = live.pageRotations[i] ?? 0;
              const newRot = h.pageRotations[i] ?? 0;
              if (oldRot !== newRot) {
                rotChanged = true;
                rotsCopy[i] = newRot;
                const oldSwapped = oldRot === 90 || oldRot === 270;
                const newSwapped = newRot === 90 || newRot === 270;
                if (oldSwapped !== newSwapped) {
                  const sz = sizesCopy[i];
                  if (sz) sizesCopy[i] = { w: sz.h, h: sz.w };
                }
              }
            }
            if (rotChanged) {
              nextSizes = sizesCopy;
              nextRots = rotsCopy;
            }
          }

          // Update cached NativeDocInfo so LayersPanel (OCGs) and native tools stay in sync.
          const cleanOutline = h.outline ? (h.outline as NativeBookmark[]) : undefined;
          updateNativeDocInfo(id, {
            ...(h.ocgs.length > 0 ? { ocgs: h.ocgs } : {}),
            ...(nextRots !== live.pageRotations ? { pageRotations: nextRots, pageSizes: nextSizes } : {}),
            ...(cleanOutline ? { outline: cleanOutline } : {}),
          });

          const patch: Partial<OpenDoc> = {};
          if (nextRots !== live.pageRotations) {
            patch.pageRotations = nextRots;
            patch.pageSizes = nextSizes;
          }
          if (payload?.pageLabels && payload.pageLabels.length === live.numPages) {
            patch.pageLabels = payload.pageLabels;
          }
          if (payload?.meta) {
            patch.meta = payload.meta;
          }

          const hydratedMarkups = [...(payload?.markups ?? []), ...importedMarkups];
          if (hydratedMarkups.length > 0) {
            // Preserve any markup the user might already have added during the brief hydration window.
            const hydratedIds = new Set(hydratedMarkups.map((m) => m.id));
            const userAdded = live.markups.filter((m) => !hydratedIds.has(m.id));
            patch.markups = [...hydratedMarkups, ...userAdded];
          }
          const mergedImportedNms = [...new Set([...(payload?.importedAnnotNms ?? []), ...importedAnnotNms])];
          if (mergedImportedNms.length > 0) patch.importedAnnotNms = mergedImportedNms;

          const hydratedCalibrations =
            payload?.calibrations && payload.calibrations.length > 0 ? payload.calibrations : importedScales;
          if (hydratedCalibrations.length > 0 && live.calibrations.length === 0) {
            patch.calibrations = hydratedCalibrations;
          }
          if (cleanOutline || (payload?.bookmarks && payload.bookmarks.length > 0)) {
            const pdfOut = cleanOutline ? convertNative(cleanOutline) : live.bookmarks.filter((b) => b.isPdfOutline);
            const userBm = live.bookmarks.filter((b) => !b.isPdfOutline);
            const payloadBm = payload?.bookmarks ?? [];
            const payloadBmIds = new Set(payloadBm.map((b) => b.id));
            patch.bookmarks = [...pdfOut, ...payloadBm, ...userBm.filter((b) => !payloadBmIds.has(b.id))];
          }
          if (payload?.layers && payload.layers.length > 0) patch.layers = payload.layers;
          if (payload?.customColumns && payload.customColumns.length > 0) patch.customColumns = payload.customColumns;
          if (payload?.customColumnDefs && payload.customColumnDefs.length > 0) patch.customColumnDefs = payload.customColumnDefs;
          if (payload?.spaces && payload.spaces.length > 0) patch.spaces = payload.spaces;
          if (payload?.statusSets) patch.statusSets = payload.statusSets;
          if (payload?.quantityLinks && payload.quantityLinks.length > 0) patch.quantityLinks = payload.quantityLinks;
          const hydratedForms = (formFields.length > 0 ? formFields : (payload?.formFields ?? [])).map((f) =>
            f.modified ? { ...f, modified: undefined } : f,
          );
          if (hydratedForms.length > 0) patch.formFields = hydratedForms;
          if (payload?.flags && payload.flags.length > 0) patch.flags = payload.flags;
          if (importedMarkups.length > 0) patch.bytesDiverged = true;

          if (Object.keys(patch).length > 0) {
            get().updateDoc(id, patch);
          }

          // If annotations were stripped from PDFium's view copy, mark only the
          // affected pages stale so PDFium refreshes cleanly behind the SVG layer
          // with zero blank flash.
          if (h.stripped) {
            markPagesStale(id, h.strippedPages.length > 0 ? h.strippedPages : undefined);
          }
          if (importedMarkups.length > 0) {
            useAppStore
              .getState()
              .setStatus(`Imported ${importedMarkups.length} external PDF markup${importedMarkups.length === 1 ? "" : "s"} for editing`);
          }
        })
        .catch((err) => {
          console.warn("hydrate_pdf_file failed:", err);
        })
        .finally(() => {
          if (pendingHydrations.get(id) === hydratePromise) pendingHydrations.delete(id);
        });
      pendingHydrations.set(id, hydratePromise);

      return id;
    } catch (e) {
      if (String(e).includes("password") || String(e).includes("Cancelled")) throw e;
      console.warn("open_pdf_fast unavailable, falling back to bytes open:", e);
      const bytes = await readFileBytes(path);
      return get().openDocument(name, bytes, path, viewMode);
    }
  },

  async openDocumentFromVault(name, vaultId, path, viewMode, opts) {
    const id = uid();
    const engineKey = opts?.engineKey ?? id;
    const carry = opts?.carry;
    if (opts?.replaces) {
      replacedFrom.set(id, opts.replaces);
      while (replacedFrom.size > 32) {
        const oldest = replacedFrom.keys().next().value;
        if (oldest === undefined) break;
        replacedFrom.delete(oldest);
      }
    }
    const res = await vaultOpenDoc(vaultId, id, !carry);
    const info = res.docInfo as NativeDocInfo | null;
    registerNativeOpen(id, info ?? undefined);
    docRegistry.set(id, createRegistryEntry(id, res.numPages, null, null));
    if (opts?.tilesFrom) carryTiles(opts.tilesFrom.docId, id, opts.tilesFrom.changedPages);

    const convertNative = (nodes: NativeBookmark[]): BookmarkNode[] =>
      nodes.map((n) => ({
        id: uid(),
        title: n.title,
        page: n.page,
        children: convertNative(n.children),
        isPdfOutline: true,
      }));
    const outlineBookmarks = carry ? [] : convertNative(info?.outline ?? []);
    const pageSizes = carry?.pageSizes ?? info?.pageSizes ?? Array.from({ length: res.numPages }, () => ({ w: 612, h: 792 }));
    const pageRotations = carry?.pageRotations ?? info?.pageRotations ?? Array.from({ length: res.numPages }, () => 0);
    const pageLabels = carry?.pageLabels ?? info?.pageLabels ?? Array.from({ length: res.numPages }, (_, i) => String(i + 1));
    const meta: DocMeta = carry?.meta ?? {
      title: info?.meta.title || name,
      author: info?.meta.author ?? "",
      subject: info?.meta.subject ?? "",
      keywords: info?.meta.keywords ?? "",
      creator: info?.meta.creator ?? "",
      producer: info?.meta.producer ?? "",
    };

    const doc: OpenDoc = {
      id,
      name,
      engineKey,
      path,
      numPages: res.numPages,
      pageSizes,
      pageRotations,
      pageLabels,
      currentPage: Math.max(0, Math.min(opts?.currentPage ?? 0, res.numPages - 1)),
      zoom: 1,
      fitMode: "fit-page",
      viewMode: viewMode ?? useAppStore.getState().preferences.viewMode,
      markups: carry?.markups ?? [],
      calibrations: carry?.calibrations ?? [],
      bookmarks: carry?.bookmarks ?? outlineBookmarks,
      layers: carry?.layers ?? [{ name: "Default", visible: true, locked: false }],
      customColumns: carry?.customColumns ?? [],
      customColumnDefs: carry?.customColumnDefs ?? [],
      spaces: carry?.spaces ?? [],
      importedAnnotNms: carry?.importedAnnotNms ?? [],
      statusSets: carry?.statusSets,
      quantityLinks: carry?.quantityLinks ?? [],
      formFields: carry?.formFields ?? [],
      flags: carry?.flags ?? [],
      guides: carry?.guides ?? [],
      meta,
      dirty: false,
      bytesDiverged: opts?.edited ? true : undefined,
      ocrText: {},
      scrollTop: 0,
    };

    set((s) => ({
      docs: [...s.docs, doc],
      activeId: id,
      selection: [],
      histories: { ...s.histories, [id]: { past: [], future: [] } },
    }));
    return id;
  },

  closeDocument(id, opts) {
    pendingHydrations.delete(id);
    // Hand the engine's parse back before the doc goes; it is the largest thing
    // this app holds and nothing else would ever reclaim it. Safe against the
    // reopen in `replaceBytes`, which gives the incoming document a *different*
    // key — releasing the outgoing one cannot take the new one with it.
    const going = get().docs.find((d) => d.id === id);
    if (going) void releaseDoc(going.engineKey).catch(() => void 0);
    if (!opts?.keepVaultSnapshots) {
      const deadHist = get().histories[id];
      if (deadHist) {
        releaseSnapshotVaults(deadHist.past);
        releaseSnapshotVaults(deadHist.future);
      }
    }
    set((s) => {
      const docs = s.docs.filter((d) => d.id !== id);
      const histories = { ...s.histories };
      delete histories[id];
      let activeId = s.activeId;
      if (activeId === id) activeId = docs.length ? docs[Math.max(0, docs.length - 1)].id : null;
      return { docs, activeId, selection: [], histories };
    });
    clearContentSnapCache(id);
    clearPhotoQuadsCache(id);
    // the pyramid for a closed doc is dead weight — and a page op reopens under
    // a new id, so nothing would ever reclaim it
    invalidateDoc(id);
    nativeClose(id);
    const reg = docRegistry.get(id);
    if (reg) {
      // the next open waits behind this — see `closingPdf`
      if (reg.pdf) closingPdf(reg.pdf.destroy().catch(() => void 0));
      docRegistry.delete(id);
    }
  },

  setActive(id) {
    set({ activeId: id, selection: [] });
  },

  reorderTabs(from, to) {
    set((s) => {
      const docs = [...s.docs];
      const [moved] = docs.splice(from, 1);
      docs.splice(to, 0, moved);
      return { docs };
    });
  },

  updateDoc(id, patch) {
    set((s) => {
      const idx = s.docs.findIndex((d) => d.id === id);
      if (idx < 0) return s;
      const cur = s.docs[idx];
      let changed = false;
      for (const k of Object.keys(patch) as (keyof OpenDoc)[]) {
        if (!Object.is(cur[k], patch[k])) {
          changed = true;
          break;
        }
      }
      if (!changed) return s;
      const nextDoc = { ...cur, ...patch };
      if (patch.spaces && patch.spaces !== cur.spaces && nextDoc.flags.length > 0 && !patch.flags) {
        const prevSpaces = allSpacesOf(cur.spaces, cur.markups);
        const nextSpaces = allSpacesOf(nextDoc.spaces, nextDoc.markups);
        const converted = convertDeletedSpaceFlags(nextDoc.flags, nextSpaces, prevSpaces);
        if (converted !== nextDoc.flags) nextDoc.flags = converted;
      }
      const docs = s.docs.slice();
      docs[idx] = nextDoc;
      return { docs };
    });
  },

  addFlag(docId, flag) {
    set((s) => ({
      docs: s.docs.map((d) => (d.id === docId ? { ...d, flags: [...d.flags, flag], dirty: true } : d)),
    }));
  },

  updateFlag(docId, id, patch) {
    set((s) => ({
      docs: s.docs.map((d) =>
        d.id === docId
          ? {
              ...d,
              flags: d.flags.map((f) => (f.id === id ? { ...f, ...patch, modifiedAt: Date.now() } : f)),
              dirty: true,
            }
          : d,
      ),
    }));
  },

  deleteFlag(docId, id) {
    set((s) => ({
      docs: s.docs.map((d) => (d.id === docId ? { ...d, flags: d.flags.filter((f) => f.id !== id), dirty: true } : d)),
    }));
    const app = useAppStore.getState();
    if (app.selectedFlagId === id) app.setSelectedFlagId(null);
  },

  active() {
    const s = get();
    return s.docs.find((d) => d.id === s.activeId);
  },

  commit(docId, next) {
    set((s) => {
      const doc = s.docs.find((d) => d.id === docId);
      if (!doc) return s;
      const h = s.histories[docId] ?? { past: [], future: [] };
      if (h.future.length) releaseSnapshotVaults(h.future);
      const past = trimHistory([...h.past, { markups: doc.markups }]);
      return {
        docs: s.docs.map((d) => (d.id === docId ? { ...d, markups: next, dirty: true } : d)),
        histories: { ...s.histories, [docId]: { past, future: [] } },
      };
    });
  },

  addMarkup(docId, m) {
    const doc = get().docs.find((d) => d.id === docId);
    if (!doc) return;
    get().commit(docId, [...doc.markups, m]);
    set({ selection: [m.id] });
  },

  updateMarkup(docId, id, patch, withUndo = true) {
    const doc = get().docs.find((d) => d.id === docId);
    if (!doc) return;
    const next = doc.markups.map((m) => (m.id === id ? { ...m, ...patch, modifiedAt: Date.now() } : m));
    if (withUndo) get().commit(docId, next);
    else set((s) => ({ docs: s.docs.map((d) => (d.id === docId ? { ...d, markups: next, dirty: true } : d)) }));
  },

  updateMarkups(docId, ids, fn, withUndo = true) {
    const doc = get().docs.find((d) => d.id === docId);
    if (!doc) return;
    const idSet = new Set(ids);
    const next = doc.markups.map((m) => (idSet.has(m.id) ? { ...fn(m), modifiedAt: Date.now() } : m));
    if (withUndo) get().commit(docId, next);
    else set((s) => ({ docs: s.docs.map((d) => (d.id === docId ? { ...d, markups: next, dirty: true } : d)) }));
  },

  deleteMarkups(docId, ids) {
    const doc = get().docs.find((d) => d.id === docId);
    if (!doc) return;
    const idSet = new Set(ids);
    const prevSpaces = doc.flags.length > 0 ? allSpacesOf(doc.spaces, doc.markups) : [];
    const remaining = cleanOrphanGroups(doc.markups.filter((m) => !idSet.has(m.id)));
    get().commit(docId, remaining);
    if (doc.flags.length > 0) {
      const nextSpaces = allSpacesOf(doc.spaces, remaining);
      const converted = convertDeletedSpaceFlags(doc.flags, nextSpaces, prevSpaces);
      if (converted !== doc.flags) {
        set((s) => ({ docs: s.docs.map((d) => (d.id === docId ? { ...d, flags: converted } : d)) }));
      }
    }
    const app = useAppStore.getState();
    if (app.selectedFlagId && idSet.has(app.selectedFlagId)) app.setSelectedFlagId(null);
    set({ selection: [] });
  },

  commitGesture(docId, before) {
    set((s) => {
      const h = s.histories[docId] ?? { past: [], future: [] };
      if (h.future.length) releaseSnapshotVaults(h.future);
      const past = trimHistory([...h.past, { markups: before }]);
      return {
        docs: s.docs.map((d) => (d.id === docId ? { ...d, dirty: true } : d)),
        histories: { ...s.histories, [docId]: { past, future: [] } },
      };
    });
  },

  undo(docId) {
    const s = get();
    const h = s.histories[docId];
    if (!h?.past.length) return;
    const prev = h.past[h.past.length - 1];
    if (prev.bytes || prev.vaultId) {
      void get().restoreSnapshot(docId, prev, "undo");
      return;
    }
    set((st) => {
      const doc = st.docs.find((d) => d.id === docId);
      const hh = st.histories[docId];
      if (!doc || !hh || hh.past.length === 0) return st;
      return {
        docs: st.docs.map((d) => (d.id === docId ? { ...d, markups: prev.markups, dirty: true } : d)),
        histories: { ...st.histories, [docId]: { past: hh.past.slice(0, -1), future: [...hh.future, { markups: doc.markups }] } },
        selection: [],
      };
    });
  },

  redo(docId) {
    const s = get();
    const h = s.histories[docId];
    if (!h?.future.length) return;
    const next = h.future[h.future.length - 1];
    if (next.bytes || next.vaultId) {
      void get().restoreSnapshot(docId, next, "redo");
      return;
    }
    set((st) => {
      const doc = st.docs.find((d) => d.id === docId);
      const hh = st.histories[docId];
      if (!doc || !hh || hh.future.length === 0) return st;
      return {
        docs: st.docs.map((d) => (d.id === docId ? { ...d, markups: next.markups, dirty: true } : d)),
        histories: { ...st.histories, [docId]: { past: [...hh.past, { markups: doc.markups }], future: hh.future.slice(0, -1) } },
        selection: [],
      };
    });
  },

  async replaceBytes(docId, bytes, patch, opts) {
    await awaitHydration(docId);
    const doc = get().docs.find((d) => d.id === docId);
    if (!doc) return docId;
    // Fast path: capture outgoing PDF as an O(1) Rust `Arc<Vec<u8>>` vault handle
    // (0 ms, 0 bytes copied, 0 JS heap!). Falls back to JS bytes only in browser dev.
    let prevVaultId: string | undefined;
    let prevBytes: ArrayBuffer | undefined;
    if (isTauri) {
      let ns = nativeFor(docId);
      if (ns instanceof Promise) ns = await ns;
      if (ns === true) {
        prevVaultId = await vaultSnapshotDoc(docId).catch(() => undefined);
      }
    }
    if (!prevVaultId) {
      prevBytes = await docRegistry
        .get(docId)
        ?.getBytes()
        .catch(() => undefined);
    }
    const before: Snapshot = {
      markups: doc.markups,
      ...(prevVaultId ? { vaultId: prevVaultId } : { bytes: prevBytes }),
      ...((patch.calibrations && patch.calibrations !== doc.calibrations) || opts?.pageMap ? { calibrations: doc.calibrations } : {}),
      ...(opts?.pageMap
        ? {
            pageMap: opts.pageMap,
            bookmarks: doc.bookmarks.filter((b) => !b.isPdfOutline),
            spaces: doc.spaces,
            flags: doc.flags,
            guides: doc.guides,
            pageLabels: doc.pageLabels,
          }
        : {
            ...(patch.spaces && patch.spaces !== doc.spaces ? { spaces: doc.spaces } : {}),
            ...(patch.flags && patch.flags !== doc.flags ? { flags: doc.flags } : {}),
            ...(patch.guides && patch.guides !== doc.guides ? { guides: doc.guides } : {}),
            ...(patch.pageLabels && patch.pageLabels !== doc.pageLabels ? { pageLabels: doc.pageLabels } : {}),
          }),
    };
    const h = get().histories[docId] ?? { past: [], future: [] };

    // `contentOnly` is the caller promising that nothing outside one page's
    // operators changed — see `DocCarry`. Page operations must never set it: they
    // are exactly the rewrites that move pages around.
    const carry: DocCarry | undefined = opts?.contentOnly
      ? {
          pageSizes: doc.pageSizes,
          pageRotations: doc.pageRotations,
          pageLabels: doc.pageLabels,
          bookmarks: doc.bookmarks,
          meta: doc.meta,
          markups: doc.markups,
          calibrations: doc.calibrations,
          layers: doc.layers,
          customColumns: doc.customColumns,
          customColumnDefs: doc.customColumnDefs,
          spaces: doc.spaces,
          importedAnnotNms: doc.importedAnnotNms,
          statusSets: doc.statusSets,
          quantityLinks: doc.quantityLinks,
          formFields: doc.formFields,
          flags: doc.flags,
          guides: doc.guides,
        }
      : undefined;
    const newId = await get().openDocument(doc.name, bytes, doc.path, doc.viewMode, {
      replaces: docId,
      engineKey: opts?.engineKey,
      carry,
      tilesFrom: carry ? { docId, changedPages: opts?.changedPages } : undefined,
      edited: true,
    });
    get().updateDoc(newId, {
      customColumnDefs: doc.customColumnDefs,
      spaces: doc.spaces,
      importedAnnotNms: doc.importedAnnotNms,
      statusSets: doc.statusSets,
      quantityLinks: doc.quantityLinks,
      formFields: doc.formFields,
      flags: doc.flags,
      guides: doc.guides,
      stampEdit: doc.stampEdit,
      ...patch,
      dirty: true,
      bytesDiverged: true,
    });
    // the id changed; the user's work did not
    if (h.future.length) releaseSnapshotVaults(h.future);
    const past = before.bytes || before.vaultId ? trimHistory([...h.past, before]) : h.past;
    set((s) => ({ histories: { ...s.histories, [newId]: { past, future: [] } } }));
    get().closeDocument(docId, { keepVaultSnapshots: true });
    return newId;
  },

  async restoreSnapshot(docId, snap, dir) {
    const doc = get().docs.find((d) => d.id === docId);
    if (!doc || (!snap.bytes && !snap.vaultId)) return;
    // Capture the outgoing document into Rust vault (0 bytes copied) or JS fallback.
    let curVaultId: string | undefined;
    let curBytes: ArrayBuffer | undefined;
    if (isTauri) {
      let ns = nativeFor(docId);
      if (ns instanceof Promise) ns = await ns;
      if (ns === true) {
        curVaultId = await vaultSnapshotDoc(docId).catch(() => undefined);
      }
    }
    if (!curVaultId) {
      curBytes = await docRegistry
        .get(docId)
        ?.getBytes()
        .catch(() => undefined);
    }
    const current: Snapshot = {
      markups: doc.markups,
      ...(curVaultId ? { vaultId: curVaultId } : { bytes: curBytes }),
      ...(snap.calibrations || snap.pageMap ? { calibrations: doc.calibrations } : {}),
      ...(snap.pageMap
        ? {
            pageMap: snap.pageMap,
            bookmarks: doc.bookmarks.filter((b) => !b.isPdfOutline),
            spaces: doc.spaces,
            flags: doc.flags,
            guides: doc.guides,
            pageLabels: doc.pageLabels,
          }
        : {
            ...(snap.spaces ? { spaces: doc.spaces } : {}),
            ...(snap.flags ? { flags: doc.flags } : {}),
            ...(snap.guides ? { guides: doc.guides } : {}),
            ...(snap.pageLabels ? { pageLabels: doc.pageLabels } : {}),
          }),
    };
    const h = get().histories[docId] ?? { past: [], future: [] };
    const newId = snap.vaultId
      ? await get().openDocumentFromVault(doc.name, snap.vaultId, doc.path, doc.viewMode, { edited: true, replaces: docId })
      : await get().openDocument(doc.name, snap.bytes!, doc.path, doc.viewMode, { edited: true, replaces: docId });
    if (snap.vaultId) {
      // PDFium now owns an Arc clone under `newId`; release the popped snapshot slot.
      void vaultRelease([snap.vaultId]).catch(() => void 0);
    }
    const reopened = get().docs.find((d) => d.id === newId);
    const user = doc.bookmarks.filter((b) => !b.isPdfOutline);
    // the file's own outline as the restored bytes have it; it was the one from
    // the bytes being left, pointing at their pages
    const outline = (reopened?.bookmarks ?? []).filter((b) => b.isPdfOutline);
    const restoredLabels =
      snap.pageLabels && (!reopened || snap.pageLabels.length === 0 || snap.pageLabels.length === reopened.numPages)
        ? snap.pageLabels
        : (reopened?.pageLabels ?? doc.pageLabels);
    get().updateDoc(newId, {
      markups: snap.markups,
      calibrations: snap.pageMap ? scalesAcross(doc.calibrations, snap, dir) : (snap.calibrations ?? doc.calibrations),
      bookmarks: [...outline, ...(snap.pageMap ? bookmarksAcross(user, snap, dir) : user)],
      pageLabels: restoredLabels,
      customColumns: doc.customColumns,
      customColumnDefs: doc.customColumnDefs,
      spaces: snap.pageMap ? spacesAcross(doc.spaces, snap, dir) : (snap.spaces ?? doc.spaces),
      importedAnnotNms: doc.importedAnnotNms,
      statusSets: doc.statusSets,
      quantityLinks: doc.quantityLinks,
      formFields: doc.formFields,
      flags: snap.pageMap ? flagsAcross(doc.flags, snap, dir) : (snap.flags ?? doc.flags),
      guides: snap.pageMap ? guidesAcross(doc.guides, snap, dir) : (snap.guides ?? doc.guides),
      layers: doc.layers,
      meta: doc.meta,
      stampEdit: doc.stampEdit,
      dirty: true,
      bytesDiverged: true,
    });
    // Walking the stack: the step just left becomes the way back.
    const next: DocHistory =
      dir === "undo"
        ? { past: h.past.slice(0, -1), future: [...h.future, current] }
        : { past: [...h.past, current], future: h.future.slice(0, -1) };
    set((s) => ({ histories: { ...s.histories, [newId]: next }, selection: [] }));
    get().closeDocument(docId, { keepVaultSnapshots: true });
  },

  setSelection(ids) {
    set({ selection: ids });
  },

  copySelection() {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length === 0) return;
    clipboard = doc.markups.filter((m) => s.selection.includes(m.id)).map((m) => ({ ...m }));
    pasteCount = 0;
    // copying markups takes the clipboard back from any pending snapshot
    void import("../core/contentTools").then((m) => m.markMarkupCopy());
    // …and off the OS clipboard, which Ctrl+V would otherwise think was newer.
    // The synthetic copy event is for the menu and context-menu Copy, which have
    // no keystroke to produce a real one; after Ctrl+C it simply writes the same
    // stamp the real event is about to write.
    setOsStamp(clipboardStamp(clipboard), true, { kind: "markups", payload: clipboard });
  },

  pageClipboard: null,
  copyPages(docId, pages, vaultId) {
    const doc = get().docs.find((d) => d.id === docId);
    const reg = docRegistry.get(docId);
    if (!doc || !reg || pages.length === 0) return;
    const ordered = [...new Set(pages)]
      .filter((p) => Number.isInteger(p) && p >= 0 && p < doc.numPages)
      .sort((a, b) => a - b);
    if (ordered.length === 0) return;
    const copiedMarkups = doc.markups
      .filter((m) => ordered.includes(m.page))
      .map((m) => ({ ...m, page: ordered.indexOf(m.page) }));
    const copiedCals = doc.calibrations
      .filter((c) => c.page >= 0 && ordered.includes(c.page))
      .map((c) => ({ ...c, page: ordered.indexOf(c.page) }));
    const copiedLabels = ordered.some((p) => {
      const l = doc.pageLabels[p]?.trim();
      return !!l && l !== String(p + 1);
    })
      ? ordered.map((p) => {
          const l = doc.pageLabels[p]?.trim();
          return l && l !== String(p + 1) ? l : "";
        })
      : undefined;
    const prevClipVault = get().pageClipboard?.vaultId;
    if (prevClipVault && prevClipVault !== vaultId) {
      void vaultRelease([prevClipVault]).catch(() => void 0);
    }
    if (vaultId) {
      set({
        pageClipboard: {
          docName: doc.name,
          pages: ordered,
          vaultId,
          markups: copiedMarkups,
          ...(copiedLabels ? { pageLabels: copiedLabels } : {}),
          ...(copiedCals.length ? { calibrations: copiedCals } : {}),
        },
      });
      return;
    }
    const commit = (buf: ArrayBuffer) => {
      set({
        pageClipboard: {
          docName: doc.name,
          pages: ordered,
          // a detached copy: the source document can be edited or closed and the
          // clipboard still pastes what was copied
          bytes: buf.slice(0),
          markups: copiedMarkups,
          ...(copiedLabels ? { pageLabels: copiedLabels } : {}),
          ...(copiedCals.length ? { calibrations: copiedCals } : {}),
        },
      });
    };
    if (reg.bytes) {
      commit(reg.bytes);
    } else {
      void reg.getBytes().then(commit).catch(() => void 0);
    }
  },

  cutSelection() {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length === 0) return;
    get().copySelection();
    get().deleteMarkups(doc.id, s.selection);
  },

  hasClipboard: () => clipboard.length > 0,

  pasteAt(page, at) {
    const doc = get().active();
    if (!doc || clipboard.length === 0) return;
    // centre the pasted set on the cursor
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const m of clipboard) {
      for (const p of m.points) {
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      }
    }
    if (!isFinite(minX)) return;
    const dx = at.x - (minX + maxX) / 2;
    const dy = at.y - (minY + maxY) / 2;
    const clones = cloneClipboard(page, dx, dy, doc.numPages);
    pasteCount = 0;
    get().commit(doc.id, [...doc.markups, ...clones]);
    set({ selection: clones.map((c) => c.id) });
  },

  pasteInPlace() {
    const doc = get().active();
    if (!doc || clipboard.length === 0) return;
    // same coordinates, but on whichever page is showing now
    const clones = cloneClipboard(doc.currentPage, 0, 0, doc.numPages);
    pasteCount = 0;
    get().commit(doc.id, [...doc.markups, ...clones]);
    set({ selection: clones.map((c) => c.id) });
  },

  pasteToPages(pages) {
    const doc = get().active();
    if (!doc || clipboard.length === 0 || pages.length === 0) return 0;
    const all: Markup[] = [];
    for (const page of pages) {
      if (page < 0 || page >= doc.numPages) continue;
      all.push(...cloneClipboard(page, 0, 0, doc.numPages));
    }
    if (all.length === 0) return 0;
    get().commit(doc.id, [...doc.markups, ...all]);
    set({ selection: all.map((c) => c.id) });
    return all.length;
  },

  paste() {
    const doc = get().active();
    if (!doc || clipboard.length === 0) return;
    pasteCount++;
    const off = 10 * pasteCount;
    const clones = cloneClipboard(null, off, off, doc.numPages);
    get().commit(doc.id, [...doc.markups, ...clones]);
    set({ selection: clones.map((c) => c.id) });
  },

  duplicateSelection(dx = 10, dy = 10) {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length === 0) return;
    const picked = doc.markups.filter((m) => s.selection.includes(m.id));
    if (picked.length === 0) return;
    const groupIds = remapGroupIds(picked, uid);
    const now = Date.now();
    const clones = picked.map((m, i) => ({
      ...m,
      id: uid(),
      points: m.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
      ...(m.leaders ? { leaders: m.leaders.map((l) => l.map((p) => ({ x: p.x + dx, y: p.y + dy }))) } : {}),
      createdAt: now,
      modifiedAt: now,
      groupId: groupIds[i],
    }));
    get().commit(doc.id, [...doc.markups, ...clones]);
    set({ selection: clones.map((c) => c.id) });
  },

  groupSelection() {
    const s = get();
    const doc = s.active();
    if (!doc || !canGroupSelection(doc.markups, s.selection)) return;
    const selSet = new Set(s.selection);
    const selected = doc.markups.filter((m) => selSet.has(m.id));
    const byPage = new Map<number, string[]>();
    for (const m of selected) {
      let list = byPage.get(m.page);
      if (!list) {
        list = [];
        byPage.set(m.page, list);
      }
      list.push(m.id);
    }
    const assign = new Map<string, string>();
    let groupedCount = 0;
    for (const ids of byPage.values()) {
      if (ids.length < 2) continue;
      const gid = uid();
      for (const id of ids) assign.set(id, gid);
      groupedCount += ids.length;
    }
    if (assign.size < 2) return;
    const now = Date.now();
    const next = cleanOrphanGroups(
      doc.markups.map((m) => (assign.has(m.id) ? { ...m, groupId: assign.get(m.id), modifiedAt: now } : m)),
    );
    get().commit(doc.id, next);
    useAppStore.getState().setStatus(`Grouped ${groupedCount} markups — Tab or ${ALT_KEY}+click to select inside`);
  },

  ungroupSelection() {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length === 0) return;
    const selSet = new Set(s.selection);
    const gids = new Set<string>();
    for (const m of doc.markups) {
      if (selSet.has(m.id) && m.groupId) gids.add(m.groupId);
    }
    if (gids.size === 0) return;
    const now = Date.now();
    const releasedIds: string[] = [];
    const next = doc.markups.map((m) => {
      if (m.groupId && gids.has(m.groupId)) {
        releasedIds.push(m.id);
        return { ...m, groupId: undefined, modifiedAt: now };
      }
      return m;
    });
    get().commit(doc.id, next);
    set({ selection: [...new Set([...s.selection, ...releasedIds])] });
    useAppStore.getState().setStatus(`Ungrouped ${releasedIds.length} markup${releasedIds.length === 1 ? "" : "s"}`);
  },

  alignSelection(mode) {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length < 2) return;
    const next = alignMarkups(doc.markups, s.selection, mode);
    if (next === doc.markups) {
      useAppStore.getState().setStatus(`Selection is already aligned (${mode})`);
      return;
    }
    get().commit(doc.id, next);
    useAppStore.getState().setStatus(`Aligned ${s.selection.length} markups (${mode})`);
  },

  centerSelectionInDocument() {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length === 0) return;
    const next = centerMarkupsInDocument(doc.markups, s.selection, doc.pageSizes);
    if (next === doc.markups) {
      useAppStore.getState().setStatus("Selection is already centered in document");
      return;
    }
    get().commit(doc.id, next);
    useAppStore.getState().setStatus(
      `Centered ${s.selection.length === 1 ? "markup" : `${s.selection.length} markups`} in document`,
    );
  },

  distributeSelection(axis) {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length < 3) return;
    const next = distributeMarkups(doc.markups, s.selection, axis);
    if (next === doc.markups) {
      useAppStore.getState().setStatus(`Selection is already evenly distributed (${axis})`);
      return;
    }
    get().commit(doc.id, next);
    useAppStore.getState().setStatus(`Distributed ${s.selection.length} markups (${axis})`);
  },

  matchSelectionSize(mode) {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length < 2) return;
    const next = matchMarkupSize(doc.markups, s.selection, mode);
    if (next === doc.markups) {
      useAppStore.getState().setStatus(`Selection already matches ${mode === "both" ? "size" : mode}`);
      return;
    }
    get().commit(doc.id, next);
    useAppStore.getState().setStatus(`Matched ${mode === "both" ? "size" : mode} on ${s.selection.length} markups`);
  },

  reorderSelection(op) {
    const s = get();
    const doc = s.active();
    if (!doc || s.selection.length === 0) return;
    get().commit(doc.id, reorderMarkups(doc.markups, s.selection, op));
    useAppStore.getState().setStatus(`Order updated (${op})`);
  },

  nextLabel(docId, type) {
    const doc = get().docs.find((d) => d.id === docId);
    if (!doc) return "001";
    const prefix = LABEL_PREFIX[type] ?? "M";
    let max = 0;
    for (const m of doc.markups) {
      const match = m.label?.match(/^([A-Z]+)-(\d+)$/);
      if (match && match[1] === prefix) max = Math.max(max, parseInt(match[2], 10));
    }
    return `${prefix}-${String(max + 1).padStart(3, "0")}`;
  },
}));

/**
 * Tools that keep the selection when picked: the ones that select. Picking any
 * other tool puts the selection down, so its handles are not left on the page
 * under the presses the new tool is about to take.
 */
const SELECTING_TOOLS = new Set(["select", "text-select", "pan", "lasso"]);
useAppStore.subscribe((s, prev) => {
  if (s.tool === prev.tool || SELECTING_TOOLS.has(s.tool)) return;
  const ds = useDocStore.getState();
  // Format Painter entered with no drawing tool armed: harvest the currently
  // selected markup *before* clearing selection, otherwise clearing it here
  // races ahead of App.tsx's effect and wipes the source.
  if (s.tool === "match-props" && !s.matchSource && ds.selection.length === 1) {
    const doc = ds.docs.find((d) => d.id === ds.activeId);
    const src = doc?.markups.find((m) => m.id === ds.selection[0]);
    if (src) {
      const ap = useAppStore.getState();
      ap.setMatchSource(appearanceOf(src));
      ap.setStatus(
        `Format Painter: picked up this ${TOOL_LABELS[src.type] ?? src.type} — click markups to apply it, Alt+click to pick up another, Esc to stop`,
      );
    }
  }
  if (ds.selection.length) ds.setSelection([]);
});

/**
 * Serialize the markup layer for saving. Text boxes and callouts go with the
 * lines this screen broke them into, so the file breaks them in the same places
 * (`withLayout`).
 */
export function buildSavePayload(doc: OpenDoc): SavePayload {
  const userBookmarks = doc.bookmarks.filter((b) => !b.isPdfOutline);
  const prefs = useAppStore.getState().preferences;
  const laid = withLayout(doc.markups, doc.calibrations, prefs).map((m) => {
    if (m.type !== "legend") return m;
    const rows = computeLegendRows(m, doc.markups, doc.calibrations, prefs).map((r) => ({
      label: r.label,
      color: r.color,
      fillColor: r.fillColor,
      type: r.type,
      count: r.count,
      length: r.length,
      area: r.area,
      volume: r.volume,
    }));
    return { ...m, layoutLegendRows: rows };
  });
  return {
    markups: laid,
    calibrations: doc.calibrations,
    bookmarks: userBookmarks,
    meta: doc.meta,
    customColumns: doc.customColumns,
    customColumnDefs: doc.customColumnDefs.length ? doc.customColumnDefs : undefined,
    layers: doc.layers,
    spaces: doc.spaces.length ? doc.spaces : undefined,
    pageLabels: doc.pageLabels.length ? doc.pageLabels : undefined,
    importedAnnotNms: doc.importedAnnotNms.length ? doc.importedAnnotNms : undefined,
    statusSets: doc.statusSets,
    quantityLinks: doc.quantityLinks.length ? doc.quantityLinks : undefined,
    formFields: doc.formFields.length ? doc.formFields : undefined,
    flags: doc.flags.length ? doc.flags : undefined,
  };
}
