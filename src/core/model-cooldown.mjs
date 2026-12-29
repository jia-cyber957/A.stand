import { splitSlot } from "./queue-key.mjs";
import { failureResetWindows, latestReset, PROBE_TIMEOUT_MS, probeApi, probeCli } from "./model-cooldown-probe.mjs";
import { codexQuotaExhaustion, isFreshCodexQuota } from "../engines/codex/quota.mjs";
import { readTrackedCodexRateLimits } from "./quotas/codex-snapshot.mjs";
import {
  clearCooldown as clearCooldownBucket, cooldownKey, dispatchCooldown, isAutoExpiredCooldown, turnDiagnostic,
} from "./store/cooldowns.mjs";
import { canonicalizeLegacyModelId } from "./store/model-refs.mjs";
import {
  DEFAULT_COOLDOWN_MS,
  classifyChannelFailure,
  cooldownDeadline,
  countsTowardCircuit,
  failureText,
  hardWallReason,
  isLocalResourceOrHostFault,
  isQueuedFailure,
  realResetMs,
} from "./error-classify.mjs";

export {
  DEFAULT_COOLDOWN_MS,
  classifyChannelFailure,
  cooldownDeadline,
  isAccountStop,
  isQuotaDepletion,
  isRateLimit,
  parseResetFromText,
} from "./error-classify.mjs";
export { turnDiagnostic } from "./store/cooldowns.mjs";

const SWEEP_INTERVAL_MS = 5_000;
const CIRCUIT_MS = 15 * 60_000;
const failuresByStore = new WeakMap();

export function recordCooldown(store, modelId, failure, error, resetWindows, accountScope) {
  const now = Date.now();
  const reason = hardWallReason(error, failure);
  if (!reason) return;
  const manualOnly = reason === "account_auth_failed";
  const source = resetWindows ? { resetsAtMs: latestReset(resetWindows, now), message: failureText(error),
    retryAfter: error?.retryAfter, headers: error?.headers ?? error?.response?.headers } : error;
  return store.setCooldown(modelId, {
    untilMs: manualOnly ? undefined : realResetMs(source, resetWindows, now) ?? now + DEFAULT_COOLDOWN_MS,
    reason, manualOnly, accountScope, diagnostic: turnDiagnostic(error),
  });
}

/** A settled attempt is counted once. A newer success discards failures from earlier attempts. */
export function beginAccountAttempt(store, modelId, accountScope = "") {
  let accounts = failuresByStore.get(store);
  if (!accounts) failuresByStore.set(store, (accounts = new Map()));
  const key = cooldownKey(modelId, accountScope);
  let state = accounts.get(key);
  if (!state) accounts.set(key, (state = { started: 0, clearedThrough: 0, active: 0, failures: [] }));
  const serial = ++state.started;
  const scope = { accountScope };
  const initialCooldown = dispatchCooldown(store, modelId, scope);
  state.active++;
  let finished = false;
  return (error, failure = classifyChannelFailure(error), resetWindows) => {
    if (finished) return;
    finished = true;
    state.active--;
    try {
      if (error && isLocalResourceOrHostFault(error)) return;
      const hardWall = hardWallReason(error, failure);
      const transient = countsTowardCircuit(error, failure);
      if (error && !hardWall && !transient) return;
      const current = dispatchCooldown(store, modelId, scope);
      if (serial <= state.clearedThrough || current !== initialCooldown || current) {
        return hardWall ? "hard_wall" : error ? "transient" : undefined;
      }
      if (hardWall) {
        recordCooldown(store, modelId, failure, error, resetWindows, accountScope);
        state.clearedThrough = state.started;
        state.failures.length = 0;
        return "hard_wall";
      }
      if (!error) {
        state.clearedThrough = serial;
        state.failures = state.failures.filter((attempt) => attempt > serial);
        return;
      }
      state.failures.push(serial);
      if (state.failures.length < 3) return "transient";
      store.setCooldown(modelId, { reason: "circuit_open", untilMs: Date.now() + CIRCUIT_MS,
        accountScope, diagnostic: turnDiagnostic(error), failStreak: 3 });
      state.clearedThrough = state.started;
      state.failures.length = 0;
      return "circuit";
    } finally {
      if (!state.active && !state.failures.length) accounts.delete(key);
    }
  };
}

