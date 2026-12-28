import { createStateHttpCache } from "./state-http-cache.js";
import { clearPanels, mergePanels, loadVisiblePanel, configurePanels } from "./lazy-panels.js";
import { installCompositionTracking, isComposing } from "./dom-state.js";
import { t } from "./translations.js";
import { setState, state, ui } from "./ui-state.js";
import { resolveApiBase } from "./default-endpoint.js";
import { createSseConnection } from "./sse-connection.js";

const API_BASE = resolveApiBase();

const TOKEN_STORAGE_KEY = "astand_ui_token";
const THEME_STORAGE_KEY = "astand_theme";
const PRIVACY_STORAGE_KEY = "astand_privacy_mask";
export const SIDEBAR_STORAGE_KEY = "astand_sidebar_collapsed";
export const sidebarViewport = window.matchMedia("(max-width: 860px)");
const REFRESH_DEBOUNCE_MS = 250;

const PAGES = ["clients", "activity", "roles", "extensions", "providers", "observability", "settings", "plugins"];

let uiToken = "";
let authGeneration = 0;
const stateHttpCache = createStateHttpCache();
let appliedSnapshotETag = "";
let refreshTimer = null;
let refreshInFlight = false;
let pendingRefresh = false;
let renderQueued = false;
let renderDeferredByIme = false;
let appliedDomainVersions = null;
/* 2026-12-13 — one response object is applied at most once per auth generation.
   `api()` consumes a write's light snapshot and its caller (`saveSettings` and the
   other write paths) calls `applyPayload(res)` on the very same object; write
   snapshots carry no `_snapshotETag`, so the ETag guard cannot catch the replay.
   Identity, not content: a different object with equal content still applies. */
const appliedSnapshots = new WeakMap();
/* #44 fix-1 — connection generation. `domainVersions` are only meaningful
   within one daemon connection epoch: a restart resets them to zero, so a
   colliding vector proves nothing about payload identity. The SSE tick
   dedupe anchor therefore belongs to a generation — every new connection
   (and every dropped stream) bumps the generation, clears the anchor, and
   invalidates refreshes still in flight from the previous connection. */
let connectionGeneration = 0;
let refreshSeq = 0;

export const getQuotaEpoch = () => `${authGeneration}:${connectionGeneration}`;

function resetConnectionAnchor() {
  connectionGeneration += 1;
  appliedDomainVersions = null;
  refreshInFlight = false;
  pendingRefresh = false;
}

/* #44 — track IME composition for the whole document lifetime. While the
   user is composing, renders still run: the partition renderer protects the
   zone holding the composing node and only that zone's structural patch is
   deferred. The compositionend idle callback flushes exactly one coalesced
   follow-up render, which then draws the current draft models into the
   fresh structure. (Final blocker: this used to defer the whole page.) */
try {
  installCompositionTracking(typeof document !== "undefined" ? document : null, () => {
    if (!renderDeferredByIme) return;
    renderDeferredByIme = false;
    scheduleRender();
  });
} catch { /* non-DOM hosts (unit stubs) simply skip tracking */ }

function readUiToken() {
  let token = "";
  try {
    const url = new URL(window.location.href);
    const fromQuery = url.searchParams.get("uiToken");
    if (fromQuery) {
      token = fromQuery;
      try {
        sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
      } catch {
        /* ignore */
      }
      url.searchParams.delete("uiToken");
      const qs = url.searchParams.toString();
      const next = `${url.pathname}${qs ? `?${qs}` : ""}${url.hash || ""}`;
      try {
        history.replaceState(null, "", next);
      } catch {
        /* file:// origins may reject this */
      }
    }
  } catch {
    /* ignore */
  }
  if (!token) {
    try {
      token = sessionStorage.getItem(TOKEN_STORAGE_KEY) || "";
    } catch {
      /* ignore */
    }
  }
  return token;
}

