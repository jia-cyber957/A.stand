import { isFreshCodexQuota } from "../../../engines/codex/quota.mjs";
import { codexAccountIdentity } from "../../../engines/codex/account-identity.mjs";
import { CodexEngine } from "../../../engines/codex.mjs";
import { matchesCodexQuota, peekCodexQuota } from "../codex-snapshot.mjs";

export { peekCodexQuota };

export function parseCodexQuota(snapshot) {
  if (!snapshot) return { status: "unknown", error: "unavailable" };
  const windows = [
    [snapshot.primary, "5 hours"],
    [snapshot.secondary, "7 days"],
  ].filter(([window]) => window).map(([window, label]) => ({
    label: window.windowDurationMins ? `${window.windowDurationMins / 60}h` : label,
    remainingPercent: window.remainingPercent, usedPercent: window.usedPercent,
    resetsAt: window.resetsAtIso || window.resetsAtMs,
  }));
  if (snapshot.credits?.hasCredits && !snapshot.credits.unlimited && snapshot.credits.balance != null) {
    windows.push({ label: "Credits", remaining: snapshot.credits.balance, unit: "credits" });
  }
  return { plan: snapshot.planType, windows, observedAt: snapshot.updatedAt || snapshot.fetchedAtMs,
    stale: !isFreshCodexQuota(snapshot),
    backfillingResetTime: windows.some((window) => window.usedPercent >= 100 && !window.resetsAt) };
}

export async function readCodexQuota(context) {
  const cached = peekCodexQuota(context);
  if (!context.force && isFreshCodexQuota(cached)) return parseCodexQuota(cached);
  if (!context.daemonScript) return parseCodexQuota(cached);
  const output = await context.run(process.execPath, [context.daemonScript, "--quota-codex-worker"], {
    env: { ...context.env, CODEX_HOME: context.codexHome },
  });
  const result = context.parseJson(output);
  return matchesCodexQuota(result, context) &&
    (context.codexIdentity === undefined || codexAccountIdentity(context.codexHome, context.env).identity === context.codexIdentity)
    ? { ...parseCodexQuota(result), codexRateLimits: result }
    : parseCodexQuota(cached);
}

export async function runCodexQuotaWorker() {
  const engine = new CodexEngine(() => false);
  try {
    return await engine.readRateLimits(true);
  } finally {
    await engine.shutdown();
  }
}
