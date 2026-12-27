// Shared data model for foenixPDF.
// All markup coordinates are stored in PDF points (1/72 inch), origin at the
// TOP-LEFT of the (unrotated) page, Y axis pointing DOWN. Conversion to the
// PDF user space (bottom-left origin) happens at save/load time in Rust.

export type Point = { x: number; y: number };

export type MarkupType =
  /** Freehand ink — a drag's worth of points, drawn as a smooth curve. */
  | "pen"
  /** The same stroke as `pen`, wide and translucent, for marking over content. */
  | "highlighter"
  | "line"
  | "polyline"
  | "polygon"
  | "rectangle"
  | "ellipse"
  | "cloud"
  | "cloudplus"
  | "arc"
  | "dimension"
  | "leader"
  | "textbox"
  | "callout"
  | "note"
  | "highlight"
  | "underline"
  | "strikeout"
  | "squiggly"
  | "stamp"
  | "image"
  /** A captured region of the page, kept as vector/text (see content.rs). */
  | "snapshot"
  /** A single measured segment, start to end. */
  | "measure-length"
  /** A measured chain of segments — the running total of a route. */
  | "measure-polylength"
  | "measure-area"
  | "measure-perimeter"
  | "measure-volume"
  | "measure-count"
  | "measure-angle"
  | "measure-radius"
  | "dynamic-fill"
  /** Hyperlink region (ISO 32000 /Link — jump to page, view, Space, file, or URL). */
  | "hyperlink"
  /** Embedded file attachment pin (ISO 32000 /FileAttachment). */
  | "file-attachment"
  /** Live auto-updating takeoff Legend table on the sheet. */
  | "legend"
  /** Mark-for-redaction box (scrubbed permanently on Apply Redactions). */
  | "redact"
  /** Named spatial zone / room polygon (populates the Space column). */
  | "space"
  /** Linked Flag navigation marker on the sheet (paired with Flags panel). */
  | "flag";

/** Which way a Linked Flag's pennant extends from its anchor flagpole. */
export type FlagDirection = "right" | "left";

/** Action executed when clicking an Unlinked Flag in the Flags panel. */
export interface FlagAction {
  kind: "none" | "page" | "space" | "view" | "url" | "file";
  /** 0-based page index (for `page` or `view`). */
  page?: number;
  /** Fit/zoom mode when jumping to a page (`page` action). */
  fitMode?: "fit-page" | "fit-width" | "actual" | "custom";
  /** Custom zoom multiplier (e.g. 1.5 = 150%, for `page` / `view`). */
  zoom?: number;
  /** Snapshot View target rectangle in view-space PDF points (for `view`). */
  rect?: { x: number; y: number; w: number; h: number };
  /** Target Space id (for `space`). */
  spaceId?: string;
  /** External URL (for `url`). */
  url?: string;
  /** File path (for `file`). */
  path?: string;
}

/**
 * An **Unlinked Flag** living in the Flags panel (not associated with a PDF
 * page markup or the Markups List, with an editable navigation/open Action).
 * Linked Flags are stored as `Markup` items with `type: "flag"`.
 */
export interface PdfFlag {
  id: string;
  title: string;
  color: string;
  bold?: boolean;
  italic?: boolean;
  action?: FlagAction;
  createdAt: number;
  modifiedAt: number;
}

/** Count measurement marker symbols (grouped count + custom symbols). */
export type CountSymbol = "circle" | "check" | "square" | "triangle" | "diamond" | "star" | "cross";

export const COUNT_SYMBOLS: { id: CountSymbol; label: string }[] = [
  { id: "circle", label: "Circle" },
  { id: "check", label: "Checkmark" },
  { id: "square", label: "Square" },
  { id: "triangle", label: "Triangle" },
  { id: "diamond", label: "Diamond" },
  { id: "star", label: "Star" },
  { id: "cross", label: "Cross (×)" },
];

/** How a slope/pitch value is entered and displayed on a measurement. */
export type SlopeMode = "rise-run" | "percent" | "degrees";

/** One threaded reply on a markup (round-trips as ISO 32000 /IRT reply annotation). */
export interface MarkupReply {
  id: string;
  author: string;
  text: string;
  createdAt: number;
  status?: string;
}

/** One entry in a markup's timestamped status audit trail. */
export interface StatusChange {
  status: string;
  statusSet?: string;
  author: string;
  timestamp: number;
}

/** A site photo / image attached to a markup (AEC PDF Capture). */
export interface MarkupCapture {
  id: string;
  name: string;
  dataUrl: string;
  caption?: string;
  createdAt: number;
}

/** Target of a Hyperlink markup (ISO 32000 /Link). */
export interface HyperlinkTarget {
  kind: "page" | "view" | "space" | "file" | "url";
  /** 0-based page index (for page / view). */
  page?: number;
  /** Snapshot viewport rect in view points (for view). */
  rect?: { x: number; y: number; w: number; h: number };
  /** Zoom level override (for view). */
  zoom?: number;
  /** Space id (for space). */
  spaceId?: string;
  /** File path or relative path (for file). */
  path?: string;
  /** External URL (for url). */
  url?: string;
  /** Optional display caption. */
  label?: string;
}

/** Embedded file payload on a File Attachment markup. */
export interface FileAttachmentData {
  name: string;
  mime: string;
  dataBase64: string;
  size: number;
}

/** Metadata on a Mark-for-Redaction markup. */
export interface RedactionData {
  overlayText?: string;
  exemptionCode?: string;
  fillColor?: string;
  textColor?: string;
}

/** Configuration of a live Dynamic Legend markup. */
export interface LegendConfig {
  scope: "page" | "document";
  title?: string;
  columns?: ("symbol" | "subject" | "count" | "length" | "area" | "volume" | "wallArea")[];
  /** Optional subject filter; empty/undefined includes all markups in scope. */
  subjects?: string[];
}

/** Typed custom column definition for Markups List & quantity takeoff. */
export type CustomColumnType = "text" | "number" | "currency" | "date" | "checkbox" | "choice" | "formula";

export interface CustomColumnChoice {
  label: string;
  /** Optional numeric value used in formula calculations when this choice is picked. */
  numericValue?: number;
  /** Optional subject auto-match. */
  subject?: string;
}

