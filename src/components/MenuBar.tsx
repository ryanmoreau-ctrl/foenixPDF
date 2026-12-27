import React, { useEffect, useRef, useState } from "react";
import { MAX_PANES, useAppStore } from "../store/appStore";
import { docRegistry, docSource, useDocStore } from "../store/docStore";
import {
  applyDocumentRedactions,
  closeDocumentInteractive,
  convertFilesInteractive,
  createDynamicLegendOnPage,
  exportMarkupsList,
  flipSelection,
  importPatFile,
  openFilesInteractive,
  printActiveDocument,
  saveActiveDocument,
} from "../core/actions";
import { arrangeCapabilities } from "../core/arrange";
import { navigateDelta } from "./Viewport";
import { removeOcr } from "../core/ocr";
import { pasteFromOs } from "../core/clipboard";
import { BUILTIN_TOOLBARS, DELETE_SHORTCUT, isToolbarVisible } from "../core/toolbars";
import { askText, showAlert } from "../core/ask";
import { flattenAllInteractive } from "../core/flatten";
import { deletePages, keepUserBookmarks, pageMapOf, repageScales } from "./panels/Thumbnails";
import { repageFlags, repageGuides, repageSpaces } from "../core/repage";
import { ALT_KEY, canGroupSelection, canUngroupSelection } from "../core/groups";
import { openSetScaleDialog, startPageCalibration } from "./SetScaleDialog";
import { SKETCH_TOOLS, sketchDimsTarget } from "../core/sketch";
import { addUnlinkedFlag } from "../core/flagActions";
import { allStampTemplates, importStampFile, resolveLastStamp, stampHasDynamicTokens } from "../core/stamps";

/**
 * What each page operation asks for. These used to be one nested ternary inside
 * a `window.prompt` call, which the platform never drew — so the operations
 * were unreachable rather than merely terse.
 */
const PAGE_OP_TITLES: Record<string, string> = {
  insert: "Insert blank pages",
  delete: "Delete pages",
  extract: "Extract pages",
  rotate: "Rotate pages",
  crop: "Crop pages",
};

const PAGE_OP_PROMPTS: Record<string, { message: string; hint: string; initial: string }> = {
  insert: { message: "Insert after which page, and how many?", hint: 'Two numbers: "afterPage,count" — 1,1 puts one blank page after page 1.', initial: "1,1" },
  delete: { message: "Which pages to delete?", hint: 'A list like 1-3,5, or "all".', initial: "" },
  extract: { message: "Which pages to extract into a new document?", hint: 'A list like 1-3,5, or "all".', initial: "" },
  rotate: { message: "Which pages, and by how much?", hint: 'Pages then angle: "1-3,90". Angle is degrees clockwise — 90, 180 or 270.', initial: "all,90" },
  crop: { message: "Which pages, and how big a margin?", hint: 'Pages then margin in points: "all,36" trims half an inch off every side.', initial: "all,36" },
};

/** The Help → Keyboard Shortcuts text. */
const SHORTCUTS = `Ctrl+N New PDF · Ctrl+O Open · Ctrl+S Save · Ctrl+P Print
Ctrl+Z Undo · Ctrl+Shift+Z Redo
Ctrl+C/X/V Cut/Copy/Paste · Ctrl+D Duplicate
Ctrl+G Group · Ctrl+Shift+G Ungroup · Tab / ${ALT_KEY}+click Select inside group
Ctrl+Shift+[ Send to Back · Ctrl+Shift+] Bring to Front · Ctrl+[ / Ctrl+] Backward / Forward
Ctrl+Alt+L/T/R/B/E/M Align Left/Top/Right/Bottom/Center/Middle (to primary)
Ctrl+Alt+H / Ctrl+Alt+V (or Alt+Shift+H/V) Flip Horizontal / Vertical
Ctrl+A Select all on page · Ctrl+F Search
Ctrl+Shift+F Fit text box / callout to its text
Shift+F3 Change case: ALL CAPS → lowercase → Sentence case
Ctrl+wheel Zoom · Space+drag Pan
V Select · F Pen (Shift+F Highlighter) · Alt+F Flag · L Line · R Rectangle
P Polyline · T Text · Q Callout · N Note · H Highlight · S Stamp (Last Used) · A Area
Del Delete · Esc Deselect/cancel · Arrows Nudge

Polygon/polyline tools: click to add points, click the start
point / double-click / Enter to finish, Esc to cancel.
Area / Volume / Cloud tools: click & drag for a rectangle, or click & release to place polygon points.
Shift+click an edge: add node · Shift+right-click a node: remove it.
Hold Shift while drawing or dragging to lock to horizontal/vertical
(box tools draw a square); Alt bypasses snapping.
Sketch to Scale toolbar: pick a sketch tool, click a start point, then
type exact dimensions and press Enter to draw to scale.`;

/** View state of the focused split, which the zoom items act on. */
function activeView(app: ReturnType<typeof useAppStore.getState>) {
  return app.panes[app.activePane] ?? { zoom: 1 };
}

