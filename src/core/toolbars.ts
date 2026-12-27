/**
 * What the toolbar rows are made of, as data.
 *
 * The toolbar used to be a wall of JSX, which is fine until the user is allowed
 * to turn parts of it off or build their own. Everything the row can show is
 * therefore declared here — the built-in bars in their default order, and the
 * palette a custom bar can be assembled from — and `Toolbar.tsx` is reduced to
 * rendering whatever the settings say is on.
 *
 * Four kinds of item, because a toolbar is not only tool buttons:
 *   - `tool`     picks a drawing tool (`appStore.tool`);
 *   - `command`  runs something the menus also run (open, save, undo, a panel,
 *                a zoom step…), declared once in `COMMANDS` and executed by the
 *                one switch in `Toolbar.tsx`;
 *   - `control`  is a bespoke cluster of widgets — the page box, the zoom
 *                picker, the properties row — which has no useful generic form
 *                and stays hand-written in the component;
 *   - `sep`      a divider, so a long custom bar can be grouped by eye.
 *
 * A custom toolbar may hold **any** of them. That is the whole point of the
 * feature: "put the things I use where I want them" is not answered by a bar
 * that can only hold tool buttons, and the earlier version of this file — which
 * restricted custom bars to `tool` — is why a user could not build the row they
 * actually wanted.
 */
import type { SidebarPanel, ToolId } from "../store/appStore";

export type ControlId = "pagenav" | "zoom" | "props" | "sketch-scale";

/**
 * Everything a toolbar button can *do* that is not "select a tool". These are
 * the menu commands, named so a custom bar can carry them.
 */
export type CommandId =
  // File
  | "new-pdf"
  | "open"
  | "save"
  | "save-as"
  | "export-flat"
  | "print"
  | "close-tab"
  | "combine"
  | "batch"
  | "slipsheet"
  | "doc-properties"
  // Edit
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "paste-in-place"
  | "paste-to-pages"
  | "duplicate"
  | "delete"
  | "select-all"
  | "preferences"
  | "profiles"
  // View — zoom and page
  | "zoom-in"
  | "zoom-out"
  | "fit-page"
  | "fit-width"
  | "zoom-100"
  | "first-page"
  | "prev-page"
  | "next-page"
  | "last-page"
  // View — layout
  | "view-single"
  | "view-continuous"
  | "view-facing"
  | "split-vertical"
  | "split-horizontal"
  | "split-swap"
  | "split-equal"
  | "split-none"
  | "sync-document"
  | "sync-page"
  // View — appearance
  | "measure-labels"
  | "workspace-dark-mode"
  | "theme-cycle"
  // Panels
  | "panel-thumbnails"
  | "panel-bookmarks"
  | "panel-flags"
  | "panel-toolchest"
  | "panel-layers"
  | "panel-properties"
  | "panel-scale"
  | "panel-search"
  | "panel-files"
  | "panel-content"
  | "panel-spaces"
  | "panel-sets"
  | "panel-forms"
  | "panel-studio"
  | "panel-agent"
  | "markups-list"
  // Sketch to Scale
  | "sketch-line"
  | "sketch-polyline"
  | "sketch-polygon"
  | "sketch-rectangle"
  | "sketch-ellipse"
  | "sketch-dims"
  // Flags
  | "flag-add"
  | "flag-action"
  | "flag-properties"
  | "flag-delete"
  // Alignment
  | "align-left"
  | "align-top"
  | "align-right"
  | "align-bottom"
  | "align-center"
  | "align-middle"
  | "center-in-document"
  | "align-width"
  | "align-height"
  | "align-size"
  | "distribute-horizontal"
  | "distribute-vertical"
  | "flip-horizontal"
  | "flip-vertical"
  // Tools & document
  | "page-scales"
  | "color-processing"
  | "compare"
  | "overlay"
  | "flatten"
  | "unflatten"
  | "apply-redactions"
  | "automark"
  | "batch-link"
  | "optimize"
  | "security"
  | "macros"
  | "import-hatch"
  | "export-csv"
  | "export-xml"
  | "export-json"
  | "export-xlsx"
  | "export-pdf-summary"
  | "quantity-link"
  | "customize-toolbars";

/** What has to be true before a command's button is live. */
export type CommandNeed = "doc" | "selection" | "clipboard" | "split";

/**
 * How Delete's shortcut is written, in the one place the three menus that quote
 * it can share.
 *
 * A Mac laptop has no Delete key — the key marked ⌫ *is* Backspace — so Cmd+⌫ is
 * the delete gesture there, and a menu that only offers "Del" is naming a key
 * the keyboard does not have. Both work on both platforms (see App.tsx); only
 * the label is worth changing, because only one of them is worth reaching for.
 */
export const DELETE_SHORTCUT =
  typeof navigator !== "undefined" && navigator.platform.startsWith("Mac") ? "⌘⌫" : "Del";

