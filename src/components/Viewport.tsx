import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { section } from "../core/perfProbe";
import { PageView } from "./PageView";
import { replacementOf, useDocStore, type OpenDoc } from "../store/docStore";
import { isCycling } from "../core/markupCycle";
import { useAppStore } from "../store/appStore";
import { fromInches } from "../core/measure";
import { uid } from "../core/id";
import { isForegroundBusy, onForegroundIdle, prefetchPages, type PrefetchPageTarget } from "../core/tileCache";
import { scheduleThumbPrewarm } from "../core/thumbCache";
import { useRenderBus } from "../store/renderBus";

/**
 * Zoom applied per pixel of wheel travel. A 100px notch gives ~1.19x, close to
 * the old fixed step, but a trackpad's small deltas now scale proportionally
 * instead of each one jumping a whole notch.
 */
const ZOOM_PER_PX = 0.0017;

/** Zoom bounds, 1% to 6400%. */
const MIN_ZOOM = 0.01;
const MAX_ZOOM = 64;

/**
 * The most the zoom may change in a single frame.
 *
 * A wheel notch is worth 1.23x, and a fast flick of the scroll wheel lands
 * several notches inside one frame: three is 1.84x, and seven such frames — an
 * eighth of a second — covers the entire 1%..6400% range. Applied as it
 * arrives, that does not read as zooming at all. The view simply leaves, and
 * what it lands on is an unrecognisable fragment of the drawing.
 *
 * So a frame spends at most this much and *carries the rest forward*: the zoom
 * the wheel asked for still happens in full, it just glides there over a few
 * frames instead of teleporting. Anything under one notch per frame — which is
 * any ordinary scroll — is below the cap and completely unaffected.
 */
const MAX_ZOOM_PER_FRAME = 1.12;

/** Wheel travel (px) that counts as one page turn, and the floor between turns. */
const WHEEL_PAGE_THRESHOLD = 40;
const WHEEL_PAGE_COOLDOWN = 180;

/**
 * Screenfuls of pages kept mounted either side of the viewport.
 *
 * One screen is enough that a page is live well before it is scrolled to at any
 * plausible speed, and small enough that the mounted set stays in single figures
 * on a drawing set of any length.
 */
const MOUNT_MARGIN = 1;

/**
 * The page the cursor is over — the anchor a zoom pivots around.
 *
 * The page element is the right thing to measure because its box is exactly the
 * page size times the zoom. The scroll content around it is not: the viewport's
 * padding, the centring of a page narrower than the window, and the gaps between
 * pages are all fixed sizes that stay put as the zoom changes, so anchoring off
 * scroll offsets alone drifts — the more so the further the zoom travels.
 *
 * With the cursor in the gutter, the nearest page still gives a sane pivot.
 */
function anchorPage(scroller: HTMLElement, clientX: number, clientY: number): HTMLElement | null {
  const hit = (document.elementFromPoint(clientX, clientY) as HTMLElement | null)?.closest(".page-shell") as HTMLElement | null;
  if (hit && scroller.contains(hit)) return hit;
  let best: HTMLElement | null = null;
  let bestDist = Infinity;
  for (const el of scroller.querySelectorAll<HTMLElement>(".page-shell")) {
    const r = el.getBoundingClientRect();
    const dx = Math.max(r.left - clientX, 0, clientX - r.right);
    const dy = Math.max(r.top - clientY, 0, clientY - r.bottom);
    const d = dx * dx + dy * dy;
    if (d < bestDist) {
      bestDist = d;
      best = el;
    }
  }
  return best;
}

/**
 * Main scrollable PDF viewport. Handles page layout (single/continuous/facing),
 * zoom, and navigation.
 *
 * Zoom/page/scroll live on the **pane**, not the document, so two splits showing
 * the same file can look at different areas of it. `paneIndex` says which pane's
 * view state this viewport owns.
 */
/**
 * The view each document was last left at, so switching back to a tab returns
 * to it. Zoom and scroll live on the *pane* (that is what lets two splits of
 * one file show different areas), so when a pane changes document the old one's
 * view has to be put somewhere — and the new one's taken from here, or fitted.
 */
const savedViews = new Map<string, { zoom: number; fitMode: "custom" | "fit-page" | "fit-width"; currentPage: number; left: number; top: number }>();

