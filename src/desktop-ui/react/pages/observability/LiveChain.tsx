import { state as legacyState } from "../../../core/ui-state.js";
import { isEn, t } from "../../../core/translations.js";
import * as fmtMod from "../../../core/formatting.js";
import * as qwMod from "../../../core/quota-widget.js";
import * as mcMod from "../../../core/model-catalog.js";
import * as qsMod from "../../../core/quota-select.js";
const engineQuotaItems: (eid: string) => any[] = (qsMod as any).engineQuotaItems;
import { visibleClients } from "../../../pages/upstreams/client-data.js";
import { Icon } from "../../components/Icon";
import { setPage, useStoreSnapshot } from "../../store";

const fmt: any = fmtMod;
const qw: any = qwMod;
const mc: any = mcMod;
const L = (zh: string, en: string) => (isEn() ? en : zh);

/** Strictly loopback `127.0.0.1:<port>` or empty — never a LAN IP or hostname. */
export function gatewayAddress(): string {
  const daemon = legacyState?.daemon || {};
  const declared = String(daemon.loopbackAddress || "").trim();
  if (/^127\.0\.0\.1:\d{1,5}$/.test(declared)) return declared;
  const port = Number(daemon.port);
  if (!Number.isFinite(port) || port < 1 || port > 65535) return "";
  return `127.0.0.1:${port}`;
}

function activeStrategyName(): string {
  const settings = legacyState?.settings || {};
  const list = Array.isArray(settings.smartStrategies) ? settings.smartStrategies : [];
  const active = list.find((item: any) => item.id === settings.activeStrategyId);
  if (!active) return L("额度优先", "Quota first");
  return L(active.name || active.nameEn || active.id, active.nameEn || active.name || active.id);
}

function latestPerf(engineId = "") {
  const rows = Array.isArray(legacyState?.perf?.recent) ? legacyState!.perf.recent : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (!row) continue;
    if (!engineId || row.engine === engineId) return row;
  }
  return null;
}

function latestRow(rows: any[], engineId: string) {
  let best: any = null;
  let bestTs = -Infinity;
  for (const row of rows || []) {
    if (row?.engine !== engineId) continue;
    const ts = Date.parse(row?.ts);
    if (!Number.isFinite(ts) || ts > bestTs) {
      best = row;
      bestTs = Number.isFinite(ts) ? ts : bestTs;
    }
  }
  return best;
}

function currentEngineId(summary: any): string {
  const perf = latestPerf();
  if (perf?.engine) return perf.engine;
  if (summary.engines?.[0]?.engineId) return summary.engines[0].engineId;
  for (const role of ["oracle", "hephaestus"]) {
    const queue = legacyState?.settings?.roles?.[role]?.queue;
    if (!Array.isArray(queue)) continue;
    for (const id of queue) {
      const model = mc.modelById(id);
      if (model?.engine) return model.engine;
    }
  }
  return "";
}

function quotaWindowLabel(win: any): string {
  const mins = Number(win?.windowDurationMins) || 0;
  if (mins === 300) return L("5h 窗口", "5h window");
  if (mins >= 10080) return L("周额度", "Weekly");
  const raw = String(win?.label || "").trim();
  if (raw) return raw;
  if (mins && mins % 60 === 0) return `${mins / 60}h`;
  return L("当前周期", "Window");
}

function QuotaBars({ quota }: { quota: any }) {
  const list = Array.isArray(quota?.windows) ? quota.windows : [];
  const windows = list
    .map((win: any) => ({ win, pct: qw.windowPercent(win) }))
    .filter((entry: any) => entry.pct != null)
    .sort((a: any, b: any) => (Number(b.win.windowDurationMins) || 0) - (Number(a.win.windowDurationMins) || 0))
    .slice(0, 2)
    .sort((a: any, b: any) => (Number(a.win.windowDurationMins) || 0) - (Number(b.win.windowDurationMins) || 0));
  if (!windows.length) return <div className="obs-flow-hint">{L("额度接口未上报", "Quota API not reported")}</div>;
  return (
    <>
      {windows.map(({ win, pct }: any) => {
        const remaining = Number(win?.remaining);
        const limit = Number(win?.limit);
        const amount = win?.remaining != null && win?.limit != null && limit > 0
          ? `${fmt.fmtCompact(remaining)} / ${fmt.fmtCompact(limit)}`
          : fmt.fmtPct(pct, 0);
        const tone = pct <= 10 ? "danger" : pct <= 30 ? "warn" : "";
        return (
          <div className="obs-quota-row" key={`${win.label || win.windowDurationMins}`}>
            <span className="obs-quota-label">{quotaWindowLabel(win)}</span>
            <span className="obs-quota-value">{amount}</span>
            <span className="obs-quota-track"><span className={`obs-quota-fill ${tone}`.trim()} style={{ width: `${Number(pct).toFixed(1)}%` }} /></span>
          </div>
        );
      })}
    </>
  );
}

