import { pageVersion } from "./core/page-version.js";
import { getLocalRenderVersion } from "./core/ui-runtime.js";
import { loadVisiblePanel, panels } from "./core/lazy-panels.js";
import { engineIconSvg, iconSvg } from "./core/icons.js";
import { handleStrategyAction } from "./modals/strategy-modal.js";
import { visibleClients } from "./pages/upstreams/client-data.js";
import { captureFocus, captureInnerScrolls, restoreFocus, restoreInnerScrolls } from "./core/dom-state.js";
import { bilingual, esc } from "./core/formatting.js";
import { engineLabel } from "./core/model-catalog.js";
import { renderObservabilityPage } from "./pages/observability/observability-view.js";
import { handleObsAction, obsActions } from "./pages/observability/obs-actions.js";
import { preservePluginFields } from "./pages/plugins/plugins-view.js";
import { handleProviderAction, providerActions } from "./pages/providers/provider-actions.js";
import { renderProvidersPage } from "./pages/providers/providers-view.js";
import { handleRoleAction, roleActions } from "./pages/roles/role-actions.js";
import { patchRolePage } from "./pages/roles/roles-patch.js";
import { renderRolesPage, roleSections } from "./pages/roles/roles-view.js";
import { handleSettingsAction, settingsActions } from "./pages/settings/settings-actions.js";
import { renderSettingsPage } from "./pages/settings/settings-view.js";
import { loadPricing } from "./pages/settings/pricing-actions.js";
import { bootTrayPopover } from "./pages/tray/tray-popover.js";
import { navGroup, navItem, renderBlockedState, renderMasterCard, renderOverlay, renderTopbar } from "./core/shell-view.js";
import { createPartitionRenderer, patchKeyedPage } from "./core/partition-render.js";
import { clearQuotas, invalidateChangedQuotaAccounts, queueQuotaItems, refreshQuotas } from "./core/quota-store.js";
import { clampPickerPopover } from "./core/quota-tip-clamp.js";
import { installTooltipPortal } from "./core/tooltip-portal.js";
import { renderQuotaWidget } from "./core/quota-widget.js";
import { closeStrategyPopover, handleStrategyBarAction, layoutStrategies } from "./core/strategy-bar.js";
import { isEn, t } from "./core/translations.js";
import { SIDEBAR_STORAGE_KEY, api, applyPayload, applyTheme, closeModal, configureRuntime, connectEvents, copyText, cycleTheme, hasUiToken, initializeUiToken, loadPreferences, refreshState, saveSettings, scheduleRender, setLanguage, setPrivacyMask, showError, showToast, sidebarViewport, startPolling, watchSseStaleness } from "./core/ui-runtime.js";
import { DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_PORT } from "./core/default-endpoint.js";
import { bindEvents, dismissFloatingLayers } from "./core/ui-events.js";
import { state, ui } from "./core/ui-state.js";
import { clientActions, handleClientAction } from "./pages/upstreams/upstream-actions.js";
import { renderClientsPage } from "./pages/upstreams/upstreams-view.js";
import { checkAppUpdates, cliUpgradeActions, getActivityView, getCliCatalogModal, getCliDetailModal, getExtensionsView, getPluginsView, updateActions } from "./core/view-bridges.js";

/**
 * A.stand v2 — Magpie-style standalone desktop console.
 *
 * Runs entirely offline inside the Tauri/WebView2 shell (or any modern browser)
 * against the local daemon's frozen HTTP + SSE contract:
 *
 *   GET  /api/state   ·  GET /api/jobs/:id   ·  GET /api/events (SSE)
 *   POST /api/clients ·  PATCH/DELETE /api/clients/:id · GET /api/clients/:id/setup
 *   POST /api/settings · /api/models · /api/channels · /api/fetch-models
 *   POST /api/test-connection · /api/session-action · /api/dismiss-interrupted · /api/clear-logs
 *
 * No eval, no inline handlers, no external resources. Every dynamic string is
 * escaped through `esc()` before it reaches innerHTML.
 */

let booted = false;

const QUOTA_CELLS_PER_PAGE = 4;

