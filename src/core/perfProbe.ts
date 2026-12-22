/**
 * Dev-only frame timing, printed to the `tauri dev` terminal.
 *
 * The web view's own profiler is not reachable on every platform, and "zoom is
 * not smooth" needs numbers to act on: how long frames really take, and how
 * much of each is our JavaScript versus the engine's own layout, paint and
 * compositing. `section()` times a named piece of work; a rAF loop measures
 * the real frame gaps; once a second with activity, a summary goes to Rust's
 * stderr (`perf_log`). Compiled out of release builds.
 */
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./commands";
import { readCanvasPixels } from "./glCompositor";

// also in a production bundle built with VITE_PERF=1, to measure without dev-mode React
const ENABLED = import.meta.env.DEV || import.meta.env.VITE_PERF === "1";

const sections = new Map<string, { n: number; total: number; max: number }>();
const gaps: number[] = [];
let lastFrame = 0;
let active = false;

export function section<T>(name: string, fn: () => T): T {
  if (!ENABLED) return fn();
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    record(name, performance.now() - t0);
  }
}

export function record(name: string, ms: number): void {
  if (!ENABLED) return;
  active = true;
  const s = sections.get(name) ?? { n: 0, total: 0, max: 0 };
  s.n++;
  s.total += ms;
  s.max = Math.max(s.max, ms);
  sections.set(name, s);
}

function frame(t: number) {
  if (lastFrame) gaps.push(t - lastFrame);
  lastFrame = t;
  requestAnimationFrame(frame);
}

let benchRunning = false;

function flush() {
  if (benchRunning) return;
  if (!active) {
    gaps.length = 0;
    return;
  }
  active = false;
  const g = gaps.splice(0).sort((a, b) => a - b);
  const pct = (p: number) => (g.length ? g[Math.min(g.length - 1, Math.floor(p * g.length))] : 0);
  const fps = g.length ? (1000 * g.length) / g.reduce((a, b) => a + b, 0) : 0;
  const parts = [...sections.entries()]
    .sort((a, b) => b[1].total - a[1].total)
    .map(([k, s]) => `${k} n=${s.n} avg=${(s.total / s.n).toFixed(1)} max=${s.max.toFixed(1)} sum=${s.total.toFixed(0)}`);
  sections.clear();
  const layers = [...document.querySelectorAll<SVGSVGElement>(".markup-layer")];
  const svg = layers.map((l) => `${l.width.baseVal.value.toFixed(0)}x${l.height.baseVal.value.toFixed(0)}/${l.querySelectorAll("[data-mid]").length}m`).join(",");
  const pageCanvas = document.querySelector(".page-view canvas") as HTMLCanvasElement | null;
  const zoom = pageCanvas?.dataset.level ?? "?";
  const backend = pageCanvas?.dataset.backend ?? "?";
  const line =
    `frames=${g.length} fps=${fps.toFixed(0)} gap p50=${pct(0.5).toFixed(1)} p90=${pct(0.9).toFixed(1)} max=${pct(1).toFixed(1)}ms | dpr=${window.devicePixelRatio} ` +
    `win=${window.innerWidth}x${window.innerHeight} level=${zoom} backend=${backend} svg=${svg}\n    ` +
    parts.join("\n    ");
  if (isTauri) void invoke("perf_log", { line }).catch(() => void 0);
  else console.log(line);
}

if (ENABLED) {
  requestAnimationFrame(frame);
  setInterval(flush, 1000);
}

/**
 * Scripted zoom benchmark, for comparing engine settings without a human at
 * the wheel. Run when the app is launched with FOENIX_BENCH set (any label):
 * once a page has rendered, it zooms in by synthetic wheel events for two
 * seconds, holds, zooms back out, prints frame statistics per phase through
 * `perf_log`, and quits. Dev builds only.
 */
/** Parts of the window a benchmark label can switch off, to find what costs. */
const BENCH_HIDE: Record<string, string> = {
  noshadow: ".page-view { box-shadow: none !important; }",
  hardshadow: ".page-view { box-shadow: 0 0 0 1px rgba(0,0,0,0.35), 3px 3px 0 rgba(0,0,0,0.18) !important; }",
  nosvg: ".markup-layer { display: none !important; }",
  nocanvas: ".page-view canvas { display: none !important; }",
  nochrome: ".statusbar, .toolbar, .tabbar, .menubar, .sidebar-body, .sidebar { display: none !important; }",
  nopagebg: ".page-view { background: transparent !important; }",
};

