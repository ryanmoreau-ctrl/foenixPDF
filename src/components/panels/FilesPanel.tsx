import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  clearRecents,
  fileStamps,
  isTauri,
  listRecents,
  removeRecent,
  renameRecentCategory,
  revealPath,
  setRecentCategory,
  setRecentOrder,
  setRecentPinned,
  type FileStamp,
} from "../../core/commands";
import { openPath, openFilesInteractive } from "../../core/actions";
import { beginPointerDrag } from "../../core/pointerDrag";
import { filePreview, forgetPreview, PREVIEW_MAX_BYTES } from "../../core/filePreview";
import { askChoice, askConfirm, askText, showAlert } from "../../core/ask";
import { useAppStore, type PinnedSort, type RecentSort } from "../../store/appStore";
import { useDocStore } from "../../store/docStore";
import { useContextMenu } from "../ContextMenu";
import { Section } from "./Section";
import type { RecentFile } from "../../types";

/** Dragging a row files it somewhere else; the payload is the file's path. */

/** Sentinel answer id for "New category…"; a leading space cannot be a real name. */
const NEW_CATEGORY = " new";

/** Which list a row is being dropped into, and so where it gets filed. */
type Dest = { kind: "pinned" } | { kind: "recents" } | { kind: "category"; name: string };

const PINNED_SORTS: { id: PinnedSort; label: string }[] = [
  { id: "manual", label: "Manual order" },
  { id: "date", label: "By date" },
  { id: "folder", label: "By folder" },
  { id: "name", label: "By name" },
];

const RECENT_SORTS: { id: RecentSort; label: string }[] = [
  { id: "manual", label: "Manual order" },
  { id: "date", label: "By date" },
  { id: "folder", label: "By folder" },
  { id: "hits", label: "Most accessed" },
  { id: "history", label: "Access history" },
];

function folderOf(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i > 0 ? path.slice(0, i) : path;
}

