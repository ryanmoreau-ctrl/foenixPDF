/**
 * Dynamic Legends: computes live-updating summary rows for an on-sheet Legend
 * markup, grouped by Subject + Type + Color with live counts, lengths, areas,
 * and volumes. Updates automatically whenever markups change.
 */
import type { Calibration, Markup, Preferences } from "../types";
import { formatArea, formatLength, formatVolume } from "./measure";
import { markupQuantities } from "./takeoff";

export interface LegendSummaryRow {
  key: string;
  label: string;
  type: string;
  color: string;
  fillColor?: string;
  count: number;
  length: string;
  area: string;
  volume: string;
  wallArea: string;
  rawCount: number;
  rawLengthIn: number;
  rawAreaSqIn: number;
  rawVolumeCuIn: number;
}

/** Compute live rows for a Dynamic Legend markup from the document's markups. */
export function computeLegendRows(
  legend: Markup,
  allMarkups: Markup[],
  cals: Calibration[],
  prefs: Preferences,
): LegendSummaryRow[] {
  const cfg = legend.legendConfig ?? { scope: "page" as const };
  const subjectFilter = cfg.subjects && cfg.subjects.length > 0 ? new Set(cfg.subjects) : null;

  const filtered = allMarkups.filter((m) => {
    if (m.id === legend.id || m.type === "legend") return false;
    if (m.type === "space" && !subjectFilter) return false;
    if (cfg.scope === "page" && m.page !== legend.page) return false;
    if (subjectFilter && !subjectFilter.has(m.subject || m.type)) return false;
    return true;
  });

  const groups = new Map<
    string,
    { label: string; type: string; color: string; fillColor?: string; items: number; countSum: number; lenIn: number; areaSqIn: number; volCuIn: number; wallSqIn: number }
  >();

  for (const m of filtered) {
    const label = m.subject?.trim() || m.type;
    const key = `${label}::${m.type}::${m.color}`;
    let g = groups.get(key);
    if (!g) {
      g = { label, type: m.type, color: m.color, fillColor: m.fillColor, items: 0, countSum: 0, lenIn: 0, areaSqIn: 0, volCuIn: 0, wallSqIn: 0 };
      groups.set(key, g);
    }
    const q = markupQuantities(m, cals, prefs);
    g.items += 1;
    g.countSum += q.count > 0 ? q.count : 1;
    g.lenIn += q.lengthIn;
    g.areaSqIn += q.areaSqIn;
    g.volCuIn += q.volumeCuIn;
    g.wallSqIn += q.wallAreaSqIn;
  }

  return Array.from(groups.entries())
    .map(([key, g]) => ({
      key,
      label: g.label,
      type: g.type,
      color: g.color,
      fillColor: g.fillColor,
      count: g.countSum,
      length: g.lenIn > 0.001 ? formatLength(g.lenIn, prefs) : "",
      area: g.areaSqIn > 0.001 ? formatArea(g.areaSqIn, prefs) : "",
      volume: g.volCuIn > 0.001 ? formatVolume(g.volCuIn, prefs) : "",
      wallArea: g.wallSqIn > 0.001 ? formatArea(g.wallSqIn, prefs) : "",
      rawCount: g.countSum,
      rawLengthIn: g.lenIn,
      rawAreaSqIn: g.areaSqIn,
      rawVolumeCuIn: g.volCuIn,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