export function partitionCooldowns(queue, getCooldown) {
  const available = [];
  const skippedCooldowns = [];
  for (const model of queue) {
    const cd = getCooldown(model.id);
    if (cd) skippedCooldowns.push({ model, cd });
    else available.push(model);
  }
  const primaryCooldown = skippedCooldowns[0]?.model === queue[0] ? skippedCooldowns[0] : null;
  skippedCooldowns.sort((a, b) => (a.cd.tailSeq || 0) - (b.cd.tailSeq || 0));
  return { available, skippedCooldowns, primaryCooldown };
}

function applyCodexQuotaSnapshot(store, models, engine, limits, accountScope = engine?.currentAccountScope?.()) {
  if (!limits) return false;
  if (accountScope !== engine?.currentAccountScope?.() ||
      (accountScope && limits.accountScope && limits.accountScope !== accountScope)) return false;
  const now = Date.now();
  if (!isFreshCodexQuota(limits, now) || limits.fetchedAtMs > now ||
      (!limits.cached && engine.isCurrentQuotaSnapshot?.(limits) === false)) return false;
  const exhaustion = codexQuotaExhaustion(limits, now);
  if (!exhaustion) return false;
  const { resetsAtMs } = exhaustion;
  const exhaustedWindows = [limits.primary, limits.secondary].filter((window) => window?.usedPercent >= 100);
  if (!resetsAtMs && exhaustedWindows.length && exhaustedWindows.every((window) =>
    Number.isFinite(window.resetsAtMs) && window.resetsAtMs <= now)) return false;
  const options = accountScope ? { accountScope } : undefined;
  let applied = false;
  for (const model of models) {
    if (model.mounted || model.engine !== "codex") continue;
    if (dispatchCooldown(store, model.id, options)) continue;
    store.setCooldown(model.id, {
      untilMs: cooldownDeadline({ resetsAtMs }, now),
      reason: exhaustion.reason || "quota_depleted",
      ...(options || {}),
    });
    applied = true;
  }
  return applied;
}

export async function syncCodexQuotaCooldowns(store, models, engine) {
  const accountScope = engine?.currentAccountScope?.();
  const candidates = models.filter((m) => !m.mounted && m.engine === "codex" &&
    !(dispatchCooldown(store, m.id, accountScope ? { accountScope } : undefined) ||
      dispatchCooldown(store, m.id, { accountScope: "codex::default" })));
  if (!candidates.length) return;
  const limits = await readTrackedCodexRateLimits(engine);
  applyCodexQuotaSnapshot(store, candidates, engine, limits, accountScope);
}

const preflightChecks = new WeakMap();
/**
 * #45 "0-second" dispatch preflight.
 *
 * Only already-known health information is consumed synchronously so a real engine launch never
 * waits on an external quota RPC. When the cached snapshot is missing or not fresh a bounded
 * background refresh is scheduled; it can cool a still-queued model, but the current launch has
 * already selected its exact model and is never silently moved to another one.
 */
export function preflightCodexQuotaCooldowns(store, models, engine, { timeoutMs = 12_000 } = {}) {
  if (!engine || !models?.some((model) => !model.mounted && model.engine === "codex")) return { applied: false, scheduled: false };
  const accountScope = engine.currentAccountScope?.();
  const options = accountScope ? { accountScope } : undefined;
  const candidates = models.filter((m) => !m.mounted && m.engine === "codex" &&
    !(dispatchCooldown(store, m.id, options) || dispatchCooldown(store, m.id, { accountScope: "codex::default" })));
  let applied = false;
  try {
    // Only the in-memory snapshot this engine already holds; never start an RPC on the hot path.
    applied = applyCodexQuotaSnapshot(store, candidates, engine, engine.latestRateLimits || null, accountScope);
  } catch {}
  let scheduled = false;
  if (!preflightChecks.has(engine)) {
    const check = Promise.race([
      readTrackedCodexRateLimits(engine),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]).then((limits) => {
      try {
        applyCodexQuotaSnapshot(store, candidates, engine, limits, accountScope);
      } catch {}
    }).catch(() => {}).finally(() => {
      preflightChecks.delete(engine);
    });
    preflightChecks.set(engine, check);
    scheduled = true;
  }
  return { applied, scheduled };
}