export const Viewport = React.memo(function Viewport({ doc, paneIndex = 0 }: { doc: OpenDoc; paneIndex?: number }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [scrollerReady, setScrollerReady] = useState(false);
  const setStatus = useAppStore((s) => s.setStatus);
  const pane = useAppStore((s) => s.panes[paneIndex]);
  const setPaneView = useAppStore((s) => s.setPaneView);
  const isActivePane = useAppStore((s) => s.activePane === paneIndex);
  const [spaceDown, setSpaceDown] = useState(false);

  const view = pane ?? { zoom: 1, fitMode: "fit-page" as const, currentPage: 0, scrollTop: 0 };
  const setView = useCallback(
    (patch: { zoom?: number; fitMode?: "custom" | "fit-page" | "fit-width"; currentPage?: number; scrollTop?: number }) =>
      setPaneView(paneIndex, patch),
    [paneIndex, setPaneView],
  );

  /**
   * The last page there is. A page operation reopens the document with fewer
   * pages and keeps the view exactly as it was, so deleting the sheet being read
   * — the last one, say — left the pane on a page that no longer existed: a
   * blank sheet numbered past the end, "5 / 4" in the toolbar. The pane's page
   * is pulled back in whenever the count drops below it, and single-page view
   * clamps as it renders too, so not even one frame shows the phantom.
   */
  const lastPage = Math.max(0, doc.numPages - 1);

  const fitZoomFor = useCallback(
    (mode: "fit-page" | "fit-width", pageIdx: number, scroller: HTMLElement | null): number | null => {
      if (!scroller) return null;
      const availW = scroller.clientWidth - 40;
      const availH = scroller.clientHeight - 40;
      if (availW <= 16 || availH <= 16) return null;
      const size = doc.pageSizes[pageIdx] ?? { w: 612, h: 792 };
      const rot = doc.pageRotations[pageIdx] ?? 0;
      const swapped = rot === 90 || rot === 270;
      const ptW = Math.max(1, swapped ? size.h : size.w);
      const ptH = Math.max(1, swapped ? size.w : size.h);
      const z = mode === "fit-width" ? availW / ptW : Math.min(availW / ptW, availH / ptH);
      return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
    },
    [doc.pageSizes, doc.pageRotations],
  );

  /**
   * A pane switching document. Opening a second file used to inherit the first
   * one's zoom and scroll — zoomed 9x into a big sheet, a smaller drawing then
   * sat entirely off screen and looked like a blank page that would not
   * render. A byte-level edit also arrives as a new id, and *that* must keep the
   * view, so it is told apart by `replacementOf`.
   */
  const prevDocRef = useRef(doc.id);
  const prevViewRef = useRef(view);
  /** Set when this effect has decided the view for a document change, so the fit effect below stands down for it. */
  const skipFitRef = useRef(false);

  // Derive the exact fit zoom synchronously during render whenever the scroller
  // already has layout dimensions so `PageView` paints at the true scale on
  // Frame 0 (zero throwaway zoom=1 tile render, zero phantom ZOOM_SETTLE_MS lag).
  const docSwitched = prevDocRef.current !== doc.id;
  const isReplacement = docSwitched && replacementOf(doc.id) === prevDocRef.current;
  const savedForDoc = docSwitched && !isReplacement ? savedViews.get(doc.id) : undefined;
  const effectiveFitMode =
    docSwitched && !isReplacement ? (savedForDoc ? savedForDoc.fitMode : "fit-page") : view.fitMode;
  const rawPage =
    docSwitched && !isReplacement ? (savedForDoc ? savedForDoc.currentPage : doc.currentPage ?? 0) : view.currentPage;
  const activePage = Math.max(0, Math.min(rawPage, lastPage));
  const computedFit =
    effectiveFitMode !== "custom" ? fitZoomFor(effectiveFitMode, activePage, scrollerRef.current) : null;
  const scale =
    docSwitched && !isReplacement && savedForDoc && savedForDoc.fitMode === "custom"
      ? savedForDoc.zoom
      : computedFit ?? view.zoom;
  const deferPaint = effectiveFitMode !== "custom" && !scrollerReady;

  useLayoutEffect(() => {
    if (!scrollerReady && scrollerRef.current) setScrollerReady(true);
  }, [scrollerReady]);

  useEffect(() => {
    // the live page, not this render's: switching document sets the incoming
    // one's page in a layout effect, and the outgoing page must not undo it
    const live = useAppStore.getState().panes[paneIndex]?.currentPage ?? 0;
    if (live <= lastPage) return;
    // This pane alone — not through setView, whose Synchronize Document would
    // copy the shorter document's last page onto every other split and hold a
    // longer one there.
    useAppStore.setState((s) => ({ panes: s.panes.map((p, k) => (k === paneIndex ? { ...p, currentPage: lastPage } : p)) }));
  }, [lastPage, view.currentPage, paneIndex]);

  /**
   * Mirror the focused split's page onto the document.
   *
   * The panes own the view state — that is what lets two splits sit on
   * different sheets of one file — but a document-level answer to "which page
   * is showing" is what everything outside a viewport asks for: paste in place,
   * Select All, a new bookmark, the toolbar's page box. Only the active pane
   * writes, so the answer follows the split the user is working in.
   */
  useEffect(() => {
    if (isActivePane) useDocStore.getState().updateDoc(doc.id, { currentPage: Math.min(view.currentPage, lastPage) });
  }, [isActivePane, doc.id, view.currentPage, lastPage]);

  // Track page-turn direction so lookahead biases forward (`+1, +2, -1, +3`) when
  // reading forward and backward (`-1, -2, +1, -3`) when paging backward.
  const prevPageRef = useRef(activePage);
  const pageDirRef = useRef<1 | -1>(1);
  if (activePage !== prevPageRef.current) {
    pageDirRef.current = activePage > prevPageRef.current ? 1 : -1;
    prevPageRef.current = activePage;
  }

  // Completion-triggered, direction-aware adjacent-page prefetch: starts the
  // instant the active page's foreground tiles finish (or after 35 ms if the
  // active page was already an instant cache hit) so flipping pages is 0 ms.
  useEffect(() => {
    if (!isActivePane || doc.numPages <= 1 || deferPaint) return;
    const cur = activePage;
    const dir = pageDirRef.current;
    let fired = false;
    let timer = 0;

    const runPrefetch = () => {
      if (fired) return;
      fired = true;
      window.clearTimeout(timer);
      const scroller = scrollerRef.current;
      const viewportW = scroller ? Math.max(0, scroller.clientWidth) : undefined;
      const viewportH = scroller ? Math.max(0, scroller.clientHeight) : undefined;
      const order = [cur + dir, cur + dir * 2, cur - dir, cur + dir * 3];
      const targets: PrefetchPageTarget[] = [];
      const seen = new Set<number>();
      for (const p of order) {
        if (p < 0 || p >= doc.numPages || seen.has(p)) continue;
        seen.add(p);
        const size = doc.pageSizes[p] ?? { w: 612, h: 792 };
        const rot = doc.pageRotations[p] ?? 0;
        const swapped = rot === 90 || rot === 270;
        const targetScale =
          effectiveFitMode !== "custom" ? fitZoomFor(effectiveFitMode, p, scroller) ?? scale : scale;
        targets.push({
          page: p,
          ptW: swapped ? size.h : size.w,
          ptH: swapped ? size.w : size.h,
          scale: targetScale,
          viewportW,
          viewportH,
        });
      }
      if (targets.length > 0) prefetchPages(doc.id, targets);
      // Also quietly pre-warm surrounding thumbnails in the background (yields to foreground tiles)
      scheduleThumbPrewarm({
        docId: doc.id,
        numPages: doc.numPages,
        pageSizes: doc.pageSizes,
        pageRotations: doc.pageRotations,
        focusPage: cur,
        renderWidth: useAppStore.getState().thumbSize,
        tick: useRenderBus.getState().tick,
        windowSize: 20,
      });
    };

    const offIdle = onForegroundIdle(runPrefetch);
    // If active page was already an instant cache hit (not busy), start promptly after 35 ms;
    // otherwise wait up to 250 ms or until `onForegroundIdle` fires immediately on tile completion.
    timer = window.setTimeout(runPrefetch, isForegroundBusy() ? 250 : 35);
    return () => {
      offIdle();
      window.clearTimeout(timer);
    };
  }, [isActivePane, doc.id, doc.numPages, doc.pageSizes, doc.pageRotations, activePage, scale, effectiveFitMode, fitZoomFor, deferPaint]);

  const pageBox = useCallback(
    (i: number) => {
      const size = doc.pageSizes[i] ?? { w: 612, h: 792 };
      const rot = doc.pageRotations[i] ?? 0;
      const swapped = rot === 90 || rot === 270;
      return { w: (swapped ? size.h : size.w) * scale, h: (swapped ? size.w : size.h) * scale };
    },
    [doc.pageSizes, doc.pageRotations, scale],
  );

  const goToPage = useCallback(
    (p: number) => {
      const clamped = Math.max(0, Math.min(doc.numPages - 1, p));
      setView({ currentPage: clamped });
      if (doc.viewMode === "single") return;
      const el = scrollerRef.current?.querySelector(`[data-page="${clamped}"]`);
      if (el) {
        el.scrollIntoView({ block: "start", behavior: "auto" });
        const scroller = scrollerRef.current;
        if (scroller) scroller.scrollTop -= 8;
      }
    },
    [doc.numPages, doc.viewMode, setView],
  );

  // Fit modes
  const applyFit = useCallback(
    (mode: "fit-page" | "fit-width", pageIdx = Math.min(view.currentPage, lastPage)) => {
      const z = fitZoomFor(mode, pageIdx, scrollerRef.current);
      if (z === null) return;
      const liveZoom = useAppStore.getState().panes[paneIndex]?.zoom ?? view.zoom;
      const liveMode = useAppStore.getState().panes[paneIndex]?.fitMode ?? view.fitMode;
      if (liveMode === mode && Math.abs(liveZoom - z) < 1e-5) return;
      setView({ zoom: z, fitMode: mode });
    },
    [view.currentPage, view.zoom, view.fitMode, lastPage, fitZoomFor, paneIndex, setView],
  );

  useLayoutEffect(() => {
    const prev = prevDocRef.current;
    const prevView = prevViewRef.current;
    prevDocRef.current = doc.id;
    if (prev === doc.id) return;
    // decided here; the fit effect, which also runs on a document change, would
    // otherwise refit with the outgoing document's mode and undo it
    skipFitRef.current = true;
    if (replacementOf(doc.id) === prev) return; // the same document, edited: keep the view exactly
    const scroller = scrollerRef.current;
    savedViews.set(prev, {
      zoom: prevView.zoom,
      fitMode: prevView.fitMode,
      currentPage: prevView.currentPage,
      left: scroller?.scrollLeft ?? 0,
      top: scroller?.scrollTop ?? 0,
    });
    const saved = savedViews.get(doc.id);
    if (saved) {
      const z = saved.fitMode !== "custom" ? fitZoomFor(saved.fitMode, saved.currentPage, scroller) ?? saved.zoom : saved.zoom;
      setView({ zoom: z, fitMode: saved.fitMode, currentPage: saved.currentPage });
      // after the restored zoom has laid the pages out at their real size
      requestAnimationFrame(() => {
        if (!scroller) return;
        scroller.scrollLeft = saved.left;
        scroller.scrollTop = saved.top;
      });
    } else {
      const targetPage = Math.max(0, Math.min(doc.currentPage ?? 0, lastPage));
      const z = fitZoomFor("fit-page", targetPage, scroller);
      setView({ ...(z !== null ? { zoom: z } : {}), fitMode: "fit-page", currentPage: targetPage });
      if (scroller) scroller.scrollTo(0, 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id]);
  prevViewRef.current = view;

  useLayoutEffect(() => {
    if (skipFitRef.current) {
      skipFitRef.current = false;
      return;
    }
    if (view.fitMode !== "custom") applyFit(view.fitMode);
    // doc.id too: switching to another document already in fit-page mode must
    // fit *its* page, not keep the zoom that fitted the last one
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.fitMode, view.currentPage, doc.id]);

  // Re-fit on container resize
  const refitRef = useRef<() => void>(() => {});
  useEffect(() => {
    refitRef.current = () => {
      if (view.fitMode !== "custom") applyFit(view.fitMode);
    };
  });
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    // Observed once, through a ref: `applyFit` takes a new identity on every
    // zoom step, and tearing down and rebuilding the observer that often is
    // work in the middle of the gesture that has to stay smooth.
    const obs = new ResizeObserver(() => refitRef.current());
    obs.observe(scroller);
    return () => obs.disconnect();
  }, []);

  /**
   * Previous and next view — the mouse's back and forward buttons (and
   * Alt+Left / Alt+Right), as AEC PDF Previous View / Next View.
   *
   * A view is recorded once it has settled: half a second with no scrolling or
   * zooming. Only a real change counts — another page, another zoom, or a pan
   * of more than half a screen — so reading down a sheet does not leave a trail
   * of near-identical stops. Going back and then somewhere new drops the views
   * ahead, the way a browser does. The history belongs to this pane and this
   * document; an edit that reopens the document under a new id keeps it.
   */
  type ViewStop = { zoom: number; fitMode: "custom" | "fit-page" | "fit-width"; currentPage: number; left: number; top: number };
  const historyRef = useRef<{ docId: string; stops: ViewStop[]; at: number; restoring: boolean }>({ docId: doc.id, stops: [], at: -1, restoring: false });
  const viewRef = useRef(view);
  viewRef.current = view;
  const settleTimer = useRef(0);
  const recordView = useCallback(() => {
    const h = historyRef.current;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (h.docId !== doc.id) {
      const edited = replacementOf(doc.id) === h.docId;
      historyRef.current = { docId: doc.id, stops: edited ? h.stops : [], at: edited ? h.at : -1, restoring: false };
    }
    const hh = historyRef.current;
    const v = viewRef.current;
    const stop: ViewStop = { zoom: v.zoom, fitMode: v.fitMode, currentPage: v.currentPage, left: scroller.scrollLeft, top: scroller.scrollTop };
    if (hh.restoring) {
      // where a back/forward landed: the stop it went to, as it actually came out
      hh.restoring = false;
      if (hh.stops[hh.at]) hh.stops[hh.at] = stop;
      return;
    }
    const last = hh.stops[hh.at];
    if (last) {
      const samePage = last.currentPage === stop.currentPage;
      const sameZoom = Math.abs(last.zoom / stop.zoom - 1) < 0.01;
      const near = Math.abs(last.left - stop.left) < scroller.clientWidth / 2 && Math.abs(last.top - stop.top) < scroller.clientHeight / 2;
      if (samePage && sameZoom && near) return;
    }
    hh.stops = [...hh.stops.slice(0, hh.at + 1), stop].slice(-100);
    hh.at = hh.stops.length - 1;
  }, [doc.id]);
  const scheduleRecord = useCallback(() => {
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(recordView, 500);
  }, [recordView]);
  useEffect(() => {
    scheduleRecord();
  }, [view.zoom, view.currentPage, doc.id, scheduleRecord]);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    scroller.addEventListener("scroll", scheduleRecord, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", scheduleRecord);
      window.clearTimeout(settleTimer.current);
    };
  }, [scheduleRecord]);
  const stepView = useCallback(
    (dir: -1 | 1) => {
      window.clearTimeout(settleTimer.current);
      recordView(); // where we are now is a stop too, or Back would skip it
      const h = historyRef.current;
      const to = h.at + dir;
      const stop = h.stops[to];
      if (!stop) {
        setStatus(dir < 0 ? "No previous view" : "No next view");
        return;
      }
      h.at = to;
      h.restoring = true;
      setView({ zoom: stop.zoom, fitMode: stop.fitMode, currentPage: stop.currentPage });
      // after the zoom has laid the pages out at their size (and any fit has run)
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const scroller = scrollerRef.current;
          if (!scroller) return;
          scroller.scrollLeft = stop.left;
          scroller.scrollTop = stop.top;
          scheduleRecord();
        }),
      );
      setStatus(`${dir < 0 ? "Previous" : "Next"} view — page ${stop.currentPage + 1}, ${Math.round(stop.zoom * 100)}%`);
    },
    [recordView, scheduleRecord, setView, setStatus],
  );
  useEffect(() => {
    if (!isActivePane) return;
    // Back is button 3, forward button 4. Swallowed on press as well as acted
    // on at release, so the webview never treats them as its own navigation.
    const swallow = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) e.preventDefault();
    };
    const onUp = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      stepView(e.button === 3 ? -1 : 1);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      stepView(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("mousedown", swallow, true);
    window.addEventListener("mouseup", onUp, true);
    window.addEventListener("auxclick", swallow, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", swallow, true);
      window.removeEventListener("mouseup", onUp, true);
      window.removeEventListener("auxclick", swallow, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [isActivePane, stepView]);

  // Wheel: zoom / page-change / scroll, per `preferences.wheelAction`.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;

    // Trackpads and free-spinning wheels emit a stream of small deltas; pages
    // would flip through the whole document from one flick. Accumulate to a
    // notch's worth of travel and rate-limit what gets through.
    let pageAccum = 0;
    let lastPageTurn = 0;

    // A wheel or trackpad emits events faster than the browser paints. Zooming
    // straight from the handler re-rendered every page several times per frame
    // for pictures nobody saw; the deltas are multiplied together instead and
    // spent over the frames that follow.
    //
    // `factor` is the zoom still *owed* to the user — what the wheel has asked
    // for and the frames so far have not yet delivered.
    let pending: { factor: number; clientX: number; clientY: number } | null = null;
    let zoomRaf = 0;

    const applyZoom = () => {
      zoomRaf = 0;
      const p = pending;
      if (!p) return;
      const oldScale = useAppStore.getState().panes[paneIndex]?.zoom ?? 1;
      // Spend at most one frame's worth of the debt, keep the remainder.
      const step = Math.min(MAX_ZOOM_PER_FRAME, Math.max(1 / MAX_ZOOM_PER_FRAME, p.factor));
      const newScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, oldScale * step));
      const spent = newScale / oldScale;
      const owed = p.factor / spent;
      if (spent === 1 || Math.abs(Math.log(owed)) < 0.002) {
        // delivered in full, or the zoom is against its stop and never will be
        pending = null;
      } else {
        p.factor = owed;
        zoomRaf = requestAnimationFrame(applyZoom); // keep gliding
      }
      if (spent === 1) return;

      const shell = anchorPage(scroller, p.clientX, p.clientY);
      const before = shell?.getBoundingClientRect();
      const u = before && before.width ? (p.clientX - before.left) / before.width : 0;
      const v = before && before.height ? (p.clientY - before.top) / before.height : 0;

      // Synchronous so the correction below measures the zoomed layout rather
      // than the one being replaced. Setting the scroll a frame later, against
      // stale metrics, is what let the view slide off the point being zoomed
      // into: the scroll range had not grown yet, so the browser clamped it.
      section("zoom.react", () => flushSync(() => setView({ zoom: newScale, fitMode: "custom" })));

      const el = shell?.isConnected ? shell : null;
      const after = section("zoom.layout", () => el?.getBoundingClientRect());
      if (before && after) {
        // put the same point of the page back under the cursor
        scroller.scrollLeft += after.left + u * after.width - p.clientX;
        scroller.scrollTop += after.top + v * after.height - p.clientY;
      }
      // no status message: the zoom box in the status bar already shows it
    };

    const zoomAt = (e: WheelEvent) => {
      // Continuous, not stepped: the zoom factor follows how far the wheel or
      // trackpad actually moved, so a two-finger pinch-scroll glides the way a
      // map does instead of jumping in fixed 10% notches. Exponential keeps the
      // rate even — the same gesture doubles the zoom whatever it starts at.
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const factor = Math.exp(-Math.max(-200, Math.min(200, delta)) * ZOOM_PER_PX);
      pending = { factor: (pending?.factor ?? 1) * factor, clientX: e.clientX, clientY: e.clientY };
      if (!zoomRaf) zoomRaf = requestAnimationFrame(applyZoom);
    };

    const turnPage = (e: WheelEvent) => {
      pageAccum += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY; // line units → px
      const now = performance.now();
      if (Math.abs(pageAccum) < WHEEL_PAGE_THRESHOLD || now - lastPageTurn < WHEEL_PAGE_COOLDOWN) return;
      const dir = pageAccum > 0 ? 1 : -1;
      pageAccum = 0;
      lastPageTurn = now;
      navigateDelta(dir);
    };

    const onWheel = (e: WheelEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const action = useAppStore.getState().preferences.wheelAction;

      if (action === "scroll") {
        // The browser mapping: plain wheel scrolls, Ctrl+wheel zooms, and
        // Shift+wheel is left to Chrome's native horizontal scroll.
        if (!mod) return;
        e.preventDefault();
        zoomAt(e);
        return;
      }

      // "zoom": the wheel is spent on zooming, so Shift+wheel takes over
      // scrolling — otherwise a page zoomed past the viewport has no wheel
      // route at all. Native Shift+wheel would scroll sideways, which is not
      // the axis being given up here.
      e.preventDefault();
      if (e.shiftKey) scroller.scrollTop += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      else if (mod) turnPage(e);
      else zoomAt(e);
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      scroller.removeEventListener("wheel", onWheel);
      if (zoomRaf) cancelAnimationFrame(zoomRaf);
    };
  }, [doc.id, paneIndex, setView, setStatus]);

  /**
   * Which pages get a real `PageView`, as `[first, last]` inclusive.
   *
   * The continuous modes used to mount one per page in the document. A `PageView`
   * is not a cheap component — a dozen store subscriptions, several memos, ten
   * effects and the markup layer for its page — and `scale` is one of its props,
   * so every frame of a wheel-zoom synchronously re-rendered all of them. On a
   * 296-page set that took a zoom gesture from 60fps to 30, and to 15 once enough
   * pages had been scrolled past for their render effects to be live.
   *
   * Mounting only what is near the viewport makes the cost of a zoom depend on
   * the size of the window, not the length of the document.
   */
  const [mounted, setMounted] = useState<[number, number]>([0, 0]);

  // measuring uses the live page geometry, but must not re-subscribe for a zoom
  const measureRef = useRef<(() => void) | null>(null);
  const pageBoxRef = useRef(pageBox);
  pageBoxRef.current = pageBox;
  const currentPageRef = useRef(view.currentPage);
  currentPageRef.current = view.currentPage;

  useEffect(() => {
    const scroller = scrollerRef.current;
    const inner = scroller?.firstElementChild as HTMLElement | null;
    if (!scroller || !inner || doc.viewMode === "single") return;
    // read the stack's spacing from the stylesheet rather than restating it here
    const cs = getComputedStyle(inner);
    const gap = parseFloat(cs.rowGap) || 14;
    const pad = parseFloat(cs.paddingTop) || 16;
    const step = doc.viewMode === "facing" ? 2 : 1;
    let raf = 0;

    // Walked rather than measured from the DOM: `offsetTop` on every shell would
    // be a forced layout per frame, and the stack's geometry is already known.
    const measure = () => {
      raf = 0;
      const box = pageBoxRef.current;
      const margin = scroller.clientHeight * MOUNT_MARGIN;
      const top = scroller.scrollTop - margin;
      const bottom = scroller.scrollTop + scroller.clientHeight + margin;
      let y = pad;
      let first = -1;
      let last = -1;
      for (let i = 0; i < doc.numPages; i += step) {
        const h = step === 2 ? Math.max(box(i).h, i + 1 < doc.numPages ? box(i + 1).h : 0) : box(i).h;
        const rowTop = y;
        y += h + gap;
        if (rowTop + h < top) continue;
        if (rowTop > bottom) break;
        if (first < 0) first = i;
        last = Math.min(doc.numPages - 1, i + step - 1);
      }
      // a scroll position past the end of a shrinking document still needs a page
      if (first < 0) first = last = Math.max(0, Math.min(doc.numPages - 1, currentPageRef.current));
      setMounted((m) => (m[0] === first && m[1] === last ? m : [first, last]));
    };
    measureRef.current = measure;
    measure();

    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      measureRef.current = null;
      scroller.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      cancelAnimationFrame(raf);
    };
    // deliberately not `scale` — see the layout effect below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id, doc.viewMode, doc.numPages]);

  // A zoom changes every page's height, so the window has to be recomputed —
  // before paint, so pages are mounted in the same frame the stack resizes.
  useLayoutEffect(() => {
    measureRef.current?.();
  }, [scale]);

  // Track current page from scroll position (continuous modes)
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || doc.viewMode === "single") return;
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const mid = scroller.scrollTop + scroller.clientHeight / 3;
        const pages = scroller.querySelectorAll(".page-shell");
        for (const shell of pages) {
          const el = shell as HTMLElement;
          if (el.offsetTop <= mid && el.offsetTop + el.offsetHeight > mid) {
            const p = Number(el.dataset.page);
            const cur = useAppStore.getState().panes[paneIndex]?.currentPage;
            if (!isNaN(p) && p !== cur) setView({ currentPage: p });
            break;
          }
        }
      });
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, [doc.id, doc.viewMode, paneIndex, setView]);

  // Space = temporary pan
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      // Shift+Space over a stack of markups steps through them (PageView)
      if (e.code === "Space" && e.shiftKey && isCycling()) return;
      if (e.code === "Space" && !isEditableTarget(e.target)) {
        useAppStore.getState().setSpaceDown(true);
        setSpaceDown(true);
        e.preventDefault();
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        useAppStore.getState().setSpaceDown(false);
        setSpaceDown(false);
      }
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);

  // navigation events from toolbar/menu/flags/hyperlinks
  useEffect(() => {
    if (!isActivePane) return; // page nav applies to the focused split only
    const handler = (e: Event) => {
      const d = (e as CustomEvent).detail as {
        page?: number;
        delta?: number;
        point?: { x: number; y: number };
        rect?: { x: number; y: number; w: number; h: number };
        zoom?: number;
        fitMode?: "fit-page" | "fit-width" | "custom";
      };
      const targetPage =
        d.page != null
          ? Math.max(0, Math.min(doc.numPages - 1, d.page))
          : d.delta != null
            ? Math.max(0, Math.min(doc.numPages - 1, view.currentPage + d.delta))
            : null;
      if (targetPage == null) return;

      const scroller = scrollerRef.current;
      let targetZoom: number | undefined = d.zoom;
      let targetFit = d.fitMode;

      // Snapshot View / Space rectangle zoom calculation (1 PDF pt = zoom CSS px)
      if (d.rect && scroller && d.rect.w > 1 && d.rect.h > 1) {
        const availW = Math.max(80, scroller.clientWidth - 48);
        const availH = Math.max(80, scroller.clientHeight - 48);
        const z = Math.min(availW / d.rect.w, availH / d.rect.h) * 0.88;
        targetZoom = Math.max(0.25, Math.min(8, z));
        targetFit = "custom";
      }

      if (targetFit === "fit-page" || targetFit === "fit-width") {
        setView({ currentPage: targetPage, fitMode: targetFit });
      } else if (targetZoom != null && Number.isFinite(targetZoom)) {
        setView({ currentPage: targetPage, zoom: Math.max(0.01, Math.min(64, targetZoom)), fitMode: "custom" });
      } else {
        goToPage(targetPage);
      }

      const focusPoint =
        d.rect
          ? { x: d.rect.x + d.rect.w / 2, y: d.rect.y + d.rect.h / 2 }
          : d.point;

      if (focusPoint) {
        const effScale = targetZoom ?? useAppStore.getState().panes[paneIndex]?.zoom ?? view.zoom;
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const sc = scrollerRef.current;
            const el = sc?.querySelector(`[data-page="${targetPage}"]`) as HTMLElement | null;
            if (!sc || !el) return;
            const px = el.offsetLeft + focusPoint.x * effScale;
            const py = el.offsetTop + focusPoint.y * effScale;
            sc.scrollLeft = Math.max(0, px - sc.clientWidth / 2);
            sc.scrollTop = Math.max(0, py - sc.clientHeight / 2);
          });
        });
      } else if (targetFit || targetZoom != null) {
        requestAnimationFrame(() => goToPage(targetPage));
      }
    };
    window.addEventListener("foenix:navigate", handler);
    return () => window.removeEventListener("foenix:navigate", handler);
  }, [goToPage, view.currentPage, view.zoom, isActivePane, doc.numPages, paneIndex, setView]);

  /**
   * A page's slot in the scroll, mounted or not.
   *
   * The shell always exists at the page's real size, whether or not a `PageView`
   * is inside it. Everything else in the app finds pages by walking
   * `.page-shell`/`[data-page]` — `anchorPage`, `goToPage`, the current-page
   * tracker — and the scroll bar's length is the sum of these, so a placeholder
   * that collapsed would move every page under the reader's cursor.
   */
  const shell = (p: number, mounted: boolean) => {
    const box = pageBox(p);
    return (
      <div className="page-shell" data-page={p} key={p}>
        {mounted ? (
          <PageView
            doc={doc}
            pageIndex={p}
            scale={scale}
            onNavigate={goToPage}
            isActivePage={p === activePage}
            deferPaint={deferPaint}
          />
        ) : (
          // what an unrendered page looks like anyway: a blank sheet
          <div className="page-view" style={{ width: box.w, height: box.h }} />
        )}
        <div className="page-tag">{doc.pageLabels[p] ?? p + 1}</div>
      </div>
    );
  };
  const inWindow = (p: number) => p >= mounted[0] && p <= mounted[1];

  const pages: React.ReactNode[] = [];
  if (doc.viewMode === "single") {
    pages.push(shell(activePage, true));
  } else if (doc.viewMode === "facing") {
    for (let i = 0; i < doc.numPages; i += 2) {
      pages.push(
        <div className="facing-row" key={i}>
          {[i, i + 1].map((p) => (p < doc.numPages ? shell(p, inWindow(p)) : <div key={p} style={{ width: pageBox(0).w }} />))}
        </div>,
      );
    }
  } else {
    for (let i = 0; i < doc.numPages; i++) pages.push(shell(i, inWindow(i)));
  }

  const showRulers = useAppStore((s) => !!s.preferences.showRulers);

  if (!showRulers) {
    return (
      <div ref={scrollerRef} className={`viewport ${spaceDown ? "space-pan" : ""}`}>
        <div className={`viewport-inner mode-${doc.viewMode}`}>{pages}</div>
      </div>
    );
  }

  return (
    <div style={{ position: "relative", flex: 1, minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <ViewportRulers doc={doc} page={Math.min(view.currentPage, lastPage)} scale={scale} scrollerRef={scrollerRef} />
      <div ref={scrollerRef} className={`viewport ${spaceDown ? "space-pan" : ""}`} style={{ paddingLeft: 22, paddingTop: 22 }}>
        <div className={`viewport-inner mode-${doc.viewMode}`}>{pages}</div>
      </div>
    </div>
  );
});