export interface CustomColumnDef {
  id: string;
  name: string;
  type: CustomColumnType;
  /** For `formula` columns: expression referencing built-ins (`Length`, `Area`, `Volume`, `Count`, `Depth`, `WallArea`, `Measurement`) or other column names. */
  formula?: string;
  /** For `choice` columns. */
  choices?: CustomColumnChoice[];
  /** For `currency` columns (default "$"). */
  currencySymbol?: string;
  /** Decimal places for `number`, `currency`, `formula`. */
  decimals?: number;
  /** Include this column in group subtotals and grand totals. */
  includeInTotals?: boolean;
  defaultValue?: string;
}

/** A named spatial zone on a page (AEC PDF Spaces). */
export interface SpaceZone {
  id: string;
  name: string;
  page: number;
  points: Point[];
  color: string;
  /** Optional parent Space id for hierarchical zones ("Level 1 > Room 101"). */
  parentId?: string;
}

export interface StatusOptionDef {
  name: string;
  color: string;
}

export interface StatusSet {
  id: string;
  name: string;
  statuses: StatusOptionDef[];
}

export const DEFAULT_STATUS_SETS: StatusSet[] = [
  {
    id: "review",
    name: "Review",
    statuses: [
      { name: "Draft", color: "#64748b" },
      { name: "In Review", color: "#f59e0b" },
      { name: "Approved", color: "#16a34a" },
      { name: "Rejected", color: "#dc2626" },
      { name: "Accepted", color: "#0ea5e9" },
      { name: "Completed", color: "#10b981" },
      { name: "Cancelled", color: "#9ca3af" },
    ],
  },
  {
    id: "punch",
    name: "Punch List",
    statuses: [
      { name: "Open", color: "#ef4444" },
      { name: "In Progress", color: "#f59e0b" },
      { name: "Ready for Inspection", color: "#3b82f6" },
      { name: "Closed", color: "#16a34a" },
    ],
  },
];

/** Quantity Link binding: maps a takeoff aggregate to an Excel `.xlsx` workbook cell. */
export interface QuantityLinkBinding {
  id: string;
  xlsxPath: string;
  sheet: string;
  cell: string; // e.g. "C12"
  metric: "count" | "length" | "area" | "volume" | "wallArea" | "custom";
  customColumn?: string;
  filterSubject?: string;
  filterSpace?: string;
  filterLayer?: string;
  filterStatus?: string;
  unit?: string;
  lastValue?: number;
  lastSyncedAt?: number;
}

/** Interactive AcroForm field model (parsed from or written to PDF /AcroForm). */
export type FormFieldKind = "text" | "checkbox" | "radio" | "dropdown" | "listbox" | "signature";

export interface PdfFormField {
  id: string;
  name: string;
  kind: FormFieldKind;
  page: number;
  /** Bounding box in view space (PDF points, top-left origin). */
  rect: { x: number; y: number; w: number; h: number };
  value: string;
  checked?: boolean;
  options?: string[];
  exportValue?: string;
  readOnly?: boolean;
  required?: boolean;
  multiline?: boolean;
  fontSize?: number;
  textAlign?: "left" | "center" | "right";
  /** True when newly authored in foenixPDF (not yet in source PDF). */
  isNew?: boolean;
  /** True when modified in memory during the current session (PDFium canvas still holds pre-edit value). */
  modified?: boolean;
}

/** Viewport guide dragged from a ruler (in view-space PDF points). */
export interface PageGuide {
  id: string;
  page: number;
  axis: "h" | "v";
  pos: number;
}

/** The line styles; their patterns are `core/lineStyles.ts` (and annotate.rs `dash_pattern`). */
export type LineStyle =
  | "solid"
  | "dashed"
  | "shortdash"
  | "longdash"
  | "dotted"
  | "dashdot"
  | "dashdotdot"
  | "center"
  | "phantom";
/** A text box's outline. */
export type BoxShape = "rect" | "circle" | "hexagon" | "triangle";
/**
 * How a text box's or callout's lines sit across it. Absent is the box's own
 * default — left in a rectangle and a callout, centred in a shape — which is
 * what every markup drawn before alignment existed looks like.
 */
/**
 * A stretch of a text box's or callout's text in its own style. A key left out
 * is the box's own setting (`bold`, `italic`, `underline`, `strikethrough`), so
 * a box with no runs, or runs that set nothing, is one style throughout.
 */
export interface TextRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

export type ListStyle = "bullet" | "number";
/** A paragraph's list: a list style, or `""` for none. */
export type ParaList = ListStyle | "";
export type TextAlign = "left" | "center" | "right" | "justify";
/** Line ending adornments (mapped to ISO 32000 /LE names on save). */
export type LineEnding =
  | "none"
  | "arrow"
  | "openArrow"
  | "slash"
  | "butt"
  | "circle"
  | "circleFilled"
  | "square"
  | "squareFilled"
  | "diamond"
  | "diamondOpen";
export const LINE_ENDINGS: { id: LineEnding; label: string }[] = [
  { id: "none", label: "None" },
  { id: "arrow", label: "Arrow (filled)" },
  { id: "openArrow", label: "Arrow (open)" },
  { id: "slash", label: "Diagonal tick" },
  { id: "butt", label: "Vertical tick" },
  { id: "circle", label: "Circle (open)" },
  { id: "circleFilled", label: "Circle (filled)" },
  { id: "square", label: "Square (open)" },
  { id: "squareFilled", label: "Square (filled)" },
  { id: "diamondOpen", label: "Diamond (open)" },
  { id: "diamond", label: "Diamond (filled)" },
];

/**
 * A markup's fill alpha. Absent means solid — see `Markup.fillOpacity`.
 *
 * Read through here rather than off the field, so the "absent is solid" rule is
 * stated once instead of at every place that paints a fill.
 */
export function fillAlpha(m: { fillOpacity?: number }): number {
  const v = m.fillOpacity;
  return v == null ? 1 : Math.min(1, Math.max(0, v));
}

/** Endings drawn as a filled shape, whose fill colour is separately settable. */
export const FILLED_ENDINGS: LineEnding[] = ["arrow", "circleFilled", "squareFilled", "diamond"];

export function hasFilledEnding(m: { lineStart?: LineEnding; lineEnd?: LineEnding; arrowStart: boolean; arrowEnd: boolean }): boolean {
  const { start, end } = lineEndings(m);
  return FILLED_ENDINGS.includes(start) || FILLED_ENDINGS.includes(end);
}
/** One line family of an CAD-style hatch pattern (see core/hatch.ts). */
export interface PatLine {
  angle: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
  dash: number[];
}

