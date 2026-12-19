/**
 * AEC-style Workspace Dark Mode pure color & overlay helpers.
 *
 * Independent of the UI chrome theme (`light` / `dark` / `contrast`), Workspace
 * Dark Mode inverts the PDF drawing canvas and adapts markup lightness on screen
 * while leaving the underlying PDF bytes, saved annotations, flattened exports,
 * and printed output completely untouched.
 *
 * Kept free of `pdfjs` imports (just like `snap.ts` vs `snapContent.ts`) so
 * color adaptation is testable directly in Node without a Vite worker.
 */

import type { Point } from "../types";

export const DEFAULT_WORKSPACE_DARK_BG = "#000000";

export const DARK_WORKSPACE_PRESETS: { label: string; hex: string }[] = [
  { label: "Black", hex: "#000000" },
  { label: "Charcoal", hex: "#14161a" },
  { label: "CAD Slate", hex: "#1b222c" },
  { label: "Warm Dark", hex: "#1a1816" },
];

/** Four corners of an embedded raster image in PDF view space (points, y-down). */
export type PhotoQuad = [Point, Point, Point, Point];

/** Return a validated `#rrggbb` background color for Workspace Dark Mode. */
export function normalizeDarkBg(hex?: string): string {
  if (!hex) return DEFAULT_WORKSPACE_DARK_BG;
  const s = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    const r = s[1], g = s[2], b = s[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return DEFAULT_WORKSPACE_DARK_BG;
}

function parseRgb(color: string): [number, number, number] | null {
  const s = color.trim();
  if (!s || s === "none" || s === "transparent") return null;
  if (s.startsWith("#")) {
    const h = s.slice(1);
    if (h.length === 3 && /^[0-9a-fA-F]{3}$/.test(h)) {
      return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
    }
    if ((h.length === 6 || h.length === 8) && /^[0-9a-fA-F]+$/.test(h)) {
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    return null;
  }
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
  if (m) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(m[1])))),
      Math.max(0, Math.min(255, Math.round(Number(m[2])))),
      Math.max(0, Math.min(255, Math.round(Number(m[3])))),
    ];
  }
  return null;
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

function rgbToHsl(r255: number, g255: number, b255: number): [number, number, number] {
  const r = r255 / 255;
  const g = g255 / 255;
  const b = b255 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d < 1e-7) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s < 1e-7) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(h + 1 / 3) * 255),
    Math.round(hue2rgb(h) * 255),
    Math.round(hue2rgb(h - 1 / 3) * 255),
  ];
}

/** WCAG 2.1 relative luminance in `[0, 1]`. */
export function relativeLuminance(r255: number, g255: number, b255: number): number {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r255) + 0.7152 * lin(g255) + 0.0722 * lin(b255);
}

/**
 * Adapt a markup color for display over a dark workspace background, matching
 * AEC PDF's Dark Mode behavior:
 *
 * - Preserves exact HSL hue and saturation while inverting lightness (`1 - L`),
 *   so black becomes white, white maps onto `darkBg`, and colored lines keep
 *   their identity (blue stays blue, red stays red, yellow stays yellow).
 * - For `"stroke"` roles (lines, text, hatches) whose original paper color was
 *   dark or medium (`L <= 0.62`), enforces a gentle minimum perceptual
 *   luminance (`>= 0.24`) while preserving hue & saturation so deep saturated
 *   blues/purples/reds remain crisp on black instead of sinking into the canvas.
 * - White/near-white (`S < 0.04`) interpolates directly onto `darkBg` so
 *   white-filled shapes and white masks match custom charcoal/slate tones.
 */