/**
 * #33 — native window controls. The console page is loaded from the local daemon, so the only
 * bridge is Tauri's injected `__TAURI_INTERNALS__` (global API is disabled in tauri.conf.json).
 * A plain browser has no internals: every call is a silent no-op, and the buttons are not rendered.
 */
function tauriWindowCall(command) {
  const internals = typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : null;
  if (!internals?.invoke) return Promise.resolve(false);
  const label = internals.metadata?.currentWindow?.label || "main";
  return internals
    .invoke(`plugin:window|${command}`, { label })
    .then(() => true)
    .catch(() => false);
}

/** #25 — one cell of the sidebar "队列实时额度" strip (4 per page, circle-only). */
function renderQuotaCell(item) {
  const name = item.accountLabel || engineLabel(item.engineId) || item.provider || "";
  return `<button class="sidebar-quota-cell" data-action="open-quota-engine" data-engine="${esc(item.engineId || "")}"
      title="${esc(name)}" aria-label="${esc(name)}">
    ${renderQuotaWidget(item, { variant: "mark", icon: engineIconSvg(item.engineId || "api", 14), label: name, size: 26 })}
    <span class="sidebar-quota-name">${esc(name)}</span>
  </button>`;
}

function renderQuotaStrip() {
  const items = queueQuotaItems();
  const pages = Math.max(1, Math.ceil(items.length / QUOTA_CELLS_PER_PAGE));
  const page = Math.min(Math.max(0, ui.quotaPage || 0), pages - 1);
  const slice = items.slice(page * QUOTA_CELLS_PER_PAGE, (page + 1) * QUOTA_CELLS_PER_PAGE);
  const pager = pages > 1
    ? `<button class="icon-btn sm plain" data-action="quota-page" data-delta="-1" ${page === 0 ? "disabled" : ""}
        aria-label="${esc(bilingual("上一页额度", "Previous quota page"))}" title="${esc(bilingual("上一页", "Previous"))}">${iconSvg("chevronLeft", 12)}</button>
      <button class="icon-btn sm plain" data-action="quota-page" data-delta="1" ${page >= pages - 1 ? "disabled" : ""}
        aria-label="${esc(bilingual("下一页额度", "Next quota page"))}" title="${esc(bilingual("下一页", "Next"))}">${iconSvg("chevronRight", 12)}</button>`
    : "";
  let body;
  if (ui.quotaItems === null) {
    body = `<div class="sidebar-quota-empty">${esc(ui.quotaLoading ? t("loading") : bilingual("尚未读取额度", "Quota not read yet"))}</div>`;
  } else if (ui.quotaError) {
    body = `<div class="sidebar-quota-empty">${esc(ui.quotaError)}</div>`;
  } else if (slice.length) {
    body = `<div class="sidebar-quota-grid">${slice.map(renderQuotaCell).join("")}</div>`;
  } else {
    body = `<div class="sidebar-quota-empty">${esc(bilingual("队列中暂无额度来源", "No quota source in the queue"))}</div>`;
  }
  return `<div class="sidebar-quota">
    <div class="sidebar-quota-head">
      <span>${esc(bilingual("队列实时额度", "Live queue quota"))}</span>
      <div class="spacer"></div>
      ${pager}
    </div>
    ${body}
  </div>`;
}

