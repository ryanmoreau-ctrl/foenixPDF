/**
 * Quantity Takeoff Engine:
 * - Typed custom columns (text, number, currency, date, checkbox, choice, formula)
 * - Safe recursive-descent Formula evaluator (NO eval/Function!) supporting:
 *     - Built-in variables: Length, Area, Volume, WallArea, Count, Depth, Slope, Measurement, PageArea
 *     - References to other custom columns by name (plain identifier or [Column Name])
 *     - Arithmetic (+ - * / ^), comparisons (= != < <= > >=), unary minus
 *     - Functions: IF(cond, a, b), ROUND(x, dp), CEIL(x), FLOOR(x), ABS(x), MIN(a,b,...), MAX(a,b,...)
 * - Group Subtotals & Grand Totals across Length, Area, Volume, WallArea, Count & numeric/currency/formula columns!
 */
import type { Calibration, CustomColumnDef, Markup, Preferences } from "../types";
import { computeMeasurement, formatArea, formatLength, formatVolume, fromInches } from "./measure";
import { enclosesArea, outlineArea } from "./geometry";

/** Normalize legacy plain `string[]` custom columns into typed `CustomColumnDef[]`. */
export function resolveCustomColumns(
  legacyNames: string[],
  defs?: CustomColumnDef[],
): CustomColumnDef[] {
  const out: CustomColumnDef[] = [...(defs ?? [])];
  const have = new Set(out.map((c) => c.name));
  for (const name of legacyNames) {
    if (!have.has(name)) {
      out.push({ id: `col-${name}`, name, type: "text" });
      have.add(name);
    }
  }
  return out;
}

/** Unit-converted numeric takeoff quantities for one markup in the user's active units. */
export interface MarkupQuantities {
  count: number;
  lengthIn: number;
  areaSqIn: number;
  volumeCuIn: number;
  wallAreaSqIn: number;
  /** Length converted to `prefs.defaultUnit`. */
  length: number;
  /** Area converted to `prefs.areaUnit`. */
  area: number;
  /** Volume converted to `prefs.volumeUnit`. */
  volume: number;
  /** Wall area converted to `prefs.areaUnit`. */
  wallArea: number;
  /** Primary numeric measurement in active unit (for formulas referencing `Measurement`). */
  measurement: number;
}

const SQ_IN_PER: Record<string, number> = {
  mm2: (1 / 25.4) ** 2,
  cm2: (10 / 25.4) ** 2,
  m2: (1000 / 25.4) ** 2,
  ha: (1000 / 25.4) ** 2 * 10000,
  in2: 1,
  ft2: 144,
  yd2: 1296,
  acre: 6272640,
};

const CU_IN_PER: Record<string, number> = {
  mm3: (1 / 25.4) ** 3,
  cm3: (10 / 25.4) ** 3,
  m3: (1000 / 25.4) ** 3,
  l: (100 / 25.4) ** 3,
  in3: 1,
  ft3: 1728,
  yd3: 46656,
};

export function markupQuantities(m: Markup, cals: Calibration[], prefs: Preferences): MarkupQuantities {
  const r = computeMeasurement(m, cals, prefs);
  let count = 0;
  let lengthIn = 0;
  let areaSqIn = 0;
  let volumeCuIn = 0;
  let wallAreaSqIn = 0;

  if (r) {
    switch (r.kind) {
      case "count":
        count = r.value;
        break;
      case "length":
      case "radius":
        lengthIn = r.value;
        wallAreaSqIn = r.wallAreaSqInches ?? 0;
        break;
      case "area":
        areaSqIn = r.value;
        lengthIn = r.perimeterInches ?? 0;
        wallAreaSqIn = r.wallAreaSqInches ?? 0;
        break;
      case "volume":
        volumeCuIn = r.value;
        areaSqIn = r.areaSqInches ?? 0;
        lengthIn = r.perimeterInches ?? 0;
        wallAreaSqIn = r.wallAreaSqInches ?? 0;
        break;
    }
  }

  const lenUnit = prefs.defaultUnit === "ft-in" ? "ft" : prefs.defaultUnit;
  const length = fromInches(lengthIn, lenUnit);
  const area = areaSqIn / (SQ_IN_PER[prefs.areaUnit] ?? SQ_IN_PER.m2);
  const volume = volumeCuIn / (CU_IN_PER[prefs.volumeUnit] ?? CU_IN_PER.m3);
  const wallArea = wallAreaSqIn / (SQ_IN_PER[prefs.areaUnit] ?? SQ_IN_PER.m2);

  const measurement =
    r?.kind === "area"
      ? area
      : r?.kind === "volume"
        ? volume
        : r?.kind === "count"
          ? count
          : r?.kind === "angle"
            ? r.value
            : length;

  return { count, lengthIn, areaSqIn, volumeCuIn, wallAreaSqIn, length, area, volume, wallArea, measurement };
}

