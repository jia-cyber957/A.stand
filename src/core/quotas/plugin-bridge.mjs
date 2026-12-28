import { safePluginError } from "../plugins/codes.mjs";
import { isTransientQuotaStatus, quotaDisplayText, quotaScope, quotaSnapshot } from "./schema.mjs";

const SLUG = /^[a-z0-9_-]{1,40}$/;
const slug = (value) => typeof value === "string" && SLUG.test(value);

// Plugin values stay in display state. The orchestrator never consumes this module.
export function pluginQuotaProjection(manifest, result) {
  const raw = result?.value;
  if (!raw || typeof raw !== "object" || raw.unsupported) return [];
  const hidden = [...(result.secrets || [])].filter((secret) => typeof secret === "string" && secret.length > 0);
  const display = (value, fallback, scrub = true) => {
    if (typeof value !== "string") return fallback;
    return hidden.some((secret) => value === secret || (secret.length >= 4 &&
      (value.includes(secret) || value.includes(encodeURIComponent(secret))))) ? fallback :
      scrub ? quotaDisplayText(value) || fallback : value;
  };
  const snapshots = Array.isArray(raw.snapshots) ? raw.snapshots.slice(0, 8) : [raw];
  const seen = new Map();
  return snapshots.filter((value) => value && typeof value === "object").map((value, position) => {
    const region = slug(value.region) ? display(value.region, "default", false) : "default";
    const profileId = slug(value.profileId) ? display(value.profileId, "default", false) : "default";
    const engineId = slug(value.engineId) ? display(value.engineId, null, false) : null;
    const scope = JSON.stringify([manifest.id, engineId, region, profileId]);
    const index = seen.get(scope) || 0;
    seen.set(scope, index + 1);
    const windows = (Array.isArray(value.windows) ? value.windows.slice(0, 32) : []).filter((entry) => entry && typeof entry === "object")
      .map(({ label, unit, used, limit, remaining, usedPercent, remainingPercent, resetsAt }) => ({
        label: display(label, "Usage"), unit: display(unit, null), used: displayNumber(used), limit: displayNumber(limit),
        remaining: displayNumber(remaining), usedPercent: displayNumber(usedPercent),
        remainingPercent: displayNumber(remainingPercent), resetsAt: typeof resetsAt === "number" ? resetsAt : display(resetsAt, null, false),
      }));
    const snapshot = quotaSnapshot({ provider: manifest.id, region, profileId,
      accountScope: quotaScope(`${scope}:${index}`), source: "plugin" }, {
      plan: display(value.plan, null), status: value.status, windows, backfillingResetTime: value.backfillingResetTime,
      expiresAt: typeof value.expiresAt === "number" ? value.expiresAt : display(value.expiresAt, null, false),
      expiryBatches: Array.isArray(value.expiryBatches) ? value.expiryBatches.slice(0, 16).map((batch) => ({
        amount: displayNumber(batch?.amount), unit: display(batch?.unit, null),
        expiresAt: typeof batch?.expiresAt === "number" ? batch.expiresAt : display(batch?.expiresAt, null, false),
      })) : undefined,
    });
    return { ...snapshot, engineId, accountLabel: quotaDisplayText(display(value.accountLabel, null), 48) ||
      (position === 0 ? "主" : `备${position}`) };
  });
}

export function retainPluginQuota(previous, snapshots, failure) {
  const stale = (snapshot, status) => ({ ...snapshot, stale: true, status, lastRefreshError: status });
  if (isTransientQuotaStatus(failure)) return previous.map((snapshot) => stale(snapshot, failure));
  return snapshots.map((snapshot) => {
    const cached = previous.find((entry) => entry.accountScope === snapshot.accountScope && entry.usageKnown);
    return cached && isTransientQuotaStatus(snapshot.status) ? stale(cached, snapshot.status) : snapshot;
  });
}

export function pluginQuotaStatus(result, snapshots) {
  if (result.status !== "ok") return result.status;
  if (snapshots.some((snapshot) => snapshot.usageKnown && snapshot.status === "ok")) return "ok";
  return snapshots.find((snapshot) => snapshot.status !== "unknown")?.status ||
    quotaSnapshot({ source: "plugin" }, { status: result.value?.status }).status;
}

function displayNumber(value) {
  return typeof value === "number" ? value : null;
}

export function pluginQuotaDiagnostic(manifest, result, snapshots) {
  const reported = [result.value, ...(Array.isArray(result.value?.snapshots) ? result.value.snapshots.slice(0, 8) : [])]
    .map((value) => safePluginError(manifest, value?.lastError)).find(Boolean);
  if (reported) return reported;
  const status = result.status !== "ok" ? result.status : result.value?.status;
  if (result.value?.unsupported) return safePluginError(manifest, null, "unsupported_version");
  if (snapshots.length && snapshots.every((snapshot) => snapshot.usageKnown)) return null;
  const fallback = status === "timeout" ? "timeout" : status === "error" ? "worker_crash"
    : status === "unauthenticated" || snapshots.some((snapshot) => snapshot.status === "unauthenticated")
      ? "credential_missing" : "no_usage_fields";
  return safePluginError(manifest, result.lastError, fallback);
}

export function collectPluginQuotas(plugins) {
  return plugins.filter((plugin) => plugin.enabled).flatMap((plugin) => plugin.snapshots);
}

/**
 * Host-side binding evidence for the ledger.
 *
 * Only a manifest-reviewed `quotaBinding` (engine + region + declared credential slot) can
 * produce evidence, and the credential digests come from the host injection layer — never from
 * the worker's returned object. The projection and the client therefore cannot choose which
 * official account a plugin is fused with.
 */
export function pluginQuotaBindings(manifest, result, snapshots) {
  const binding = manifest?.quotaBinding;
  if (!binding || !Array.isArray(snapshots) || !snapshots.length) return [];
  const hashes = result?.credentialHashes?.[binding.credentialSlot];
  if (!Array.isArray(hashes) || !hashes.length) return [];
  const region = binding.region;
  const candidates = snapshots.filter((snapshot) => (snapshot.region || "default") === region);
  if (candidates.length !== 1 || !candidates[0].accountScope) return [];
  return [{
    pluginId: manifest.id,
    pluginAccountScope: candidates[0].accountScope,
    engineId: binding.engineId,
    region,
    ...(binding.channelId && { channelId: binding.channelId }),
    credentialHashes: [...new Set(hashes.filter((hash) => /^[a-f0-9]{64}$/.test(hash)))],
  }];
}
