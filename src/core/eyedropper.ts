import { pickScreenColor } from "./commands";
import { useAppStore } from "../store/appStore";
import { readCanvasPixels } from "./glCompositor";

// ------------------------------------------------------------------ color math

/** Normalize a hex string (`#rgb`, `rgb`, `#rrggbb`, `rrggbb`) to lowercase `#rrggbb`. */
export function normalizeHex(raw: string): string | null {
  const s = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return `#${s}`.toLowerCase();
  }
  return null;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${ch(r)}${ch(g)}${ch(b)}`;
}

export function hexToRgb(hex: string): [number, number, number] {
  const norm = normalizeHex(hex) ?? "#000000";
  return [
    parseInt(norm.slice(1, 3), 16),
    parseInt(norm.slice(3, 5), 16),
    parseInt(norm.slice(5, 7), 16),
  ];
}

export interface Hsv {
  /** Hue in [0, 360). */
  h: number;
  /** Saturation in [0, 1]. */
  s: number;
  /** Value (brightness) in [0, 1]. */
  v: number;
}

export function hexToHsv(hex: string): Hsv {
  const [r8, g8, b8] = hexToRgb(hex);
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  const s = max === 0 ? 0 : d / max;
  return { h: h % 360, s, v: max };
}

export function hsvToHex(h: number, s: number, v: number): string {
  const hh = ((h % 360) + 360) % 360;
  const ss = Math.max(0, Math.min(1, s));
  const vv = Math.max(0, Math.min(1, v));
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let r = 0, g = 0, b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

/** Parse a computed CSS colour (`rgb(...)`, `rgba(...)`, `#rrggbb`) to `[r, g, b, a]`. */
export function parseCssColor(css: string | null | undefined): [number, number, number, number] | null {
  if (!css || css === "none" || css === "transparent") return null;
  const m = css.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
  if (m) {
    let a = 1;
    if (m[4] !== undefined) {
      a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    }
    if (!Number.isFinite(a) || a <= 0) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), Math.min(1, a)];
  }
  const hex = normalizeHex(css);
  if (hex) {
    const [r, g, b] = hexToRgb(hex);
    return [r, g, b, 1];
  }
  return null;
}

/** Standard source-over alpha composite onto an opaque `[r, g, b]` destination. */
function blendOver(dst: [number, number, number], src: [number, number, number, number]): [number, number, number] {
  const a = Math.max(0, Math.min(1, src[3]));
  if (a <= 0) return dst;
  if (a >= 1) return [src[0], src[1], src[2]];
  return [
    src[0] * a + dst[0] * (1 - a),
    src[1] * a + dst[1] * (1 - a),
    src[2] * a + dst[2] * (1 - a),
  ];
}

// --------------------------------------------------------------- recent colors

const RECENT_KEY = "foenix.recentColors";
const MAX_RECENT = 8;

let recentCache: string[] | null = null;
const recentListeners = new Set<() => void>();

export function getRecentColors(): string[] {
  if (recentCache) return recentCache;
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        recentCache = parsed
          .map((x) => (typeof x === "string" ? normalizeHex(x) : null))
          .filter((x): x is string => x !== null)
          .slice(0, MAX_RECENT);
        return recentCache;
      }
    }
  } catch {
    // ignore storage failures
  }
  recentCache = [];
  return recentCache;
}

export function recordRecentColor(hex: string): string[] {
  const norm = normalizeHex(hex);
  if (!norm) return getRecentColors();
  const next = [norm, ...getRecentColors().filter((c) => c !== norm)].slice(0, MAX_RECENT);
  recentCache = next;
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // ignore storage failures
  }
  for (const fn of recentListeners) fn();
  return next;
}

export function subscribeRecentColors(fn: () => void): () => void {
  recentListeners.add(fn);
  return () => recentListeners.delete(fn);
}

// ------------------------------------------------------------ pixel sampling

