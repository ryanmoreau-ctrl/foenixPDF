import { create } from "zustand";
import type { ListStyle } from "../types";
import type { TextCase } from "./textCase";

/** The four styles a stretch of a text box's text can carry. */
export type StyleFlag = "bold" | "italic" | "underline" | "strikethrough";

/**
 * What the in-place text editor (`components/ParaEditor.tsx`) tells the rest of
 * the window while a text box or callout is being typed into: the list and the
 * styles under the caret, and ways to change them. The Properties panel's List,
 * B / I / U / S and Case buttons act on the selection rather than the whole box
 * while this is live — which is what lets one box hold a list and plain text,
 * or one bold word.
 */
interface ParaEditState {
  /** a text box or callout is open in the editor */
  active: boolean;
  /** the list of the paragraphs the selection touches — `mixed` when they differ */
  list: ListStyle | "" | "mixed";
  /** whether all of the selection (or what the caret will type) has each style */
  style: Record<StyleFlag, boolean>;
  /** set the paragraphs the selection touches to this list ("" for plain) */
  setList: (list: ListStyle | "") => void;
  /** turn a style on over the selection, or off if it is all on already */
  toggle: (flag: StyleFlag) => void;
  /** recase the selected text — all of it when nothing is selected; `cycle` is Shift+F3 */
  changeCase: (mode: TextCase | "cycle") => void;
}

const NONE: Record<StyleFlag, boolean> = { bold: false, italic: false, underline: false, strikethrough: false };

export const useParaEdit = create<ParaEditState>(() => ({
  active: false,
  list: "",
  style: NONE,
  setList: () => {},
  toggle: () => {},
  changeCase: () => {},
}));

export const idleParaEdit = { active: false, list: "" as const, style: NONE, setList: () => {}, toggle: () => {}, changeCase: () => {} };

/** The style shortcut modifier: Command on a Mac, Ctrl everywhere else. */
export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
