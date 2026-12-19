import { create } from "zustand";
import type { Markup, MarkupType, ToolChestView, ToolDefaults, ToolPreset, ToolPresetMode, ToolScale, ToolScaleMode, ToolSet, ToolShape } from "../types";
import { uid } from "../core/id";
import { loadToolSets, saveToolSets } from "../core/commands";
import { sameToolScale, shapesFromMarkups } from "../core/toolShape";
import { appearanceOf } from "../core/appearance";

interface ToolChestStore {
  sets: ToolSet[];
  recentTools: ToolPreset[]; // auto-populated
  loaded: boolean;

  load: () => Promise<void>;
  /** Read the file again: another window has saved a change to it. */
  reload: () => Promise<void>;
  persist: () => Promise<void>;

  addSet: (name: string) => string;
  removeSet: (id: string) => void;
  renameSet: (id: string, name: string) => void;
  /** Set (or update) a Tool Set's baseline Dynamic Tool Set Scale and enable scaling. */
  setSetScale: (id: string, scale: ToolScale) => void;
  /** Remove a Tool Set's baseline scale (AEC PDF "Remove Scale"). */
  removeSetScale: (id: string) => void;
  /** Toggle (or explicitly set) whether a scaled Tool Set's Dynamic Scaler is active. */
  toggleSetScale: (id: string, enabled?: boolean) => void;
  /** Set (or clear) a single Tool Set's display view (AEC PDF Symbol / Detail). */
  setSetView: (id: string, view?: ToolChestView) => void;
  /** Clear per-set view overrides so every set follows the panel-wide view. */
  clearSetViews: () => void;
  /**
   * Capture markups as one tool. Pass every member of a group or selection —
   * the tool stamps them all back, in their original arrangement.
   */
  addMarkupsToSet: (setId: string, ms: Markup[], scale?: ToolScale) => void;
  addPreset: (setId: string, type: MarkupType, defaults: ToolDefaults, name?: string) => void;
  /** Copy a preset (from Recent or another set) into `targetSetId` under a fresh id. */
  copyToolToSet: (preset: ToolPreset, targetSetId: string, sourceSetId?: string) => void;
  /** Move a tool from `fromSetId` into `targetSetId`. */
  moveToolToSet: (fromSetId: string, toolId: string, targetSetId: string) => void;
  removeTool: (setId: string, toolId: string) => void;
  renameTool: (setId: string, toolId: string, name: string) => void;
  setToolMode: (setId: string, toolId: string, mode: ToolPresetMode) => void;
  setToolScaleMode: (setId: string, toolId: string, mode: ToolScaleMode) => void;
  /** Attach (or clear) the drawn scale of a tool captured before scales were recorded. */
  setToolScale: (setId: string, toolId: string, scale?: ToolScale) => void;
  recordUse: (type: MarkupType, defaults: ToolDefaults, name?: string) => void;
  importSet: (set: ToolSet) => void;
}

/** What `ToolPreset.version` a tool saved now carries. */
const PRESET_VERSION = 2;

/**
 * A tool saved by an older version, read the way this one means it.
 *
 * Before 0.2.2 a text box's `calloutBoxed` meant nothing — a text box was always
 * drawn with its border and white backing — yet a tool captured from a text box
 * that Match Properties had once touched could carry `false` there. It is now
 * the text box's "Box border" switch, so the old value is dropped, as
 * `migrateToolDefaults` drops it from the tool defaults and the engine from an
 * old file's markups. Returns the same object when there was nothing to change.
 */
function migratePreset(p: ToolPreset): ToolPreset {
  if ((p.version ?? 1) >= PRESET_VERSION) return p;
  const isTextBox = (t: string) => t === "textbox";
  const defaults = isTextBox(p.type) && p.defaults.calloutBoxed !== undefined ? { ...p.defaults, calloutBoxed: undefined } : p.defaults;
  const strip = (sh: ToolShape): ToolShape =>
    isTextBox(sh.type) && sh.appearance?.calloutBoxed !== undefined ? { ...sh, appearance: { ...sh.appearance, calloutBoxed: undefined } } : sh;
  return {
    ...p,
    defaults,
    shape: p.shape && strip(p.shape),
    shapes: p.shapes?.map(strip),
    version: PRESET_VERSION,
  };
}

