/**
 * More than one document window.
 *
 * A tab dragged out of a window becomes a window of its own: the same page, in
 * the same process, showing the same interface. Dropped on another window instead,
 * it joins that one. Each window is a separate JavaScript world with its own
 * stores, so this module is what connects them. The Rust half is
 * `src-tauri/src/windows.rs`.
 *
 * Three things have to cross, and each would otherwise go wrong quietly:
 *   - **the document** — `moveTab` / `adoptWaitingTabs` carry all of it, unsaved
 *     work and undo history included;
 *   - **what is saved for everyone** — settings and the Tool Chest are written
 *     whole, so a window holding an old copy would put it back over a newer one
 *     and lose a tool made elsewhere. `commands.announceShared` tells the others
 *     to read the file again;
 *   - **who has which file** — two windows saving one PDF would overwrite each
 *     other, so `focusIfOpenElsewhere` brings the one that has it forward.
 */
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getAllWebviewWindows } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { SHARED_CHANGED, isTauri, vaultRelease, vaultSnapshotDoc, type SharedChange } from "./commands";
import { nativeFor } from "./nativeRender";
import { showAlert } from "./ask";
import { awaitHydration, docRegistry, useDocStore, type DocHistory, type OpenDoc, type Snapshot } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { useToolChest } from "../store/toolchestStore";

/** Prefix of a torn-off window's label. `capabilities/default.json` grants the same. */
const TORN_OFF_PREFIX = "doc-";

const TAB_MOVE = "foenix:tab-move";
/** From Rust: a document is waiting for the named window to collect it. */
const TAB_INCOMING = "foenix:tab-incoming";
/** A tab being dragged is over the named window, or over none (`window: null`). */
const TAB_HOVER = "foenix:tab-hover";
const FIND_DOC = "foenix:find-doc";
const DOC_FOUND = "foenix:doc-found";

/**
 * How long the source waits for the new window before giving the tab back. Long,
 * because a slow answer is far better than two windows with the same document.
 */
const MOVE_TIMEOUT_MS = 120_000;

/** How long other windows get to say they have a file, when being asked delays an open. */
const FIND_TIMEOUT_MS = 250;

/** A snapshot on its way across: its bytes are out of band, named by chunk index. */
type ParcelSnapshot = Omit<Snapshot, "bytes"> & { bytes?: number };

/** A window under a dragged tab, and where in it, in that window's CSS px. */
export interface DropTarget {
  window: string;
  x: number;
  y: number;
}

interface ParcelHeader {
  docId: string;
  /** Zero-copy Rust `DocVault` handle for the active document (desktop fast path: 0 PDF bytes sent!). */
  docVaultId?: string;
  /** Where it was dropped, for a window that already has tabs to fit it among. */
  at?: { x: number; y: number };
  doc: Pick<
    OpenDoc,
    | "name" | "path" | "viewMode" | "currentPage" | "dirty" | "bytesDiverged" | "ocrText"
    | "pageSizes" | "pageRotations" | "pageLabels" | "bookmarks" | "meta" | "markups"
    | "calibrations" | "layers" | "customColumns" | "customColumnDefs" | "spaces" | "flags"
    | "importedAnnotNms" | "quantityLinks" | "formFields" | "guides"
  >;
  past: ParcelSnapshot[];
  future: ParcelSnapshot[];
  /** Length of each chunk that follows the header. The first is the document. */
  sizes: number[];
}

/**
 * `[header length][header JSON][chunks…]`, sent as a raw body like every other
 * PDF that crosses to Rust: as JSON a 42MB drawing would be ~150MB of number
 * array, and each undo step that rewrote the file holds a copy of it too.
 */
