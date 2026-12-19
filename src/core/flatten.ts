/**
 * Flatten selected markups into the page.
 *
 * The whole-document version of this is an *export* (File → Export flattened
 * PDF…): it paints everything, throws the markup layer away and writes a new
 * file. This one is an edit to the document you have open — it paints only what
 * you picked, keeps every other markup live and editable, and leaves the
 * document dirty like any other change.
 *
 * Undoable, but only because it goes through `docStore.replaceBytes`, which
 * captures the pre-flatten bytes onto the undo stack. Removing the markups alone
 * would not be enough to undo — the paint is in the content stream, so restoring
 * the markup without restoring the file shows it twice.
 */
import { flattenSelection, isTauri, unflattenMarkups } from "./commands";
import { buildSavePayload, docRegistry, docSource, useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { askChoice, showAlert } from "./ask";
import { withLayout } from "./textLayout";
import type { Markup } from "../types";

/**
 * Flatten `ids` in `docId`. Returns true if the document was rewritten.
 *
 * The document is reopened under a new id (as every byte-level edit here is),
 * carrying the markups that were *not* flattened.
 */
export async function flattenMarkups(docId: string, ids: string[]): Promise<boolean> {
  const app = useAppStore.getState();
  if (!isTauri) {
    app.setStatus("Flatten needs the desktop app (the PDF engine is not available in the browser)");
    return false;
  }
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;

  const chosen = new Set(ids);
  const flattening: Markup[] = doc.markups.filter((m) => chosen.has(m.id));
  if (!flattening.length) return false;
  const keeping = doc.markups.filter((m) => !chosen.has(m.id));

  try {
    app.setStatus(`Flattening ${flattening.length} markup${flattening.length === 1 ? "" : "s"}…`);
    // the payload carries only what is being flattened; labels are computed
    // engine-side from it, so the rest of the document must stay out of it
    const payload = { ...buildSavePayload(doc), markups: withLayout(flattening, doc.calibrations, app.preferences) };
    const bytes = await flattenSelection(docSource(doc), payload);

    // through replaceBytes so the step lands on the undo stack with the
    // pre-flatten bytes attached, and the document's history survives
    await store.replaceBytes(docId, bytes, {
      markups: keeping,
      calibrations: doc.calibrations,
      bookmarks: doc.bookmarks,
      customColumns: doc.customColumns,
      layers: doc.layers,
      meta: doc.meta,
    });
    store.setSelection([]);
    app.setStatus(
      `Flattened ${flattening.length} markup${flattening.length === 1 ? "" : "s"} into the page (recoverable via Unflatten) — Ctrl+Z undoes it`,
    );
    return true;
  } catch (e) {
    app.setStatus(`Flatten failed: ${e}`);
    void showAlert("Flatten failed", String(e));
    return false;
  }
}

/** Recover previously flattened markups back into live editable markups. */
export async function unflattenDocMarkups(docId: string, ids?: string[]): Promise<number> {
  const app = useAppStore.getState();
  if (!isTauri) {
    app.setStatus("Unflatten requires the desktop app");
    return 0;
  }
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return 0;
  try {
    app.setStatus("Unflattening markups…");
    const res = await unflattenMarkups(docSource(doc), ids ? { ids } : undefined);
    if (res.markups.length === 0) {
      app.setStatus("No recoverable flattened markups matched");
      return 0;
    }
    const existingIds = new Set(doc.markups.map((m) => m.id));
    const merged = [...doc.markups, ...res.markups.filter((m) => !existingIds.has(m.id))];
    await store.replaceBytes(docId, res.bytes, { markups: merged });
    store.setSelection(res.markups.map((m) => m.id));
    app.setStatus(`Unflattened ${res.markups.length} markup${res.markups.length === 1 ? "" : "s"} — Ctrl+Z undoes it`);
    return res.markups.length;
  } catch (e) {
    app.setStatus(`Unflatten failed: ${e}`);
    void showAlert("Unflatten failed", String(e));
    return 0;
  }
}

/** What the confirm should say — singular reads badly with a count of one. */
export function flattenPrompt(count: number, kind?: string): string {
  const what = count === 1 ? `this ${kind ?? "markup"}` : `these ${count} markups`;
  return (
    `Flatten ${what} into the page?\n\n` +
    "It becomes part of the page content: still visible, but no longer selectable, " +
    "editable or listed in the Markups List. Ctrl+Z undoes it."
  );
}

/**
 * Document → Flatten All Markups: every markup in the open document — or just
 * the current page's — painted into the pages, in place.
 *
 * This is the edit people mean by "flatten the document", and it is not the
 * export. File → Export flattened PDF writes a flattened *copy* and leaves this
 * one as it was, which is right for sending a set out; this changes the
 * document you are looking at, keeps it open, and stays undoable (it is the
 * selection flatten above, handed everything). The menu entry used to be the
 * export under another name, so "Flatten" asked where to save a file.
 */
export async function flattenAllInteractive(page?: number): Promise<void> {
  const store = useDocStore.getState();
  const doc = store.active();
  if (!doc) return;
  const all = doc.markups;
  if (!all.length) {
    void showAlert("Nothing to flatten", "This document has no markups.");
    return;
  }
  const current = page ?? doc.currentPage;
  const onPage = all.filter((m) => m.page === current);
  const plural = (n: number) => `${n} markup${n === 1 ? "" : "s"}`;
  const choices = [{ id: "all", label: `Whole document (${plural(all.length)})`, danger: true }];
  if (onPage.length && onPage.length !== all.length) {
    choices.push({ id: "page", label: `Page ${current + 1} only (${plural(onPage.length)})`, danger: true });
  }
  const ans = await askChoice({
    title: "Flatten markups",
    message:
      "Flatten markups into the page content?\n\n" +
      "They stay visible, and print and show the same in every viewer, but are no longer selectable, " +
      "editable or listed in the Markups List. Ctrl+Z undoes it; File → Export flattened PDF makes a " +
      "flattened copy instead and leaves this document as it is.",
    choices: [...choices, { id: "cancel", label: "Cancel" }],
  });
  if (ans !== "all" && ans !== "page") return;
  const ids = (ans === "all" ? all : onPage).map((m) => m.id);
  await flattenMarkups(doc.id, ids);
}
