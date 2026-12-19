/**
 * AEC-style Scripting / Macro Parser & Runner.
 *
 * Parses one command per line (ignoring blank lines and `#` / `//` comments):
 *   ColorProcess("grayscale")
 *   RotatePages(90)
 *   Stamp("FOR REVIEW")
 *   Flatten()
 *   Unflatten()
 *   ReduceFileSize()
 *   ApplyRedactions()
 *   ExportSummary("csv")   // csv | xml | json | xlsx
 *   SetStatus("Approved")
 *   LockAll()
 *   UnlockAll()
 *
 * Safe declarative interpreter — never executes arbitrary JavaScript.
 */
export interface MacroCommand {
  line: number;
  name: string;
  args: (string | number | boolean)[];
}

export interface MacroParseResult {
  commands: MacroCommand[];
  errors: string[];
}

export interface MacroPreset {
  id: string;
  name: string;
  script: string;
}

export const BUILTIN_MACROS: MacroPreset[] = [
  {
    id: "macro-issue-review",
    name: "Prepare for Review (Grayscale + Stamp + Export CSV)",
    script: `# Standard review issue macro\nColorProcess("grayscale")\nStamp("FOR REVIEW — &[Date]")\nExportSummary("csv")`,
  },
  {
    id: "macro-final-issue",
    name: "Final Archival Issue (Apply Redactions + Flatten + Optimize)",
    script: `# Scrub redactions, flatten markups, and reduce file size\nApplyRedactions()\nFlatten()\nReduceFileSize()`,
  },
  {
    id: "macro-approve-lock",
    name: "Approve & Lock All Markups",
    script: `SetStatus("Approved")\nLockAll()`,
  },
];

const KNOWN_COMMANDS = new Set([
  "colorprocess",
  "rotatepages",
  "stamp",
  "flatten",
  "unflatten",
  "reducefilesize",
  "applyredactions",
  "exportsummary",
  "setstatus",
  "lockall",
  "unlockall",
  "headerfooter",
]);

export function parseMacroScript(script: string): MacroParseResult {
  const commands: MacroCommand[] = [];
  const errors: string[] = [];
  const lines = script.split(/\r?\n/);

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return;
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)\s*;?$/);
    if (!m) {
      errors.push(`Line ${lineNo}: invalid syntax "${trimmed}" (expected Command(arg1, ...))`);
      return;
    }
    const name = m[1];
    if (!KNOWN_COMMANDS.has(name.toLowerCase())) {
      errors.push(`Line ${lineNo}: unknown command "${name}"`);
      return;
    }
    const argStr = m[2].trim();
    const args: (string | number | boolean)[] = [];
    if (argStr.length > 0) {
      // Split comma-separated args respecting quoted strings
      let cur = "";
      let quote: string | null = null;
      for (let i = 0; i < argStr.length; i++) {
        const ch = argStr[i];
        if (quote) {
          if (ch === "\\" && i + 1 < argStr.length) {
            cur += argStr[++i];
          } else if (ch === quote) {
            quote = null;
          } else {
            cur += ch;
          }
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ",") {
          args.push(parseScalar(cur.trim()));
          cur = "";
        } else {
          cur += ch;
        }
      }
      if (quote) {
        errors.push(`Line ${lineNo}: unterminated string literal`);
        return;
      }
      args.push(parseScalar(cur.trim()));
    }
    commands.push({ line: lineNo, name: name.toLowerCase(), args });
  });

  return { commands, errors };
}

function parseScalar(s: string): string | number | boolean {
  if (s.toLowerCase() === "true") return true;
  if (s.toLowerCase() === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}
