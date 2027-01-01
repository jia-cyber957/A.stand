import { useSyncExternalStore } from "react";
import { state as legacyState, ui as legacyUi } from "../core/ui-state.js";
import { loadVisiblePanel } from "../core/lazy-panels.js";
import { clearQuotas, invalidateChangedQuotaAccounts, refreshQuotas } from "../core/quota-store.js";
import { closeStrategyPopover } from "../core/strategy-bar.js";
import { resolveApiBase } from "../core/default-endpoint.js";
import {
  api,
  closeModal as runtimeCloseModal,
  configureRuntime,
  loadPreferences,
  openModal as runtimeOpenModal,
  refreshState,
  saveSettings,
  scheduleRender,
  showError,
  showToast,
} from "../core/ui-runtime.js";
import {
  checkAppUpdates,
  cliUpgradeActions,
  getActivityView,
  getExtensionsView,
  getPluginsView,
} from "../core/view-bridges.js";
import { loadPricing } from "../pages/settings/pricing-actions.js";
import type { AppState, PageId, StoreSnapshot, UiModal, UiState } from "./types";

const TOKEN_STORAGE_KEY = "astand_ui_token";
const PAGE_IDS: PageId[] = [
  "clients", "activity", "roles", "extensions", "providers", "observability", "settings", "plugins",
];

let storeVersion = 0;
let listeners = new Set<() => void>();
let snapshot: StoreSnapshot = { version: 0, state: (legacyState as AppState | null), ui: legacyUi as UiState };

export function notifyStore(): void {
  storeVersion += 1;
  snapshot = { version: storeVersion, state: legacyState as AppState | null, ui: legacyUi as UiState };
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot(): StoreSnapshot {
  return snapshot;
}

export function useStoreSnapshot(): StoreSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Read the persisted UI token even after `initializeUiToken()` stripped it from location.href. */
export function getStoredUiToken(): string {
  try {
    const saved = window.sessionStorage?.getItem(TOKEN_STORAGE_KEY);
    if (saved) return saved;
  } catch { /* sessionStorage may be unavailable */ }
  try {
    return new URL(window.location.href).searchParams.get("uiToken") || "";
  } catch {
    return "";
  }
}

export function isTauriShell(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

/** Native window plugin bridge; silent no-op in a plain browser. */
export function tauriWindowCall(command: string, extra: Record<string, unknown> = {}): Promise<boolean> {
  const internals = typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : undefined;
  if (!internals?.invoke) return Promise.resolve(false);
  const label = internals.metadata?.currentWindow?.label || "main";
  return Promise.resolve(internals.invoke(`plugin:window|${command}`, { label, ...extra }))
    .then(() => true)
    .catch(() => false);
}

/** Tray action navigation URL rebuilt from the stored token (never the stripped href). */
export function buildTrayActionUrl(action: string): string {
  const current = new URL(window.location.href);
  const base = resolveApiBase();
  const origin = current.origin && current.origin !== "null"
    ? current.origin
    : base ? new URL(base).origin : "http://localhost";
  return `${origin}/?view=tray-popover&uiToken=${encodeURIComponent(getStoredUiToken())}&trayAction=${action}`;
}

export function setPage(page: PageId): void {
  if (!PAGE_IDS.includes(page)) return;
  closeStrategyPopover();
  legacyUi.page = page;
  legacyUi.narrowSidebarOpen = false;
  legacyUi.modal = null;
  legacyUi.picker = null;
  legacyUi.jobDetail = null;
  getExtensionsView().reset();
  legacyUi.scrollTop = 0;
  legacyUi.resetScroll = true;
  if (page === "activity") getActivityView().onStateUpdated();
  if (page === "settings") void loadPricing();
  void loadVisiblePanel(page);
  scheduleRender();
  notifyStore();
}

export function openModal(modal: UiModal): void {
  runtimeOpenModal(modal);
  notifyStore();
}

export function closeModal(): void {
  runtimeCloseModal();
  notifyStore();
}

export function markReactMounted(): void {
  window.__ASTAND_REACT_MOUNTED__ = true;
}

export function setToast(message: string, kind: "ok" | "error" = "ok"): void {
  showToast(message, kind);
  notifyStore();
}

export async function toggleMaster(): Promise<void> {
  if (!legacyState || legacyUi.masterUpdate != null || legacyUi.authError || legacyUi.offline) return;
  legacyUi.masterUpdate = !legacyState.settings.enabled;
  notifyStore();
  try {
    await saveSettings({ enabled: legacyUi.masterUpdate });
  } finally {
    legacyUi.masterUpdate = null;
    scheduleRender();
    notifyStore();
  }
}

let runtimeConfigured = false;
export function ensureRuntimeConfigured(): void {
  if (runtimeConfigured) return;
  runtimeConfigured = true;
  configureRuntime({
    render: notifyStore,
    onActivityState: () => getActivityView().onStateUpdated(),
    resetExtensions: () => getExtensionsView().reset(),
    onQuotaAuthorizationLost: clearQuotas,
    onQuotaAccountState: invalidateChangedQuotaAccounts,
    onQuotasUpdated: (version: unknown) => {
      void refreshQuotas(version);
      getPluginsView().quotaUpdated();
    },
    onDomainsChanged: (domains: string[], versions: Record<string, number>, reasons: string[] = []) => {
      if (reasons.includes("cli_upgrade")) void cliUpgradeActions.follow();
      if (!domains.includes("quotas")) return;
      void refreshQuotas(versions?.quotas);
      getPluginsView().quotaUpdated();
    },
  });
}

export { api, checkAppUpdates, cliUpgradeActions, refreshQuotas, refreshState };
ensureRuntimeConfigured();