/**
 * A hatch fill carried by the markup itself. The pattern's line families are
 * copied in rather than referenced by name so a document renders identically
 * on a machine that never imported the .pat file it came from.
 */
export interface HatchFill {
  name: string;
  solid?: boolean;
  scale: number;
  angle: number;
  /** Line colour; falls back to the markup's stroke colour. */
  color?: string;
  /** Width of the hatch lines in points. */
  lineWidth?: number;
  lines: PatLine[];
}

/**
 * Colour processing — see `core/colorProcess.ts` and `src-tauri/src/color.rs`.
 *
 * One shape describes both halves of the feature: what Document → Color
 * Processing does to a page's own content, and what the Properties panel does to
 * a selected markup. The wire format is shared with the Rust engine, so a field
 * added here has to be added there.
 */
export type ColorProcessMode =
  /** Swap named colours for others. Vector only, by definition. */
  | "modify"
  /**
   * Experimental Modify Colors: the same substitutions, run over the pixels of
   * the page's rasters as well as its vector operators. Separate from `modify`
   * rather than a tick on it because the two cannot promise the same thing — an
   * operator match is exact, a pixel match is a tolerance over samples that
   * anti-aliasing and JPEG have already blurred. See `does_vectors` in `color.rs`.
   */
  | "modifyImages"
  /** Ramp every colour along one hue by its luminance. */
  | "colorize"
  | "grayscale"
  | "blackAndWhite"
  | "luminosity"
  | "saturation"
  | "hue"
  /** Make one colour transparent. Images only. */
  | "mask";

/** One `from → to` substitution of Modify Colors. */
export interface ColorPair {
  from: string;
  /**
   * What to change it to — or `""` for **no colour**, which drops the marks
   * drawn in `from` rather than recolouring them. Same convention as
   * `Markup.fillColor`, where `''` has always meant "none".
   */
  to: string;
}

export interface ColorProcess {
  mode: ColorProcessMode;
  /** Modify Colors: substitutions in order — the first match wins. */
  pairs?: ColorPair[];
  /** Mask Images: the colour that becomes transparent. */
  maskColor?: string;
  /** How far off an exact match still counts, 0..1 of the RGB cube's diagonal. */
  tolerance?: number;
  /** Colorize: the dark end of the ramp. */
  fromColor?: string;
  /** Colorize: the light end, and the single colour when `scaleColor` is off. */
  toColor?: string;
  /** Colorize: spread by luminance. Off flattens everything onto `toColor`. */
  scaleColor?: boolean;
  /** Black and White: the luminance a colour must clear to come out white. */
  threshold?: number;
  /** Luminosity/Saturation: -1..1. Hue: degrees. */
  amount?: number;
  /** Process raster images as well as vector art. */
  processImages?: boolean;
}

export const COLOR_PROCESS_MODES: { id: ColorProcessMode; label: string; hint: string; experimental?: true }[] = [
  { id: "modify", label: "Modify Colors", hint: "Replace chosen colours with others. Vector content only." },
  {
    id: "modifyImages",
    label: "Experimental Modify Colors",
    hint: "Replace chosen colours in vector content and inside images. Matches image pixels by tolerance, so soft edges can keep a fringe of the old colour.",
    experimental: true,
  },
  { id: "colorize", label: "Colorize", hint: "Ramp every colour between two of your choosing, by how light it is." },
  { id: "grayscale", label: "Grayscale", hint: "Neutral grey of the same lightness." },
  { id: "blackAndWhite", label: "Black and White", hint: "Everything either black or white, split at a threshold." },
  { id: "luminosity", label: "Luminosity", hint: "Lighten or darken without changing the hue." },
  { id: "saturation", label: "Saturation", hint: "Strengthen or wash out the colour." },
  { id: "hue", label: "Hue", hint: "Rotate every colour around the wheel." },
  { id: "mask", label: "Mask Images", hint: "Make one colour transparent. Images only; vectors and markups are left alone." },
];

/** The default settings for a mode — what the dialog and the panel open on. */
export function defaultColorProcess(mode: ColorProcessMode): ColorProcess {
  const base: ColorProcess = { mode, processImages: true };
  switch (mode) {
    case "modify":
      return { ...base, pairs: [], tolerance: 0.05, processImages: false };
    // A wider default tolerance than Modify Colors, because it is matching
    // *pixels*: a scan's flat white is a spread of values a percent or two
    // across, and an exact match on the centroid catches almost none of it.
    case "modifyImages":
      return { ...base, pairs: [], tolerance: 0.12, processImages: true };
    case "colorize":
      return { ...base, fromColor: "#ffffff", toColor: "#1b4d8f", scaleColor: true };
    case "blackAndWhite":
      return { ...base, threshold: 0.5 };
    case "mask":
      return { ...base, maskColor: "#ffffff", tolerance: 0.05 };
    default:
      return { ...base, amount: 0 };
  }
}

/**
 * Does this mode work off a `from → to` list?
 *
 * Both substitution modes share every rule that follows from having one: the
 * page's own palette instead of a colour picker, the current page only, Apply
 * disabled until a row actually changes something, and an eyedropper on the
 * preview. Spelling the pair out at each of those sites is how one of them gets
 * forgotten when a third is added.
 */
export function isModifyMode(mode: ColorProcessMode | undefined): boolean {
  return mode === "modify" || mode === "modifyImages";
}

export type MarkupStatus = string;

export const STATUS_OPTIONS: string[] = ["", "Draft", "In Review", "Approved", "Rejected", "Accepted", "Completed", "Cancelled"];

