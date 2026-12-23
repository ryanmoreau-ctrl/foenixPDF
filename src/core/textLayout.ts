/**
 * Text measurement and line breaking.
 *
 * This lives in `core/` rather than beside the renderer because the Rust
 * appearance writer (`annotate.rs`) splits a text box's text on `\n` and does
 * **not** wrap. Anything that puts text into a markup therefore has to break the
 * lines itself, or the saved PDF disagrees with the screen — the on-screen SVG
 * wraps to the box, the exported annotation runs off the end of it. Pasting from
 * the OS clipboard is the case that made this matter: the text arrives as one
 * long paragraph and something has to decide where it breaks.
 */

import type { Calibration, ListStyle, Markup, Point, Preferences, TextAlign, TextRun } from "../types";
import { computeMeasurement, measurementLabel } from "./measure";

/**
 * A `font-family` value for a family name: quoted, with the generic fallback.
 * Installed families have names like "Font Awesome 7 Free" or "iA Writer Duo S",
 * which are not valid *unquoted* in CSS — the font shorthand a canvas takes
 * rejects them outright and keeps whatever font it had, so text would measure
 * in one face and draw in another.
 */
export function cssFontFamily(family: string): string {
  const f = family.replace(/["\\]/g, "").trim();
  if (!f || f === "sans-serif" || f === "serif" || f === "monospace") return f || "sans-serif";
  const twins = METRIC_TWINS[f.toLowerCase()];
  return [f, ...(twins ?? [])].map((n) => `"${n}"`).join(", ") + ", sans-serif";
}

/**
 * Faces drawn in place of a family that is seldom installed, the same ones the
 * engine embeds in its place (`ALIASES` in src-tauri/src/fonts.rs), so the
 * screen and the file agree.
 */
const METRIC_TWINS: Record<string, string[]> = {
  "arial narrow": ["Liberation Sans Narrow", "Nimbus Sans Narrow"],
};

/**
 * Advances already measured: canvas `font` string → character → width. Shared
 * by every width function, so re-wrapping each box on every render measures a
 * glyph once rather than once per line per render.
 */
const advances = new Map<string, Map<string, number>>();
let measurer: CanvasRenderingContext2D | null | undefined;

/** The one canvas text is measured on; `null` where there is none (unit tests, headless). */
function measuringContext(): CanvasRenderingContext2D | null {
  if (measurer === undefined) {
    try {
      measurer = document.createElement("canvas").getContext("2d");
    } catch {
      measurer = null;
    }
  }
  return measurer;
}

/**
 * How far below the top of a CSS line box of height `lineHeight` the text's
 * baseline sits, for this face: half the leading, then the font's ascent. The
 * in-place editor uses it to put its first line on the baseline the markup
 * draws at, so typing shows the text exactly where it will stay.
 */
export function cssBaselineInLine(fontSize: number, family: string, bold: boolean, italic: boolean, lineHeight: number): number {
  const ctx = measuringContext();
  let ascent = fontSize * 0.9;
  let descent = fontSize * 0.22;
  if (ctx) {
    ctx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}${fontSize}px ${cssFontFamily(family)}`;
    const mt = ctx.measureText("Hg");
    if (mt.fontBoundingBoxAscent) ascent = mt.fontBoundingBoxAscent;
    if (mt.fontBoundingBoxDescent) descent = mt.fontBoundingBoxDescent;
  }
  return (lineHeight - (ascent + descent)) / 2 + ascent;
}

/**
 * Splits text into what is drawn as one glyph: a character with the variation
 * selector, combining mark or zero-width joiner after it is one cluster ("⚠️"
 * is a colour emoji twice as wide as "⚠" plus nothing). Measured a code point
 * at a time, such text came out narrower than it draws, and a box fitted to it
 * was overrun. `null` where the platform has no `Intl.Segmenter`.
 */
const graphemes: Intl.Segmenter | null = (() => {
  try {
    return typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  } catch {
    return null;
  }
})();

/** Text with nothing in it that joins onto its neighbour — measured a character at a time. */
const SIMPLE = /^[\u0000-\u02ff]*$/;

function* clusters(s: string): Generator<string> {
  if (!graphemes || SIMPLE.test(s)) {
    yield* s;
    return;
  }
  for (const { segment } of graphemes.segment(s)) yield segment;
}

/**
 * A width function for the given face, in points. Falls back to a crude
 * per-character estimate when there is no canvas (unit tests, headless).
 *
 * A string is as wide as its characters' advances added up (each cluster's —
 * `clusters`) — never what the
 * canvas measures for the whole string, which is kerned. The engine writes each
 * line as one plain `Tj`, which is not: measured whole, "AWAY TO THE TOWER,
 * YAWATA AVE." came out 9.6pt narrower than the file draws it, so a box fitted
 * to it on screen had its text run through the border in the PDF. MarkupSvg
 * turns kerning (and ligatures) off on the text it draws, for the same reason.
 */
export function textWidth(fontSize: number, family: string, bold: boolean, italic: boolean): (s: string) => number {
  const ctx = measuringContext();
  if (!ctx) return (s: string) => s.length * fontSize * 0.55;
  const font = `${italic ? "italic " : ""}${bold ? "bold " : ""}${fontSize}px ${cssFontFamily(family)}`;
  let known = advances.get(font);
  if (!known) {
    known = new Map();
    advances.set(font, known);
  }
  const table = known;
  return (s: string) => {
    let w = 0;
    for (const ch of clusters(s)) {
      let a = table.get(ch);
      if (a === undefined) {
        // the canvas is shared, so another face may have been set on it since
        ctx.font = font;
        a = ctx.measureText(ch).width;
        table.set(ch, a);
      }
      w += a;
    }
    return w;
  };
}

/**
 * Greedy word wrap to `maxWidth` (the box width; the 8pt allowance for the
 * renderer's inset is taken off here, not by the caller).
 */
export function wrapText(text: string, maxWidth: number, fontSize: number, family: string, bold: boolean, italic: boolean): string[] {
  return wrapParagraphs(text, maxWidth, fontSize, family, bold, italic).lines;
}

/**
 * `wrapText`, saying also which lines end a paragraph — the last line of each
 * is set ragged when the text is justified, as in any word processor.
 */
export function wrapParagraphs(
  text: string, maxWidth: number | number[], fontSize: number, family: string, bold: boolean, italic: boolean,
): { lines: string[]; paraEnds: boolean[]; para: number[] } {
  const width = textWidth(fontSize, family, bold, italic);
  const out: string[] = [];
  const ends: boolean[] = [];
  const para: number[] = [];
  text.split("\n").forEach((p, pi) => {
    // a list paragraph wraps short of the others by its gutter
    const max = typeof maxWidth === "number" ? maxWidth : (maxWidth[pi] ?? maxWidth[0] ?? 0);
    if (!p) {
      out.push("");
      ends.push(true);
      para.push(pi);
      return;
    }
    let line = "";
    for (const word of p.split(" ")) {
      const cand = line ? line + " " + word : word;
      if (width(cand) > max - 8 && line) {
        out.push(line);
        ends.push(false);
        para.push(pi);
        line = word;
      } else {
        line = cand;
      }
    }
    out.push(line);
    ends.push(true);
    para.push(pi);
  });
  return { lines: out, paraEnds: ends, para };
}

/** Width of the longest line if nothing were wrapped — the natural box width. */
export function longestLineWidth(text: string, fontSize: number, family: string, bold: boolean, italic: boolean): number {
  const width = textWidth(fontSize, family, bold, italic);
  let max = 0;
  for (const line of text.split("\n")) max = Math.max(max, width(line));
  return max;
}

/**
 * The width `wrapText` is handed for a text box's or callout's text — the box
 * width for a text box, eight less for a callout (whose text then also loses
 * wrapText's own eight). Shared by the renderer, the engine payload and Fit Box
 * to Text, so the three cannot break a line in different places.
 */
export function wrapWidthFor(m: Markup): number {
  return boxWrapWidth(m);
}

/**
 * Each paragraph's list, one entry per paragraph of the text: `paraLists`
 * when the box has them; otherwise `listStyle` on every paragraph with text in
 * it (a box saved before lists were per paragraph), or on the first paragraph
 * of a box with no text yet (a tool default, so typing starts an item).
 * annotate.rs `paragraph_lists`.
 */
export function paragraphLists(m: Markup): (ListStyle | null)[] {
  const paras = (m.text ?? "").split("\n");
  if (m.paraLists) return paras.map((_, i) => (m.paraLists![i] || null) as ListStyle | null);
  const ls = m.listStyle === "bullet" || m.listStyle === "number" ? m.listStyle : null;
  if (!ls) return paras.map(() => null);
  if (paras.every((p) => !p)) return paras.map((_, i) => (i === 0 ? ls : null));
  return paras.map((p) => (p ? ls : null));
}

/**
 * Each paragraph's marker: a bullet, its number, or `null`. A run of numbered
 * paragraphs counts from 1, carrying on over blank plain lines between them;
 * any other paragraph with text in it starts the count again. An empty item
 * is still an item — it is where the next one is typed. annotate.rs `paragraph_markers`.
 */
export function paragraphMarkers(m: Markup): (string | null)[] {
  const paras = (m.text ?? "").split("\n");
  const lists = paragraphLists(m);
  let n = 0;
  return lists.map((ls, i) => {
    if (ls === "number") return `${++n}.`;
    if (ls === "bullet" || paras[i]) n = 0;
    return ls === "bullet" ? "•" : null;
  });
}

/**
 * Each paragraph's gutter, left of its lines: a bullet's is fixed, a number's
 * is wide enough for the box's longest "12.", so its items all line up. Worked
 * out from the font size and the markers alone, never by measuring, so the
 * engine (annotate.rs `paragraph_indents`) arrives at exactly the same numbers.
 */
export function paragraphIndents(m: Markup): number[] {
  const markers = paragraphMarkers(m);
  const digits = markers.reduce((d, mk) => (mk && mk !== "•" ? Math.max(d, mk.length - 1) : d), 1);
  return paragraphLists(m).map((ls) =>
    ls === "bullet" ? m.fontSize * 1.1 : ls === "number" ? m.fontSize * (0.6 * digits + 0.9) : 0,
  );
}

/**
 * Each line's list marker: its paragraph's (`paragraphMarkers`) on the
 * paragraph's first line, `null` on the rest. annotate.rs `line_markers`.
 */
export function lineMarkers(m: Markup, para: number[]): (string | null)[] {
  const mk = paragraphMarkers(m);
  return para.map((p, i) => (i === 0 || para[i - 1] !== p ? mk[p] ?? null : null));
}

/** Built-in default inner margin shown in Properties when `textMargin` is unset (pt). */
export const DEFAULT_TEXT_MARGIN = 4;

/** Normalized explicit text margin in PDF points, or `undefined` for legacy defaults. */
export function explicitTextMargin(m: Pick<Markup, "textMargin">): number | undefined {
  return typeof m.textMargin === "number" && Number.isFinite(m.textMargin)
    ? Math.max(0, m.textMargin)
    : undefined;
}

/**
 * Total vertical padding (top + bottom) inside a text box or callout, in pt.
 * Matches annotate.rs `box_vertical_pad`.
 */
export function boxVerticalPad(m: Markup): number {
  const pad = explicitTextMargin(m);
  if (pad !== undefined) return pad * 2;
  return m.type === "callout" ? 8 : 6;
}

/**
 * Distance from the top edge of a text box or callout to its first line's
 * baseline (before any shaped-box vertical centring `shapeTextDy`), in pt.
 * Matches annotate.rs `box_first_baseline_offset`.
 */
export function boxFirstBaselineOffset(m: Markup): number {
  const pad = explicitTextMargin(m);
  if (pad !== undefined) return pad + m.fontSize * 0.95;
  return m.fontSize * (m.type === "callout" ? 1.15 : 1.1);
}

/** Minimum box height needed for `lineCount` lines plus top/bottom margin. */
export function boxMinHeight(m: Markup, lineCount: number): number {
  return lineCount * m.fontSize * 1.25 + boxVerticalPad(m);
}

/**
 * Usable text column width inside a text box or callout, in pt (the width lines
 * wrap to and align across). Matches annotate.rs `text_column_width`.
 */
export function textColumnWidth(m: Markup, boxW?: number): number {
  const w = boxW ?? m.width ?? 120;
  const pad = explicitTextMargin(m);
  if (isShapedBox(m)) {
    // the shape's own width: a box an older version stretched draws its shape
    // at the size that fits, not across the whole box
    const a = shapeAspect(m.boxShape)!;
    const span = shapeFrame(m.boxShape, 0, 0, w, m.height ?? w * a).w * shapeWidthFactor(m);
    const inset = pad !== undefined ? pad * 2 : 8;
    return Math.max(0, span - inset);
  }
  if (pad !== undefined) return Math.max(0, w - pad * 2);
  return Math.max(0, m.type === "callout" ? w - 16 : w - 8);
}

/** `wrapWidthFor` before a list's gutter comes off it (`wrapText` subtracts 8pt). */
function boxWrapWidth(m: Markup): number {
  return textColumnWidth(m) + 8;
}

/**
 * A shaped text box (`boxShape`). Its text is wrapped to the part of the box
 * that is still inside the shape — this fraction of its width, plus the 8pt
 * `wrapText` keeps back — and centred: each line across the box, the block
 * down it (a triangle's at two-thirds down, where it is widest). annotate.rs
 * `shape_width_factor` / `shape_text_dy` are the same numbers.
 */
export function shapeWidthFactor(m: Markup): number {
  if (m.type !== "textbox") return 1;
  switch (m.boxShape) {
    case "circle":
      return 0.72;
    case "hexagon":
      return 0.78;
    case "triangle":
      return 0.55;
    default:
      return 1;
  }
}

export function isShapedBox(m: Markup): boolean {
  return m.type === "textbox" && !!m.boxShape && m.boxShape !== "rect";
}

/**
 * A shape's height over its width — a circle 1, an equilateral triangle and a
 * regular hexagon (points left and right) √3/2. `null` for the rectangle, which
 * may be any proportion. annotate.rs `shape_aspect` is the same table.
 */
export function shapeAspect(shape: string | undefined): number | null {
  switch (shape) {
    case "circle":
      return 1;
    case "hexagon":
    case "triangle":
      return Math.sqrt(3) / 2;
    default:
      return null;
  }
}

/**
 * Where a shape sits in its box: the largest one of its own proportions that
 * fits, centred. A circle stays a circle and a triangle equilateral whatever
 * the box is — the box is kept to the shape's proportions when it is drawn,
 * resized or fitted, but one an older version stretched must still draw true.
 */
export function shapeFrame(shape: string | undefined, x: number, y: number, w: number, h: number): { x: number; y: number; w: number; h: number } {
  const a = shapeAspect(shape);
  if (!a) return { x, y, w, h };
  const sw = Math.min(w, h / a);
  const sh = sw * a;
  return { x: x + (w - sw) / 2, y: y + (h - sh) / 2, w: sw, h: sh };
}

/** `w`×`h` brought to the shape's proportions — by the width, or (`byHeight`) the height. */
export function fitShapeSize(shape: string | undefined, w: number, h: number, byHeight = false): { width: number; height: number } {
  const a = shapeAspect(shape);
  if (!a) return { width: w, height: h };
  return byHeight ? { width: h / a, height: h } : { width: w, height: w * a };
}

/** How far a shaped box's text block is moved down from where a plain box puts it. */
export function shapeTextDy(m: Markup, boxW: number, boxH: number, lineCount: number): number {
  if (!isShapedBox(m)) return 0;
  const f = shapeFrame(m.boxShape, 0, 0, boxW, boxH);
  const block = boxMinHeight(m, lineCount);
  const room = Math.max(0, f.h - block);
  const dy = m.boxShape === "triangle" ? f.h * (2 / 3) - block / 2 : room / 2;
  return f.y + Math.min(Math.max(0, dy), room);
}

/**
 * The outline of a shaped box as a closed polygon (the circle is drawn as an
 * ellipse instead), drawn in `shapeFrame` of the box.
 */
export function shapePolygon(shape: string | undefined, bx: number, by: number, bw: number, bh: number): Point[] | null {
  const { x, y, w, h } = shapeFrame(shape, bx, by, bw, bh);
  if (shape === "hexagon") {
    const dx = w * 0.25;
    return [
      { x: x + dx, y },
      { x: x + w - dx, y },
      { x: x + w, y: y + h / 2 },
      { x: x + w - dx, y: y + h },
      { x: x + dx, y: y + h },
      { x, y: y + h / 2 },
    ];
  }
  if (shape === "triangle") return [{ x: x + w / 2, y }, { x: x + w, y: y + h }, { x, y: y + h }];
  return null;
}

/** A text box's or callout's text, broken into the lines MarkupSvg draws. */
export function boxLines(m: Markup): string[] {
  return boxParagraphs(m).lines;
}

/** A piece of a line in one style — every flag stated, none left to the box. */
export interface StyledSeg {
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
}

export type SegStyle = Omit<StyledSeg, "text">;

const sameStyle = (a: SegStyle, b: SegStyle) =>
  a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.strikethrough === b.strikethrough;

/** The box's own style, which a run's missing keys fall back to. */
export function boxStyle(m: Markup): SegStyle {
  return { bold: !!m.bold, italic: !!m.italic, underline: !!m.underline, strikethrough: !!m.strikethrough };
}

/** `m.runs` if they still spell `m.text` exactly; anything else is stale. annotate.rs `valid_runs`. */
export function validRuns(m: Markup): TextRun[] | null {
  if (!m.runs?.length) return null;
  return m.runs.map((r) => r.text).join("") === (m.text ?? "") ? m.runs : null;
}

/** A box with any part of its text styled apart from the rest. */
export function isRichText(m: Markup): boolean {
  const runs = validRuns(m);
  if (!runs) return false;
  const b = boxStyle(m);
  return runs.some((r) => r.text && !sameStyle(resolve(r, b), b));
}

function resolve(r: TextRun, b: SegStyle): SegStyle {
  return {
    bold: r.bold ?? b.bold,
    italic: r.italic ?? b.italic,
    underline: r.underline ?? b.underline,
    strikethrough: r.strikethrough ?? b.strikethrough,
  };
}

/** Append a piece, joining it to the last when the style is the same. */
export function pushSeg(out: StyledSeg[], seg: StyledSeg): void {
  if (!seg.text) return;
  const last = out[out.length - 1];
  if (last && sameStyle(last, seg)) last.text += seg.text;
  else out.push({ ...seg });
}

/** Each paragraph of the text as styled pieces. annotate.rs `paragraph_segs`. */
export function paragraphSegs(m: Markup): StyledSeg[][] {
  const b = boxStyle(m);
  const runs = validRuns(m) ?? [{ text: m.text ?? "" }];
  const out: StyledSeg[][] = [[]];
  for (const r of runs) {
    const st = resolve(r, b);
    r.text.split("\n").forEach((piece, k) => {
      if (k > 0) out.push([]);
      pushSeg(out[out.length - 1], { text: piece, ...st });
    });
  }
  return out;
}

/**
 * Paragraphs of styled pieces back into a box's runs: each stretch saying only
 * what differs from the box (`base`), neighbours that say the same joined, and
 * no runs at all when nothing differs — a plain box stays plain.
 */
export function runsFromParagraphs(paras: StyledSeg[][], base: SegStyle): TextRun[] | undefined {
  const out: TextRun[] = [];
  const key = (r: TextRun) => `${r.bold}|${r.italic}|${r.underline}|${r.strikethrough}`;
  const add = (r: TextRun) => {
    if (!r.text) return;
    const last = out[out.length - 1];
    if (last && key(last) === key(r)) last.text += r.text;
    else out.push(r);
  };
  let styled = false;
  paras.forEach((segs, i) => {
    if (i > 0) add({ text: "\n" });
    for (const s of segs) {
      const r: TextRun = { text: s.text };
      if (s.bold !== base.bold) r.bold = s.bold;
      if (s.italic !== base.italic) r.italic = s.italic;
      if (s.underline !== base.underline) r.underline = s.underline;
      if (s.strikethrough !== base.strikethrough) r.strikethrough = s.strikethrough;
      if (Object.keys(r).length > 1) styled = true;
      add(r);
    }
  });
  return styled ? out : undefined;
}

/**
 * The runs left once the box itself is given these styles: each named key
 * taken off every run, so the box's setting applies to all of its text; no
 * runs when nothing is left for them to say.
 */
export function runsWithout(m: Markup, keys: (keyof SegStyle)[]): TextRun[] | undefined {
  const runs = validRuns(m);
  if (!runs) return undefined;
  const next = runs.map((r) => {
    const c = { ...r };
    for (const k of keys) delete c[k];
    return c;
  });
  return next.some((r) => Object.keys(r).length > 1) ? next : undefined;
}

/** A measure for a piece in its own style, cached by style. */
export function segMeasure(m: Markup): (seg: StyledSeg) => number {
  const cache = new Map<string, (s: string) => number>();
  return (seg) => {
    const k = `${seg.bold ? 1 : 0}${seg.italic ? 1 : 0}`;
    let f = cache.get(k);
    if (!f) {
      f = textWidth(m.fontSize, m.fontFamily, seg.bold, seg.italic);
      cache.set(k, f);
    }
    return f(seg.text);
  };
}

const segsText = (segs: StyledSeg[]) => segs.map((x) => x.text).join("");

/**
 * Greedy wrap of styled paragraphs — `wrapParagraphs` word for word (same
 * breaks, same 8pt margin), each piece measured in its own style, so a bold
 * word takes the room it really needs. annotate.rs `wrap_styled`.
 */
function wrapStyled(paras: StyledSeg[][], widths: number[], measure: (seg: StyledSeg) => number) {
  const lines: StyledSeg[][] = [];
  const ends: boolean[] = [];
  const para: number[] = [];
  const width = (segs: StyledSeg[]) => segs.reduce((a, x) => a + measure(x), 0);
  paras.forEach((segs, pi) => {
    const max = widths[pi] ?? widths[0] ?? 0;
    // the paragraph as words (each a run of pieces) and the space after each
    const words: StyledSeg[][] = [[]];
    const spaces: StyledSeg[] = [];
    for (const seg of segs) {
      seg.text.split(" ").forEach((piece, k) => {
        if (k > 0) {
          spaces.push({ ...seg, text: " " });
          words.push([]);
        }
        pushSeg(words[words.length - 1], { ...seg, text: piece });
      });
    }
    let line: StyledSeg[] = [];
    let lineW = 0;
    words.forEach((word, wi) => {
      const ww = width(word);
      const sp = wi > 0 ? spaces[wi - 1] : null;
      const has = line.length > 0 && segsText(line) !== "";
      const candW = has && sp ? lineW + measure(sp) + ww : ww;
      if (candW > max - 8 && has) {
        lines.push(line);
        ends.push(false);
        para.push(pi);
        line = word.map((x) => ({ ...x }));
        lineW = ww;
      } else {
        const next: StyledSeg[] = has && sp ? line.map((x) => ({ ...x })) : [];
        if (has && sp) pushSeg(next, sp);
        for (const x of word) pushSeg(next, x);
        line = has && sp ? next : word.map((x) => ({ ...x }));
        lineW = candW;
      }
    });
    lines.push(line);
    ends.push(true);
    para.push(pi);
  });
  return { lines, paraEnds: ends, para };
}

/**
 * `boxLines`, with which of them end a paragraph, the paragraph each belongs
 * to, and each line as styled pieces (`segs`).
 */
export function boxParagraphs(m: Markup): { lines: string[]; paraEnds: boolean[]; para: number[]; segs: StyledSeg[][] } {
  const w = wrapWidthFor(m);
  const widths = paragraphIndents(m).map((d) => w - d);
  if (isRichText(m)) {
    const r = wrapStyled(paragraphSegs(m), widths, segMeasure(m));
    return { lines: r.lines.map(segsText), paraEnds: r.paraEnds, para: r.para, segs: r.lines };
  }
  const r = wrapParagraphs(m.text ?? "", widths, m.fontSize, m.fontFamily, m.bold, m.italic);
  const b = boxStyle(m);
  return { ...r, segs: r.lines.map((l) => (l ? [{ text: l, ...b }] : [])) };
}

/**
 * The alignment a text box or callout is drawn with: its own, or the box's
 * default — centred in a shape, left otherwise. annotate.rs `text_align_of`.
 */
/** A text box's or callout's lettering colour: its own, else the border's. */
export function textColorOf(m: Markup): string {
  return m.textColor || m.color;
}

export function textAlignOf(m: Markup): TextAlign {
  return m.textAlign ?? (isShapedBox(m) ? "center" : "left");
}

/**
 * The column a box's lines are set in, in view space: exactly the width they
 * were wrapped to (`wrapWidthFor` less wrapText's 8), 4pt in from the left of a
 * rectangle or callout and centred across a shaped box. Being the wrap width
 * is what lets the in-place editor, which wraps by its own padding, line up
 * with the drawn text under every alignment. `boxX`/`boxW` are the box as
 * drawn. annotate.rs `text_column`.
 */
export function textColumn(m: Markup, boxX: number, boxW: number): { left: number; width: number } {
  const width = textColumnWidth(m, boxW);
  if (isShapedBox(m)) return { left: boxX + boxW / 2 - width / 2, width };
  const pad = explicitTextMargin(m);
  return { left: boxX + (pad !== undefined ? pad : 4), width };
}

/** Each line's column: the box's, less its paragraph's list gutter on the left. */
export function lineColumns(m: Markup, boxX: number, boxW: number, para: number[]): { left: number; width: number }[] {
  const col = textColumn(m, boxX, boxW);
  const ind = paragraphIndents(m);
  return para.map((p) => {
    const d = ind[p] ?? 0;
    return { left: col.left + d, width: Math.max(0, col.width - d) };
  });
}

/** A piece of a line as drawn: where it starts and how wide it is. */
export interface PlacedPiece extends StyledSeg {
  x: number;
  w: number;
}

/** One line as drawn: its pieces, and the extent its text covers. */
export interface PlacedLine {
  pieces: PlacedPiece[];
  x0: number;
  x1: number;
}

/**
 * Where each line's words go across the column. Left, centre and right move the
 * whole line; justify spreads the words to fill the column, except on the last
 * line of a paragraph and on a line of one word, which stay at the left. A line
 * wider than the column (a long word) is never squeezed — it simply overruns,
 * on the side its alignment says. annotate.rs `place_lines` is the same rule
 * on the engine's own metrics, and the two must stay in step.
 */
export function placeLines(
  lines: StyledSeg[][], paraEnds: boolean[] | undefined, align: TextAlign,
  cols: { left: number; width: number } | { left: number; width: number }[], measure: (seg: StyledSeg) => number,
): PlacedLine[] {
  return lines.map((segs, i) => {
    const col = Array.isArray(cols) ? cols[i] : cols;
    const lw = segs.reduce((a, x) => a + measure(x), 0);
    // the line's words, each as its pieces — split at every space, as
    // `split(" ")` would, so two spaces make an empty word between them
    const words: StyledSeg[][] = [[]];
    for (const seg of segs) {
      seg.text.split(" ").forEach((piece, k) => {
        if (k > 0) words.push([]);
        pushSeg(words[words.length - 1], { ...seg, text: piece });
      });
    }
    const run = (pieces: StyledSeg[], x: number, out: PlacedPiece[]) => {
      for (const p of pieces) {
        const w = measure(p);
        out.push({ ...p, x, w });
        x += w;
      }
      return x;
    };
    if (align === "justify" && words.length > 1 && paraEnds?.[i] === false && lw < col.width) {
      const total = words.reduce((a, w) => a + w.reduce((b, x) => b + measure(x), 0), 0);
      const gap = (col.width - total) / (words.length - 1);
      const pieces: PlacedPiece[] = [];
      let x = col.left;
      for (const w of words) x = run(w, x, pieces) + gap;
      return { pieces, x0: col.left, x1: col.left + col.width };
    }
    const x =
      align === "center" ? col.left + (col.width - lw) / 2 : align === "right" ? col.left + col.width - lw : col.left;
    const pieces: PlacedPiece[] = [];
    run(segs, x, pieces);
    return { pieces, x0: x, x1: x + lw };
  });
}

/**
 * The rules drawn under and through a line: where each starts and ends, its
 * offset from the baseline (positive is down) and its weight. A rule runs over
 * every piece that carries it, and across the gap between two justified words
 * that both do, as a word processor draws it. annotate.rs `decoration_rules`.
 */
export function decorationRules(fontSize: number, line: PlacedLine): { x0: number; x1: number; dy: number; weight: number }[] {
  const weight = Math.max(0.4, fontSize * 0.06);
  const out: { x0: number; x1: number; dy: number; weight: number }[] = [];
  const kinds: [keyof SegStyle, number][] = [["underline", fontSize * 0.12], ["strikethrough", -fontSize * 0.3]];
  for (const [kind, dy] of kinds) {
    let cur: { x0: number; x1: number } | null = null;
    for (const p of line.pieces) {
      if (p[kind] && p.w > 0) {
        if (cur) cur.x1 = p.x + p.w;
        else cur = { x0: p.x, x1: p.x + p.w };
      } else if (!p[kind] && p.text) {
        if (cur) out.push({ ...cur, dy, weight });
        cur = null;
      }
    }
    if (cur) out.push({ ...cur, dy, weight });
  }
  return out;
}

const TEXT_BOX_TYPES = new Set(["textbox", "callout"]);

/**
 * The markups as the engine should receive them: each text box and callout
 * carrying the lines this screen broke its text into (`layoutLines`), and each
 * measurement the label this screen letters beside it (`layoutLabel`).
 *
 * The engine used to split on newlines and nothing else, so a callout reading
 * over three lines here was saved, printed and flattened as one long line
 * running off the box. Breaking them again in Rust would put the breaks
 * somewhere slightly different from here — the web view measures with the font
 * it actually draws, which is not always the one the engine finds by that name —
 * so the screen's own breaks are sent instead.
 */
export function withLayout(markups: Markup[], cals: Calibration[], prefs: Preferences): Markup[] {
  return markups.map((m) => {
    if (TEXT_BOX_TYPES.has(m.type)) {
      const { lines, paraEnds, segs } = boxParagraphs(m);
      // styled pieces only when there is styling to carry
      return { ...m, layoutLines: lines, layoutParaEnds: paraEnds, layoutRuns: isRichText(m) ? segs : undefined };
    }
    // The engine has no preferences, so its own label was always decimal feet
    // to two places — "3.28'" in the file where the screen read "1000 mm".
    if (computeMeasurement(m, cals, prefs)) return { ...m, layoutLabel: measurementLabel(m, cals, prefs) };
    return m;
  });
}

/**
 * A callout's box as MarkupSvg draws it: its top-left is the last point, and it
 * is never shorter than its lines. The resize handles sit on this, not on the
 * stored height, or they would float inside a box its text had grown.
 */
export function calloutBox(m: Markup): { minX: number; minY: number; maxX: number; maxY: number } {
  const tl = m.points[m.points.length - 1];
  const h = Math.max(m.height ?? 40, boxMinHeight(m, boxLines(m).length));
  return { minX: tl.x, minY: tl.y, maxX: tl.x + (m.width ?? 120), maxY: tl.y + h };
}

/**
 * Where a callout leader from `tip` meets the box, and the knee it bends at
 * when it has none of its own: level with that meeting point, halfway along.
 * The engine draws the same bend, so a leader dragged by this knee becomes
 * one with a real point there and nothing visibly moves.
 */
export function calloutLeaderEnds(m: Markup, tip: Point): { anchor: Point; knee: Point } {
  const box = calloutBox(m);
  const anchor = { x: tip.x < box.minX ? box.minX : box.maxX, y: (box.minY + box.maxY) / 2 };
  return { anchor, knee: { x: (tip.x + anchor.x) / 2, y: anchor.y } };
}

/**
 * The box a text box or callout needs for the text it holds: as wide as its
 * widest line plus the insets the renderer uses, and as tall as its lines.
 * The lines are the ones it shows now, and fitting tightens the box round them —
 * except that a word wider than the box widens it, and the lines around that
 * word can then join up. So the text is wrapped again at the fitted width until
 * the lines stop changing, and the box is sized to those; sizing it to the
 * lines it had left a blank band under the text that a second fit took away.
 * The width keeps exactly the margin `wrapText` breaks at, so fitting twice
 * changes nothing. `null` for anything that is not a text box or callout.
 */
export function fittedBoxSize(m: Markup): { width: number; height: number } | null {
  if (!TEXT_BOX_TYPES.has(m.type)) return null;
  const measure = segMeasure(m);
  // Horizontal total inset matching `textColumnWidth`; the half point stops a
  // line that fits exactly from re-wrapping.
  const pad = explicitTextMargin(m);
  const inset = pad !== undefined ? pad * 2 : m.type === "callout" ? 16 : 8;
  // a shaped box wraps to a fraction of its width, so it must be that much wider
  const k = shapeWidthFactor(m);
  // a list line needs its gutter too
  const ind = paragraphIndents(m);
  const lineW = (segs: StyledSeg[]) => segs.reduce((a, x) => a + measure(x), 0);
  const widthFor = (b: { segs: StyledSeg[][]; para: number[] }) =>
    Math.max(12, Math.ceil(((b.segs.reduce((w, l, i) => Math.max(w, lineW(l) + (ind[b.para[i]] ?? 0)), 0) + inset + 0.5) / k) * 100) / 100);
  let laid = boxParagraphs(m);
  let lines = laid.lines;
  let width = widthFor(laid);
  // A wider box only ever joins lines, so this settles in a round or two.
  for (let i = 0; i < 8; i++) {
    // a shaped box is tried at its own proportions, not the old box's height
    const a = shapeAspect(m.type === "textbox" ? m.boxShape : undefined);
    const nextLaid = boxParagraphs({ ...m, width, height: a ? width * a : m.height });
    const next = nextLaid.lines;
    if (next.length === lines.length && next.every((l, k) => l === lines[k])) break;
    lines = next;
    width = widthFor(nextLaid);
  }
  let height = boxMinHeight(m, lines.length);
  // a shape has to be taller than its text to hold it: a circle and a hexagon
  // by about as much as they are wider, a triangle twice over (its text sits
  // two-thirds down, where it is only that wide)
  if (isShapedBox(m)) {
    height /= m.boxShape === "triangle" ? 0.42 : shapeWidthFactor(m);
    // and it keeps its proportions: as wide as the text needs, or as tall
    const a = shapeAspect(m.boxShape)!;
    width = Math.max(width, height / a);
    height = width * a;
  }
  return { width: Math.ceil(width * 100) / 100, height: Math.ceil(height * 100) / 100 };
}
