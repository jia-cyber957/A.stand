import { ui } from "../../../core/ui-state.js";
import { clientIconSvg, iconSvg } from "../../../core/icons.js";
import { normalizeUpstreamHosts } from "../../../pages/upstreams/host-cards.js";
import { useStoreSnapshot } from "../../store";
import { configureHost, confirmRemoveHost, L, openHostPromptFallback, refreshUpstreamHosts } from "./upstream-api";

const STATUS_META: Record<string, { cls: string; zh: string; en: string }> = {
  configured: { cls: "green", zh: "已配置", en: "Configured" },
  needs_update: { cls: "amber", zh: "需更新", en: "Needs update" },
  conflict: { cls: "red", zh: "存在冲突", en: "Conflict" },
  not_configured: { cls: "plain", zh: "未配置", en: "Not configured" },
  not_installed: { cls: "plain", zh: "未安装", en: "Not installed" },
};

function StatusPill({ host }: { host: any }) {
  const meta = STATUS_META[host.status] || STATUS_META.not_configured;
  return <span className={`tag ${meta.cls}`}>{L(meta.zh, meta.en)}</span>;
}

function HostAlert({ host }: { host: any }) {
  const notice = ui.upstreamHostNotice?.hostId === host.id ? ui.upstreamHostNotice : null;
  if (host.status !== "conflict" && !notice) return null;
  const message = notice?.message || host.message || L("检测到配置冲突，已拒绝自动写入；请使用接入 Prompt 手动接入。", "Conflict detected, nothing was written. Use the setup prompt instead.");
  return (
    <div className="host-alert" role="alert" data-host-alert={host.id}>
      <div>{message}</div>
      <button type="button" className="btn xs host-prompt-fallback-btn" style={{ marginTop: 6 }} onClick={(e) => { e.stopPropagation(); void openHostPromptFallback(host); }}>
        {L("使用接入 Prompt 兜底", "Use setup prompt fallback")}
      </button>
    </div>
  );
}

function HostWarnings({ host }: { host: any }) {
  if (!host.warnings?.length) return null;
  return <span className="host-warn-row">{host.warnings.map((w: string) => <span key={w} className="tag amber host-warn">{w}</span>)}</span>;
}

function HostActions({ host }: { host: any }) {
  const busy = ui.upstreamHostBusy === host.id || Boolean(ui.upstreamHostBusy);
  const fallback = (
    <button type="button" className="btn xs" disabled={busy} onClick={(e) => { e.stopPropagation(); void openHostPromptFallback(host); }}>
      {L("Prompt 兜底", "Prompt fallback")}
    </button>
  );
  const remove = (
    <button type="button" className="btn xs danger" disabled={busy} onClick={(e) => { e.stopPropagation(); confirmRemoveHost(host.id); }}>
      {L("安全剥离", "Remove safely")}
    </button>
  );
  if (!host.installed) return <span className="host-side">{fallback}</span>;
  if (host.status === "conflict") return <span className="host-side">{fallback}{remove}</span>;
  if (host.status === "configured") {
    return (
      <span className="host-side">
        <button type="button" className="btn xs host-configure-btn" data-host={host.id} disabled={busy} onClick={(e) => { e.stopPropagation(); void configureHost(host.id); }}>
          {L("一键更新", "Update")}
        </button>
        {remove}
        {fallback}
      </span>
    );
  }
  if (host.status === "needs_update") {
    return (
      <span className="host-side">
        <button type="button" className="btn xs primary host-configure-btn" data-host={host.id} disabled={busy} onClick={(e) => { e.stopPropagation(); void configureHost(host.id); }}>
          {L("一键更新", "Update")}
        </button>
        {remove}
        {fallback}
      </span>
    );
  }
  return (
    <span className="host-side">
      <button type="button" className="btn xs primary host-configure-btn" data-host={host.id} disabled={busy} onClick={(e) => { e.stopPropagation(); void configureHost(host.id); }}>
        {L("一键配置", "Configure")}
      </button>
      {fallback}
    </span>
  );
}