interface ImageSampleEntry {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

const imageSampleCache = new Map<string, ImageSampleEntry>();

/** Synchronously sample a cached `<image>` href; warms the cache on first miss. */
function sampleSvgImage(imgEl: SVGImageElement, clientX: number, clientY: number): [number, number, number, number] | null {
  const href = imgEl.getAttribute("href") ?? imgEl.getAttributeNS("http://www.w3.org/1999/xlink", "href");
  if (!href) return null;
  let entry = imageSampleCache.get(href);
  if (!entry) {
    const img = new Image();
    img.src = href;
    if (!img.complete || !img.naturalWidth || !img.naturalHeight) return null;
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    entry = { canvas: c, ctx };
    if (imageSampleCache.size > 32) imageSampleCache.clear();
    imageSampleCache.set(href, entry);
  }
  const r = imgEl.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const px = Math.floor(((clientX - r.left) / r.width) * entry.canvas.width);
  const py = Math.floor(((clientY - r.top) / r.height) * entry.canvas.height);
  if (px < 0 || py < 0 || px >= entry.canvas.width || py >= entry.canvas.height) return null;
  try {
    const d = entry.ctx.getImageData(px, py, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  } catch {
    return null;
  }
}

/** Accumulated CSS opacity from an SVG element up to its owning `<svg>`. */
function svgEffectiveOpacity(el: Element, rootSvg: Element | null): number {
  let op = 1;
  let cur: Element | null = el;
  while (cur && cur !== rootSvg) {
    const o = parseFloat(getComputedStyle(cur).opacity);
    if (Number.isFinite(o)) op *= o;
    cur = cur.parentElement;
  }
  return Math.max(0, Math.min(1, op));
}

/**
 * Sample a pixel inside the window at `(clientX, clientY)` plus an optional
 * magnified pixel patch around it for the loupe.
 *
 * Reads rendered PDF page canvases (`.page-raster`), thumbnails, SVG markups
 * layered above the PDF (fills, strokes, opacity, placed images), and UI chrome.
 */
function sampleWindow(
  clientX: number,
  clientY: number,
  overlay: HTMLElement,
  patchRadius: number,
): { rgb: [number, number, number]; patch: Uint8ClampedArray | null; patchSize: number } {
  const prevPe = overlay.style.pointerEvents;
  overlay.style.pointerEvents = "none";
  const stack = document.elementsFromPoint(clientX, clientY);
  overlay.style.pointerEvents = prevPe;

  const patchSize = patchRadius * 2 + 1;
  // Collect all stacked canvases (bottom-to-top: e.g. `.page-raster`, `.page-photo-overlay`, `.markup-canvas`).
  const canvasIndices: number[] = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i] instanceof HTMLCanvasElement) canvasIndices.push(i);
  }
  const canvasIdx = canvasIndices.length ? canvasIndices[canvasIndices.length - 1] : -1;

  let rgb: [number, number, number] = [255, 255, 255];
  let patch: Uint8ClampedArray | null = null;

  // 1. Base colour: composite all stacked canvases bottom-to-top (PDF page + photo overlay + Canvas2D markups)
  if (canvasIndices.length > 0) {
    for (const ci of canvasIndices) {
      const canvas = stack[ci] as HTMLCanvasElement;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) continue;
      const fx = ((clientX - rect.left) / rect.width) * canvas.width;
      const fy = ((clientY - rect.top) / rect.height) * canvas.height;
      const cx = Math.max(0, Math.min(canvas.width - 1, Math.floor(fx)));
      const cy = Math.max(0, Math.min(canvas.height - 1, Math.floor(fy)));
      try {
        const step = Math.max(1, Math.round(canvas.width / rect.width));
        const x0 = cx - patchRadius * step;
        const y0 = cy - patchRadius * step;
        const span = patchSize * step;
        const readX = Math.max(0, x0);
        const readY = Math.max(0, y0);
        const readX1 = Math.min(canvas.width, x0 + span);
        const readY1 = Math.min(canvas.height, y0 + span);
        const rw = readX1 - readX;
        const rh = readY1 - readY;
        if (rw > 0 && rh > 0) {
          const img = readCanvasPixels(canvas, readX, readY, rw, rh);
          if (!img) continue;
          if (!patch) {
            patch = new Uint8ClampedArray(patchSize * patchSize * 4);
            patch.fill(255);
          }
          for (let py = 0; py < patchSize; py++) {
            for (let px = 0; px < patchSize; px++) {
              const sx = x0 + px * step + (step >> 1);
              const sy = y0 + py * step + (step >> 1);
              const dstI = (py * patchSize + px) * 4;
              if (sx >= readX && sx < readX1 && sy >= readY && sy < readY1) {
                const srcI = ((sy - readY) * rw + (sx - readX)) * 4;
                const a = img[srcI + 3] / 255;
                if (a > 0) {
                  patch[dstI] = Math.round(img[srcI] * a + patch[dstI] * (1 - a));
                  patch[dstI + 1] = Math.round(img[srcI + 1] * a + patch[dstI + 1] * (1 - a));
                  patch[dstI + 2] = Math.round(img[srcI + 2] * a + patch[dstI + 2] * (1 - a));
                  patch[dstI + 3] = 255;
                }
              }
            }
          }
          const centerI = (patchRadius * patchSize + patchRadius) * 4;
          rgb = [patch[centerI], patch[centerI + 1], patch[centerI + 2]];
        }
      } catch {
        // tainted or unreadable canvas — fall back to HTML styles below
      }
    }
  } else {
    // Walk bottom-to-top compositing HTML backgrounds
    for (let i = stack.length - 1; i >= 0; i--) {
      const el = stack[i];
      if (el instanceof SVGElement) continue;
      const bg = parseCssColor(getComputedStyle(el).backgroundColor);
      if (bg) rgb = blendOver(rgb, bg);
    }
  }

  // 2. Composite SVG markups sitting above the canvas (in bottom-to-top paint order)
  const upperLimit = canvasIdx >= 0 ? canvasIdx : stack.length;
  let compositeHit = false;
  for (let i = upperLimit - 1; i >= 0; i--) {
    const el = stack[i];
    if (!(el instanceof SVGElement)) continue;
    const rootSvg = el.ownerSVGElement;
    // Skip selection chrome / handles / guides — only sample real markups (`<g data-mid>`)
    // or standalone SVG swatches outside `.markup-layer`.
    if (rootSvg?.classList.contains("markup-layer") && !el.closest("g[data-mid]")) continue;

    const groupOp = svgEffectiveOpacity(el, rootSvg);
    if (groupOp <= 0) continue;

    if (el instanceof SVGImageElement) {
      const px = sampleSvgImage(el, clientX, clientY);
      if (px) {
        rgb = blendOver(rgb, [px[0], px[1], px[2], px[3] * groupOp]);
        compositeHit = true;
      }
      continue;
    }

    const cs = getComputedStyle(el);
    const fillCol = parseCssColor(cs.fill);
    const fillOp = parseFloat(cs.fillOpacity);
    const effFillOp = (Number.isFinite(fillOp) ? fillOp : 1) * groupOp;
    const strokeCol = parseCssColor(cs.stroke);
    const strokeOp = parseFloat(cs.strokeOpacity);
    const effStrokeOp = (Number.isFinite(strokeOp) ? strokeOp : 1) * groupOp;
    const strokeW = parseFloat(cs.strokeWidth) || 0;

    if (el instanceof SVGGeometryElement) {
      const ctm = el.getScreenCTM();
      let inFill = false;
      let inStroke = false;
      if (ctm && rootSvg) {
        try {
          const pt = rootSvg.createSVGPoint();
          pt.x = clientX;
          pt.y = clientY;
          const local = pt.matrixTransform(ctm.inverse());
          if (fillCol && typeof el.isPointInFill === "function") {
            inFill = el.isPointInFill(local);
          }
          if (strokeCol && strokeW > 0 && typeof el.isPointInStroke === "function") {
            inStroke = el.isPointInStroke(local);
          }
        } catch {
          // fallback if CTM is singular
          inFill = !!fillCol;
          inStroke = !fillCol && !!strokeCol && strokeW > 0;
        }
      }
      const strokeFirst = (cs.paintOrder || "").startsWith("stroke");
      const applyFill = () => {
        if (inFill && fillCol) {
          rgb = blendOver(rgb, [fillCol[0], fillCol[1], fillCol[2], fillCol[3] * effFillOp]);
          compositeHit = true;
        }
      };
      const applyStroke = () => {
        if (inStroke && strokeCol) {
          rgb = blendOver(rgb, [strokeCol[0], strokeCol[1], strokeCol[2], strokeCol[3] * effStrokeOp]);
          compositeHit = true;
        }
      };
      if (strokeFirst) {
        applyStroke();
        applyFill();
      } else {
        applyFill();
        applyStroke();
      }
    } else if (el.tagName === "text" || el.tagName === "tspan") {
      if (fillCol) {
        rgb = blendOver(rgb, [fillCol[0], fillCol[1], fillCol[2], fillCol[3] * effFillOp]);
        compositeHit = true;
      }
    }
  }

  // Reflect the final composited markup/UI pixel in the loupe center cell
  if (patch && compositeHit) {
    const c = (patchRadius * patchSize + patchRadius) * 4;
    patch[c] = Math.round(rgb[0]);
    patch[c + 1] = Math.round(rgb[1]);
    patch[c + 2] = Math.round(rgb[2]);
    patch[c + 3] = 255;
  }

  return { rgb: [Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])], patch, patchSize };
}

