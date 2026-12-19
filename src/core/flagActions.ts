/**
 * Runtime actions for ISO 32000 AEC-compatible **Flags** (Linked & Unlinked),
 * shared by the Flags sidebar panel, the built-in Flags toolbar, and menus.
 */
import { open as shellOpen } from "@tauri-apps/plugin-shell";
import { useAppStore } from "../store/appStore";
import { useDocStore, type OpenDoc } from "../store/docStore";
import type { PdfFlag } from "../types";
import { DEFAULT_FLAG_COLOR, listDocumentFlags, nextFlagTitle, type UnifiedFlag } from "./flags";
import { uid } from "./id";
import { drawnBBox, pointsBBox } from "./geometry";
import { allSpacesOf } from "./spaces";
import { isTauri } from "./commands";
import { openPath } from "./actions";
import { navigate } from "../components/Viewport";

/**
 * Resolve the active flag for toolbar / panel commands:
 * 1. Explicit `flagId` if passed.
 * 2. `appStore.selectedFlagId` if it still exists on the active document.
 * 3. Currently selected `"flag"` markup on the canvas, if any.
 */
export function resolveSelectedFlag(
  doc: OpenDoc | undefined,
  selection: string[],
  selectedFlagId: string | null,
  explicitId?: string,
): UnifiedFlag | null {
  if (!doc) return null;
  const all = listDocumentFlags(doc.markups, doc.flags);
  if (explicitId) {
    return all.find((f) => f.id === explicitId) ?? null;
  }
  if (selectedFlagId) {
    const hit = all.find((f) => f.id === selectedFlagId);
    if (hit) return hit;
  }
  for (const id of selection) {
    const hit = all.find((f) => f.kind === "linked" && f.id === id);
    if (hit) return hit;
  }
  return null;
}

/** Create a new Unlinked Flag in the Flags panel, select it, and reveal the Flags panel. */
export function addUnlinkedFlag(): PdfFlag | null {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  const doc = ds.docs.find((d) => d.id === ds.activeId);
  if (!doc) return null;
  const now = Date.now();
  const title = nextFlagTitle(doc.markups, doc.flags);
  const flag: PdfFlag = {
    id: uid(),
    title,
    color: DEFAULT_FLAG_COLOR,
    bold: false,
    italic: false,
    action: { kind: "none" },
    createdAt: now,
    modifiedAt: now,
  };
  ds.addFlag(doc.id, flag);
  ap.setSelectedFlagId(flag.id);
  ap.setSidebar(true, "flags");
  ap.setStatus(`Added unlinked flag “${title}” — click Action to assign a destination or Properties to style`);
  return flag;
}

/** Delete a Linked Flag (removes its PDF markup with undo) or an Unlinked Flag. */
export function deleteSelectedFlag(explicitId?: string): boolean {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  const doc = ds.docs.find((d) => d.id === ds.activeId);
  const flag = resolveSelectedFlag(doc, ds.selection, ap.selectedFlagId, explicitId);
  if (!doc || !flag) return false;
  if (flag.kind === "linked") {
    ds.deleteMarkups(doc.id, [flag.id]);
  } else {
    ds.deleteFlag(doc.id, flag.id);
  }
  if (ap.selectedFlagId === flag.id) ap.setSelectedFlagId(null);
  ap.setStatus(`Deleted ${flag.kind} flag “${flag.title}”`);
  return true;
}

/** Open the Flag Properties dialog for the given or currently selected flag. */
export function openFlagProperties(explicitId?: string): boolean {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  const doc = ds.docs.find((d) => d.id === ds.activeId);
  const flag = resolveSelectedFlag(doc, ds.selection, ap.selectedFlagId, explicitId);
  if (!doc || !flag) return false;
  ap.setSelectedFlagId(flag.id);
  ap.openDialog("flagProperties", { flagId: flag.id });
  return true;
}

/**
 * Open the Action dialog for an Unlinked Flag.
 * AEC PDF behavior: Linked Flags have a predefined jump-to-markup action
 * that cannot be edited.
 */
