import { ISOLATED_ENGINES } from "../cli-profiles/overlay.mjs";
import { RETIRED_CLI_ENGINE_ID } from "../cli-registry.mjs";
import { canonicalizeLegacyModelId, isLegacyDefaultModelId } from "./model-refs.mjs";

export const CLI_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// Every engine that supports an isolated account directory must round-trip through
// settings.json, otherwise a secondary account silently disappears after a restart.
export const CLI_PROFILE_ENGINES = ISOLATED_ENGINES;
export const MAX_CLI_PROFILES = 20;

export function newDefaultProfile() {
  return {
    id: "default",
    label: "默认账号",
    enabled: true,
    isDefault: true,
    createdAt: new Date().toISOString(),
  };
}

export function defaultCliAccountProfiles() {
  return Object.fromEntries(CLI_PROFILE_ENGINES.map((engineId) => [engineId, [newDefaultProfile()]]));
}

export function normalizeCliModelWhitelist(raw, catalog) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [engineId, value] of Object.entries(raw)) {
    if (engineId === RETIRED_CLI_ENGINE_ID || !CLI_PROFILE_ID_RE.test(engineId) || !Array.isArray(value)) continue;
    // Three-state whitelist: a missing key means "legacy, never configured" (all discovered models
    // stay available), while an explicit array — including an empty one — is authoritative.
    // Pool A #53 read-compat: legacy `*-default` entries (or a bare per-engine "default"
    // model name) migrate to the canonical explicit id, or drop when no real model is known.
    // Explicit canonical entries always take precedence over migrated legacy entries so a legacy
    // duplicate can never shadow or truncate the user's explicit selection.
    const explicit = [];
    const migrated = [];
    for (const item of value) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim().slice(0, 200);
      if (!trimmed) continue;
      if (trimmed === "default") {
        const canon = canonicalizeLegacyModelId(`cli:${engineId}:default`, catalog);
        if (canon) migrated.push(canon);
        continue;
      }
      if (isLegacyDefaultModelId(trimmed)) {
        const canon = canonicalizeLegacyModelId(trimmed, catalog);
        if (canon) migrated.push(canon);
        continue;
      }
      explicit.push(trimmed);
    }
    const ordered = [...explicit];
    for (const id of migrated) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    out[engineId] = [...new Set(ordered)].slice(0, 64);
  }
  return out;
}

export function normalizeCliAccountProfiles(raw) {
  const fallback = defaultCliAccountProfiles();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const out = {};
  for (const engineId of CLI_PROFILE_ENGINES) {
    const list = Array.isArray(raw[engineId]) ? raw[engineId] : [];
    const profiles = [];
    const seen = new Set();
    let hasDefault = false;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.id || "").trim();
      if (!CLI_PROFILE_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      const isDefault = id === "default";
      if (isDefault) hasDefault = true;
      const fingerprint = typeof item.accountFingerprint === "string" && /^[\da-f]{8}$/i.test(item.accountFingerprint)
        ? item.accountFingerprint.toLowerCase() : "";
      profiles.push({
        id,
        label: String(item.label || (isDefault ? "默认账号" : id)).trim().slice(0, 40) || id,
        // The #1 account can be paused or unbound now; both states must survive a restart.
        enabled: item.enabled !== false,
        isDefault,
        ...(isDefault && item.defaultAccountUnbound === true ? { defaultAccountUnbound: true } : {}),
        ...(isDefault && item.pendingRebind === true ? { pendingRebind: true } : {}),
        ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
        ...(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(item.bindingEpoch || "")
          ? { bindingEpoch: item.bindingEpoch } : {}),
        createdAt: typeof item.createdAt === "string" && !Number.isNaN(Date.parse(item.createdAt))
          ? item.createdAt
          : new Date().toISOString(),
      });
      if (profiles.length >= MAX_CLI_PROFILES) break;
    }
    if (!hasDefault) profiles.unshift(newDefaultProfile());
    out[engineId] = profiles;
  }
  return out;
}