// ------------------------------------------------------------ in-app loupe UI

function openInAppEyedropper(): Promise<string | null> {
  return new Promise((resolve) => {
    const RADIUS = 5;
    const GRID = RADIUS * 2 + 1; // 11x11 magnified pixel grid

    const overlay = document.createElement("div");
    overlay.className = "eyedropper-overlay";

    const loupe = document.createElement("div");
    loupe.className = "eyedropper-loupe";
    loupe.style.display = "none";

    const ring = document.createElement("div");
    ring.className = "eyedropper-ring";

    const gridCanvas = document.createElement("canvas");
    gridCanvas.width = GRID;
    gridCanvas.height = GRID;
    gridCanvas.className = "eyedropper-grid";
    const gridCtx = gridCanvas.getContext("2d");

    const reticle = document.createElement("div");
    reticle.className = "eyedropper-reticle";

    ring.appendChild(gridCanvas);
    ring.appendChild(reticle);

    const badge = document.createElement("div");
    badge.className = "eyedropper-badge";
    const dot = document.createElement("span");
    dot.className = "eyedropper-dot";
    const hexLabel = document.createElement("span");
    hexLabel.className = "eyedropper-hex";
    hexLabel.textContent = "#ffffff";
    badge.appendChild(dot);
    badge.appendChild(hexLabel);

    loupe.appendChild(ring);
    loupe.appendChild(badge);
    overlay.appendChild(loupe);
    document.body.appendChild(overlay);

    let raf = 0;
    let lastX = 0;
    let lastY = 0;
    let done = false;

    const cleanup = (removeNow: boolean) => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onCancel);
      if (removeNow) {
        overlay.remove();
      } else {
        // Keep the transparent capture layer until pointerup so the release
        // never fires a stray click onto a toolbar button or the PDF page.
        loupe.style.display = "none";
        const swallow = (ev: Event) => {
          ev.preventDefault();
          ev.stopPropagation();
        };
        const remove = () => {
          clearTimeout(timer);
          window.removeEventListener("pointerup", onUp, true);
          window.removeEventListener("click", swallow, true);
          overlay.remove();
        };
        const onUp = (ev: Event) => {
          swallow(ev);
          window.setTimeout(remove, 0);
        };
        const timer = window.setTimeout(remove, 400);
        window.addEventListener("pointerup", onUp, true);
        window.addEventListener("click", swallow, true);
      }
    };

    const finish = (hex: string | null, waitRelease = false) => {
      if (done) return;
      done = true;
      cleanup(!waitRelease);
      resolve(hex);
    };

    const renderAt = (x: number, y: number) => {
      const { rgb, patch, patchSize } = sampleWindow(x, y, overlay, RADIUS);
      const hex = rgbToHex(rgb[0], rgb[1], rgb[2]);

      if (gridCtx) {
        if (patch) {
          gridCtx.putImageData(new ImageData(patch, patchSize, patchSize), 0, 0);
        } else {
          gridCtx.fillStyle = hex;
          gridCtx.fillRect(0, 0, GRID, GRID);
        }
      }
      ring.style.borderColor = hex;
      dot.style.background = hex;
      hexLabel.textContent = hex;

      // Keep the loupe inside the viewport near right/bottom edges.
      const loupeW = 104;
      const loupeH = 128;
      const offset = 18;
      const left = x + offset + loupeW > window.innerWidth - 6 ? x - offset - loupeW : x + offset;
      const top = y + offset + loupeH > window.innerHeight - 6 ? y - offset - loupeH : y + offset;
      loupe.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
      loupe.style.display = "flex";
    };

    const onMove = (e: PointerEvent) => {
      lastX = e.clientX;
      lastY = e.clientY;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (!done) renderAt(lastX, lastY);
      });
    };

    const onDown = (e: PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.button !== 0) {
        finish(null, true);
        return;
      }
      const { rgb } = sampleWindow(e.clientX, e.clientY, overlay, 0);
      finish(rgbToHex(rgb[0], rgb[1], rgb[2]), true);
    };

    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      finish(null);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    };

    const onCancel = () => finish(null);

    overlay.addEventListener("pointermove", onMove);
    overlay.addEventListener("pointerdown", onDown);
    overlay.addEventListener("contextmenu", onContext);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onCancel);
  });
}

