import { splitSlot, typedRows } from "../queue-key.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import { DEFAULT_MODELS } from "../constants.mjs";
import { RETIRED_CLI_ENGINE_ID } from "../cli-registry.mjs";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteJson, clampInt, readConfigJson, safeReadJson } from "./fs-utils.mjs";
import { normalizeEffort } from "../effort.mjs";
import { MAX_CONCURRENCY_HARD_LIMIT, MIN_CONCURRENCY, recommendMaxConcurrency } from "../system-budget.mjs";
import { defaultCliAccountProfiles, normalizeCliAccountProfiles, normalizeCliModelWhitelist } from "./cli-accounts.mjs";
import { reconcileDoubaoVaultState } from "../cli-profiles/doubao-vault.mjs";
import { defaultPricing, normalizePricing } from "./pricing.mjs";
import { defaultRoleRules, loadRoleRules } from "./role-rules.mjs";
import {
  canonicalizeLegacyModelId,
  canonicalizeModelIdMap,
  channelAddress,
  channelName,
  isLegacyDefaultModelId,
  isRetiredCliModelId,
  isValidModelRef,
  sanitizeCustomCliEngineList,
} from "./model-refs.mjs";

const CODEX_CANONICAL_MODEL_ID = DEFAULT_MODELS[0].id;
import { matchingChannel, validIds } from "./channels.mjs";

import {
  defaultSmartStrategies,
  migrateStrategyId,
  normalizeCliConcurrencyLimits,
  normalizeQueueAccounts,
  normalizeQueueTiers,
  normalizeSmartStrategies,
  queueEntryAccounts,
  queueEntryId,
} from "./top-settings.mjs";

import { cleanFallbacks } from "./routing-policy.mjs";

export function defaultSettings() {
  // A brand new install starts from the hardware-matched recommendation (never a hard-coded cap).
  const hw = recommendMaxConcurrency();
  return {
    version: 3,
    enabled: false,
    smartStrategies: defaultSmartStrategies(),
    activeStrategyId: "balanced",
    strategyRevision: 0,
    lang: "zh",
    codexKeepOfficePlugins: false,
    allowHephaestusFullAccess: false,
    allowWorktreeParallelWrite: false,
    maxConcurrency: hw.recommended,
    maxConcurrencyManual: false,
    defaultEntryConcurrency: 2,
    cliConcurrencyLimits: {},
    silentCheckinMin: 5,
    longRunCheckinMin: 0,
    temporaryNote: "",
    apiFallbacks: {},
    retentionDays: 30,
    autoFallbackOnLimit: true,
    memoryProtectionEnabled: false,
    asyncBackgroundMode: false,
    inspectorEnabled: false,
    inspectorModelId: "",
    // #36 观测与统计：总消耗统计口径（effective = 缓存按倍率折算；raw = 缓存 100% 计入）。
    usageMode: "effective",
    roles: {
      oracle: {
        modelId: CODEX_CANONICAL_MODEL_ID,
        queue: [CODEX_CANONICAL_MODEL_ID],
        queueTiers: { [CODEX_CANONICAL_MODEL_ID]: "T2" },
        selectionMode: "smart",
        effort: "medium",
        customRules: defaultRoleRules("oracle"),
      },
      hephaestus: {
        modelId: CODEX_CANONICAL_MODEL_ID,
        queue: [CODEX_CANONICAL_MODEL_ID],
        queueTiers: { [CODEX_CANONICAL_MODEL_ID]: "T2" },
        selectionMode: "smart",
        effort: "medium",
        customRules: defaultRoleRules("hephaestus"),
      },
    },
    models: structuredClone(DEFAULT_MODELS),
    channels: [],
    customCliEngines: [],
    cliModelWhitelist: {},
    cliAccountProfiles: defaultCliAccountProfiles(),
    pricing: defaultPricing(),
  };
}

