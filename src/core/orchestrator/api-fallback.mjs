import { API_TIERS, channelSource, mayUseChannel } from "../store/routing-policy.mjs";
import { isModelEnabledForDispatch } from "../store/models.mjs";
import { enabledProfileIds, modelAccountCooldowns, modelCooldown } from "./cli-account-rotation.mjs";
import { supportsMultiAccountIsolation } from "../cli-profiles.mjs";

// Only durable exhaustion or a vendor-confirmed rate limit. A circuit, auth failure,
// expired credential, missing login or mere display-only balance is never enough.
const exhausted = new Set(["quota_depleted","5h_quota_exhausted","weekly_quota_exhausted",
  "rate_limit_reached","primary","secondary","primary_and_secondary","primary_and_secondary_limits_reached",
  "primary_limit_reached","secondary_limit_reached"]);

export function tierTarget(store, native) {
  if (store.settings.autoFallbackOnLimit === false || !native || native.mode !== "cli" || !API_TIERS.includes(native.tier) ||
      !isModelEnabledForDispatch(store,native)) return null;
  if (supportsMultiAccountIsolation(native.engine) && !enabledProfileIds(store,native.engine).length) return null;
  const id = store.settings.apiFallbacks?.[native.tier];
  const entry = channelSource(store.settings.channels,id);
  if (!entry || !mayUseChannel(entry.channel)) return null;
  const candidate = store.getModelById(id);
  if (!candidate || candidate.id !== id || candidate.mode !== "api" || candidate.mounted ||
      candidate.channelId !== entry.channel.id || modelCooldown(store,candidate)) return null;
  return { ...candidate,tier:native.tier };
}

export function sameTarget(saved, live) {
  return Boolean(saved && live && saved.id === live.id && saved.channelId === live.channelId &&
    saved.apiKey === live.apiKey && saved.modelName === live.modelName && saved.baseUrl === live.baseUrl);
}

export function offeredFallback(store, native, rateLimitedProfile) {
  const target = tierTarget(store,native);
  if (!target) return null;
  // Account rotation has priority. Never infer that a second account is also limited.
  const rows = modelAccountCooldowns(store,native);
  return rows.length && rows.every(({profileId,cooldown}) =>
    (cooldown && !cooldown.manualOnly && exhausted.has(cooldown.reason)) ||
    (!cooldown && rateLimitedProfile === profileId)) ? target : null;
}

export function routeLabel(native, target) {
  const title = target.channelName || target.providerId || target.id;
  const fromRaw = native.modelName || native.name || native.id || "";
  const toRaw = target.modelName || target.name || target.id || "";
  return {
    channelName: native.tier + " 保底 · " + title,
    fallbackChain: [{kind:"tier-api",tier:native.tier,fromEngine:native.engine,
      fromModelName:native.displayName || native.name || fromRaw,fromRawModelName:fromRaw,
      fromModelId:native.id,toEngine:target.engine,toModelName:target.displayName || target.name || toRaw,
      toRawModelName:toRaw,toModelId:target.id,channelId:target.channelId}],
  };
}

export function fallbackNotice(job) {
  return job.channelName + " · " + job.fallbackChain.at(-1).fromModelName + " → " + job.modelDisplayName;
}

// The queue and the tier may name the same API. Neither route may replay a turn
// with side effects, or infer a pre-execution quota refusal from message text.
export function canReplayFailure(err, job, quotaFailure) {
  if (job.sessionId || job.requestedSessionId || job.softSteer || job.softSteerRounds ||
      job.interruptRequested || job.teardownUnverified || job.status !== "running" ||
      err?.isPromptTimeout || err?.isInterrupted || err?.partialText || err?.turnStarted === true) return false;
  if (!quotaFailure) return true;
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
  return status === 429 || err?.turnStarted === false || err?.notStarted === true;
}
