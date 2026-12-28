/**
 * Pricing & cache-multiplier persistence (settings.pricing).
 *
 * Shape:
 *   { defaultCacheMultiplier: 0.1, models: { [modelId]: { inputPer1M, outputPer1M, cacheReadPer1M, cacheMultiplier } } }
 *
 * Legacy settings files simply omit `pricing`; they are normalized to the defaults on load and
 * re-persisted by settings-loader. Values are pure numbers (USD per 1M tokens) and never secrets.
 */

import { assertNotLegacyDefaultModelId, canonicalizeLegacyModelId } from "./model-refs.mjs";

export const DEFAULT_CACHE_MULTIPLIER = 0.1;
export const MAX_PRICE_PER_1M = 1_000_000;
export const MAX_CACHE_MULTIPLIER = 100;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_PRICING_MODELS = 5000;
const PRICE_DECIMALS = 6;

function finiteNumber(value) {
  if (typeof value === "string" && !value.trim()) return null;
  const n = typeof value === "string" ? Number(value.trim()) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

export function normalizeCacheMultiplier(value, fallback = DEFAULT_CACHE_MULTIPLIER) {
  const n = finiteNumber(value);
  if (n === null || n < 0 || n > MAX_CACHE_MULTIPLIER) return fallback;
  return Math.round(n * 1000) / 1000;
}

export function normalizePricePer1M(value) {
  const n = finiteNumber(value);
  if (n === null || n < 0 || n > MAX_PRICE_PER_1M) return 0;
  return Math.round(n * 10 ** PRICE_DECIMALS) / 10 ** PRICE_DECIMALS;
}

export function defaultPricing() {
  return { defaultCacheMultiplier: DEFAULT_CACHE_MULTIPLIER, models: {} };
}

function pricingRows(rawModels) {
  if (Array.isArray(rawModels)) {
    return rawModels.map((row) => ({ ...row, modelId: row?.modelId ?? row?.id }));
  }
  if (rawModels && typeof rawModels === "object") {
    return Object.entries(rawModels).map(([modelId, row]) => ({ ...(row || {}), modelId }));
  }
  return [];
}

/**
 * Normalize any persisted/user-supplied pricing payload into the canonical schema.
 * Unknown models are dropped rather than throwing so a single bad row cannot brick the daemon.
 */
export function normalizePricing(raw, base = defaultPricing(), catalog) {
  const defaultCacheMultiplier = normalizeCacheMultiplier(raw?.defaultCacheMultiplier, base.defaultCacheMultiplier);
  const models = new Map();
  let count = 0;
  for (const row of pricingRows(raw?.models)) {
    const rawId = typeof row?.modelId === "string" ? row.modelId.trim().slice(0, MAX_MODEL_ID_LENGTH) : "";
    // Pool A #53 read-compat: legacy `*-default` pricing keys migrate to canonical.
    const modelId = rawId ? canonicalizeLegacyModelId(rawId, catalog) : "";
    if (!modelId || count >= MAX_PRICING_MODELS) continue;
    models.set(modelId, {
      inputPer1M: normalizePricePer1M(row.inputPer1M),
      outputPer1M: normalizePricePer1M(row.outputPer1M),
      cacheReadPer1M: normalizePricePer1M(row.cacheReadPer1M),
      cacheMultiplier: normalizeCacheMultiplier(row.cacheMultiplier, null),
    });
    count += 1;
  }
  return { defaultCacheMultiplier, models: Object.fromEntries(models) };
}

export function pricingForModel(pricing, modelId) {
  const models = pricing?.models ?? {};
  const row = Object.hasOwn(models, modelId) ? models[modelId] : null;
  const defaultCacheMultiplier = normalizeCacheMultiplier(pricing?.defaultCacheMultiplier);
  if (!row) {
    return {
      inputPer1M: 0,
      outputPer1M: 0,
      cacheReadPer1M: 0,
      cacheMultiplier: defaultCacheMultiplier,
    };
  }
  return {
    inputPer1M: normalizePricePer1M(row.inputPer1M),
    outputPer1M: normalizePricePer1M(row.outputPer1M),
    cacheReadPer1M: normalizePricePer1M(row.cacheReadPer1M),
    cacheMultiplier: normalizeCacheMultiplier(row.cacheMultiplier, defaultCacheMultiplier),
  };
}

/**
 * Merge a patch onto the persisted pricing. `models` accepts either a map or a row array; rows
 * mentioning only some fields keep the previously stored values for the rest.
 */
export function mergePricing(current, patch = {}) {
  const base = normalizePricing(current);
  const next = {
    defaultCacheMultiplier: patch.defaultCacheMultiplier === undefined
      ? base.defaultCacheMultiplier
      : normalizeCacheMultiplier(patch.defaultCacheMultiplier, base.defaultCacheMultiplier),
    // The new default applies to models that never had an explicit multiplier.
    models: structuredClone(base.models),
  };
  for (const row of pricingRows(patch.models)) {
    const modelId = typeof row?.modelId === "string" ? row.modelId.trim().slice(0, MAX_MODEL_ID_LENGTH) : "";
    if (!modelId) continue;
    assertNotLegacyDefaultModelId(modelId);
    const previous = Object.hasOwn(next.models, modelId) ? next.models[modelId] : {};
    const updated = {
      inputPer1M: row.inputPer1M === undefined ? previous.inputPer1M ?? 0 : normalizePricePer1M(row.inputPer1M),
      outputPer1M: row.outputPer1M === undefined ? previous.outputPer1M ?? 0 : normalizePricePer1M(row.outputPer1M),
      cacheReadPer1M: row.cacheReadPer1M === undefined ? previous.cacheReadPer1M ?? 0 : normalizePricePer1M(row.cacheReadPer1M),
      cacheMultiplier: row.cacheMultiplier === undefined
        ? previous.cacheMultiplier ?? null
        : normalizeCacheMultiplier(row.cacheMultiplier, null),
    };
    Object.defineProperty(next.models, modelId, { value: updated, enumerable: true, configurable: true, writable: true });
  }
  return next;
}

/** Atomically persist pricing and return the new snapshot. */
export function updatePricing(store, patch = {}) {
  const previous = store.settings.pricing;
  const next = mergePricing(previous, patch);
  store.settings.pricing = next;
  try {
    store.saveSettings();
  } catch (error) {
    store.settings.pricing = previous;
    throw error;
  }
  return next;
}
