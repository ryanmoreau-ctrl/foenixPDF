/**
 * The app's own alert / confirm / prompt.
 *
 * **`window.alert`, `window.confirm` and `window.prompt` do not work here and
 * must never be used.** WKWebView leaves the three JavaScript panels to the
 * host application's `WKUIDelegate`, and neither wry nor Tauri implements any
 * of them (`wry/src/wkwebview/class/wry_web_view_ui_delegate.rs` has only the
 * file-open panel, media-capture permission and new-window handlers). WebKit's
 * behaviour when the delegate is silent is to answer without drawing anything:
 *
 *   - `alert()`   does nothing at all — every error reported that way was lost;
 *   - `confirm()` returns **false** — so every "are you sure?" silently took
 *     the cancel path, and the caller could not tell that from a real refusal;
 *   - `prompt()`  returns **null** — so every naming flow silently gave up.
 *
 * That is a whole class of "the button does nothing" bugs, and it is invisible
 * in browser dev, where all three work. So the app asks its own questions.
 *
 * This module is deliberately free of React: `core/` modules report failures
 * from inside catch blocks and cannot import components. It is a queue of
 * pending questions plus a subscription; `components/AskHost.tsx` renders
 * whichever one is at the front.
 */

export interface AskChoice {
  id: string;
  label: string;
  /** The default: triggered by Enter, and styled as the recommended answer. */
  primary?: boolean;
  /** Destructive — styled to say so. */
  danger?: boolean;
}

export interface AskRequest {
  id: number;
  kind: "alert" | "confirm" | "text";
  title: string;
  /** Body text. Newlines are preserved when it is rendered. */
  message?: string;
  /** `text` only: what the field starts with, and what sits under it. */
  initial?: string;
  placeholder?: string;
  hint?: string;
  choices: AskChoice[];
}

/** What the host reports back: the button pressed, and the text if there was a field. */
export interface AskAnswer {
  /** `null` when the question was dismissed — Esc, the ✕, or a backdrop click. */
  choice: string | null;
  text?: string;
}

type Pending = AskRequest & { resolve: (a: AskAnswer) => void };

let seq = 0;
let queue: Pending[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

/** Subscribe to changes in the question at the front of the queue. */
export function subscribeAsk(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The question being asked, or null. The reference is stable while the same
 * question is up, which is what `useSyncExternalStore` needs.
 */
export function currentAsk(): AskRequest | null {
  return queue[0] ?? null;
}

/** Answer the question at the front. Ignored if it is not the one showing. */
export function answerAsk(id: number, answer: AskAnswer): void {
  const at = queue.findIndex((q) => q.id === id);
  if (at < 0) return;
  const [q] = queue.splice(at, 1);
  emit();
  q.resolve(answer);
}

function ask(req: Omit<AskRequest, "id">): Promise<AskAnswer> {
  return new Promise((resolve) => {
    // Questions queue rather than replacing one another: two failures reported
    // from separate awaits must both be seen, and the second silently eating
    // the first is how the old `alert` behaved on this platform anyway.
    queue.push({ ...req, id: ++seq, resolve });
    emit();
  });
}

/** Tell the user something. Resolves when they acknowledge it. */
export async function showAlert(title: string, message?: string): Promise<void> {
  await ask({ kind: "alert", title, message, choices: [{ id: "ok", label: "OK", primary: true }] });
}

/**
 * Ask a yes/no question. Dismissing it is a "no", which is the one direction
 * that is always safe to guess.
 */
export async function askConfirm(o: {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  const a = await ask({
    kind: "confirm",
    title: o.title,
    message: o.message,
    choices: [
      { id: "ok", label: o.confirmLabel ?? "OK", primary: !o.danger, danger: o.danger },
      { id: "cancel", label: o.cancelLabel ?? "Cancel" },
    ],
  });
  return a.choice === "ok";
}

/**
 * Ask for a line of text. Returns null if the user backed out — the same shape
 * `window.prompt` had, so call sites keep their `if (!name) return;` guard.
 * An all-whitespace answer cannot be confirmed, so the empty string is never
 * returned and no caller has to test for it.
 */
export async function askText(o: {
  title: string;
  message?: string;
  initial?: string;
  placeholder?: string;
  hint?: string;
  confirmLabel?: string;
}): Promise<string | null> {
  const a = await ask({
    kind: "text",
    title: o.title,
    message: o.message,
    initial: o.initial ?? "",
    placeholder: o.placeholder,
    hint: o.hint,
    choices: [
      { id: "ok", label: o.confirmLabel ?? "OK", primary: true },
      { id: "cancel", label: "Cancel" },
    ],
  });
  return a.choice === "ok" && a.text ? a.text : null;
}

/**
 * Ask a question with more than two answers — "save, discard, or come back to
 * it", which `window.confirm` could not express even where it worked. Returns
 * the chosen id, or null if it was dismissed.
 */
export async function askChoice(o: { title: string; message?: string; choices: AskChoice[] }): Promise<string | null> {
  const a = await ask({ kind: "confirm", title: o.title, message: o.message, choices: o.choices });
  return a.choice;
}
