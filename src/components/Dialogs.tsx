import React, { Suspense, lazy, useState } from "react";
import { migrateToolDefaults, SETTINGS_VERSION, useAppStore } from "../store/appStore";
import { useDocStore } from "../store/docStore";
import { calibrationForPage, resolveSketchUnit, sketchPointsPerUnitXY } from "../core/measure";
import { sketchActiveScaleInfo } from "../core/sketch";
import {
  AREA_UNITS,
  LENGTH_UNITS,
  PROFILE_FILE_VERSION,
  VOLUME_UNITS,
  type Calibration,
  type Markup,
  type Point,
  type Profile,
  type ProfileFile,
  type RenderBackend,
  type WheelAction,
} from "../types";
import { isTauri, createPdf, mergePdfs, readFileBytes, runBatch, setConvertMenu, writeFileBytes, type BatchJob } from "../core/commands";
import { saveActiveDocument } from "../core/actions";
import { download } from "../core/exportMarkups";
import { open as dialogOpen, save as dialogSave } from "@tauri-apps/plugin-dialog";
import { SetScaleDialog } from "./SetScaleDialog";
import { ToolSetScaleDialog } from "./ToolSetScaleDialog";
import { Modal } from "./Modal";
import { parsePageRange } from "../core/pageRange";
import { askConfirm, askText, showAlert } from "../core/ask";
import { DARK_WORKSPACE_PRESETS, DEFAULT_WORKSPACE_DARK_BG, normalizeDarkBg } from "../core/workspaceDark";
import { batchOcrFiles, OCR_LANGUAGES } from "../core/ocr";
import { getWebGL2Info, resolveRenderBackend } from "../core/glCompositor";

// Code-split heavy rarely-opened modal dialogs so startup JS stays lean.
const ToolbarBuilder = lazy(() => import("./ToolbarBuilder").then((m) => ({ default: m.ToolbarBuilder })));
const ColorProcessingDialog = lazy(() => import("./ColorProcessingDialog").then((m) => ({ default: m.ColorProcessingDialog })));
const HeaderFooterDialog = lazy(() => import("./HeaderFooterDialog").then((m) => ({ default: m.HeaderFooterDialog })));
const ViewportDialog = lazy(() => import("./ViewportDialog").then((m) => ({ default: m.ViewportDialog })));
const ThreeDViewerModal = lazy(() => import("./ThreeDViewerModal").then((m) => ({ default: m.ThreeDViewerModal })));
const FlagActionDialog = lazy(() => import("./FlagDialogs").then((m) => ({ default: m.FlagActionDialog })));
const FlagPropertiesDialog = lazy(() => import("./FlagDialogs").then((m) => ({ default: m.FlagPropertiesDialog })));
const NumberPagesDialog = lazy(() => import("./ThumbnailDialogs").then((m) => ({ default: m.NumberPagesDialog })));

const AutoMarkDialog = lazy(() => import("./ProductionDialogs").then((m) => ({ default: m.AutoMarkDialog })));
const BatchLinkDialog = lazy(() => import("./ProductionDialogs").then((m) => ({ default: m.BatchLinkDialog })));
const CompareOverlayDialog = lazy(() => import("./ProductionDialogs").then((m) => ({ default: m.CompareOverlayDialog })));
const PrintDialog = lazy(() => import("./ProductionDialogs").then((m) => ({ default: m.PrintDialog })));
const SmartSlipSheetDialog = lazy(() => import("./ProductionDialogs").then((m) => ({ default: m.SmartSlipSheetDialog })));
const UnflattenDialog = lazy(() => import("./ProductionDialogs").then((m) => ({ default: m.UnflattenDialog })));

const CustomColumnsDialog = lazy(() => import("./WorkflowDialogs").then((m) => ({ default: m.CustomColumnsDialog })));
const MacroDialog = lazy(() => import("./WorkflowDialogs").then((m) => ({ default: m.MacroDialog })));
const OcrDialog = lazy(() => import("./WorkflowDialogs").then((m) => ({ default: m.OcrDialog })));
const OptimizeDialog = lazy(() => import("./WorkflowDialogs").then((m) => ({ default: m.OptimizeDialog })));
const PdfSummaryDialog = lazy(() => import("./WorkflowDialogs").then((m) => ({ default: m.PdfSummaryDialog })));
const QuantityLinkDialog = lazy(() => import("./WorkflowDialogs").then((m) => ({ default: m.QuantityLinkDialog })));
const SecurityDialog = lazy(() => import("./WorkflowDialogs").then((m) => ({ default: m.SecurityDialog })));
const StampPickerDialog = lazy(() => import("./StampDialogs").then((m) => ({ default: m.StampPickerDialog })));
const CreateStampDialog = lazy(() => import("./StampDialogs").then((m) => ({ default: m.CreateStampDialog })));
const StatusSetsDialog = lazy(() => import("./WorkflowDialogs").then((m) => ({ default: m.StatusSetsDialog })));


export function Dialogs() {
  const dialog = useAppStore((s) => s.dialog);
  const close = useAppStore((s) => s.closeDialog);
  if (!dialog) return null;
  let content: React.ReactNode = null;
  switch (dialog) {
    case "setScale":
    case "calibrate":
    case "pageScales":
      content = <SetScaleDialog onClose={close} />;
      break;
    case "toolSetScale":
      content = <ToolSetScaleDialog onClose={close} />;
      break;
    case "newPdf":
      content = <NewPdfDialog onClose={close} />;
      break;
    case "sketchDims":
      content = <SketchDimsDialog onClose={close} />;
      break;
    case "pasteToPages":
      content = <PasteToPagesDialog onClose={close} />;
      break;
    case "confirmClose":
      content = <ConfirmCloseDialog onClose={close} />;
      break;
    case "docProperties":
      content = <DocPropertiesDialog onClose={close} />;
      break;
    case "preferences":
      content = <PreferencesDialog onClose={close} />;
      break;
    case "profiles":
      content = <ProfilesDialog onClose={close} />;
      break;
    case "toolbars":
      content = <ToolbarBuilder onClose={close} />;
      break;
    case "combine":
      content = <CombineDialog onClose={close} />;
      break;
    case "batch":
      content = <BatchDialog onClose={close} />;
      break;
    case "slipsheet":
      content = <SmartSlipSheetDialog onClose={close} />;
      break;
    case "compare":
      content = <CompareOverlayDialog initialTab="compare" onClose={close} />;
      break;
    case "overlay":
      content = <CompareOverlayDialog initialTab="overlay" onClose={close} />;
      break;
    case "print":
      content = <PrintDialog onClose={close} />;
      break;
    case "unflatten":
      content = <UnflattenDialog onClose={close} />;
      break;
    case "automark":
      content = <AutoMarkDialog onClose={close} />;
      break;
    case "batchLink":
      content = <BatchLinkDialog onClose={close} />;
      break;
    case "pdfSummary":
      content = <PdfSummaryDialog onClose={close} />;
      break;
    case "quantityLink":
      content = <QuantityLinkDialog onClose={close} />;
      break;
    case "optimize":
      content = <OptimizeDialog onClose={close} />;
      break;
    case "security":
      content = <SecurityDialog onClose={close} />;
      break;
    case "customColumns":
      content = <CustomColumnsDialog onClose={close} />;
      break;
    case "statusSets":
      content = <StatusSetsDialog onClose={close} />;
      break;
    case "macros":
      content = <MacroDialog onClose={close} />;
      break;
    case "ocr":
      content = <OcrDialog onClose={close} />;
      break;
    case "stampPicker":
      content = <StampPickerDialog onClose={close} />;
      break;
    case "createStamp":
      content = <CreateStampDialog onClose={close} />;
      break;
    case "viewer3d":
      content = <ThreeDViewerModal onClose={close} />;
      break;
    case "colorProcessing":
      content = <ColorProcessingDialog onClose={close} />;
      break;
    case "headerFooter":
      content = <HeaderFooterDialog onClose={close} />;
      break;
    case "viewport":
      content = <ViewportDialog onClose={close} />;
      break;
    case "flagProperties":
      content = <FlagPropertiesDialog onClose={close} />;
      break;
    case "flagAction":
      content = <FlagActionDialog onClose={close} />;
      break;
    case "numberPages":
      content = <NumberPagesDialog onClose={close} />;
      break;
    case "about":
      content = <AboutDialog onClose={close} />;
      break;
    default:
      return null;
  }
  return <Suspense fallback={null}>{content}</Suspense>;
}

