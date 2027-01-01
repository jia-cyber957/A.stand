import { useEffect } from "react";
import type { ComponentType } from "react";
import { bindEvents } from "../core/ui-events.js";
import { loadVisiblePanel } from "../core/lazy-panels.js";
import { t } from "../core/translations.js";
import { connectEvents, refreshState, startPolling, watchSseStaleness } from "../core/ui-runtime.js";
import { Icon } from "./components/Icon";
import { Topbar } from "./components/Topbar";
import { Sidebar } from "./components/Sidebar";
import { Toast } from "./components/Toast";
import { GlobalModals } from "./modals/GlobalModals";
import RolesPage from "./pages/RolesPage";
import SettingsPage from "./pages/SettingsPage";
import ActivityPage from "./pages/ActivityPage";
import UpstreamsPage from "./pages/UpstreamsPage";
import ProvidersPage from "./pages/ProvidersPage";
import ObservabilityPage from "./pages/ObservabilityPage";
import ExtensionsPage from "./pages/ExtensionsPage";
import PluginsPage from "./pages/PluginsPage";
import { legacyOnActionClick } from "./legacy-actions";
import { notifyStore, refreshQuotas, useStoreSnapshot } from "./store";
import type { PageId } from "./types";

const PAGES: Record<PageId, ComponentType> = {
  roles: RolesPage,
  activity: ActivityPage,
  clients: UpstreamsPage,
  providers: ProvidersPage,
  observability: ObservabilityPage,
  settings: SettingsPage,
  extensions: ExtensionsPage,
  plugins: PluginsPage,
};

let eventsBound = false;

export function App() {
  const { state: appState, ui } = useStoreSnapshot();

  useEffect(() => {
    if (!eventsBound) {
      eventsBound = true;
      bindEvents(legacyOnActionClick as (event: Event) => Promise<void>);
    }
    let cancelled = false;
    // Match the legacy boot order: apply the initial snapshot BEFORE opening SSE,
    // because connectEvents() resets the connection generation anchor.
    void (async () => {
      await refreshState({ silent: true });
      if (cancelled) return;
      void refreshQuotas();
      connectEvents();
      startPolling();
      watchSseStaleness();
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (appState) void loadVisiblePanel(ui.page);
  }, [appState, ui.page]);

  if (ui.fatal) return <div className="fatal">{ui.fatal}</div>;

  const narrow = window.matchMedia("(max-width: 860px)").matches;
  const narrowOpen = narrow && ui.narrowSidebarOpen;
  const appClass = `app ${narrowOpen ? "narrow-sidebar-open" : ui.sidebarCollapsed ? "sidebar-collapsed" : ""}`.trim();
  const ActivePage = PAGES[ui.page] || RolesPage;
  const flush = ui.page === "activity";

  let body;
  if (ui.authError) {
    body = <BlockedCard icon="lock" kind="auth" />;
  } else if (!appState && !ui.offline) {
    body = (
      <div className="content-inner">
        <div className="card pad" style={{ textAlign: "center", padding: "56px 24px" }}>
          <div className="cli-spinner" style={{ margin: "0 auto 14px", width: 22, height: 22 }} />
          <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ink)" }}>正在加载控制台…</div>
        </div>
      </div>
    );
  } else if (!appState) {
    body = <BlockedCard icon="wave" kind="offline" />;
  } else {
    body = <ActivePage />;
  }

  return (
    <>
      <div className={appClass}>
        <Sidebar />
        <main className="main">
          <Topbar />
          <div className={`content ${flush ? "content-flush" : ""}`} data-zone="page" data-scroll-root="1" data-page={ui.page}>
            {body}
          </div>
        </main>
      </div>
      <GlobalModals />
      <Toast />
    </>
  );
}

function BlockedCard({ icon, kind }: { icon: "lock" | "wave"; kind: "auth" | "offline" }) {
  const { ui } = useStoreSnapshot();
  const retry = () => {
    ui.authError = false;
    ui.offline = false;
    void refreshState();
    notifyStore();
  };
  return (
    <div className="content-inner">
      <div className="card pad" style={{ textAlign: "center", padding: "44px 24px" }}>
        <div className="empty-icon" style={{ margin: "0 auto 14px", width: 44, height: 44, borderRadius: "50%", display: "grid", placeItems: "center", background: "var(--bg-subtle)", border: "1px solid var(--border)", color: "var(--ink-3)" }}>
          <Icon name={icon} size={20} />
        </div>
        <h2 style={{ fontSize: 14, fontWeight: 650, marginBottom: 6 }}>{t(kind === "auth" ? "authTitle" : "offlineTitle")}</h2>
        <p style={{ fontSize: 12, color: "var(--ink-2)", lineHeight: 1.6, maxWidth: 420, margin: "0 auto 16px" }}>{t(kind === "auth" ? "authDesc" : "offlineDesc")}</p>
        {kind === "offline" ? <button type="button" className="btn primary" onClick={retry}><Icon name="refresh" /> {t("retry")}</button> : null}
      </div>
    </div>
  );
}
