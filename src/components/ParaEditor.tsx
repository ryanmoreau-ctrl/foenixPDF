import { useEffect, useRef } from "react";
import type React from "react";
import type { ListStyle, ParaList } from "../types";
import { IS_MAC, idleParaEdit, useParaEdit, type StyleFlag } from "../core/paraEditBridge";
import { caseText, nextCase, type TextCase } from "../core/textCase";

/** The styles of a stretch of text, every flag stated. */
export interface SegStyle {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
}

/** A stretch of a paragraph in one style. */
export interface Seg extends SegStyle {
  text: string;
}

/** One paragraph of a text box or callout as the editor holds it. */
export interface Para {
  segs: Seg[];
  list: ParaList;
}

interface Caret {
  para: number;
  off: number;
}

interface Props {
  className: string;
  style: React.CSSProperties;
  initial: Para[];
  /** the box's own style — what text with no style of its own is */
  base: SegStyle;
  /** each paragraph's list gutter, in CSS px at the current zoom */
  indentsFor: (paras: Para[]) => number[];
  onChange: (paras: Para[]) => void;
  onCommit: () => void;
  onEscape: () => void;
}

const FLAGS: StyleFlag[] = ["bold", "italic", "underline", "strikethrough"];

const same = (a: SegStyle, b: SegStyle) => FLAGS.every((f) => a[f] === b[f]);
const styleOnly = (s: SegStyle): SegStyle => ({ bold: s.bold, italic: s.italic, underline: s.underline, strikethrough: s.strikethrough });
const paraText = (p: Para) => p.segs.map((s) => s.text).join("");
const clonePara = (p: Para): Para => ({ list: p.list, segs: p.segs.map((s) => ({ ...s })) });
const cloneAll = (ps: Para[]) => ps.map(clonePara);

/** Append a stretch, joining it to the last when the style is the same. */
function push(out: Seg[], seg: Seg) {
  if (!seg.text) return;
  const last = out[out.length - 1];
  if (last && same(last, seg)) last.text += seg.text;
  else out.push({ ...seg });
}

/** The stretches between two offsets of a paragraph. */
function slice(segs: Seg[], a: number, b: number): Seg[] {
  const out: Seg[] = [];
  let at = 0;
  for (const s of segs) {
    const end = at + s.text.length;
    const lo = Math.max(a, at);
    const hi = Math.min(b, end);
    if (hi > lo) push(out, { ...s, text: s.text.slice(lo - at, hi - at) });
    at = end;
  }
  return out;
}

const join = (...parts: Seg[][]) => {
  const out: Seg[] = [];
  for (const p of parts) for (const s of p) push(out, s);
  return out;
};

/**
 * The in-place editor for a text box or callout: one block per paragraph, each
 * holding its text as styled stretches. One block per paragraph is what lets a
 * list paragraph hang its lines in a gutter while the plain ones beside it do
 * not, which a textarea, whose padding is the same for every line, cannot
 * show; the stretches are what let one word be bold.
 *
 * The paragraphs are the model and the DOM is rebuilt from them whenever the
 * browser leaves it in any other shape. contenteditable is free to nest blocks,
 * wrap text in spans of its own when two blocks merge or when it carries a
 * typing style over, or put a line straight into the root, and each engine
 * does it differently; so Enter, Backspace and Delete across a paragraph edge,
 * paste, styling and undo are done here on the model, and only typing within a
 * paragraph is left to the browser.
 *
 * Cmd+B / Cmd+I / Cmd+U (Ctrl on Windows and Linux), and Cmd+Shift+X for
 * strikethrough, style the selection — or, with nothing selected, what is
 * typed next. Shift+F3 changes the case of the selection, or of the whole box
 * with nothing selected. Typing "- ", "* " or "1. " at the start of a plain paragraph
 * makes it a list item, Enter on an empty item ends the list, and Backspace at
 * the start of an item takes its marker off — as a word processor does.
 */
