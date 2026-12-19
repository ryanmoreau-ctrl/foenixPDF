import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PREFERENCES } from "../src/types";
import {
  adaptColorForDarkWorkspace,
  DARK_WORKSPACE_PRESETS,
  DEFAULT_WORKSPACE_DARK_BG,
  normalizeDarkBg,
  relativeLuminance,
} from "../src/core/workspaceDark";
import { COMMAND_BY_ID } from "../src/core/toolbars";

function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

test("Workspace Dark Mode preferences default off and separate from UI theme", () => {
  assert.equal(DEFAULT_PREFERENCES.workspaceDarkMode, false);
  assert.equal(DEFAULT_PREFERENCES.workspaceDarkBg, "#000000");
  assert.equal(DEFAULT_PREFERENCES.workspaceDarkInvertPhotos, false);
  assert.equal(COMMAND_BY_ID["workspace-dark-mode"]?.shortcut, "Ctrl+3");
  assert.equal(COMMAND_BY_ID["workspace-dark-mode"]?.toggle, true);
  assert.ok(DARK_WORKSPACE_PRESETS.some((p) => p.hex === DEFAULT_WORKSPACE_DARK_BG));
});

test("normalizeDarkBg validates and expands hex values cleanly", () => {
  assert.equal(normalizeDarkBg(undefined), "#000000");
  assert.equal(normalizeDarkBg("bad"), "#000000");
  assert.equal(normalizeDarkBg("#123"), "#112233");
  assert.equal(normalizeDarkBg("  #1B222C "), "#1b222c");
});

test("adaptColorForDarkWorkspace maps black -> white and white -> darkBg", () => {
  assert.equal(adaptColorForDarkWorkspace("#000000", "#000000", "stroke"), "#ffffff");
  assert.equal(adaptColorForDarkWorkspace("#ffffff", "#000000", "fill"), "#000000");
  assert.equal(adaptColorForDarkWorkspace("#ffffff", "#1b222c", "fill"), "#1b222c");
  assert.equal(adaptColorForDarkWorkspace("#ffffff", "#1b222c", "stroke"), "#1b222c");
  assert.equal(adaptColorForDarkWorkspace("none", "#000000", "fill"), "none");
  assert.equal(adaptColorForDarkWorkspace("transparent", "#000000", "fill"), "transparent");
});

test("adaptColorForDarkWorkspace preserves hues and keeps dark strokes legible on dark canvas", () => {
  // Blue stroke stays strongly blue and lifts to readable contrast on black
  const blue = adaptColorForDarkWorkspace("#2563eb", "#000000", "stroke");
  const [br, bg, bb] = hexToRgb(blue);
  assert.ok(bb > bg && bb > br, `blue must stay blue, got ${blue}`);
  assert.ok(relativeLuminance(br, bg, bb) >= 0.23, `blue stroke must be legible on black, got ${blue}`);

  // Red stroke stays red and legible
  const red = adaptColorForDarkWorkspace("#dc2626", "#000000", "stroke");
  const [rr, rg, rb] = hexToRgb(red);
  assert.ok(rr > rg && rr > rb, `red must stay red, got ${red}`);
  assert.ok(relativeLuminance(rr, rg, rb) >= 0.23, `red stroke must be legible on black, got ${red}`);

  // Green stroke stays green and legible
  const green = adaptColorForDarkWorkspace("#16a34a", "#000000", "stroke");
  const [gr, gg, gb] = hexToRgb(green);
  assert.ok(gg > gr && gg > gb, `green must stay green, got ${green}`);
  assert.ok(relativeLuminance(gr, gg, gb) >= 0.23, `green stroke must be legible on black, got ${green}`);

  // Yellow highlighter stays bright yellow
  const yellow = adaptColorForDarkWorkspace("#facc15", "#000000", "stroke");
  const [yr, yg, yb] = hexToRgb(yellow);
  assert.ok(yr > 200 && yg > 160 && yb < 80, `yellow must stay vivid yellow, got ${yellow}`);

  // Pastel fill (#fef2f2) inverts to a deep dark-red fill rather than blinding pastel
  const pastelFill = adaptColorForDarkWorkspace("#fef2f2", "#000000", "fill");
  const [pr, pg, pb] = hexToRgb(pastelFill);
  assert.ok(pr >= pg && pr >= pb && relativeLuminance(pr, pg, pb) < 0.05, `pastel fill must invert dark, got ${pastelFill}`);

  // Dark gray concrete hatch (#374151) inverts to crisp light slate gray
  const hatch = adaptColorForDarkWorkspace("#374151", "#000000", "stroke");
  const [hr, hg, hb] = hexToRgb(hatch);
  assert.ok(relativeLuminance(hr, hg, hb) > 0.35, `dark hatch must invert light, got ${hatch}`);
});
