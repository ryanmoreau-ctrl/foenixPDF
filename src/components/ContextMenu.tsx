import React, { useEffect, useRef } from "react";
import { create } from "zustand";

export interface CtxItem {
  label: string;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  separator?: boolean;
  checked?: boolean;
  onClick?: (e?: React.MouseEvent) => void;
  /** a submenu, opened by hovering the item; the item's own `onClick` is unused */
  submenu?: CtxItem[];
}

interface CtxState {
  open: boolean;
  x: number;
  y: number;
  items: CtxItem[];
  show: (x: number, y: number, items: CtxItem[]) => void;
  hide: () => void;
}

export const useContextMenu = create<CtxState>((set) => ({
  open: false,
  x: 0,
  y: 0,
  items: [],
  show: (x, y, items) => set({ open: true, x, y, items }),
  hide: () => set({ open: false }),
}));

function menuHeight(list: CtxItem[]): number {
  return list.reduce((h, s) => h + (s.separator ? 9 : 29), 10);
}

export function ContextMenu() {
  const { open, x, y, items, hide } = useContextMenu();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) hide();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", hide);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", hide);
    };
  }, [open, hide]);

  if (!open) return null;
  const menuLeft = Math.max(8, Math.min(x, window.innerWidth - 240));
  const menuTop = Math.max(8, Math.min(y, window.innerHeight - menuHeight(items) - 8));
  // a submenu opens to the right, or to the left where the right has no room
  const subsLeft = menuLeft + 220 + 180 > window.innerWidth;
  const button = (it: CtxItem, key: number) => (
    <button
      key={key}
      role="menuitem"
      className={`ctx-item ${it.danger ? "danger" : ""}`}
      disabled={it.disabled}
      onClick={(e) => {
        hide();
        it.onClick?.(e);
      }}
    >
      <span className="ctx-check">{it.checked ? "✓" : ""}</span>
      <span className="ctx-label">{it.label}</span>
      {it.shortcut && <span className="ctx-shortcut">{it.shortcut}</span>}
    </button>
  );
  const style: React.CSSProperties = {
    position: "fixed",
    left: menuLeft,
    top: menuTop,
    zIndex: 1000,
  };
  return (
    <div className={`context-menu ${subsLeft ? "subs-left" : ""}`} style={style} ref={ref} role="menu">
      {items.map((it, i) => {
        if (it.separator) return <div key={i} className="ctx-sep" />;
        if (it.submenu) {
          // flip upward when the submenu would clip the bottom and there is more room above
          const itemTop = items.slice(0, i).reduce((h, prev) => h + (prev.separator ? 9 : 29), menuTop + 5);
          const spaceBelow = window.innerHeight - itemTop - 3;
          const spaceAbove = itemTop + 26;
          const subUp = menuHeight(it.submenu) > spaceBelow && spaceAbove > spaceBelow;
          const subMaxH = Math.max(120, Math.floor(subUp ? spaceAbove : spaceBelow));
          return (
            <div key={i} role="menuitem" aria-haspopup="menu" aria-disabled={it.disabled} className={`ctx-item has-sub ${it.disabled ? "disabled" : ""}`}>
              <span className="ctx-check" />
              <span className="ctx-label">{it.label}</span>
              <span className="ctx-sub-arrow">▸</span>
              <div className={`context-menu ctx-submenu ${subUp ? "sub-up" : ""}`} style={{ maxHeight: subMaxH }} role="menu">
                {it.submenu.map((sub, j) => (sub.separator ? <div key={j} className="ctx-sep" /> : button(sub, j)))}
              </div>
            </div>
          );
        }
        return button(it, i);
      })}
    </div>
  );
}
