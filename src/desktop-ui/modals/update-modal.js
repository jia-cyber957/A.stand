const BUSY_PHASES = new Set(["downloading", "verifying", "ready_to_restart", "installing"]);

/** #27 — background CLI upgrade queue statuses, mirrored from the daemon snapshot. */
const UPGRADE_STATUS_LABELS = {
  queued: ["排队中", "Queued"],
  running: ["升级中", "Upgrading"],
  completed: ["已更新", "Updated"],
  failed: ["升级失败", "Failed"],
  deferred_in_use: ["已延后", "Deferred"],
  cancelled: ["已取消", "Cancelled"],
};

export function cliUpgradeStatusLabel(status, en) {
  const entry = UPGRADE_STATUS_LABELS[status];
  return entry ? entry[en ? 1 : 0] : status || "";
}

/**
 * #27 — "升级中 1/4" for the topbar badge. The index is the CLI currently being worked on,
 * so a queue of four shows 1/4 while the first one runs and 4/4 on the last one.
 */
export function cliUpgradeProgress(upgrade) {
  const items = Array.isArray(upgrade?.items) ? upgrade.items : [];
  if (!items.length) return null;
  const settled = items.filter((item) => item.status !== "queued" && item.status !== "running").length;
  const running = items.some((item) => item.status === "running");
  const failed = items.filter((item) => item.status === "failed").length;
  const active = Boolean(upgrade?.active) || running || settled < items.length;
  const index = Math.min(items.length, settled + (active ? 1 : 0));
  return { active, index, total: items.length, failed, settled };
}

/**
 * #27 — background CLI upgrade driver. The queue lives in the daemon, so closing the modal
 * never interrupts a run; the console only follows the status and re-opens on demand.
 */
export function createCliUpgradeActions({ api, getUpgrade, setUpgrade, scheduleRender, showError, showToast }) {
  let following = false;

  async function follow() {
    if (following) return;
    following = true;
    try {
      // Bounded by the daemon's own per-CLI timeout; the loop ends as soon as the queue drains.
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const snapshot = await api("/api/updates/cli-upgrade/status");
        setUpgrade(snapshot);
        if (!snapshot?.active) break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    } catch (err) {
      showError("", err);
    } finally {
      following = false;
      scheduleRender();
    }
  }

  async function start(params) {
    try {
      const res = await api("/api/updates/cli-upgrade", { method: "POST", body: params });
      setUpgrade(res);
      if (res?.ok === false && res?.error) showToast(res.error, "error");
      scheduleRender();
      void follow();
    } catch (err) {
      showError("", err);
    }
  }

  async function cancel(engineId = "") {
    try {
      const res = await api("/api/updates/cli-upgrade/cancel", { method: "POST", body: engineId ? { engineId } : {} });
      setUpgrade(res);
      scheduleRender();
    } catch (err) {
      showError("", err);
    }
  }

  return {
    start,
    cancel,
    follow,
    refresh: async () => {
      try {
        setUpgrade(await api("/api/updates/cli-upgrade/status"));
      } catch {
        /* a missing queue is not an error worth surfacing */
      }
      scheduleRender();
    },
  };
}

export function createUpdateActions({ api, getUpdates, setInstallation }) {
  let polling = false;

  async function follow(start) {
    if (polling) return;
    polling = true;
    let phase = getUpdates()?.installation?.phase;
    const deadline = Date.now() + 240_000;
    try {
      if (start) {
        setInstallation({ phase: "downloading", percent: 0 });
        const response = await api("/api/updates/install", {
          method: "POST",
          body: { version: getUpdates()?.app?.latestVersion },
        });
        phase = response.installation.phase;
        setInstallation(response.installation);
      }
      while (BUSY_PHASES.has(phase)) {
        if (Date.now() >= deadline) throw new Error("Update status timed out");
        await new Promise((resolve) => setTimeout(resolve, 350));
        const { installation } = await api("/api/updates/status");
        phase = installation.phase;
        setInstallation(installation);
      }
    } catch (err) {
      // The loopback connection closes during a successful installer handoff.
      if (!["ready_to_restart", "installing"].includes(phase)) {
        setInstallation({ phase: "failed", percent: 0, error: err.message });
      }
    } finally {
      polling = false;
    }
  }

  return {
    install: () => follow(true),
    resume: () => {
      if (BUSY_PHASES.has(getUpdates()?.installation?.phase)) void follow(false);
    },
  };
}

