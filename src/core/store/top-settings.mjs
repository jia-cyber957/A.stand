import { randomUUID } from "node:crypto";

import { CLI_PROFILE_ID_RE } from "./cli-accounts.mjs";
import { clampInt } from "./fs-utils.mjs";
import { assertNotLegacyDefaultModelId, isValidModelRef } from "./model-refs.mjs";
import { mergePricing } from "./pricing.mjs";
import { isEffortInput, normalizeEffort } from "../effort.mjs";
import { MAX_CONCURRENCY_HARD_LIMIT, MIN_CONCURRENCY, recommendMaxConcurrency } from "../system-budget.mjs";

import { splitSlot, typedRows } from "../queue-key.mjs";
import { queueEntry,normalizeSlotQueue } from "../queue-accounts.mjs";

const ROLES = ["oracle", "hephaestus"];
const TIERS = ["T1", "T2", "T3", "T4"];
const STRATEGY_LIMIT = 40;
// Single source for the strategy prompt cap: UI storage, MCP sync and the truncation marker
// must all agree on the same 4000-character budget.
export const STRATEGY_PROMPT_LIMIT = 4000;
// Pool A #47: the old 5 built-ins collapse to 3. Legacy ids migrate on load/write:
// quality -> max_quality, economy -> free_first, ordered/speed -> balanced.
export const LEGACY_STRATEGY_ID_MAP = Object.freeze({
  quality: "max_quality",
  economy: "free_first",
  ordered: "balanced",
  speed: "balanced",
});
export function migrateStrategyId(id) {
  return LEGACY_STRATEGY_ID_MAP[id] || id;
}
const BUILTINS = [
  ["max_quality", "全线顶配", "Maximum quality", "全线优先顶尖模型，复杂任务直接拉满。", "Top-tier models first across the board.", "Prefer healthy T1 models suited to the task. Fall back to T2 when quota or cooldown prevents using T1.", "batch", true, 3],
  ["balanced", "均衡主力", "Balanced", "常规任务优先主力，复杂任务使用顶尖模型。", "Use workhorses for routine work and top models for complex tasks.", "Prefer healthy T2 models for routine work, T1 for complex work, T3 as fallback, and T4 for suitable lightweight tasks.", "batch", true, 2],
  ["free_first", "免费优先", "Free first", "优先使用免费或即将过期的额度。", "Prioritize free or expiring quota.", "Prefer healthy T4 models with free or expiring quota. Use T2/T3 for routine work and reserve T1 for hard problems.", "batch", false, 1],
].map(([id, name, nameEn, description, descriptionEn, prompt, wakeupMode, maxConcurrencyPerCliEnabled, maxConcurrencyPerCli]) =>
  ({ id, name, nameEn, description, descriptionEn, prompt, wakeupMode, maxConcurrencyPerCliEnabled, maxConcurrencyPerCli, builtin: true }));
export const STRATEGY_CONTROL_DEFAULTS = Object.freeze({ wakeupMode: "batch", maxConcurrencyPerCliEnabled: false, maxConcurrencyPerCli: 1 });

// Per-CLI preferences are not the global concurrency cap. Normalize old invalid data on read.
export function normalizeMaxConcurrencyPerCli(value, fallback = 1) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (Number.isSafeInteger(n) && n > 0) return n;
  return Number.isSafeInteger(fallback) && fallback > 0 ? fallback : 1;
}
export function normalizeStrategyControls(input, fallback = STRATEGY_CONTROL_DEFAULTS) {
  return {
    wakeupMode: input?.wakeupMode === "individual" ? "individual" : "batch",
    maxConcurrencyPerCliEnabled: typeof input?.maxConcurrencyPerCliEnabled === "boolean"
      ? input.maxConcurrencyPerCliEnabled : Boolean(fallback?.maxConcurrencyPerCliEnabled),
    maxConcurrencyPerCli: normalizeMaxConcurrencyPerCli(
      input?.maxConcurrencyPerCli, fallback?.maxConcurrencyPerCli ?? 1),
  };
}