function HostRow({ host }: { host: any }) {
  return (
    <div className="host-row" data-host-row={host.id}>
      <span className="client-avatar" dangerouslySetInnerHTML={{ __html: clientIconSvg(host.iconKey, 20) }} />
      <span className="host-main">
        <span className="host-title-line"><span className="host-name">{host.label}</span><StatusPill host={host} /></span>
        <span className="host-sub">{host.summary}</span>
        <HostWarnings host={host} />
        <HostAlert host={host} />
      </span>
      <HostActions host={host} />
    </div>
  );
}

export function HostCardsSection() {
  useStoreSnapshot();
  const loading = Boolean(ui.upstreamHostsLoading);
  const raw = ui.upstreamHosts;
  const hosts = normalizeUpstreamHosts(raw || []);
  const installed = hosts.filter((h: any) => h.installed);
  const missing = hosts.filter((h: any) => !h.installed);

  return (
    <section className="card hosts-card" aria-label={L("本机 AI 宿主一键适配", "One-click local AI host setup")}>
      <div className="hosts-head">
        <div className="hosts-head-main">
          <div className="hosts-title">{L("本机 AI 宿主一键适配", "One-click local AI host setup")}</div>
          <div className="hosts-sub">{L("只写入 a-stand 专属的 MCP 条目、规则块与 Skills；检测到冲突时拒绝覆盖。", "Only the a-stand MCP entry, rules block and Skills are written; conflicts are never overwritten.")}</div>
        </div>
        <button type="button" className="btn xs hosts-refresh-btn" disabled={loading} onClick={() => { void refreshUpstreamHosts(); }}>
          <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconSvg("refresh", 13) }} />
          {loading ? L("探测中…", "Detecting…") : L("重新探测", "Re-detect")}
        </button>
      </div>
      {ui.upstreamHostsError ? (
        <div className="hosts-empty">
          <div className="hosts-empty-title">{L("读取本机宿主失败", "Failed to read local hosts")}</div>
          <div className="hosts-empty-desc">{ui.upstreamHostsError}</div>
          <button type="button" className="btn xs" onClick={() => { void refreshUpstreamHosts(); }}>{L("重试", "Retry")}</button>
        </div>
      ) : raw === null ? (
        <div className="hosts-empty"><div className="hosts-empty-desc">{loading ? L("正在探测本机 AI 宿主…", "Detecting local AI hosts…") : L("尚未探测本机 AI 宿主，点击右上角「刷新检测」。", "Not detected yet — click Refresh detection.")}</div></div>
      ) : !hosts.length ? (
        <div className="hosts-empty"><div className="hosts-empty-desc">{L("没有探测到本机 AI 宿主；仍可用「Prompt 兜底」手动接入。", "No local AI host detected — the Prompt fallback still works.")}</div></div>
      ) : (
        <>
          {installed.length ? <div className="hosts-list">{installed.map((h: any) => <HostRow key={h.id} host={h} />)}</div> : null}
          {missing.length ? (
            <details className="hosts-missing">
              <summary className="disclosure">{L("未安装的宿主", "Hosts not installed")} ({missing.length})</summary>
              <div className="hosts-list" style={{ marginTop: 8 }}>{missing.map((h: any) => <HostRow key={h.id} host={h} />)}</div>
            </details>
          ) : null}
        </>
      )}
    </section>
  );
}

export function HostQuickBar() {
  useStoreSnapshot();
  const hosts = normalizeUpstreamHosts(ui.upstreamHosts || []).filter((h: any) => h.installed);
  if (!hosts.length) return null;
  const hasConflict = hosts.some((h: any) => h.status === "conflict" || ui.upstreamHostNotice?.hostId === h.id);
  return (
    <div className="hosts-quick">
      <div className="hosts-quick-title">{L("本机宿主一键直连", "One-click local host connect")}</div>
      {hosts.map((host: any) => (
        <div key={host.id}>
          <div className="host-quick-item">
            <span className="client-avatar" dangerouslySetInnerHTML={{ __html: clientIconSvg(host.iconKey, 16) }} />
            <span className="host-quick-name">{host.label}</span>
            <StatusPill host={host} />
            <HostActions host={host} />
          </div>
          <HostWarnings host={host} />
          <HostAlert host={host} />
        </div>
      ))}
      {hasConflict ? <div className="host-alert" role="alert">{L("检测到冲突：未自动写入任何内容，请使用下方三个兜底标签页手动接入。", "Conflict: nothing was written. Use the three fallback tabs below.")}</div> : null}
    </div>
  );
}