export function adaptColorForDarkWorkspace(
  color: string,
  darkBg = DEFAULT_WORKSPACE_DARK_BG,
  role: "stroke" | "fill" = "stroke",
): string {
  const rgb = parseRgb(color);
  if (!rgb) return color;
  const bgRgb = parseRgb(normalizeDarkBg(darkBg)) ?? [0, 0, 0];
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);

  // Achromatic colors (black -> white, white -> darkBg, grays interpolated cleanly)
  if (s < 0.04) {
    const t = 1 - l; // 1 for black, 0 for white
    return rgbToHex(
      bgRgb[0] + (255 - bgRgb[0]) * t,
      bgRgb[1] + (255 - bgRgb[1]) * t,
      bgRgb[2] + (255 - bgRgb[2]) * t,
    );
  }

  // Colored hues: invert lightness while preserving hue & saturation
  const [, , bgL] = rgbToHsl(bgRgb[0], bgRgb[1], bgRgb[2]);
  let invL = bgL + (1 - bgL) * (1 - l);
  let out = hslToRgb(h, s, invL);

  // Perceptual legibility floor for dark/medium ink strokes & text (e.g. #2563eb blue)
  if (role === "stroke" && l <= 0.62) {
    const bgLum = relativeLuminance(bgRgb[0], bgRgb[1], bgRgb[2]);
    const targetLum = Math.min(0.45, bgLum + 0.24);
    if (relativeLuminance(out[0], out[1], out[2]) < targetLum) {
      let lo = invL;
      let hi = 0.88;
      for (let i = 0; i < 10; i++) {
        const mid = (lo + hi) / 2;
        const cand = hslToRgb(h, s, mid);
        if (relativeLuminance(cand[0], cand[1], cand[2]) < targetLum) lo = mid;
        else hi = mid;
      }
      invL = hi;
      out = hslToRgb(h, s, invL);
    }
  }

  return rgbToHex(out[0], out[1], out[2]);
}

/**
 * Copy only the embedded raster photo regions from the unmodified source page
 * canvas onto `photoCanvas`, so photographs keep their original natural colors
 * on top of the CSS-inverted Workspace Dark Mode canvas with zero extra PDF
 * renders.
 */
export function drawPhotoOverlay(
  photoCanvas: HTMLCanvasElement,
  srcCanvas: HTMLCanvasElement,
  box: { x: number; y: number; w: number; h: number },
  scale: number,
  quads: PhotoQuad[],
): void {
  if (!srcCanvas.width || !srcCanvas.height || box.w <= 0 || box.h <= 0 || quads.length === 0) {
    if (photoCanvas.width) {
      photoCanvas.width = 0;
      photoCanvas.height = 0;
    }
    return;
  }
  if (photoCanvas.width !== srcCanvas.width || photoCanvas.height !== srcCanvas.height) {
    photoCanvas.width = srcCanvas.width;
    photoCanvas.height = srcCanvas.height;
  }
  photoCanvas.style.left = srcCanvas.style.left;
  photoCanvas.style.top = srcCanvas.style.top;
  photoCanvas.style.width = srcCanvas.style.width;
  photoCanvas.style.height = srcCanvas.style.height;

  const ctx = photoCanvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, photoCanvas.width, photoCanvas.height);

  const sx = srcCanvas.width / box.w;
  const sy = srcCanvas.height / box.h;
  const bx0 = box.x;
  const by0 = box.y;
  const bx1 = box.x + box.w;
  const by1 = box.y + box.h;

  ctx.save();
  ctx.beginPath();
  let any = false;
  for (const q of quads) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of q) {
      const cx = p.x * scale;
      const cy = p.y * scale;
      if (cx < minX) minX = cx;
      if (cy < minY) minY = cy;
      if (cx > maxX) maxX = cx;
      if (cy > maxY) maxY = cy;
    }
    if (maxX < bx0 || minX > bx1 || maxY < by0 || minY > by1) continue;
    any = true;
    ctx.moveTo((q[0].x * scale - bx0) * sx, (q[0].y * scale - by0) * sy);
    ctx.lineTo((q[1].x * scale - bx0) * sx, (q[1].y * scale - by0) * sy);
    ctx.lineTo((q[2].x * scale - bx0) * sx, (q[2].y * scale - by0) * sy);
    ctx.lineTo((q[3].x * scale - bx0) * sx, (q[3].y * scale - by0) * sy);
    ctx.closePath();
  }
  if (any) {
    ctx.clip();
    ctx.drawImage(srcCanvas, 0, 0);
  }
  ctx.restore();
}