/**
 * Per-CLI concurrency caps `{ [engineId]: positiveInt }`.
 *
 * Keys are trimmed (1..128 chars) and never allowed to collide with prototype pollution
 * vectors; values must be positive integers and are clamped to the shared hard limit.
 * Everything else (null, 0, negative, non-integer, non-object input) is dropped.
 */
export function normalizeCliConcurrencyLimits(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key || key.length > 512) continue;
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const n = typeof rawValue === "string" && /^\d+$/.test(rawValue.trim())
      ? Number(rawValue.trim())
      : rawValue;
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    out[key] = Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY_HARD_LIMIT, n));
  }
  return out;
}

export function defaultSmartStrategies() {
  return structuredClone(BUILTINS);
}

import { MOUNTS, mountId, updateRouting } from "./routing-policy.mjs";

export function validIds(store, { models, channels } = store.settings) {
  return new Set([...models.map((m) => m.id), ...channels.flatMap((c) => c.models.flatMap((m) => [m.id,...MOUNTS.map(e => mountId(e,m.id))]))]);
}

function strategyFields(input, fallback = null) {
  return {
    name: typeof input?.name === "string" ? input.name.trim().slice(0, 60) : "",
    description: typeof input?.description === "string" ? input.description.trim().slice(0, 180) : "",
    prompt: typeof input?.prompt === "string" ? input.prompt.trim().slice(0, STRATEGY_PROMPT_LIMIT) : "",
    ...normalizeStrategyControls(input, fallback || STRATEGY_CONTROL_DEFAULTS),
  };
}

export function normalizeSmartStrategies(input) {
  const defaults = new Map(defaultSmartStrategies().map((strategy) => [strategy.id, strategy]));
  let migrated = false;
  const rows = new Map();
  if (Array.isArray(input)) {
    // Explicit canonical ids win over a legacy duplicate mapping onto the same slot,
    // while original positions (custom move-to-front) are preserved.
    const explicitCanonical = new Set(input.filter((item) => defaults.has(item?.id)).map((item) => item.id));
    for (const item of input) {
      if (typeof item?.id !== "string") continue;
      const id = migrateStrategyId(item.id);
      if (rows.has(id)) continue;
      if (!defaults.has(item.id) && explicitCanonical.has(id) && LEGACY_STRATEGY_ID_MAP[item.id]) continue;
      const builtin = defaults.get(id);
      if (!builtin && (!/^custom-[a-f\d-]{36}$/.test(item.id) || rows.size >= STRATEGY_LIMIT - defaults.size)) continue;
      const fields = strategyFields(item, builtin || item);
      if (!fields.name) continue;
      rows.set(id, {
        id, ...fields, builtin: Boolean(builtin),
        ...(builtin && fields.name === builtin.name && { nameEn: builtin.nameEn }),
        ...(builtin && fields.description === builtin.description && { descriptionEn: builtin.descriptionEn }),
      });
      if (id !== item.id) migrated = true;
      defaults.delete(id);
    }
  }
  const present = [...rows.values(), ...defaults.values()];
  // Only the one-time migration of the retired five presets reshuffles built-ins.
  // Current smartStrategies is the sole persisted order, including the three defaults.
  if (!migrated) return present;
  const canonicalOrder = new Map(BUILTINS.map((s, i) => [s.id, i]));
  const builtinSlots = present.flatMap((row, i) => row.builtin ? [i] : []);
  const sortedBuiltins = present.filter((row) => row.builtin)
    .sort((a, b) => canonicalOrder.get(a.id) - canonicalOrder.get(b.id));
  builtinSlots.forEach((slot, i) => { present[slot] = sortedBuiltins[i]; });
  return present;
}

export function normalizeQueueTiers(queue, input) {
  return Object.fromEntries(queue.map((id) => {
    const tier = input && Object.hasOwn(input, id) ? input[id] : null;
    return [id, TIERS.includes(tier) ? tier : "T2"];
  }));
}

/** Extract the model id from either a plain string or a `{ id, accountProfileId }` queue row. */
export function queueEntryId(entry) {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry === "object") {
    const id = entry.id ?? entry.modelId;
    return typeof id === "string" ? id.trim() : "";
  }
  return "";
}