async function bench(label: string): Promise<void> {
  benchRunning = true;
  // "label@/some/dir" puts any files a test writes in that directory
  (window as unknown as { __benchDir: string }).__benchDir = label.includes("@") ? label.slice(label.indexOf("@") + 1) : "/tmp";
  const css = Object.entries(BENCH_HIDE)
    .filter(([k]) => label.includes(k))
    .map(([, v]) => v)
    .join("\n");
  if (css) {
    const st = document.createElement("style");
    st.textContent = css;
    document.head.appendChild(st);
  }
  const waitFor = async (pred: () => boolean, ms: number) => {
    const t0 = performance.now();
    while (!pred() && performance.now() - t0 < ms) await new Promise((r) => setTimeout(r, 100));
  };
  await waitFor(() => !!document.querySelector(".page-view canvas[data-level]"), 30000);
  await new Promise((r) => setTimeout(r, 3000));
  const scroller = document.querySelector(".viewport") as HTMLElement | null;
  if (!scroller) return;
  const r = scroller.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;

  const phase = async (name: string, deltaY: number, ms: number) => {
    const g: number[] = [];
    let last = 0;
    let on = true;
    const tick = (t: number) => {
      if (last) g.push(t - last);
      last = t;
      if (on) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    sections.clear();
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      if (deltaY) scroller.dispatchEvent(new WheelEvent("wheel", { deltaY, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
      await new Promise((res) => setTimeout(res, 16));
    }
    on = false;
    g.sort((a, b) => a - b);
    const pct = (p: number) => (g.length ? g[Math.min(g.length - 1, Math.floor(p * g.length))] : 0);
    const js = [...sections.entries()].map(([k, s]) => `${k}=${s.total.toFixed(0)}`).join(" ");
    const level = (document.querySelector(".page-view canvas") as HTMLCanvasElement | null)?.dataset.level;
    return `${name}: fps=${((1000 * g.length) / ms).toFixed(0)} p50=${pct(0.5).toFixed(1)} p90=${pct(0.9).toFixed(1)} max=${pct(1).toFixed(1)} level=${level} js[${js}]`;
  };

  if (label.includes("regiontest") || label.includes("zoomtest") || label.includes("flattentest") || label.includes("opentest")) {
    const lines = label.includes("opentest") ? await openTest() : label.includes("flattentest") ? await flattenTest() : label.includes("zoomtest") ? await zoomTest() : await regionTest();
    await invoke("perf_log", { line: `BENCH ${label} win=${window.innerWidth}x${window.innerHeight}\n    ${lines.join("\n    ")}` });
    await invoke("perf_exit");
    return;
  }
  const out = [
    await phase("idle", 0, 1000),
    await phase("zoom-in", -60, 2500),
    await phase("hold", 0, 1500),
    await phase("zoom-out", 60, 2500),
  ];
  await invoke("perf_log", { line: `BENCH ${label} win=${window.innerWidth}x${window.innerHeight}\n    ${out.join("\n    ")}` });
  await invoke("perf_exit");
}

if (ENABLED && isTauri) {
  void invoke<string | null>("perf_bench_label").then((label) => {
    if (label) void bench(label);
  });
}

/**
 * Region-tool self-test (`FOENIX_BENCH=regiontest`): drives the Snapshot tool
 * with synthetic pointer events between two known screen points and reports
 * where the dashed preview actually landed, pastes at a known point and
 * reports where the capture landed, then times a Cut Content end to end.
 * Every number is in client px, so "the box is not where I dragged" becomes a
 * measured offset rather than a description.
 */
async function regionTest(): Promise<string[]> {
  const out: string[] = [];
  const { useAppStore } = await import("../store/appStore");
  const { useDocStore } = await import("../store/docStore");
  const { pasteInternal } = await import("./clipboard");
  const { snapshotClip, cutContent } = await import("./contentTools");
  const frames = (n: number) => new Promise<void>((res) => { let k = 0; const f = () => (++k >= n ? res() : requestAnimationFrame(f)); requestAnimationFrame(f); });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // synthetic pointers cannot be captured; the handlers ask, so let them
  const cap = Element.prototype.setPointerCapture;
  Element.prototype.setPointerCapture = function () {};
  const fire = (el: Element, type: string, x: number, y: number, buttons: number) =>
    el.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons, pointerId: 1, isPrimary: true, bubbles: true, cancelable: true, pointerType: "mouse" }));
  const r1 = (n: number) => n.toFixed(1);
  try {
    const scroller = document.querySelector(".viewport") as HTMLElement;
    const vr = scroller.getBoundingClientRect();
    // zoom in a little so the slice-sized markup layer is offset in the page
    for (let i = 0; i < 12; i++) {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -60, clientX: vr.left + vr.width * 0.4, clientY: vr.top + vr.height * 0.4, bubbles: true, cancelable: true }));
      await sleep(16);
    }
    await sleep(1200);
    const prefs = useAppStore.getState().preferences;
    out.push(`zoom=${useAppStore.getState().panes[0]?.zoom.toFixed(3)} snap=${prefs.snapEnabled}/${prefs.snapToContent}/${prefs.snapToMarkups}`);
    useAppStore.getState().setTool("snapshot");
    await frames(2);
    const svg = document.querySelector(".page-view .markup-layer") as SVGSVGElement;
    const page = svg.closest(".page-view") as HTMLElement;
    const pr = page.getBoundingClientRect();
    const sr = svg.getBoundingClientRect();
    out.push(`page box ${r1(pr.left)},${r1(pr.top)} ${r1(pr.width)}x${r1(pr.height)}  svg box ${r1(sr.left)},${r1(sr.top)} ${r1(sr.width)}x${r1(sr.height)} viewBox=${svg.getAttribute("viewBox")}`);
    const A = { x: vr.left + vr.width * 0.3, y: vr.top + vr.height * 0.3 };
    const B = { x: vr.left + vr.width * 0.55, y: vr.top + vr.height * 0.6 };
    fire(svg, "pointerdown", A.x, A.y, 1);
    fire(svg, "pointermove", (A.x + B.x) / 2, (A.y + B.y) / 2, 1);
    fire(svg, "pointermove", B.x, B.y, 1);
    await frames(3);
    const blues = [...svg.querySelectorAll('rect[stroke="#2563eb"]')];
    out.push(`blue rects during drag: ${blues.length}`);
    const dashed = blues[blues.length - 1];
    if (dashed) {
      const d = dashed.getBoundingClientRect();
      const ptA = { x: ((A.x - pr.left) / pr.width) * 1191, y: ((A.y - pr.top) / pr.height) * 842 };
      const ptB = { x: ((B.x - pr.left) / pr.width) * 1191, y: ((B.y - pr.top) / pr.height) * 842 };
      out.push(`attrs x=${dashed.getAttribute("x")} y=${dashed.getAttribute("y")} w=${dashed.getAttribute("width")} h=${dashed.getAttribute("height")}  expected A=${r1(ptA.x)},${r1(ptA.y)} B=${r1(ptB.x)},${r1(ptB.y)}  tool=${useAppStore.getState().tool}`);
      out.push(`drag A=${r1(A.x)},${r1(A.y)} B=${r1(B.x)},${r1(B.y)}  preview=${r1(d.left)},${r1(d.top)}..${r1(d.right)},${r1(d.bottom)}  err TL=${r1(d.left - A.x)},${r1(d.top - A.y)} BR=${r1(d.right - B.x)},${r1(d.bottom - B.y)}`);
    } else out.push("drag: no dashed preview found");
    fire(svg, "pointerup", B.x, B.y, 0);
    const t0 = performance.now();
    while (!snapshotClip() && performance.now() - t0 < 10000) await sleep(50);
    const clip = snapshotClip();
    out.push(clip ? `capture ${Math.round(performance.now() - t0)}ms ${r1(clip.width)}x${r1(clip.height)}pt origin=${r1(clip.origin.x)},${r1(clip.origin.y)}` : "capture: none");
    // paste under a known cursor point
    const C = { x: vr.left + vr.width * 0.5, y: vr.top + vr.height * 0.5 };
    fire(svg, "pointermove", C.x, C.y, 0);
    pasteInternal();
    await frames(3);
    const sel = useDocStore.getState().selection[0];
    const g = sel ? document.querySelector(`[data-mid="${sel}"]`) : null;
    if (g) {
      const b = g.getBoundingClientRect();
      out.push(`paste cursor=${r1(C.x)},${r1(C.y)} landed centre=${r1(b.left + b.width / 2)},${r1(b.top + b.height / 2)} size=${r1(b.width)}x${r1(b.height)}  err=${r1(b.left + b.width / 2 - C.x)},${r1(b.top + b.height / 2 - C.y)}`);
    } else out.push("paste: nothing selected after paste");
    // cut, timed until the page is sharp again
    useAppStore.getState().setTool("select");
    const doc = useDocStore.getState().active()!;
    const toPt = (p: { x: number; y: number }) => ({ x: (p.x - pr.left) / pr.width * (doc.pageSizes[0].w), y: (p.y - pr.top) / pr.height * (doc.pageSizes[0].h) });
    const a = toPt(A), b2 = toPt(B);
    const tc = performance.now();
    sections.clear();
    await section("cut.total", () => cutContent(doc.id, 0, { x0: a.x, y0: a.y, x1: b2.x, y1: b2.y }));
    const tEngine = performance.now() - tc;
    await frames(2);
    {
      const { cacheStats } = await import("./tileCache");
      const cv = document.querySelector(".page-view canvas") as HTMLCanvasElement | null;
      out.push(`right after cut: canvas finest=${cv?.dataset.finest || "(blank)"} cache=${JSON.stringify(cacheStats())}`);
    }
    let sharp = 0;
    let lastState = "";
    while (performance.now() - tc < 15000) {
      const cv = document.querySelector(".page-view canvas") as HTMLCanvasElement | null;
      lastState = cv ? `level=${cv.dataset.level} finest=${cv.dataset.finest}` : "no canvas";
      const { cacheStats: cs } = await import("./tileCache");
      if (cv && cv.dataset.level && cv.dataset.finest === cv.dataset.level && cs().stale === 0) { sharp = performance.now() - tc; break; }
      await sleep(20);
    }
    const parts = [...sections.entries()].map(([k, v]) => `${k}=${v.total.toFixed(0)}`).join(" ");
    out.push(`cut parts: ${parts} | last canvas ${lastState}`);
    const { cacheStats } = await import("./tileCache");
    const { nativeFor } = await import("./nativeRender");
    const nd = useDocStore.getState().active();
    const nf = nd ? nativeFor(nd.id) : "no doc";
    out.push(`after cut: doc ${doc.id} -> ${nd?.id} native=${nf instanceof Promise ? "pending" : nf} cache=${JSON.stringify(cacheStats())}`);
    out.push(`cut: done ${Math.round(tEngine)}ms, page sharp again ${Math.round(sharp)}ms`);
  } catch (e) {
    out.push(`regiontest error: ${e}`);
  } finally {
    Element.prototype.setPointerCapture = cap;
  }
  return out;
}

