import { matchesBill } from "../queue-key.mjs";
import { createHash } from "node:crypto";
import { quotaCacheKey } from "./cache-store.mjs";
import { isOfficialQuotaInstalled, officialQuotaTargets, MAX_PROBES } from "./registry.mjs";
import { modelMatchesQuotaTarget, officialQuotaEngine, quotaQueueModels } from "./unified.mjs";

/**
 * D8 lightweight refresh contract:
 *   1. first launch  · disk cache only; explicit discovery opens the refresh lanes;
 *   2. in-app events · only install/login, a locally estimated zero, or a 429/error refresh
 *                      exactly one account — a finished job never triggers a blind refill;
 *   3. safety net    · one low-frequency pass every 20 minutes, plus one refresh after a
 *                      quota window reset. There is deliberately no 60-second window scan.
 */
export const SAFETY_REFRESH_MS = 20 * 60_000;
export const MIN_AUTO_REFRESH_MS = SAFETY_REFRESH_MS;
/** @deprecated kept for older callers/tests; the post-job blind refill has been removed. */
export const POST_JOB_COOLDOWN_MS = SAFETY_REFRESH_MS;
const SETTLE_MS = 1500;
const SAFETY_PASS_LIMIT = 8;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_USAGE_EVENTS = 512;

/** The only events allowed to force an immediate single-account refresh. */
export const QUOTA_TRIGGER_REASONS = new Set([
  "install", "installed", "login", "logged_in", "install_login",
  "zero", "local_zero", "429", "rate_limit", "error", "quota_error",
]);

const TOKEN_KEYS = /token/i;

function resetTimes(snapshots) {
  return snapshots.flatMap(({ observedAt, windows }) => {
    const observed = Date.parse(observedAt);
    return windows.map(({ resetsAt }) => Date.parse(resetsAt)).filter((reset) => observed < reset);
  });
}

async function runLane(tasks, concurrency, run) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (cursor < tasks.length) await run(tasks[cursor++]).catch(() => {});
  }));
}

