import { iconSvg } from "./icons.js";
import { renderStrategyModal } from "../modals/strategy-modal.js";
import { cliUpgradeProgress, renderUpdateModal } from "../modals/update-modal.js";
import { renderChannelModal } from "../pages/providers/channel-form.js";
import { esc, modalHeader, overlayShell } from "./formatting.js";
import { isEn, t } from "./translations.js";
import { themeIcon, themeLabel } from "./ui-runtime.js";
import { state, ui } from "./ui-state.js";
import { renderClientDrawer, renderSetupModal } from "../pages/upstreams/upstreams-view.js";
import { getCliCatalogModal, getCliDetailModal, getExtensionsView, getPluginsView } from "./view-bridges.js";

export function navItem(page, icon, label, badge) {
  return `<button class="nav-item ${ui.page === page ? "active" : ""}" data-action="nav" data-page="${page}" title="${esc(label)}">
    <span class="nav-icon">${iconSvg(icon)}</span>
    <span class="nav-label">${esc(label)}</span>
    ${badge || ""}</button>`;
}

export function navGroup(label, items) {
  return `<div class="nav-group">
    <div class="nav-group-label">${esc(label)}</div>
    ${items.join("")}</div>`;
}

/** Tauri injects `__TAURI_INTERNALS__` on every webview load, even with `withGlobalTauri: false`. */
function isTauriShell() {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

/**
 * #33 — the one and only 38px site topbar.
 *
 * The host `<header class="topbar">` lives in `app.js`; this function returns only its inner
 * layout, so the console never nests a second `<header>` or renders a breadcrumb row again.
 * The left/middle blank strip is a native drag region (double-click toggles maximize); every
 * control sits outside it so clicks are never swallowed by the window drag handler.
 */
export function renderTopbar() {
  const tauri = isTauriShell();
  const updApp = ui.updates?.app?.hasUpdate ? ui.updates.app : null;
  const updCliCount = (ui.updates?.clis || []).filter((c) => c.hasUpdate).length;
  const hasAnyUpd = Boolean(updApp || updCliCount > 0);
  // #27 — a running background CLI upgrade takes over the badge with live progress.
  const progress = cliUpgradeProgress(ui.cliUpgrade);
  const upgrading = Boolean(progress?.active);
  const updLabel = upgrading
    ? isEn() ? `Upgrading ${progress.index}/${progress.total}` : `升级中 ${progress.index}/${progress.total}`
    : ui.checkingUpdates
    ? isEn() ? "Checking…" : "检查中…"
    : updApp
    ? isEn() ? `Update ${updApp.latestVersion}` : `更新 ${updApp.latestVersion}`
    : updCliCount > 0
    ? isEn() ? `${updCliCount} CLI updates` : `${updCliCount} 更新`
    : isEn() ? "Check updates" : "检查更新";
  const badgeTitle = upgrading
    ? (isEn() ? "A background CLI upgrade is running. Click to review." : "后台正在升级 CLI，点击查看进度。")
    : (isEn() ? "Check A.stand and CLI updates" : "检查 A.stand 本体与各 CLI 更新");

  // #33 — the window controls keep their Windows layout in a plain browser too, but are disabled
  // (and every action is a silent no-op) because there is no native window to control there.
  const winDisabled = tauri ? "" : ` disabled aria-disabled="true"`;
  const winSuffix = tauri ? "" : isEn() ? " · desktop app only" : " · 仅桌面客户端可用";
  return `<div class="topbar-drag" data-tauri-drag-region aria-hidden="true"></div>
    <div class="topbar-actions">
      <button class="topbar-btn ${hasAnyUpd || upgrading ? "has-update" : ""} ${upgrading ? "upgrading" : ""}" data-action="check-updates" ${ui.checkingUpdates ? "disabled" : ""} title="${esc(badgeTitle)}">
        ${iconSvg("upload", 14)}
        ${hasAnyUpd || ui.checkingUpdates || upgrading ? `<span>${esc(updLabel)}</span>` : ""}
      </button>
      <button class="topbar-btn ${ui.privacyMask ? "active" : ""}" data-action="toggle-privacy-mask" title="${esc(isEn() ? "Gaussian-blur accounts, API keys and base URLs for screenshots" : "高斯模糊账号邮箱、密钥与接口地址，方便截图分享")}">
        ${iconSvg(ui.privacyMask ? "eyeOff" : "eye", 14)}
        <span>${esc(isEn() ? (ui.privacyMask ? "Masked" : "Mask") : ui.privacyMask ? "已打码" : "账号打码")}</span>
      </button>
      <button class="topbar-btn" data-action="set-lang" data-lang="${isEn() ? "zh" : "en"}" title="${esc(t("language"))}">
        <span>${isEn() ? "中文" : "EN"}</span>
      </button>
      <button class="topbar-btn icon-only" data-action="cycle-theme" title="${esc(`${t("themeToggle")} · ${themeLabel()}`)}" aria-label="${esc(t("themeToggle"))}">
        ${iconSvg(themeIcon(), 15)}
      </button>
    </div>
    <span class="topbar-divider" aria-hidden="true"></span>
    <div class="topbar-window" role="group" aria-label="${esc(isEn() ? "Window controls" : "窗口控制")}">
      <button class="win-btn" data-action="win-minimize"${winDisabled} title="${esc((isEn() ? "Minimize" : "最小化") + winSuffix)}" aria-label="${esc(isEn() ? "Minimize" : "最小化")}">—</button>
      <button class="win-btn" data-action="win-toggle-maximize"${winDisabled} title="${esc((isEn() ? "Maximize or restore" : "最大化 / 还原") + winSuffix)}" aria-label="${esc(isEn() ? "Maximize or restore" : "最大化或还原")}">□</button>
      <button class="win-btn close" data-action="win-hide"${winDisabled} title="${esc((isEn() ? "Hide to the system tray (the daemon keeps running)" : "隐藏到系统托盘（守护进程继续运行）") + winSuffix)}" aria-label="${esc(isEn() ? "Hide to the system tray" : "隐藏到系统托盘")}">×</button>
    </div>`;
}

export function renderBlockedState(icon, title, desc, allowRetry) {
  return `<div class="content-inner">
    <div class="card pad" style="text-align:center;padding:44px 24px">
      <div class="empty-icon" style="margin:0 auto 14px;width:44px;height:44px;border-radius:50%;display:grid;place-items:center;background:var(--bg-subtle);border:1px solid var(--border);color:var(--ink-3)">${iconSvg(icon, 20)}</div>
      <h2 style="font-size:14px;font-weight:650;margin-bottom:6px">${esc(title)}</h2>
      <p style="font-size:12px;color:var(--ink-2);line-height:1.6;max-width:420px;margin:0 auto 16px">${esc(desc)}</p>
      ${allowRetry ? `<button class="btn primary" data-action="retry-state">${iconSvg("refresh")} ${esc(t("retry"))}</button>` : ""}
    </div>
  </div>`;
}

export function renderMasterCard(collapsed) {
  const on = ui.masterUpdate ?? Boolean(state?.settings?.enabled);
  const description = !state ? t("loading") : on ? t("on") : t("off");
  // Single-line label, matching the tray popover and roles-queue-v3.html; the state stays in the tooltip.
  const label = `${t("masterTitle")} · ${description}`;
  const disabled = !state || ui.masterUpdate != null || ui.authError || ui.offline;
  const attrs = `data-action="toggle-master" role="switch" aria-checked="${on}" aria-label="${esc(label)}" title="${esc(label)}" ${disabled ? "disabled" : ""}`;
  if (collapsed) return `<button class="sidebar-power compact ${on ? "on" : ""}" ${attrs}>${iconSvg("power", 16)}<span class="power-dot"></span></button>`;
  return `<div class="sidebar-power ${on ? "on" : ""}">
    ${iconSvg("power", 16)}
    <div class="sidebar-power-label"><strong>${esc(t("masterTitle"))}</strong></div>
    <button class="switch sm ${on ? "on" : ""}" ${attrs}></button>
  </div>`;
}

export function renderOverlay() {
  const modal = ui.modal;
  if (!modal) return "";
  if (modal.type === "update") return renderUpdateModal(ui.updates, { esc, isEn, modalHeader, overlayShell, upgrade: ui.cliUpgrade });
  if (modal.type === "client") return renderClientDrawer(modal);
  if (modal.type === "setup") return renderSetupModal();
  if (modal.type === "routing-note") {
    const title = isEn() ? "Temporary note" : "临时调度小纸条";
    return overlayShell(`<div class="modal narrow" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      ${modalHeader(title)}
      <div class="modal-body">
        <textarea class="textarea" data-ui="note-draft" data-focus-key="note-draft" aria-label="${esc(title)}" maxlength="200" rows="5" placeholder="${esc(isEn() ? "One scheduling preference…" : "例如：本轮优先安排 T2 模型")}" autocomplete="off">${esc(modal.draft)}</textarea>
      </div>
      <div class="modal-foot">
        <div class="spacer"></div><button class="btn" data-action="close-modal">${esc(t("cancel"))}</button>
        <button class="btn primary" data-action="save-note">${isEn() ? "Save" : "保存生效"}</button>
      </div>
    </div>`);
  }
  if (modal.type === "strategy") return renderStrategyModal(modal);
  if (modal.type === "channel") return renderChannelModal();
  if (modal.type === "cli-catalog") return getCliCatalogModal().renderModal(overlayShell, modalHeader);
  if (modal.type === "cli-detail") return getCliDetailModal().renderModal(overlayShell);
  if (modal.type === "extension") return getExtensionsView().renderModal(modal);
  if (modal.type === "plugin") return getPluginsView().renderModal(modal);
  if (modal.type === "confirm") return renderConfirmModal();
  return "";
}

function renderConfirmModal() {
  const modal = ui.modal;
  return overlayShell(`<div class="modal narrow" role="dialog" aria-modal="true" aria-label="${esc(modal.title)}">
    ${modalHeader(modal.title)}
    <div class="modal-body">
      <p style="font-size:12px;color:var(--ink-2);line-height:1.6">${esc(modal.message)}</p>
    </div>
    <div class="modal-foot">
      <div class="spacer"></div>
      <button class="btn" data-action="close-modal">${esc(t("cancel"))}</button>
      <button class="btn ${modal.danger ? "danger" : "primary"}" data-action="confirm-run">${esc(modal.confirmLabel || t("confirm"))}</button>
    </div>
  </div>`);
}
