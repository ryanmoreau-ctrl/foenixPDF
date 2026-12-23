/**
 * Bridge for dragging external files (PDFs, images, Office/Markdown docs) from the OS
 * directly into the Thumbnails panel to insert pages at the dropped position.
 */

export interface ThumbDropHandler {
  /**
   * Called on external drag-enter / drag-over in CSS viewport coordinates.
   * Returns `true` when the pointer is over the Thumbnails drop zone (and the
   * active document accepts page insertion), updating the live insertion caret.
   */
  onDragOver: (clientX: number, clientY: number, fileNames: string[]) => boolean;
  /** Clear any active external-drop caret / highlight. */
  onDragLeave: () => void;
  /**
   * Called when external file path(s) are dropped in Tauri.
   * Returns `true` if dropped inside the Thumbnails panel (prompting the user
   * whether to insert here, open as new tab, or cancel), or `false` if dropped
   * outside so `App.tsx` opens them normally.
   */
  onDropPaths: (clientX: number, clientY: number, paths: string[]) => boolean;
  /** Browser-mode equivalent for `File` drops outside Tauri. */
  onDropFiles: (clientX: number, clientY: number, files: File[]) => boolean;
}

let activeHandler: ThumbDropHandler | null = null;

export function registerThumbDropHandler(handler: ThumbDropHandler | null): () => void {
  activeHandler = handler;
  return () => {
    if (activeHandler === handler) activeHandler = null;
  };
}

export function notifyThumbDragOver(clientX: number, clientY: number, fileNames: string[]): boolean {
  return activeHandler ? activeHandler.onDragOver(clientX, clientY, fileNames) : false;
}

export function notifyThumbDragLeave(): void {
  activeHandler?.onDragLeave();
}

export function notifyThumbDropPaths(clientX: number, clientY: number, paths: string[]): boolean {
  return activeHandler ? activeHandler.onDropPaths(clientX, clientY, paths) : false;
}

export function notifyThumbDropFiles(clientX: number, clientY: number, files: File[]): boolean {
  return activeHandler ? activeHandler.onDropFiles(clientX, clientY, files) : false;
}

/**
 * Convert a Tauri `DragDropEvent.position` into CSS viewport coordinates (`clientX`, `clientY`).
 *
 * In `wry` 0.55 / `tauri-runtime-wry` 2.11:
 * - macOS (`NSDraggingInfo.draggingLocation`) and Linux (`GTK drag-motion`) already report
 *   logical CSS pixels even though Tauri types the field as `PhysicalPosition`.
 * - Windows (`ScreenToClient` in WebView2) reports physical device pixels and must be
 *   divided by `window.devicePixelRatio`.
 */
export function tauriDropToClient(pos: { x: number; y: number }): { x: number; y: number } {
  const isWin =
    typeof navigator !== "undefined" &&
    /Win/i.test(navigator.platform || navigator.userAgent || "");
  const dpr = isWin ? window.devicePixelRatio || 1 : 1;
  return { x: pos.x / dpr, y: pos.y / dpr };
}

/** Extract the basename of a filesystem path (works for both `/` and `\`). */
export function fileBaseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** Human-readable insertion spot description for external drops in the Thumbnails panel. */
export function formatDropLocation(gap: number, numPages: number, pageLabels: string[] = []): string {
  const clamped = Math.max(0, Math.min(numPages, Math.round(gap)));
  const labelFor = (idx: number): string => {
    const raw = (pageLabels[idx] ?? "").trim();
    const num = String(idx + 1);
    return raw && raw !== num ? `page ${num} (${raw})` : `page ${num}`;
  };
  if (clamped <= 0) {
    return numPages > 0 ? `at the beginning (before ${labelFor(0)})` : "at the beginning";
  }
  if (clamped >= numPages) {
    return numPages > 0 ? `at the end (after ${labelFor(numPages - 1)})` : "at the end";
  }
  return `before ${labelFor(clamped)}`;
}

/** Concise display summary of 1 or more dropped filenames. */
export function formatDroppedFileSummary(names: string[]): string {
  if (names.length === 0) return "the dropped file";
  if (names.length === 1) return `“${names[0]}”`;
  if (names.length === 2) return `2 files (“${names[0]}” and “${names[1]}”)`;
  return `${names.length} files (“${names[0]}”, “${names[1]}”, +${names.length - 2} more)`;
}
