/**
 * First-page previews for files the app is *not* holding open — the thumbnails
 * down the File Access panel.
 *
 * A recents entry is a path, so a preview costs a full file read plus a pdf.js
 * open, and the panel can be showing dozens of rows at once. Three things keep
 * that affordable:
 *
 * - **One at a time.** Renders queue behind each other rather than opening a
 *   dozen documents at once; several 40 MB sheets in flight together is enough
 *   to stall the viewer that is sharing the same worker port.
 * - **Cached to disk.** Previews outlive the session, keyed by the file's size
 *   and mtime, so reopening the panel re-reads nothing and a file that changed
 *   on disk still re-renders.
 * - **Rendered on demand.** Callers ask only for rows that have scrolled into
 *   view (see `FilesPanel`).
 */
import { isTauri, readAppFile, readFileBytes, writeAppFile, type FileStamp } from "./commands";
import { nativeFilePreviewBlob } from "./nativeRender";
import { closingPdf, commitFrame, loadPdf, renderPageFrame } from "./pdfjs";

/** Width of a stored preview in CSS px. Rows draw it smaller; extra covers HiDPI. */
const PREVIEW_W = 160;
/** How many previews the on-disk cache keeps, least-recently-used dropped first. */
const CACHE_MAX = 120;
/**
 * Files past this size get no preview.
 *
 * A preview costs the whole file across the Tauri bridge, and a set of shop
 * drawings runs to hundreds of megabytes — a thumbnail is not worth stalling the
 * app for that long. Callers show the plain placeholder instead.
 */
export const PREVIEW_MAX_BYTES = 128 * 1024 * 1024;
const CACHE_FILE = "file-previews.json";

interface Entry {
  /** JPEG data URL of the first page. */
  url: string;
  /** `size:modified` of the file it was rendered from. */
  stamp: string;
  /** When it was last handed out — what LRU eviction orders by. */
  used: number;
}

type Cache = Record<string, Entry>;

let cache: Cache = {};
let loaded: Promise<void> | null = null;
/** Writes are coalesced: a scroll can touch twenty rows in a second. */
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Paths whose render already failed, so a broken file is not retried per scroll. */
const failed = new Set<string>();
/** Tail of the render queue — see the module comment on why renders are serial. */
let queue: Promise<unknown> = Promise.resolve();

function stampKey(s: FileStamp): string {
  return `${s.size}:${s.modified}`;
}

async function loadCache(): Promise<void> {
  // Desktop mode stores raw JPEGs natively in `~/.foenixPDF/cache/file-previews/`
  // via `render_file_preview`, avoiding multi-MB base64 JSON parses on startup.
  if (isTauri) return;
  if (!loaded) {
    loaded = (async () => {
      try {
        const raw = await readAppFile(CACHE_FILE);
        if (raw) {
          const parsed = JSON.parse(raw) as Cache;
          // A hand-edited or half-written file must not take the panel down
          // with it; anything that is not an entry is simply dropped.
          if (parsed && typeof parsed === "object") {
            for (const [path, e] of Object.entries(parsed)) {
              if (e && typeof e.url === "string" && typeof e.stamp === "string") {
                cache[path] = { url: e.url, stamp: e.stamp, used: e.used ?? 0 };
              }
            }
          }
        }
      } catch {
        /* start empty */
      }
    })();
  }
  return loaded;
}

function scheduleSave(): void {
  if (isTauri) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const entries = Object.entries(cache);
    if (entries.length > CACHE_MAX) {
      entries.sort((a, b) => b[1].used - a[1].used);
      cache = Object.fromEntries(entries.slice(0, CACHE_MAX));
    }
    void writeAppFile(CACHE_FILE, JSON.stringify(cache)).catch(() => void 0);
  }, 1500);
}

/** A cached preview for `path`, if one was rendered from this exact file. */
export async function cachedPreview(path: string, stamp: FileStamp): Promise<string | null> {
  await loadCache();
  const e = cache[path];
  if (!e || e.stamp !== stampKey(stamp)) return null;
  e.used = Date.now();
  return e.url;
}

async function render(path: string): Promise<string | null> {
  // Fast path: Rust `render_file_preview` serves raw JPEG bytes from its 64 MB
  // on-disk LRU cache (`~/.foenixPDF/cache/file-previews/`) or renders off-thread
  // via PDFium without copying the PDF or writing base64 JSON.
  const nativeBlob = await nativeFilePreviewBlob(path, PREVIEW_W, 200);
  if (nativeBlob) return URL.createObjectURL(nativeBlob);
  const bytes = await readFileBytes(path);
  const pdf = await loadPdf(bytes);
  try {
    const page = await pdf.getPage(1);
    const view = page.getViewport({ scale: 1 });
    // `quality` divides out the device ratio: a preview is a fixed-size stored
    // image, not something that should get four times heavier on a Retina Mac.
    const frame = await renderPageFrame(page, {
      scale: PREVIEW_W / view.width,
      quality: 1 / (window.devicePixelRatio || 1),
    }).done;
    if (!frame) return null;
    const out = document.createElement("canvas");
    commitFrame(out, frame);
    // JPEG, not PNG: these live in a JSON file that is rewritten as a whole, and
    // a page of line work is several times smaller this way.
    return out.toDataURL("image/jpeg", 0.72);
  } finally {
    closingPdf(pdf.destroy().catch(() => void 0));
  }
}

/**
 * The first-page preview for `path`, rendering it if the cache has nothing for
 * this version of the file. Resolves to `null` when the file cannot be read or
 * rendered — a missing or corrupt file gets the placeholder, not an error.
 */
export async function filePreview(path: string, stamp: FileStamp): Promise<string | null> {
  if (!stamp.exists || failed.has(path)) return null;
  // A cached preview of an over-sized file is still worth showing; only the
  // render is skipped.
  if (stamp.size > PREVIEW_MAX_BYTES) return cachedPreview(path, stamp);
  const hit = await cachedPreview(path, stamp);
  if (hit) return hit;

  const run = queue.then(() => render(path).catch(() => null));
  // The queue must not stop at the first failure, and it holds only the
  // sequencing — the result is taken from `run`.
  queue = run.catch(() => null);
  const url = await run;
  if (!url) {
    failed.add(path);
    return null;
  }
  cache[path] = { url, stamp: stampKey(stamp), used: Date.now() };
  scheduleSave();
  return url;
}

/** Drop a file's preview (and its failure mark), e.g. when its row is removed. */
export function forgetPreview(path: string): void {
  const prev = cache[path];
  if (prev?.url.startsWith("blob:")) URL.revokeObjectURL(prev.url);
  delete cache[path];
  failed.delete(path);
  scheduleSave();
}
