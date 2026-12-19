/**
 * Headers and footers — AEC PDF Document → Headers & Footers.
 *
 * Six boxes of text (left, centre and right, top and bottom of the page) with
 * tokens for the page number, the date, a Bates number and the file's own
 * details, in one font, at set margins, on a chosen run of pages. The engine
 * (`src-tauri/src/headers.rs`) writes them into the page content, marked so it
 * can find and replace them, and keeps these settings in the file: opening the
 * dialog on it again shows what was applied, and Apply replaces it. Applying is
 * one undoable step, like any other change to the pages.
 *
 * The tokens split in two. Those that are the same on every page — the date,
 * the file name, the author — are filled in here (`resolveFixed`); those that
 * differ page by page — `{page}`, `{pages}`, `{label}`, `{bates}` — go to the
 * engine as they are.
 */
import { applyHeaderFooter as applyCmd, isTauri, readAppFile, removeHeaderFooter as removeCmd, writeAppFile, type HeaderFooterSpec } from "./commands";
import { docSource, useDocStore, type OpenDoc } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { parsePageRange } from "./pageRange";
import { showAlert } from "./ask";

export type HfRange = "all" | "current" | "custom" | "odd" | "even" | "landscape" | "portrait";

export interface HeaderFooterSettings {
  version: 1;
  /** Header left, centre, right; footer left, centre, right. */
  boxes: string[];
  fontFamily: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  color: string;
  /** In points, from the edge of the page as displayed. */
  margins: { top: number; bottom: number; left: number; right: number };
  range: HfRange;
  custom: string;
  /** What `{page}` reads on the document's first page. */
  startNumber: number;
  bates: { prefix: string; suffix: string; digits: number; start: number };
}

export const BOX_NAMES = ["Header left", "Header centre", "Header right", "Footer left", "Footer centre", "Footer right"];

export function defaultHeaderFooter(): HeaderFooterSettings {
  return {
    version: 1,
    boxes: ["", "", "", "", "Page {page} of {pages}", ""],
    fontFamily: "Helvetica",
    fontSize: 10,
    bold: false,
    italic: false,
    underline: false,
    color: "#000000",
    // half an inch all round — AEC PDF and external PDF viewers' default
    margins: { top: 36, bottom: 36, left: 36, right: 36 },
    range: "all",
    custom: "",
    startNumber: 1,
    bates: { prefix: "", suffix: "", digits: 6, start: 1 },
  };
}

/** Settings read back from a file or a preset, with anything missing defaulted. */
export function parseSettings(json: string | null | undefined): HeaderFooterSettings | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Partial<HeaderFooterSettings>;
    const d = defaultHeaderFooter();
    const boxes = Array.from({ length: 6 }, (_, i) => (typeof raw.boxes?.[i] === "string" ? raw.boxes[i] : ""));
    return { ...d, ...raw, version: 1, boxes, margins: { ...d.margins, ...raw.margins }, bates: { ...d.bates, ...raw.bates } };
  } catch {
    return null;
  }
}

/** The Insert menu: what each token reads as, grouped as AEC PDF groups them. */
export const TOKENS: { group: string; items: { label: string; text: string }[] }[] = [
  {
    group: "Page Number",
    items: [
      { label: "1", text: "{page}" },
      { label: "Page 1", text: "Page {page}" },
      { label: "1 of 5", text: "{page} of {pages}" },
      { label: "Page 1 of 5", text: "Page {page} of {pages}" },
      { label: "1/5", text: "{page}/{pages}" },
      { label: "Page label (sheet number)", text: "{label}" },
    ],
  },
  {
    group: "Date",
    items: [
      { label: "20/10/2026", text: "{date:DD/MM/YYYY}" },
      { label: "20 October 2026", text: "{date:D MMMM YYYY}" },
      { label: "20 Oct 2026", text: "{date:D MMM YYYY}" },
      { label: "2026-10-20", text: "{date:YYYY-MM-DD}" },
      { label: "10/20/2026", text: "{date:MM/DD/YYYY}" },
      { label: "20.10.26", text: "{date:DD.MM.YY}" },
      { label: "14:05 (time)", text: "{date:HH:mm}" },
    ],
  },
  { group: "Bates Number", items: [{ label: "Bates number", text: "{bates}" }] },
  {
    group: "File Data",
    items: [
      { label: "File name", text: "{filename}" },
      { label: "File name without extension", text: "{basename}" },
      { label: "Full path", text: "{path}" },
      { label: "Folder", text: "{folder}" },
      { label: "Title", text: "{title}" },
      { label: "Author", text: "{author}" },
      { label: "Subject", text: "{subject}" },
    ],
  },
];

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** `{date:…}`'s format: YYYY YY MMMM MMM MM M DD D HH mm, as AEC PDF lists them. */
export function formatDate(d: Date, fmt: string): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const parts: Record<string, string> = {
    YYYY: String(d.getFullYear()),
    YY: pad(d.getFullYear() % 100),
    MMMM: MONTHS[d.getMonth()],
    MMM: MONTHS[d.getMonth()].slice(0, 3),
    MM: pad(d.getMonth() + 1),
    M: String(d.getMonth() + 1),
    DD: pad(d.getDate()),
    D: String(d.getDate()),
    HH: pad(d.getHours()),
    mm: pad(d.getMinutes()),
  };
  return fmt.replace(/YYYY|YY|MMMM|MMM|MM|M|DD|D|HH|mm/g, (t) => parts[t]);
}

