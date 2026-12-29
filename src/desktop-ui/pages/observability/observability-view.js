import { panels } from "../../core/lazy-panels.js";
/**
 * #35 / INTERACTIONS 模块 10 — 观测 v2.1（紧凑口径 KPI + 喜鹊风三盒实时链路）.
 *
 * Four blocks only: time-range bar → 4 KPI → three-box live call chain → heatmap →
 * downstream engine consumption (one row per CLI) + the last 5 runs.
 * No line chart. The hub box shows the local loopback gateway address
 * (`127.0.0.1:<port>` only — never a LAN IP and never a credential); the sidebar and the
 * tray popover never show it.
 */

import { engineIconSvg, iconSvg } from "../../core/icons.js";
import { cachePercent, esc, fmtCompact, fmtDuration, fmtInt, fmtPct, num, roleName, statusTag } from "../../core/formatting.js";
import { engineLabel, modelById } from "../../core/model-catalog.js";
import { engineQuotaItems } from "../../core/quota-select.js";
import { accountRoleText, windowPercent } from "../../core/quota-widget.js";
import { isEn, t } from "../../core/translations.js";
import { state, ui } from "../../core/ui-state.js";
import { visibleClients } from "../upstreams/client-data.js";
import { clientAvatarMarkup } from "../upstreams/client-icons.js";
import { heatmapCells, rangeBounds, summarize, telemetryRange, usageModeOf, usageTokens, weekWindow } from "./obs-metrics.js";
import { pricingConfig } from "../settings/pricing-card.js";
import { jobStats, recentRunRows, runRow } from "./obs-runs.js";

const L = (zh, en) => (isEn() ? en : zh);

const RANGE_LABELS = {
  today: () => L("今天 (24h)", "Today (24h)"),
  "7d": () => L("7 天", "7 days"),
  "30d": () => L("30 天", "30 days"),
  all: () => L("全部", "All"),
  custom: () => L("自定义", "Custom"),
};

const CUSTOM_PRESETS = [
  ["yesterday", L("昨天", "Yesterday")],
  ["month", L("本月", "This month")],
  ["lastMonth", L("上个月", "Last month")],
  ["90d", L("90 天", "90 days")],
];

function money(value) {
  const n = num(value) ?? 0;
  if (!n) return "¥0.00";
  return `¥${n >= 100 ? n.toFixed(0) : n.toFixed(2)}`;
}

function rangeBar() {
  const seg = Object.keys(RANGE_LABELS)
    .map((key) => `<button class="seg-btn ${ui.obsRange === key ? "active" : ""}" data-action="obs-range" data-range="${key}">${esc(RANGE_LABELS[key]())}</button>`)
    .join("");
  const custom = ui.obsCustom || { from: "", to: "" };
  const calendar = ui.obsCalendarOpen
    ? `<div class="obs-calendar">
        <div class="obs-calendar-presets">
          ${CUSTOM_PRESETS.map(([key, label]) => `<button class="btn xs" data-action="obs-custom-preset" data-preset="${key}">${esc(label)}</button>`).join("")}
        </div>
        <div class="obs-calendar-inputs">
          <label class="field-label">${esc(L("起", "From"))}
            <input class="input mono" type="datetime-local" data-obs-field="from" value="${esc(custom.from || "")}" />
          </label>
          <label class="field-label">${esc(L("止", "To"))}
            <input class="input mono" type="datetime-local" data-obs-field="to" value="${esc(custom.to || "")}" />
          </label>
        </div>
      </div>`
    : "";
  const basis = usageModeOf(state?.settings);
  const ratio = pricingConfig().defaultCacheRatio;
  const badge = basis === "raw"
    ? L("当前口径：总消耗（含全额缓存）", "Basis: total (full cache)")
    : L(`当前口径：有效总消耗（缓存 × ${ratio}）`, `Basis: effective (cache × ${ratio})`);
  return `<div class="obs-range-bar">
    <div class="seg" role="tablist">${seg}</div>
    <div class="obs-range-actions">
      <button class="btn xs" data-action="obs-goto-pricing">${iconSvg("settings", 13)} ${esc(L("统计设置", "Statistics settings"))}</button>
      <span class="obs-mode-badge" title="${esc(badge)}">${esc(badge)}</span>
    </div>
    ${calendar}
  </div>`;
}