export function normalizeRole(rawRole, defRole, validIdSet, role, catalog) {
  const catalogForCanon = catalog || [...validIdSet].map((id) => ({ id }));
  const canonId = (id) => (typeof id === "string" && id ? canonicalizeLegacyModelId(id.trim(), catalogForCanon) : null);
  // Explicit canonical keys always beat migrated legacy keys, even when the legacy entry comes
  // later in JSON/array order. Inline canonical entries are the most specific explicit config.
  const canonicalPriorityMap = (baseMap, inlineMap) => {
    const base = canonicalizeModelIdMap(baseMap, catalogForCanon);
    const baseExplicit = new Set(Object.keys(baseMap && typeof baseMap === "object" && !Array.isArray(baseMap) ? baseMap : {})
      .filter((key) => !isLegacyDefaultModelId(key)));
    const inlineEntries = Object.entries(inlineMap && typeof inlineMap === "object" && !Array.isArray(inlineMap) ? inlineMap : {});
    for (const [key, value] of inlineEntries) {
      if (!isLegacyDefaultModelId(key)) continue;
      const canon = canonicalizeLegacyModelId(key, catalogForCanon);
      if (!canon || baseExplicit.has(canon)) continue;
      base[canon] = value;
    }
    for (const [key, value] of inlineEntries) {
      if (isLegacyDefaultModelId(key)) continue;
      const canon = canonicalizeLegacyModelId(key, catalogForCanon);
      if (canon) base[canon] = value;
    }
    return base;
  };
  const merged = { ...defRole, ...(rawRole || {}) };
  // Three-state queue: missing/legacy config falls back to modelId, an explicit array (including
  // an empty one) is authoritative — an empty queue means the user selected zero models.
  // Rows are accepted as plain ids or `{ id, accountProfileId }` so an inline account pin in an
  // older/foreign settings file is read instead of being dropped.
  // Pool A #53 read-compat: legacy `*-default` ids migrate to canonical here (one version only);
  // a legacy id with no real model drops out and never resurrects the default queue.
  const rawQueue = Array.isArray(rawRole?.queue) ? typedRows(rawRole.queue) : null;
  const requestedRaw = rawQueue ? [...new Set(rawQueue.map(queueEntryId).filter(Boolean))] : null;
  const requested = requestedRaw ? [...new Set(requestedRaw.map(canonId).filter(Boolean))] : null;
  const legacyUnmigratableOnly = Boolean(requestedRaw?.length && !requested.length &&
    requestedRaw.every((id) => isLegacyDefaultModelId(id)));
  let queue = requested
    ? requested.filter((id) => isValidModelRef(splitSlot(id).id, validIdSet))
    : Array.isArray(merged.queue) ? merged.queue.map(canonId).filter((id) => id && isValidModelRef(id, validIdSet)) : [];
  // Fallback to the default model when the role never had a queue, or when every persisted entry
  // was retired/invalid. An explicitly empty array stays empty (user selected zero models), and a
  // queue that held ONLY unmigratable legacy defaults stays empty (尚未选择模型) instead of
  // silently swapping in Codex.
  if (!legacyUnmigratableOnly && (!rawQueue || (rawQueue.length > 0 && queue.length === 0))) {
    const mergedModelId = canonId(merged.modelId);
    const primary = (mergedModelId && isValidModelRef(mergedModelId, validIdSet)) ? mergedModelId : defRole.modelId;
    queue = primary ? [primary] : [];
  }
  if (legacyUnmigratableOnly) queue = [];
  // Deduplicate preserving order
  queue = [...new Set(queue)];
  const inlineAccounts = queueEntryAccounts(rawQueue);
  const inlineTiers = Object.fromEntries((rawQueue || []).filter((e) => e?.tier).map((e) => [queueEntryId(e), e.tier]));
  const mergedTiers = canonicalPriorityMap(merged.queueTiers, inlineTiers);
  const mergedAccounts = canonicalPriorityMap(merged.queueAccounts, inlineAccounts);
  return {
    modelId: queue[0] || "",
    queue,
    queueTiers: normalizeQueueTiers(queue, mergedTiers),
    queueAccounts: normalizeQueueAccounts(queue, mergedAccounts),
    selectionMode: "smart",
    // 4 public tiers; a legacy `off` is downgraded to `low` (Pool A #46).
    effort: normalizeEffort(merged.effort),
    customRules: loadRoleRules(rawRole?.customRules, role),
  };
}

function isSettingsConfig(value) {
  const record = (node) => node !== null && typeof node === "object" && !Array.isArray(node);
  const identified = (row) => record(row) && typeof row.id === "string" && Boolean(row.id.trim());
  return record(value)
    && (value.roles === undefined || record(value.roles))
    && (value.models === undefined || (Array.isArray(value.models) && value.models.every(identified)))
    && (value.channels === undefined || (Array.isArray(value.channels) && value.channels.every((row) =>
      identified(row) && Array.isArray(row.models) && row.models.every(identified))));
}

