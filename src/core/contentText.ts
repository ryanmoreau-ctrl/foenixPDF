/**
 * The page's own text, seen as **text boxes** rather than as content-stream
 * operators.
 *
 * A PDF has no text boxes in it. A line of a drawing's text is however many
 * show operators the producer felt like emitting — often one per word, and on
 * CAD output frequently one per *character* with the kerning carried in `Td`s —
 * and none of that is visible on the page. Editing a run at a time therefore
 * behaves nothing like editing text: clicking a sentence puts a caret in one
 * word of it, and retyping "Level 2" as "Level 3" means finding which of the
 * three runs holds the digit.
 *
 * So this module does the one thing that makes page text editable the way a
 * text box is: it **groups the runs back into the lines they look like**, and
 * hands back a field whose `text` is the whole line. Committing writes the line
 * into its first run and empties the others ([`fieldEdits`]) — the first run
 * carries the line's origin, so the result starts exactly where the line did.
 *
 * The grouping is deliberately conservative. Runs join only when they share a
 * baseline, a font and a size *and* sit within a space of each other, because
 * the failure that matters is joining two things that are not one line — two
 * columns of a schedule, say — and then rewriting both from the left column's
 * origin.
 */
import type { ContentText, ContentTextEncoding, Point } from "../types";

/** One editable line: the runs it is made of, and the string they spell. */
export interface TextField {
  /** Marking index of the first run — the field's identity across a reopen. */
  index: number;
  /** The runs, in stream order. The first one carries the line's origin. */
  runs: ContentText[];
  /** Where each run's text begins in `text`. */
  starts: number[];
  text: string;
  /** Baseline start and end, view space. */
  origin: Point;
  end: Point;
  /** Ascent and descent off the baseline, view space. */
  up: Point;
  down: Point;
  /** Baseline direction, radians (view space is y-down, so clockwise). */
  angle: number;
  /** Baseline length and box height, view points. */
  width: number;
  height: number;
  /** The drawn em size, view points. */
  emSize: number;
  /** `/BaseFont`, so the editor can ask for the same face. */
  fontName: string;
  color: string;
  bold: boolean;
  italic: boolean;
  serif: boolean;
  fixed: boolean;
  /** `substitute` when *any* run of the line would have to be redrawn. */
  encoding: ContentTextEncoding;
  note?: string;
}

/** Unit vector along a field's baseline. */
export function direction(f: { angle: number }): Point {
  return { x: Math.cos(f.angle), y: Math.sin(f.angle) };
}

/** How far along and across the baseline a view-space point lies. */
export function projectOnto(f: TextField, p: Point): { along: number; across: number } {
  const d = direction(f);
  const dx = p.x - f.origin.x;
  const dy = p.y - f.origin.y;
  return { along: dx * d.x + dy * d.y, across: dx * -d.y + dy * d.x };
}

/**
 * Distance from a point to a field's box, in view points — 0 inside it.
 *
 * Measured in the field's own frame rather than against its bounding box: the
 * bounding box of a 45° label is mostly empty, and clicking that emptiness must
 * not open the label.
 */
export function distanceToField(f: TextField, p: Point): number {
  const { along, across } = projectOnto(f, p);
  const asc = Math.hypot(f.up.x, f.up.y);
  const desc = Math.hypot(f.down.x, f.down.y);
  // `across` grows the way the descent does — view space is y-down
  const dx = Math.max(0, -along, along - Math.max(f.width, f.emSize * 0.4));
  const dy = Math.max(0, -(across + asc), across - desc);
  return Math.hypot(dx, dy);
}

/** The field nearest `p`, within `slack` view points, or null. */
export function fieldAt(fields: TextField[], p: Point, slack = 1.5): number | null {
  let best: number | null = null;
  let bestD = Infinity;
  for (let i = 0; i < fields.length; i++) {
    const d = distanceToField(fields[i], p);
    // a tie goes to the *later* run: text drawn on top of text is the one meant
    if (d <= slack && d <= bestD) {
      best = i;
      bestD = d;
    }
  }
  return best;
}