export interface Markup {
  id: string;
  type: MarkupType;
  page: number; // 0-based
  points: Point[]; // geometry in PDF points, top-left origin
  text?: string;
  subject: string;
  author: string;
  createdAt: number;
  modifiedAt: number;
  color: string; // stroke color hex
  fillColor?: string; // fill color hex ('' = none)
  /** Hatch pattern painted inside the shape, over any solid fill. */
  hatch?: HatchFill;
  opacity: number; // 0..1 — the outline's
  /**
   * The fill's own alpha, independent of `opacity`. Absent means **solid**: a
   * fill is a colour, and how see-through the outline is says nothing about how
   * see-through the colour inside it should be. The two were one number (and the
   * screen quietly painted every fill at 55% of it), so there was no way to draw
   * the ordinary thing — a solid area with a lighter border, or the reverse.
   */
  fillOpacity?: number;
  lineWidth: number; // points
  lineStyle: LineStyle;
  fontSize: number; // points
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  align: "left" | "center" | "right";
  rotation: number; // degrees
  layer: string; // markup layer ('' = Default)
  status: MarkupStatus;
  locked: boolean;
  groupId?: string;
  label: string; // e.g. A-001
  depth?: number; // volume depth (real-world units)
  custom: Record<string, string>;
  /**
   * Colour processing applied to this markup, kept so the panel can show what is
   * on and so it can be lifted again. The *result* is baked into the fields
   * below it — `color`, `fillColor`, `imageData` — because everything
   * downstream (the SVG overlay, the appearance stream, flatten, export) reads
   * those and nothing else. `colorSource` is what they were before.
   */
  colorProcess?: ColorProcess;
  /** The pre-processing appearance, so processing is re-editable, not one-way. */
  colorSource?: {
    imageData?: string;
    color?: string;
    fillColor?: string;
    hatchColor?: string;
    endingFill?: string;
  };
  imageData?: string; // dataURL (image/stamp); for a snapshot, the captured PDF
  width?: number; // box width (textbox/note/image) in points
  height?: number; // box height
  arrowStart: boolean;
  arrowEnd: boolean;
  /** Line endings. When absent, derived from arrowStart/arrowEnd for backward compatibility. */
  lineStart?: LineEnding;
  lineEnd?: LineEnding;
  /** Fill colour for filled endings; falls back to the stroke colour. Saved as /IC. */
  endingFill?: string;
  /**
   * Text box and callout: draw the box — its border, and the white an unfilled
   * box sits on. Defaults to true. Off, the text sits bare on the page, which
   * is what turning "Line opacity" down to nothing used to be pressed into
   * doing (and which then made the text vanish everywhere but here, since the
   * file faded the text with the line). The callout had it first, hence the name.
   */
  calloutBoxed?: boolean;
  /**
   * Text box / callout: inner margin (padding) in PDF points between the box
   * border and the text on all four sides (like CSS padding). Absent keeps the
   * built-in default inset (4pt horizontal, 3pt/4pt vertical) so older files
   * stay bit-for-bit identical. Read through `core/textLayout.ts` and mirrored
   * by `annotate.rs`.
   */
  textMargin?: number;
  /**
   * Text box: the outline its text sits in — absent is the ordinary rectangle.
   * The shape is inscribed in the box, the text is centred in it and wrapped
   * narrower to stay inside (`core/textLayout.ts` `shapeLayout`, mirrored by
   * annotate.rs `shape_layout`).
   */
  boxShape?: BoxShape;
  /**
   * Text box / callout lettering. `textAlign` absent is the box's default
   * (`core/textLayout.ts` `textAlignOf`); `underline` and `strikethrough` are
   * drawn as rules in the text colour, on screen and in the file alike
   * (`placeLines`, annotate.rs `place_lines`). The old `align` field is not
   * this: it was never drawn, and every markup carries "left" in it, shaped
   * boxes that have always been centred included.
   */
  textAlign?: TextAlign;
  underline?: boolean;
  strikethrough?: boolean;
  /**
   * Text box / callout lettering colour; absent is `color`, which is also the
   * border's (and was the lettering's too before the two were separated).
   * Read through `core/textLayout.ts` `textColorOf` / annotate.rs `text_color_of`.
   */
  textColor?: string;
  /**
   * Text box / callout: each paragraph's list — `bullet`, `number`, or `""` for
   * a plain paragraph — one entry per paragraph of `text` (split on `\n`); a
   * missing entry is plain. A list paragraph hangs its lines in a gutter.
   * Read through `core/textLayout.ts` `paragraphLists` (annotate.rs `paragraph_lists`).
   */
  paraLists?: ParaList[];
  /**
   * The list a box starts with, before it has per-paragraph lists: a tool
   * default, or a box written before lists were per paragraph (every
   * paragraph with text is then an item). `paraLists`, when present, wins.
   */
  listStyle?: ListStyle;
  /**
   * Text box / callout: the text in styled stretches — bold, italic, underline
   * and strikethrough set on part of it. Their texts joined are `text` exactly
   * (newlines and all); runs that do not add up to it are stale and ignored
   * (`core/textLayout.ts` `validRuns`, annotate.rs `valid_runs`).
   */
  runs?: TextRun[];
  /**
   * Engine payload only: each laid-out line as styled pieces, when the box has
   * runs — `withLayout`. Never stored.
   */
  layoutRuns?: { text: string; bold: boolean; italic: boolean; underline: boolean; strikethrough: boolean }[][];
  /** Callout: leader line weight, independent of the box's. Falls back to lineWidth. */
  leaderWidth?: number;
  /**
   * Callout: extra leaders beyond the one in `points`. Each is a polyline that
   * runs from its tip toward the box; the box connection is worked out on render.
   */
  leaders?: Point[][];
  scaleId?: string; // calibration used
  measuredValue?: number; // cached measured value (base real-world unit)
  countIndex?: number; // running count index
  noteIcon?: string;
  /** Negative cutout polygons subtracted from measure-area / measure-volume / dynamic-fill. */
  cutouts?: Point[][];
  /** Curved edge control points: edge index `"i"` → quadratic Bezier control point in view space. */
  curves?: Record<string, Point>;
  /** Roof/ramp slope value (meaning determined by `slopeMode`: rise per 12 run, %, or degrees). */
  slope?: number;
  slopeMode?: SlopeMode;
  /** Grouped Count symbol shape. */
  countSymbol?: CountSymbol;
  /** Detached measurement label position (with leader back to measurement anchor). */
  labelPos?: Point;
  /** Show individual segment lengths along every edge of a polyline/area/perimeter. */
  showSegments?: boolean;
  /** Threaded replies (saved as ISO 32000 /IRT reply annotations). */
  replies?: MarkupReply[];
  /** Timestamped status change audit history. */
  statusHistory?: StatusChange[];
  /** Attached site photos (AEC PDF Capture). */
  captures?: MarkupCapture[];
  /** Hyperlink target (when type === "hyperlink"). */
  hyperlink?: HyperlinkTarget;
  /** Embedded file attachment (when type === "file-attachment"). */
  attachment?: FileAttachmentData;
  /** Redaction appearance & exemption metadata (when type === "redact"). */
  redaction?: RedactionData;
  /** Dynamic Legend configuration (when type === "legend"). */
  legendConfig?: LegendConfig;
  /** Cloud+ attached callout text box in view space (points[0..n-1] hold the cloud polygon). */
  calloutBox?: { x: number; y: number; w: number; h: number };
  /** Original PDF annotation `/NM` when imported from an external tool (external AEC/external PDF viewers). */
  externalNm?: string;
  /** Original PDF `/Name` of an imported `/Stamp` annotation (preserved on save for AEC PDF). */
  stampName?: string;
  /** ID of the foenixPDF `StampTemplate` that placed this stamp (enables Properties → Modify Stamp). */
  stampTemplateId?: string;
  /** Optional blend mode (e.g. `"multiply"`) carried by an imported AEC PDF stamp appearance. */
  blendMode?: string;
  /**
   * Never stored. A text box's or callout's text broken into the lines this
   * screen showed, attached only to the copies sent to the engine (save,
   * flatten, capture — `withLayout` in core/textLayout.ts) so the file breaks
   * them in the same places. The engine never writes it back.
   */
  layoutLines?: string[];
  /** Which of `layoutLines` end a paragraph — a justified line that does is set ragged. */
  layoutParaEnds?: boolean[];
  /**
   * Never stored. A measurement's label as this screen letters it, in the
   * user's units and precision, attached alongside `layoutLines` so the file
   * reads the same. The engine falls back to its own when it is absent.
   */
  layoutLabel?: string;
  /** Linked Flag pennant direction ("right" default or "left"). */
  flagDirection?: FlagDirection;
  /** Engine payload only: pre-rendered Legend table rows for PDF appearance/flatten. Never stored. */
  layoutLegendRows?: { label: string; color: string; fillColor?: string; type: string; count: number; length: string; area: string; volume: string }[];
}

