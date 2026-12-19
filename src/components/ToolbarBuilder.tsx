import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../store/appStore";
import {
  BUILTIN_TOOLBARS,
  COMMAND_BY_ID,
  COMMAND_GROUPS,
  CONTROL_DEFS,
  describeItem,
  isToolbarVisible,
  itemKey,
  TOOL_PALETTE,
  type ToolbarItem,
} from "../core/toolbars";
import { beginPointerDrag } from "../core/pointerDrag";
import { Icon } from "./Toolbar";
import { Modal } from "./Modal";

/**
 * The custom toolbar builder.
 *
 * Three columns, left to right in the order the work happens: pick or make a
 * bar, arrange what is on it, choose what to add. The middle column shows the
 * bar as it will actually appear, rendered with the same buttons the real row
 * uses, because a list of names is not what the user is trying to build.
 *
 * Two things here are deliberate and worth not undoing:
 *
 *  - **Nothing uses `window.prompt` or `window.confirm`.** WKWebView leaves the
 *    JavaScript panels to the host application and wry implements none of them,
 *    so on macOS `prompt()` returns null and `confirm()` returns false without
 *    ever drawing anything. Naming a toolbar through a prompt therefore always
 *    failed silently, which is why this feature appeared not to work at all.
 *    Renaming is an inline field; deleting is a two-click arm-then-confirm.
 *
 *  - **Every item kind can go on a custom bar** — tools, commands, the widget
 *    clusters and separators. Restricting custom bars to tool buttons was the
 *    other half of the problem: a bar you cannot put Save or the zoom picker on
 *    is not a custom toolbar, it is a second tool palette.
 */