function packParcel(
  doc: OpenDoc,
  bytes: ArrayBuffer | null,
  docVaultId: string | undefined,
  history: DocHistory,
  droppedAt?: ParcelHeader["at"],
): Uint8Array {
  const chunks: ArrayBuffer[] = bytes ? [bytes] : [];
  // Undo steps very often share one buffer, and it only has to travel once.
  const chunkOf = (b: ArrayBuffer) => {
    const at = chunks.indexOf(b);
    return at >= 0 ? at : chunks.push(b) - 1;
  };
  const pack = (s: Snapshot): ParcelSnapshot => ({ ...s, bytes: s.bytes ? chunkOf(s.bytes) : undefined });
  const past = history.past.map(pack);
  const future = history.future.map(pack);
  const header: ParcelHeader = {
    docId: doc.id,
    ...(docVaultId ? { docVaultId } : {}),
    at: droppedAt,
    doc: {
      name: doc.name,
      path: doc.path,
      viewMode: doc.viewMode,
      currentPage: doc.currentPage,
      dirty: doc.dirty,
      bytesDiverged: doc.bytesDiverged,
      ocrText: doc.ocrText,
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
      flags: doc.flags,
      importedAnnotNms: doc.importedAnnotNms,
      quantityLinks: doc.quantityLinks,
      formFields: doc.formFields,
      guides: doc.guides,
    },
    past,
    future,
    sizes: chunks.map((c) => c.byteLength),
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + json.length + chunks.reduce((n, c) => n + c.byteLength, 0));
  new DataView(out.buffer).setUint32(0, json.length, true);
  out.set(json, 4);
  let at = 4 + json.length;
  for (const c of chunks) {
    out.set(new Uint8Array(c), at);
    at += c.byteLength;
  }
  return out;
}

function unpackParcel(raw: ArrayBuffer): { header: ParcelHeader; chunks: ArrayBuffer[] } {
  const length = new DataView(raw).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, length))) as ParcelHeader;
  let at = 4 + length;
  const chunks = header.sizes.map((size) => {
    const c = raw.slice(at, at + size);
    at += size;
    return c;
  });
  return { header, chunks };
}

/**
 * Move a document into `target`, or into a new window of its own when there is
 * none. Resolves true once the other window has it and this tab is closed; on
 * false the document is still here, untouched. A window left with no tabs goes
 * too: it was only ever there for what has just left it.
 *
 * Closed without asking about unsaved changes, because they have not gone
 * anywhere — they are open in the other window, still unsaved and still undoable.
 *
 * `emptied` says this is the window's last tab, so it should leave the screen as
 * the tab is sent. The caller puts it back if this comes back false.
 */
export async function moveTab(docId: string, target?: DropTarget, emptied = false): Promise<boolean> {
  await awaitHydration(docId);
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  const reg = docRegistry.get(docId);
  if (!doc || !reg) return false;

  let settle = (_: string | null) => {};
  // resolves null on success, or with what went wrong
  const outcome = new Promise<string | null>((resolve) => (settle = resolve));
  const timer = setTimeout(() => settle("the new window did not start in time"), MOVE_TIMEOUT_MS);
  // listening before anything is sent, so the answer cannot arrive first
  const unlisten = await listen<{ docId: string; error: string | null }>(TAB_MOVE, (e) => {
    if (e.payload.docId === docId) settle(e.payload.error);
  });
  // Zero-copy desktop path: snapshot the open PDF into the process-wide Rust `DocVault`
  // (`O(1)` Arc::clone) and ship only a ~5 KB JSON parcel of vault IDs instead of 42–168 MB!
  let docVaultId: string | undefined;
  let docBytes: ArrayBuffer | null = null;
  if (isTauri) {
    let ns = nativeFor(docId);
    if (ns instanceof Promise) ns = await ns;
    if (ns === true) {
      docVaultId = await vaultSnapshotDoc(docId).catch(() => undefined);
    }
  }
  if (!docVaultId) {
    docBytes = await reg.getBytes();
  }
  const parcel = packParcel(doc, docBytes, docVaultId, store.histories[docId] ?? { past: [], future: [] }, target && { x: target.x, y: target.y });
  const sent = target
    ? invoke("send_tab_to", parcel, { headers: { "x-target-window": target.window, ...(emptied ? { "x-source-emptied": "1" } : {}) } })
    : invoke("tear_off_tab", parcel);
  sent.catch((e) => settle(String(e)));

  const error = await outcome;
  clearTimeout(timer);
  unlisten();
  if (error !== null) {
    if (docVaultId) void vaultRelease([docVaultId]).catch(() => void 0);
    void showAlert(target ? "Could not move the tab" : "Could not open a new window", `${doc.name} is still open here.\n\n${error}`);
    return false;
  }
  const left = useDocStore.getState();
  // Keep vault undo snapshots alive: the receiving window now owns them.
  left.closeDocument(docId, { keepVaultSnapshots: true });
  if (target && left.docs.length <= 1) await getCurrentWindow().destroy();
  return true;
}