/** Account pins carried inline by queue rows (`{ id, accountProfileId }`), older configs have none. */
export function queueEntryAccounts(entries) {
  const out = {};
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const id = queueEntryId(entry);
    const inline = typeof entry.accountProfileId === "string" ? entry.accountProfileId.trim() : "";
    const profileId = inline || (typeof entry.profileId === "string" ? entry.profileId.trim() : "");
    if (id && profileId) out[id] = profileId;
  }
  return out;
}

/**
 * Optional per-model account pin: `{ [modelId]: profileId }`.

 * A stale pin (unknown model, deleted account, disabled account) is dropped rather than carried
 * forward, so dispatch never points at an account the user cannot use.
 */
export function normalizeQueueAccounts(queue, raw, store = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const modelId of queue) {
    const slot=splitSlot(modelId);
    const entry = slot.profile || raw[modelId];
    const profileId = typeof entry === "string" ? entry.trim()
      : typeof entry?.profileId === "string" ? entry.profileId.trim() : "";
    if (!profileId || !CLI_PROFILE_ID_RE.test(profileId)) continue;
    if (store) {
      const engine = store.getModelById?.(slot.id)?.engine || "";
      if (!engine) continue;
      const profiles = store.getCliAccountProfiles?.(engine) || [];
      if (profiles.length && !profiles.some((profile) => profile.id === profileId)) continue;
    }
    out[modelId] = profileId;
  }
  return out;
}