function renderSidebarContent(collapsed) {
  const activeCount = visibleClients().filter((c) => c.enabled).length;
  const running = (state?.activeJobs || []).length;
  const clientBadge = activeCount > 0 ? `<span class="nav-badge">${activeCount}</span>` : "";
  const activityBadge = running > 0 ? `<span class="nav-badge live"><span class="nav-dot"></span>${running}</span>` : "";
  const extActive = Number(state?.extensions?.counts?.active) || 0;
  const extensionsBadge = extActive > 0 ? `<span class="nav-badge">${extActive}</span>` : "";
  const toggleLabel = esc(t(collapsed ? "expandSidebar" : "collapseSidebar"));
  const toggleAttrs = `data-action="toggle-sidebar" title="${toggleLabel}" aria-label="${toggleLabel}" aria-expanded="${!collapsed}"`;
  return `<div class="sidebar-head">
      <button class="brand-mark" ${toggleAttrs}>${iconSvg("brand", 24)}</button>
      <div class="brand-text"><span class="brand-name">A.stand</span></div>
      <button class="sidebar-collapse" ${toggleAttrs}>${iconSvg(collapsed ? "expand" : "collapse", 15)}</button>
    </div>
    <nav class="nav">
      ${navGroup(t("groupDispatch"), [
        navItem("activity", "activity", t("navActivity"), activityBadge),
        navItem("roles", "roles", t("navRoles")),
        navItem("extensions", "extensions", t("navExtensions"), extensionsBadge),
      ])}
      ${navGroup(t("groupConnect"), [
        navItem("clients", "clients", t("navClients"), clientBadge),
        navItem("providers", "providers", t("navProviders")),
      ])}
      ${navGroup(t("groupObserve"), [navItem("observability", "observability", t("navObservability"))])}
      ${navGroup(t("groupSystem"), [
        navItem("settings", "settings", t("navSettings")),
        navItem("plugins", "puzzle", t("navPlugins")),
      ])}
    </nav>
    <div class="sidebar-foot">
      ${collapsed ? "" : renderQuotaStrip()}
      ${renderMasterCard(collapsed)}
    </div>`;
}

function renderPageBody() {
  let body;
  let roles = null;
  let flush = false;
  if (ui.authError) {
    body = renderBlockedState("lock", t("authTitle"), t("authDesc"), false);
  } else if (!state && !ui.offline) {
    body = `<div class="content-inner">
      <div class="card pad" style="text-align:center;padding:56px 24px">
        <div class="cli-spinner" style="margin:0 auto 14px;width:22px;height:22px"></div>
        <div style="font-size:13px;font-weight:600;color:var(--ink)">${esc(isEn() ? "Loading A.stand console…" : "正在加载控制台…")}</div>
      </div>
    </div>`;
  } else if (!state) {
    body = renderBlockedState("wave", t("offlineTitle"), t("offlineDesc"), true);
  } else if (ui.page === "clients") {
    body = renderClientsPage();
  } else if (ui.page === "activity") {
    body = getActivityView().renderPage();
    flush = true;
  } else if (ui.page === "roles") {
    roles = roleSections();
    body = renderRolesPage(roles);
  } else if (ui.page === "extensions") {
    const panel = panels.extensions;
    body = panel.error || !panel.data
      ? `<div class="content-inner"><div class="card pad empty-state">${esc(panel.error || t("loading"))}${panel.error ? `<button class="btn xs" data-action="retry-lazy-panel">${esc(bilingual("重试", "Retry"))}</button>` : ""}</div></div>`
      : getExtensionsView().renderPage();
  } else if (ui.page === "providers") {
    // Providers is exactly the 3-in-1 CLI card zones + API channels; the legacy official/plugin
    // quota wall is gone (its quota already lives on each provider card's circular account widget).
    body = renderProvidersPage();
  } else if (ui.page === "plugins") {
    body = getPluginsView().renderPage();
  } else if (ui.page === "observability") {
    body = renderObservabilityPage();
  } else {
    body = renderSettingsPage();
  }
  return { body, flush, roles };
}

const partition = createPartitionRenderer();
let pageCache = null;
function cachedPageBody() {
  const key = pageVersion(ui.page, state, getLocalRenderVersion()) + `|${ui.authError}|${ui.offline}`;
  if (pageCache?.key !== key) pageCache = { key, result: renderPageBody() };
  return pageCache.result;
}