/** Fill in the tokens that are the same on every page. */
export function resolveFixed(text: string, doc: Pick<OpenDoc, "name" | "path" | "meta">, now = new Date()): string {
  const path = doc.path ?? doc.name;
  const sep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const file: Record<string, string> = {
    filename: doc.name,
    basename: doc.name.replace(/\.pdf$/i, ""),
    path,
    folder: sep >= 0 ? path.slice(0, sep) : "",
    title: doc.meta?.title ?? "",
    author: doc.meta?.author ?? "",
    subject: doc.meta?.subject ?? "",
  };
  return text
    .replace(/\{date:([^}]*)\}/g, (_, fmt: string) => formatDate(now, fmt))
    .replace(/\{date\}/g, formatDate(now, "DD/MM/YYYY"))
    .replace(/\{(filename|basename|path|folder|title|author|subject)\}/g, (_, k: string) => file[k]);
}

/** Fill in the page tokens too — for the preview; the engine does this for the file. */
export function resolvePage(text: string, s: HeaderFooterSettings, doc: OpenDoc, page: number, nth: number): string {
  const b = s.bates;
  return text
    .replace(/\{pages\}/g, String(doc.numPages + s.startNumber - 1))
    .replace(/\{page\}/g, String(page + s.startNumber))
    .replace(/\{label\}/g, doc.pageLabels[page] ?? String(page + 1))
    .replace(/\{bates\}/g, `${b.prefix}${String(b.start + nth).padStart(b.digits, "0")}${b.suffix}`);
}

/** Whether a page is wider than it is tall as it is displayed (its /Rotate applied). */
function landscape(doc: OpenDoc, page: number): boolean {
  const size = doc.pageSizes[page];
  if (!size) return false;
  const turned = ((doc.pageRotations[page] ?? 0) / 90) % 2 !== 0;
  return turned ? size.h > size.w : size.w > size.h;
}

/** The 0-based pages the settings put headers and footers on. */
export function targetPages(s: HeaderFooterSettings, doc: OpenDoc, current: number): number[] {
  const all = Array.from({ length: doc.numPages }, (_, i) => i);
  switch (s.range) {
    case "current":
      return [current];
    case "custom":
      return parsePageRange(s.custom, doc.numPages);
    case "odd":
      return all.filter((p) => p % 2 === 0);
    case "even":
      return all.filter((p) => p % 2 === 1);
    case "landscape":
      return all.filter((p) => landscape(doc, p));
    case "portrait":
      return all.filter((p) => !landscape(doc, p));
    default:
      return all;
  }
}

/** Put the headers and footers on the document, replacing any it has. Undoable. */
export async function applyHeaderFooter(docId: string, s: HeaderFooterSettings, current: number): Promise<boolean> {
  const store = useDocStore.getState();
  const app = useAppStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc) return false;
  if (!isTauri) {
    void showAlert("Headers & Footers", "Headers and footers need the desktop app.");
    return false;
  }
  const pages = targetPages(s, doc, current);
  if (!pages.length) {
    void showAlert("Headers & Footers", "No pages match that page range.");
    return false;
  }
  const spec: HeaderFooterSpec = {
    settings: JSON.stringify(s),
    boxes: s.boxes.map((b) => resolveFixed(b, doc)),
    fontFamily: s.fontFamily,
    fontSize: s.fontSize,
    bold: s.bold,
    italic: s.italic,
    underline: s.underline,
    color: s.color,
    margins: [s.margins.top, s.margins.bottom, s.margins.left, s.margins.right],
    pages,
    startNumber: s.startNumber,
    labels: doc.pageLabels,
    bates: s.bates,
  };
  try {
    app.setStatus("Adding headers and footers…");
    const bytes = await applyCmd(docSource(doc), spec);
    await swapIn(doc, bytes);
    app.setStatus(`Headers and footers on ${pages.length} page${pages.length === 1 ? "" : "s"} — Ctrl+Z undoes it`);
    return true;
  } catch (e) {
    app.setStatus("");
    void showAlert("Headers & Footers failed", String(e));
    return false;
  }
}

/** Take every header and footer foenixPDF put on the document off. Undoable. */
export async function removeHeaderFooter(docId: string): Promise<boolean> {
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  if (!doc || !isTauri) return false;
  try {
    const bytes = await removeCmd(docSource(doc));
    await swapIn(doc, bytes);
    useAppStore.getState().setStatus("Headers and footers removed — Ctrl+Z undoes it");
    return true;
  } catch (e) {
    void showAlert("Removing headers and footers failed", String(e));
    return false;
  }
}

/**
 * The rewritten bytes in, as one undo step. Only page content changes — the
 * pages, their sizes, the outline and the markups are as they were — so the
 * document keeps all of it and only re-renders (`contentOnly`).
 */
async function swapIn(doc: OpenDoc, bytes: ArrayBuffer) {
  await useDocStore.getState().replaceBytes(
    doc.id,
    bytes,
    {
      markups: doc.markups,
      calibrations: doc.calibrations,
      bookmarks: doc.bookmarks,
      customColumns: doc.customColumns,
      layers: doc.layers,
      meta: doc.meta,
    },
    { contentOnly: true, changedPages: Array.from({ length: doc.numPages }, (_, i) => i) },
  );
}

// ------------------------------------------------------------- saved settings

const PRESETS_FILE = "header-footer.json";

export interface HfPreset {
  name: string;
  settings: HeaderFooterSettings;
}

export async function loadPresets(): Promise<HfPreset[]> {
  try {
    const raw = JSON.parse((await readAppFile(PRESETS_FILE)) ?? "[]") as { name?: string; settings?: unknown }[];
    return raw.flatMap((p) => {
      const settings = parseSettings(JSON.stringify(p.settings ?? null));
      return typeof p.name === "string" && settings ? [{ name: p.name, settings }] : [];
    });
  } catch {
    return [];
  }
}

export async function savePresets(presets: HfPreset[]): Promise<void> {
  await writeAppFile(PRESETS_FILE, JSON.stringify(presets, null, 2));
}