export function openFlagAction(explicitId?: string): boolean {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  const doc = ds.docs.find((d) => d.id === ds.activeId);
  const flag = resolveSelectedFlag(doc, ds.selection, ap.selectedFlagId, explicitId);
  if (!doc || !flag) return false;
  if (flag.kind === "linked") {
    ap.setStatus("Linked flags jump directly to their markup on the page — only unlinked flags have editable actions");
    return false;
  }
  ap.setSelectedFlagId(flag.id);
  ap.openDialog("flagAction", { flagId: flag.id });
  return true;
}

/** Validate and normalize an external URL before opening it. */
function normalizeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

/** Execute a flag: jump to its Linked markup on the page, or run its Unlinked Action. */
export function executeFlag(flag: UnifiedFlag, docArg?: OpenDoc): void {
  const ds = useDocStore.getState();
  const ap = useAppStore.getState();
  const doc = docArg ?? ds.docs.find((d) => d.id === ds.activeId);
  if (!doc) return;
  ap.setSelectedFlagId(flag.id);

  if (flag.kind === "linked") {
    const m = doc.markups.find((x) => x.id === flag.id);
    if (!m) {
      ap.setStatus(`Linked flag “${flag.title}” is no longer on this document`);
      return;
    }
    const bb = drawnBBox(m);
    const pt = { x: (bb.minX + bb.maxX) / 2, y: (bb.minY + bb.maxY) / 2 };
    navigate(m.page, { point: pt });
    ds.setSelection([m.id]);
    const label = doc.pageLabels[m.page] ?? String(m.page + 1);
    ap.setStatus(`Jumped to linked flag “${flag.title}” (page ${label})`);
    return;
  }

  const action = flag.action;
  if (!action || action.kind === "none") {
    ap.setStatus(`Flag “${flag.title}” has no action — click Action to assign one`);
    return;
  }

  switch (action.kind) {
    case "page": {
      const page = Math.max(0, Math.min(doc.numPages - 1, action.page ?? 0));
      const fitMode = action.fitMode === "actual" ? "custom" : action.fitMode;
      const zoom = action.fitMode === "actual" ? 1 : action.fitMode === "custom" ? action.zoom : undefined;
      navigate(page, { fitMode, zoom });
      const label = doc.pageLabels[page] ?? String(page + 1);
      ap.setStatus(`Flag “${flag.title}”: jumped to page ${label}`);
      return;
    }
    case "space": {
      const spaces = allSpacesOf(doc.spaces, doc.markups);
      const sp = spaces.find((s) => s.id === action.spaceId);
      if (!sp) {
        ap.setStatus(`Flag “${flag.title}”: target Space was not found`);
        return;
      }
      if (sp.points.length > 0) {
        const bb = pointsBBox(sp.points);
        navigate(sp.page, {
          rect: {
            x: bb.minX,
            y: bb.minY,
            w: Math.max(20, bb.maxX - bb.minX),
            h: Math.max(20, bb.maxY - bb.minY),
          },
        });
      } else {
        navigate(sp.page);
      }
      if (doc.markups.some((m) => m.id === sp.id)) {
        ds.setSelection([sp.id]);
      }
      ap.setStatus(`Flag “${flag.title}”: jumped to Space “${sp.name}”`);
      return;
    }
    case "view": {
      const page = Math.max(0, Math.min(doc.numPages - 1, action.page ?? 0));
      navigate(page, { rect: action.rect, zoom: action.zoom });
      const label = doc.pageLabels[page] ?? String(page + 1);
      ap.setStatus(`Flag “${flag.title}”: jumped to Snapshot View on page ${label}`);
      return;
    }
    case "url": {
      const safe = normalizeExternalUrl(action.url ?? "");
      if (!safe) {
        ap.setStatus(`Flag “${flag.title}”: invalid or empty URL`);
        return;
      }
      if (isTauri) {
        void shellOpen(safe).catch((err) => ap.setStatus(`Could not open URL: ${err}`));
      } else {
        window.open(safe, "_blank", "noopener,noreferrer");
      }
      ap.setStatus(`Opened ${safe}`);
      return;
    }
    case "file": {
      const target = action.path?.trim();
      if (!target) {
        ap.setStatus(`Flag “${flag.title}”: no file path configured`);
        return;
      }
      if (isTauri) {
        void openPath(target).catch((err) => ap.setStatus(`Could not open ${target}: ${err}`));
      } else {
        ap.setStatus(`Open File requires the desktop app: ${target}`);
      }
      return;
    }
  }
}
