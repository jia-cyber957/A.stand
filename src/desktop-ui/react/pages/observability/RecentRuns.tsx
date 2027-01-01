import { useState } from "react";
import { t } from "../../../core/translations.js";
import { isEn } from "../../../core/translations.js";
import * as fmtMod from "../../../core/formatting.js";
import * as mcMod from "../../../core/model-catalog.js";
import { recentRunRows } from "../../../pages/observability/obs-runs.js";
import { loadVisiblePanel } from "../../../core/lazy-panels.js";
import { api, applyPayload, refreshState, showError, showToast } from "../../../core/ui-runtime.js";
import { Icon } from "../../components/Icon";
import { notifyStore, openModal, useStoreSnapshot } from "../../store";

const fmt: any = fmtMod;
const mc: any = mcMod;
const L = (zh: string, en: string) => (isEn() ? en : zh);

function RunBadge({ row }: { row: any }) {
  if (row.failureClass === "circuit") return <span className="tag red"><span className="obs-run-dot red" />{t("obsCircuitMark")}</span>;
  if (row.rotation) return <span className="tag amber"><span className="obs-run-dot amber" />{t("obsFailoverMark")}</span>;
  if (row.failureClass === "transient") return <span className="tag amber"><span className="obs-run-dot amber" />{t("obsTransientMark")}</span>;
  if (row.failureClass === "hard_wall") return <span className="tag red"><span className="obs-run-dot red" />{t("obsHardWallMark")}</span>;
  const status = fmt.statusTag(row.status);
  return <span className={`tag ${status.cls}`}>{status.label}</span>;
}

export function EngineConsumption({ engines, limited }: { engines: any[]; limited: boolean }) {
  const money = (value: number) => {
    const n = fmt.num(value) || 0;
    return !n ? "¥0.00" : `¥${n >= 100 ? n.toFixed(0) : n.toFixed(2)}`;
  };
  return (
    <section className="card" data-obs-block="engines">
      <div className="card-head">
        <span className="card-title">{L("下游引擎消耗", "Downstream engine consumption")}</span>
        <span className="tag plain nums">{engines.length}</span>
      </div>
      {engines.length ? (
        <div className="obs-engine-list">
          {engines.map((engine) => {
            const reported = engine.usageReported !== false;
            const hit = engine.hitDen > 0 ? fmt.cachePercent((engine.hitNum / engine.hitDen) * 100) : null;
            const token = (value: number) => (reported ? fmt.fmtCompact(value) : "—");
            return (
              <div className="obs-engine-row" key={engine.engineId}>
                <span className="obs-engine-name"><span className="obs-chain-icon"><Icon engine={engine.engineId} size={18} /></span><span className="truncate">{mc.engineLabel(engine.engineId) || engine.engineId || "unknown"}</span></span>
                <span className="obs-engine-metrics">
                  <span><em>{L("输入", "In")}</em>{token(engine.input)}</span>
                  <span><em>{L("缓存", "Cache")}</em>{token(engine.cached)}</span>
                  <span><em>{L("输出", "Out")}</em>{token(engine.output)}</span>
                  <span><em>{L("请求数", "Req")}</em>{fmt.fmtInt(engine.requests)}</span>
                </span>
                <span className="obs-engine-right">
                  <span className="nums">{reported ? money(engine.cost) : "—"}</span>
                  {reported
                    ? <span className={`tag ${hit == null ? "plain" : "green"} nums`}>{hit == null ? "—" : fmt.fmtPct(hit)}</span>
                    : <span className="tag plain">{L("未上报", "Unreported")}</span>}
                </span>
              </div>
            );
          })}
        </div>
      ) : <div className="empty-state">{t("noLogs")}</div>}
      {limited ? <div className="field-hint" style={{ padding: "8px 12px" }}>{L("当前仅汇总最近 30 轮调用记录，更早的历史需后端按天索引补齐。", "Only the latest 30 turns are summarised; older history needs the daemon's daily index.")}</div> : null}
    </section>
  );
}