function isCliModel(model) {
  return model.mode !== "api" || model.authType === "account" || model.providerId === "deepseek-account";
}

function queuedIds(store) {
  return new Set(Object.values(store.settings.roles ?? {}).flatMap((role) => (role.queue ?? []).map(key=>splitSlot(key).id)));
}

export async function clearOnConnectionSuccess(store, input, test, onChange) {
  const { channelId, modelId, mode } = input;
  let ids;
  if (mode === "api" && channelId) {
    ids = store.getChannelById(channelId)?.models.map(({ id }) => id) ?? [];
  } else if (mode === "api") {
    const model = modelId && store.getModelById(modelId);
    ids = model && model.id === modelId && !isCliModel(model) ? [modelId] : [];
  } else {
    ids = Object.keys(store.getAllActiveCooldowns()).filter((id) => {
      const model = store.getModelById(id);
      return model?.id === id && isCliModel(model) && model.engine === (input.engine || "codex");
    });
  }
  const snapshot = ids.map((id) => [id, store.getActiveCooldown(id)]).filter(([, cd]) => cd);
  const result = await test(input);
  if (result?.ok) {
    let changed = false;
    for (const [id, cd] of snapshot) {
      // Clear only the bucket that was just verified; another account of the same model keeps its own.
      if (store.getActiveCooldown(id) === cd) {
        changed = clearCooldownBucket(store, id, { accountScope: cd.accountScope, exact: true }) || changed;
      }
    }
    if (changed) onChange();
  }
  return result;
}

export class ModelCooldowns {
  constructor(store, { createCliEngine, resolveProbeAccount = () => ({}), resetWindows, onChange }) {
    this.store = store;
    this.createCliEngine = createCliEngine;
    this.resolveProbeAccount = resolveProbeAccount;
    this.resetWindows = resetWindows;
    this.onChange = onChange;
    this.probing = new Map();
    this.closed = false;
    this.activeCliEngines = new Set();
    this.startup = setTimeout(() => this.sweep({ automatic: true }), 0);
    this.timer = setInterval(() => this.sweep({ automatic: true }), SWEEP_INTERVAL_MS);
    this.startup.unref?.();
    this.timer.unref?.();
  }

  beginTurn(model, engine, accountScope = engine?.currentAccountScope?.()) {
    if (isCliModel(model)) this.activeCliEngines.add(model.engine);
    if (engine?.baseEngine && model.mode !== "api") return () => {};
    const scope = isCliModel(model) ? accountScope ?? `${model.engine}::default` : "";
    return beginAccountAttempt(this.store, model.id, scope);
  }

  recordFailure(model, failure, error, engine, accountScope = engine?.currentAccountScope?.(), settle) {
    if (error?.accountCooldownHandled ||
        (isCliModel(model) && accountScope && accountScope !== engine?.currentAccountScope?.())) {
      settle?.({ isInterrupted: true });
      return error?.failureClass;
    }
    if (!isCliModel(model)) {
      const current = this.store.getModelById(model.id);
      if (current?.id !== model.id || current.apiKey !== model.apiKey ||
          current.baseUrl !== model.baseUrl || current.modelName !== model.modelName) {
        settle?.({ isInterrupted: true });
        return;
      }
    }
    const failureClass = (settle ?? this.beginTurn(model, engine, accountScope))(
      error, failure, failureResetWindows(engine, error, this.resetWindows));
    if (failureClass && error && typeof error === "object") error.failureClass = failureClass;
    return failureClass;
  }