function accountTag(quota: any): string {
  if (!quota || !quota.profileId || quota.profileId === "default") return L("主", "Main");
  const label = String(quota.accountLabel || "").trim();
  if (label && !label.includes("@")) return label.slice(0, 12);
  const role = qw.accountRoleText(quota, label);
  if (role === "主") return L("主", "Main");
  if (/^备\d+$/.test(role)) return L(role, `B${role.slice(1)}`);
  const items = engineQuotaItems(quota.engineId);
  const index = items.findIndex((item) => item && item.profileId === quota.profileId);
  if (index > 0) return L(`备${index}`, `B${index}`);
  return L("备1", "B1");
}

function resultSummary(perf: any): string {
  if (!perf) return L("已就绪 · 等待下一次调用", "Ready · waiting for the next call");
  const first = fmt.num(perf.firstActivityMs) ?? fmt.num(perf.firstToolMs) ?? fmt.num(perf.firstEditMs);
  const label = perf.status === "completed" ? L("回答了这个请求", "Answered this request") : fmt.statusTag(perf.status).label;
  return first != null ? `${label} · ${fmt.fmtDuration(first)} ${L("首字", "first token")}` : `${label} · ${fmt.fmtDuration(perf.elapsedMs)}`;
}

function scrollSoon(selector: string) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.querySelector(selector)?.scrollIntoView({ block: "start", behavior: "auto" });
  }));
}

function PoolStrip() {
  const pool = legacyState?.processPool;
  if (!pool) return null;
  const wm = pool.watermark || null;
  const level = !wm ? "off" : wm.level === "red" ? "red" : wm.level === "yellow" ? "yellow" : "green";
  const wmLabel = !wm ? t("obsWmOff") : t(`obsWm${level === "red" ? "Red" : level === "yellow" ? "Yellow" : "Green"}`);
  const freeGb = Number(wm?.freeGb);
  const free = wm && Number.isFinite(freeGb) ? ` ${t("obsWmFree", freeGb.toFixed(2))} (${wm.freePct}%)` : "";
  const parts = [t("obsPoolSlots", pool.total, pool.limit), t("obsPoolActive", pool.active), t("obsPoolHot", pool.hotSticky), t("obsPoolWarm", pool.warmRestorable), t("obsPoolCold", pool.coldDisposable)];
  if (pool.probes > 0) parts.push(t("obsPoolProbes", pool.probes));
  if (pool.ephemeralActive > 0) parts.push(t("obsPoolEphemeral", pool.ephemeralActive));
  return (
    <div className="obs-pool-strip">
      <span className="obs-pool-meta obs-pool-wm"><span className={`obs-wm-dot ${level}`} />{`${wmLabel}${free}`}</span>
      <span className="obs-pool-meta">{parts.join(" · ")}</span>
      {pool.quarantined > 0 ? (
        <span className="tag amber obs-pool-quarantined" title={(pool.quarantinedPids || []).join(", ")}>{t("obsPoolQuarantined", pool.quarantined)}</span>
      ) : null}
    </div>
  );
}