export function RecentRuns() {
  useStoreSnapshot();
  const [expanded, setExpanded] = useState(false);
  const [openId, setOpenId] = useState("");
  // recentRunRows() consumes ONLY server-redacted `diagnostic` (never raw task/perf error).
  const allRuns = recentRunRows();
  const runs = expanded ? allRuns : allRuns.slice(0, 5);

  const clearLogs = () => {
    openModal({
      type: "confirm",
      title: t("confirmClearLogs"),
      message: t("confirmClearLogsMsg"),
      confirmLabel: t("clearLogs"),
      danger: true,
      run: async () => {
        try {
          const res = await api("/api/clear-logs", { method: "POST", body: {} });
          applyPayload(res);
          if (!res?.state) await refreshState({ silent: true });
          await loadVisiblePanel("observability", true);
          showToast(t("logsCleared"));
          notifyStore();
        } catch (err) {
          showError("", err);
        }
      },
    });
  };

  return (
    <section className="card obs-runs-card" data-obs-block="runs">
      <div className="card-head">
        <span className="card-title">{L("近期运行记录", "Recent runs")}</span>
        <span className="tag plain nums">{allRuns.length}</span>
        <span className="spacer" />
        <button type="button" className="btn xs danger" data-action="clear-logs" onClick={(e) => { e.stopPropagation(); clearLogs(); }}>
          <Icon name="trash" size={13} /> {t("clearLogs")}
        </button>
      </div>
      {allRuns.length ? (
        <>
          <div className="obs-run-head6" aria-hidden="true">
            <span>{t("colRole")}</span>
            <span>{t("colModel")}</span>
            <span>{t("obsEngineAccount")}</span>
            <span className="obs-run-right">{t("colDuration")}</span>
            <span className="obs-run-right">{t("colTime")}</span>
            <span className="obs-run-right">{t("colStatus")}</span>
          </div>
          <div className={`obs-run-list${expanded ? " obs-runs-scroll" : ""}`}>
            {runs.map((row: any) => {
              const clickable = Boolean(row.diag);
              const open = openId === row.id;
              return (
                <div className="obs-run-item" key={row.id}>
                  <div
                    className={`obs-run-row6${clickable ? " clickable" : ""}`}
                    role={clickable ? "button" : undefined}
                    tabIndex={clickable ? 0 : undefined}
                    aria-expanded={clickable ? open : undefined}
                    data-run-id={row.id}
                    onClick={() => { if (clickable) setOpenId(open ? "" : row.id); }}
                    onKeyDown={(e) => { if (clickable && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); setOpenId(open ? "" : row.id); } }}
                  >
                    <span className="strong truncate">{row.role ? fmt.roleName(row.role) : "—"}</span>
                    <span className="mono truncate" title={row.model}>{row.model}</span>
                    <span className="truncate" title={row.engineText}>{row.engineText}</span>
                    <span className="num">{row.durationMs != null ? fmt.fmtDuration(row.durationMs) : "—"}</span>
                    <span className="num">{row.tsMs ? fmt.fmtClock(new Date(row.tsMs).toISOString()) || "—" : "—"}</span>
                    <span className="obs-run-status"><RunBadge row={row} /></span>
                  </div>
                  {open && row.diag ? <div className="obs-run-diag" data-run-diag={row.id}><pre>{row.diag}</pre></div> : null}
                </div>
              );
            })}
          </div>
          {allRuns.length > 5 ? (
            <button type="button" className="obs-runs-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              <span>{expanded ? t("obsRunsCollapse") : t("obsRunsExpandMore")}</span>
              <span className={`obs-runs-chevron${expanded ? " open" : ""}`}><Icon name="chevron" size={14} /></span>
            </button>
          ) : null}
        </>
      ) : <div className="empty-state">{t("noPerf")}</div>}
    </section>
  );
}
