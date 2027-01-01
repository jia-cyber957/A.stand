import { officialQuotaTargets } from "../quotas/registry.mjs";
import { modelMatchesQuotaTarget, officialQuotaEngine, quotaQueueModels } from "../quotas/unified.mjs";
import { STRATEGY_PROMPT_LIMIT } from "../store/top-settings.mjs";
import { resolveWakeMode } from "./wake-mode.mjs";

const ROLES = ["oracle", "hephaestus"];
const CACHE_MS = 3000;
export const QUOTA_RESET_TIMES = Symbol("quotaResetTimes");

/**
 * Every sync surface must carry the same prompt budget as the editable strategy. A stored prompt
 * is already capped at 4000 chars, but a hand-edited/legacy settings file can carry more; trim to
 * the same cap and leave an explicit marker instead of silently cutting the text.
 */
export function strategyPromptForSync(prompt, limit = STRATEGY_PROMPT_LIMIT) {
  const text = String(prompt ?? "");
  if (text.length <= limit) return text;
  const content = text.slice(0, Math.max(0, limit - 32));
  return `${content}\n…[truncated ${text.length - content.length} chars]`;
}

/** Pool A #47: per-upstream lead strength injected into every MCP session's strategy sync. */
export function leadTierGuidance(leadTier) {
  return leadTier === "normal"
    ? "主脑能力档位：普通主脑。防误派护栏：请按 T1–T4 梯队和当前策略选型，不跨档派单，不自行拆单。队列或额度不明时，先查 status 再派单。"
    : "主脑能力档位：强主脑。注入精简策略骨架，允许自主拆单与权衡取舍：按梯队、实时额度与过期时间自主选型，异常时按策略提示词兜底。";
}
export function normalizeLeadTier(value) {
  return value === "normal" ? "normal" : "strong";
}

/** Full active strategy for every changed/blocked sync: id, labels, prompt and version. */
export function projectActiveStrategy(strategy, revision) {
  if (!strategy) return undefined;
  const { maxConcurrencyPerCli, maxConcurrencyPerCliEnabled, ...rest } = strategy;
  return {
    ...rest,
    prompt: strategyPromptForSync(strategy.prompt),
    version: revision ?? 0,
    revision: revision ?? 0,
  };
}

function cachedQueueTargets(orchestrator) {
  const { store } = orchestrator;
  const models = quotaQueueModels(store);
  const signature = JSON.stringify([models.map(({ engine, channelId, selectedBillingId, accountProfileId }) => [engine, channelId,selectedBillingId || accountProfileId]),
    store.settings.cliAccountProfiles]);
  const cache = orchestrator.queueQuotaTargets;
  const now = Date.now();
  if (cache?.signature === signature && now < cache.expiresAt) return cache.promise;
  const matches = (target) => models.some((model) => modelMatchesQuotaTarget(model, target));
  const promise = officialQuotaTargets(store, orchestrator.quotaRegistry?.context?.env, undefined, matches).then((targets) => targets
    .map((target) => ({ target, engines: [...new Set(models.filter((model) => modelMatchesQuotaTarget(model, target))
      .map((model) => model.engine))], rank: models.findIndex((model) => modelMatchesQuotaTarget(model, target)) }))
    .sort((a, b) => a.rank - b.rank));
  orchestrator.queueQuotaTargets = { signature, expiresAt: now + CACHE_MS, promise };
  return promise;
}

function minimum(values) {
  return values.length ? Math.min(...values) : null;
}

function projectTarget(target, engines, entry, now) {
  const snapshot = entry.snapshot;
  const windows = snapshot?.windows || [];
  const resetTimes = windows.map((window) => window.resetsAt && Date.parse(window.resetsAt));
  const remainingSeconds = (ms) => Number.isFinite(ms) ? Math.max(0, Math.ceil((ms - now) / 1000)) : null;
  const nextReset = minimum(resetTimes.filter((ms) => ms > now));
  return {
    provider: target.provider, profileId:target.profileId,region:target.region,engines,
    engineId: officialQuotaEngine(target),
    status: snapshot?.status ?? "unknown", cached: Boolean(snapshot), stale: snapshot?.stale ?? true,
    ...(snapshot?.message && { message: snapshot.message }),
    remainingPct: minimum(windows.map((window) => window.remainingPercent).filter(Number.isFinite)),
    nextResetInSec: remainingSeconds(nextReset), nextResetAt: nextReset === null ? null : new Date(nextReset).toISOString(),
    balanceText: windows.filter((window) => window.remainingPercent === null && window.remaining !== null)
      .map((window) => [window.remaining, window.unit].filter((part) => part != null).join(" ")).join(" · ") || null,
    windows: windows.map((window, index) => ({
      label: window.label, remainingPct: window.remainingPercent, remaining: window.remaining, unit: window.unit,
      resetInSec: remainingSeconds(resetTimes[index]),
    })),
  };
}