// ---------------- Safe Recursive-Descent Formula Evaluator ----------------

type Tok =
  | { k: "num"; v: number }
  | { k: "id"; v: string }
  | { k: "op"; v: string }
  | { k: "lp" }
  | { k: "rp" }
  | { k: "comma" };

function tokenize(expr: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[0-9.]/.test(expr[j])) j++;
      const n = parseFloat(expr.slice(i, j));
      out.push({ k: "num", v: Number.isFinite(n) ? n : 0 });
      i = j;
      continue;
    }
    if (ch === "[") {
      const end = expr.indexOf("]", i + 1);
      if (end > i) {
        out.push({ k: "id", v: expr.slice(i + 1, end).trim() });
        i = end + 1;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[A-Za-z0-9_ ]/.test(expr[j])) {
        // stop before an operator or paren; allow single spaces inside identifier only if followed by word
        if (expr[j] === " ") {
          if (j + 1 < expr.length && /[A-Za-z0-9_]/.test(expr[j + 1])) {
            j++;
            continue;
          }
          break;
        }
        j++;
      }
      out.push({ k: "id", v: expr.slice(i, j).trim() });
      i = j;
      continue;
    }
    if (ch === "(") {
      out.push({ k: "lp" });
      i++;
      continue;
    }
    if (ch === ")") {
      out.push({ k: "rp" });
      i++;
      continue;
    }
    if (ch === ",") {
      out.push({ k: "comma" });
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (["<=", ">=", "!=", "=="].includes(two)) {
      out.push({ k: "op", v: two });
      i += 2;
      continue;
    }
    if ("+-*/^=<>".includes(ch)) {
      out.push({ k: "op", v: ch });
      i++;
      continue;
    }
    i++;
  }
  return out;
}

/**
 * Safely evaluate a numeric takeoff formula with variable lookup `vars`
 * (case-insensitive). Returns `NaN` if invalid.
 */
