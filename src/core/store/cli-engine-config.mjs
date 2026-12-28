import crypto from "node:crypto";
import { MAX_CUSTOM_ENGINES, RETIRED_CLI_ENGINE_ID, sanitizeCustomCliEngine } from "../cli-registry.mjs";
import { reconcileDoubaoVaultState, supportsMultiAccountIsolation } from "../cli-profiles.mjs";
import { readAccountMeta } from "../cli-profiles/account-fields.mjs";
import { CLI_PROFILE_ID_RE, MAX_CLI_PROFILES, newDefaultProfile } from "./cli-accounts.mjs";
import { isLegacyDefaultModelId, LEGACY_DEFAULT_WRITE_ERROR } from "./model-refs.mjs";

const cleanFingerprint = (value) =>
  typeof value === "string" && /^[\da-f]{8}$/i.test(value) ? value.toLowerCase() : "";
const isUnboundDefault = (profile) => profile?.isDefault === true && profile.defaultAccountUnbound === true;
const GENERIC_BACKUP_LABEL = /^(?:默认账号|默认主号|备用账号|备用|国际版账号|Default account|Backup account|Global account|Main account)$/i;
const isGenericBackupLabel = (label) => GENERIC_BACKUP_LABEL.test(String(label || "").trim());

function reconcileDoubaoStoreVault(store) {
  if (!store?.dataDir) return { ok: false, changed: false };
  try {
    const raw = Array.isArray(store.settings?.cliAccountProfiles?.doubao)
      ? store.settings.cliAccountProfiles.doubao : [];
    return reconcileDoubaoVaultState({
      dataDir: store.dataDir,
      knownProfileIds: raw.map((profile) => String(profile?.id || "").trim()).filter(Boolean),
    });
  } catch {
    return { ok: false, changed: false };
  }
}

/** Raw settings rows, including the unbound #1 marker that the public/profile APIs hide. */
function rawCliAccountProfiles(store, engineId) {
  if (!supportsMultiAccountIsolation(engineId)) return [];
  if (!Array.isArray(store.settings.cliAccountProfiles?.[engineId])) {
    store.settings.cliAccountProfiles = {
      ...(store.settings.cliAccountProfiles || {}),
      [engineId]: [newDefaultProfile()],
    };
    store.saveSettings();
  }
  return store.settings.cliAccountProfiles[engineId];
}

export function isDefaultAccountUnbound(store, engineId) {
  return rawCliAccountProfiles(store, engineId).some((profile) => isUnboundDefault(profile));
}

export function getCliModelWhitelist(store) {
  return structuredClone(store.settings.cliModelWhitelist || {});
}

export function setCliModelWhitelist(store, engineId, modelIds) {
  const id = String(engineId || "").trim();
  if (id === RETIRED_CLI_ENGINE_ID || !CLI_PROFILE_ID_RE.test(id)) return { ok: false, error: "Invalid CLI engine id" };
  if (!Array.isArray(modelIds)) return { ok: false, error: "modelIds must be an array" };
  if (modelIds.some((m) => isLegacyDefaultModelId(String(m || "").trim()))) {
    return { ok: false, error: `${LEGACY_DEFAULT_WRITE_ERROR}（模型白名单拒绝写入旧 *-default ID）` };
  }
  const models = [...new Set(
    modelIds
      .filter((item) => typeof item === "string")
      .map((item) => item.trim().slice(0, 200))
      .filter(Boolean)
  )].slice(0, 64);
  store.settings.cliModelWhitelist = {
    ...(store.settings.cliModelWhitelist || {}),
    [id]: models,
  };
  store.settings.strategyRevision = (Number(store.settings.strategyRevision) || 0) + 1;
  store.saveSettings();
  return { ok: true, modelIds: models };
}