/** Ensure explicit canonical pricing keys are processed after migrated legacy keys (last wins). */
function prioritizeExplicitPricingModels(rawPricing) {
  if (!rawPricing || typeof rawPricing !== "object" || Array.isArray(rawPricing)) return rawPricing;
  const models = rawPricing.models;
  if (!models || typeof models !== "object") return rawPricing;
  const legacyKey = (key) => isLegacyDefaultModelId(String(key || "").trim());
  if (Array.isArray(models)) {
    const legacy = models.filter((row) => legacyKey(row?.modelId ?? row?.id));
    const explicit = models.filter((row) => !legacyKey(row?.modelId ?? row?.id));
    return { ...rawPricing, models: [...legacy, ...explicit] };
  }
  const entries = Object.entries(models);
  const legacy = entries.filter(([key]) => legacyKey(key));
  const explicit = entries.filter(([key]) => !legacyKey(key));
  return { ...rawPricing, models: Object.fromEntries([...legacy, ...explicit]) };
}

export function loadSettings(store) {
  const raw = readConfigJson(store.settingsPath, {
    validate: isSettingsConfig,
    required: Object.keys(store.secrets.apiKeys).length > 0,
  });
  const def = defaultSettings();
  if (raw === undefined) {
    atomicWriteJson(store.settingsPath, def);
    return def;
  }
  // Pool A #53 read-compat: model-library rows carrying a legacy `*-default` id or the retired
  // inline `mode:"api"` shape migrate, but an explicit canonical row always wins over a migrated
  // legacy duplicate of the same id regardless of array order.
  const migratedModels = new Map();
  for (const model of (raw.models || []).filter((m) =>
    m.engine !== RETIRED_CLI_ENGINE_ID && !isRetiredCliModelId(m.id))) {
    const legacyDefault = isLegacyDefaultModelId(model.id);
    const legacyApi = model.mode === "api" && model.builtin !== true;
    const wasLegacy = legacyDefault || legacyApi;
    let row = model;
    if (legacyDefault) {
      const canon = canonicalizeLegacyModelId(model.id, DEFAULT_MODELS);
      if (!canon) continue;
      const modelName = String(model.modelName || "").trim() ||
        (canon.startsWith("cli:") ? canon.slice(canon.indexOf(":", 4) + 1) : "");
      row = { ...model, id: canon, ...(modelName && modelName !== "default" ? { modelName } : {}) };
    }
    const previous = migratedModels.get(row.id);
    if (!previous || previous.wasLegacy) migratedModels.set(row.id, { row, wasLegacy });
  }
  const currentModels = [...migratedModels.values()].map(({ row }) => row);
  const mergedModels = currentModels
    .filter((m) => m.builtin || m.mode !== "api")
    .map(({ apiKey, ...model }) => model);
  const originalChannels = raw.channels || [];
  const channels = originalChannels.map(({ id, name, providerId, baseUrl, models, createdAt, updatedAt, enabled }) => ({
    id, name, providerId, baseUrl, models: models.map(({ id, modelName }) => ({ id, modelName })), createdAt, updatedAt,
    // Old settings files have no `enabled`: keep the field absent (implicitly true) so loading
    // them does not force a settings rewrite. A real false/true choice is preserved as-is.
    ...(typeof enabled === "boolean" ? { enabled } : {}),
  }));
  const legacy = currentModels.filter((m) => !m.builtin && m.mode === "api");
  const legacyKeys = new Set(channels.flatMap((c) => c.models.map((m) => m.id)));
  const migratedKeys = { ...store.secrets.apiKeys };
  const now = new Date().toISOString();
  for (const model of legacy) {
    if (legacyKeys.has(model.id)) continue;
    const address = channelAddress(model.providerId, model.baseUrl);
    const apiKey = (migratedKeys[model.id] || model.apiKey || "").trim();
    let channel = matchingChannel(store, channels, address, apiKey, migratedKeys);
    if (!channel) {
      channel = {
        id: `channel-${crypto.randomUUID()}`,
        name: channelName(address.providerId, address.baseUrl),
        ...address,
        models: [],
        createdAt: now,
        updatedAt: now,
      };
      channels.push(channel);
      if (apiKey) migratedKeys[channel.id] = apiKey;
    }
    channel.models.push({ id: model.id, modelName: (model.modelName || model.name || "").trim() });
    legacyKeys.add(model.id);
  }
  const existingIds = new Set(mergedModels.map((m) => m.id));
  for (const dm of DEFAULT_MODELS) {
    if (!existingIds.has(dm.id)) mergedModels.push(structuredClone(dm));
  }
  const validIdSet = validIds(store, { models: mergedModels, channels });
  const smartStrategies = normalizeSmartStrategies(raw.smartStrategies);
  const legacySmart = Object.values(raw.roles || {}).some((role) => role?.selectionMode === "smart");
  const migratedActiveId = migrateStrategyId(raw.activeStrategyId);
  const activeStrategyId = smartStrategies.some((strategy) => strategy.id === migratedActiveId)
    ? migratedActiveId : legacySmart ? "balanced" : def.activeStrategyId;
  const settings = {
    ...def,
    ...raw,
    temporaryNote: typeof raw.temporaryNote === "string" ? raw.temporaryNote.trim().slice(0,200) : "",
    apiFallbacks: cleanFallbacks(channels,raw.apiFallbacks),
    smartStrategies,
    activeStrategyId,
    strategyRevision: Number.isSafeInteger(raw.strategyRevision) && raw.strategyRevision >= 0 ? raw.strategyRevision : 0,
    version: 3,
    maxConcurrency: clampInt(raw.maxConcurrency, MIN_CONCURRENCY, MAX_CONCURRENCY_HARD_LIMIT, def.maxConcurrency),
    // An existing settings.json is never silently re-matched to hardware on upgrade: an absent flag
    // means "the user already had a persisted maxConcurrency", so it stays manual.
    maxConcurrencyManual: typeof raw.maxConcurrencyManual === "boolean"
      ? raw.maxConcurrencyManual
      : raw.maxConcurrency !== undefined,
    defaultEntryConcurrency: clampInt(raw.defaultEntryConcurrency, MIN_CONCURRENCY, MAX_CONCURRENCY_HARD_LIMIT, def.defaultEntryConcurrency),
    cliConcurrencyLimits: normalizeCliConcurrencyLimits(raw.cliConcurrencyLimits),
    silentCheckinMin: clampInt(raw.silentCheckinMin, 1, 30, def.silentCheckinMin),
    longRunCheckinMin: clampInt(raw.longRunCheckinMin, 0, 120, def.longRunCheckinMin),
    retentionDays: [0, 7, 30, 90, 365].includes(raw.retentionDays)
      ? raw.retentionDays
      : clampInt(raw.retentionDays, 0, 3650, def.retentionDays),
    autoFallbackOnLimit: typeof raw.autoFallbackOnLimit === "boolean" ? raw.autoFallbackOnLimit : def.autoFallbackOnLimit,
    memoryProtectionEnabled:
      typeof raw.memoryProtectionEnabled === "boolean"
        ? raw.memoryProtectionEnabled
        : def.memoryProtectionEnabled,
    allowHephaestusFullAccess:
      typeof raw.allowHephaestusFullAccess === "boolean"
        ? raw.allowHephaestusFullAccess
        : def.allowHephaestusFullAccess,
    allowWorktreeParallelWrite:
      typeof raw.allowWorktreeParallelWrite === "boolean"
        ? raw.allowWorktreeParallelWrite
        : def.allowWorktreeParallelWrite,
    // Backward compatible: older settings.json files omit both flags -> default OFF.
    asyncBackgroundMode:
      typeof raw.asyncBackgroundMode === "boolean" ? raw.asyncBackgroundMode : def.asyncBackgroundMode,
    inspectorEnabled: typeof raw.inspectorEnabled === "boolean" ? raw.inspectorEnabled : def.inspectorEnabled,
    inspectorModelId: (() => {
      const canon = typeof raw.inspectorModelId === "string"
        ? canonicalizeLegacyModelId(raw.inspectorModelId, mergedModels) : null;
      return canon && isValidModelRef(canon, validIdSet) ? canon : "";
    })(),
    usageMode: raw.usageMode === "raw" ? "raw" : def.usageMode,
    roles: {
      oracle: normalizeRole(raw.roles?.oracle, def.roles.oracle, validIdSet, "oracle", mergedModels),
      hephaestus: normalizeRole(raw.roles?.hephaestus, def.roles.hephaestus, validIdSet, "hephaestus", mergedModels),
    },
    models: mergedModels,
    channels,
    customCliEngines: sanitizeCustomCliEngineList(raw.customCliEngines),
    cliModelWhitelist: normalizeCliModelWhitelist(raw.cliModelWhitelist, mergedModels),
    cliAccountProfiles: normalizeCliAccountProfiles(raw.cliAccountProfiles),
    pricing: normalizePricing(prioritizeExplicitPricingModels(raw.pricing), defaultPricing(), mergedModels),
  };
  for (const role of Object.values(settings.roles)) role.selectionMode = "smart";
  if (legacy.length && JSON.stringify(migratedKeys) !== JSON.stringify(store.secrets.apiKeys)) {
    store.secrets.apiKeys = migratedKeys;
    store.saveSecrets();
  }
  if (raw.version !== 3 || legacy.length || JSON.stringify(channels) !== JSON.stringify(originalChannels)
      || !Object.hasOwn(raw, "cliModelWhitelist") || !Object.hasOwn(raw, "cliAccountProfiles")
      || raw.activeStrategyId !== activeStrategyId || !Array.isArray(raw.smartStrategies)
      || !isDeepStrictEqual(raw.smartStrategies,smartStrategies)
      || Object.keys(settings.roles).some((role) => !raw.roles?.[role]?.queueTiers)
      || raw.usageMode !== settings.usageMode
      || currentModels.some((m) => Object.hasOwn(m, "apiKey"))
      || (raw.models || []).some((m) => isLegacyDefaultModelId(m.id))
      || (raw.models || []).some((m) => m.mode === "api" && m.builtin !== true)
      || Object.values(raw.roles || {}).some((r) => [r?.modelId, r?.inspectorModelId,
        ...(Array.isArray(r?.queue) ? r.queue.map((q) => typeof q === "string" ? q : q?.id || q?.modelId) : []),
        ...Object.keys(r?.queueTiers || {}), ...Object.keys(r?.queueAccounts || {})].some(isLegacyDefaultModelId))
      || isLegacyDefaultModelId(raw.inspectorModelId)
      || JSON.stringify(raw.pricing) !== JSON.stringify(settings.pricing)) {
    atomicWriteJson(store.settingsPath, settings);
  }
  // Retire per-model keys only after channel settings and keys are durable.
  const activeKeyIds = new Set([...mergedModels.map((m) => m.id), ...channels.map((c) => c.id)]);
  const staleKeys = Object.keys(store.secrets.apiKeys).filter((id) =>
    !activeKeyIds.has(id) && (legacyKeys.has(id) || id.startsWith("channel-")));
  if (staleKeys.length) {
    for (const id of staleKeys) delete store.secrets.apiKeys[id];
    store.saveSecrets();
  }
  // Startup reconciliation: active.json must never keep pointing at a deleted/untracked Doubao
  // profile. Only the marker is rewritten; the live login directory is never touched.
  try {
    reconcileDoubaoVaultState({
      dataDir: store.dataDir,
      knownProfileIds: settings.cliAccountProfiles?.doubao?.map((profile) => profile?.id).filter(Boolean) || [],
    });
  } catch {}
  return settings;
}

