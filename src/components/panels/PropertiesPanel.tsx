import React, { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useDocStore } from "../../store/docStore";
import { DEFAULT_TOOL_PROPS, toolProps, useAppStore } from "../../store/appStore";
import { makeHatchFill } from "../../core/hatch";
import { HatchPicker } from "../HatchPicker";
import { ColorPicker, type ColorDragHooks } from "../ColorPicker";
import {
  COLOR_PROCESS_MODES,
  DEFAULT_STATUS_SETS,
  defaultColorProcess,
  fillAlpha,
  isModifyMode,
  FILLED_ENDINGS,
  LINE_ENDINGS,
  lineEndings,
  type ColorProcess,
  type CountSymbol,
  type FlagDirection,
  type HatchFill,
  type LineEnding,
  type Markup,
  type MarkupStatus,
  type MarkupType,
  type SlopeMode,
  type ToolDefaults,
  type BoxShape,
  type ListStyle, type TextAlign,
} from "../../types";
import { flagBoxSize } from "../../core/flags";
import { formatCustomColumnValue, resolveCustomColumns } from "../../core/takeoff";
import { allSpacesOf, spaceForMarkup } from "../../core/spaces";
import { ColorModeList, ColorModeSettings, ColorList, ColorPairRows, hasRealPair } from "../ColorProcessingDialog";
import { applyColorProcess, markupPalette, wouldRemove } from "../../core/colorProcess";
import { isTauri } from "../../core/commands";
import { Section } from "./Section";
import { depthUnit, measurementLabel } from "../../core/measure";
import { toolDefaultsFromMarkup } from "../../core/markupFactory";
import { appearanceOf, hasFill } from "../../core/appearance";
import { askText } from "../../core/ask";
import { BUILTIN_FONTS, useInstalledFonts } from "../../core/fonts";
import { cssFontFamily, DEFAULT_TEXT_MARGIN } from "../../core/textLayout";
import { NumberField } from "../NumberField";
import { LineStylePicker } from "../LineStylePicker";
import { LineWidthPicker } from "../LineWidthPicker";
import { paragraphLists, runsWithout, shapeAspect, shapePolygon } from "../../core/textLayout";
import { IS_MAC, useParaEdit, type StyleFlag } from "../../core/paraEditBridge";
import { isCaseType, TEXT_CASES, type TextCase } from "../../core/textCase";
import { changeSelectionCase } from "../../core/actions";
import { selectedGroupSubMember, selectedWholeGroup } from "../../core/groups";
import { modifyPlacedStamp } from "../../core/stampEditor";
import { exportStampAsPdf, allStampTemplates } from "../../core/stamps";

const BOX_SHAPES: { id: BoxShape; label: string }[] = [
  { id: "rect", label: "Rectangle" },
  { id: "circle", label: "Circle" },
  { id: "hexagon", label: "Hexagon" },
  { id: "triangle", label: "Triangle" },
];

/** Tools that don't draw anything, so they have no appearance to edit. */
const NON_DRAWING = ["select", "text-select", "pan", "lasso", "eraser", "match-props", "calibrate", "viewport", "place"];

/** Which property rows make sense for a markup type. */
interface Caps {
  stroke: boolean;
  fill: boolean;
  hatch: boolean;
  lineWork: boolean; // width + style
  endings: boolean; // start/end adornments
  callout: boolean; // leader tip / leader weight
  boxed: boolean; // text box / callout: show the box (border and backing)
  shape: boolean; // text box: rectangle / circle / hexagon / triangle
  font: boolean;
  /** text box / callout: alignment, underline, strikethrough */
  textFormat: boolean;
  /** text box / callout / note: Change Case (ALL CAPS, Sentence case, lowercase) */
  textCase: boolean;
  depth: boolean;
}

/** Closed shapes whose interior a hatch pattern can be painted into. */
const HATCH_TYPES: string[] = [
  "rectangle", "ellipse", "polygon", "cloud", "cloudplus", "measure-area",
  "measure-perimeter", "measure-volume", "dynamic-fill", "measure-radius",
];
/** Open-ended line tools — measure-length is one of them, so it gets the same adornments. */
const ENDING_TYPES: string[] = ["line", "polyline", "dimension", "leader", "arc", "measure-length", "measure-polylength"];
const FONT_TYPES: string[] = [
  "textbox", "callout", "note", "stamp", "flag", "dimension", "measure-length", "measure-polylength",
  "measure-area", "measure-perimeter", "measure-volume", "measure-count", "measure-angle", "measure-radius", "dynamic-fill",
];
const NO_LINEWORK: string[] = ["image", "snapshot", "note", "highlight", "measure-count", "flag"];
/** Markups that are entirely a picture: stroke and line style have nothing to act on. */
const PICTURE_TYPES: string[] = ["image", "snapshot"];

function capsFor(type: string, isArtworkStamp = false): Caps {
  const isPicture = PICTURE_TYPES.includes(type) || isArtworkStamp;
  return {
    stroke: !isPicture,
    fill: !isArtworkStamp && hasFill(type),
    hatch: HATCH_TYPES.includes(type),
    lineWork: !NO_LINEWORK.includes(type) && !isPicture,
    endings: ENDING_TYPES.includes(type),
    callout: type === "callout",
    boxed: type === "textbox" || type === "callout",
    shape: type === "textbox",
    font: !isArtworkStamp && FONT_TYPES.includes(type),
    textFormat: type === "textbox" || type === "callout",
    textCase: isCaseType(type),
    depth: ["measure-volume", "measure-length", "measure-polylength", "measure-area", "measure-perimeter", "dynamic-fill"].includes(type),
  };
}

const LIST_STYLES: { id: ListStyle | undefined; label: string }[] = [
  { id: undefined, label: "No list" },
  { id: "bullet", label: "Bulleted list" },
  { id: "number", label: "Numbered list" },
];

/** The picture on a list button: three lines, with bullets or numbers or neither. */
function ListIcon({ style }: { style: ListStyle | undefined }) {
  return (
    <svg width={16} height={12} viewBox="0 0 16 12" aria-hidden>
      {[2, 6, 10].map((y, i) => (
        <g key={y}>
          {style === "bullet" && <circle cx={2} cy={y} r={1.2} fill="currentColor" />}
          {style === "number" && (
            <text x={3.2} y={y + 1.6} fontSize={4.6} textAnchor="end" fill="currentColor" fontFamily="sans-serif">{i + 1}</text>
          )}
          <line x1={style ? 5 : 1} x2={15} y1={y} y2={y} stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" />
        </g>
      ))}
    </svg>
  );
}

