import type { OpenDoc } from "../store/docStore";
import type { syncStudioSession } from "./commands";
import type { Markup } from "../types";

export type StudioSyncReq = Parameters<typeof syncStudioSession>[0];
export type StudioSyncResp = Awaited<ReturnType<typeof syncStudioSession>>;

/**
 * Mutable session-scoped sync state locked to a single document (`sessionDocId`).
 * Keeping this bound to one document prevents tab switches from leaking markups
 * between documents or recording false tombstones on another sheet.
 */
export interface StudioSyncTracker {
  sessionDocId: string | null;
  knownSyncedIds: Set<string>;
  pendingDeletedIds: Set<string>;
  /** Monotonic epoch incremented on bind/clear so stale in-flight requests abort cleanly. */
  generation: number;
}

export function createStudioTracker(): StudioSyncTracker {
  return {
    sessionDocId: null,
    knownSyncedIds: new Set(),
    pendingDeletedIds: new Set(),
    generation: 0,
  };
}

/** Bind a newly hosted session to `docId` and seed known IDs so immediate deletions propagate as tombstones. */
export function bindHostedSession(tracker: StudioSyncTracker, docId: string, initialMarkups: Markup[]): void {
  tracker.generation++;
  tracker.sessionDocId = docId;
  tracker.knownSyncedIds = new Set(initialMarkups.map((m) => m.id));
  tracker.pendingDeletedIds = new Set();
}

/** Bind a newly joined session to `docId` with empty sync history until the first sync completes. */
export function bindJoinedSession(tracker: StudioSyncTracker, docId: string): void {
  tracker.generation++;
  tracker.sessionDocId = docId;
  tracker.knownSyncedIds = new Set();
  tracker.pendingDeletedIds = new Set();
}

/** Disconnect the tracker and drop any pending tombstones. */
export function clearStudioTracker(tracker: StudioSyncTracker): void {
  tracker.generation++;
  tracker.sessionDocId = null;
  tracker.knownSyncedIds.clear();
  tracker.pendingDeletedIds.clear();
}

/**
 * True if `candidateId` is `originalId` or was derived from `originalId` through
 * one or more byte-level rewrites (`replaceBytes` -> `replacementOf`).
 */
export function isSameOrReplacement(
  candidateId: string,
  originalId: string,
  replacementOf?: (id: string) => string | undefined,
): boolean {
  if (candidateId === originalId) return true;
  if (!replacementOf) return false;
  let cur: string | undefined = replacementOf(candidateId);
  let hops = 0;
  const seen = new Set<string>([candidateId]);
  while (cur && hops < 32 && !seen.has(cur)) {
    if (cur === originalId) return true;
    seen.add(cur);
    cur = replacementOf(cur);
    hops++;
  }
  return false;
}

/**
 * Resolve the document locked to `tracker.sessionDocId`.
 * Follows multi-step byte-level replacements (`replaceBytes` -> `replacementOf`) so
 * flattening, macros, or page ops on the bound document keep the session attached,
 * but NEVER falls back to the currently active tab.
 */
export function resolveBoundDoc(
  tracker: StudioSyncTracker,
  docs: OpenDoc[],
  replacementOf?: (id: string) => string | undefined,
): OpenDoc | undefined {
  if (!tracker.sessionDocId) return undefined;
  const direct = docs.find((d) => d.id === tracker.sessionDocId);
  if (direct) return direct;
  if (replacementOf) {
    const target = tracker.sessionDocId;
    const replaced = docs.find((d) => isSameOrReplacement(d.id, target, replacementOf));
    if (replaced) {
      tracker.sessionDocId = replaced.id;
      return replaced;
    }
  }
  return undefined;
}

/**
 * Record local deletions/additions for the bound document only.
 * Edits on any other open document are ignored.
 */
export function recordLocalMarkupDiff(tracker: StudioSyncTracker, docId: string | undefined, markups: Markup[] | undefined): void {
  if (!tracker.sessionDocId || !docId || tracker.sessionDocId !== docId || !markups) return;
  const curIds = new Set(markups.map((m) => m.id));
  for (const prevId of tracker.knownSyncedIds) {
    if (!curIds.has(prevId)) tracker.pendingDeletedIds.add(prevId);
  }
  for (const id of curIds) {
    tracker.pendingDeletedIds.delete(id);
    tracker.knownSyncedIds.add(id);
  }
}