function numeric(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

const normalizeUnit = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");

function hasTokenSignal(update) {
  for (const [key, value] of Object.entries(update || {})) {
    if (key !== "eventId" && key !== "requestId" && TOKEN_KEYS.test(key) && value !== null && value !== undefined) {
      return true;
    }
  }
  for (const entry of Array.isArray(update?.windows) ? update.windows : []) {
    if (!entry || typeof entry !== "object") continue;
    for (const [key, value] of Object.entries(entry)) {
      if (key === "label" || key === "unit" || key === "resetsAt" || key === "eventId" || key === "requestId") continue;
      if (TOKEN_KEYS.test(key) && value !== null && value !== undefined) return true;
    }
  }
  return false;
}

function derivedWindow(window, remaining, limit) {
  const next = { ...window, remaining };
  if (limit > 0) {
    const remainingPercent = Math.max(0, Math.min(100, (remaining / limit) * 100));
    next.remainingPercent = Math.round(remainingPercent * 10) / 10;
    next.usedPercent = Math.round((100 - remainingPercent) * 10) / 10;
    next.used = Math.max(0, limit - remaining);
  }
  return next;
}

/**
 * Idempotent local-cache subtraction from an upstream usage payload.
 *
 * Hard bottom line: a reading is applied only when it carries the SAME account scope, the SAME
 * window label and the SAME unit, and provides either an absolute remaining amount or an explicit
 * deducted amount with an event/request id. Token counters, percentages without a denominator and
 * cross-unit guesses are rejected instead of being converted into percentages, points or dollars.
 */
export function applyLocalQuotaDelta(snapshot, update = {}) {
  const reject = (reason) => ({ ok: false, reason, snapshot: snapshot ?? null, zero: false, idempotent: false });
  if (!snapshot || snapshot.usageKnown !== true || !Array.isArray(snapshot.windows)) return reject("no_snapshot");
  if (!update || typeof update !== "object" || Array.isArray(update)) return reject("invalid_update");
  if (hasTokenSignal(update)) return reject("token_delta_not_convertible");
  if (!snapshot.accountScope || typeof update.accountScope !== "string" ||
      update.accountScope !== snapshot.accountScope) return reject("account_mismatch");
  if (update.provider && update.provider !== snapshot.provider) return reject("account_mismatch");
  if (update.profileId && update.profileId !== snapshot.profileId) return reject("account_mismatch");
  const entries = Array.isArray(update.windows) ? update.windows : [];
  if (!entries.length) return reject("missing_windows");
  const eventId = String(update.eventId ?? update.requestId ?? "").trim();
  const windows = snapshot.windows.map((window) => ({ ...window }));
  let changed = false;
  let deltaApplied = false;
  let considered = 0;
  const reasons = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (!label) { reasons.push("missing_label"); continue; }
    const index = windows.findIndex((window) => window.label === label);
    if (index < 0) { reasons.push("window_not_found"); continue; }
    const current = windows[index];
    if (Object.hasOwn(entry, "unit") ? normalizeUnit(entry.unit) !== normalizeUnit(current.unit)
      : Boolean(normalizeUnit(current.unit))) {
      reasons.push("unit_mismatch");
      continue;
    }
    const remaining = numeric(entry.remaining);
    const deducted = numeric(entry.deducted ?? entry.delta ?? entry.usedDelta);
    if (remaining === null && deducted === null) {
      reasons.push("percent_without_denominator");
      continue;
    }
    if (remaining !== null) {
      considered++;
      if (current.remaining === remaining) continue;
      windows[index] = derivedWindow(current, remaining, current.limit);
      changed = true;
      continue;
    }
    if (!eventId) { reasons.push("missing_event_id"); continue; }
    if (current.remaining === null) { reasons.push("no_remaining_basis"); continue; }
    considered++;
    const nextRemaining = Math.max(0, current.remaining - deducted);
    if (nextRemaining === current.remaining) continue;
    windows[index] = derivedWindow(current, nextRemaining, current.limit);
    changed = true;
    deltaApplied = true;
  }
  if (!changed) {
    const zero = windows.some((window) => (numeric(window.remaining) === 0) ||
      (numeric(window.remainingPercent) === 0));
    return considered > 0
      ? { ok: true, reason: null, snapshot, zero, idempotent: true, changed: false }
      : { ok: false, reason: reasons[0] || "no_evidence", snapshot, zero: false, idempotent: false };
  }
  const zero = windows.some((window) => (numeric(window.remaining) === 0) ||
    (numeric(window.remainingPercent) === 0));
  const data = { ...snapshot, windows, estimated: deltaApplied || snapshot.estimated === true, status: "ok", stale: false, lastRefreshError: null, error: null };
  return { ok: true, reason: null, snapshot: data, data, zero, idempotent: false, deltaApplied,
    appliedWindows: windows.filter((window, index) => JSON.stringify(window) !== JSON.stringify(snapshot.windows[index]))
      .map((window) => window.label) };
}

export class QuotaScheduler {
  constructor({ store, quotas, plugins, env = process.env, autoRefresh = true, now = Date.now,
    settleMs = SETTLE_MS, targets = (include) => officialQuotaTargets(store, env, undefined, include),
    installed = (target) => isOfficialQuotaInstalled(target, store.dataDir) }) {
    Object.assign(this, { store, quotas, plugins, now, settleMs, targets, installed });
    this.enabled = autoRefresh && env.ASTAND_DISABLE_AUTO_QUOTA !== "1";
    this.attempts = new Map();
    this.missing = new Set();
    this.resets = new Map();
    this.usageEvents = new Map();
    this.serial = Promise.resolve(null);
    this.lastSafetyAt = 0;
  }

  start() {
    if (!this.enabled || this.safetyTimer) return;
    this.lastSafetyAt = this.now();
    this.safetyTimer = setInterval(() => this.ensureSafetyRefresh(), SAFETY_REFRESH_MS).unref();
  }

  /**
   * Wall-clock guarded safety entry point. The interval is deliberately unref'd (tests and a
   * paused daemon must stay idle), so a suspended/hosted event loop can skip a tick; the console
   * also calls this on quota reads, which makes the 20-minute floor real instead of timer-only.
   */
  ensureSafetyRefresh() {
    if (!this.enabled || !this.activated) return Promise.resolve(null);
    const now = this.now();
    if (this.lastSafetyAt && now - this.lastSafetyAt < SAFETY_REFRESH_MS) return Promise.resolve(null);
    this.lastSafetyAt = now;
    return this.runSafetyPass();
  }

