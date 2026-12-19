/**
 * The fonts markup text can be set in.
 *
 * Two kinds, matching the two ways the engine writes text (src-tauri/src/fonts.rs):
 * the three **built-ins** — Helvetica, Times, Courier — which every PDF viewer
 * can draw without being handed the font, and every **installed** family on
 * this machine, which the engine embeds (as a subset) when a markup uses one.
 * The list of installed families comes from the engine, not from the web view:
 * it is the engine that has to find the font file to embed, so offering a
 * family it cannot find would draw one thing here and write another.
 *
 * The old list offered Arial, Verdana and Georgia as well, and the file then
 * drew all three in Helvetica or Times.
 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./commands";

/** Always available, never embedded — what every markup used before this list grew. */
export const BUILTIN_FONTS = ["Helvetica", "Times", "Courier"];

export interface FontFamily {
  name: string;
  monospace: boolean;
}

let pending: Promise<FontFamily[]> | null = null;

/** The installed families, asked for once per run (the engine scans at launch). */
export function installedFonts(): Promise<FontFamily[]> {
  if (!pending) {
    pending = isTauri
      ? invoke<FontFamily[]>("list_fonts").catch(() => [])
      : // a browser tab cannot reach the engine; it gets the commonest web-safe faces
        Promise.resolve(["Arial", "Arial Narrow", "Georgia", "Verdana", "Tahoma", "Trebuchet MS"].map((name) => ({ name, monospace: false })));
  }
  return pending;
}

/** `installedFonts()` as a hook: `null` until the list arrives. */
export function useInstalledFonts(): FontFamily[] | null {
  const [fonts, setFonts] = useState<FontFamily[] | null>(null);
  useEffect(() => {
    let live = true;
    void installedFonts().then((f) => live && setFonts(f));
    return () => {
      live = false;
    };
  }, []);
  return fonts;
}
