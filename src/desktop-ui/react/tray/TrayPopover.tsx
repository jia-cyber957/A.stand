import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { setState as setLegacyState, ui } from "../../core/ui-state.js";
import { api, loadPreferences } from "../../core/ui-runtime.js";
import { refreshQuotas } from "../../core/quota-store.js";
import { queueQuotaItems } from "../../core/quota-select.js";
import { resolveApiBase } from "../../core/default-endpoint.js";
import { bilingual, fmtElapsedSec, roleName } from "../../core/formatting.js";
import { shortEngineLabel } from "../../core/model-catalog.js";
import { hideTooltipPortal } from "../../core/tooltip-portal.js";
import { Switch } from "../components/Switch";
import { Icon } from "../components/Icon";
import { QuotaMarkCell } from "../components/QuotaWidget";
import { buildTrayActionUrl, getStoredUiToken, isTauriShell, notifyStore, tauriWindowCall, toggleMaster, useStoreSnapshot } from "../store";
import type { JobSummary } from "../types";

const POLL_MS = 15_000;
const POPOVER_WIDTH = 360;

function openMainConsole(): void {
  const url = new URL(buildTrayActionUrl("open-console"));
  if (isTauriShell()) {
    window.location.assign(url.toString());
    return;
  }
  // Browser preview: open the main console rather than another tray view.
  url.searchParams.delete("view");
  url.searchParams.delete("trayAction");
  window.location.assign(url.toString());
}