export type LengthUnit = "in" | "ft" | "ft-in" | "mm" | "cm" | "m";
/** Paper-side units in the Set Scale custom equation (always converted to PDF points for storage). */
export type PaperUnit = "in" | "mm" | "cm" | "pt";
/** Area units are chosen independently of the length unit (mm lengths, m² areas is the common pairing). */
export type AreaUnit = "mm2" | "cm2" | "m2" | "in2" | "ft2" | "yd2" | "ha" | "acre";
export type VolumeUnit = "mm3" | "cm3" | "m3" | "l" | "in3" | "ft3" | "yd3";
export type AngleUnit = "deg" | "rad";

export const AREA_UNITS: { id: AreaUnit; label: string }[] = [
  { id: "mm2", label: "mm²" },
  { id: "cm2", label: "cm²" },
  { id: "m2", label: "m²" },
  { id: "ha", label: "hectares" },
  { id: "in2", label: "in²" },
  { id: "ft2", label: "ft²" },
  { id: "yd2", label: "yd²" },
  { id: "acre", label: "acres" },
];
export const VOLUME_UNITS: { id: VolumeUnit; label: string }[] = [
  { id: "mm3", label: "mm³" },
  { id: "cm3", label: "cm³" },
  { id: "m3", label: "m³" },
  { id: "l", label: "litres" },
  { id: "in3", label: "in³" },
  { id: "ft3", label: "ft³" },
  { id: "yd3", label: "yd³" },
];
export const LENGTH_UNITS: { id: LengthUnit; label: string }[] = [
  { id: "mm", label: "mm" },
  { id: "cm", label: "cm" },
  { id: "m", label: "m" },
  { id: "in", label: "inches" },
  { id: "ft", label: "feet (decimal)" },
  { id: "ft-in", label: "ft-in (fractional)" },
];

/** Independent vertical (Y) axis scale — AEC PDF "Separate Y Scale". */
export interface YScale {
  label: string;
  pdfDistance: number;
  realDistance: number;
  unit: LengthUnit;
}

/** A user-saved scale preset ("+ Add Preset"), persisted in app settings. */
export interface ScalePreset {
  id: string;
  label: string;
  pdfDistance: number;
  realDistance: number;
  unit: LengthUnit;
  yScale?: YScale;
  precision?: number;
  fractionPrecision?: number;
}

export interface Calibration {
  id: string;
  page: number; // -1 = applies to all pages unless a page-specific one exists
  label: string; // e.g. 1/4" = 1'-0"
  pdfDistance: number; // distance in PDF points (X axis, and Y axis unless yScale is set)
  realDistance: number; // real-world distance in `unit`
  unit: LengthUnit; // base unit of realDistance
  /**
   * Independent vertical (Y) axis scale for civil profiles / stretched scans.
   * Absent means uniform X and Y scaling.
   */
  yScale?: YScale;
  /** Optional per-scale decimal precision override (0..4); absent falls back to Preferences. */
  precision?: number;
  /** Optional per-scale fractional inch denominator (1, 2, 4, 8, 16, 32, 64) for ft-in. */
  fractionPrecision?: number;
  /**
   * Set on a **viewport** — AEC PDF multiple-scale viewports: a rectangle of
   * one page drawn at its own scale (a detail at 1:20 on a 1:100 plan). In the
   * page's markup space. A measurement that starts inside one reads in its
   * scale; everywhere else the page scale applies. `page` is always >= 0.
   */
  viewport?: { x: number; y: number; w: number; h: number };
  /** A viewport's name ("Detail A"), shown on the sheet and in the list. */
  name?: string;
}

export interface BookmarkNode {
  id: string;
  title: string;
  page: number; // 0-based, -1 = none
  children: BookmarkNode[];
  isPdfOutline?: boolean;
}

export interface DocMeta {
  title: string;
  author: string;
  subject: string;
  keywords: string;
  creator: string;
  producer: string;
}

export interface RecentFile {
  path: string;
  name: string;
  openedAt: number;
  /** Kept in the list regardless of age, and listed under Pinned. */
  pinned: boolean;
  /** Times the file has been opened — what the "Most accessed" sort ranks by. */
  hits: number;
  /** Category a pinned file is filed under; "" means plain Pinned. */
  category: string;
  /**
   * Place in the hand-arranged order, 1-based. 0 means never placed, and sorts
   * to the top of a manual list so a newly opened file is not lost at the end.
   */
  ord: number;
}

