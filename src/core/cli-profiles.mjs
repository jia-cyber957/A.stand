import fs from "node:fs";
import path from "node:path";
import { readAccountMeta, shortAccountFingerprint } from "./cli-profiles/account-fields.mjs";
import { doubaoLocalAccount } from "./cli-profiles/doubao-local-evidence.mjs";
import { readActiveDoubaoProfile } from "./cli-profiles/doubao-vault.mjs";

export {
  clearCliAccountCache,
  getCachedCliAccountInfo,
  probeCliAccountInfo,
} from "./cli-profiles/account-cache.mjs";
export {
  describeDoubaoLockError,
  isDoubaoLockError,
  readActiveDoubaoProfile,
  readDoubaoLoginIdentity,
  reconcileDoubaoVaultState,
  swapDoubaoAccountVault,
  validateDoubaoVaultSwitch,
  withDoubaoVaultLock,
} from "./cli-profiles/doubao-vault.mjs";
export { readDshAccountGrantFingerprint, resolveDshCredentialHome } from "./cli-profiles/dsh-credentials.mjs";
export {
  buildProfileLaunchOverlay,
  cleanupOrphanProfileDirs,
  ensureCodeArtsProfileReady,
  ensureProfileDirReady,
  resolveProfileDir,
  supportsMultiAccountIsolation,
} from "./cli-profiles/overlay.mjs";
export {
  parseDoubaoAuthStatus,
  parseJunieListModels,
  parseKiroWhoami,
  parseMiniMaxProviderList,
  parseQoderStatus,
} from "./cli-profiles/parsers.mjs";

// ── Per-account CLI model catalog cache ──────────────────────────────────────
// A shared CLI engine can serve several accounts whose ACP catalogs differ (for example a paid
// Doubao account advertising numeric ids while the free account advertises string ids). The disk
// cache is therefore keyed by (engineId, version, accountKey) so switching accounts never serves
// the previous account's model list. Old unkeyed cache files stay readable when no fingerprint
// exists (single-account/backward-compatible installs).
const MODEL_CACHE_SCHEMA_VERSION = 2;
const diskModelCacheByDir = new Map();

export function withoutLegacyDefaultModels(models) {
  return (Array.isArray(models) ? models : []).filter((m) => m?.id &&
    !/^cli:[^:]+:default$/.test(m.id) && m.id !== "cli-codex-default" && m.id !== "cli-claude-default" && m.id !== "cli-agy-default");
}

function emptyModelCache() {
  return { version: MODEL_CACHE_SCHEMA_VERSION, engines: {}, accounts: {} };
}

function loadDiskModelCache(dataDir) {
  if (!dataDir) return emptyModelCache();
  if (diskModelCacheByDir.has(dataDir)) return diskModelCacheByDir.get(dataDir);
  const file = path.join(dataDir, "cli-models-cache.json");
  let data = emptyModelCache();
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.engines && typeof parsed.engines === "object") {
        data = {
          version: MODEL_CACHE_SCHEMA_VERSION,
          engines: parsed.engines,
          accounts: parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
        };
      }
    }
  } catch {}
  diskModelCacheByDir.set(dataDir, data);
  return data;
}

function settingsCliProfiles(dataDir, engineId) {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(path.resolve(dataDir), "settings.json"), "utf8"));
    const list = settings?.cliAccountProfiles?.[engineId];
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

function activeProfileIdForCache(dataDir, engineId, engine) {
  if (engineId === "doubao") {
    const id = readActiveDoubaoProfile(dataDir);
    return id === null ? "__pending__" : (id || "default");
  }
  try {
    if (typeof engine?.currentProfileId === "function") {
      const id = String(engine.currentProfileId() || "").trim();
      if (id) return id;
    }
  } catch {}
  const profiles = settingsCliProfiles(dataDir, engineId);
  if (Array.isArray(profiles)) {
    const first = profiles.find((profile) => profile && profile.enabled !== false &&
      profile.defaultAccountUnbound !== true && profile.id);
    if (first?.id) return String(first.id);
    if (profiles.some((profile) => profile?.id === "default")) return "default";
  }
  return "default";
}

/** Stable account scope for the CLI model catalog: active profileId + account fingerprint when known. */
export function readCliModelCacheAccountKey(dataDir, engineId, engine = null) {
  if (!dataDir || !engineId) return "";
  const profileId = activeProfileIdForCache(dataDir, engineId, engine);
  if (profileId === "__pending__") return "__pending__";
  let fingerprint = "";
  try {
    fingerprint = readAccountMeta(dataDir, engineId, profileId).accountFingerprint || "";
  } catch {}
  if (!fingerprint && engineId === "doubao") {
    try {
      const local = doubaoLocalAccount({ dataDir, profileId });
      if (local?.loggedIn && local.userId) fingerprint = shortAccountFingerprint(local.userId);
    } catch {}
  }
  if (!fingerprint) {
    const profiles = settingsCliProfiles(dataDir, engineId);
    const row = Array.isArray(profiles) ? profiles.find((profile) => profile?.id === profileId) : null;
    const stored = typeof row?.accountFingerprint === "string" ? row.accountFingerprint.trim().toLowerCase() : "";
    if (/^[\da-f]{8}$/.test(stored)) fingerprint = stored;
  }
  return fingerprint ? `${profileId}:${fingerprint}` : profileId;
}

