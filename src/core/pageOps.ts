/**
 * Document page-manipulation operations shared by the Thumbnails panel,
 * Thumbnail dialogs, and MenuBar.
 *
 * Every byte-rewriting mutation goes through `docStore.replaceBytes` so undo/redo
 * restores both the PDF bytes and all page-indexed metadata (markups, calibrations,
 * spaces, flags, guides, bookmarks, and custom page labels).
 */
import { open as dialogOpen, save as dialogSave } from "@tauri-apps/plugin-dialog";
import { buildSavePayload, docRegistry, docSource, repageBookmarks, useDocStore } from "../store/docStore";
import { useAppStore } from "../store/appStore";
import { askConfirm, showAlert } from "./ask";
import { uid } from "./id";
import { remapGroupIds } from "./groups";
import { closingPdf, loadPdf } from "./pdfjs";
import { convertToPdf, isConvertible, isTauri, readFileBytes, savePdf, writeFileBytes } from "./commands";
import {
  makeInsertPageMap,
  repageFlags,
  repageGuides,
  repageMarkups,
  repagePageLabels,
  repageSpaces,
} from "./repage";
import {
  buildReorderPermutation,
  buildReplacePlan,
  buildReversePermutation,
  hasCustomPageLabels,
} from "./thumbnails";
import { navigate } from "../components/Viewport";
import type { BookmarkNode, Calibration, Markup, PageGuide, PdfFlag, SpaceZone } from "../types";

export type BusySetter = (v: boolean) => void;
export type StatusSetter = (m: string) => void;

/**
 * The page scales after a page operation: each page-specific one moved to its
 * page's new index (or dropped, when `to` says its page went), by the same
 * mapping the markups take. Document-wide scales (page -1) stay.
 */
export function repageScales(cals: Calibration[], to: (page: number) => number | null): Calibration[] {
  let moved = false;
  const out: Calibration[] = [];
  for (const c of cals) {
    const p = c.page < 0 ? c.page : to(c.page);
    if (p === c.page) out.push(c);
    else {
      moved = true;
      if (p !== null) out.push({ ...c, page: p });
    }
  }
  return moved ? out : cals;
}

/** A page operation's mapping as the array `Snapshot.pageMap` holds. */
export function pageMapOf(numPages: number, to: (page: number) => number | null): (number | null)[] {
  return Array.from({ length: numPages }, (_, p) => to(p));
}

/**
 * After a byte-level reopen: the file's own outline as it now reads, and the
 * user's bookmarks as they were — moved by `to`, a page operation's map, so each
 * still opens the sheet it was made on.
 */
export function keepUserBookmarks(id: string, before: BookmarkNode[], to?: (page: number) => number | null): void {
  const store = useDocStore.getState();
  const reopened = store.docs.find((d) => d.id === id);
  if (!reopened) return;
  const user = before.filter((b) => !b.isPdfOutline);
  store.updateDoc(id, {
    bookmarks: [...reopened.bookmarks.filter((b) => b.isPdfOutline), ...(to ? repageBookmarks(user, to) : user)],
  });
}

export interface ReloadDocOpts {
  markups?: Markup[];
  calibrations?: Calibration[];
  spaces?: SpaceZone[];
  flags?: PdfFlag[];
  guides?: PageGuide[];
  pageLabels?: string[];
  to?: (page: number) => number | null;
  newNumPages?: number;
}

/**
 * Swap in rewritten PDF bytes through `replaceBytes`, preserving undo history,
 * page labels, scales, spaces, flags, guides, and user bookmarks.
 */
export async function reloadDoc(
  docId: string,
  bytes: ArrayBuffer,
  opts: ReloadDocOpts = {},
): Promise<string | null> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc) return null;

  const { to } = opts;
  const docHasCustomLabels = hasCustomPageLabels(doc.pageLabels);
  const nextCount = opts.newNumPages ?? doc.numPages;
  const defaultLabels = Array.from({ length: Math.max(0, nextCount) }, (_, i) => String(i + 1));
  const nextLabels =
    opts.pageLabels !== undefined
      ? opts.pageLabels
      : to && opts.newNumPages !== undefined
        ? docHasCustomLabels
          ? repagePageLabels(doc.pageLabels, doc.numPages, opts.newNumPages, to)
          : defaultLabels
        : !to
          ? docHasCustomLabels
            ? doc.pageLabels
            : defaultLabels
          : undefined;

  const id = await store.replaceBytes(
    docId,
    bytes,
    {
      markups: opts.markups ?? doc.markups,
      calibrations: opts.calibrations ?? doc.calibrations,
      spaces: opts.spaces ?? (to ? repageSpaces(doc.spaces, to) : doc.spaces),
      flags: opts.flags ?? (to ? repageFlags(doc.flags, to) : doc.flags),
      guides: opts.guides ?? (to ? repageGuides(doc.guides, to) : doc.guides),
      ...(nextLabels && nextLabels.length > 0 ? { pageLabels: nextLabels } : {}),
      customColumns: doc.customColumns,
      layers: doc.layers,
      meta: doc.meta,
    },
    to ? { pageMap: pageMapOf(doc.numPages, to) } : undefined,
  );
  keepUserBookmarks(id, doc.bookmarks, to);
  return id;
}

