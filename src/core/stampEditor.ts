/**
 * Bluebeam Revu–style Visual PDF Stamp Editor orchestration.
 *
 * Opening a stamp for creation or editing opens a dedicated 1-page Stamp Editor
 * tab right inside the main workspace (with a stamp icon on the tab, a dashed
 * blue stamp boundary, and the `StampEditorBar` toolbar with the Dynamic text
 * token dropdown). Users can use EVERY foenixPDF tool (Text Boxes with Text
 * Margin, Rectangles, Lines, Shapes, Logos/Images, Properties panel) to design
 * the stamp, then press Ctrl+S (or Save & Use) to persist it into the Stamp
 * Library as a vector PDF / dynamic composed stamp.
 */
import type { Markup } from "../types";
import { useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { blankPdf } from "./blankPdf";
import { createPdf, isTauri } from "./commands";
import { askText, showAlert } from "./ask";
import { uid } from "./id";
import {
  allStampTemplates,
  buildStarterStampMarkups,
  compileStampMarkupsToPdf,
  dataUrlToArrayBuffer,
  expandMarkupsTokens,
  exportStampAsPdf,
  isBuiltinStampId,
  stampNaturalSize,
  templateToEditableMarkups,
  type StampBlendMode,
  type StampStarterTemplate,
  type StampTemplate,
} from "./stamps";

export interface StampEditSession {
  templateId: string;
  name: string;
  author: string;
  width: number;
  height: number;
  color: string;
  fillColor?: string;
  opacity: number;
  blendMode: StampBlendMode;
  /** Original background PDF data URL when editing an imported `.pdf` stamp. */
  basePdfDataUrl?: string;
  isNew?: boolean;
}

async function blankStampPdfBytes(w: number, h: number): Promise<ArrayBuffer> {
  const cw = Math.max(18, Math.round(w * 10) / 10);
  const ch = Math.max(18, Math.round(h * 10) / 10);
  if (isTauri) return createPdf(cw, ch, 1);
  return blankPdf(cw, ch, 1);
}

/** Open an existing (or freshly constructed) `StampTemplate` in a Stamp Editor tab. */
export async function openStampInEditor(tpl: StampTemplate, opts?: { isNew?: boolean }): Promise<string | null> {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();

  // Reuse an already-open Stamp Editor tab for this template
  const existing = ds.docs.find((d) => d.stampEdit?.templateId === tpl.id);
  if (existing) {
    ds.setActive(existing.id);
    ap.setStatus(`Editing stamp “${existing.stampEdit!.name}” — press Ctrl+S to save`);
    return existing.id;
  }

  const { w, h } = stampNaturalSize(tpl);
  const hasPdfBg = !!tpl.imageData && tpl.imageData.startsWith("data:application/pdf");
  const bytes = hasPdfBg ? dataUrlToArrayBuffer(tpl.imageData!) : await blankStampPdfBytes(w, h);
  const markups = templateToEditableMarkups(tpl, ap.preferences.author);

  const session: StampEditSession = {
    templateId: tpl.id,
    name: tpl.name,
    author: tpl.author || ap.preferences.author || "User",
    width: w,
    height: h,
    color: tpl.color || "#1d4ed8",
    fillColor: tpl.fillColor,
    opacity: tpl.opacity ?? 1,
    blendMode: tpl.blendMode ?? "normal",
    basePdfDataUrl: hasPdfBg ? tpl.imageData : undefined,
    isNew: opts?.isNew,
  };

  try {
    const id = await ds.openDocument(`Stamp: ${tpl.name}`, bytes, undefined, "single", {
      edited: !!opts?.isNew,
    });
    ds.updateDoc(id, {
      markups,
      stampEdit: session,
      dirty: !!opts?.isNew,
      fitMode: "fit-page",
    });
    ap.setTool("select");
    ap.setStatus(
      `Stamp Editor: “${tpl.name}” (${Math.round(w)}×${Math.round(h)} pt) — design with any tool, insert Dynamic fields, Ctrl+S to save`,
    );
    return id;
  } catch (e) {
    void showAlert("Could not open Stamp Editor", String(e));
    return null;
  }
}

/** Create a new Bluebeam-style stamp from the Create Stamp dialog and open it in the editor. */
export async function createNewStampAndEdit(spec: {
  name: string;
  author: string;
  template: StampStarterTemplate;
  width: number;
  height: number;
  color: string;
  fillColor?: string;
  opacity: number;
  blendMode: StampBlendMode;
}): Promise<string | null> {
  const cleanName = spec.name.trim() || "Custom Stamp";
  const w = Math.max(24, Math.min(1200, Math.round(spec.width * 10) / 10));
  const h = Math.max(18, Math.min(1200, Math.round(spec.height * 10) / 10));
  const markups = buildStarterStampMarkups({
    template: spec.template,
    name: cleanName,
    author: spec.author,
    color: spec.color,
    fillColor: spec.fillColor,
    width: w,
    height: h,
  });
  const tpl: StampTemplate = {
    id: uid(),
    name: cleanName,
    author: spec.author,
    kind: "composed",
    markups,
    color: spec.color,
    fillColor: spec.fillColor || undefined,
    opacity: spec.opacity,
    blendMode: spec.blendMode,
    width: w,
    height: h,
  };
  return openStampInEditor(tpl, { isNew: true });
}

/** Save the active Stamp Editor tab back into the Stamp Library (called by Ctrl+S and Save Stamp). */
export async function saveStampFromTab(docId: string): Promise<StampTemplate | null> {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  const doc = ds.docs.find((d) => d.id === docId);
  if (!doc || !doc.stampEdit) return null;

  const se = doc.stampEdit;
  const w = doc.pageSizes[0]?.w ?? se.width;
  const h = doc.pageSizes[0]?.h ?? se.height;
  const name = se.name.trim() || "Custom Stamp";
  const markups = doc.markups.map((m) => ({ ...m, page: 0 }));

  // Build a crisp sample preview PDF (expanding tokens with current user/date/file
  // so Stamp Manager, Palette, and hover ghost show what the stamp looks like).
  const sampleCtx = {
    user: se.author || ap.preferences.author || "User",
    fileName: "Drawing.pdf",
    filePath: "/Projects/Drawing.pdf",
    page: 1,
    totalPages: 1,
  };
  const previewMarkups = expandMarkupsTokens(markups, sampleCtx);
  let previewPdf: string | undefined;
  try {
    previewPdf = (await compileStampMarkupsToPdf(w, h, previewMarkups, se.basePdfDataUrl, ap.preferences)) ?? undefined;
  } catch (e) {
    console.warn("Stamp preview compile failed", e);
  }

  const saved: StampTemplate = {
    id: se.templateId,
    name,
    author: se.author || ap.preferences.author || "User",
    kind: "composed",
    text: markups.map((m) => m.text).filter(Boolean).join("\n") || name,
    imageData: se.basePdfDataUrl,
    markups,
    previewPdf,
    color: se.color,
    fillColor: se.fillColor || undefined,
    opacity: se.opacity,
    blendMode: se.blendMode,
    width: Math.round(w * 10) / 10,
    height: Math.round(h * 10) / 10,
    modifiedBuiltin: isBuiltinStampId(se.templateId) || undefined,
  };

  ap.addCustomStamp(saved);
  ap.setPendingStampTemplate(saved);
  ap.setLastStampId(saved.id);
  ds.updateDoc(doc.id, {
    name: `Stamp: ${name}`,
    dirty: false,
    stampEdit: { ...se, name, width: saved.width!, height: saved.height!, isNew: false },
  });
  ap.setStatus(`Saved stamp “${name}” — press S anytime to place it`);
  return saved;
}

/** Save the stamp, close the Stamp Editor tab, and immediately arm it on your drawing! */
export async function saveAndUseStampFromTab(docId: string): Promise<void> {
  const saved = await saveStampFromTab(docId);
  if (!saved) return;
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  ds.closeDocument(docId);
  ap.armStampTemplate(saved);
}

/** Resize the stamp canvas in the Stamp Editor (undoable via replaceBytes!). */
export async function resizeStampTab(docId: string, newW: number, newH: number): Promise<void> {
  const ds = useDocStore.getState();
  const doc = ds.docs.find((d) => d.id === docId);
  if (!doc || !doc.stampEdit) return;
  const w = Math.max(24, Math.min(1200, Math.round(newW * 10) / 10));
  const h = Math.max(18, Math.min(1200, Math.round(newH * 10) / 10));
  const cur = doc.pageSizes[0];
  if (cur && Math.abs(cur.w - w) < 0.05 && Math.abs(cur.h - h) < 0.05) return;
  const bytes = await blankStampPdfBytes(w, h);
  await ds.replaceBytes(doc.id, bytes, {
    markups: doc.markups,
    stampEdit: { ...doc.stampEdit, width: w, height: h, basePdfDataUrl: undefined },
  });
  useAppStore.getState().setStatus(`Resized stamp canvas to ${w} × ${h} pt`);
}

/**
 * Bluebeam's Dynamic dropdown action inside the Stamp Editor:
 * - If a Text Box or Callout is currently selected, inserts the dynamic token into it.
 * - Otherwise adds a new centered Text Box containing that dynamic token and selects it.
 */
export async function insertDynamicTokenInStamp(docId: string, rawToken: string): Promise<void> {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  const doc = ds.docs.find((d) => d.id === docId);
  if (!doc || !doc.stampEdit) return;

  let token = rawToken;
  if (rawToken.toLowerCase().startsWith("&[prompt:")) {
    const label = await askText({
      title: "Interactive Dynamic Field",
      message: "Prompt label asked when placing this stamp (e.g. Reviewer Name, Submittal #):",
      initial: "Reviewer Name",
      confirmLabel: "Insert Field",
    });
    if (!label || !label.trim()) return;
    token = `&[Prompt:${label.trim()}]`;
  }

  const sel = ds.selection;
  const target =
    sel.length === 1 ? doc.markups.find((m) => m.id === sel[0] && (m.type === "textbox" || m.type === "callout")) : undefined;

  if (target) {
    const cur = target.text ?? "";
    const sep = cur && !/\s$/.test(cur) ? " " : "";
    ds.updateMarkup(doc.id, target.id, {
      text: `${cur}${sep}${token}`,
      runs: undefined,
      modifiedAt: Date.now(),
    });
    ap.setStatus(`Inserted ${token} into selected text box`);
    return;
  }

  const w = doc.pageSizes[0]?.w ?? doc.stampEdit.width;
  const h = doc.pageSizes[0]?.h ?? doc.stampEdit.height;
  const boxW = Math.max(40, Math.min(w - 12, Math.max(84, token.length * 6.5 + 16)));
  const boxH = 20;
  const now = Date.now();
  const m: Markup = {
    id: uid(),
    type: "textbox",
    page: 0,
    points: [{ x: Math.max(4, (w - boxW) / 2), y: Math.max(4, (h - boxH) / 2) }],
    width: boxW,
    height: boxH,
    text: token,
    subject: "Dynamic Field",
    author: doc.stampEdit.author || ap.preferences.author || "User",
    createdAt: now,
    modifiedAt: now,
    color: doc.stampEdit.color,
    textColor: doc.stampEdit.color,
    fillColor: "",
    opacity: 1,
    fillOpacity: 1,
    lineWidth: 1,
    lineStyle: "solid",
    fontSize: 10,
    fontFamily: "Helvetica",
    bold: false,
    italic: false,
    align: "left",
    textAlign: "center",
    calloutBoxed: false,
    textMargin: 2,
    rotation: 0,
    layer: "Default",
    status: "",
    locked: false,
    label: "",
    custom: {},
    arrowStart: false,
    arrowEnd: false,
  };
  ds.addMarkup(doc.id, m);
  ds.setSelection([m.id]);
  ap.setTool("select");
  ap.setStatus(`Added dynamic field ${token} — drag to position or style in Properties`);
}

/** Add a PNG/JPEG/WebP logo image onto the Stamp Editor canvas. */
export function insertLogoInStamp(docId: string): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/png,image/jpeg,image/webp,image/svg+xml";
  input.onchange = () => {
    const f = input.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      if (!dataUrl) return;
      const img = new Image();
      const place = (nw: number, nh: number) => {
        const ds = useDocStore.getState();
        const ap = useAppStore.getState();
        const doc = ds.docs.find((d) => d.id === docId);
        if (!doc || !doc.stampEdit) return;
        const pw = doc.pageSizes[0]?.w ?? doc.stampEdit.width;
        const ph = doc.pageSizes[0]?.h ?? doc.stampEdit.height;
        const maxW = pw * 0.45;
        const maxH = ph * 0.7;
        const k = Math.min(maxW / Math.max(1, nw), maxH / Math.max(1, nh), 1);
        const w = Math.max(12, Math.round(nw * k * 10) / 10);
        const h = Math.max(12, Math.round(nh * k * 10) / 10);
        const now = Date.now();
        const m: Markup = {
          id: uid(),
          type: "image",
          page: 0,
          points: [{ x: Math.max(4, (pw - w) / 2), y: Math.max(4, (ph - h) / 2) }],
          width: w,
          height: h,
          imageData: dataUrl,
          text: f.name,
          subject: "Logo",
          author: doc.stampEdit.author || ap.preferences.author || "User",
          createdAt: now,
          modifiedAt: now,
          color: "#1e293b",
          fillColor: "",
          opacity: 1,
          fillOpacity: 1,
          lineWidth: 1,
          lineStyle: "solid",
          fontSize: 12,
          fontFamily: "Helvetica",
          bold: false,
          italic: false,
          align: "left",
          rotation: 0,
          layer: "Default",
          status: "",
          locked: false,
          label: "",
          custom: {},
          arrowStart: false,
          arrowEnd: false,
        };
        ds.addMarkup(doc.id, m);
        ds.setSelection([m.id]);
        ap.setTool("select");
        ap.setStatus(`Added logo “${f.name}” to stamp`);
      };
      img.onload = () => place(img.naturalWidth || 80, img.naturalHeight || 40);
      img.onerror = () => place(80, 40);
      img.src = dataUrl;
    };
    reader.readAsDataURL(f);
  };
  input.click();
}

