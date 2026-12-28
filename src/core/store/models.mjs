import { splitSlot } from "../queue-key.mjs";
import { CLI_DEFAULT_MODELS_MAP, CLI_ENGINES_META } from "../constants.mjs";
import { EXTENSIBLE_CLI_PRESETS, RETIRED_CLI_ENGINE_ID } from "../cli-registry.mjs";
import { readDshConfigModels } from "../paths.mjs";
import {
  assertCanReuseApiKey,
  assertCustomId,
  canonicalizeLegacyModelId,
  channelAddress,
  cleanModelNames,
  isLegacyDefaultModelId,
  isRetiredCliModelId,
  newModelId,
} from "./model-refs.mjs";
import {
  commitLibrary,
  isChannelEnabled,
  matchingChannel,
  newChannel,
  removeChannelModels,
  resolveChannelModel,
} from "./channels.mjs";
import { pricingForModel } from "./pricing.mjs";

import { parseMount, channelSource, mayUseChannel } from "./routing-policy.mjs";
export function getModelById(store, modelId) {
  modelId=splitSlot(modelId).id;
  const mount = parseMount(modelId);
  if (mount) {
    const entry = channelSource(store.settings.channels, mount.modelId);
    if (!entry) return null;
    return { ...resolveChannelModel(store,entry.channel,entry.model), id:modelId, engine:mount.engine,
      mounted:true, sourceModelId:mount.modelId, source:"mounted" };
  }
  if (String(modelId).startsWith("via:")) return null;
  if (isRetiredCliModelId(modelId)) return null;
  // Pool A #53 read-compat: a legacy `*-default` reference (old session/cooldown/
  // direct in-memory queue) resolves to its canonical explicit model, or to null
  // when no real model is known — never to a fabricated `:default` slot.
  if (isLegacyDefaultModelId(modelId)) {
    const canon = canonicalizeLegacyModelId(modelId, store.settings.models);
    if (!canon || canon === modelId) return null;
    modelId = canon;
  }
  const direct = store.settings.models.find((x) => x.id === modelId);
  if (direct) {
    return {
      ...direct,
      apiKey: store.secrets.apiKeys?.[direct.id] || "",
    };
  }
  for (const channel of store.settings.channels) {
    const model = channel.models.find((m) => m.id === modelId);
    if (model) return resolveChannelModel(store, channel, model);
  }
  if (typeof modelId === "string" && modelId.startsWith("cli:")) {
    const parts = modelId.slice(4);
    const sep = parts.indexOf(":");
    if (sep > 0) {
      const engine = parts.slice(0, sep);
      const modelName = parts.slice(sep + 1);
      if (engine && modelName) {
        const def =
          CLI_ENGINES_META[engine] ||
          EXTENSIBLE_CLI_PRESETS.find((p) => p.id === engine) ||
          (store.settings.customCliEngines || []).find((e) => e.id === engine);
        if (modelName === "default") return null;
        const label = def?.labelEn || def?.labelZh || def?.name || engine;
        return {
          id: modelId,
          name: modelName,
          displayName: modelName,
          displayNameZh: modelName,
          mode: "cli",
          engine,
          modelName,
          providerId: engine,
          baseUrl: "",
          builtin: !def?.custom,
          dynamic: true,
          isDefault: false,
          apiKey: "",
        };
      }
    }
  }
  if (typeof modelId === "string" && modelId.startsWith("dsh:")) {
    const dshMatch = readDshConfigModels().find((m) => m.id === modelId);
    if (dshMatch) return dshMatch;
    // Dynamic fallback for ACP-discovered account models (e.g. dsh:deepseek-account:deepseek-v4-pro):
    // those are never written to static config, so resolve them from the id itself.
    const parts = modelId.slice(4);
    const sep = parts.indexOf(":");
    if (sep > 0) {
      const providerId = parts.slice(0, sep);
      const modelName = parts.slice(sep + 1);
      if (providerId && modelName) {
        return {
          id: modelId,
          name: modelName,
          modelName,
          mode: "api",
          engine: "deepseek-harness",
          providerId,
          source: "dsh",
          readonly: true,
          authType: providerId === "deepseek-account" ? "account" : undefined,
          baseUrl: "",
          apiKey: "",
        };
      }
    }
  }
  const fallback = store.settings.models[0];
  if (!fallback) return null;
  return {
    ...fallback,
    apiKey: store.secrets.apiKeys?.[fallback.id] || "",
  };
}

