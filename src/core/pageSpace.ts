/**
 * The two coordinate spaces a page has, and the only sanctioned way between
 * them.
 *
 * **View space** is what the app works in everywhere: points, top-left origin,
 * y-down, on the page *as displayed*. Markups are stored in it, the pointer
 * reports it, the SVG overlay's `viewBox` is it. **User space** is what the PDF
 * itself is written in: y-up, origin wherever the page's box says, unrotated.
 *
 * Converting between them is not `h - y`. Three things make it not that, and
 * every one of them is real in files people actually open:
 *
 * - **The box need not start at the origin.** Many CAD-exported sheets have a
 *   `/MediaBox` like `[-1191.97 -841.89 1191.97 841.89]`, centred on (0,0).
 * - **A `/CropBox` inside the `/MediaBox` is what gets displayed**, so the
 *   visible page's top-left is the crop box's, not the media box's.
 * - **`/Rotate`** turns the whole thing, and then x and y are not even the same
 *   axes on the two sides.
 *
 * pdf.js's viewport already answers all three, correctly, for the very page the
 * user is looking at — it is what drew it. So this module is a thin wrapper over
 * `convertToViewportPoint`/`convertToPdfPoint` and **nothing else in the app may
 * do the conversion by hand.** Snapshot, Erase and Cut did (`h - y` against the
 * media height) and took the wrong region out of any file where one of the three
 * applied; the content editor went through here from the start and never had the
 * bug.
 */
import { docRegistry } from "../store/docStore";
import { nativePageBox, type NativePageBox } from "./nativeRender";

/** Wrap a page's coordinate space so the two conversions are named rather than inlined. */
export interface PageSpace {
  /** PDF user space → view space (top-left origin, y-down). */
  toView: (x: number, y: number) => { x: number; y: number };
  /** View space → PDF user space. */
  toUser: (x: number, y: number) => { x: number; y: number };
}

/** Pure math conversion matching `annotate.rs::to_pdf` and `render_query.rs::pdf_pt_to_view`. */
export function pageSpaceFromBox(b: NativePageBox): PageSpace {
  const w = Math.abs(b.x1 - b.x0) || 1;
  const h = Math.abs(b.y1 - b.y0) || 1;
  const rot = ((b.rotate % 360) + 360) % 360;
  return {
    toView: (px, py) => {
      const ux = px - b.x0;
      const uy = b.y1 - py;
      if (rot === 90) return { x: h - uy, y: ux };
      if (rot === 180) return { x: w - ux, y: h - uy };
      if (rot === 270) return { x: uy, y: w - ux };
      return { x: ux, y: uy };
    },
    toUser: (vx, vy) => {
      let ux: number;
      let uy: number;
      if (rot === 90) {
        ux = vy;
        uy = h - vx;
      } else if (rot === 180) {
        ux = w - vx;
        uy = h - vy;
      } else if (rot === 270) {
        ux = w - vy;
        uy = vx;
      } else {
        ux = vx;
        uy = vy;
      }
      return { x: b.x0 + ux, y: b.y1 - uy };
    },
  };
}

export async function pageSpace(docId: string, page: number): Promise<PageSpace | null> {
  const reg = docRegistry.get(docId);
  if (!reg) return null;
  const nativeBox = await nativePageBox(docId, page);
  if (nativeBox) return pageSpaceFromBox(nativeBox);
  const pdf = await reg.getPdf();
  const proxy = await pdf.getPage(page + 1);
  const vp = proxy.getViewport({ scale: 1 });
  return {
    toView: (x, y) => {
      const [vx, vy] = vp.convertToViewportPoint(x, y);
      return { x: vx, y: vy };
    },
    toUser: (x, y) => {
      const [ux, uy] = vp.convertToPdfPoint(x, y);
      return { x: ux, y: uy };
    },
  };
}

/**
 * A view-space rectangle as a user-space one, for the region tools.
 *
 * All four corners are mapped and the extent taken, rather than the two
 * opposite ones: on a rotated page the corner that was top-left is not top-left
 * any more, and a rect built from a mapped `(x0,y0)`/`(x1,y1)` pair comes out
 * inside-out.
 */
export function toUserRect(sp: PageSpace, r: { x0: number; y0: number; x1: number; y1: number }): [number, number, number, number] {
  const cs = [sp.toUser(r.x0, r.y0), sp.toUser(r.x1, r.y0), sp.toUser(r.x1, r.y1), sp.toUser(r.x0, r.y1)];
  const xs = cs.map((c) => c.x);
  const ys = cs.map((c) => c.y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * A view-space polygon as a user-space vertex list, for polygon snapshot.
 * Maps every vertex through pdf.js's viewport so offset MediaBox, CropBox and
 * `/Rotate` are honoured identically to `toUserRect`.
 */
export function toUserPolygon(sp: PageSpace, pts: { x: number; y: number }[]): [number, number][] {
  return pts.map((p) => {
    const u = sp.toUser(p.x, p.y);
    return [u.x, u.y];
  });
}

/** Axis-aligned extent `[x0, y0, x1, y1]` of a user-space polygon. */
export function userPolyBounds(pts: [number, number][]): [number, number, number, number] {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const [x, y] of pts) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
}
