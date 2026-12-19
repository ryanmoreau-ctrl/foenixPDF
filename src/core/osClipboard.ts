/**
 * Telling *our* clipboard apart from the operating system's.
 *
 * The app has clipboards the OS knows nothing about — copied markups and a
 * snapshot capture — and Ctrl+V has to choose between them and whatever was
 * copied in another program. Recency is the rule a user expects ("paste what I
 * copied last"), and the only way to know which is newer is to make our own
 * copies visible on the OS clipboard too: every internal copy *stamps* the OS
 * clipboard with a short marker. Then at paste time the question is simply
 * whether the marker is still there — if it is, nothing has been copied since,
 * and the internal clipboard is the newest thing; if it isn't, the OS clipboard
 * is, and its contents are what should land on the page.
 *
 * **In the desktop app the clipboard is read and written in Rust**
 * (`src-tauri/src/clipboard.rs`), because the web view will not do it: WebKitGTK
 * delivers `paste`/`copy` events only to an *editable* target, so Ctrl+V over
 * the page never produces one, and `navigator.clipboard` is gated on a secure
 * context and a permission prompt the app cannot answer. That is why pasting
 * from another program did nothing at all until the native path existed.
 *
 * In a browser tab (`vite dev`) neither of those applies and the web routes are
 * used instead — two of them, because no single one is available everywhere:
 *   - `navigator.clipboard.writeText` — needs a secure context and permission;
 *   - the `copy` event — needs no permission but only fires for a real Ctrl+C
 *     (or a synthesised one, inside a user gesture).
 * Both are best-effort. `canArbitrate()` reports whether either has ever
 * actually landed; when neither has, the caller must fall back to a fixed
 * precedence rather than trust an answer this module cannot give. Under Tauri it
 * is simply true — the native path always works.
 *
 * This module is a leaf — DOM and command wrappers only, no stores — so the
 * stores can stamp on copy without an import cycle.
 */
import { clipboardRead, clipboardWriteText, clipFetch, clipPublish, isTauri } from "./commands";

/**
 * A clipboard flavour of our own. It survives a copy/paste inside the app on
 * every engine we run on, and is the exact half of the check; the text marker
 * below is the half that survives a trip through a platform that drops flavours
 * it does not recognise.
 */
export const FOENIX_CLIP_MIME = "application/x-foenix-clip";

/** What we last wrote to the OS clipboard, or null if we never have. */
let stamp: string | null = null;

/** True once a stamp has demonstrably reached the OS clipboard. */
let stamped = false;

/**
 * An internal copy, as another window receives it.
 *
 * A stamp only means "ours" to the window that wrote it, because each window has
 * its own JavaScript and its own internal clipboards. Copied in one window and
 * pasted in another, the stamp read as text from some other program — and landed
 * on the page as a text box saying `[foenixPDF: 2 markups — rectangle]`. So a copy
 * also leaves its contents in Rust (`windows.rs`), and a window that reads a stamp
 * it did not write fetches them and fills its own clipboard before pasting.
 */
export type SharedClip = { kind: "markups"; payload: unknown } | { kind: "snapshot"; payload: unknown };
type ClipReceiver = (payload: unknown) => void | Promise<void>;
const clipReceivers = new Map<SharedClip["kind"], ClipReceiver>();

/** Say how a kind of copy made in another window goes into this window's clipboard. */
export function onSharedClip(kind: SharedClip["kind"], receive: ClipReceiver): void {
  clipReceivers.set(kind, receive);
}

/** Whether `text` is a copy from another window; if so, this window now holds it too. */
async function adoptSharedClip(text: string): Promise<boolean> {
  const raw = await clipFetch();
  if (!raw) return false;
  const clip = JSON.parse(raw) as SharedClip & { stamp: string };
  if (clip.stamp !== text) return false;
  await clipReceivers.get(clip.kind)?.(clip.payload);
  stamp = clip.stamp;
  return true;
}

/**
 * Record that an internal clipboard has just been filled, and put `text` on the
 * OS clipboard to mark it.
 *
 * `text` doubles as what another program gets when the user pastes there, so it
 * should be the useful rendering of what was copied (the markups' own text)
 * rather than an opaque token.
 *
 * `synthetic` asks for a `copy` event to be raised for us. Pass it when there is
 * no keystroke to produce one — a snapshot capture ends in a pointer-up, not a
 * Ctrl+C — and leave it off when a real event is already on its way, or the
 * stamp is written twice.
 */