/** Ensure the document's bytes are captured (zero-copy Rust vault on desktop, bytes fallback in browser). */
export async function copyPagesSafe(docId: string, pages: number[]): Promise<boolean> {
  const reg = docRegistry.get(docId);
  if (!reg || pages.length === 0) return false;
  const { isTauri, vaultSnapshotDoc } = await import("./commands");
  if (isTauri) {
    const { nativeFor } = await import("./nativeRender");
    let ns = nativeFor(docId);
    if (ns instanceof Promise) ns = await ns;
    if (ns === true) {
      try {
        const vid = await vaultSnapshotDoc(docId);
        useDocStore.getState().copyPages(docId, pages, vid);
        return true;
      } catch {
        /* fall through to byte copy */
      }
    }
  }
  if (!reg.bytes) {
    try {
      await reg.getBytes();
    } catch {
      return false;
    }
  }
  useDocStore.getState().copyPages(docId, pages);
  return true;
}

/** Splice the page clipboard into `docId` at gap index `at`. */
export async function pastePages(
  docId: string,
  at: number,
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<string | null> {
  const store = useDocStore.getState();
  const clip = store.pageClipboard;
  const doc = store.docs.find((d) => d.id === docId);
  if (!clip || !doc || !docRegistry.get(docId)) return null;
  setBusy(true);
  try {
    const { insertPages, insertPagesFromPath } = await import("./commands");
    const clampedAt = Math.max(0, Math.min(doc.numPages, at));
    const bytes = clip.vaultId
      ? await insertPagesFromPath(docSource(doc), `foenix-vault://${clip.vaultId}`, clip.pages, clampedAt)
      : await insertPages(docSource(doc), clip.bytes!, clip.pages, clampedAt);
    const n = clip.pages.length;
    const to = makeInsertPageMap(clampedAt, n);
    const kept = doc.markups.map((m) => (m.page >= clampedAt ? { ...m, page: m.page + n } : m));
    const gids = remapGroupIds(clip.markups, uid);
    const brought = clip.markups.map((m, i) => ({
      ...m,
      id: uid(),
      page: clampedAt + m.page,
      groupId: gids[i],
    }));
    const keptCals = repageScales(doc.calibrations, to);
    const broughtCals = (clip.calibrations ?? []).map((c) => ({
      ...c,
      id: uid(),
      page: clampedAt + c.page,
    }));
    const newNumPages = doc.numPages + n;
    let pageLabels: string[] | undefined;
    const docHasCustom = hasCustomPageLabels(doc.pageLabels);
    const clipHasCustom = !!(clip.pageLabels && clip.pageLabels.some((l) => l.trim() !== ""));
    if (docHasCustom || clipHasCustom) {
      const base = docHasCustom
        ? repagePageLabels(doc.pageLabels, doc.numPages, newNumPages, to)
        : Array.from({ length: newNumPages }, (_, i) => String(i + 1));
      for (let i = 0; i < n; i++) {
        if (clip.pageLabels?.[i]?.trim()) base[clampedAt + i] = clip.pageLabels[i];
      }
      pageLabels = base;
    }
    const newId = await reloadDoc(docId, bytes, {
      markups: [...kept, ...brought],
      calibrations: [...keptCals, ...broughtCals],
      pageLabels,
      to,
      newNumPages,
    });
    requestAnimationFrame(() => navigate(clampedAt));
    setStatus(`Pasted ${n} page${n === 1 ? "" : "s"} from ${clip.docName} at page ${clampedAt + 1} — Ctrl+Z undoes it`);
    return newId;
  } catch (e) {
    void showAlert("Paste failed", String(e));
    return null;
  } finally {
    setBusy(false);
  }
}

/** Cut `pages` (0-based) onto the page clipboard and remove them from `docId` (undoable). */
export async function cutPages(
  docId: string,
  pages: number[],
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  const targets = [...new Set(pages)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  if (!targets.length) return false;
  if (targets.length >= doc.numPages) {
    void showAlert("Cannot cut every page", "A PDF has to keep at least one page.");
    return false;
  }
  setBusy(true);
  try {
    const copied = await copyPagesSafe(docId, targets);
    if (!copied) throw new Error("Could not read PDF bytes for page clipboard.");
    const { pageOp: runOp } = await import("./commands");
    const bytes = await runOp(docSource(doc), { kind: "delete", pages: targets });
    const gone = new Set(targets);
    const shift = (p: number) => p - targets.filter((t) => t < p).length;
    const to = (p: number) => (gone.has(p) ? null : shift(p));
    const keep = repageMarkups(doc.markups, to);
    const cals = repageScales(doc.calibrations, to);
    const cur = useDocStore.getState().docs.find((d) => d.id === docId)?.currentPage ?? doc.currentPage;
    const newNumPages = doc.numPages - targets.length;
    const land = Math.max(0, Math.min(shift(cur), newNumPages - 1));
    await reloadDoc(docId, bytes, { markups: keep, calibrations: cals, to, newNumPages });
    requestAnimationFrame(() => navigate(land));
    setStatus(
      `Cut ${targets.length === 1 ? `page ${doc.pageLabels[targets[0]] ?? targets[0] + 1}` : `${targets.length} pages`} — Ctrl+V pastes, Ctrl+Z undoes`,
    );
    return true;
  } catch (e) {
    void showAlert("Cut failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

/** Duplicate `pages` (0-based) immediately after the last selected page, cloning markups & scales. */
export async function duplicatePages(
  docId: string,
  pages: number[],
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  const reg = docRegistry.get(docId);
  if (!doc || !reg) return false;
  const targets = [...new Set(pages)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  if (!targets.length) return false;
  setBusy(true);
  try {
    const srcBytes = await reg.getBytes();
    const { insertPages } = await import("./commands");
    const at = targets[targets.length - 1] + 1;
    const n = targets.length;
    const bytes = await insertPages(docSource(doc), srcBytes, targets, at);
    const to = makeInsertPageMap(at, n);

    const shiftedMarkups = doc.markups.map((m) => (m.page >= at ? { ...m, page: m.page + n } : m));
    const srcMarkups = doc.markups.filter((m) => targets.includes(m.page));
    const gids = remapGroupIds(srcMarkups, uid);
    const now = Date.now();
    const clonedMarkups = srcMarkups.map((m, i) => ({
      ...m,
      id: uid(),
      page: at + targets.indexOf(m.page),
      groupId: gids[i],
      createdAt: now,
      modifiedAt: now,
    }));

    const shiftedCals = repageScales(doc.calibrations, to);
    const clonedCals = doc.calibrations
      .filter((c) => c.page >= 0 && targets.includes(c.page))
      .map((c) => ({ ...c, id: uid(), page: at + targets.indexOf(c.page) }));

    const shiftedSpaces = repageSpaces(doc.spaces, to);
    const spaceIdMap = new Map<string, string>();
    const srcSpaces = doc.spaces.filter((sp) => targets.includes(sp.page));
    for (const sp of srcSpaces) spaceIdMap.set(sp.id, uid());
    const clonedSpaces = srcSpaces.map((sp) => ({
      ...sp,
      id: spaceIdMap.get(sp.id)!,
      parentId: sp.parentId ? spaceIdMap.get(sp.parentId) : undefined,
      page: at + targets.indexOf(sp.page),
    }));

    const shiftedGuides = repageGuides(doc.guides, to);
    const clonedGuides = doc.guides
      .filter((g) => targets.includes(g.page))
      .map((g) => ({ ...g, id: uid(), page: at + targets.indexOf(g.page) }));

    const newNumPages = doc.numPages + n;
    let pageLabels: string[] | undefined;
    if (hasCustomPageLabels(doc.pageLabels)) {
      const next = repagePageLabels(doc.pageLabels, doc.numPages, newNumPages, to);
      for (let i = 0; i < n; i++) {
        const orig = doc.pageLabels[targets[i]];
        if (orig) next[at + i] = `${orig} (copy)`;
      }
      pageLabels = next;
    }

    await reloadDoc(docId, bytes, {
      markups: [...shiftedMarkups, ...clonedMarkups],
      calibrations: [...shiftedCals, ...clonedCals],
      spaces: [...shiftedSpaces, ...clonedSpaces],
      guides: [...shiftedGuides, ...clonedGuides],
      pageLabels,
      to,
      newNumPages,
    });
    requestAnimationFrame(() => navigate(at));
    setStatus(`Duplicated ${n} page${n === 1 ? "" : "s"} — Ctrl+Z undoes it`);
    return true;
  } catch (e) {
    void showAlert("Duplicate pages failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

/**
 * Reorder one or more `movingPages` (0-based) into pre-move gap `dropGap`.
 * Returns the moved pages' new 0-based indices, or `null` if unchanged / failed.
 */
export async function movePages(
  docId: string,
  movingPages: number[],
  dropGap: number,
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<number[] | null> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return null;
  const order = buildReorderPermutation(doc.numPages, movingPages, dropGap);
  if (!order) return null;
  setBusy(true);
  try {
    const { pageOp: runOp } = await import("./commands");
    const bytes = await runOp(docSource(doc), { kind: "reorder", order });
    const newIndex = new Map(order.map((old, i) => [old, i]));
    const to = (p: number) => newIndex.get(p) ?? p;
    const moved = doc.markups.map((m) => ({ ...m, page: to(m.page) }));
    await reloadDoc(docId, bytes, {
      markups: moved,
      calibrations: repageScales(doc.calibrations, to),
      to,
      newNumPages: doc.numPages,
    });
    const movedSet = new Set(movingPages);
    const landed = order.reduce<number[]>((acc, old, idx) => {
      if (movedSet.has(old)) acc.push(idx);
      return acc;
    }, []);
    setStatus(
      landed.length === 1
        ? `Moved page ${movingPages[0] + 1} to position ${landed[0] + 1}`
        : `Moved ${landed.length} pages to position ${landed[0] + 1}`,
    );
    return landed;
  } catch (e) {
    void showAlert("Move failed", String(e));
    return null;
  } finally {
    setBusy(false);
  }
}

/** Reverse selected pages (when 2+ are selected) or the entire document. */
export async function reversePages(
  docId: string,
  selectedPages: number[],
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  const order = buildReversePermutation(doc.numPages, selectedPages);
  if (!order) return false;
  setBusy(true);
  try {
    const { pageOp: runOp } = await import("./commands");
    const bytes = await runOp(docSource(doc), { kind: "reorder", order });
    const newIndex = new Map(order.map((old, i) => [old, i]));
    const to = (p: number) => newIndex.get(p) ?? p;
    const moved = doc.markups.map((m) => ({ ...m, page: to(m.page) }));
    await reloadDoc(docId, bytes, {
      markups: moved,
      calibrations: repageScales(doc.calibrations, to),
      to,
      newNumPages: doc.numPages,
    });
    const count = selectedPages.length >= 2 ? selectedPages.length : doc.numPages;
    setStatus(`Reversed ${count} pages — Ctrl+Z undoes it`);
    return true;
  } catch (e) {
    void showAlert("Reverse pages failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

/** Rotate one or more pages by `angle` degrees clockwise (90, 180, or 270 / -90). */
export async function rotatePages(
  docId: string,
  pages: number[],
  angle: 90 | 180 | 270,
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  const targets = [...new Set(pages)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  if (!targets.length) return false;
  setBusy(true);
  try {
    const { pageOp: runOp } = await import("./commands");
    const bytes = await runOp(docSource(doc), { kind: "rotate", pages: targets, angle });
    await reloadDoc(docId, bytes);
    const label = angle === 90 ? "90° CW" : angle === 270 ? "90° CCW" : "180°";
    setStatus(`Rotated ${targets.length === 1 ? `page ${doc.pageLabels[targets[0]] ?? targets[0] + 1}` : `${targets.length} pages`} ${label} — Ctrl+Z undoes it`);
    return true;
  } catch (e) {
    void showAlert("Rotate failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

/** Crop `pages` symmetrically by `marginPts` points on every side. */
export async function cropPagesUniform(
  docId: string,
  pages: number[],
  marginPts: number,
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  const targets = [...new Set(pages)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  if (!targets.length || !(marginPts > 0)) return false;

  // Group pages by identical dimensions so mixed sheet sizes crop cleanly relative to their own box.
  const groups = new Map<string, { w: number; h: number; pages: number[] }>();
  for (const p of targets) {
    const sz = doc.pageSizes[p] ?? { w: 612, h: 792 };
    if (marginPts * 2 >= Math.min(sz.w, sz.h) - 10) {
      void showAlert("Crop margin too large", `Margin (${marginPts} pt) exceeds half of page ${p + 1}'s size.`);
      return false;
    }
    const k = `${sz.w.toFixed(2)}x${sz.h.toFixed(2)}`;
    const g = groups.get(k);
    if (g) g.pages.push(p);
    else groups.set(k, { w: sz.w, h: sz.h, pages: [p] });
  }

  setBusy(true);
  try {
    const { pageOp: runOp } = await import("./commands");
    let currentBytes: ArrayBuffer | null = null;
    for (const g of groups.values()) {
      const src = currentBytes ? { bytes: currentBytes } : docSource(doc);
      currentBytes = await runOp(src, {
        kind: "crop",
        pages: g.pages,
        box: [marginPts, marginPts, g.w - marginPts, g.h - marginPts],
      });
    }
    if (currentBytes) {
      await reloadDoc(docId, currentBytes);
      setStatus(`Cropped ${targets.length} page${targets.length === 1 ? "" : "s"} by ${marginPts} pt — Ctrl+Z undoes it`);
      return true;
    }
    return false;
  } catch (e) {
    void showAlert("Crop failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

/** Insert `count` blank pages of `(width, height)` before or after 0-based page `at`. */
export async function insertBlankPages(
  docId: string,
  opts: { at: number; before?: boolean; count: number; width: number; height: number },
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  const count = Math.max(1, Math.min(200, Math.round(opts.count)));
  const atPage = Math.max(0, Math.min(doc.numPages - 1, opts.at));
  const before = !!opts.before;
  const gap = before ? atPage : atPage + 1;
  setBusy(true);
  try {
    const { pageOp: runOp } = await import("./commands");
    const bytes = await runOp(docSource(doc), {
      kind: "insertBlank",
      at: atPage,
      count,
      width: opts.width,
      height: opts.height,
      before,
    });
    const to = makeInsertPageMap(gap, count);
    const shifted = doc.markups.map((m) => (to(m.page) !== m.page ? { ...m, page: to(m.page) } : m));
    await reloadDoc(docId, bytes, {
      markups: shifted,
      calibrations: repageScales(doc.calibrations, to),
      to,
      newNumPages: doc.numPages + count,
    });
    requestAnimationFrame(() => navigate(gap));
    setStatus(`Inserted ${count} blank page${count === 1 ? "" : "s"} at page ${gap + 1} — Ctrl+Z undoes it`);
    return true;
  } catch (e) {
    void showAlert("Insert blank page failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

/**
 * Splice all pages from one or more external file paths (PDFs, images, Office/Markdown
 * documents — convertible formats are converted to PDF automatically) into `docId` at
 * gap `atGap` (`0..doc.numPages`).
 */
export async function insertPagesFromPaths(
  docId: string,
  paths: string[],
  atGap: number,
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId) || !paths.length) return false;
  if (!isTauri) {
    void showAlert("Insert Pages from File", "Inserting pages from external files requires the desktop app.");
    return false;
  }

  setBusy(true);
  let curBytes: ArrayBuffer | null = null;
  let totalAdded = 0;
  const addedLabels: string[] = [];
  const gap = Math.max(0, Math.min(doc.numPages, atGap));
  try {
    const { insertPages } = await import("./commands");
    for (const path of paths) {
      const base = path.split(/[\\/]/).pop() ?? path;
      let srcBytes: ArrayBuffer;
      if (isConvertible(path)) {
        setStatus(`Converting ${base} to PDF…`);
        srcBytes = await convertToPdf(path);
      } else {
        srcBytes = await readFileBytes(path);
      }
      const srcPdf = await loadPdf(srcBytes.slice(0));
      let n = 0;
      let srcLabels: (string | null)[] | null = null;
      try {
        n = srcPdf.numPages;
        srcLabels = await srcPdf.getPageLabels().catch(() => null);
      } finally {
        closingPdf(srcPdf.destroy().catch(() => void 0));
      }
      if (n <= 0) continue;
      const srcPages = Array.from({ length: n }, (_, i) => i);
      const targetSrc = curBytes ? { bytes: curBytes } : docSource(doc);
      curBytes = await insertPages(targetSrc, srcBytes, srcPages, gap + totalAdded);
      const srcDense = Array.from({ length: n }, (_, i) => srcLabels?.[i] ?? "");
      const srcHasCustom = hasCustomPageLabels(srcDense);
      for (let i = 0; i < n; i++) {
        addedLabels.push(srcHasCustom ? srcDense[i] : "");
      }
      totalAdded += n;
    }
    if (!curBytes || totalAdded === 0) {
      void showAlert("Insert Pages", "The dropped file(s) had no pages to insert.");
      return false;
    }
    const to = makeInsertPageMap(gap, totalAdded);
    const newNumPages = doc.numPages + totalAdded;
    let pageLabels: string[] | undefined;
    const docHasCustom = hasCustomPageLabels(doc.pageLabels);
    const hasCustomIncoming = addedLabels.some((l) => l.trim() !== "");
    if (docHasCustom || hasCustomIncoming) {
      const next = docHasCustom
        ? repagePageLabels(doc.pageLabels, doc.numPages, newNumPages, to)
        : Array.from({ length: newNumPages }, (_, i) => String(i + 1));
      for (let i = 0; i < totalAdded; i++) {
        if (addedLabels[i]?.trim()) next[gap + i] = addedLabels[i].trim();
      }
      pageLabels = next;
    }
    await reloadDoc(docId, curBytes, {
      markups: repageMarkups(doc.markups, to),
      calibrations: repageScales(doc.calibrations, to),
      pageLabels,
      to,
      newNumPages,
    });
    requestAnimationFrame(() => navigate(gap));
    setStatus(
      `Inserted ${totalAdded} page${totalAdded === 1 ? "" : "s"} from ${paths.length === 1 ? paths[0].split(/[\\/]/).pop() : `${paths.length} files`} at page ${gap + 1} — Ctrl+Z undoes it`,
    );
    return true;
  } catch (e) {
    void showAlert("Insert Pages failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

/** Pick one or more external PDF files and splice all their pages into `docId` at gap `atGap`. */
export async function insertPagesFromFiles(
  docId: string,
  atGap: number,
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  if (!isTauri) {
    void showAlert("Insert Pages from File", "Inserting pages from external PDF files requires the desktop app.");
    return false;
  }
  const picked = await dialogOpen({
    multiple: true,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (!picked) return false;
  const paths = Array.isArray(picked) ? picked : [picked];
  if (!paths.length) return false;
  return insertPagesFromPaths(docId, paths, atGap, setBusy, setStatus);
}

/**
 * Replace `targets` (0-based) in `docId` with `srcPages` from `srcBytes`.
 * When `preserveMarkups` is true (AEC PDF "Replace Page Content Only"), markups,
 * scales, spaces, flags, guides, bookmarks, and labels remain on the replaced pages.
 */
export async function replacePagesAction(
  docId: string,
  targets: number[],
  srcBytes: ArrayBuffer,
  srcPages: number[],
  srcName: string,
  preserveMarkups: boolean,
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  const cleanTargets = [...new Set(targets)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  const cleanSrc = [...new Set(srcPages)].filter((p) => p >= 0).sort((a, b) => a - b);
  if (!cleanTargets.length || !cleanSrc.length) return false;
  setBusy(true);
  try {
    const { insertPages, pageOp: runOp } = await import("./commands");
    const plan = buildReplacePlan(doc.numPages, cleanTargets, cleanSrc.length, preserveMarkups);
    const at = cleanTargets[0];
    let finalBytes: ArrayBuffer;
    if (plan.contiguous) {
      const inserted = await insertPages(docSource(doc), srcBytes, cleanSrc, at);
      const delPages = cleanTargets.map((p) => p + cleanSrc.length);
      finalBytes = await runOp({ bytes: inserted }, { kind: "delete", pages: delPages });
    } else {
      // Non-contiguous targets: append new sheets, delete old targets, then reorder each
      // replacement sheet directly into its target's slot so untouched sheets stay in place.
      const appended = await insertPages(docSource(doc), srcBytes, cleanSrc, doc.numPages);
      const deleted = await runOp({ bytes: appended }, { kind: "delete", pages: cleanTargets });
      finalBytes = plan.reorderAfterAppendDelete
        ? await runOp({ bytes: deleted }, { kind: "reorder", order: plan.reorderAfterAppendDelete })
        : deleted;
    }
    const to = plan.map;
    const newNumPages = plan.newNumPages;
    await reloadDoc(docId, finalBytes, {
      markups: repageMarkups(doc.markups, to),
      calibrations: repageScales(doc.calibrations, to),
      to,
      newNumPages,
    });
    requestAnimationFrame(() => navigate(Math.min(at, newNumPages - 1)));
    setStatus(
      `Replaced ${cleanTargets.length} page${cleanTargets.length === 1 ? "" : "s"} with ${cleanSrc.length} from ${srcName}` +
        `${preserveMarkups ? " (markups kept)" : ""} — Ctrl+Z undoes it`,
    );
    return true;
  } catch (e) {
    void showAlert("Replace Pages failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

export interface ExtractPagesOptions {
  deleteAfter: boolean;
  includeMarkups: boolean;
  saveToFile: boolean;
}

/** Extract `pages` (0-based) to a new tab or saved file, optionally removing them from `docId`. */
export async function extractPagesAction(
  docId: string,
  pages: number[],
  opts: ExtractPagesOptions,
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  const targets = [...new Set(pages)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  if (!targets.length) return false;
  if (opts.deleteAfter && targets.length >= doc.numPages) {
    void showAlert("Cannot delete every page", "Uncheck “Delete pages after extracting” or leave at least one page in the document.");
    return false;
  }

  let outPath: string | null = null;
  if (opts.saveToFile) {
    if (!isTauri) {
      void showAlert("Save Extracted PDF", "Saving directly to disk requires the desktop app.");
      return false;
    }
    const suffix = targets.length === 1 ? `-p${targets[0] + 1}` : `-pages`;
    const chosen = await dialogSave({
      defaultPath: `${doc.name.replace(/\.pdf$/i, "")}${suffix}.pdf`,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!chosen) return false;
    outPath = chosen;
  }

  setBusy(true);
  try {
    const { pageOp: runOp } = await import("./commands");
    const extractedBytes = await runOp(docSource(doc), { kind: "extract", pages: targets });

    const pageIndexMap = new Map(targets.map((p, idx) => [p, idx]));
    const extTo = (p: number) => pageIndexMap.get(p) ?? null;

    const extMarkups = opts.includeMarkups ? repageMarkups(doc.markups, extTo) : [];
    const extCals = opts.includeMarkups ? repageScales(doc.calibrations, extTo) : [];
    const extSpaces = opts.includeMarkups ? repageSpaces(doc.spaces, extTo) : [];
    const extFlags = opts.includeMarkups ? repageFlags(doc.flags, extTo) : [];
    const extGuides = opts.includeMarkups ? repageGuides(doc.guides, extTo) : [];
    const extBookmarks = opts.includeMarkups
      ? repageBookmarks(
          doc.bookmarks.filter((b) => !b.isPdfOutline),
          extTo,
        )
      : [];
    const extLabels =
      opts.includeMarkups && hasCustomPageLabels(doc.pageLabels)
        ? targets.map((p) => doc.pageLabels[p] ?? String(p + 1))
        : [];
    const defaultExtLabels = Array.from({ length: targets.length }, (_, i) => String(i + 1));
    const hasIncludedMeta =
      opts.includeMarkups &&
      (extMarkups.length > 0 ||
        extCals.length > 0 ||
        extSpaces.length > 0 ||
        extFlags.length > 0 ||
        extGuides.length > 0 ||
        extBookmarks.length > 0 ||
        extLabels.length > 0);

    let extractedTabId: string | null = null;
    if (outPath) {
      if (hasIncludedMeta) {
        const fakeDoc = {
          ...doc,
          numPages: targets.length,
          markups: extMarkups,
          calibrations: extCals,
          spaces: extSpaces,
          flags: extFlags,
          guides: extGuides,
          pageLabels: extLabels.length > 0 ? extLabels : defaultExtLabels,
          bookmarks: extBookmarks,
        };
        await savePdf({ bytes: extractedBytes }, outPath, buildSavePayload(fakeDoc), false);
      } else {
        await writeFileBytes(outPath, extractedBytes);
      }
      setStatus(`Extracted ${targets.length} page${targets.length === 1 ? "" : "s"} → ${outPath.split(/[\\/]/).pop()}`);
    } else {
      const base = doc.name.replace(/\.pdf$/i, "");
      const title =
        targets.length === 1
          ? `${base}-p${targets[0] + 1}.pdf`
          : `${base}-p${targets[0] + 1}-${targets[targets.length - 1] + 1}.pdf`;
      const newId = await store.openDocument(title, extractedBytes);
      extractedTabId = newId;
      const opened = useDocStore.getState().docs.find((d) => d.id === newId);
      const outlineBookmarks = (opened?.bookmarks ?? []).filter((b) => b.isPdfOutline);
      useDocStore.getState().updateDoc(newId, {
        ...(opts.includeMarkups
          ? {
              markups: extMarkups,
              calibrations: extCals,
              spaces: extSpaces,
              flags: extFlags,
              guides: extGuides,
              bookmarks: [...outlineBookmarks, ...extBookmarks],
              layers: doc.layers,
              customColumns: doc.customColumns,
              customColumnDefs: doc.customColumnDefs,
            }
          : {
              markups: [],
              calibrations: [],
              spaces: [],
              flags: [],
              guides: [],
              bookmarks: outlineBookmarks,
            }),
        pageLabels: extLabels.length > 0 ? extLabels : defaultExtLabels,
        dirty: hasIncludedMeta,
      });
      setStatus(`Extracted ${targets.length} page${targets.length === 1 ? "" : "s"} to ${title}`);
    }

    if (opts.deleteAfter) {
      const gone = new Set(targets);
      const shift = (p: number) => p - targets.filter((t) => t < p).length;
      const delTo = (p: number) => (gone.has(p) ? null : shift(p));
      const remainingBytes = await runOp(docSource(doc), { kind: "delete", pages: targets });
      const newNumPages = doc.numPages - targets.length;
      await reloadDoc(docId, remainingBytes, {
        markups: repageMarkups(doc.markups, delTo),
        calibrations: repageScales(doc.calibrations, delTo),
        to: delTo,
        newNumPages,
      });
      if (!opts.saveToFile && extractedTabId) {
        // Keep the extracted tab focused after removing the extracted pages from the source doc.
        useDocStore.getState().setActive(extractedTabId);
        useAppStore.getState().setStatus(
          `Extracted and removed ${targets.length} page${targets.length === 1 ? "" : "s"} (Ctrl+Z in source doc restores them)`,
        );
      }
    }
    return true;
  } catch (e) {
    void showAlert("Extract pages failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}

/**
 * Delete `pages` (0-based) from `docId`, after asking. Their markups, page
 * scales, spaces, flags, guides, bookmarks, and page labels go with them, and
 * every later one shifts up to follow its page. Undoable via `replaceBytes`.
 */
export async function deletePages(
  docId: string,
  pages: number[],
  setBusy: BusySetter,
  setStatus: StatusSetter,
): Promise<boolean> {
  const store = useDocStore.getState();
  const doc = store.docs.find((d) => d.id === docId);
  if (!doc || !docRegistry.get(docId)) return false;
  const targets = [...new Set(pages)].filter((p) => p >= 0 && p < doc.numPages).sort((a, b) => a - b);
  if (!targets.length) return false;
  if (targets.length >= doc.numPages) {
    void showAlert("Cannot delete every page", "A PDF has to keep at least one page.");
    return false;
  }
  const labels = targets.map((p) => doc.pageLabels[p] ?? String(p + 1));
  const named = labels.length > 12 ? `${labels.slice(0, 12).join(", ")} and ${labels.length - 12} more` : labels.join(", ");
  const markups = doc.markups.filter((m) => targets.includes(m.page)).length;
  const ok = await askConfirm({
    title: targets.length === 1 ? "Delete page" : `Delete ${targets.length} pages`,
    message:
      (targets.length === 1 ? `Delete page ${named}?` : `Delete pages ${named}?`) +
      (markups ? `\n\nThe ${markups} markup${markups === 1 ? "" : "s"} on ${targets.length === 1 ? "it go" : "them go"} too.` : "") +
      "\n\nCtrl+Z undoes it.",
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return false;
  setBusy(true);
  try {
    const { pageOp: runOp } = await import("./commands");
    const bytes = await runOp(docSource(doc), { kind: "delete", pages: targets });
    const gone = new Set(targets);
    const shift = (p: number) => p - targets.filter((t) => t < p).length;
    const to = (p: number) => (gone.has(p) ? null : shift(p));
    const keep = repageMarkups(doc.markups, to);
    const cals = repageScales(doc.calibrations, to);
    const cur = useDocStore.getState().docs.find((d) => d.id === docId)?.currentPage ?? doc.currentPage;
    const newNumPages = doc.numPages - targets.length;
    const land = Math.max(0, Math.min(shift(cur), newNumPages - 1));
    await reloadDoc(docId, bytes, { markups: keep, calibrations: cals, to, newNumPages });
    requestAnimationFrame(() => navigate(land));
    setStatus(`Deleted ${targets.length === 1 ? `page ${named}` : `${targets.length} pages`} — Ctrl+Z undoes it`);
    return true;
  } catch (e) {
    void showAlert("Delete failed", String(e));
    return false;
  } finally {
    setBusy(false);
  }
}