function kpiCards(summary, stats) {
  const mode = usageModeOf(state?.settings);
  const title = mode === "raw" ? L("总消耗", "Total consumption") : L("有效总消耗", "Effective consumption");
  const split = `${L("入", "In")} ${fmtCompact(summary.fresh)} · ${L("出", "Out")} ${fmtCompact(summary.output)} · ${L("缓", "Cache")} ${fmtCompact(summary.cached)}`;
  const requestSub = stats
    ? `${L("切备", "Fallbacks")} ${stats.switches == null ? "—" : fmtInt(stats.switches)} · ${L("报错", "Errors")} ${stats.errors == null ? "—" : fmtInt(stats.errors)}`
    : L("所选时间范围内", "inside the selected range");
  const cards = [
    {
      primary: true,
      label: title,
      value: fmtCompact(usageTokens(summary, mode)),
      sub: split,
    },
    [L("预估费用", "Estimated cost"), money(summary.cost), L("未定价模型按 0 计", "unpriced models count as 0")],
    [L("平均缓存命中率", "Avg cache hit rate"), summary.hitRate == null ? "—" : fmtPct(summary.hitRate), L("未上报缓存的请求不计入分母", "requests without cache data are excluded")],
    [L("请求数", "Requests"), fmtInt(summary.requests), requestSub],
  ];
  return `<div class="kpi-grid obs-kpi-grid">
    ${cards
      .map((card) => {
        if (!Array.isArray(card)) {
          return `<div class="kpi-card obs-kpi-primary">
            <span class="kpi-label">${esc(card.label)}</span>
            <span class="kpi-value">${esc(card.value)}</span>
            <span class="kpi-sub obs-kpi-split" title="${esc(card.sub)}">${card.sub.split(" · ").map(part => `<span>${esc(part)}</span>`).join(" · ")}</span>
          </div>`;
        }
        const [label, value, sub] = card;
        return `<div class="kpi-card">
          <span class="kpi-label">${esc(label)}</span>
          <span class="kpi-value">${esc(value)}</span>
          <span class="kpi-sub">${esc(sub)}</span>
        </div>`;
      })
      .join("")}
  </div>`;
}

function activeStrategyName() {
  const settings = state?.settings || {};
  const list = Array.isArray(settings.smartStrategies) ? settings.smartStrategies : [];
  const active = list.find((item) => item.id === settings.activeStrategyId);
  if (!active) return L("额度优先", "Quota first");
  return isEn() ? active.nameEn || active.name || active.id : active.name || active.nameEn || active.id;
}

function upstreamBox(summary) {
  const clients = visibleClients();
  const client = clients.find((item) => item.connected) || clients[0] || null;
  const queue = `${L("角色队列", "Role queues")} · ${roleName("oracle")} (${fmtInt(summary.roleRequests.oracle)}) / ${roleName("hephaestus")} (${fmtInt(summary.roleRequests.hephaestus)})`;
  return `<div class="obs-flow-box obs-flow-up">
    <span class="obs-flow-avatar">${client ? clientAvatarMarkup(client, 24) : iconSvg("user", 20)}</span>
    <div class="obs-flow-body">
      <div class="obs-flow-title">
        <span class="obs-live-dot ${client?.connected ? "on" : ""}"></span>
        <span class="truncate">${esc(client?.name || L("暂无上游", "No upstream"))}</span>
      </div>
      <div class="obs-flow-hint truncate" title="${esc(queue)}">${esc(queue)}</div>
    </div>
  </div>`;
}

/**
 * The running gateway's local loopback address (`127.0.0.1:<port>`), or "" when unknown.
 *
 * The daemon binds 127.0.0.1 only and projects `daemon.loopbackAddress`; anything that is not
 * a loopback literal is dropped, so a LAN IP can never reach the DOM.
 */
function gatewayAddress() {
  const daemon = state?.daemon || {};
  const declared = String(daemon.loopbackAddress || "").trim();
  if (/^127\.0\.0\.1:\d{1,5}$/.test(declared)) return declared;
  const port = num(daemon.port);
  if (port == null || port < 1 || port > 65535) return "";
  return `127.0.0.1:${port}`;
}

function hubBox() {
  const address = gatewayAddress();
  return `<div class="obs-flow-box obs-flow-hub">
    <span class="obs-hub-logo">A.</span>
    <span class="obs-hub-name">A.stand</span>
    ${address
      ? `<span class="obs-hub-addr" title="${esc(L("本地网关地址", "Local gateway address"))}">${esc(address)}</span>`
      : ""}
    <button class="obs-policy-pill" data-action="obs-goto-strategy" title="${esc(L("打开角色与队列的策略卡", "Open the strategy card in Roles & queues"))}">
      ${esc(activeStrategyName())} <span aria-hidden="true">›</span>
    </button>
  </div>`;
}