export function loadSecrets(store) {
  try {
    const raw = JSON.parse(fs.readFileSync(store.secretsPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid secrets format");
    const apiKeys = raw.apiKeys === undefined ? {} : raw.apiKeys;
    if (!apiKeys || typeof apiKeys !== "object" || Array.isArray(apiKeys)
        || Object.values(apiKeys).some((key) => typeof key !== "string")) {
      throw new Error("Invalid API keys format");
    }
    // v2: per-client upstream tokens live beside apiKeys (same 0600 secrets file, never in settings.json).
    const clientTokens = raw.clientTokens === undefined ? {} : raw.clientTokens;
    if (!clientTokens || typeof clientTokens !== "object" || Array.isArray(clientTokens)
        || Object.values(clientTokens).some((token) => typeof token !== "string")) {
      throw new Error("Invalid client tokens format");
    }
    return { ...raw, apiKeys, clientTokens };
  } catch (error) {
    if (error.code === "ENOENT") return { apiKeys: {}, clientTokens: {} };
    throw new Error("Cannot read secrets.json. Restore a readable secrets file before starting A.stand.");
  }
}

export function loadSessions(store) {
  return safeReadJson(store.sessionsPath, { records: {} });
}

export function loadCooldowns(store) {
  const raw = safeReadJson(store.cooldownsPath, { items: {} });
  const items = raw?.items && typeof raw.items === "object" && !Array.isArray(raw.items) ? raw.items : {};
  const tailSeq = Object.values(items).reduce((max, entry) => Math.max(max, Number(entry?.tailSeq) || 0), Number(raw?.tailSeq) || 0);
  const rotations = raw?.accountRotation;
  const accountRotation = rotations && typeof rotations === "object" && !Array.isArray(rotations)
    ? Object.fromEntries(Object.entries(rotations).filter(([, entry]) =>
      typeof entry?.engine === "string" && typeof entry?.profileId === "string"))
    : {};
  // Old billing locks had no deadline, and legacy SYSTEM_MEMORY_PRESSURE circuit-open entries
  // were mis-attributed host memory errors (#77). Retire only these buckets, preserving sticky rotation.
  let migrated = false;
  for (const [key, entry] of Object.entries(items)) {
    if ((entry?.reason === "balance_depleted" && entry.manualOnly === true) ||
        (entry?.reason === "circuit_open" && /\[SYSTEM_MEMORY_PRESSURE\]/i.test(String(entry?.diagnostic || "")))) {
      delete items[key];
      migrated = true;
    }
  }
  // Pool A #53 read-compat: rekey legacy `*-default` model buckets to canonical ids.
  // Only the modelId part of the composite key changes — the accountScope suffix
  // (including a `profileId:"default"` main-slot scope) is preserved verbatim.
  // Explicit canonical buckets always win over migrated legacy duplicates regardless of order.
  {
    const catalog = store.settings?.models || DEFAULT_MODELS;
    const explicitItems = new Map();
    const legacyItems = new Map();
    for (const [key, entry] of Object.entries(items)) {
      const keyModel = key.split("::")[0];
      const rawModelId = typeof entry?.modelId === "string" && entry.modelId ? entry.modelId : keyModel;
      const canon = canonicalizeLegacyModelId(rawModelId, catalog);
      if (!canon) { migrated = true; continue; }
      const scope = typeof entry?.accountScope === "string" && entry.accountScope ? entry.accountScope : "";
      const nextKey = scope ? `${canon}::${scope}` : canon;
      const nextEntry = canon === rawModelId ? entry : { ...entry, modelId: canon };
      if (nextKey !== key || canon !== rawModelId) migrated = true;
      const explicitSource = !isLegacyDefaultModelId(keyModel) && !isLegacyDefaultModelId(rawModelId) &&
        keyModel === canon && rawModelId === canon;
      if (explicitSource) {
        explicitItems.set(nextKey, nextEntry);
      } else {
        const prior = legacyItems.get(nextKey);
        if (!prior || (Number(nextEntry?.tailSeq) || 0) >= (Number(prior?.tailSeq) || 0)) {
          legacyItems.set(nextKey, nextEntry);
        }
      }
    }
    for (const [nextKey, entry] of legacyItems) {
      if (explicitItems.has(nextKey)) migrated = true;
      else explicitItems.set(nextKey, entry);
    }
    for (const key of Object.keys(items)) delete items[key];
    Object.assign(items, Object.fromEntries(explicitItems));
    const explicitRotation = new Map();
    const legacyRotation = new Map();
    for (const [modelId, entry] of Object.entries(accountRotation)) {
      const canon = canonicalizeLegacyModelId(modelId, catalog);
      if (!canon) { migrated = true; continue; }
      if (canon !== modelId) migrated = true;
      if (!isLegacyDefaultModelId(modelId) && modelId === canon) explicitRotation.set(canon, entry);
      else if (!legacyRotation.has(canon)) legacyRotation.set(canon, entry);
    }
    for (const [canon, entry] of legacyRotation) {
      if (explicitRotation.has(canon)) migrated = true;
      else explicitRotation.set(canon, entry);
    }
    for (const key of Object.keys(accountRotation)) delete accountRotation[key];
    Object.assign(accountRotation, Object.fromEntries(explicitRotation));
  }
  const next = { items, tailSeq, accountRotation };
  if (migrated) store.saveCooldowns(next);
  return next;
}

export function loadReceipts(store) {
  const raw = safeReadJson(store.receiptsPath, { items: {} });
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.items || typeof raw.items !== "object") {
    return { items: {} };
  }
  return { items: raw.items };
}