/** Which gap in this window's tab bar `x` falls in, by the tabs' midpoints. */
function tabGapAt(x: number): number {
  const tabs = [...document.querySelectorAll<HTMLElement>(".tabbar [data-tab]")];
  const after = tabs.findIndex((t) => {
    const r = t.getBoundingClientRect();
    return x < r.left + r.width / 2;
  });
  return after < 0 ? tabs.length : after;
}

/** Dropped on the tab bar it goes where it was aimed; anywhere else, on the end. */
function dropGap(at: { x: number; y: number }): number | null {
  const bar = document.querySelector(".tabbar")?.getBoundingClientRect();
  return bar && at.y >= bar.top - 12 && at.y <= bar.bottom + 12 ? tabGapAt(at.x) : null;
}

/** Open one document sent to this window. */
async function adoptTab(raw: ArrayBuffer): Promise<void> {
  const me = getCurrentWindow();
  const { header, chunks } = unpackParcel(raw);
  const wasEmpty = useDocStore.getState().docs.length === 0;
  try {
    const { doc } = header;
    const unpack = (s: ParcelSnapshot): Snapshot => ({ ...s, bytes: s.bytes === undefined ? undefined : chunks[s.bytes] });
    // In an empty window the viewport has yet to mount, and when it does its pane
    // decides the page and writes it back to the document, so the pane is told
    // first. With tabs already here, the viewport takes the page from the document.
    if (wasEmpty) useAppStore.setState((s) => ({ panes: s.panes.map((p) => ({ ...p, currentPage: doc.currentPage })) }));
    const store = useDocStore.getState();
    const gap = header.at ? dropGap(header.at) : null;
    // `carry` because nothing here is to be rediscovered: these bytes are already
    // clean of annotations, and the markups in the file may be behind the ones
    // being carried. Only an edited document is not to be read back from its path.
    const carry = {
      pageSizes: doc.pageSizes,
      pageRotations: doc.pageRotations,
      pageLabels: doc.pageLabels,
      bookmarks: doc.bookmarks,
      meta: doc.meta,
      markups: doc.markups,
      calibrations: doc.calibrations,
      layers: doc.layers,
      customColumns: doc.customColumns,
      customColumnDefs: doc.customColumnDefs ?? [],
      spaces: doc.spaces ?? [],
      flags: doc.flags ?? [],
      importedAnnotNms: doc.importedAnnotNms ?? [],
      quantityLinks: doc.quantityLinks ?? [],
      formFields: doc.formFields ?? [],
      guides: doc.guides ?? [],
    };
    const id = header.docVaultId
      ? await store.openDocumentFromVault(doc.name, header.docVaultId, doc.path, doc.viewMode, {
          edited: true,
          currentPage: doc.currentPage,
          carry,
        })
      : await store.openDocument(doc.name, chunks[0], doc.path, doc.viewMode, {
          edited: true,
          currentPage: doc.currentPage,
          carry,
        });
    if (header.docVaultId) {
      void vaultRelease([header.docVaultId]).catch(() => void 0);
    }
    store.updateDoc(id, { dirty: doc.dirty, bytesDiverged: doc.bytesDiverged, ocrText: doc.ocrText });
    useDocStore.setState((s) => ({
      histories: { ...s.histories, [id]: { past: header.past.map(unpack), future: header.future.map(unpack) } },
    }));
    if (gap !== null) {
      const last = useDocStore.getState().docs.length - 1;
      if (gap < last) store.reorderTabs(last, gap);
    }
    await emit(TAB_MOVE, { docId: header.docId, error: null });
    void me.setFocus();
  } catch (e) {
    await emit(TAB_MOVE, { docId: header.docId, error: String(e) });
    // a window made for this document and nothing else has no reason to stay
    if (wasEmpty && me.label.startsWith(TORN_OFF_PREFIX)) await me.destroy();
  }
}

/** One at a time and in order, so tabs dropped in quick succession stay in it. */
let adopting: Promise<void> = Promise.resolve();
function adoptWaitingTabs(): Promise<void> {
  adopting = adopting.then(async () => {
    for (;;) {
      const raw = await invoke<ArrayBuffer>("take_tab_handoff");
      if (!raw?.byteLength) return;
      await adoptTab(raw);
    }
  });
  return adopting;
}