export interface CommandDef {
  id: CommandId;
  label: string;
  icon: string;
  shortcut?: string;
  needs?: CommandNeed;
  /**
   * A command whose button shows pressed while its state is on — a panel, a
   * view mode, a sync setting. `Toolbar.tsx` supplies the current answer.
   */
  toggle?: boolean;
}

/**
 * Every command, once. The palette, the tooltips, the icons and the enable/
 * disable rule all read from here, so adding one to the program is a single
 * entry plus an arm in `Toolbar.tsx`'s `runCommand`.
 */
export const COMMANDS: CommandDef[] = [
  { id: "new-pdf", label: "New PDF", icon: "new-pdf", shortcut: "Ctrl+N" },
  { id: "open", label: "Open", icon: "open", shortcut: "Ctrl+O" },
  { id: "save", label: "Save", icon: "save", shortcut: "Ctrl+S", needs: "doc" },
  { id: "save-as", label: "Save As", icon: "save-as", shortcut: "Ctrl+Shift+S", needs: "doc" },
  { id: "export-flat", label: "Export flattened PDF", icon: "flatten", needs: "doc" },
  { id: "print", label: "Print", icon: "print", shortcut: "Ctrl+P", needs: "doc" },
  { id: "close-tab", label: "Close Tab", icon: "close-tab", shortcut: "Ctrl+W", needs: "doc" },
  { id: "combine", label: "Combine PDFs", icon: "combine" },
  { id: "batch", label: "Batch processing", icon: "batch" },
  { id: "slipsheet", label: "Slip-sheet pages", icon: "slipsheet", needs: "doc" },
  { id: "doc-properties", label: "Document Properties", icon: "doc-properties", needs: "doc" },

  { id: "undo", label: "Undo", icon: "undo", shortcut: "Ctrl+Z", needs: "doc" },
  { id: "redo", label: "Redo", icon: "redo", shortcut: "Ctrl+Shift+Z", needs: "doc" },
  { id: "cut", label: "Cut", icon: "cut", shortcut: "Ctrl+X", needs: "selection" },
  { id: "copy", label: "Copy", icon: "copy", shortcut: "Ctrl+C", needs: "selection" },
  { id: "paste", label: "Paste", icon: "paste", shortcut: "Ctrl+V", needs: "doc" },
  { id: "paste-in-place", label: "Paste in Place", icon: "paste-in-place", shortcut: "Ctrl+Shift+V", needs: "doc" },
  { id: "paste-to-pages", label: "Paste to Pages", icon: "paste-to-pages", needs: "clipboard" },
  { id: "duplicate", label: "Duplicate", icon: "duplicate", shortcut: "Ctrl+D", needs: "selection" },
  { id: "delete", label: "Delete", icon: "trash", shortcut: DELETE_SHORTCUT, needs: "selection" },
  { id: "select-all", label: "Select All on Page", icon: "select-all", shortcut: "Ctrl+A", needs: "doc" },
  { id: "preferences", label: "Preferences", icon: "gear" },
  { id: "profiles", label: "User Profiles", icon: "profile" },

  { id: "zoom-in", label: "Zoom In", icon: "zoom-in", shortcut: "Ctrl++", needs: "doc" },
  { id: "zoom-out", label: "Zoom Out", icon: "zoom-out", shortcut: "Ctrl+-", needs: "doc" },
  { id: "fit-page", label: "Fit Page", icon: "fit-page", shortcut: "Ctrl+0", needs: "doc" },
  { id: "fit-width", label: "Fit Width", icon: "fit-width", shortcut: "Ctrl+9", needs: "doc" },
  { id: "zoom-100", label: "Actual Size (100%)", icon: "zoom-100", needs: "doc" },
  { id: "first-page", label: "First Page", icon: "first-page", needs: "doc" },
  { id: "prev-page", label: "Previous Page", icon: "prev", shortcut: "PgUp", needs: "doc" },
  { id: "next-page", label: "Next Page", icon: "next", shortcut: "PgDn", needs: "doc" },
  { id: "last-page", label: "Last Page", icon: "last-page", needs: "doc" },

  { id: "view-single", label: "Single Page", icon: "view-single", needs: "doc", toggle: true },
  { id: "view-continuous", label: "Continuous", icon: "view-continuous", needs: "doc", toggle: true },
  { id: "view-facing", label: "Facing", icon: "view-facing", needs: "doc", toggle: true },
  { id: "split-vertical", label: "Split Vertical", icon: "split-vertical", shortcut: "Ctrl+2", needs: "doc" },
  { id: "split-horizontal", label: "Split Horizontal", icon: "split-horizontal", shortcut: "Ctrl+H", needs: "doc" },
  { id: "split-swap", label: "Swap Split Direction", icon: "split-swap", shortcut: "Ctrl+I", needs: "split" },
  { id: "split-equal", label: "Equalize Splits", icon: "split-equal", shortcut: "Shift+F12", needs: "split" },
  { id: "split-none", label: "Unsplit", icon: "split-none", shortcut: "Ctrl+Shift+2", needs: "split" },
  { id: "sync-document", label: "Synchronize Document", icon: "sync", needs: "split", toggle: true },
  { id: "sync-page", label: "Synchronize Page", icon: "sync-page", needs: "split", toggle: true },

  { id: "measure-labels", label: "Measurement Labels", icon: "labels", toggle: true },
  { id: "workspace-dark-mode", label: "Workspace Dark Mode", icon: "workspace-dark", shortcut: "Ctrl+3", toggle: true },
  { id: "theme-cycle", label: "Interface Theme — light / dark / high contrast", icon: "theme" },

  { id: "panel-thumbnails", label: "Thumbnails panel", icon: "thumbnails", toggle: true },
  { id: "panel-bookmarks", label: "Bookmarks panel", icon: "bookmark", toggle: true },
  { id: "panel-flags", label: "Flags panel", icon: "flag", toggle: true },
  { id: "panel-toolchest", label: "Tool Chest panel", icon: "toolchest", toggle: true },
  { id: "panel-layers", label: "Layers panel", icon: "layers", toggle: true },
  { id: "panel-properties", label: "Properties panel", icon: "sliders", toggle: true },
  { id: "panel-scale", label: "Measure, Scale & Sketch panel", icon: "ruler", toggle: true },
  { id: "panel-search", label: "Search panel", icon: "search", shortcut: "Ctrl+F", toggle: true },
  { id: "panel-files", label: "Files panel", icon: "files", toggle: true },
  { id: "panel-content", label: "Content editing panel", icon: "edit-page", toggle: true },
  { id: "panel-spaces", label: "Spaces panel", icon: "space", toggle: true },
  { id: "panel-sets", label: "Sets panel", icon: "sets", toggle: true },
  { id: "panel-forms", label: "Forms & Signatures panel", icon: "forms", toggle: true },
  { id: "panel-studio", label: "Studio Collaboration panel", icon: "studio", toggle: true },
  { id: "panel-agent", label: "AI Agent panel", icon: "agent", toggle: true },
  { id: "markups-list", label: "Markups List", icon: "table", shortcut: "Ctrl+M", toggle: true },

  { id: "sketch-line", label: "Sketch Line to Scale", icon: "sketch-line", toggle: true },
  { id: "sketch-polyline", label: "Sketch Polyline to Scale", icon: "sketch-polyline", toggle: true },
  { id: "sketch-polygon", label: "Sketch Polygon to Scale", icon: "sketch-polygon", toggle: true },
  { id: "sketch-rectangle", label: "Sketch Rectangle to Scale", icon: "sketch-rectangle", toggle: true },
  { id: "sketch-ellipse", label: "Sketch Ellipse to Scale", icon: "sketch-ellipse", toggle: true },
  { id: "sketch-dims", label: "Edit Sketch Dimensions", icon: "sketch-dims", needs: "selection" },

  { id: "flag-add", label: "Add Unlinked Flag", icon: "flag-add", needs: "doc" },
  { id: "flag-action", label: "Flag Action", icon: "flag-action", needs: "doc" },
  { id: "flag-properties", label: "Flag Properties", icon: "flag-props", needs: "doc" },
  { id: "flag-delete", label: "Delete Flag", icon: "flag-delete", needs: "doc" },

  { id: "align-left", label: "Align Left", icon: "align-left", shortcut: "Ctrl+Alt+L", needs: "selection" },
  { id: "align-top", label: "Align Top", icon: "align-top", shortcut: "Ctrl+Alt+T", needs: "selection" },
  { id: "align-right", label: "Align Right", icon: "align-right", shortcut: "Ctrl+Alt+R", needs: "selection" },
  { id: "align-bottom", label: "Align Bottom", icon: "align-bottom", shortcut: "Ctrl+Alt+B", needs: "selection" },
  { id: "align-center", label: "Align Center", icon: "align-center", shortcut: "Ctrl+Alt+E", needs: "selection" },
  { id: "align-middle", label: "Align Middle", icon: "align-middle", shortcut: "Ctrl+Alt+M", needs: "selection" },
  { id: "center-in-document", label: "Center in Document", icon: "center-in-document", needs: "selection" },
  { id: "align-width", label: "Align Width", icon: "align-width", needs: "selection" },
  { id: "align-height", label: "Align Height", icon: "align-height", needs: "selection" },
  { id: "align-size", label: "Align Size", icon: "align-size", needs: "selection" },
  { id: "distribute-horizontal", label: "Distribute Horizontally", icon: "distribute-horizontal", needs: "selection" },
  { id: "distribute-vertical", label: "Distribute Vertically", icon: "distribute-vertical", needs: "selection" },
  { id: "flip-horizontal", label: "Flip Horizontal", icon: "flip-horizontal", shortcut: "Ctrl+Alt+H", needs: "selection" },
  { id: "flip-vertical", label: "Flip Vertical", icon: "flip-vertical", shortcut: "Ctrl+Alt+V", needs: "selection" },

  { id: "page-scales", label: "Set Scale", icon: "page-scales", needs: "doc" },
  { id: "color-processing", label: "Color Processing", icon: "palette", needs: "doc" },
  { id: "compare", label: "Compare Documents", icon: "compare" },
  { id: "overlay", label: "Overlay Pages", icon: "layers" },
  { id: "flatten", label: "Flatten All Markups", icon: "flatten", needs: "doc" },
  { id: "unflatten", label: "Unflatten Markups", icon: "unflatten", needs: "doc" },
  { id: "apply-redactions", label: "Apply Redactions", icon: "redact", needs: "doc" },
  { id: "automark", label: "AutoMark Page Labels", icon: "bookmark", needs: "doc" },
  { id: "batch-link", label: "Batch Link", icon: "hyperlink", needs: "doc" },
  { id: "optimize", label: "Optimize / Split / Deskew", icon: "gear", needs: "doc" },
  { id: "security", label: "Security & Signatures", icon: "security", needs: "doc" },
  { id: "macros", label: "Scripts & Automation", icon: "macros" },
  { id: "import-hatch", label: "Import Hatch Patterns (.pat)", icon: "hatch" },
  { id: "export-csv", label: "Export Markups List — CSV", icon: "export-csv", needs: "doc" },
  { id: "export-xml", label: "Export Markups List — XML", icon: "export-xml", needs: "doc" },
  { id: "export-json", label: "Export Markups List — JSON", icon: "export-json", needs: "doc" },
  { id: "export-xlsx", label: "Export Takeoff — Excel (.xlsx)", icon: "export-csv", needs: "doc" },
  { id: "export-pdf-summary", label: "PDF Markup Summary Report", icon: "doc-properties", needs: "doc" },
  { id: "quantity-link", label: "Excel Quantity Link", icon: "table", needs: "doc" },
  { id: "customize-toolbars", label: "Customize Toolbars", icon: "customize" },
];