/**
 * Zoom alignment self-test (`FOENIX_BENCH=zoomtest`): adds a rectangle at known
 * page coordinates, zooms in and out with synthetic wheel events, and on every
 * frame compares (a) where the rectangle is on screen with where its page
 * coordinates say it should be, and (b) where the raster canvas is with where
 * the page region its pixels hold should be. Both errors in screen px.
 */
async function zoomTest(): Promise<string[]> {
  const out: string[] = [];
  const { useDocStore } = await import("../store/docStore");
  const { createMarkup } = await import("./markupFactory");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const doc = useDocStore.getState().active()!;
  const P0 = { x: 300, y: 200 }, P1 = { x: 500, y: 350 };
  const m = createMarkup(doc.id, "rectangle", 0, [P0, P1]);
  useDocStore.getState().addMarkup(doc.id, m);
  useDocStore.getState().setSelection([]);
  await sleep(300);
  const ptW = doc.pageSizes[0].w, ptH = doc.pageSizes[0].h;
  const scroller = document.querySelector(".viewport") as HTMLElement;
  const vr = scroller.getBoundingClientRect();

  type Err = { mk: number; cv: number; mkBad: number; cvBad: number; frames: number; sample: string };
  const measure = (e: Err) => {
    const page = document.querySelector(".page-view") as HTMLElement;
    const pr = page.getBoundingClientRect();
    const k = pr.width / ptW;
    const g = document.querySelector(`[data-mid="${m.id}"]`);
    if (g) {
      const b = g.getBoundingClientRect();
      // stroke widens the box by up to its width each side; compare centres
      const ex = pr.left + ((P0.x + P1.x) / 2) * k, ey = pr.top + ((P0.y + P1.y) / 2) * (pr.height / ptH);
      const err = Math.hypot(b.left + b.width / 2 - ex, b.top + b.height / 2 - ey);
      e.mk = Math.max(e.mk, err);
      if (err > 2) { e.mkBad++; if (!e.sample) e.sample = `markup off by ${err.toFixed(1)}px (got ${(b.left + b.width / 2).toFixed(0)},${(b.top + b.height / 2).toFixed(0)} want ${ex.toFixed(0)},${ey.toFixed(0)}) svg viewBox=${(g.closest("svg") as SVGSVGElement).getAttribute("viewBox")} svg style=${(g.closest("svg") as SVGSVGElement).style.cssText}`; }
    }
    const cv = page.querySelector("canvas") as HTMLCanvasElement | null;
    if (cv?.dataset.origin) {
      const [ox, oy] = cv.dataset.origin.split(",").map(Number);
      const c = cv.getBoundingClientRect();
      const err = Math.hypot(c.left - (pr.left + ox * k), c.top - (pr.top + oy * (pr.height / ptH)));
      e.cv = Math.max(e.cv, err);
      if (err > 2) e.cvBad++;
    }
    e.frames++;
  };
  const run = async (name: string, deltaY: number, steps: number, at: { x: number; y: number }) => {
    const e: Err = { mk: 0, cv: 0, mkBad: 0, cvBad: 0, frames: 0, sample: "" };
    let on = true;
    const tick = () => { measure(e); if (on) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    for (let i = 0; i < steps; i++) {
      if (deltaY) scroller.dispatchEvent(new WheelEvent("wheel", { deltaY, clientX: at.x, clientY: at.y, bubbles: true, cancelable: true }));
      await sleep(16);
    }
    await sleep(deltaY ? 50 : 600);
    on = false;
    out.push(`${name}: frames=${e.frames} markup max err ${e.mk.toFixed(1)}px (${e.mkBad} frames >2px), raster max err ${e.cv.toFixed(1)}px (${e.cvBad} frames >2px)${e.sample ? "\n        " + e.sample : ""}`);
  };
  const off = { x: vr.left + vr.width * 0.7, y: vr.top + vr.height * 0.35 };
  await run("zoom-in (off-centre cursor)", -60, 60, off);
  await run("settled", 0, 1, off);
  await run("zoom-out", 60, 60, off);
  await run("settled", 0, 1, off);
  await run("zoom-in again", -60, 40, { x: vr.left + vr.width * 0.2, y: vr.top + vr.height * 0.8 });
  await run("settled", 0, 1, off);
  return out;
}

/**
 * Flatten self-test (`FOENIX_BENCH=flattentest`): adds a thick red rectangle,
 * flattens it the way the context menu does, then reads the page back — from
 * the on-screen raster (PDFium) and from a fresh pdf.js render of the new
 * bytes — and reports whether red is where the rectangle's edge was.
 */
async function flattenTest(): Promise<string[]> {
  const out: string[] = [];
  const { docSource: docSource2 } = await import("../store/docStore");
  const { useDocStore, docRegistry } = await import("../store/docStore");
  const { createMarkup } = await import("./markupFactory");
  const { flattenMarkups } = await import("./flatten");
  const { renderPageFrame } = await import("./pdfjs");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const doc = useDocStore.getState().active()!;
  const P0 = { x: 300, y: 200 }, P1 = { x: 500, y: 350 };
  const m = { ...createMarkup(doc.id, "rectangle", 0, [P0, P1]), color: "#ff0000", lineWidth: 6, opacity: 1, fillColor: "" };
  useDocStore.getState().addMarkup(doc.id, m);
  await sleep(500);
  // sample a point on the left edge, mid-height
  const probe = { x: P0.x, y: (P0.y + P1.y) / 2 };
  const isRed = (d: Uint8ClampedArray) => d[0] > 180 && d[1] < 90 && d[2] < 90;
  const sampleScreen = () => {
    const cv = document.querySelector(".page-view canvas") as HTMLCanvasElement | null;
    if (!cv?.dataset.origin) return "no canvas origin";
    const [ox, oy, ow] = cv.dataset.origin.split(",").map(Number);
    const k = cv.width / ow;
    const px = Math.round((probe.x - ox) * k), py = Math.round((probe.y - oy) * k);
    if (px < 0 || py < 0 || px >= cv.width || py >= cv.height) return `probe outside canvas (${px},${py})`;
    const d = readCanvasPixels(cv, px, py, 1, 1);
    if (!d) return "unreadable canvas";
    return `rgb(${d[0]},${d[1]},${d[2]}) ${isRed(d) ? "RED" : "not red"}`;
  };
  {
    const { buildSavePayload, docSource } = await import("../store/docStore");
    const d2 = useDocStore.getState().active()!;
    const payload = { ...buildSavePayload(d2), markups: d2.markups.filter((x) => x.id === m.id) };
    const src = docSource(d2);
    out.push(`source: ${JSON.stringify({ key: src.key, path: src.path, bytes: src.bytes?.byteLength })}`);
    out.push(`PAYLOAD ${JSON.stringify(payload)}`);
  }
  out.push(`before flatten: markups=${doc.markups.length + 1} screen raster at edge: ${sampleScreen()} (markup is SVG, raster should not be red)`);
  const t0 = performance.now();
  const ok = await flattenMarkups(doc.id, [m.id]);
  const nd = useDocStore.getState().active()!;
  out.push(`flatten ok=${ok} in ${Math.round(performance.now() - t0)}ms; doc ${doc.id.slice(0, 8)} -> ${nd.id.slice(0, 8)}; markups now ${nd.markups.length}; still has flattened id: ${nd.markups.some((x) => x.id === m.id)}`);
  await sleep(2500);
  out.push(`after flatten: screen raster (PDFium) at edge: ${sampleScreen()}`);
  // independent check of the bytes: pdf.js render of the new document
  const reg = docRegistry.get(nd.id);
  if (reg) {
    const pdf = await reg.getPdf();
    const page = await pdf.getPage(1);
    const frame = await renderPageFrame(page, { scale: 1, quality: 1 / (window.devicePixelRatio || 1), clip: { x: probe.x - 5, y: probe.y - 5, w: 10, h: 10 } }).done;
    if (frame) {
      const d = frame.getContext("2d")!.getImageData(5, 5, 1, 1).data;
      out.push(`after flatten: pdf.js render of new bytes at edge: rgb(${d[0]},${d[1]},${d[2]}) ${isRed(d) ? "RED" : "not red"}`);
    }
    {
      // a page operation reopens the same way: it must not be undone by the reopen either
      const { pageOp } = await import("./commands");
      const cur = useDocStore.getState().active()!;
      const before = cur.numPages;
      const bytes = await pageOp(docSource2(cur), { kind: "delete", pages: [before - 1] });
      const id2 = await useDocStore.getState().replaceBytes(cur.id, bytes, {});
      const after = useDocStore.getState().docs.find((d) => d.id === id2)?.numPages;
      out.push(`page delete: ${before} pages -> ${after} ${after === before - 1 ? "OK" : "REVERTED"}`);
    }
    const newBytes = await reg.getBytes();
    out.push(`new bytes: ${newBytes.byteLength} (was ${docRegistry.get(doc.id)?.bytes?.byteLength ?? "closed"})`);
  }
  return out;
}

/**
 * Second-document self-test (`FOENIX_BENCH=opentest`): with one document open,
 * opens another by path (as File → Open does) and, touching nothing, polls
 * whether its page draws — logging the tile queue's state each half-second.
 */
async function openTest(): Promise<string[]> {
  const out: string[] = [];
  const { useDocStore } = await import("../store/docStore");
  const { openPath } = await import("./actions");
  const { cacheStats } = await import("./tileCache");
  const { nativeFor } = await import("./nativeRender");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const first = useDocStore.getState().active()!;
  const second = first.path!.replace(/[^/]*$/, "sample-floorplan.pdf");
  const ink = (c: HTMLCanvasElement) => {
    if (!c.width || !c.height) return 0;
    const d = readCanvasPixels(c, 0, 0, c.width, c.height);
    if (!d) return 0;
    let n = 0;
    for (let i = 0; i < d.length; i += 4 * 97) if (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240) n++;
    return n;
  };
  const { writeFileBytes } = await import("./commands");
  const { useAppStore } = await import("../store/appStore");
  const save = async (c: HTMLCanvasElement, name: string) => {
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
    if (blob) await writeFileBytes(`${(window as unknown as { __benchDir: string }).__benchDir}/${name}.png`, await blob.arrayBuffer());
  };
  const view = () => {
    const sc = document.querySelector(".viewport") as HTMLElement;
    const pv = document.querySelector(".page-view") as HTMLElement | null;
    const pr = pv?.getBoundingClientRect(), vr = sc.getBoundingClientRect();
    const pane = useAppStore.getState().panes[useAppStore.getState().activePane];
    return `zoom=${pane?.zoom.toFixed(3)} fit=${pane?.fitMode} scroll=${sc.scrollLeft},${sc.scrollTop} viewport=${vr.width.toFixed(0)}x${vr.height.toFixed(0)} page@${pr?.left.toFixed(0)},${pr?.top.toFixed(0)} ${pr?.width.toFixed(0)}x${pr?.height.toFixed(0)}`;
  };
  // the likely real sequence: zoomed into one drawing, then another is opened
  {
    const sc = document.querySelector(".viewport") as HTMLElement;
    const vr = sc.getBoundingClientRect();
    for (let i = 0; i < 25; i++) {
      sc.dispatchEvent(new WheelEvent("wheel", { deltaY: -60, clientX: vr.left + vr.width * 0.75, clientY: vr.top + vr.height * 0.7, bubbles: true, cancelable: true }));
      await sleep(16);
    }
    await sleep(1500);
    out.push(`zoomed into first doc: ${view()}`);
  }
  let n = 0;
  for (const path of [
    second,
    first.path!.replace(/[^/]*$/, "sample-multipage.pdf"),
    first.path!.replace(/[^/]*$/, "test01.pdf"),
  ]) {
    const t0 = performance.now();
    await openPath(path);
    const doc = useDocStore.getState().active()!;
    out.push(`opened ${doc.name} (${doc.id.slice(0, 8)}) in ${Math.round(performance.now() - t0)}ms; ${view()}`);
    n++;
    let drawn = 0;
    for (let i = 0; i < 12; i++) {
      await sleep(500);
      const cvs = [...document.querySelectorAll<HTMLCanvasElement>(".page-view canvas")];
      const st = cvs.map((c) => `${c.width}x${c.height} lvl=${c.dataset.level ?? "-"} fin=${c.dataset.finest || "(blank)"} ink=${ink(c)}`).join(" | ");
      const nf = nativeFor(doc.id);
      out.push(`  t+${(i + 1) * 0.5}s canvases[${st}] native=${nf instanceof Promise ? "pending" : nf} cache=${JSON.stringify(cacheStats())}`);
      if (cvs.some((c) => ink(c) > 50)) { drawn = (i + 1) * 500; break; }
    }
    out.push(`  => ${drawn ? `drew after ~${drawn}ms` : "NEVER DREW without interaction"}; ${view()}`);
    const cv = document.querySelector(".page-view canvas") as HTMLCanvasElement | null;
    if (cv) await save(cv, `open${n}`);
  }
  // back to the first document: its own zoom and scroll should come back
  useDocStore.getState().setActive(first.id);
  await sleep(1500);
  out.push(`back to ${first.name}: ${view()}`);
  // an edit reopens under a new id and must keep the view
  const before = view();
  const { eraseContent } = await import("./contentTools");
  await eraseContent(first.id, 0, { x0: 10, y0: 10, x1: 20, y1: 20 });
  await sleep(1000);
  const after = view();
  out.push(`after an erase: ${after}  ${before.split(" page@")[0] === after.split(" page@")[0] ? "VIEW KEPT" : "VIEW CHANGED (was " + before + ")"}`);
  return out;
}