const TEXT_ALIGNS: { id: TextAlign; label: string }[] = [
  { id: "left", label: "Align left" },
  { id: "center", label: "Centre" },
  { id: "right", label: "Align right" },
  { id: "justify", label: "Justify" },
];

/** Four lines of a paragraph, set the way the button sets them. */
function AlignIcon({ align }: { align: TextAlign }) {
  const rows = [12, 8, 12, 6];
  return (
    <svg width={14} height={12} viewBox="0 0 14 12" aria-hidden stroke="currentColor" strokeWidth={1.4} strokeLinecap="round">
      {rows.map((len, i) => {
        const l = align === "justify" ? (i === rows.length - 1 ? 6 : 12) : len;
        const x = align === "center" ? 1 + (12 - l) / 2 : align === "right" ? 13 - l : 1;
        const y = 1.5 + i * 3;
        return <line key={i} x1={x} x2={x + l} y1={y} y2={y} />;
      })}
    </svg>
  );
}

/**
 * The font picker: the three built-ins, then every family installed here
 * (core/fonts.ts). A family the markup names that this machine does not have
 * — a file from someone else's computer — is still shown, marked, rather than
 * silently replaced by the first entry.
 */
function FontSelect({ value, onChange }: { value: string; onChange: (family: string) => void }) {
  const installed = useInstalledFonts();
  const known = BUILTIN_FONTS.includes(value) || !installed || installed.some((f) => f.name === value);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} style={{ fontFamily: cssFontFamily(value), maxWidth: "100%" }}>
      <optgroup label="Standard (not embedded)">
        {BUILTIN_FONTS.map((f) => (
          <option key={f} value={f}>{f}</option>
        ))}
      </optgroup>
      {installed && installed.length > 0 && (
        <optgroup label="Installed (embedded when saved)">
          {installed.map((f) => (
            <option key={f.name} value={f.name}>{f.name}</option>
          ))}
        </optgroup>
      )}
      {!known && <option value={value}>{value} (not installed here)</option>}
      {!installed && !BUILTIN_FONTS.includes(value) && <option value={value}>{value}</option>}
    </select>
  );
}

/**
 * A named row. One that holds a field is a <label>, so clicking the name
 * focuses the field or ticks the box. A row of buttons must be a `group`:
 * a <label> passes a click on its text to the first button inside it, so
 * clicking "Style" turned Bold on, "Shape" made a circle a rectangle, "List"
 * took a box's lists out and "Case" would have put its text in capitals.
 */
function Row({ label, group, children }: { label: string; group?: boolean; children: React.ReactNode }) {
  if (group) {
    return (
      <div className="prop-row" role="group" aria-label={label}>
        <span className="prop-label">{label}</span>
        {children}
      </div>
    );
  }
  return (
    <label className="prop-row">
      <span className="prop-label">{label}</span>
      {children}
    </label>
  );
}

/**
 * Appearance controls shared by the two modes of this panel: editing the
 * selected markups, and editing the armed tool's defaults. `v` supplies the
 * current values, `apply` writes them back.
 */