function render() {
  if (document.querySelector(".strategy-pill.pointer-sort-dragging, .pv-account.pointer-sort-dragging")) return;
  const root = document.getElementById("root");
  if (!root) return;
  getPluginsView().syncPage(state && !ui.authError ? ui.page : "");

  if (ui.fatal) {
    root.dataset.shellSignature = `fatal:${ui.fatal}`;
    root.innerHTML = `<div class="fatal">${esc(ui.fatal)}</div>`;
    partition.reset();
    return;
  }

  const narrowOpen = sidebarViewport.matches && ui.narrowSidebarOpen;
  const collapsed = sidebarViewport.matches ? !narrowOpen : ui.sidebarCollapsed;
  void loadVisiblePanel(ui.page);
  const { body, flush, roles } = cachedPageBody();
  const appClass = `app ${narrowOpen ? "narrow-sidebar-open" : ui.sidebarCollapsed ? "sidebar-collapsed" : ""}`.trim();
  const shell = `<div class="${appClass}">
      <aside class="sidebar" data-zone="sidebar"></aside>
      ${narrowOpen ? `<button class="sidebar-backdrop" data-action="close-sidebar" aria-label="${esc(t("collapseSidebar"))}" tabindex="-1"></button>` : ""}
      <main class="main">
        <header class="topbar" data-zone="topbar"></header>
        <div class="content ${flush ? "content-flush" : ""}" data-zone="page" data-scroll-root="1"></div>
      </main>
    </div>
    <div data-zone="modal"></div>
    <div data-zone="toast"></div>`;
  const shellSignature = `${appClass}|${collapsed}|${narrowOpen}|${flush}`;

  const zones = {
    sidebar: renderSidebarContent(collapsed),
    topbar: renderTopbar(),
    page: body,
    modal: renderOverlay(),
    toast: ui.toast
      ? `<div class="toast ${ui.toastKind === "error" ? "error" : ""}" role="status">${ui.toastKind === "error" ? iconSvg("alert") : iconSvg("checkCircle")}<span>${esc(ui.toast)}</span></div>`
      : "",
  };

  // Nothing changed: leave the DOM (and every focus/scroll/draft inside it) untouched.
  const unchanged = root.dataset.shellSignature === shellSignature
    && ["sidebar", "topbar", "page", "modal", "toast"].every((zone) => root.querySelector(`[data-zone="${zone}"]`)?.dataset.sig === zones[zone]);
  if (unchanged && !ui.resetScroll) return;

  // Page switches reset the scroll to the top; every other render preserves main + all inner scroll positions.
  const scrollEl = root.querySelector('[data-zone="page"]');
  if (scrollEl && !ui.resetScroll) ui.scrollTop = scrollEl.scrollTop;
  const innerScrolls = ui.resetScroll ? [] : captureInnerScrolls(root);
  if (ui.page === "activity" && !ui.resetScroll) getActivityView().captureScroll();
  const resetScroll = ui.resetScroll;
  ui.resetScroll = false;

  const focus = captureFocus();

  const patched = partition.patch(root, { shell, shellSignature, zones }, (zone, host, html) => {
    if (zone === "modal") preservePluginFields(host, () => { host.innerHTML = html; });
    else if (zone === "page" && roles) patchRolePage(host, html, roles);
    else if (zone === "page" && ui.page === "providers") patchKeyedPage(host, html, "providers");
    else host.innerHTML = html;
    host.dataset.sig = html;
  });
  if (patched.includes("page") || patched.length === 0) layoutStrategies(root);
  // Search and channel switches retain the menu but can change the height.
  // Re-clamp before paint, also after a jump to a different row.
  const pickerEl = root.querySelector(".model-picker");
  if (pickerEl) clampPickerPopover(pickerEl);

  const nextScroll = root.querySelector('[data-zone="page"]');
  if (nextScroll) nextScroll.scrollTop = resetScroll ? 0 : ui.scrollTop;
  restoreInnerScrolls(root, innerScrolls);
  if (ui.page === "activity") getActivityView().restoreScroll();

  restoreFocus(root, focus);
}

