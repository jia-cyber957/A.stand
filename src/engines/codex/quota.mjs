import os from "node:os";
import path from "node:path";
import { codexAccountIdentity } from "./account-identity.mjs";

/**
 * Canonical form of an account scope. Windows paths are case-insensitive, so two spellings of the
 * same CODEX_HOME must compare equal or a quota snapshot would look like a foreign account.
 */
export function normalizeAccountScope(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const dir = path.resolve(raw);
  return process.platform === "win32" ? dir.toLowerCase() : dir;
}

export function accountScope(home) {
  return normalizeAccountScope(home || path.join(os.homedir(), ".codex"));
}

export function currentCodexAccountScope() {
  return accountScope(process.env.CODEX_HOME);
}

/** True only when `snapshot` was captured for exactly `scope`; an empty side never matches. */
export function isQuotaForAccountScope(snapshot, scope) {
  const want = normalizeAccountScope(scope);
  const got = normalizeAccountScope(snapshot?.accountScope);
  return Boolean(want && got && want === got);
}

export function isFreshCodexQuota(snapshot, now = Date.now()) {
  return Boolean(snapshot && !snapshot.stale && Number.isFinite(snapshot.fetchedAtMs) &&
    snapshot.fetchedAtMs > 0 && now - snapshot.fetchedAtMs <= 45_000);
}

export function codexQuotaExhaustion(limits, now) {
  const primary = limits.primary?.usedPercent >= 100;
  const secondary = limits.secondary?.usedPercent >= 100;
  const reachedType = String(limits.rateLimitReachedType || "");
  if (!reachedType && !primary && !secondary) return null;
  const resets = [
    (primary || /primary|5h/i.test(reachedType)) && limits.primary?.resetsAtMs,
    (secondary || /secondary|weekly|7d/i.test(reachedType)) && limits.secondary?.resetsAtMs,
  ].filter((ms) => Number.isFinite(ms) && ms > now && ms <= 8.64e15);
  return {
    resetsAtMs: resets.length ? Math.max(...resets) : null,
    reason: reachedType || (secondary && !primary ? "weekly_quota_exhausted" : "5h_quota_exhausted"),
  };
}

export function parseRateLimitSnapshot(snap, { fetchedAtMs = Date.now(), generation = 0, accountScope = "default" } = {}) {
  if (!snap || typeof snap !== "object") return null;
  const parseWin = (w) => {
    if (!w || typeof w !== "object") return null;
    const usedPercent = typeof w.usedPercent === "number" ? w.usedPercent : null;
    const remainingPercent = usedPercent != null ? Math.max(0, 100 - usedPercent) : null;
    const resetsAtMs = typeof w.resetsAt === "number" ? w.resetsAt * 1000 : null;
    return {
      usedPercent,
      remainingPercent,
      windowDurationMins: w.windowDurationMins ?? null,
      resetsAtMs,
      resetsAtIso: resetsAtMs ? new Date(resetsAtMs).toISOString() : null,
    };
  };
  return {
    planType: snap.planType || null,
    limitName: snap.limitName || snap.limitId || null,
    rateLimitReachedType: snap.rateLimitReachedType || null,
    primary: parseWin(snap.primary),
    secondary: parseWin(snap.secondary),
    credits: snap.credits
      ? {
          balance: snap.credits.balance ?? null,
          hasCredits: Boolean(snap.credits.hasCredits),
          unlimited: Boolean(snap.credits.unlimited),
        }
      : null,
    fetchedAtMs,
    generation,
    accountScope,
    stale: false,
    updatedAt: new Date(fetchedAtMs).toISOString(),
  };
}

/**
 * Turn an upstream error string into an Error carrying the quota/rate-limit marks.
 * A fresh snapshot bound to the current connection generation supplies `resetsAtMs`.
 */
export function classifyCodexError(engine, errText) {
  const low = String(errText || "").toLowerCase();
  const isRateLimit =
    low.includes("rate_limit") ||
    low.includes("rate limit") ||
    low.includes("usage_limit") ||
    low.includes("usage limit") ||
    low.includes("429") ||
    low.includes("credits_depleted") ||
    low.includes("too many requests");
  const err = new Error(errText);
  if (isRateLimit) {
    err.isRateLimit = true;
    const now = Date.now();
    const snapshot = engine.latestRateLimits;
    if (isFreshCodexQuota(snapshot, now)) err.resetsAtMs = codexQuotaExhaustion(snapshot, now)?.resetsAtMs ?? undefined;
  }
  return err;
}

/**
 * Read the 5h/7d quota snapshot. A cached snapshot from the current connection
 * generation wins unless `force`; any failure invalidates it instead of throwing.
 *
 * A snapshot captured for another account scope is never returned: it is marked stale first so a
 * dashboard cache cannot keep serving the previous account's quota, then a refresh is attempted.
 */
export async function readCodexRateLimits(engine, ctx, force = false) {
  const activeScope = engine.currentAccountScope();
  const cached = engine.latestRateLimits;
  const scopeMatches = isQuotaForAccountScope(cached, activeScope);
  const identityMatches = cached?.codexIdentity === codexAccountIdentity(activeScope).identity;
  if (!force && scopeMatches && identityMatches && engine.isCurrentQuotaSnapshot(cached) && isFreshCodexQuota(cached)) return cached;
  if (cached && !scopeMatches) ctx.invalidateQuota();
  try {
    await engine.ensureConnected();
  } catch {
    if (cached && engine.latestRateLimits === cached) ctx.invalidateQuota();
    return null;
  }
  const proc = engine.proc;
  const generation = engine.connectionGeneration;
  const scope = engine.connectionAccountScope;
  const isCurrent = () => engine.proc === proc && engine.initialized &&
    ctx.matchesQuotaScope({ generation, accountScope: scope });
  try {
    if (!isCurrent()) return null;
    const res = await ctx.request("account/rateLimits/read", {}, 10_000);
    if (!isCurrent()) return null;
    const snap = res?.rateLimits || res?.rateLimitsByLimitId?.codex || Object.values(res?.rateLimitsByLimitId || {})[0];
    const snapshot = parseRateLimitSnapshot(snap, { generation, accountScope: scope });
    if (!snapshot) throw new Error("Codex returned no rate-limit snapshot");
    snapshot.codexIdentity = engine.connectionAccountIdentity;
    engine.latestRateLimits = snapshot;
    return snapshot;
  } catch {
    if (isCurrent()) ctx.invalidateQuota();
    return null;
  }
}