/** One CLI row: name, old → new, live status and its own upgrade / retry / cancel button. */
function renderCliUpgradeRow(cli, upgrade, en, esc) {
  const engineId = cli.id || cli.engineId || "";
  const item = (upgrade?.items || []).find((entry) => entry.engineId === engineId);
  const status = item?.status || "";
  const versions = `${cli.currentVersion || item?.fromVersion || "—"} → ${cli.latestVersion || item?.targetVersion || (cli.inAppUpgradable ? "latest" : "—")}`;
  const label = status === "failed" || status === "cancelled" || status === "deferred_in_use"
    ? (en ? "Retry" : "重试")
    : (en ? "Upgrade" : "升级");
  // A registry probe may be offline while the CLI itself is still upgradable to @latest:
  // keep the per-row control rather than hiding the whole section.
  const action = status === "completed" || cli.inAppUpgradable === false
    ? ""
    : status === "running" || status === "queued"
      ? `<button class="btn xs" data-action="cli-upgrade-cancel" data-engine="${esc(engineId)}">${esc(en ? "Cancel" : "取消")}</button>`
      : `<button class="btn xs ${cli.hasUpdate && !status ? "primary" : ""}" data-action="cli-upgrade-one" data-engine="${esc(engineId)}">${esc(label)}</button>`;
  return `<li class="cli-upgrade-row">
    <span class="cli-upgrade-name truncate">${esc(cli.label || cli.name || engineId)}</span>
    <span class="cli-upgrade-ver mono">${esc(versions)}</span>
    ${status ? `<span class="tag ${status === "failed" ? "red" : status === "completed" ? "green" : status === "running" ? "blue" : "plain"}">${esc(cliUpgradeStatusLabel(status, en))}</span>` : ""}
    ${item?.error ? `<span class="field-hint truncate" title="${esc(item.error)}">${esc(item.error)}</span>` : ""}
    <div class="spacer"></div>
    ${action}
  </li>`;
}