/** Public profile list. In the unbound state the #1 slot is deliberately absent. */
export function getCliAccountProfiles(store, engineId) {
  if (!supportsMultiAccountIsolation(engineId)) return [];
  const visible = rawCliAccountProfiles(store, engineId).filter((profile) => !isUnboundDefault(profile));
  const hasDefault = visible.some((profile) => profile.id === "default");
  return structuredClone(visible.map((profile, index) => {
    // A lone remaining account (after deleting the original default slot) becomes the primary
    // main account for display/policy purposes while keeping its own id, so isolated auth
    // directories (and Doubao vault snapshots) are never redirected to a native CLI home.
    const isPrimary = profile.id === "default" || (!hasDefault && index === 0);
    const isSoleAccount = visible.length === 1;
    return {
      ...profile,
      ...(isPrimary ? { isPrimary: true } : {}),
      ...(isSoleAccount ? { isSoleAccount: true } : {}),
      ...(isPrimary && profile.id !== "default" ? { promotedPrimary: true } : {}),
    };
  }));
}

/** Includes the hidden unbound #1 marker; used by login/rebind/reorder internals only. */
export function getRawCliAccountProfiles(store, engineId) {
  if (!supportsMultiAccountIsolation(engineId)) return [];
  return structuredClone(rawCliAccountProfiles(store, engineId));
}