/** Export the Stamp Editor's current unsaved/saved stamp as a `.pdf` file. */
export async function exportStampFromTab(docId: string): Promise<void> {
  const saved = await saveStampFromTab(docId);
  if (!saved) return;
  const out = await exportStampAsPdf(saved, useAppStore.getState().preferences);
  if (out) useAppStore.getState().setStatus(`Exported stamp PDF to ${out}`);
}

/**
 * Bluebeam's Properties → Modify (or right-click → Edit Stamp Template…):
 * Opens the placed stamp's source template in the Stamp Editor, or converts a
 * standalone/imported stamp markup into a new editable stamp template.
 */
export async function modifyPlacedStamp(m: Markup): Promise<void> {
  const ap = useAppStore.getState();
  const all = allStampTemplates(ap.customStamps);
  let tpl = m.stampTemplateId ? all.find((t) => t.id === m.stampTemplateId) : undefined;
  if (!tpl && m.stampName) {
    tpl = all.find((t) => t.name.toLowerCase() === m.stampName!.toLowerCase());
  }
  if (tpl) {
    await openStampInEditor(tpl);
    return;
  }
  // Convert standalone or imported stamp into a new editable custom stamp
  const isPdf = !!m.imageData && m.imageData.startsWith("data:application/pdf");
  const isImg = !!m.imageData && !isPdf;
  const fresh: StampTemplate = {
    id: uid(),
    name: m.stampName || m.subject || (m.text || "Custom Stamp").split("\n")[0].slice(0, 32),
    author: m.author || ap.preferences.author,
    kind: isPdf ? "pdf" : isImg ? "image" : "text",
    text: isPdf || isImg ? undefined : m.text || "STAMP",
    imageData: m.imageData,
    color: m.color || "#c62828",
    fillColor: m.fillColor || undefined,
    opacity: m.opacity ?? 1,
    blendMode: (m.blendMode as StampBlendMode | undefined) ?? "normal",
    width: m.width ?? 140,
    height: m.height ?? 44,
  };
  await openStampInEditor(fresh, { isNew: true });
}