export const COMMAND_BY_ID: Record<string, CommandDef> = Object.fromEntries(COMMANDS.map((c) => [c.id, c]));

/**
 * The icon a docked panel is known by: its sidebar tab and the toolbar button
 * that opens it both draw this one, read off the panel's own command. The rail
 * used to carry emoji of its own beside these, so one panel was two different
 * pictures depending on where you looked — and the Measure button borrowed the
 * Length *tool's* icon, so it looked like it would start measuring.
 */
export function panelIcon(panel: SidebarPanel): string {
  const id: CommandId = `panel-${panel}`;
  return COMMAND_BY_ID[id].icon;
}

/** How the builder's palette lists the commands. */
export const COMMAND_GROUPS: { group: string; ids: CommandId[] }[] = [
  { group: "File", ids: ["new-pdf", "open", "save", "save-as", "export-flat", "print", "close-tab", "combine", "batch", "slipsheet", "doc-properties"] },
  { group: "Edit", ids: ["undo", "redo", "cut", "copy", "paste", "paste-in-place", "paste-to-pages", "duplicate", "delete", "select-all", "preferences", "profiles"] },
  { group: "Zoom & Pages", ids: ["zoom-in", "zoom-out", "fit-page", "fit-width", "zoom-100", "first-page", "prev-page", "next-page", "last-page"] },
  { group: "Layout & Splits", ids: ["view-single", "view-continuous", "view-facing", "split-vertical", "split-horizontal", "split-swap", "split-equal", "split-none", "sync-document", "sync-page"] },
  { group: "Panels", ids: ["panel-thumbnails", "panel-bookmarks", "panel-flags", "panel-toolchest", "panel-layers", "panel-properties", "panel-scale", "panel-search", "panel-files", "panel-content", "panel-spaces", "panel-sets", "panel-forms", "panel-studio", "panel-agent", "markups-list"] },
  { group: "Flags", ids: ["flag-add", "flag-action", "flag-properties", "flag-delete"] },
  {
    group: "Alignment",
    ids: [
      "align-left",
      "align-top",
      "align-right",
      "align-bottom",
      "align-center",
      "align-middle",
      "center-in-document",
      "align-width",
      "align-height",
      "align-size",
      "distribute-horizontal",
      "distribute-vertical",
      "flip-horizontal",
      "flip-vertical",
    ],
  },
  { group: "Sketch to Scale", ids: ["sketch-line", "sketch-polyline", "sketch-polygon", "sketch-rectangle", "sketch-ellipse", "sketch-dims"] },
  { group: "Document & Output", ids: ["page-scales", "color-processing", "compare", "overlay", "flatten", "unflatten", "apply-redactions", "automark", "batch-link", "optimize", "security", "macros", "import-hatch", "export-csv", "export-xml", "export-json", "export-xlsx", "export-pdf-summary", "quantity-link", "measure-labels", "workspace-dark-mode", "theme-cycle", "customize-toolbars"] },
];