function legacyCacheAllowed(dataDir, cache, engineId, accountKey) {
  const legacy = cache.engines?.[engineId];
  if (!legacy) return false;
  if (legacy.accountKey) return legacy.accountKey === accountKey;
  if (!accountKey || accountKey === "default") return true;
  const profiles = settingsCliProfiles(dataDir, engineId);
  if (!Array.isArray(profiles)) return false;
  const enabled = profiles.filter((profile) => profile && profile.enabled !== false && profile.defaultAccountUnbound !== true);
  return enabled.length <= 1;
}

function cacheModelsFor(entry, version) {
  if (!entry || !Array.isArray(entry.models) || !entry.models.some((m) => m && !m.isDefault)) return null;
  if (version && entry.version && entry.version !== version) return null;
  const valid = withoutLegacyDefaultModels(entry.models.filter((m) => m && typeof m.id === "string" && m.id));
  return valid.some((m) => !m.isDefault) ? valid : null;
}

function hasOtherAccountCache(cache, engineId, accountKey) {
  const accounts = cache.accounts?.[engineId];
  if (accounts && Object.keys(accounts).some((key) => key !== accountKey)) return true;
  const legacy = cache.engines?.[engineId];
  return Boolean(legacy?.accountKey && legacy.accountKey !== accountKey);
}

function clearBaseCatalog(base, engineId) {
  base.latestModels = [];
  base.modelsFetchedAt = 0;
  if (engineId === "junie") base.junieCatalog = [];
  delete base.__cliModelsCacheAccountKey;
}

export function hydrateCliModelsFromCache(dataDir, engineId, version, engine, accountKey = "") {
  const base = engine?.baseEngine || engine;
  if (!dataDir || !engineId || !base) return null;
  const key = String(accountKey || readCliModelCacheAccountKey(dataDir, engineId, engine) || "");
  if (key === "__pending__") return null;
  const cache = loadDiskModelCache(dataDir);
  let entry = cache.accounts?.[engineId]?.[key] || null;
  if (!entry && legacyCacheAllowed(dataDir, cache, engineId, key)) entry = cache.engines?.[engineId] || null;
  const valid = cacheModelsFor(entry, version);
  const hasConcrete = (base.latestModels || []).some((m) => m && !m.isDefault);
  const baseKey = base.__cliModelsCacheAccountKey;
  if (hasConcrete) {
    if (baseKey === key) return base.latestModels;
    if (baseKey !== undefined && baseKey !== key) {
      clearBaseCatalog(base, engineId);
    } else if (baseKey === undefined && !valid && hasOtherAccountCache(cache, engineId, key)) {
      // Unknown provenance and another account owns the cache: never surface it as this account.
      clearBaseCatalog(base, engineId);
    }
  }
  if (!valid) {
    base.__cliModelsCacheAccountKey = key;
    return null;
  }
  base.latestModels = valid;
  if (engineId === "junie" && !base.junieCatalog?.length) base.junieCatalog = valid;
  base.__cliModelsCacheAccountKey = key;
  return valid;
}

export function saveCliModelsCache(dataDir, engineId, version, models, accountKey = "") {
  if (!dataDir || !engineId || !Array.isArray(models)) return;
  const concrete = models.filter((m) => m && !m.isDefault);
  if (!concrete.length) return;
  const cache = loadDiskModelCache(dataDir);
  const slim = withoutLegacyDefaultModels(models).map((m) => ({
    id: String(m.id || ""),
    modelName: String(m.modelName || ""),
    displayName: String(m.displayName || m.modelName || ""),
    displayNameZh: String(m.displayNameZh || m.displayName || m.modelName || ""),
    ...(m.description ? { description: String(m.description).slice(0, 200) } : {}),
    isDefault: Boolean(m.isDefault),
    engine: String(m.engine || engineId),
  }));
  const key = String(accountKey || readCliModelCacheAccountKey(dataDir, engineId) || "");
  const entry = {
    version: String(version || ""),
    updatedAt: Date.now(),
    ...(key && key !== "__pending__" ? { accountKey: key } : {}),
    models: slim,
  };
  cache.engines = cache.engines || {};
  cache.accounts = cache.accounts || {};
  if (key && key !== "__pending__") {
    cache.accounts[engineId] = { ...(cache.accounts[engineId] || {}), [key]: entry };
  }
  cache.engines[engineId] = entry;
  const file = path.join(dataDir, "cli-models-cache.json");
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), "utf8");
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
  }
}
