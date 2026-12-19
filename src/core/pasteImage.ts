/**
 * Pasting an image from the *operating system's* clipboard — a screenshot, a
 * crop from a browser, a cell range from a spreadsheet — as an image markup.
 *
 * This is the one clipboard the app cannot look inside on its own: the markup
 * clipboard and the snapshot capture are ours and live in memory, but the OS
 * clipboard only reaches a web view through a real `paste` event, dispatched by
 * the browser in response to the user's own keystroke. That is why the Ctrl+V
 * handling in App.tsx deliberately does *not* call `preventDefault` — doing so
 * suppresses the paste event and with it the only path the bytes have in.
 */
import { createMarkup } from "./markupFactory";
import { centreBoxIn } from "./geometry";
import { getCursorPos } from "./cursor";
import { useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import type { Point } from "../types";

/**
 * Points per image pixel. An image off the clipboard carries no physical size,
 * so it is read at the 96 dpi the web assumes — the same rule a browser uses to
 * lay one out, which makes a pasted screenshot come out the size it looks on
 * screen rather than an arbitrary one.
 */
const PT_PER_PX = 72 / 96;

/** Leave a margin when an image has to be shrunk to fit the sheet. */
const FIT_MARGIN = 0.9;

/** The first image on a clipboard payload, or null if it carries none. */
export function clipboardImage(dt: DataTransfer | null): Blob | null {
  if (!dt) return null;
  // `items` is where a screenshot arrives (kind "file", no name); `files` covers
  // a file manager copying an actual image file.
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) return f;
    }
  }
  for (const f of Array.from(dt.files ?? [])) {
    if (f.type.startsWith("image/")) return f;
  }
  return null;
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error("could not read the image"));
    r.readAsDataURL(blob);
  });
}

function measure(dataUrl: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 1, h: img.naturalHeight || 1 });
    img.onerror = () => reject(new Error("that image could not be decoded"));
    img.src = dataUrl;
  });
}

/**
 * Place `blob` as an image markup, centred on `at` (or the last cursor position
 * over a page). Returns false if there was nothing to paste it onto.
 */
export async function pasteImageMarkup(blob: Blob, at?: { page: number; point: Point }): Promise<boolean> {
  const app = useAppStore.getState();
  const store = useDocStore.getState();
  const doc = store.active();
  if (!doc) {
    app.setStatus("Open a document before pasting an image");
    return false;
  }
  const where = at ?? getCursorPos() ?? { page: app.panes[app.activePane]?.currentPage ?? 0, point: { x: 0, y: 0 } };
  const page = Math.min(Math.max(0, where.page), doc.numPages - 1);

  let dataUrl: string;
  let px: { w: number; h: number };
  try {
    app.setStatus("Pasting image…");
    dataUrl = await readAsDataUrl(blob);
    px = await measure(dataUrl);
  } catch (e) {
    app.setStatus(`Could not paste the image: ${e instanceof Error ? e.message : e}`);
    return false;
  }

  const size = doc.pageSizes[page] ?? { w: 612, h: 792 };
  const rotated = Math.abs((doc.pageRotations[page] ?? 0) % 180) === 90;
  const pw = rotated ? size.h : size.w;
  const ph = rotated ? size.w : size.h;

  // Fit to the sheet, keeping the proportions: a 4K screenshot is 3000pt wide,
  // which would otherwise paste as a wall of image with its corner on the page.
  let w = px.w * PT_PER_PX;
  let h = px.h * PT_PER_PX;
  const fit = Math.min(1, (pw * FIT_MARGIN) / w, (ph * FIT_MARGIN) / h);
  w *= fit;
  h *= fit;

  const origin = centreBoxIn(pw, ph, where.point, w, h);
  const m = createMarkup(doc.id, "image", page, [origin], { imageData: dataUrl, width: w, height: h, subject: "Image" });
  store.addMarkup(doc.id, m);
  store.setSelection([m.id]);
  app.setTool("select");
  const shrunk = fit < 1 ? ` (scaled to ${Math.round(fit * 100)}% to fit the page)` : "";
  app.setStatus(`Image pasted, ${px.w}×${px.h}px${shrunk} — drag to move it, or the handles to resize`);
  return true;
}
