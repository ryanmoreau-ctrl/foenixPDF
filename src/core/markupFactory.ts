import type { Markup, MarkupType, Point, ToolDefaults, ToolPreset, ToolScale, ToolSet } from "../types";
import { uid } from "./id";
import { remapGroupIds } from "./groups";
import { appearanceOf } from "./appearance";
import { useAppStore, toolProps } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { resolveLivePreset, useToolChest } from "../store/toolchestStore";
import { effectiveToolScale, placedShapes, presetShapes, scaleShapes, shapeAppearance, shapeOverrides, toolScaleFactor } from "./toolShape";
import { calibrationAt } from "./measure";

/** Create a markup object from the active tool defaults. */
export function createMarkup(
  docId: string,
  type: MarkupType,
  page: number,
  points: Point[],
  overrides: Partial<Markup> = {},
): Markup {
  const app = useAppStore.getState();
  const docStore = useDocStore.getState();
  const d: ToolDefaults = toolProps(type, app.toolDefaults);
  const now = Date.now();
  const doc = docStore.docs.find((x) => x.id === docId);
  const isMeasure = type.startsWith("measure-") || type === "dimension" || type === "dynamic-fill";
  const m: Markup = {
    id: uid(),
    type,
    page,
    points,
    text: overrides.text ?? d.text ?? "",
    subject: d.subject ?? "",
    author: app.preferences.author || "User",
    createdAt: now,
    modifiedAt: now,
    ...appearanceOf(d),
    align: "left",
    rotation: 0,
    layer: d.layer ?? (doc?.layers[0]?.name ?? "Default"),
    status: "",
    locked: false,
    label: isMeasure ? docStore.nextLabel(docId, type) : "",
    depth: d.depth,
    custom: {},
    width: d.width,
    height: d.height,
    ...overrides,
  };
  if (type === "measure-count") {
    const count = doc ? doc.markups.filter((x) => x.type === "measure-count").length : 0;
    m.countIndex = count + 1;
    m.text = String(m.countIndex);
  }
  // NB: deliberately does NOT write the resolved defaults back into
  // app.toolDefaults. Materialising them on every draw made a stored entry
  // indistinguishable from a deliberate choice, which permanently pinned each
  // tool to whatever the defaults happened to be the first time it was used.
  useToolChest.getState().recordUse(type, d, m.subject || undefined);
  return m;
}

/**
 * `createMarkup` numbers measurements and counts off the document, which has not
 * seen the earlier members of a batch yet — so a tool that stamps three
 * measurements would give all three the same label. Number them against the
 * batch as well, once they all exist.
 */
function renumberBatch(existing: Markup[], made: Markup[]): void {
  const labels = new Set(existing.map((m) => m.label).filter(Boolean));
  let count = existing.filter((m) => m.type === "measure-count").length;
  for (const m of made) {
    const parts = m.label.match(/^([A-Z]+)-(\d+)$/);
    if (parts) {
      let n = parseInt(parts[2], 10);
      while (labels.has(m.label)) m.label = `${parts[1]}-${String(++n).padStart(3, "0")}`;
      labels.add(m.label);
    }
    if (m.type === "measure-count") {
      m.countIndex = ++count;
      m.text = String(m.countIndex);
    }
  }
}

/**
 * Build the markups a tool chest preset stamps, as a set centered on `at`.
 *
 * Three things the preset remembers get applied here:
 *  - every captured markup, not just the first — a tool made from a group comes
 *    back as the whole group;
 *  - the groups those markups were in, remapped to fresh ids so the copies are
 *    grouped without being confused with the originals;
 *  - the scale it was drawn at, against the scale of the page it is landing on,
 *    so a symbol keeps its real-world size across differently-scaled sheets.
 *
 * Nothing is added to the document: the caller commits the whole set at once, so
 * placing a multi-markup tool is a single undo.
 */
export function createPresetMarkups(
  docId: string,
  page: number,
  preset: ToolPreset,
  at: Point,
  toolSet?: Pick<ToolSet, "scale" | "scaleEnabled">,
): { markups: Markup[]; scale: number; sourceScale?: ToolScale } {
  const doc = useDocStore.getState().docs.find((d) => d.id === docId);
  const live = resolveLivePreset(useToolChest.getState().sets, preset, useAppStore.getState().pendingPresetSetId);
  const activePreset = toolSet ? preset : live.preset;
  const resolvedSet = toolSet ?? live.toolSet;
  const shapes = presetShapes(activePreset);
  if (shapes.length === 0) return { markups: [], scale: 1 };
  const sourceScale = effectiveToolScale(activePreset, resolvedSet);
  const scale = toolScaleFactor(activePreset, calibrationAt(doc?.calibrations ?? [], page, at), resolvedSet);
  const placed = placedShapes(scaleShapes(shapes, scale), at);
  const groupIds = remapGroupIds(
    placed.map((g) => ({ groupId: g.shape.groupKey })),
    uid,
  );
  const markups = placed.map((g, i) => {
    const s = g.shape;
    const m = createMarkup(docId, s.type, page, g.points, { ...shapeAppearance(activePreset, s), ...shapeOverrides(g) });
    if (groupIds[i]) m.groupId = groupIds[i];
    return m;
  });
  renumberBatch(doc?.markups ?? [], markups);
  return { markups, scale, sourceScale };
}

/**
 * Lift an existing markup's appearance into tool defaults ("set as default").
 * Geometry and content are deliberately left out — they belong to the markup,
 * not to the tool that drew it.
 */
export function toolDefaultsFromMarkup(m: Markup): ToolDefaults {
  return {
    ...appearanceOf(m),
    depth: m.depth,
    layer: m.layer,
    subject: m.subject,
  };
}

/** Type guard helpers for the editor interaction state machine. */
export const MULTI_CLICK_TYPES: MarkupType[] = [
  "polyline",
  "polygon",
  "cloud",
  "cloudplus",
  "measure-polylength",
  "measure-perimeter",
  "measure-area",
  "measure-volume",
  "measure-angle",
  "space",
];

export const DRAG_BOX_TYPES: MarkupType[] = [
  "rectangle",
  "ellipse",
  "textbox",
  "image",
  "highlight",
  "measure-radius",
  "hyperlink",
  "redact",
];

// `measure-length` is deliberately NOT here. It is a click-click tool (see
// PageView), because a drag that never moved would otherwise fall back to the
// 80pt stand-in every drag-line tool uses when it is too small to read — and a
// measurement tool must never invent a length nobody drew.
export const DRAG_LINE_TYPES: MarkupType[] = ["line", "dimension", "leader", "underline", "strikeout", "squiggly", "arc"];
