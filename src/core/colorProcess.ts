/**
 * Colour processing, frontend half.
 *
 * The authoritative implementation is `src-tauri/src/color.rs`, which rewrites a
 * page's content stream. **This file is the same maths a second time**, and the
 * two must stay in step — the same standing arrangement `core/hatch.ts` has with
 * `annotate.rs`'s `paint_hatch`. It exists because the frontend needs the
 * transform in two places the engine cannot serve:
 *
 * * **The dialog's live preview.** Round-tripping a 42MB drawing set through the
 *   engine for every drag of a slider is not a preview, it is a wait. Applying
 *   the same map to the pixels of a page already rendered by pdf.js is instant,
 *   and for every mode except Modify Colors (which anti-aliasing blurs at the
 *   edges) it is exactly what the engine will produce.
 * * **Markups.** A markup is not page content — it is a colour, a fill and
 *   possibly a raster in the app's own model, saved as an annotation. Processing
 *   one is a change to those fields, not a content-stream rewrite, so the engine
 *   has nothing to act on. The one exception is a *snapshot*, whose `imageData`
 *   is a captured PDF; that goes to the engine like any other page.
 *
 * Processing a markup is **applied, not overlaid**: the result is written into
 * the markup's ordinary fields and the originals are kept in `colorSource`. That
 * is what makes it work everywhere without a second code path — the SVG overlay,
 * the appearance stream, Flatten, the flattened export and every other viewer
 * all read `color`/`fillColor`/`imageData` and know nothing about processing.
 * Re-applying always starts from `colorSource`, so dragging a slider does not
 * compound, and clearing it puts the markup back exactly as it was.
 */
import type { ColorProcess, Markup } from "../types";
import { colorProcessPdf, isTauri } from "./commands";
import { useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";

export type RGB = [number, number, number];

// ------------------------------------------------------------- colour maths ---

/** Rec. 601 luma — the same weighting `color.rs` uses. */
export function luminance(c: RGB): number {
  return Math.min(1, Math.max(0, 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]));
}

function dist(a: RGB, b: RGB): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** The tolerance slider is 0..1 of the RGB cube's diagonal. */
function tolerance(p: ColorProcess): number {
  return Math.min(1, Math.max(0, p.tolerance ?? 0)) * Math.sqrt(3);
}

export function hexToRgb(hex: string): RGB {
  const h = (hex || "").trim().replace(/^#/, "");
  if (h.length < 6) return [0, 0, 0];
  const p = (i: number) => (parseInt(h.slice(i, i + 2), 16) || 0) / 255;
  return [p(0), p(2), p(4)];
}

export function rgbToHex(c: RGB): string {
  const b = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0");
  return `#${b(c[0])}${b(c[1])}${b(c[2])}`;
}

function toHsl(c: RGB): [number, number, number] {
  const [r, g, b] = c;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max - min < 1e-9) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  return [(h + 360) % 360, s, l];
}

function fromHsl(h: number, s: number, l: number): RGB {
  if (s <= 1e-9) return [l, l, l];
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const seg = Math.floor(h / 60) % 6;
  const [r, g, b] = seg === 0 ? [c, x, 0] : seg === 1 ? [x, c, 0] : seg === 2 ? [0, c, x] : seg === 3 ? [0, x, c] : seg === 4 ? [x, 0, c] : [c, 0, x];
  const cl = (v: number) => Math.min(1, Math.max(0, v + m));
  return [cl(r), cl(g), cl(b)];
}

/**
 * The new colour for `c`, or `null` to leave it exactly as it is.
 *
 * `null` is not an optimisation: an untouched colour keeps its original operator
 * in the engine, and its original hex here, which is what lets Modify Colors
 * change three greys on a sheet and nothing else.
 */
