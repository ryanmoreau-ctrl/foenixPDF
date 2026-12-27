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

export interface ModelPreset {
  id: string;
  label: string;
  recommended?: boolean;
}

export interface ProviderMeta {
  id: ApiProviderId;
  label: string;
  shortLabel: string;
  subtitle: string;
  defaultModel: string;
  suggestedModels: ModelPreset[];
  defaultBaseUrl: string;
  keyPlaceholder: string;
  keyRequired: boolean;
  keyUrl?: string;
  keyUrlLabel?: string;
  setupTip: string;
}

export const API_PROVIDERS: ProviderMeta[] = [
  {
    id: "google",
    label: "Google (Gemini)",
    shortLabel: "Google",
    subtitle: "Gemini · AI Studio",
    defaultModel: "gemini-4-neon",
    suggestedModels: [
      { id: "gemini-4-neon", label: "Gemini 4 Neon (gemini-4-neon)", recommended: true },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon (gemini-4-carbon)" },
      { id: "gemini-helium", label: "Gemini Helium (gemini-helium)" },
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash (gemini-3.8-flash)" },
    ],
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    keyPlaceholder: "AIza…",
    keyRequired: true,
    keyUrl: "https://aistudio.google.com/apikey",
    keyUrlLabel: "Get Google key ↗",
    setupTip: "Paste a Google AI Studio key (or use Subscription CLI → Antigravity CLI with your existing plan). Models auto-load from your account.",
  },
  {
    id: "anthropic",
    label: "Claude (Anthropic)",
    shortLabel: "Claude",
    subtitle: "Anthropic API",
    defaultModel: "claude-sonnet-5-6",
    suggestedModels: [
      { id: "claude-opus-5-6", label: "Claude Opus 5.6 (claude-opus-5-6)", recommended: true },
      { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6 (claude-sonnet-5-6)" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (claude-haiku-5-5)" },
      { id: "claude-fable-5-2", label: "Claude Fable 5.2 (claude-fable-5-2)" },
    ],
    defaultBaseUrl: "https://api.anthropic.com",
    keyPlaceholder: "sk-ant-…",
    keyRequired: true,
    keyUrl: "https://console.anthropic.com/settings/keys",
    keyUrlLabel: "Get Claude key ↗",
    setupTip: "Uses Anthropic API credits (for Claude Pro/Max, use Subscription CLI). Models auto-load from your account once key is pasted.",
  },
  {
    id: "openai",
    label: "OpenAI",
    shortLabel: "OpenAI",
    subtitle: "OpenAI API",
    defaultModel: "gpt-6.1-terra",
    suggestedModels: [
      { id: "gpt-6.3-astra", label: "GPT-6.3 Astra (gpt-6.3-astra)", recommended: true },
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra (gpt-6.1-terra)" },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol (gpt-6.2-sol)" },
      { id: "gpt-6-luna", label: "GPT-6 Luna (gpt-6-luna)" },
      { id: "gpt-5", label: "GPT-5 (gpt-5)" },
    ],
    defaultBaseUrl: "https://api.openai.com/v1",
    keyPlaceholder: "sk-…",
    keyRequired: true,
    keyUrl: "https://platform.openai.com/api-keys",
    keyUrlLabel: "Get OpenAI key ↗",
    setupTip: "Uses OpenAI API credits (for ChatGPT Plus/Pro, use Subscription CLI → Codex). Models auto-load from your account.",
  },
  {
    id: "grok",
    label: "Grok (xAI)",
    shortLabel: "Grok",
    subtitle: "xAI API",
    defaultModel: "grok-4.7",
    suggestedModels: [
      { id: "grok-4.7", label: "Grok 4.7 (grok-4.7)", recommended: true },
      { id: "grok-4.6", label: "Grok 4.6 (grok-4.6)" },
      { id: "grok-4.5", label: "Grok 4.5 (grok-4.5)" },
      { id: "grok-4.3", label: "Grok 4.3 (grok-4.3)" },
    ],
    defaultBaseUrl: "https://api.x.ai/v1",
    keyPlaceholder: "xai-…",
    keyRequired: true,
    keyUrl: "https://console.x.ai/",
    keyUrlLabel: "Get xAI key ↗",
    setupTip: "Create an API key in the xAI Console and paste it below. Available models auto-load from your account.",
  },
  {
    id: "openrouter",
    label: "OpenRouter (Any Model)",
    shortLabel: "OpenRouter",
    subtitle: "300+ models, 1 key",
    defaultModel: "anthropic/claude-sonnet-5.6",
    suggestedModels: [
      { id: "anthropic/claude-opus-5.6", label: "Claude Opus 5.6 (anthropic/claude-opus-5.6)", recommended: true },
      { id: "anthropic/claude-sonnet-5.6", label: "Claude Sonnet 5.6 (anthropic/claude-sonnet-5.6)" },
      { id: "google/gemini-4-neon", label: "Gemini 4 Neon (google/gemini-4-neon)" },
      { id: "openai/gpt-6.3-astra", label: "GPT-6.3 Astra (openai/gpt-6.3-astra)" },
      { id: "x-ai/grok-4.7", label: "Grok 4.7 (x-ai/grok-4.7)" },
    ],
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    keyPlaceholder: "sk-or-v1-…",
    keyRequired: true,
    keyUrl: "https://openrouter.ai/keys",
    keyUrlLabel: "Get OpenRouter key ↗",
    setupTip: "One key unlocks 300+ models — live catalog loads automatically.",
  },
  {
    id: "custom",
    label: "Custom / Local (OpenAI-Compatible)",
    shortLabel: "Custom",
    subtitle: "Ollama / LM Studio",
    defaultModel: "llama3.2-vision",
    suggestedModels: [
      { id: "llama3.2-vision", label: "Llama 3.2 Vision (Ollama)", recommended: true },
      { id: "qwen2.5vl", label: "Qwen 2.5 VL (Ollama)" },
      { id: "gemma3:27b", label: "Gemma 3 27B (Ollama)" },
    ],
    defaultBaseUrl: "http://localhost:11434/v1",
    keyPlaceholder: "(optional for local Ollama / LM Studio)",
    keyRequired: false,
    setupTip: "Point Endpoint URL at Ollama (http://localhost:11434/v1), LM Studio (http://localhost:1234/v1), or any OpenAI-compatible server — click Refresh to load its models.",
  },
];

