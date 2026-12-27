import React, { useEffect, useMemo, useRef, useState } from "react";
import { open as shellOpen } from "@tauri-apps/plugin-shell";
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
  agentListModels,
  agentTestProvider,
  clipboardWriteText,
  isTauri,
  localApiStatus,
  startLocalApi,
  stopLocalApi,
  type ProviderModelOption,
} from "../../core/commands";

type PanelView = "chat" | "connect";
type ConnectTab = "api" | "cli" | "terminal";

const CUSTOM_MODEL_SENTINEL = "__custom_model__";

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
  const resetBaseUrl = useAgentStore((s) => s.resetBaseUrl);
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
  const [fetchingModels, setFetchingModels] = useState(false);
  const [liveModelsByProvider, setLiveModelsByProvider] = useState<
    Partial<Record<ApiProviderId, ProviderModelOption[]>>
  >({});
  const [fetchModelsMsg, setFetchModelsMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  const [customModelOpen, setCustomModelOpen] = useState(false);
  const [skillMsg, setSkillMsg] = useState<string | null>(null);
  const [httpApi, setHttpApi] = useState<{ running: boolean; url?: string; token?: string }>({ running: false });
  const [reloadingDisk, setReloadingDisk] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const lastAutoFetchKeyRef = useRef<string>("");
  const fetchReqIdRef = useRef<number>(0);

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
  const currentBaseUrl = baseUrls[provider] ?? providerMeta.defaultBaseUrl;
  const baseUrlTrimmed = currentBaseUrl.trim();
  const baseUrlValid = /^https?:\/\//i.test(baseUrlTrimmed);
  const isCustomBaseUrl = baseUrlTrimmed !== providerMeta.defaultBaseUrl;
  const configured = isConfigured();

  const availableClis = useMemo(
    () =>
      CLI_AGENTS.filter((meta) =>
        detectedClis.some((d) => d.id === meta.id && d.available),
      ),
    [detectedClis],
  );

  // Sort Subscription CLI cards so installed/ready tools appear right at the top.
  const sortedCliAgents = useMemo(() => {
    return [...CLI_AGENTS].sort((a, b) => {
      if (a.id === "custom") return 1;
      if (b.id === "custom") return -1;
      const aOk = detectedClis.some((d) => d.id === a.id && d.available) ? 0 : 1;
      const bOk = detectedClis.some((d) => d.id === b.id && d.available) ? 0 : 1;
      return aOk - bOk;
    });
  }, [detectedClis]);

  const selectedCliMeta = CLI_AGENTS.find((c) => c.id === cliKind) ?? CLI_AGENTS[0];
  const selectedCliDet = detectedClis.find((d) => d.id === cliKind);
  const canUseSelectedCli =
    cliKind === "custom"
      ? cliBinaryPath.trim().length > 0
      : Boolean(selectedCliDet?.available || cliBinaryPath.trim().length > 0);

  const canUseSelectedApi =
    currentModel.trim().length > 0 &&
    baseUrlValid &&
    (!providerMeta.keyRequired || currentApiKey.trim().length > 0);

  const liveModels = liveModelsByProvider[provider] ?? [];
  const hasLiveModels = liveModels.length > 0;
  const presetIds = useMemo(
    () => new Set(providerMeta.suggestedModels.map((m) => m.id)),
    [providerMeta],
  );
  const modelInDropdown = hasLiveModels
    ? liveModels.some((m) => m.id === currentModel)
    : presetIds.has(currentModel);
  const showCustomModelInput = customModelOpen || !modelInDropdown;
  const selectModelValue =
    !customModelOpen && modelInDropdown ? currentModel : CUSTOM_MODEL_SENTINEL;

  const canQueryModels =
    baseUrlValid &&
    (provider === "custom" || provider === "openrouter" || currentApiKey.trim().length > 0);

  // Automatically fetch live models from the provider as soon as an API key is pasted
  // (or immediately for OpenRouter / saved keys) so the dropdown never stays on stale presets.
  useEffect(() => {
    if (!isTauri || !hydrated || view !== "connect" || connectTab !== "api") return;
    if (!baseUrlValid) return;
    const keyTrim = currentApiKey.trim();
    const readyToAutoFetch =
      provider === "openrouter" ||
      (provider === "custom" && baseUrlValid) ||
      keyTrim.length >= 12;
    if (!readyToAutoFetch) return;

    const sig = `${provider}|${baseUrlTrimmed}|${keyTrim}`;
    if (lastAutoFetchKeyRef.current === sig) return;

    const timer = window.setTimeout(() => {
      lastAutoFetchKeyRef.current = sig;
      void handleFetchModels(true);
    }, 550);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, view, connectTab, provider, baseUrlTrimmed, baseUrlValid, currentApiKey]);

  const openExternalUrl = async (url: string) => {
    try {
      if (isTauri) await shellOpen(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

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

  const handleFetchModels = async (silent = false) => {
    if (!isTauri) {
      if (!silent) setFetchModelsMsg({ ok: false, msg: "Live model lookup requires the desktop app." });
      return;
    }
    if (!canQueryModels) {
      if (!silent) {
        setFetchModelsMsg({
          ok: false,
          msg: !baseUrlValid
            ? "Enter a valid http(s):// Endpoint URL in Step 2 first."
            : `Paste your ${providerMeta.shortLabel} API key in Step 2 first.`,
        });
      }
      return;
    }
    const reqId = ++fetchReqIdRef.current;
    const targetProvider = provider;
    setFetchingModels(true);
    if (!silent) setFetchModelsMsg(null);
    try {
      const list = await agentListModels({
        provider: targetProvider,
        apiKey: currentApiKey,
        baseUrl: currentBaseUrl.trim() || undefined,
        model: currentModel.trim() || providerMeta.defaultModel,
      });
      if (reqId !== fetchReqIdRef.current) return;
      setLiveModelsByProvider((prev) => ({ ...prev, [targetProvider]: list }));
      // If the currently stored model isn't in the live provider catalog (e.g. an older default),
      // automatically switch to the newest live model unless the user opened custom input.
      const liveCur = (useAgentStore.getState().models[targetProvider] ?? "").trim();
      if (!customModelOpen && list.length > 0 && !list.some((m) => m.id === liveCur)) {
        setModel(targetProvider, list[0].id);
      }
      setFetchModelsMsg({
        ok: true,
        msg: `Showing ${list.length} live model${list.length === 1 ? "" : "s"} from ${providerMeta.shortLabel} (newest first).`,
      });
    } catch (e) {
      if (reqId !== fetchReqIdRef.current) return;
      if (!silent) setFetchModelsMsg({ ok: false, msg: String(e) });
    } finally {
      if (reqId === fetchReqIdRef.current) setFetchingModels(false);
    }
  };

  const handleTestProvider = async () => {
    if (!isTauri) {
      setTestResult({ ok: false, msg: "Provider test requires the desktop app." });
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
      // Quietly populate live models on a successful test if not already loaded
      if (!liveModelsByProvider[provider]?.length) {
        void handleFetchModels(true);
      }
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
      setSkillMsg(
        `Installed skill to ${res.installed.length} agent directories (Claude, Antigravity, Gemini, Codex, OpenCode).`,
      );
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
            if (view === "connect" && configured) {
              setView("chat");
            } else {
              setConnectTab(mode === "cli" ? "cli" : "api");
              setView("connect");
            }
          }}
        >
          <span className="agent-dot" />
          <span className="agent-conn-label">
            {configured ? activeConnectionLabel() : "Not connected yet"}
          </span>
        </button>
        <div className="agent-header-actions">
          {view === "connect" ? (
            configured && (
              <button
                className="mini-btn"
                title="Return to chat"
                onClick={() => setView("chat")}
              >
                ← Chat
              </button>
            )
          ) : (
            <button
              className="mini-btn"
              title="Change AI provider, model, subscription CLI, or MCP setup"
              onClick={() => {
                setConnectTab(mode === "cli" ? "cli" : "api");
                setView("connect");
              }}
            >
              Settings
            </button>
          )}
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
              role="tab"
              aria-selected={connectTab === "api"}
              className={`agent-subtab ${connectTab === "api" ? "active" : ""}`}
              onClick={() => setConnectTab("api")}
            >
              API Keys
            </button>
            <button
              role="tab"
              aria-selected={connectTab === "cli"}
              className={`agent-subtab ${connectTab === "cli" ? "active" : ""}`}
              onClick={() => {
                setConnectTab("cli");
                void refreshClis();
              }}
            >
              <span>Subscription CLI</span>
              {availableClis.length > 0 && (
                <span
                  className="agent-tab-count"
                  title={`${availableClis.length} installed CLI tool(s) detected`}
                >
                  {availableClis.length}
                </span>
              )}
            </button>
            <button
              role="tab"
              aria-selected={connectTab === "terminal"}
              className={`agent-subtab ${connectTab === "terminal" ? "active" : ""}`}
              onClick={() => setConnectTab("terminal")}
            >
              Terminal / MCP
            </button>
          </div>

          {connectTab === "api" && (
            <div className="agent-setup-body">
              <div className="agent-guide-card">
                <div className="agent-guide-title">Connect directly with an API key</div>
                <div className="agent-guide-text">
                  Fastest way to chat with your PDF, zoom into drawings, and place markups. Follow the 3 steps below.
                </div>
                {availableClis.length > 0 ? (
                  <button
                    className="agent-switch-banner"
                    onClick={() => {
                      setConnectTab("cli");
                      void refreshClis();
                    }}
                  >
                    <span className="agent-switch-dot" />
                    <span>
                      <strong>
                        {availableClis[0].label}
                        {availableClis.length > 1 ? ` (+${availableClis.length - 1} more)` : ""}
                      </strong>{" "}
                      detected on this computer — use your existing subscription (no API key) →
                    </span>
                  </button>
                ) : (
                  <div className="agent-guide-alt">
                    Already pay for Claude Pro, ChatGPT Plus, or Gemini?{" "}
                    <button
                      className="agent-link-btn"
                      onClick={() => {
                        setConnectTab("cli");
                        void refreshClis();
                      }}
                    >
                      Use Subscription CLI instead →
                    </button>
                  </div>
                )}
              </div>

              {/* Step 1: Choose Provider */}
              <div className="agent-step-head">
                <span className="agent-step-num">1</span>
                <span className="agent-step-title">Choose a Provider</span>
              </div>
              <div className="agent-provider-grid">
                {API_PROVIDERS.map((p) => {
                  const hasKey = Boolean((apiKeys[p.id] ?? "").trim());
                  return (
                    <button
                      key={p.id}
                      className={`agent-provider-btn ${provider === p.id ? "active" : ""}`}
                      onClick={() => {
                        setProvider(p.id as ApiProviderId);
                        setTestResult(null);
                        setFetchModelsMsg(null);
                        setCustomModelOpen(false);
                      }}
                    >
                      <div className="agent-provider-top">
                        <span className="agent-provider-name">{p.shortLabel}</span>
                        {hasKey && (
                          <span className="agent-key-check" title="API key saved">
                            ✓
                          </span>
                        )}
                      </div>
                      <span className="agent-provider-sub">{p.subtitle}</span>
                    </button>
                  );
                })}
              </div>

              {/* Step 2: API Key & Endpoint URL */}
              <div className="agent-step-head">
                <span className="agent-step-num">2</span>
                <span className="agent-step-title">
                  {provider === "custom" ? "Endpoint & Key" : "API Key & Endpoint"}
                </span>
                {providerMeta.keyUrl && (
                  <button
                    className="agent-link-btn agent-step-action"
                    onClick={() => void openExternalUrl(providerMeta.keyUrl!)}
                  >
                    {providerMeta.keyUrlLabel ?? "Get key ↗"}
                  </button>
                )}
              </div>
              <div className="agent-hint">{providerMeta.setupTip}</div>

              <label className="agent-field">
                <span>API Key {providerMeta.keyRequired ? "" : "(optional)"}</span>
                <div className="agent-row">
                  <input
                    type={showKey ? "text" : "password"}
                    value={currentApiKey}
                    onChange={(e) => {
                      setApiKey(provider, e.target.value);
                      setTestResult(null);
                    }}
                    placeholder={providerMeta.keyPlaceholder}
                    autoComplete="off"
                  />
                  <button className="mini-btn" onClick={() => setShowKey((v) => !v)}>
                    {showKey ? "Hide" : "Show"}
                  </button>
                </div>
                <span className="agent-micro-note">Stored privately on this device only.</span>
              </label>

              <div className="agent-field">
                <div className="agent-field-head">
                  <label htmlFor={`agent-endpoint-${provider}`}>Endpoint URL</label>
                  {isCustomBaseUrl ? (
                    <button
                      type="button"
                      className="agent-link-btn"
                      title={`Restore default (${providerMeta.defaultBaseUrl})`}
                      onClick={() => {
                        resetBaseUrl(provider);
                        setTestResult(null);
                        setFetchModelsMsg(null);
                      }}
                    >
                      Reset to default
                    </button>
                  ) : (
                    <span className="agent-default-tag">Default</span>
                  )}
                </div>
                <input
                  id={`agent-endpoint-${provider}`}
                  className="agent-url-input"
                  value={currentBaseUrl}
                  spellCheck={false}
                  onChange={(e) => {
                    setBaseUrl(provider, e.target.value);
                    setTestResult(null);
                    setFetchModelsMsg(null);
                  }}
                  placeholder={providerMeta.defaultBaseUrl}
                />
              </div>

              {/* Step 3: Choose a Model */}
              <div className="agent-step-head">
                <span className="agent-step-num">3</span>
                <span className="agent-step-title">Choose a Model</span>
                <button
                  className="mini-btn agent-step-action"
                  disabled={fetchingModels || !canQueryModels}
                  title={
                    !baseUrlValid
                      ? "Enter a valid http(s):// Endpoint URL first"
                      : !canQueryModels
                        ? `Paste your ${providerMeta.shortLabel} API key first to load live models`
                        : `Refresh live models from ${baseUrlTrimmed}`
                  }
                  onClick={() => {
                    lastAutoFetchKeyRef.current = "";
                    void handleFetchModels(false);
                  }}
                >
                  {fetchingModels ? "Loading…" : hasLiveModels ? "Refresh" : "Load live list"}
                </button>
              </div>
              <div className="agent-field">
                <select
                  aria-label="Choose AI model"
                  value={selectModelValue}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === CUSTOM_MODEL_SENTINEL) {
                      setCustomModelOpen(true);
                    } else {
                      setCustomModelOpen(false);
                      setModel(provider, val);
                    }
                    setTestResult(null);
                  }}
                >
                  {hasLiveModels ? (
                    <optgroup label={`Live models from ${providerMeta.shortLabel} (${liveModels.length})`}>
                      {liveModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </optgroup>
                  ) : (
                    <optgroup label="Fallback presets (paste key to auto-load latest)">
                      {providerMeta.suggestedModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Other">
                    <option value={CUSTOM_MODEL_SENTINEL}>
                      {!modelInDropdown && currentModel
                        ? `Custom: ${currentModel}`
                        : "Enter custom model ID…"}
                    </option>
                  </optgroup>
                </select>
                {showCustomModelInput && (
                  <input
                    value={currentModel}
                    onChange={(e) => {
                      setModel(provider, e.target.value);
                      setTestResult(null);
                    }}
                    placeholder={providerMeta.defaultModel}
                    aria-label="Custom model ID"
                  />
                )}
                {!hasLiveModels && !fetchModelsMsg && provider !== "custom" && (
                  <span className="agent-micro-note">
                    {provider === "openrouter"
                      ? "Live model list loads automatically from OpenRouter."
                      : `Paste your ${providerMeta.shortLabel} key above to automatically fetch the latest live models.`}
                  </span>
                )}
              </div>
              {fetchModelsMsg && (
                <div className={`agent-notice ${fetchModelsMsg.ok ? "ok" : "err"}`}>
                  {fetchModelsMsg.msg}
                </div>
              )}

              {/* Step 4: Test & Connect */}
              <div className="agent-row agent-connect-actions">
                <button
                  className="mini-btn"
                  disabled={testing || !canUseSelectedApi}
                  title={!canUseSelectedApi ? "Enter an API key and model first" : "Verify your key and model"}
                  onClick={() => void handleTestProvider()}
                >
                  {testing ? "Testing…" : "Test Connection"}
                </button>
                <button
                  className="mini-btn agent-primary-btn"
                  style={{ flex: 1 }}
                  disabled={!canUseSelectedApi}
                  onClick={() => {
                    setMode("api");
                    setView("chat");
                  }}
                >
                  Connect &amp; Chat →
                </button>
              </div>
              {!canUseSelectedApi && (
                <div className="agent-ready-cue">
                  {!baseUrlValid
                    ? "Enter a valid http:// or https:// Endpoint URL in Step 2 (or click Reset to default)."
                    : providerMeta.keyRequired && !currentApiKey.trim()
                      ? `Paste your ${providerMeta.shortLabel} API key in Step 2 to connect.`
                      : "Enter a model name in Step 3 to connect."}
                </div>
              )}
              {testResult && (
                <div className={`agent-notice ${testResult.ok ? "ok" : "err"}`}>{testResult.msg}</div>
              )}

              {/* Collapsible Advanced Settings */}
              <details className="agent-advanced">
                <summary>Advanced (Markup Author &amp; Layer)</summary>
                <div className="agent-advanced-body">
                  <div className="agent-two-col">
                    <label className="agent-field">
                      <span>Markup Author</span>
                      <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="AI Agent" />
                    </label>
                    <label className="agent-field">
                      <span>Markup Layer</span>
                      <input
                        value={defaultLayer}
                        onChange={(e) => setDefaultLayer(e.target.value)}
                        placeholder="AI Review"
                      />
                    </label>
                  </div>
                </div>
              </details>
            </div>
          )}

          {connectTab === "cli" && (
            <div className="agent-setup-body">
              <div className="agent-guide-card">
                <div className="agent-guide-title">Use your existing AI subscription</div>
                <div className="agent-guide-text">
                  Reuse a signed-in CLI tool on your computer (Claude Pro/Max, ChatGPT Plus/Pro, Google AI, or Antigravity) — <strong>no API key or extra credits needed</strong>. Edits apply live with Ctrl+Z undo.
                </div>
              </div>

              <div className="agent-step-head">
                <span className="agent-step-num">1</span>
                <span className="agent-step-title">Pick an Installed CLI</span>
                <button className="mini-btn agent-step-action" onClick={() => void refreshClis()}>
                  Rescan
                </button>
              </div>
              <div className="agent-cli-list">
                {sortedCliAgents.map((c) => {
                  const det = detectedClis.find((d) => d.id === c.id);
                  const active = cliKind === c.id;
                  return (
                    <button
                      key={c.id}
                      className={`agent-cli-card ${active ? "active" : ""}`}
                      onClick={() => setCliKind(c.id as CliAgentId)}
                    >
                      <div className="agent-cli-card-top">
                        <strong>{c.label}</strong>
                        {c.id !== "custom" && (
                          <span className={`agent-badge ${det?.available ? "ok" : "dim"}`}>
                            {det?.available ? "Ready ✓" : "Not installed"}
                          </span>
                        )}
                      </div>
                      <div className="agent-cli-hint">{c.hint}</div>
                      {det?.detectedPath && <div className="agent-cli-path">{det.detectedPath}</div>}
                    </button>
                  );
                })}
              </div>

              {cliKind !== "custom" && !canUseSelectedCli && (
                <div className="agent-install-box">
                  <div className="agent-install-title">How to set up {selectedCliMeta.label}</div>
                  <div className="agent-hint">{selectedCliMeta.installNote}</div>
                  {selectedCliMeta.installCmd && (
                    <div className="agent-install-cmd-row">
                      <code className="agent-install-cmd">{selectedCliMeta.installCmd}</code>
                      <button
                        className="mini-btn"
                        onClick={() => void copyText(selectedCliMeta.installCmd!, "install command")}
                      >
                        Copy
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div className="agent-step-head">
                <span className="agent-step-num">2</span>
                <span className="agent-step-title">Start Chatting</span>
              </div>
              <button
                className="mini-btn agent-primary-btn"
                disabled={!canUseSelectedCli}
                onClick={() => {
                  setMode("cli");
                  setView("chat");
                }}
              >
                Use {selectedCliMeta.label} →
              </button>
              {!canUseSelectedCli && (
                <div className="agent-ready-cue">
                  {cliKind === "custom"
                    ? "Enter the CLI binary path in Advanced below to connect."
                    : `Install ${selectedCliMeta.label} above (or pick a Ready ✓ tool), then click Rescan.`}
                </div>
              )}

              <details className="agent-advanced" open={cliKind === "custom"}>
                <summary>Advanced (Model, Binary Path, Flags &amp; Markup Defaults)</summary>
                <div className="agent-advanced-body">
                  <label className="agent-field">
                    <span>Model override (optional)</span>
                    <input
                      value={cliModel}
                      onChange={(e) => setCliModel(e.target.value)}
                      placeholder="Leave blank to use CLI default"
                    />
                  </label>
                  <label className="agent-field">
                    <span>Binary path {cliKind === "custom" ? "(required)" : "(optional override)"}</span>
                    <input
                      value={cliBinaryPath}
                      onChange={(e) => setCliBinaryPath(e.target.value)}
                      placeholder={cliKind === "custom" ? "/path/to/my-agent-cli" : "Auto-detected"}
                    />
                  </label>
                  <label className="agent-field">
                    <span>
                      Extra CLI flags (optional
                      {cliKind === "custom" ? " — supports {prompt}, {prompt_file}, {guide}, {pdf}" : ""})
                    </span>
                    <input
                      value={cliExtraArgs}
                      onChange={(e) => setCliExtraArgs(e.target.value)}
                      placeholder={cliKind === "custom" ? "--file {pdf} --prompt-file {prompt_file}" : ""}
                    />
                  </label>
                  <div className="agent-two-col">
                    <label className="agent-field">
                      <span>Markup Author</span>
                      <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="AI Agent" />
                    </label>
                    <label className="agent-field">
                      <span>Markup Layer</span>
                      <input
                        value={defaultLayer}
                        onChange={(e) => setDefaultLayer(e.target.value)}
                        placeholder="AI Review"
                      />
                    </label>
                  </div>
                </div>
              </details>
            </div>
          )}

          {connectTab === "terminal" && (
            <div className="agent-setup-body">
              <div className="agent-guide-card">
                <div className="agent-guide-title">Work from your terminal agent</div>
                <div className="agent-guide-text">
                  Use this if you prefer running Claude Code, Antigravity, Codex, Gemini CLI, or Cursor in your own terminal and want it to read and mark up PDFs directly.
                </div>
              </div>

              <div className="agent-step-head">
                <span className="agent-step-num">1</span>
                <span className="agent-step-title">Install Automatic Agent Instructions</span>
              </div>
              <div className="agent-hint">
                Installs the foenixPDF skill into your local CLI directories so your terminal agent automatically knows how to inspect pages, read existing markups, and add native markups.
              </div>
              <button className="mini-btn agent-primary-btn" onClick={() => void handleInstallSkills()}>
                Install foenixPDF Skill for All Local CLIs
              </button>
              {skillMsg && <div className="agent-notice ok">{skillMsg}</div>}

              <div className="agent-step-head">
                <span className="agent-step-num">2</span>
                <span className="agent-step-title">Connect via MCP (Optional)</span>
              </div>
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
                  Copy MCP JSON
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

              <details className="agent-advanced">
                <summary>Direct CLI Examples &amp; Local HTTP MCP Bridge</summary>
                <div className="agent-advanced-body">
                  <div className="agent-section-label">Direct CLI Commands</div>
                  <pre className="agent-code">
                    {[
                      `"${guideInfo?.exePath ?? "foenixpdf"}" agent info file.pdf`,
                      `"${guideInfo?.exePath ?? "foenixpdf"}" agent markups file.pdf`,
                      `"${guideInfo?.exePath ?? "foenixpdf"}" agent render file.pdf --page 0 --out p1.png`,
                      `"${guideInfo?.exePath ?? "foenixpdf"}" agent add file.pdf --json '[...]'`,
                    ].join("\n")}
                  </pre>

                  <div className="agent-section-label">Local HTTP MCP Server</div>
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
              </details>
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
                      : "Click Settings above to connect an API provider or local subscription CLI…"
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
