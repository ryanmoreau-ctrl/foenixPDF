/**
 * Whether a page is showing the overlapping-markups list (hold Shift over a
 * stack of markups; Shift+Space steps through them — AEC PDF's "cycle
 * through overlapping markups"). A plain module value, like `cursor.ts`,
 * because the one reader that needs it is a key handler elsewhere: Space is
 * also hold-to-pan (Viewport), and that must stand down while Shift+Space is
 * cycling, or every step would arm the pan as well.
 */
let active = false;

export function setCycling(on: boolean): void {
  active = on;
}

export function isCycling(): boolean {
  return active;
}