export type ViewMode = "single" | "continuous" | "facing";

/**
 * How a markup *looks* — the properties that travel intact between a markup, the
 * tool defaults, a tool chest entry and back.
 *
 * This is one list on purpose. Four places used to spell it out by hand, and
 * every one of them had drifted from the others: a hatch, a filled line ending
 * and the callout leader weight survived none of them, so a tool saved to the
 * chest came back plain. Add an appearance property here and `core/appearance.ts`
 * carries it through all of them.
 */
export interface Appearance {
  color: string;
  fillColor: string;
  hatch?: HatchFill;
  opacity: number;
  fillOpacity: number;
  lineWidth: number;
  lineStyle: LineStyle;
  fontSize: number;
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  arrowStart: boolean;
  arrowEnd: boolean;
  lineStart?: LineEnding;
  lineEnd?: LineEnding;
  endingFill?: string;
  calloutBoxed?: boolean;
  textMargin?: number;
  boxShape?: BoxShape;
  leaderWidth?: number;
  textAlign?: TextAlign;
  underline?: boolean;
  strikethrough?: boolean;
  textColor?: string;
  listStyle?: ListStyle;
}

/** An appearance, plus the content and placement a tool can also carry. */
export interface ToolDefaults extends Appearance {
  text?: string;
  width?: number;
  height?: number;
  depth?: number;
  layer?: string;
  subject?: string;
}

/**
 * How a tool chest entry behaves when picked:
 * - `properties` — arms the drawing tool with the saved appearance; you draw new geometry.
 * - `drawing`    — stamps a copy of the exact markup that was captured.
 */
export type ToolPresetMode = "properties" | "drawing";

/**
 * One captured markup — geometry and content, not just its appearance.
 *
 * `points` are normalized so the bounding box of the *whole tool* starts at
 * (0,0), which lets a copy be placed anywhere by translating them. For a tool
 * captured from several markups that shared origin is what keeps them in
 * position relative to each other; a single-markup tool's own box is the whole
 * tool's box, so it still starts at (0,0).
 */
export interface ToolShape {
  type: MarkupType;
  points: Point[];
  /** A callout's extra leader legs, normalized alongside `points`. */
  leaders?: Point[][];
  width?: number;
  height?: number;
  rotation?: number;
  text?: string;
  imageData?: string;
  stampName?: string;
  blendMode?: string;
  noteIcon?: string;
  align?: "left" | "center" | "right";
  depth?: number;
  custom?: Record<string, string>;
  /**
   * This member's own appearance. A tool captured from several markups cannot
   * describe them all with the preset's single `defaults`, so each carries its
   * own; absent, the preset's defaults apply.
   */
  appearance?: Appearance;
  subject?: string;
  layer?: string;
  /**
   * The group this member belonged to at capture, if any. Members sharing a key
   * are regrouped under one fresh id when the tool is placed, so a tool made
   * from a group stamps a group.
   */
  groupKey?: string;
}

/**
 * The drawing scale a tool's geometry was captured at — a `Calibration` without
 * the identity of the page it came from. Placing the tool on a page with a
 * different scale resizes it so it still means the same real-world size.
 */
export interface ToolScale {
  label: string;
  /** Distance in PDF points that represents `realDistance`. */
  pdfDistance: number;
  realDistance: number;
  unit: LengthUnit;
}

/**
 * What a tool's captured scale does at placement time:
 * - `scaled` — resize the geometry so it keeps its real-world size (the default).
 * - `paper`  — stamp it at the size it was drawn, whatever the page's scale is.
 *   Right for anything that belongs to the sheet rather than the drawing: title
 *   block notes, legends, revision clouds around a detail.
 */
export type ToolScaleMode = "scaled" | "paper";

export interface ToolPreset {
  id: string;
  name: string;
  type: MarkupType;
  defaults: ToolDefaults;
  /** Defaults to "properties" for presets with no captured shape. */
  mode?: ToolPresetMode;
  /**
   * Legacy single-markup capture. Read through `presetShapes()`, which folds it
   * into `shapes` — tools saved before multi-markup capture only have this.
   */
  shape?: ToolShape;
  /** Every markup the tool was captured from, in the z-order they were drawn in. */
  shapes?: ToolShape[];
  /** The page scale the shapes were drawn at, when that page had one. */
  scale?: ToolScale;
  /** Defaults to "scaled" — only meaningful alongside `scale`. */
  scaleMode?: ToolScaleMode;
  /**
   * The tool chest format this tool was saved in; absent is 0.2.1 or older.
   * See `migratePreset` in store/toolchestStore.ts.
   */
  version?: number;
}

export type ToolChestView = "icons" | "list";

export interface ToolSet {
  id: string;
  name: string;
  tools: ToolPreset[];
  /**
   * Per-set display mode (AEC PDF Symbol vs Detail view).
   * When omitted, the set inherits the panel-wide `toolChestView` preference.
   */
  view?: ToolChestView;
  /**
   * Baseline drawing scale for this tool set (AEC PDF Dynamic Tool Set
   * Scaler / `<BaselineScale>` in `.btx`). Drawing-mode tools in this set
   * automatically resize from this scale to match the target page or viewport
   * whenever `scaleEnabled !== false`.
   */
  scale?: ToolScale;
  /**
   * Whether dynamic scaling is currently active for this tool set (`<DoScale>`
   * in `.btx`). Absent or `true` means active whenever `scale` is configured;
   * `false` temporarily pauses scaling without removing the baseline scale.
   */
  scaleEnabled?: boolean;
}

export type WheelAction = "zoom" | "scroll";

/**
 * Page compositing & sharpening engine:
 * - `"auto"`: GPU (WebGL2) when supported by hardware, otherwise CPU (Canvas2D).
 * - `"gpu"`: WebGL2 GPU tile compositing + GLSL unsharp-mask shader (falls back to CPU if unsupported).
 * - `"cpu"`: Canvas2D compositing + Rust multi-threaded CPU sharpening.
 */
export type RenderBackend = "auto" | "gpu" | "cpu";