export function upsertModel(store, input) {
  const id = input.id || newModelId();
  if (isLegacyDefaultModelId(id)) throw Object.assign(new Error(`旧的 *-default 虚拟默认模型 ID 已废除，拒绝写入模型库（${id}）。请使用显式 cli:<engine>:<真实模型> ID。`), { status: 400, code: "LEGACY_DEFAULT_MODEL_ID" });
  if (isRetiredCliModelId(id) || (input.mode !== "api" && input.engine === RETIRED_CLI_ENGINE_ID)) {
    throw new Error(`CLI engine "${RETIRED_CLI_ENGINE_ID}" has been retired`);
  }
  assertCustomId(id);
  const direct = store.settings.models.find((m) => m.id === id);
  const existing = store.settings.channels.find((c) => c.models.some((m) => m.id === id));
  const saved = existing || (direct?.mode === "api" ? direct : null);
  const explicitKey = input.apiKey?.trim() || "";
  const baseUrl = input.baseUrl ?? saved?.baseUrl;
  if (input.mode === "api" && saved && !explicitKey) {
    assertCanReuseApiKey(baseUrl?.trim(), saved.baseUrl);
  }
  if (input.mode === "api" && !direct?.builtin) {
    const address = channelAddress(input.providerId ?? existing?.providerId, baseUrl);
    const key = explicitKey || (existing ? store.secrets.apiKeys[existing.id] : store.secrets.apiKeys[id]) || "";
    const matchesExisting = existing && matchingChannel(store, [existing], address, key);
    const target = matchesExisting || matchingChannel(store, store.settings.channels, address, key);
    const channel = { ...(target || newChannel(address, input.name)), updatedAt: new Date().toISOString() };
    const model = { id, modelName: (input.modelName || "").trim() };
    channel.models = [...channel.models.filter((m) => m.id !== id), model];
    const channels = store.settings.channels.map((c) => {
      if (c.id === channel.id) return channel;
      if (c !== existing) return c;
      return { ...c, models: c.models.filter((m) => m.id !== id), updatedAt: channel.updatedAt };
    });
    if (!target) channels.push(channel);
    const emptied = existing && existing.id !== channel.id && existing.models.length === 1;
    const models = store.settings.models.filter((m) => m.id !== id);
    commitLibrary(store, { ...store.settings, models, channels: channels.filter((c) => !emptied || c.id !== existing.id) }, {
      keyUpdates: !target && key ? { [channel.id]: key } : {},
      keyRemovals: [...(emptied ? [existing.id] : []), ...(direct ? [id] : [])],
      refreshedIds: explicitKey ? [id] : [],
    });
    const { apiKey, ...publicModel } = resolveChannelModel(store, channel, model);
    return publicModel;
  }

  const mode = input.mode === "api" ? "api" : "cli";
  const engine = mode === "api" ? "deepseek-harness" : input.engine || "codex";
  const record = {
    id,
    name: (input.name || input.modelName || engine).trim(),
    mode,
    engine,
    modelName: (input.modelName || "").trim(),
    providerId: (input.providerId || (mode === "api" ? "custom" : engine)).trim(),
    baseUrl: (baseUrl || "").trim(),
    builtin: Boolean(direct?.builtin),
  };
  const models = direct ? store.settings.models.map((m) => m.id === id ? record : m) : [...store.settings.models, record];
  const channels = store.settings.channels.map((c) => c === existing
    ? { ...c, models: c.models.filter((m) => m.id !== id), updatedAt: new Date().toISOString() }
    : c);
  const key = mode === "api" ? explicitKey : "";
  commitLibrary(store, { ...store.settings, models, channels }, {
    keyUpdates: key ? { [id]: key } : {},
    refreshedIds: key ? [id] : [],
  });
  return record;
}

