import { invoke } from "@tauri-apps/api/core";
import type { OpenDoc } from "../store/docStore";
import { docRegistry, docSource, useDocStore } from "../store/docStore";
import { renderPage } from "./pdfjs";
import { useAppStore } from "../store/appStore";
import { applyOcrLayer, isTauri, ocrLayerPages, removeOcrLayer, type OcrWordSpec } from "./commands";
import { nativeFor, nativePageTextBoxes } from "./nativeRender";

export interface OcrProgress {
  page: number;
  total: number;
  status: string;
}

export interface OcrResult {
  /** Pages that were read. */
  pages: number;
  /** Words written into the document. */
  words: number;
  /** Pages left alone because they already had text of their own (1-based, for the status bar). */
  skipped: number[];
}

/** 300 dpi — what scanning software reads at; less loses small drawing text. */
const OCR_PX_PER_PT = 300 / 72;
/** Below this a "word" is usually line work Tesseract has guessed letters into. */
const MIN_CONFIDENCE = 40;
/** A page with at least this much text of its own is not a scan. */
const OWN_TEXT_CHARS = 20;
/** Helvetica's ascender over its em: what turns a line's ascent into a font size. */
const ASCENT = 0.75;

/**
 * OCR pages and write what is read into the document as an **invisible text
 * layer** (`ocr.rs`): each word placed over the pixels it was read from, so the
 * file becomes searchable and selectable here, in every other viewer, and stays
 * so once saved. One undo step for the whole run.
 *
 * With `skipText`, a page that already has text of its own — a vector drawing,
 * or a scan someone else has OCR'd — is left alone, as external PDF viewers' "skip pages
 * with text" does: reading it again only stacks a second, worse copy of every
 * word. A page whose only text is *our* last run is read again and replaced.
 *
 * Outside the desktop app there is no engine to write the layer, so the text
 * is kept in memory for the Search panel, as it always was.
 */
export async function ocrDocument(
  doc: OpenDoc,
  pages: number[], // 0-based
  lang: string,
  onProgress: (p: OcrProgress) => void,
  opts: { skipText?: boolean } = {},
): Promise<OcrResult> {
  const reg = docRegistry.get(doc.id);
  if (!reg) throw new Error("the document is no longer loaded");
  const ours = isTauri ? new Set(await ocrLayerPages(docSource(doc))) : new Set<number>();
  const layer: { page: number; words: OcrWordSpec[] }[] = [];
  const memText: Record<number, string> = { ...doc.ocrText };
  const skipped: number[] = [];
  let wordCount = 0;

  // Fast path: cross-platform native Rust OCR (macOS Apple Vision / Windows WinRT / parallel native Tesseract)
  // with single-call native `skipText` filtering inside PDFium (zero N-page IPC pre-scan loop!).
  let usedNative = false;
  if (isTauri && pages.length > 0) {
    let nState = nativeFor(doc.id);
    if (nState instanceof Promise) nState = await nState;
    if (nState === true) {
      try {
        const ownArr = [...ours];
        const chunkSize = 4;
        for (let i = 0; i < pages.length; i += chunkSize) {
          const chunk = pages.slice(i, i + chunkSize);
          onProgress({
            page: chunk[0],
            total: pages.length,
            status: `OCR page ${chunk[0] + 1} (${i + 1} of ${pages.length})…`,
          });
          const res = await invoke<{ engine: string; pages: { page: number; words: OcrWordSpec[] }[]; skipped?: number[] }>(
            "ocr_recognize_pages",
            {
              key: doc.id,
              pages: chunk,
              lang,
              skipText: !!opts.skipText,
              ownOcrPages: ownArr,
            },
          );
          if (res.skipped?.length) skipped.push(...res.skipped);
          for (const pg of res.pages) {
            wordCount += pg.words.length;
            memText[pg.page] = pg.words.map((w) => w.text).join(" ");
            layer.push(pg);
          }
        }
        usedNative = true;
      } catch {
        // Native OCR unavailable or unsupported language pack -> fall back cleanly to tesseract.js WASM.
        layer.length = 0;
        skipped.length = 0;
        wordCount = 0;
      }
    }
  }

  if (!usedNative && pages.length > 0) {
    // Filter out pages that already have text of their own before invoking WASM Tesseract.
    const todoPages: number[] = [];
    for (const p of pages) {
      if (opts.skipText && !ours.has(p)) {
        const nativeBoxes = await nativePageTextBoxes(doc.id, p);
        let chars = 0;
        if (nativeBoxes !== null) {
          for (const b of nativeBoxes) chars += b.str.trim().length;
        } else {
          const pdf = await reg.getPdf();
          const page = await pdf.getPage(p + 1);
          const tc = await page.getTextContent();
          chars = tc.items.reduce((n, it) => n + ("str" in it ? it.str.trim().length : 0), 0);
        }
        if (chars >= OWN_TEXT_CHARS) {
          skipped.push(p + 1);
          continue;
        }
      }
      todoPages.push(p);
    }
    if (todoPages.length > 0) {
      const { createWorker } = await import("tesseract.js");
      const worker = await createWorker(lang);
      try {
        const pdf = await reg.getPdf();
        let done = 0;
        for (const p of todoPages) {
          const page = await pdf.getPage(p + 1);
          onProgress({ page: p, total: todoPages.length, status: `OCR page ${p + 1} (${done + 1} of ${todoPages.length})…` });
          const canvas = document.createElement("canvas");
          await renderPage(page, canvas, OCR_PX_PER_PT / (window.devicePixelRatio || 1), 1);
          const vp = page.getViewport({ scale: 1 });
          const k = canvas.width / vp.width;
          const result = await worker.recognize(canvas);
          memText[p] = result.data.text;
          const words = toWords(result.data, k);
          wordCount += words.length;
          layer.push({ page: p, words });
          done++;
        }
      } finally {
        await worker.terminate();
      }
    }
  }

  if (!isTauri) {
    useDocStore.getState().updateDoc(doc.id, { ocrText: memText });
    return { pages: layer.length, words: wordCount, skipped };
  }
  if (layer.length) {
    // the document as it is now — it may have been edited while OCR ran
    const now = useDocStore.getState().docs.find((d) => d.id === doc.id);
    if (!now) throw new Error("the document changed while OCR was running (it was reopened or closed) — run OCR again");
    const bytes = await applyOcrLayer(docSource(now), layer);
    await swapIn(now, bytes, layer.map((l) => l.page));
  }
  return { pages: layer.length, words: wordCount, skipped };
}