// ---------------- About ----------------

function AboutDialog({ onClose }: { onClose: () => void }) {
  const [notices, setNotices] = useState<string | null>(null);
  const [showNotices, setShowNotices] = useState(false);
  const toggleNotices = () => {
    setShowNotices((v) => !v);
    // 125KB of licence text, so it is only pulled into the bundle's lazy chunk
    // and only read when someone asks for it
    if (notices === null)
      void import("../../THIRD_PARTY_NOTICES.txt?raw").then(
        (m) => setNotices(m.default),
        () => setNotices("The notices could not be loaded. They are also installed beside the app as THIRD_PARTY_NOTICES.txt."),
      );
  };
  return (
    <Modal title="About foenixPDF" onClose={onClose}>
      {/* the full lockup has room to breathe here, unlike the menu bar */}
      <img className="about-logo" src="/foenix-phoenix.png" alt="Foenix" />
      <p><b>foenixPDF</b> v{__APP_VERSION__}</p>
      <p>A PDF editor for macOS, Windows &amp; Linux, created by Foenix Ltd.</p>
      <p>Markups are stored as standard PDF annotations (ISO 32000) with embedded metadata, so files stay compatible with any PDF viewer.</p>
      <p className="about-credits">
        Pages are rendered with PDFium, Copyright 2014 The PDFium Authors, used under the BSD 3-Clause licence, together with the open-source components it includes.
      </p>
      <button className="btn" onClick={toggleNotices}>
        {showNotices ? "Hide" : "Show"} open-source licences
      </button>
      {showNotices && <pre className="about-notices">{notices ?? "Loading…"}</pre>}
    </Modal>
  );
}

// ---------------- Paste to pages ----------------

function PasteToPagesDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const pasteToPages = useDocStore((s) => s.pasteToPages);
  const setStatus = useAppStore((s) => s.setStatus);
  const [text, setText] = useState(doc ? `1-${doc.numPages}` : "");
  if (!doc) return null;

  const pages = parsePageRange(text, doc.numPages);
  const apply = () => {
    const n = pasteToPages(pages);
    setStatus(`Pasted ${n} markup${n === 1 ? "" : "s"} across ${pages.length} page${pages.length === 1 ? "" : "s"}`);
    onClose();
  };

  return (
    <Modal title="Paste to pages" onClose={onClose}>
      <p>
        The copied markups are pasted at the same position on every page you list — the coordinates they were copied from.
      </p>
      <label className="prop-row">
        <span className="prop-label">Pages</span>
        <input
          autoFocus
          value={text}
          placeholder={`e.g. 1-5, 8, 11-${doc.numPages}`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter" && pages.length) apply();
          }}
        />
      </label>
      <div className="prop-static">
        {pages.length === 0
          ? `No valid pages (this document has ${doc.numPages}).`
          : `${pages.length} page${pages.length === 1 ? "" : "s"}: ${pages.slice(0, 12).map((p) => p + 1).join(", ")}${pages.length > 12 ? "…" : ""}`}
      </div>
      <div className="form-row" style={{ marginTop: 10 }}>
        <button className="btn primary" disabled={pages.length === 0} onClick={apply}>Paste</button>
        <button className="btn" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

// ---------------- New PDF ----------------

const mmToPt = (v: number) => (v * 72) / 25.4;
const inToPt = (v: number) => v * 72;

interface PagePreset {
  name: string;
  group: string;
  w: number; // pt (portrait)
  h: number;
}

const PAGE_PRESETS: PagePreset[] = [
  // ISO A series (mm)
  { name: "A0", group: "ISO (A)", w: mmToPt(841), h: mmToPt(1189) },
  { name: "A1", group: "ISO (A)", w: mmToPt(594), h: mmToPt(841) },
  { name: "A2", group: "ISO (A)", w: mmToPt(420), h: mmToPt(594) },
  { name: "A3", group: "ISO (A)", w: mmToPt(297), h: mmToPt(420) },
  { name: "A4", group: "ISO (A)", w: mmToPt(210), h: mmToPt(297) },
  { name: "A5", group: "ISO (A)", w: mmToPt(148), h: mmToPt(210) },
  // ISO B series (mm)
  { name: "B4", group: "ISO (B)", w: mmToPt(250), h: mmToPt(353) },
  { name: "B5", group: "ISO (B)", w: mmToPt(176), h: mmToPt(250) },
  // American ANSI (in)
  { name: "Letter (ANSI A)", group: "American (ANSI)", w: inToPt(8.5), h: inToPt(11) },
  { name: "Legal", group: "American (ANSI)", w: inToPt(8.5), h: inToPt(14) },
  { name: "Tabloid / Ledger (ANSI B)", group: "American (ANSI)", w: inToPt(11), h: inToPt(17) },
  { name: "ANSI C", group: "American (ANSI)", w: inToPt(17), h: inToPt(22) },
  { name: "ANSI D", group: "American (ANSI)", w: inToPt(22), h: inToPt(34) },
  { name: "ANSI E", group: "American (ANSI)", w: inToPt(34), h: inToPt(44) },
  // American ARCH (in)
  { name: "ARCH A", group: "American (ARCH)", w: inToPt(9), h: inToPt(12) },
  { name: "ARCH B", group: "American (ARCH)", w: inToPt(12), h: inToPt(18) },
  { name: "ARCH C", group: "American (ARCH)", w: inToPt(18), h: inToPt(24) },
  { name: "ARCH D", group: "American (ARCH)", w: inToPt(24), h: inToPt(36) },
  { name: "ARCH E1", group: "American (ARCH)", w: inToPt(30), h: inToPt(42) },
  { name: "ARCH E", group: "American (ARCH)", w: inToPt(36), h: inToPt(48) },
];

const DIM_UNITS = [
  { id: "pt", label: "pt", toPt: 1 },
  { id: "in", label: "in", toPt: 72 },
  { id: "mm", label: "mm", toPt: 72 / 25.4 },
] as const;

