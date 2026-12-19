/**
 * Ctrl+V, and everything it has to choose between.
 *
 * Four clipboards answer one keystroke: the OS clipboard (an image, text or a
 * file copied in another program), a snapshot capture, copied markups, and — in
 * the thumbnails panel, which handles its own — copied pages.
 *
 * How the OS one is reached depends on where the app is running, and the two
 * routes are exclusive:
 *   - **Desktop (Tauri)**: `pasteFromOs` asks Rust for the clipboard. There is
 *     no other way — WebKitGTK delivers `paste` events only to an editable
 *     target, so Ctrl+V over the page produces nothing to listen for. Ctrl+V is
 *     therefore an ordinary shortcut there, `preventDefault` and all.
 *   - **Browser (`vite dev`)**: a web view can only read the clipboard from
 *     inside a real `paste` event, so **plain Ctrl+V must not
 *     `preventDefault`**; the keystroke only arms a fallback timer
 *     (`armInternalPaste`) and `handlePasteEvent` decides when the event lands.
 *
 * Which clipboard wins is a question of recency, answered by `osClipboard.ts`:
 * every internal copy stamps the OS clipboard, so a payload that is still our
 * stamp means nothing has been copied since. When the platform will not let us
 * stamp at all (`canArbitrate()` false) the question is unanswerable, and the
 * internal clipboards keep the precedence they have always had — foreign text
 * then pastes only when there is nothing of ours to paste, which is the failure
 * that loses the least.
 */
import { clipboardImage, pasteImageMarkup } from "./pasteImage";
import { clipboardText, pasteTextMarkup } from "./pasteText";
import { canArbitrate, fillCopyEvent, isOurClipboard, readOsClipboard } from "./osClipboard";
import { lastCopyKind, placeSnapshot, snapshotClip } from "./contentTools";
import { getCursorPos } from "./cursor";
import { openBytes } from "./actions";
import { useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import type { Point } from "../types";

/** Where a paste should land, when the caller knows (a context menu click). */
export type PasteTarget = { page: number; point: Point };

/** True when one of the app's own clipboards holds something. */
export function hasInternalClipboard(): boolean {
  return useDocStore.getState().hasClipboard() || !!snapshotClip();
}

/**
 * Paste the app's own clipboards — a snapshot capture or copied markups — under
 * the cursor. A capture and a markup copy are separate clipboards; this pastes
 * whichever was filled most recently.
 */
export function pasteInternal(at?: PasteTarget): void {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  const cur = at ?? getCursorPos();
  if (lastCopyKind() === "snapshot" && snapshotClip()) {
    const d = ds.active();
    if (d) placeSnapshot(d.id, cur?.page ?? (ap.panes[ap.activePane]?.currentPage ?? 0), cur?.point ?? { x: 36, y: 36 });
    return;
  }
  if (cur) ds.pasteAt(cur.page, cur.point);
  else ds.pasteInPlace();
}

/**
 * Coordination between Ctrl+V and the `paste` event, which are two routes to one
 * action.
 *
 * The event wins when it arrives. The timer exists only for a webview that never
 * dispatches `paste` at all, and it is disarmed permanently the first time one
 * does arrive, so on a normal platform exactly one timer is ever set.
 */
let pasteSeq = 0;
let pasteDone = -1;
let pasteEventsSeen = false;

export function armInternalPaste(): void {
  const seq = ++pasteSeq;
  if (pasteEventsSeen) return; // the `paste` event will handle it
  window.setTimeout(() => {
    if (pasteDone === seq || pasteEventsSeen) return;
    pasteDone = seq;
    pasteInternal();
  }, 150);
}

/**
 * The `paste` event is always allowed to act; this only disarms the fallback
 * timer for the keystroke that produced it. A paste can also arrive with no
 * Ctrl+V in front of it — a menu paste, a middle-click — and refusing those
 * because the last keystroke had already been served would silently drop them.
 */
function claimPaste(): void {
  pasteEventsSeen = true;
  pasteDone = pasteSeq;
}

/** PDF files on a clipboard payload — pasted from a file manager. */
function clipboardPdfs(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const isPdf = (f: File) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf");
  const out: File[] = [];
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== "file") continue;
    const f = item.getAsFile();
    if (f && isPdf(f)) out.push(f);
  }
  if (out.length === 0) {
    for (const f of Array.from(dt.files ?? [])) if (isPdf(f)) out.push(f);
  }
  return out;
}

async function openPastedPdfs(files: File[]): Promise<void> {
  const app = useAppStore.getState();
  for (const f of files) {
    try {
      await openBytes(f.name, await f.arrayBuffer());
    } catch (e) {
      app.setStatus(`Could not open ${f.name}: ${e instanceof Error ? e.message : e}`);
      return;
    }
  }
  app.setStatus(`Opened ${files.length} pasted PDF${files.length === 1 ? "" : "s"}`);
}

/**
 * Handle a `paste` event. The caller has already decided the event is ours to
 * act on (it is not aimed at a text field or the thumbnails panel).
 */
export function handlePasteEvent(e: ClipboardEvent): void {
  claimPaste();
  const dt = e.clipboardData;
  const text = clipboardText(dt);
  e.preventDefault();

  // Our own copy, still the newest thing on the clipboard.
  if (isOurClipboard(dt, text)) {
    pasteInternal();
    return;
  }
  // An image can only have come from another program — nothing of ours puts one
  // on the OS clipboard — so it needs no arbitration.
  const img = clipboardImage(dt);
  if (img) {
    void pasteImageMarkup(img);
    return;
  }
  const pdfs = clipboardPdfs(dt);
  if (pdfs.length) {
    void openPastedPdfs(pdfs);
    return;
  }
  if (text && (canArbitrate() || !hasInternalClipboard())) {
    pasteTextMarkup(text);
    return;
  }
  pasteInternal();
}

/**
 * Answer a `copy`/`cut` event by stamping the OS clipboard with what was copied.
 * Returns false when there is nothing of ours to stamp, in which case the event
 * is left alone and the browser's own copy stands.
 */
export function handleCopyEvent(e: ClipboardEvent): boolean {
  return fillCopyEvent(e);
}

/**
 * Paste by *asking* for the clipboard rather than waiting to be handed it.
 *
 * This is Ctrl+V itself in the desktop app (Rust reads the clipboard), and the
 * menu and context-menu Paste everywhere (a click produces no `paste` event, so
 * the async clipboard API is the only route). Where neither is available this is
 * exactly the internal paste it always was.
 */
export async function pasteFromOs(at?: PasteTarget): Promise<void> {
  const os = await readOsClipboard();
  const where = at ?? getCursorPos() ?? undefined;
  if (os && !os.ours) {
    if (os.image) {
      await pasteImageMarkup(os.image, where);
      return;
    }
    if (os.text && (canArbitrate() || !hasInternalClipboard())) {
      pasteTextMarkup(os.text, where);
      return;
    }
  }
  if (!hasInternalClipboard()) {
    useAppStore.getState().setStatus("Nothing to paste — the clipboard is empty");
    return;
  }
  pasteInternal(at);
}