/** The bespoke widget clusters, as the palette lists them. */
export const CONTROL_DEFS: { id: ControlId; label: string; icon: string; hint: string }[] = [
  { id: "pagenav", label: "Page navigator", icon: "pagenav", hint: "Prev / page box / of N / next" },
  { id: "zoom", label: "Zoom picker", icon: "zoom-widget", hint: "Zoom out, percentage picker, zoom in" },
  { id: "props", label: "Properties row", icon: "sliders", hint: "Colour, width, line style, endings, font, opacity" },
  { id: "sketch-scale", label: "Sketch scale & unit", icon: "sketch-scale", hint: "Scale and unit pickers for Sketch to Scale" },
];

export type ToolbarItem =
  | { kind: "tool"; tool: ToolId; label?: string; shortcut?: string }
  | { kind: "command"; command: CommandId }
  | { kind: "control"; control: ControlId }
  | { kind: "sep" };

export interface ToolbarDef {
  id: string;
  label: string;
  items: ToolbarItem[];
}

const tool = (t: ToolId, label: string, shortcut?: string): ToolbarItem => ({ kind: "tool", tool: t, label, shortcut });
const cmd = (command: CommandId): ToolbarItem => ({ kind: "command", command });

/**
 * The built-in bars, in the order they appear. Splitting the old single row at
 * its existing separators means the default layout is exactly what it was
 * before any of this was configurable.
 */
