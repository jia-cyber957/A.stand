import { state, ui } from "../../../core/ui-state.js";
// @ts-expect-error ensureSystemPaths and copyText are plain JS runtime helpers
import { ensureSystemPaths, copyText } from "../../../core/ui-runtime.js";
// @ts-expect-error default gateway endpoint constants beyond the legacy stub
import { DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_PORT } from "../../../core/default-endpoint.js";
import { api, applyPayload, saveSettings, setLanguage, applyTheme, showError, showToast } from "../../../core/ui-runtime.js";
import { bilingual } from "../../../core/formatting.js";
import { t, isEn } from "../../../core/translations.js";
// @ts-expect-error model-catalog exports more helpers beyond the legacy stub
import { apiModels, engineLabel, modelCatalog } from "../../../core/model-catalog.js";
// @ts-expect-error formatting helpers beyond the legacy stub
import { num, fmtBytes, fmtClock } from "../../../core/formatting.js";
import { handleSettingsAction } from "../../../pages/settings/settings-actions.js";
import { loadPricing } from "../../../pages/settings/pricing-actions.js";
import { normalizePricing, pricingConfig, isPriced } from "../../../pages/settings/pricing-card.js";
import { notifyStore } from "../../store";

export {
  state, ui, ensureSystemPaths, copyText, api, applyPayload, saveSettings, setLanguage, applyTheme,
  showError, showToast, bilingual, t, isEn, apiModels, engineLabel, modelCatalog, num, fmtBytes,
  fmtClock, normalizePricing, pricingConfig, isPriced, loadPricing, notifyStore,
  DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_PORT,
};

export const PRICE_FIELDS = ["input", "output", "cache", "ratio"] as const;
export type PriceField = (typeof PRICE_FIELDS)[number];
export const RATIO_PRESETS = [0, 0.1, 0.25, 0.5] as const;

const SERVER_FIELD: Record<PriceField, string> = {
  input: "inputPer1M",
  output: "outputPer1M",
  cache: "cacheReadPer1M",
  ratio: "cacheMultiplier",
};

/** Persist a pricing patch via `PUT /api/pricing` with canonical server field names. */
export async function savePricingPatch(patch: { defaultCacheRatio?: number; models?: Record<string, Partial<Record<PriceField, number | null>>> }): Promise<boolean> {
  const current = pricingConfig();
  const next = {
    defaultCacheRatio: patch.defaultCacheRatio ?? current.defaultCacheRatio,
    models: { ...current.models },
  };
  for (const [id, entry] of Object.entries(patch.models || {})) {
    next.models[id] = { ...(current.models[id] || {}), ...entry };
  }
  ui.pricing = next;
  notifyStore();
  const body: Record<string, unknown> = {};
  if (patch.defaultCacheRatio !== undefined) body.defaultCacheMultiplier = patch.defaultCacheRatio;
  if (patch.models) {
    const models: Record<string, Record<string, number | null>> = {};
    for (const [id, entry] of Object.entries(patch.models)) {
      const row: Record<string, number | null> = {};
      for (const [field, val] of Object.entries(entry)) {
        row[SERVER_FIELD[field as PriceField]] = val as number | null;
      }
      if (Object.keys(row).length) models[id] = row;
    }
    if (Object.keys(models).length) body.models = models;
  }
  try {
    const data = await api("/api/pricing", { method: "PUT", body });
    const canonical = data?.pricing && typeof data.pricing === "object" ? data.pricing : data;
    if (canonical && typeof canonical === "object") ui.pricing = normalizePricing(canonical);
    showToast("已保存定价");
    notifyStore();
    return true;
  } catch (err) {
    ui.pricingError = (err as Error)?.message || String(err || "");
    showError("", err);
    notifyStore();
    return false;
  }
}

export async function runSettingsAction(action: string, dataset: Record<string, string> = {}): Promise<void> {
  notifyStore();
  await handleSettingsAction(action, { dataset } as unknown as HTMLElement);
  notifyStore();
}