export function mapColor(p: ColorProcess, c: RGB): RGB | "clear" | null {
  switch (p.mode) {
    case "grayscale": {
      const l = luminance(c);
      return [l, l, l];
    }
    case "blackAndWhite": {
      const v = luminance(c) > (p.threshold ?? 0.5) ? 1 : 0;
      return [v, v, v];
    }
    case "colorize": {
      const to = hexToRgb(p.toColor ?? "#000000");
      if (p.scaleColor === false) return to;
      const from = hexToRgb(p.fromColor ?? "#ffffff");
      const t = luminance(c);
      return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t];
    }
    case "luminosity": {
      const [h, s, l] = toHsl(c);
      return fromHsl(h, s, Math.min(1, Math.max(0, l + (p.amount ?? 0))));
    }
    case "saturation": {
      const [h, s, l] = toHsl(c);
      return fromHsl(h, Math.min(1, Math.max(0, s * (1 + (p.amount ?? 0)))), l);
    }
    case "hue": {
      const [h, s, l] = toHsl(c);
      return fromHsl((((h + (p.amount ?? 0)) % 360) + 360) % 360, s, l);
    }
    case "modify":
    case "modifyImages": {
      const tol = tolerance(p);
      for (const pair of p.pairs ?? []) {
        // An empty `to` is "no colour": the engine stops painting the marks
        // drawn in it, and on pixels the nearest true equivalent is transparency.
        if (dist(c, hexToRgb(pair.from)) <= tol) return pair.to.trim() ? hexToRgb(pair.to) : "clear";
      }
      return null;
    }
    default:
      return null;
  }
}

/** Mask Images: does this colour become transparent? */
export function masksColor(p: ColorProcess, c: RGB): boolean {
  return p.mode === "mask" && dist(c, hexToRgb(p.maskColor ?? "#ffffff")) <= tolerance(p);
}

/**
 * `mapColor` over a hex string. Returns the input untouched when nothing
 * applies, and `""` — the app's "no colour" — when it maps to nothing.
 */
export function mapHex(p: ColorProcess, hex: string): string {
  if (!hex) return hex;
  const out = mapColor(p, hexToRgb(hex));
  if (out === "clear") return "";
  return out ? rgbToHex(out) : hex;
}

/**
 * Apply the map to RGBA pixels in place.
 *
 * Shared by the dialog's preview and by markup images, which is the point: what
 * the preview shows and what the markup becomes cannot drift apart if they are
 * the same loop.
 */
export function processPixels(p: ColorProcess, data: Uint8ClampedArray): void {
  const mask = p.mode === "mask";
  for (let i = 0; i < data.length; i += 4) {
    // A fully transparent pixel has no colour to speak of, and mapping one to
    // (say) white would make it visible the moment anything composites it.
    if (data[i + 3] === 0) continue;
    const c: RGB = [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255];
    if (mask) {
      if (masksColor(p, c)) data[i + 3] = 0;
      continue;
    }
    const out = mapColor(p, c);
    if (!out) continue;
    if (out === "clear") {
      data[i + 3] = 0;
      continue;
    }
    data[i] = Math.round(Math.min(1, Math.max(0, out[0])) * 255);
    data[i + 1] = Math.round(Math.min(1, Math.max(0, out[1])) * 255);
    data[i + 2] = Math.round(Math.min(1, Math.max(0, out[2])) * 255);
  }
}

// ----------------------------------------------------------------- rasters ---

/**
 * Process a raster dataURL and return a new one.
 *
 * PNG out regardless of what went in: masking needs an alpha channel a JPEG
 * cannot carry, and re-compressing a JPEG on every slider drag would visibly
 * rot the image.
 */
export async function processImageDataUrl(p: ColorProcess, dataUrl: string): Promise<string> {
  const img = await loadImage(dataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || !canvas.width || !canvas.height) return dataUrl;
  ctx.drawImage(img, 0, 0);
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
  processPixels(p, frame.data);
  ctx.putImageData(frame, 0, 0);
  return canvas.toDataURL("image/png");
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("could not read that image"));
    img.src = src;
  });
}

// ---------------------------------------------------------------- markups ----

/** One colour a markup is drawn in, and where. */
export interface MarkupColor {
  color: string;
  /** "outline", "fill", "hatch", "arrow tip" — joined when a colour is several. */
  where: string;
  count: number;
}