export const BUILTIN_TOOLBARS: ToolbarDef[] = [
  { id: "file", label: "File", items: [cmd("open"), cmd("save"), cmd("print")] },
  { id: "edit", label: "Edit", items: [cmd("undo"), cmd("redo")] },
  // Page navigation and zoom live in the status bar now (`StatusBar`'s PageNav
  // and ZoomControl); the `pagenav`/`zoom` controls stay available for a
  // custom bar.
  {
    id: "select",
    label: "Select & Pan",
    items: [
      tool("select", "Select — drag empty page to pan, right-drag to box-select", "V / Esc"),
      tool("text-select", "Select text — drag over the page's own text to copy it", "Shift+V"),
      tool("lasso", "Lasso select"),
      tool("pan", "Pan", "Space"),
    ],
  },
  {
    id: "draw",
    label: "Drawing",
    items: [
      tool("pen", "Pen — draw freehand, hold the mouse down", "F"),
      tool("highlighter", "Highlighter — freehand, broad and translucent", "Shift+F"),
      tool("line", "Line", "L"),
      tool("polyline", "Polyline", "P"),
      tool("polygon", "Polygon"),
      tool("rectangle", "Rectangle", "R"),
      tool("ellipse", "Ellipse"),
      tool("cloud", "Cloud — drag a box or click points to trace a polygon", "C"),
      tool("dimension", "Dimension"),
      tool("leader", "Leader line"),
    ],
  },
  {
    id: "annotate",
    label: "Annotate",
    items: [
      tool("textbox", "Text box", "T"),
      tool("callout", "Callout", "Q"),
      tool("note", "Note", "N"),
      tool("highlight", "Highlight", "H"),
      tool("underline", "Underline", "U"),
      tool("strikeout", "Strikethrough"),
      tool("stamp", "Stamp (Last Used)", "S"),
      tool("image", "Image"),
      tool("eraser", "Eraser", "E"),
    ],
  },
  {
    id: "flags",
    label: "Flags",
    items: [
      tool("flag", "Flag — place a linked flag on the PDF", "Alt+F"),
      cmd("flag-add"),
      cmd("flag-action"),
      cmd("flag-properties"),
      cmd("flag-delete"),
      cmd("panel-flags"),
    ],
  },
  {
    id: "content",
    label: "Page Content",
    items: [
      tool("snapshot", "Snapshot — drag a box or click points to trace a polygon, then Ctrl+V to paste", "G"),
      tool("cut-content", "Cut Content — capture a region and remove it from the page", "Shift+X"),
      tool("erase-content", "Erase Content — permanently remove page content in a region", "Shift+E"),
    ],
  },
  { id: "measure", label: "Measure", items: [cmd("panel-scale")] },
  {
    id: "sketch",
    label: "Sketch to Scale",
    items: [
      cmd("sketch-line"),
      cmd("sketch-polyline"),
      cmd("sketch-polygon"),
      cmd("sketch-rectangle"),
      cmd("sketch-ellipse"),
      cmd("sketch-dims"),
      { kind: "control", control: "sketch-scale" },
    ],
  },
  {
    id: "alignment",
    label: "Alignment",
    items: [
      cmd("align-left"),
      cmd("align-top"),
      cmd("align-right"),
      cmd("align-bottom"),
      cmd("align-center"),
      cmd("align-middle"),
      cmd("center-in-document"),
      { kind: "sep" },
      cmd("align-width"),
      cmd("align-height"),
      cmd("align-size"),
      { kind: "sep" },
      cmd("distribute-horizontal"),
      cmd("distribute-vertical"),
      { kind: "sep" },
      cmd("flip-horizontal"),
      cmd("flip-vertical"),
    ],
  },
  {
    id: "properties",
    label: "Properties",
    items: [
      tool("match-props", "Format Painter — copy formatting from one markup to others (Alt+click to pick up another)", "Ctrl+Shift+C"),
      { kind: "control", control: "props" },
    ],
  },
];