/** The other window under a dragged tab, if there is one. */
export async function tabDropTarget(): Promise<DropTarget | null> {
  if (!isTauri) return null;
  return invoke<DropTarget | null>("tab_drop_target");
}

/** A hover to show in this window: which gap, or just that it would land here. */
export type TabHover = { gap: number | null } | null;
const hoverListeners = new Set<(h: TabHover) => void>();
/** Hear about a tab from another window being held over this one. */
export function onTabHover(cb: (h: TabHover) => void): () => void {
  hoverListeners.add(cb);
  return () => hoverListeners.delete(cb);
}
function showHover(h: TabHover): void {
  // On the root rather than in the tab bar, because a window with nothing open
  // has no tab bar and can still take the tab.
  document.documentElement.classList.toggle("tab-drop-target", !!h);
  hoverListeners.forEach((l) => l(h));
}

let hoverAsking = false;
let hoverLast: string | null = null;
/**
 * Tell the window under a dragged tab that it is there, so it can say so. The tab
 * cannot draw anything outside its own window. Called for every pointer move off
 * the window, and only ever one question at a time.
 */
export function trackTabHover(): void {
  if (!isTauri || hoverAsking) return;
  hoverAsking = true;
  void tabDropTarget()
    .then((t) => {
      // cleared while the question was out: the drag is over, and stays over
      if (!hoverAsking) return;
      const key = t ? `${t.window}|${Math.round(t.x)}|${Math.round(t.y)}` : null;
      if (key === hoverLast) return;
      hoverLast = key;
      void emit(TAB_HOVER, t ? { window: t.window, x: t.x, y: t.y } : { window: null });
    })
    .finally(() => {
      hoverAsking = false;
    });
}

/** The tab has been let go, or has come back over its own window. */
export function endTabHover(): void {
  hoverAsking = false;
  if (hoverLast === null) return;
  hoverLast = null;
  void emit(TAB_HOVER, { window: null });
}

/**
 * If another window has `path` open, bring that window forward and return true.
 * Only ever asks when there is another window, so the usual open is not delayed.
 */
export async function focusIfOpenElsewhere(path: string): Promise<boolean> {
  if (!isTauri || (await getAllWebviewWindows()).length < 2) return false;
  const me = getCurrentWindow().label;
  return new Promise<boolean>((resolve) => {
    const unlistening = listen<{ asker: string }>(DOC_FOUND, (e) => {
      if (e.payload.asker === me) finish(true);
    });
    const timer = setTimeout(() => finish(false), FIND_TIMEOUT_MS);
    function finish(found: boolean) {
      clearTimeout(timer);
      void unlistening.then((off) => off());
      resolve(found);
    }
    void unlistening.then(() => emit(FIND_DOC, { path, asker: me }));
  });
}

let linked = false;

/** Wire this window to the others. Called once, as the app starts. */
export async function initWindowLinks(): Promise<void> {
  if (!isTauri || linked) return;
  linked = true;
  const me = getCurrentWindow();

  await listen<SharedChange>(SHARED_CHANGED, (e) => {
    if (e.payload.from === me.label) return;
    if (e.payload.what === "toolsets") void useToolChest.getState().reload();
    else void useAppStore.getState().loadSettings({ sharedOnly: true });
  });

  await listen<{ path: string; asker: string }>(FIND_DOC, (e) => {
    if (e.payload.asker === me.label) return;
    const store = useDocStore.getState();
    const doc = store.docs.find((d) => d.path === e.payload.path);
    if (!doc) return;
    store.setActive(doc.id);
    void me.unminimize();
    void me.setFocus();
    void emit(DOC_FOUND, { asker: e.payload.asker });
  });

  await listen<{ window: string }>(TAB_INCOMING, (e) => {
    if (e.payload.window === me.label) void adoptWaitingTabs();
  });

  await listen<{ window: string | null; x?: number; y?: number }>(TAB_HOVER, (e) => {
    const { window: over, x, y } = e.payload;
    showHover(over === me.label ? { gap: dropGap({ x: x ?? 0, y: y ?? 0 }) } : null);
  });

  // Whatever was sent while this window was still starting up: for a torn-off one,
  // the document it was created for.
  await adoptWaitingTabs();
}
