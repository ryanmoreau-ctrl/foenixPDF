import React, { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useDocStore } from "../store/docStore";
import { closeDocumentInteractive } from "../core/actions";
import { showAlert } from "../core/ask";
import { isTauri, revealPath } from "../core/commands";
import { endTabHover, moveTab, onTabHover, tabDropTarget, trackTabHover, type DropTarget } from "../core/windows";
import { useAppStore } from "../store/appStore";
import { copyTextToClipboard } from "../core/textLayer";
import { useContextMenu, type CtxItem } from "./ContextMenu";
import type { OpenDoc } from "../store/docStore";
import { beginPointerDrag, dropIndex } from "../core/pointerDrag";

/**
 * How far from the bar a tab must be pulled to tear off, in px. Off the window
 * always counts, but a maximised window has nowhere to be dragged to, so a clear
 * pull away from the bar has to do as well. Well past the drop slack, so a reorder
 * that wanders a little is still a reorder.
 */
const TEAR_OFF_PX = 80;

const offWindow = (e: PointerEvent): boolean =>
  e.clientX < 0 || e.clientY < 0 || e.clientX > window.innerWidth || e.clientY > window.innerHeight;

/** A tab released here leaves in a window of its own, if no other window takes it. */
function pulledOut(e: PointerEvent): boolean {
  if (!isTauri) return false;
  if (offWindow(e)) return true;
  const bar = document.querySelector(".tabbar")?.getBoundingClientRect();
  return !!bar && (e.clientY > bar.bottom + TEAR_OFF_PX || e.clientY < bar.top - TEAR_OFF_PX);
}

