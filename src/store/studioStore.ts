import { create } from "zustand";
import { replacementOf, useDocStore } from "./docStore";
import { useAppStore } from "./appStore";
import {
  hostStudioSession,
  isTauri,
  stopStudioSession,
  studioStatus,
  syncStudioSession,
  type StudioStatus,
} from "../core/commands";
import {
  bindHostedSession,
  bindJoinedSession,
  clearStudioTracker,
  createStudioTracker,
  isSameOrReplacement,
  mergeMarkupsLww,
  recordLocalMarkupDiff,
  resolveBoundDoc,
  syncBoundStudioSession,
  type StudioSyncReq,
  type StudioSyncResp,
  type StudioSyncTracker,
} from "../core/studioSync";
import type { Markup } from "../types";

export type StudioActivityItem = StudioStatus["activity"][number];
export type StudioSyncTransport = (req: StudioSyncReq) => Promise<StudioSyncResp>;
export type StudioHostTransport = typeof hostStudioSession;

const POLL_INTERVAL_MS = 4000;

/**
 * Module-scoped Studio session tracker & timers so switching sidebar panels
 * (unmounting `StudioPanel`) or switching document tabs NEVER tears down the
 * active session, drops tombstones, or cross-syncs another tab.
 */
const studioTracker: StudioSyncTracker = createStudioTracker();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let inFlightPromise: Promise<void> | null = null;
let inFlightGen = -1;
let queuedMessages: string[] = [];
let activeTransport: StudioSyncTransport = syncStudioSession;

function stopPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling(): void {
  stopPolling();
  pollTimer = setInterval(() => {
    const st = useStudioStore.getState();
    if (!st.connected || !st.sessionDocId) {
      stopPolling();
      return;
    }
    void st.syncNow();
  }, POLL_INTERVAL_MS);
  // In Node test environments, avoid keeping the event loop alive on a forgotten timer.
  if (pollTimer && typeof pollTimer === "object" && "unref" in pollTimer) {
    (pollTimer as { unref?: () => void }).unref?.();
  }
}

/** Expose the active session tracker for unit/integration tests. */
export function getStudioTracker(): StudioSyncTracker {
  return studioTracker;
}

export interface StudioStore {
  sessionName: string;
  hosted: StudioStatus | null;
  /** Editable input fields in StudioPanel. */
  joinUrl: string;
  joinToken: string;
  /** Credentials locked when the session was hosted or joined. */
  sessionUrl: string;
  sessionToken: string;
  connected: boolean;
  sessionDocId: string | null;
  participants: string[];
  activity: StudioActivityItem[];
  syncing: boolean;

  setSessionName: (name: string) => void;
  setJoinUrl: (url: string) => void;
  setJoinToken: (token: string) => void;
  hydrateHostStatus: () => Promise<void>;
  startHost: (
    docId?: string,
    opts?: { hostTransport?: StudioHostTransport; syncTransport?: StudioSyncTransport; skipPolling?: boolean },
  ) => Promise<void>;
  stopHost: (stopTransport?: () => Promise<void>) => Promise<void>;
  joinSession: (
    docId: string,
    opts?: { url?: string; token?: string; transport?: StudioSyncTransport; skipPolling?: boolean },
  ) => Promise<void>;
  syncNow: (message?: string, transportOverride?: StudioSyncTransport) => Promise<void>;
  leaveSession: () => void;
  importOfflineToDoc: (
    docId: string,
    parsed: { markups?: Markup[]; deletedIds?: string[]; activity?: StudioActivityItem[] },
  ) => void;
}

