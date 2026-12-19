import type { PatLine } from "../types";
import type { HatchDef } from "./hatch";

/**
 * The built-in pattern library. The engine that draws these — and the
 * description of the PAT line-family model they are written in — lives in
 * `hatch.ts`; this file is data only.
 *
 * Most entries follow standard PAT line-family drafting definitions, so a region
 * hatched here matches standard CAD/AEC pattern names. The architectural
 * brick/tile/ceiling sets cover the AR-* and UB-* drafting names, and the
 * Drafting group mirrors standard fine architectural fill patterns. A handful —
 * the speckles — are authored in the same idiom, because the traditional
 * originals for those (AR-CONC, AR-SAND) only read correctly at architectural
 * scales. CONCRETE is the exception: it *is* AR-CONC, shrunk to sheet size,
 * because the stones are what make it read as concrete.
 *
 * Anything not here can still be loaded from a .pat file with `parsePat`.
 */

const L = (angle: number, x: number, y: number, dx: number, dy: number, ...dash: number[]): PatLine => ({
  angle,
  x,
  y,
  dx,
  dy,
  dash,
});

/**
 * Pattern units are inches (see `hatchSegments`). The ISO patterns and a few of
 * the AEC PDF ones are published in millimetres, so they are written here as
 * their real millimetre figures times this — the numbers stay checkable against
 * the source file instead of turning into rounded decimals.
 */
const MM = 1 / 25.4;

/**
 * AR-CONC's thirteen families of stones and dots. AR-CMU is the same aggregate
 * with block coursing over it, so it is shared rather than copied; nothing
 * mutates a definition's lines (`makeHatchFill` clones them).
 */
const AR_CONC_LINES: PatLine[] = [
  L(50, 0, 0, 4.12975034, -5.89789472, 0.75, -8.25),
  L(355, 0, 0, -2.03781207, 7.3723684, 0.6, -6.6),
  L(100.45144446, 0.59771681, -0.05229344, 5.7305871, -6.9397673, 0.63740192, -7.01142112),
  L(46.1842, 0, 2, 6.19462554, -8.84684596, 1.125, -12.375),
  L(96.63563549, 0.88936745, 1.86206693, 8.59588239, -10.40964966, 0.95610342, -10.5171376),
  L(351.18416399, 0, 2, 7.74327494, 11.05855746, 0.9, -9.90000001),
  L(21, 1, 1.5, 4.12975034, -5.89789472, 0.75, -8.25),
  L(326, 1, 1.5, -2.03781207, 7.3723684, 0.6, -6.6),
  L(71.45144474, 1.49742254, 1.16448426, 5.7305871, -6.9397673, 0.6374019, -7.01142112),
  L(37.5, 0, 0, 2.123, 2.567, 0, -6.52, 0, -6.7, 0, -6.625),
  L(7.5, 0, 0, 3.123, 3.567, 0, -3.82, 0, -6.37, 0, -2.525),
  L(-32.5, -2.23, 0, 4.6234, 2.678, 0, -2.5, 0, -7.8, 0, -10.35),
  L(-42.5, -3.23, 0, 3.6234, 4.678, 0, -3.25, 0, -5.18, 0, -7.35),
];

/** A pattern's lines at `k` times their size — every length scales, angles do not. */
const scaled = (lines: PatLine[], k: number): PatLine[] =>
  lines.map((l) => ({ ...l, x: l.x * k, y: l.y * k, dx: l.dx * k, dy: l.dy * k, dash: l.dash.map((d) => d * k) }));

