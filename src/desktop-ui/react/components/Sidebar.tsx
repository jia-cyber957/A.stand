import { t } from "../../core/translations.js";
import { iconSvg } from "../../core/icons.js";
import { sidebarViewport, SIDEBAR_STORAGE_KEY } from "../../core/ui-runtime.js";
import { refreshQuotas } from "../../core/quota-store.js";
import { bilingual } from "../../core/formatting.js";
import { QUOTA_CELLS_PER_PAGE } from "../../core/queue-quota.js";
import { queueQuotaItems } from "../../core/quota-store.js";
import { visibleClients } from "../../pages/upstreams/client-data.js";
import type { PageId } from "../types";
import { notifyStore, setPage, toggleMaster, useStoreSnapshot } from "../store";
import { Icon } from "./Icon";
import { QuotaMarkCell } from "./QuotaWidget";
import { Switch } from "./Switch";

interface NavSpec {
  page: PageId;
  icon: string;
  labelKey: string;
  badge?: "activity" | "clients" | "extensions";
}

const GROUPS: { labelKey: string; items: NavSpec[] }[] = [
  {
    labelKey: "groupDispatch",
    items: [
      { page: "activity", icon: "activity", labelKey: "navActivity", badge: "activity" },
      { page: "roles", icon: "roles", labelKey: "navRoles" },
      { page: "extensions", icon: "extensions", labelKey: "navExtensions", badge: "extensions" },
    ],
  },
  {
    labelKey: "groupConnect",
    items: [
      { page: "clients", icon: "clients", labelKey: "navClients", badge: "clients" },
      { page: "providers", icon: "providers", labelKey: "navProviders" },
    ],
  },
  { labelKey: "groupObserve", items: [{ page: "observability", icon: "observability", labelKey: "navObservability" }] },
  { labelKey: "groupSystem", items: [
    { page: "settings", icon: "settings", labelKey: "navSettings" },
    { page: "plugins", icon: "puzzle", labelKey: "navPlugins" },
  ] },
];

