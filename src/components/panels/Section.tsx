import React from "react";
import { useAppStore } from "../../store/appStore";

/**
 * A collapsible section inside a sidebar panel. Panels stack several of these,
 * and as tool sets grow the ones not in use can be folded away.
 *
 * `id` keys the collapsed state in settings, so it must be stable across
 * renders and unique app-wide (prefix per panel, e.g. `scale:measure`).
 * `actions` sit on the header's right and do not toggle the section.
 */
export function Section({
  id,
  title,
  count,
  actions,
  forceOpen = false,
  defaultCollapsed = false,
  className = "",
  onHeaderContextMenu,
  children,
}: {
  id: string;
  title: React.ReactNode;
  /** Shown next to the title — useful when collapsed hides the contents. */
  count?: number;
  actions?: React.ReactNode;
  /** Expand regardless of the stored state (e.g. while a search filter is on). */
  forceOpen?: boolean;
  /** Initial state when the user has never explicitly toggled this section. */
  defaultCollapsed?: boolean;
  className?: string;
  /** Optional right-click handler on the section header bar. */
  onHeaderContextMenu?: (e: React.MouseEvent) => void;
  children: React.ReactNode;
}) {
  const stored = useAppStore((s) => s.collapsedSections[id]);
  const collapsed = (stored ?? defaultCollapsed) && !forceOpen;
  const toggle = useAppStore((s) => s.toggleSection);
  const bodyId = `sec-${id.replace(/[^\w-]/g, "-")}`;

  return (
    <div className={`panel-section ${collapsed ? "collapsed" : ""} ${className}`}>
      <div className="panel-section-header" onContextMenu={onHeaderContextMenu}>
        <button
          type="button"
          className="panel-section-toggle"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          title={`${collapsed ? "Expand" : "Collapse"} ${typeof title === "string" ? title : "section"}`}
          onClick={() => toggle(id, defaultCollapsed)}
        >
          <span className="panel-section-caret" aria-hidden>
            ▾
          </span>
          <span className="panel-section-title">{title}</span>
          {count != null && <span className="panel-section-count">{count}</span>}
        </button>
        {actions && <span className="panel-section-actions">{actions}</span>}
      </div>
      {!collapsed && (
        <div className="panel-section-body" id={bodyId}>
          {children}
        </div>
      )}
    </div>
  );
}