function migrateSet(set: ToolSet): ToolSet {
  const view = set.view === "icons" || set.view === "list" ? set.view : undefined;
  return { ...set, ...(view ? { view } : { view: undefined }), tools: (set.tools ?? []).map(migratePreset) };
}

function presetFromMarkups(ms: Markup[], scale?: ToolScale): ToolPreset {
  const first = ms[0];
  return {
    id: uid(),
    name: ms.length > 1 ? first.subject || `Group of ${ms.length}` : first.subject || first.label || first.text?.trim() || first.type,
    // The nominal type only labels and filters the tool; each member carries its own.
    type: first.type,
    // A tool captured from markups remembers those markups: picking it stamps
    // copies of them. Switch it to "properties" mode to only reuse the appearance.
    mode: "drawing",
    shapes: shapesFromMarkups(ms),
    scale,
    scaleMode: "scaled",
    version: PRESET_VERSION,
    defaults: {
      ...appearanceOf(first),
      text: first.text,
      width: first.width,
      height: first.height,
      depth: first.depth,
      layer: first.layer,
      subject: first.subject,
    },
  };
}

/** Rewrite one tool in one set. */
function patchTool(sets: ToolSet[], setId: string, toolId: string, patch: Partial<ToolPreset>): ToolSet[] {
  return sets.map((x) => (x.id === setId ? { ...x, tools: x.tools.map((t) => (t.id === toolId ? { ...t, ...patch } : t)) } : x));
}

/** Find the Tool Set that owns a tool (preferring `preferredSetId` when given). */
export function findSetForTool(sets: ToolSet[], toolId: string, preferredSetId?: string | null): ToolSet | undefined {
  if (preferredSetId) {
    const direct = sets.find((x) => x.id === preferredSetId);
    if (direct) return direct;
  }
  return sets.find((x) => x.tools.some((t) => t.id === toolId));
}

/**
 * Resolve the live `ToolPreset` and its owning `ToolSet` from current store state.
 * Keeps an armed `pendingPreset` in sync if the user edits the Tool Set's scale,
 * toggles Dynamic Scaling, or switches a tool's `scaleMode` before clicking to place.
 */
export function resolveLivePreset(
  sets: ToolSet[],
  preset: ToolPreset,
  preferredSetId?: string | null,
): { preset: ToolPreset; toolSet?: ToolSet } {
  const toolSet = findSetForTool(sets, preset.id, preferredSetId);
  const live = toolSet?.tools.find((t) => t.id === preset.id) ?? preset;
  return { preset: live, toolSet };
}

// Serialise and coalesce saves so back-to-back mutations (e.g. creating a set
// and immediately adding a tool to it) become one ordered `save_toolsets` call
// instead of racing on the Rust threadpool and letting an earlier snapshot win.
let persistChain: Promise<void> = Promise.resolve();
let persistQueued = false;