export const BUILTIN_TOOLBAR_IDS = BUILTIN_TOOLBARS.map((t) => t.id);

/**
 * Every tool the program has, grouped the way the builder lists them. The
 * measurement tools are here although no built-in bar carries them — they live
 * in the Measure panel, and putting one on a toolbar of your own is exactly the
 * sort of thing this feature is for.
 *
 * `place` is deliberately absent: it is the internal state of stamping a tool
 * chest preset, not something anyone can pick.
 */
export const TOOL_PALETTE: { group: string; tools: { tool: ToolId; label: string }[] }[] = [
  {
    group: "Select & Pan",
    tools: [
      { tool: "select", label: "Select" },
      { tool: "text-select", label: "Select text" },
      { tool: "lasso", label: "Lasso select" },
      { tool: "pan", label: "Pan" },
    ],
  },
  {
    group: "Drawing",
    tools: [
      { tool: "pen", label: "Pen" },
      { tool: "highlighter", label: "Highlighter" },
      { tool: "line", label: "Line" },
      { tool: "polyline", label: "Polyline" },
      { tool: "polygon", label: "Polygon" },
      { tool: "rectangle", label: "Rectangle" },
      { tool: "ellipse", label: "Ellipse" },
      { tool: "cloud", label: "Cloud" },
      { tool: "cloudplus", label: "Cloud+" },
      { tool: "arc", label: "Arc" },
      { tool: "dimension", label: "Dimension" },
      { tool: "leader", label: "Leader line" },
    ],
  },
  {
    group: "Annotate",
    tools: [
      { tool: "textbox", label: "Text box" },
      { tool: "callout", label: "Callout" },
      { tool: "note", label: "Note" },
      { tool: "flag", label: "Flag" },
      { tool: "highlight", label: "Highlight" },
      { tool: "underline", label: "Underline" },
      { tool: "strikeout", label: "Strikethrough" },
      { tool: "squiggly", label: "Squiggly" },
      { tool: "stamp", label: "Stamp" },
      { tool: "image", label: "Image" },
      { tool: "hyperlink", label: "Hyperlink" },
      { tool: "file-attachment", label: "File Attachment" },
      { tool: "legend", label: "Dynamic Legend" },
      { tool: "redact", label: "Mark for Redaction" },
      { tool: "eraser", label: "Eraser" },
      { tool: "match-props", label: "Format Painter" },
    ],
  },
  {
    group: "Measure",
    tools: [
      { tool: "measure-length", label: "Length" },
      { tool: "measure-polylength", label: "Polyline Length" },
      { tool: "measure-area", label: "Area" },
      { tool: "area-cutout", label: "Area Cutout" },
      { tool: "measure-perimeter", label: "Perimeter" },
      { tool: "measure-volume", label: "Volume" },
      { tool: "measure-count", label: "Count" },
      { tool: "measure-angle", label: "Angle" },
      { tool: "measure-radius", label: "Radius" },
      { tool: "dynamic-fill", label: "Dynamic Fill" },
      { tool: "space", label: "Space Zone" },
      { tool: "calibrate", label: "Calibrate Scale" },
      { tool: "viewport", label: "Add Viewport" },
    ],
  },
  {
    group: "Forms",
    tools: [
      { tool: "form-text", label: "Form Text Field" },
      { tool: "form-checkbox", label: "Form Checkbox" },
      { tool: "form-dropdown", label: "Form Dropdown" },
      { tool: "form-signature", label: "Form Signature Field" },
    ],
  },
  {
    group: "Page Content",
    tools: [
      { tool: "snapshot", label: "Snapshot" },
      { tool: "cut-content", label: "Cut Content" },
      { tool: "erase-content", label: "Erase Content" },
    ],
  },
];

/** Flat lookup: tool id → the label the palette gives it. */
export const TOOL_LABELS: Record<string, string> = Object.fromEntries(
  TOOL_PALETTE.flatMap((g) => g.tools.map((t) => [t.tool, t.label])),
);

