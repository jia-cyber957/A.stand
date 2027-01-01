import { isEn, t } from "../../core/translations.js";
import { cycleTheme, setLanguage, themeIcon, themeLabel } from "../../core/ui-runtime.js";
import { cliUpgradeProgress } from "../../modals/update-modal.js";
import { hideTooltipPortal } from "../../core/tooltip-portal.js";
import { setPrivacyMask } from "../../core/ui-runtime.js";
import { checkAppUpdates, cliUpgradeActions, isTauriShell, notifyStore, tauriWindowCall, useStoreSnapshot } from "../store";
import { Icon } from "./Icon";

export const BUILD_DISPLAY = typeof __ASTAND_BUILD_DISPLAY__ !== "undefined" ? __ASTAND_BUILD_DISPLAY__ : "";

/** Exact 38px single-line header; native window controls disabled in browsers. */
export function Topbar() {
  const { ui } = useStoreSnapshot();
  const tauri = isTauriShell();
  const updApp = ui.updates?.app?.hasUpdate ? ui.updates.app : null;
  const updCliCount = (Array.isArray(ui.updates?.clis) ? ui.updates.clis : []).filter((c: any) => c.hasUpdate).length;
  const hasAnyUpd = Boolean(updApp || updCliCount > 0);
  const progress = cliUpgradeProgress(ui.cliUpgrade);
  const upgrading = Boolean(progress?.active);
  const en = isEn();

  const updLabel = upgrading
    ? en ? `Upgrading ${progress!.index}/${progress!.total}` : `升级中 ${progress!.index}/${progress!.total}`
    : ui.checkingUpdates
      ? en ? "Checking…" : "检查中…"
      : updApp
        ? en ? `Update ${updApp.latestVersion}` : `更新 ${updApp.latestVersion}`
        : updCliCount > 0
          ? en ? `${updCliCount} CLI updates` : `${updCliCount} 更新`
          : en ? "Check updates" : "检查更新";
  const badgeTitle = upgrading
    ? (en ? "A background CLI upgrade is running. Click to review." : "后台正在升级 CLI，点击查看进度。")
    : (en ? "Check A.stand and CLI updates" : "检查 A.stand 本体与各 CLI 更新");
  const winDisabled = !tauri;
  const winSuffix = tauri ? "" : en ? " · desktop app only" : " · 仅桌面客户端可用";

  const toggleMask = () => {
    hideTooltipPortal();
    setPrivacyMask(!ui.privacyMask);
    notifyStore();
  };

  return (
    <header className="topbar" data-build={BUILD_DISPLAY}>
      <div className="topbar-drag" data-tauri-drag-region aria-hidden="true" />
      <div className="topbar-actions">
        <button type="button" className={`topbar-btn ${hasAnyUpd || upgrading ? "has-update" : ""} ${upgrading ? "upgrading" : ""}`.trim()} disabled={ui.checkingUpdates} title={badgeTitle} onClick={() => { void checkAppUpdates(); void cliUpgradeActions.refresh(); }}>
          <Icon name="upload" size={14} />
          {hasAnyUpd || ui.checkingUpdates || upgrading ? <span>{updLabel}</span> : null}
        </button>
        <button type="button" className={`topbar-btn ${ui.privacyMask ? "active" : ""}`.trim()} onClick={toggleMask} title={en ? "Gaussian-blur accounts, API keys and base URLs for screenshots" : "高斯模糊账号邮箱、密钥与接口地址，方便截图分享"}>
          <Icon name={ui.privacyMask ? "eyeOff" : "eye"} size={14} />
          <span>{en ? (ui.privacyMask ? "Masked" : "Mask") : ui.privacyMask ? "已打码" : "账号打码"}</span>
        </button>
        <button type="button" className="topbar-btn" onClick={() => void setLanguage(en ? "zh" : "en")} title={t("language")} aria-label={t("language")}>
          <span>{en ? "中" : "EN"}</span>
        </button>
        <button type="button" className="topbar-btn icon-only" onClick={() => cycleTheme()} title={`${t("themeToggle")} · ${themeLabel()}`} aria-label={t("themeToggle")}>
          <Icon name={themeIcon()} size={15} />
        </button>
      </div>
      <span className="topbar-divider" aria-hidden="true" />
      <div className="topbar-window" role="group" aria-label={en ? "Window controls" : "窗口控制"}>
        <button type="button" className="win-btn" disabled={winDisabled} aria-disabled={winDisabled} onClick={() => void tauriWindowCall("minimize")} title={(en ? "Minimize" : "最小化") + winSuffix} aria-label={en ? "Minimize" : "最小化"}>—</button>
        <button type="button" className="win-btn" disabled={winDisabled} aria-disabled={winDisabled} onClick={() => void tauriWindowCall("toggle_maximize")} title={(en ? "Maximize or restore" : "最大化 / 还原") + winSuffix} aria-label={en ? "Maximize or restore" : "最大化或还原"}>□</button>
        <button type="button" className="win-btn close" disabled={winDisabled} aria-disabled={winDisabled} onClick={() => void tauriWindowCall("hide")} title={(en ? "Hide to the system tray (the daemon keeps running)" : "隐藏到系统托盘（守护进程继续运行）") + winSuffix} aria-label={en ? "Hide to the system tray" : "隐藏到系统托盘"}>×</button>
      </div>
    </header>
  );
}