export function ToolbarBuilder({ onClose }: { onClose: () => void }) {
  const app = useAppStore();
  const bars = app.toolbars;

  // `dialogData` is read once: it is the request that opened this dialog, not
  // state the dialog owns.
  const openArgs = useRef((useAppStore.getState().dialogData as { select?: string; create?: boolean } | undefined) ?? {});
  const [selId, setSelId] = useState<string | null>(openArgs.current.select ?? bars.custom[0]?.id ?? null);
  const [query, setQuery] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  /** Where a drag would land in the item list — an insertion caret, not a row. */
  const [dropAt, setDropAt] = useState<number | null>(null);
  const dragFrom = useRef<number | null>(null);
  const dragNew = useRef<ToolbarItem | null>(null);

  const sel = bars.custom.find((c) => c.id === selId) ?? null;

  // Menu → New Custom Toolbar… lands here asking for a fresh bar. Doing it in an
  // effect rather than during render keeps the store write out of the render
  // pass, and the ref guard means a re-render cannot make a second one.
  useEffect(() => {
    if (!openArgs.current.create) return;
    openArgs.current.create = false;
    setSelId(app.addCustomToolbar(nextToolbarName(bars.custom.map((c) => c.name))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setItems = (items: ToolbarItem[]) => sel && app.setCustomToolbarItems(sel.id, items);

  const addItem = (it: ToolbarItem, at?: number) => {
    if (!sel) return;
    const next = [...sel.items];
    next.splice(at ?? next.length, 0, it);
    setItems(next);
  };

  const move = (from: number, to: number) => {
    if (!sel) return;
    const next = [...sel.items];
    const [it] = next.splice(from, 1);
    next.splice(from < to ? to - 1 : to, 0, it);
    setItems(next);
  };

  /** The palette, flattened and filtered by the search box. */
  const palette = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (label: string, extra = "") =>
      !q || label.toLowerCase().includes(q) || extra.toLowerCase().includes(q);

    const groups: { group: string; entries: { item: ToolbarItem; label: string; icon: string; hint?: string }[] }[] = [];

    for (const g of TOOL_PALETTE) {
      const entries = g.tools
        .filter((t) => match(t.label, t.tool))
        .map((t) => ({ item: { kind: "tool", tool: t.tool } as ToolbarItem, label: t.label, icon: t.tool, hint: "Tool" }));
      if (entries.length) groups.push({ group: `${g.group} tools`, entries });
    }
    for (const g of COMMAND_GROUPS) {
      const entries = g.ids
        .map((id) => COMMAND_BY_ID[id])
        .filter((d) => d && match(d.label, d.id))
        .map((d) => ({ item: { kind: "command", command: d.id } as ToolbarItem, label: d.label, icon: d.icon, hint: d.shortcut }));
      if (entries.length) groups.push({ group: g.group, entries });
    }
    const widgets = [
      ...CONTROL_DEFS.filter((c) => match(c.label, c.hint)).map((c) => ({
        item: { kind: "control", control: c.id } as ToolbarItem,
        label: c.label,
        icon: c.icon,
        hint: c.hint,
      })),
      ...(match("separator", "divider gap") ? [{ item: { kind: "sep" } as ToolbarItem, label: "Separator", icon: "separator", hint: "Divider" }] : []),
    ];
    if (widgets.length) groups.push({ group: "Widgets & spacing", entries: widgets });
    return groups;
  }, [query]);

  /** Item kinds already on this bar — shown so a duplicate is a choice, not a slip. */
  const onBar = useMemo(() => new Set((sel?.items ?? []).map(itemKey)), [sel]);

  const endDrag = () => {
    dragFrom.current = null;
    dragNew.current = null;
    setDropAt(null);
  };

  const dropOnList = (index: number) => {
    if (dragNew.current) addItem(dragNew.current, index);
    else if (dragFrom.current !== null) move(dragFrom.current, index);
    endDrag();
  };

  /** Set while a drag ends, so the click it produces does not also add the item. */
  const draggedRef = useRef(false);

  /**
   * A press on a row of the bar (`from` is its index) or on a palette entry
   * (`from` is null and `item` is what to add). Both land in the same list, so
   * both go through `dropOnList` — the refs are what tell it which it was.
   */
  const startItemDrag = (e: React.PointerEvent, from: number | null, item: ToolbarItem | null) =>
    beginPointerDrag(e, {
      containers: ".tbb-items",
      items: ".tbb-item",
      onStart: () => {
        dragFrom.current = from;
        dragNew.current = item;
      },
      onMove: (at) => setDropAt(at ? at.index : null),
      onEnd: () => {
        draggedRef.current = true;
        setDropAt(null);
      },
      onDrop: (at) => {
        // Released off the list: nothing is added and nothing moves.
        if (at) dropOnList(at.index);
        else endDrag();
      },
    });

  return (
    <Modal title="Customize Toolbars" onClose={onClose} wide>
      <div className="tbb">
        {/* ---------------- your toolbars ---------------- */}
        <div className="tbb-col tbb-bars">
          <div className="dlg-sub">Your toolbars</div>
          <div className="tbb-barlist">
            {bars.custom.length === 0 && <div className="panel-empty">None yet — make one below</div>}
            {bars.custom.map((c, i) => (
              <div key={c.id} className={`tbb-barrow ${c.id === selId ? "sel" : ""}`} onMouseDown={() => setSelId(c.id)}>
                <input
                  type="checkbox"
                  title={isToolbarVisible(bars, c.id) ? "Showing on the toolbar row" : "Hidden"}
                  checked={isToolbarVisible(bars, c.id)}
                  onChange={(e) => app.setToolbarVisible(c.id, e.target.checked)}
                />
                {/*
                  Renaming in place. A `window.prompt` here is what made "New
                  Custom Toolbar…" a no-op on macOS — see the note at the top.
                */}
                <NameField id={c.id} name={c.name} onCommit={(n) => app.renameCustomToolbar(c.id, n)} />
                <span className="tbb-count">{c.items.length}</span>
                <button className="mini-btn" title="Move up" disabled={i === 0} onClick={() => app.moveCustomToolbar(c.id, -1)}>↑</button>
                <button className="mini-btn" title="Move down" disabled={i === bars.custom.length - 1} onClick={() => app.moveCustomToolbar(c.id, 1)}>↓</button>
              </div>
            ))}
          </div>

          <div className="form-row tbb-barbtns">
            <button
              className="mini-btn"
              onClick={() => setSelId(app.addCustomToolbar(nextToolbarName(bars.custom.map((c) => c.name))))}
            >
              New
            </button>
            <button
              className="mini-btn"
              disabled={!sel}
              title="Copy this toolbar and its contents"
              onClick={() => sel && setSelId(app.duplicateCustomToolbar(sel.id))}
            >
              Duplicate
            </button>
            {/*
              Arm-then-confirm rather than `window.confirm`, which returns false
              without asking in this webview — a Delete button that silently did
              nothing would look like the same bug all over again.
            */}
            {confirmDelete && confirmDelete === selId ? (
              <>
                <button
                  className="mini-btn danger"
                  onClick={() => {
                    if (!sel) return;
                    const rest = bars.custom.filter((c) => c.id !== sel.id);
                    app.deleteCustomToolbar(sel.id);
                    setSelId(rest[0]?.id ?? null);
                    setConfirmDelete(null);
                  }}
                >
                  Delete for good
                </button>
                <button className="mini-btn" onClick={() => setConfirmDelete(null)}>Cancel</button>
              </>
            ) : (
              <button className="mini-btn" disabled={!sel} onClick={() => setConfirmDelete(selId)}>
                Delete…
              </button>
            )}
          </div>

          <div className="dlg-sub" style={{ marginTop: 10 }}>Show built-in toolbars</div>
          <div className="tbb-vis">
            {BUILTIN_TOOLBARS.map((t) => (
              <label key={t.id} className="tb-vis">
                <input
                  type="checkbox"
                  checked={isToolbarVisible(bars, t.id)}
                  onChange={(e) => app.setToolbarVisible(t.id, e.target.checked)}
                />
                {t.label}
              </label>
            ))}
          </div>
        </div>

        {/* ---------------- the bar being built ---------------- */}
        <div className="tbb-col tbb-edit">
          {!sel ? (
            <div className="panel-empty tbb-blank">
              Make a toolbar, then drag anything from the right onto it — tools, commands, the page box, the zoom
              picker, the whole properties row.
            </div>
          ) : (
            <>
              <div className="dlg-sub">Preview — “{sel.name}” as it will appear</div>
              <div className="tbb-preview toolbar">
                {sel.items.length === 0 ? (
                  <span className="tbb-preview-empty">empty</span>
                ) : (
                  <div className="tb-group">{/* the real buttons, live */}
                    <BarPreview items={sel.items} />
                  </div>
                )}
              </div>

              <div className="dlg-sub" style={{ marginTop: 10 }}>
                On this toolbar — drag to reorder
              </div>
              <div className="tbb-items">
                {sel.items.length === 0 && <div className="panel-empty">Nothing on it yet</div>}
                {sel.items.map((it, i) => {
                  const d = describeItem(it);
                  return (
                    <React.Fragment key={`${itemKey(it)}-${i}`}>
                      {dropAt === i && <div className="tbb-caret" />}
                      <div
                        className={`tbb-item ${it.kind === "sep" ? "is-sep" : ""}`}
                        onPointerDown={(e) => startItemDrag(e, i, null)}
                      >
                        <span className="tbb-grip" title="Drag to reorder">⋮⋮</span>
                        <Icon name={d.icon} />
                        <span className="tbb-item-label">{d.label}</span>
                        {d.detail && <span className="tbb-item-detail">{d.detail}</span>}
                        <button className="mini-btn" title="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}>↑</button>
                        <button className="mini-btn" title="Move down" disabled={i === sel.items.length - 1} onClick={() => move(i, i + 2)}>↓</button>
                        <button
                          className="mini-btn"
                          title="Remove from this toolbar"
                          onClick={() => setItems(sel.items.filter((_, k) => k !== i))}
                        >
                          ×
                        </button>
                      </div>
                    </React.Fragment>
                  );
                })}
                {dropAt === sel.items.length && <div className="tbb-caret" />}
              </div>
              {sel.items.length > 0 && (
                <div className="form-row">
                  <button className="mini-btn" onClick={() => setItems([])}>Clear this toolbar</button>
                </div>
              )}
            </>
          )}
        </div>

        {/* ---------------- the palette ---------------- */}
        <div className="tbb-col tbb-pal">
          <div className="dlg-sub">Everything you can add</div>
          <input
            className="tbb-search"
            placeholder="Search tools and commands…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
          />
          <div className="tb-palette">
            {palette.length === 0 && <div className="panel-empty">Nothing matches “{query}”</div>}
            {palette.map((g) => (
              <div key={g.group}>
                <div className="tb-palette-group">{g.group}</div>
                {g.entries.map((e, i) => (
                  <button
                    key={`${itemKey(e.item)}-${i}`}
                    className={`tb-pick-btn ${onBar.has(itemKey(e.item)) ? "on-bar" : ""}`}
                    // An item may appear more than once on a bar; that is the
                    // user's business, and refusing it would be the surprising
                    // half of "put the things you use where you want them".
                    title={sel ? `Add ${e.label}` : "Make a toolbar first"}
                    disabled={!sel}
                    onPointerDown={(ev) => sel && startItemDrag(ev, null, e.item)}
                    onClick={() => {
                      if (draggedRef.current) {
                        draggedRef.current = false;
                        return;
                      }
                      addItem(e.item);
                    }}
                  >
                    <Icon name={e.icon} />
                    <span className="tbb-item-label">{e.label}</span>
                    {e.hint && <span className="tbb-item-detail">{e.hint}</span>}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>

      <p className="scale-hint">
        Drag any toolbar section by its grip handle on the main bar to reorder it or stack it onto a new row above or
        below. Changes are saved to your active profile (or the default layout when no profile is active).
      </p>
      <div className="form-row" style={{ marginTop: 8 }}>
        <button className="btn primary" onClick={onClose}>Done</button>
        <button
          className="btn"
          disabled={!bars.rows}
          title="Put all toolbar sections back onto a single default row"
          onClick={() => app.resetToolbarLayout()}
        >
          Reset layout
        </button>
      </div>
    </Modal>
  );
}

/**
 * The bar drawn with the real thing. `Toolbar` renders the whole row, so the
 * preview cannot reuse it; what it reuses is `Icon` and the `tb-btn` styling,
 * which is what the eye is checking. Buttons here are inert on purpose — this
 * is a picture of the bar, and clicking a tool from inside the dialog that is
 * arranging it would be a surprise.
 */
function BarPreview({ items }: { items: ToolbarItem[] }) {
  return (
    <>
      {items.map((it, i) => {
        if (it.kind === "sep") return <div key={i} className="tb-sep" />;
        if (it.kind === "control") {
          const d = describeItem(it);
          return (
            <span key={i} className="tbb-preview-widget" title={d.detail}>
              <Icon name={d.icon} /> {d.label}
            </span>
          );
        }
        const d = describeItem(it);
        return (
          <span key={i} className="tb-btn tbb-preview-btn" title={d.label}>
            <Icon name={d.icon} />
          </span>
        );
      })}
    </>
  );
}

/**
 * The toolbar's name, committed on blur or Enter rather than on every
 * keystroke: each store write persists `settings.json`, and a name field is
 * one write per character. Keyed on the bar's id and uncontrolled thereafter,
 * the same shape the toolbar's line-width box uses.
 */
function NameField({ id, name, onCommit }: { id: string; name: string; onCommit: (n: string) => void }) {
  return (
    <input
      key={id}
      className="tbb-name"
      defaultValue={name}
      title="Rename this toolbar"
      onBlur={(e) => e.target.value.trim() && e.target.value !== name && onCommit(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

/** "My Tools", then "My Tools 2" — a name nobody had to type. */
function nextToolbarName(taken: string[]): string {
  const base = "My Tools";
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}