function NewPdfDialog({ onClose }: { onClose: () => void }) {
  const setStatus = useAppStore((s) => s.setStatus);
  const defaultIdx = PAGE_PRESETS.findIndex((p) => p.name === "A4");
  const [preset, setPreset] = useState(String(defaultIdx));
  const [landscape, setLandscape] = useState(false);
  const [unit, setUnit] = useState<(typeof DIM_UNITS)[number]["id"]>("mm");
  const [wText, setWText] = useState("210");
  const [hText, setHText] = useState("297");
  const [pages, setPages] = useState(1);
  const [busy, setBusy] = useState(false);

  const toPt = DIM_UNITS.find((u) => u.id === unit)!.toPt;
  const round2 = (v: number) => Math.round(v * 100) / 100;
  const dimsPt = { w: (parseFloat(wText) || 0) * toPt, h: (parseFloat(hText) || 0) * toPt };

  const showDims = (wPt: number, hPt: number) => {
    setWText(String(round2(wPt / toPt)));
    setHText(String(round2(hPt / toPt)));
  };

  const pickPreset = (key: string) => {
    setPreset(key);
    if (key === "custom") return;
    const p = PAGE_PRESETS[Number(key)];
    if (!p) return;
    showDims(landscape ? p.h : p.w, landscape ? p.w : p.h);
  };

  const setOrientation = (land: boolean) => {
    if (land === landscape) return;
    setLandscape(land);
    showDims(dimsPt.h, dimsPt.w);
  };

  const editDim = (side: "w" | "h", text: string) => {
    (side === "w" ? setWText : setHText)(text);
    setPreset("custom");
  };

  const create = async () => {
    if (dimsPt.w <= 0 || dimsPt.h <= 0 || pages < 1) return;
    setBusy(true);
    try {
      const bytes = await createPdf(round2(dimsPt.w), round2(dimsPt.h), pages);
      const id = await useDocStore.getState().openDocument("Untitled.pdf", bytes, undefined);
      useDocStore.getState().updateDoc(id, { dirty: true });
      setStatus(`Created new PDF — ${pages} page${pages > 1 ? "s" : ""}, ${Math.round(dimsPt.w)}×${Math.round(dimsPt.h)} pt. Save to choose a file name.`);
      onClose();
    } catch (e) {
      void showAlert("Create PDF failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  const groups = [...new Set(PAGE_PRESETS.map((p) => p.group))];

  return (
    <Modal title="New PDF" onClose={onClose}>
      <label className="prop-row">
        <span className="prop-label">Page size</span>
        <select value={preset} onChange={(e) => pickPreset(e.target.value)}>
          <option value="custom">Custom…</option>
          {groups.map((g) => (
            <optgroup key={g} label={g}>
              {PAGE_PRESETS.map((p, i) =>
                p.group === g ? (
                  <option key={p.name} value={i}>
                    {p.name} ({Math.round(p.w)}×{Math.round(p.h)} pt)
                  </option>
                ) : null,
              )}
            </optgroup>
          ))}
        </select>
      </label>
      <div className="form-row">
        <label>
          <input type="radio" checked={!landscape} onChange={() => setOrientation(false)} /> Portrait
        </label>
        <label>
          <input type="radio" checked={landscape} onChange={() => setOrientation(true)} /> Landscape
        </label>
      </div>
      <div className="form-row">
        <label className="sketch-field">
          Width
          <input type="number" min={0} step="any" style={{ width: 80 }} value={wText} onChange={(e) => editDim("w", e.target.value)} />
        </label>
        <label className="sketch-field">
          Height
          <input type="number" min={0} step="any" style={{ width: 80 }} value={hText} onChange={(e) => editDim("h", e.target.value)} />
        </label>
        <select
          value={unit}
          onChange={(e) => {
            const next = DIM_UNITS.find((u) => u.id === e.target.value)!;
            // re-display current pt dims in the new unit
            setWText(String(round2(dimsPt.w / next.toPt)));
            setHText(String(round2(dimsPt.h / next.toPt)));
            setUnit(next.id);
          }}
        >
          {DIM_UNITS.map((u) => (
            <option key={u.id} value={u.id}>
              {u.label}
            </option>
          ))}
        </select>
      </div>
      <label className="prop-row">
        <span className="prop-label">Pages</span>
        <input type="number" min={1} max={9999} value={pages} onChange={(e) => setPages(Math.max(1, Number(e.target.value) || 1))} style={{ width: 80 }} />
      </label>
      <div className="form-row" style={{ marginTop: 8 }}>
        <button className="btn primary" disabled={busy || dimsPt.w <= 0 || dimsPt.h <= 0} onClick={() => void create()}>
          {busy ? "Creating…" : "Create PDF"}
        </button>
      </div>
    </Modal>
  );
}

// ---------------- Page scales ----------------

/**
 * Unit + decimal places for each kind of measurement. Shared by Preferences,
 * the Measurements panel, and the Set Scale dialog.
 */
export function MeasurementUnits({ hideLength }: { hideLength?: boolean } = {}) {
  const prefs = useAppStore((s) => s.preferences);
  const setPrefs = useAppStore((s) => s.setPreferences);
  // If the current page's calibration carries a per-scale precision override,
  // keep it in sync when the user explicitly edits Length precision here so
  // measurements on screen respond immediately rather than being shadowed.
  const syncActiveScalePrecision = (patch: { precision?: number; fractionPrecision?: number }) => {
    const ds = useDocStore.getState();
    const doc = ds.docs.find((d) => d.id === ds.activeId);
    if (!doc) return;
    const ap = useAppStore.getState();
    const page = ap.panes[ap.activePane]?.currentPage ?? doc.currentPage;
    const cal = calibrationForPage(doc.calibrations, page);
    if (!cal) return;
    const needsSync =
      (patch.precision !== undefined && cal.precision !== undefined) ||
      (patch.fractionPrecision !== undefined && cal.fractionPrecision !== undefined);
    if (!needsSync) return;
    ds.updateDoc(doc.id, {
      calibrations: doc.calibrations.map((c) => (c.id === cal.id ? { ...c, ...patch } : c)),
      dirty: true,
    });
  };
  const row = (
    label: string,
    unitKey: "defaultUnit" | "areaUnit" | "volumeUnit" | "angleUnit",
    dpKey: "precision" | "areaPrecision" | "volumePrecision" | "anglePrecision",
    options: { id: string; label: string }[],
  ) => (
    <div className="unit-row" key={label}>
      <span className="prop-label">{label}</span>
      <select value={prefs[unitKey]} onChange={(e) => setPrefs({ [unitKey]: e.target.value } as never)}>
        {options.map((u) => (
          <option key={u.id} value={u.id}>{u.label}</option>
        ))}
      </select>
      <input
        type="number"
        min={0}
        max={6}
        title="Decimal places"
        value={prefs[dpKey]}
        onChange={(e) => {
          const val = Math.max(0, Math.min(6, Number(e.target.value) || 0));
          setPrefs({ [dpKey]: val } as never);
          if (dpKey === "precision") syncActiveScalePrecision({ precision: val });
        }}
      />
    </div>
  );
  return (
    <>
      {!hideLength && row("Length", "defaultUnit", "precision", LENGTH_UNITS)}
      {row("Area", "areaUnit", "areaPrecision", AREA_UNITS)}
      {row("Volume", "volumeUnit", "volumePrecision", VOLUME_UNITS)}
      {row("Angle", "angleUnit", "anglePrecision", [
        { id: "deg", label: "degrees" },
        { id: "rad", label: "radians" },
      ])}
      {!hideLength && (
        <label className="prop-row">
          <span className="prop-label">Fraction</span>
          <select
            value={prefs.fractionPrecision}
            disabled={prefs.defaultUnit !== "ft-in"}
            title="Only used by the fractional ft-in length unit"
            onChange={(e) => {
              const denom = Number(e.target.value);
              setPrefs({ fractionPrecision: denom });
              syncActiveScalePrecision({ fractionPrecision: denom });
            }}
          >
            {[1, 2, 4, 8, 16, 32, 64].map((d) => (
              <option key={d} value={d}>{d === 1 ? '1"' : `1/${d}"`}</option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}

// ---------------- Confirm close (unsaved changes) ----------------

function ConfirmCloseDialog({ onClose }: { onClose: () => void }) {
  const docs = useDocStore((s) => s.docs);
  const [busy, setBusy] = useState(false);
  const dirty = docs.filter((d) => d.dirty);

  const destroyWindow = async () => {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().destroy();
  };

  const saveAllAndClose = async () => {
    setBusy(true);
    try {
      for (const d of dirty) {
        useDocStore.getState().setActive(d.id);
        await saveActiveDocument(!d.path); // force Save As for never-saved docs
        const stillDirty = useDocStore.getState().docs.find((x) => x.id === d.id)?.dirty;
        if (stillDirty) {
          // user cancelled a Save As — abort closing
          setBusy(false);
          onClose();
          return;
        }
      }
      await destroyWindow();
    } catch (e) {
      setBusy(false);
      void showAlert("Save failed", String(e));
    }
  };

  return (
    <Modal title="Unsaved changes" onClose={onClose}>
      <p>
        You have unsaved changes in {dirty.length} document{dirty.length > 1 ? "s" : ""}:
      </p>
      <p className="dirty-list">{dirty.map((d) => d.name).join(", ")}</p>
      <p>Do you want to save before closing?</p>
      <div className="form-row" style={{ marginTop: 8 }}>
        <button className="btn primary" disabled={busy} onClick={() => void saveAllAndClose()}>
          {busy ? "Saving…" : "Save all & close"}
        </button>
        <button className="btn" disabled={busy} onClick={() => void destroyWindow()}>
          Close without saving
        </button>
        <button className="btn" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

// ---------------- Sketch edit dimensions ----------------

function SketchDimsDialog({ onClose }: { onClose: () => void }) {
  const data = useAppStore((s) => s.dialogData) as { markupId: string } | undefined;
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const m = doc?.markups.find((x) => x.id === data?.markupId);
  if (!doc || !m) return null;
  const body =
    m.type === "line" ? (
      <LineDims doc={doc} m={m} onClose={onClose} />
    ) : m.type === "rectangle" || m.type === "ellipse" ? (
      <BoxDims doc={doc} m={m} onClose={onClose} />
    ) : m.type === "polyline" || m.type === "polygon" ? (
      <ChainDims doc={doc} m={m} onClose={onClose} />
    ) : (
      <p>This markup type has no editable dimensions.</p>
    );
  return (
    <Modal title={`Edit dimensions — ${m.type}`} onClose={onClose}>
      {body}
    </Modal>
  );
}

function useDims(docCals: Calibration[], page: number, at?: Point) {
  const sketchUnit = useAppStore((s) => s.sketchUnit);
  const sketchScale = useAppStore((s) => s.sketchScale);
  const customScalePresets = useAppStore((s) => s.customScalePresets);
  const prefs = useAppStore((s) => s.preferences);
  const unit = resolveSketchUnit(sketchUnit, prefs);
  const xy = sketchPointsPerUnitXY(docCals, page, sketchScale, unit, at, customScalePresets);
  const info = sketchActiveScaleInfo(docCals, page, sketchScale, customScalePresets, at);
  return { ppu: xy.x, ppuY: xy.y, unit, scaleLabel: info.uncalibrated ? "uncalibrated (units = points)" : info.label };
}

function scaledRealDist(a: Point, b: Point, ppuX: number, ppuY: number): number {
  return Math.hypot((b.x - a.x) / ppuX, (b.y - a.y) / ppuY);
}

function LineDims({ doc, m, onClose }: { doc: { id: string; calibrations: Calibration[] }; m: Markup; onClose: () => void }) {
  const { ppu, ppuY, unit, scaleLabel } = useDims(doc.calibrations, m.page, m.points[0]);
  const [len, setLen] = useState(
    String(Math.round(scaledRealDist(m.points[0], m.points[1] ?? m.points[0], ppu, ppuY) * 100) / 100),
  );
  const apply = () => {
    const L = parseFloat(len);
    if (!(L > 0) || m.points.length < 2) return;
    const [a, b] = m.points;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const curReal = Math.hypot(dx / ppu, dy / ppuY);
    const nextB =
      curReal > 1e-9
        ? { x: a.x + (dx * L) / curReal, y: a.y + (dy * L) / curReal }
        : { x: a.x + L * ppu, y: a.y };
    useDocStore.getState().updateMarkup(doc.id, m.id, { points: [a, nextB] });
    onClose();
  };
  return (
    <>
      <p>Scale: <b>{scaleLabel}</b> · start point and direction are kept.</p>
      <div className="form-row">
        <label className="sketch-field">Length ({unit})
          <input type="number" min={0} step="any" value={len} onChange={(e) => setLen(e.target.value)} autoFocus onKeyDown={(e) => e.key === "Enter" && apply()} />
        </label>
        <button className="btn primary" onClick={apply}>Apply</button>
      </div>
    </>
  );
}

function BoxDims({ doc, m, onClose }: { doc: { id: string; calibrations: Calibration[] }; m: Markup; onClose: () => void }) {
  const { ppu, ppuY, unit, scaleLabel } = useDims(doc.calibrations, m.page, m.points[0]);
  const [a, b] = [m.points[0] ?? { x: 0, y: 0 }, m.points[1] ?? m.points[0] ?? { x: 0, y: 0 }];
  const [w, setW] = useState(String(Math.round((Math.abs(b.x - a.x) / ppu) * 100) / 100));
  const [h, setH] = useState(String(Math.round((Math.abs(b.y - a.y) / ppuY) * 100) / 100));
  const apply = () => {
    const W = parseFloat(w);
    const H = parseFloat(h);
    if (!(W > 0) || !(H > 0)) return;
    const sx = b.x >= a.x ? 1 : -1;
    const sy = b.y >= a.y ? 1 : -1;
    useDocStore.getState().updateMarkup(doc.id, m.id, { points: [a, { x: a.x + sx * W * ppu, y: a.y + sy * H * ppuY }] });
    onClose();
  };
  return (
    <>
      <p>Scale: <b>{scaleLabel}</b> · the first corner is kept as the anchor.</p>
      <div className="form-row">
        <label className="sketch-field">W ({unit})
          <input type="number" min={0} step="any" value={w} onChange={(e) => setW(e.target.value)} autoFocus />
        </label>
        <label className="sketch-field">H ({unit})
          <input type="number" min={0} step="any" value={h} onChange={(e) => setH(e.target.value)} onKeyDown={(e) => e.key === "Enter" && apply()} />
        </label>
        <button className="btn primary" onClick={apply}>Apply</button>
      </div>
    </>
  );
}

function ChainDims({ doc, m, onClose }: { doc: { id: string; calibrations: Calibration[] }; m: Markup; onClose: () => void }) {
  const { ppu, ppuY, unit, scaleLabel } = useDims(doc.calibrations, m.page, m.points[0]);
  const closed = m.type === "polygon";
  const segLens: number[] = [];
  for (let i = 1; i < m.points.length; i++) segLens.push(scaledRealDist(m.points[i - 1], m.points[i], ppu, ppuY));
  const closingLen = closed && m.points.length > 2 ? scaledRealDist(m.points[m.points.length - 1], m.points[0], ppu, ppuY) : 0;
  const [fields, setFields] = useState<string[]>(segLens.map((l) => String(Math.round(l * 100) / 100)));

  const apply = () => {
    const pts = m.points;
    if (pts.length < 2) return;
    const out: Point[] = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i].x - pts[i - 1].x;
      const dy = pts[i].y - pts[i - 1].y;
      const curReal = Math.hypot(dx / ppu, dy / ppuY);
      const typed = parseFloat(fields[i - 1]);
      const targetReal = typed > 0 ? typed : segLens[i - 1];
      const next =
        curReal > 1e-9
          ? { x: out[i - 1].x + (dx * targetReal) / curReal, y: out[i - 1].y + (dy * targetReal) / curReal }
          : { x: out[i - 1].x + targetReal * ppu, y: out[i - 1].y };
      out.push(next);
    }
    useDocStore.getState().updateMarkup(doc.id, m.id, { points: out });
    onClose();
  };

  return (
    <>
      <p>
        Scale: <b>{scaleLabel}</b> · each segment keeps its direction; later vertices shift along.
      </p>
      <div className="dims-grid">
        {fields.map((v, i) => (
          <label key={i} className="sketch-field">
            Seg {i + 1} ({unit})
            <input
              type="number"
              min={0}
              step="any"
              value={v}
              onChange={(e) => setFields(fields.map((x, j) => (j === i ? e.target.value : x)))}
              onKeyDown={(e) => e.key === "Enter" && apply()}
            />
          </label>
        ))}
        {closed && (
          <label className="sketch-field" title="The closing segment is implicit">
            Closing ({unit})
            <input type="number" value={Math.round(closingLen * 100) / 100} disabled />
          </label>
        )}
      </div>
      <div className="form-row" style={{ marginTop: 8 }}>
        <button className="btn primary" onClick={apply}>Apply</button>
      </div>
    </>
  );
}

// ---------------- Document properties ----------------

function DocPropertiesDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const updateDoc = useDocStore((s) => s.updateDoc);
  const [meta, setMeta] = useState(doc?.meta ?? { title: "", author: "", subject: "", keywords: "", creator: "", producer: "" });
  if (!doc) return null;
  const field = (k: keyof typeof meta, label: string) => (
    <label className="prop-row">
      <span className="prop-label">{label}</span>
      <input value={meta[k]} onChange={(e) => setMeta({ ...meta, [k]: e.target.value })} />
    </label>
  );
  return (
    <Modal title="Document Properties" onClose={onClose}>
      {field("title", "Title")}
      {field("author", "Author")}
      {field("subject", "Subject")}
      {field("keywords", "Keywords")}
      <div className="prop-static">Pages: {doc.numPages}</div>
      <div className="prop-static">File: {doc.path ?? "(unsaved)"}</div>
      <div className="form-row" style={{ marginTop: 8 }}>
        <button className="btn primary" onClick={() => { updateDoc(doc.id, { meta, dirty: true }); onClose(); }}>Apply</button>
      </div>
    </Modal>
  );
}

// ---------------- Preferences ----------------

function PreferencesDialog({ onClose }: { onClose: () => void }) {
  const prefs = useAppStore((s) => s.preferences);
  const setPrefs = useAppStore((s) => s.setPreferences);
  const glInfo = getWebGL2Info();
  const activeBackend = resolveRenderBackend(prefs.renderBackend);
  return (
    <Modal title="Preferences" onClose={onClose} wide>
      <div className="prefs-grid">
        <fieldset>
          <legend>General</legend>
          <label className="prop-row"><span className="prop-label">Author name</span><input value={prefs.author} onChange={(e) => setPrefs({ author: e.target.value })} /></label>
          <label className="prop-row"><span className="prop-label">Interface theme</span>
            <select value={prefs.theme} onChange={(e) => setPrefs({ theme: e.target.value as never })}>
              <option value="light">Light</option><option value="dark">Dark</option><option value="contrast">High contrast</option>
            </select>
          </label>
          <label className="prop-row"><span className="prop-label">Accent</span><input type="color" value={prefs.accent} onChange={(e) => setPrefs({ accent: e.target.value })} /></label>
          <label className="prop-row"><span className="prop-label">Auto-save (min, 0=off)</span><input type="number" min={0} max={60} value={prefs.autoSaveMinutes} onChange={(e) => setPrefs({ autoSaveMinutes: Number(e.target.value) })} /></label>
        </fieldset>
        <fieldset>
          <legend>Display</legend>
          <label className="prop-row"><span className="prop-label">Default view</span>
            <select value={prefs.viewMode} onChange={(e) => setPrefs({ viewMode: e.target.value as never })}>
              <option value="single">Single page</option><option value="continuous">Continuous</option><option value="facing">Facing</option>
            </select>
          </label>
          <label className="prop-row"><span className="prop-label">Render quality</span>
            <select value={prefs.renderScale} onChange={(e) => setPrefs({ renderScale: Number(e.target.value) })}>
              <option value={0.75}>Fast</option><option value={1}>Standard</option><option value={1.5}>High</option><option value={2}>Ultra</option>
            </select>
          </label>
          <label
            className="prop-row"
            title="GPU (WebGL2) composites tiles and runs page sharpening on the graphics card for faster display. Switch to CPU (Canvas2D) for troubleshooting or older graphics drivers."
          >
            <span className="prop-label">Rendering engine</span>
            <select
              value={prefs.renderBackend ?? "auto"}
              onChange={(e) => setPrefs({ renderBackend: e.target.value as RenderBackend })}
            >
              <option value="auto">Auto (GPU when available)</option>
              <option value="gpu" disabled={!glInfo.supported}>
                GPU (WebGL2){!glInfo.supported ? " — unavailable" : ""}
              </option>
              <option value="cpu">CPU (Canvas2D)</option>
            </select>
          </label>
          <div className="prop-static">
            Active: {activeBackend === "gpu"
              ? `GPU (WebGL2${glInfo.renderer ? ` — ${glInfo.renderer}` : ""})`
              : `CPU (Canvas2D${!glInfo.supported && glInfo.reason ? ` — ${glInfo.reason}` : ""})`}
          </div>
          <label className="prop-row" title="Crisper small text and fine lines on screen. Also sharpens photos and shading; printing and saving are never affected.">
            <span className="prop-label">Sharpen page</span>
            <input type="checkbox" checked={prefs.sharpen} onChange={(e) => setPrefs({ sharpen: e.target.checked })} />
          </label>
          <label className="prop-row"><span className="prop-label">Mouse wheel</span>
            <select
              value={prefs.wheelAction}
              title="What a plain wheel does over the page — Shift+wheel always scrolls"
              onChange={(e) => setPrefs({ wheelAction: e.target.value as WheelAction })}
            >
              <option value="zoom">Zoom (Ctrl+wheel changes page)</option>
              <option value="scroll">Scroll (Ctrl+wheel zooms)</option>
            </select>
          </label>
          <div className="prop-static">
            Ctrl+← / Ctrl+→ always step back and forward a page.
          </div>
        </fieldset>
        <fieldset>
          <legend>Workspace Dark Mode</legend>
          <label
            className="prop-row"
            title="Invert the PDF drawing workspace to dark mode independently of the interface theme (Ctrl+3). Printing, flattening, and saved PDFs are never changed."
          >
            <span className="prop-label">Enable dark workspace (Ctrl+3)</span>
            <input
              type="checkbox"
              checked={!!prefs.workspaceDarkMode}
              onChange={(e) => setPrefs({ workspaceDarkMode: e.target.checked })}
            />
          </label>
          <label className="prop-row" title="Background color replacing white paper when Workspace Dark Mode is active">
            <span className="prop-label">Background color</span>
            <span className="wdm-bg-row">
              <input
                type="color"
                value={normalizeDarkBg(prefs.workspaceDarkBg)}
                onChange={(e) => setPrefs({ workspaceDarkBg: e.target.value })}
              />
              {DARK_WORKSPACE_PRESETS.map((p) => (
                <button
                  key={p.hex}
                  type="button"
                  className={`wdm-swatch ${normalizeDarkBg(prefs.workspaceDarkBg) === p.hex ? "active" : ""}`}
                  style={{ background: p.hex }}
                  title={`${p.label} (${p.hex})`}
                  onClick={() => setPrefs({ workspaceDarkBg: p.hex })}
                />
              ))}
              <button
                type="button"
                className="mini-btn"
                title="Reset Dark Mode background to pure black"
                disabled={normalizeDarkBg(prefs.workspaceDarkBg) === DEFAULT_WORKSPACE_DARK_BG}
                onClick={() => setPrefs({ workspaceDarkBg: DEFAULT_WORKSPACE_DARK_BG })}
              >
                Reset
              </button>
            </span>
          </label>
          <label
            className="prop-row"
            title="Keep embedded photographs and placed images in natural colors when off. Turn on to also invert raster photos or full-page scanned PDFs."
          >
            <span className="prop-label">Invert photographs &amp; images</span>
            <input
              type="checkbox"
              checked={!!prefs.workspaceDarkInvertPhotos}
              onChange={(e) => setPrefs({ workspaceDarkInvertPhotos: e.target.checked })}
            />
          </label>
          <div className="prop-static">
            Separate from the interface theme. Markups keep their hue with adapted lightness; printing and saving always keep original colors.
          </div>
        </fieldset>
        <fieldset>
          <legend>Measurements</legend>
          {/* Each kind of measurement carries its own unit and decimal places —
              mm lengths alongside m² areas is the usual pairing on metric drawings. */}
          <MeasurementUnits />
        </fieldset>
        <fieldset>
          <legend>Markups</legend>
          <label className="prop-row" title="Keep markup, stamp, and measurement tools armed after each placement (Pen and Highlighter always stay continuous)">
            <span className="prop-label">Reuse tools</span>
            <input type="checkbox" checked={!!prefs.reuseTools} onChange={(e) => setPrefs({ reuseTools: e.target.checked })} />
          </label>
          <label className="prop-row"><span className="prop-label">Snapping</span><input type="checkbox" checked={prefs.snapEnabled} onChange={(e) => setPrefs({ snapEnabled: e.target.checked })} /></label>
          <label className="prop-row"><span className="prop-label">…to markups</span><input type="checkbox" disabled={!prefs.snapEnabled} checked={prefs.snapToMarkups} onChange={(e) => setPrefs({ snapToMarkups: e.target.checked })} /></label>
          <label className="prop-row"><span className="prop-label">…to PDF content</span><input type="checkbox" disabled={!prefs.snapEnabled} checked={prefs.snapToContent} onChange={(e) => setPrefs({ snapToContent: e.target.checked })} /></label>
          <label className="prop-row"><span className="prop-label">Max undo levels</span><input type="number" min={10} max={500} value={prefs.maxUndo} onChange={(e) => setPrefs({ maxUndo: Number(e.target.value) })} /></label>
        </fieldset>
        <fieldset>
          <legend>Snapshot</legend>
          {/* What Snapshot and Cut Content take besides the page itself. Both
              default on, so a capture is what you see. */}
          <label className="prop-row">
            <span className="prop-label" title="Clouds, dimensions, text — anything on the markup layer inside the captured region">Include markups</span>
            <input type="checkbox" checked={prefs.snapshotIncludeMarkups} onChange={(e) => setPrefs({ snapshotIncludeMarkups: e.target.checked })} />
          </label>
          <label className="prop-row">
            <span className="prop-label" title="Comments and stamps already in the PDF, painted from their appearance streams">Include PDF annotations</span>
            <input type="checkbox" checked={prefs.snapshotIncludeAnnotations} onChange={(e) => setPrefs({ snapshotIncludeAnnotations: e.target.checked })} />
          </label>
          <div className="prop-static">
            Both are captured as vector, not pixels. Turn them off to capture the drawing as published.
          </div>
        </fieldset>
        {isTauri && (
          <fieldset>
            <legend>File manager</legend>
            <label className="prop-row" title="Right-click a Word, Markdown, text or HTML file to write a PDF beside it">
              <span className="prop-label">“Convert to PDF” in right-click menu</span>
              <input
                type="checkbox"
                checked={prefs.convertMenu}
                onChange={(e) => {
                  const on = e.target.checked;
                  setPrefs({ convertMenu: on });
                  void setConvertMenu(on, false)
                    .then((msg) => useAppStore.getState().setStatus(msg))
                    .catch((err) => void showAlert("Could not change the right-click menu", String(err)));
                }}
              />
            </label>
            <div className="prop-static">
              Writes <i>name</i>.pdf next to the file. Markdown is cleanly typeset; Word files need LibreOffice or Microsoft Word.
              On a Mac it is under Quick Actions; on Windows 11 under “Show more options”.
            </div>
          </fieldset>
        )}
      </div>
      <div className="form-row" style={{ marginTop: 8 }}>
        <button className="btn primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

// ---------------- Profiles ----------------

function ProfilesDialog({ onClose }: { onClose: () => void }) {
  const profiles = useAppStore((s) => s.profiles);
  const active = useAppStore((s) => s.activeProfile);
  const app = useAppStore();
  const setStatus = useAppStore((s) => s.setStatus);
  return (
    <Modal title="User Profiles" onClose={onClose}>
      <p>
        A profile stores your preferences, tool defaults and toolbar layout (including row order and stacked rows).
        Changes to toolbars while a profile is active are saved to that profile automatically. Export one to carry your
        setup to another computer, and import it there.
      </p>
      {profiles.length === 0 && <div className="panel-empty">No saved profiles yet</div>}
      {profiles.map((p) => (
        <div key={p.name} className="cal-row">
          <span>{p.name} {p.name === active ? "(active)" : ""}</span>
          <span>
            <button className="mini-btn" onClick={() => app.applyProfile(p.name)}>Apply</button>
            <button className="mini-btn" title="Save to a file" onClick={() => void exportProfile(p, setStatus)}>Export…</button>
            <button
              className="mini-btn"
              title="Delete this profile"
              onClick={async () => {
                const ok = await askConfirm({
                  title: "Delete profile",
                  message: `Delete the profile “${p.name}”?`,
                  confirmLabel: "Delete",
                  danger: true,
                });
                if (ok) app.deleteProfile(p.name);
              }}
            >
              ×
            </button>
          </span>
        </div>
      ))}
      <div className="form-row" style={{ marginTop: 8 }}>
        <button
          className="btn primary"
          onClick={async () => {
            const name = await askText({
              title: "Save profile",
              message: "Name for this profile:",
              initial: app.activeProfile || "My Profile",
              confirmLabel: "Save",
              hint: "Saving over an existing name replaces that profile.",
            });
            if (name) app.saveProfile(name);
          }}
        >
          Save current as profile
        </button>
        <button className="btn" onClick={() => void importProfileFile(setStatus)}>Import profile…</button>
      </div>
    </Modal>
  );
}

/** What a profile is written as and read back from — see `types.ProfileFile`. */
function profileFileText(p: Profile): string {
  const file: ProfileFile = { kind: "foenixPDF.profile", version: PROFILE_FILE_VERSION, profile: p, settingsVersion: SETTINGS_VERSION };
  return JSON.stringify(file, null, 2);
}

async function exportProfile(p: Profile, setStatus: (m: string) => void): Promise<void> {
  const text = profileFileText(p);
  const safe = p.name.replace(/[^\w.-]+/g, "-");
  if (!isTauri) {
    download(`${safe}.foenixprofile.json`, text, "application/json");
    return;
  }
  const out = await dialogSave({
    defaultPath: `${safe}.foenixprofile.json`,
    filters: [{ name: "foenixPDF profile", extensions: ["json"] }],
  });
  if (!out) return;
  try {
    await writeFileBytes(out, new TextEncoder().encode(text).buffer as ArrayBuffer);
    setStatus(`Profile "${p.name}" exported to ${out}`);
  } catch (e) {
    setStatus(`Could not export the profile: ${e}`);
  }
}

/**
 * Read a profile written on another machine. Anything that is not one of our
 * files is refused by name rather than half-applied — a settings blob from
 * somewhere else silently overwriting someone's preferences is the failure
 * worth being loud about.
 */
function parseProfileFile(text: string): Profile | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "that file is not valid JSON";
  }
  const f = parsed as Partial<ProfileFile> & Partial<Profile>;
  // accept a bare profile too — an older export, or one lifted out by hand
  const profile = (f.kind === "foenixPDF.profile" ? f.profile : (f as Profile)) as Profile | undefined;
  if (!profile || typeof profile.name !== "string" || typeof profile.preferences !== "object") {
    return "that file is not a foenixPDF profile";
  }
  if (f.kind === "foenixPDF.profile" && (f.version ?? 1) > PROFILE_FILE_VERSION) {
    return "that profile was written by a newer version of foenixPDF";
  }
  // a file that does not say came from a version that wrote settings v3
  return { ...profile, toolDefaults: migrateToolDefaults(profile.toolDefaults ?? {}, f.settingsVersion ?? 3) };
}

async function importProfileFile(setStatus: (m: string) => void): Promise<void> {
  const app = useAppStore.getState();
  const apply = (text: string) => {
    const res = parseProfileFile(text);
    if (typeof res === "string") {
      setStatus(`Import failed — ${res}`);
      return;
    }
    const name = app.importProfile(res);
    setStatus(`Profile "${name}" imported — Apply it to switch to it`);
  };

  if (!isTauri) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/json,.json";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (f) apply(await f.text());
    };
    input.click();
    return;
  }
  const picked = await dialogOpen({ multiple: false, filters: [{ name: "foenixPDF profile", extensions: ["json"] }] });
  if (!picked || Array.isArray(picked)) return;
  try {
    apply(new TextDecoder().decode(await readFileBytes(picked)));
  } catch (e) {
    setStatus(`Could not read that profile: ${e}`);
  }
}

// ---------------- Combine PDFs ----------------

function CombineDialog({ onClose }: { onClose: () => void }) {
  const [files, setFiles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const setStatus = useAppStore((s) => s.setStatus);

  const pick = async () => {
    const sel = await dialogOpen({ multiple: true, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (sel) setFiles([...files, ...(Array.isArray(sel) ? sel : [sel])]);
  };

  const run = async () => {
    if (files.length < 2) return;
    const out = await dialogSave({ defaultPath: "combined.pdf", filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (!out) return;
    setBusy(true);
    try {
      await mergePdfs(files, out);
      setStatus(`Combined ${files.length} PDFs → ${out}`);
      onClose();
    } catch (e) {
      void showAlert("Combine failed", String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!isTauri) return <Modal title="Combine PDFs" onClose={onClose}><p>Requires the desktop app.</p></Modal>;
  return (
    <Modal title="Combine PDFs" onClose={onClose}>
      <div className="form-row">
        <button className="btn" onClick={pick}>+ Add PDFs</button>
      </div>
      {files.map((f, i) => (
        <div key={i} className="cal-row">
          <span>{i + 1}. {f.split(/[\\/]/).pop()}</span>
          <span>
            <button className="mini-btn" disabled={i === 0} onClick={() => { const c = [...files]; [c[i - 1], c[i]] = [c[i], c[i - 1]]; setFiles(c); }}>↑</button>
            <button className="mini-btn" onClick={() => setFiles(files.filter((_, j) => j !== i))}>×</button>
          </span>
        </div>
      ))}
      <div className="form-row" style={{ marginTop: 8 }}>
        <button className="btn primary" disabled={files.length < 2 || busy} onClick={run}>{busy ? "Combining…" : "Combine"}</button>
      </div>
    </Modal>
  );
}

// ---------------- Batch processing ----------------

function BatchDialog({ onClose }: { onClose: () => void }) {
  const [files, setFiles] = useState<string[]>([]);
  const [kind, setKind] = useState<BatchJob["kind"] | "ocr">("stamp");
  const [stampText, setStampText] = useState("APPROVED — &[Date]");
  const [format, setFormat] = useState("pdf");
  const [recoverable, setRecoverable] = useState(true);
  const [rotateAngle, setRotateAngle] = useState(90);
  const [cropMargin, setCropMargin] = useState(36);
  const [colorMode, setColorMode] = useState("grayscale");
  const [headerText, setHeaderText] = useState("&[File]");
  const [footerText, setFooterText] = useState("Page &[Page] of &[Pages]");
  const [batesPrefix, setBatesPrefix] = useState("DOC-");
  const [batesStart, setBatesStart] = useState(1);
  const [userPassword, setUserPassword] = useState("");
  const [ownerPassword, setOwnerPassword] = useState("owner");
  const [signerName, setSignerName] = useState(useAppStore.getState().preferences.author || "Reviewer");
  const [signReason, setSignReason] = useState("Batch Approved");
  const [ocrLang, setOcrLang] = useState(useAppStore.getState().preferences.ocrLanguage || "eng");
  const [includeMarkups, setIncludeMarkups] = useState(true);
  const [outputDir, setOutputDir] = useState("");
  const [log, setLog] = useState("");
  const [busy, setBusy] = useState(false);

  const pick = async () => {
    const sel = await dialogOpen({ multiple: true, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (sel) setFiles([...files, ...(Array.isArray(sel) ? sel : [sel])]);
  };
  const pickDir = async () => {
    const sel = await dialogOpen({ directory: true });
    if (sel) setOutputDir(sel as string);
  };

  const run = async () => {
    setBusy(true);
    setLog("Running…\n");
    try {
      if (kind === "ocr") {
        await batchOcrFiles(files, ocrLang, outputDir || undefined, (m: string) => setLog((prev) => `${prev}${m}\n`));
        setLog((prev) => `${prev}\nBatch OCR complete.`);
      } else {
        const result = await runBatch({
          kind,
          files,
          stampText,
          outputDir: outputDir || undefined,
          format,
          recoverable,
          rotateAngle,
          cropMargin,
          colorMode,
          headerText,
          footerText,
          batesPrefix,
          batesStart,
          userPassword,
          ownerPassword,
          signerName,
          signReason,
          includeMarkups,
        });
        setLog(result);
      }
    } catch (e) {
      setLog(`Batch failed: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  if (!isTauri) return <Modal title="Batch Processing" onClose={onClose}><p>Requires the desktop app.</p></Modal>;
  return (
    <Modal title="Batch Processing (14 Operations)" onClose={onClose} wide>
      <div className="form-row" style={{ flexWrap: "wrap", gap: 6 }}>
        <button className="btn" onClick={pick}>+ Add PDFs ({files.length})</button>
        <select value={kind} onChange={(e) => setKind(e.target.value as never)}>
          <option value="stamp">Batch Stamp (dynamic tokens)</option>
          <option value="flatten">Batch Flatten</option>
          <option value="unflatten">Batch Unflatten</option>
          <option value="exportSummary">Batch Export Summary (PDF/CSV/XML/JSON)</option>
          <option value="headerFooter">Batch Headers, Footers &amp; Bates Numbering</option>
          <option value="colorProcess">Batch Color Processing</option>
          <option value="rotate">Batch Rotate Pages</option>
          <option value="crop">Batch Crop Margins</option>
          <option value="reduceSize">Batch Reduce File Size</option>
          <option value="encrypt">Batch Security / Password Encrypt</option>
          <option value="sign">Batch Sign &amp; Seal (PKCS#7)</option>
          <option value="exportPdfa">Batch Export PDF/A-2b</option>
          <option value="print">Batch Print</option>
          <option value="ocr">Batch OCR (Multi-Language)</option>
        </select>
        <button className="btn" onClick={pickDir}>Output folder…</button>
      </div>
      <div className="form-row" style={{ flexWrap: "wrap", gap: 6, marginTop: 6 }}>
        {kind === "stamp" && <input value={stampText} onChange={(e) => setStampText(e.target.value)} placeholder="Stamp text (&[Date], &[File])" style={{ flex: 1 }} />}
        {kind === "flatten" && (
          <label style={{ fontSize: 12 }}>
            <input type="checkbox" checked={recoverable} onChange={(e) => setRecoverable(e.target.checked)} /> Allow Markup Recovery (Unflatten)
          </label>
        )}
        {kind === "exportSummary" && (
          <select value={format} onChange={(e) => setFormat(e.target.value)}>
            <option value="pdf">Formatted PDF Summary</option>
            <option value="csv">CSV</option>
            <option value="xml">XML</option>
            <option value="json">JSON</option>
          </select>
        )}
        {kind === "headerFooter" && (
          <>
            <input value={headerText} onChange={(e) => setHeaderText(e.target.value)} placeholder="Header" />
            <input value={footerText} onChange={(e) => setFooterText(e.target.value)} placeholder="Footer" />
            <input value={batesPrefix} onChange={(e) => setBatesPrefix(e.target.value)} placeholder="Bates prefix" style={{ width: 90 }} />
            <input type="number" value={batesStart} onChange={(e) => setBatesStart(Number(e.target.value))} style={{ width: 70 }} title="Bates start #" />
          </>
        )}
        {kind === "colorProcess" && (
          <select value={colorMode} onChange={(e) => setColorMode(e.target.value)}>
            <option value="grayscale">Grayscale</option>
            <option value="blackAndWhite">Black &amp; White</option>
            <option value="colorize">Colorize</option>
          </select>
        )}
        {kind === "rotate" && (
          <select value={rotateAngle} onChange={(e) => setRotateAngle(Number(e.target.value))}>
            <option value={90}>90° CW</option>
            <option value={180}>180°</option>
            <option value={270}>270° CW</option>
          </select>
        )}
        {kind === "crop" && (
          <label style={{ fontSize: 12 }}>Margin (pt): <input type="number" value={cropMargin} onChange={(e) => setCropMargin(Number(e.target.value))} style={{ width: 70 }} /></label>
        )}
        {kind === "encrypt" && (
          <>
            <input type="password" value={userPassword} onChange={(e) => setUserPassword(e.target.value)} placeholder="Open password" />
            <input type="password" value={ownerPassword} onChange={(e) => setOwnerPassword(e.target.value)} placeholder="Owner password" />
          </>
        )}
        {kind === "sign" && (
          <>
            <input value={signerName} onChange={(e) => setSignerName(e.target.value)} placeholder="Signer name" />
            <input value={signReason} onChange={(e) => setSignReason(e.target.value)} placeholder="Reason" />
          </>
        )}
        {kind === "print" && (
          <label style={{ fontSize: 12 }}>
            <input type="checkbox" checked={includeMarkups} onChange={(e) => setIncludeMarkups(e.target.checked)} /> Include Markups
          </label>
        )}
        {kind === "ocr" && (
          <select value={ocrLang} onChange={(e) => setOcrLang(e.target.value)}>
            {OCR_LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
          </select>
        )}
      </div>
      <div className="batch-files">{outputDir || "(output next to source files)"}</div>
      <div className="batch-files">{files.slice(0, 8).map((f) => <div key={f}>{f}</div>)}{files.length > 8 && <div>…and {files.length - 8} more</div>}</div>
      <div className="form-row">
        <button className="btn primary" disabled={files.length === 0 || busy} onClick={run}>{busy ? "Running…" : "Run batch"}</button>
      </div>
      <pre className="batch-log">{log}</pre>
    </Modal>
  );
}