function AppearanceRows({
  caps,
  v,
  apply,
  colorDrag,
  list,
  textStyle,
  textCase,
}: {
  caps: Caps;
  /** Live drag hooks so dragging inside a ColourPicker records one undo step. */
  colorDrag?: (makePatch: (hex: string) => Partial<ToolDefaults>) => ColorDragHooks;
  /**
   * The List row for a selected box: what its paragraphs are, and what a
   * button does to them — every paragraph at once, or, while the box is being
   * typed into, the paragraphs under the caret. Absent (tool defaults), the
   * row sets the list a new box starts with.
   */
  list?: { current: ListStyle | "" | "mixed"; set: (l: ListStyle | "") => void; live: boolean };
  /**
   * The B / I / U / S buttons while a box is being typed into: what the
   * selection is, and a toggle that styles it alone.
   */
  textStyle?: { current: Record<StyleFlag, boolean>; toggle: (f: StyleFlag) => void };
  /**
   * The Case buttons for selected boxes. They rewrite the text, so a tool's
   * defaults have none — there is no text yet. `live`: a box is being typed
   * into, and they act on its selected text (all of it, with nothing selected).
   */
  textCase?: { apply: (c: TextCase) => void; live: boolean };
  v: Pick<ToolDefaults, "color" | "fillColor" | "opacity" | "fillOpacity" | "lineWidth" | "lineStyle" | "fontSize" | "fontFamily" | "bold" | "italic"> & {
    lineStart?: LineEnding;
    lineEnd?: LineEnding;
    endingFill?: string;
    calloutBoxed?: boolean;
    textMargin?: number;
    boxShape?: BoxShape;
    leaderWidth?: number;
    hatch?: HatchFill;
    textAlign?: TextAlign;
    underline?: boolean;
    strikethrough?: boolean;
    textColor?: string;
    listStyle?: ListStyle;
  };
  apply: (patch: Partial<ToolDefaults>) => void;
}) {
  const h = v.hatch;
  const patchHatch = (patch: Partial<HatchFill>) => h && apply({ hatch: { ...h, ...patch } });

  return (
    <>
      {caps.stroke && (
        <Row label={caps.textFormat ? "Border" : "Stroke"} group>
          <ColorPicker
            title={caps.textFormat ? "Border colour" : "Stroke colour"}
            size="panel"
            value={v.color}
            onChange={(hex) => apply({ color: hex })}
            onDrag={colorDrag?.((hex) => ({ color: hex }))}
          />
        </Row>
      )}
      {/* The lettering's colour is its own; absent, it follows the border's,
          which is what every box drawn before the split does. */}
      {caps.textFormat && (
        <Row label="Text colour" group>
          <span className="prop-inline">
            <ColorPicker
              title="Text colour"
              size="panel"
              value={v.textColor || v.color}
              onChange={(hex) => apply({ textColor: hex })}
              onDrag={colorDrag?.((hex) => ({ textColor: hex }))}
            />
            {v.textColor && v.textColor !== v.color && (
              <button className="mini-btn" onClick={() => apply({ textColor: undefined })}>Match border</button>
            )}
          </span>
        </Row>
      )}
      {caps.fill && (
        <Row label="Fill" group>
          <span className="prop-inline">
            <ColorPicker
              title="Fill colour"
              size="panel"
              allowNone
              value={v.fillColor}
              onChange={(hex) => apply({ fillColor: hex })}
              onDrag={colorDrag?.((hex) => ({ fillColor: hex }))}
            />
            <button className="mini-btn" onClick={() => apply({ fillColor: "" })}>{v.fillColor ? "None" : "(none)"}</button>
          </span>
        </Row>
      )}
      {caps.hatch && (
        <>
          <Row label="Hatch" group>
            <HatchPicker
              value={h?.name}
              onPick={(def) => apply({ hatch: def ? makeHatchFill(def, h?.scale ?? 1, h?.angle ?? 0, h?.color) : undefined })}
            />
          </Row>
          {h && !h.solid && (
            <>
              <Row label="Hatch scale">
                <NumberField min={0.05} step={0.25} value={h.scale} onChange={(v) => patchHatch({ scale: v })} />
              </Row>
              <Row label="Hatch angle">
                <NumberField step={15} value={h.angle} onChange={(v) => patchHatch({ angle: v })} />
              </Row>
              <Row label="Hatch width">
                <NumberField min={0.05} max={24} step={0.1} value={h.lineWidth ?? 0.5} onChange={(v) => patchHatch({ lineWidth: v })} />
              </Row>
            </>
          )}
          {h && (
            <Row label="Hatch color" group>
              <span className="prop-inline">
                <ColorPicker
                  title="Hatch colour"
                  size="panel"
                  value={h.color || v.color}
                  onChange={(hex) => patchHatch({ color: hex })}
                  onDrag={colorDrag?.((hex) => ({ hatch: { ...h, color: hex } }))}
                />
                <button className="mini-btn" onClick={() => patchHatch({ color: undefined })}>Match stroke</button>
              </span>
            </Row>
          )}
        </>
      )}
      <Row label="Line opacity">
        <span className="prop-inline">
          <input type="range" min={5} max={100} value={Math.round(v.opacity * 100)} onChange={(e) => apply({ opacity: Number(e.target.value) / 100 })} />
          <span>{Math.round(v.opacity * 100)}%</span>
        </span>
      </Row>
      {/* The fill's own alpha. Separate because it is a separate thing: an area
          washed over the drawing under a solid border is the ordinary use, and
          while the two shared one number it could not be drawn. Starts at 100% —
          a fill is a solid colour unless it is asked not to be. */}
      {(caps.fill || caps.hatch) && (
        <Row label="Fill opacity">
          <span className="prop-inline">
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(fillAlpha(v) * 100)}
              onChange={(e) => apply({ fillOpacity: Number(e.target.value) / 100 })}
            />
            <span>{Math.round(fillAlpha(v) * 100)}%</span>
          </span>
        </Row>
      )}
      {caps.lineWork && (
        <>
          <Row label="Line width">
            <LineWidthPicker value={v.lineWidth} onChange={(n) => apply({ lineWidth: n })} />
          </Row>
          <Row label="Line style" group>
            <LineStylePicker value={v.lineStyle} onPick={(s) => apply({ lineStyle: s })} />
          </Row>
        </>
      )}
      {caps.callout && (
        <>
          <Row label="Leader tip">
            <select
              value={v.lineStart ?? "arrow"}
              onChange={(e) => apply({ lineStart: e.target.value as LineEnding, arrowStart: e.target.value === "arrow" })}
            >
              {LINE_ENDINGS.map((le) => (
                <option key={le.id} value={le.id}>{le.label}</option>
              ))}
            </select>
          </Row>
          {FILLED_ENDINGS.includes(v.lineStart ?? "arrow") && (
            <Row label="Tip fill" group>
              <span className="prop-inline">
                <ColorPicker
                  title="Tip fill colour"
                  size="panel"
                  value={v.endingFill || v.color}
                  onChange={(hex) => apply({ endingFill: hex })}
                  onDrag={colorDrag?.((hex) => ({ endingFill: hex }))}
                />
                <button className="mini-btn" onClick={() => apply({ endingFill: undefined })}>Match stroke</button>
              </span>
            </Row>
          )}
          <Row label="Leader width">
            <NumberField
              min={0}
              max={96}
              step={0.1}
              title="Leader line weight, independent of the text box — 0 for no leader"
              value={v.leaderWidth ?? v.lineWidth}
              onChange={(n) => apply({ leaderWidth: n })}
            />
          </Row>
        </>
      )}
      {caps.boxed && (
        <>
          <Row label="Box border">
            <input
              type="checkbox"
              title="Show or hide the box border"
              checked={v.calloutBoxed !== false}
              onChange={(e) => apply({ calloutBoxed: e.target.checked })}
            />
          </Row>
          <Row label="Text margin (pt)">
            <NumberField
              min={0}
              max={200}
              step={1}
              title="Space between the box border and the text on all four sides, in points"
              value={v.textMargin ?? DEFAULT_TEXT_MARGIN}
              onChange={(n) => apply({ textMargin: Math.max(0, n) })}
            />
          </Row>
        </>
      )}
      {caps.shape && (
        <Row label="Shape" group>
          <span className="shape-choice" role="radiogroup">
            {BOX_SHAPES.map((s) => (
              <button
                key={s.id}
                role="radio"
                aria-checked={(v.boxShape ?? "rect") === s.id}
                className={(v.boxShape ?? "rect") === s.id ? "active" : ""}
                title={s.label}
                onClick={() => apply({ boxShape: s.id === "rect" ? undefined : s.id })}
              >
                <svg width={26} height={18} viewBox="0 0 26 18" aria-hidden>
                  {s.id === "circle" ? (
                    <ellipse cx={13} cy={9} rx={11} ry={7.5} />
                  ) : s.id === "rect" ? (
                    <rect x={2} y={1.5} width={22} height={15} rx={1} />
                  ) : (
                    <polygon points={shapePolygon(s.id, 2, 1.5, 22, 15)!.map((q) => `${q.x},${q.y}`).join(" ")} />
                  )}
                </svg>
              </button>
            ))}
          </span>
        </Row>
      )}
      {caps.endings && (
        <>
          <Row label="Start">
            <select value={v.lineStart ?? "none"} onChange={(e) => apply({ lineStart: e.target.value as LineEnding, arrowStart: e.target.value === "arrow" })}>
              {LINE_ENDINGS.map((le) => (
                <option key={le.id} value={le.id}>{le.label}</option>
              ))}
            </select>
          </Row>
          <Row label="End">
            <select value={v.lineEnd ?? "none"} onChange={(e) => apply({ lineEnd: e.target.value as LineEnding, arrowEnd: e.target.value === "arrow" })}>
              {LINE_ENDINGS.map((le) => (
                <option key={le.id} value={le.id}>{le.label}</option>
              ))}
            </select>
          </Row>
          {(FILLED_ENDINGS.includes(v.lineStart ?? "none") || FILLED_ENDINGS.includes(v.lineEnd ?? "none")) && (
            <Row label="Ending fill" group>
              <span className="prop-inline">
                <ColorPicker
                  title="Ending fill colour"
                  size="panel"
                  value={v.endingFill || v.color}
                  onChange={(hex) => apply({ endingFill: hex })}
                  onDrag={colorDrag?.((hex) => ({ endingFill: hex }))}
                />
                <button className="mini-btn" onClick={() => apply({ endingFill: undefined })}>Match stroke</button>
              </span>
            </Row>
          )}
        </>
      )}
      {caps.font && (
        <>
          <Row label="Font size">
            <NumberField min={1} max={400} step={1} value={v.fontSize} onChange={(n) => apply({ fontSize: n })} />
          </Row>
          <Row label="Font">
            <FontSelect value={v.fontFamily} onChange={(f) => apply({ fontFamily: f })} />
          </Row>
          <Row label="Style" group>
            <span className="prop-inline">
              {(
                [
                  ["bold", "Bold", <b key="b">B</b>],
                  ["italic", "Italic", <i key="i">I</i>],
                  ...(caps.textFormat
                    ? ([
                        ["underline", "Underline", <u key="u">U</u>],
                        ["strikethrough", "Strikethrough", <s key="s">S</s>],
                      ] as const)
                    : []),
                ] as const
              ).map(([flag, label, glyph]) => {
                const on = textStyle ? textStyle.current[flag] : !!v[flag];
                const mod = IS_MAC ? "⌘" : "Ctrl+";
                const key = { bold: `${mod}B`, italic: `${mod}I`, underline: `${mod}U`, strikethrough: IS_MAC ? "⇧⌘X" : "Ctrl+Shift+X" }[flag];
                return (
                  <button
                    key={flag}
                    className={`mini-btn ${on ? "active" : ""}`}
                    title={textStyle ? `${label} the selected text (${key})` : caps.textFormat ? `${label} — select text in the box to style part of it (${key})` : label}
                    aria-pressed={on}
                    // keep the text box focused, or it would close before the click lands
                    onMouseDown={(e) => textStyle && e.preventDefault()}
                    onClick={() => (textStyle ? textStyle.toggle(flag) : apply({ [flag]: flag === "bold" || flag === "italic" ? !v[flag] : !v[flag] || undefined }))}
                  >
                    {glyph}
                  </button>
                );
              })}
            </span>
          </Row>
          {caps.textCase && textCase && (
            <Row label="Case" group>
              <span className="prop-inline">
                {TEXT_CASES.map((c) => (
                  <button
                    key={c.id}
                    className="mini-btn case-btn"
                    title={
                      textCase.live
                        ? `${c.label} — the selected text, or all of it when nothing is selected (Shift+F3 cycles)`
                        : `Change the text to ${c.label} (Shift+F3 cycles)`
                    }
                    // keep the text box focused, or it would close before the click lands
                    onMouseDown={(e) => textCase.live && e.preventDefault()}
                    onClick={() => textCase.apply(c.id)}
                  >
                    {c.glyph}
                  </button>
                ))}
              </span>
            </Row>
          )}
          {caps.textFormat && (
            <Row label="Align" group>
              <span className="prop-inline" role="radiogroup" aria-label="Text alignment">
                {TEXT_ALIGNS.map((a) => {
                  // absent is the box's own default — centred in a shape, left otherwise
                  const current = v.textAlign ?? (v.boxShape && v.boxShape !== "rect" ? "center" : "left");
                  return (
                    <button
                      key={a.id}
                      role="radio"
                      aria-checked={current === a.id}
                      className={`mini-btn ${current === a.id ? "active" : ""}`}
                      title={a.label}
                      onClick={() => apply({ textAlign: a.id })}
                    >
                      <AlignIcon align={a.id} />
                    </button>
                  );
                })}
              </span>
            </Row>
          )}
          {caps.textFormat && (
            <Row label="List" group>
              <span className="prop-inline" role="radiogroup" aria-label="List style">
                {LIST_STYLES.map((l) => {
                  const on = (list ? list.current || undefined : v.listStyle) === l.id;
                  return (
                  <button
                    key={l.label}
                    role="radio"
                    aria-checked={on}
                    className={`mini-btn ${on ? "active" : ""}`}
                    title={list?.live ? `${l.label} — the paragraphs under the cursor` : l.label}
                    // keep the text box focused, or it would close before the click lands
                    onMouseDown={(e) => list?.live && e.preventDefault()}
                    onClick={() => (list ? list.set(l.id ?? "") : apply({ listStyle: l.id }))}
                  >
                    <ListIcon style={l.id} />
                  </button>
                  );
                })}
              </span>
            </Row>
          )}
        </>
      )}
    </>
  );
}

