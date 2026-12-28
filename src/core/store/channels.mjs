import { cleanFallbacks, parseMount } from "./routing-policy.mjs";
import crypto from "node:crypto";
import { atomicWriteJson, maskSecret } from "./fs-utils.mjs";
import {
  assertCanReuseApiKey,
  channelAddress,
  channelName,
  cleanModelNames,
  newModelId,
  assertCustomId,
} from "./model-refs.mjs";
import { bumpStrategyRevisionIfChanged, normalizeQueueTiers } from "./top-settings.mjs";

export { validIds } from "./top-settings.mjs";

/** An API channel is enabled unless the user explicitly switched it off. */
export function isChannelEnabled(channel) {
  return channel?.enabled !== false;
}

export function matchingChannel(store, channels, address, apiKey, keys = store.secrets.apiKeys) {
  return channels.find((channel) => {
    const normalized = channelAddress(channel.providerId, channel.baseUrl);
    return normalized.providerId === address.providerId && normalized.baseUrl === address.baseUrl
      && (keys[channel.id] || "") === apiKey;
  });
}

export function resolveChannelModel(store, channel, model) {
  const apiKey = store.secrets.apiKeys[channel.id] || "";
  return {
    ...model,
    name: model.modelName,
    mode: "api",
    engine: "deepseek-harness",
    channelId: channel.id,
    channelName: channel.name,
    providerId: channel.providerId,
    baseUrl: channel.baseUrl,
    apiKey,
    source: "custom",
    builtin: false,
    hasApiKey: Boolean(apiKey),
    maskedApiKey: maskSecret(apiKey),
  };
}