export function LiveChain({ summary, stats, rows }: { summary: any; stats: any; rows: any[] }) {
  useStoreSnapshot();
  const clients = visibleClients();
  const client = clients.find((item: any) => item.connected) || clients[0] || null;
  const queueHint = `${L("角色队列", "Role queues")} · ${fmt.roleName("oracle")} (${fmt.fmtInt(summary.roleRequests?.oracle)}) / ${fmt.roleName("hephaestus")} (${fmt.fmtInt(summary.roleRequests?.hephaestus)})`;
  const address = gatewayAddress();
  const engineId = currentEngineId(summary);
  const engine = engineId ? legacyState?.engines?.[engineId] : null;
  const ready = engine ? engine.status === "ready" || (engine.installed && engine.loggedIn) : true;
  const quota = engineId ? (engineQuotaItems(engineId)[0] || null) : null;
  const perf = engineId ? latestPerf(engineId) : null;
  const telemetry = engineId ? latestRow(rows, engineId) : null;
  const modelName = perf?.modelName || telemetry?.modelName || telemetry?.modelId || "";
  const account = accountTag(quota);
  const switches = stats?.switches == null ? "—" : fmt.fmtInt(stats.switches);
  const errors = stats?.errors == null ? "—" : fmt.fmtInt(stats.errors);
  const counts = `${fmt.fmtInt(summary.requests)} ${L("请求", "requests")} · ${switches} ${L("切备", "fallbacks")} · ${errors} ${L("错误", "errors")}`;

  return (
    <section className="card obs-chain" data-obs-block="chain">
      <div className="card-head obs-chain-head">
        <span className="card-title">{L("实时调用链路", "Live call chain")}</span>
        <span className={`obs-live-dot${summary.requests ? " on" : ""}`} />
        <span className="obs-chain-live">{summary.requests ? L("实时 · 调度中枢正在路由", "Live · the hub is routing") : L("空闲 · 等待上游请求", "Idle · waiting for upstream")}</span>
        <span className="spacer" />
        <span className="obs-chain-count" title={counts}>{counts}</span>
      </div>
      <div className="obs-flow">
        <div className="obs-flow-box obs-flow-up" data-flow-node="upstream">
          <span className="obs-flow-avatar">{client ? <Icon clientIcon={client.iconKey || "generic"} size={24} /> : <Icon name="user" size={20} />}</span>
          <div className="obs-flow-body">
            <div className="obs-flow-title">
              <span className={`obs-live-dot${client?.connected ? " on" : ""}`} />
              <span className="truncate">{client?.name || L("暂无上游", "No upstream")}</span>
            </div>
            <div className="obs-flow-hint truncate" title={queueHint}>{queueHint}</div>
          </div>
        </div>
        <div className="obs-flow-link" aria-hidden="true"><span /></div>
        <div className="obs-flow-box obs-flow-hub" data-flow-node="hub">
          <span className="obs-hub-logo">A.</span>
          <span className="obs-hub-name">A.stand</span>
          {address ? <span className="obs-hub-addr" title={L("本地网关地址", "Local gateway address")}>{address}</span> : null}
          <button type="button" className="obs-policy-pill" data-action="obs-goto-strategy" title={L("打开角色与队列的策略卡", "Open the strategy card in Roles & queues")}
            onClick={(e) => { e.stopPropagation(); setPage("roles"); scrollSoon(".strategy-card"); }}>
            {activeStrategyName()} <span aria-hidden="true">›</span>
          </button>
        </div>
        <div className="obs-flow-link active" aria-hidden="true"><span /></div>
        {engineId ? (
          <div className="obs-flow-box obs-flow-down" data-flow-node="downstream">
            <div className="obs-flow-down-head">
              <div className="obs-flow-title">
                <span className={`obs-live-dot${ready ? " on" : ""}`} />
                <span className="truncate" title={`${mc.engineLabel(engineId) || engineId} (${account})`}>{`${mc.engineLabel(engineId) || engineId} (${account})`}</span>
              </div>
              {modelName ? <span className="tag plain mono obs-flow-model" title={modelName}>{modelName}</span> : null}
            </div>
            <QuotaBars quota={quota} />
            <div className="obs-flow-hint">{resultSummary(perf)}</div>
          </div>
        ) : (
          <div className="obs-flow-box obs-flow-down obs-flow-empty" data-flow-node="downstream">
            <Icon name="activity" size={18} />
            <span>{L("暂无调用 · 等待上游请求", "No calls yet · waiting for upstream")}</span>
          </div>
        )}
      </div>
      <PoolStrip />
    </section>
  );
}
