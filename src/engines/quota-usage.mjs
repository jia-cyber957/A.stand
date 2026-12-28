/**
 * Native upstream usage → A.stand quota-usage contract.
 *
 * The quota scheduler only accepts a reading that names the SAME account scope, the SAME window
 * label and the SAME unit as the cached official snapshot, and that carries either an absolute
 * remaining amount or an event-scoped deduction. Token counters and percent-only guesses are
 * rejected on purpose, so an adapter must never invent a percentage out of thin air.
 *
 * This module therefore maps ONLY what the upstream actually reported:
 *   - Codex app-server `account/rateLimits/read` → an absolute credits balance (unit `credits`).
 *   - ACP `session/update` quota payloads (`quota` / `_meta.quota`) → the absolute amount the
 *     agent itself reported, or a percentage the agent paired with its own denominator.
 *   - Everything else (ACP context/token counts, headless CLIs without a quota event) → nothing.
 *
 * `null` means "the upstream did not provide a usable reading"; the caller must then send no
 * quota usage instead of a fabricated one.
 */

/** Window label of the Codex credits allowance; it mirrors the official quota snapshot. */
export const CODEX_CREDITS_LABEL = "Credits";
export const CODEX_CREDITS_UNIT = "credits";

/** Event ids persisted by the scheduler must match schema.mjs' `lastUsageEventId` contract. */
const EVENT_ID = /^[\w:.-]{1,120}$/;
const QUOTA_CONTAINERS = ["quota", "quotaUsage", "quota_usage"];
const ABSOLUTE_KEYS = ["remaining", "balance", "left", "available", "remainingBalance", "remaining_balance",
  "remainingQuota", "remaining_quota"];
const LIMIT_KEYS = ["limit", "total", "allowance", "quota", "entitlement"];
const REMAINING_PERCENT_KEYS = ["remainingPercent", "remaining_percent", "percentRemaining", "percent_remaining",
  "remainingPct", "remaining_pct"];
const USED_PERCENT_KEYS = ["usedPercent", "used_percent", "percentUsed", "percent_used", "usedPct", "used_pct"];
const RESET_KEYS = ["resetsAt", "resets_at", "resetAt", "reset_at", "resetTime", "reset_time"];
const LABEL_KEYS = ["label", "window", "windowLabel", "window_label", "name"];
const UNIT_KEYS = ["unit", "currency"];
const EVENT_KEYS = ["eventId", "event_id", "requestId", "request_id"];
const TOKEN_COUNTER = /token|context(?:window)?|^size$/i;
const MAX_ACP_EVENTS = 16;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const clampPercent = (value) => Math.max(0, Math.min(100, value));
const round2 = (value) => Math.round(value * 100) / 100;