const KNOWN_TOOLS = new Set<string>(TOOL_PALETTE.flatMap((g) => g.tools.map((t) => t.tool)));
const KNOWN_CONTROLS = new Set<string>(CONTROL_DEFS.map((c) => c.id));

/** The name and icon a builder row shows for any item. */
export function describeItem(it: ToolbarItem): { label: string; icon: string; detail?: string } {
  switch (it.kind) {
    case "tool":
      return { label: TOOL_LABELS[it.tool] ?? it.tool, icon: it.tool, detail: "Tool" };
    case "command": {
      const c = COMMAND_BY_ID[it.command];
      return { label: c?.label ?? it.command, icon: c?.icon ?? "dot", detail: c?.shortcut ?? "Command" };
    }
    case "control": {
      const c = CONTROL_DEFS.find((d) => d.id === it.control);
      return { label: c?.label ?? it.control, icon: c?.icon ?? "dot", detail: c?.hint };
    }
    case "sep":
      return { label: "Separator", icon: "separator", detail: "Divider" };
  }
}

/** A stable key for one item — used for de-duplication and React keys. */
export function itemKey(it: ToolbarItem): string {
  switch (it.kind) {
    case "tool": return `tool:${it.tool}`;
    case "command": return `cmd:${it.command}`;
    case "control": return `ctl:${it.control}`;
    case "sep": return "sep";
  }
}

/** One user-built toolbar: a name and what is on it, in order. */
export interface CustomToolbar {
  id: string;
  name: string;
  items: ToolbarItem[];
}

/**
 * Which bars are showing, what the user has built, and how sections are
 * arranged into rows. Only bars that have been *turned off* are recorded, so a
 * toolbar added in a later version starts on rather than invisible to anyone
 * with saved settings.
 *
 * `rows` stores toolbar section IDs top-to-bottom, left-to-right (e.g.
 * `[["file", "edit", "select"], ["draw", "annotate", "properties"]]`). Absent
 * means the default layout: every built-in bar followed by custom bars on one
 * wrapping row. Any known ID missing from `rows` is appended to the last row
 * when resolved so newly added toolbars never disappear.
 */
export interface ToolbarSettings {
  hidden: string[];
  custom: CustomToolbar[];
  rows?: string[][];
}

export const DEFAULT_TOOLBAR_SETTINGS: ToolbarSettings = { hidden: [], custom: [] };

export function isToolbarVisible(s: ToolbarSettings, id: string): boolean {
  return !s.hidden.includes(id);
}

/** Where a dragged toolbar section will land. */
export type ToolbarDropTarget =
  /** Place inside stored row `row`, immediately before `beforeId` (or at end if null). */
  | { kind: "in-row"; row: number; beforeId: string | null }
  /** Stack onto a brand-new row inserted at stored row index `row` (0 = very top). */
  | { kind: "new-row"; row: number };

/** Every toolbar section ID currently known (built-ins in default order, then custom). */
export function allToolbarIds(s: ToolbarSettings): string[] {
  return [...BUILTIN_TOOLBAR_IDS, ...s.custom.map((c) => c.id)];
}

/** Human-readable name of any built-in or custom toolbar section. */
export function toolbarLabel(s: ToolbarSettings, id: string): string {
  return BUILTIN_TOOLBARS.find((b) => b.id === id)?.label ?? s.custom.find((c) => c.id === id)?.name ?? id;
}

/**
 * Resolve stored `rows` against all currently known toolbar IDs.
 *
 * Unknown/deleted IDs are dropped, duplicates are collapsed (first occurrence
 * wins), empty rows are removed, and any known ID missing from `rows` (such as
 * a newly shipped built-in toolbar or freshly added custom bar) is appended to
 * the last row so nothing is ever silently hidden.
 */
export function resolveToolbarRows(s: ToolbarSettings): string[][] {
  const all = allToolbarIds(s);
  if (!s.rows || s.rows.length === 0) return [all];

  const known = new Set(all);
  const seen = new Set<string>();
  const rows: string[][] = [];
  for (const rawRow of s.rows) {
    const row: string[] = [];
    for (const id of rawRow) {
      if (known.has(id) && !seen.has(id)) {
        seen.add(id);
        row.push(id);
      }
    }
    if (row.length > 0) rows.push(row);
  }
  const missing = all.filter((id) => !seen.has(id));
  if (missing.length > 0) {
    if (rows.length === 0) rows.push(missing);
    else rows[rows.length - 1] = [...rows[rows.length - 1], ...missing];
  }
  return rows.length > 0 ? rows : [all];
}