/** Pure Last-Write-Wins merge of remote markups, concurrent replies, and tombstones into `local`. */
export function mergeMarkupsLww(
  local: Markup[],
  remote: Markup[],
  remoteDeleted: string[] = [],
  pendingDeletedIds?: ReadonlySet<string>,
): { markups: Markup[]; changed: boolean; deletedSet: Set<string>; remoteIds: string[] } {
  const deletedSet = new Set(remoteDeleted);
  const byId = new Map<string, Markup>(local.map((m) => [m.id, m]));
  let changed = false;
  for (const delId of deletedSet) {
    if (byId.delete(delId)) changed = true;
  }
  const remoteIds: string[] = [];
  for (const rm of remote) {
    if (deletedSet.has(rm.id) || pendingDeletedIds?.has(rm.id)) continue;
    const cur = byId.get(rm.id);
    if (!cur || (rm.modifiedAt ?? 0) > (cur.modifiedAt ?? 0)) {
      // Preserve any local replies missing from an older remote snapshot if needed
      if (cur?.replies?.length) {
        const mergedReplies = [...(rm.replies ?? [])];
        const seen = new Set(mergedReplies.map((r) => r.id));
        let addedLocal = false;
        for (const r of cur.replies) {
          if (!seen.has(r.id)) {
            mergedReplies.push(r);
            addedLocal = true;
          }
        }
        if (addedLocal) {
          mergedReplies.sort((a, b) => a.createdAt - b.createdAt);
          byId.set(rm.id, { ...rm, replies: mergedReplies });
        } else {
          byId.set(rm.id, rm);
        }
      } else {
        byId.set(rm.id, rm);
      }
      changed = true;
    } else if (rm.replies?.length) {
      const mergedReplies = [...(cur.replies ?? [])];
      const seen = new Set(mergedReplies.map((r) => r.id));
      let addedRemote = false;
      for (const r of rm.replies) {
        if (!seen.has(r.id)) {
          mergedReplies.push(r);
          addedRemote = true;
        }
      }
      if (addedRemote) {
        mergedReplies.sort((a, b) => a.createdAt - b.createdAt);
        byId.set(rm.id, { ...cur, replies: mergedReplies });
        changed = true;
      }
    }
    remoteIds.push(rm.id);
  }
  return { markups: Array.from(byId.values()), changed, deletedSet, remoteIds };
}

export type BoundSyncResult =
  | { status: "synced"; docId: string; response: StudioSyncResp }
  | { status: "missing-doc" }
  | { status: "aborted" };

/**
 * Execute one Studio sync round-trip strictly against `tracker.sessionDocId`.
 * Uploads only the bound document's markups & pending tombstones and merges
 * remote changes back only into that same bound document.
 */
export async function syncBoundStudioSession(params: {
  tracker: StudioSyncTracker;
  url: string;
  token: string;
  author: string;
  message?: string;
  getDocs: () => OpenDoc[];
  updateDoc: (id: string, patch: Partial<OpenDoc>) => void;
  replacementOf?: (id: string) => string | undefined;
  transport: (req: StudioSyncReq) => Promise<StudioSyncResp>;
}): Promise<BoundSyncResult> {
  const { tracker, url, token, author, message, getDocs, updateDoc, replacementOf, transport } = params;
  const boundDoc = resolveBoundDoc(tracker, getDocs(), replacementOf);
  if (!boundDoc) return { status: "missing-doc" };

  const gen = tracker.generation;
  const targetDocId = boundDoc.id;
  const sentMarkups = boundDoc.markups;
  const sentDeletedIds = Array.from(tracker.pendingDeletedIds);

  const res = await transport({
    url,
    token,
    author,
    markups: sentMarkups,
    deletedIds: sentDeletedIds,
    message,
  });

  // If the user left/stopped the session or bound a different document while in flight, abort cleanly.
  if (tracker.generation !== gen) return { status: "aborted" };
  const freshDoc = resolveBoundDoc(tracker, getDocs(), replacementOf);
  if (!freshDoc || !isSameOrReplacement(freshDoc.id, targetDocId, replacementOf)) {
    return { status: "aborted" };
  }

  for (const id of sentDeletedIds) {
    tracker.pendingDeletedIds.delete(id);
    tracker.knownSyncedIds.delete(id);
  }

  // Detect any markup uploaded in `sentMarkups` that was deleted locally while the
  // request was in flight (including during the initial Join sync when `knownSyncedIds`
  // started empty), so the server's echo does not resurrect it!
  const freshIds = new Set(freshDoc.markups.map((m) => m.id));
  const remoteDeletedSet = new Set(res.deletedIds);
  for (const m of sentMarkups) {
    if (!freshIds.has(m.id) && !remoteDeletedSet.has(m.id)) {
      tracker.pendingDeletedIds.add(m.id);
    } else if (!tracker.pendingDeletedIds.has(m.id) && !remoteDeletedSet.has(m.id)) {
      tracker.knownSyncedIds.add(m.id);
    }
  }

  const merged = mergeMarkupsLww(freshDoc.markups, res.markups, res.deletedIds, tracker.pendingDeletedIds);
  for (const delId of merged.deletedSet) {
    tracker.knownSyncedIds.delete(delId);
    tracker.pendingDeletedIds.delete(delId);
  }
  for (const id of merged.remoteIds) {
    tracker.knownSyncedIds.add(id);
  }

  if (merged.changed) {
    updateDoc(freshDoc.id, { markups: merged.markups, dirty: true });
  }

  return { status: "synced", docId: freshDoc.id, response: res };
}
