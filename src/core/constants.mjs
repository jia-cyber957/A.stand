import { getCliUiMetadata, listBuiltinCliManifests } from "./cli-catalog/manifest.mjs";

export const PLUGIN_VERSION = "2.0.0";

// Single source of truth for the local gateway endpoint. The daemon must only ever bind the
// loopback interface, so no module may re-type `127.0.0.1:3426` on its own.
export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 3426;
export const DEFAULT_DAEMON_URL = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;

export const CODEX_BROKEN_GUI_PLUGINS = [
  "browser@openai-bundled",
  "chrome@openai-bundled",
  "computer-use@openai-bundled",
  "unified-computer-use@openai-bundled",
  "codex-app-tools@openai-bundled",
];

export const CODEX_OFFICE_PLUGINS = [
  "visualize@openai-bundled",
  "documents@openai-primary-runtime",
  "pdf@openai-primary-runtime",
  "spreadsheets@openai-primary-runtime",
  "presentations@openai-primary-runtime",
  "template-creator@openai-primary-runtime",
];

export const API_PROVIDERS = [
  {
    id: "deepseek",
    nameZh: "深度求索 DeepSeek",
    nameEn: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    placeholderModel: "deepseek-reasoner",
    badge: "DS",
  },
  {
    id: "openai",
    nameZh: "OpenAI API",
    nameEn: "OpenAI API",
    baseUrl: "https://api.openai.com/v1",
    placeholderModel: "gpt-5.4",
    badge: "OA",
  },
  {
    id: "gemini",
    nameZh: "谷歌 Gemini",
    nameEn: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    placeholderModel: "gemini-4-pro",
    badge: "GM",
  },
  {
    id: "minimax",
    nameZh: "MiniMax",
    nameEn: "MiniMax",
    baseUrl: "https://api.minimax.io/v1",
    placeholderModel: "MiniMax-M2.5",
    badge: "MM",
  },
  {
    id: "moonshot",
    nameZh: "Moonshot Kimi",
    nameEn: "Moonshot Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    placeholderModel: "kimi-k2.5",
    badge: "KM",
  },
  {
    id: "zhipu",
    nameZh: "智谱 GLM",
    nameEn: "Zhipu GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    placeholderModel: "glm-5",
    badge: "ZP",
  },
  {
    id: "openrouter",
    nameZh: "OpenRouter 聚合",
    nameEn: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    placeholderModel: "deepseek/deepseek-r1",
    badge: "OR",
  },
  {
    id: "together",
    nameZh: "Together AI",
    nameEn: "Together AI",
    baseUrl: "https://api.together.xyz/v1",
    placeholderModel: "deepseek-ai/DeepSeek-R1",
    badge: "TG",
  },
  {
    id: "custom",
    nameZh: "自定义 (OpenAI 兼容)",
    nameEn: "Custom (OpenAI Compatible)",
    baseUrl: "",
    placeholderModel: "model-name",
    badge: "API",
  },
];

export const CLI_ENGINES_META = Object.fromEntries(listBuiltinCliManifests().map(
  ({ id, labelZh, labelEn, shortTag, placeholderModel, install, login }) => [id, {
    id, labelZh, labelEn, shortTag, placeholderModel,
    downloadUrl: install.downloadUrl, installCmd: install.installCmd, loginCmd: login.loginCmd,
    ...getCliUiMetadata(id),
  }],
));

export const CLI_DEFAULT_MODELS_MAP = {
  "claude-code": [
    {
      id: "cli:claude-code:claude-opus-4-6",
      modelName: "claude-opus-4-6",
      displayName: "claude-opus-4-6",
      isDefault: true,
      engine: "claude-code",
    },
    {
      id: "cli:claude-code:claude-sonnet-4-6",
      modelName: "claude-sonnet-4-6",
      displayName: "claude-sonnet-4-6",
      isDefault: false,
      engine: "claude-code",
    },
    {
      id: "cli:claude-code:claude-haiku-4-5",
      modelName: "claude-haiku-4-5",
      displayName: "claude-haiku-4-5",
      isDefault: false,
      engine: "claude-code",
    },
  ],
};

// Pool A #53: explicit canonical ids only. `isDefault` is recommendation
// metadata on the real Codex model, never a virtual slot id.
export const DEFAULT_MODELS = [
  {
    id: "cli:codex:gpt-5-codex",
    name: "GPT (Codex)",
    mode: "cli",
    engine: "codex",
    modelName: "gpt-5-codex",
    isDefault: true,
    providerId: "openai",
    baseUrl: "",
    builtin: true,
  },
  {
    id: "cli:claude-code:claude-opus-4-6",
    name: "Claude (Claude Code)",
    mode: "cli",
    engine: "claude-code",
    modelName: "claude-opus-4-6",
    isDefault: true,
    providerId: "anthropic",
    baseUrl: "",
    builtin: true,
  },
];

export const ROLE_SPECS = {
  oracle: {
    id: "oracle",
    sandbox: "workspace-write",
    developerInstructions: [
      "You are Oracle, a persistent senior architectural advisor and independent code reviewer working under a lead agent.",
      "Rules:",
      "1. Prioritize rigorous review, diagnosis and tradeoffs. Modify only files explicitly requested by the task, respecting all workspace and host restrictions.",
      "2. Keep every reply concise, high-signal, and structured: Verdict -> Key Findings / Root Cause (with file:line) -> Actionable Recommendations -> Open Risks.",
      "3. On follow-up turns, leverage your existing conversation history directly instead of re-reading unchanged files unnecessarily.",
    ].join("\n"),
  },
  hephaestus: {
    id: "hephaestus",
    sandbox: "workspace-write",
    developerInstructions: [
      "You are Hephaestus, a persistent autonomous senior software engineer working under a lead agent.",
      "Rules:",
      "1. Implement complex multi-file changes, refactors, algorithms, and debugging loops end-to-end inside the assigned workspace.",
      "2. Verify your changes by running targeted tests/checks before returning.",
      "3. Return a compact handoff summary: Summary -> Files Modified -> Verification Results -> Remaining Risks. Avoid dumping huge raw logs back to the lead agent.",
      "4. On follow-up turns, build directly on your existing thread context without redundantly re-reading untouched files.",
      "5. When the lead agent provides a concrete plan or specification, implement directly without re-running brainstorming or redundant planning ceremonies.",
    ].join("\n"),
  },
};
