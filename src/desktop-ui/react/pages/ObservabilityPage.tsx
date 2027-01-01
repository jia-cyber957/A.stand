import { useEffect, useState } from "react";
import { state as legacyState, ui } from "../../core/ui-state.js";
import { isEn, t } from "../../core/translations.js";
import * as fmtMod from "../../core/formatting.js";
import { loadVisiblePanel, panels } from "../../core/lazy-panels.js";
import { customPreset, rangeBounds, summarize, telemetryRange, usageTokens } from "../../pages/observability/obs-metrics.js";
import { jobStats } from "../../pages/observability/obs-runs.js";
import { pricingConfig, usageModeOf } from "../../pages/settings/pricing-card.js";

import { loadPricing } from "../../pages/settings/pricing-actions.js";
import { Icon } from "../components/Icon";
import { notifyStore, setPage, useStoreSnapshot } from "../store";
import type { UiModal } from "../types";
import { LiveChain } from "./observability/LiveChain";
import { Heatmap } from "./observability/Heatmap";
import { EngineConsumption, RecentRuns } from "./observability/RecentRuns";

const fmt: any = fmtMod;
const L = (zh: string, en: string) => (isEn() ? en : zh);

function money(value: unknown): string {
  const n = fmt.num(value) ?? 0;
  if (!n) return "¥0.00";
  return `¥${n >= 100 ? n.toFixed(0) : n.toFixed(2)}`;
}

function scrollSoon(selector: string) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.querySelector(selector)?.scrollIntoView({ block: "start", behavior: "auto" });
  }));
}

const RANGE_OPTIONS = [
  { value: "today", zh: "今天 (24h)", en: "Today (24h)" },
  { value: "7d", zh: "7 天", en: "7 days" },
  { value: "30d", zh: "30 天", en: "30 days" },
  { value: "all", zh: "全部", en: "All" },
  { value: "custom", zh: "自定义", en: "Custom" },
] as const;

const CUSTOM_PRESETS = [
  { key: "yesterday", zh: "昨天", en: "Yesterday" },
  { key: "month", zh: "本月", en: "This month" },
  { key: "lastMonth", zh: "上月", en: "Last month" },
  { key: "90d", zh: "近90天", en: "Last 90 days" },
] as const;