/** The last folder or two of a path — the whole thing never fits the rail. */
function shortFolder(path: string): string {
  const parts = folderOf(path).split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join("/");
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function whenLabel(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (sameDay(d, now)) return time;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return `Yesterday ${time}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** Bucket for the "Access history" sort, which groups rather than sorts flat. */
function historyBucket(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (sameDay(d, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return "Yesterday";
  const age = now.getTime() - ms;
  if (age < 7 * 864e5) return "Earlier this week";
  if (age < 30 * 864e5) return "Earlier this month";
  return "Older";
}

function byFolder(a: RecentFile, b: RecentFile): number {
  return folderOf(a.path).localeCompare(folderOf(b.path)) || a.name.localeCompare(b.name);
}

function sortFiles(files: RecentFile[], mode: PinnedSort | RecentSort): RecentFile[] {
  const out = [...files];
  // Unplaced rows (ord 0) lead the manual order, newest first, so a file opened
  // since the list was last arranged appears at the top rather than the bottom.
  if (mode === "manual") out.sort((a, b) => a.ord - b.ord || b.openedAt - a.openedAt);
  else if (mode === "folder") out.sort(byFolder);
  else if (mode === "name") out.sort((a, b) => a.name.localeCompare(b.name));
  else if (mode === "hits") out.sort((a, b) => b.hits - a.hits || b.openedAt - a.openedAt);
  else out.sort((a, b) => b.openedAt - a.openedAt); // "date" and "history" within a bucket
  return out;
}

/**
 * The first page of a file that is not open, drawn once it scrolls into view.
 *
 * Rendering is deferred to the observer rather than done for the whole list:
 * each preview is a full file read (`core/filePreview.ts`), and a rail showing
 * six rows should not pay for sixty.
 */
function FileThumb({ path, stamp, missing }: { path: string; stamp: FileStamp | undefined; missing: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    setUrl(null);
    setTried(false);
    const host = ref.current;
    if (!host || !stamp || missing) return;
    let cancelled = false;
    const observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        observer.disconnect();
        void filePreview(path, stamp).then((u) => {
          if (cancelled) return;
          setUrl(u);
          // Over-sized files are not a failed render — they are simply not
          // previewed, so they keep the neutral placeholder.
          setTried(stamp.size <= PREVIEW_MAX_BYTES);
        });
      }
    });
    observer.observe(host);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
    // `stamp` is rebuilt on every refresh; its contents are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, stamp?.size, stamp?.modified, missing]);

  return (
    <div className="file-thumb" ref={ref}>
      {url ? (
        <img src={url} alt="" draggable={false} />
      ) : (
        <span className="file-thumb-placeholder" aria-hidden>
          {missing || tried ? "!" : "PDF"}
        </span>
      )}
    </div>
  );
}

interface RowProps {
  file: RecentFile;
  stamp: FileStamp | undefined;
  /** Already open in a tab — worth saying, since clicking just focuses it. */
  open: boolean;
  previews: boolean;
  /** Show the folder instead of the time, for the folder-ordered sorts. */
  showFolder: boolean;
  onOpen: (f: RecentFile) => void;
  onMenu: (e: React.MouseEvent, f: RecentFile) => void;
  onPin: (f: RecentFile) => void;
  /** A press anywhere on the row may become a drag — see `startRowDrag`. */
  onStartDrag: (e: React.PointerEvent, f: RecentFile) => void;
  /** This row is the one in flight. Owned by the panel: a drag can end in another list. */
  dragging: boolean;
}

function FileRow({ file, stamp, open, previews, showFolder, onOpen, onMenu, onPin, onStartDrag, dragging }: RowProps) {
  const missing = stamp ? !stamp.exists : false;
  const meta = showFolder ? shortFolder(file.path) : whenLabel(file.openedAt);

  return (
    <div
      // `data-file` is what the list measures to find the gap under the pointer.
      data-file={file.path}
      className={`file-row ${missing ? "missing" : ""} ${open ? "is-open" : ""} ${dragging ? "dragging" : ""}`}
      onPointerDown={(e) => onStartDrag(e, file)}
      onContextMenu={(e) => onMenu(e, file)}
    >
      <button
        className="file-open"
        // The full path is the tooltip AEC PDF shows on hover, and it is the
        // only place the whole thing fits.
        title={`${file.path}${missing ? "\n(file not found)" : ""}`}
        onClick={() => onOpen(file)}
      >
        {previews && <FileThumb path={file.path} stamp={stamp} missing={missing} />}
        <span className="file-text">
          <span className="file-name">{file.name}</span>
          <span className="file-meta">
            {missing ? "Not found" : meta}
            {open && <span className="file-badge">open</span>}
          </span>
        </span>
      </button>
      <button
        className={`file-pin ${file.pinned ? "on" : ""}`}
        title={file.pinned ? "Unpin" : "Pin to the top of the panel"}
        aria-pressed={file.pinned}
        onClick={() => onPin(file)}
      >
        {file.pinned ? "★" : "☆"}
      </button>
    </div>
  );
}

/**
 * One list of files, and the drop target that arranges it.
 *
 * The caret and the gap-under-the-pointer measurement are the same idiom the
 * page Thumbnails panel uses, so a drag behaves the same in both: rows are
 * measured against their own midpoints, and the caret marks the gap the row
 * will land in.
 */
function FileList({
  files,
  empty,
  reorderable,
  listKey,
  caret,
  renderRow,
}: {
  files: RecentFile[];
  empty?: React.ReactNode;
  /** Show the insertion caret. Off while the list is filtered — see `moveInto`. */
  reorderable: boolean;
  /** Names this list as a drop target, and says which `Dest` a drop here files into. */
  listKey: string;
  /** Gap the caret sits in, or null when the drag is not over this list. */
  caret: number | null;
  renderRow: (f: RecentFile) => React.ReactNode;
}) {
  const at = reorderable ? caret : null;
  return (
    <div className="file-list" data-list={listKey}>
      {files.length === 0 && empty}
      {files.map((f, i) => (
        <React.Fragment key={f.path}>
          {at === i && <div className="file-caret" />}
          {renderRow(f)}
        </React.Fragment>
      ))}
      {at === files.length && <div className="file-caret" />}
    </div>
  );
}

/** The sort picker that sits on a section header. */
function SortPicker<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { id: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <select
      className="mini-select"
      value={value}
      title="Sort order"
      onChange={(e) => onChange(e.target.value as T)}
      // The header's own click toggles the section; a click on the picker is
      // aimed at the picker.
      onClick={(e) => e.stopPropagation()}
    >
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/**
 * File Access — the recent, pinned and categorised files, each with a preview of
 * its first page. Modelled on AEC PDF File Access panel in Recent Files mode:
 * Pinned files stay put, Categories group them, and Recents ages out.
 */
export function FilesPanel() {
  const [recents, setRecents] = useState<RecentFile[]>([]);
  const [stamps, setStamps] = useState<Record<string, FileStamp>>({});
  const [filter, setFilter] = useState("");
  const fileAccess = useAppStore((s) => s.fileAccess);
  const setFileAccess = useAppStore((s) => s.setFileAccess);
  const showMenu = useContextMenu((s) => s.show);
  // Opening a document elsewhere (a tab, a drop, the File menu) adds a recent,
  // so the list follows the open documents rather than needing Refresh.
  const docs = useDocStore((s) => s.docs);

  const refresh = React.useCallback(async () => {
    const list = await listRecents();
    setRecents(list);
    try {
      const st = await fileStamps(list.map((r) => r.path));
      setStamps(Object.fromEntries(list.map((r, i) => [r.path, st[i]])));
    } catch {
      /* a stat failure only costs the greying-out and the previews */
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, docs]);

  /** Paths that already have a tab — clicking one of those only focuses it. */
  const openSet = useMemo(() => new Set(docs.map((d) => d.path).filter((p): p is string => !!p)), [docs]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return recents;
    return recents.filter((r) => r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q));
  }, [recents, filter]);

  const pinned = useMemo(
    () => sortFiles(shown.filter((r) => r.pinned && !r.category), fileAccess.pinnedSort),
    [shown, fileAccess.pinnedSort],
  );

  /** Categories, alphabetical, each with its files sorted the Pinned way. */
  const categories = useMemo(() => {
    const groups = new Map<string, RecentFile[]>();
    for (const r of shown) {
      if (!r.category) continue;
      const list = groups.get(r.category) ?? [];
      list.push(r);
      groups.set(r.category, list);
    }
    return [...groups.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, files]) => ({ name, files: sortFiles(files, fileAccess.pinnedSort) }));
  }, [shown, fileAccess.pinnedSort]);

  /** Every category name in the list, including ones the filter is hiding. */
  const allCategories = useMemo(
    () => [...new Set(recents.map((r) => r.category).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [recents],
  );

  const recentFiles = useMemo(
    () => sortFiles(shown.filter((r) => !r.pinned), fileAccess.recentSort),
    [shown, fileAccess.recentSort],
  );

  /** Recents split into day buckets, for the "Access history" sort only. */
  const recentBuckets = useMemo(() => {
    if (fileAccess.recentSort !== "history") return null;
    const out: { label: string; files: RecentFile[] }[] = [];
    for (const f of recentFiles) {
      const label = historyBucket(f.openedAt);
      const last = out[out.length - 1];
      if (last && last.label === label) last.files.push(f);
      else out.push({ label, files: [f] });
    }
    return out;
  }, [recentFiles, fileAccess.recentSort]);

  const open = async (f: RecentFile) => {
    if (!isTauri) {
      void showAlert("Not available here", "Opening a file by path needs the desktop app.");
      return;
    }
    if (stamps[f.path] && !stamps[f.path].exists) {
      const drop = await askConfirm({
        title: "File not found",
        message: `${f.path}\n\nRemove it from the list?`,
        confirmLabel: "Remove",
      });
      if (drop) {
        forgetPreview(f.path);
        await removeRecent(f.path);
        await refresh();
      }
      return;
    }
    try {
      await openPath(f.path);
      await refresh();
    } catch (e) {
      void showAlert("Could not open that file", String(e));
    }
  };

  const pin = async (f: RecentFile) => {
    await setRecentPinned(f.path, !f.pinned);
    await refresh();
  };

  /**
   * Ask which category a file belongs in — an existing one, or a new name. The
   * choice dialog is a row of buttons, so past a handful of categories it turns
   * into a wall of them and typing the name is the better question to ask.
   */
  const fileInCategory = async (f: RecentFile) => {
    let target: string | null = null;
    if (allCategories.length && allCategories.length <= 5) {
      const choice = await askChoice({
        title: "Add to category",
        message: f.name,
        choices: [...allCategories.map((c) => ({ id: c, label: c })), { id: NEW_CATEGORY, label: "New category…" }],
      });
      if (choice === null) return;
      if (choice !== NEW_CATEGORY) target = choice;
    }
    if (target === null) {
      const name = await askText({
        title: allCategories.length ? "Add to category" : "New category",
        message: f.name,
        initial: f.category,
        placeholder: "Category name",
        hint: allCategories.length ? `Existing: ${allCategories.join(", ")}` : undefined,
      });
      if (!name?.trim()) return;
      target = name.trim();
    }
    await setRecentCategory(f.path, target);
    await refresh();
  };

  const rowMenu = (e: React.MouseEvent, f: RecentFile) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      { label: "Open", onClick: () => void open(f) },
      {
        label: isTauri && navigator.platform.startsWith("Mac") ? "Show in Finder" : "Show in folder",
        disabled: !isTauri,
        onClick: () => void revealPath(f.path).catch((err) => void showAlert("Could not show that file", String(err))),
      },
      { label: "", separator: true },
      {
        label: "Move up",
        // Reordering a filtered list would renumber it against the rows the
        // filter is hiding, so it waits for the filter to come off.
        disabled: filtering || listOf(f).files.findIndex((x) => x.path === f.path) <= 0,
        onClick: () => void nudge(f, -1),
      },
      {
        label: "Move down",
        disabled: filtering || listOf(f).files.findIndex((x) => x.path === f.path) >= listOf(f).files.length - 1,
        onClick: () => void nudge(f, 1),
      },
      { label: "", separator: true },
      { label: f.pinned ? "Unpin" : "Pin", onClick: () => void pin(f) },
      { label: f.category ? "Move to category…" : "Add to category…", onClick: () => void fileInCategory(f) },
      ...(f.category
        ? [
            {
              label: "Remove from category",
              onClick: async () => {
                await setRecentCategory(f.path, "");
                await refresh();
              },
            },
          ]
        : []),
      { label: "", separator: true },
      {
        label: "Remove from list",
        danger: true,
        onClick: async () => {
          forgetPreview(f.path);
          await removeRecent(f.path);
          await refresh();
        },
      },
    ]);
  };

  const categoryMenu = (e: React.MouseEvent, name: string) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      {
        label: "Rename category…",
        onClick: async () => {
          const next = await askText({ title: "Rename category", initial: name, placeholder: "Category name" });
          if (!next?.trim() || next.trim() === name) return;
          await renameRecentCategory(name, next.trim());
          await refresh();
        },
      },
      {
        label: "Remove category",
        danger: true,
        onClick: async () => {
          // The files stay pinned — removing the grouping must not remove them.
          const ok = await askConfirm({
            title: "Remove category",
            message: `Remove “${name}”? Its files stay pinned.`,
            confirmLabel: "Remove",
          });
          if (!ok) return;
          await Promise.all(recents.filter((r) => r.category === name).map((r) => setRecentCategory(r.path, "")));
          await refresh();
        },
      },
    ]);
  };

  const filtering = filter.trim().length > 0;
  /** The row in flight, and where it would land. Panel-level: a drag can end in another list. */
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ key: string; index: number } | null>(null);
  /** Set while a drag ends, so the click it produces does not open the file. */
  const draggedRef = useRef(false);

  /** The list a row currently lives in, and what a drop into it would file it as. */
  const listOf = (f: RecentFile): { files: RecentFile[]; dest: Dest } => {
    if (f.category) {
      const c = categories.find((x) => x.name === f.category);
      return { files: c?.files ?? [f], dest: { kind: "category", name: f.category } };
    }
    if (f.pinned) return { files: pinned, dest: { kind: "pinned" } };
    return { files: recentFiles, dest: { kind: "recents" } };
  };

  /** The `data-list` key a `FileList` carries, and the `Dest` it maps back to. */
  const keyOf = (d: Dest): string => (d.kind === "category" ? `cat:${d.name}` : d.kind);
  const destOf = (key: string): { files: RecentFile[]; dest: Dest } | null => {
    if (key === "pinned") return { files: pinned, dest: { kind: "pinned" } };
    if (key === "recents") return { files: recentFiles, dest: { kind: "recents" } };
    if (key.startsWith("cat:")) {
      const name = key.slice(4);
      return { files: categories.find((c) => c.name === name)?.files ?? [], dest: { kind: "category", name } };
    }
    return null;
  };

  /**
   * A press on a row. Every list is named as a container, so a row can be
   * carried from Recents into Pinned or into a category — which is how a file is
   * filed, not merely reordered — and `moveInto` sorts out which of those it was.
   */
  const startRowDrag = (e: React.PointerEvent, f: RecentFile) =>
    beginPointerDrag(e, {
      containers: ".file-list[data-list]",
      items: "[data-file]",
      onStart: () => setDragPath(f.path),
      onMove: (at) => setDropAt(at ? { key: at.container.dataset.list ?? "", index: at.index } : null),
      onEnd: () => {
        setDragPath(null);
        setDropAt(null);
      },
      onDrop: (at) => {
        // The click that follows the release would otherwise open the file.
        draggedRef.current = true;
        if (!at) return;
        const target = destOf(at.container.dataset.list ?? "");
        if (target) void moveInto(target.files, target.dest, f.path, at.index);
      },
    });

  /** Write a list's order and put that section into the manual order to show it. */
  const commitOrder = async (files: RecentFile[], dest: Dest) => {
    await setRecentOrder(files.map((f) => f.path));
    // An arrangement the next render would re-sort away is not one worth
    // making, so dragging is also how a list is switched to the manual order.
    setFileAccess(dest.kind === "recents" ? { recentSort: "manual" } : { pinnedSort: "manual" });
  };

  /**
   * A row dropped into a list: file it there if it arrived from another list,
   * then record the order it now sits in.
   */
  const moveInto = async (list: RecentFile[], dest: Dest, path: string, index: number) => {
    const moved = recents.find((r) => r.path === path);
    if (!moved) return;
    if (dest.kind === "recents") {
      // Out of Pinned and into Recents is how a file is unpinned by dragging.
      if (moved.pinned) await setRecentPinned(path, false);
    } else {
      const cat = dest.kind === "category" ? dest.name : "";
      if (moved.category !== cat) await setRecentCategory(path, cat);
      if (!moved.pinned) await setRecentPinned(path, true);
    }
    // A filtered list is a subset of the real one, so renumbering it would
    // scramble the rows the filter is hiding. The row is still filed; only the
    // arranging waits for the filter to come off.
    if (!filtering) {
      const from = list.findIndex((f) => f.path === path);
      const next = list.filter((f) => f.path !== path);
      // Removing the row first shifts every gap below it up by one.
      const at = from >= 0 && from < index ? index - 1 : index;
      next.splice(Math.max(0, Math.min(at, next.length)), 0, { ...moved });
      await commitOrder(next, dest);
    }
    await refresh();
  };

  /** Move a row one place up or down its own list — the keyboard-reachable half. */
  const nudge = async (f: RecentFile, delta: number) => {
    const { files, dest } = listOf(f);
    const i = files.findIndex((x) => x.path === f.path);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= files.length) return;
    const next = [...files];
    next.splice(j, 0, ...next.splice(i, 1));
    await commitOrder(next, dest);
    await refresh();
  };

  const rowProps = (f: RecentFile, showFolder: boolean) => ({
    key: f.path,
    file: f,
    stamp: stamps[f.path],
    open: openSet.has(f.path),
    previews: fileAccess.previews,
    showFolder,
    // A drag ends with a click on whatever was released over; swallow that one
    // rather than opening the file the drag was only rearranging.
    onOpen: (x: RecentFile) => {
      if (draggedRef.current) {
        draggedRef.current = false;
        return;
      }
      void open(x);
    },
    onMenu: rowMenu,
    onPin: (x: RecentFile) => {
      if (draggedRef.current) {
        draggedRef.current = false;
        return;
      }
      void pin(x);
    },
    onStartDrag: startRowDrag,
    dragging: dragPath === f.path,
  });

  return (
    <div className="files-panel">
      <div className="panel-toolbar">
        <button className="mini-btn" onClick={() => void openFilesInteractive().then(refresh)}>
          Open…
        </button>
        <input
          className="file-filter"
          placeholder="Filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button
          className={`mini-btn ${fileAccess.previews ? "active" : ""}`}
          title="Show a preview of each file"
          aria-pressed={fileAccess.previews}
          onClick={() => setFileAccess({ previews: !fileAccess.previews })}
        >
          ▦
        </button>
        <button className="mini-btn" title="Refresh" onClick={() => void refresh()}>
          ⟳
        </button>
      </div>

      <Section
        id="files:pinned"
        title="Pinned"
        count={pinned.length}
        forceOpen={filtering && pinned.length > 0}
        actions={
          <>
            <SortPicker
              value={fileAccess.pinnedSort}
              options={PINNED_SORTS}
              onChange={(v) => setFileAccess({ pinnedSort: v })}
            />
            <button
              className="mini-btn"
              title="Unpin everything (the files stay in Recents)"
              disabled={pinned.length === 0 && categories.length === 0}
              onClick={async (e) => {
                e.stopPropagation();
                const ok = await askConfirm({
                  title: "Clear pinned",
                  message: "Unpin every file? They stay in the recents list.",
                  confirmLabel: "Unpin all",
                });
                if (!ok) return;
                await clearRecents(true);
                await refresh();
              }}
            >
              ⌫
            </button>
          </>
        }
      >
        <FileList
          files={pinned}
          reorderable={!filtering}
          listKey={keyOf({ kind: "pinned" })}
          caret={dropAt?.key === "pinned" ? dropAt.index : null}
          empty={<div className="panel-empty small">Pin a file with ★, or drag one here</div>}
          renderRow={(f) => <FileRow {...rowProps(f, fileAccess.pinnedSort === "folder")} />}
        />
      </Section>

      {categories.length > 0 && (
        <Section id="files:categories" title="Categories" count={categories.length} forceOpen={filtering}>
          {categories.map((c) => (
            <Section
              key={c.name}
              id={`files:cat:${c.name}`}
              title={
                <span onContextMenu={(e) => categoryMenu(e, c.name)} title="Right-click to rename or remove">
                  {c.name}
                </span>
              }
              count={c.files.length}
              forceOpen={filtering}
              className="file-category"
            >
              <FileList
                files={c.files}
                reorderable={!filtering}
                listKey={keyOf({ kind: "category", name: c.name })}
                caret={dropAt?.key === `cat:${c.name}` ? dropAt.index : null}
                renderRow={(f) => <FileRow {...rowProps(f, fileAccess.pinnedSort === "folder")} />}
              />
            </Section>
          ))}
        </Section>
      )}

      <Section
        id="files:recents"
        title="Recents"
        count={recentFiles.length}
        forceOpen={filtering && recentFiles.length > 0}
        actions={
          <>
            <SortPicker
              value={fileAccess.recentSort}
              options={RECENT_SORTS}
              onChange={(v) => setFileAccess({ recentSort: v })}
            />
            <button
              className="mini-btn"
              title="Clear the recents list (pinned files are kept)"
              disabled={recentFiles.length === 0}
              onClick={async (e) => {
                e.stopPropagation();
                const ok = await askConfirm({
                  title: "Clear recents",
                  message: "Clear the list of recent files? Pinned files are kept.",
                  confirmLabel: "Clear",
                });
                if (!ok) return;
                await clearRecents(false);
                await refresh();
              }}
            >
              ⌫
            </button>
          </>
        }
      >
        {recentBuckets?.length ? (
          // The day buckets are the one ordering rows cannot be dragged within:
          // a row's place in it is the day it was opened, not a choice.
          <div className="file-list">
            {recentBuckets.map((b) => (
              <React.Fragment key={b.label}>
                <div className="file-bucket">{b.label}</div>
                {b.files.map((f) => (
                  <FileRow {...rowProps(f, false)} />
                ))}
              </React.Fragment>
            ))}
          </div>
        ) : (
          <FileList
            files={recentFiles}
            reorderable={!filtering}
            listKey={keyOf({ kind: "recents" })}
            caret={dropAt?.key === "recents" ? dropAt.index : null}
            empty={<div className="panel-empty small">No recent files</div>}
            renderRow={(f) => <FileRow {...rowProps(f, fileAccess.recentSort === "folder")} />}
          />
        )}
      </Section>
    </div>
  );
}
