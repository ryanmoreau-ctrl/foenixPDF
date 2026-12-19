/**
 * Document → Color Processing.
 *
 * Two things make this dialog worth its size. The first is that **the preview is
 * live and honest**: the page is rendered once by pdf.js and every change to the
 * settings re-runs the same pixel map the engine will run, so the "after" pane
 * is what the file will look like rather than a description of it. Round-tripping
 * a 42MB drawing set through the engine on each drag of a slider is not a
 * preview, it is a wait — and a wait long enough that nobody would move the
 * slider twice.
 *
 * The second is that **Modify Colors offers the colours that are on the page**,
 * read out of the content stream by the engine (`color_inventory`), rather than
 * a colour picker. A picker cannot help you: to change the grey a draughtsman
 * used you have to name it exactly, and nobody knows that it is `#3f3f3f` and
 * not `#404040`. That is also why the preview approximates for this one mode and
 * says so — anti-aliased edges on screen are blends that no longer match the
 * colour that drew them, so a few fringe pixels the engine will change stay put
 * in the preview.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../store/appStore";
import { docRegistry, docSource, useDocStore } from "../store/docStore";
import { renderPageFrame } from "../core/pdfjs";
import { nativeRenderPageRgba } from "../core/nativeRender";
import { hexToRgb, processPixels, rgbToHex } from "../core/colorProcess";
import { colorInventory, isTauri, type ColorUse, type Inventory } from "../core/commands";
import { colorProcessPages } from "../core/colorPage";
import { parsePageRange } from "../core/pageRange";
import { formatPagesSpec } from "../core/thumbnails";
import { COLOR_PROCESS_MODES, defaultColorProcess, isModifyMode, type ColorProcess, type ColorProcessMode } from "../types";
import { Modal } from "./Modal";

/** How wide the preview panes render. Big enough to judge, small enough to be instant. */
const PREVIEW_W = 300;

type RangeKind = "all" | "current" | "custom";