async function onActionClick(event) {
  const target = event.target.closest("[data-action]");
  if (dismissFloatingLayers(event.target)) scheduleRender();
  if (!target) return;
  const action = target.dataset.action;
  if (action === "retry-lazy-panel") { void loadVisiblePanel(ui.page, true); return; }

  // Skills & Extensions, Live Activity and CLI Catalog own their scoped actions.
  if (action.startsWith("ext-")) {
    if (await getExtensionsView().handleAction(action, target)) return;
  }
  if (action.startsWith("plugin-")) return getPluginsView().handleAction(action, target);
  if (action.startsWith("act-")) {
    if (await getActivityView().handleAction(action, target, event)) return;
  }
  if (action.startsWith("cli-")) {
    if (await getCliCatalogModal().handleAction(action, target)) return;
  }
  if (action.startsWith("cd-")) {
    if (await getCliDetailModal().handleAction(action, target)) return;
  }

  if (await handleStrategyBarAction(action, target)) return;
  if (await handleStrategyAction(action, target)) return;
  if (clientActions.has(action)) return handleClientAction(action, target);
  if (roleActions.has(action)) return handleRoleAction(action, target);
  if (providerActions.has(action)) return handleProviderAction(action, target);
  if (settingsActions.has(action)) return handleSettingsAction(action, target);
  if (obsActions.has(action)) return handleObsAction(action, target);
  switch (action) {
    case "check-updates":
      void checkAppUpdates();
      void cliUpgradeActions.refresh();
      return;
    case "cli-upgrade-all":
      void cliUpgradeActions.start({ all: true });
      return;
    case "cli-upgrade-one": {
      const engineId = target.dataset.engine;
      if (engineId) void cliUpgradeActions.start({ engineIds: [engineId] });
      return;
    }
    case "cli-upgrade-cancel":
      void cliUpgradeActions.cancel(target.dataset.engine || "");
      return;
    case "install-app-update":
      void updateActions.install();
      return;
    case "open-update-link":
      await api("/api/updates/open", { method: "POST", body: { url: target.dataset.url } }).catch((err) => showError("", err));
      return;
    case "toggle-privacy-mask":
      setPrivacyMask(!ui.privacyMask);
      scheduleRender();
      return;
    case "toggle-master":
      if (!state || ui.masterUpdate != null || ui.authError || ui.offline) return;
      ui.masterUpdate = !state.settings.enabled;
      scheduleRender();
      try {
        await saveSettings({ enabled: ui.masterUpdate });
      } finally {
        ui.masterUpdate = null;
        scheduleRender();
      }
      return;
    case "picker-select-engine":
      if (ui.picker) {
        ui.picker.engine = target.dataset.engine || "";
        scheduleRender();
      }
      return;
    case "goto-engine-setup": {
      ui.picker = null;
      ui.page = "providers";
      ui.resetScroll = true;
      getCliCatalogModal().openCatalog("presets");
      return;
    }
    case "overlay-bg":
      if (event.target === target) closeModal();
      return;
    case "close-modal":
      closeModal();
      return;
    case "nav":
      closeStrategyPopover();
      ui.page = target.dataset.page;
      ui.narrowSidebarOpen = false;
      ui.modal = null;
      ui.picker = null;
      ui.jobDetail = null;
      getExtensionsView().reset();
      ui.scrollTop = 0;
      ui.resetScroll = true;
      if (ui.page === "activity") getActivityView().onStateUpdated();
      if (ui.page === "settings") void loadPricing();
      scheduleRender();
      return;
    case "close-sidebar":
    case "toggle-sidebar":
      if (action === "close-sidebar" || sidebarViewport.matches) {
        ui.narrowSidebarOpen = action === "toggle-sidebar" && !ui.narrowSidebarOpen;
      } else {
        ui.sidebarCollapsed = !ui.sidebarCollapsed;
        try {
          localStorage.setItem(SIDEBAR_STORAGE_KEY, ui.sidebarCollapsed ? "1" : "0");
        } catch { /* ignore */ }
      }
      scheduleRender();
      return;
    case "quota-page": {
      const delta = Number(target.dataset.delta) || 0;
      const pages = Math.max(1, Math.ceil(queueQuotaItems().length / QUOTA_CELLS_PER_PAGE));
      ui.quotaPage = Math.min(Math.max(0, (ui.quotaPage || 0) + delta), pages - 1);
      scheduleRender();
      return;
    }
    case "open-quota-engine": {
      const engineId = target.dataset.engine;
      if (!engineId) return;
      ui.page = "providers";
      ui.narrowSidebarOpen = false;
      ui.resetScroll = true;
      getCliDetailModal().openDetail(engineId);
      return;
    }
    case "copy-gateway": {
      const daemon = state?.daemon || {};
      const url = daemon.mcpUrl || `http://${daemon.host || DEFAULT_GATEWAY_HOST}:${daemon.port || DEFAULT_GATEWAY_PORT}/mcp`;
      void copyText(url, t("gatewayCopied"));
      return;
    }
    case "copy-datadir":
      void copyText(state?.dataDir || state?.daemon?.dataDir || ui.systemPaths?.dataDir || "", t("copied"));
      return;
    case "cycle-theme":
      cycleTheme();
      return;
    case "win-minimize":
      void tauriWindowCall("minimize");
      return;
    case "win-toggle-maximize":
      void tauriWindowCall("toggle_maximize");
      return;
    case "win-hide":
      // Hide to the tray; the owned daemon keeps running (only the tray quit stops it).
      void tauriWindowCall("hide");
      return;
    case "set-theme":
      ui.theme = target.dataset.theme === "dark" ? "dark" : "light";
      applyTheme();
      scheduleRender();
      return;
    case "set-lang":
      void setLanguage(target.dataset.lang === "en" ? "en" : "zh");
      return;
    case "retry-state":
      ui.authError = false;
      ui.offline = false;
      void refreshState();
      return;

    case "open-job": {
      const jobId = target.dataset.job;
      if (!jobId) return;
      ui.page = "activity";
      ui.modal = null;
      getActivityView().selectJob(jobId);
      scheduleRender();
      return;
    }
    case "stop-job": {
      event.stopPropagation();
      const jobId = target.dataset.job;
      try {
        await api("/api/session-action", { method: "POST", body: { action: "interrupt", jobId } });
        showToast(t("jobStopped"));
        await refreshState({ silent: true });
        getActivityView().refreshSelected();
      } catch (err) {
        showError("", err);
      }
      return;
    }
    case "dismiss-interrupted": {
      const jobId = target.dataset.job;
      try {
        const res = await api("/api/dismiss-interrupted", { method: "POST", body: jobId ? { jobId } : {} });
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
      } catch (err) {
        showError("", err);
      }
      return;
    }

    case "confirm-run": {
      const modal = ui.modal;
      const run = modal?.run;
      closeModal();
      if (typeof run === "function") {
        Promise.resolve()
          .then(run)
          .catch((err) => showError("", err));
      }
      return;
    }
    default:
      return;
  }
}