export const BUILTIN_HATCHES: HatchDef[] = [
  { name: "SOLID", description: "Solid fill", solid: true, lines: [] },
  { name: "LINE", description: "Parallel horizontal lines", lines: [L(0, 0, 0, 0, 0.125)] },
  { name: "NET", description: "Horizontal / vertical grid", lines: [L(0, 0, 0, 0, 0.125), L(90, 0, 0, 0, 0.125)] },
  { name: "GRID", description: "Coarse grid", lines: [L(0, 0, 0, 0, 0.25), L(90, 0, 0, 0, 0.25)] },
  { name: "ANGLE", description: "Angle steel", lines: [L(0, 0, 0, 0, 0.275, 0.2, -0.075), L(90, 0, 0, 0, 0.275, 0.2, -0.075)] },
  { name: "BRICK", description: "Brick or masonry-type surface", lines: [L(0, 0, 0, 0, 0.25), L(90, 0, 0, 0.25, 0.25, 0.25, -0.25)] },
  { name: "CROSS", description: "A series of crosses", lines: [L(0, 0, 0, 0.25, 0.25, 0.125, -0.375), L(90, 0.0625, -0.0625, 0.25, 0.25, 0.125, -0.375)] },
  { name: "DASH", description: "Dashed lines", lines: [L(0, 0, 0, 0.125, 0.125, 0.125, -0.125)] },
  { name: "DOTS", description: "A series of dots", lines: [L(0, 0, 0, 0.03125, 0.0625, 0, -0.125)] },
  { name: "SQUARE", description: "Small aligned squares", lines: [L(0, 0, 0, 0, 0.125, 0.125, -0.125), L(90, 0, 0, 0, 0.125, 0.125, -0.125)] },
  { name: "PLUS", description: "A series of plus signs", lines: [L(0, 0, 0, 0.5, 0.5, 0.25, -0.75), L(90, 0.125, -0.125, 0.5, 0.5, 0.25, -0.75)] },
  { name: "ZIGZAG", description: "Staircase effect", lines: [L(0, 0, 0, 0.125, 0.125, 0.125, -0.125), L(90, 0.125, 0, 0.125, 0.125, 0.125, -0.125)] },
  { name: "ANSI31", description: "ANSI Iron, Brick, Stone masonry", lines: [L(45, 0, 0, 0, 0.125)] },
  { name: "ANSI32", description: "ANSI Steel", lines: [L(45, 0, 0, 0, 0.375), L(45, 0.176776695, 0, 0, 0.375)] },
  {
    name: "ANSI33",
    description: "ANSI Bronze, Brass, Copper",
    lines: [L(45, 0, 0, 0, 0.25), L(45, 0.176776695, 0, 0, 0.25, 0.125, -0.0625)],
  },
  {
    name: "ANSI34",
    description: "ANSI Plastic, Rubber",
    lines: [L(45, 0, 0, 0, 0.75), L(45, 0.176776695, 0, 0, 0.75), L(45, 0.353553391, 0, 0, 0.75), L(45, 0.530330086, 0, 0, 0.75)],
  },
  {
    name: "ANSI35",
    description: "ANSI Fire brick, Refractory material",
    lines: [L(45, 0, 0, 0, 0.25), L(45, 0.176776695, 0, 0, 0.25, 0.3125, -0.0625, 0, -0.0625)],
  },
  { name: "ANSI36", description: "ANSI Marble, Slate, Glass", lines: [L(45, 0, 0, 0.21875, 0.125, 0.3125, -0.0625, 0, -0.0625)] },
  { name: "ANSI37", description: "ANSI Lead, Zinc, Insulation", lines: [L(45, 0, 0, 0, 0.125), L(135, 0, 0, 0, 0.125)] },
  { name: "ANSI38", description: "ANSI Aluminum", lines: [L(45, 0, 0, 0, 0.125), L(135, 0, 0, 0.25, 0.125, 0.3125, -0.1875)] },

  // ---- Materials -------------------------------------------------------
  // AR-CONC at 1/12 — a foot of the CAD original to the inch of sheet — so
  // that at hatch scale 1 the stones are 1.5–2.5mm triangles among fine dots,
  // which is what a concrete hatch looks like on a printed drawing. AR-CONC
  // itself stays below at full size for anyone matching an CAD file.
  {
    name: "CONCRETE",
    description: "Concrete — stones and dots (AR-CONC at sheet scale)",
    group: "Materials",
    lines: scaled(AR_CONC_LINES, 1 / 12),
  },
  // Speckle patterns: several dot families at offsets that do not share a
  // period, so the dots read as scattered aggregate rather than a grid.
  {
    name: "CONCRETE-FINE",
    description: "Concrete — fine aggregate",
    group: "Materials",
    lines: [
      L(0, 0, 0, 0.075, 0.055, 0, -0.075),
      L(0, 0.027, 0.021, 0.085, 0.055, 0, -0.085),
      L(90, 0.015, 0.011, 0.08, 0.06, 0, -0.08),
    ],
  },
  {
    name: "REINF-CONCRETE",
    description: "Reinforced concrete — speckle with 45° hatch",
    group: "Materials",
    lines: [
      L(45, 0, 0, 0, 0.28),
      L(0, 0, 0, 0.15, 0.11, 0, -0.15),
      L(90, 0.031, 0.022, 0.16, 0.12, 0, -0.16),
    ],
  },
  {
    name: "SACNCR",
    description: "Concrete — ANSI section, fine 45° with dots",
    group: "Materials",
    lines: [L(45, 0, 0, 0, 0.09375), L(45, 0.066291261, 0, 0, 0.09375, 0, -0.09375)],
  },
  {
    name: "INSULATION",
    description: "Batt insulation — zigzag",
    group: "Materials",
    lines: [L(45, 0, 0, 0.088, 0.088, 0.125, -0.05), L(135, 0, 0, 0.088, 0.088, 0.125, -0.05)],
  },
  {
    name: "INSUL",
    description: "Insulation material — banded courses",
    group: "Materials",
    lines: [L(0, 0, 0, 0, 0.375), L(0, 0, 0.125, 0, 0.375, 0.125, -0.125), L(0, 0, 0.25, 0, 0.375, 0.125, -0.125)],
  },
  {
    name: "RIGID-INSUL",
    description: "Rigid insulation board",
    group: "Materials",
    lines: [L(45, 0, 0, 0, 0.75), L(135, 0, 0, 0, 0.75)],
  },
  {
    name: "TIMBER",
    description: "Timber / wood grain",
    group: "Materials",
    lines: [L(0, 0, 0, 0, 0.0625, 0.75, -0.1), L(0, 0.4, 0.03125, 0, 0.0625, 0.5, -0.35)],
  },
  {
    name: "WOOD1",
    description: "Parallel-grain wood",
    group: "Materials",
    lines: [
      L(216.8699, 0.4, 1, -3.6, 0.2, 0.5, -4.5),
      L(206.5651, 1, 0.7, 1.341641, 0.447214, 1.118034, -1.118034),
      L(198.4349, 1, 0.2, 2.213594, 0.316228, 0.632456, -2.529822),
    ],
  },
  {
    name: "PLYWD",
    description: "Plywood — 1/4\" plies with 45° end grain",
    group: "Materials",
    lines: [L(0, 0, 0, 0, 0.25), L(45, 0, 0, 0, 0.70710678, 0.35355339, -0.70710678)],
  },
  {
    name: "STEEL",
    description: "Steel material — paired 45° lines",
    group: "Materials",
    lines: [L(45, 0, 0, 0, 0.125), L(45, 0, 0.0625, 0, 0.125)],
  },
  {
    name: "BOX",
    description: "Box steel",
    group: "Materials",
    lines: [
      L(90, 0, 0, 0, 1),
      L(90, 0.25, 0, 0, 1),
      L(0, 0, 0, 0, 1, -0.25, 0.25),
      L(0, 0, 0.25, 0, 1, -0.25, 0.25),
      L(0, 0, 0.5, 0, 1, 0.25, -0.25),
      L(0, 0, 0.75, 0, 1, 0.25, -0.25),
      L(90, 0.5, 0, 0, 1, 0.25, -0.25),
      L(90, 0.75, 0, 0, 1, 0.25, -0.25),
    ],
  },
  {
    name: "BRASS",
    description: "Brass material",
    group: "Materials",
    lines: [L(0, 0, 0, 0, 0.25), L(0, 0, 0.125, 0, 0.25, 0.125, -0.0625)],
  },
  {
    name: "PLAST",
    description: "Plastic material",
    group: "Materials",
    lines: [L(0, 0, 0, 0, 0.25), L(0, 0, 0.03125, 0, 0.25), L(0, 0, 0.0625, 0, 0.25)],
  },
  {
    name: "TRANS",
    description: "Heat transfer material",
    group: "Materials",
    lines: [L(0, 0, 0, 0, 0.25), L(0, 0, 0.125, 0, 0.25, 0.125, -0.125)],
  },
  {
    name: "FLEX",
    description: "Flexible material",
    group: "Materials",
    lines: [
      L(0, 0, 0, 0, 0.25, 0.25, -0.25),
      L(45, 0.25, 0, 0.176776695, 0.176776695, 0.0625, -0.228553391, 0.0625, -0.353553391),
    ],
  },
  {
    name: "CORK",
    description: "Cork material",
    group: "Materials",
    lines: [
      L(0, 0, 0, 0, 0.125),
      L(135, 0.0625, -0.0625, 0, 0.35355339, 0.176776696, -0.176776696),
      L(135, 0.09375, -0.0625, 0, 0.35355339, 0.176776696, -0.176776696),
      L(135, 0.125, -0.0625, 0, 0.35355339, 0.176776696, -0.176776696),
    ],
  },
  {
    name: "CLAY-MAT",
    description: "Clay material — banded courses (CAD CLAY)",
    group: "Materials",
    lines: [
      L(0, 0, 0, 0, 0.1875),
      L(0, 0, 0.03125, 0, 0.1875),
      L(0, 0, 0.0625, 0, 0.1875),
      L(0, 0, 0.125, 0, 0.1875, 0.1875, -0.125),
    ],
  },
  { name: "GRATE", description: "Grated area", group: "Materials", lines: [L(0, 0, 0, 0, 0.03125), L(90, 0, 0, 0, 0.125)] },
  {
    name: "MUDST",
    description: "Mud and sand",
    group: "Materials",
    lines: [L(0, 0, 0, 0.5, 0.25, 0.25, -0.25, 0, -0.25, 0, -0.25)],
  },

  // ---- Geotechnical ----------------------------------------------------
  // Section symbols for soil and rock. Fines are dashes, granular material is
  // dots, and the two are combined for mixed soils.
  {
    name: "SAND",
    description: "Sand — uniform dots",
    group: "Geotechnical",
    lines: [
      L(0, 0, 0, 0.075, 0.06, 0, -0.075),
      L(0, 0.037, 0.03, 0.075, 0.06, 0, -0.075),
      L(90, 0.019, 0.015, 0.088, 0.07, 0, -0.088),
    ],
  },
  {
    name: "GRAVEL",
    description: "Gravel — coarse dots and chips",
    group: "Geotechnical",
    lines: [
      L(0, 0, 0, 0.16, 0.12, 0, -0.16),
      L(0, 0.078, 0.06, 0.16, 0.12, 0.045, -0.115),
      L(60, 0.04, 0.03, 0.19, 0.16, 0.055, -0.135),
    ],
  },
  {
    name: "CLAY",
    description: "Clay — staggered horizontal dashes",
    group: "Geotechnical",
    lines: [L(0, 0, 0, 0, 0.09, 0.22, -0.14), L(0, 0.18, 0.045, 0, 0.09, 0.22, -0.14)],
  },
  {
    name: "SILT",
    description: "Silt — dashes with dots between",
    group: "Geotechnical",
    lines: [L(0, 0, 0, 0, 0.125, 0.2, -0.16), L(0, 0.1, 0.0625, 0.18, 0.125, 0, -0.18)],
  },
  {
    name: "SILTY-CLAY",
    description: "Silty clay — dashes over dashes",
    group: "Geotechnical",
    lines: [L(0, 0, 0, 0, 0.1, 0.25, -0.12), L(0, 0.15, 0.05, 0, 0.1, 0.08, -0.29)],
  },
  {
    name: "SANDY-CLAY",
    description: "Sandy clay — dashes with dots",
    group: "Geotechnical",
    lines: [L(0, 0, 0, 0, 0.11, 0.25, -0.15), L(0, 0.09, 0.055, 0.13, 0.11, 0, -0.13)],
  },
  {
    name: "ROCK",
    description: "Rock — coarse crosshatch",
    group: "Geotechnical",
    lines: [L(45, 0, 0, 0, 0.19), L(135, 0, 0, 0, 0.19)],
  },
  {
    name: "BEDROCK",
    description: "Bedrock — crosshatch with bedding",
    group: "Geotechnical",
    lines: [L(45, 0, 0, 0, 0.22), L(135, 0, 0, 0, 0.22), L(0, 0, 0, 0, 0.44)],
  },
  {
    name: "WEATHERED-ROCK",
    description: "Weathered rock — broken crosshatch",
    group: "Geotechnical",
    lines: [L(45, 0, 0, 0, 0.19, 0.3, -0.12), L(135, 0, 0, 0, 0.19, 0.3, -0.12)],
  },
  {
    name: "FILL",
    description: "Made ground / engineered fill",
    group: "Geotechnical",
    lines: [L(45, 0, 0, 0, 0.16, 0.18, -0.1), L(135, 0, 0, 0, 0.16, 0.18, -0.1)],
  },
  {
    name: "TOPSOIL",
    description: "Topsoil — short dashes and dots",
    group: "Geotechnical",
    lines: [L(60, 0, 0, 0.12, 0.1, 0.07, -0.13), L(0, 0.05, 0.05, 0.16, 0.14, 0, -0.16)],
  },
  {
    name: "PEAT",
    description: "Peat / organic — lines with ticks",
    group: "Geotechnical",
    lines: [L(0, 0, 0, 0, 0.16), L(90, 0, 0, 0.16, 0.25, 0.06, -0.1)],
  },
  {
    name: "HARDCORE",
    description: "Hardcore / crushed stone",
    group: "Geotechnical",
    lines: [
      L(30, 0, 0, 0.22, 0.18, 0.09, -0.13),
      L(150, 0.08, 0.06, 0.22, 0.18, 0.09, -0.13),
      L(90, 0.15, 0.1, 0.24, 0.2, 0.07, -0.17),
    ],
  },
  {
    name: "WATER",
    description: "Water / saturated zone",
    group: "Geotechnical",
    lines: [L(0, 0, 0, 0, 0.14, 0.4, -0.2), L(0, 0.3, 0.07, 0, 0.14, 0.4, -0.2)],
  },
  {
    name: "DOLMIT",
    description: "Geological rock layering",
    group: "Geotechnical",
    lines: [L(0, 0, 0, 0, 0.25), L(45, 0, 0, 0, 0.70710678, 0.353553391, -0.707106781)],
  },

  // ---- Architectural ---------------------------------------------------
  // The AR-* elevation patterns. These are drawn at building scale — units are
  // inches of real brick and block — so they want a hatch scale well under 1
  // on a sheet, exactly as they do in CAD.
  {
    name: "AR-BRSTD",
    description: "Standard brick elevation, stretcher (running) bond",
    group: "Architectural",
    lines: [L(0, 0, 0, 0, 2.667), L(90, 0, 0, 2.667, 4, 2.667, -2.667)],
  },
  {
    name: "AR-BRK-STACK",
    description: "Standard brick elevation, stack bond",
    group: "Architectural",
    lines: [L(0, 0, 0, 0, 2.6666666667), L(90, 0, 0, 0, 8)],
  },
  {
    name: "AR-BRELM",
    description: "Standard brick elevation, English bond with mortar joints",
    group: "Architectural",
    lines: [
      L(0, 0, 0, 0, 5.334, 7.625, -0.375),
      L(0, 0, 2.25, 0, 5.334, 7.625, -0.375),
      L(0, 2, 2.667, 0, 5.334, 3.625, -0.375),
      L(0, 2, 4.917, 0, 5.334, 3.625, -0.375),
      L(90, 0, 0, 0, 8, 2.25, -3.084),
      L(90, -0.375, 0, 0, 8, 2.25, -3.084),
      L(90, 2, 2.667, 0, 4, 2.25, -3.084),
      L(90, 1.625, 2.667, 0, 4, 2.25, -3.084),
    ],
  },
  {
    name: "AR-BRK-NORMAN-3RD",
    description: "Norman brick elevation, third bond",
    group: "Architectural",
    lines: [
      L(0, 0, 0, 0, 2.6666666667),
      L(90, 0, 0, 0, 12, 2.6666666667, -2.6666666667),
      L(90, 4, 2.6666666667, 0, 12, 2.6667, -2.6666666667),
    ],
  },
  {
    name: "AR-BRK-ROMAN-3RD",
    description: "Roman brick elevation, third running bond",
    group: "Architectural",
    lines: [L(0, 0, 0, 0, 2), L(90, 0, 0, 0, 12, 2, -2), L(90, 4, 2, 0, 12, 2, -2)],
  },
  {
    name: "AR-BRK-UTIL-3RD",
    description: "Utility brick elevation, third bond",
    group: "Architectural",
    lines: [L(0, 0, 0, 0, 4), L(90, 0, 0, 0, 12, 4, -4), L(90, 4, 4, 0, 12, 4, -4)],
  },
  {
    name: "AR-B816",
    description: "8x16 block elevation, stretcher bond",
    group: "Architectural",
    lines: [L(0, 0, 0, 0, 8), L(90, 0, 0, 8, 8, 8, -8)],
  },
  {
    name: "AR-B816C",
    description: "8x16 block elevation, stretcher bond with mortar joints",
    group: "Architectural",
    lines: [
      L(0, 0, 0, 8, 8, 15.625, -0.375),
      L(0, -8, 0.375, 8, 8, 15.625, -0.375),
      L(90, 0, 0, 8, 8, -8.375, 7.625),
      L(90, -0.375, 0, 8, 8, -8.375, 7.625),
    ],
  },
  {
    name: "AR-B88",
    description: "8x8 block elevation, stretcher bond",
    group: "Architectural",
    lines: [L(0, 0, 0, 0, 8), L(90, 0, 0, 8, 4, 8, -8)],
  },
  {
    name: "BRSTONE",
    description: "Brick and stone",
    group: "Architectural",
    lines: [
      L(0, 0, 0, 0, 0.33),
      L(90, 0.9, 0, 0.33, 0.5, 0.33, -0.33),
      L(90, 0.8, 0, 0.33, 0.5, 0.33, -0.33),
      L(0, 0.9, 0.055, 0.5, 0.33, -0.9, 0.1),
      L(0, 0.9, 0.11, 0.5, 0.33, -0.9, 0.1),
      L(0, 0.9, 0.165, 0.5, 0.33, -0.9, 0.1),
      L(0, 0.9, 0.22, 0.5, 0.33, -0.9, 0.1),
      L(0, 0.9, 0.275, 0.5, 0.33, -0.9, 0.1),
    ],
  },
  {
    name: "AR-CONC",
    description: "Concrete — random dot and stone",
    group: "Architectural",
    lines: AR_CONC_LINES,
  },
  {
    name: "AR-CMU",
    description: "Concrete masonry unit — aggregate with 45° coursing",
    group: "Architectural",
    lines: [...AR_CONC_LINES, L(45, 0, 0, 0, 3)],
  },
  {
    name: "AR-SAND",
    description: "Sand — random dot pattern",
    group: "Architectural",
    lines: [
      L(37.5, 0, 0, 1.123, 1.567, 0, -1.52, 0, -1.7, 0, -1.625),
      L(7.5, 0, 0, 2.123, 2.567, 0, -0.82, 0, -1.37, 0, -0.525),
      L(-32.5, -1.23, 0, 2.6234, 1.678, 0, -0.5, 0, -1.8, 0, -2.35),
      L(-42.5, -1.23, 0, 1.6234, 2.678, 0, -0.25, 0, -1.18, 0, -1.35),
    ],
  },
  {
    name: "AR-HBONE",
    description: "Brick herringbone at 45°",
    group: "Architectural",
    lines: [L(45, 0, 0, 4, 4, 12, -4), L(135, 2.828427125, 2.828427125, 4, -4, 12, -4)],
  },
  {
    name: "AR-PARQ1",
    description: "2x12 parquet flooring in 12x12 blocks",
    group: "Architectural",
    lines: [
      L(90, 0, 0, 12, 12, 12, -12),
      L(90, 2, 0, 12, 12, 12, -12),
      L(90, 4, 0, 12, 12, 12, -12),
      L(90, 6, 0, 12, 12, 12, -12),
      L(90, 8, 0, 12, 12, 12, -12),
      L(90, 10, 0, 12, 12, 12, -12),
      L(90, 12, 0, 12, 12, 12, -12),
      L(0, 0, 12, 12, -12, 12, -12),
      L(0, 0, 14, 12, -12, 12, -12),
      L(0, 0, 16, 12, -12, 12, -12),
      L(0, 0, 18, 12, -12, 12, -12),
      L(0, 0, 20, 12, -12, 12, -12),
      L(0, 0, 22, 12, -12, 12, -12),
      L(0, 0, 24, 12, -12, 12, -12),
    ],
  },
  {
    name: "AR-RROOF",
    description: "Roof shingle texture",
    group: "Architectural",
    lines: [
      L(0, 0, 0, 2.2, 1, 15, -2, 5, -1),
      L(0, 1.33, 0.5, -1, 1.33, 3, -0.33, 6, -0.75),
      L(0, 0.5, 0.85, 5.2, 0.67, 8, -1.4, 4, -1),
    ],
  },
  {
    name: "AR-RSHKE",
    description: "Roof wood shake texture",
    group: "Architectural",
    lines: [
      L(0, 0, 0, 25.5, 12, 6, -5, 7, -3, 9, -4),
      L(0, 6, 0.5, 25.5, 12, 5, -19, 4, -6),
      L(0, 18, -0.75, 25.5, 12, 3, -31),
      L(90, 0, 0, 12, 8.5, 11.5, -36.5),
      L(90, 6, 0, 12, 8.5, 11.25, -36.75),
      L(90, 11, 0, 12, 8.5, 10.5, -37.5),
      L(90, 18, -0.75, 12, 8.5, 11.5, -36.5),
      L(90, 21, -0.75, 12, 8.5, 11.5, -36.5),
      L(90, 30, 0, 12, 8.5, 11, -37),
    ],
  },
  {
    name: "SIDING",
    description: "Lap siding — 8\" courses with staggered butt joints",
    group: "Architectural",
    lines: [L(0, 0, 0, 0, 8), L(90, 0, 0, 8, 96, 8, -8)],
  },
  {
    name: "VERTICAL-SIDING",
    description: "Board and batten — 8\" boards with reveal",
    group: "Architectural",
    lines: [L(90, 0, 0, 0, 8), L(90, 0.75, 0, 0, 8)],
  },

  // ---- Tile & ceiling --------------------------------------------------
  // Finish layouts, in inches of real tile. A takeoff over one of these reads
  // straight off the pattern, so the nominal sizes are exact.
  {
    name: "TILE-3X6-RUN",
    description: "3x6 subway tile, running bond",
    group: "Tile & Ceiling",
    lines: [L(0, 0, 0, 0, 3), L(90, 0, 0, 3, 3, 3, -3)],
  },
  {
    name: "TILE-3X6-STACK",
    description: "3x6 subway tile, stack bond",
    group: "Tile & Ceiling",
    lines: [L(0, 0, 0, 0, 3), L(90, 0, 0, 0, 6)],
  },
  { name: "TILE-6X6", description: "6x6 tile", group: "Tile & Ceiling", lines: [L(0, 0, 0, 0, 6), L(90, 0, 0, 0, 6)] },
  { name: "TILE-12X12", description: "12x12 tile", group: "Tile & Ceiling", lines: [L(0, 0, 0, 0, 12), L(90, 0, 0, 0, 12)] },
  {
    name: "TILE-12X24-RUN",
    description: "12x24 tile, running bond",
    group: "Tile & Ceiling",
    lines: [L(0, 0, 0, 0, 12), L(90, 0, 0, 12, 12, 12, -12)],
  },
  {
    name: "TILE-12X24-STACK",
    description: "12x24 tile, stack bond",
    group: "Tile & Ceiling",
    lines: [L(0, 0, 0, 0, 12), L(90, 0, 0, 0, 24)],
  },
  {
    name: "TILE-12X24-3RD",
    description: "12x24 tile, third bond",
    group: "Tile & Ceiling",
    lines: [L(0, 0, 0, 0, 12), L(90, 0, 0, 12, 8, 12, -24)],
  },
  { name: "ACT-2X2", description: "2x2 acoustical ceiling tile", group: "Tile & Ceiling", lines: [L(0, 0, 0, 0, 24), L(90, 0, 0, 0, 24)] },
  { name: "ACT-2X4", description: "2x4 acoustical ceiling tile", group: "Tile & Ceiling", lines: [L(0, 0, 0, 0, 24), L(90, 0, 0, 0, 48)] },
  {
    name: "CLNG-LINEAR-4",
    description: "Linear ceiling — 4\" module with 5/8\" reveals",
    group: "Tile & Ceiling",
    lines: [L(0, 0, 0, 0, 4), L(0, 0, 0.625, 0, 4)],
  },

  // ---- Site ------------------------------------------------------------
  {
    name: "EARTH",
    description: "Earth or ground (subterranean)",
    group: "Site",
    lines: [
      L(0, 0, 0, 0.25, 0.25, 0.25, -0.25),
      L(0, 0, 0.09375, 0.25, 0.25, 0.25, -0.25),
      L(0, 0, 0.1875, 0.25, 0.25, 0.25, -0.25),
      L(90, 0.03125, 0.21875, 0.25, 0.25, 0.25, -0.25),
      L(90, 0.125, 0.21875, 0.25, 0.25, 0.25, -0.25),
      L(90, 0.21875, 0.21875, 0.25, 0.25, 0.25, -0.25),
    ],
  },
  {
    name: "GRASS",
    description: "Grass area",
    group: "Site",
    lines: [
      L(90, 0, 0, 0.707106781, 0.707106781, 0.1875, -1.226713563),
      L(45, 0, 0, 0, 1, 0.1875, -0.8125),
      L(135, 0, 0, 0, 1, 0.1875, -0.8125),
    ],
  },
  {
    name: "SWAMP",
    description: "Swampy area",
    group: "Site",
    lines: [
      L(0, 0, 0, 0.5, 0.866025403, 0.125, -0.875),
      L(90, 0.0625, 0, 0.866025403, 0.5, 0.0625, -1.669550806),
      L(90, 0.078125, 0, 0.866025403, 0.5, 0.05, -1.682050806),
      L(90, 0.046875, 0, 0.866025403, 0.5, 0.05, -1.682050806),
      L(60, 0.09375, 0, 0.5, 0.866025403, 0.04, -0.96),
      L(120, 0.03125, 0, 0.5, 0.866025403, 0.04, -0.96),
    ],
  },

  // ---- Geometric -------------------------------------------------------
  {
    name: "HEX",
    description: "Hexagons",
    group: "Geometric",
    lines: [
      L(0, 0, 0, 0, 0.216506351, 0.125, -0.25),
      L(120, 0, 0, 0, 0.216506351, 0.125, -0.25),
      L(60, 0.125, 0, 0, 0.216506351, 0.125, -0.25),
    ],
  },
  {
    name: "HONEY",
    description: "Honeycomb",
    group: "Geometric",
    lines: [
      L(0, 0, 0, 0.1875, 0.108253175, 0.125, -0.25),
      L(120, 0, 0, 0.1875, 0.108253175, 0.125, -0.25),
      L(60, 0, 0, 0.1875, 0.108253175, -0.25, 0.125),
    ],
  },
  {
    name: "TRIANG",
    description: "Equilateral triangles",
    group: "Geometric",
    lines: [
      L(60, 0, 0, 0.1875, 0.324759526, 0.1875, -0.1875),
      L(120, 0, 0, 0.1875, 0.324759526, 0.1875, -0.1875),
      L(0, -0.09375, 0.162379763, 0.1875, 0.324759526, 0.1875, -0.1875),
    ],
  },
  {
    name: "STARS",
    description: "Star of David",
    group: "Geometric",
    lines: [
      L(0, 0, 0, 0, 0.216506351, 0.125, -0.125),
      L(60, 0, 0, 0, 0.216506351, 0.125, -0.125),
      L(120, 0.0625, 0.108253176, 0, 0.216506351, 0.125, -0.125),
    ],
  },
  {
    name: "HOUND",
    description: "Houndstooth check",
    group: "Geometric",
    lines: [L(0, 0, 0, 0.25, 0.0625, 1, -0.5), L(90, 0, 0, -0.25, 0.0625, 1, -0.5)],
  },
  {
    name: "NET3",
    description: "Network pattern 0-60-120",
    group: "Geometric",
    lines: [L(0, 0, 0, 0, 0.125), L(60, 0, 0, 0, 0.125), L(120, 0, 0, 0, 0.125)],
  },
  {
    name: "ESCHER",
    description: "Escher pattern",
    group: "Geometric",
    lines: [
      L(60, 0, 0, -0.6, 1.039230484, 1.1, -0.1),
      L(180, 0, 0, -0.6, 1.039230484, 1.1, -0.1),
      L(300, 0, 0, 0.6, 1.039230484, 1.1, -0.1),
      L(60, 0.1, 0, -0.6, 1.039230484, 0.2, -1),
      L(300, 0.1, 0, 0.6, 1.039230484, 0.2, -1),
      L(60, -0.05, 0.08660254, -0.6, 1.039230484, 0.2, -1),
      L(180, -0.05, 0.08660254, -0.6, 1.039230484, 0.2, -1),
      L(300, -0.05, -0.08660254, 0.6, 1.039230484, 0.2, -1),
      L(180, -0.05, -0.08660254, -0.6, 1.039230484, 0.2, -1),
      L(60, -0.4, 0, -0.6, 1.039230484, 0.2, -1),
      L(300, -0.4, 0, 0.6, 1.039230484, 0.2, -1),
      L(60, 0.2, -0.346410161, -0.6, 1.039230484, 0.2, -1),
      L(180, 0.2, -0.346410161, -0.6, 1.039230484, 0.2, -1),
      L(300, 0.2, 0.346410161, 0.6, 1.039230484, 0.2, -1),
      L(180, 0.2, 0.346410161, -0.6, 1.039230484, 0.2, -1),
      L(0, 0.2, 0.173205081, -0.6, 1.039230484, 0.7, -0.5),
      L(0, 0.2, -0.173205081, -0.6, 1.039230484, 0.7, -0.5),
      L(120, 0.05, 0.259807621, 0.6, 1.039230484, 0.7, -0.5),
      L(120, -0.25, 0.08660254, 0.6, 1.039230484, 0.7, -0.5),
      L(240, -0.25, -0.08660254, 0.6, 1.039230484, 0.7, -0.5),
      L(240, 0.05, -0.259807621, 0.6, 1.039230484, 0.7, -0.5),
    ],
  },

  // ---- Drafting / BIM --------------------------------------------------
  // Standard drafting fill patterns. The line families are paper-sized
  // (1/8" and 1/16"), so unlike the AR-* set above they are meant to be used
  // at or near scale 1.
  { name: "DIAGONAL-UP", description: "Drafting — diagonal up, 1/8\"", group: "Drafting", lines: [L(45, 0, 0, 0, 0.125)] },
  { name: "DIAGONAL-UP-SMALL", description: "Drafting — diagonal up, 1/16\"", group: "Drafting", lines: [L(45, 0, 0, 0, 0.0625)] },
  { name: "DIAGONAL-DOWN", description: "Drafting — diagonal down, 1/8\"", group: "Drafting", lines: [L(135, 0, 0, 0, 0.125)] },
  { name: "DIAGONAL-DOWN-SMALL", description: "Drafting — diagonal down, 1/16\"", group: "Drafting", lines: [L(135, 0, 0, 0, 0.0625)] },
  {
    name: "DIAGONAL-CROSSHATCH",
    description: "Drafting — diagonal crosshatch, 1/8\"",
    group: "Drafting",
    lines: [L(45, 0, 0, 0, 0.125), L(135, 0, 0, 0, 0.125)],
  },
  {
    name: "DIAGONAL-CROSSHATCH-SMALL",
    description: "Drafting — diagonal crosshatch, 1/16\"",
    group: "Drafting",
    lines: [L(45, 0, 0, 0, 0.0625), L(135, 0, 0, 0, 0.0625)],
  },
  {
    name: "CROSSHATCH-SMALL",
    description: "Drafting — orthogonal crosshatch, 1/16\"",
    group: "Drafting",
    lines: [L(0, 0, 0, 0, 0.0625), L(90, 0, 0, 0, 0.0625)],
  },
  { name: "VERTICAL", description: "Drafting — vertical lines, 1/8\"", group: "Drafting", lines: [L(90, 0, 0, 0, 0.125)] },
  { name: "VERTICAL-SMALL", description: "Drafting — vertical lines, 1/16\"", group: "Drafting", lines: [L(90, 0, 0, 0, 0.0625)] },
  { name: "HORIZONTAL-SMALL", description: "Drafting — horizontal lines, 1/16\"", group: "Drafting", lines: [L(0, 0, 0, 0, 0.0625)] },
  {
    name: "GYPSUM-PLASTER",
    description: "Drafting — gypsum plaster, dense fine speckle",
    group: "Drafting",
    lines: [
      L(0, 0, 0, 0.045, 0.034, 0, -0.045),
      L(0, 0.017, 0.013, 0.05, 0.034, 0, -0.05),
      L(90, 0.009, 0.007, 0.048, 0.038, 0, -0.048),
    ],
  },
  {
    name: "SAND-DENSE",
    description: "Drafting — dense sand",
    group: "Drafting",
    lines: [
      L(0, 0, 0, 0.055, 0.04, 0, -0.055),
      L(0, 0.026, 0.019, 0.058, 0.04, 0, -0.058),
      L(90, 0.013, 0.01, 0.06, 0.045, 0, -0.06),
      L(45, 0.033, 0.024, 0.07, 0.05, 0, -0.07),
    ],
  },
  {
    name: "LOOSE-INSULATION",
    description: "Drafting — loose fill insulation, open zigzag",
    group: "Drafting",
    lines: [L(45, 0, 0, 0.18, 0.18, 0.26, -0.1), L(135, 0, 0, 0.18, 0.18, 0.26, -0.1)],
  },

  // ---- ISO lines -------------------------------------------------------
  // CAD's ACAD_ISO* patterns: one family of ISO 128 line style at 5 mm
  // pitch. Written in their published millimetre figures times MM.
  { name: "ISO02W100", description: "ISO dashed line", group: "ISO Lines", lines: [L(0, 0, 0, 0, 5 * MM, 12 * MM, -3 * MM)] },
  { name: "ISO03W100", description: "ISO dashed space line", group: "ISO Lines", lines: [L(0, 0, 0, 0, 5 * MM, 12 * MM, -18 * MM)] },
  {
    name: "ISO04W100",
    description: "ISO long dashed dotted line",
    group: "ISO Lines",
    lines: [L(0, 0, 0, 0, 5 * MM, 24 * MM, -3 * MM, 0.5 * MM, -3 * MM)],
  },
  {
    name: "ISO05W100",
    description: "ISO long dashed double dotted line",
    group: "ISO Lines",
    lines: [L(0, 0, 0, 0, 5 * MM, 24 * MM, -3 * MM, 0.5 * MM, -3 * MM, 0.5 * MM, -3 * MM)],
  },
  { name: "ISO07W100", description: "ISO dotted line", group: "ISO Lines", lines: [L(0, 0, 0, 0, 5 * MM, 0.5 * MM, -3 * MM)] },
  {
    name: "ISO08W100",
    description: "ISO long dashed short dashed line",
    group: "ISO Lines",
    lines: [L(0, 0, 0, 0, 5 * MM, 24 * MM, -3 * MM, 6 * MM, -3 * MM)],
  },
  {
    name: "ISO10W100",
    description: "ISO dashed dotted line",
    group: "ISO Lines",
    lines: [L(0, 0, 0, 0, 5 * MM, 12 * MM, -3 * MM, 0.5 * MM, -3 * MM)],
  },
  {
    name: "ISO12W100",
    description: "ISO dashed double-dotted line",
    group: "ISO Lines",
    lines: [L(0, 0, 0, 0, 5 * MM, 12 * MM, -3 * MM, 0.5 * MM, -3 * MM, 0.5 * MM, -3 * MM)],
  },
];