export function setOsStamp(text: string, synthetic = false, shared?: SharedClip): void {
  stamp = text.trim() ? text : "[foenixPDF clipboard]";
  if (isTauri) {
    const written = stamp;
    // what was copied, for a paste in another window
    if (shared) void clipPublish(JSON.stringify({ ...shared, stamp: written })).catch(() => void 0);
    void clipboardWriteText(written).then(
      () => {
        stamped = true;
      },
      () => {
        /* no clipboard on this display — fall back to fixed precedence */
      },
    );
    return;
  }
  try {
    void navigator.clipboard?.writeText?.(stamp).then(
      () => {
        stamped = true;
      },
      () => {
        /* no permission — the copy event is the other route */
      },
    );
  } catch {
    /* no async clipboard API here */
  }
  if (synthetic) {
    try {
      // Fires a `copy` event at the focused element; `fillCopyEvent` below
      // answers it. Only works inside a user gesture, hence best-effort.
      document.execCommand("copy");
    } catch {
      /* ignore */
    }
  }
}

/**
 * Answer a `copy`/`cut` event with the current stamp. Returns false when there
 * is nothing to stamp, in which case the caller must leave the event alone so
 * the browser's own copy still works.
 */
export function fillCopyEvent(e: ClipboardEvent): boolean {
  if (!stamp || !e.clipboardData) return false;
  try {
    e.clipboardData.setData("text/plain", stamp);
    e.clipboardData.setData(FOENIX_CLIP_MIME, "1");
  } catch {
    return false;
  }
  e.preventDefault();
  stamped = true;
  return true;
}

/** True when `text` is the marker we last put on the clipboard. */
export function isOurText(text: string | null): boolean {
  return stamp !== null && text !== null && text === stamp;
}

/**
 * True when this clipboard payload is our own stamp — i.e. nothing has been
 * copied in another program since the last internal copy.
 */
export function isOurClipboard(dt: DataTransfer | null, text: string | null): boolean {
  if (dt) {
    try {
      if (Array.from(dt.types ?? []).includes(FOENIX_CLIP_MIME)) return true;
    } catch {
      /* fall through to the text check */
    }
  }
  return isOurText(text);
}

/**
 * Whether "is this ours?" can be answered at all. False means no stamp has ever
 * reached the OS clipboard, so a foreign-looking payload might simply be old.
 */
export function canArbitrate(): boolean {
  return stamped;
}

/** What the async clipboard API can see, for paths with no `paste` event. */
export interface OsClipboardRead {
  image: Blob | null;
  text: string | null;
  /** The text is our own stamp — the internal clipboard is what to paste. */
  ours: boolean;
}

/** base64 PNG from Rust → a Blob the image paste can measure and read. */
function pngBlob(base64: string): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: "image/png" });
}

/**
 * Read the OS clipboard directly. This is the *only* route in the desktop app —
 * there is no `paste` event to read from — and in a browser tab it serves the
 * menu and context-menu Paste, which are clicks rather than keystrokes.
 *
 * Returns null when the platform will not let us look, which is the signal to
 * fall back to the internal clipboards.
 */
export async function readOsClipboard(): Promise<OsClipboardRead | null> {
  if (isTauri) {
    try {
      const os = await clipboardRead();
      // Reading proves the clipboard is reachable, so a stamp written earlier is
      // trustworthy from here on even if its own write went unanswered.
      stamped = true;
      const ours = isOurText(os.text) || (!!os.text && (await adoptSharedClip(os.text)));
      return {
        image: os.imagePng ? pngBlob(os.imagePng) : null,
        text: os.text,
        ours,
      };
    } catch {
      return null;
    }
  }
  const clip = navigator.clipboard as
    | (Clipboard & { read?: () => Promise<ClipboardItem[]>; readText?: () => Promise<string> })
    | undefined;
  if (!clip) return null;
  try {
    if (clip.read) {
      const items = await clip.read();
      for (const item of items) {
        const imageType = item.types.find((t) => t.startsWith("image/"));
        if (imageType) return { image: await item.getType(imageType), text: null, ours: false };
      }
      for (const item of items) {
        if (item.types.includes(FOENIX_CLIP_MIME)) return { image: null, text: null, ours: true };
        if (item.types.includes("text/plain")) {
          const text = await (await item.getType("text/plain")).text();
          return { image: null, text, ours: isOurText(text) };
        }
      }
      return { image: null, text: null, ours: false };
    }
    if (clip.readText) {
      const text = await clip.readText();
      return { image: null, text, ours: isOurText(text) };
    }
  } catch {
    /* denied or unsupported */
  }
  return null;
}