async function boot() {
  if (booted) return;
  booted = true;
  loadPreferences();
  initializeUiToken();
  applyTheme();
  // #48 — the single global Portal bubble for all four quota surfaces (incl. tray).
  installTooltipPortal();

  // The tray popover is a separate lightweight view of the same console document.
  if (new URLSearchParams(window.location.search).get("view") === "tray-popover") {
    await bootTrayPopover({ root: document.getElementById("root") });
    return;
  }

  bindEvents(onActionClick);

  // Paint the shell immediately so the window never shows a blank canvas.
  scheduleRender();

  if (!hasUiToken()) {
    // No token: still try /api/state — the daemon may allow loopback requests
    // without auth in local development.
    await refreshState({ silent: true });
    void refreshQuotas();
    connectEvents();
    return;
  }

  await refreshState({ silent: true });
  void refreshQuotas();
  connectEvents();
  startPolling();
  watchSseStaleness();
}

configureRuntime({ render, onActivityState: () => getActivityView().onStateUpdated(),
  resetExtensions: () => getExtensionsView().reset(),
  onQuotaAuthorizationLost: clearQuotas,
  onQuotaAccountState: invalidateChangedQuotaAccounts,
  onQuotasUpdated: (version) => { void refreshQuotas(version); getPluginsView().quotaUpdated(); },
  // #23 — a domain-scoped SSE tick only refreshes what that domain owns.
  onDomainsChanged: (domains, versions, reasons = []) => {
    if (reasons.includes("cli_upgrade")) void cliUpgradeActions.follow();
    if (!domains.includes("quotas")) return;
    void refreshQuotas(versions?.quotas);
    getPluginsView().quotaUpdated();
  } });

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    boot().catch((err) => {
      ui.fatal = `${t("fatalTitle")}: ${err?.message || String(err)}`;
      scheduleRender();
    });
  });
} else {
  boot().catch((err) => {
    ui.fatal = `${t("fatalTitle")}: ${err?.message || String(err)}`;
    scheduleRender();
  });
}