  refreshStartup() {
    if (!this.enabled) return Promise.resolve();
    return this.startup ??= this.enqueue(() => this.runStartup());
  }

  async runStartup() {
    this.activated = true;
    const [official, pluginIds] = await Promise.all([
      this.targets().catch(() => []), this.plugins.automaticQuotaTargets().catch(() => []),
    ]);
    const models = quotaQueueModels(this.store);
    const priority = [];
    const remaining = [];
    for (const target of official) {
      const lane = models.some((model) => modelMatchesQuotaTarget(model, target)) ? priority : remaining;
      lane.push(this.officialTask(target));
    }
    for (const id of pluginIds) priority.push(this.pluginTask(id));
    const refresh = (task) => this.run(task, MIN_AUTO_REFRESH_MS);
    await runLane(priority, 2, refresh);
    await runLane(remaining, 1, refresh);
  }

  // GET is only a hint to the same bounded lane, never a new scheduling policy.
  // Interactive PTY readers require a deliberate refresh, not a cache read.
  refreshMissing(targets, rows) {
    if (!this.enabled || this.quotas.closed) return Promise.resolve([]);
    let capacity = Math.min(2, MAX_PROBES - Math.max(this.quotas.active || 0, this.missing.size));
    const jobs = [];
    for (const [i, row] of rows.entries()) {
      if (capacity <= 0) break;
      const target = targets[i];
      if (!target || target.qoderDirectory || ["qoder", "qoder-cn"].includes(target.provider) ||
          row.snapshot !== null || !row.accountVerified || row.refreshing ||
          this.quotas.isCoolingDown?.(target)) continue;
      const task = this.officialTask(target);
      if (this.missing.has(task.key)) continue;
      this.missing.add(task.key);
      capacity--;
      jobs.push(this.run(task, MIN_AUTO_REFRESH_MS).finally(() => this.missing.delete(task.key)));
    }
    return Promise.allSettled(jobs);
  }

  runSafetyPass() {
    if (!this.enabled) return Promise.resolve(null);
    return this.safetyPass ??= this.enqueue(async () => {
      const targets = await this.targets();
      if (!targets.length) return;
      const tasks = [];
      let cursor = (this.safetyCursor || 0) % targets.length;
      for (let checked = 0; checked < targets.length && tasks.length < SAFETY_PASS_LIMIT && this.enabled; checked++) {
        const target = targets[cursor];
        cursor = (cursor + 1) % targets.length;
        if (target.qoderDirectory) continue; // Interactive CLI: startup or explicit refresh only.
        const { snapshot, refreshing, ageSec } = this.quotas.get(target);
        if (refreshing || (snapshot && !snapshot.stale && ageSec < SAFETY_REFRESH_MS / 1000)) continue;
        const task = this.officialTask(target);
        if (await task.eligible()) tasks.push(task);
      }
      this.safetyCursor = cursor;
      await runLane(tasks, 2, (task) => this.run(task, MIN_AUTO_REFRESH_MS, { force: true }));
    }).finally(() => { this.safetyPass = null; });
  }

  /**
   * Explicit single-account refresh. Anything that only says "a job finished" (no whitelisted
   * reason) is intentionally ignored: normal calls rely on the local cache instead.
   */
  triggerAccount(model, profileId = "default", reason = "") {
    if (!this.enabled || !model?.engine || !QUOTA_TRIGGER_REASONS.has(reason)) return Promise.resolve(null);
    this.activated = true;
    return this.enqueue(async () => {
      // A channel model is identified by its channel; a CLI model by the account profile.
      // Coupling the two (profileId === channelId) dropped every backup target of a
      // channel-backed CLI model.
      const matches = (target) => modelMatchesQuotaTarget(model, target) &&
        (model.channelId ? target.channelId === model.channelId : matchesBill(target,profileId));
      const [target] = await this.targets(matches);
      if (!target) return null;
      await this.run(this.officialTask(target), MIN_AUTO_REFRESH_MS, { force: true });
      return target.provider;
    });
  }

  /** A job activates the safety lane; an immediate refresh still requires an explicit reason. */
  postJob(model, profileId = "default", reason = "") {
    this.activated = true;
    return this.triggerAccount(model, profileId, reason);
  }