function latestPerf(engineId = "") {
  const rows = Array.isArray(state?.perf?.recent) ? state.perf.recent : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (!row) continue;
    if (!engineId || row.engine === engineId) return row;
  }
  return null;
}

function latestRow(rows, engineId) {
  let best = null;
  let bestTs = -Infinity;
  for (const row of rows) {
    if (row?.engine !== engineId) continue;
    const ts = Date.parse(row?.ts);
    if (!Number.isFinite(ts) || ts > bestTs) {
      best = row;
      bestTs = Number.isFinite(ts) ? ts : bestTs;
    }
  }
  return best;
}

function currentEngineId(summary) {
  const perf = latestPerf();
  if (perf?.engine) return perf.engine;
  if (summary.engines[0]?.engineId) return summary.engines[0].engineId;
  const queues = ["oracle", "hephaestus"].flatMap((role) => {
    const queue = state?.settings?.roles?.[role]?.queue;
    return Array.isArray(queue) ? queue : [];
  });
  for (const id of queues) {
    const model = modelById(id);
    if (model?.engine) return model.engine;
  }
  return "";
}

function quotaWindowLabel(win) {
  const mins = num(win?.windowDurationMins) ?? 0;
  if (mins === 300) return L("5h 窗口", "5h window");
  if (mins >= 10080) return L("周额度", "Weekly");
  const raw = String(win?.label || "").trim();
  if (raw) return raw;
  if (mins && mins % 60 === 0) return `${mins / 60}h`;
  return L("当前周期", "Window");
}

function quotaBars(quota) {
  const list = Array.isArray(quota?.windows) ? quota.windows : [];
  const windows = list
    .map((win) => ({ win, pct: windowPercent(win) }))
    .filter((entry) => entry.pct != null)
    .sort((a, b) => (num(b.win.windowDurationMins) ?? 0) - (num(a.win.windowDurationMins) ?? 0))
    .slice(0, 2)
    .sort((a, b) => (num(a.win.windowDurationMins) ?? 0) - (num(b.win.windowDurationMins) ?? 0));
  if (!windows.length) {
    return `<div class="obs-flow-hint">${esc(L("额度接口未上报", "Quota API not reported"))}</div>`;
  }
  return windows
    .map(({ win, pct }) => {
      const remaining = num(win?.remaining);
      const limit = num(win?.limit);
      const amount = remaining != null && limit != null && limit > 0
        ? `${fmtCompact(remaining)} / ${fmtCompact(limit)}`
        : fmtPct(pct, 0);
      const tone = pct <= 10 ? "danger" : pct <= 30 ? "warn" : "";
      return `<div class="obs-quota-row">
        <span class="obs-quota-label">${esc(quotaWindowLabel(win))}</span>
        <span class="obs-quota-value">${esc(amount)}</span>
        <span class="obs-quota-track"><span class="obs-quota-fill ${tone}" style="width:${pct.toFixed(1)}%"></span></span>
      </div>`;
    })
    .join("");
}

/**
 * #29 — the downstream box speaks the site-wide account language: 主 / 备1 / 备2 …
 *
 * A bare 「备」 is never rendered. The position comes from the shared account role helper
 * (backend role label → ordered account list); when even that is unknown, the engine's own
 * quota order (main first, then the backups) still yields a 主/备N slot.
 */
function accountTag(quota) {
  if (!quota || !quota.profileId || quota.profileId === "default") return L("主", "Main");
  const label = String(quota.accountLabel || "").trim();
  if (label && !label.includes("@")) return label.slice(0, 12);
  const role = accountRoleText(quota, label);
  if (role === "主") return L("主", "Main");
  if (/^备\d+$/.test(role)) return L(role, `B${role.slice(1)}`);
  const items = engineQuotaItems(quota.engineId);
  const index = items.findIndex((item) => item && item.profileId === quota.profileId);
  if (index > 0) return L(`备${index}`, `B${index}`);
  // Position unresolvable: the account is still not the main slot, so it keeps a numbered
  // backup label instead of collapsing into the old bare 「备」.
  return L("备1", "B1");
}