/** Document tab bar with drag-to-reorder, drag-out to a new window, and drop-in from another. */
export function TabBar() {
  const docs = useDocStore((s) => s.docs);
  const activeId = useDocStore((s) => s.activeId);
  const setActive = useDocStore((s) => s.setActive);
  const reorderTabs = useDocStore((s) => s.reorderTabs);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  /** Gap the caret sits in: 0 = before the first tab, docs.length = after the last. */
  const [caret, setCaret] = useState<number | null>(null);
  /** Set while a drag ends, so the click it produces does not switch documents. */
  const draggedRef = useRef(false);
  /** Where the "new window" label follows the pointer, while a release would tear off. */
  const [tearAt, setTearAt] = useState<{ x: number; y: number } | null>(null);
  /** Tabs on their way to a new window: hidden, and open here until they have arrived. */
  const [moving, setMoving] = useState<string[]>([]);
  /** The gap a tab being held over this window from another one would land in. */
  const [incoming, setIncoming] = useState<number | null>(null);
  useEffect(() => onTabHover((h) => setIncoming(h ? h.gap : null)), []);
  const shownCaret = caret ?? incoming;

  if (docs.length === 0) return null;

  /**
   * The tab goes from the bar at once, and the document it showed with it, so
   * nobody can make an edit in the moments before it arrives that would then be
   * lost with this copy. It comes back if the move fails.
   */
  const moveOut = async (d: OpenDoc, target?: DropTarget) => {
    const staying = docs.filter((x) => x.id !== d.id && !moving.includes(x.id));
    if (!target && staying.length === 0) {
      useAppStore.getState().setStatus(`${d.name} is the only tab here — it already has this window to itself`);
      return;
    }
    // Its last tab going into another window: nothing is left to show, and the
    // window closes once the tab has arrived, so it leaves the screen as it is sent.
    const emptied = staying.length === 0;
    setMoving((m) => [...m, d.id]);
    if (!emptied && d.id === activeId) setActive(staying[staying.length - 1].id);
    if (!(await moveTab(d.id, target, emptied))) {
      if (emptied) void getCurrentWindow().show();
      setActive(d.id);
    }
    setMoving((m) => m.filter((id) => id !== d.id));
  };

  /** Released away from the bar: into the window it is over, or else one of its own. */
  const dropOutside = async (d: OpenDoc, e: PointerEvent) => {
    const target = offWindow(e) ? await tabDropTarget() : null;
    if (target) await moveOut(d, target);
    else if (pulledOut(e)) await moveOut(d);
  };

  /**
   * Close several tabs one after another, each asking about its own unsaved
   * work. Cancel on one stops there: the rest stay open.
   */
  const closeMany = async (ids: string[]) => {
    for (const id of ids) {
      if (!(await closeDocumentInteractive(id))) return;
    }
  };

  /**
   * Right-click on a tab: where the file lives, and the usual ways out. A
   * document that has never been saved (a new PDF, a pasted page, an extract)
   * has no file, so the file entries are there but greyed out.
   */
  const tabMenu = (e: React.MouseEvent, d: OpenDoc, i: number) => {
    e.preventDefault();
    const path = d.path;
    const folder = path ? path.replace(/[\\/][^\\/]*$/, "") : undefined;
    const others = docs.filter((x) => x.id !== d.id).map((x) => x.id);
    const right = docs.slice(i + 1).map((x) => x.id);
    const items: CtxItem[] = [
      {
        label: "Show in File Manager",
        disabled: !path,
        onClick: () => path && void revealPath(path).catch((err) => void showAlert("Could not show that file", String(err))),
      },
      { label: "Copy File Path", disabled: !path, onClick: () => path && void copyTextToClipboard(path) },
      { label: "Copy Folder Path", disabled: !folder, onClick: () => folder && void copyTextToClipboard(folder) },
      { label: "Copy File Name", onClick: () => void copyTextToClipboard(d.name) },
      { separator: true, label: "" },
      // Ctrl+W closes the active tab, which is not always the one right-clicked
      { label: "Close", shortcut: d.id === activeId ? "Ctrl+W" : undefined, onClick: () => void closeDocumentInteractive(d.id) },
      { label: "Close Others", disabled: !others.length, onClick: () => void closeMany(others) },
      { label: "Close Tabs to the Right", disabled: !right.length, onClick: () => void closeMany(right) },
      { label: "Close All", onClick: () => void closeMany(docs.map((x) => x.id)) },
    ];
    useContextMenu.getState().show(e.clientX, e.clientY, items);
  };

  return (
    <div className="tabbar" role="tablist">
      {docs.map((d, i) => moving.includes(d.id) ? null : (
        <React.Fragment key={d.id}>
          {shownCaret === i && <div className="tab-caret" />}
        <div
          data-tab={d.id}
          role="tab"
          aria-selected={d.id === activeId}
          className={`tab ${d.id === activeId ? "active" : ""} ${dragIdx === i ? "dragging" : ""}`}
          // The bar runs across, so the gap is found by horizontal midpoints.
          onPointerDown={(e) => {
            // left over from a drag released somewhere its click never reached the tab
            draggedRef.current = false;
            const tab = e.currentTarget;
            const pointer = e.pointerId;
            beginPointerDrag(e, {
              containers: ".tabbar",
              items: "[data-tab]",
              horizontal: true,
              // Captured, so the drag can still be followed once it leaves the window.
              onStart: () => {
                setDragIdx(i);
                tab.setPointerCapture(pointer);
              },
              onMove: (at, ev) => {
                setCaret(at ? at.index : null);
                setTearAt(!at && pulledOut(ev) ? { x: ev.clientX, y: ev.clientY } : null);
                if (!at && offWindow(ev)) trackTabHover();
                else endTabHover();
              },
              onEnd: () => {
                setDragIdx(null);
                setCaret(null);
                setTearAt(null);
                endTabHover();
              },
              onDrop: (at, ev) => {
                draggedRef.current = true;
                if (!at) {
                  void dropOutside(d, ev);
                  return;
                }
                const to = dropIndex(i, at.index);
                if (to !== i) reorderTabs(i, to);
              },
            });
          }}
          onClick={() => {
            if (draggedRef.current) {
              draggedRef.current = false;
              return;
            }
            setActive(d.id);
          }}
          onAuxClick={(e) => {
            if (e.button === 1) void closeDocumentInteractive(d.id);
          }}
          onContextMenu={(e) => tabMenu(e, d, i)}
          title={d.path ?? d.name}
        >
          <span className="tab-name">
            {d.stampEdit && (
              <svg
                width={12}
                height={12}
                viewBox="0 0 16 16"
                fill="none"
                stroke="#2563eb"
                strokeWidth={1.8}
                style={{ verticalAlign: "-2px", marginRight: 4 }}
                aria-hidden
              >
                <rect x="2" y="4" width="12" height="8" rx="1.5" />
                <path d="M5 8h6" />
              </svg>
            )}
            {d.dirty ? "● " : ""}
            {d.name}
          </span>
          <button
            className="tab-close"
            title="Close"
            onClick={(e) => {
              e.stopPropagation();
              void closeDocumentInteractive(d.id);
            }}
          >
            ×
          </button>
        </div>
        </React.Fragment>
      ))}
      {shownCaret === docs.length && <div className="tab-caret" />}
      {tearAt && dragIdx !== null && docs[dragIdx] && (
        <div className="tab-tear-label" style={{ left: tearAt.x + 14, top: tearAt.y + 10 }}>
          Open “{docs[dragIdx].name}” in a new window
        </div>
      )}
    </div>
  );
}