export function renderUpdateModal(updates, { esc, isEn, modalHeader, overlayShell, upgrade = null }) {
  const en = isEn();
  const app = updates?.app || {};
  // List every installed, in-app upgradable CLI. A failed/offline registry probe leaves
  // `latestVersion` empty but the row can still upgrade to the `latest` dist-tag.
  const engines = (Array.isArray(updates?.clis) ? updates.clis : [])
    .filter((cli) => cli && (cli.hasUpdate || cli.inAppUpgradable));
  const anyUpdate = engines.some((cli) => cli.hasUpdate);
  const progress = cliUpgradeProgress(upgrade);
  const assets = app.assets || {};
  const installation = updates?.installation || { phase: "idle", percent: 0 };
  const { phase } = installation;
  const busy = BUSY_PHASES.has(phase);
  const canInstall = updates?.installKind === "nsis" && updates?.canInstallUpdate !== false &&
    app.hasUpdate && assets.installerExeUrl;
  const zipEdition = ["portable-zip", "standalone-zip"].includes(updates?.installKind);
  const archive = assets.standaloneZipUrl || assets.portableZipUrl || "";
  const archiveExtension = archive.endsWith(".tar.gz") ? ".tar.gz" : ".zip";
  const statusText = {
    downloading: en ? "Downloading installer…" : "正在下载安装包…",
    verifying: en ? "Verifying installer…" : "正在校验安装包…",
    ready_to_restart: en ? "Verified. Waiting for active jobs to finish…" : "校验完成，正在等待运行中的任务结束…",
    installing: en ? "Installing and restarting…" : "正在安装并重启…",
    failed: en ? "The update could not be completed." : "更新未完成。",
  }[phase];
  const links = [
    [!zipEdition && (!canInstall || phase === "failed") && assets.installerExeUrl, en ? "Installer (setup.exe)" : "安装程序（setup.exe）", canInstall ? "" : "primary"],
    [assets.standaloneZipUrl, en ? `Green Portable (${archiveExtension})` : `绿色便携版（${archiveExtension}）`, ""],
    [assets.portableZipUrl, en ? `Light Portable (${archiveExtension})` : `轻量便携版（${archiveExtension}）`, ""],
    [assets.nativePackageUrl, en ? "Native Package" : "系统安装包", ""],
    [app.releaseUrl, en ? "Release Page" : "发布页面", ""],
  ];
  const buttons = links.filter(([url]) => url).map(([url, label, variant]) =>
    `<button class="btn sm ${esc(variant)}" data-action="open-update-link" data-url="${esc(url)}">${esc(label)}</button>`
  ).join("");
  const currentText = app.currentVersion ? `v${String(app.currentVersion).replace(/^v/i, "")}` : "—";
  const latestText = app.latestVersion ? `v${String(app.latestVersion).replace(/^v/i, "")}` : "";
  const title = app.hasUpdate && latestText
    ? (en ? `Update to ${latestText}` : `更新到 ${latestText}`)
    : (en ? "Updates" : "检查更新");
  const subtitle = app.hasUpdate && latestText
    ? (en ? `Changes since ${currentText}` : `自 ${currentText} 以来的更新内容`)
    : !app.latestVersion
    ? (en ? "Latest release unavailable" : "暂时无法获取最新版本")
    : (en ? "A.stand is up to date" : "A.stand 已是最新版本");
  return overlayShell(`<section class="modal wide" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    ${modalHeader(title, subtitle)}
    <div class="modal-body">
      <div class="field-row">
        <span>${esc(en ? "Current version" : "当前版本")} <strong>${esc(currentText)}</strong></span>
        <span>${esc(en ? "Latest version" : "最新版本")} <strong>${esc(latestText || "—")}</strong></span>
      </div>
      <section>
        <h3 class="field-label">${esc(en ? "Release notes" : "更新内容")}</h3>
        <div style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow-y:auto;line-height:1.55">${esc(app.releaseNotes || (en ? "No release notes available." : "暂无更新日志。"))}</div>
      </section>
      ${engines.length ? `<section>
        <div class="field-row">
          <h3 class="field-label">${esc(en ? "CLI engine updates" : "CLI 引擎更新")}</h3>
          <div class="spacer"></div>
          <button class="btn xs primary" data-action="cli-upgrade-all" ${progress?.active || !anyUpdate ? "disabled" : ""}>${esc(
            en ? "Upgrade all" : "全部升级"
          )}</button>
        </div>
        <ul class="cli-upgrade-list">${engines.map((cli) => renderCliUpgradeRow(cli, upgrade, en, esc)).join("")}</ul>
        ${progress ? `<p class="field-hint">${esc(
          en ? `${progress.index}/${progress.total} processed` : `已处理 ${progress.index}/${progress.total}`
        )}${progress.failed ? esc(en ? ` · ${progress.failed} failed` : ` · ${progress.failed} 个失败`) : ""}</p>` : ""}
      </section>` : ""}
      ${statusText ? `<section aria-live="polite">
        <p>${esc(statusText)}</p>
        ${busy ? `<progress aria-label="${esc(statusText)}" value="${esc(installation.percent)}" max="100" style="width:100%"></progress>` : ""}
        ${phase === "failed" && installation.error ? `<p>${esc(installation.error)}</p>` : ""}
      </section>` : ""}
    </div>
    <div class="modal-foot" style="flex-wrap:wrap">
      <button class="btn sm" data-action="close-modal">${esc(app.hasUpdate ? (en ? "Later" : "稍后") : (en ? "Close" : "关闭"))}</button>
      <div class="spacer"></div>
      ${canInstall ? `<button class="btn sm primary" data-action="install-app-update" ${busy ? "disabled" : ""}>${esc(
        en ? "Update & Restart" : "立即更新并重启"
      )}</button>` : ""}
      ${buttons}
    </div>
  </section>`);
}
