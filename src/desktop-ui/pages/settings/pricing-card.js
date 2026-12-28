import { engineIconSvg, iconSvg } from "../../core/icons.js";
import { bilingual, esc, num } from "../../core/formatting.js";
import { engineLabel, modelCatalog } from "../../core/model-catalog.js";
import { ui, state } from "../../core/ui-state.js";

/**
 * #25 / #36 / INTERACTIONS 模块 11 — 「观测与统计」, inserted at the top of 全局设置.
 *
 * Top switch: 总消耗统计口径 (`effective` / `raw`), persisted through `settings.usageMode`
 * and linked live to the Observability KPI. The ratio + model price table below stay fully
 * editable at 100% brightness for BOTH bases (hard rule, covered by a unit assertion).
 *
 * Three levels: 模型单价表 → CLI 列表 (solid dot = priced, hollow dot = unpriced) →
 * per-model row with exactly four inputs: 输入 / 输出 / 缓存 (per million tokens) and one
 * optional 倍率 that falls back to the global default when left empty.
 */
export const DEFAULT_CACHE_RATIO = 0.1;
export const RATIO_PRESETS = [0, 0.1, 0.25, 0.5];
export const PRICE_FIELDS = ["input", "output", "cache", "ratio"];
export const USAGE_MODES = ["effective", "raw"];

const L = bilingual;

/** Persisted `settings.usageMode`, normalized so old/garbage values fall back to the default. */
export function usageModeOf(settings) {
  return settings?.usageMode === "raw" ? "raw" : "effective";
}

/**
 * Normalize the daemon's canonical pricing payload (`defaultCacheMultiplier`, a `models`
 * array/object of `inputPer1M / outputPer1M / cacheReadPer1M / cacheMultiplier`) into the
 * compact shape this card renders. Legacy UI-shaped payloads are accepted too.
 */
export function normalizePricing(raw) {
  const models = {};
  const source = raw?.models;
  const readEntry = (entry) => {
    if (!entry || typeof entry !== "object") return {};
    return {
      input: num(entry.input ?? entry.inputPer1M),
      output: num(entry.output ?? entry.outputPer1M),
      cache: num(entry.cache ?? entry.cacheReadPer1M),
      ratio: num(entry.ratio ?? entry.cacheMultiplier),
    };
  };
  if (Array.isArray(source)) {
    for (const row of source) {
      const id = row?.modelId || row?.id;
      if (id) models[id] = readEntry(row);
    }
  } else if (source && typeof source === "object") {
    for (const [id, row] of Object.entries(source)) models[id] = readEntry(row);
  }
  const ratio = num(raw?.defaultCacheMultiplier ?? raw?.defaultCacheRatio);
  return { defaultCacheRatio: ratio == null ? DEFAULT_CACHE_RATIO : ratio, models };
}

export function pricingConfig() {
  // `GET /api/pricing` wins; until the daemon exposes it the settings snapshot is the fallback.
  return normalizePricing(ui.pricing || state?.settings?.pricing || {});
}

export function isPriced(entry) {
  return Boolean(entry) && PRICE_FIELDS.slice(0, 3).some((field) => num(entry[field]) != null);
}

function priceInput(modelId, field, value, placeholder) {
  return `<input class="input pricing-input" type="number" inputmode="decimal" min="0" step="0.0001"
    data-pricing-model="${esc(modelId)}" data-pricing-field="${field}" data-focus-key="pricing-${esc(modelId)}-${field}"
    value="${value == null ? "" : esc(value)}" placeholder="${esc(placeholder)}"
    aria-label="${esc(`${modelId} · ${field}`)}" />`;
}

function modelRow(model, entry, defaultRatio) {
  const input = num(entry?.input);
  const output = num(entry?.output);
  const cache = num(entry?.cache);
  const ratio = num(entry?.ratio);
  return `<div class="pricing-row" data-pricing-row="${esc(model.id)}">
    <span class="pricing-model truncate" title="${esc(model.id)}">${esc(model.name || model.modelName || model.id)}</span>
    ${priceInput(model.id, "input", input, L("输入", "Input"))}
    ${priceInput(model.id, "output", output, L("输出", "Output"))}
    ${priceInput(model.id, "cache", cache, L("缓存", "Cache"))}
    ${priceInput(model.id, "ratio", ratio, `${defaultRatio}x`)}
  </div>`;
}