  onInstalledOrLoggedIn(model, profileId = "default") {
    return this.triggerAccount(model, profileId, "install_login");
  }

  /**
   * The local estimate of one account reached zero → refresh exactly that account once.
   *
   * The argument is a quota TARGET (provider / region / profile / channel), never a model.
   */
  onLocalEstimateExhausted(target) {
    return this.triggerTarget(target, "local_zero");
  }

  /**
   * Refresh exactly one account from a quota TARGET.
   *
   * A target is not a model: it names one account (provider / region / profile / channel) and
   * carries no `engine`. Passing a target straight into `triggerAccount` hit that method's
   * `!model?.engine` guard and returned null, so the D8 "the local estimate hit zero → refresh
   * this account once now" path never fired at all. The engine (and the channel, if the
   * account is API-channel backed) must therefore be derived from the target itself.
   */
  triggerTarget(target, reason = "local_zero") {
    if (!target?.provider) return Promise.resolve(null);
    const model = {
      engine: officialQuotaEngine(target),
      ...(target.channelId ? { channelId: target.channelId } : {}),
    };
    return this.triggerAccount(model, target.profileId || "default", reason);
  }

  onRateLimited(model, profileId = "default") {
    return this.triggerAccount(model, profileId, "rate_limit");
  }

  onQuotaError(model, profileId = "default") {
    return this.triggerAccount(model, profileId, "error");
  }

  /** A plugin's one-click enable immediately opens its quota lane instead of waiting 20 minutes. */
  onPluginEnabled(id) {
    if (!this.enabled || !id) return Promise.resolve(null);
    this.activated = true;
    return this.enqueue(async () => {
      const task = this.pluginTask(id);
      if (!await task.eligible()) return null;
      await this.run(task, MIN_AUTO_REFRESH_MS, { force: true });
      return id;
    });
  }

  /**
   * Apply an upstream local-usage reading to the cached snapshot and refresh once if the estimate
   * reaches zero. Duplicate event ids (and identical absolute readings) are idempotent.
   */
  applyLocalUsage(target, update = {}) {
    if (!this.enabled) return { ok: false, reason: "disabled", zero: false, idempotent: false };
    const snapshot = this.quotas.get?.(target)?.snapshot;
    const eventId = String(update.eventId ?? update.requestId ?? "").trim();
    if (eventId && snapshot?.lastUsageEventId === eventId) {
      return { ok: true, reason: null, snapshot, zero: false, idempotent: true };
    }
    const result = applyLocalQuotaDelta(snapshot, update);
    if (!result.ok || result.idempotent) return result;
    const eventKey = `${snapshot.accountScope}:${eventId || createHash("sha256")
      .update(JSON.stringify({ windows: update.windows })).digest("hex").slice(0, 16)}`;
    if (eventId && this.usageEvents.has(eventKey)) {
      return { ...result, ok: true, idempotent: true };
    }
    if (eventId) {
      this.usageEvents.set(eventKey, true);
      if (this.usageEvents.size > MAX_USAGE_EVENTS) this.usageEvents.delete(this.usageEvents.keys().next().value);
    }
    const data = eventId ? { ...result.data, lastUsageEventId: eventId } : result.data;
    if (typeof this.quotas.save === "function") this.quotas.save(target, data);
    if (result.zero) void this.onLocalEstimateExhausted(target);
    return { ...result, data, snapshot: data };
  }

  /**
   * Resolve the cached official target for one exact account and apply an upstream native usage
   * reading to it. The account scope / window / unit checks stay inside `applyLocalUsage`.
   */
  async applyAccountUsage(model, profileId = "default", update = {}) {
    if (!this.enabled) return { ok: false, reason: "disabled", zero: false, idempotent: false };
    if (!model?.engine) return { ok: false, reason: "missing_model", zero: false, idempotent: false };
    const wanted = String(profileId || "default");
    const matches = (target) => modelMatchesQuotaTarget(model, target) &&
      (model.channelId ? target.channelId === model.channelId : matchesBill(target,wanted));
    const [target] = await this.targets(matches);
    if (!target) return { ok: false, reason: "target_not_found", zero: false, idempotent: false };
    return this.applyLocalUsage(target, {
      ...update,
      accountScope: update.accountScope || target.accountScope,
      ...(update.provider ? {} : { provider: target.provider }),
      ...(update.profileId && update.profileId !== wanted ? {} : {profileId:target.profileId}),
    });
  }