export function Sidebar() {
  const { state: appState, ui: uiState } = useStoreSnapshot();
  const narrow = sidebarViewport.matches;
  const narrowOpen = narrow && uiState.narrowSidebarOpen;
  const collapsed = narrow ? !narrowOpen : uiState.sidebarCollapsed;

  const toggleSidebar = () => {
    if (narrow) uiState.narrowSidebarOpen = !narrowOpen;
    else {
      uiState.sidebarCollapsed = !uiState.sidebarCollapsed;
      try { localStorage.setItem(SIDEBAR_STORAGE_KEY, uiState.sidebarCollapsed ? "1" : "0"); } catch { /* ignore */ }
    }
    notifyStore();
  };

  const badgeFor = (kind?: NavSpec["badge"]) => {
    if (kind === "clients") {
      const count = visibleClients().filter((client: any) => client.enabled).length;
      return count > 0 ? <span className="nav-badge">{count}</span> : null;
    }
    if (kind === "activity") {
      // Activity badge counts only genuinely running jobs (never queued or all jobs).
      const running = (appState?.activeJobs || []).filter((job: any) => job.status === "running").length;
      return running > 0 ? <span className="nav-badge live"><span className="nav-dot" />{running}</span> : null;
    }
    if (kind === "extensions") {
      const count = Number(appState?.extensions?.counts?.active) || 0;
      return count > 0 ? <span className="nav-badge">{count}</span> : null;
    }
    return null;
  };

  return (
    <>
      <aside className="sidebar">
        <div className="sidebar-head">
          <button type="button" className="brand-mark" onClick={toggleSidebar} title={t(collapsed ? "expandSidebar" : "collapseSidebar")} aria-label={t(collapsed ? "expandSidebar" : "collapseSidebar")} aria-expanded={!collapsed} dangerouslySetInnerHTML={{ __html: iconSvg("brand", 24) }} />
          <div className="brand-text"><span className="brand-name">A.stand</span></div>
          <button type="button" className="sidebar-collapse" onClick={toggleSidebar} title={t("collapseSidebar")} aria-label={t("collapseSidebar")} dangerouslySetInnerHTML={{ __html: iconSvg("collapse", 15) }} />
        </div>
        <nav className="nav">
          {GROUPS.map((group) => (
            <div className="nav-group" key={group.labelKey}>
              <div className="nav-group-label">{t(group.labelKey)}</div>
              {group.items.map((item) => {
                const label = t(item.labelKey);
                return (
                  <button
                    key={item.page}
                    type="button"
                    className={`nav-item ${uiState.page === item.page ? "active" : ""}`.trim()}
                    title={label}
                    onClick={() => setPage(item.page)}
                  >
                    <span className="nav-icon"><Icon name={item.icon} /></span>
                    <span className="nav-label">{label}</span>
                    {badgeFor(item.badge)}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          {!collapsed ? <QuotaStrip /> : null}
          <MasterCard collapsed={collapsed} />
        </div>
      </aside>
      {narrowOpen ? <button type="button" className="sidebar-backdrop" onClick={() => { uiState.narrowSidebarOpen = false; notifyStore(); }} aria-label={t("collapseSidebar")} tabIndex={-1} /> : null}
    </>
  );
}

function QuotaStrip() {
  useStoreSnapshot();
  const { ui: uiState } = useStoreSnapshot();
  const items = queueQuotaItems() as any[];
  const pages = Math.max(1, Math.ceil(items.length / QUOTA_CELLS_PER_PAGE));
  const page = Math.min(Math.max(0, uiState.quotaPage || 0), pages - 1);
  const slice = items.slice(page * QUOTA_CELLS_PER_PAGE, (page + 1) * QUOTA_CELLS_PER_PAGE);
  const turnPage = (delta: number) => {
    uiState.quotaPage = Math.min(Math.max(0, page + delta), pages - 1);
    notifyStore();
  };

  let body;
  if (uiState.quotaItems === null) {
    body = <div className="sidebar-quota-empty">{uiState.quotaLoading ? t("loading") : bilingual("尚未读取额度", "Quota not read yet")}</div>;
  } else if (uiState.quotaError) {
    body = <div className="sidebar-quota-empty">{uiState.quotaError} <button type="button" className="btn xs" onClick={() => void refreshQuotas()}>{t("retry")}</button></div>;
  } else if (slice.length) {
    body = <div className="sidebar-quota-grid">{slice.map((item, index) => <QuotaMarkCell key={`${item.engineId || item.channelId}-${item.profileId || index}`} item={item} />)}</div>;
  } else {
    body = <div className="sidebar-quota-empty">{bilingual("队列中暂无额度来源", "No quota source in the queue")}</div>;
  }

  return (
    <div className="sidebar-quota">
      <div className="sidebar-quota-head">
        <span>{bilingual("队列实时额度", "Queue Quota")}</span>
        {items.length ? <span className="mono">{items.length}</span> : null}
        <div className="spacer" />
        {pages > 1 ? (
          <>
            <button type="button" className="icon-btn sm plain" disabled={page === 0} onClick={() => turnPage(-1)} aria-label="Previous"><Icon name="chevronLeft" size={12} /></button>
            <button type="button" className="icon-btn sm plain" disabled={page >= pages - 1} onClick={() => turnPage(1)} aria-label="Next"><Icon name="chevronRight" size={12} /></button>
          </>
        ) : null}
      </div>
      {body}
    </div>
  );
}

function MasterCard({ collapsed }: { collapsed: boolean }) {
  const { state: appState, ui: uiState } = useStoreSnapshot();
  const on = uiState.masterUpdate ?? Boolean(appState?.settings?.enabled);
  const disabled = !appState || uiState.masterUpdate != null || uiState.authError || uiState.offline;
  const label = `${t("masterTitle")} · ${!appState ? t("loading") : on ? t("on") : t("off")}`;
  if (collapsed) {
    return (
      <button type="button" className={`sidebar-power compact ${on ? "on" : ""}`.trim()} role="switch" aria-checked={on} aria-label={label} title={label} disabled={disabled} onClick={() => void toggleMaster()}>
        <Icon name="power" size={16} /><span className="power-dot" />
      </button>
    );
  }
  return (
    <div className={`sidebar-power ${on ? "on" : ""}`.trim()}>
      <Icon name="power" size={16} />
      <div className="sidebar-power-label"><strong>{t("masterTitle")}</strong></div>
      <Switch sm checked={on} disabled={disabled} label={label} onChange={() => void toggleMaster()} />
    </div>
  );
}