/** Defaults editor shown while a drawing tool is armed and nothing is selected. */
function ToolDefaultsView({ tool }: { tool: string }) {
  const toolDefaults = useAppStore((s) => s.toolDefaults);
  const setToolDefault = useAppStore((s) => s.setToolDefault);
  const resetToolDefault = useAppStore((s) => s.resetToolDefault);
  const prefs = useAppStore((s) => s.preferences);
  const v = toolProps(tool, toolDefaults);
  const caps = capsFor(tool);
  const pinned = toolDefaults[tool] != null;

  return (
    <div className="properties">
      <div className="panel-subtitle">{tool} tool — style for new markups</div>
      <AppearanceRows caps={caps} v={v} apply={(patch) => setToolDefault(tool, patch)} />
      {caps.depth && (
        <Row label={`Depth (${depthUnit(prefs)})`}>
          <NumberField min={0} step={0.5} value={v.depth ?? 0} onChange={(n) => setToolDefault(tool, { depth: n })} />
        </Row>
      )}
      <Row label="Subject">
        <input value={v.subject ?? ""} placeholder="(none)" onChange={(e) => setToolDefault(tool, { subject: e.target.value })} />
      </Row>
      <button className="mini-btn" style={{ marginTop: 8 }} disabled={!pinned} onClick={() => resetToolDefault(tool)}>
        Reset to built-in default
      </button>
      <div className="prop-static">
        Anything you change here is what the <b>{tool}</b> tool draws next. You can also style one markup, right-click it and
        choose “Set as default {tool} style”.
      </div>
    </div>
  );
}