  observeOfficial(target) {
    if (this.enabled && this.activated && target.accountVerified) this.armReset(this.officialTask(target));
  }

  observePlugin(id) {
    if (this.enabled && this.activated) this.armReset(this.pluginTask(id));
  }

  enqueue(task) {
    this.serial = this.serial
      .then(() => (this.enabled ? task() : null))
      .catch(() => null);
    return this.serial;
  }

  /**
   * Resolves when the queued refresh chain is idle. A forced refresh is dispatched without
   * blocking the caller, so this is how a caller (or a test) observes that it really ran.
   */
  settle() {
    return this.serial;
  }

  officialTask(target) {
    const key = quotaCacheKey(target);
    return {
      key: JSON.stringify([key, target.accountScope]),
      resetKey: key,
      eligible: () => target.accountVerified === true && !this.quotas.isCoolingDown?.(target) &&
        (!target.isBound || target.isBound()) && this.installed(target),
      state: () => {
        const { snapshot, refreshing, savedAt, credentialChanged } = this.quotas.get(target);
        return { snapshots: snapshot ? [snapshot] : [], refreshing, savedAt, credentialChanged };
      },
      refresh: () => this.quotas.refresh(target, { force: true, explicit: false }),
      resolve: async () => {
        const [current] = await this.targets((row) => row.provider === target.provider && row.region === target.region &&
          row.profileId === target.profileId);
        return current?.accountScope === target.accountScope ? this.officialTask(current) : null;
      },
    };
  }

  pluginTask(id) {
    const key = `plugin:${id}`;
    return {
      key, resetKey: key,
      eligible: async () => (await this.plugins.automaticQuotaTargets()).includes(id),
      state: () => this.plugins.quotaState(id),
      refresh: () => this.plugins.refreshQuota(id),
      resolve: () => this.pluginTask(id),
    };
  }

  async run(task, cooldown, { force = false } = {}) {
    if (!this.enabled || !await task.eligible() || !this.enabled) return;
    const state = task.state();
    if (state.refreshing) return;
    const now = this.now();
    const last = Math.max(this.attempts.get(task.key) ?? -Infinity, state.savedAt ?? -Infinity);
    const afterReset = resetTimes(state.snapshots).some((reset) => last < reset && reset <= now);
    // A failed timeout/error with no usable data persisted from a previous run should be retried
    // once on startup instead of staying dead for the entire 20-minute cooldown window.
    const staleFailure = !this.attempts.has(task.key) && state.snapshots.length > 0 &&
      state.snapshots.every((s) => s.usageKnown !== true && (s.status === "timeout" || s.status === "error"));
    if (force || state.credentialChanged || afterReset || staleFailure || now - last >= cooldown) {
      this.attempts.delete(task.key);
      this.attempts.set(task.key, now);
      if (this.attempts.size > 256) this.attempts.delete(this.attempts.keys().next().value);
      await task.refresh();
    }
    if (this.enabled) this.armReset(task);
  }

  armReset(task) {
    const now = this.now();
    const at = Math.min(...resetTimes(task.state().snapshots).filter((reset) => reset > now));
    this.resets.delete(task.resetKey);
    if (Number.isFinite(at)) this.resets.set(task.resetKey, { task, at });
    this.scheduleReset();
  }

  scheduleReset() {
    clearTimeout(this.resetTimer);
    if (!this.resets.size || !this.enabled) return;
    const at = Math.min(...[...this.resets.values()].map((entry) => entry.at));
    this.resetTimer = setTimeout(() => {
      for (const [key, entry] of this.resets) {
        if (entry.at > this.now()) continue;
        this.resets.delete(key);
        this.enqueue(async () => {
          const task = await entry.task.resolve();
          if (task) await this.run(task, MIN_AUTO_REFRESH_MS);
        });
      }
      this.scheduleReset();
    }, Math.min(MAX_TIMER_MS, Math.max(1, at - this.now())));
    this.resetTimer.unref();
  }

  close() {
    this.enabled = false;
    clearInterval(this.safetyTimer);
    clearTimeout(this.startTimer);
    clearTimeout(this.resetTimer);
    this.resets.clear();
    this.usageEvents.clear();
  }
}
