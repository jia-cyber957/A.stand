import os from "node:os";
import path from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { accountScope as normalizeCodexHome, isFreshCodexQuota, isQuotaForAccountScope, normalizeAccountScope } from "../../engines/codex/quota.mjs";
import { codexAccountIdentity } from "../../engines/codex/account-identity.mjs";
import { quotaDisplayText, quotaScope } from "./schema.mjs";

// The RPC scope is a CODEX_HOME path. The persisted key binds that path to the
// login fingerprint without retaining either value in the quota ledger.
export function codexLedgerKey(codexHome, codexIdentity) {
  const home = normalizeAccountScope(codexHome);
  return home && /^[a-f0-9]{64}$/.test(codexIdentity || "")
    ? quotaScope(JSON.stringify([home, codexIdentity])) : null;
}

export function matchesCodexQuota(snapshot, { codexHome, codexIdentity }) {
  return Boolean(isQuotaForAccountScope(snapshot, codexHome) &&
    (codexIdentity === undefined || (snapshot.codexIdentity ?? "") === codexIdentity));
}

export function codexQuotaAccountScope({ profileId, profileDir, codexHome, codexIdentity }) {
  return quotaScope(JSON.stringify(["codex", "default", profileId, profileDir, "", [codexHome, codexIdentity]]));
}

const finite = (value) => Number.isFinite(value) ? value : null;
const windowSnapshot = (window) => window && typeof window === "object" ? {
  usedPercent: finite(window.usedPercent),
  remainingPercent: finite(window.remainingPercent),
  windowDurationMins: finite(window.windowDurationMins),
  resetsAtMs: finite(window.resetsAtMs),
  resetsAtIso: Number.isFinite(window.resetsAtMs) && Math.abs(window.resetsAtMs) <= 8.64e15 && window.resetsAtMs
    ? new Date(window.resetsAtMs).toISOString() : null,
} : null;

export function sanitizeCodexRateLimits(raw) {
  if (!raw || !Number.isSafeInteger(raw.fetchedAtMs) || raw.fetchedAtMs <= 0 || raw.fetchedAtMs > 8.64e15) return null;
  const balance = raw.credits?.balance;
  return {
    planType: quotaDisplayText(raw.planType) || null,
    limitName: quotaDisplayText(raw.limitName) || null,
    rateLimitReachedType: quotaDisplayText(raw.rateLimitReachedType) || null,
    primary: windowSnapshot(raw.primary),
    secondary: windowSnapshot(raw.secondary),
    credits: raw.credits ? {
      balance: typeof balance === "string" && /^\d{1,16}(?:\.\d{1,12})?$/.test(balance) ? balance : finite(balance),
      hasCredits: raw.credits.hasCredits === true,
      unlimited: raw.credits.unlimited === true,
    } : null,
    fetchedAtMs: raw.fetchedAtMs,
    generation: finite(raw.generation) ?? 0,
    stale: raw.stale === true,
    updatedAt: new Date(raw.fetchedAtMs).toISOString(),
  };
}

const engineLedgers = new WeakMap();

export function bindCodexQuotaLedger(engine, registry) {
  if (engine) engineLedgers.set(engine, registry);
}

export function codexQuotaTarget(env = process.env, home = os.homedir(), profileId = "default", profileDir = "") {
  const codexHome = normalizeCodexHome(env.CODEX_HOME || path.join(home, ".codex"));
  const { identity: codexIdentity, verified: accountVerified, billing } = codexAccountIdentity(codexHome, env);
  const accountScope = codexQuotaAccountScope({ profileId, profileDir, codexHome, codexIdentity });
  let credentialStamp, credentialMtimeMs;
  try {
    const authFile = path.join(codexHome, "auth.json");
    const stat = lstatSync(authFile);
    if (stat.isFile()) {
      let digest = "";
      if (stat.size > 0 && stat.size <= 128 * 1024) {
        try { digest = quotaScope(readFileSync(authFile, "utf8")); } catch {}
      }
      credentialStamp = quotaScope(JSON.stringify([stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size, digest]));
      credentialMtimeMs = stat.mtimeMs;
    }
  } catch {}
  return { provider: "codex", source: "official_rpc", region: "default", profileId,
    ...(billing && {chargeGroup:quotaScope(JSON.stringify(["charge","codex",billing]))}),
    codexHome, codexIdentity, accountScope, accountVerified, stableAccountIdentity: Boolean(codexIdentity),
    credentialStamp, credentialMtimeMs };
}

export function peekCodexQuota(context) {
  if (context.codexIdentity === "") return null;
  const latest = context.codexEngine?.latestRateLimits;
  const cached = context.cacheStore?.readCodexRateLimits(context);
  return matchesCodexQuota(latest, context) && latest.fetchedAtMs >= (cached?.fetchedAtMs ?? 0) ? latest : cached ?? null;
}

export function projectCodexRateLimits(engine) {
  const ledger = engineLedgers.get(engine);
  const target = codexQuotaTarget(ledger?.context.env);
  const snapshot = peekCodexQuota({ ...target, codexEngine: engine, cacheStore: ledger?.cacheStore });
  if (!snapshot) return null;
  if (!snapshot.cached && ledger) ledger.recordCodexRateLimits(target, snapshot);
  return isFreshCodexQuota(snapshot) ? snapshot : { ...snapshot, stale: true };
}

/** Offers the fresh, account-bound ledger snapshot to dispatch before starting another RPC. */
export async function readTrackedCodexRateLimits(engine, { force = false, officialAccount = false } = {}) {
  const ledger = engineLedgers.get(engine);
  if (!ledger && !engine.currentAccountScope) return engine.readRateLimits(force);
  const active = codexQuotaTarget();
  const official = codexQuotaTarget(ledger?.context.env);
  if (officialAccount && active.accountScope !== official.accountScope) return null;
  const cached = ledger?.cacheStore?.readCodexRateLimits(active);
  const live = engine.latestRateLimits;
  if (!force && isFreshCodexQuota(cached) && (!matchesCodexQuota(live, active) || live.fetchedAtMs < cached.fetchedAtMs)) {
    return cached;
  }
  const result = await engine.readRateLimits(force);
  if (!matchesCodexQuota(result, active) || active.accountScope !== codexQuotaTarget().accountScope) return null;
  if (ledger && official.accountScope === active.accountScope) ledger.recordCodexRateLimits(official, result);
  return result;
}
