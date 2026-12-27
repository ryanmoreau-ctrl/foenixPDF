import React, { useEffect, useRef, useState } from "react";
import { useDocStore } from "../../store/docStore";
import { useAppStore } from "../../store/appStore";
import {
  API_PROVIDERS,
  CLI_AGENTS,
  useAgentStore,
  type AgentMarkupChip,
  type ApiProviderId,
  type CliAgentId,
} from "../../store/agentStore";
import { jumpToAgentMarkup, sendAgentPrompt, stopAgentRun, syncMarkupsFromDisk } from "../../core/agentEngine";
import {
  agentInstallSkills,
  agentTestProvider,
  clipboardWriteText,
  isTauri,
  localApiStatus,
  startLocalApi,
  stopLocalApi,
} from "../../core/commands";

type PanelView = "chat" | "connect";
type ConnectTab = "api" | "cli" | "terminal";

export function AgentPanel() {
  const doc = useDocStore((s) => s.docs.find((d) => d.id === s.activeId));
  const historyDepth = useDocStore((s) => (s.activeId ? (s.histories[s.activeId]?.past.length ?? 0) : 0));
  const undo = useDocStore((s) => s.undo);
  const setStatus = useAppStore((s) => s.setStatus);

  const hydrated = useAgentStore((s) => s.hydrated);
  const hydrate = useAgentStore((s) => s.hydrate);
  const mode = useAgentStore((s) => s.mode);
  const provider = useAgentStore((s) => s.provider);
  const apiKeys = useAgentStore((s) => s.apiKeys);
  const models = useAgentStore((s) => s.models);
  const baseUrls = useAgentStore((s) => s.baseUrls);
  const cliKind = useAgentStore((s) => s.cliKind);
  const cliBinaryPath = useAgentStore((s) => s.cliBinaryPath);
  const cliModel = useAgentStore((s) => s.cliModel);
  const cliExtraArgs = useAgentStore((s) => s.cliExtraArgs);
  const author = useAgentStore((s) => s.author);
  const defaultLayer = useAgentStore((s) => s.defaultLayer);
  const allowEdits = useAgentStore((s) => s.allowEdits);
  const includePageImage = useAgentStore((s) => s.includePageImage);
  const detectedClis = useAgentStore((s) => s.detectedClis);
  const guideInfo = useAgentStore((s) => s.guideInfo);
  const threads = useAgentStore((s) => s.threads);
  const runningDocId = useAgentStore((s) => s.runningDocId);
  const liveStatus = useAgentStore((s) => s.liveStatus);

  const setMode = useAgentStore((s) => s.setMode);
  const setProvider = useAgentStore((s) => s.setProvider);
  const setApiKey = useAgentStore((s) => s.setApiKey);
  const setModel = useAgentStore((s) => s.setModel);
  const setBaseUrl = useAgentStore((s) => s.setBaseUrl);
  const setCliKind = useAgentStore((s) => s.setCliKind);
  const setCliBinaryPath = useAgentStore((s) => s.setCliBinaryPath);
  const setCliModel = useAgentStore((s) => s.setCliModel);
  const setCliExtraArgs = useAgentStore((s) => s.setCliExtraArgs);
  const setAuthor = useAgentStore((s) => s.setAuthor);
  const setDefaultLayer = useAgentStore((s) => s.setDefaultLayer);
  const setAllowEdits = useAgentStore((s) => s.setAllowEdits);
  const setIncludePageImage = useAgentStore((s) => s.setIncludePageImage);
  const refreshClis = useAgentStore((s) => s.refreshClis);
  const clearThread = useAgentStore((s) => s.clearThread);
  const isConfigured = useAgentStore((s) => s.isConfigured);
  const activeConnectionLabel = useAgentStore((s) => s.activeConnectionLabel);

  const [view, setView] = useState<PanelView>("chat");
  const [connectTab, setConnectTab] = useState<ConnectTab>("api");
  const [showKey, setShowKey] = useState(false);
  const [input, setInput] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [skillMsg, setSkillMsg] = useState<string | null>(null);
  const [httpApi, setHttpApi] = useState<{ running: boolean; url?: string; token?: string }>({ running: false });
  const [reloadingDisk, setReloadingDisk] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  useEffect(() => {
    if (isTauri) {
      void localApiStatus()
        .then(setHttpApi)
        .catch(() => {});
    }
  }, []);

  // First open: if nothing is configured yet, take user straight to Connect setup
  const initChecked = useRef(false);
  useEffect(() => {
    if (hydrated && !initChecked.current) {
      initChecked.current = true;
      if (!isConfigured()) {
        setView("connect");
        setConnectTab(mode === "cli" ? "cli" : "api");
      }
    }
  }, [hydrated, isConfigured, mode]);

  const messages = doc ? (threads[doc.id] ?? []) : [];
  const isRunning = runningDocId != null;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, liveStatus]);

  const providerMeta = API_PROVIDERS.find((p) => p.id === provider) ?? API_PROVIDERS[0];
  const currentApiKey = apiKeys[provider] ?? "";
  const currentModel = models[provider] ?? providerMeta.defaultModel;
  const currentBaseUrl = baseUrls[provider] ?? "";
  const configured = isConfigured();

  const handleSend = (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || !doc || isRunning) return;
    if (!configured) {
      setView("connect");
      setConnectTab(mode === "cli" ? "cli" : "api");
      return;
    }
    if (!overrideText) setInput("");
    void sendAgentPrompt(doc.id, text);
  };

  const handleTestProvider = async () => {
    if (!isTauri) {
      setTestResult({ ok: false, msg: "Provider test requires desktop app." });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await agentTestProvider({
        provider,
        apiKey: currentApiKey,
        baseUrl: currentBaseUrl.trim() || undefined,
        model: currentModel.trim() || providerMeta.defaultModel,
      });
      setTestResult({ ok: true, msg: `Connected to ${res.model} (${res.reply || "OK"})` });
    } catch (e) {
      setTestResult({ ok: false, msg: String(e) });
    } finally {
      setTesting(false);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      if (isTauri) await clipboardWriteText(text);
      else await navigator.clipboard.writeText(text);
      setStatus(`Copied ${label} to clipboard`);
    } catch (e) {
      setStatus(`Copy failed: ${e}`);
    }
  };

  const handleInstallSkills = async () => {
    if (!isTauri) return;
    try {
      const res = await agentInstallSkills("all");
      setSkillMsg(`Installed skill to ${res.installed.length} agent directories (Claude, Antigravity, Gemini, Codex, OpenCode).`);
      setStatus("Installed foenixPDF agent skills for terminal agents");
    } catch (e) {
      setSkillMsg(`Install failed: ${e}`);
    }
  };

  const handleToggleLocalApi = async () => {
    if (!isTauri) return;
    try {
      if (httpApi.running) {
        await stopLocalApi();
        setHttpApi({ running: false });
        setStatus("Stopped Local MCP HTTP server");
      } else {
        const res = await startLocalApi();
        setHttpApi(res);
        setStatus(`Local MCP HTTP server listening at ${res.url}`);
      }
    } catch (e) {
      setStatus(`Local MCP server error: ${e}`);
    }
  };

  /** Sync markups written to disk by an external CLI/MCP agent into the open tab. */
  const handleReloadMarkupsFromDisk = async () => {
    if (!doc?.path || !isTauri) return;
    setReloadingDisk(true);
    try {
      const res = await syncMarkupsFromDisk(doc.id);
      if (res) {
        setStatus(
          res.changed
            ? `Synced ${res.count} markup(s) from disk into "${res.docName}" — Ctrl+Z undoes`
            : `"${res.docName}" is already up to date (${res.count} markup(s) on disk)`,
        );
      }
    } catch (e) {
      setStatus(`Reload markups failed: ${e}`);
    } finally {
      setReloadingDisk(false);
    }
  };

  const actionIcon = (a: AgentMarkupChip["action"]) =>
    a === "added" ? "+" : a === "updated" ? "✎" : a === "replied" ? "↩" : "×";

  return (
    <div className="agent-panel">
      {/* Top connection bar */}
      <div className="agent-header">
        <button
          className={`agent-conn-pill ${configured ? "ready" : "unready"}`}
          title="Configure AI provider or local subscription CLI"
          onClick={() => {
            if (view === "connect") {
              setView("chat");
            } else {
              setConnectTab(mode === "cli" ? "cli" : "api");
              setView("connect");
            }
          }}
        >
          <span className="agent-dot" />
          <span className="agent-conn-label">{configured ? activeConnectionLabel() : "Connect Agent…"}</span>
        </button>
        <div className="agent-header-actions">
          <button
            className={`mini-btn ${view === "connect" ? "active" : ""}`}
            title="Agent connection, providers, CLI & MCP setup"
            onClick={() => {
              if (view === "connect") {
                setView("chat");
              } else {
                setConnectTab(mode === "cli" ? "cli" : "api");
                setView("connect");
              }
            }}
          >
            {view === "connect" ? "Chat" : "Connect"}
          </button>
          {view === "chat" && doc && messages.length > 0 && (
            <button
              className="mini-btn"
              disabled={isRunning}
              title="Clear conversation for this document"
              onClick={() => clearThread(doc.id)}
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {view === "connect" ? (
        <div className="agent-setup">
          <div className="agent-subtabs" role="tablist">
            <button
              className={`agent-subtab ${connectTab === "api" ? "active" : ""}`}
              onClick={() => {
                setConnectTab("api");
                setMode("api");
              }}
            >
              API Keys
            </button>
            <button
              className={`agent-subtab ${connectTab === "cli" ? "active" : ""}`}
              onClick={() => {
                setConnectTab("cli");
                setMode("cli");
                void refreshClis();
              }}
            >
              Subscription CLI
            </button>
            <button
              className={`agent-subtab ${connectTab === "terminal" ? "active" : ""}`}
              onClick={() => setConnectTab("terminal")}
            >
              Terminal / MCP
            </button>
          </div>

          {connectTab === "api" && (
            <div className="agent-setup-body">
              <div className="agent-section-label">Provider</div>
              <div className="agent-provider-grid">
                {API_PROVIDERS.map((p) => {
                  const hasKey = Boolean((apiKeys[p.id] ?? "").trim());
                  return (
                    <button
                      key={p.id}
                      className={`agent-provider-btn ${provider === p.id ? "active" : ""}`}
                      onClick={() => {
                        setMode("api");
                        setProvider(p.id as ApiProviderId);
                        setTestResult(null);
                      }}
                    >
                      <span>{p.shortLabel}</span>
                      {hasKey && <span className="agent-key-check" title="Key saved">✓</span>}
                    </button>
                  );
                })}
              </div>

              <label className="agent-field">
                <span>Model</span>
                <div className="agent-row">
                  <input
                    value={currentModel}
                    onChange={(e) => setModel(provider, e.target.value)}
                    placeholder={providerMeta.defaultModel}
                  />
                </div>
                <div className="agent-preset-chips">
                  {providerMeta.suggestedModels.map((m) => (
                    <button
                      key={m}
                      className={`agent-chip-btn ${currentModel === m ? "active" : ""}`}
                      onClick={() => setModel(provider, m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </label>

              <label className="agent-field">
                <span>API Key {providerMeta.keyRequired ? "" : "(optional)"}</span>
                <div className="agent-row">
                  <input
                    type={showKey ? "text" : "password"}
                    value={currentApiKey}
                    onChange={(e) => setApiKey(provider, e.target.value)}
                    placeholder={providerMeta.keyPlaceholder}
                    autoComplete="off"
                  />
                  <button className="mini-btn" onClick={() => setShowKey((v) => !v)}>
                    {showKey ? "Hide" : "Show"}
                  </button>
                </div>
              </label>

              <label className="agent-field">
                <span>Base URL {provider === "custom" ? "(required)" : "(optional override)"}</span>
                <input
                  value={currentBaseUrl}
                  onChange={(e) => setBaseUrl(provider, e.target.value)}
                  placeholder={providerMeta.defaultBaseUrl}
                />
              </label>

              <div className="agent-row">
                <button className="mini-btn" disabled={testing} onClick={() => void handleTestProvider()}>
                  {testing ? "Testing…" : "Test Connection"}
                </button>
                <button
                  className="mini-btn agent-primary-btn"
                  style={{ flex: 1 }}
                  onClick={() => {
                    setMode("api");
                    setView("chat");
                  }}
                >
                  Use {providerMeta.shortLabel} →
                </button>
              </div>
              {testResult && (
                <div className={`agent-notice ${testResult.ok ? "ok" : "err"}`}>{testResult.msg}</div>
              )}

              <div className="agent-divider" />
              <div className="agent-section-label">Markup Defaults</div>
              <div className="agent-two-col">
                <label className="agent-field">
                  <span>Author</span>
                  <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="AI Agent" />
                </label>
                <label className="agent-field">
                  <span>Layer</span>
                  <input value={defaultLayer} onChange={(e) => setDefaultLayer(e.target.value)} placeholder="AI Review" />
                </label>
              </div>
            </div>
          )}

          {connectTab === "cli" && (
            <div className="agent-setup-body">
              <div className="agent-hint">
                Reuse your existing signed-in CLI subscription (Claude Pro/Max, ChatGPT Plus/Pro, Google AI, Antigravity, or OpenCode) — no API credits needed. Edits apply live to your open PDF with Ctrl+Z undo.
              </div>
              <div className="agent-row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <span className="agent-section-label">Installed Local CLIs</span>
                <button className="mini-btn" onClick={() => void refreshClis()}>Rescan</button>
              </div>
              <div className="agent-cli-list">
                {CLI_AGENTS.map((c) => {
                  const det = detectedClis.find((d) => d.id === c.id);
                  const active = cliKind === c.id;
                  return (
                    <button
                      key={c.id}
                      className={`agent-cli-card ${active ? "active" : ""}`}
                      onClick={() => {
                        setMode("cli");
                        setCliKind(c.id as CliAgentId);
                      }}
                    >
                      <div className="agent-cli-card-top">
                        <strong>{c.label}</strong>
                        {c.id !== "custom" && (
                          <span className={`agent-badge ${det?.available ? "ok" : "dim"}`}>
                            {det?.available ? "Detected ✓" : "Not found"}
                          </span>
                        )}
                      </div>
                      <div className="agent-cli-hint">{c.hint}</div>
                      {det?.detectedPath && <div className="agent-cli-path">{det.detectedPath}</div>}
                    </button>
                  );
                })}
              </div>

              <label className="agent-field">
                <span>Model override (optional)</span>
                <input
                  value={cliModel}
                  onChange={(e) => setCliModel(e.target.value)}
                  placeholder="Leave blank to use CLI default"
                />
              </label>
              <label className="agent-field">
                <span>Binary path override {cliKind === "custom" ? "(required)" : "(optional)"}</span>
                <input
                  value={cliBinaryPath}
                  onChange={(e) => setCliBinaryPath(e.target.value)}
                  placeholder={cliKind === "custom" ? "/path/to/my-agent-cli" : "Auto-detected"}
                />
              </label>
              <label className="agent-field">
                <span>Extra CLI flags (optional{cliKind === "custom" ? " — supports {prompt}, {prompt_file}, {guide}, {pdf}" : ""})</span>
                <input
                  value={cliExtraArgs}
                  onChange={(e) => setCliExtraArgs(e.target.value)}
                  placeholder={cliKind === "custom" ? "--file {pdf} --prompt-file {prompt_file}" : ""}
                />
              </label>

              <div className="agent-two-col">
                <label className="agent-field">
                  <span>Author</span>
                  <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="AI Agent" />
                </label>
                <label className="agent-field">
                  <span>Layer</span>
                  <input value={defaultLayer} onChange={(e) => setDefaultLayer(e.target.value)} placeholder="AI Review" />
                </label>
              </div>

              <button
                className="mini-btn agent-primary-btn"
                onClick={() => {
                  setMode("cli");
                  setView("chat");
                }}
              >
                Use {CLI_AGENTS.find((c) => c.id === cliKind)?.label ?? cliKind} →
              </button>
            </div>
          )}

          {connectTab === "terminal" && (
            <div className="agent-setup-body">
              <div className="agent-hint">
                Let external terminal agents (Claude Code, Antigravity, Codex, Gemini CLI, Cursor) read PDFs, read existing markups, zoom into drawing regions with a coordinate grid, and write native foenixPDF markups directly from your CLI.
              </div>

              <div className="agent-section-label">1. Install Agent Skill (Automatic Instructions)</div>
              <button className="mini-btn agent-primary-btn" onClick={() => void handleInstallSkills()}>
                Install foenixPDF Skill for All Local CLIs
              </button>
              {skillMsg && <div className="agent-notice ok">{skillMsg}</div>}

              <div className="agent-section-label">2. MCP Server (stdio)</div>
              <div className="agent-row">
                <button
                  className="mini-btn"
                  style={{ flex: 1 }}
                  onClick={() =>
                    void copyText(
                      JSON.stringify(
                        guideInfo?.mcpConfig ?? { mcpServers: { foenixpdf: { command: "foenixpdf", args: ["--mcp"] } } },
                        null,
                        2,
                      ),
                      "MCP JSON config",
                    )
                  }
                >
                  Copy MCP JSON Config
                </button>
                <button
                  className="mini-btn"
                  style={{ flex: 1 }}
                  onClick={() => void copyText(guideInfo?.guide ?? "", "Agent Guide")}
                >
                  Copy Agent Guide
                </button>
              </div>
              <pre className="agent-code">
                {JSON.stringify(
                  guideInfo?.mcpConfig ?? { mcpServers: { foenixpdf: { command: "foenixpdf", args: ["--mcp"] } } },
                  null,
                  2,
                )}
              </pre>

              <div className="agent-section-label">3. Direct CLI Commands</div>
              <pre className="agent-code">
                {[
                  `"${guideInfo?.exePath ?? "foenixpdf"}" agent info file.pdf`,
                  `"${guideInfo?.exePath ?? "foenixpdf"}" agent markups file.pdf`,
                  `"${guideInfo?.exePath ?? "foenixpdf"}" agent render file.pdf --page 0 --out p1.png`,
                  `"${guideInfo?.exePath ?? "foenixpdf"}" agent add file.pdf --json '[...]'`,
                ].join("\n")}
              </pre>

              <div className="agent-section-label">4. Local HTTP MCP Bridge (Optional)</div>
              <div className="agent-row">
                <button className="mini-btn" style={{ flex: 1 }} onClick={() => void handleToggleLocalApi()}>
                  {httpApi.running ? "Stop Local MCP HTTP Server" : "Start Local MCP HTTP Server"}
                </button>
              </div>
              {httpApi.running && httpApi.url && (
                <div className="agent-notice ok">
                  <div>URL: <code>{httpApi.url}/api/mcp</code></div>
                  <div>Token: <code>{httpApi.token}</code></div>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="agent-chat-wrap">
          {!doc ? (
            <div className="panel-empty">Open a PDF to inspect and mark up with an AI agent.</div>
          ) : (
            <>
              {/* Active PDF context strip */}
              <div className="agent-context-bar">
                <div className="agent-context-meta" title={doc.path ?? doc.name}>
                  <strong>{doc.name}</strong>
                  <span>
                    p.{doc.currentPage + 1}/{doc.numPages} · {doc.markups.length} markup{doc.markups.length === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="agent-context-toggles">
                  <label className="agent-check" title="Allow agent to create, edit, reply to, and delete markups">
                    <input
                      type="checkbox"
                      checked={allowEdits}
                      onChange={(e) => setAllowEdits(e.target.checked)}
                    />
                    <span>Allow markups</span>
                  </label>
                  {mode === "api" && (
                    <label className="agent-check" title="Attach current page image with PDF-point coordinate grid">
                      <input
                        type="checkbox"
                        checked={includePageImage}
                        onChange={(e) => setIncludePageImage(e.target.checked)}
                      />
                      <span>Attach page</span>
                    </label>
                  )}
                  {doc.path && (
                    <button
                      className="mini-btn"
                      disabled={reloadingDisk || isRunning}
                      title="Sync markups added by an external terminal/MCP agent from disk"
                      onClick={() => void handleReloadMarkupsFromDisk()}
                    >
                      {reloadingDisk ? "…" : "Sync disk"}
                    </button>
                  )}
                </div>
              </div>

              {/* Conversation timeline */}
              <div className="agent-messages">
                {messages.length === 0 ? (
                  <div className="agent-empty-chat">
                    <div className="agent-empty-title">Ask your agent about this PDF</div>
                    <div className="agent-empty-sub">
                      Reads pages, zooms with a PDF-point grid, reads existing markups, and places editable foenixPDF markups.
                    </div>
                    <div className="agent-quick-prompts">
                      <button
                        className="agent-quick-btn"
                        disabled={isRunning}
                        onClick={() => handleSend("Read all existing markups in this PDF and summarize them by page, status, and priority.")}
                      >
                        Summarize existing markups
                      </button>
                      <button
                        className="agent-quick-btn"
                        disabled={isRunning}
                        onClick={() =>
                          handleSend(
                            `Inspect Page ${doc.currentPage + 1} closely (zoom in if needed), check existing markups, and add clear callouts for any issues or missing information.`,
                          )
                        }
                      >
                        Review current page &amp; add callouts
                      </button>
                      <button
                        className="agent-quick-btn"
                        disabled={isRunning}
                        onClick={() =>
                          handleSend(
                            `Read all text and notes on Page ${doc.currentPage + 1} and highlight the key requirements or dimensions.`,
                          )
                        }
                      >
                        Highlight key notes on this page
                      </button>
                    </div>
                  </div>
                ) : (
                  messages.map((m) => (
                    <div key={m.id} className={`agent-msg agent-msg-${m.role}`}>
                      <div className="agent-msg-head">
                        <span>{m.role === "user" ? "You" : m.role === "error" ? "Error" : (m.providerLabel || "Agent")}</span>
                        {m.canUndo && m.undoDepth != null && m.undoDepth === historyDepth && (
                          <button
                            className="agent-undo-link"
                            title="Undo markups made by this agent turn"
                            onClick={() => undo(doc.id)}
                          >
                            Undo edits
                          </button>
                        )}
                      </div>
                      {m.toolEvents && m.toolEvents.length > 0 && (
                        <details className="agent-tools-details">
                          <summary>
                            {m.toolEvents.length} tool action{m.toolEvents.length === 1 ? "" : "s"}
                          </summary>
                          <div className="agent-tools-list">
                            {m.toolEvents.map((t, i) => (
                              <div key={i} className={`agent-tool-row ${t.ok ? "ok" : "err"}`}>
                                <code>{t.name}</code>
                                <span>{t.summary}</span>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                      <div className="agent-msg-body">{m.text}</div>
                      {m.touchedMarkups && m.touchedMarkups.length > 0 && (
                        <div className="agent-markup-chips">
                          {m.touchedMarkups.map((c, idx) => (
                            <button
                              key={`${c.id}-${idx}`}
                              className={`agent-markup-chip action-${c.action}`}
                              title={`Jump to ${c.type} on Page ${c.page + 1}`}
                              onClick={() => jumpToAgentMarkup(doc.id, c.page, c.action === "deleted" ? undefined : c.id)}
                            >
                              <span className="agent-chip-act">{actionIcon(c.action)}</span>
                              <span className="agent-chip-type">{c.type}</span>
                              <span className="agent-chip-pg">p.{c.page + 1}</span>
                              <span className="agent-chip-txt">{c.label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  ))
                )}

                {isRunning && (
                  <div className="agent-live-bar">
                    <span className="agent-spinner" />
                    <span className="agent-live-text">{liveStatus || "Working…"}</span>
                    <button className="mini-btn danger" onClick={() => void stopAgentRun()}>
                      Stop
                    </button>
                  </div>
                )}
                <div ref={endRef} />
              </div>

              {/* Prompt composer */}
              <div className="agent-composer">
                <textarea
                  rows={3}
                  value={input}
                  disabled={isRunning}
                  placeholder={
                    configured
                      ? `Ask ${activeConnectionLabel()} to review, read markups, or mark up this PDF… (Enter to send)`
                      : "Click Connect above to choose an API provider or local subscription CLI…"
                  }
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                />
                <div className="agent-composer-row">
                  <span className="agent-composer-hint">Shift+Enter newline</span>
                  {isRunning ? (
                    <button className="mini-btn danger" onClick={() => void stopAgentRun()}>
                      Stop
                    </button>
                  ) : (
                    <button
                      className="mini-btn agent-primary-btn"
                      disabled={!input.trim()}
                      onClick={() => handleSend()}
                    >
                      Send
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