/**
 * Calibrated horizontal & vertical rulers pinned to the viewport edges.
 * Click-drag off the top ruler to create a horizontal PageGuide, or off the left
 * ruler for a vertical PageGuide; click the corner box to clear guides on this page.
 */
function ViewportRulers({
  doc,
  page,
  scale,
  scrollerRef,
}: {
  doc: OpenDoc;
  page: number;
  scale: number;
  scrollerRef: React.RefObject<HTMLDivElement>;
}) {
  const unit = useAppStore((s) => s.preferences.defaultUnit);
  const setStatus = useAppStore((s) => s.setStatus);
  const [origin, setOrigin] = useState({ x: 40, y: 40, w: 800, h: 600 });
  const hCursorRef = useRef<SVGLineElement>(null);
  const vCursorRef = useRef<SVGLineElement>(null);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const sync = () => {
      const shell = scroller.querySelector<HTMLElement>(`.page-shell[data-page="${page}"] .page-view`);
      const sr = scroller.getBoundingClientRect();
      if (shell) {
        const pr = shell.getBoundingClientRect();
        setOrigin({ x: pr.left - sr.left, y: pr.top - sr.top, w: sr.width, h: sr.height });
      } else {
        setOrigin((o) => ({ ...o, w: sr.width, h: sr.height }));
      }
    };
    sync();
    scroller.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    const id = requestAnimationFrame(sync);
    return () => {
      scroller.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
      cancelAnimationFrame(id);
    };
  }, [scrollerRef, page, scale, doc.id, doc.viewMode]);

  const u = unit === "ft-in" ? "in" : unit;
  const ptsPerUnit = 72 / fromInches(1, u);
  // Choose clean tick interval >= 45px apart
  const candidates = [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
  const stepU = candidates.find((c) => c * ptsPerUnit * scale >= 48) ?? 1000;
  const stepPx = stepU * ptsPerUnit * scale;

  const hTicks: { px: number; label: string }[] = [];
  const startH = Math.floor((22 - origin.x) / stepPx);
  const endH = Math.ceil((origin.w - origin.x) / stepPx);
  for (let i = startH; i <= endH; i++) {
    const px = origin.x + i * stepPx;
    if (px >= 22 && px <= origin.w) hTicks.push({ px, label: String(Number((i * stepU).toFixed(2))) });
  }

  const vTicks: { px: number; label: string }[] = [];
  const startV = Math.floor((22 - origin.y) / stepPx);
  const endV = Math.ceil((origin.h - origin.y) / stepPx);
  for (let i = startV; i <= endV; i++) {
    const px = origin.y + i * stepPx;
    if (px >= 22 && px <= origin.h) vTicks.push({ px, label: String(Number((i * stepU).toFixed(2))) });
  }

  const addGuideAt = (axis: "h" | "v", clientX: number, clientY: number) => {
    const scroller = scrollerRef.current;
    const pv = scroller?.querySelector<HTMLElement>(`.page-shell[data-page="${page}"] .page-view`);
    if (!pv) return;
    const pr = pv.getBoundingClientRect();
    const pos = axis === "h" ? (clientY - pr.top) / scale : (clientX - pr.left) / scale;
    const rawSize = doc.pageSizes[page] ?? { w: 612, h: 792 };
    const rot = doc.pageRotations[page] ?? 0;
    const dispW = rot % 180 ? rawSize.h : rawSize.w;
    const dispH = rot % 180 ? rawSize.w : rawSize.h;
    const max = axis === "h" ? dispH : dispW;
    if (pos < 0 || pos > max) return;
    const next = [...doc.guides, { id: uid(), page, axis, pos }];
    useDocStore.getState().updateDoc(doc.id, { guides: next });
    setStatus(`Added ${axis === "h" ? "horizontal" : "vertical"} guide (double-click a guide to remove)`);
  };

  const startGuideDrag = (axis: "h" | "v") => (e: React.PointerEvent) => {
    e.preventDefault();
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointerup", onUp);
      addGuideAt(axis, ev.clientX, ev.clientY);
    };
    window.addEventListener("pointerup", onUp);
  };

  // Imperative ruler hairline updates via store subscription: 0 React renders
  // on mouse move while keeping live 1:1 cursor tracking in both rulers.
  useEffect(() => {
    const syncCursor = (cur: { page: number; x: number; y: number } | null) => {
      const hEl = hCursorRef.current;
      const vEl = vCursorRef.current;
      if (!cur || cur.page !== page) {
        if (hEl) hEl.style.display = "none";
        if (vEl) vEl.style.display = "none";
        return;
      }
      const curX = origin.x + cur.x * scale;
      const curY = origin.y + cur.y * scale;
      if (hEl) {
        if (curX >= 22) {
          hEl.style.display = "";
          hEl.style.transform = `translateX(${curX - 22}px)`;
        } else {
          hEl.style.display = "none";
        }
      }
      if (vEl) {
        if (curY >= 22) {
          vEl.style.display = "";
          vEl.style.transform = `translateY(${curY - 22}px)`;
        } else {
          vEl.style.display = "none";
        }
      }
    };
    syncCursor(useAppStore.getState().cursorPoint);
    return useAppStore.subscribe((state, prev) => {
      if (state.cursorPoint !== prev.cursorPoint) syncCursor(state.cursorPoint);
    });
  }, [page, scale, origin.x, origin.y]);

  return (
    <>
      <button
        type="button"
        title={`Rulers (${u}) — click to clear guides on page ${page + 1}`}
        onClick={() => {
          const remaining = doc.guides.filter((g) => g.page !== page);
          useDocStore.getState().updateDoc(doc.id, { guides: remaining });
          setStatus(`Cleared guides on page ${page + 1}`);
        }}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: 22,
          height: 22,
          zIndex: 25,
          border: "none",
          borderRight: "1px solid var(--border)",
          borderBottom: "1px solid var(--border)",
          background: "var(--bg-panel)",
          color: "var(--fg-muted)",
          fontSize: 8,
          cursor: "pointer",
          padding: 0,
        }}
      >
        {u}
      </button>
      <div
        title="Drag down onto the page to place a horizontal guide"
        onPointerDown={startGuideDrag("h")}
        style={{
          position: "absolute",
          top: 0,
          left: 22,
          right: 0,
          height: 22,
          zIndex: 24,
          background: "var(--bg-panel)",
          borderBottom: "1px solid var(--border)",
          cursor: "ns-resize",
          userSelect: "none",
          overflow: "hidden",
        }}
      >
        <svg width="100%" height={22} style={{ display: "block" }}>
          {hTicks.map((t, i) => (
            <g key={i} transform={`translate(${t.px - 22}, 0)`}>
              <line x1={0} y1={12} x2={0} y2={22} stroke="var(--fg-muted)" strokeWidth={1} />
              <line x1={stepPx / 2} y1={16} x2={stepPx / 2} y2={22} stroke="var(--fg-muted)" strokeWidth={0.6} opacity={0.6} />
              <text x={3} y={10} fontSize={9} fill="var(--fg-muted)" fontFamily="monospace">
                {t.label}
              </text>
            </g>
          ))}
          <line ref={hCursorRef} x1={0} y1={0} x2={0} y2={22} stroke="#ef4444" strokeWidth={1.2} style={{ display: "none" }} />
        </svg>
      </div>
      <div
        title="Drag right onto the page to place a vertical guide"
        onPointerDown={startGuideDrag("v")}
        style={{
          position: "absolute",
          top: 22,
          left: 0,
          bottom: 0,
          width: 22,
          zIndex: 24,
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          cursor: "ew-resize",
          userSelect: "none",
          overflow: "hidden",
        }}
      >
        <svg width={22} height="100%" style={{ display: "block" }}>
          {vTicks.map((t, i) => (
            <g key={i} transform={`translate(0, ${t.px - 22})`}>
              <line x1={12} y1={0} x2={22} y2={0} stroke="var(--fg-muted)" strokeWidth={1} />
              <line x1={16} y1={stepPx / 2} x2={22} y2={stepPx / 2} stroke="var(--fg-muted)" strokeWidth={0.6} opacity={0.6} />
              <text x={2} y={10} fontSize={8} fill="var(--fg-muted)" fontFamily="monospace" transform={`rotate(-90 9 9)`}>
                {t.label}
              </text>
            </g>
          ))}
          <line ref={vCursorRef} x1={0} y1={0} x2={22} y2={0} stroke="#ef4444" strokeWidth={1.2} style={{ display: "none" }} />
        </svg>
      </div>
    </>
  );
}

function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
}

export interface NavigateOptions {
  point?: { x: number; y: number };
  rect?: { x: number; y: number; w: number; h: number };
  zoom?: number;
  fitMode?: "fit-page" | "fit-width" | "custom";
}

export function navigate(page: number, opts?: NavigateOptions) {
  window.dispatchEvent(new CustomEvent("foenix:navigate", { detail: { page, ...opts } }));
}
export function navigateDelta(delta: number) {
  window.dispatchEvent(new CustomEvent("foenix:navigate", { detail: { delta } }));
}