function invalidStrategy(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function updateStrategies(settings, patch) {
  let rows = normalizeSmartStrategies(settings.smartStrategies);
  let activeId = migrateStrategyId(patch.activeStrategyId ?? settings.activeStrategyId);
  const command = patch.strategy;
  if (command != null) {
    const { op, beforeId } = command;
    const id = op === "create" ? command.id : migrateStrategyId(command.id);
    const existing = op === "create" ? null : rows.find((row) => row.id === id);
    if (op !== "create" && !existing) invalidStrategy("Unknown strategy.");
    if (op === "create" || op === "edit") {
      if (command.maxConcurrencyPerCli !== undefined &&
          (!Number.isSafeInteger(command.maxConcurrencyPerCli) || command.maxConcurrencyPerCli < 1)) {
        invalidStrategy("Max concurrency per CLI must be a positive integer.");
      }
      const fields = strategyFields(command, existing || STRATEGY_CONTROL_DEFAULTS);
      if (!fields.name) invalidStrategy("Strategy name is required.");
      const key = fields.name.toLowerCase();
      if (rows.some((row) => row !== existing &&
        [row.name, row.nameEn].some((name) => name?.toLowerCase() === key))) {
        invalidStrategy("A strategy with this name already exists.");
      }
      if (op === "create") {
        if (rows.length >= STRATEGY_LIMIT) invalidStrategy("Strategy limit reached.");
        rows = [...rows, { id: `custom-${randomUUID()}`, ...fields, builtin: false }];
      } else {
        rows = rows.map((row) => row === existing ? { ...row, ...fields } : row);
      }
    } else if (op === "restore" && existing.builtin) {
      rows = rows.map((row) => row === existing ? BUILTINS.find((item) => item.id === id) : row);
    } else if (op === "delete") {
      if (BUILTINS.some((item) => item.id === id)) invalidStrategy("Built-in strategies cannot be deleted.");
      rows = rows.filter((row) => row !== existing);
      const previouslyActive = migrateStrategyId(settings.activeStrategyId);
      activeId = previouslyActive === id ? "balanced" : previouslyActive;
    } else if (op === "move") {
      if (id !== beforeId) {
        rows = rows.filter((row) => row !== existing);
        const index = beforeId ? rows.findIndex((row) => row.id === beforeId) : rows.length;
        if (index < 0) invalidStrategy("Unknown strategy position.");
        rows.splice(index, 0, existing);
      }
    } else {
      invalidStrategy("Unsupported strategy operation.");
    }
  }
  rows = normalizeSmartStrategies(rows);
  if (!rows.some((row) => row.id === activeId)) invalidStrategy("Unknown active strategy.");
  settings.smartStrategies = rows;
  settings.activeStrategyId = activeId;
}

export function getRoleConfig(store, role) {
  const r = store.settings.roles[role] || store.settings.roles.oracle;
  // Legacy configs may omit `queue` entirely; an explicit empty array means "zero selected".
  // Rows may be plain ids or `{ id, accountProfileId }` objects; both carry the same pin.
  const queueIds = Array.isArray(r.queue)
    ? [...new Set(r.queue.map(queueEntryId).filter(Boolean))]
    : r.modelId ? [r.modelId] : [];
  const queueTiers = normalizeQueueTiers(queueIds, r.queueTiers);
  const rawAccounts = r.queueAccounts && typeof r.queueAccounts === "object" && !Array.isArray(r.queueAccounts)
    ? r.queueAccounts : {};
  const queueAccounts = normalizeQueueAccounts(queueIds, { ...rawAccounts, ...queueEntryAccounts(r.queue) }, store);
  const queue = queueIds.map(key => queueEntry(store,key,queueTiers[key],queueAccounts[key],role)).filter(Boolean);
  return {
    role,
    effort: r.effort || "medium",
    customRules: r.customRules || "",
    selectionMode: "smart",
    modelId: queueIds[0] || "",
    queueIds: [...queueIds],
    queueTiers,
    queueAccounts,
    model: queue[0] || (r.modelId ? store.getModelById(r.modelId) : null),
    queue,
  };
}

export function bumpStrategyRevisionIfChanged(previous, draft) {
  const selectionState = (settings) => ({
    temporaryNote: settings.temporaryNote || "",
    apiFallbacks: settings.apiFallbacks || {},
    smartStrategies: settings.smartStrategies,
    activeStrategyId: settings.activeStrategyId,
    cliConcurrencyLimits: settings.cliConcurrencyLimits || {},
    roles: Object.fromEntries(ROLES.map((role) => [role, {
      queue: settings.roles?.[role]?.queue,
      queueTiers: settings.roles?.[role]?.queueTiers,
      queueAccounts: settings.roles?.[role]?.queueAccounts,
      selectionMode: settings.roles?.[role]?.selectionMode,
    }])),
  });
  if (JSON.stringify(selectionState(draft)) !== JSON.stringify(selectionState(previous))) {
    draft.strategyRevision = (previous.strategyRevision ?? 0) + 1;
  }
}

export function updateTopSettings(store, patch = {}) {
  const previous = store.settings;
  // Optimistic concurrency shared by the UI REST route and MCP management tools.
  if (patch.expectedStrategyRevision !== undefined) {
    const current = previous.strategyRevision ?? 0;
    if (!Number.isSafeInteger(patch.expectedStrategyRevision) || patch.expectedStrategyRevision !== current) {
      throw Object.assign(
        new Error(`Strategy revision changed (expected ${patch.expectedStrategyRevision}, current ${current}). Re-read the queue and retry.`),
        { status: 409, code: "strategy_revision_conflict", strategyRevision: current }
      );
    }
  }
  const legacyMode = ROLES.map((role) => patch.roles?.[role]?.selectionMode)
    .find((mode) => mode === "smart" || mode === "ordered");
  const draft = { ...previous, roles: structuredClone(previous.roles) };
  updateStrategies(draft, {
    ...patch,
    activeStrategyId: patch.activeStrategyId ?? (legacyMode ? "balanced" : undefined),
  });
  store.settings = draft;
  try {
    applySettingsPatch(store, patch);
    bumpStrategyRevisionIfChanged(previous, draft);
    store.saveSettings();
  } catch (err) {
    store.settings = previous;
    throw err;
  }
  if (patch.retentionDays !== undefined) store.pruneExpiredSessions();
  return store.getSettingsForUi();
}

function applySettingsPatch(store, patch) {
  updateRouting(store.settings,patch);
  // Pool A #53: new writes must never persist a legacy `*-default` virtual slot.
  // (Reads migrate in settings-loader; writes are rejected with an explicit
  // 400 so callers switch to the canonical `cli:<engine>:<realModel>` id.)
  if (typeof patch.inspectorModelId === "string") assertNotLegacyDefaultModelId(patch.inspectorModelId);
  if (patch.roles) {
    for (const rp of Object.values(patch.roles)) {
      if (!rp || typeof rp !== "object") continue;
      if (rp.modelId) assertNotLegacyDefaultModelId(String(rp.modelId).trim());
      if (Array.isArray(rp.queue)) for (const e of rp.queue) assertNotLegacyDefaultModelId(queueEntryId(e));
      for (const key of Object.keys(rp.queueTiers || {})) assertNotLegacyDefaultModelId(key);
      for (const key of Object.keys(rp.queueAccounts || {})) assertNotLegacyDefaultModelId(key);
    }
  }
  if (typeof patch.enabled === "boolean") store.settings.enabled = patch.enabled;
  if (patch.lang === "zh" || patch.lang === "en") store.settings.lang = patch.lang;
  if (typeof patch.codexKeepOfficePlugins === "boolean") {
    store.settings.codexKeepOfficePlugins = patch.codexKeepOfficePlugins;
  }
  if (typeof patch.allowHephaestusFullAccess === "boolean") {
    store.settings.allowHephaestusFullAccess = patch.allowHephaestusFullAccess;
  }
  if (typeof patch.allowWorktreeParallelWrite === "boolean") {
    store.settings.allowWorktreeParallelWrite = patch.allowWorktreeParallelWrite;
  }
  if (patch.redetectConcurrency === true) {
    // Hardware re-detect wins over any stale manual value and re-enables auto-matching.
    const hw = recommendMaxConcurrency();
    store.settings.maxConcurrency = hw.recommended;
    store.settings.maxConcurrencyManual = false;
  } else if (patch.maxConcurrency !== undefined) {
    store.settings.maxConcurrency = clampInt(
      patch.maxConcurrency, MIN_CONCURRENCY, MAX_CONCURRENCY_HARD_LIMIT, store.settings.maxConcurrency);
    store.settings.maxConcurrencyManual = patch.maxConcurrencyManual === false ? false : true;
  }
  if (patch.cliConcurrencyLimits !== undefined) {
    store.settings.cliConcurrencyLimits = normalizeCliConcurrencyLimits(patch.cliConcurrencyLimits);
  }
  if (patch.silentCheckinMin !== undefined) {
    store.settings.silentCheckinMin = clampInt(patch.silentCheckinMin, 1, 30, store.settings.silentCheckinMin);
  }
  if (patch.longRunCheckinMin !== undefined) {
    store.settings.longRunCheckinMin = clampInt(patch.longRunCheckinMin, 0, 120, store.settings.longRunCheckinMin);
  }
  if (patch.retentionDays !== undefined) {
    store.settings.retentionDays = clampInt(patch.retentionDays, 0, 3650, store.settings.retentionDays);
  }
  if (typeof patch.autoFallbackOnLimit === "boolean") {
    store.settings.autoFallbackOnLimit = patch.autoFallbackOnLimit;
  }
  if (typeof patch.memoryProtectionEnabled === "boolean") {
    store.settings.memoryProtectionEnabled = patch.memoryProtectionEnabled;
  }
  if (typeof patch.asyncBackgroundMode === "boolean") {
    store.settings.asyncBackgroundMode = patch.asyncBackgroundMode;
  }
  // #36 总消耗统计口径：只接受两个持久化取值，切换后立即写入 settings.json。
  if (patch.usageMode === "effective" || patch.usageMode === "raw") {
    store.settings.usageMode = patch.usageMode;
  }
  if (typeof patch.inspectorEnabled === "boolean") {
    store.settings.inspectorEnabled = patch.inspectorEnabled;
  }
  if (typeof patch.inspectorModelId === "string") {
    const validIdSet = validIds(store);
    store.settings.inspectorModelId =
      patch.inspectorModelId === "" || isValidModelRef(patch.inspectorModelId, validIdSet)
        ? patch.inspectorModelId
        : store.settings.inspectorModelId;
  }
  if (patch.pricing !== undefined) {
    store.settings.pricing = mergePricing(store.settings.pricing, patch.pricing || {});
  }
  if (patch.roles) {
    const validIdSet = validIds(store);
    // One shared whitelist admission for queue writes and dispatch (see models.mjs).
    const enabledForDispatch = (id) => {
      const model = store.getModelById(splitSlot(id).id);
      if (!model) return false;
      return typeof store.isModelEnabledForDispatch === "function" ? store.isModelEnabledForDispatch(model) : true;
    };
    for (const role of ROLES) {
      const current = patch.roles[role];
      if (!current) continue;
      const priorKeys=new Set(store.settings.roles[role].queue || []);
      const rp = {...current,queue: typedRows(current.queue)};
      const inlineAccounts = {}, rowTiers = {};
      if (Array.isArray(rp.queue)) {
        const requested = rp.queue.map(queueEntryId).filter(Boolean);
        for (const entry of rp.queue) {
          const id = queueEntryId(entry);
          const profileId = typeof entry === "object" ? entry?.accountProfileId ?? entry?.profileId : "";
          if (id && typeof profileId === "string" && profileId.trim()) inlineAccounts[id] = profileId.trim();
          if(id && TIERS.includes(entry?.tier)) rowTiers[id]=entry.tier;
        }


        const validRequested = [...new Set(requested.filter((id) => isValidModelRef(splitSlot(id).id, validIdSet)))];

        // An explicit empty array means "zero models selected" and is preserved as-is.
        const clean = validRequested

          .filter((id) => enabledForDispatch(id));
        store.settings.roles[role].queue = clean;
        store.settings.roles[role].modelId = clean[0] || "";
      } else if (rp.modelId && isValidModelRef(splitSlot(rp.modelId).id, validIdSet) && enabledForDispatch(rp.modelId)) {

          // The legacy REST `modelId` write path honours the same whitelist as `queue`: a model the
          // user did not check in "模型供应商" can never be promoted to the head of the queue here.
          const rest = (store.settings.roles[role].queue || []).filter((id) => queueEntryId(id) !== rp.modelId);
          store.settings.roles[role].queue = [rp.modelId, ...rest];
        store.settings.roles[role].modelId = rp.modelId;
      }
      if (isEffortInput(rp.effort)) {
        store.settings.roles[role].effort = normalizeEffort(rp.effort);
      }
      const config = store.settings.roles[role];
      if (rp.queue || rp.modelId || rp.queueAccounts) {
        config.queue=normalizeSlotQueue(store,config.queue,{...(rp.queueAccounts || config.queueAccounts),...inlineAccounts},priorKeys);
        config.modelId=config.queue[0] || "";
      }
      config.queueTiers = normalizeQueueTiers(config.queue, { ...config.queueTiers, ...rp.queueTiers,...rowTiers });
      if (rp.queueAccounts !== undefined || Object.keys(inlineAccounts).length) {
        config.queueAccounts = normalizeQueueAccounts(config.queue, {
          ...(rp.queueAccounts && typeof rp.queueAccounts === "object" ? rp.queueAccounts : {}),
          ...inlineAccounts,
        }, store);
      } else {
        config.queueAccounts = normalizeQueueAccounts(config.queue, config.queueAccounts, store);
      }
      if (typeof rp.customRules === "string") {
        store.settings.roles[role].customRules = rp.customRules.slice(0, 4000);
      }
    }
  }
  for (const role of ROLES) {
    store.settings.roles[role].selectionMode = "smart";
  }
}

export function syncRoleQueue(store, fromRole) {
  if (!ROLES.includes(fromRole)) {
    throw Object.assign(new Error("Unknown source role."), { status: 400 });
  }
  const toRole = ROLES.find((role) => role !== fromRole);
  const source = store.settings.roles[fromRole];
  const settings = updateTopSettings(store, {
    roles: {
      [toRole]: {
        queue: source.queue,
        queueTiers: normalizeQueueTiers(source.queue, source.queueTiers),
        queueAccounts: normalizeQueueAccounts(source.queue, source.queueAccounts, store),
      },
    },
  });
  return { fromRole, toRole, count: settings.roles[toRole].queue.length, settings };
}