export const useStudioStore = create<StudioStore>((set, get) => ({
  sessionName: "Design Review Session",
  hosted: null,
  joinUrl: "",
  joinToken: "",
  sessionUrl: "",
  sessionToken: "",
  connected: false,
  sessionDocId: null,
  participants: [],
  activity: [],
  syncing: false,

  setSessionName(sessionName) {
    set({ sessionName });
  },
  setJoinUrl(joinUrl) {
    set({ joinUrl });
  },
  setJoinToken(joinToken) {
    set({ joinToken });
  },

  async hydrateHostStatus() {
    if (!isTauri) return;
    try {
      const st = await studioStatus();
      if (!st?.hosting) return;
      const cur = get();
      set({
        hosted: st,
        // Do not overwrite an already-connected session's inputs or live state
        joinUrl: cur.connected ? cur.joinUrl : (st.url || cur.joinUrl),
        joinToken: cur.connected ? cur.joinToken : (st.token || cur.joinToken),
        participants: cur.connected ? cur.participants : st.participants,
        activity: cur.connected ? cur.activity : st.activity,
      });
    } catch {
      /* ignore */
    }
  },

  async startHost(docId, opts) {
    const ds = useDocStore.getState();
    const doc = docId ? ds.docs.find((d) => d.id === docId) : ds.active();
    const setStatus = useAppStore.getState().setStatus;
    const hostFn = opts?.hostTransport ?? hostStudioSession;
    if (!doc || (!isTauri && !opts?.hostTransport)) {
      setStatus("Hosting a Studio session requires the desktop app");
      return;
    }
    const targetDocId = doc.id;
    const initialMarkups = doc.markups.slice();
    const author = useAppStore.getState().preferences.author;
    const name = get().sessionName.trim() || doc.name;
    try {
      const info = await hostFn({
        name,
        documentName: doc.name,
        author,
        bindLan: true,
        initialMarkups,
      });
      // Confirm the hosted document wasn't closed while `hostStudioSession` was awaiting
      const freshDocs = useDocStore.getState().docs;
      const bound = freshDocs.find((d) => isSameOrReplacement(d.id, targetDocId, replacementOf));
      if (!bound) {
        if (isTauri) await stopStudioSession().catch(() => void 0);
        return;
      }
      stopPolling();
      queuedMessages = [];
      inFlightPromise = null;
      inFlightGen = -1;
      activeTransport = opts?.syncTransport ?? syncStudioSession;

      // Seed knownSyncedIds with the initialMarkups sent to the server, then immediately
      // diff against current markups so any deletion made during `await` becomes a tombstone.
      bindHostedSession(studioTracker, bound.id, initialMarkups);
      recordLocalMarkupDiff(studioTracker, bound.id, bound.markups);

      const url = info.url ?? "";
      const token = info.token ?? "";
      set({
        hosted: info,
        joinUrl: url || get().joinUrl,
        joinToken: token || get().joinToken,
        sessionUrl: url,
        sessionToken: token,
        sessionDocId: bound.id,
        connected: true,
        syncing: false,
        participants: info.participants,
        activity: info.activity,
      });
      if (!opts?.skipPolling && url && token) startPolling();
      setStatus(`Studio Session live at ${url} (share URL + token with reviewers on your LAN)`);
    } catch (e) {
      setStatus(`Could not start session: ${e}`);
    }
  },

  async stopHost(stopTransport) {
    await (stopTransport ?? stopStudioSession)();
    set({ hosted: null });
    get().leaveSession();
    useAppStore.getState().setStatus("Studio Session stopped");
  },

  async joinSession(docId, opts) {
    const url = (opts?.url ?? get().joinUrl).trim();
    const token = (opts?.token ?? get().joinToken).trim();
    if (!url || !token || !docId) return;
    stopPolling();
    queuedMessages = [];
    inFlightPromise = null;
    inFlightGen = -1;
    activeTransport = opts?.transport ?? syncStudioSession;
    bindJoinedSession(studioTracker, docId);
    set({
      joinUrl: url,
      joinToken: token,
      sessionUrl: url,
      sessionToken: token,
      sessionDocId: docId,
      connected: false,
      syncing: false,
    });
    await get().syncNow(undefined, opts?.transport);
    if (!opts?.skipPolling && get().connected && get().sessionDocId) {
      startPolling();
    } else if (opts?.skipPolling) {
      stopPolling();
    }
  },

  async syncNow(message, transportOverride) {
    const st = get();
    const url = st.sessionUrl.trim();
    const token = st.sessionToken.trim();
    if (!url || !token || !studioTracker.sessionDocId) return;

    const gen = studioTracker.generation;
    const transport = transportOverride ?? activeTransport;

    // Serialize overlapping sync calls within the same session generation.
    if (inFlightPromise && inFlightGen === gen) {
      if (message && message.trim()) queuedMessages.push(message.trim());
      return inFlightPromise;
    }

    const run = (async () => {
      let nextMessage = message?.trim() || undefined;
      set({ syncing: true });
      try {
        while (studioTracker.generation === gen) {
          const author = useAppStore.getState().preferences.author;
          const outcome = await syncBoundStudioSession({
            tracker: studioTracker,
            url,
            token,
            author,
            message: nextMessage,
            getDocs: () => useDocStore.getState().docs,
            updateDoc: (id, patch) => useDocStore.getState().updateDoc(id, patch),
            replacementOf,
            transport,
          });
          if (studioTracker.generation !== gen || outcome.status === "aborted") return;
          if (outcome.status === "missing-doc") {
            get().leaveSession();
            useAppStore.getState().setStatus("Studio session disconnected — bound document was closed");
            return;
          }
          set({
            sessionDocId: outcome.docId,
            participants: outcome.response.participants,
            activity: outcome.response.activity,
            connected: true,
          });
          if (queuedMessages.length > 0) {
            nextMessage = queuedMessages.shift();
          } else {
            break;
          }
        }
      } catch (e) {
        if (studioTracker.generation === gen) {
          useAppStore.getState().setStatus(`Studio sync failed: ${e}`);
          get().leaveSession();
        }
      } finally {
        if (inFlightGen === gen) {
          inFlightPromise = null;
          inFlightGen = -1;
          if (studioTracker.generation === gen) set({ syncing: false });
        }
      }
    })();

    inFlightGen = gen;
    inFlightPromise = run;
    return run;
  },

  leaveSession() {
    stopPolling();
    queuedMessages = [];
    inFlightPromise = null;
    inFlightGen = -1;
    clearStudioTracker(studioTracker);
    set({
      sessionDocId: null,
      sessionUrl: "",
      sessionToken: "",
      connected: false,
      syncing: false,
    });
  },

  importOfflineToDoc(docId, parsed) {
    if (Array.isArray(parsed.markups)) {
      const freshDoc = useDocStore.getState().docs.find((d) => d.id === docId);
      if (freshDoc) {
        const isBound = studioTracker.sessionDocId !== null && isSameOrReplacement(docId, studioTracker.sessionDocId, replacementOf);
        const merged = mergeMarkupsLww(
          freshDoc.markups,
          parsed.markups,
          parsed.deletedIds ?? [],
          isBound ? studioTracker.pendingDeletedIds : undefined,
        );
        if (isBound) {
          // If an imported package deleted a markup already known to the live LAN session,
          // keep it queued in pendingDeletedIds so the next LAN sync deletes it instead of resurrecting it.
          for (const delId of merged.deletedSet) {
            if (studioTracker.knownSyncedIds.has(delId)) {
              studioTracker.pendingDeletedIds.add(delId);
            }
          }
        }
        if (merged.changed) {
          useDocStore.getState().updateDoc(docId, { markups: merged.markups, dirty: true });
        }
      }
    }
    if (Array.isArray(parsed.activity) && parsed.activity.length > 0) {
      set((s) => ({ activity: [...s.activity, ...parsed.activity!] }));
    }
  },
}));

/**
 * Persistent document-store watcher: tracks local deletions and `replaceBytes`
 * rewrites strictly for the session-bound document even while `StudioPanel` is
 * unmounted (e.g. user switched sidebar tab to Properties/Thumbnails or hid sidebar).
 */
useDocStore.subscribe((state) => {
  const st = useStudioStore.getState();
  if (!st.sessionDocId || !studioTracker.sessionDocId) return;
  const bound = resolveBoundDoc(studioTracker, state.docs, replacementOf);
  if (!bound) {
    st.leaveSession();
    useAppStore.getState().setStatus("Studio session disconnected — bound document was closed");
    return;
  }
  if (bound.id !== st.sessionDocId) {
    useStudioStore.setState({ sessionDocId: bound.id });
  }
  if (st.connected) {
    recordLocalMarkupDiff(studioTracker, bound.id, bound.markups);
  }
});