/**
 * Colour processing for the selected markup — the unflattened half of the
 * feature, the page's own content being the other (Document → Color Processing).
 *
 * **Applied on a button, not on every keystroke.** Every other control in this
 * panel writes straight through, which is right for a colour swatch and wrong
 * here: a markup carrying an image has to have that image decoded, re-mapped and
 * re-encoded, and a *snapshot* has its captured PDF rewritten by the engine. A
 * slider that did that per frame would stall, and each frame would be its own
 * undo step. So the settings are a draft until Apply, and Apply is one step.
 *
 * Applying rewrites the markup's ordinary appearance fields and keeps the
 * originals — see `core/colorProcess.ts` — which is what lets Remove put it back
 * exactly and what stops a second Apply compounding on the first.
 */
/** The modes the Properties panel offers — see the note beside `ColorModeList`. */
const MARKUP_COLOR_MODES = COLOR_PROCESS_MODES.filter((m) => !m.experimental);

function ColorProcessSection({ docId, sel }: { docId: string; sel: Markup[] }) {
  const first = sel[0];
  const applied = first.colorProcess;
  const [draft, setDraft] = useState<ColorProcess>(() => applied ?? defaultColorProcess("grayscale"));
  const [busy, setBusy] = useState(false);
  const ids = sel.map((m) => m.id);
  const key = ids.join(",");

  // Follow the selection, and follow an Apply — the panel must show what is on
  // the markup, not what was typed into it a selection ago.
  useEffect(() => {
    setDraft(applied ?? defaultColorProcess("grayscale"));
  }, [key, applied]);

  const hasRaster = sel.some((m) => !!m.imageData);
  const needsEngine = sel.some((m) => m.type === "snapshot" || !!m.imageData?.startsWith("data:application/pdf"));
  const anyApplied = sel.some((m) => !!m.colorProcess);
  const set = (patch: Partial<ColorProcess>) => setDraft((d) => ({ ...d, ...patch }));
  const palette = markupPalette(sel);
  // Said before Apply, not discovered after it: removing a markup is not what
  // anyone expects a colour tool to do unless they were told it would.
  const doomed = sel.filter((m) => wouldRemove(m, draft));

  const run = async (p: ColorProcess | null) => {
    setBusy(true);
    await applyColorProcess(docId, ids, p);
    setBusy(false);
  };

  return (
    <Section id="props:color" title="Colour Processing" className="cp-section">
      <div className="cp-panel">
        {/* No experimental twin here: a markup's picture already goes through
            the same pixel map for plain Modify Colors — see `processImageDataUrl`
            in `core/colorProcess.ts` — so the two modes would be identical on a
            markup. The page is where they genuinely differ. */}
        <ColorModeList value={draft.mode} onChange={(m) => setDraft(defaultColorProcess(m))} modes={MARKUP_COLOR_MODES} />
        <div className="prop-static">{COLOR_PROCESS_MODES.find((m) => m.id === draft.mode)?.hint}</div>
        <ColorModeSettings
          opts={draft}
          set={set}
          modify={
            <>
              <div className="dlg-h">On this markup</div>
              {palette.length ? (
                <>
                  <ColorList
                    list={palette.map((c) => ({ color: c.color, usage: c.where, count: c.count }))}
                    onPick={(c: string) => set({ pairs: [...(draft.pairs ?? []), { from: c, to: c }] })}
                  />
                  <div className="prop-static">Click one to add it below, then set what to change it to.</div>
                </>
              ) : (
                <div className="prop-static">This markup has no colours of its own.</div>
              )}
              <ColorPairRows opts={draft} set={set} empty="Pick a colour above, or add one by hand." />
            </>
          }
        />
        {doomed.length > 0 && (
          <div className="prop-static cp-warn">
            {doomed.length === sel.length && sel.length === 1
              ? "Every colour on this markup maps to nothing, so Apply will remove the markup. Ctrl+Z puts it back."
              : `${doomed.length} of ${sel.length} markups would have nothing left and will be removed. Ctrl+Z puts them back.`}
          </div>
        )}
        {draft.mode === "mask" && !hasRaster && (
          <div className="prop-static">Nothing here to mask — Mask Images acts on a markup's picture, and this one has none.</div>
        )}
        {needsEngine && !isTauri && (
          <div className="prop-static">A snapshot's captured content needs the desktop app to process.</div>
        )}
        <div className="prop-inline" style={{ marginTop: 6 }}>
          <button
            className="mini-btn active"
            disabled={busy || (isModifyMode(draft.mode) && !hasRealPair(draft))}
            title={isModifyMode(draft.mode) && !hasRealPair(draft) ? "Set what to change the colour to" : ""}
            onClick={() => void run(draft)}
          >
            {busy ? "Processing…" : applied ? "Update" : "Apply"}
          </button>
          <button className="mini-btn" disabled={busy || !anyApplied} onClick={() => void run(null)}>
            Remove
          </button>
        </div>
        <div className="prop-static">
          {anyApplied
            ? "Applied. Remove puts the original colours back; Ctrl+Z undoes the change."
            : "Changes the markup's own colours and picture. The page underneath is not touched — use Document → Color Processing for that."}
        </div>
        <div className="prop-static">
          “None” clears a fill, an arrow tip, a hatch, and a picture's matching pixels. A markup's <b>outline</b> colour has no off state, so a
          markup whose every colour maps to nothing is removed instead.
        </div>
      </div>
    </Section>
  );
}

/** Editor for the current selection. */
const STYLE_FLAGS = ["bold", "italic", "underline", "strikethrough"] as const;

/** What the selected boxes' paragraphs with text are listed as: one style, none (""), or `mixed`. */
function boxListState(sel: Markup[]): ListStyle | "" | "mixed" {
  const seen = new Set<string>();
  for (const m of sel) {
    const paras = (m.text ?? "").split("\n");
    const lists = paragraphLists(m);
    lists.forEach((l, i) => {
      if (paras[i] || l) seen.add(l ?? "");
    });
  }
  if (seen.size === 0) return "";
  return seen.size === 1 ? ([...seen][0] as ListStyle | "") : "mixed";
}