export const useToolChest = create<ToolChestStore>((set, get) => ({
  sets: [],
  recentTools: [],
  loaded: false,

  async load() {
    if (get().loaded) return;
    try {
      const stored = await loadToolSets();
      const sets = stored.map(migrateSet);
      set({ sets: sets.length ? sets : [{ id: uid(), name: "My Tools", tools: [] }], loaded: true });
      // write the migration back once, so it is not redone on every launch
      if (sets.some((x, i) => x.tools.some((t, j) => t !== stored[i].tools?.[j]))) void get().persist();
    } catch {
      set({ sets: [{ id: uid(), name: "My Tools", tools: [] }], loaded: true });
    }
  },

  async reload() {
    const stored = await loadToolSets();
    if (stored.length) set({ sets: stored.map(migrateSet) });
  },

  persist() {
    if (!persistQueued) {
      persistQueued = true;
      persistChain = persistChain
        .then(async () => {
          persistQueued = false;
          await saveToolSets(get().sets);
        })
        .catch(() => {
          persistQueued = false;
        });
    }
    return persistChain;
  },

  addSet(name) {
    const id = uid();
    set((s) => ({ sets: [...s.sets, { id, name, tools: [] }] }));
    void get().persist();
    return id;
  },

  removeSet(id) {
    set((s) => ({ sets: s.sets.filter((x) => x.id !== id) }));
    void get().persist();
  },

  renameSet(id, name) {
    set((s) => ({ sets: s.sets.map((x) => (x.id === id ? { ...x, name } : x)) }));
    void get().persist();
  },

  setSetScale(id, scale) {
    set((s) => ({
      sets: s.sets.map((x) =>
        x.id === id
          ? {
              ...x,
              scale,
              scaleEnabled: true,
              // Clear per-tool scale overrides so the newly applied Tool Set baseline
              // scale governs every scaled tool in the set (keeping paper-size pins intact).
              tools: x.tools.map((t) => (t.scale ? { ...t, scale: undefined } : t)),
            }
          : x,
      ),
    }));
    void get().persist();
  },

  removeSetScale(id) {
    set((s) => ({
      sets: s.sets.map((x) => (x.id === id ? { ...x, scale: undefined, scaleEnabled: undefined } : x)),
    }));
    void get().persist();
  },

  toggleSetScale(id, enabled) {
    let changed = false;
    set((s) => ({
      sets: s.sets.map((x) => {
        if (x.id !== id || !x.scale) return x;
        const cur = x.scaleEnabled !== false;
        const next = enabled === undefined ? !cur : enabled;
        if (next === cur) return x;
        changed = true;
        return { ...x, scaleEnabled: next };
      }),
    }));
    if (changed) void get().persist();
  },

  setSetView(id, view) {
    let changed = false;
    set((s) => ({
      sets: s.sets.map((x) => {
        if (x.id !== id) return x;
        const next = view === "icons" || view === "list" ? view : undefined;
        if (x.view === next) return x;
        changed = true;
        return { ...x, view: next };
      }),
    }));
    if (changed) void get().persist();
  },

  clearSetViews() {
    let changed = false;
    set((s) => {
      if (!s.sets.some((x) => x.view !== undefined)) return s;
      changed = true;
      return { sets: s.sets.map((x) => (x.view !== undefined ? { ...x, view: undefined } : x)) };
    });
    if (changed) void get().persist();
  },

  addMarkupsToSet(setId, ms, scale) {
    if (ms.length === 0) return;
    set((s) => {
      // fall back to the first set, or create one, so a captured tool is never dropped
      const target = s.sets.find((x) => x.id === setId) ?? s.sets[0];
      // If the destination set already declares the same baseline scale, leave `preset.scale`
      // unset so the new tool inherits (and tracks future edits of) the Tool Set's scale.
      const toolScale = target?.scale && sameToolScale(target.scale, scale) ? undefined : scale;
      const preset = presetFromMarkups(ms, toolScale);
      if (!target) return { sets: [{ id: uid(), name: "My Tools", tools: [preset] }] };
      return { sets: s.sets.map((x) => (x.id === target.id ? { ...x, tools: [...x.tools, preset] } : x)) };
    });
    void get().persist();
  },

  setToolMode(setId, toolId, mode) {
    set((s) => ({ sets: patchTool(s.sets, setId, toolId, { mode }) }));
    void get().persist();
  },

  setToolScaleMode(setId, toolId, scaleMode) {
    set((s) => ({ sets: patchTool(s.sets, setId, toolId, { scaleMode }) }));
    void get().persist();
  },

  setToolScale(setId, toolId, scale) {
    set((s) => ({ sets: patchTool(s.sets, setId, toolId, { scale }) }));
    void get().persist();
  },

  addPreset(setId, type, defaults, name) {
    const preset: ToolPreset = { id: uid(), name: name ?? type, type, defaults: { ...defaults }, version: PRESET_VERSION };
    set((s) => ({ sets: s.sets.map((x) => (x.id === setId ? { ...x, tools: [...x.tools, preset] } : x)) }));
    void get().persist();
  },

  copyToolToSet(preset, targetSetId, sourceSetId) {
    set((s) => {
      const target = s.sets.find((x) => x.id === targetSetId) ?? s.sets[0];
      const src = sourceSetId ? s.sets.find((x) => x.id === sourceSetId) : undefined;
      const copy: ToolPreset = {
        ...(JSON.parse(JSON.stringify(preset)) as ToolPreset),
        id: uid(),
        version: PRESET_VERSION,
      };
      // If copying out of a scaled set into an unscaled set (or a set with a different scale),
      // carry the source set's baseline scale onto the copied tool so its real-world size survives.
      if (!copy.scale && src?.scale && (!target?.scale || !sameToolScale(target.scale, src.scale))) {
        copy.scale = { ...src.scale };
      } else if (copy.scale && target?.scale && sameToolScale(target.scale, copy.scale)) {
        copy.scale = undefined;
      }
      if (!target) return { sets: [{ id: uid(), name: "My Tools", tools: [copy] }] };
      return { sets: s.sets.map((x) => (x.id === target.id ? { ...x, tools: [...x.tools, copy] } : x)) };
    });
    void get().persist();
  },

  moveToolToSet(fromSetId, toolId, targetSetId) {
    if (fromSetId === targetSetId) return;
    let moved = false;
    set((s) => {
      const src = s.sets.find((x) => x.id === fromSetId);
      const dst = s.sets.find((x) => x.id === targetSetId);
      const tool = src?.tools.find((t) => t.id === toolId);
      if (!src || !dst || !tool) return s;
      moved = true;
      let nextTool = tool;
      if (!tool.scale && src.scale && (!dst.scale || !sameToolScale(dst.scale, src.scale))) {
        nextTool = { ...tool, scale: { ...src.scale } };
      } else if (tool.scale && dst.scale && sameToolScale(dst.scale, tool.scale)) {
        nextTool = { ...tool, scale: undefined };
      }
      return {
        sets: s.sets.map((x) => {
          if (x.id === fromSetId) return { ...x, tools: x.tools.filter((t) => t.id !== toolId) };
          if (x.id === targetSetId) return { ...x, tools: [...x.tools, nextTool] };
          return x;
        }),
      };
    });
    if (moved) void get().persist();
  },

  removeTool(setId, toolId) {
    set((s) => ({ sets: s.sets.map((x) => (x.id === setId ? { ...x, tools: x.tools.filter((t) => t.id !== toolId) } : x)) }));
    void get().persist();
  },

  renameTool(setId, toolId, name) {
    set((s) => ({ sets: patchTool(s.sets, setId, toolId, { name }) }));
    void get().persist();
  },

  recordUse(type, defaults, name) {
    set((s) => {
      const key = (p: ToolPreset) => `${p.type}:${p.name}`;
      const preset: ToolPreset = { id: uid(), name: name ?? type, type, defaults: { ...defaults }, version: PRESET_VERSION };
      const rest = s.recentTools.filter((p) => key(p) !== key(preset));
      return { recentTools: [preset, ...rest].slice(0, 12) };
    });
  },

  importSet(toolSet) {
    // a set exported from an older version is read the way this one means it;
    // also ensure every imported tool carries an id unique across all sets
    set((s) => {
      const existing = s.sets.find((x) => x.name === toolSet.name);
      const kept = s.sets.filter((x) => x.name !== toolSet.name);
      const usedIds = new Set(kept.flatMap((x) => x.tools.map((t) => t.id)));
      const migrated = migrateSet(toolSet);
      const view = migrated.view ?? existing?.view;
      const dedupedTools = migrated.tools.map((t) => {
        if (!t.id || usedIds.has(t.id)) {
          const id = uid();
          usedIds.add(id);
          return { ...t, id };
        }
        usedIds.add(t.id);
        return t;
      });
      return { sets: [...kept, { ...migrated, id: uid(), view, tools: dedupedTools }] };
    });
    void get().persist();
  },
}));