/** Move toolbar section `id` to `target`, collapsing any row left empty. */
export function moveToolbarInRows(s: ToolbarSettings, id: string, target: ToolbarDropTarget): string[][] {
  const base = resolveToolbarRows(s).map((r) => [...r]);
  let fromRow = -1;
  let fromCol = -1;
  for (let r = 0; r < base.length; r++) {
    const c = base[r].indexOf(id);
    if (c >= 0) {
      fromRow = r;
      fromCol = c;
      break;
    }
  }
  if (fromRow < 0) return base;

  if (target.kind === "new-row") {
    let insertAt = Math.max(0, Math.min(base.length, target.row));
    base[fromRow].splice(fromCol, 1);
    if (base[fromRow].length === 0) {
      base.splice(fromRow, 1);
      if (fromRow < insertAt) insertAt--;
    }
    base.splice(insertAt, 0, [id]);
    return base;
  }

  if (target.beforeId === id) return base;
  const destRowIdx = Math.max(0, Math.min(base.length - 1, target.row));
  const destRow = base[destRowIdx];
  base[fromRow].splice(fromCol, 1);

  if (target.beforeId) {
    const pos = destRow.indexOf(target.beforeId);
    if (pos >= 0) destRow.splice(pos, 0, id);
    else destRow.push(id);
  } else {
    destRow.push(id);
  }

  if (base[fromRow].length === 0) {
    base.splice(fromRow, 1);
  }
  return base;
}

export function rowsEqual(a: readonly string[][], b: readonly string[][]): boolean {
  return a.length === b.length && a.every((row, i) => row.length === b[i].length && row.every((id, j) => id === b[i][j]));
}

/**
 * Whether applying `target` actually changes the layout (filtered to
 * `visibleIds` when supplied, so a drop next to an identical visible position
 * does not flash a misleading caret).
 */
export function toolbarMoveChangesLayout(
  s: ToolbarSettings,
  id: string,
  target: ToolbarDropTarget,
  visibleIds?: ReadonlySet<string>,
): boolean {
  const before = resolveToolbarRows(s);
  const after = moveToolbarInRows(s, id, target);
  if (!visibleIds) return !rowsEqual(before, after);
  const vis = (rows: string[][]) => rows.map((r) => r.filter((x) => visibleIds.has(x))).filter((r) => r.length > 0);
  return !rowsEqual(vis(before), vis(after));
}

/**
 * Drop anything unrecognised — an item from a newer version, or junk — and lift
 * the pre-1.0 shape, where a custom bar was `{ tools: ToolId[] }` because tool
 * buttons were the only thing one could hold.
 */
export function sanitizeToolbarItems(v: unknown): ToolbarItem[] {
  if (!Array.isArray(v)) return [];
  const out: ToolbarItem[] = [];
  for (const raw of v) {
    // The legacy shape: a bare tool id.
    if (typeof raw === "string") {
      if (KNOWN_TOOLS.has(raw)) out.push({ kind: "tool", tool: raw as ToolId });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const it = raw as Partial<ToolbarItem> & Record<string, unknown>;
    if (it.kind === "tool" && typeof it.tool === "string" && KNOWN_TOOLS.has(it.tool)) {
      out.push({ kind: "tool", tool: it.tool as ToolId });
    } else if (it.kind === "command" && typeof it.command === "string" && COMMAND_BY_ID[it.command]) {
      out.push({ kind: "command", command: it.command as CommandId });
    } else if (it.kind === "control" && typeof it.control === "string" && KNOWN_CONTROLS.has(it.control)) {
      out.push({ kind: "control", control: it.control as ControlId });
    } else if (it.kind === "sep") {
      out.push({ kind: "sep" });
    }
  }
  return out;
}

export function sanitizeToolbarSettings(v: unknown): ToolbarSettings {
  const raw = (v ?? {}) as { hidden?: unknown; custom?: unknown; rows?: unknown };
  const custom = Array.isArray(raw.custom)
    ? raw.custom
        .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
        .filter((c) => typeof c.id === "string" && typeof c.name === "string")
        .map((c) => ({
          id: c.id as string,
          name: c.name as string,
          // `items` is the current shape; `tools` is what settings written
          // before custom bars could hold anything but tools carry.
          items: sanitizeToolbarItems(c.items ?? c.tools),
        }))
    : [];
  let rows: string[][] | undefined;
  if (Array.isArray(raw.rows)) {
    const seen = new Set<string>();
    const cleaned: string[][] = [];
    for (const r of raw.rows) {
      if (!Array.isArray(r)) continue;
      const row: string[] = [];
      for (const id of r) {
        if (typeof id === "string" && !seen.has(id)) {
          seen.add(id);
          row.push(id);
        }
      }
      if (row.length > 0) cleaned.push(row);
    }
    if (cleaned.length > 0) rows = cleaned;
  }
  return {
    hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((h): h is string => typeof h === "string") : [],
    custom,
    ...(rows ? { rows } : {}),
  };
}
