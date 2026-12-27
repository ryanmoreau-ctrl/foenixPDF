import { create } from "zustand";
import {
  agentDetectClis,
  agentGetGuideInfo,
  isTauri,
  readAppFile,
  writeAppFile,
  type AgentGuideInfo,
  type DetectedCli,
} from "../core/commands";
import type { MarkupType } from "../types";

export type AgentConnectionMode = "api" | "cli";
export type ApiProviderId = "google" | "anthropic" | "openai" | "grok" | "openrouter" | "custom";
export type CliAgentId = "claude" | "gemini" | "codex" | "agy" | "opencode" | "custom";

export interface ProviderMeta {
  id: ApiProviderId;
  label: string;
  shortLabel: string;
  defaultModel: string;
  suggestedModels: string[];
  defaultBaseUrl: string;
  keyPlaceholder: string;
  keyRequired: boolean;
}

export const API_PROVIDERS: ProviderMeta[] = [
  {
    id: "google",
    label: "Google (Gemini)",
    shortLabel: "Google",
    defaultModel: "gemini-2.5-pro",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash"],
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    keyPlaceholder: "AIza…",
    keyRequired: true,
  },
  {
    id: "anthropic",
    label: "Claude (Anthropic)",
    shortLabel: "Claude",
    defaultModel: "claude-sonnet-4-5",
    suggestedModels: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"],
    defaultBaseUrl: "https://api.anthropic.com",
    keyPlaceholder: "sk-ant-…",
    keyRequired: true,
  },
  {
    id: "openai",
    label: "OpenAI",
    shortLabel: "OpenAI",
    defaultModel: "gpt-4.1",
    suggestedModels: ["gpt-5", "gpt-4.1", "gpt-4o", "o4-mini"],
    defaultBaseUrl: "https://api.openai.com/v1",
    keyPlaceholder: "sk-…",
    keyRequired: true,
  },
  {
    id: "grok",
    label: "Grok (xAI)",
    shortLabel: "Grok",
    defaultModel: "grok-3",
    suggestedModels: ["grok-4", "grok-3", "grok-2-vision-1212"],
    defaultBaseUrl: "https://api.x.ai/v1",
    keyPlaceholder: "xai-…",
    keyRequired: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter (Any Model)",
    shortLabel: "OpenRouter",
    defaultModel: "anthropic/claude-sonnet-4.5",
    suggestedModels: [
      "anthropic/claude-sonnet-4.5",
      "google/gemini-2.5-pro",
      "openai/gpt-4.1",
      "x-ai/grok-3",
      "qwen/qwen2.5-vl-72b-instruct",
    ],
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    keyPlaceholder: "sk-or-v1-…",
    keyRequired: true,
  },
  {
    id: "custom",
    label: "Custom / Local (OpenAI-Compatible)",
    shortLabel: "Custom",
    defaultModel: "llama3.2-vision",
    suggestedModels: ["llama3.2-vision", "qwen2.5vl", "gemma3:27b"],
    defaultBaseUrl: "http://localhost:11434/v1",
    keyPlaceholder: "(optional for local Ollama / LM Studio)",
    keyRequired: false,
  },
];

export const CLI_AGENTS: { id: CliAgentId; label: string; hint: string }[] = [
  { id: "claude", label: "Claude Code", hint: "Claude Pro / Max subscription (native MCP)" },
  { id: "gemini", label: "Gemini CLI", hint: "Google AI / Gemini subscription" },
  { id: "codex", label: "Codex CLI", hint: "ChatGPT Plus / Pro subscription" },
  { id: "agy", label: "Antigravity CLI", hint: "Google Antigravity (agy)" },
  { id: "opencode", label: "OpenCode", hint: "OpenCode multi-provider CLI" },
  { id: "custom", label: "Custom CLI", hint: "Any local CLI command ({prompt}, {pdf})" },
];

export interface AgentToolEvent {
  name: string;
  summary: string;
  ok: boolean;
}

export interface AgentMarkupChip {
  id: string;
  page: number;
  type: MarkupType | string;
  label: string;
  action: "added" | "updated" | "replied" | "deleted";
}

export interface AgentChatMessage {
  id: string;
  role: "user" | "assistant" | "error";
  text: string;
  timestamp: number;
  providerLabel?: string;
  toolEvents?: AgentToolEvent[];
  touchedMarkups?: AgentMarkupChip[];
  canUndo?: boolean;
  /** Exact `histories[docId].past.length` right after this turn committed, so Undo only appears while still on top of the stack. */
  undoDepth?: number;
}

interface PersistedAgentConfig {
  mode: AgentConnectionMode;
  provider: ApiProviderId;
  apiKeys: Partial<Record<ApiProviderId, string>>;
  models: Partial<Record<ApiProviderId, string>>;
  baseUrls: Partial<Record<ApiProviderId, string>>;
  cliKind: CliAgentId;
  cliBinaryPath: string;
  cliModel: string;
  cliExtraArgs: string;
  author: string;
  defaultLayer: string;
  allowEdits: boolean;
  includePageImage: boolean;
}

