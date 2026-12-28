import { num } from "../../core/formatting.js";
import { api, saveSettings, scheduleRender, showError, showToast } from "../../core/ui-runtime.js";
import { state, ui } from "../../core/ui-state.js";
import { PRICE_FIELDS, USAGE_MODES, normalizePricing, pricingConfig } from "./pricing-card.js";

/**
 * #25 / #36 / 模块 11 — pricing + usage-basis persistence.
 *
 * Contract: `GET /api/pricing` / `PUT /api/pricing` for prices; `POST /api/settings`
 * with `{ usageMode: "effective" | "raw" }` for the total-consumption basis.
 */
export const pricingActions = new Set(["pricing-default-ratio", "set-usage-mode"]);

function applyPayload(data) {
  const next = data?.pricing && typeof data.pricing === "object" ? data.pricing : data;
  if (!next || typeof next !== "object") return false;
  ui.pricing = normalizePricing(next);
  return true;
}

export async function loadPricing() {
  if (ui.pricingLoading) return;
  ui.pricingLoading = true;
  ui.pricingError = "";
  scheduleRender();
  try {
    const data = await api("/api/pricing");
    if (!applyPayload(data)) ui.pricingError = "";
  } catch (err) {
    // Not fatal: the settings snapshot may still carry a pricing block.
    ui.pricingError = err?.status === 404 ? "" : err?.message || String(err || "");
  } finally {
    ui.pricingLoading = false;
    scheduleRender();
  }
}

/**
 * The daemon stores the canonical schema (`defaultCacheMultiplier` + per-model
 * `inputPer1M / outputPer1M / cacheReadPer1M / cacheMultiplier`). Translate the card's
 * compact working copy before every PUT so a reload really reads back what was saved.
 */
const SERVER_FIELD = { input: "inputPer1M", output: "outputPer1M", cache: "cacheReadPer1M", ratio: "cacheMultiplier" };

function toServerPricing(patch) {
  const models = {};
  for (const [id, entry] of Object.entries(patch.models || {})) {
    const row = {};
    // Only the fields the user actually edited are submitted; an absent key keeps the old value.
    for (const [field, serverField] of Object.entries(SERVER_FIELD)) {
      if (Object.hasOwn(entry, field)) row[serverField] = entry[field];
    }
    if (Object.keys(row).length) models[id] = row;
  }
  return {
    ...(patch.defaultCacheRatio !== undefined && { defaultCacheMultiplier: patch.defaultCacheRatio }),
    ...(Object.keys(models).length && { models }),
  };
}

async function savePricing(patch) {
  const current = pricingConfig();
  const next = {
    defaultCacheRatio: patch.defaultCacheRatio ?? current.defaultCacheRatio,
    models: { ...current.models },
  };
  for (const [id, entry] of Object.entries(patch.models || {})) {
    next.models[id] = { ...(current.models[id] || {}), ...entry };
  }
  ui.pricing = next;
  scheduleRender();
  try {
    const data = await api("/api/pricing", { method: "PUT", body: toServerPricing(patch) });
    applyPayload(data);
    showToast("已保存定价");
  } catch (err) {
    ui.pricingError = err?.message || String(err || "");
    showError("", err);
  } finally {
    scheduleRender();
  }
}

async function saveUsageMode(mode) {
  if (!USAGE_MODES.includes(mode)) return;
  const previous = state?.settings?.usageMode;
  // Optimistic: the Observability KPI and this switch re-render in the same frame.
  if (state?.settings) state.settings.usageMode = mode;
  scheduleRender();
  const ok = await saveSettings({ usageMode: mode });
  if (!ok && state?.settings) {
    state.settings.usageMode = previous;
    scheduleRender();
  }
}

export async function handlePricingAction(action, target) {
  if (action === "pricing-default-ratio") {
    const value = num(target.dataset.value);
    if (value == null) return;
    await savePricing({ defaultCacheRatio: value });
    return;
  }
  if (action === "set-usage-mode") {
    await saveUsageMode(target.dataset.mode === "raw" ? "raw" : "effective");
  }
}

/** `change` handler for the default-ratio box and the per-model price cells. */
export async function handlePricingChange(el) {
  if (el.dataset.pricingDefault) {
    const value = num(el.value);
    if (value == null || value < 0) {
      el.value = String(pricingConfig().defaultCacheRatio);
      return;
    }
    await savePricing({ defaultCacheRatio: value });
    return;
  }
  const modelId = el.dataset.pricingModel;
  const field = el.dataset.pricingField;
  if (!modelId || !PRICE_FIELDS.includes(field)) return;
  const raw = el.value.trim();
  const value = raw === "" ? null : num(raw);
  if (raw !== "" && value == null) {
    el.value = "";
    return;
  }
  // `倍率` cleared means "inherit the global default" and must travel as an explicit JSON null;
  // a typed 0 is a real override and stays 0. Price cells still clear to an explicit 0.
  const nextValue = field === "ratio" ? value : value == null ? 0 : value;
  await savePricing({ models: { [modelId]: { [field]: nextValue } } });
}
