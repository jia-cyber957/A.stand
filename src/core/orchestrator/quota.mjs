import { partitionCooldowns, selectRoleModels } from "../model-cooldown.mjs";
import { ClaudeCodeEngine } from "../../engines/claude-code.mjs";
import { CodexEngine } from "../../engines/codex.mjs";

export function cooldownResetWindows(engine, error) {
  // These legacy adapters synthesize a reset in these error paths when no real window is available.
  if (!error?.isRateLimit) return null;
  if (engine instanceof CodexEngine && /^Codex (?:stream error|turn failed|review error):/.test(error.message)) {
    return [engine.latestRateLimits?.primary?.resetsAtMs, engine.latestRateLimits?.secondary?.resetsAtMs];
  }
  return engine instanceof ClaudeCodeEngine && /^claude exited \(/.test(error.message) ? [] : null;
}

export function channelFailureLabel(kind) {
  if (kind === "rate_limit") return "429 限流";
  if (kind === "quota") return "额度耗尽";
  if (kind === "server") return "5xx/连接中断";
  if (kind === "auth") return "401 登录失效";
  return "渠道故障";
}

export function createQuotaMethods() {
  return {
    selectModels(roleCfg, requestedModelId, resumeRecord) {
      return selectRoleModels({
        role: roleCfg.role,
        queue: roleCfg.queue || [],
        selectionMode: roleCfg.selectionMode,
        requestedModelId,
        resumeRecord,
      });
    },

    roleStatus(role) {
      const cfg = this.store.getRoleConfig(role);
      const { available, skippedCooldowns } = partitionCooldowns(cfg.queue, (id) => this.store.getActiveCooldown(id));
      return {
        effort: this.store.settings.roles[role].effort,
        selectionMode: cfg.selectionMode,
        selectedModelId: cfg.modelId,
        queue: [...available, ...skippedCooldowns.map(({ model }) => model)].map((m) => ({
          id: m.queueKey || m.id,
          name: m.name,
          engine: m.engine,
          cooldown: this.store.getActiveCooldown(m.id),
        })),
      };
    },
  };
}