function pick(source, keys) {
  if (!isObject(source)) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function pickText(source, keys, max) {
  const value = pick(source, keys);
  return typeof value === "string" ? value.trim().slice(0, max) || "" : "";
}

function pickNumber(source, keys) {
  const value = pick(source, keys);
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * Stable id for one upstream reading. Two turns that observe the SAME reading produce the SAME
 * id, so the scheduler can treat the second one as an idempotent replay instead of a new event.
 */
export function quotaUsageEventId(snapshot, source = "upstream") {
  const fetchedAtMs = Number(snapshot?.fetchedAtMs);
  if (!Number.isFinite(fetchedAtMs) || fetchedAtMs <= 0) return "";
  const generation = Number(snapshot?.generation) || 0;
  return `${source}:${generation}:${fetchedAtMs}`;
}

/**
 * Map a Codex rate-limit snapshot onto the quota-usage contract.
 *
 * Only the credits allowance qualifies: it is an absolute amount in a known unit, exactly what
 * the scheduler can apply. The 5h/7d windows are percentages without a denominator and are
 * deliberately dropped instead of being converted into points.
 *
 * @returns {{ eventId: string, windows: Array<{ label: string, unit: string, remaining: number }> } | null}
 */
export function mapRateLimitQuotaUsage(snapshot, { source = "codex-rate-limits" } = {}) {
  if (!snapshot || typeof snapshot !== "object") return null;
  if (snapshot.stale === true) return null;
  const credits = snapshot.credits;
  if (!credits || typeof credits !== "object") return null;
  if (credits.unlimited === true) return null;
  if (credits.hasCredits !== true) return null;
  const balance = credits.balance;
  // A missing balance is NOT a zero balance: `Number(null)` is 0, which would wrongly drain
  // the account. Only a real numeric value may be forwarded.
  if (typeof balance !== "number" && (typeof balance !== "string" || !balance.trim())) return null;
  const remaining = Number(balance);
  if (!Number.isFinite(remaining) || remaining < 0) return null;
  const eventId = quotaUsageEventId(snapshot, source);
  if (!eventId) return null;
  return {
    eventId,
    windows: [{ label: CODEX_CREDITS_LABEL, unit: CODEX_CREDITS_UNIT, remaining }],
  };
}

/**
 * Read the engine's CURRENT upstream snapshot and map it.
 *
 * `engine.latestRateLimits` is already bound to the live connection generation AND the current
 * account scope, so a reading can never leak from another account. When the upstream provided no
 * reading (or the CLI does not speak the protocol at all) the result is `null`.
 */
export function readNativeQuotaUsage(engine, { source = "codex-rate-limits" } = {}) {
  try {
    const snapshot = engine?.latestRateLimits;
    if (!snapshot) return null;
    return mapRateLimitQuotaUsage(snapshot, { source });
  } catch {
    return null;
  }
}

/**
 * ACP agents may attach an explicit quota payload to `session/update`. The plain
 * `sessionUpdate: "usage_update"` fields (`used` / `size`) are CONTEXT TOKEN TRACKING and are
 * never read as quota here: only an explicit `quota` / `_meta.quota` container (or a
 * `*_update` notification whose name itself is quota) can carry an allowance.
 */
function quotaPayload(update, params) {
  for (const key of QUOTA_CONTAINERS) {
    if (isObject(update[key])) return update[key];
    if (isObject(params?.[key])) return params[key];
  }
  for (const meta of [update._meta, params?._meta]) {
    if (!isObject(meta)) continue;
    for (const key of QUOTA_CONTAINERS) if (isObject(meta[key])) return meta[key];
  }
  if (/quota/i.test(String(update.sessionUpdate || ""))) return update;
  return null;
}

function hasTokenCounter(payload) {
  return Object.entries(payload).some(([key, value]) =>
    TOKEN_COUNTER.test(key) && value !== null && value !== undefined);
}

/** One ACP quota window: absolute remaining, or a percentage WITH the upstream's own total. */
function normalizeAcpWindow(entry) {
  if (!isObject(entry) || hasTokenCounter(entry)) return null;
  const label = pickText(entry, LABEL_KEYS, 80);
  if (!label) return null;
  const unit = pickText(entry, UNIT_KEYS, 24);
  const remaining = pickNumber(entry, ABSOLUTE_KEYS);
  const limit = pickNumber(entry, LIMIT_KEYS);
  const remainingPercent = pickNumber(entry, REMAINING_PERCENT_KEYS);
  const usedPercent = pickNumber(entry, USED_PERCENT_KEYS);
  let absolute = remaining;
  if (absolute === null && limit !== null && limit > 0) {
    if (remainingPercent !== null) absolute = limit * clampPercent(remainingPercent) / 100;
    else if (usedPercent !== null) absolute = limit * (100 - clampPercent(usedPercent)) / 100;
  }
  if (absolute === null) return null;
  const resetsAt = pick(entry, RESET_KEYS);
  return {
    label,
    ...(unit ? { unit } : {}),
    remaining: round2(absolute),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function normalizeAcpQuotaEvent(payload, { observedAt, source }) {
  if (!isObject(payload) || hasTokenCounter(payload)) return null;
  const entries = Array.isArray(payload.windows) ? payload.windows : [payload];
  const windows = entries.map(normalizeAcpWindow).filter(Boolean);
  if (!windows.length) return null;
  const provided = pickText(payload, EVENT_KEYS, 120);
  return {
    eventId: EVENT_ID.test(provided) ? provided : quotaUsageEventId({ fetchedAtMs: observedAt, generation: 0 }, source),
    windows,
    observedAt,
  };
}

/**
 * Collect the quota events a single ACP turn receives.
 *
 * `wrap(listener)` keeps the existing streaming listener untouched and only taps
 * `session/update`; the LAST usable event of the turn wins (it is the freshest reading). The
 * scheduler still enforces account/window/unit matching and de-dupes absolute readings, so a
 * repeated notification can never double-deduct or trigger a second zero refresh.
 */
export function createAcpQuotaCollector({ engineId = "", source = "acp-quota", now = Date.now } = {}) {
  const events = [];
  const eventSource = `${source}:${engineId || "engine"}`;
  const collect = (msg) => {
    if (!msg || msg.method !== "session/update") return false;
    const update = msg.params?.update;
    if (!isObject(update)) return false;
    const payload = quotaPayload(update, msg.params);
    if (!payload) return false;
    const event = normalizeAcpQuotaEvent(payload, { observedAt: now(), source: eventSource });
    if (!event) return false;
    events.push(event);
    if (events.length > MAX_ACP_EVENTS) events.shift();
    return true;
  };
  const wrap = (listener) => {
    const wrapped = (msg) => { collect(msg); return listener?.(msg); };
    wrapped.finish = (...args) => listener?.finish?.(...args);
    return wrapped;
  };
  const usage = () => {
    const last = events.at(-1);
    return last ? { eventId: last.eventId, windows: last.windows } : null;
  };
  return { collect, wrap, usage, events };
}