/** Full React tray popover (`?view=tray-popover`), independent of the main shell. */
export function TrayPopover() {
  const { state: appState } = useStoreSnapshot();
  const [hint, setHint] = useState("");
  const [masterPending, setMasterPending] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const fittedHeightRef = useRef(0);
  const quitRequestedRef = useRef(false);

  const loadSummary = useCallback(async () => {
    try {
      const data = await api("/api/tray-summary");
      const next = data?.settings ? data : data?.state?.settings ? data.state : null;
      if (!next) throw new Error(bilingual("摘要读取失败", "Summary unavailable"));
      setLegacyState(next);
      ui.quotaItems = Array.isArray(data.quotaItems) ? data.quotaItems : ui.quotaItems || [];
      ui.quotaError = "";
      setHint("");
      return;
    } catch (error: any) {
      const message = error?.message || String(error || "");
      setHint(message);
      ui.quotaError = message;
    } finally {
      ui.quotaLoading = false;
      notifyStore();
    }
  }, []);

  useEffect(() => {
    ui.trayMode = true;
    ui.quotaLoading = true;
    const tauri = isTauriShell();
    document.documentElement.dataset.shell = tauri ? "tauri" : "browser";
    void loadSummary();

    const timer = window.setInterval(() => { if (!document.hidden) void loadSummary(); }, POLL_MS);
    let sseTimer = 0;
    const onSseTick = () => {
      if (sseTimer) window.clearTimeout(sseTimer);
      sseTimer = window.setTimeout(() => { sseTimer = 0; void loadSummary(); }, 350);
    };
    let es: EventSource | null = null;
    if (typeof EventSource !== "undefined") {
      const base = resolveApiBase();
      es = new EventSource(`${base}/api/events?uiToken=${encodeURIComponent(getStoredUiToken())}`);
      es.addEventListener("state_changed", onSseTick);
      es.addEventListener("quotas_updated", onSseTick);
    }

    const onStorage = () => {
      loadPreferences();
      document.documentElement.dataset.theme = ui.theme;
      hideTooltipPortal();
      notifyStore();
      void refreshQuotas();
    };
    const cleanup = () => {
      window.clearInterval(timer);
      if (sseTimer) window.clearTimeout(sseTimer);
      es?.close();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pagehide", cleanup);
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("pagehide", cleanup);
    return cleanup;
  }, [loadSummary]);

  useLayoutEffect(() => {
    const fit = () => {
      const el = rootRef.current;
      if (!el || !isTauriShell()) return;
      const height = Math.ceil(el.getBoundingClientRect().height);
      if (!height || Math.abs(height - fittedHeightRef.current) < 1) return;
      fittedHeightRef.current = height;
      void tauriWindowCall("set_size", { value: { Logical: { width: POPOVER_WIDTH, height } } });
    };
    const frame = requestAnimationFrame(fit);
    const observer = typeof ResizeObserver !== "undefined" && rootRef.current ? new ResizeObserver(fit) : null;
    if (observer && rootRef.current) observer.observe(rootRef.current);
    return () => { cancelAnimationFrame(frame); observer?.disconnect(); };
  });

  const onMasterChange = async () => {
    if (!appState || masterPending) return;
    setMasterPending(true);
    try { await toggleMaster(); await loadSummary(); }
    finally { setMasterPending(false); }
  };

  const onQuit = () => {
    if (quitRequestedRef.current) return;
    if (!isTauriShell()) {
      setHint(bilingual("当前为浏览器预览，请在桌面托盘中选择退出 A.stand。", "Browser preview cannot quit A.stand. Use the desktop tray menu."));
      return;
    }
    quitRequestedRef.current = true;
    // Native Rust navigation handler intercepts this URL and stops daemon + tray.
    window.location.assign(buildTrayActionUrl("quit"));
  };

  const items = (queueQuotaItems() as any[]).slice(0, 4);
  const runningJobs = ((appState?.activeJobs || []) as JobSummary[]).filter((job) => job.status === "running");
  const running = runningJobs.length;
  const tasks = runningJobs.slice(0, 3);
  const masterValue = ui.masterUpdate ?? Boolean(appState?.settings?.enabled);

  return (
    <div className="tray-popover" ref={rootRef} role="dialog" aria-label="A.stand">
      <header className="tray-head">
        <Icon name="brand" size={18} />
        <strong>A.stand</strong>
        <div className="spacer" />
        <span className="tray-master-label">{bilingual("全局调度", "Global dispatch")}</span>
        <Switch sm checked={Boolean(masterValue)} disabled={!appState || masterPending} label={bilingual("全局调度", "Global dispatch")} onChange={() => void onMasterChange()} />
      </header>

      <section className="tray-section">
        <div className="tray-section-title">{bilingual("队列实时额度", "Queue Quota")}</div>
        {ui.quotaError
          ? <div className="tray-empty">{ui.quotaError} <button type="button" className="btn xs" onClick={() => { ui.quotaLoading = true; void loadSummary(); void refreshQuotas(); }}>{bilingual("重试", "Retry")}</button></div>
          : ui.quotaItems === null
            ? <div className="tray-empty">{bilingual("读取中…", "Reading…")}</div>
            : items.length
              ? <div className="tray-quota-grid">{items.map((item, index) => <QuotaMarkCell key={`${item.engineId || item.channelId}-${item.profileId || index}`} item={item} />)}</div>
              : <div className="tray-empty">{bilingual("队列中暂无额度来源", "No quota source in the queue")}</div>}
      </section>

      <section className="tray-section tray-running">
        <div className="tray-running-head"><span>{bilingual(`运行中任务 (${running})`, `Running tasks (${running})`)}</span></div>
        {!appState ? (
          <div className="tray-empty">{hint || bilingual("读取中…", "Reading…")}</div>
        ) : tasks.length ? (
          <div className="tray-task-list">
            {tasks.map((job) => {
              const title = String(job.title || "").trim() || bilingual("未命名任务", "Untitled job");
              const short = title.length > 22 ? `${[...title].slice(0, 22).join("")}…` : title;
              const elapsed = fmtElapsedSec(job.elapsedSec).replace(".0s", "s");
              return (
                <div key={job.jobId} className="tray-task" role="button" tabIndex={0} style={{ cursor: "pointer" }} onClick={openMainConsole}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openMainConsole(); } }}
                  title={`${roleName(job.role)} · ${title}`}>
                  <span className="tray-task-dot" />
                  <span className="tray-task-text">
                    <strong>{roleName(job.role)}</strong><span className="tray-task-sep">·</span>
                    <span className="tray-task-title">{short}</span><span className="tray-task-sep">·</span>
                    <span className="tray-task-engine">{shortEngineLabel(job.engine || "") || job.engine || "—"}</span>
                  </span>
                  <span className="tray-task-time">{elapsed}</span>
                </div>
              );
            })}
          </div>
        ) : <div className="tray-empty">{bilingual("当前没有运行中的任务", "No running tasks")}</div>}
        {running > tasks.length ? <div className="tray-task-more">{bilingual(`另有 ${running - tasks.length} 个任务`, `${running - tasks.length} more tasks`)}</div> : null}
      </section>

      {hint ? <p className="tray-hint" role="status">{hint}</p> : null}
      <footer className="tray-foot">
        <button type="button" className="btn sm" onClick={openMainConsole}>{bilingual("打开主控制台", "Open main console")}</button>
        <div className="spacer" />
        <button type="button" className="btn sm danger" disabled={quitRequestedRef.current} onClick={onQuit}>{bilingual("退出 A.stand", "Quit A.stand")}</button>
      </footer>
    </div>
  );
}