// ------------------------------------------------------------- public entry

interface WebEyeDropper {
  open: () => Promise<{ sRGBHex: string }>;
}

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

let picking = false;

/**
 * Pick a colour anywhere on screen or in the PDF.
 *
 * Uses the native OS screen sampler when available (`NSColorSampler` on macOS,
 * web `EyeDropper` on Windows WebView2 / Chromium), and falls back to the
 * in-app magnifying pixel loupe (Linux WebKitGTK / Safari / Firefox) so every
 * platform works without extra setup or permissions.
 */
export async function pickColorFromScreenOrPage(): Promise<string | null> {
  if (picking) return null;
  picking = true;
  const setStatus = useAppStore.getState().setStatus;
  setStatus("Eyedropper — click anywhere on the screen or PDF to pick a colour, Esc to cancel");
  try {
    // Let the popover close and repaint off-screen before sampling pixels.
    await nextFrame();

    // 1. Native macOS NSColorSampler via Tauri
    try {
      const native = await pickScreenColor();
      if (native !== "unsupported") {
        if (native) {
          const hex = normalizeHex(native) ?? native;
          recordRecentColor(hex);
          setStatus(`Picked colour ${hex}`);
          return hex;
        }
        setStatus("");
        return null;
      }
    } catch {
      // fall through to web EyeDropper or in-app loupe
    }

    // 2. Native Web EyeDropper (Windows WebView2 / Chrome / Edge)
    const EyeDropperCtor = (window as unknown as { EyeDropper?: new () => WebEyeDropper }).EyeDropper;
    if (typeof EyeDropperCtor === "function") {
      try {
        const res = await new EyeDropperCtor().open();
        const hex = normalizeHex(res.sRGBHex);
        if (hex) {
          recordRecentColor(hex);
          setStatus(`Picked colour ${hex}`);
          return hex;
        }
        setStatus("");
        return null;
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") {
          setStatus("");
          return null;
        }
        // fall through to in-app loupe on unexpected failure
      }
    }

    // 3. In-app magnifying pixel loupe (Linux WebKitGTK / Safari / Firefox / fallback)
    const hex = await openInAppEyedropper();
    if (hex) {
      recordRecentColor(hex);
      setStatus(`Picked colour ${hex}`);
      return hex;
    }
    setStatus("");
    return null;
  } finally {
    picking = false;
  }
}
