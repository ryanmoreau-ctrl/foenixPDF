/**
 * Virtual Multi-File Drawing Sets (AEC PDF Sets):
 * Groups multiple drawing PDFs across folders into one virtual discipline-sorted
 * Set with automatic sheet-number extraction & revision stacking (latest revision
 * on top, superseded revisions collapsible underneath).
 */
import { create } from "zustand";
import { uid } from "../core/id";
import { readAppFile, writeAppFile } from "../core/commands";

export interface SetSheetEntry {
  id: string;
  path: string;
  fileName: string;
  /** Extracted or user-assigned sheet number (e.g. "A1.01", "S2.04"). */
  sheetNumber: string;
  /** Sheet title / description. */
  title: string;
  /** Revision tag (e.g. "Rev 0", "Rev 2", "ASI-03"). */
  revision: string;
  /** Numeric revision rank for automatic latest-on-top sorting. */
  revisionRank: number;
  /** Discipline category ("Architectural", "Structural", "Mechanical", "Electrical", "Civil", "General"). */
  category: string;
  addedAt: number;
}

export interface DrawingSet {
  id: string;
  name: string;
  sheets: SetSheetEntry[];
}

export interface StackedSheetGroup {
  sheetNumber: string;
  category: string;
  latest: SetSheetEntry;
  superseded: SetSheetEntry[];
}

/** Infer sheet number, revision tag, and discipline category from a drawing filename. */
export function parseDrawingFileName(fileName: string): {
  sheetNumber: string;
  title: string;
  revision: string;
  revisionRank: number;
  category: string;
} {
  const stem = fileName.replace(/\.pdf$/i, "").trim();
  // Detect revision markers like "Rev 2", "R03", "RevB", "_v4"
  let revision = "Rev 0";
  let revisionRank = 0;
  let clean = stem;
  const revMatch = stem.match(/(?:^|[\s_\-])(?:rev\.?|r|v)\s*([0-9]+|[a-z])(?:$|[\s_\-])/i);
  if (revMatch) {
    const tok = revMatch[1];
    revision = `Rev ${tok.toUpperCase()}`;
    revisionRank = /^\d+$/.test(tok) ? parseInt(tok, 10) : tok.toUpperCase().charCodeAt(0) - 64;
    clean = stem.replace(revMatch[0], " ").trim();
  }
  // Extract sheet number (e.g. A1.01, S-201, E101, M-1.02, C01)
  const snMatch = clean.match(/^([A-Z]{1,3}[-.]?\d+(?:\.\d+)*)/i);
  const sheetNumber = snMatch ? snMatch[1].toUpperCase() : clean.split(/[\s_\-]+/)[0].toUpperCase();
  const title = snMatch ? clean.slice(snMatch[0].length).replace(/^[\s\-–—_]+/, "").trim() : "";

  const prefix = sheetNumber.replace(/[^A-Z]/g, "").slice(0, 2);
  const category = prefix.startsWith("A")
    ? "Architectural"
    : prefix.startsWith("S")
      ? "Structural"
      : prefix.startsWith("M")
        ? "Mechanical"
        : prefix.startsWith("E")
          ? "Electrical"
          : prefix.startsWith("P")
            ? "Plumbing"
            : prefix.startsWith("C")
              ? "Civil"
              : prefix.startsWith("L")
                ? "Landscape"
                : "General";

  return { sheetNumber, title, revision, revisionRank, category };
}

/** Group sheets in a DrawingSet by `sheetNumber` with highest revision on top. */
export function stackSetRevisions(sheets: SetSheetEntry[]): StackedSheetGroup[] {
  const bySheet = new Map<string, SetSheetEntry[]>();
  for (const s of sheets) {
    const key = s.sheetNumber.toUpperCase();
    const list = bySheet.get(key) ?? [];
    list.push(s);
    bySheet.set(key, list);
  }
  const groups: StackedSheetGroup[] = [];
  for (const [sheetNumber, list] of bySheet.entries()) {
    const sorted = [...list].sort((a, b) => b.revisionRank - a.revisionRank || b.addedAt - a.addedAt);
    groups.push({
      sheetNumber,
      category: sorted[0].category,
      latest: sorted[0],
      superseded: sorted.slice(1),
    });
  }
  return groups.sort((a, b) => a.category.localeCompare(b.category) || a.sheetNumber.localeCompare(b.sheetNumber, undefined, { numeric: true }));
}

interface SetsStore {
  sets: DrawingSet[];
  activeSetId: string | null;
  loaded: boolean;
  load: () => Promise<void>;
  persist: () => Promise<void>;
  createSet: (name: string) => string;
  deleteSet: (id: string) => void;
  setActiveSet: (id: string | null) => void;
  addFilesToSet: (setId: string, paths: string[]) => void;
  removeSheet: (setId: string, sheetId: string) => void;
  updateSheet: (setId: string, sheetId: string, patch: Partial<SetSheetEntry>) => void;
}

const SETS_FILE = "sets.json";

export const useSetsStore = create<SetsStore>((set, get) => ({
  sets: [],
  activeSetId: null,
  loaded: false,

  async load() {
    if (get().loaded) return;
    try {
      const raw = await readAppFile(SETS_FILE);
      if (raw) {
        const parsed = JSON.parse(raw) as DrawingSet[];
        if (Array.isArray(parsed)) {
          set({ sets: parsed, activeSetId: parsed[0]?.id ?? null, loaded: true });
          return;
        }
      }
    } catch {
      /* first run */
    }
    set({ loaded: true });
  },

  async persist() {
    try {
      await writeAppFile(SETS_FILE, JSON.stringify(get().sets, null, 2));
    } catch {
      /* browser mode */
    }
  },

  createSet(name) {
    const id = uid();
    set((s) => ({ sets: [...s.sets, { id, name, sheets: [] }], activeSetId: id }));
    void get().persist();
    return id;
  },

  deleteSet(id) {
    set((s) => {
      const next = s.sets.filter((x) => x.id !== id);
      return { sets: next, activeSetId: s.activeSetId === id ? (next[0]?.id ?? null) : s.activeSetId };
    });
    void get().persist();
  },

  setActiveSet(id) {
    set({ activeSetId: id });
  },

  addFilesToSet(setId, paths) {
    const now = Date.now();
    set((s) => ({
      sets: s.sets.map((ds) => {
        if (ds.id !== setId) return ds;
        const have = new Set(ds.sheets.map((x) => x.path));
        const added: SetSheetEntry[] = [];
        for (const p of paths) {
          if (have.has(p)) continue;
          const fileName = p.split(/[\\/]/).pop() ?? p;
          const meta = parseDrawingFileName(fileName);
          added.push({
            id: uid(),
            path: p,
            fileName,
            ...meta,
            addedAt: now,
          });
        }
        return { ...ds, sheets: [...ds.sheets, ...added] };
      }),
    }));
    void get().persist();
  },

  removeSheet(setId, sheetId) {
    set((s) => ({
      sets: s.sets.map((ds) => (ds.id === setId ? { ...ds, sheets: ds.sheets.filter((x) => x.id !== sheetId) } : ds)),
    }));
    void get().persist();
  },

  updateSheet(setId, sheetId, patch) {
    set((s) => ({
      sets: s.sets.map((ds) =>
        ds.id === setId
          ? { ...ds, sheets: ds.sheets.map((x) => (x.id === sheetId ? { ...x, ...patch } : x)) }
          : ds,
      ),
    }));
    void get().persist();
  },
}));