export default function ObservabilityPage() {
  useStoreSnapshot();
  const panel = panels.telemetry;
  const [range, setRange] = useState<string>(ui.obsRange || "today");
  const [custom, setCustom] = useState<{ from: string; to: string }>(ui.obsCustom || { from: "", to: "" });

  useEffect(() => {
    if (!panel.data && !legacyState?.telemetry) void loadVisiblePanel("observability");
  }, []);

  const retryPanel = () => {
    void loadVisiblePanel("observability", true);
    notifyStore();
  };

  if ((!panel.data && !legacyState?.telemetry) || panel.error) {
    const failed = Boolean(panel.error);
    return (
      <div className="content-inner obs-page">
        <div className="card pad empty-state" data-obs-state={failed ? "error" : "loading"}>
          {failed ? (
            <>
              <div style={{ color: "var(--red)", marginBottom: 12 }}>{panel.error}</div>
              <button type="button" className="btn xs" data-action="retry-lazy-panel" onClick={(e) => { e.stopPropagation(); retryPanel(); }}>
                <Icon name="refresh" size={13} /> {L("重试", "Retry")}
              </button>
            </>
          ) : (
            <>
              <div className="cli-spinner" style={{ margin: "0 auto 12px", width: 22, height: 22 }} />
              <div>{t("loading")}</div>
            </>
          )}
        </div>
      </div>
    );
  }

  const st = legacyState || {};
  const tel = st.telemetry || {};
  const config = pricingConfig();
  const bounds = rangeBounds(range, custom);
  const rangeData = telemetryRange(tel, bounds, range);
  const summary = summarize(rangeData.rows, config);
  const stats = jobStats(bounds);
  const basis = usageModeOf(st.settings);
  const ratio = config.defaultCacheRatio;
  const badge = basis === "raw"
    ? L("当前口径：总消耗（含全额缓存）", "Basis: total (full cache)")
    : L(`当前口径：有效总消耗（缓存 × ${ratio}）`, `Basis: effective (cache × ${ratio})`);
  const requestSub = stats
    ? `${L("切备", "Fallbacks")} ${stats.switches == null ? "—" : fmt.fmtInt(stats.switches)} · ${L("报错", "Errors")} ${stats.errors == null ? "—" : fmt.fmtInt(stats.errors)}`
    : L("所选时间范围内", "inside the selected range");
  const limited = !(Array.isArray(tel.byDay) && tel.byDay.length);

  const chooseRange = (next: string) => {
    setRange(next);
    ui.obsRange = next;
    ui.obsCalendarOpen = next === "custom";
  };
  const choosePreset = (key: string) => {
    const next = customPreset(key);
    setCustom(next);
    ui.obsCustom = next;
    ui.obsRange = "custom";
    ui.obsCalendarOpen = true;
    setRange("custom");
  };
  const changeCustom = (field: "from" | "to", value: string) => {
    const next = { ...custom, [field]: value };
    setCustom(next);
    ui.obsCustom = next;
    ui.obsRange = "custom";
    if (range !== "custom") setRange("custom");
  };
  const gotoStatsSettings = () => {
    setPage("settings");
    void loadPricing();
    try { window.history.replaceState(null, "", "#settings-observability"); } catch { /* ignore */ }
    scrollSoon("#settings-observability");
  };

  return (
    <div className="content-inner obs-page" data-obs-node="observability">
        <div className="obs-range-bar">
          <div className="seg" role="tablist">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`seg-btn${range === opt.value ? " active" : ""}`}
                data-action="obs-range"
                data-range={opt.value}
                aria-pressed={range === opt.value}
                onClick={(e) => { e.stopPropagation(); chooseRange(opt.value); }}
              >
                {L(opt.zh, opt.en)}
              </button>
            ))}
          </div>
          <div className="obs-range-actions">
            <button type="button" className="btn xs" data-action="obs-goto-pricing" onClick={(e) => { e.stopPropagation(); gotoStatsSettings(); }}>
              <Icon name="settings" size={13} /> {L("统计设置", "Statistics settings")}
            </button>
            <span className="obs-mode-badge" title={badge}>{badge}</span>
          </div>
          {range === "custom" ? (
            <div className="obs-calendar">
              <div className="obs-calendar-presets">
                {CUSTOM_PRESETS.map((p) => (
                  <button key={p.key} type="button" className="btn xs" data-preset={p.key} onClick={() => choosePreset(p.key)}>{L(p.zh, p.en)}</button>
                ))}
              </div>
              <div className="obs-calendar-inputs">
                <label className="field-label">{L("起", "From")}
                  <input className="input mono" type="datetime-local" data-custom-field="from" value={custom.from || ""} onChange={(e) => changeCustom("from", e.target.value)} />
                </label>
                <label className="field-label">{L("止", "To")}
                  <input className="input mono" type="datetime-local" data-custom-field="to" value={custom.to || ""} onChange={(e) => changeCustom("to", e.target.value)} />
                </label>
              </div>
            </div>
          ) : null}
        </div>

        {rangeData.boundaryWholeDay ? (
          <div className="field-hint obs-boundary-hint">{L("边界日按整日汇总", "Boundary days are aggregated by whole day")}</div>
        ) : null}

        <section className="kpi-grid obs-kpi-grid" data-obs-block="kpi">
          <div className="kpi-card obs-kpi-primary">
            <span className="kpi-label">{basis === "raw" ? L("总消耗", "Total consumption") : L("有效总消耗", "Effective consumption")}</span>
            <span className="kpi-value">{fmt.fmtCompact(usageTokens(summary, basis))}</span>
            <span className="kpi-sub obs-kpi-split">
              <span>{L("入", "In")} {fmt.fmtCompact(summary.fresh)}</span>
              <span>{L("出", "Out")} {fmt.fmtCompact(summary.output)}</span>
              <span>{L("缓", "Cache")} {fmt.fmtCompact(summary.cached)}</span>
            </span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">{L("预估费用", "Estimated cost")}</span>
            <span className="kpi-value">{money(summary.cost)}</span>
            <span className="kpi-sub">{L("未定价模型按 0 计", "unpriced models count as 0")}</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">{L("平均缓存命中率", "Avg cache hit rate")}</span>
            <span className="kpi-value">{summary.hitRate == null ? "—" : fmt.fmtPct(summary.hitRate)}</span>
            <span className="kpi-sub">{L("未上报缓存的请求不计入分母", "requests without cache data are excluded")}</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">{L("请求数", "Requests")}</span>
            <span className="kpi-value">{fmt.fmtInt(summary.requests)}</span>
            <span className="kpi-sub">{requestSub}</span>
          </div>
        </section>

        <LiveChain summary={summary} stats={stats} rows={rangeData.rows} />
        <Heatmap config={config} />
        <EngineConsumption engines={summary.engines} limited={limited} />
        <RecentRuns />
    </div>
  );
}

export function PageModals({ modal }: { modal: UiModal }) {
  void modal;
  return null;
}
