import React from "react";

/**
 * The shell every dialog shares: a backdrop that closes on a click outside, a
 * title bar with an ✕, and a scrolling body.
 *
 * In its own module rather than beside the dialogs so that a dialog large
 * enough to want its own file — `ColorProcessingDialog` — can use it without
 * importing the file that imports it back.
 */
export function Modal({ title, children, onClose, wide }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-label={title}>
        <div className="modal-title">
          <span>{title}</span>
          <button className="modal-x" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
