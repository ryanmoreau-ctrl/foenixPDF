import type { Markup, Preferences } from "../types";
import { computeMeasurement, formatArea, formatPageArea, formatPagePoints, measurementLabel, pageArea, pageLength, pageUnit } from "./measure";
import { drawnBBox, drawnOutline, enclosesArea, outlineArea } from "./geometry";
import { docRegistry, type OpenDoc } from "../store/docStore";
import { allSpacesOf, spaceForMarkup } from "./spaces";
import { computeTotals, formatCustomColumnValue, formatTotalsSummary, markupQuantities, resolveCustomColumns } from "./takeoff";
import type { PdfSummaryRequest, SummaryMarkupItem } from "./commands";
import { actualCanvasScale, renderPageAtPixelDensity } from "./pdfjs";
import { nativeFor, nativeRenderPageToCanvas } from "./nativeRender";

const CSV_COLS = [
  "Page",
  "Label",
  "Subject",
  "Type",
  "Space",
  "Author",
  "Date",
  "Status",
  "Color",
  "Layer",
  "Measurement",
  "WallArea",
  "Slope",
  "Replies",
  "Points",
  "PointUnit",
  "EnclosedArea",
  "Comment",
];

function esc(v: string): string {
  if (/[",\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

export function markupsToCSV(doc: OpenDoc, prefs: Preferences, markups?: Markup[]): string {
  const rows = markups ?? doc.markups;
  const colDefs = resolveCustomColumns(doc.customColumns, doc.customColumnDefs);
  const spaces = allSpacesOf(doc.spaces, doc.markups);
  const cols = [...CSV_COLS, ...colDefs.map((c) => c.name)];
  const lines = [cols.map(esc).join(",")];
  const sorted = [...rows].sort((a, b) => a.page - b.page || a.createdAt - b.createdAt);
  for (const m of sorted) {
    const res = computeMeasurement(m, doc.calibrations, prefs);
    const space = spaceForMarkup(m, spaces);
    const vals = [
      doc.pageLabels[m.page] ?? String(m.page + 1),
      m.label,
      m.subject,
      m.type,
      space,
      m.author,
      new Date(m.createdAt).toISOString(),
      m.status,
      m.color,
      m.layer,
      measurementLabel(m, doc.calibrations, prefs),
      res?.wallAreaSqInches ? formatArea(res.wallAreaSqInches, prefs) : "",
      m.slope ? `${m.slope} (${m.slopeMode ?? "percent"})` : "",
      String(m.replies?.length ?? 0),
      formatPagePoints(drawnOutline(m), prefs),
      pageUnit(prefs),
      enclosesArea(m) ? formatPageArea(outlineArea(m), prefs) : "",
      m.text ?? "",
      ...colDefs.map((c) => formatCustomColumnValue(m, c, colDefs, doc.calibrations, prefs)),
    ];
    lines.push(vals.map(esc).join(","));
  }
  return lines.join("\r\n");
}

export function markupsToXML(doc: OpenDoc, prefs: Preferences, markups?: Markup[]): string {
  const rows = markups ?? doc.markups;
  const colDefs = resolveCustomColumns(doc.customColumns, doc.customColumnDefs);
  const spaces = allSpacesOf(doc.spaces, doc.markups);
  const escX = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const parts = [`<?xml version="1.0" encoding="UTF-8"?>`, `<MarkupsList document="${escX(doc.name)}" exported="${new Date().toISOString()}">`];
  for (const m of rows) {
    const space = spaceForMarkup(m, spaces);
    const res = computeMeasurement(m, doc.calibrations, prefs);
    parts.push(`  <Markup id="${m.id}" type="${m.type}">`);
    parts.push(`    <Page>${m.page + 1}</Page>`);
    parts.push(`    <PageLabel>${escX(doc.pageLabels[m.page] ?? String(m.page + 1))}</PageLabel>`);
    parts.push(`    <Label>${escX(m.label)}</Label>`);
    parts.push(`    <Subject>${escX(m.subject)}</Subject>`);
    if (space) parts.push(`    <Space>${escX(space)}</Space>`);
    parts.push(`    <Author>${escX(m.author)}</Author>`);
    parts.push(`    <Date>${new Date(m.createdAt).toISOString()}</Date>`);
    parts.push(`    <Status>${escX(m.status)}</Status>`);
    parts.push(`    <Color>${m.color}</Color>`);
    parts.push(`    <Layer>${escX(m.layer)}</Layer>`);
    parts.push(`    <Measurement>${escX(measurementLabel(m, doc.calibrations, prefs))}</Measurement>`);
    if (res?.wallAreaSqInches) parts.push(`    <WallArea>${escX(formatArea(res.wallAreaSqInches, prefs))}</WallArea>`);
    parts.push(`    <Points unit="${pageUnit(prefs)}">`);
    for (const p of drawnOutline(m)) {
      parts.push(`      <Point x="${pageLength(p.x, prefs).toFixed(4)}" y="${pageLength(p.y, prefs).toFixed(4)}"/>`);
    }
    parts.push(`    </Points>`);
    if (enclosesArea(m)) parts.push(`    <EnclosedArea>${escX(formatPageArea(outlineArea(m), prefs))}</EnclosedArea>`);
    parts.push(`    <Comment>${escX(m.text ?? "")}</Comment>`);
    if (m.replies && m.replies.length > 0) {
      parts.push(`    <Replies>`);
      for (const r of m.replies) {
        parts.push(`      <Reply author="${escX(r.author)}" date="${new Date(r.createdAt).toISOString()}">${escX(r.text)}</Reply>`);
      }
      parts.push(`    </Replies>`);
    }
    for (const c of colDefs) {
      const val = formatCustomColumnValue(m, c, colDefs, doc.calibrations, prefs);
      if (val) parts.push(`    <Column name="${escX(c.name)}">${escX(val)}</Column>`);
    }
    parts.push(`  </Markup>`);
  }
  parts.push(`</MarkupsList>`);
  return parts.join("\n");
}

export function markupsToJSON(doc: OpenDoc, prefs: Preferences, markups?: Markup[]): string {
  const rows = markups ?? doc.markups;
  const colDefs = resolveCustomColumns(doc.customColumns, doc.customColumnDefs);
  const spaces = allSpacesOf(doc.spaces, doc.markups);
  return JSON.stringify(
    {
      document: doc.name,
      exported: new Date().toISOString(),
      pageUnit: pageUnit(prefs),
      markups: rows.map((m) => {
        const space = spaceForMarkup(m, spaces);
        const computedCustom: Record<string, string> = {};
        for (const c of colDefs) {
          computedCustom[c.name] = formatCustomColumnValue(m, c, colDefs, doc.calibrations, prefs);
        }
        return {
          ...m,
          space,
          pageLabel: doc.pageLabels[m.page] ?? String(m.page + 1),
          measurement: measurementLabel(m, doc.calibrations, prefs),
          computedCustom,
          pageGeometry: {
            unit: pageUnit(prefs),
            points: drawnOutline(m).map((p) => ({
              x: Number(pageLength(p.x, prefs).toFixed(4)),
              y: Number(pageLength(p.y, prefs).toFixed(4)),
            })),
            closed: enclosesArea(m),
            enclosedArea: enclosesArea(m) ? Number(pageArea(outlineArea(m), prefs).toFixed(4)) : null,
          },
        };
      }),
    },
    null,
    2,
  );
}

/** Build structured Excel takeoff request matching `src-tauri/src/xlsx.rs::XlsxExportRequest`. */
export function buildXlsxRequest(doc: OpenDoc, prefs: Preferences, markups?: Markup[]) {
  const src = (markups ?? doc.markups).filter((m) => m.type !== "space" && m.type !== "legend");
  const colDefs = resolveCustomColumns(doc.customColumns, doc.customColumnDefs);
  const spaces = allSpacesOf(doc.spaces, doc.markups);
  const rows = src.map((m) => {
    const q = markupQuantities(m, doc.calibrations, prefs);
    const space = spaceForMarkup(m, spaces);
    const custom: Record<string, string> = {};
    for (const c of colDefs) {
      custom[c.name] = formatCustomColumnValue(m, c, colDefs, doc.calibrations, prefs);
    }
    return {
      page: doc.pageLabels[m.page] ?? String(m.page + 1),
      label: m.label || "",
      subject: m.subject || m.type,
      type: m.type,
      space,
      author: m.author || "",
      status: m.status || "",
      layer: m.layer || "",
      count: q.count,
      length: q.length,
      area: q.area,
      volume: q.volume,
      wallArea: q.wallArea,
      measurement: measurementLabel(m, doc.calibrations, prefs),
      comment: m.text || "",
      custom,
    };
  });
  return {
    documentName: doc.name,
    lengthUnit: prefs.defaultUnit === "ft-in" ? "ft" : prefs.defaultUnit,
    areaUnit: prefs.areaUnit,
    volumeUnit: prefs.volumeUnit,
    customColumns: colDefs.map((c) => c.name),
    rows,
  };
}

/**
 * Compute canvas source crop rectangle and highlighted markup box inside a
 * PDF Summary thumbnail, using the canvas's actual pixel density (`scaleX`,
 * `scaleY`) rather than a nominal render scale.
 */
export function computeSummaryThumbnailCrop(
  bb: { minX: number; minY: number; maxX: number; maxY: number },
  canvasSize: { width: number; height: number },
  viewportAt1: { width: number; height: number },
  padPt = 28,
  thumbWidth = 160,
): {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  tw: number;
  th: number;
  rx: number;
  ry: number;
  rw: number;
  rh: number;
} | null {
  const { scaleX, scaleY } = actualCanvasScale(canvasSize, viewportAt1);
  const sx = Math.max(0, Math.floor((bb.minX - padPt) * scaleX));
  const sy = Math.max(0, Math.floor((bb.minY - padPt) * scaleY));
  const sw = Math.min(canvasSize.width - sx, Math.max(40, Math.ceil((bb.maxX - bb.minX + padPt * 2) * scaleX)));
  const sh = Math.min(canvasSize.height - sy, Math.max(40, Math.ceil((bb.maxY - bb.minY + padPt * 2) * scaleY)));
  if (sw <= 4 || sh <= 4) return null;
  const tw = thumbWidth;
  const th = Math.max(60, Math.min(120, Math.round((tw * sh) / sw)));
  const rx = ((bb.minX * scaleX - sx) / sw) * tw;
  const ry = ((bb.minY * scaleY - sy) / sh) * th;
  const rw = Math.max(4, (((bb.maxX - bb.minX) * scaleX) / sw) * tw);
  const rh = Math.max(4, (((bb.maxY - bb.minY) * scaleY) / sh) * th);
  return { sx, sy, sw, sh, tw, th, rx, ry, rw, rh };
}

/** Build a complete `PdfSummaryRequest`, optionally cropping per-markup thumbnails from rendered pages. */
export async function buildPdfSummaryRequest(
  doc: OpenDoc,
  prefs: Preferences,
  opts?: { markups?: Markup[]; includeThumbnails?: boolean; appendToSource?: boolean; title?: string },
): Promise<PdfSummaryRequest> {
  const src = [...(opts?.markups ?? doc.markups)]
    .filter((m) => m.type !== "legend")
    .sort((a, b) => a.page - b.page || a.createdAt - b.createdAt);
  const colDefs = resolveCustomColumns(doc.customColumns, doc.customColumnDefs);
  const spaces = allSpacesOf(doc.spaces, doc.markups);
  const reg = docRegistry.get(doc.id);
  const pageCanvases = new Map<number, { canvas: HTMLCanvasElement; widthPt: number; heightPt: number }>();
  let useRustNativeThumbs = false;
  if (opts?.includeThumbnails) {
    let ns = nativeFor(doc.id);
    if (ns instanceof Promise) ns = await ns;
    useRustNativeThumbs = ns === true;
  }

  const items: SummaryMarkupItem[] = [];
  try {
    for (const m of src) {
      const space = spaceForMarkup(m, spaces);
      let thumbnailDataUrl: string | undefined;
      let viewBbox: [number, number, number, number] | undefined;

      if (opts?.includeThumbnails) {
        const bb = drawnBBox(m);
        if (useRustNativeThumbs) {
          // Fast path: Rust `summary.rs` crops & highlights tight regions directly via PDFium in parallel!
          viewBbox = [bb.minX, bb.minY, bb.maxX, bb.maxY];
        } else if (reg) {
          try {
            let rendered = pageCanvases.get(m.page);
            if (!rendered) {
              const canvas = document.createElement("canvas");
              const native = await nativeRenderPageToCanvas(doc.id, m.page, canvas, { pxPerPt: 1.25 });
              if (native) {
                rendered = { canvas, widthPt: native.widthPt, heightPt: native.heightPt };
              } else {
                const pdf = await reg.getPdf();
                const page = await pdf.getPage(m.page + 1);
                const { widthPt, heightPt } = await renderPageAtPixelDensity(page, canvas, 1.25);
                rendered = { canvas, widthPt, heightPt };
              }
              pageCanvases.set(m.page, rendered);
            }
            const crop = computeSummaryThumbnailCrop(
              bb,
              rendered.canvas,
              { width: rendered.widthPt, height: rendered.heightPt },
              28,
              160,
            );
            if (crop) {
              const thumb = document.createElement("canvas");
              try {
                thumb.width = crop.tw;
                thumb.height = crop.th;
                const ctx = thumb.getContext("2d");
                if (ctx) {
                  ctx.fillStyle = "#ffffff";
                  ctx.fillRect(0, 0, crop.tw, crop.th);
                  ctx.drawImage(rendered.canvas, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.tw, crop.th);
                  ctx.strokeStyle = m.color || "#e5484d";
                  ctx.lineWidth = 2;
                  ctx.strokeRect(crop.rx, crop.ry, crop.rw, crop.rh);
                  thumbnailDataUrl = thumb.toDataURL("image/png");
                }
              } finally {
                thumb.width = 0;
                thumb.height = 0;
              }
            }
          } catch {
            // best-effort thumbnail
          }
        }
      }

      const custom: Record<string, string> = {};
      for (const c of colDefs) {
        const val = formatCustomColumnValue(m, c, colDefs, doc.calibrations, prefs);
        if (val) custom[c.name] = val;
      }

      items.push({
        id: m.id,
        page: m.page,
        pageLabel: doc.pageLabels[m.page] ?? String(m.page + 1),
        label: m.label || "",
        subject: m.subject || m.type,
        type: m.type,
        space,
        author: m.author || "",
        date: new Date(m.createdAt).toLocaleString(),
        status: m.status || "",
        layer: m.layer || "",
        color: m.color || "#e5484d",
        measurement: measurementLabel(m, doc.calibrations, prefs),
        comment: m.text || "",
        replies: (m.replies ?? []).map((r) => `${r.author}: ${r.text}`),
        custom,
        thumbnailDataUrl,
        ...(viewBbox ? { viewBbox } : {}),
      });
    }
  } finally {
    for (const { canvas } of pageCanvases.values()) {
      canvas.width = 0;
      canvas.height = 0;
    }
    pageCanvases.clear();
  }

  const totals = computeTotals(src, doc.calibrations, prefs, colDefs);
  const breakdown = Object.entries(statusSummary(src));

  return {
    title: opts?.title ?? `Markup Summary — ${doc.name}`,
    sourceFileName: doc.name,
    generatedAt: new Date().toLocaleString(),
    totalMarkups: src.length,
    totalsLine: formatTotalsSummary(totals, prefs),
    statusBreakdown: breakdown,
    items,
    appendToSource: !!opts?.appendToSource,
    ...(useRustNativeThumbs ? { includeThumbnails: true, docKey: doc.id } : {}),
  };
}

export function download(filename: string, content: string, mime = "text/plain") {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** Summary counts per status (for status summary bar). */
export function statusSummary(markups: Markup[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of markups) {
    const k = m.status || "(none)";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}