function resultSummary(perf) {
  if (!perf) return L("已就绪 · 等待下一次调用", "Ready · waiting for the next call");
  const first = num(perf.firstActivityMs) ?? num(perf.firstToolMs) ?? num(perf.firstEditMs);
  const label = perf.status === "completed"
    ? L("回答了这个请求", "Answered this request")
    : statusTag(perf.status).label;
  return first != null
    ? `${label} · ${fmtDuration(first)} ${L("首字", "first token")}`
    : `${label} · ${fmtDuration(perf.elapsedMs)}`;
}

function downstreamBox(summary, rows) {
  const engineId = currentEngineId(summary);
  if (!engineId) {
    return `<div class="obs-flow-box obs-flow-down obs-flow-empty">
      ${iconSvg("activity", 18)}
      <span>${esc(L("暂无调用 · 等待上游请求", "No calls yet · waiting for upstream"))}</span>
    </div>`;
  }
  const engine = state?.engines?.[engineId];
  const ready = engine ? engine.status === "ready" || (engine.installed && engine.loggedIn) : true;
  const quota = engineQuotaItems(engineId)[0] || null;
  const perf = latestPerf(engineId);
  const telemetry = latestRow(rows, engineId);
  const modelName = perf?.modelName || telemetry?.modelName || telemetry?.modelId || "";
  const account = accountTag(quota);
  return `<div class="obs-flow-box obs-flow-down">
    <div class="obs-flow-down-head">
      <div class="obs-flow-title">
        <span class="obs-live-dot ${ready ? "on" : ""}"></span>
        <span class="truncate" title="${esc(`${engineLabel(engineId) || engineId} (${account})`)}">${esc(`${engineLabel(engineId) || engineId} (${account})`)}</span>
      </div>
      ${modelName ? `<span class="tag plain mono obs-flow-model" title="${esc(modelName)}">${esc(modelName)}</span>` : ""}
    </div>
    ${quotaBars(quota)}
    <div class="obs-flow-hint">${esc(resultSummary(perf))}</div>
  </div>`;
}

function poolStrip() {
  const pool = state?.processPool;
  if (!pool) return "";
  const wm = pool.watermark || null;
  const level = !wm ? "off" : wm.level === "red" ? "red" : wm.level === "yellow" ? "yellow" : "green";
  const wmLabel = !wm ? t("obsWmOff") : t(`obsWm${level === "red" ? "Red" : level === "yellow" ? "Yellow" : "Green"}`);
  const freeGb = num(wm?.freeGb);
  const free = wm && freeGb != null ? ` ${t("obsWmFree", freeGb.toFixed(2))} (${wm.freePct}%)` : "";
  const parts = [t("obsPoolSlots", pool.total, pool.limit), t("obsPoolActive", pool.active), t("obsPoolHot", pool.hotSticky), t("obsPoolWarm", pool.warmRestorable), t("obsPoolCold", pool.coldDisposable)];
  if (pool.probes > 0) parts.push(t("obsPoolProbes", pool.probes));
  if (pool.ephemeralActive > 0) parts.push(t("obsPoolEphemeral", pool.ephemeralActive));
  const quarantined = pool.quarantined > 0
    ? `<span class="tag amber obs-pool-quarantined" title="${esc((pool.quarantinedPids || []).join(", "))}">${esc(t("obsPoolQuarantined", pool.quarantined))}</span>`
    : "";
  return `<div class="obs-pool-strip"><span class="obs-pool-meta obs-pool-wm"><span class="obs-wm-dot ${level}"></span>${esc(`${wmLabel}${free}`)}</span><span class="obs-pool-meta">${esc(parts.join(" · "))}</span>${quarantined}</div>`;
}

function chainBlock(summary, stats, rows) {
  const switches = stats?.switches == null ? "—" : fmtInt(stats.switches);
  const errors = stats?.errors == null ? "—" : fmtInt(stats.errors);
  const counts = `${fmtInt(summary.requests)} ${L("请求", "requests")} · ${switches} ${L("切备", "fallbacks")} · ${errors} ${L("错误", "errors")}`;
  const live = summary.requests
    ? L("实时 · 调度中枢正在路由", "Live · the hub is routing")
    : L("空闲 · 等待上游请求", "Idle · waiting for upstream");
  return `<div class="card obs-chain">
    <div class="card-head obs-chain-head">
      <span class="card-title">${esc(L("实时调用链路", "Live call chain"))}</span>
      <span class="obs-live-dot ${summary.requests ? "on" : ""}"></span>
      <span class="obs-chain-live">${esc(live)}</span>
      <span class="spacer"></span>
      <span class="obs-chain-count" title="${esc(counts)}">${esc(counts)}</span>
    </div>
    <div class="obs-flow">
      ${upstreamBox(summary)}
      <div class="obs-flow-link" aria-hidden="true"><span></span></div>
      ${hubBox()}
      <div class="obs-flow-link active" aria-hidden="true"><span></span></div>
      ${downstreamBox(summary, rows)}
    </div>
    ${poolStrip()}
  </div>`;
}