/** Roughly how wide a space is in this run, in view points. */
function spaceWidth(r: ContentText): number {
  return r.emSize * 0.28;
}

/**
 * Would these two runs read as one line?
 *
 * All four tests have to pass, and each of them has a failure it is there to
 * prevent: a different angle is a different label, a different size is a
 * heading against its body, a baseline offset is the line below, and a wide gap
 * is the next column of the schedule.
 */
function joins(a: ContentText, b: ContentText): boolean {
  if (a.fontRes !== b.fontRes || a.color !== b.color) return false;
  if (Math.abs(a.emSize - b.emSize) > 0.06 * Math.max(a.emSize, b.emSize, 0.01)) return false;
  let da = Math.abs(a.angle - b.angle) % (Math.PI * 2);
  if (da > Math.PI) da = Math.PI * 2 - da;
  if (da > 0.02) return false;

  const d = direction(a);
  const dx = b.origin.x - a.end.x;
  const dy = b.origin.y - a.end.y;
  const across = dx * -d.y + dy * d.x;
  if (Math.abs(across) > 0.25 * a.emSize) return false;
  const gap = dx * d.x + dy * d.y;
  // Up to about half an em apart. A producer that split a line at a space
  // usually leaves a space-width hole where the character would have been, and
  // some leave a little more; a gap wider than this is a *layout* — the next
  // column of a schedule — and joining across one would rewrite that column
  // from the first one's origin.
  return gap > -0.5 * a.emSize && gap < 1.8 * spaceWidth(a);
}

/** Build one field out of runs already known to belong together. */
function makeField(runs: ContentText[]): TextField {
  const first = runs[0];
  const last = runs[runs.length - 1];

  const gaps = runs.slice(1).map((r, i) => {
    const prev = runs[i];
    const d = direction(prev);
    return (r.origin.x - prev.end.x) * d.x + (r.origin.y - prev.end.y) * d.y;
  });

  /**
   * How wide a hole has to be before it is read as a space.
   *
   * The producer may have spelled a space as a gap rather than a character —
   * reading the line without one gives "SHEETNO", and typing into that would
   * write it back that way. But a *letter-spaced* line, which CAD title blocks
   * are full of, is one show operator per character with a gap after every one,
   * and a fixed threshold turns "STRUCTURAL" into "W A I T A R E R E".
   *
   * So on a line with enough gaps to have a normal one, the bar is set well
   * above that normal: the tracking is whatever every gap has in common, and a
   * word space is the gap that stands out from it.
   */
  const sorted = [...gaps].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const plain = 0.45 * spaceWidth(first);
  const bar = gaps.length >= 4 && median > 0.15 * spaceWidth(first) ? Math.max(plain, 1.6 * median) : plain;

  let text = "";
  const starts: number[] = [];
  runs.forEach((r, i) => {
    if (i > 0 && gaps[i - 1] > bar && !/\s$/.test(text) && !/^\s/.test(r.text)) text += " ";
    starts.push(text.length);
    text += r.text;
  });

  const asc = runs.reduce((m, r) => Math.max(m, Math.hypot(r.up.x, r.up.y)), 0);
  const desc = runs.reduce((m, r) => Math.max(m, Math.hypot(r.down.x, r.down.y)), 0);
  const scale = (v: Point, len: number) => {
    const n = Math.hypot(v.x, v.y) || 1;
    return { x: (v.x / n) * len, y: (v.y / n) * len };
  };
  return {
    index: first.index,
    runs,
    starts,
    text,
    origin: first.origin,
    end: last.end,
    up: scale(first.up, asc),
    down: scale(first.down, desc),
    angle: first.angle,
    width: Math.hypot(last.end.x - first.origin.x, last.end.y - first.origin.y),
    height: asc + desc,
    emSize: first.emSize,
    fontName: first.fontName,
    color: first.color,
    bold: first.bold,
    italic: first.italic,
    serif: first.serif,
    fixed: first.fixed,
    encoding: runs.some((r) => r.encoding === "substitute") ? "substitute" : "reuse",
    note: runs.find((r) => r.note)?.note,
  };
}

