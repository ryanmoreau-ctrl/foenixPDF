import React from "react";
import { useAppStore } from "../store/appStore";
import { MarkupsList } from "./panels/MarkupsList";
import { Icon } from "./Toolbar";

/**
 * The Markups List, docked to the bottom edge above the status bar. The table is
 * wide and shallow, so full window width beats a side panel; it slides up from
 * the bottom and is resized by dragging its top edge.
 */
export function MarkupsDrawer() {
  const open = useAppStore((s) => s.markupsOpen);
  const height = useAppStore((s) => s.markupsHeight);
  const setOpen = useAppStore((s) => s.setMarkupsOpen);
  const setHeight = useAppStore((s) => s.setMarkupsHeight);

  if (!open) return null;

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const move = (ev: PointerEvent) => setHeight(startH - (ev.clientY - startY));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div className="markups-drawer" style={{ height }}>
      <div className="markups-drawer-resize" onPointerDown={startResize} />
      <div className="markups-drawer-title">
        <span>Markups List</span>
        <button className="mini-btn" title="Close Markups List (Ctrl+M)" onClick={() => setOpen(false)}>
          <Icon name="chevron-down" size={13} />
        </button>
      </div>
      <MarkupsList />
    </div>
  );
}