/**
 * The colours the selected markups are actually drawn in.
 *
 * The Properties panel offers these rather than a colour picker, for the same
 * reason the page dialog offers the page's own palette — and here the trap is
 * sharper. A markup drawn with the app's default is `#e5484d`, which reads as
 * "red" and is nowhere near `#ff0000`: picking pure red out of a colour wheel
 * misses it by six times the widest tolerance the slider offers, and the pass
 * then does nothing at all with no way to see why.
 *
 * Reads the *unprocessed* appearance, so the list does not change under you as
 * processing is applied and re-applied.
 */
export function markupPalette(sel: Markup[]): MarkupColor[] {
  const out = new Map<string, MarkupColor>();
  const note = (color: string | undefined, where: string) => {
    if (!color) return;
    const key = color.toLowerCase();
    const seen = out.get(key);
    if (!seen) {
      out.set(key, { color: key, where, count: 1 });
    } else {
      seen.count++;
      if (!seen.where.includes(where)) seen.where += `, ${where}`;
    }
  };
  for (const m of sel) {
    const src = sourceOf(m);
    // A picture (including an image/PDF stamp) has no stroke to speak of — see PICTURE_TYPES in the panel.
    const isPictureStamp = m.type === "stamp" && !!src.imageData;
    if (m.type !== "image" && m.type !== "snapshot" && !isPictureStamp) note(src.color, "outline");
    note(src.fillColor, "fill");
    note(src.hatchColor, "hatch");
    note(src.endingFill, "arrow tip");
  }
  return [...out.values()].sort((a, b) => b.count - a.count);
}

/**
 * Would applying `p` leave nothing of this markup?
 *
 * A markup's outline colour has no "off": `color` is what it is drawn and listed
 * in, and blanking it would leave an invisible markup that is still selectable,
 * still in the Markups List and impossible to find again. So when *every* colour
 * a markup uses maps to "no colour", the markup itself goes — which is what
 * "replace it with nothing" plainly means, and is undoable like any other edit.
 * A picture is never removed this way: its pixels go transparent instead, and
 * whether any are left is not something a colour rule can know.
 */
export function wouldRemove(m: Markup, p: ColorProcess): boolean {
  if (m.type === "image" || m.type === "snapshot" || (m.type === "stamp" && !!sourceOf(m).imageData)) return false;
  const src = sourceOf(m);
  const used = [src.color, src.fillColor, src.hatchColor, src.endingFill].filter((c): c is string => !!c);
  if (!used.length) return false;
  return used.every((c) => mapColor(p, hexToRgb(c)) === "clear");
}

/** The appearance a markup had before any processing — what a re-apply starts from. */
function sourceOf(m: Markup): NonNullable<Markup["colorSource"]> {
  return (
    m.colorSource ?? {
      imageData: m.imageData,
      color: m.color,
      fillColor: m.fillColor,
      hatchColor: m.hatch?.color,
      endingFill: m.endingFill,
    }
  );
}

/**
 * The colour half of processing one markup, off its unprocessed source.
 *
 * Rasters are asynchronous and are handled by the caller; everything here is a
 * hex string and settles immediately, so the panel's colour swatches never lag
 * a frame behind the image.
 */
function processedColors(m: Markup, p: ColorProcess): Partial<Markup> {
  const src = sourceOf(m);
  // Mask Images is about pixels; there is nothing sensible it can do to a stroke.
  if (p.mode === "mask") return {};
  const patch: Partial<Markup> = {};
  // A markup's stroke has no "none": `color` is what the annotation is drawn and
  // listed in, and blanking it would leave an invisible markup that is still
  // selectable, still in the Markups List, and impossible to find again. So
  // "no colour" reaches the things that genuinely have an off state — the fill,
  // the ending fill and the pixels of a picture — and the panel says so.
  if (src.color) {
    const c = mapHex(p, src.color);
    if (c) patch.color = c;
  }
  if (src.fillColor) patch.fillColor = mapHex(p, src.fillColor);
  if (src.endingFill) patch.endingFill = mapHex(p, src.endingFill) || undefined;
  if (m.hatch && src.hatchColor) {
    const h = mapHex(p, src.hatchColor);
    if (h) patch.hatch = { ...m.hatch, color: h };
  }
  return patch;
}

