/**
 * Pasting text from the *operating system's* clipboard — a line from an email,
 * a spec paragraph, a cell range from a spreadsheet, a URL — as a text box
 * markup.
 *
 * Like `pasteImage.ts`, this can only be reached from a real `paste` event or
 * the async clipboard API; see `clipboard.ts` for how the two routes and the
 * app's own clipboards are arbitrated.
 *
 * The line breaks are **baked into the markup's text**. Rust's appearance writer
 * splits a text box on `\n` and does not wrap (see `annotate.rs`), so text
 * pasted as one long paragraph would sit inside its box on screen and run off
 * the edge of the page in the saved PDF. Wrapping here is what keeps the two
 * agreeing.
 */
import { createMarkup } from "./markupFactory";
import { centreBoxIn } from "./geometry";
import { getCursorPos } from "./cursor";
import { longestLineWidth, wrapText } from "./textLayout";
import { useAppStore, toolProps } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import type { Point } from "../types";

/**
 * A paste this long is a mistake — a whole document copied by accident. The
 * markup is still made, from the front of it, rather than refusing outright.
 */
const MAX_CHARS = 20000;

/** Narrowest box worth making, in points. A one-word paste still gets a handle. */
const MIN_WIDTH = 60;

/** Widest a box may get before the text is made to wrap, as a share of the sheet. */
const MAX_WIDTH_FRAC = 0.8;

/** Line advance, matching the SVG renderer and annotate.rs. */
const LINE_ADVANCE = 1.25;

/** Vertical padding inside the box, matching the renderer's first baseline. */
const BOX_PAD = 6;

/**
 * The text on a clipboard payload: plain text if it is there, otherwise HTML
 * flattened to plain text (a copy out of a browser or a word processor often
 * carries both, but a few sources offer only the rich flavour).
 */
export function clipboardText(dt: DataTransfer | null): string | null {
  if (!dt) return null;
  const read = (type: string): string => {
    try {
      return dt.getData(type) ?? "";
    } catch {
      return "";
    }
  };
  const plain = read("text/plain");
  if (plain.trim()) return plain;
  const html = read("text/html");
  if (html.trim()) {
    const text = htmlToText(html);
    if (text.trim()) return text;
  }
  const uris = read("text/uri-list");
  if (uris.trim()) {
    // one URL per line, '#' comments per RFC 2483
    const lines = uris.split(/\r?\n/).filter((l) => l && !l.startsWith("#"));
    if (lines.length) return lines.join("\n");
  }
  return null;
}

/**
 * Flatten an HTML fragment to plain text: block elements and `<br>` end a line,
 * list items get a bullet, runs of whitespace collapse the way they would when
 * laid out. Deliberately crude — a text box holds one font, so the markup could
 * not carry the formatting even if this preserved it.
 */
export function htmlToText(html: string): string {
  let parsed: Document;
  try {
    parsed = new DOMParser().parseFromString(html, "text/html");
  } catch {
    return "";
  }
  const BLOCK = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DIV", "DL", "DD", "DT", "FIGURE", "FOOTER", "FORM",
    "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE",
    "SECTION", "TABLE", "TR", "UL",
  ]);
  let out = "";
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.nodeValue ?? "").replace(/\s+/g, " ");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = (node as Element).tagName.toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "HEAD") return;
    if (tag === "BR") {
      out += "\n";
      return;
    }
    if (tag === "LI") out += "• ";
    // cells run together on one line; the row ends it
    if (tag === "TD" || tag === "TH") out += out.endsWith("\t") || out.endsWith("\n") || !out ? "" : "\t";
    for (const child of Array.from(node.childNodes)) walk(child);
    if (BLOCK.has(tag)) out += "\n";
  };
  walk(parsed.body);
  return out;
}

/**
 * Text as a markup may hold it: every line break a `\n` — including the soft
 * break (U+000B) PowerPoint and Word put on the clipboard, form feeds, and the
 * Unicode line and paragraph separators — and no other control character but
 * the tab. A control character shows as nothing on screen, prints as "?" in an
 * embedded font, and makes the saved annotation's rich text (`/RC`, which
 * external PDF viewers and AEC PDF read a text box from) malformed XML, losing all of it.
 */
