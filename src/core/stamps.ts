/**
 * Dynamic & Image Stamps:
 * - Expands AEC-style dynamic tokens (`&[Date]`, `&[Time]`, `&[User]`,
 *   `&[File]`, `&[Page]`, `&[Pages]`) and detects interactive prompt tokens
 *   (`&[Prompt:Approved By]`) so placement prompts the user for values.
 * - Supports reusable Text, Dynamic, and Image/PDF stamps persisted in settings.
 */
import { askText } from "./ask";

export interface StampTemplate {
  id: string;
  name: string;
  kind: "text" | "dynamic" | "image" | "pdf";
  /** Text template (supports `&[Date]`, `&[User]`, `&[File]`, `&[Page]`, `&[Prompt:Label]`). */
  text?: string;
  /** Data URL for PNG/JPEG/WebP image stamps or single-page external AEC PDF stamps (`data:application/pdf;base64,...`). */
  imageData?: string;
  color: string;
  width?: number;
  height?: number;
}

export const BUILTIN_STAMPS: StampTemplate[] = [
  { id: "st-approved", name: "APPROVED", kind: "text", text: "APPROVED", color: "#16a34a" },
  { id: "st-rejected", name: "REJECTED", kind: "text", text: "REJECTED", color: "#dc2626" },
  { id: "st-draft", name: "DRAFT", kind: "text", text: "DRAFT", color: "#64748b" },
  { id: "st-for-review", name: "FOR REVIEW", kind: "text", text: "FOR REVIEW", color: "#d97706" },
  { id: "st-confidential", name: "CONFIDENTIAL", kind: "text", text: "CONFIDENTIAL", color: "#b91c1c" },
  { id: "st-superseded", name: "SUPERSEDED", kind: "text", text: "SUPERSEDED", color: "#dc2626" },
  { id: "st-void", name: "VOID", kind: "text", text: "VOID", color: "#991b1b" },
  {
    id: "st-dyn-reviewed",
    name: "Reviewed (Dynamic Date & User)",
    kind: "dynamic",
    text: "REVIEWED — &[User] — &[Date]",
    color: "#1d4ed8",
  },
  {
    id: "st-dyn-approved",
    name: "Approved (Interactive Prompt)",
    kind: "dynamic",
    text: "APPROVED BY &[Prompt:Reviewer Name] ON &[Date] (p.&[Page]/&[Pages])",
    color: "#15803d",
  },
  {
    id: "st-dyn-received",
    name: "Received (File & Timestamp)",
    kind: "dynamic",
    text: "RECEIVED &[Date] &[Time] — &[File]",
    color: "#7c3aed",
  },
];

export interface StampContext {
  user: string;
  fileName: string;
  page: number; // 1-based
  totalPages: number;
  now?: Date;
}

/** Pure synchronous token expansion (without prompts). */
export function expandStampTokens(template: string, ctx: StampContext, promptValues?: Record<string, string>): string {
  const d = ctx.now ?? new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  let out = template
    .replace(/&\[Date\]/gi, dateStr)
    .replace(/&\[Time\]/gi, timeStr)
    .replace(/&\[User\]/gi, ctx.user || "User")
    .replace(/&\[File\]/gi, ctx.fileName || "Document.pdf")
    .replace(/&\[Page\]/gi, String(ctx.page))
    .replace(/&\[Pages\]/gi, String(ctx.totalPages));
  if (promptValues) {
    out = out.replace(/&\[Prompt:([^\]]+)\]/gi, (_, label: string) => promptValues[label.trim()] ?? "");
  }
  return out;
}

/** Extract all unique `&[Prompt:...]` field names from a dynamic stamp template. */
export function extractStampPrompts(template: string): string[] {
  const out: string[] = [];
  const re = /&\[Prompt:([^\]]+)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(template)) !== null) {
    const k = m[1].trim();
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

/** Resolve all dynamic tokens and interactively prompt for any `&[Prompt:...]` fields. */
export async function resolveDynamicStamp(template: string, ctx: StampContext): Promise<string | null> {
  const prompts = extractStampPrompts(template);
  const values: Record<string, string> = {};
  for (const label of prompts) {
    const ans = await askText({
      title: "Dynamic Stamp",
      message: `Enter value for "${label}":`,
      initial: label.toLowerCase().includes("name") ? ctx.user : "",
      confirmLabel: "Place Stamp",
    });
    if (ans === null) return null;
    values[label] = ans;
  }
  return expandStampTokens(template, ctx, values);
}