export interface CliAgentMeta {
  id: CliAgentId;
  label: string;
  hint: string;
  installCmd?: string;
  installNote: string;
}

export const CLI_AGENTS: CliAgentMeta[] = [
  {
    id: "claude",
    label: "Claude Code",
    hint: "Uses your Claude Pro / Max subscription (native MCP)",
    installCmd: "npm install -g @anthropic-ai/claude-code && claude",
    installNote: "Install Claude Code in Terminal, run `claude` once to sign in, then click Rescan.",
  },
  {
    id: "agy",
    label: "Antigravity CLI",
    hint: "Uses your Google Antigravity (agy) sign-in",
    installNote: "Ensure `agy` is installed and signed in on your PATH, then click Rescan.",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    hint: "Uses your Google AI / Gemini subscription",
    installCmd: "npm install -g @google/gemini-cli && gemini",
    installNote: "Install Gemini CLI in Terminal, run `gemini` once to sign in, then click Rescan.",
  },
  {
    id: "codex",
    label: "Codex CLI",
    hint: "Uses your ChatGPT Plus / Pro subscription",
    installCmd: "npm install -g @openai/codex && codex",
    installNote: "Install Codex CLI in Terminal, run `codex` once to sign in, then click Rescan.",
  },
  {
    id: "opencode",
    label: "OpenCode",
    hint: "Uses your OpenCode multi-provider CLI setup",
    installCmd: "curl -fsSL https://opencode.ai/install | bash",
    installNote: "Install OpenCode and configure a provider, then click Rescan.",
  },
  {
    id: "custom",
    label: "Custom CLI",
    hint: "Any local agent command ({prompt}, {pdf})",
    installNote: "Set the binary path and flags in Advanced below.",
  },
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
  google: "gemini-4-neon",
  anthropic: "claude-sonnet-5-6",
  openai: "gpt-6.1-terra",
  grok: "grok-4.7",
  openrouter: "anthropic/claude-sonnet-5.6",
  custom: "llama3.2-vision",
};

const LEGACY_DEFAULT_MODELS: Partial<Record<ApiProviderId, string[]>> = {
  google: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash"],
  anthropic: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"],
  openai: ["gpt-4.1", "gpt-4o"],
  grok: ["grok-3"],
  openrouter: ["anthropic/claude-sonnet-4.5"],
};

const DEFAULT_BASE_URLS: Record<ApiProviderId, string> = {
  google: "https://generativelanguage.googleapis.com/v1beta",
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  grok: "https://api.x.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  custom: "http://localhost:11434/v1",
};