/** Take every OCR layer foenixPDF wrote back out. One undo step. */
export async function removeOcr(doc: OpenDoc): Promise<number> {
  const pages = await ocrLayerPages(docSource(doc));
  if (!pages.length) return 0;
  const bytes = await removeOcrLayer(docSource(doc));
  await swapIn(doc, bytes, pages);
  return pages.length;
}

/** Only page content changed: the document keeps its markups, scales and outline (as headers.ts does). */
async function swapIn(doc: OpenDoc, bytes: ArrayBuffer, changedPages: number[]) {
  await useDocStore.getState().replaceBytes(
    doc.id,
    bytes,
    {
      markups: doc.markups,
      calibrations: doc.calibrations,
      bookmarks: doc.bookmarks,
      customColumns: doc.customColumns,
      layers: doc.layers,
      meta: doc.meta,
      ocrText: {},
    },
    { contentOnly: true, changedPages },
  );
}

interface TBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface TWord {
  text: string;
  confidence: number;
  bbox: TBox;
}
interface TLine {
  words: TWord[];
  bbox: TBox;
  baseline?: TBox & { has_baseline?: boolean };
}

/**
 * Tesseract's lines and words (canvas pixels) as view-space words. The
 * baseline is the line's, read at each word's middle, so a slightly skewed
 * scan keeps its words on the line they were printed on; the size is the one
 * that puts Helvetica's ascent at the top of the line.
 */
function toWords(data: { lines?: TLine[]; words?: TWord[] }, k: number): OcrWordSpec[] {
  const out: OcrWordSpec[] = [];
  const keep = (w: TWord) => w.confidence >= MIN_CONFIDENCE && /[\p{L}\p{N}]/u.test(w.text);
  const lines: TLine[] = data.lines?.length ? data.lines : (data.words ?? []).map((w) => ({ words: [w], bbox: w.bbox }));
  for (const line of lines) {
    const bl = line.baseline;
    const hasBl = !!bl && bl.has_baseline !== false && bl.x1 !== bl.x0;
    const baseAt = (x: number) => (hasBl ? bl!.y0 + ((bl!.y1 - bl!.y0) * (x - bl!.x0)) / (bl!.x1 - bl!.x0) : line.bbox.y1 - (line.bbox.y1 - line.bbox.y0) * 0.2);
    for (const w of line.words) {
      if (!keep(w)) continue;
      const mid = (w.bbox.x0 + w.bbox.x1) / 2;
      const base = baseAt(mid);
      const ascent = Math.max(1, base - Math.min(line.bbox.y0, w.bbox.y0));
      out.push({
        text: w.text.trim(),
        x0: w.bbox.x0 / k,
        x1: w.bbox.x1 / k,
        baseline: base / k,
        fontSize: Math.max(2, ascent / k / ASCENT),
      });
    }
  }
  return out;
}

export const OCR_LANGUAGES: { code: string; label: string }[] = [
  { code: "eng", label: "English (eng)" },
  { code: "deu", label: "German (deu)" },
  { code: "fra", label: "French (fra)" },
  { code: "spa", label: "Spanish (spa)" },
  { code: "ita", label: "Italian (ita)" },
  { code: "por", label: "Portuguese (por)" },
  { code: "nld", label: "Dutch (nld)" },
  { code: "pol", label: "Polish (pol)" },
  { code: "rus", label: "Russian (rus)" },
  { code: "swe", label: "Swedish (swe)" },
  { code: "nor", label: "Norwegian (nor)" },
  { code: "dan", label: "Danish (dan)" },
  { code: "fin", label: "Finnish (fin)" },
  { code: "jpn", label: "Japanese (jpn)" },
  { code: "chi_sim", label: "Chinese Simplified (chi_sim)" },
  { code: "chi_tra", label: "Chinese Traditional (chi_tra)" },
  { code: "kor", label: "Korean (kor)" },
  { code: "ara", label: "Arabic (ara)" },
  { code: "eng+fra", label: "English + French (eng+fra)" },
  { code: "eng+deu", label: "English + German (eng+deu)" },
  { code: "eng+spa", label: "English + Spanish (eng+spa)" },
];

