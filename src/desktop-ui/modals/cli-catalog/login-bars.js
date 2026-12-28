/**
 * A.stand v2 — CLI catalog install / login progress bars.
 *
 * Both bars are shared with the CLI detail modal (which re-exports them through the
 * catalog entry), so they live in their own module instead of the modal shell.
 */

import { cliRegions } from "../../core/cli-meta.js";

export function createLoginBars(ctx) {
  const { esc, L, iconSvg, engineLabel, getState, view } = ctx;

  function getInstallSession(eid) {
    const map = getState()?.cliInstalls || {};
    const s = map[eid] || null;
    if (!s || s.status === "cancelled") return null;
    if ((s.status === "succeeded" || s.status === "failed") && s.finishedAt && view.dismissedInstalls[eid] === s.finishedAt) {
      return null;
    }
    return s;
  }

  function renderInstallBar(eid, opts = {}) {
    const busy = view.installBusyId === eid;
    const s = getInstallSession(eid);
    if (!busy && !s) return "";
    const status = busy && !s ? "running" : s?.status || "running";
    const pct = Math.max(0, Math.min(100, Number(s?.percent ?? (busy ? 10 : 0))));
    const label = engineLabel(eid);
    const verb = s?.mode === "update" ? L("升级", "Updating") : L("安装", "Installing");

    if (status === "running" || status === "starting") {
      return `<div class="cli-login-bar">
        <div class="cli-login-head">
          <span class="cli-spinner" aria-hidden="true"></span>
          <span class="cli-login-title">${esc(L(`正在软件内${verb} ${label}…`, `${verb} ${label}…`))}</span>
          <span class="mono nums" style="font-size:11.5px;font-weight:600;color:var(--brand)">${pct}%</span>
          <button class="btn xs ghost" data-action="cli-install-cancel" data-engine="${esc(eid)}">${esc(L("取消", "Cancel"))}</button>
        </div>
        <div class="progress"><span style="width:${pct}%"></span></div>
        <div class="cli-login-hint">${esc(s?.message || L("正在校验环境与下载官方组件…", "Checking environment and downloading package…"))}</div>
      </div>`;
    }

    if (status === "succeeded") {
      if (eid === "doubao") {
        const st = getState();
        const pid = session.profileId || "default";
        const account = pid === "default" ? st.cliAccounts?.[eid] : st.cliAccountProfiles?.[eid]?.find(p => p.id === pid);
        if (!account?.loggedIn) return "";
      }
      return `<div class="cli-login-bar ok">
        <div class="cli-login-head">
          <span class="cli-login-ok-icon">${iconSvg("checkCircle", 16)}</span>
          <span class="cli-login-title">${esc(L(`${label} ${s?.mode === "update" ? "升级" : "安装"}完成！`, `${label} ready!`))}</span>
          <div class="cli-login-actions">
            ${opts.showLogin === false
              ? ""
              : `<button class="btn xs primary" data-action="cli-login-start" data-engine="${esc(eid)}">${iconSvg("key")} ${esc(L("立即登录", "Sign in now"))}</button>`}
            <button class="btn xs ghost" data-action="cli-install-dismiss" data-engine="${esc(eid)}">${esc(L("收起", "Dismiss"))}</button>
          </div>
        </div>
      </div>`;
    }

    return `<div class="cli-login-bar err">
      <div class="cli-login-head">
        <span class="cli-login-title" style="color:var(--red)">${esc(s?.error || L("安装失败，请重试", "Install failed, please retry"))}</span>
        <div class="cli-login-actions">
          <button class="btn xs" data-action="cli-install-start" data-engine="${esc(eid)}" data-mode="${esc(s?.mode || "install")}">${esc(L("重试", "Retry"))}</button>
          <button class="btn xs ghost" data-action="cli-install-dismiss" data-engine="${esc(eid)}">${esc(L("关闭", "Close"))}</button>
        </div>
      </div>
    </div>`;
  }

  function getLoginSession(eid) {
    const map = getState()?.cliLogins || {};
    const s = map[eid] || null;
    if (!s) return null;
    if (s.status === "cancelled") return null;
    if ((s.status === "succeeded" || s.status === "failed") && s.finishedAt && view.dismissedLogins[eid] === s.finishedAt) {
      return null;
    }
    return s;
  }

  function renderLoginBar(eid) {
    const label = engineLabel(eid);
    const regions = cliRegions(getState(), eid);
    if (regions.length > 1 && view.regionPicker?.engineId === eid) {
      const pid = view.regionPicker.profileId || "";
      return `<div class="cli-login-bar">
        <div class="cli-login-head">
          <div class="cli-login-head-text">
            <div class="cli-login-title">${esc(L(`选择 ${label} 登录版本`, `Choose ${label} login region`))}</div>
            <div class="cli-login-hint">${esc(L("同一 CLI 支持标准版与国际版账号，也可通过多账号同时保留两套登录态。", "Supports both Standard & Global accounts; you can also keep both via multi-account."))}</div>
          </div>
          <button class="btn xs ghost" data-action="cli-login-region-cancel">${esc(L("取消", "Cancel"))}</button>
        </div>
        <div class="cli-login-actions" style="flex-wrap:wrap">
          ${regions
            .map(
              (region, idx) => `<button class="btn xs${idx === 0 ? " primary" : ""}" data-action="cli-login-start" data-engine="${esc(eid)}" data-region="${esc(region.id)}" data-profile="${esc(pid)}">${iconSvg(idx === 0 ? "key" : "globe")} ${esc(L(region.labelZh, region.labelEn))}</button>`
            )
            .join("")}
        </div>
      </div>`;
    }

    const busy = view.loginBusyId === eid;
    const session = getLoginSession(eid);
    if (!busy && !session) return "";
    const status = busy && !session ? "starting" : session?.status || "starting";

    if (status === "starting") {
      return `<div class="cli-login-bar">
        <div class="cli-login-head">
          <span class="cli-spinner" aria-hidden="true"></span>
          <span class="cli-login-title">${esc(L(`正在启动 ${label} 登录…`, `Starting ${label} sign-in…`))}</span>
          <button class="btn xs ghost" data-action="cli-login-cancel" data-engine="${esc(eid)}">${esc(L("取消", "Cancel"))}</button>
        </div>
      </div>`;
    }

    if (status === "waiting_qr" && session?.qrDataUrl) {
      return `<div class="cli-login-bar qr">
        <img class="cli-login-qr" src="${esc(session.qrDataUrl)}" alt="${esc(L(`${label} 登录二维码`, `${label} login QR code`))}" />
        <div class="cli-login-qr-body">
          <div class="cli-login-head">
            <span class="cli-spinner" aria-hidden="true"></span>
            <span class="cli-login-title">${esc(session.message || L(`请使用手机 App 扫码完成 ${label} 登录`, `Scan the QR code to sign in to ${label}`))}</span>
          </div>
          <div class="cli-login-hint">${esc(L("手机确认后会自动完成登录并刷新模型，无需打开终端。", "Login completes automatically once confirmed on your phone."))}</div>
          <div class="cli-login-actions">
            <button class="btn xs" data-action="cli-login-start" data-engine="${esc(eid)}" data-profile="${esc(session?.profileId || "")}">${iconSvg("refresh")} ${esc(L("刷新二维码", "Refresh QR"))}</button>
            <button class="btn xs ghost" data-action="cli-login-cancel" data-engine="${esc(eid)}">${esc(L("取消", "Cancel"))}</button>
          </div>
        </div>
      </div>`;
    }

    if (status === "waiting_browser") {
      const pidAttr = session?.profileId ? ` data-profile="${esc(session.profileId)}"` : "";
      const regionToggle = regions.length > 1
        ? `<div class="cli-login-regions">
            ${regions
              .map(
                (region) => `<button class="btn xs ${(session?.region || "cn") === region.id ? "primary" : ""}" data-action="cli-login-start" data-engine="${esc(eid)}" data-region="${esc(region.id)}"${pidAttr}>${esc(L(region.labelZh, region.labelEn))}</button>`
              )
              .join("")}
          </div>`
        : "";
      return `<div class="cli-login-bar">
        <div class="cli-login-head">
          <span class="cli-spinner" aria-hidden="true"></span>
          <div class="cli-login-head-text">
            <div class="cli-login-title">${esc(L(`请在浏览器中完成 ${label} 登录`, `Finish signing in to ${label} in your browser`))}</div>
            <div class="cli-login-hint">${esc(L("已自动打开系统默认浏览器，完成授权后这里会自动同步。", "Default browser opened automatically; status updates here once authorized."))}</div>
          </div>
          ${regionToggle}
          <button class="btn xs ghost" data-action="cli-login-cancel" data-engine="${esc(eid)}">${esc(L("取消", "Cancel"))}</button>
        </div>
        ${session?.userCode ? `<div class="cli-login-code-row"><span>${esc(L("授权码：", "Code: "))}</span><code class="cli-login-code mono">${esc(session.userCode)}</code></div>` : ""}
        ${session?.authUrl
          ? `<div class="cli-login-url-row">
              <div class="cli-login-url mono truncate" title="${esc(session.authUrl)}">${esc(session.authUrl)}</div>
              <button class="btn xs" data-action="cli-copy" data-text="${esc(session.authUrl)}">${iconSvg("copy")} ${esc(L("复制链接", "Copy"))}</button>
              <button class="btn xs primary" data-action="cli-login-reopen" data-engine="${esc(eid)}">${iconSvg("external")} ${esc(L("重新打开", "Reopen"))}</button>
            </div>`
          : ""}
      </div>`;
    }

    if (status === "needs_manual_login") {
      const cmd = String(session?.manualCommand || "").trim();
      return `<div class="cli-login-bar manual">
        <div class="cli-login-head">
          <span class="cli-login-warn-icon">${iconSvg("alert", 16)}</span>
          <div class="cli-login-head-text">
            <div class="cli-login-title">${esc(L(`需要在终端手动完成 ${label} 登录`, `Finish ${label} sign-in in your terminal`))}</div>
            <div class="cli-login-hint">${esc(eid === "opencode" ? L("免费模型无需登录。如需其他供应商，请在终端执行以下命令并选择供应商，完成后重新检测。", "Free models need no sign-in. For another provider, run this command in a terminal and re-check.") : L("已停止等待浏览器授权：复制下面的命令到终端执行，登录完成后点「重新检测」。", "Browser authorization stopped: run the command below in your terminal, then re-check."))}</div>
          </div>
          <button class="btn xs ghost" data-action="cli-login-cancel" data-engine="${esc(eid)}">${esc(L("取消", "Cancel"))}</button>
        </div>
        ${cmd
          ? `<div class="cli-login-url-row">
              <code class="cli-login-code mono truncate" title="${esc(cmd)}">${esc(cmd)}</code>
              <button class="btn xs" data-action="cli-copy" data-text="${esc(cmd)}">${iconSvg("copy")} ${esc(L("复制命令", "Copy command"))}</button>
            </div>`
          : ""}
        <div class="cli-login-actions">
          <button class="btn xs primary" data-action="cli-refresh-detect">${iconSvg("refresh")} ${esc(L("已登录 · 重新检测", "Signed in · Re-check"))}</button>
        </div>
      </div>`;
    }

    if (status === "succeeded") {
      return `<div class="cli-login-bar ok">
        <div class="cli-login-head">
          <span class="cli-login-ok-icon">${iconSvg("checkCircle", 16)}</span>
          <span class="cli-login-title">${esc(L(`${label} 登录成功！已刷新连接与模型列表`, `${label} signed in! Refreshed models.`))}</span>
          <button class="btn xs ghost" data-action="cli-login-dismiss" data-engine="${esc(eid)}">${esc(L("收起", "Dismiss"))}</button>
        </div>
      </div>`;
    }

    return `<div class="cli-login-bar err">
      <div class="cli-login-head">
        <span class="cli-login-title" style="color:var(--red)">${esc(session?.error || L("登录失败，请重试", "Login failed, please retry"))}</span>
        <div class="cli-login-actions">
          <button class="btn xs" data-action="cli-login-start" data-engine="${esc(eid)}" data-profile="${esc(session?.profileId || "")}">${esc(L("重试", "Retry"))}</button>
          <button class="btn xs ghost" data-action="cli-login-dismiss" data-engine="${esc(eid)}">${esc(L("关闭", "Close"))}</button>
        </div>
      </div>
    </div>`;
  }

  return { getInstallSession, renderInstallBar, getLoginSession, renderLoginBar };
}
