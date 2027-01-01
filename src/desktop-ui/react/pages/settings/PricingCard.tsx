import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import {
  state, ui, saveSettings, bilingual, engineLabel, modelCatalog, num,
  pricingConfig, isPriced, loadPricing, savePricingPatch, notifyStore, RATIO_PRESETS, PRICE_FIELDS,
} from "./settings-headless";
import type { PriceField } from "./settings-headless";

const FIELD_LABELS: Record<PriceField, [string, string]> = {
  input: ["输入", "Input"],
  output: ["输出", "Output"],
  cache: ["缓存", "Cache"],
  ratio: ["倍率", "Ratio"],
};

function PriceCell({ modelId, field, value, placeholder }: { modelId: string; field: PriceField; value: number | null; placeholder: string }) {
  const initial = value == null ? "" : String(value);
  const [draft, setDraft] = useState(initial);
  const lastCommitRef = useRef<{ val: string; at: number }>({ val: initial, at: 0 });

  useEffect(() => { setDraft(initial); }, [initial]);

  const commit = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed === initial) return;
    const now = Date.now();
    if (lastCommitRef.current.val === trimmed && now - lastCommitRef.current.at < 400) return;
    lastCommitRef.current = { val: trimmed, at: now };

    const parsed = trimmed === "" ? null : num(trimmed);
    if (trimmed !== "" && (parsed == null || parsed < 0)) {
      setDraft(initial);
      return;
    }
    const nextValue = field === "ratio" ? parsed : (parsed == null ? 0 : parsed);
    void savePricingPatch({ models: { [modelId]: { [field]: nextValue } } });
  };

  return (
    <input
      className="input pricing-input"
      type="number"
      inputMode="decimal"
      min={0}
      step="0.0001"
      placeholder={placeholder}
      aria-label={`${modelId} · ${field}`}
      data-price-model={modelId}
      data-price-field={field}
      disabled={false}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={(e) => commit(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
    />
  );
}

export function PricingCard() {
  const ratioRef = useRef<HTMLInputElement | null>(null);
  const tableRef = useRef<HTMLDetailsElement | null>(null);

  useLayoutEffect(() => {
    if (tableRef.current && ui.pricingTableOpen) tableRef.current.open = true;
  }, []);

  // Auto-load `GET /api/pricing` on mount.
  useEffect(() => {
    void Promise.resolve(loadPricing()).finally(() => notifyStore());
  }, []);

  const config = pricingConfig();
  const defaultRatio = Number.isFinite(config.defaultCacheRatio) ? config.defaultCacheRatio : 0.1;
  const mode = state?.settings?.usageMode === "raw" ? "raw" : "effective";
  const catalog = modelCatalog();
  const loading = Boolean(ui.pricingLoading);
  const error = ui.pricingError || "";

  const byEngine = new Map<string, any[]>();
  for (const model of catalog) {
    const key = model.engine || "deepseek-harness";
    if (!byEngine.has(key)) byEngine.set(key, []);
    byEngine.get(key)!.push(model);
  }
  const engines = [...byEngine.keys()].sort((a, b) => (engineLabel(a) || a).localeCompare(engineLabel(b) || b));

  const saveRatioInput = (raw: string) => {
    const parsed = Number(raw);
    if (!raw.trim() || !Number.isFinite(parsed) || parsed < 0) {
      if (ratioRef.current) ratioRef.current.value = String(defaultRatio);
      return;
    }
    if (parsed !== defaultRatio) void savePricingPatch({ defaultCacheRatio: parsed });
  };

  return (
    <div id="settings-observability">
      <div className="section-head"><span className="section-title">{bilingual("观测与统计", "Observability & statistics")}</span></div>
      <div className="settings-group" style={{ marginTop: 9 }}>
        <div className="setting-item obs-mode-setting" data-usage-mode-row="1">
          <div className="setting-meta">
            <div className="setting-title-row">
              <span className="setting-title">{bilingual("总消耗统计口径", "Total consumption basis")}</span>
              <span className="tag green">{bilingual("实时联动观测页", "Live-linked to Observability")}</span>
            </div>
            <div className="setting-desc">
              {bilingual(
                "默认按「有效总消耗」折算缓存倍率；切为「总消耗」则将每次缓存命中按 100% 计入，不影响下方倍率与模型单价配置。",
                "The default folds cache hits at the ratio; “Total” counts every cache read at 100%. The ratio and model price table below stay editable either way.",
              )}
            </div>
          </div>
          <div className="seg obs-usage-mode" role="group" aria-label={bilingual("总消耗统计口径", "Total consumption basis")}>
            <button
              type="button"
              className={`seg-btn ${mode === "effective" ? "active" : ""}`}
              data-usage-mode="effective"
              aria-pressed={mode === "effective"}
              onClick={() => {
                if (state?.settings) state.settings.usageMode = "effective";
                notifyStore();
                void Promise.resolve(saveSettings({ usageMode: "effective" })).then(() => notifyStore());
              }}
            >
              {bilingual("有效总消耗（默认）", "Effective (default)")}
            </button>
            <button
              type="button"
              className={`seg-btn ${mode === "raw" ? "active" : ""}`}
              data-usage-mode="raw"
              aria-pressed={mode === "raw"}
              onClick={() => {
                if (state?.settings) state.settings.usageMode = "raw";
                notifyStore();
                void Promise.resolve(saveSettings({ usageMode: "raw" })).then(() => notifyStore());
              }}
            >
              {bilingual("总消耗（含全额缓存）", "Total (full cache)")}
            </button>
          </div>
        </div>

        <div className="setting-item" data-cache-multiplier-row="1">
          <div className="setting-meta">
            <div className="setting-title">{bilingual("默认缓存命中倍率", "Default cache-hit ratio")}</div>
            <div className="setting-desc">{bilingual("未单独配置倍率的模型统一按此倍率折算缓存命中。", "Models without their own ratio fold cache hits at this ratio.")}</div>
            {error ? <div className="field-hint" style={{ color: "var(--red)" }}>{error}</div> : null}
          </div>
          <div className="setting-number-controls">
            <div className="seg" role="group" aria-label={bilingual("默认缓存命中倍率", "Default cache-hit ratio")}>
              {RATIO_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`seg-btn ${defaultRatio === preset ? "active" : ""}`}
                  data-ratio-preset={preset}
                  aria-pressed={defaultRatio === preset}
                  onClick={() => { if (ratioRef.current) ratioRef.current.value = String(preset); void savePricingPatch({ defaultCacheRatio: preset }); }}
                >
                  {preset}x
                </button>
              ))}
            </div>
            <input
              ref={ratioRef}
              className="setting-number"
              type="number"
              inputMode="decimal"
              min={0}
              max={10}
              step="0.01"
              defaultValue={defaultRatio}
              key={`ratio:${defaultRatio}`}
              data-pricing-default-input="1"
              aria-label={bilingual("默认缓存命中倍率", "Default cache-hit ratio")}
              onBlur={(e) => saveRatioInput(e.currentTarget.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); } }}
            />
          </div>
        </div>

        <div className="setting-item column">
          <details
            ref={tableRef}
            className="pricing-table"
            data-pricing-table="1"
            onToggle={(e) => { ui.pricingTableOpen = e.currentTarget.open; }}
          >
            <summary className="pricing-table-head">
              <Icon name="chevronRight" size={13} />
              <span>{bilingual("模型单价表", "Model price table")}</span>
              {loading ? <span className="cli-spinner" style={{ marginLeft: 8 }} /> : null}
            </summary>
            {error && !engines.length ? (
              <div className="empty-state" style={{ padding: 12 }}>
                <div style={{ color: "var(--red)", marginBottom: 8 }}>{error}</div>
                <button type="button" className="btn xs" onClick={() => void loadPricing()}>{bilingual("重试", "Retry")}</button>
              </div>
            ) : engines.length ? (
              engines.map((engineId) => {
                const models = byEngine.get(engineId) || [];
                const priced = models.some((m) => isPriced(config.models[m.id]));
                return (
                  <details key={engineId} className="pricing-cli" data-pricing-cli={engineId}>
                    <summary className="pricing-cli-head">
                      <span className={`pricing-dot ${priced ? "on" : ""}`} />
                      <Icon engine={engineId} size={14} />
                      <span className="truncate">{engineLabel(engineId) || engineId}</span>
                      <span className="tag plain nums">{models.length}</span>
                    </summary>
                    <div className="pricing-head-row">
                      <span />
                      <span>{bilingual("输入", "Input")}</span>
                      <span>{bilingual("输出", "Output")}</span>
                      <span>{bilingual("缓存", "Cache")}</span>
                      <span>{bilingual("倍率", "Ratio")}</span>
                    </div>
                    {models.map((model) => {
                      const entry = config.models[model.id];
                      return (
                        <div className="pricing-row" key={model.id} data-pricing-row={model.id} data-mode={mode}>
                          <span className="pricing-model truncate" title={model.id}>{model.name || model.modelName || model.id}</span>
                          {PRICE_FIELDS.map((field) => (
                            <PriceCell
                              key={field}
                              modelId={model.id}
                              field={field}
                              value={num(entry?.[field])}
                              placeholder={field === "ratio" ? `${defaultRatio}x` : bilingual(...FIELD_LABELS[field])}
                            />
                          ))}
                        </div>
                      );
                    })}
                  </details>
                );
              })
            ) : (
              <div className="empty-state">{loading ? bilingual("正在加载单价…", "Loading prices…") : bilingual("暂无模型目录", "No model catalog yet")}</div>
            )}
          </details>
        </div>
      </div>
    </div>
  );
}
