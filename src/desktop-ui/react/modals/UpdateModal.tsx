import { useEffect } from "react";
import { ui } from "../../core/ui-state.js";
import { api, showError } from "../../core/ui-runtime.js";
import { isEn, t } from "../../core/translations.js";
import { bilingual } from "../../core/formatting.js";
import { cliUpgradeProgress, cliUpgradeStatusLabel } from "../../modals/update-modal.js";
import { updateActions, cliUpgradeActions } from "../../core/view-bridges.js";
import { ModalShell } from "../components/ModalShell";
import { closeModal, useStoreSnapshot } from "../store";
import type { UiModal } from "../types";

const BUSY_PHASES = new Set(["downloading", "verifying", "ready_to_restart", "installing"]);

/** App + CLI update modal with live installation/upgrade status polling. */
export function UpdateModal({ modal }: { modal: UiModal }) {
  useModalDataPolling();
  return <UpdateModalBody key={modal.type} en={isEn()} />;
}

function useModalDataPolling() {
  useEffect(() => {
    updateActions.resume();
    void cliUpgradeActions.refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void cliUpgradeActions.refresh();
    }, 2000);
    return () => window.clearInterval(timer);
  }, []);
}

function UpdateModalBody({ en }: { en: boolean }) {
  const { ui: uiState } = useStoreSnapshot();
  const updates = uiState.updates || ui.updates || {};
  const app = updates.app || {};
  const upgrade = uiState.cliUpgrade ?? ui.cliUpgrade;
  const progress = cliUpgradeProgress(upgrade);
  const installation = updates.installation || { phase: "idle", percent: 0 };
  const busy = BUSY_PHASES.has(installation.phase);
  const canInstall = updates.installKind === "nsis" && updates.canInstallUpdate !== false && app.hasUpdate && app.assets?.installerExeUrl;
  const zipEdition = ["portable-zip", "standalone-zip"].includes(updates.installKind);
  const assets = app.assets || {};
  const currentText = app.currentVersion ? `v${String(app.currentVersion).replace(/^v/i, "")}` : "—";
  const latestText = app.latestVersion ? `v${String(app.latestVersion).replace(/^v/i, "")}` : "";
  const title = app.hasUpdate && latestText ? (en ? `Update to ${latestText}` : `更新到 ${latestText}`) : (en ? "Updates" : "检查更新");
  const subtitle = app.hasUpdate && latestText
    ? (en ? `Changes since ${currentText}` : `自 ${currentText} 以来的更新内容`)
    : !app.latestVersion ? (en ? "Latest release unavailable" : "暂时无法获取最新版本") : (en ? "A.stand is up to date" : "A.stand 已是最新版本");

  const engines = (Array.isArray(updates.clis) ? updates.clis : []).filter((cli: any) => cli && (cli.hasUpdate || cli.inAppUpgradable));
  const statusText: Record<string, string> = {
    downloading: en ? "Downloading installer…" : "正在下载安装包…",
    verifying: en ? "Verifying installer…" : "正在校验安装包…",
    ready_to_restart: en ? "Verified. Waiting for active jobs to finish…" : "校验完成，正在等待运行中的任务结束…",
    installing: en ? "Installing and restarting…" : "正在安装并重启…",
    failed: en ? "The update could not be completed." : "更新未完成。",
  };
  const links: [string, string, string][] = [
    [!zipEdition && (!canInstall || installation.phase === "failed") ? assets.installerExeUrl : "", en ? "Installer (setup.exe)" : "安装程序（setup.exe）", canInstall ? "" : "primary"],
    [assets.standaloneZipUrl, en ? "Green Portable (.zip)" : "绿色便携版", ""],
    [assets.portableZipUrl, en ? "Light Portable (.zip)" : "轻量便携版", ""],
    [app.releaseUrl, en ? "Release Page" : "发布页面", ""],
  ];
  const openUrl = (url: string) => {
    void api("/api/updates/open", { method: "POST", body: { url } }).catch((err) => showError("", err));
  };

  return (
    <ModalShell
      title={title}
      subtitle={subtitle}
      variant="wide"
      footer={
        <>
          <button type="button" className="btn sm" onClick={() => closeModal()}>{app.hasUpdate ? (en ? "Later" : "稍后") : (en ? "Close" : "关闭")}</button>
          <div className="spacer" />
          {canInstall ? <button type="button" className="btn sm primary" disabled={busy} onClick={() => void updateActions.install()}>{en ? "Update & Restart" : "立即更新并重启"}</button> : null}
          {links.filter(([url]) => Boolean(url)).map(([url, label, variant]) => (
            <button key={label} type="button" className={`btn sm ${variant}`.trim()} onClick={() => openUrl(url)}>{label}</button>
          ))}
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <div className="field-row">
          <span>{en ? "Current version" : "当前版本"} <strong>{currentText}</strong></span>
          <span>{en ? "Latest version" : "最新版本"} <strong>{latestText || "—"}</strong></span>
        </div>
        <section>
          <h3 className="field-label">{en ? "Release notes" : "更新内容"}</h3>
          <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 240, overflowY: "auto", lineHeight: 1.55 }}>{app.releaseNotes || (en ? "No release notes available." : "暂无更新日志。")}</div>
        </section>
        {engines.length ? (
          <section>
            <div className="field-row">
              <h3 className="field-label">{en ? "CLI engine updates" : "CLI 引擎更新"}</h3>
              <div className="spacer" />
              <button type="button" className="btn xs primary" disabled={Boolean(progress?.active) || !engines.some((c: any) => c.hasUpdate)} onClick={() => void cliUpgradeActions.start({ all: true })}>
                {en ? "Upgrade all" : "全部升级"}
              </button>
            </div>
            <ul className="cli-upgrade-list">
              {engines.map((cli: any) => {
                const engineId = cli.id || cli.engineId || "";
                const item = (upgrade?.items || []).find((entry: any) => entry.engineId === engineId);
                const status = item?.status || "";
                const retry = ["failed", "cancelled", "deferred_in_use"].includes(status);
                return (
                  <li key={engineId} className="cli-upgrade-row">
                    <span className="cli-upgrade-name truncate">{cli.label || cli.name || engineId}</span>
                    <span className="cli-upgrade-ver mono">{`${cli.currentVersion || item?.fromVersion || "—"} → ${cli.latestVersion || item?.targetVersion || (cli.inAppUpgradable ? "latest" : "—")}`}</span>
                    {status ? <span className={`tag ${status === "failed" ? "red" : status === "completed" ? "green" : "blue"}`}>{cliUpgradeStatusLabel(status, en)}</span> : null}
                    <div className="spacer" />
                    {status === "completed" || cli.inAppUpgradable === false ? null : status === "running" || status === "queued" ? (
                      <button type="button" className="btn xs" onClick={() => void cliUpgradeActions.cancel(engineId)}>{t("cancel")}</button>
                    ) : (
                      <button type="button" className={`btn xs ${cli.hasUpdate && !status ? "primary" : ""}`} onClick={() => void cliUpgradeActions.start({ engineIds: [engineId] })}>
                        {retry ? (en ? "Retry" : "重试") : bilingual("升级", "Upgrade")}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {progress ? <p className="field-hint">{en ? `${progress.index}/${progress.total} processed` : `已处理 ${progress.index}/${progress.total}`}{progress.failed ? (en ? ` · ${progress.failed} failed` : ` · ${progress.failed} 个失败`) : ""}</p> : null}
          </section>
        ) : null}
        {statusText[installation.phase] ? (
          <section aria-live="polite">
            <p>{statusText[installation.phase]}</p>
            {busy ? <progress aria-label={statusText[installation.phase]} value={installation.percent || 0} max={100} style={{ width: "100%" }} /> : null}
            {installation.phase === "failed" && installation.error ? <p className="strategy-error">{installation.error}</p> : null}
          </section>
        ) : null}
      </div>
    </ModalShell>
  );
}