const AGENT_CONFIG_FILE = "agent-config.json";

let persistInFlight: Promise<void> | null = null;
let persistDirty = false;

function mergeProviderMap(
  base: Record<ApiProviderId, string>,
  raw: unknown,
): Record<ApiProviderId, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const next = { ...base };
  for (const p of API_PROVIDERS) {
    const val = (raw as Record<string, unknown>)[p.id];
    if (typeof val === "string") next[p.id] = val;
  }
  return next;
}

const DEFAULT_MODELS: Record<ApiProviderId, string> = {
  google: "gemini-2.5-pro",
  anthropic: "claude-sonnet-4-5",
  openai: "gpt-4.1",
  grok: "grok-3",
  openrouter: "anthropic/claude-sonnet-4.5",
  custom: "llama3.2-vision",
};

interface AgentState {
  hydrated: boolean;
  mode: AgentConnectionMode;
  provider: ApiProviderId;
  apiKeys: Record<ApiProviderId, string>;
  models: Record<ApiProviderId, string>;
  baseUrls: Record<ApiProviderId, string>;
  cliKind: CliAgentId;
  cliBinaryPath: string;
  cliModel: string;
  cliExtraArgs: string;
  author: string;
  defaultLayer: string;
  allowEdits: boolean;
  includePageImage: boolean;

  detectedClis: DetectedCli[];
  guideInfo: AgentGuideInfo | null;

  threads: Record<string, AgentChatMessage[]>;
  runningDocId: string | null;
  activeRunId: string | null;
  liveStatus: string;
  abortRequested: boolean;

  hydrate: () => Promise<void>;
  refreshClis: () => Promise<void>;
  persist: () => Promise<void>;

  setMode: (mode: AgentConnectionMode) => void;
  setProvider: (provider: ApiProviderId) => void;
  setApiKey: (provider: ApiProviderId, key: string) => void;
  setModel: (provider: ApiProviderId, model: string) => void;
  setBaseUrl: (provider: ApiProviderId, url: string) => void;
  setCliKind: (cli: CliAgentId) => void;
  setCliBinaryPath: (path: string) => void;
  setCliModel: (model: string) => void;
  setCliExtraArgs: (args: string) => void;
  setAuthor: (author: string) => void;
  setDefaultLayer: (layer: string) => void;
  setAllowEdits: (allow: boolean) => void;
  setIncludePageImage: (inc: boolean) => void;

  appendMessage: (docId: string, msg: AgentChatMessage) => void;
  clearThread: (docId: string) => void;
  setRunning: (docId: string | null, runId?: string | null, status?: string) => void;
  setLiveStatus: (status: string) => void;
  requestAbort: () => void;

  isConfigured: () => boolean;
  activeConnectionLabel: () => string;
}