export function markupText(text: string): string {
  return text.replace(/\r\n?|[\v\f\u2028\u2029]/g, "\n").replace(/[\u0000-\u0008\u000E-\u001F\u007F]/g, "");
}

/**
 * Tidy pasted text into something a fixed-font box can show: `markupText`'s
 * line breaks and nothing unprintable, tabs as spaces (canvas measures a tab as
 * nothing, so an untouched one would wrap wrongly), no trailing blanks, and no
 * runs of empty lines.
 */
function normalise(text: string): string {
  return markupText(text)
    .replace(/\t/g, "    ")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
}

/**
 * Place `text` as a text box markup, centred on `at` (or the last cursor
 * position over a page). Returns false if there was nothing to paste it onto.
 */
export function pasteTextMarkup(text: string, at?: { page: number; point: Point }): boolean {
  const app = useAppStore.getState();
  const store = useDocStore.getState();
  const doc = store.active();
  if (!doc) {
    app.setStatus("Open a document before pasting text");
    return false;
  }
  const truncated = text.length > MAX_CHARS;
  const body = normalise(truncated ? text.slice(0, MAX_CHARS) : text);
  if (!body) {
    app.setStatus("Nothing to paste — the clipboard holds only blank text");
    return false;
  }

  const where = at ?? getCursorPos() ?? { page: app.panes[app.activePane]?.currentPage ?? 0, point: { x: 0, y: 0 } };
  const page = Math.min(Math.max(0, where.page), doc.numPages - 1);

  const size = doc.pageSizes[page] ?? { w: 612, h: 792 };
  const rotated = Math.abs((doc.pageRotations[page] ?? 0) % 180) === 90;
  // markup coords live in the rotated view space, so the page box does too
  const pw = rotated ? size.h : size.w;
  const ph = rotated ? size.w : size.h;

  const d = toolProps("textbox", app.toolDefaults);
  const fs = d.fontSize;
  const face = [fs, d.fontFamily, d.bold, d.italic] as const;
  const maxWidth = Math.max(MIN_WIDTH, pw * MAX_WIDTH_FRAC);
  const margin = typeof d.textMargin === "number" && Number.isFinite(d.textMargin) ? Math.max(0, d.textMargin) : undefined;
  const hInset = margin !== undefined ? margin * 2 : 8;
  const vPad = margin !== undefined ? margin * 2 : BOX_PAD;

  // Start at the width the text wants, then widen to the limit if that leaves
  // the box taller than the sheet — a long paragraph reads better in a wide box
  // than in a tall thin one, but a short line should not be stretched to fit.
  const natural = longestLineWidth(body, ...face) + hInset;
  let w = Math.min(Math.max(natural, MIN_WIDTH), maxWidth);
  let lines = wrapText(body, Math.max(8, w - hInset + 8), ...face);
  const maxHeight = ph * 0.95;
  if (lines.length * fs * LINE_ADVANCE + vPad > maxHeight && w < maxWidth) {
    w = maxWidth;
    lines = wrapText(body, Math.max(8, w - hInset + 8), ...face);
  }

  const wanted = lines.length * fs * LINE_ADVANCE + vPad;
  const h = Math.min(wanted, maxHeight);
  const clipped = h < wanted;

  const origin = centreBoxIn(pw, ph, where.point, w, h);
  const m = createMarkup(doc.id, "textbox", page, [origin], {
    // the wrap is part of the markup: annotate.rs will not redo it
    text: lines.join("\n"),
    width: w,
    height: h,
    subject: d.subject || "Text",
  });
  store.addMarkup(doc.id, m);
  store.setSelection([m.id]);
  app.setTool("select");
  const notes = [
    truncated ? `only the first ${MAX_CHARS.toLocaleString()} characters` : "",
    clipped ? "taller than the page — resize it or split it up" : "",
  ].filter(Boolean);
  app.setStatus(
    `Text pasted as a text box, ${lines.length} line${lines.length === 1 ? "" : "s"}` +
      (notes.length ? ` (${notes.join("; ")})` : "") +
      " — double-click to edit",
  );
  return true;
}