export function evaluateFormula(expr: string, vars: Record<string, number>): number {
  const toks = tokenize(expr);
  if (toks.length === 0) return NaN;
  const lowerVars: Record<string, number> = {};
  for (const [k, v] of Object.entries(vars)) lowerVars[k.toLowerCase()] = v;

  let pos = 0;
  const peek = () => toks[pos];
  const eat = () => toks[pos++];

  function parseCmp(): number {
    let left = parseAdd();
    while (peek()?.k === "op" && ["=", "==", "!=", "<", "<=", ">", ">="].includes((peek() as { k: "op"; v: string }).v)) {
      const op = (eat() as { k: "op"; v: string }).v;
      const right = parseAdd();
      switch (op) {
        case "=":
        case "==":
          left = Math.abs(left - right) < 1e-9 ? 1 : 0;
          break;
        case "!=":
          left = Math.abs(left - right) >= 1e-9 ? 1 : 0;
          break;
        case "<":
          left = left < right ? 1 : 0;
          break;
        case "<=":
          left = left <= right ? 1 : 0;
          break;
        case ">":
          left = left > right ? 1 : 0;
          break;
        case ">=":
          left = left >= right ? 1 : 0;
          break;
      }
    }
    return left;
  }

  function parseAdd(): number {
    let left = parseMul();
    while (peek()?.k === "op" && ((peek() as { k: "op"; v: string }).v === "+" || (peek() as { k: "op"; v: string }).v === "-")) {
      const op = (eat() as { k: "op"; v: string }).v;
      const right = parseMul();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  function parseMul(): number {
    let left = parsePow();
    while (peek()?.k === "op" && ((peek() as { k: "op"; v: string }).v === "*" || (peek() as { k: "op"; v: string }).v === "/")) {
      const op = (eat() as { k: "op"; v: string }).v;
      const right = parsePow();
      left = op === "*" ? left * right : right === 0 ? 0 : left / right;
    }
    return left;
  }

  function parsePow(): number {
    let left = parseUnary();
    if (peek()?.k === "op" && (peek() as { k: "op"; v: string }).v === "^") {
      eat();
      const right = parsePow();
      left = Math.pow(left, right);
    }
    return left;
  }

  function parseUnary(): number {
    if (peek()?.k === "op" && (peek() as { k: "op"; v: string }).v === "-") {
      eat();
      return -parseUnary();
    }
    if (peek()?.k === "op" && (peek() as { k: "op"; v: string }).v === "+") {
      eat();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const t = peek();
    if (!t) return NaN;
    if (t.k === "num") {
      eat();
      return t.v;
    }
    if (t.k === "lp") {
      eat();
      const v = parseCmp();
      if (peek()?.k === "rp") eat();
      return v;
    }
    if (t.k === "id") {
      eat();
      const name = t.v.toLowerCase();
      if (peek()?.k === "lp") {
        eat();
        const args: number[] = [];
        if (peek()?.k !== "rp") {
          args.push(parseCmp());
          while (peek()?.k === "comma") {
            eat();
            args.push(parseCmp());
          }
        }
        if (peek()?.k === "rp") eat();
        switch (name) {
          case "if":
            return (args[0] ?? 0) !== 0 ? (args[1] ?? 0) : (args[2] ?? 0);
          case "round": {
            const p = Math.pow(10, Math.round(args[1] ?? 0));
            return Math.round((args[0] ?? 0) * p) / p;
          }
          case "ceil":
            return Math.ceil(args[0] ?? 0);
          case "floor":
            return Math.floor(args[0] ?? 0);
          case "abs":
            return Math.abs(args[0] ?? 0);
          case "sqrt":
            return Math.sqrt(Math.max(0, args[0] ?? 0));
          case "min":
            return args.length ? Math.min(...args) : 0;
          case "max":
            return args.length ? Math.max(...args) : 0;
          default:
            return NaN;
        }
      }
      return lowerVars[name] ?? 0;
    }
    return NaN;
  }

  const res = parseCmp();
  return Number.isFinite(res) ? res : NaN;
}

/** Resolve the numeric value of a custom column on `m` (if numeric, currency, choice-with-value, checkbox, or formula). */
export function customColumnNumeric(
  m: Markup,
  col: CustomColumnDef,
  allCols: CustomColumnDef[],
  cals: Calibration[],
  prefs: Preferences,
  depthGuard = 0,
): number | null {
  if (depthGuard > 6) return null;
  if (col.type === "formula") {
    if (!col.formula?.trim()) return null;
    const q = markupQuantities(m, cals, prefs);
    const vars: Record<string, number> = {
      measurement: q.measurement,
      length: q.length,
      area: q.area,
      volume: q.volume,
      wallarea: q.wallArea,
      count: q.count,
      depth: m.depth ?? 0,
      slope: m.slope ?? 0,
      pagearea: enclosesArea(m) ? outlineArea(m) : 0,
    };
    for (const other of allCols) {
      if (other.id === col.id) continue;
      const v = customColumnNumeric(m, other, allCols, cals, prefs, depthGuard + 1);
      if (v !== null) vars[other.name] = v;
    }
    const res = evaluateFormula(col.formula, vars);
    return Number.isFinite(res) ? res : null;
  }
  const raw = m.custom[col.name] ?? col.defaultValue ?? "";
  if (col.type === "checkbox") return raw === "true" || raw === "1" ? 1 : 0;
  if (col.type === "choice") {
    const ch = col.choices?.find((c) => c.label === raw);
    if (ch?.numericValue != null) return ch.numericValue;
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : null;
  }
  if (col.type === "number" || col.type === "currency") {
    const n = parseFloat(raw.replace(/[^0-9.\-]/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Formatted display string for a typed custom column cell. */
export function formatCustomColumnValue(
  m: Markup,
  col: CustomColumnDef,
  allCols: CustomColumnDef[],
  cals: Calibration[],
  prefs: Preferences,
): string {
  if (col.type === "formula") {
    const v = customColumnNumeric(m, col, allCols, cals, prefs);
    if (v === null) return "—";
    const dp = col.decimals ?? 2;
    return col.currencySymbol ? `${col.currencySymbol}${v.toFixed(dp)}` : v.toFixed(dp);
  }
  const raw = m.custom[col.name] ?? col.defaultValue ?? "";
  if (col.type === "checkbox") return raw === "true" || raw === "1" ? "☑" : "☐";
  if (col.type === "currency") {
    const n = parseFloat(raw.replace(/[^0-9.\-]/g, ""));
    if (!Number.isFinite(n)) return raw;
    return `${col.currencySymbol ?? "$"}${n.toFixed(col.decimals ?? 2)}`;
  }
  if (col.type === "number") {
    const n = parseFloat(raw);
    if (!Number.isFinite(n)) return raw;
    return n.toFixed(col.decimals ?? 2);
  }
  return raw;
}

export interface GroupTotals {
  rowCount: number;
  countTotal: number;
  lengthIn: number;
  areaSqIn: number;
  volumeCuIn: number;
  wallAreaSqIn: number;
  customTotals: Record<string, number>;
}

/** Aggregate takeoff subtotals / grand totals over a set of markups. */
export function computeTotals(
  markups: Markup[],
  cals: Calibration[],
  prefs: Preferences,
  customCols: CustomColumnDef[],
): GroupTotals {
  const out: GroupTotals = {
    rowCount: markups.length,
    countTotal: 0,
    lengthIn: 0,
    areaSqIn: 0,
    volumeCuIn: 0,
    wallAreaSqIn: 0,
    customTotals: {},
  };
  for (const m of markups) {
    const q = markupQuantities(m, cals, prefs);
    out.countTotal += q.count;
    out.lengthIn += q.lengthIn;
    out.areaSqIn += q.areaSqIn;
    out.volumeCuIn += q.volumeCuIn;
    out.wallAreaSqIn += q.wallAreaSqIn;
    for (const col of customCols) {
      if (col.includeInTotals === false) continue;
      if (!["number", "currency", "formula", "checkbox", "choice"].includes(col.type)) continue;
      const v = customColumnNumeric(m, col, customCols, cals, prefs);
      if (v !== null) {
        out.customTotals[col.name] = (out.customTotals[col.name] ?? 0) + v;
      }
    }
  }
  return out;
}

/** Convert a GroupTotals' raw inch/sq-in/cu-in totals into the user's active preference units (metric or imperial). */
export function totalsInActiveUnits(t: GroupTotals, prefs: Preferences): {
  length: number;
  area: number;
  volume: number;
  wallArea: number;
} {
  const lenUnit = prefs.defaultUnit === "ft-in" ? "ft" : prefs.defaultUnit;
  const areaDiv = SQ_IN_PER[prefs.areaUnit] ?? SQ_IN_PER.m2;
  const volDiv = CU_IN_PER[prefs.volumeUnit] ?? CU_IN_PER.m3;
  return {
    length: Number(fromInches(t.lengthIn, lenUnit).toFixed(4)),
    area: Number((t.areaSqIn / areaDiv).toFixed(4)),
    volume: Number((t.volumeCuIn / volDiv).toFixed(4)),
    wallArea: Number((t.wallAreaSqIn / areaDiv).toFixed(4)),
  };
}

/** Format a compact human-readable summary string of a GroupTotals object. */
export function formatTotalsSummary(t: GroupTotals, prefs: Preferences): string {
  const parts: string[] = [];
  if (t.countTotal > 0) parts.push(`Count: ${t.countTotal}`);
  if (t.lengthIn > 0.001) parts.push(`Length: ${formatLength(t.lengthIn, prefs)}`);
  if (t.areaSqIn > 0.001) parts.push(`Area: ${formatArea(t.areaSqIn, prefs)}`);
  if (t.volumeCuIn > 0.001) parts.push(`Vol: ${formatVolume(t.volumeCuIn, prefs)}`);
  if (t.wallAreaSqIn > 0.001) parts.push(`Wall: ${formatArea(t.wallAreaSqIn, prefs)}`);
  return parts.join(" · ");
}