export function addCliAccountProfile(store, engineId, label) {
  if (!supportsMultiAccountIsolation(engineId)) {
    return { ok: false, error: `Engine "${engineId}" does not support isolated account directories` };
  }
  const cleanLabel = String(label || "").trim().slice(0, 40);
  if (!cleanLabel) return { ok: false, error: "Account label is required" };
  const raw = rawCliAccountProfiles(store, engineId);
  const visible = raw.filter((profile) => !isUnboundDefault(profile));
  if (visible.length >= MAX_CLI_PROFILES) {
    return { ok: false, error: `At most ${MAX_CLI_PROFILES} accounts are allowed per CLI` };
  }
  if (visible.length === 0) {
    // First account after unbinding #1: restore the default slot instead of creating a redundant
    // isolated clone directory. A later successful login finalizes the rebind.
    const unboundIndex = raw.findIndex(isUnboundDefault);
    if (unboundIndex >= 0) {
      const restored = {
        ...raw[unboundIndex],
        label: isGenericBackupLabel(cleanLabel) ? "默认账号" : cleanLabel,
        enabled: true,
        isDefault: true,
        pendingRebind: true,
        createdAt: raw[unboundIndex].createdAt || new Date().toISOString(),
      };
      delete restored.defaultAccountUnbound;
      store.settings.cliAccountProfiles[engineId] = raw.map((profile, i) => (i === unboundIndex ? restored : profile));
      store.saveSettings();
      return { ok: true, profile: { ...restored }, reusedDefault: true };
    }
  }
  const profile = {
    id: `profile-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
    label: cleanLabel,
    enabled: true,
    isDefault: false,
    createdAt: new Date().toISOString(),
  };
  store.settings.cliAccountProfiles[engineId] = [...raw, profile];
  store.saveSettings();
  return { ok: true, profile: { ...profile } };
}

export function updateCliAccountProfile(store, engineId, profileId, patch = {}) {
  if (!supportsMultiAccountIsolation(engineId)) {
    return { ok: false, error: `Engine "${engineId}" does not support isolated account directories` };
  }
  const raw = rawCliAccountProfiles(store, engineId);
  const index = raw.findIndex((profile) => profile.id === profileId);
  if (index < 0) return { ok: false, error: "Account profile not found" };
  const next = { ...raw[index] };
  if (patch.label !== undefined) {
    const label = String(patch.label || "").trim().slice(0, 40);
    if (!label) return { ok: false, error: "Account label is required" };
    next.label = label;
  }
  if (patch.enabled !== undefined) {
    // #1 can now be paused as well; rotation and quota scheduling skip it while disabled.
    next.enabled = Boolean(patch.enabled);
  }
  if (patch.accountFingerprint !== undefined) {
    const fingerprint = cleanFingerprint(patch.accountFingerprint);
    if (fingerprint) next.accountFingerprint = fingerprint;
    else delete next.accountFingerprint;
  }
  store.settings.cliAccountProfiles[engineId] = raw.map((profile, i) => (i === index ? next : profile));
  store.saveSettings();
  return { ok: true, profile: { ...next } };
}

/** A sole remaining account becomes the display main account (its label stops saying 备用账号). */
function normalizeSoleRemainingProfile(rows) {
  const visible = rows.filter((profile) => !isUnboundDefault(profile));
  if (visible.length !== 1) return rows;
  const sole = visible[0];
  if (sole.id === "default" || !isGenericBackupLabel(sole.label)) return rows;
  return rows.map((profile) => (profile === sole ? { ...profile, label: "默认账号" } : profile));
}

/**
 * #1 is unbound on the A.stand side only: the marker keeps the native login directory (for example
 * ~/.codex) untouched while the public profile list hides the slot and a restart does not revive it.
 */
export function deleteCliAccountProfile(store, engineId, profileId) {
  if (!supportsMultiAccountIsolation(engineId)) {
    return { ok: false, error: `Engine "${engineId}" does not support isolated account directories` };
  }
  const raw = rawCliAccountProfiles(store, engineId);
  const index = raw.findIndex((profile) => profile.id === profileId);
  if (index < 0) return { ok: false, error: "Account profile not found" };
  const target = raw[index];
  if (target.isDefault) {
    const meta = readAccountMeta(store.dataDir, engineId, profileId);
    const next = {
      ...target,
      enabled: false,
      defaultAccountUnbound: true,
      bindingEpoch: crypto.randomUUID(),
      ...(meta.accountFingerprint ? { accountFingerprint: meta.accountFingerprint } : {}),
    };
    delete next.pendingRebind;
    store.settings.cliAccountProfiles[engineId] = normalizeSoleRemainingProfile(
      raw.map((profile, i) => (i === index ? next : profile)));
    store.saveSettings();
    if (engineId === "doubao") reconcileDoubaoStoreVault(store);
    return { ok: true, unbound: true, profile: { ...next } };
  }
  store.settings.cliAccountProfiles[engineId] = normalizeSoleRemainingProfile(raw.filter((_, i) => i !== index));
  store.saveSettings();
  if (engineId === "doubao") reconcileDoubaoStoreVault(store);
  return { ok: true };
}

/** Clear the unbind marker and make #1 schedulable again after an explicit re-login. */
export function restoreDefaultCliAccount(store, engineId, { fingerprint = "" } = {}) {
  if (!supportsMultiAccountIsolation(engineId)) {
    return { ok: false, error: `Engine "${engineId}" does not support isolated account directories` };
  }
  const raw = rawCliAccountProfiles(store, engineId);
  const index = raw.findIndex((profile) => profile.id === "default");
  const next = index >= 0
    ? { ...raw[index], enabled: true, defaultAccountUnbound: false }
    : { ...newDefaultProfile() };
  delete next.defaultAccountUnbound;
  const clean = cleanFingerprint(fingerprint);
  if (clean) next.accountFingerprint = clean;
  const rows = index >= 0 ? raw.map((profile, i) => (i === index ? next : profile)) : [next, ...raw];
  store.settings.cliAccountProfiles[engineId] = rows;
  store.saveSettings();
  return { ok: true, profile: { ...next } };
}

/**
 * Called after an in-app login succeeds.
 *
 * - Re-login of an unbound engine rebinds #1 (even when the login wrote the native directory);
 * - A newly added account whose fingerprint matches the original #1 fingerprint reuses the #1 slot
 *   and the duplicate row is dropped, so repeated logins cannot pile up identical accounts.
 */
export function reconcileCliAccountLogin(store, engineId, profileId = "default", fingerprint = "") {
  if (!supportsMultiAccountIsolation(engineId)) {
    return { ok: false, error: `Engine "${engineId}" does not support isolated account directories` };
  }
  const raw = rawCliAccountProfiles(store, engineId);
  const clean = cleanFingerprint(fingerprint);
  const main = raw.find((profile) => profile.id === "default");
  const mainFingerprint = cleanFingerprint(main?.accountFingerprint) ||
    readAccountMeta(store.dataDir, engineId, "default").accountFingerprint;
  const matchesMain = Boolean(clean && mainFingerprint && clean === mainFingerprint);
  let rebound = false;
  let removedProfileId = null;
  let duplicateOf = null;
  const rows = raw.map((profile) => ({ ...profile }));
  const mainRow = rows.find((profile) => profile.id === "default");
  if (mainRow?.pendingRebind && ((profileId || "default") === "default" || matchesMain)) {
    // The default slot was restored by addCliAccountProfile; a real login now finalizes the rebind.
    delete mainRow.pendingRebind;
    mainRow.defaultAccountUnbound = false;
    mainRow.enabled = true;
    if (clean) mainRow.accountFingerprint = clean;
    rebound = true;
    duplicateOf = "default";
    removedProfileId = "default";
  } else if (mainRow?.defaultAccountUnbound && ((profileId || "default") === "default" || matchesMain)) {
    mainRow.defaultAccountUnbound = false;
    mainRow.enabled = true;
    if (clean) mainRow.accountFingerprint = clean;
    rebound = true;
    // The secondary profile that just logged into the #1 account is the duplicate, not #1.
    if (profileId && profileId !== "default" && matchesMain) {
      duplicateOf = "default";
      removedProfileId = profileId;
    }
  } else if (profileId && profileId !== "default" && matchesMain) {
    // Even when #1 is still active, logging into the same account again must reuse the #1 row.
    duplicateOf = "default";
    removedProfileId = profileId;
  }
  if (clean && !removedProfileId && profileId && profileId !== "default") {
    const duplicate = rows.find((profile) => profile.id !== profileId && profile.id !== "default" &&
      !profile.defaultAccountUnbound &&
      (cleanFingerprint(profile.accountFingerprint) === clean ||
        readAccountMeta(store.dataDir, engineId, profile.id).accountFingerprint === clean));
    if (duplicate) {
      duplicateOf = duplicate.id;
      removedProfileId = profileId;
    }
  }
  const next = removedProfileId && removedProfileId !== "default"
    ? rows.filter((profile) => profile.id !== removedProfileId)
    : rows;
  if (rebound || removedProfileId) {
    store.settings.cliAccountProfiles[engineId] = next;
    store.saveSettings();
  }
  return { ok: true, rebound, duplicateOf, removedProfileId, profile: mainRow ? { ...mainRow } : null };
}

/** Persist a user drag-reorder while keeping the hidden unbound #1 marker in place. */
export function reorderCliAccountProfiles(store, engineId, orderedIds) {
  if (!supportsMultiAccountIsolation(engineId)) {
    return { ok: false, error: `Engine "${engineId}" does not support isolated account directories` };
  }
  if (!Array.isArray(orderedIds)) return { ok: false, error: "profileIds must be an array" };
  const raw = rawCliAccountProfiles(store, engineId);
  const visible = raw.filter((profile) => !isUnboundDefault(profile));
  const ids = orderedIds.map((id) => String(id || "").trim());
  if (ids.length !== visible.length || new Set(ids).size !== ids.length ||
      ids.some((id) => !CLI_PROFILE_ID_RE.test(id) || !visible.some((profile) => profile.id === id))) {
    return { ok: false, error: "profileIds must contain every account exactly once" };
  }
  let cursor = 0;
  const next = raw.map((profile) => {
    if (isUnboundDefault(profile)) return profile;
    const id = ids[cursor++];
    return visible.find((item) => item.id === id);
  });
  store.settings.cliAccountProfiles[engineId] = next.filter(Boolean);
  store.saveSettings();
  return { ok: true, profiles: getCliAccountProfiles(store, engineId) };
}

export function upsertCustomCliEngine(store, input) {
  const result = sanitizeCustomCliEngine(input);
  if (!result.ok) return result;
  const list = Array.isArray(store.settings.customCliEngines) ? [...store.settings.customCliEngines] : [];
  const index = list.findIndex((engine) => engine.id === result.engine.id);
  if (index >= 0) {
    list[index] = result.engine;
  } else {
    if (list.length >= MAX_CUSTOM_ENGINES) {
      return { ok: false, error: `At most ${MAX_CUSTOM_ENGINES} custom CLI engines are allowed` };
    }
    list.push(result.engine);
  }
  store.settings.customCliEngines = list;
  store.saveSettings();
  return { ok: true, engine: result.engine };
}

export function deleteCustomCliEngine(store, id) {
  const list = Array.isArray(store.settings.customCliEngines) ? store.settings.customCliEngines : [];
  const next = list.filter((engine) => engine.id !== id);
  if (next.length === list.length) return false;
  store.settings.customCliEngines = next;
  store.saveSettings();
  return true;
}