  sweep({ automatic = false } = {}) {
    if (this.closed || this.store.settings.enabled === false) return;
    const now = Date.now();
    const queued = queuedIds(this.store);
    const buckets = this.store.cooldowns?.items ?? {};
    for (const [key, entry] of Object.entries(buckets)) {
      const id = entry?.modelId;
      if (isAutoExpiredCooldown(entry, now)) {
        if (this.store.cooldowns.items[key] !== entry) continue;
        clearCooldownBucket(this.store, id, { accountScope: entry.accountScope, exact: true });
        const model = this.store.getModelById(id);
        if (model?.id === id) this.onChange(model, true);
        continue;
      }
      if (!queued.has(id) || this.probing.has(key) || entry.manualOnly || now < entry.untilMs) continue;
      // A canonical scoped bucket supersedes a legacy bucket for the same account.
      if (key !== cooldownKey(id, entry.accountScope) && buckets[cooldownKey(id, entry.accountScope)]) continue;
      const model = this.store.getModelById(id);
      if (model?.id !== id) continue;
      if (automatic && isCliModel(model) && !this.activeCliEngines.has(model.engine)) continue;
      const controller = new AbortController();
      const done = Promise.resolve().then(() => this.#probe(model, key, entry, controller))
        .catch((err) => console.error(`[A.stand] Could not persist model cooldown for ${id}: ${err?.code || "unknown error"}`))
        .finally(() => this.probing.delete(key));
      this.probing.set(key, { controller, done });
    }
  }

  async #probe(model, key, entry, controller) {
    const id = model.id;
    const current = () => !this.closed && this.store.cooldowns.items[key] === entry;
    if (!current()) return;
    const cli = isCliModel(model);
    const account = cli ? this.resolveProbeAccount(model.engine, entry.accountScope) : null;
    if (cli && !account) return;
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(new Error("Model health probe timed out")), PROBE_TIMEOUT_MS);
    timeout.unref?.();
    let failure;
    let error;
    let verified = true;
    try {
      if (cli) {
        const run = (overlay) => probeCli(model, signal, this.createCliEngine, this.resetWindows, overlay);
        if (account.run) {
          if ((await account.run(run, signal)) === false) return;
        } else await run();
      } else await probeApi(model, signal);
      signal.throwIfAborted();
    } catch (err) {
      verified = err?.probeExitUnverified !== true;
      error = verified ? err : err.cause || err;
      const kind = classifyChannelFailure(error);
      failure = kind || "probe_failed";
    } finally {
      clearTimeout(timeout);
    }
    if (!current()) return { verified };
    if (failure) {
      if (isQueuedFailure(error)) return { verified };
      if (!recordCooldown(this.store, id, failure, error, undefined, entry.accountScope)) {
        this.store.setCooldown(id, {
          untilMs: cooldownDeadline(failure === "rate_limit" ? error : null),
          reason: failure === "rate_limit" ? "rate_limit_reached" : "probe_failed",
          accountScope: entry.accountScope,
          diagnostic: turnDiagnostic(error),
        });
      }
    }
    else clearCooldownBucket(this.store, id, { accountScope: entry.accountScope, exact: true });
    this.onChange(model, !failure);
    return { verified };
  }

  async shutdown() {
    this.closed = true;
    clearTimeout(this.startup);
    clearInterval(this.timer);
    for (const { controller } of this.probing.values()) controller.abort();
    const results = await Promise.allSettled([...this.probing.values()].map(({ done }) => done));
    return { verified: results.every((r) => r.status === "fulfilled" && r.value?.verified !== false) };
  }
}