function engineBlock(engineId, models, config) {
  const priced = models.some((model) => isPriced(config.models[model.id]));
  const open = Boolean(ui.pricingCliOpen?.[engineId]);
  return `<details class="pricing-cli" data-pricing-cli="${esc(engineId)}" ${open ? "open" : ""}>
    <summary class="pricing-cli-head">
      <span class="pricing-dot ${priced ? "on" : ""}"></span>
      ${engineIconSvg(engineId, 14)}
      <span class="truncate">${esc(engineLabel(engineId) || engineId)}</span>
      <span class="tag plain nums">${models.length}</span>
    </summary>
    <div class="pricing-head-row">
      <span></span>
      <span>${esc(L("输入", "Input"))}</span>
      <span>${esc(L("输出", "Output"))}</span>
      <span>${esc(L("缓存", "Cache"))}</span>
      <span>${esc(L("倍率", "Ratio"))}</span>
    </div>
    ${models.map((model) => modelRow(model, config.models[model.id], config.defaultCacheRatio)).join("")}
  </details>`;
}

function usageModeItem() {
  const mode = usageModeOf(state?.settings);
  const label = L("总消耗统计口径", "Total consumption basis");
  return `<div class="setting-item obs-mode-setting">
    <div class="setting-meta">
      <div class="setting-title-row">
        <span class="setting-title">${esc(label)}</span>
        <span class="tag green">${esc(L("实时联动观测页", "Live-linked to Observability"))}</span>
      </div>
      <div class="setting-desc">${esc(L(
        "默认按「有效总消耗」折算缓存倍率；切为「总消耗」则将每次缓存命中按 100% 计入，不影响下方倍率与模型单价配置。",
        "The default folds cache hits at the ratio; “Total” counts every cache read at 100%. The ratio and model price table below stay editable either way."
      ))}</div>
    </div>
    <div class="seg obs-usage-mode" role="group" aria-label="${esc(label)}">
      <button class="seg-btn ${mode === "effective" ? "active" : ""}" data-action="set-usage-mode" data-mode="effective" aria-pressed="${mode === "effective"}">${esc(L("有效总消耗（默认）", "Effective (default)"))}</button>
      <button class="seg-btn ${mode === "raw" ? "active" : ""}" data-action="set-usage-mode" data-mode="raw" aria-pressed="${mode === "raw"}">${esc(L("总消耗（含全额缓存）", "Total (full cache)"))}</button>
    </div>
  </div>`;
}

export function renderPricingCard() {
  const config = pricingConfig();
  const catalog = modelCatalog();
  const byEngine = new Map();
  for (const model of catalog) {
    const key = model.engine || "deepseek-harness";
    if (!byEngine.has(key)) byEngine.set(key, []);
    byEngine.get(key).push(model);
  }
  const engines = [...byEngine.keys()].sort((a, b) => (engineLabel(a) || a).localeCompare(engineLabel(b) || b));
  const tableOpen = Boolean(ui.pricingTableOpen);
  const loading = Boolean(ui.pricingLoading);
  const error = ui.pricingError || "";
  const ratio = config.defaultCacheRatio;

  return `<div id="settings-observability">
    <div class="section-head"><span class="section-title">${esc(L("观测与统计", "Observability & statistics"))}</span></div>
    <div class="settings-group" style="margin-top:9px">
      ${usageModeItem()}
      <div class="setting-item">
        <div class="setting-meta">
          <div class="setting-title">${esc(L("默认缓存命中倍率", "Default cache-hit ratio"))}</div>
          <div class="setting-desc">${esc(L(
            "未单独配置倍率的模型统一按此倍率折算缓存命中。",
            "Models without their own ratio fold cache hits at this ratio."
          ))}</div>
          ${error ? `<div class="field-hint" style="color:var(--red)">${esc(error)}</div>` : ""}
        </div>
        <div class="setting-number-controls">
          <div class="seg">
            ${RATIO_PRESETS.map((preset) => `<button class="seg-btn ${ratio === preset ? "active" : ""}"
              data-action="pricing-default-ratio" data-value="${preset}" aria-pressed="${ratio === preset}">${preset}x</button>`).join("")}
          </div>
          <input class="setting-number" type="number" inputmode="decimal" min="0" max="10" step="0.01"
            value="${ratio}" data-pricing-default="1" data-focus-key="pricing-default-ratio"
            aria-label="${esc(L("默认缓存命中倍率", "Default cache-hit ratio"))}" />
        </div>
      </div>
      <div class="setting-item column">
        <details class="pricing-table" data-pricing-table="1" ${tableOpen ? "open" : ""}>
          <summary class="pricing-table-head">
            ${iconSvg("chevronRight", 13)}
            <span>${esc(L("模型单价表", "Model price table"))}</span>
            ${loading ? `<span class="cli-spinner" style="margin-left:8px"></span>` : ""}
          </summary>
          ${engines.length
            ? engines.map((engineId) => engineBlock(engineId, byEngine.get(engineId), config)).join("")
            : `<div class="empty-state">${esc(L("暂无模型目录", "No model catalog yet"))}</div>`}
        </details>
      </div>
    </div>
  </div>`;
}