export interface Preferences {
  author: string;
  theme: "light" | "dark" | "contrast";
  accent: string;
  defaultZoom: number;
  viewMode: ViewMode;
  renderScale: number; // quality multiplier
  /** Hardware acceleration mode for page compositing and sharpening. */
  renderBackend: RenderBackend;
  /**
   * Sharpen the page on screen (an unsharp mask on PDFium's tiles, see
   * `render.rs` `sharpened`): small text reads better on a low-density screen.
   * Display only — printing, saving and exporting never see it.
   */
  sharpen: boolean;
  /**
   * "Convert to PDF" in the OS file manager's right-click menu (Finder Quick
   * Action, Explorer verb, Nautilus/Nemo/Dolphin entries — `shell_menu.rs`).
   * Re-installed at every start while on, so it follows the app when moved.
   */
  convertMenu: boolean;
  /**
   * What a plain mouse wheel does over the page. "zoom" (the default) zooms,
   * moves Ctrl+wheel onto page changes, and hands Shift+wheel the vertical
   * scrolling the wheel gave up; "scroll" keeps the browser-style mapping —
   * the wheel scrolls the document and Ctrl+wheel zooms.
   */
  wheelAction: WheelAction;
  /** Unit for length/perimeter/radius measurements. */
  defaultUnit: LengthUnit;
  areaUnit: AreaUnit;
  volumeUnit: VolumeUnit;
  angleUnit: AngleUnit;
  precision: number; // decimals for lengths
  areaPrecision: number;
  volumePrecision: number;
  anglePrecision: number;
  fractionPrecision: number; // 1/2,1/4,.../64
  autoSaveMinutes: number; // 0 = off
  /**
   * Bluebeam-style Reuse Tools toggle:
   * - false (default): placing/drawing a markup returns to Select mode (Pen, Highlighter, and Count stay continuous).
   * - true: tools stay armed after placement for repeated use until Esc or another tool is chosen.
   */
  reuseTools: boolean;
  /** Master snapping switch (hold Alt to bypass snapping for one gesture). */
  snapEnabled: boolean;
  /** Snap to markup vertices / midpoints / centers. */
  snapToMarkups: boolean;
  /** Snap to the vector geometry already painted into the PDF page (flattened content). */
  snapToContent: boolean;
  /**
   * Whether Snapshot (and Cut Content) capture the markup layer as well as the
   * page. On, a capture is what you see — the cloud over the detail comes with
   * the detail; off, it is the drawing as published, with nobody's markup on it.
   */
  snapshotIncludeMarkups: boolean;
  /**
   * Whether a capture also takes annotations already in the PDF — another
   * tool's comments, or foenixPDF markups that have been flattened into the
   * file. They are painted from their appearance streams, so they stay vector.
   */
  snapshotIncludeAnnotations: boolean;
  maxUndo: number;
  recentLimit: number;
  /** Drawing aids: grid, snap to grid, rulers, guides, page dimmer, disable line weights. */
  showGrid: boolean;
  snapToGrid: boolean;
  /** Grid spacing in PDF points (default 36pt = 0.5"). */
  gridSpacing: number;
  showRulers: boolean;
  snapToGuides: boolean;
  pageDimmer: boolean;
  /** 0..0.85 veil opacity over page canvas so markups stand out. */
  pageDimmerOpacity: number;
  /** AEC PDF Ctrl+5: render all markup/vector strokes at 1px hairline width on screen. */
  disableLineWeights: boolean;
  /** AEC PDF Ctrl+3: invert PDF workspace to dark mode independently of UI theme (non-destructive). */
  workspaceDarkMode: boolean;
  /** Custom background color for Workspace Dark Mode (default "#000000"). */
  workspaceDarkBg: string;
  /** Whether Workspace Dark Mode also inverts embedded photographs & placed images (default false). */
  workspaceDarkInvertPhotos: boolean;
  /** Custom status sets available in Markups List & Properties. */
  statusSets: StatusSet[];
  /** Preferred OCR language code(s), e.g. "eng", "deu", "eng+fra". */
  ocrLanguage: string;
}

export const DEFAULT_PREFERENCES: Preferences = {
  author: "User",
  theme: "light",
  accent: "#2563eb",
  defaultZoom: 1.0,
  viewMode: "single",
  renderScale: 1.0,
  renderBackend: "auto",
  sharpen: true,
  convertMenu: true,
  wheelAction: "zoom",
  defaultUnit: "mm",
  areaUnit: "m2",
  volumeUnit: "m3",
  angleUnit: "deg",
  precision: 1,
  areaPrecision: 2,
  volumePrecision: 2,
  anglePrecision: 1,
  fractionPrecision: 8,
  autoSaveMinutes: 0,
  reuseTools: false,
  snapEnabled: true,
  snapToMarkups: true,
  snapToContent: false,
  // A snapshot defaults to what is on screen, which is what "snapshot" means
  // everywhere else and what external AEC does.
  snapshotIncludeMarkups: true,
  snapshotIncludeAnnotations: true,
  maxUndo: 100,
  recentLimit: 12,
  showGrid: false,
  snapToGrid: false,
  gridSpacing: 36,
  showRulers: false,
  snapToGuides: true,
  pageDimmer: false,
  pageDimmerOpacity: 0.45,
  disableLineWeights: false,
  workspaceDarkMode: false,
  workspaceDarkBg: "#000000",
  workspaceDarkInvertPhotos: false,
  statusSets: DEFAULT_STATUS_SETS,
  ocrLanguage: "eng",
};

export interface Profile {
  name: string;
  preferences: Preferences;
  toolDefaults: Record<string, ToolDefaults>;
  sidebarPanel: string;
  /**
   * Toolbar visibility and any toolbars the user built. Optional because
   * profiles saved before toolbars were configurable do not carry it — see
   * `applyProfile`, which leaves the current layout alone rather than resetting
   * it when a profile is silent on the subject. Typed loosely here to keep
   * `types.ts` free of a dependency on the store's `ToolId`; the store
   * sanitises it on the way in (`core/toolbars.ts`).
   */
  toolbars?: {
    hidden: string[];
    /**
     * `items` is the current shape — a custom bar may hold tools, commands,
     * widget clusters and separators. `tools` is what profiles written when a
     * custom bar could only hold tool buttons carry; `sanitizeToolbarSettings`
     * lifts them.
     */
    custom: { id: string; name: string; items?: unknown[]; tools?: string[] }[];
    /** Stacked toolbar rows (top to bottom, left to right). Absent = default single row. */
    rows?: string[][];
  };
}