export async function buildQueueQuotaView(orchestrator, { includeAll = false } = {}) {
  const registry = orchestrator.quotaRegistry;
  if (!registry) return { schema: 1, cached: false, items: [] };
  const targets = includeAll
    ? (await officialQuotaTargets(orchestrator.store, registry.context?.env, undefined, (target) => !target.channelId))
      .map((target) => ({ target, engines: [officialQuotaEngine(target)] }))
    : await cachedQueueTargets(orchestrator);
  const items = new Map();
  const resets = [];
  const now = Date.now();
  for (const { target, engines } of targets) {
    const key = JSON.stringify([officialQuotaEngine(target), target.profileId,target.region,target.channelId]);
    const entry = registry.get(target);
    resets.push([key, ...(entry.snapshot?.windows.map((window) => window.resetsAt) || [])]);
    const item = projectTarget(target, engines, entry, now);
    const previous = items.get(key);
    if (!previous) {
      items.set(key, item);
      continue;
    }
    previous.engines = [...new Set([...previous.engines, ...engines])];
    previous.cached ||= item.cached;
    previous.stale ||= item.stale;
    if (item.status !== "unknown" && (previous.status === "unknown" || item.status === "ok")) previous.status = item.status;
    previous.remainingPct = minimum([previous.remainingPct, item.remainingPct].filter(Number.isFinite));
    if (item.nextResetAt && (!previous.nextResetAt || item.nextResetAt < previous.nextResetAt)) {
      previous.nextResetAt = item.nextResetAt;
      previous.nextResetInSec = item.nextResetInSec;
    }
    previous.balanceText = [previous.balanceText, item.balanceText].filter(Boolean).join(" · ") || null;
    previous.windows.push(...item.windows);
  }
  return { schema: 1, cached: [...items.values()].some((item) => item.cached), items: [...items.values()], [QUOTA_RESET_TIMES]: resets };
}

export async function refreshQueueQuotas(orchestrator) {
  const registry = orchestrator.quotaRegistry;
  if (!registry) return;
  const targets = await cachedQueueTargets(orchestrator);
  if (!targets.length) return;
  let index = (orchestrator.queueQuotaCursor ?? 0) % targets.length;
  for (let checked = 0, remaining = 3; checked < targets.length && remaining && !orchestrator.shuttingDown; checked++) {
    const { target } = targets[index];
    index = (index + 1) % targets.length;
    const { refreshing, snapshot, ageSec } = registry.get(target);
    if (refreshing || (snapshot && (!snapshot.stale || ageSec !== null && ageSec * 1000 < CACHE_MS))) continue;
    orchestrator.queueQuotaCursor = index;
    remaining--;
    void registry.refresh(target).catch(() => {});
  }
}

// This is a preference for the lead, not a worker permission change or a cached session prefix.
function effectiveStrategy(strategy,revision,note) {
  const projected = projectActiveStrategy(strategy,revision);
  if (!projected || !note) return projected;
  const prefix = "临时调度偏好（高于下方固定偏好；不得改变权限、只读边界或渠道准入）：" + JSON.stringify(note) + "\n";
  return { ...projected, prompt: prefix + projected.prompt };
}
export function createStrategySnapshot(store, quotas, { leadTier, wakeMode, hostKey, wakeInfo } = {}) {
  const { activeStrategyId, smartStrategies, strategyRevision } = store.settings;
  const revision = strategyRevision ?? 0;
  const tiers = Object.fromEntries(ROLES.map((role) => [role, store.getRoleConfig(role).queue.map((model) => ({
    modelId: model.queueKey || model.id, engine: model.engine, tier: model.tier,
    // Per-model account pin (roles.<role>.queueAccounts) travels with the strategy snapshot.
    ...(model.accountProfileId && { accountProfileId: model.accountProfileId }),
  }))]));
  const cooldowns = Object.fromEntries(Object.entries(store.getAllActiveCooldowns())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, entry]) => [id, { untilMs: entry.untilMs, manualOnly: entry.manualOnly, reason: entry.reason }]));
  // Pool A #38 base: per-account rows so the Lead sees every bucket, not only the current scope.
  const accountCooldowns = (store.listAccountCooldowns?.() ?? []).map(({ key, updatedAt, ...row }) => row);
  const tier = normalizeLeadTier(leadTier);
  // Pool A #49: every session's sync exposes its effective adaptive wake mode so the Lead
  // can verify Mode A (terminal_doorbell) vs Mode B (mcp_long_poll) without guessing.
  const resolvedWake = wakeInfo?.wakeMode
    ? wakeInfo
    : resolveWakeMode({
        wakeMode,
        hostKey,
        asyncBackgroundMode: store.settings.asyncBackgroundMode === true,
      });
  return {
    mode: "smart",
    temporaryNote: store.settings.temporaryNote || "",
    apiFallbacks: { ...store.settings.apiFallbacks },
    wakeMode: resolvedWake.wakeMode,
    wakeGuidance: resolvedWake.guidance,
    wakeHostKey: resolvedWake.hostKey,
    leadTier: tier,
    leadGuidance: leadTierGuidance(tier),
    revision,
    // Always projected in full: callers may only receive the delta keys that changed, so the
    // active strategy prompt must never depend on `activeStrategy` itself being one of them.
    activeStrategy: effectiveStrategy(smartStrategies.find((strategy) => strategy.id === activeStrategyId), revision, store.settings.temporaryNote),
    strategyOrder: smartStrategies.map((strategy) => strategy.id),
    tiers, quotas, cooldowns, accountCooldowns,
  };
}