export function upsertModelsBatch(store, input) {
  assertCustomId(input.id);
  const names = cleanModelNames(input.modelNames);
  if (!names.length) return { savedIds: [], firstId: "" };
  const address = channelAddress(input.providerId, input.baseUrl);
  const apiKey = input.apiKey?.trim() || "";
  const matching = matchingChannel(store, store.settings.channels, address, apiKey);
  const sameAddress = store.settings.channels.filter((c) => {
    const normalized = channelAddress(c.providerId, c.baseUrl);
    return normalized.providerId === address.providerId && normalized.baseUrl === address.baseUrl;
  });
  const existing = matching || (!apiKey && sameAddress.length === 1 ? sameAddress[0] : null);
  const channel = store.upsertChannel({
    id: existing?.id,
    ...address,
    apiKey,
    modelNames: [...(existing?.models.map((m) => m.modelName) || []), ...names],
  });
  const savedIds = names.map((name) => channel.models.find((m) => m.modelName === name).id);
  return { savedIds, firstId: savedIds[0] };
}

export function deleteModel(store, modelId) {
  const channel = store.settings.channels.find((c) => c.models.some((m) => m.id === modelId));
  if (channel) return removeChannelModels(store, channel, [modelId]);
  const target = store.settings.models.find((m) => m.id === modelId);
  if (!target || target.builtin) return false;
  const models = store.settings.models.filter((m) => m.id !== modelId);
  commitLibrary(store, { ...store.settings, models }, { removedIds: [modelId], keyRemovals: [modelId] });
  return true;
}

/**
 * Three-state per-engine model whitelist.
 *   null  -> unset: legacy config, every discovered model stays available.
 *   array -> explicit selection: only those ids/names are enabled (an empty array = zero selected).
 */
export const MODEL_ENABLE_GUIDANCE = "如需调用更多模型，请引导用户在 A.stand「模型供应商」中勾选开放";

export function getModelWhitelistState(store, engineId) {
  const list = store?.settings?.cliModelWhitelist?.[engineId];
  return Array.isArray(list) ? list : null;
}

/**
 * Single whitelist admission used by BOTH queue writes and dispatch. A dynamic id such as
 * `cli:codex:whatever` cannot bypass the selection: the engine must either be unset (legacy) or
 * explicitly list the model id / model name.
 *
 * API-channel models are the user's OWN configuration (a base URL + key they typed in), so the
 * per-CLI model whitelist never governs them: they are never "legacy", and they are never
 * silently disabled by a CLI engine's whitelist.
 */
export function isModelEnabledForDispatch(store, model) {
  if (!model || typeof model !== "object") return false;
  if (model.mode === "api") return true;
  const list = getModelWhitelistState(store, model.engine);
  if (!list) return true;
  const id = String(model.id || "").trim();
  if (!id) return false;
  if (list.includes(id)) return true;
  const canon = canonicalizeLegacyModelId(id);
  if (canon && list.includes(canon)) return true;
  const modelName = String(model.modelName || "").trim();
  return Boolean(modelName) && list.includes(modelName);
}

/**
 * API-channel models are governed by their channel's enable switch, not by a CLI whitelist.
 * Kept separate from the whitelist admission above so a disabled channel is reported through the
 * shared MODEL_UNAVAILABLE dispatch path instead of vanishing from the queue.
 */
export function isModelChannelEnabled(store, model) {
  if (!model || model.mode !== "api") return true;
  const channel = model.channelId
    ? store.settings.channels.find((c) => c.id === model.channelId)
    : store.settings.channels.find((c) => c.models.some((m) => m.id === model.id));
  if (model.mounted) return mayUseChannel(channel) && channel.models.some(m => m.id === model.sourceModelId);
  return !channel || isChannelEnabled(channel);
}

/**
 * `selected` must mean "the user manually checked this model", never "legacy config lets it
 * through". An unset (null) whitelist keeps dispatch working for backwards compatibility, but
 * those models are NOT manually selected and must be surfaced as such.
 *
 * API-channel models count as explicitly selected: the user added that channel and model by hand.
 */