export function ParaEditor({ className, style, initial, base, indentsFor, onChange, onCommit, onEscape }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const paras = useRef<Para[]>(initial.length ? cloneAll(initial) : [{ segs: [], list: "" }]);
  const composing = useRef(false);
  const history = useRef<{ paras: Para[]; caret: Caret; at: number }[]>([]);
  const future = useRef<{ paras: Para[]; caret: Caret }[]>([]);
  /** a style asked for with nothing selected, for what is typed next at `at` */
  const pending = useRef<{ style: SegStyle; at: Caret } | null>(null);
  const cb = useRef({ indentsFor, onChange, base });
  cb.current = { indentsFor, onChange, base };

  // ---------- DOM <-> model ----------

  /** Rebuild the blocks from the model: a div per paragraph, a span per stretch (or a <br>). */
  const render = () => {
    const root = ref.current;
    if (!root) return;
    root.replaceChildren(
      ...paras.current.map((p) => {
        const d = document.createElement("div");
        d.dataset.list = p.list;
        if (!p.segs.length) d.appendChild(document.createElement("br"));
        for (const s of p.segs) {
          const sp = document.createElement("span");
          sp.dataset.run = "1";
          sp.style.fontWeight = s.bold ? "bold" : "normal";
          sp.style.fontStyle = s.italic ? "italic" : "normal";
          sp.style.textDecorationLine = [s.underline && "underline", s.strikethrough && "line-through"].filter(Boolean).join(" ") || "none";
          sp.textContent = s.text;
          d.appendChild(sp);
        }
        return d;
      }),
    );
    pad();
  };

  /** Give each block its list gutter. Cheap, and never touches the caret. */
  const pad = () => {
    const root = ref.current;
    if (!root) return;
    const ind = cb.current.indentsFor(paras.current);
    root.childNodes.forEach((n, i) => {
      if (n instanceof HTMLElement) n.style.paddingLeft = `${ind[i] ?? 0}px`;
    });
  };

  /** An element's own say on the styles: its tag, and what its inline style sets. */
  const applyElement = (el: HTMLElement, st: SegStyle): SegStyle => {
    const out = { ...st };
    const tag = el.tagName;
    if (tag === "B" || tag === "STRONG") out.bold = true;
    if (tag === "I" || tag === "EM") out.italic = true;
    if (tag === "U") out.underline = true;
    if (tag === "S" || tag === "STRIKE" || tag === "DEL") out.strikethrough = true;
    const fw = el.style.fontWeight;
    if (fw) out.bold = fw === "bold" || fw === "bolder" || Number(fw) >= 600;
    const fs = el.style.fontStyle;
    if (fs) out.italic = fs === "italic" || fs === "oblique";
    const td = el.style.textDecorationLine || el.style.textDecoration;
    if (td) {
      out.underline = td.includes("underline");
      out.strikethrough = td.includes("line-through");
    }
    return out;
  };

  /**
   * Read paragraphs out of a node's children. `clean` is false when the DOM is
   * not the shape `render` leaves — a div of our own spans, each holding one
   * text node, or a lone <br> — and must be rebuilt.
   */
  const serialize = (root: Node): { paras: Para[]; clean: boolean } => {
    const out: Para[] = [];
    let clean = true;
    let loose = false; // the last paragraph was opened by text outside any block
    const base = cb.current.base;
    const open = (list: ParaList) => {
      out.push({ segs: [], list });
    };
    const walk = (node: Node, list: ParaList, st: SegStyle, top: boolean, inBlock: boolean) => {
      node.childNodes.forEach((c, i) => {
        if (c.nodeType === Node.TEXT_NODE) {
          if (top && !loose) {
            open("");
            loose = true;
            clean = false;
          }
          if (!out.length) open(list);
          // a text node straight in a block, outside our spans, is the browser's
          if (inBlock && node.nodeName === "DIV") clean = false;
          push(out[out.length - 1].segs, { text: (c as Text).data.replace(/\n/g, " "), ...st });
          return;
        }
        if (!(c instanceof HTMLElement)) return;
        if (c.tagName === "BR") {
          // a lone or trailing <br> is a placeholder; any other is a line break
          if (i === node.childNodes.length - 1) {
            if (top || node.childNodes.length > 1) clean = false;
            return;
          }
          clean = false;
          open(list);
          loose = top;
          return;
        }
        const block = /^(DIV|P|LI|H[1-6]|BLOCKQUOTE|PRE)$/.test(c.tagName);
        if (block) {
          if (!top) clean = false;
          const l = (c.dataset.list as ParaList | undefined) ?? list;
          open(l === "bullet" || l === "number" ? l : "");
          loose = false;
          walk(c, out[out.length - 1].list, base, false, true);
        } else {
          const ours = c.tagName === "SPAN" && c.dataset.run === "1" && node.nodeName === "DIV" && c.childNodes.length === 1 && c.firstChild?.nodeType === Node.TEXT_NODE;
          if (!ours) clean = false;
          if (top && !loose) {
            open("");
            loose = true;
          }
          walk(c, list, applyElement(c, st), false, false);
        }
      });
    };
    walk(root, "", base, true, false);
    if (!out.length) {
      open("");
      clean = false;
    }
    return { paras: out, clean };
  };

  const plain = (ps: Para[]) => ps.map(paraText).join("\n");

  /** The caret as (paragraph, offset), measured off the DOM by reading what lies before it. */
  const caretOf = (atEnd = false): Caret | null => {
    const root = ref.current;
    const sel = window.getSelection();
    if (!root || !sel || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    const node = atEnd ? r.endContainer : r.startContainer;
    if (!root.contains(node)) return null;
    const pre = document.createRange();
    pre.setStart(root, 0);
    pre.setEnd(node, atEnd ? r.endOffset : r.startOffset);
    const before = serialize(pre.cloneContents()).paras;
    return { para: before.length - 1, off: paraText(before[before.length - 1]).length };
  };

  /** A DOM point for (paragraph, offset) in the blocks `render` made. */
  const pointAt = (k: Caret): [Node, number] => {
    const root = ref.current!;
    const i = Math.max(0, Math.min(k.para, root.childNodes.length - 1));
    const d = root.childNodes[i];
    if (!d) return [root, 0];
    let left = k.off;
    const spans = Array.from(d.childNodes).filter((n) => n.nodeName === "SPAN");
    for (let j = 0; j < spans.length; j++) {
      const t = spans[j].firstChild as Text | null;
      if (!t) continue;
      // at a boundary the caret goes in the stretch before it, as typing would carry on
      if (left <= t.length || j === spans.length - 1) return [t, Math.min(left, t.length)];
      left -= t.length;
    }
    return [d, 0];
  };

  const setCaret = (c: Caret, end?: Caret) => {
    const sel = window.getSelection();
    if (!ref.current || !sel) return;
    const r = document.createRange();
    const [n, o] = pointAt(c);
    r.setStart(n, o);
    if (end) {
      const [n2, o2] = pointAt(end);
      r.setEnd(n2, o2);
    } else r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  };

  /** The style of the text at a caret: the character before it, or after it at a paragraph's start. */
  const styleAt = (ps: Para[], c: Caret): SegStyle => {
    const segs = ps[c.para]?.segs ?? [];
    let at = 0;
    for (const s of segs) {
      const end = at + s.text.length;
      if (c.off <= end && (c.off > at || at === 0)) return styleOnly(s);
      at = end;
    }
    // an empty paragraph types in the style of the one before it, or the box's
    for (let i = c.para - 1; i >= 0; i--) {
      const last = ps[i].segs[ps[i].segs.length - 1];
      if (last) return styleOnly(last);
    }
    return { ...cb.current.base };
  };

  /** Whether all of a selection has each style — what the B/I/U/S buttons show. */
  const selectionStyle = (a: Caret, b: Caret): SegStyle => {
    if (a.para === b.para && a.off === b.off) return pending.current?.style ?? styleAt(paras.current, a);
    const out: SegStyle = { bold: true, italic: true, underline: true, strikethrough: true };
    let any = false;
    for (let i = a.para; i <= b.para; i++) {
      const p = paras.current[i];
      const lo = i === a.para ? a.off : 0;
      const hi = i === b.para ? b.off : paraText(p).length;
      for (const s of slice(p.segs, lo, hi)) {
        any = true;
        for (const f of FLAGS) out[f] = out[f] && s[f];
      }
    }
    return any ? out : styleAt(paras.current, a);
  };

  /** Hand the model on, and tell the toolbar what is under the caret. */
  const publish = () => {
    cb.current.onChange(cloneAll(paras.current));
    const a = caretOf();
    const b = caretOf(true) ?? a;
    if (!a || !b) return;
    const ls = paras.current.slice(a.para, b.para + 1).map((p) => p.list);
    const list = ls.every((l) => l === ls[0]) ? ls[0] : "mixed";
    const st = selectionStyle(a, b);
    const cur = useParaEdit.getState();
    if (cur.list !== list || FLAGS.some((f) => cur.style[f] !== st[f])) useParaEdit.setState({ list, style: st });
  };

  const remember = (coalesce: boolean) => {
    const caret = caretOf() ?? { para: 0, off: 0 };
    const h = history.current;
    const now = performance.now();
    // a run of typing is one step, as it is in a text field
    if (coalesce && h.length && now - h[h.length - 1].at < 600) h[h.length - 1].at = now;
    else h.push({ paras: cloneAll(paras.current), caret, at: coalesce ? now : 0 });
    if (h.length > 200) h.shift();
    future.current = [];
  };

  /** Replace the model, rebuild, put the caret back, and pass it on. */
  const commitModel = (next: Para[], caret: Caret, end?: Caret) => {
    paras.current = next.length ? next : [{ segs: [], list: "" }];
    render();
    setCaret(caret, end);
    publish();
  };

  // ---------- operations on the model ----------

  /** The selection as two carets, start first. */
  const range = (): [Caret, Caret] | null => {
    const a = caretOf();
    const b = caretOf(true);
    return a && b ? [a, b] : null;
  };

  /** Delete between two carets; returns the model and where the caret lands. */
  const cut = (ps: Para[], a: Caret, b: Caret): [Para[], Caret] => {
    const out = cloneAll(ps);
    const head = slice(out[a.para].segs, 0, a.off);
    const tail = slice(out[b.para].segs, b.off, Infinity);
    out.splice(a.para, b.para - a.para + 1, { segs: join(head, tail), list: out[a.para].list });
    return [out, { ...a }];
  };

  /** Insert text (possibly several paragraphs) at the selection, in `st` or the style there. */
  const insert = (text: string, st?: SegStyle) => {
    const r = range();
    if (!r) return;
    remember(false);
    const style = st ?? styleAt(paras.current, r[0]);
    const [ps, at] = cut(paras.current, r[0], r[1]);
    const pieces = text.replace(/\r\n?/g, "\n").replace(/\t/g, " ").split("\n");
    const cur = ps[at.para];
    const head = slice(cur.segs, 0, at.off);
    const tail = slice(cur.segs, at.off, Infinity);
    const made: Para[] = pieces.map((t, i) => ({
      segs: join(i === 0 ? head : [], [{ text: t, ...style }]),
      list: cur.list,
    }));
    const last = made[made.length - 1];
    const off = paraText(last).length;
    last.segs = join(last.segs, tail);
    ps.splice(at.para, 1, ...made);
    commitModel(ps, { para: at.para + made.length - 1, off });
  };

  const splitParagraph = () => {
    const r = range();
    if (!r) return;
    const collapsed = r[0].para === r[1].para && r[0].off === r[1].off;
    const p = paras.current[r[0].para];
    // Enter on an empty item ends the list rather than starting another
    if (collapsed && p.list && !paraText(p)) {
      remember(false);
      const ps = cloneAll(paras.current);
      ps[r[0].para].list = "";
      commitModel(ps, r[0]);
      return;
    }
    remember(false);
    const [ps, at] = cut(paras.current, r[0], r[1]);
    const cur = ps[at.para];
    ps.splice(
      at.para,
      1,
      { segs: slice(cur.segs, 0, at.off), list: cur.list },
      { segs: slice(cur.segs, at.off, Infinity), list: cur.list },
    );
    commitModel(ps, { para: at.para + 1, off: 0 });
  };

  /** Backspace (`back`) or Delete at a paragraph's edge, or over a selection spanning paragraphs. */
  const deleteAcross = (back: boolean): boolean => {
    const r = range();
    if (!r) return false;
    const [a, b] = r;
    if (a.para !== b.para || a.off !== b.off) {
      if (a.para === b.para) return false; // within one paragraph: the browser's own
      remember(false);
      const [ps, at] = cut(paras.current, a, b);
      commitModel(ps, at);
      return true;
    }
    const ps = cloneAll(paras.current);
    if (back && a.off === 0) {
      // the start of an item: take its marker off first, as a word processor does
      if (ps[a.para].list) {
        remember(false);
        ps[a.para].list = "";
        commitModel(ps, a);
        return true;
      }
      if (a.para === 0) return true;
      remember(false);
      const prev = ps[a.para - 1];
      const off = paraText(prev).length;
      prev.segs = join(prev.segs, ps[a.para].segs);
      ps.splice(a.para, 1);
      commitModel(ps, { para: a.para - 1, off });
      return true;
    }
    if (!back && a.off === paraText(ps[a.para]).length) {
      if (a.para === ps.length - 1) return true;
      remember(false);
      ps[a.para].segs = join(ps[a.para].segs, ps[a.para + 1].segs);
      ps.splice(a.para + 1, 1);
      commitModel(ps, a);
      return true;
    }
    return false;
  };

  const setList = (list: ListStyle | "") => {
    const r = range() ?? [{ para: 0, off: 0 }, { para: paras.current.length - 1, off: 0 }];
    remember(false);
    const ps = cloneAll(paras.current);
    for (let i = r[0].para; i <= r[1].para; i++) ps[i].list = list;
    commitModel(ps, r[0], r[1]);
  };

  /**
   * Bold, italic, underline or strikethrough over the selection: on, unless
   * every character of it already has it. With nothing selected it is held
   * for what is typed next, as a word processor does.
   */
  const toggle = (flag: StyleFlag) => {
    const r = range();
    if (!r) return;
    const [a, b] = r;
    if (a.para === b.para && a.off === b.off) {
      const st = { ...(pending.current?.style ?? styleAt(paras.current, a)) };
      st[flag] = !st[flag];
      pending.current = { style: st, at: a };
      publish();
      return;
    }
    const on = !selectionStyle(a, b)[flag];
    remember(false);
    const ps = cloneAll(paras.current);
    for (let i = a.para; i <= b.para; i++) {
      const p = ps[i];
      const lo = i === a.para ? a.off : 0;
      const hi = i === b.para ? b.off : paraText(p).length;
      const mid = slice(p.segs, lo, hi).map((s) => ({ ...s, [flag]: on }));
      p.segs = join(slice(p.segs, 0, lo), mid, slice(p.segs, hi, Infinity));
    }
    commitModel(ps, a, b);
  };

  /**
   * ALL CAPS, Sentence case or lowercase over the selection — or, with nothing
   * selected, over the whole box, which is what the same button does to a box
   * that is not open. `cycle` (Shift+F3) takes it one step round from what the
   * text is now. Each stretch keeps its style, the selection stays on what was
   * cased, and it is one step of this editor's undo. Sentence case reads the
   * text before the selection, so a stretch picked out of the middle of a
   * sentence is not given a capital of its own.
   */
  const changeCase = (mode: TextCase | "cycle") => {
    const r = range();
    if (!r) return;
    const [a, b] = r;
    const all = a.para === b.para && a.off === b.off;
    const ps = cloneAll(paras.current);
    const last = ps.length - 1;
    const lo = all ? { para: 0, off: 0 } : a;
    const hi = all ? { para: last, off: paraText(ps[last]).length } : b;
    // each paragraph's selected stretches, with a "\n" piece between paragraphs
    // so Sentence case starts each one afresh
    const parts: { para: number; head: Seg[]; mid: Seg[]; tail: Seg[] }[] = [];
    const pieces: string[] = [];
    for (let i = lo.para; i <= hi.para; i++) {
      const segs = ps[i].segs;
      const from = i === lo.para ? lo.off : 0;
      const to = i === hi.para ? hi.off : paraText(ps[i]).length;
      const part = { para: i, head: slice(segs, 0, from), mid: slice(segs, from, to), tail: slice(segs, to, Infinity) };
      if (i > lo.para) pieces.push("\n");
      pieces.push(...part.mid.map((s) => s.text));
      parts.push(part);
    }
    const chosen = pieces.join("");
    const before = [...ps.slice(0, lo.para).map(paraText), paraText(ps[lo.para]).slice(0, lo.off)].join("\n");
    const out = caseText(pieces, mode === "cycle" ? nextCase(chosen, before) : mode, before);
    if (out.join("") === chosen) return;
    remember(false);
    let k = 0;
    let end = hi;
    parts.forEach((part, j) => {
      if (j > 0) k++; // the "\n"
      const mid = part.mid.map((s) => ({ ...s, text: out[k++] }));
      ps[part.para].segs = join(part.head, mid, part.tail);
      // a letter can case to two ("ß" is "SS"), so the end is measured again
      if (part.para === hi.para) end = { para: hi.para, off: [...part.head, ...mid].reduce((n, s) => n + s.text.length, 0) };
    });
    if (all) commitModel(ps, { para: a.para, off: Math.min(a.off, paraText(ps[a.para]).length) });
    else commitModel(ps, lo, end);
  };

  // ---------- lifecycle ----------

  useEffect(() => {
    render();
    // Focus taken while React is still committing does not stick in this web
    // view (see AGENTS.md, content editing) — so it is taken a tick later.
    const t = window.setTimeout(() => {
      const root = ref.current;
      if (!root) return;
      root.focus();
      const last = paras.current.length - 1;
      setCaret({ para: last, off: paraText(paras.current[last]).length });
      publish();
    }, 0);
    useParaEdit.setState({ active: true, setList, toggle, changeCase });
    const root = ref.current;
    root?.addEventListener("beforeinput", onBeforeInput);
    const onSel = () => {
      if (!ref.current || document.activeElement !== ref.current) return;
      // a held style lasts only while the caret stays where it was asked for
      const p = pending.current;
      if (p) {
        const c = caretOf();
        if (!c || c.para !== p.at.para || c.off !== p.at.off) pending.current = null;
      }
      publish();
    };
    document.addEventListener("selectionchange", onSel);
    return () => {
      window.clearTimeout(t);
      root?.removeEventListener("beforeinput", onBeforeInput);
      document.removeEventListener("selectionchange", onSel);
      useParaEdit.setState(idleParaEdit);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // a zoom or a font change moves the gutters
  useEffect(() => {
    pad();
  });

  // React's onBeforeInput is a polyfill over keypress/textInput and never
  // carries `inputType`, so the real event is listened for (in the effect).
  const onBeforeInput = (e: InputEvent) => {
    const ev = e;
    // typing with a style held for it: put it in ourselves, in that style
    if (ev.inputType !== "insertText" || !ev.data || composing.current) return;
    if (pending.current) {
      e.preventDefault();
      const st = pending.current.style;
      pending.current = null;
      insert(ev.data, st);
      return;
    }
    // an empty paragraph has no stretch for the browser to type into, so it
    // would come out unstyled; it carries on in the style before it instead
    const c = caretOf();
    if (c && !paras.current[c.para]?.segs.length) {
      e.preventDefault();
      insert(ev.data);
    }
  };

  const onInput = () => {
    if (composing.current) return;
    const root = ref.current;
    if (!root) return;
    const caret = caretOf();
    const { paras: read, clean } = serialize(root);
    if (plain(read) !== plain(paras.current) || read.length !== paras.current.length) remember(true);
    paras.current = read;
    // "- ", "* " or "1. " typed at the start of a plain paragraph starts a list
    if (caret) {
      const p = read[caret.para];
      if (p && !p.list) {
        const m = /^([-*•]|1[.)]) $/.exec(paraText(p).slice(0, caret.off));
        if (m) {
          p.list = /^1/.test(m[1]) ? "number" : "bullet";
          p.segs = slice(p.segs, caret.off, Infinity);
          commitModel(read, { para: caret.para, off: 0 });
          return;
        }
      }
    }
    if (!clean) {
      render();
      if (caret) setCaret(caret);
    } else pad();
    publish();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    // Command on a Mac, Ctrl on Windows and Linux
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    if (e.key === "Escape") {
      e.preventDefault();
      onEscape();
      return;
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      onCommit();
      return;
    }
    if (composing.current || e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      splitParagraph();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      insert(" ");
      return;
    }
    // Shift+F3 steps the selection (or the whole box) through ALL CAPS,
    // lowercase and Sentence case, as it does in a word processor
    if (e.key === "F3" && e.shiftKey && !mod && !e.altKey) {
      e.preventDefault();
      changeCase("cycle");
      return;
    }
    if ((e.key === "Backspace" || e.key === "Delete") && !mod && !e.altKey) {
      if (deleteAcross(e.key === "Backspace")) e.preventDefault();
      return;
    }
    if (mod && !e.altKey) {
      // by the key's place, not its letter: a layout can put B where X is
      const k = e.code;
      const flag: StyleFlag | null =
        k === "KeyB" && !e.shiftKey ? "bold"
        : k === "KeyI" && !e.shiftKey ? "italic"
        : k === "KeyU" && !e.shiftKey ? "underline"
        : k === "KeyX" && e.shiftKey ? "strikethrough"
        : null;
      if (flag) {
        e.preventDefault();
        toggle(flag);
        return;
      }
      // our own undo, since rebuilding the blocks leaves the browser's lost
      if (k === "KeyZ" || k === "KeyY") {
        e.preventDefault();
        const redo = k === "KeyY" || e.shiftKey;
        if (redo) {
          const f = future.current.pop();
          if (!f) return;
          history.current.push({ paras: cloneAll(paras.current), caret: caretOf() ?? f.caret, at: 0 });
          commitModel(f.paras, f.caret);
        } else {
          const h = history.current.pop();
          if (!h) return;
          future.current.push({ paras: cloneAll(paras.current), caret: caretOf() ?? h.caret });
          commitModel(h.paras, h.caret);
        }
      }
    }
  };

  return (
    <div
      ref={ref}
      className={className}
      style={style}
      contentEditable
      suppressContentEditableWarning
      spellCheck={false}
      role="textbox"
      aria-multiline
      onInput={onInput}
      onKeyDown={onKeyDown}
      onBlur={onCommit}
      onCompositionStart={() => (composing.current = true)}
      onCompositionEnd={() => {
        composing.current = false;
        onInput();
      }}
      onPaste={(e) => {
        e.preventDefault();
        insert(e.clipboardData.getData("text/plain"));
      }}
      onDrop={(e) => e.preventDefault()}
    />
  );
}