/**
 * Apply `p` (or clear processing, with `null`) to `ids` in `docId`.
 *
 * One undo step covers the lot, including the rasters — which is why the whole
 * thing is assembled before anything is written back: a markup whose image
 * finished processing a tick after its stroke colour would be two steps on the
 * stack, and undoing once would leave a half-processed markup on the page.
 */
export async function applyColorProcess(docId: string, ids: string[], p: ColorProcess | null): Promise<void> {
  const store = useDocStore.getState();
  const app = useAppStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc) return;
  const chosen = doc.markups.filter((m) => ids.includes(m.id));
  if (!chosen.length) return;

  const patches = new Map<string, Partial<Markup>>();
  const removing = new Set<string>();
  let failed = 0;
  for (const m of chosen) {
    if (p && wouldRemove(m, p)) {
      removing.add(m.id);
      continue;
    }
    const src = sourceOf(m);
    if (!p) {
      // Clearing restores every field processing could have touched, and drops
      // the record of it. A markup that was never processed is left alone.
      if (!m.colorSource) continue;
      patches.set(m.id, {
        imageData: src.imageData,
        color: src.color ?? m.color,
        fillColor: src.fillColor,
        endingFill: src.endingFill,
        hatch: m.hatch ? { ...m.hatch, color: src.hatchColor } : m.hatch,
        colorProcess: undefined,
        colorSource: undefined,
      });
      continue;
    }
    const colors = processedColors(m, p);
    // Did anything actually move? A markup whose colours this rule does not
    // match must not come away *marked* as processed — the panel would then
    // offer to "Remove" processing that never happened, and the run would
    // report success for a pass that did nothing. This is the markup-side twin
    // of "Nothing matched" on the page.
    let changed = Object.entries(colors).some(([k, v]) => JSON.stringify(v) !== JSON.stringify((m as unknown as Record<string, unknown>)[k]));
    let image: string | undefined;
    if (src.imageData) {
      try {
        image = await processMarkupImage(m.type, src.imageData, p);
        changed = changed || image !== m.imageData;
      } catch (e) {
        failed++;
        app.setStatus(`Could not process that image: ${e}`);
      }
    }
    if (!changed) continue;
    patches.set(m.id, { ...colors, ...(image ? { imageData: image } : {}), colorProcess: p, colorSource: src });
  }
  if (!patches.size && !removing.size) {
    app.setStatus(
      p
        ? "Nothing to change — none of the selected markups is drawn in a colour this matches"
        : "None of the selected markups has colour processing to remove",
    );
    return;
  }

  // One `commit` for the patched *and* the removed, so the whole thing is a
  // single undo step. Two calls would let Ctrl+Z put half of it back.
  const next = doc.markups
    .filter((m) => !removing.has(m.id))
    .map((m) => (patches.has(m.id) ? { ...m, ...patches.get(m.id), modifiedAt: Date.now() } : m));
  store.commit(docId, next);
  if (removing.size) store.setSelection(doc.markups.filter((m) => !removing.has(m.id) && ids.includes(m.id)).map((m) => m.id));

  if (!p) {
    app.setStatus("Colour processing removed");
    return;
  }
  if (failed) return;
  const bits: string[] = [];
  if (patches.size) bits.push(`applied to ${patches.size} markup${patches.size === 1 ? "" : "s"}`);
  if (removing.size) bits.push(`removed ${removing.size} markup${removing.size === 1 ? "" : "s"} that would have had nothing left`);
  app.setStatus(`Colour processing ${bits.join(", ")} — Ctrl+Z undoes it`);
}

/**
 * A markup's raster, processed. A snapshot's `imageData` is a captured *PDF*, so
 * it goes through the engine — the same operator-level rewrite a page gets, which
 * is what keeps a capture vector after it has been greyscaled.
 */
async function processMarkupImage(type: string, data: string, p: ColorProcess): Promise<string> {
  if (type === "snapshot" || data.startsWith("data:application/pdf")) {
    if (!isTauri) throw new Error("processing a snapshot needs the desktop app");
    return colorProcessPdf(data, p);
  }
  return processImageDataUrl(p, data);
}
