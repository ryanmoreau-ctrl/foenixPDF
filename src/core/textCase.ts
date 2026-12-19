import type { Markup } from "../types";
import { validRuns } from "./textLayout";

/**
 * Change Case — ALL CAPS, Sentence case, lowercase — for the text of a text
 * box, callout or note (Properties → Case, the markup menu, Shift+F3).
 *
 * It **rewrites the text**, as a word processor's Change Case does, rather than
 * being a display setting over text left as typed. Sentence case is why: it
 * cannot know that "NZS" or "Auckland" keep their capitals, so its result has to
 * be text the user can put right by retyping the word — a display rule would
 * lowercase the correction again. Being plain text also means nothing
 * downstream knows the feature exists: the screen, the saved annotation, its
 * `/Contents` and `/RC`, Flatten and every other viewer just see other letters.
 *
 * A styled stretch (`Markup.runs`) is cased in place, so a bold word stays bold;
 * that is why everything here works on a list of pieces, cased as one text.
 */

export type TextCase = "upper" | "sentence" | "lower";

/** The three cases, as the Properties buttons offer them; `glyph` is each button's face. */
export const TEXT_CASES: { id: TextCase; label: string; glyph: string }[] = [
  { id: "upper", label: "ALL CAPS", glyph: "ABC" },
  { id: "sentence", label: "Sentence case", glyph: "Abc" },
  { id: "lower", label: "lowercase", glyph: "abc" },
];

export const caseLabel = (c: TextCase): string => TEXT_CASES.find((x) => x.id === c)!.label;

/** The markups that are typed into, whose text Change Case acts on. */
const CASE_TYPES = new Set<string>(["textbox", "callout", "note"]);

export const isCaseType = (type: string): boolean => CASE_TYPES.has(type);

/** A markup with text for Change Case to act on. */
export const hasCaseText = (m: Markup): boolean => isCaseType(m.type) && !!m.text;

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const SPACE = /\s/u;
/** Marks that end a sentence when a space follows them. */
const END = new Set([".", "!", "?", "…"]);
/** What may come between a sentence's last mark and the space: `."`  `?)` */
const CLOSER = new Set(['"', "'", "”", "’", ")", "]", "}", "»"]);
/** Abbreviations whose full stop never ends a sentence. */
const NOT_AN_END = new Set(["e.g.", "i.e."]);

/**
 * Sentence case, a character at a time, so a selection can be cased knowing
 * what came before it and a run boundary can fall anywhere. A sentence starts
 * at the start of the text, at every new paragraph — a line of notes on a
 * drawing is one, full stop or not — and after `.` `!` `?` `…` followed by a
 * space. The first letter of a sentence is capitalised and every other letter
 * lowercased; a sentence that opens with a digit keeps it ("3rd floor", not
 * "3Rd"), while an opening bracket or quote is stepped over ("(See note 2)").
 */
function sentenceCaser(): (ch: string) => string {
  let state: "start" | "mid" | "end" = "start";
  let word = ""; // since the last space, lowercased: to tell "e.g." from a sentence's end
  return (ch) => {
    if (ch === "\n") {
      state = "start";
      word = "";
      return ch;
    }
    if (SPACE.test(ch)) {
      if (state === "end") {
        const w = word.replace(/^[^\p{L}\p{N}]+/u, "").replace(/["'”’)\]}»]+$/u, "");
        state = NOT_AN_END.has(w) ? "mid" : "start";
      }
      word = "";
      return ch;
    }
    word += ch.toLowerCase();
    if (state === "start") {
      if (!LETTER_OR_DIGIT.test(ch)) return ch;
      state = "mid";
      return ch.toUpperCase();
    }
    if (END.has(ch)) {
      state = "end";
      return ch;
    }
    if (state === "end" && CLOSER.has(ch)) return ch;
    state = "mid";
    return ch.toLowerCase();
  };
}

/**
 * Case consecutive pieces of text as if they were one, returning each piece's
 * result in its place — the pieces of a styled text, or the selected
 * stretches of an editor's paragraphs with a `"\n"` piece between each.
 * `before` is the text ahead of the first piece: Sentence case needs it to know
 * whether the first piece opens a sentence.
 */
export function caseText(pieces: string[], mode: TextCase, before = ""): string[] {
  if (mode === "upper") return pieces.map((p) => p.toUpperCase());
  if (mode === "lower") return pieces.map((p) => p.toLowerCase());
  const feed = sentenceCaser();
  for (const ch of before) feed(ch);
  return pieces.map((p) => {
    let out = "";
    for (const ch of p) out += feed(ch);
    return out;
  });
}

/** One text in a case. */
export function changeCase(text: string, mode: TextCase, before = ""): string {
  return caseText([text], mode, before)[0];
}

/** The order Shift+F3 steps through, as a word processor's does. */
const CYCLE: TextCase[] = ["upper", "lower", "sentence"];

/**
 * Where Shift+F3 takes a text next: capitals become lowercase, lowercase
 * becomes Sentence case, and anything else — Sentence case included — becomes
 * capitals, which on a drawing is also the usual ask. A step that would change
 * nothing is passed over ("123 abc" is already its own Sentence case), or the
 * key would seem to have stopped working.
 */
export function nextCase(text: string, before = ""): TextCase {
  const up = text.toUpperCase();
  const low = text.toLowerCase();
  const cased = up !== low;
  const at = cased && text === up ? 1 : cased && text === low ? 2 : 0;
  for (let i = 0; i < CYCLE.length; i++) {
    const c = CYCLE[(at + i) % CYCLE.length];
    if (changeCase(text, c, before) !== text) return c;
  }
  return CYCLE[at];
}

/**
 * The markup with its text in a case, or `null` when that changes nothing. Its
 * styled stretches are cased with it, so they still spell the text; stretches
 * that had already stopped spelling it (and were ignored) are dropped rather
 * than left to line up again by chance with the new text.
 */
export function caseMarkup(m: Markup, mode: TextCase): Markup | null {
  const text = m.text ?? "";
  if (!isCaseType(m.type) || !text) return null;
  const runs = validRuns(m);
  const pieces = caseText(runs ? runs.map((r) => r.text) : [text], mode);
  const next = pieces.join("");
  if (next === text) return null;
  const out: Markup = { ...m, text: next };
  if (runs) out.runs = runs.map((r, i) => ({ ...r, text: pieces[i] }));
  else if (m.runs) out.runs = undefined;
  return out;
}