function mergeBaseUrlMap(
  base: Record<ApiProviderId, string>,
  raw: unknown,
): Record<ApiProviderId, string> {
  const next = { ...base };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return next;
  for (const p of API_PROVIDERS) {
    const val = (raw as Record<string, unknown>)[p.id];
    if (typeof val === "string" && val.trim().length > 0) {
      next[p.id] = val;
    } else {
      next[p.id] = DEFAULT_BASE_URLS[p.id];
    }
  }
  return next;
}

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
  resetBaseUrl: (provider: ApiProviderId) => void;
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
  baseUrls: { ...DEFAULT_BASE_URLS },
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
    let hasSavedConfig = false;
    try {
      const raw = await readAppFile(AGENT_CONFIG_FILE);
      if (raw) {
        const parsedRaw: unknown = JSON.parse(raw);
        if (parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)) {
          hasSavedConfig = true;
          const parsed = parsedRaw as Partial<PersistedAgentConfig>;
          set((s) => {
            const nextKeys = mergeProviderMap(s.apiKeys, parsed.apiKeys);
            const nextModels = mergeProviderMap(s.models, parsed.models);
            // Upgrade old unconfigured placeholder defaults from earlier versions
            // (never overwrite a model on a provider where the user already saved a key).
            for (const p of API_PROVIDERS) {
              const legacy = LEGACY_DEFAULT_MODELS[p.id];
              if (legacy && !(nextKeys[p.id] ?? "").trim() && legacy.includes(nextModels[p.id])) {
                nextModels[p.id] = DEFAULT_MODELS[p.id];
              }
            }
            return {
              mode: parsed.mode === "cli" ? "cli" : parsed.mode === "api" ? "api" : s.mode,
              provider: API_PROVIDERS.some((p) => p.id === parsed.provider) ? (parsed.provider as ApiProviderId) : s.provider,
              apiKeys: nextKeys,
              models: nextModels,
              baseUrls: mergeBaseUrlMap(s.baseUrls, parsed.baseUrls),
              cliKind: CLI_AGENTS.some((c) => c.id === parsed.cliKind) ? (parsed.cliKind as CliAgentId) : s.cliKind,
              cliBinaryPath: typeof parsed.cliBinaryPath === "string" ? parsed.cliBinaryPath : s.cliBinaryPath,
              cliModel: typeof parsed.cliModel === "string" ? parsed.cliModel : s.cliModel,
              cliExtraArgs: typeof parsed.cliExtraArgs === "string" ? parsed.cliExtraArgs : s.cliExtraArgs,
              author: typeof parsed.author === "string" ? parsed.author : s.author,
              defaultLayer: typeof parsed.defaultLayer === "string" ? parsed.defaultLayer : s.defaultLayer,
              allowEdits: typeof parsed.allowEdits === "boolean" ? parsed.allowEdits : s.allowEdits,
              includePageImage: typeof parsed.includePageImage === "boolean" ? parsed.includePageImage : s.includePageImage,
            };
          });
        }
      }
    } catch {
      // ignore malformed settings
    }
    if (isTauri) {
      await get().refreshClis();
      // On first launch (no saved config), pre-select the first detected local CLI
      // so switching to Subscription CLI highlights an installed tool immediately.
      if (!hasSavedConfig) {
        const clis = get().detectedClis;
        const current = get().cliKind;
        const currentAvail = clis.some((c) => c.id === current && c.available);
        if (!currentAvail) {
          const firstAvail = CLI_AGENTS.find((meta) =>
            clis.some((c) => c.id === meta.id && c.available),
          );
          if (firstAvail) {
            set({ cliKind: firstAvail.id });
          }
        }
      }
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
          // Persist `""` when unchanged from the built-in default so future updates
          // to a provider's default URL automatically apply unless customized.
          const persistedBaseUrls: Partial<Record<ApiProviderId, string>> = {};
          for (const p of API_PROVIDERS) {
            const cur = (s.baseUrls[p.id] ?? "").trim();
            persistedBaseUrls[p.id] = cur === DEFAULT_BASE_URLS[p.id] ? "" : (s.baseUrls[p.id] ?? "");
          }
          const cfg: PersistedAgentConfig = {
            mode: s.mode,
            provider: s.provider,
            apiKeys: s.apiKeys,
            models: s.models,
            baseUrls: persistedBaseUrls,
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
  resetBaseUrl(provider) {
    set((s) => ({ baseUrls: { ...s.baseUrls, [provider]: DEFAULT_BASE_URLS[provider] } }));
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
      const baseUrl = (s.baseUrls[s.provider] ?? "").trim();
      if (!model || !/^https?:\/\//i.test(baseUrl)) return false;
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
