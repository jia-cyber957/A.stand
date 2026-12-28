import { normalizeAccountFields } from "./account-fields.mjs";
import { resolveDshCredentialHome } from "./dsh-credentials.mjs";
import { probeOfficialAccount } from "./probes/official-state.mjs";
import { hasAccountProbe, probeAccount } from "./probes.mjs";

const ACCOUNT_CACHE_TTL_MS = 5 * 60_000;
const TRANSIENT_CACHE_TTL_MS = 20_000;
const accountCache = new Map();
const pending = new Map();

function cacheKey(engineId, profileDir, hints) {
  const home = engineId === "deepseek-harness" ? resolveDshCredentialHome(profileDir) : profileDir;
  return engineId + "::" + JSON.stringify([home || "", hints.dataDir || ""]);
}

const evidenceKey = (hints) => JSON.stringify([hints.dynamicModelCount || 0, hints.probeAlive === true, hints.freeSelected === true]);

export function getCachedCliAccountInfo(engineId, profileDir = "", hints = {}) {
  const hit = accountCache.get(cacheKey(engineId, profileDir, hints));
  const ttl = hit?.value?.status === "error" || hit?.value?.transientFallback ? TRANSIENT_CACHE_TTL_MS : ACCOUNT_CACHE_TTL_MS;
  if (!hit || hit.evidence !== evidenceKey(hints) || Date.now() - hit.ts >= ttl) return null;
  return { ...hit.value, cached: true };
}

export function clearCliAccountCache(engineId = "") {
  for (const cache of [accountCache, pending]) {
    for (const key of cache.keys()) {
      if (!engineId || key.startsWith(engineId + "::")) cache.delete(key);
    }
  }
}

async function readAccount(engineId, def, profileDir, hints) {
  let parsed;
  let fallback = hasAccountProbe(engineId) ? "logged_out" : "unknown";
  try {
    parsed = await probeAccount(engineId, def, profileDir, hints);
  } catch {
    fallback = "error";
    parsed = { engineId, loginMethod: engineId, detail: "Probe failed" };
  }
  const fields = normalizeAccountFields({ ...parsed, modelCount: parsed.modelCount ?? hints.dynamicModelCount });
  // `noAuthRequired` is the explicit "no sign-in needed, the free tier already works" verdict
  // (OpenCode). It never means a login session exists, so `loggedIn` stays false.
  const noAuthRequired = parsed?.noAuthRequired === true;
  return {
    ...parsed,
    ...fields,
    status: fields.loggedIn || noAuthRequired ? "ready" : fields.localConfigOnly ? "local_config" : fallback,
    accountLabel: fields.email || fields.username || fields.nickname ||
      (fields.loggedIn ? "已登录" : noAuthRequired ? "无需登录" : "未登录"),
    checkedAt: new Date().toISOString(),
    cached: false,
  };
}

export async function probeCliAccountInfo(engineId, def, profileDir = "", hints = {}) {
  const local = probeOfficialAccount(engineId, hints);
  if (local) return { ...local, checkedAt: new Date().toISOString(), cached: false };
  const key = cacheKey(engineId, profileDir, hints);
  const cached = getCachedCliAccountInfo(engineId, profileDir, hints);
  if (cached) return cached;
  const evidence = evidenceKey(hints);
  const previous = accountCache.get(key);
  const active = pending.get(key);
  if (active?.evidence === evidence) return { ...await active.probe };
  const probe = readAccount(engineId, def, profileDir, hints).then((fresh) => {
    const fallback = previous?.evidence === evidence && previous.value?.loggedIn === true &&
      (fresh.status === "error" || fresh.transientFallback === true);
    // Never publish a temporary failure over known same-lane evidence. Explicit
    // logged_out / invalidation does not fall back to the old principal.
    const value = fallback ? { ...previous.value, transientFallback: true } : fresh;
    if (pending.get(key)?.probe === probe) {
      accountCache.set(key, { ts: Date.now(), value, evidence });
      pending.delete(key);
    }
    return value;
  });
  pending.set(key, { probe, evidence });
  return { ...await probe };
}