/**
 * Run OCR and say what happened in the status bar: the menu's OCR Document…
 * and the page context menu's single page both come through here.
 */
export async function runOcrOn(doc: OpenDoc, pages: number[], skipText: boolean, lang?: string): Promise<void> {
  const app = useAppStore.getState();
  const useLang = (lang ?? app.preferences.ocrLanguage ?? "eng").trim() || "eng";
  try {
    const r = await ocrDocument(doc, pages, useLang, (p) => app.setStatus(p.status), { skipText });
    const skip = r.skipped.length
      ? ` — skipped ${r.skipped.length === 1 ? `page ${r.skipped[0]}` : `${r.skipped.length} pages`}, which already ${r.skipped.length === 1 ? "has" : "have"} text`
      : "";
    if (!r.pages) app.setStatus(`OCR (${useLang}): nothing to read${skip}`);
    else if (!isTauri) app.setStatus(`OCR (${useLang}) complete (${r.pages} page${r.pages === 1 ? "" : "s"}) — searchable in this session only${skip}`);
    else
      app.setStatus(
        `OCR (${useLang}): ${r.words.toLocaleString()} word${r.words === 1 ? "" : "s"} written into ${r.pages} page${r.pages === 1 ? "" : "s"} as searchable text — save to keep, Ctrl+Z undoes it${skip}`,
      );
  } catch (e) {
    app.setStatus(`OCR failed: ${e}`);
  }
}

/** Batch OCR multiple PDF files on disk, writing `-ocr.pdf` copies with invisible text layers. */
export async function batchOcrFiles(
  files: string[],
  lang: string,
  outputDir: string | undefined,
  onLog: (line: string) => void,
): Promise<void> {
  const { ocrBatchFileNative, readFileBytes, writeFileBytes } = await import("./commands");
  const useLang = (lang || "eng").trim() || "eng";
  let nativeUsable = isTauri;
  let wasmWorker: Awaited<ReturnType<(typeof import("tesseract.js"))["createWorker"]>> | null = null;

  try {
    for (let fi = 0; fi < files.length; fi++) {
      const f = files[fi];
      const sep = f.includes("\\") ? "\\" : "/";
      const base = f.split(/[\\/]/).pop() ?? "doc.pdf";
      const stem = base.replace(/\.pdf$/i, "");
      const dir = outputDir || f.slice(0, Math.max(0, f.lastIndexOf(sep)));
      const outPath = `${dir}${dir ? sep : ""}${stem}-ocr.pdf`;
      onLog(`[${fi + 1}/${files.length}] OCR ${f}…`);

      // Fast path: native Rust disk-to-disk OCR (PDFium + Apple Vision / parallel Tesseract).
      if (nativeUsable) {
        try {
          const res = await ocrBatchFileNative(f, useLang, outPath);
          onLog(`  OK (${res.engine}) → ${res.outputPath} (${res.words} words, ${res.pages} pages)`);
          continue;
        } catch (e) {
          if (String(e).includes("native_ocr_unavailable")) {
            nativeUsable = false;
          } else {
            onLog(`  FAILED: ${e}`);
            continue;
          }
        }
      }

      // Fallback when native OCR is unavailable: pdf.js + tesseract.js WASM.
      try {
        if (!wasmWorker) {
          const { createWorker } = await import("tesseract.js");
          wasmWorker = await createWorker(useLang);
        }
        const { loadPdf } = await import("./pdfjs");
        const bytes = await readFileBytes(f);
        const pdf = await loadPdf(bytes.slice(0));
        const layer: { page: number; words: OcrWordSpec[] }[] = [];
        for (let p = 0; p < pdf.numPages; p++) {
          const page = await pdf.getPage(p + 1);
          const canvas = document.createElement("canvas");
          await renderPage(page, canvas, OCR_PX_PER_PT / (window.devicePixelRatio || 1), 1);
          const vp = page.getViewport({ scale: 1 });
          const k = canvas.width / vp.width;
          const res = await wasmWorker.recognize(canvas);
          layer.push({ page: p, words: toWords(res.data, k) });
        }
        const outBytes = await applyOcrLayer({ bytes }, layer);
        await writeFileBytes(outPath, outBytes);
        onLog(`  OK → ${outPath} (${layer.reduce((n, l) => n + l.words.length, 0)} words)`);
      } catch (e) {
        onLog(`  FAILED: ${e}`);
      }
    }
  } finally {
    if (wasmWorker) await wasmWorker.terminate();
  }
}