export async function api(path, options = {}) {
  const requestToken = uiToken;
  const requestAuthGeneration = authGeneration;
  const requestStateSequence = refreshSeq;
  const stateRead = path.split("?")[0] === "/api/state" && (!options.method || options.method === "GET");
  const headers = { Accept: "application/json" };
  if (stateRead && !/[?&](forceDetect|fetchRateLimits)=1/.test(path)) {
    const etag = stateHttpCache.validator(requestToken);
    if (etag) headers["If-None-Match"] = etag;
  }
  if (uiToken) headers["X-Astand-UI-Token"] = uiToken;
  let body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${API_BASE}${path}`, {
    method: options.method || "GET",
    headers,
    body,
    cache: "no-store",
    credentials: "same-origin",
  });
  if (requestToken !== uiToken || requestAuthGeneration !== authGeneration) throw new Error("Authentication session changed");
  if (stateRead && requestStateSequence !== refreshSeq) throw new Error("Superseded state response");
  if (res.status === 304 && stateRead) return stateHttpCache.reuse(requestToken);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (requestToken !== uiToken || requestAuthGeneration !== authGeneration) throw new Error("Authentication session changed");
  if (stateRead && requestStateSequence !== refreshSeq) throw new Error("Superseded state response");
  if (res.status === 401 || res.status === 403) {
    if (!ui.authError) runtime.onQuotaAuthorizationLost?.();
    ui.authError = true;
    stateHttpCache.clear();
    clearPanels();
    throw Object.assign(new Error(data?.error || "unauthorized"), { status: res.status });
  }
  if (!res.ok) {
    throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data });
  }
  if (stateRead) {
    const etag = res.headers.get("etag");
    stateHttpCache.remember(requestToken, etag, data);
    if (etag && data) data._snapshotETag = etag;
  } else if (options.method && options.method !== "GET" && !ui.trayMode && data?.state?.settings) {
    // Consume a write's light snapshot before its delayed SSE replay can arrive.
    refreshSeq++;
    refreshInFlight = false;
    pendingRefresh = false;
    const changed = Object.keys(data.state.domainVersions || {}).filter(domain => data.state.domainVersions[domain] !== appliedDomainVersions?.[domain]);
    applyPayload(data);
    if (changed.length) runtime.onDomainsChanged?.(changed, data.state.domainVersions, []);
  }
  return data;
}

export function applyPayload(payload) {
  if (!payload) return null;
  const next = payload.state && payload.state.settings ? payload.state : payload.settings ? payload : null;
  if (!next) return null;
  applyState(next);
  return next;
}

/* ==========================================================================
   State
   ========================================================================== */
function applyState(next) {
  if (!next || typeof next !== "object") return;
  // Only the strong content validator proves an unchanged snapshot. Versions
  // alone cannot detect forced probes or time-varying cooldowns.
  const versions = next.domainVersions && typeof next.domainVersions === "object" ? next.domainVersions : null;
  const recovering = ui.offline || ui.authError;
  // Identity dedupe is unconditional: a write response already applied by `api()` must
  // never be applied again by its caller even while `offline`/`authError` is being cleared.
  if (appliedSnapshots.get(next) === authGeneration) return;
  if (!recovering && next._snapshotETag && next._snapshotETag === appliedSnapshotETag) return;
  appliedSnapshotETag = next._snapshotETag || "";
  appliedSnapshots.set(next, authGeneration);
  const previous = state;
  setState(mergePanels(next));
  runtime.onQuotaAccountState?.(previous, state);
  if (versions) appliedDomainVersions = { ...versions };
  ui.offline = false;
  ui.authError = false;
  ui.fatal = null;
  if (!PAGES.includes(ui.page)) ui.page = "roles";
  void loadVisiblePanel(ui.page);
  if (ui.page === "activity") runtime.onActivityState();
  scheduleRender(false);
}

function syncNativeWindowTheme(resolved) {
  if (!uiToken) return;
  api("/api/ui-theme", { method: "POST", body: { theme: resolved } }).catch(() => {});
}

/** #48 — only light/dark exist; any legacy value (incl. "system") falls back to light. */
export function normalizeTheme(value) {
  return value === "dark" ? "dark" : "light";
}

export function applyTheme() {
  ui.theme = normalizeTheme(ui.theme);
  const resolved = ui.theme;
  document.documentElement.dataset.theme = resolved;
  syncNativeWindowTheme(resolved);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, resolved);
  } catch {
    /* ignore */
  }
}

export function cycleTheme() {
  ui.theme = normalizeTheme(ui.theme) === "light" ? "dark" : "light";
  applyTheme();
  scheduleRender();
}

export function themeIcon() {
  return normalizeTheme(ui.theme) === "dark" ? "moon" : "sun";
}

export function themeLabel() {
  return normalizeTheme(ui.theme) === "dark" ? t("themeDark") : t("themeLight");
}

export function showToast(message, kind = "ok") {
  ui.toast = String(message || "");
  ui.toastKind = kind;
  if (ui.toastTimer) clearTimeout(ui.toastTimer);
  scheduleRender();
  ui.toastTimer = setTimeout(() => {
    ui.toast = "";
    ui.toastTimer = null;
    scheduleRender();
  }, 2600);
}

export function showError(prefix, err) {
  const detail = err?.message || String(err || "");
  showToast(prefix ? t("toastError", detail) : detail, "error");
}

export async function copyText(text, okMessage) {
  const value = String(text || "");
  if (!value) return;
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "readonly");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch {
      ok = false;
    }
  }
  showToast(ok ? okMessage || t("copied") : t("saveFailed"), ok ? "ok" : "error");
}

let localRenderVersion = 0;
export function getLocalRenderVersion() { return localRenderVersion; }
export function scheduleRender(localChange = true) {
  if (localChange) localRenderVersion++;
  // #44 final blocker — never freeze the whole page for IME composition.
  // Rendering proceeds so unrelated zones (sidebar, topbar, toast, other
  // pages' chrome) update live; the partition renderer refuses to touch the
  // zone/shell holding the composing node, leaving its signature stale.
  // Remember that a follow-up render is owed so compositionend patches that
  // zone exactly once (also when composition started after this call queued
  // its frame — re-checked at flush time below).
  if (isComposing()) renderDeferredByIme = true;
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (isComposing()) renderDeferredByIme = true;
    runtime.render();
  });
}

export async function refreshState(options = {}) {
  if (refreshInFlight) {
    pendingRefresh = true;
    return;
  }
  refreshInFlight = true;
  const seq = ++refreshSeq;
  const generation = connectionGeneration;
  const params = new URLSearchParams();
  params.set("forceDetect", options.forceDetect ? "1" : "0");
  params.set("fetchRateLimits", options.fetchRateLimits ? "1" : "0");
  // A response is only current if no newer refresh superseded it and the
  // connection epoch has not changed underneath it (fix-1: a late response
  // from the previous connection must never overwrite the new epoch).
  const isCurrent = () => seq === refreshSeq && generation === connectionGeneration;
  try {
    const data = await api(`/api/state?${params.toString()}`);
    if (!isCurrent()) return;
    if (data && data.settings) {
      applyState(data);
    } else if (data && data.state && data.state.settings) {
      applyState(data.state);
    } else {
      ui.offline = true;
      scheduleRender();
    }
  } catch (err) {
    if (!isCurrent()) return;
    if (err?.status === 401 || err?.status === 403) {
      ui.authError = true;
    } else {
      ui.offline = true;
    }
    if (!options.silent) scheduleRender();
  } finally {
    if (seq === refreshSeq) {
      refreshInFlight = false;
      if (pendingRefresh) {
        pendingRefresh = false;
        scheduleRefresh(0);
      }
    }
  }
}

function scheduleRefresh(delay = REFRESH_DEBOUNCE_MS) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshState({ silent: true });
  }, delay);
}

let systemPathsPromise = null;
let systemPathsFailed = false;

/**
 * #55A compat — `/api/state` no longer ships local absolute paths (dataDir &co).
 * Read them on demand from the controlled paths endpoint; failures degrade to
 * the existing "—" placeholder instead of breaking the settings page.
 */
export function ensureSystemPaths() {
  if ((state?.dataDir || state?.daemon?.dataDir || ui.systemPaths?.dataDir) || systemPathsPromise || systemPathsFailed) return;
  systemPathsPromise = api("/api/system/paths")
    .then((data) => {
      const paths = data?.paths && typeof data.paths === "object" ? data.paths : data;
      if (paths && typeof paths === "object" && !Array.isArray(paths)) {
        ui.systemPaths = paths;
        scheduleRender(false);
      }
    })
    .catch(() => { systemPathsFailed = true; })
    .finally(() => { systemPathsPromise = null; });
}

const connection = createSseConnection({
  apiBase: API_BASE,
  getUiToken: () => uiToken,
  resetConnectionAnchor,
  getAppliedDomainVersions: () => appliedDomainVersions,
  getRuntime: () => runtime,
  refreshState: (options) => refreshState(options),
  scheduleRefresh: (delay) => scheduleRefresh(delay),
});

export function startPolling() { connection.startPolling(); }
export function connectEvents() { connection.connectEvents(); }
export function watchSseStaleness() { connection.watchSseStaleness(); }

export function openModal(modal) {
  ui.modal = modal;
  scheduleRender();
}

export function closeModal() {
  ui.modal = null;
  ui.setupTab = "prompt";
  ui.jobDetail = null;
  ui.jobError = "";
  runtime.resetExtensions();
  scheduleRender();
}

export function askConfirm({ title, message, confirmLabel, danger, run }) {
  openModal({ type: "confirm", title, message, confirmLabel, danger, run });
}

export async function saveSettings(patch) {
  try {
    const res = await api("/api/settings", { method: "POST", body: patch });
    // Tray popover writes must never apply or render the main console state.
    if (ui.trayMode) return true;
    const next = applyPayload(res);
    if (!next) await refreshState({ silent: true });
    return true;
  } catch (err) {
    showError("", err);
    if (!ui.trayMode) await refreshState({ silent: true });
    return false;
  }
}

export async function setLanguage(lang) {
  if (!state) return;
  const previous = state.settings.lang;
  state.settings.lang = lang;
  scheduleRender();
  const ok = await saveSettings({ lang });
  if (!ok) {
    if (state?.settings) state.settings.lang = previous;
    scheduleRender();
  }
}

export function loadPreferences() {
  try {
    const theme = localStorage.getItem(THEME_STORAGE_KEY);
    ui.theme = normalizeTheme(theme);
  } catch {
    /* ignore */
  }
  try {
    ui.sidebarCollapsed = localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    /* ignore */
  }
  try {
    ui.privacyMask = localStorage.getItem(PRIVACY_STORAGE_KEY) === "1";
  } catch {
    /* ignore */
  }
}

/** Persist the opt-in Magpie blur switch (default off). */
export function setPrivacyMask(on) {
  ui.privacyMask = Boolean(on);
  try {
    localStorage.setItem(PRIVACY_STORAGE_KEY, ui.privacyMask ? "1" : "0");
  } catch {
    /* ignore */
  }
}

let runtime;
export function configureRuntime(callbacks) { runtime = callbacks; configurePanels({ api, scheduleRender }); }
export function initializeUiToken() {
  authGeneration++;
  uiToken = readUiToken();
  stateHttpCache.clear();
  clearPanels();
  appliedSnapshotETag = "";
  resetConnectionAnchor();
  setState(null);
  runtime.onQuotaAuthorizationLost?.();
}
export function hasUiToken() { return Boolean(uiToken); }