export function newChannel(address, name) {
  const now = new Date().toISOString();
  return {
    id: `channel-${crypto.randomUUID()}`,
    name: name?.trim() || channelName(address.providerId, address.baseUrl),
    ...address,
    models: [],
    // Default ON. Old settings files omit the field and stay enabled without a migration.
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

export function commitLibrary(store, settings, { removedIds = [], inspectorId = "", keyUpdates = {}, keyRemovals = [], refreshedIds = [] } = {}) {
  // Work on a deep clone so a validation/write failure can never leave nested objects from
  // store.settings (roles, apiFallbacks, channels, ...) mutated in memory.
  const draft = structuredClone(settings);
  const removed = new Set(removedIds);
  draft.apiFallbacks = cleanFallbacks(draft.channels, draft.apiFallbacks);
  if (removed.size) {
    draft.roles = Object.fromEntries(Object.entries(draft.roles).map(([role, config]) => {
      const queue = config.queue.filter((id) => !removed.has(parseMount(id)?.modelId || id));
      if (queue.length === config.queue.length) return [role, config];
      // Pool A #53: resurrect only the explicit canonical Codex model, never a virtual slot.
      if (!queue.length) queue.push("cli:codex:gpt-5-codex");
      return [role, { ...config, queue, queueTiers: normalizeQueueTiers(queue, config.queueTiers), modelId: queue[0] }];
    }));
    if (removed.has(draft.inspectorModelId)) draft.inspectorModelId = "";
  }
  if (inspectorId) draft.inspectorModelId = inspectorId;
  bumpStrategyRevisionIfChanged(store.settings, draft);

  // Publish new keys before settings reference them, and retire old keys after settings commit.
  const previousSecrets = store.secrets;
  const previousKeys = previousSecrets.apiKeys || {};
  const nextKeys = { ...previousKeys, ...keyUpdates };
  const remainingKeys = { ...nextKeys };
  for (const id of keyRemovals) delete remainingKeys[id];
  const hasKeyUpdates = Object.keys(keyUpdates).length > 0;
  const hasKeyRemovals = keyRemovals.some((id) => Object.hasOwn(nextKeys, id));
  const publishedSecrets = { ...previousSecrets, apiKeys: nextKeys };
  const finalSecrets = { ...previousSecrets, apiKeys: remainingKeys };
  if (hasKeyUpdates) {
    atomicWriteJson(store.secretsPath, publishedSecrets, 0o600);
  }
  try {
    atomicWriteJson(store.settingsPath, draft);
  } catch (err) {
    if (hasKeyUpdates) {
      try { atomicWriteJson(store.secretsPath, previousSecrets, 0o600); } catch {}
    }
    throw err;
  }
  if (hasKeyRemovals) {
    try {
      atomicWriteJson(store.secretsPath, finalSecrets, 0o600);
    } catch (err) {
      // Restore the previous settings/key files so disk and memory stay on the old snapshot.
      try { atomicWriteJson(store.settingsPath, store.settings); } catch {}
      if (hasKeyUpdates) {
        try { atomicWriteJson(store.secretsPath, previousSecrets, 0o600); } catch {}
      }
      throw err;
    }
  }
  store.settings = draft;
  store.secrets = hasKeyRemovals ? finalSecrets : publishedSecrets;
  const rekeyedModels = draft.channels.filter((channel) => Object.hasOwn(keyUpdates, channel.id))
    .flatMap((channel) => channel.models.map((model) => model.id));
  for (const id of new Set([...removed, ...refreshedIds, ...rekeyedModels])) store.clearCooldown(id);
}

export function saveChannel(store, channel, existing, apiKey, removedIds, inspectorId) {
  const channels = existing
    ? store.settings.channels.map((c) => c.id === channel.id ? channel : c)
    : [...store.settings.channels, channel];
  commitLibrary(store, { ...store.settings, channels }, {
    removedIds,
    inspectorId,
    keyUpdates: apiKey ? { [channel.id]: apiKey } : {},
  });
}

export function removeChannelModels(store, channel, removedIds) {
  if (!removedIds.length) return false;
  saveChannel(store, {
    ...channel,
    models: channel.models.filter((m) => !removedIds.includes(m.id)),
    updatedAt: new Date().toISOString(),
  }, channel, "", removedIds);
  return true;
}

export function getChannelById(store, id) {
  const channel = store.settings.channels.find((c) => c.id === id);
  return channel && { ...channel, apiKey: store.secrets.apiKeys[id] || "" };
}

export function getPublicState(store) {
  const models = store.settings.models.map((m) => {
    const key = store.secrets.apiKeys[m.id] || "";
    return { ...m, hasApiKey: Boolean(key), maskedApiKey: maskSecret(key) };
  });
  const channels = store.settings.channels.map((channel) => {
    for (const model of channel.models) {
      const { apiKey, ...publicModel } = resolveChannelModel(store, channel, model);
      models.push(publicModel);
    }
    const key = store.secrets.apiKeys[channel.id] || "";
    return {
      ...channel,
      enabled: isChannelEnabled(channel),
      source: "custom",
      hasApiKey: Boolean(key),
      maskedApiKey: maskSecret(key),
    };
  });
  return { ...store.settings, models, channels };
}

/**
 * Persist a channel's per-row enable switch.
 * Returns the updated channel, or null when the id is unknown.
 */
export function setChannelEnabled(store, channelId, enabled) {
  const channel = store.settings.channels.find((c) => c.id === channelId);
  if (!channel) return null;
  const next = {
    ...channel,
    enabled: enabled !== false,
    updatedAt: new Date().toISOString(),
  };
  commitLibrary(store, {
    ...store.settings,
    channels: store.settings.channels.map((c) => c.id === channelId ? next : c),
  });
  return next;
}

export function upsertChannel(store, { id, name, providerId, baseUrl, apiKey, modelNames, setAsInspector }) {
  assertCustomId(id);
  const existing = id ? store.settings.channels.find((c) => c.id === id) : null;
  if (id && !existing) throw new Error("API channel not found");
  const address = channelAddress(providerId ?? existing?.providerId, baseUrl ?? existing?.baseUrl);
  const explicitKey = apiKey?.trim() || "";
  if (existing && !explicitKey) assertCanReuseApiKey(address.baseUrl, existing.baseUrl);
  const selected = cleanModelNames(modelNames);
  const previous = existing?.models || [];
  const models = previous.filter((m) => selected.includes(m.modelName));
  const existingNames = new Set(models.map((m) => m.modelName));
  for (const modelName of selected) {
    if (!existingNames.has(modelName)) models.push({ id: newModelId(), modelName });
  }
  const retained = new Set(models.map((m) => m.id));
  const removedIds = previous.filter((m) => !retained.has(m.id)).map((m) => m.id);
  const channel = {
    ...(existing || newChannel(address, name)),
    ...address,
    name: name === undefined && existing ? existing.name : name?.trim() || channelName(address.providerId, address.baseUrl),
    models,
    updatedAt: new Date().toISOString(),
  };
  const inspectorId = setAsInspector
    ? models.find((m) => m.id === store.settings.inspectorModelId)?.id || models[0]?.id
    : "";
  saveChannel(store, channel, existing, explicitKey, removedIds, inspectorId);
  return channel;
}

export function deleteChannel(store, channelId) {
  const target = store.settings.channels.find((c) => c.id === channelId);
  if (!target) return false;
  const channels = store.settings.channels.filter((c) => c.id !== channelId);
  commitLibrary(store, { ...store.settings, channels }, {
    removedIds: target.models.map((m) => m.id),
    keyRemovals: [channelId],
  });
  return true;
}

export function removeChannelModel(store, channelId, modelName, modelId) {
  const channel = store.settings.channels.find((c) => c.id === channelId);
  if (!channel) return false;
  const model = channel.models.find((m) => modelId ? m.id === modelId : m.modelName === modelName?.trim());
  return model ? removeChannelModels(store, channel, [model.id]) : false;
}
