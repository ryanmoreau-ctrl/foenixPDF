import React, { useEffect, useState } from "react";
import { replacementOf, useDocStore } from "../../store/docStore";
import { useAppStore } from "../../store/appStore";
import { getStudioTracker, useStudioStore, type StudioActivityItem } from "../../store/studioStore";
import { download } from "../../core/exportMarkups";
import { resolveBoundDoc } from "../../core/studioSync";
import type { Markup } from "../../types";

export function StudioPanel() {
  const docs = useDocStore((s) => s.docs);
  const activeId = useDocStore((s) => s.activeId);
  const doc = docs.find((d) => d.id === activeId);
  const prefs = useAppStore((s) => s.preferences);
  const setStatus = useAppStore((s) => s.setStatus);

  const sessionName = useStudioStore((s) => s.sessionName);
  const hosted = useStudioStore((s) => s.hosted);
  const joinUrl = useStudioStore((s) => s.joinUrl);
  const joinToken = useStudioStore((s) => s.joinToken);
  const connected = useStudioStore((s) => s.connected);
  const sessionDocId = useStudioStore((s) => s.sessionDocId);
  const participants = useStudioStore((s) => s.participants);
  const activity = useStudioStore((s) => s.activity);
  const syncing = useStudioStore((s) => s.syncing);

  const setSessionName = useStudioStore((s) => s.setSessionName);
  const setJoinUrl = useStudioStore((s) => s.setJoinUrl);
  const setJoinToken = useStudioStore((s) => s.setJoinToken);
  const hydrateHostStatus = useStudioStore((s) => s.hydrateHostStatus);
  const startHost = useStudioStore((s) => s.startHost);
  const stopHost = useStudioStore((s) => s.stopHost);
  const joinSession = useStudioStore((s) => s.joinSession);
  const syncNow = useStudioStore((s) => s.syncNow);
  const leaveSession = useStudioStore((s) => s.leaveSession);
  const importOfflineToDoc = useStudioStore((s) => s.importOfflineToDoc);

  const [chatText, setChatText] = useState("");

  const sessionDoc = sessionDocId ? resolveBoundDoc(getStudioTracker(), docs, replacementOf) : undefined;

  useEffect(() => {
    void hydrateHostStatus();
  }, [hydrateHostStatus]);

  const exportOfflinePackage = () => {
    if (!doc) return;
    const pkg = {
      format: "foenix-studio-session-v1",
      document: doc.name,
      exportedAt: Date.now(),
      author: prefs.author,
      markups: doc.markups,
      spaces: doc.spaces,
      activity,
    };
    download(`${doc.name.replace(/\.pdf$/i, "")}.fxsession`, JSON.stringify(pkg, null, 2), "application/json");
    setStatus("Exported .fxsession offline review package");
  };

  const importOfflinePackage = () => {
    if (!doc) return;
    const targetId = doc.id;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".fxsession,.json";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text()) as {
          markups?: Markup[];
          deletedIds?: string[];
          activity?: StudioActivityItem[];
        };
        importOfflineToDoc(targetId, parsed);
        setStatus(`Merged review package “${f.name}” (${parsed.markups?.length ?? 0} markups)`);
      } catch (e) {
        setStatus(`Invalid session package: ${e}`);
      }
    };
    input.click();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", padding: 8, gap: 10, overflowY: "auto", fontSize: 12 }}>
      <div>
        <strong style={{ display: "block", marginBottom: 4 }}>Host Local / LAN Session</strong>
        {!hosted?.hosting ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <input value={sessionName} onChange={(e) => setSessionName(e.target.value)} placeholder="Session name…" />
            <button className="btn-sm btn-primary" disabled={!doc} onClick={() => void startHost(doc?.id)}>
              Host Session on LAN
            </button>
          </div>
        ) : (
          <div style={{ border: "1px solid var(--border)", borderRadius: 6, padding: 8, display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ color: "#16a34a", fontWeight: 600 }}>● Live Session ({hosted.sessionId})</div>
            <div style={{ fontSize: 11, wordBreak: "break-all" }}>URL: <code>{hosted.url}</code></div>
            <div style={{ fontSize: 11 }}>Token: <code>{hosted.token}</code></div>
            <button className="mini-btn" onClick={() => void stopHost()}>Stop Hosting</button>
          </div>
        )}
      </div>

      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8 }}>
        <strong style={{ display: "block", marginBottom: 4 }}>Join / Sync Session</strong>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <input
            value={joinUrl}
            disabled={connected}
            onChange={(e) => setJoinUrl(e.target.value)}
            placeholder="http://192.168.1.x:PORT"
          />
          <input
            value={joinToken}
            disabled={connected}
            onChange={(e) => setJoinToken(e.target.value)}
            placeholder="Access token"
          />
          <div style={{ display: "flex", gap: 4 }}>
            <button
              className="btn-sm btn-primary"
              style={{ flex: 1 }}
              disabled={!(connected ? sessionDoc : doc) || !joinUrl || !joinToken || syncing}
              onClick={() => void (connected ? syncNow() : doc && joinSession(doc.id))}
            >
              {syncing ? "Syncing…" : connected ? "Sync Now" : "Join & Sync"}
            </button>
            {connected && (
              <button className="mini-btn" onClick={leaveSession}>Leave</button>
            )}
          </div>
          {connected && sessionDoc && (
            <div style={{ fontSize: 11, opacity: 0.8 }}>
              Synced document: <b>{sessionDoc.name}</b>
              {doc && doc.id !== sessionDoc.id ? " (locked to this tab)" : ""}
            </div>
          )}
        </div>
      </div>

      {connected && (
        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6, flex: 1 }}>
          <div style={{ fontSize: 11 }}>
            <strong>Attendees ({participants.length}):</strong> {participants.join(", ")}
          </div>
          <div style={{ flex: 1, minHeight: 80, maxHeight: 180, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 4, padding: 6 }}>
            {activity.length === 0 ? (
              <div style={{ fontSize: 11, opacity: 0.6 }}>Session activity &amp; chat will appear here…</div>
            ) : (
              activity.map((m, i) => (
                <div key={m.id || i} style={{ marginBottom: 4, fontSize: 11 }}>
                  <b>{m.author}:</b> {m.action}
                </div>
              ))
            )}
          </div>
          <div style={{ display: "flex", gap: 4 }}>
            <input
              value={chatText}
              placeholder="Send session message…"
              style={{ flex: 1 }}
              onChange={(e) => setChatText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && chatText.trim()) {
                  const t = chatText.trim();
                  setChatText("");
                  void syncNow(t);
                }
              }}
            />
            <button
              className="mini-btn"
              onClick={() => {
                if (!chatText.trim()) return;
                const t = chatText.trim();
                setChatText("");
                void syncNow(t);
              }}
            >
              Send
            </button>
          </div>
        </div>
      )}

      <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8 }}>
        <strong style={{ display: "block", marginBottom: 4 }}>Offline Review Packages (.fxsession)</strong>
        <div style={{ display: "flex", gap: 4 }}>
          <button className="mini-btn" style={{ flex: 1 }} disabled={!doc} onClick={exportOfflinePackage}>Export .fxsession</button>
          <button className="mini-btn" style={{ flex: 1 }} disabled={!doc} onClick={importOfflinePackage}>Merge .fxsession</button>
        </div>
      </div>
    </div>
  );
}
