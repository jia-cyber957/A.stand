// Static data only. Links and hints are display strings, never executable instructions.
// "Native" = implemented in the host, not a claim that a vendor documents an API.
const native = (providerId, evidence, metric, options = {}) => ({
  providerId, hasOfficialQuota: true, regions: null, evidence, metric, ...options,
});
const fallback = (hint, hintEn, pluginId = null) => ({
  hasOfficialQuota: false, providerId: null, regions: null, evidence: pluginId ? "plugin_only" : "manual",
  metric: "unknown", pluginId, hint, hintEn,
});

const qoder = id => native(id, "cli_panel", "plan_credits", {
  profiles: true, pluginId: "qoder-quota", hint: "CLI 输入 /usage", hintEn: "Use /usage in the CLI",
});
const map = {
  codex: native("codex", "account_rpc", "subscription", { profiles: true }),
  "claude-code": native("claude-code", "status_line", "subscription", {
    hint: "Claude /usage · 状态栏未同步", hintEn: "Claude /usage · waiting for status line",
  }),
  "deepseek-harness": native("deepseek", "public_api", "api_balance", {
    profiles: true, hint: "仅官方 API Key 可查余额", hintEn: "Direct API keys only",
  }),
  opencode: native("opencode", "public_api", "go_subscription", {
    requiresAccountProof: true,
    hint: "仅 OpenCode Go 有套餐读数", hintEn: "Only OpenCode Go has plan meters",
  }),
  "qoder-cn": qoder("qoder-cn"),
  qoder: qoder("qoder"),
  minimax: native("minimax", "cli_or_service", "subscription", { profiles: true, pluginId: "minimax-credits" }),
  kimi: native("kimi-mimo", "service", "subscription", { regions: ["kimi"] }),
  junie: fallback("JetBrains AI 请查看 /stats", "JetBrains AI: see /stats"),
  kiro: native("kiro", "service", "plan_credits", { profiles: true, regions: ["us-east-1", "eu-central-1", "us-west-2"] }),
  codearts: fallback("请查看码道用量统计或额度插件", "See CodeArts usage or the quota plugin", "codearts-quota"),
  codebuddy: native("codebuddy", "service", "plan_credits", { profiles: true, pluginId: "workbuddy-quota" }),
  qwen: fallback("请查套餐页，/stats 仅统计本地用量", "See plan page; /stats is local usage"),
  gemini: fallback("请在 Gemini CLI 查看 /stats", "See /stats in Gemini CLI"),
  "cursor-cli": fallback("请查 Cursor 用量面板", "See Cursor usage dashboard"),
  doubao: native("doubao", "service", "subscription", { profiles: true, pluginId: "doubao-quota" }),
  agy: native("agy", "cli_usage", "subscription", { hint: "请用 /usage 核对", hintEn: "Check /usage" }),
  copilot: native("copilot", "account_rpc", "entitlement"),
  amp: native("amp", "cli_usage", "credit_balance"),
  grok: native("grok", "cli_usage", "subscription"),
  mimo: native("kimi-mimo", "service", "subscription", { regions: ["mimo"] }),
};
for (const entry of Object.values(map)) {
  if (entry.regions) Object.freeze(entry.regions);
  Object.freeze(entry);
}
export const CLI_QUOTAS = Object.freeze(map);
// A provider may cover distinct CLI identities by region (Kimi / MiMo).
const byProvider = new Map();
for (const [id, { providerId, regions }] of Object.entries(CLI_QUOTAS)) {
  if (!providerId || providerId === id) continue;
  if (regions) for (const region of regions) byProvider.set(providerId + "/" + region, id);
  else byProvider.set(providerId, id);
}
export function officialQuotaEngine({ provider, region }) {
  return byProvider.get(provider + "/" + region) || byProvider.get(provider) || provider;
}

const custom = Object.freeze(fallback("暂无可核验的额度接口", "No verified quota reader"));
export const quotaCapability = id => Object.hasOwn(CLI_QUOTAS, id) ? CLI_QUOTAS[id] : custom;

/** A runtime is not a billing identity: never show Go on a free/third-party
 * OpenCode row or a direct DeepSeek balance on a DSH account / proxy model. */
export function modelUsesCliQuota(model) {
  if (model?.channelId) return false;
  if (model?.engine === "opencode") {
    const name = model.modelName || String(model.id || "").replace(/^cli:opencode:/, "");
    return /^opencode-go\//.test(name);
  }
  if (model?.engine === "deepseek-harness" && (model.authType === "account" ||
      (model.source === "dsh" && model.providerId !== "deepseek"))) return false;
  return true;
}
