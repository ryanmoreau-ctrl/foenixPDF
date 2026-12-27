import { getPdfjs, peekPdfjs, type PDFPageProxy } from "./pdfjs";
import { clipboardWriteText, isTauri } from "./commands";
import type { NativeTextBox } from "./nativeRender";

let measureCtx: CanvasRenderingContext2D | null = null;
function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (!measureCtx && typeof document !== "undefined") {
    measureCtx = document.createElement("canvas").getContext("2d");
  }
  return measureCtx;
}

/**
 * Build a selectable transparent text layer straight from PDFium's view-space
 * `NativeTextBox[]` — zero `pdf.js` worker needed! Every span is positioned via
 * `--scale-factor`, so zoom changes cost one CSS variable with no DOM rebuild.
 */
export function mountNativeTextLayer(boxes: NativeTextBox[], container: HTMLElement): TextLayerHandle {
  container.removeAttribute("data-main-rotation");
  container.replaceChildren();
  const frag = document.createDocumentFragment();
  const ctx = getMeasureCtx();
  let lastY: number | null = null;
  let lastH = 0;

  for (const b of boxes) {
    if (!b.str) continue;
    const isVert = b.str.length >= 2 && b.h > b.w * 1.8;
    const isDiag = !isVert && b.str.length >= 4 && b.h > b.w * 0.55;
    const rawH = isVert
      ? b.w
      : isDiag
        ? Math.min(b.h, Math.hypot(b.w, b.h) / Math.max(1, b.str.length * 0.55))
        : b.h;
    const h = Math.max(2, rawH);
    if (lastY !== null && Math.abs(b.y - lastY) > Math.max(h, lastH) * 0.55) {
      frag.appendChild(document.createElement("br"));
    }
    const span = document.createElement("span");
    span.textContent = b.str;
    span.style.left = `calc(${b.x}px * var(--scale-factor))`;
    span.style.top = `calc(${b.y}px * var(--scale-factor))`;
    span.style.fontSize = `calc(${h}px * var(--scale-factor))`;
    span.style.fontFamily = "sans-serif";
    if (isVert) {
      span.style.writingMode = "vertical-rl";
      if (ctx && b.h > 0.25) {
        ctx.font = `${h}px sans-serif`;
        const mw = ctx.measureText(b.str).width;
        if (mw > 0.25) {
          const sy = Math.max(0.2, Math.min(4.0, b.h / mw));
          if (Math.abs(sy - 1) > 0.02) {
            span.style.transform = `scaleY(${sy.toFixed(4)})`;
          }
        }
      }
    } else if (ctx && b.w > 0.25) {
      ctx.font = `${h}px sans-serif`;
      const mw = ctx.measureText(b.str).width;
      if (mw > 0.25) {
        const sx = Math.max(0.2, Math.min(4.0, b.w / mw));
        if (Math.abs(sx - 1) > 0.02) {
          span.style.transform = `scaleX(${sx.toFixed(4)})`;
        }
      }
    }
    frag.appendChild(span);
    lastY = b.y;
    lastH = h;
  }
  container.appendChild(frag);
  return {
    update: () => {
      /* CSS calc(... * var(--scale-factor)) scales every span automatically. */
    },
    destroy: () => {
      container.replaceChildren();
    },
  };
}

/**
 * Selectable page text — the words already in the PDF, including anything a
 * markup was flattened into. The page is drawn as pixels, so there is nothing
 * on screen to select: what makes it selectable is pdf.js's text layer, one
 * transparent span per text run positioned over the raster, which the browser
 * then selects and copies natively.
 *
 * Only the Select Text tool mounts it (`PageView`) — it covers the page, so any
 * other tool would find its clicks going to the text instead of the markups.
 */

/** A text layer mounted in a container. */
export interface TextLayerHandle {
  /** Re-measure the runs for a new zoom (the positions themselves are CSS). */
  update(scale: number): void;
  /** Stop a render still streaming in and empty the container. */
  destroy(): void;
}

/**
 * Build the layer into `container`, which must carry `--scale-factor: <scale>`
 * — pdf.js sizes and positions every run in those units, which is why a zoom
 * costs one CSS variable rather than a rebuild. `update` re-measures only the
 * horizontal squeeze each run gets to match the width it has in the raster.
 *
 * Synchronous on purpose: the caller gets something it can cancel with before
 * the text has arrived, since the tool can be left again in the same breath.
 */
export function mountTextLayer(page: PDFPageProxy, container: HTMLElement, scale: number): TextLayerHandle {
  let layer: InstanceType<(typeof import("pdfjs-dist"))["TextLayer"]> | null = null;
  let cancelled = false;
  let pendingScale = scale;

  const start = (pdfjs: typeof import("pdfjs-dist")) => {
    if (cancelled) return;
    layer = new pdfjs.TextLayer({
      // Un-normalised, as the pdf.js viewer does it: the runs then line up with
      // the glyphs that were actually painted, and the text is normalised on the
      // way out instead (`selectedPageText`).
      textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
      container,
      viewport: page.getViewport({ scale: pendingScale }),
    });
    // Cancelling rejects this, and a page whose text cannot be read simply has
    // none to select — there is nothing to report either way.
    layer.render().catch(() => void 0);
  };

  const loaded = peekPdfjs();
  if (loaded) start(loaded);
  else void getPdfjs().then(start).catch(() => void 0);

  return {
    update: (s: number) => {
      pendingScale = s;
      layer?.update({ viewport: page.getViewport({ scale: s }) });
    },
    destroy: () => {
      cancelled = true;
      layer?.cancel();
      container.replaceChildren();
    },
  };
}

/**
 * What the user has selected in a page's text layer, ready for the clipboard.
 * Empty unless the selection is in a text layer, so a selected label elsewhere
 * in the UI is left to the browser.
 */
export function selectedPageText(): string {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return "";
  const node = sel.anchorNode;
  const el = node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement;
  if (!el?.closest(".text-layer")) return "";
  const raw = sel.toString();
  const pdfjs = peekPdfjs();
  const text = pdfjs ? String(pdfjs.normalizeUnicode(raw)) : raw.normalize("NFKC");
  // NULs reach the clipboard as a truncated string in some programs.
  return text.replace(/\0/g, "");
}

/**
 * Put text on the OS clipboard from a context menu or a shortcut — i.e. with no
 * `copy` event to fill in. Under Tauri that has to go through Rust: WebKitGTK
 * delivers neither the event nor `navigator.clipboard` outside an editable
 * element, which is the same reason paste is read natively (`core/commands.ts`).
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (!text) return;
  if (isTauri) await clipboardWriteText(text);
  else await navigator.clipboard?.writeText(text).catch(() => void 0);
}