interface MenuDef {
  label: string;
  items: MenuItem[];
}
type MenuItem = { label: string; shortcut?: string; disabled?: boolean; checked?: boolean; action?: () => void; sep?: boolean; submenu?: MenuItem[] };

const MENU_LABELS = ["File", "Edit", "View", "Toolbars", "Tools", "Document", "Help"] as const;

/** In-window menu bar (File / Edit / View / Toolbars / Tools / Document / Help).
 *  Subscribes only to `activeProfile` while closed; dropdown items mount and
 *  subscribe to store state only while a menu is actually open. */
export const MenuBar = React.memo(function MenuBar() {
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const activeProfile = useAppStore((s) => s.activeProfile);

  useEffect(() => {
    if (!openMenu) return;
    const close = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) setOpenMenu(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [openMenu]);

  return (
    <div className="menubar" ref={barRef}>
      <div className="app-brand" title="foenixPDF">
        {/*
          The head crop, not the full bird: the full wingspan is 2.3:1 and turns
          to mush at menu-bar size, while the head stays legible.
        */}
        <img src="/foenix-mark.png" alt="" aria-hidden="true" width={20} height={20} />
        <span>foenixPDF</span>
      </div>
      {MENU_LABELS.map((label) => (
        <div key={label} className="menu-root">
          <button
            className={`menu-label ${openMenu === label ? "open" : ""}`}
            onClick={() => setOpenMenu(openMenu === label ? null : label)}
            onMouseEnter={() => openMenu && setOpenMenu(label)}
          >
            {label}
          </button>
          {openMenu === label && <MenuDropdown label={label} onClose={() => setOpenMenu(null)} />}
        </div>
      ))}
      <div className="menubar-spacer" />
      <ThemeToggle />
      <button className="menu-label profile-chip" title="Active profile" onClick={() => useAppStore.getState().openDialog("profiles")}>
        {activeProfile}
      </button>
    </div>
  );
});

function MenuDropdown({ label, onClose }: { label: string; onClose: () => void }) {
  const app = useAppStore();
  const docStore = useDocStore();
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));

  const hasDoc = !!doc;
  const hasSel = (docStore.selection?.length ?? 0) > 0;
  const canGroup = !!doc && canGroupSelection(doc.markups, docStore.selection);
  const canUngroup = !!doc && canUngroupSelection(doc.markups, docStore.selection);
  const arrangeCaps = doc && hasSel ? arrangeCapabilities(doc.markups, docStore.selection) : null;
  const dimsTarget = doc ? sketchDimsTarget(doc.markups, docStore.selection) : null;

  const menus: MenuDef[] = [
    {
      label: "File",
      items: [
        { label: "New PDF…", shortcut: "Ctrl+N", action: () => app.openDialog("newPdf") },
        { label: "Open…", shortcut: "Ctrl+O", action: () => void openFilesInteractive() },
        { label: "Convert to PDF…", action: () => void convertFilesInteractive() },
        { label: "Close Tab", shortcut: "Ctrl+W", disabled: !hasDoc, action: () => doc && void closeDocumentInteractive(doc.id) },
        { sep: true, label: "" },
        { label: "Save", shortcut: "Ctrl+S", disabled: !hasDoc, action: () => void saveActiveDocument(false) },
        { label: "Save As…", shortcut: "Ctrl+Shift+S", disabled: !hasDoc, action: () => void saveActiveDocument(true) },
        { label: "Export flattened PDF…", disabled: !hasDoc, action: () => void saveActiveDocument(true, true) },
        { sep: true, label: "" },
        { label: "Print…", shortcut: "Ctrl+P", disabled: !hasDoc, action: () => void printActiveDocument() },
        { sep: true, label: "" },
        {
          label: "Export Markups List",
          disabled: !hasDoc,
          submenu: [
            { label: "PDF Summary Report (with thumbnails & links)…", action: () => void exportMarkupsList("pdf") },
            { label: "Excel Takeoff Workbook (.xlsx)…", action: () => void exportMarkupsList("xlsx") },
            { label: "Excel Quantity Link…", action: () => app.openDialog("quantityLink") },
            { sep: true, label: "" },
            { label: "CSV…", action: () => void exportMarkupsList("csv") },
            { label: "XML…", action: () => void exportMarkupsList("xml") },
            { label: "JSON…", action: () => void exportMarkupsList("json") },
          ],
        },
        { label: "Combine PDFs…", action: () => app.openDialog("combine") },
        { label: "Batch processing…", action: () => app.openDialog("batch") },
        { label: "Slip-sheet pages…", disabled: !hasDoc, action: () => app.openDialog("slipsheet") },
        { sep: true, label: "" },
        { label: "Document Properties…", disabled: !hasDoc, action: () => app.openDialog("docProperties") },
      ],
    },
    {
      label: "Edit",
      items: [
        { label: "Undo", shortcut: "Ctrl+Z", disabled: !hasDoc, action: () => doc && docStore.undo(doc.id) },
        { label: "Redo", shortcut: "Ctrl+Shift+Z", disabled: !hasDoc, action: () => doc && docStore.redo(doc.id) },
        { sep: true, label: "" },
        { label: "Cut", shortcut: "Ctrl+X", disabled: !hasSel, action: () => docStore.cutSelection() },
        { label: "Copy", shortcut: "Ctrl+C", disabled: !hasSel, action: () => docStore.copySelection() },
        // A menu click produces no `paste` event, so this asks for the OS
        // clipboard instead — Rust in the desktop app, the async clipboard API
        // in a browser tab — and falls back to the app's own clipboards.
        { label: "Paste", shortcut: "Ctrl+V", disabled: !hasDoc, action: () => void pasteFromOs() },
        { label: "Paste in Place", shortcut: "Ctrl+Shift+V", disabled: !hasDoc, action: () => docStore.pasteInPlace() },
        { label: "Paste to Pages…", disabled: !hasDoc || !docStore.hasClipboard(), action: () => app.openDialog("pasteToPages") },
        { label: "Duplicate", shortcut: "Ctrl+D", disabled: !hasSel, action: () => docStore.duplicateSelection() },
        { label: "Delete", shortcut: DELETE_SHORTCUT, disabled: !hasSel, action: () => doc && docStore.deleteMarkups(doc.id, docStore.selection) },
        { sep: true, label: "" },
        {
          label: "Format Painter",
          shortcut: "Ctrl+Shift+C",
          disabled: !hasDoc,
          checked: app.tool === "match-props",
          action: () => app.setTool(app.tool === "match-props" ? "select" : "match-props"),
        },
        { sep: true, label: "" },
        { label: "Group", shortcut: "Ctrl+G", disabled: !canGroup, action: () => docStore.groupSelection() },
        { label: "Ungroup", shortcut: "Ctrl+Shift+G", disabled: !canUngroup, action: () => docStore.ungroupSelection() },
        {
          label: "Alignment",
          disabled: !hasSel,
          submenu: [
            { label: "Align Left", shortcut: "Ctrl+Alt+L", disabled: !arrangeCaps?.canAlign, action: () => docStore.alignSelection("left") },
            { label: "Align Top", shortcut: "Ctrl+Alt+T", disabled: !arrangeCaps?.canAlign, action: () => docStore.alignSelection("top") },
            { label: "Align Right", shortcut: "Ctrl+Alt+R", disabled: !arrangeCaps?.canAlign, action: () => docStore.alignSelection("right") },
            { label: "Align Bottom", shortcut: "Ctrl+Alt+B", disabled: !arrangeCaps?.canAlign, action: () => docStore.alignSelection("bottom") },
            { label: "Align Center", shortcut: "Ctrl+Alt+E", disabled: !arrangeCaps?.canAlign, action: () => docStore.alignSelection("center") },
            { label: "Align Middle", shortcut: "Ctrl+Alt+M", disabled: !arrangeCaps?.canAlign, action: () => docStore.alignSelection("middle") },
            { label: "Center in Document", disabled: !arrangeCaps?.canCenterInDoc, action: () => docStore.centerSelectionInDocument() },
            { sep: true, label: "" },
            { label: "Align Width", disabled: !arrangeCaps?.canMatchSize, action: () => docStore.matchSelectionSize("width") },
            { label: "Align Height", disabled: !arrangeCaps?.canMatchSize, action: () => docStore.matchSelectionSize("height") },
            { label: "Align Size", disabled: !arrangeCaps?.canMatchSize, action: () => docStore.matchSelectionSize("both") },
            { sep: true, label: "" },
            { label: "Distribute Horizontally", disabled: !arrangeCaps?.canDistribute, action: () => docStore.distributeSelection("horizontal") },
            { label: "Distribute Vertically", disabled: !arrangeCaps?.canDistribute, action: () => docStore.distributeSelection("vertical") },
            { sep: true, label: "" },
            { label: "Flip Horizontal", shortcut: "Ctrl+Alt+H", disabled: !arrangeCaps?.canFlip, action: () => flipSelection("h") },
            { label: "Flip Vertical", shortcut: "Ctrl+Alt+V", disabled: !arrangeCaps?.canFlip, action: () => flipSelection("v") },
          ],
        },
        {
          label: "Order",
          disabled: !hasSel,
          submenu: [
            { label: "Bring to Front", shortcut: "Ctrl+Shift+]", action: () => docStore.reorderSelection("front") },
            { label: "Bring Forward", shortcut: "Ctrl+]", action: () => docStore.reorderSelection("forward") },
            { label: "Send Backward", shortcut: "Ctrl+[", action: () => docStore.reorderSelection("backward") },
            { label: "Send to Back", shortcut: "Ctrl+Shift+[", action: () => docStore.reorderSelection("back") },
          ],
        },
        { sep: true, label: "" },
        { label: "Select All on Page", shortcut: "Ctrl+A", disabled: !hasDoc, action: () => selectAllOnPage() },
        { sep: true, label: "" },
        { label: "Preferences…", action: () => app.openDialog("preferences") },
        { label: "User Profiles…", action: () => app.openDialog("profiles") },
      ],
    },
    {
      label: "View",
      items: [
        { label: "Zoom In", shortcut: "Ctrl++", disabled: !hasDoc, action: () => app.setActiveView({ zoom: Math.min(64, activeView(app).zoom * 1.2), fitMode: "custom" }) },
        { label: "Zoom Out", shortcut: "Ctrl+-", disabled: !hasDoc, action: () => app.setActiveView({ zoom: Math.max(0.01, activeView(app).zoom / 1.2), fitMode: "custom" }) },
        { label: "Fit Page", shortcut: "Ctrl+0", disabled: !hasDoc, action: () => app.setActiveView({ fitMode: "fit-page" }) },
        { label: "Fit Width", shortcut: "Ctrl+9", disabled: !hasDoc, action: () => app.setActiveView({ fitMode: "fit-width" }) },
        { sep: true, label: "" },
        { label: "Single Page", checked: doc?.viewMode === "single", disabled: !hasDoc, action: () => doc && docStore.updateDoc(doc.id, { viewMode: "single" }) },
        { label: "Continuous", checked: doc?.viewMode === "continuous", disabled: !hasDoc, action: () => doc && docStore.updateDoc(doc.id, { viewMode: "continuous" }) },
        { label: "Facing", checked: doc?.viewMode === "facing", disabled: !hasDoc, action: () => doc && docStore.updateDoc(doc.id, { viewMode: "facing" }) },
        { sep: true, label: "" },
        { label: "Split Vertical", shortcut: "Ctrl+2", disabled: !hasDoc || app.panes.length >= MAX_PANES, action: () => app.splitPane("vertical") },
        { label: "Split Horizontal", shortcut: "Ctrl+H", disabled: !hasDoc || app.panes.length >= MAX_PANES, action: () => app.splitPane("horizontal") },
        { label: "Swap Split Direction", shortcut: "Ctrl+I", disabled: app.panes.length < 2, action: () => app.swapPaneAxis() },
        { label: "Equalize Splits", shortcut: "Shift+F12", disabled: app.panes.length < 2, action: () => app.equalizePanes() },
        { label: "Unsplit", shortcut: "Ctrl+Shift+2", disabled: app.panes.length < 2, action: () => app.unsplitPane() },
        { label: "Synchronize Document", checked: app.syncMode === "document", disabled: app.panes.length < 2, action: () => app.setSyncMode(app.syncMode === "document" ? "off" : "document") },
        { label: "Synchronize Page", checked: app.syncMode === "page", disabled: app.panes.length < 2, action: () => app.setSyncMode(app.syncMode === "page" ? "off" : "page") },
        { sep: true, label: "" },
        { label: "Next Page", shortcut: "PgDn", disabled: !hasDoc, action: () => navigateDelta(1) },
        { label: "Previous Page", shortcut: "PgUp", disabled: !hasDoc, action: () => navigateDelta(-1) },
        { sep: true, label: "" },
        { label: "Measurement Labels", checked: app.measureLabelsVisible, action: () => app.toggleMeasureLabels() },
        { label: "Show Grid", checked: !!app.preferences.showGrid, action: () => app.setPreferences({ showGrid: !app.preferences.showGrid }) },
        { label: "Snap to Grid", checked: !!app.preferences.snapToGrid, action: () => app.setPreferences({ snapToGrid: !app.preferences.snapToGrid }) },
        { label: "Rulers & Guides", shortcut: "Ctrl+R", checked: !!app.preferences.showRulers, action: () => app.setPreferences({ showRulers: !app.preferences.showRulers }) },
        { label: "Page Dimmer", checked: !!app.preferences.pageDimmer, action: () => app.setPreferences({ pageDimmer: !app.preferences.pageDimmer }) },
        {
          label: "Workspace Dark Mode",
          shortcut: "Ctrl+3",
          checked: !!app.preferences.workspaceDarkMode,
          action: () => {
            const next = !app.preferences.workspaceDarkMode;
            app.setPreferences({ workspaceDarkMode: next });
            app.setStatus(next ? "Workspace Dark Mode on — printing & saving unchanged" : "Workspace Dark Mode off (normal light paper)");
          },
        },
        { label: "Disable Line Weights", shortcut: "Ctrl+5", checked: !!app.preferences.disableLineWeights, action: () => app.setPreferences({ disableLineWeights: !app.preferences.disableLineWeights }) },
        { label: "Thumbnails Panel", shortcut: "Alt+T", checked: app.leftPanel === "thumbnails" || app.rightPanel === "thumbnails", action: () => app.setSidebar(!(app.leftPanel === "thumbnails" || app.rightPanel === "thumbnails"), "thumbnails") },
        { label: "Measure, Scale & Sketch Panel", checked: app.leftPanel === "scale" || app.rightPanel === "scale", action: () => app.setSidebar(!(app.leftPanel === "scale" || app.rightPanel === "scale"), "scale") },
        { label: "Flags Panel", checked: app.leftPanel === "flags" || app.rightPanel === "flags", action: () => app.setSidebar(!(app.leftPanel === "flags" || app.rightPanel === "flags"), "flags") },
        { sep: true, label: "" },
        {
          label: "Interface Theme",
          submenu: [
            { label: "Light", checked: app.preferences.theme === "light", action: () => app.setPreferences({ theme: "light" }) },
            { label: "Dark", checked: app.preferences.theme === "dark", action: () => app.setPreferences({ theme: "dark" }) },
            { label: "High Contrast", checked: app.preferences.theme === "contrast", action: () => app.setPreferences({ theme: "contrast" }) },
          ],
        },
        {
          label: app.leftPanel || app.rightPanel ? "Hide Sidebars" : "Show Sidebar",
          action: () => {
            if (app.leftPanel || app.rightPanel) {
              app.setSidePanel("left", null);
              app.setSidePanel("right", null);
            } else {
              app.setSidebar(true, app.sidebarPanel);
            }
          },
        },
      ],
    },
    {
      label: "Toolbars",
      items: [
        // Every bar the row can show, each a checkmark. Custom ones follow the
        // built-ins, in the order they appear on screen.
        ...BUILTIN_TOOLBARS.map((t) => ({
          label: t.label,
          checked: isToolbarVisible(app.toolbars, t.id),
          action: () => app.setToolbarVisible(t.id, !isToolbarVisible(app.toolbars, t.id)),
        })),
        { sep: true, label: "" },
        ...(app.toolbars.custom.length
          ? app.toolbars.custom.map((c) => ({
              label: c.items.length ? c.name : `${c.name} (empty)`,
              checked: isToolbarVisible(app.toolbars, c.id),
              action: () => app.setToolbarVisible(c.id, !isToolbarVisible(app.toolbars, c.id)),
            }))
          : [{ label: "No custom toolbars yet", disabled: true }]),
        { sep: true, label: "" },
        // Naming happens in the builder, not in a `window.prompt`: WKWebView
        // never implements the JavaScript prompt panel, so on macOS the prompt
        // returned null and this menu item did nothing at all.
        { label: "New Custom Toolbar…", action: () => app.openDialog("toolbars", { create: true }) },
        { label: "Customize Toolbars…", action: () => app.openDialog("toolbars") },
        { label: "Show All Toolbars", disabled: app.toolbars.hidden.length === 0, action: () => app.resetToolbars() },
        { label: "Reset Toolbar Layout", disabled: !app.toolbars.rows, action: () => app.resetToolbarLayout() },
      ],
    },
    {
      label: "Tools",
      items: [
        {
          label: "Measure",
          disabled: !hasDoc,
          submenu: [
            { label: "Set Scale…", action: () => openSetScaleDialog() },
            { label: "Calibrate…", action: () => startPageCalibration() },
            { label: "Add Viewport", action: () => app.setTool("viewport") },
            { sep: true, label: "" },
            { label: "Length", shortcut: "M", action: () => app.setTool("measure-length") },
            { label: "Polyline Length", action: () => app.setTool("measure-polylength") },
            { label: "Area", shortcut: "A", action: () => app.setTool("measure-area") },
            { label: "Area Cutout", action: () => app.setTool("area-cutout") },
            { label: "Perimeter", action: () => app.setTool("measure-perimeter") },
            { label: "Volume", action: () => app.setTool("measure-volume") },
            { label: "Count (Grouped)", action: () => app.setTool("measure-count") },
            { label: "Angle", action: () => app.setTool("measure-angle") },
            { label: "Radius", action: () => app.setTool("measure-radius") },
            { label: "Dynamic Fill", action: () => app.setTool("dynamic-fill") },
            { sep: true, label: "" },
            { label: "Draw Space Zone", action: () => app.setTool("space") },
            { label: "Create Dynamic Legend", action: () => createDynamicLegendOnPage({ scope: "page" }) },
          ],
        },
        {
          label: "Stamp",
          submenu: (() => {
            const allStamps = allStampTemplates(app.customStamps);
            const last = resolveLastStamp(app.customStamps, app.lastStampId, app.pendingStampTemplate, app.pendingStamp);
            return [
              {
                label: `Last Stamp Used (${last.name})`,
                shortcut: "S",
                disabled: !hasDoc,
                action: () => app.armLastStamp(),
              },
              { sep: true, label: "" },
              ...allStamps.slice(0, 22).map((t) => ({
                label: `${stampHasDynamicTokens(t) ? "⚡ " : ""}${t.name}`,
                disabled: !hasDoc,
                checked: app.tool === "stamp" && last.id === t.id,
                action: () => app.armStampTemplate(t),
              })),
              { sep: true, label: "" },
              { label: "Create Stamp…", action: () => app.openDialog("createStamp") },
              { label: "Edit / Manage Stamps…", action: () => app.openDialog("stampPicker") },
              {
                label: "Import Stamp (.pdf / Image)…",
                action: () => {
                  const input = document.createElement("input");
                  input.type = "file";
                  input.multiple = true;
                  input.accept = "application/pdf,.pdf,image/png,image/jpeg,image/webp";
                  input.onchange = async () => {
                    const files = Array.from(input.files ?? []);
                    let imported = null;
                    let count = 0;
                    for (const f of files) {
                      const tpl = await importStampFile(f);
                      if (tpl) {
                        app.addCustomStamp(tpl);
                        imported = tpl;
                        count++;
                      }
                    }
                    if (count > 0 && imported) {
                      if (hasDoc) app.armStampTemplate(imported);
                      app.setStatus(`Imported ${count} stamp${count === 1 ? "" : "s"}`);
                    }
                  };
                  input.click();
                },
              },
            ];
          })(),
        },
        {
          label: "Markup & Review",
          disabled: !hasDoc,
          submenu: [
            { label: "Cloud+ (Cloud + Callout)", action: () => app.setTool("cloudplus") },
            { label: "Witness-Line Dimension", action: () => app.setTool("dimension") },
            { label: "Stamps (Edit & Manage)…", shortcut: "S", action: () => app.openDialog("stampPicker") },
            { label: "Hyperlink", action: () => app.setTool("hyperlink") },
            { label: "Flag (Linked)", shortcut: "Alt+F", action: () => app.setTool("flag") },
            { label: "Add Unlinked Flag", action: () => addUnlinkedFlag() },
            { label: "File Attachment", action: () => app.setTool("file-attachment") },
            { label: "Dynamic Legend Box", action: () => app.setTool("legend") },
            { sep: true, label: "" },
            { label: "Mark for Redaction", action: () => app.setTool("redact") },
            { label: "Apply All Redactions…", action: () => void applyDocumentRedactions() },
          ],
        },
        {
          label: "Sketch to Scale",
          disabled: !hasDoc,
          submenu: [
            ...SKETCH_TOOLS.map((t) => ({
              label: t.label,
              checked: app.sketchMode && app.tool === t.id,
              action: () => app.selectSketchTool(t.id),
            })),
            { sep: true, label: "" },
            {
              label: "Edit Dimensions…",
              disabled: !dimsTarget,
              action: () => dimsTarget && app.openDialog("sketchDims", { markupId: dimsTarget.id }),
            },
          ],
        },
        { label: "Set Page Scale…", disabled: !hasDoc, action: () => openSetScaleDialog() },
        { label: "Measure, Scale & Sketch…", disabled: !hasDoc, action: () => app.setSidebar(true, "scale") },
        { label: "Import Hatch Patterns (.pat)…", action: () => importPatFile() },
        { sep: true, label: "" },
        { label: "OCR Document (Multi-Language)…", disabled: !hasDoc, action: () => app.openDialog("ocr") },
        {
          label: "Remove OCR Text",
          disabled: !hasDoc,
          action: () => {
            if (!doc) return;
            void removeOcr(doc).then(
              (n) => app.setStatus(n ? `OCR text removed from ${n} page${n === 1 ? "" : "s"} — Ctrl+Z undoes it` : "No OCR text from foenixPDF in this document"),
              (e) => void showAlert("Removing OCR text failed", String(e)),
            );
          },
        },
        { label: "Compare Documents…", action: () => app.openDialog("compare") },
        { label: "Overlay Pages…", action: () => app.openDialog("overlay") },
        { label: "AutoMark Page Labels & Bookmarks…", disabled: !hasDoc, action: () => app.openDialog("automark") },
        { label: "Batch Link (Auto-Hyperlink)…", disabled: !hasDoc, action: () => app.openDialog("batchLink") },
        { label: "Scripts, Macros & Local API…", action: () => app.openDialog("macros") },
        { sep: true, label: "" },
        { label: "Tool Chest", action: () => app.setSidebar(true, "toolchest") },
        { label: "Flags Panel", action: () => app.setSidebar(true, "flags") },
        { label: "Spaces Panel", action: () => app.setSidebar(true, "spaces") },
        { label: "Drawing Sets Panel", action: () => app.setSidebar(true, "sets") },
        { label: "Forms, Signatures & 3D Panel", action: () => app.setSidebar(true, "forms") },
        { label: "Studio Collaboration Panel", action: () => app.setSidebar(true, "studio") },
        { label: "AI Agent Panel", action: () => app.setSidebar(true, "agent") },
        { label: "Markups List", shortcut: "Ctrl+M", action: () => app.setMarkupsOpen(true) },
        { label: "Search & VisualSearch", shortcut: "Ctrl+F", action: () => app.setSidebar(true, "search") },
        { sep: true, label: "" },
        {
          label: "Reuse Tools",
          checked: !!app.preferences.reuseTools,
          action: () => {
            const next = !app.preferences.reuseTools;
            app.setPreferences({ reuseTools: next });
            app.setStatus(
              next
                ? "Reuse Tools on — tools stay armed for repeated placement (Esc to exit)"
                : "Reuse Tools off — tools return to Select after one use",
            );
          },
        },
      ],
    },
    {
      label: "Document",
      items: [
        { label: "Insert Blank Page…", disabled: !hasDoc, action: () => void pageOpDialog("insert") },
        { label: "Delete Pages…", disabled: !hasDoc, action: () => void pageOpDialog("delete") },
        { label: "Extract Pages…", disabled: !hasDoc, action: () => void pageOpDialog("extract") },
        { label: "Rotate Pages…", disabled: !hasDoc, action: () => void pageOpDialog("rotate") },
        { label: "Crop Pages…", disabled: !hasDoc, action: () => void pageOpDialog("crop") },
        { label: "Number Pages…", disabled: !hasDoc, action: () => app.openDialog("numberPages") },
        { sep: true, label: "" },
        { label: "Headers & Footers…", disabled: !hasDoc, action: () => app.openDialog("headerFooter") },
        { label: "Color Processing…", disabled: !hasDoc, action: () => app.openDialog("colorProcessing") },
        { label: "Optimize / Split / Resize / Deskew / PDF/A…", disabled: !hasDoc, action: () => app.openDialog("optimize") },
        { sep: true, label: "" },
        { label: "Security & Passwords…", disabled: !hasDoc, action: () => app.openDialog("security", { tab: "encrypt" }) },
        { label: "Digital Signatures (Sign & Seal)…", disabled: !hasDoc, action: () => app.openDialog("security", { tab: "sign" }) },
        { label: "Interactive Forms…", disabled: !hasDoc, action: () => app.setSidebar(true, "forms") },
        { label: "Apply All Redactions…", disabled: !hasDoc || !doc?.markups.some((m) => m.type === "redact"), action: () => void applyDocumentRedactions() },
        { sep: true, label: "" },
        // In place and undoable — the export is File → Export flattened PDF
        { label: "Flatten All Markups…", disabled: !hasDoc || !doc?.markups.length, action: () => void flattenAllInteractive() },
        { label: "Unflatten Markups…", disabled: !hasDoc, action: () => app.openDialog("unflatten") },
        { sep: true, label: "" },
        { label: "Document Properties…", disabled: !hasDoc, action: () => app.openDialog("docProperties") },
      ],
    },
    {
      label: "Help",
      items: [
        {
          label: "Keyboard Shortcuts",
          action: () => void showAlert("Keyboard shortcuts", SHORTCUTS),
        },
        { label: "About foenixPDF", action: () => app.openDialog("about") },
      ],
    },
  ];

  function selectAllOnPage() {
    if (!doc) return;
    docStore.setSelection(doc.markups.filter((m) => m.page === doc.currentPage).map((m) => m.id));
  }

  async function pageOpDialog(kind: string) {
    if (!doc) return;
    const reg = docRegistry.get(doc.id);
    if (!reg) return;
    const { pageOp } = await import("../core/commands");
    const ask = PAGE_OP_PROMPTS[kind] ?? {
      message: `Which pages to ${kind}?`,
      hint: `A list like 1-3,5, or "all".`,
      initial: "all",
    };
    const spec = await askText({
      title: PAGE_OP_TITLES[kind] ?? "Page operation",
      message: ask.message,
      initial: ask.initial,
      hint: `${ask.hint} This document has ${doc.numPages} page${doc.numPages === 1 ? "" : "s"}.`,
      confirmLabel: "Apply",
    });
    if (!spec) return;
    const parsePages = (s: string): number[] => {
      if (s.trim().toLowerCase() === "all") return Array.from({ length: doc.numPages }, (_, i) => i);
      const out: number[] = [];
      for (const part of s.split(",")) {
        const m = part.trim().match(/^(\d+)(?:-(\d+))?$/);
        if (m) {
          const a = parseInt(m[1], 10) - 1;
          const b = m[2] ? parseInt(m[2], 10) - 1 : a;
          for (let i = a; i <= b && i < doc.numPages; i++) out.push(i);
        }
      }
      return out;
    };
    try {
      app.setStatus("Processing…");
      if (kind === "insert") {
        const [after, count] = spec.split(",").map((x) => parseInt(x.trim(), 10));
        const first = doc.pageSizes[0];
        const at = (after || 1) - 1;
        const n = count || 1;
        const bytes = await pageOp(docSource(doc), { kind: "insertBlank", at, count: n, width: first.w, height: first.h });
        // the blanks land after page `at`: every sheet past it, and its markups
        // and scale with it, moves down by `n`
        await reopen(bytes, (p) => (p > at ? p + n : p));
      } else if (kind === "delete") {
        // The thumbnails' delete: it asks first, and the markups and scales on
        // later sheets follow their pages up. This one kept every markup at its
        // old page number, so each later sheet wore the next one's markups.
        app.setStatus("");
        await deletePages(doc.id, parsePages(spec), () => {}, app.setStatus);
        return;
      } else if (kind === "extract") {
        const bytes = await pageOp(docSource(doc), { kind: "extract", pages: parsePages(spec) });
        await useDocStore.getState().openDocument(`${doc.name.replace(/\.pdf$/i, "")}-extract.pdf`, bytes);
      } else if (kind === "rotate") {
        const [pagesPart, anglePart] = spec.split(/,(?=\d+$)/);
        const bytes = await pageOp(docSource(doc), { kind: "rotate", pages: parsePages(pagesPart), angle: parseInt(anglePart ?? "90", 10) });
        await reopen(bytes);
      } else if (kind === "crop") {
        const [pagesPart, marginPart] = spec.split(/,(?=[\d.]+$)/);
        const margin = parseFloat(marginPart ?? "36");
        const size = doc.pageSizes[doc.currentPage];
        const bytes = await pageOp(docSource(doc), { kind: "crop", pages: parsePages(pagesPart), box: [margin, margin, size.w - margin, size.h - margin] });
        await reopen(bytes);
      }
      app.setStatus("Done");
    } catch (e) {
      app.setStatus(`Page operation failed: ${e}`);
      void showAlert("Page operation failed", String(e));
    }
  }

  /** Reload the same doc with new bytes, its markups and scales moved by `to`. */
  async function reopen(bytes: ArrayBuffer, to: (page: number) => number = (p) => p) {
    if (!doc) return;
    const markups = doc.markups.map((m) => (to(m.page) !== m.page ? { ...m, page: to(m.page) } : m));
    // replaceBytes rather than a hand-rolled reopen: it brings the undo history
    // across and puts the outgoing bytes on the stack, so a page operation is
    // undoable instead of being the end of the document's history
    const id = await useDocStore.getState().replaceBytes(
      doc.id,
      bytes,
      {
        markups,
        calibrations: repageScales(doc.calibrations, to),
        spaces: repageSpaces(doc.spaces, to),
        flags: repageFlags(doc.flags, to),
        guides: repageGuides(doc.guides, to),
        customColumns: doc.customColumns,
        layers: doc.layers,
      },
      { pageMap: pageMapOf(doc.numPages, to) },
    );
    const reopened = useDocStore.getState().docs.find((d) => d.id === id);
    useDocStore.getState().updateDoc(id, {
      // a page op can shrink the page count; markups past the end have nowhere to go
      markups: markups.filter((m) => m.page < (reopened?.numPages ?? 0)),
    });
    keepUserBookmarks(id, doc.bookmarks, to);
  }

  const menu = menus.find((m) => m.label === label);
  if (!menu) return null;

  return (
    <div className="menu-dropdown">
      {menu.items.map((it, i) =>
        it.sep ? (
          <div key={i} className="menu-sep" />
        ) : it.submenu ? (
          <div key={i} className={`menu-item has-sub ${it.disabled ? "disabled" : ""}`}>
            <span className="mi-check" />
            <span className="mi-label">{it.label}</span>
            <span className="mi-sub-arrow">▸</span>
            {!it.disabled && (
              <div className="menu-submenu">
                {it.submenu.map((sub, j) =>
                  sub.sep ? (
                    <div key={j} className="menu-sep" />
                  ) : (
                    <button key={j} className="menu-item" disabled={sub.disabled} onClick={() => { onClose(); sub.action?.(); }}>
                      <span className="mi-check">{sub.checked ? "✓" : ""}</span>
                      <span className="mi-label">{sub.label}</span>
                      {sub.shortcut && <span className="mi-shortcut">{sub.shortcut}</span>}
                    </button>
                  ),
                )}
              </div>
            )}
          </div>
        ) : (
          <button key={i} className="menu-item" disabled={it.disabled} onClick={() => { onClose(); it.action?.(); }}>
            <span className="mi-check">{it.checked ? "✓" : ""}</span>
            <span className="mi-label">{it.label}</span>
            {it.shortcut && <span className="mi-shortcut">{it.shortcut}</span>}
          </button>
        ),
      )}
    </div>
  );
}

/** Light/dark switch beside the profile chip. High contrast counts as "not dark",
 *  so one press from it lands on dark; the full choice stays in Preferences. */
function ThemeToggle() {
  const theme = useAppStore((s) => s.preferences.theme);
  const setPreferences = useAppStore((s) => s.setPreferences);
  const dark = theme === "dark";
  const next = dark ? "light" : "dark";
  return (
    <button
      className="menu-label theme-toggle"
      title={`Switch to ${next} mode`}
      aria-label={`Switch to ${next} mode`}
      onClick={() => setPreferences({ theme: next })}
    >
      {dark ? (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
        </svg>
      )}
    </button>
  );
}
