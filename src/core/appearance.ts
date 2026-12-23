// The one place a markup's appearance is copied from A to B.
//
// A markup, the tool defaults and a tool chest entry all carry the same visual
// properties under the same names, so moving them is a field-for-field copy —
// which is exactly why writing it out by hand kept losing properties. Everything
// that transfers an appearance goes through here.

import { fillAlpha, type Appearance, type Markup, type ToolDefaults } from "../types";

/**
 * Read the appearance off a markup or a set of tool defaults.
 *
 * `fillColor` is the one field the two disagree on: a markup leaves it undefined
 * for "no fill", where the defaults spell that out as an empty string.
 * `fillOpacity` is optional on a markup for the same kind of reason — a document
 * written before fills had an alpha of their own has none — and resolves to
 * solid, which is what `fillAlpha` says everywhere else.
 */
export function appearanceOf(src: Markup | ToolDefaults): Appearance {
  return {
    color: src.color,
    fillColor: src.fillColor ?? "",
    hatch: src.hatch,
    opacity: src.opacity,
    fillOpacity: fillAlpha(src),
    lineWidth: src.lineWidth,
    lineStyle: src.lineStyle,
    fontSize: src.fontSize,
    fontFamily: src.fontFamily,
    bold: src.bold,
    italic: src.italic,
    arrowStart: src.arrowStart,
    arrowEnd: src.arrowEnd,
    lineStart: src.lineStart,
    lineEnd: src.lineEnd,
    endingFill: src.endingFill,
    calloutBoxed: src.calloutBoxed,
    textMargin: src.textMargin,
    boxShape: src.boxShape,
    leaderWidth: src.leaderWidth,
    textAlign: src.textAlign,
    underline: src.underline,
    strikethrough: src.strikethrough,
    textColor: src.textColor,
    listStyle: src.listStyle,
  };
}

/**
 * Markup types that paint an interior, and so carry a fill colour and a fill
 * alpha of their own.
 *
 * One list, for the same reason the appearance itself is one list: the
 * Properties panel and the toolbar each decide whether to offer the fill
 * controls, and a type present in one and missing from the other is a control
 * that exists in half the app.
 */
export const FILL_TYPES: readonly string[] = [
  "rectangle", "ellipse", "polygon", "cloud", "cloudplus", "measure-area", "measure-perimeter",
  "measure-volume", "dynamic-fill", "textbox", "callout", "note", "stamp", "highlight",
  "space", "redact", "hyperlink", "legend",
];

export function hasFill(type: string | undefined): boolean {
  return !!type && FILL_TYPES.includes(type);
}