/**
 * Group a page's runs into the lines they look like.
 *
 * Only runs **adjacent in the stream** are considered, which is the same order
 * the producer wrote the line in. Matching across the whole page by geometry
 * would find pairs that merely line up — the left and right ends of a title
 * block, say — and joining those would rewrite both from the left one's origin.
 */
export function groupTextRuns(runs: ContentText[]): TextField[] {
  const out: TextField[] = [];
  let run: ContentText[] = [];
  for (const r of [...runs].sort((a, b) => a.index - b.index)) {
    // a run that shows nothing draws nothing and cannot be clicked; it is
    // usually one this editor emptied itself
    if (!r.text.length) continue;
    if (run.length && joins(run[run.length - 1], r)) {
      run.push(r);
      continue;
    }
    if (run.length) out.push(makeField(run));
    run = [r];
  }
  if (run.length) out.push(makeField(run));
  return out;
}

/**
 * The edits that commit a field's new text.
 *
 * The whole line goes into its first run and the rest are emptied, because the
 * first run is the only one whose position is the line's own — the others are
 * wherever the producer's kerning happened to leave the pen. Splitting the new
 * text back across them by length would put the words in the old words' places,
 * which is only right while the text is the same length as what it replaced.
 */
export function fieldEdits(f: TextField, text: string): { index: number; text: string }[] {
  return f.runs.map((r, i) => ({ index: r.index, text: i === 0 ? text : "" }));
}

/** The CSS font the run is drawn in, as near as a web view can get to it. */
export function fieldFont(f: TextField, sizePx: number): string {
  const family = f.fixed ? "monospace" : f.serif ? "serif" : "sans-serif";
  // strip subset tags, style/vendor suffixes and CamelCase runs so a PDF
  // BaseFont like `TEVDDV+ArialNarrow-Bold` or `TimesNewRomanPSMT` resolves to
  // the real installed family name in the web view
  const raw = f.fontName
    .replace(/^[A-Z]{6}\+/, "")
    .split(",")[0]
    .replace(/-(?:BoldItalic|BoldOblique|Bold|Italic|Oblique|Regular|Roman|Medium|Semibold|DemiBold|Light|Black|Heavy)(?:MT)?$/i, "")
    .replace(/(?:PSMT|PS|MT)$/, "")
    .replace(/-/g, " ")
    .trim();
  const spaced = raw
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim();
  const names = [spaced, raw].filter((n, i, a) => n && a.indexOf(n) === i).map((n) => `"${n.replace(/"/g, "")}"`);
  const stack = names.length ? `${names.join(", ")}, ${family}` : family;
  return `${f.italic ? "italic " : ""}${f.bold ? "700 " : ""}${sizePx}px ${stack}`;
}

/** A canvas kept for measuring; making one per keystroke is not free. */
let measureCtx: CanvasRenderingContext2D | null = null;

/** Width of `s` in the field's font, in view points. */
export function measureInField(f: TextField, s: string): number {
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  if (!measureCtx) return s.length * f.emSize * 0.5;
  measureCtx.font = fieldFont(f, f.emSize);
  return measureCtx.measureText(s).width;
}

/**
 * Which character of the field a click landed on.
 *
 * The caret goes where the pointer went — a click into the middle of a word
 * means "here". Measured with the substituted web font rather than the page's
 * own, so it can be a character out on a proportional face; near enough that
 * nobody reaches for the arrow keys, and exact for the ends of the line, which
 * is where clicks actually land.
 */
export function caretAt(f: TextField, p: Point): number {
  const { along } = projectOnto(f, p);
  if (along <= 0) return 0;
  // scale the measurement to the run's real width, so a font we do not have
  // still lands the caret in the right part of the line
  const measured = measureInField(f, f.text) || 1;
  const k = f.width > 0 ? f.width / measured : 1;
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i <= f.text.length; i++) {
    const d = Math.abs(measureInField(f, f.text.slice(0, i)) * k - along);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}