export function isModelExplicitlySelected(store, model) {
  if (!model) return false;
  if (model.mode === "api") return true;
  const list = getModelWhitelistState(store, model?.engine);
  if (!Array.isArray(list) || !model) return false;
  const id = String(model.id || "").trim();
  if (id && list.includes(id)) return true;
  const canon = canonicalizeLegacyModelId(id);
  if (canon && list.includes(canon)) return true;
  const modelName = String(model.modelName || "").trim();
  return Boolean(modelName) && list.includes(modelName);
}

/** Every statically discovered model (library + API channels + DSH config), deduplicated by id. */
export function listDiscoveredModels(store) {
  const rows = new Map();
  const add = (model) => {
    if (!model?.id || rows.has(model.id) || isLegacyDefaultModelId(model.id)) return;
    const { apiKey, ...safe } = model;
    rows.set(model.id, safe);
  };
  for (const model of store.settings.models) add(model);
  for (const channel of store.settings.channels) {
    for (const entry of channel.models) {
      const resolved = resolveChannelModel(store, channel, entry);
      add({ ...(resolved || entry), channelId: channel.id, channelName: channel.name });
    }
  }
  for (const model of readDshConfigModels()) add(model);
  for (const models of Object.values(CLI_DEFAULT_MODELS_MAP)) {
    for (const model of models) {
      const known = store.settings.models.find((candidate) => candidate.id === model.id);
      add(known || { ...model, mode: "cli", providerId: model.engine, baseUrl: "" });
    }
  }
  return [...rows.values()];
}

/** Combine the saved catalog with the models already discovered by the running engine adapters. */
export function collectLiveModels(orchestrator, store = orchestrator?.store) {
  const rows = new Map();
  const add = (model) => {
    if (!model?.id || rows.has(model.id) || isLegacyDefaultModelId(model.id)) return;
    const { apiKey, ...safe } = model;
    rows.set(model.id, safe);
  };
  if (store) for (const model of listDiscoveredModels(store)) add(model);
  const addCatalog = (engineId, models) => {
    for (const model of Array.isArray(models) ? models : []) {
      add({ ...model, id: model?.id, engine: model?.engine || engineId });
    }
  };
  for (const [engineId, engine] of Object.entries(orchestrator?.engines || {})) {
    addCatalog(engineId, engine?.latestModels);
  }
  for (const [engineId, entry] of orchestrator?.extensibleEngines || new Map()) {
    const base = entry?.engine?.baseEngine || entry?.engine;
    addCatalog(engineId, base?.junieCatalog);
    addCatalog(engineId, base?.latestModels);
  }
  return [...rows.values()];
}

/** Show pricing for every discovered model, including models outside the user's whitelist. */
export function collectPricingModels(store, orchestrator = null) {
  return collectLiveModels(orchestrator, store).map((model) => {
    const projected = projectModelSelection(store, model);
    return {
      modelId: model.id,
      displayName: projected.displayName,
      engine: projected.engine,
      providerLabel: projected.providerLabel,
      selected: projected.selected,
      ...pricingForModel(store.settings.pricing, model.id),
      cacheMultiplier: Object.hasOwn(store.settings.pricing.models, model.id)
        ? store.settings.pricing.models[model.id].cacheMultiplier : null,
    };
  });
}

/**
 * Pricing + UI projection for one model.
 *
 * `selected` has ONE meaning everywhere: "the user explicitly checked this model". The legacy
 * dispatch-availability flag stays available as `available`, so `agent_relay_pricing` and
 * `agent_relay_providers_and_queue` can never disagree about the same model.
 */
export function projectModelSelection(store, model) {
  const mode = model.mode === "api" ? "api" : "cli";
  const whitelistConfigured = mode === "cli" && Array.isArray(getModelWhitelistState(store, model.engine));
  const available = isModelEnabledForDispatch(store, model);
  const explicitlySelected = isModelExplicitlySelected(store, model);
  return {
    modelId: model.id,
    displayName: model.displayName || model.name || model.modelName || model.id,
    engine: model.engine || "",
    providerLabel: model.channelName || CLI_ENGINES_META[model.engine]?.labelEn || model.providerId || "",
    selected: explicitlySelected,
    explicitlySelected,
    available,
    whitelistConfigured,
    modelName: model.modelName || "",
    mode,
  };
}
