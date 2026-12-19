/**
 * Colour processing applied to the page itself — Document → Color Processing.
 *
 * This is the half that acts on **flattened, non-selectable content**: the
 * drawing as the CAD package wrote it, anything flattened into it here or by
 * whoever sent the file, and the raster images embedded in it. It rewrites the
 * PDF's bytes, so it goes through `docStore.replaceBytes` like Erase, Cut and
 * Flatten do — undoable in one step, with the pre-processing bytes on the stack,
 * because putting the colours back means putting the file back.
 *
 * The markup layer is deliberately untouched. A markup is still live, still
 * selectable and has its own colour processing in the Properties panel; greying
 * a sheet should not silently grey the revision clouds drawn on top of it.
 * AEC PDF draws the same line, and it is the reason its own help warns that
 * processing a page of *flattened* markups makes them unrecoverable — flattened
 * markups are page content, and page content is what this changes.
 */
import { colorProcess, isTauri, type ColorStats } from "./commands";
import { docRegistry, docSource, useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { uid } from "./id";
import { showAlert } from "./ask";
import { isModifyMode, type ColorProcess } from "../types";

/** What the status line says once a pass is done. */
export function colorSummary(stats: ColorStats, pages: number, opts?: ColorProcess, markupsOnPages = 0): string {
  // "Processed 0 colours" is technically true and reads as success. A pass that
  // matched nothing is the one result the user most needs told plainly — it is
  // what a tolerance set too tight, or a colour picked off a screen blend rather
  // than off the page, both look like.
  if (!stats.colors && !stats.images && !stats.removed) {
    // Say what was looked for, not just that it failed: on Modify Colors the
    // answer is almost always the tolerance or a colour picked off a screen
    // blend rather than off the page, and neither is guessable from "nothing".
    const what =
      opts && isModifyMode(opts.mode)
        ? ` — nothing on it is within ${Math.round((opts.tolerance ?? 0) * 100)}% of ${(opts.pairs ?? []).map((p) => p.from).join(", ") || "that colour"}`
        : " — the page is unchanged";
    // The likeliest reason a coloured thing on screen was not found: it is a
    // markup, and markups are not page content. Nothing in the result says so
    // otherwise, and "nothing matched" then reads as a broken tool.
    const markups = markupsOnPages
      ? `. ${markupsOnPages} markup${markupsOnPages === 1 ? " is" : "s are"} not included — select ${markupsOnPages === 1 ? "it" : "one"} and use Colour Processing in the Properties panel`
      : "";
    return `Nothing matched on ${pages === 1 ? "that page" : `those ${pages} pages`}${what}${markups}`;
  }
  const where = `on ${pages} page${pages === 1 ? "" : "s"}`;
  const bits: string[] = [];
  if (stats.colors || !stats.removed) bits.push(`${stats.colors} colour${stats.colors === 1 ? "" : "s"} ${where}`);
  if (stats.removed) bits.push(`removed ${stats.removed} mark${stats.removed === 1 ? "" : "s"}${stats.colors ? "" : ` ${where}`}`);
  if (stats.images) bits.push(`${stats.images} image${stats.images === 1 ? "" : "s"}`);
  if (stats.imagesSkipped) {
    // Named rather than swallowed: JPEG 2000, JBIG2 and fax-encoded scans are
    // exactly the images someone processing a drawing set most wants changed,
    // and a silent skip reads as "it worked".
    bits.push(`${stats.imagesSkipped} image${stats.imagesSkipped === 1 ? "" : "s"} in an unsupported encoding left as they were`);
  }
  return `Processed ${bits.join(", ")} — Ctrl+Z undoes it`;
}

/**
 * Run `opts` over `pages` (0-based) of the open document. Returns the new
 * document id, or null if nothing happened.
 */
export async function colorProcessPages(docId: string, pages: number[], opts: ColorProcess): Promise<string | null> {
  const app = useAppStore.getState();
  if (!isTauri) {
    app.setStatus("Colour processing needs the desktop app (the PDF engine is not available in the browser)");
    return null;
  }
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId) || !pages.length) return null;

  try {
    app.setStatus(`Colour processing ${pages.length} page${pages.length === 1 ? "" : "s"}…`);
    // Minted here and used for both halves, so the engine keeps the parse it
    // just rewrote instead of re-reading the file — see `contentTools.ts`.
    const nextKey = uid();
    const { bytes, stats } = await colorProcess(docSource(doc), pages, opts, nextKey);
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
      // Colour processing rewrites content streams, image XObjects and shading
      // dictionaries. The page count, every page's size and rotation, the
      // outline and the embedded markup layer are all untouched, so none of that
      // needs rediscovering — on a 296-page set the rediscovery is most of the wait.
      { engineKey: nextKey, contentOnly: true, changedPages: pages },
    );
    const onPages = doc.markups.filter((m) => pages.includes(m.page)).length;
    app.setStatus(colorSummary(stats, pages.length, opts, onPages));
    return newId;
  } catch (e) {
    app.setStatus(`Colour processing failed: ${e}`);
    void showAlert("Colour processing failed", String(e));
    return null;
  }
}