function dayKey(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function heatBlock(cells, mode) {
  const grid = cells.cells
    .map((cell) => cell.blank
      ? `<span class="obs-heat-cell blank" aria-hidden="true"></span>`
      : `<span class="obs-heat-cell l${cell.level}" data-day="${dayKey(cell.day)}" data-level="${cell.level}" title="${esc(`${new Date(cell.day).toLocaleDateString()} · ${mode === "cost" ? money(cell.value) : fmtCompact(cell.value)}`)}"></span>`)
    .join("");
  const months = cells.months
    .map((month) => `<span class="obs-heat-month" style="grid-column:${month.column + 1}">${esc(month.label)}</span>`)
    .join("");
  const cols = `grid-template-columns:repeat(${Math.max(1, cells.weeks)},minmax(0,1fr))`;
  return `<div class="card obs-heat">
    <div class="card-head">
      <span class="card-title">${esc(L("用量热力图", "Usage heatmap"))}</span>
      <span class="tag plain nums">${cells.weeks} ${esc(L("周", "weeks"))}</span>
      <div class="spacer"></div>
      <div class="seg" role="tablist">
        <button class="seg-btn ${mode === "tokens" ? "active" : ""}" data-action="obs-heat-mode" data-mode="tokens">Token</button>
        <button class="seg-btn ${mode === "cost" ? "active" : ""}" data-action="obs-heat-mode" data-mode="cost">${esc(L("费用", "Cost"))}</button>
      </div>
    </div>
    ${cells.cells.length
      ? `<div class="obs-heat-body">
           <div class="obs-heat-weekdays" aria-hidden="true">
             <span style="grid-row:1">${esc(L("一", "M"))}</span>
             <span style="grid-row:3">${esc(L("三", "W"))}</span>
             <span style="grid-row:5">${esc(L("五", "F"))}</span>
             <span style="grid-row:7">${esc(L("日", "S"))}</span>
           </div>
           <div class="obs-heat-main">
             <div class="obs-heat-months" style="${cols}">${months}</div>
             <div class="obs-heat-grid" style="${cols}">${grid}</div>
           </div>
         </div>
         <div class="obs-heat-legend">
           <span class="field-hint">${esc(cells.truncated ? L("已收紧至最近 12 个月", "Tightened to the last 12 months") : L("按天聚合 · 月份轴对齐", "Aggregated by day · aligned month axis"))}</span>
           <span class="spacer"></span>
           <span class="obs-heat-cell l0"></span><span class="obs-heat-cell l1"></span><span class="obs-heat-cell l2"></span><span class="obs-heat-cell l3"></span><span class="obs-heat-cell l4"></span>
         </div>`
      : `<div class="empty-state">${esc(t("noLogs"))}</div>`}
  </div>`;
}

function engineRows(summary) {
  if (!summary.engines.length) return `<div class="empty-state">${esc(t("noLogs"))}</div>`;
  return `<div class="obs-engine-list">
    ${summary.engines
      .map((engine) => {
        const reported = engine.usageReported !== false;
        const hit = engine.hitDen > 0 ? cachePercent((engine.hitNum / engine.hitDen) * 100) : null;
        const token = (value) => esc(reported ? fmtCompact(value) : "—");
        const right = reported
          ? `<span class="tag ${hit == null ? "plain" : "green"} nums">${esc(hit == null ? "—" : fmtPct(hit))}</span>`
          : `<span class="tag plain" title="${esc(L("上游未上报用量", "Usage not reported by upstream"))}">${esc(L("未上报", "Unreported"))}</span>`;
        return `<div class="obs-engine-row">
          <span class="obs-engine-name"><span class="obs-chain-icon">${engineIconSvg(engine.engineId, 18)}</span><span class="truncate">${esc(engineLabel(engine.engineId) || engine.engineId)}</span></span>
          <span class="obs-engine-metrics">
            <span><em>${esc(L("输入", "In"))}</em>${token(engine.input)}</span>
            <span><em>${esc(L("缓存", "Cache"))}</em>${token(engine.cached)}</span>
            <span><em>${esc(L("输出", "Out"))}</em>${token(engine.output)}</span>
            <span><em>${esc(L("请求数", "Req"))}</em>${esc(fmtInt(engine.requests))}</span>
          </span>
          <span class="obs-engine-right">
            <span class="nums">${esc(reported ? money(engine.cost) : "—")}</span>
            ${right}
          </span>
        </div>`;
      })
      .join("")}
  </div>`;
}

export function renderObservabilityPage() {
  const panel = panels.telemetry;
  if (!panel.data && !state?.telemetry || panel.error) return `<div class="content-inner"><div class="card pad empty-state">${esc(panel.error || t("loading"))}${panel.error ? `<button class="btn xs" data-action="retry-lazy-panel">${esc(L("重试", "Retry"))}</button>` : ""}</div></div>`;
  const tel = state?.telemetry || {};
  const config = pricingConfig();
  const bounds = rangeBounds(ui.obsRange, ui.obsCustom);
  // Wider ranges read the daemon's daily index; custom boundaries are sliced from recent turns.
  const rangeData = telemetryRange(tel, bounds, ui.obsRange);
  const rows = rangeData.rows;
  const summary = summarize(rows, config);
  const stats = jobStats(bounds);
  const heatMode = ui.obsHeatMode === "cost" ? "cost" : "tokens";
  // #35 — exactly 50 Monday-aligned week columns.
  const heatWindow = weekWindow(Date.now(), 50);
  const heatRows = telemetryRange(tel, heatWindow, "all").rows;
  const cells = heatmapCells(heatRows, heatWindow, heatMode, config);
  const allRuns = recentRunRows();
  const runsExpanded = Boolean(ui.obsRunsExpanded);
  const runs = runsExpanded ? allRuns : allRuns.slice(0, 5);
  const limited = !(Array.isArray(tel.byDay) && tel.byDay.length);

  return `<div class="content-inner obs-page">
    ${rangeBar()}
    ${rangeData.boundaryWholeDay
      ? `<div class="field-hint obs-boundary-hint">${esc(L("边界日按整日汇总", "Boundary days are aggregated by whole day"))}</div>`
      : ""}
    ${kpiCards(summary, stats)}

    ${chainBlock(summary, stats, rows)}
    ${heatBlock(cells, heatMode)}

    <div class="card">
      <div class="card-head">
        <span class="card-title">${esc(L("下游引擎消耗", "Downstream engine consumption"))}</span>
        <span class="tag plain nums">${summary.engines.length}</span>
      </div>
      ${engineRows(summary)}
      ${limited ? `<div class="field-hint" style="padding:8px 12px">${esc(L("当前仅汇总最近 30 轮调用记录，更早的历史需后端按天索引补齐。", "Only the latest 30 turns are summarised; older history needs the daemon's daily index."))}</div>` : ""}
    </div>

    <div class="card obs-runs-card">
      <div class="card-head">
        <span class="card-title">${esc(L("近期运行记录", "Recent runs"))}</span>
        <span class="tag plain nums">${allRuns.length}</span>
        <div class="spacer"></div>
        <button class="btn xs danger" data-action="clear-logs">${iconSvg("trash")} ${esc(t("clearLogs"))}</button>
      </div>
      ${allRuns.length
        ? `<div class="obs-run-head6" aria-hidden="true">
            <span>${esc(t("colRole"))}</span>
            <span>${esc(t("colModel"))}</span>
            <span>${esc(t("obsEngineAccount"))}</span>
            <span class="obs-run-right">${esc(t("colDuration"))}</span>
            <span class="obs-run-right">${esc(t("colTime"))}</span>
            <span class="obs-run-right">${esc(t("colStatus"))}</span>
          </div>
          <div class="obs-run-list${runsExpanded ? " obs-runs-scroll" : ""}">${runs.map((row) => runRow(row, ui.obsRunOpen === row.id)).join("")}</div>
          ${allRuns.length > 5
            ? `<button class="obs-runs-toggle" data-action="obs-toggle-runs" aria-expanded="${runsExpanded}">
                <span>${esc(runsExpanded ? t("obsRunsCollapse") : t("obsRunsExpandMore"))}</span>
                <span class="obs-runs-chevron${runsExpanded ? " open" : ""}">${iconSvg("chevron", 14)}</span>
              </button>`
            : ""}`
        : `<div class="empty-state">${esc(t("noPerf"))}</div>`}
    </div>
  </div>`;
}
