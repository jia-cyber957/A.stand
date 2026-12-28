import { createActivityView } from "../pages/activity/activity-view.js";
import { createCliCatalogModal } from "../modals/cli-catalog-modal.js";
import { createCliDetailModal } from "../modals/cli-detail-modal.js";
import { createExtensionsView } from "../pages/extensions/extensions-view.js";
import { clientIconSvg, engineIconSvg, iconSvg, normalizeClientIconKey } from "./icons.js";
import { createCliUpgradeActions, createUpdateActions } from "../modals/update-modal.js";
import { findClient } from "../pages/upstreams/client-data.js";
import { esc, fmtCachePct, fmtCountdown, fmtDuration, fmtElapsedSec, fmtRelative, maskPrivacyText, roleName, statusTag } from "./formatting.js";
import { engineLabel, engineTag, roleQueue } from "./model-catalog.js";
import { createPluginsView } from "../pages/plugins/plugins-view.js";
import { engineCooldownModels, renderQuotaBars } from "./provider-quota.js";
import { isEn } from "./translations.js";
import { api, applyPayload, closeModal, copyText, openModal, refreshState, scheduleRender, showError, showToast } from "./ui-runtime.js";
import { state, ui } from "./ui-state.js";

let extensionsView = null;
let pluginsView = null;
let activityView = null;
let cliCatalogModal = null;
let cliDetailModal = null;

export function getCliCatalogModal() {
  if (!cliCatalogModal) {
    cliCatalogModal = createCliCatalogModal({
      esc,
      api,
      iconSvg,
      engineIconSvg,
      scheduleRender,
      openModal,
      closeModal,
      showToast,
      showError,
      copyText,
      isEn,
      getState: () => state,
      applyPayload,
      refreshState,
      engineLabel,
      engineTag,
    });
  }
  return cliCatalogModal;
}

export function getCliDetailModal() {
  if (!cliDetailModal) {
    cliDetailModal = createCliDetailModal({
      esc,
      api,
      iconSvg,
      engineIconSvg,
      scheduleRender,
      openModal,
      closeModal,
      showToast,
      showError,
      isEn,
      isMasked: () => Boolean(ui.privacyMask),
      maskText: maskPrivacyText,
      getState: () => state,
      applyPayload,
      refreshState,
      engineLabel,
      renderQuotaBars,
      renderLoginBar: (eid) => getCliCatalogModal().renderLoginBar(eid),
      renderInstallBar: (eid) => getCliCatalogModal().renderInstallBar(eid),
      roleQueue,
      engineCooldownModels,
      fmtCountdown,
      goToRoles: () => {
        ui.page = "roles";
        ui.resetScroll = true;
        scheduleRender();
      },
      getUpdates: () => ui.updates,
    });
  }
  return cliDetailModal;
}

export const updateActions = createUpdateActions({
  api,
  getUpdates: () => ui.updates,
  setInstallation(installation) {
    ui.updates = { ...ui.updates, installation };
    scheduleRender();
  },
});

/** #27 — background CLI upgrade queue; the run survives closing the modal. */
export const cliUpgradeActions = createCliUpgradeActions({
  api,
  getUpgrade: () => ui.cliUpgrade,
  setUpgrade(snapshot) {
    ui.cliUpgrade = snapshot || null;
  },
  scheduleRender,
  showError,
  showToast,
});

export async function checkAppUpdates() {
  if (ui.checkingUpdates) return;
  ui.checkingUpdates = true;
  scheduleRender();
  try {
    const res = await api("/api/updates/check?force=1");
    if (res?.ok) {
      // A portable shell may attach to an already running installed daemon.
      const shellKind = new URLSearchParams(location.search).get("shellInstallKind");
      const manualShell = ["portable-zip", "standalone-zip", "dev"].includes(shellKind);
      ui.updates = manualShell ? { ...res, installKind: shellKind, canInstallUpdate: false, installation: undefined } : res;
      openModal({ type: "update" });
      updateActions.resume();
    }
  } catch (err) {
    showError("", err);
  } finally {
    ui.checkingUpdates = false;
    scheduleRender();
  }
}

// The extensions page owns its own rendering; app.js only supplies the host bridge.
export function getExtensionsView() {
  if (!extensionsView) {
    extensionsView = createExtensionsView({
      esc,
      api,
      iconSvg,
      scheduleRender,
      openModal,
      closeModal,
      showToast,
      isEn,
      getState: () => state,
      refresh: () => refreshState({ silent: true }),
    });
  }
  return extensionsView;
}

export function getPluginsView() {
  return pluginsView ??= createPluginsView({ api, schedule: scheduleRender, ui, openModal, closeModal, showError, showToast });
}

// The live activity page owns Master-Detail selection, chat-stream grouping & zero-jump scroll.
export function getActivityView() {
  if (!activityView) {
    activityView = createActivityView({
      esc,
      api,
      iconSvg,
      clientIconSvg,
      engineIconSvg,
      engineLabel,
      normalizeClientIconKey,
      scheduleRender,
      showToast,
      showError,
      copyText,
      isEn,
      getState: () => state,
      findClient,
      roleName,
      statusTag,
      fmtElapsedSec,
      fmtDuration,
      fmtRelative,
      fmtPct: fmtCachePct,
      isMasked: () => Boolean(ui.privacyMask),
      maskText: maskPrivacyText,
      refreshState,
    });
  }
  return activityView;
}