function formatResetTime(ms) {
  if (!ms) return "manual reset";
  const diff = ms - Date.now();
  const hhmm = new Date(ms).toTimeString().slice(0, 5);
  if (diff <= 0) return "now";
  const mins = Math.ceil(diff / 60_000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${hhmm} (${h}h ${m}m)` : `${hhmm} (${m}m)`;
}

function sanitizeModelChoice(value) {
  return typeof value === "string" ? value.trim().slice(0, 448) : "";
}

// Explicit choices and resumes pin selection. Ordered dispatch may select a healthy queue entry.
// Lead agents use the current strategy to choose the requested model.
// Resumes are pinned to the original engine/model so the session (and its Prompt Cache) stays reusable.
export function selectRoleModels({ role, queue = [], selectionMode = "ordered", requestedModelId = "", resumeRecord = null } = {}) {
  const mode = selectionMode === "smart" ? "smart" : "ordered";
  const models = Array.isArray(queue) ? queue.filter(Boolean) : [];
  const requested = sanitizeModelChoice(requestedModelId);
  const validIds = models.map(m => m.queueKey || m.id);
  const notes = [];

  const canonOf = (id) => canonicalizeLegacyModelId(id) || id || "";
  if (resumeRecord?.modelId && resumeRecord?.engine) {
    const matching=models.filter(m=>canonOf(m.id)===canonOf(resumeRecord.modelId));
    const same = matching.find(m=>resumeRecord.queueKey && m.queueKey===resumeRecord.queueKey) ||
      (!resumeRecord.queueKey && matching.find(m=>resumeRecord.profileId && m.selectedBillingId===resumeRecord.profileId)) ||
      (!resumeRecord.queueKey && matching.length===1 ? matching[0] : null);
    if (same) {
      if (same.engine === resumeRecord.engine) return { mode, models: [same], selected: same, notes, resumeForced: true };
    }
    return { mode, models: [], notes, error: `Restore the original model ${resumeRecord.modelId} (${resumeRecord.engine}) to the ${role} queue before continuing session ${resumeRecord.sessionId}.` };
  }

  if (!requested) return { mode, models, selected: models[0] || null, notes };

  const matches=models.filter(m=>canonOf(m.id)===canonOf(requested));
  const picked = models.find(m=>m.queueKey===requested) || (matches.length===1 ? matches[0] : null);
  if (!picked) {
    return {
      mode,
      models,
      selected: models[0] || null,
      notes,
      error:
        `[INVALID_MODEL_CHOICE] "${requested}" is not in the ${role} configured queue ` +
        `(selectionMode=${mode}). Valid ids: ${validIds.join(", ") || "(none)"}. ` +
        `Call agent_relay_session(action="status") for the live queue, or add the model in the A.stand panel first.`,
    };
  }
  return { mode, models: [picked], selected: picked, notes };
}

export function describeCooldown(cd) {
  if (!cd) return "no cooldown";
  const state = cd.manualOnly ? "manual reset required"
    : Date.now() >= cd.untilMs ? "awaiting health check" : `resets ${formatResetTime(cd.untilMs)}`;
  return `${cd.reason || "rate limited"}, ${state}`;
}

/**
 * Decide the terminal failure message once a job's model loop stops.
 *
 * `queue` must be the ROLE's full configured queue (not a resume-pinned subset): a pinned resumed
 * session intentionally skips cross-model fallback to protect its context, so it must never claim
 * every engine is exhausted while healthy alternatives remain. Returns null when the caller should
 * fall back to the raw last error.
 */
export function describeQueueExhaustion({
  role = "oracle",
  queue = [],
  getCooldown,
  pinnedModelId = "",
  lastErr = null,
} = {}) {
  const models = Array.isArray(queue) ? queue.filter(Boolean) : [];
  const cooldownOf = (id) => {
    try {
      return typeof getCooldown === "function" ? getCooldown(id) : null;
    } catch {
      return null;
    }
  };
  const healthy = models.filter((m) => !cooldownOf(m.id));
  const allCooled = models.length > 0 && healthy.length === 0;
  if (allCooled) {
    const details = models
      .map((m) => `${m.name || m.id} (${m.id}): ${describeCooldown(cooldownOf(m.id))}`)
      .join("; ");
    return (
      `[ALL_ENGINES_EXHAUSTED] Every AI in the ${role} priority queue hit its quota/balance limit. ` +
      `Pause external delegation and ask the user to disable A.stand, top up, or wait for quota reset. ` +
      `Queue: ${details}. Last error: ${lastErr?.message || ""}`
    );
  }

  const rateLimited = ["rate_limit", "quota"].includes(classifyChannelFailure(lastErr));
  if (!pinnedModelId || !rateLimited) return null;
  const canonOf2 = (id) => canonicalizeLegacyModelId(id) || id || "";
  const pinned = models.find((m) => canonOf2(m.id) === canonOf2(pinnedModelId)) || { id: pinnedModelId, name: pinnedModelId };
  const alternatives = healthy.filter((m) => canonOf2(m.id) !== canonOf2(pinned.id));
  if (alternatives.length === 0) return null;
  const pinnedCd = cooldownOf(pinned.id);
  const altList = alternatives.map((m) => `${m.name || m.id} (${m.id})`).join(", ");
  return (
    `[SESSION_MODEL_RATE_LIMITED] Pinned session model "${pinned.name || pinned.id}" (${pinned.id}) hit its ` +
    `rate/quota limit (${describeCooldown(pinnedCd)}). This turn is pinned to that model to preserve session ` +
    `context, so A.stand did not silently switch models. Healthy alternatives in the ${role} queue: ${altList}. ` +
    `The Lead Agent can select a healthy model and start a fresh session (omit sessionId). ` +
    `Last error: ${lastErr?.message || ""}`
  );
}