/** What a profile file on disk holds. Versioned: it travels between machines. */
export interface ProfileFile {
  kind: "foenixPDF.profile";
  version: number;
  profile: Profile;
  /**
   * The settings version the profile's tool defaults were written under, so an
   * import can migrate them (`migrateToolDefaults`) as stored settings are.
   * Absent from files written before it was recorded. Not `version`: bumping
   * that makes older copies of the app refuse the file outright.
   */
  settingsVersion?: number;
}

export const PROFILE_FILE_VERSION = 1;

// Payload sent to Rust for saving a document with its markup layer.
export interface SavePayload {
  markups: Markup[];
  calibrations: Calibration[];
  bookmarks: BookmarkNode[];
  meta: DocMeta;
  customColumns: string[];
  /** Typed / formula custom column definitions (supersedes plain string list when present). */
  customColumnDefs?: CustomColumnDef[];
  layers?: { name: string; visible: boolean; locked: boolean }[];
  /** Spatial zones (AEC PDF Spaces). */
  spaces?: SpaceZone[];
  /** Custom page labels written to PDF /PageLabels. */
  pageLabels?: string[];
  /** Original `/NM` names of external PDF annotations adopted into the markup layer (dropped/replaced on save). */
  importedAnnotNms?: string[];
  /** Custom status sets saved with this document. */
  statusSets?: StatusSet[];
  /** Quantity Link bindings to Excel `.xlsx` workbooks. */
  quantityLinks?: QuantityLinkBinding[];
  /** Interactive AcroForm fields (filled & newly authored). */
  formFields?: PdfFormField[];
  /** Unlinked navigation Flags stored in the Flags panel. */
  flags?: PdfFlag[];
}

// ---------------------------------------------------------------- page content
//
// The page's own content — the text and vector geometry in the content stream,
// as opposed to the markup layer laid over it. Editing this rewrites the PDF's
// bytes, so it is gated behind the two toggles in `ContentEditPanel` and every item
// here is identified by an `index` the *engine* assigned, never by one derived
// on this side.
//
// Why the engine assigns it: the frontend sees the page through pdf.js's
// operator list and the engine through lopdf's, and the two do not correspond
// one-for-one — pdf.js merges consecutive path construction into a single
// `constructPath`, inlines form XObjects, and resolves inherited resources.
// Matching an item back up by geometry is a guess, and a wrong guess here edits
// the wrong part of someone's drawing. So the engine enumerates, the frontend
// only ever echoes an index back.

/** Ordinal of a marking in the page's operator stream, assigned by the engine. */
export type ContentIndex = number;

/** A run of vector path construction ending in one paint operator. */
export interface ContentPath {
  kind: "path";
  index: ContentIndex;
  /** Anchor points per subpath, in view space (points, top-left origin, y-down). */
  subpaths: { points: { x: number; y: number }[]; closed: boolean }[];
  /** Bounding box in view space. */
  bbox: { x: number; y: number; w: number; h: number };
  /** True when the run also sets the clip (`W`/`W*`) — moving it moves the clip. */
  clips: boolean;
  /** False when the engine cannot rewrite this run's geometry (see `note`). */
  editable: boolean;
  note?: string;
}

/**
 * A single text-showing operator and the string it draws.
 *
 * Carried as the **quad it draws in**, not a box: baseline `origin`→`end` with
 * `up`/`down` off it. Text on a drawing is not always upright — a title block
 * runs labels up its side — and an upright box cannot place an editor over one
 * of those, which is the whole job here.
 */
export interface ContentText {
  kind: "text";
  index: ContentIndex;
  text: string;
  /** Baseline start and end in view space. */
  origin: Point;
  end: Point;
  /** Ascent and descent, as vectors off the baseline, in view space. */
  up: Point;
  down: Point;
  /** Bounding box in view space — the extent of the quad. */
  bbox: { x: number; y: number; w: number; h: number };
  /** Baseline direction, radians, in view space (y-down, so clockwise). */
  angle: number;
  /** Baseline length in view points. */
  width: number;
  /** Ascent + descent in view points — how tall the editor's box has to be. */
  height: number;
  /** The **drawn** em size in view points, which `/Tf`'s operand need not be. */
  emSize: number;
  /** The `/Tf` operand itself, in text space. Reported, never used to draw. */
  fontSize: number;
  /** The `/Tf` resource name in effect, for reporting which font is being edited. */
  fontRes: string;
  /** `/BaseFont`, and what the editor needs to look like it. */
  fontName: string;
  bold: boolean;
  italic: boolean;
  serif: boolean;
  fixed: boolean;
  /** `#rrggbb` — the ink the run is painted in. */
  color: string;
  /** How the engine would re-encode an edit to this run. */
  encoding: ContentTextEncoding;
  editable: boolean;
  note?: string;
}

/**
 * What replacing a run's string would cost.
 *
 * `reuse` keeps the page's own font, so the edit is invisible. `substitute`
 * means the engine cannot safely author new codes for that font — a subset
 * embedded font carries only the glyphs the original text needed, and a
 * composite (Type0) font needs a CID map we would have to invent — so the run is
 * re-drawn in Helvetica at the same size and colour. That is a visible change,
 * and the UI says so before the edit rather than after.
 */
export type ContentTextEncoding = "reuse" | "substitute";

export type ContentItem = ContentPath | ContentText;

/** What the user currently has picked in the page content, and which node of it. */
export interface ContentSelection {
  docId: string;
  page: number;
  index: ContentIndex;
  kind: "path" | "text";
  /** Index into the flattened anchor list of a path, when a node is grabbed. */
  node?: number;
}

export const MEASURE_TYPES: MarkupType[] = [
  "measure-length",
  "measure-polylength",
  "measure-area",
  "measure-perimeter",
  "measure-volume",
  "measure-count",
  "measure-angle",
  "measure-radius",
  "dynamic-fill",
  "dimension",
];

export function isMeasureType(t: MarkupType): boolean {
  return MEASURE_TYPES.includes(t);
}

/** Effective line endings of a markup (falls back to the legacy arrow booleans). */
export function lineEndings(m: { lineStart?: LineEnding; lineEnd?: LineEnding; arrowStart: boolean; arrowEnd: boolean }): {
  start: LineEnding;
  end: LineEnding;
} {
  return {
    start: m.lineStart ?? (m.arrowStart ? "arrow" : "none"),
    end: m.lineEnd ?? (m.arrowEnd ? "arrow" : "none"),
  };
}
