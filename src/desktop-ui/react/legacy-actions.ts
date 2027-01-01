import { api, applyPayload, refreshState, setLanguage, showError, showToast } from "../core/ui-runtime.js";
import { loadVisiblePanel } from "../core/lazy-panels.js";
import { state, ui } from "../core/ui-state.js";
import { t } from "../core/translations.js";
import { closeStrategyPopover, handleStrategyBarAction } from "../core/strategy-bar.js";
import { dismissFloatingLayers } from "../core/ui-events.js";
import { hideTooltipPortal } from "../core/tooltip-portal.js";
import { handleStrategyAction } from "../modals/strategy-modal.js";
import { clientActions, handleClientAction } from "../pages/upstreams/upstream-actions.js";
import { roleActions, handleRoleAction } from "../pages/roles/role-actions.js";
import { providerActions, handleProviderAction } from "../pages/providers/provider-actions.js";
import { settingsActions, handleSettingsAction } from "../pages/settings/settings-actions.js";
import { obsActions, handleObsAction } from "../pages/observability/obs-actions.js";
import {
  checkAppUpdates,
  cliUpgradeActions,
  getActivityView,
  getCliCatalogModal,
  getCliDetailModal,
  getExtensionsView,
  getPluginsView,
  updateActions,
} from "../core/view-bridges.js";
import { closeModal, notifyStore, setPage, tauriWindowCall } from "./store";

/** Delegated action router for legacy HTML fragments mounted inside React bridges. */
export async function legacyOnActionClick(event: MouseEvent): Promise<void> {
  const target = (event.target as Element | null)?.closest?.("[data-action]") as HTMLElement | null;
  if (dismissFloatingLayers(event.target)) scheduleNotify();
  if (!target) return;
  const action = target.dataset.action || "";

  if (action === "retry-lazy-panel") {
    void loadVisiblePanel(ui.page, true);
    return;
  }
  if (action.startsWith("ext-") && await getExtensionsView().handleAction(action, target)) return;
  if (action.startsWith("plugin-")) { await getPluginsView().handleAction(action, target); return; }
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
  if (clientActions.has(action)) { await handleClientAction(action, target); return; }
  if (roleActions.has(action)) { await handleRoleAction(action, target); return; }
  if (providerActions.has(action)) { await handleProviderAction(action, target); return; }
  if (settingsActions.has(action)) { await handleSettingsAction(action, target); return; }
  if (obsActions.has(action)) { await handleObsAction(action, target); return; }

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
      await api("/api/updates/open", { method: "POST", body: { url: target.dataset.url } }).catch((err: unknown) => showError("", err));
      return;
    case "toggle-privacy-mask":
      hideTooltipPortal();
      ui.privacyMask = !ui.privacyMask;
      try { localStorage.setItem("astand_privacy_mask", ui.privacyMask ? "1" : "0"); } catch { /* ignore */ }
      scheduleNotify();
      return;
    case "toggle-master":
      if (!state || ui.masterUpdate != null || ui.authError || ui.offline) return;
      ui.masterUpdate = !state.settings.enabled;
      scheduleNotify();
      try { await api("/api/settings", { method: "POST", body: { enabled: ui.masterUpdate } }).then(applyPayload); }
      catch (err) { showError("", err); }
      finally { ui.masterUpdate = null; scheduleNotify(); }
      return;
    case "goto-engine-setup":
      ui.picker = null;
      ui.page = "providers";
      ui.resetScroll = true;
      getCliCatalogModal().openCatalog("presets");
      scheduleNotify();
      return;
    case "overlay-bg":
      if (event.target === target) closeModal();
      return;
    case "close-modal":
      closeModal();
      return;
    case "nav": {
      const page = target.dataset.page as Parameters<typeof setPage>[0];
      if (page) setPage(page);
      closeStrategyPopover();
      return;
    }
    case "close-sidebar":
    case "toggle-sidebar":
      if (action === "close-sidebar" || window.matchMedia("(max-width: 860px)").matches) {
        ui.narrowSidebarOpen = action === "toggle-sidebar" && !ui.narrowSidebarOpen;
      } else {
        ui.sidebarCollapsed = !ui.sidebarCollapsed;
        try { localStorage.setItem("astand_sidebar_collapsed", ui.sidebarCollapsed ? "1" : "0"); } catch { /* ignore */ }
      }
      scheduleNotify();
      return;
    case "open-quota-engine": {
      const engineId = target.dataset.engine;
      if (!engineId) return;
      ui.page = "providers";
      ui.narrowSidebarOpen = false;
      ui.resetScroll = true;
      getCliDetailModal().openDetail(engineId);
      scheduleNotify();
      return;
    }
    case "cycle-theme":
      ui.theme = ui.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = ui.theme;
      try { localStorage.setItem("astand_theme", ui.theme); } catch { /* ignore */ }
      scheduleNotify();
      return;
    case "win-minimize":
      void tauriWindowCall("minimize");
      return;
    case "win-toggle-maximize":
      void tauriWindowCall("toggle_maximize");
      return;
    case "win-hide":
      void tauriWindowCall("hide");
      return;
    case "set-lang":
      void setLanguage(target.dataset.lang === "en" ? "en" : "zh").finally(() => scheduleNotify());
      return;
    case "set-theme":
      ui.theme = target.dataset.theme === "dark" ? "dark" : "light";
      document.documentElement.dataset.theme = ui.theme;
      scheduleNotify();
      return;
    case "retry-state":
      ui.authError = false;
      ui.offline = false;
      void refreshState();
      scheduleNotify();
      return;
    case "open-job": {
      const jobId = target.dataset.job;
      if (!jobId) return;
      ui.page = "activity";
      ui.modal = null;
      getActivityView().selectJob(jobId);
      scheduleNotify();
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
      } catch (err) { showError("", err); }
      return;
    }
    case "dismiss-interrupted": {
      const jobId = target.dataset.job;
      try {
        const res = await api("/api/dismiss-interrupted", { method: "POST", body: jobId ? { jobId } : {} });
        applyPayload(res);
        if (!res?.state) await refreshState({ silent: true });
      } catch (err) { showError("", err); }
      scheduleNotify();
      return;
    }
    case "confirm-run": {
      const run = ui.modal?.run;
      closeModal();
      if (typeof run === "function") Promise.resolve().then(run).catch((err) => showError("", err));
      return;
    }
    default:
      break;
  }
  scheduleNotify();
}

function scheduleNotify(): void {
  notifyStore();
}

export { getCliDetailModal, getActivityView };