export const useAgentStore = create<AgentState>((set, get) => ({
  hydrated: false,
  mode: "api",
  provider: "google",
  apiKeys: { google: "", anthropic: "", openai: "", grok: "", openrouter: "", custom: "" },
  models: { ...DEFAULT_MODELS },
  baseUrls: { google: "", anthropic: "", openai: "", grok: "", openrouter: "", custom: "http://localhost:11434/v1" },
  cliKind: "claude",
  cliBinaryPath: "",
  cliModel: "",
  cliExtraArgs: "",
  author: "AI Agent",
  defaultLayer: "AI Review",
  allowEdits: true,
  includePageImage: true,

  detectedClis: [],
  guideInfo: null,

  threads: {},
  runningDocId: null,
  activeRunId: null,
  liveStatus: "",
  abortRequested: false,

  async hydrate() {
    if (get().hydrated) return;
    try {
      const raw = await readAppFile(AGENT_CONFIG_FILE);
      if (raw) {
        const parsedRaw: unknown = JSON.parse(raw);
        if (parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)) {
          const parsed = parsedRaw as Partial<PersistedAgentConfig>;
          set((s) => ({
            mode: parsed.mode === "cli" ? "cli" : parsed.mode === "api" ? "api" : s.mode,
            provider: API_PROVIDERS.some((p) => p.id === parsed.provider) ? (parsed.provider as ApiProviderId) : s.provider,
            apiKeys: mergeProviderMap(s.apiKeys, parsed.apiKeys),
            models: mergeProviderMap(s.models, parsed.models),
            baseUrls: mergeProviderMap(s.baseUrls, parsed.baseUrls),
            cliKind: CLI_AGENTS.some((c) => c.id === parsed.cliKind) ? (parsed.cliKind as CliAgentId) : s.cliKind,
            cliBinaryPath: typeof parsed.cliBinaryPath === "string" ? parsed.cliBinaryPath : s.cliBinaryPath,
            cliModel: typeof parsed.cliModel === "string" ? parsed.cliModel : s.cliModel,
            cliExtraArgs: typeof parsed.cliExtraArgs === "string" ? parsed.cliExtraArgs : s.cliExtraArgs,
            author: typeof parsed.author === "string" ? parsed.author : s.author,
            defaultLayer: typeof parsed.defaultLayer === "string" ? parsed.defaultLayer : s.defaultLayer,
            allowEdits: typeof parsed.allowEdits === "boolean" ? parsed.allowEdits : s.allowEdits,
            includePageImage: typeof parsed.includePageImage === "boolean" ? parsed.includePageImage : s.includePageImage,
          }));
        }
      }
    } catch {
      // ignore malformed settings
    }
    if (isTauri) {
      await get().refreshClis();
      void agentGetGuideInfo()
        .then((guideInfo) => set({ guideInfo }))
        .catch(() => {});
    }
    set({ hydrated: true });
  },

  async refreshClis() {
    if (!isTauri) return;
    try {
      const detectedClis = await agentDetectClis();
      set({ detectedClis });
    } catch {
      // ignore
    }
  },

  async persist() {
    persistDirty = true;
    if (persistInFlight) {
      await persistInFlight;
      return;
    }
    const flush = async () => {
      try {
        while (persistDirty) {
          persistDirty = false;
          const s = get();
          const cfg: PersistedAgentConfig = {
            mode: s.mode,
            provider: s.provider,
            apiKeys: s.apiKeys,
            models: s.models,
            baseUrls: s.baseUrls,
            cliKind: s.cliKind,
            cliBinaryPath: s.cliBinaryPath,
            cliModel: s.cliModel,
            cliExtraArgs: s.cliExtraArgs,
            author: s.author,
            defaultLayer: s.defaultLayer,
            allowEdits: s.allowEdits,
            includePageImage: s.includePageImage,
          };
          await writeAppFile(AGENT_CONFIG_FILE, JSON.stringify(cfg, null, 2), { private: true });
        }
      } catch {
        // avoid unhandled promise rejection if disk write fails mid-edit
      } finally {
        persistInFlight = null;
      }
    };
    persistInFlight = flush();
    await persistInFlight;
  },

  setMode(mode) {
    set({ mode });
    void get().persist();
  },
  setProvider(provider) {
    set({ provider });
    void get().persist();
  },
  setApiKey(provider, key) {
    set((s) => ({ apiKeys: { ...s.apiKeys, [provider]: key } }));
    void get().persist();
  },
  setModel(provider, model) {
    set((s) => ({ models: { ...s.models, [provider]: model } }));
    void get().persist();
  },
  setBaseUrl(provider, url) {
    set((s) => ({ baseUrls: { ...s.baseUrls, [provider]: url } }));
    void get().persist();
  },
  setCliKind(cliKind) {
    set({ cliKind });
    void get().persist();
  },
  setCliBinaryPath(cliBinaryPath) {
    set({ cliBinaryPath });
    void get().persist();
  },
  setCliModel(cliModel) {
    set({ cliModel });
    void get().persist();
  },
  setCliExtraArgs(cliExtraArgs) {
    set({ cliExtraArgs });
    void get().persist();
  },
  setAuthor(author) {
    set({ author });
    void get().persist();
  },
  setDefaultLayer(defaultLayer) {
    set({ defaultLayer });
    void get().persist();
  },
  setAllowEdits(allowEdits) {
    set({ allowEdits });
    void get().persist();
  },
  setIncludePageImage(includePageImage) {
    set({ includePageImage });
    void get().persist();
  },

  appendMessage(docId, msg) {
    set((s) => ({
      threads: {
        ...s.threads,
        [docId]: [...(s.threads[docId] ?? []), msg],
      },
    }));
  },

  clearThread(docId) {
    set((s) => {
      const next = { ...s.threads };
      delete next[docId];
      return { threads: next };
    });
  },

  setRunning(docId, runId = null, status = "") {
    set({
      runningDocId: docId,
      activeRunId: runId,
      liveStatus: status,
      abortRequested: false,
    });
  },

  setLiveStatus(liveStatus) {
    set({ liveStatus });
  },

  requestAbort() {
    set({ abortRequested: true, liveStatus: "Stopping…" });
  },

  isConfigured() {
    const s = get();
    if (s.mode === "api") {
      const meta = API_PROVIDERS.find((p) => p.id === s.provider);
      const model = (s.models[s.provider] ?? "").trim();
      if (!model) return false;
      if (meta?.keyRequired && !(s.apiKeys[s.provider] ?? "").trim()) return false;
      return true;
    }
    if (s.cliKind === "custom") return s.cliBinaryPath.trim().length > 0;
    const found = s.detectedClis.find((c) => c.id === s.cliKind);
    return Boolean(found?.available || s.cliBinaryPath.trim().length > 0);
  },

  activeConnectionLabel() {
    const s = get();
    if (s.mode === "api") {
      const meta = API_PROVIDERS.find((p) => p.id === s.provider);
      const m = (s.models[s.provider] || meta?.defaultModel || "").trim();
      return `${meta?.shortLabel ?? s.provider} · ${m}`;
    }
    const meta = CLI_AGENTS.find((c) => c.id === s.cliKind);
    return `${meta?.label ?? s.cliKind} (CLI)`;
  },
}));