export function ColorProcessingDialog({ onClose }: { onClose: () => void }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  // Narrowed to the one field that matters: the preview re-renders whenever this
  // component does, and subscribing to the whole app store would put it behind
  // every status-bar update and cursor move.
  const panePage = useAppStore((s) => s.panes[s.activePane]?.currentPage);
  const dData = useAppStore((s) => s.dialogData) as { pages?: number[] } | undefined;
  const page = dData?.pages?.[0] ?? panePage ?? doc?.currentPage ?? 0;

  const [opts, setOpts] = useState<ColorProcess>(() => defaultColorProcess("grayscale"));
  const [rangeKind, setRangeKind] = useState<RangeKind>(() => (dData?.pages && dData.pages.length > 1 ? "custom" : "current"));
  const [customRange, setCustomRange] = useState(() => (dData?.pages?.length ? formatPagesSpec(dData.pages) : ""));
  const [busy, setBusy] = useState(false);
  // Fetched here rather than inside Modify Colors, because the preview needs it
  // too: a colour picked off the rendered page is snapped to the nearest colour
  // that is really in the file.
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [invError, setInvError] = useState("");
  // The colours *inside* the page's rasters, fetched separately and only once
  // Experimental Modify Colors is chosen: measuring them decodes every image on
  // the sheet, which on a set of scans is seconds. No other mode can act on
  // them, so no other mode pays for them.
  const [imageColors, setImageColors] = useState<ColorUse[] | null>(null);
  const [imgError, setImgError] = useState("");
  const wantsImageColors = opts.mode === "modifyImages";
  const pageKey = `${doc?.id ?? ""}:${page}`;
  const askedFor = useRef("");

  useEffect(() => {
    let live = true;
    setInventory(null);
    setInvError("");
    const d = useDocStore.getState().docs.find((x) => x.id === doc?.id);
    if (!d || !isTauri) {
      if (!isTauri) setInvError("needs the desktop app");
      return;
    }
    void (async () => {
      try {
        const inv = await colorInventory(docSource(d), page);
        if (live) setInventory(inv);
      } catch (e) {
        if (live) setInvError(String(e));
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.id, page]);

  // A palette measured off *this* page's rasters means nothing on the next one.
  useEffect(() => {
    askedFor.current = "";
    setImageColors(null);
    setImgError("");
  }, [pageKey]);

  useEffect(() => {
    // Waits for the plain inventory, which is what says whether there is
    // anything to decode at all — a page with no images needs no second call.
    if (!wantsImageColors || !inventory || askedFor.current === pageKey) return;
    if (!inventory.images) {
      askedFor.current = pageKey;
      setImageColors([]);
      return;
    }
    const d = useDocStore.getState().docs.find((x) => x.id === doc?.id);
    if (!d || !isTauri) return;
    // Marked as asked only once the call is actually going out, so a document
    // that was not loaded yet is retried rather than left on "Reading…".
    askedFor.current = pageKey;
    let live = true;
    void (async () => {
      try {
        const inv = await colorInventory(docSource(d), page, 200, true);
        if (live) setImageColors(inv.imageColors ?? []);
      } catch (e) {
        if (live) setImgError(String(e));
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsImageColors, inventory, pageKey]);

  const numPages = doc?.numPages ?? 0;
  const pages = useMemo(() => {
    // Modify Colors reads its palette off one page and is defined against it, so
    // it never silently applies a page-1 palette to a set of 296 sheets.
    if (isModifyMode(opts.mode)) return [page];
    if (rangeKind === "all") return Array.from({ length: numPages }, (_, i) => i);
    if (rangeKind === "current") return [page];
    return parsePageRange(customRange, numPages);
  }, [opts.mode, rangeKind, customRange, numPages, page]);

  const set = (patch: Partial<ColorProcess>) => setOpts((o) => ({ ...o, ...patch }));

  if (!doc) return null;

  const apply = async () => {
    if (!pages.length) return;
    setBusy(true);
    const ok = await colorProcessPages(doc.id, pages, opts);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Modal title="Color Processing" onClose={onClose} wide>
      <div className="cp-cols">
        <ColorModeList value={opts.mode} onChange={(m) => setOpts(defaultColorProcess(m))} />
        <div className="cp-settings">
          <div className="dlg-sub">{COLOR_PROCESS_MODES.find((m) => m.id === opts.mode)?.hint}</div>
          <PageColorSettings
            opts={opts}
            set={set}
            docId={doc.id}
            page={page}
            inventory={inventory}
            error={invError}
            imageColors={imageColors}
            imageError={imgError}
          />
          <PageRange
            mode={opts.mode}
            kind={rangeKind}
            setKind={setRangeKind}
            custom={customRange}
            setCustom={setCustomRange}
            page={page}
            numPages={numPages}
            count={pages.length}
          />
        </div>
      </div>

      <Preview
        docId={doc.id}
        page={page}
        opts={opts}
        // Picking is offered only where it means something: the other modes act
        // on every colour, so there is nothing to name.
        onPick={
          isModifyMode(opts.mode) || opts.mode === "mask"
            ? (sampled) => {
                // Mask Images acts on *pixels*, so the sampled pixel is the
                // right answer and snapping it to the page's vector palette
                // would replace it with a colour the image does not contain.
                // Modify Colors acts on operands, so it must snap.
                if (opts.mode === "mask") {
                  set({ maskColor: sampled });
                } else {
                  // Experimental Modify Colors acts on both, so it snaps to
                  // both: a click on the scan lands on the measured centroid of
                  // the ink there, and a click on a line lands on its operand.
                  const snapped = snapToPalette(sampled, [
                    ...(inventory?.colors ?? []),
                    ...(opts.mode === "modifyImages" ? (imageColors ?? []) : []),
                  ]);
                  set({ pairs: [...(opts.pairs ?? []), { from: snapped, to: snapped }] });
                }
              }
            : undefined
        }
      />

      {!isTauri && <div className="prop-static">Colour processing needs the desktop app — the PDF engine is not available in a browser tab.</div>}
      <div className="form-row" style={{ justifyContent: "flex-end", marginTop: 10 }}>
        <button className="mini-btn" onClick={onClose}>Cancel</button>
        <button
          className="mini-btn active"
          disabled={busy || !pages.length || !isTauri || (isModifyMode(opts.mode) && !hasRealPair(opts))}
          title={
            !pages.length
              ? "No pages in that range"
              : isModifyMode(opts.mode) && !hasRealPair(opts)
                ? "Add a colour to replace, and set what to replace it with"
                : ""
          }
          onClick={() => void apply()}
        >
          {busy ? "Processing…" : `Apply to ${pages.length} page${pages.length === 1 ? "" : "s"}`}
        </button>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------ mode settings ---

/**
 * The mode picker, shared with the Properties panel's own section.
 *
 * `modes` narrows the list, which is how the Properties panel keeps the
 * experimental mode out of it: a markup's picture already goes through the same
 * pixel map for plain Modify Colors (see `processImageDataUrl`), so an
 * "experimental" twin there would be a second button doing the identical thing.
 * The page is where the two genuinely differ.
 */
export function ColorModeList({
  value,
  onChange,
  modes = COLOR_PROCESS_MODES,
}: {
  value: ColorProcessMode;
  onChange: (m: ColorProcessMode) => void;
  modes?: typeof COLOR_PROCESS_MODES;
}) {
  return (
    <div className="cp-modes">
      {modes.map((m) => (
        <button
          key={m.id}
          className={`cp-mode ${value === m.id ? "on" : ""} ${m.experimental ? "exp" : ""}`}
          title={m.hint}
          onClick={() => onChange(m.id)}
        >
          {m.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Every mode's settings except Modify Colors, which needs a palette its caller
 * has to supply — the engine's page inventory here, the markup's own colours in
 * the Properties panel.
 */
export function ColorModeSettings({
  opts,
  set,
  modify,
}: {
  opts: ColorProcess;
  set: (p: Partial<ColorProcess>) => void;
  modify: React.ReactNode;
}) {
  switch (opts.mode) {
    case "modify":
    case "modifyImages":
      return <>{modify}</>;
    case "colorize":
      return (
        <>
          <CpRow label="From">
            <input type="color" value={opts.fromColor ?? "#ffffff"} onChange={(e) => set({ fromColor: e.target.value })} disabled={opts.scaleColor === false} />
          </CpRow>
          <CpRow label="To">
            <input type="color" value={opts.toColor ?? "#000000"} onChange={(e) => set({ toColor: e.target.value })} />
          </CpRow>
          <CpRow label="Scale colour">
            <span className="prop-inline">
              <input type="checkbox" checked={opts.scaleColor !== false} onChange={(e) => set({ scaleColor: e.target.checked })} />
              <span className="prop-static">Ramp between the two by lightness. Off puts everything on “To”.</span>
            </span>
          </CpRow>
          <ProcessImages opts={opts} set={set} />
        </>
      );
    case "blackAndWhite":
      return (
        <>
          <CpSlider label="Threshold" value={opts.threshold ?? 0.5} min={0} max={1} step={0.01} onChange={(v) => set({ threshold: v })} format={(v) => `${Math.round(v * 100)}%`} />
          <ProcessImages opts={opts} set={set} />
        </>
      );
    case "grayscale":
      return <ProcessImages opts={opts} set={set} />;
    case "luminosity":
    case "saturation":
      return (
        <>
          <CpSlider
            label={opts.mode === "luminosity" ? "Lightness" : "Saturation"}
            value={opts.amount ?? 0}
            min={-1}
            max={1}
            step={0.01}
            onChange={(v) => set({ amount: v })}
            format={(v) => `${v > 0 ? "+" : ""}${Math.round(v * 100)}%`}
          />
          <ProcessImages opts={opts} set={set} />
        </>
      );
    case "hue":
      return (
        <>
          <CpSlider label="Rotate" value={opts.amount ?? 0} min={-180} max={180} step={1} onChange={(v) => set({ amount: v })} format={(v) => `${Math.round(v)}°`} />
          <ProcessImages opts={opts} set={set} />
        </>
      );
    case "mask":
      return (
        <>
          <CpRow label="Colour">
            <input type="color" value={opts.maskColor ?? "#ffffff"} onChange={(e) => set({ maskColor: e.target.value })} />
          </CpRow>
          <Tolerance opts={opts} set={set} />
          <div className="prop-static">
            Click the <b>Before</b> preview to pick the colour under the cursor — the surest way to name a colour that is inside an image,
            since an image's own colours are not listed.
          </div>
          <div className="prop-static">
            Adds transparency to the images on the page; the picture data itself is not rewritten. Vector content and markups are not processed.
          </div>
        </>
      );
    default:
      return null;
  }
}

export function ProcessImages({ opts, set }: { opts: ColorProcess; set: (p: Partial<ColorProcess>) => void }) {
  return (
    <CpRow label="Images">
      <span className="prop-inline">
        <input type="checkbox" checked={!!opts.processImages} onChange={(e) => set({ processImages: e.target.checked })} />
        <span className="prop-static">Process raster images too (slower on scanned sheets).</span>
      </span>
    </CpRow>
  );
}

export function Tolerance({ opts, set }: { opts: ColorProcess; set: (p: Partial<ColorProcess>) => void }) {
  return (
    <CpSlider
      label="Tolerance"
      value={opts.tolerance ?? 0}
      min={0}
      max={0.5}
      step={0.005}
      onChange={(v) => set({ tolerance: v })}
      format={(v) => (v === 0 ? "exact" : `±${Math.round(v * 100)}%`)}
    />
  );
}

/** The dialog's settings: the shared controls, with the engine's palette behind Modify Colors. */
function PageColorSettings({
  opts,
  set,
  docId,
  page,
  inventory,
  error,
  imageColors,
  imageError,
}: {
  opts: ColorProcess;
  set: (p: Partial<ColorProcess>) => void;
  docId: string;
  page: number;
  inventory: Inventory | null;
  error: string;
  /** Measured image colours: `null` while they are still being read. */
  imageColors: ColorUse[] | null;
  imageError: string;
}) {
  return (
    <ColorModeSettings
      opts={opts}
      set={set}
      modify={
        <ModifyColors
          opts={opts}
          set={set}
          docId={docId}
          page={page}
          inventory={inventory}
          error={error}
          imageColors={imageColors}
          imageError={imageError}
        />
      }
    />
  );
}

/**
 * The nearest colour the page is *really* painted in to the one sampled off the
 * rendered image.
 *
 * Sampling a canvas gives you what the compositor produced: an anti-aliased edge
 * is a blend of two colours that were never in the file, and a translucent block
 * comes back mixed with whatever is behind it. Matching that literally finds
 * nothing, which is the whole reason picking a colour by eye fails. Snapping to
 * the inventory turns "roughly this red" into the exact operand in the content
 * stream — and with nothing to snap to, the raw sample is still better than a
 * guess from a colour wheel.
 */
function snapToPalette(sampled: string, list: { color: string }[]): string {
  if (!list.length) return sampled;
  const target = hexToRgb(sampled);
  let best = list[0].color;
  let bestD = Infinity;
  for (const c of list) {
    const v = hexToRgb(c.color);
    const d = Math.hypot(v[0] - target[0], v[1] - target[1], v[2] - target[2]);
    if (d < bestD) {
      bestD = d;
      best = c.color;
    }
  }
  return best;
}

/**
 * The `from → to` list, seeded from the colours the page actually paints in.
 *
 * The swatch list is the feature. It is read from the engine rather than from
 * pdf.js's canvas because a rendered page has no idea which of its pixels were a
 * *colour* and which were an anti-aliased blend of two.
 */
function ModifyColors({
  opts,
  set,
  docId,
  page,
  inventory,
  error,
  imageColors,
  imageError,
}: {
  opts: ColorProcess;
  set: (p: Partial<ColorProcess>) => void;
  docId: string;
  page: number;
  inventory: Inventory | null;
  error: string;
  imageColors: ColorUse[] | null;
  imageError: string;
}) {
  const pairs = opts.pairs ?? [];
  const addPair = (from: string) => set({ pairs: [...pairs, { from, to: from }] });
  const found = inventory?.colors;
  const exp = opts.mode === "modifyImages";
  const images = inventory?.images ?? 0;
  void docId;
  void page;

  return (
    <>
      {exp && (
        // Said first, before any of the controls, because everything below reads
        // differently once you know it: the list is measured rather than read,
        // and the match is a tolerance rather than an equality.
        <div className="prop-static cp-warn">
          <b>Experimental.</b> This changes colours inside the page's images as well as its vector content. Image colours are matched pixel by
          pixel within the tolerance, so anti-aliased and JPEG-compressed edges can keep a fringe of the old colour — widen the tolerance to
          take more of the fringe, at the risk of catching colours you did not mean. Ctrl+Z undoes the whole pass.
        </div>
      )}
      <div className="dlg-h">Colours on this page</div>
      {error && <div className="prop-static">Could not read the page's colours: {error}</div>}
      {!inventory && !error && <div className="prop-static">Reading the page's colours…</div>}
      {found && !found.length && <div className="prop-static">No vector colours found on this page.</div>}
      {found && found.length > 0 && (
        <div className="prop-static">Click one to add it below — or click the <b>Before</b> preview to pick the colour under the cursor.</div>
      )}
      <ColorList list={found ?? []} onPick={addPair} />

      {exp && images > 0 && (
        <>
          <div className="dlg-h">
            Colours inside the {images === 1 ? "image" : `${images} images`} on this page
          </div>
          {imageError && <div className="prop-static">Could not read the images: {imageError}</div>}
          {!imageColors && !imageError && <div className="prop-static">Reading the images…</div>}
          {imageColors && !imageColors.length && !imageError && (
            <div className="prop-static">
              None of the images could be read. JPEG 2000, JBIG2 and fax-encoded scans are not decodable here, and they are left exactly as
              they are by a pass as well as by this list.
            </div>
          )}
          <ColorList list={imageColors ?? []} onPick={addPair} />
          {!!imageColors?.length && (
            // Says what these numbers are, because they are not the counts in
            // the list above: those are marks painted, these are pixels covered.
            // Read without that, a scan's white at 4,000,000 next to a vector
            // line at 3 looks like a list sorted wrongly.
            <div className="prop-static">
              Measured from the pixels, commonest first — the figure is roughly how many pixels each covers, so the background comes first and
              the lines you are probably after are further down. A colour here is the centre of a cluster, which is the value most likely to
              catch a whole line rather than half of it.
            </div>
          )}
        </>
      )}

      {!exp && images > 0 && (
        // The commonest reason a colour that is plainly on screen is not in the
        // list. Modify Colors cannot touch a raster, and saying so here is the
        // difference between a tool that looks broken and one that says which
        // tool to use instead.
        <div className="prop-static cp-warn">
          This page also draws {images} image{images === 1 ? "" : "s"}. Colours inside an image are not listed and Modify Colors cannot change
          them — use <b>Experimental Modify Colors</b> to replace them, <b>Mask Images</b> to make one transparent, or Grayscale/Colorize with{" "}
          <b>Images</b> ticked.
        </div>
      )}

      <ColorPairRows opts={opts} set={set} empty="Pick a colour above, or add one by hand." />
      {exp && <ProcessImages opts={opts} set={set} />}
      <div className="prop-static">
        {exp ? (
          <>
            Changes vector content on the current page, and the pixels of its images when <b>Images</b> is ticked. <b>None</b> removes the
            marks drawn in that colour, and makes the matching pixels of an image transparent.
          </>
        ) : (
          <>
            Modify Colors changes vector content on the current page. <b>None</b> removes the marks drawn in that colour — the geometry stays
            in the file but paints nothing, and text in it becomes invisible rather than being deleted.
          </>
        )}
      </div>
    </>
  );
}

/**
 * A strip of the colours that are actually there, each adding a rule when
 * pressed. Shared by the dialog (the page's palette) and the Properties panel
 * (the selected markups' own colours) — in both places it is the control that
 * makes Modify Colors usable at all, because an exact hex is not something
 * anyone can pick out of a colour wheel.
 */
export function ColorList({ list, onPick }: { list: { color: string; count?: number; usage?: string }[]; onPick: (color: string) => void }) {
  if (!list.length) return null;
  return (
    <div className="cp-list">
      {list.map((c) => (
        <button
          key={c.color}
          className="cp-list-row"
          // A coloured square with no text has no accessible name at all —
          // `title` is a tooltip, not a label — so a screen reader (and any
          // automation) meets a row of anonymous buttons. It is also why the hex
          // is printed rather than left to a hover: a swatch tells you a colour
          // is reddish, not that it is the red you are hunting for.
          aria-label={`${c.color}${c.usage ? `, ${c.usage}` : ""}${c.count ? `, ${c.count} uses` : ""}`}
          onClick={() => onPick(c.color)}
        >
          <span className="cp-swatch" style={{ background: c.color }} aria-hidden />
          <span className="cp-list-hex">{c.color}</span>
          <span className="cp-list-note">{[c.usage, c.count ? `${c.count}×` : ""].filter(Boolean).join(" · ")}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * The `from → to` rows themselves, plus the tolerance that decides how near a
 * colour has to be to count. Shared with the Properties panel, where the only
 * difference is which colours seed the list.
 */
export function ColorPairRows({ opts, set, empty }: { opts: ColorProcess; set: (p: Partial<ColorProcess>) => void; empty: string }) {
  const pairs = opts.pairs ?? [];
  const edit = (i: number, patch: { from?: string; to?: string }) => set({ pairs: pairs.map((q, j) => (j === i ? { ...q, ...patch } : q)) });
  return (
    <>
      <div className="dlg-h">Replace</div>
      {!pairs.length && <div className="prop-static">{empty}</div>}
      {pairs.map((p, i) => (
        // Labelled, because a row of two identical swatches with an arrow
        // between them reads as "done" when it is in fact a colour mapped to
        // itself. That is the state a new row starts in, and applying it changes
        // nothing — see `hasRealPair`.
        <div key={i} className={`cp-pair ${isIdentity(p) ? "idle" : ""}`}>
          <span className="cp-pair-label">From</span>
          <input type="color" aria-label={`Replace ${p.from}`} value={p.from} onChange={(e) => edit(i, { from: e.target.value })} title="The colour on the page" />
          <span aria-hidden>→</span>
          <span className="cp-pair-label">To</span>
          {p.to ? (
            <input
              type="color"
              aria-label={`Change ${p.from} to ${p.to}`}
              value={p.to}
              onChange={(e) => edit(i, { to: e.target.value })}
              title="What to change it to"
            />
          ) : (
            <span className="cp-none" aria-hidden>none</span>
          )}
          {/* "No colour" is a third choice, not a colour — the marks drawn in
              `from` stop being drawn. Same shape as the Fill row's None button
              in the Properties panel, where '' has always meant no fill. */}
          <button
            className={`mini-btn ${p.to ? "" : "active"}`}
            aria-pressed={!p.to}
            title={p.to ? "Remove the marks drawn in this colour instead of recolouring them" : "Pick a replacement colour instead"}
            onClick={() => edit(i, { to: p.to ? "" : p.from })}
          >
            None
          </button>
          <button className="mini-btn" onClick={() => set({ pairs: pairs.filter((_, j) => j !== i) })}>Remove</button>
        </div>
      ))}
      {pairs.length > 0 && !hasRealPair(opts) && (
        <div className="prop-static cp-warn">
          Every row still maps a colour to itself — set the <b>To</b> swatch, or press <b>None</b> to remove that colour instead.
        </div>
      )}
      <button className="mini-btn" style={{ marginTop: 4 }} onClick={() => set({ pairs: [...pairs, { from: "#000000", to: "#000000" }] })}>
        + Add colour
      </button>
      <Tolerance opts={opts} set={set} />
    </>
  );
}

function isIdentity(p: { from: string; to: string }): boolean {
  // "No colour" is never a no-op, however much it looks like an empty field.
  if (!p.to) return false;
  return p.from.toLowerCase() === p.to.toLowerCase();
}

/**
 * Does this Modify Colors setup actually change anything?
 *
 * A new row is `from → from`: picking a colour off the page tells us what to
 * match, not what to make it, and there is no honest colour to guess. So the row
 * starts as a no-op, and Apply has to say so rather than run a pass that rewrites
 * 44 operators to the values they already had and reports success.
 */
export function hasRealPair(p: ColorProcess): boolean {
  return (p.pairs ?? []).some((q) => !isIdentity(q));
}

function PageRange({
  mode,
  kind,
  setKind,
  custom,
  setCustom,
  page,
  numPages,
  count,
}: {
  mode: ColorProcessMode;
  kind: RangeKind;
  setKind: (k: RangeKind) => void;
  custom: string;
  setCustom: (s: string) => void;
  page: number;
  numPages: number;
  count: number;
}) {
  if (isModifyMode(mode)) {
    // Both substitution modes read their palette off this page and are defined
    // against it, so neither silently applies a page-1 palette to 296 sheets.
    return <div className="prop-static">Applies to page {page + 1} only.</div>;
  }
  return (
    <>
      <div className="dlg-h">Pages</div>
      <div className="form-row">
        <label className="tb-vis"><input type="radio" checked={kind === "all"} onChange={() => setKind("all")} /> All ({numPages})</label>
        <label className="tb-vis"><input type="radio" checked={kind === "current"} onChange={() => setKind("current")} /> Current ({page + 1})</label>
        <label className="tb-vis"><input type="radio" checked={kind === "custom"} onChange={() => setKind("custom")} /> Range</label>
      </div>
      {kind === "custom" && (
        <div className="form-row">
          <input
            style={{ flex: 1 }}
            placeholder="e.g. 1-3, 5, 9"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            onFocus={() => setKind("custom")}
          />
          <span className="prop-static">{count} page{count === 1 ? "" : "s"}</span>
        </div>
      )}
    </>
  );
}

export function CpRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="prop-row" style={{ margin: "6px 0" }}>
      <span className="prop-label">{label}</span>
      {children}
    </label>
  );
}

export function CpSlider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  format,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  format: (v: number) => string;
}) {
  return (
    <CpRow label={label}>
      <span className="prop-inline">
        <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} style={{ flex: 1 }} />
        <span className="cp-value">{format(value)}</span>
      </span>
    </CpRow>
  );
}

// ----------------------------------------------------------------- preview ---

/**
 * Before and after, side by side.
 *
 * The page is rendered **once** and kept as an `ImageData`; every settings change
 * copies those pixels and re-maps the copy. That is the whole reason the preview
 * can keep up with a dragged slider — a re-render of an A1 sheet is hundreds of
 * milliseconds, a re-map of a 300px thumbnail is under one.
 */
/**
 * Read the colour under a click on the preview canvas.
 *
 * The canvas is displayed at whatever width the column gives it, so the click
 * has to be scaled back into the source bitmap's own coordinates — using the
 * *rendered* size and not `canvas.width` is a one-line mistake that silently
 * samples the wrong part of the sheet.
 */
function pickFromCanvas(e: React.MouseEvent<HTMLCanvasElement>, source: ImageData | null, onPick: (hex: string) => void): void {
  if (!source) return;
  const rect = e.currentTarget.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.floor(((e.clientX - rect.left) / rect.width) * source.width);
  const y = Math.floor(((e.clientY - rect.top) / rect.height) * source.height);
  if (x < 0 || y < 0 || x >= source.width || y >= source.height) return;
  const i = (y * source.width + x) * 4;
  onPick(rgbToHex([source.data[i] / 255, source.data[i + 1] / 255, source.data[i + 2] / 255]));
}

function Preview({
  docId,
  page,
  opts,
  onPick,
}: {
  docId: string;
  page: number;
  opts: ColorProcess;
  /** When set, the Before pane becomes an eyedropper over the rendered page. */
  onPick?: (hex: string) => void;
}) {
  const beforeRef = useRef<HTMLCanvasElement>(null);
  const afterRef = useRef<HTMLCanvasElement>(null);
  const [source, setSource] = useState<ImageData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setSource(null);
    setFailed(false);
    const reg = docRegistry.get(docId);
    if (!reg) return;
    let handle: { cancel: () => void } | null = null;
    void (async () => {
      try {
        const native = await nativeRenderPageRgba(docId, page, { maxWidth: PREVIEW_W });
        if (!live) return;
        if (native) {
          setSource(native.imageData);
          return;
        }
        const pdf = await reg.getPdf();
        const pdfPage = await pdf.getPage(page + 1);
        const view = pdfPage.getViewport({ scale: 1 });
        const h = renderPageFrame(pdfPage, { scale: PREVIEW_W / Math.max(1, view.width), quality: 1 });
        handle = h;
        const frame = await h.done;
        if (!live || !frame) return;
        const ctx = frame.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        setSource(ctx.getImageData(0, 0, frame.width, frame.height));
        frame.width = 0;
        frame.height = 0;
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
      handle?.cancel();
    };
  }, [docId, page]);

  // Paint both panes whenever the source or the settings change.
  useEffect(() => {
    if (!source) return;
    for (const [ref, processed] of [
      [beforeRef, false],
      [afterRef, true],
    ] as const) {
      const canvas = ref.current;
      if (!canvas) continue;
      canvas.width = source.width;
      canvas.height = source.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      const frame = new ImageData(new Uint8ClampedArray(source.data), source.width, source.height);
      if (processed) processPixels(opts, frame.data);
      ctx.putImageData(frame, 0, 0);
    }
  }, [source, opts]);

  return (
    <>
      <div className="dlg-h">Preview{onPick ? " — click “Before” to pick a colour" : ""}</div>
      <div className="cp-preview">
        <figure>
          <canvas
            ref={beforeRef}
            className={`cp-canvas ${onPick ? "pickable" : ""}`}
            onClick={onPick ? (e) => pickFromCanvas(e, source, onPick) : undefined}
          />
          <figcaption>Before</figcaption>
        </figure>
        <figure>
          <canvas ref={afterRef} className={`cp-canvas ${opts.mode === "mask" ? "alpha" : ""}`} />
          <figcaption>After</figcaption>
        </figure>
      </div>
      {!source && !failed && <div className="prop-static">Rendering the page…</div>}
      {failed && <div className="prop-static">That page could not be rendered for preview; processing will still run.</div>}
      {opts.mode === "modify" && (
        <div className="prop-static">
          The preview matches colours in the rendered image, so soft edges may look unchanged; the engine matches the colour the object was drawn in.
        </div>
      )}
      {opts.mode === "modifyImages" && (
        // The honest reading of this preview is the reverse of plain Modify
        // Colors': what it shows for the *images* is what the engine will do,
        // because both are matching pixels. It is the vector half that differs,
        // and in the safe direction — the engine catches an edge the preview
        // leaves alone, never the other way round.
        <div className="prop-static">
          For images this preview is what the engine will produce. For vector content the engine matches the colour each object was drawn in,
          so it will also catch soft edges that look unchanged above.
        </div>
      )}
      {opts.processImages === false && opts.mode !== "modify" && opts.mode !== "mask" && (
        <div className="prop-static">Images are shown processed above but will be left alone — tick Images to include them.</div>
      )}
    </>
  );
}