function SelectionView({ sel, docId }: { sel: Markup[]; docId: string }) {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === docId))!;
  const selection = useDocStore((s) => s.selection);
  const updateMarkups = useDocStore((s) => s.updateMarkups);
  const prefs = useAppStore((s) => s.preferences);
  const setPreferences = useAppStore((s) => s.setPreferences);
  const pinToolDefault = useAppStore((s) => s.pinToolDefault);
  const setStatus = useAppStore((s) => s.setStatus);

  const first = sel[0];
  const mixedType = sel.some((m) => m.type !== first.type);
  const wholeGroup = selectedWholeGroup(doc.markups, selection);
  const subGroup = sel.length === 1 ? selectedGroupSubMember(doc.markups, selection) : null;
  const subtitle = wholeGroup
    ? `Group (${sel.length} markups)`
    : subGroup
      ? `${first.type} (${first.label || first.id.slice(0, 8)}) · group ${subGroup.index + 1}/${subGroup.members.length}`
      : sel.length === 1
        ? `${first.type} (${first.label || first.id.slice(0, 8)})`
        : `${sel.length} markups selected`;
  const caps = capsFor(first.type, first.type === "stamp" && !!first.imageData);
  const paraEdit = useParaEdit();
  const ends = lineEndings(first);
  const dragBeforeRef = useRef<Markup[] | null>(null);
  const apply = (patch: Partial<Markup>, withUndo = true) =>
    updateMarkups(doc.id, selection, (m) => {
      const next = { ...m, ...patch };
      // a style given to the whole box applies to all of its text: part of it
      // set otherwise would leave the button saying one thing and the text another
      const keys = STYLE_FLAGS.filter((k) => k in patch);
      if (keys.length && m.runs) next.runs = runsWithout(m, keys);
      // Choosing a shape brings the box to its proportions — a circle drawn in
      // a wide box would leave half the box empty but still selectable. It
      // keeps the box's width and stays centred where the box was.
      const a = "boxShape" in patch && m.type === "textbox" && m.points.length ? shapeAspect(patch.boxShape) : null;
      if (!a) return next;
      const w = m.width ?? 120;
      const h = m.height ?? 40;
      const nh = w * a;
      return { ...next, height: nh, points: [{ x: m.points[0].x, y: m.points[0].y + (h - nh) / 2 }] };
    }, withUndo);

  const colorDrag = (makePatch: (hex: string) => Partial<ToolDefaults>): ColorDragHooks => ({
    start: () => {
      const d = useDocStore.getState().docs.find((x) => x.id === doc.id);
      dragBeforeRef.current = d ? d.markups : null;
    },
    move: (hex) => apply(makePatch(hex) as Partial<Markup>, false),
    end: (hex) => {
      apply(makePatch(hex) as Partial<Markup>, false);
      if (dragBeforeRef.current) {
        useDocStore.getState().commitGesture(doc.id, dragBeforeRef.current);
        dragBeforeRef.current = null;
      }
    },
  });

  const statusSets = prefs.statusSets?.length ? prefs.statusSets : DEFAULT_STATUS_SETS;
  const colDefs = resolveCustomColumns(doc.customColumns, doc.customColumnDefs);
  const spaceName = spaceForMarkup(first, allSpacesOf(doc.spaces, doc.markups));
  const ds = useDocStore.getState();

  return (
    <div className="properties">
      <div className="panel-subtitle">{subtitle}</div>
      {sel.length >= 2 && (
        <Row label="Arrange" group>
          <span className="prop-inline" style={{ flexWrap: "wrap", gap: 3 }}>
            <button className="mini-btn" title="Align Left" onClick={() => ds.alignSelection("left")}>⇤</button>
            <button className="mini-btn" title="Align Center" onClick={() => ds.alignSelection("center")}>⇹</button>
            <button className="mini-btn" title="Align Right" onClick={() => ds.alignSelection("right")}>⇥</button>
            <button className="mini-btn" title="Align Top" onClick={() => ds.alignSelection("top")}>⤒</button>
            <button className="mini-btn" title="Align Middle" onClick={() => ds.alignSelection("middle")}>⇕</button>
            <button className="mini-btn" title="Align Bottom" onClick={() => ds.alignSelection("bottom")}>⤓</button>
            {sel.length >= 3 && (
              <>
                <button className="mini-btn" title="Distribute Horizontally" onClick={() => ds.distributeSelection("horizontal")}>Dist H</button>
                <button className="mini-btn" title="Distribute Vertically" onClick={() => ds.distributeSelection("vertical")}>Dist V</button>
              </>
            )}
            <button className="mini-btn" title="Match Width" onClick={() => ds.matchSelectionSize("width")}>=W</button>
            <button className="mini-btn" title="Match Height" onClick={() => ds.matchSelectionSize("height")}>=H</button>
          </span>
        </Row>
      )}
      <Row label="Subject"><input value={first.subject} onChange={(e) => apply({ subject: e.target.value })} /></Row>
      <Row label="Author"><input value={first.author} onChange={(e) => apply({ author: e.target.value })} /></Row>
      <Row label="Status">
        <select
          value={first.status}
          onChange={(e) => {
            const st = e.target.value as MarkupStatus;
            updateMarkups(doc.id, selection, (m) => ({
              ...m,
              status: st,
              statusHistory: [...(m.statusHistory ?? []), { status: st, author: prefs.author, timestamp: Date.now() }],
            }));
          }}
        >
          <option value="">(none)</option>
          {statusSets.map((set) => (
            <optgroup key={set.id} label={set.name}>
              {set.statuses.map((s) => (
                <option key={`${set.id}:${s.name}`} value={s.name}>{s.name}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </Row>
      <Row label="Layer">
        <select value={first.layer} onChange={(e) => apply({ layer: e.target.value })}>
          {doc.layers.map((l) => (
            <option key={l.name} value={l.name}>{l.name}</option>
          ))}
        </select>
      </Row>
      {spaceName && <div className="prop-static">Space: <b>{spaceName}</b></div>}
      <AppearanceRows
        caps={caps}
        v={{ ...first, fillColor: first.fillColor ?? "", fillOpacity: fillAlpha(first), lineStart: ends.start, lineEnd: ends.end, endingFill: first.endingFill, calloutBoxed: first.calloutBoxed, textMargin: first.textMargin, boxShape: first.boxShape, leaderWidth: first.leaderWidth }}
        apply={(patch) => apply(patch as Partial<Markup>)}
        colorDrag={colorDrag}
        textStyle={paraEdit.active && sel.length === 1 ? { current: paraEdit.style, toggle: paraEdit.toggle } : undefined}
        textCase={
          paraEdit.active && sel.length === 1
            ? { apply: paraEdit.changeCase, live: true }
            : { apply: (c) => changeSelectionCase(c, selection), live: false }
        }
        list={
          paraEdit.active && sel.length === 1
            ? { current: paraEdit.list, set: paraEdit.setList, live: true }
            : {
                current: boxListState(sel),
                // the whole box: every paragraph with text in it
                set: (l) => apply({ listStyle: l || undefined, paraLists: undefined }),
                live: false,
              }
        }
      />
      {caps.depth && (
        <Row label={first.type === "measure-volume" ? `Depth (${depthUnit(prefs)})` : `Wall Ht (${depthUnit(prefs)})`}>
          <NumberField min={0} step={0.5} value={first.depth ?? 0} onChange={(n) => apply({ depth: n })} />
        </Row>
      )}
      {["measure-length", "measure-polylength", "measure-area", "measure-perimeter", "measure-volume", "dynamic-fill"].includes(first.type) && (
        <>
          <Row label="Slope / Pitch">
            <div style={{ display: "flex", gap: 4 }}>
              <NumberField min={0} max={89} step={0.5} value={first.slope ?? 0} onChange={(n) => apply({ slope: n || undefined })} />
              <select
                value={first.slopeMode ?? "percent"}
                onChange={(e) => apply({ slopeMode: e.target.value as SlopeMode })}
                style={{ width: 78 }}
              >
                <option value="percent">%</option>
                <option value="rise-run">x:12</option>
                <option value="degrees">deg</option>
              </select>
            </div>
          </Row>
          <Row label="Segment labels">
            <input type="checkbox" checked={!!first.showSegments} onChange={(e) => apply({ showSegments: e.target.checked })} />
          </Row>
        </>
      )}
      {first.type === "stamp" && (
        <>
          <Row label="Blend mode">
            <select
              value={first.blendMode ?? "normal"}
              onChange={(e) => apply({ blendMode: e.target.value === "normal" ? undefined : e.target.value })}
            >
              <option value="normal">Normal</option>
              <option value="multiply">Multiply</option>
              <option value="darken">Darken</option>
            </select>
          </Row>
          {sel.length === 1 && (
            <Row label="Stamp" group>
              <span className="prop-inline">
                <button
                  type="button"
                  className="mini-btn"
                  title="Open this stamp in the visual Stamp Editor (Bluebeam-style Modify)"
                  onClick={() => void modifyPlacedStamp(first)}
                >
                  ✎ Modify…
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  title="Export this stamp as a standalone .pdf stamp file"
                  onClick={() => {
                    const ap = useAppStore.getState();
                    const found = allStampTemplates(ap.customStamps).find(
                      (t) => t.id === first.stampTemplateId || t.name === first.stampName,
                    );
                    if (found) {
                      void exportStampAsPdf(found, prefs).then((p) => p && ap.setStatus(`Exported stamp PDF to ${p}`));
                    } else {
                      void modifyPlacedStamp(first);
                    }
                  }}
                >
                  Export .pdf
                </button>
              </span>
            </Row>
          )}
        </>
      )}
      {first.type === "measure-count" && (
        <Row label="Count symbol">
          <select value={first.countSymbol ?? "circle"} onChange={(e) => apply({ countSymbol: e.target.value as CountSymbol })}>
            <option value="circle">Circle</option>
            <option value="check">Checkmark</option>
            <option value="square">Square</option>
            <option value="triangle">Triangle</option>
            <option value="diamond">Diamond</option>
            <option value="star">Star</option>
            <option value="cross">Cross</option>
          </select>
        </Row>
      )}
      {first.type === "redact" && (
        <>
          <Row label="Overlay text">
            <input
              value={first.redaction?.overlayText ?? first.text ?? "REDACTED"}
              onChange={(e) => apply({ text: e.target.value, redaction: { ...(first.redaction ?? {}), overlayText: e.target.value } })}
            />
          </Row>
          <Row label="Exemption">
            <input
              placeholder="e.g. (b)(6)"
              value={first.redaction?.exemptionCode ?? ""}
              onChange={(e) => apply({ redaction: { ...(first.redaction ?? {}), exemptionCode: e.target.value || undefined } })}
            />
          </Row>
        </>
      )}
      {first.type === "legend" && (
        <>
          <Row label="Legend title">
            <input
              value={first.legendConfig?.title ?? first.text ?? "Markup Legend"}
              onChange={(e) =>
                apply({
                  text: e.target.value,
                  legendConfig: { scope: first.legendConfig?.scope ?? "page", ...(first.legendConfig ?? {}), title: e.target.value },
                })
              }
            />
          </Row>
          <Row label="Legend scope">
            <select
              value={first.legendConfig?.scope ?? "page"}
              onChange={(e) =>
                apply({
                  legendConfig: { ...(first.legendConfig ?? {}), scope: e.target.value as "page" | "document" },
                })
              }
            >
              <option value="page">Current page</option>
              <option value="document">Whole document</option>
            </select>
          </Row>
        </>
      )}
      {first.type === "measure-angle" && (
        <Row label="Angle unit">
          <select value={prefs.angleUnit} onChange={(e) => setPreferences({ angleUnit: e.target.value as "deg" | "rad" })}>
            <option value="deg">degrees</option>
            <option value="rad">radians</option>
          </select>
        </Row>
      )}
      {first.type === "flag" && (
        <>
          <Row label="Flag title">
            <input
              value={first.text ?? ""}
              onChange={(e) => apply({ text: e.target.value })}
            />
          </Row>
          <Row label="Direction" group>
            <span className="prop-inline">
              {(["right", "left"] as FlagDirection[]).map((dir) => {
                const active = (first.flagDirection ?? "right") === dir;
                return (
                  <button
                    key={dir}
                    className={`mini-btn ${active ? "active" : ""}`}
                    onClick={() => {
                      if (active) return;
                      updateMarkups(doc.id, selection, (m) => {
                        if (m.type !== "flag") return m;
                        const { w } = flagBoxSize(m);
                        const dx = dir === "left" ? -(w - 2) : w - 2;
                        return {
                          ...m,
                          flagDirection: dir,
                          points: m.points.map((pt) => ({ x: pt.x + dx, y: pt.y })),
                        };
                      });
                    }}
                  >
                    {dir === "right" ? "Right →" : "← Left"}
                  </button>
                );
              })}
            </span>
          </Row>
          <Row label="Flags" group>
            <button
              className="mini-btn"
              onClick={() => {
                useAppStore.getState().setSelectedFlagId(first.id);
                useAppStore.getState().openDialog("flagProperties", { flagId: first.id });
              }}
            >
              Flag Properties…
            </button>
          </Row>
        </>
      )}
      <Row label="Locked"><input type="checkbox" checked={first.locked} onChange={(e) => apply({ locked: e.target.checked })} /></Row>
      {first.label && <div className="prop-static">Label: <b>{first.label}</b></div>}
      {first.type.startsWith("measure-") || first.type === "dimension" || first.type === "dynamic-fill" ? (
        <div className="prop-static">Measurement: <b>{measurementLabel(first, doc.calibrations, prefs)}</b></div>
      ) : null}
      {!mixedType && first.type === "dimension" && (
        <Row label="Dim Text">
          <input
            type="text"
            value={first.text ?? ""}
            placeholder="Auto (measured)"
            title="Overwrite the displayed dimension text without resizing the line. Leave blank to show the measured value."
            onChange={(e) => apply({ text: e.target.value })}
          />
        </Row>
      )}
      {(first.replies?.length || first.captures?.length) ? (
        <div className="prop-static">
          💬 {first.replies?.length ?? 0} replies · 📷 {first.captures?.length ?? 0} site photos
        </div>
      ) : null}
      {colDefs.map((cd) => (
        <Row key={cd.id} label={cd.type === "formula" ? `ƒ ${cd.name}` : cd.name}>
          {cd.type === "formula" ? (
            <span style={{ fontFamily: "monospace", fontWeight: 600 }}>
              {formatCustomColumnValue(first, cd, colDefs, doc.calibrations, prefs)}
            </span>
          ) : cd.type === "checkbox" ? (
            <input
              type="checkbox"
              checked={first.custom[cd.name] === "true" || first.custom[cd.name] === "1"}
              onChange={(e) => apply({ custom: { ...first.custom, [cd.name]: e.target.checked ? "true" : "false" } })}
            />
          ) : cd.type === "choice" && cd.choices?.length ? (
            <select
              value={first.custom[cd.name] ?? ""}
              onChange={(e) => apply({ custom: { ...first.custom, [cd.name]: e.target.value } })}
            >
              <option value="">(none)</option>
              {cd.choices.map((ch) => (
                <option key={ch.label} value={ch.label}>{ch.label}</option>
              ))}
            </select>
          ) : (
            <input
              type={cd.type === "date" ? "date" : cd.type === "number" || cd.type === "currency" ? "number" : "text"}
              step="any"
              value={first.custom[cd.name] ?? ""}
              onChange={(e) => apply({ custom: { ...first.custom, [cd.name]: e.target.value } })}
            />
          )}
        </Row>
      ))}
      <ColorProcessSection docId={doc.id} sel={sel} />
      <button
        className="mini-btn"
        style={{ marginTop: 8 }}
        disabled={mixedType}
        title={mixedType ? "Select markups of a single type" : `New ${first.type} markups will look like this one`}
        onClick={() => {
          pinToolDefault(first.type, toolDefaultsFromMarkup(first));
          setStatus(`New ${first.type} markups will use this style`);
        }}
      >
        Set as default {mixedType ? "style" : `${first.type} style`}
      </button>
      <button
        className="mini-btn"
        style={{ marginTop: 4 }}
        onClick={() => useAppStore.getState().openDialog("customColumns")}
      >
        Manage Custom Columns…
      </button>
    </div>
  );
}

/**
 * Properties for whatever is in focus: the selected markup(s) when there is a
 * selection, otherwise the armed tool's defaults — so the panel always reflects
 * what you are about to draw.
 */
export function PropertiesPanel() {
  const doc = useDocStore(
    useShallow((s) => {
      const d = s.docs.find((x) => x.id === s.activeId);
      return d ? { id: d.id, markups: d.markups } : null;
    }),
  );
  const selection = useDocStore((s) => s.selection);
  const tool = useAppStore((s) => s.tool);
  const matchSource = useAppStore((s) => s.matchSource);
  const setMatchSource = useAppStore((s) => s.setMatchSource);

  if (!doc) return <div className="panel-empty">No document open</div>;
  const sel = doc.markups.filter((m) => selection.includes(m.id));
  // Keyed by what is being edited, so a new selection gets fresh fields. Kept
  // across it, a field still holding the old markup's half-typed number applied
  // it to the markup just clicked as the focus left.
  if (sel.length > 0) return <SelectionView key={`${doc.id}:${selection.join(",")}`} sel={sel} docId={doc.id} />;
  if (tool === "match-props") {
    if (!matchSource) {
      return <div className="panel-empty">Format Painter — click a markup on the page to pick up its formatting, then click others to apply it.</div>;
    }
    const v = { ...DEFAULT_TOOL_PROPS, ...matchSource };
    const allCaps: Caps = {
      stroke: true,
      fill: true,
      hatch: true,
      lineWork: true,
      endings: true,
      callout: false,
      boxed: true,
      shape: true,
      font: true,
      textFormat: true,
      textCase: false,
      depth: false,
    };
    return (
      <div className="properties">
        <div className="panel-subtitle">Format Painter — properties to apply</div>
        <AppearanceRows
          caps={allCaps}
          v={v}
          apply={(patch) => setMatchSource(appearanceOf({ ...v, ...patch }))}
        />
        <div className="prop-static">Click any markup on the page to apply these properties. Alt+click picks up another markup; Esc exits.</div>
      </div>
    );
  }
  if (NON_DRAWING.includes(tool)) {
    return <div className="panel-empty">Select a markup to edit it, or pick a drawing tool to set its style.</div>;
  }
  return <ToolDefaultsView key={tool} tool={tool as MarkupType} />;
}
