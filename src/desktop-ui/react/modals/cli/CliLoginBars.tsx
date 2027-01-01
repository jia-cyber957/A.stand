import { cliRegions } from "../../../core/cli-meta.js";
import { state as legacyState } from "../../../core/ui-state.js";
import * as mcMod from "../../../core/model-catalog.js";
import { Icon } from "../../components/Icon";
import { useStoreSnapshot } from "../../store";
import {
  cancelInstall, cancelLogin, cancelRegionPicker, copyToClipboard, dismissInstall, dismissLogin,
  L, refreshDetect, reopenLogin, requestLogin, startInstall, startLogin, useCliTasks, type CliTaskSnapshot,
} from "./cli-task-store";

const engineLabel = (eid: string): string => (mcMod as any).engineLabel?.(eid) || eid;

function RegionPickerBar({ eid, profileId }: { eid: string; profileId: string }) {
  const label = engineLabel(eid);
  const regions = cliRegions(legacyState, eid);
  return (
    <div className="cli-login-bar" data-login-bar={eid} data-bar-kind="region-picker">
      <div className="cli-login-head">
        <div className="cli-login-head-text">
          <div className="cli-login-title">{L(`选择 ${label} 登录版本`, `Choose ${label} login region`)}</div>
          <div className="cli-login-hint">{L(
            "同一 CLI 支持标准版与国际版账号，也可通过多账号同时保留两套登录态。",
            "Supports both Standard & Global accounts; you can also keep both via multi-account.",
          )}</div>
        </div>
        <button type="button" className="btn xs ghost" data-action="cli-login-region-cancel" onClick={(e) => { e.stopPropagation(); cancelRegionPicker(); }}>
          {L("取消", "Cancel")}
        </button>
      </div>
      <div className="cli-login-actions" style={{ flexWrap: "wrap" }}>
        {regions.map((region, idx) => (
          <button
            key={region.id}
            type="button"
            className={`btn xs${idx === 0 ? " primary" : ""}`}
            data-action="cli-login-start"
            onClick={(e) => { e.stopPropagation(); void startLogin(eid, { region: region.id, profileId }); }}
          >
            <Icon name={idx === 0 ? "key" : "globe"} size={13} /> {L(region.labelZh, region.labelEn)}
          </button>
        ))}
      </div>
    </div>
  );
}

export function LoginBar({ engineId }: { engineId: string }) {
  useStoreSnapshot();
  const tasks: CliTaskSnapshot = useCliTasks();
  const eid = engineId;
  if (!eid) return null;
  const label = engineLabel(eid);
  const regions = cliRegions(legacyState, eid);

  if (regions.length > 1 && tasks.regionPicker?.engineId === eid) {
    return <RegionPickerBar eid={eid} profileId={tasks.regionPicker.profileId || ""} />;
  }

  const session = legacyState?.cliLogins?.[eid] || null;
  const visible = Boolean(session && session.status !== "cancelled" &&
    !((session.status === "succeeded" || session.status === "failed") && session.finishedAt && tasks.dismissedLogins[eid] === session.finishedAt));
  const busy = tasks.loginBusyId === eid;
  if (!busy && !visible) return null;
  const status = busy && !session ? "starting" : session?.status || "starting";

  if (status === "starting") {
    return (
      <div className="cli-login-bar" data-login-bar={eid} data-bar-kind="starting">
        <div className="cli-login-head">
          <span className="cli-spinner" aria-hidden="true" />
          <span className="cli-login-title">{L(`正在启动 ${label} 登录…`, `Starting ${label} sign-in…`)}</span>
          <button type="button" className="btn xs ghost" onClick={(e) => { e.stopPropagation(); void cancelLogin(eid); }}>{L("取消", "Cancel")}</button>
        </div>
      </div>
    );
  }

  if (status === "waiting_qr") {
    const qr = String(session?.qrDataUrl || "");
    return (
      <div className="cli-login-bar qr" data-login-bar={eid} data-bar-kind="waiting_qr">
        {qr.startsWith("data:") ? <img className="cli-login-qr" src={qr} alt={L(`${label} 登录二维码`, `${label} login QR code`)} /> : null}
        <div className="cli-login-qr-body">
          <div className="cli-login-head">
            <span className="cli-spinner" aria-hidden="true" />
            <span className="cli-login-title">{session?.message || L(`请使用手机 App 扫码完成 ${label} 登录`, `Scan the QR code to sign in to ${label}`)}</span>
          </div>
          <div className="cli-login-hint">{L("手机确认后会自动完成登录并刷新模型，无需打开终端。", "Login completes automatically once confirmed on your phone.")}</div>
          <div className="cli-login-actions">
            <button type="button" className="btn xs" onClick={(e) => { e.stopPropagation(); void startLogin(eid, { region: session?.region, profileId: session?.profileId }); }}>
              <Icon name="refresh" size={13} /> {L("刷新二维码", "Refresh QR")}
            </button>
            <button type="button" className="btn xs ghost" onClick={(e) => { e.stopPropagation(); void cancelLogin(eid); }}>{L("取消", "Cancel")}</button>
          </div>
        </div>
      </div>
    );
  }

  if (status === "waiting_browser") {
    return (
      <div className="cli-login-bar" data-login-bar={eid} data-bar-kind="waiting_browser">
        <div className="cli-login-head">
          <span className="cli-spinner" aria-hidden="true" />
          <div className="cli-login-head-text">
            <div className="cli-login-title">{L(`请在浏览器中完成 ${label} 登录`, `Finish signing in to ${label} in your browser`)}</div>
            <div className="cli-login-hint">{L("已自动打开系统默认浏览器，完成授权后这里会自动同步。", "Default browser opened automatically; status updates here once authorized.")}</div>
          </div>
          {regions.length > 1 ? (
            <div className="cli-login-regions">
              {regions.map((region) => (
                <button
                  key={region.id}
                  type="button"
                  className={`btn xs ${(session?.region || "cn") === region.id ? "primary" : ""}`.trim()}
                  onClick={(e) => { e.stopPropagation(); void startLogin(eid, { region: region.id, profileId: session?.profileId }); }}
                >
                  {L(region.labelZh, region.labelEn)}
                </button>
              ))}
            </div>
          ) : null}
          <button type="button" className="btn xs ghost" onClick={(e) => { e.stopPropagation(); void cancelLogin(eid); }}>{L("取消", "Cancel")}</button>
        </div>
        {session?.userCode ? (
          <div className="cli-login-code-row"><span>{L("授权码：", "Code: ")}</span><code className="cli-login-code mono">{session.userCode}</code></div>
        ) : null}
        {session?.authUrl ? (
          <div className="cli-login-url-row">
            <div className="cli-login-url mono truncate" title={session.authUrl}>{session.authUrl}</div>
            <button type="button" className="btn xs" onClick={(e) => { e.stopPropagation(); void copyToClipboard(session.authUrl); }}>
              <Icon name="copy" size={13} /> {L("复制链接", "Copy")}
            </button>
            <button type="button" className="btn xs primary" onClick={(e) => { e.stopPropagation(); void reopenLogin(eid); }}>
              <Icon name="external" size={13} /> {L("重新打开", "Reopen")}
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  if (status === "needs_manual_login") {
    const cmd = String(session?.manualCommand || "").trim();
    return (
      <div className="cli-login-bar manual" data-login-bar={eid} data-bar-kind="needs_manual_login">
        <div className="cli-login-head">
          <span className="cli-login-warn-icon"><Icon name="alert" size={16} /></span>
          <div className="cli-login-head-text">
            <div className="cli-login-title">{L(`需要在终端手动完成 ${label} 登录`, `Finish ${label} sign-in in your terminal`)}</div>
            <div className="cli-login-hint">{L("已停止等待浏览器授权：复制下面的命令到终端执行，登录完成后点「重新检测」。", "Browser authorization stopped: run the command below in your terminal, then re-check.")}</div>
          </div>
          <button type="button" className="btn xs ghost" onClick={(e) => { e.stopPropagation(); void cancelLogin(eid); }}>{L("取消", "Cancel")}</button>
        </div>
        {cmd ? (
          <div className="cli-login-url-row">
            <code className="cli-login-code mono truncate" title={cmd}>{cmd}</code>
            <button type="button" className="btn xs" onClick={(e) => { e.stopPropagation(); void copyToClipboard(cmd); }}>
              <Icon name="copy" size={13} /> {L("复制命令", "Copy command")}
            </button>
          </div>
        ) : null}
        <div className="cli-login-actions">
          <button type="button" className="btn xs primary" data-action="cli-refresh-detect" onClick={(e) => { e.stopPropagation(); void refreshDetect(); }}>
            <Icon name="refresh" size={13} /> {L("已登录 · 重新检测", "Signed in · Re-check")}
          </button>
        </div>
      </div>
    );
  }

  if (status === "succeeded") {
    return (
      <div className="cli-login-bar ok" data-login-bar={eid} data-bar-kind="succeeded">
        <div className="cli-login-head">
          <span className="cli-login-ok-icon"><Icon name="checkCircle" size={16} /></span>
          <span className="cli-login-title">{L(`${label} 登录成功！已刷新连接与模型列表`, `${label} signed in! Refreshed models.`)}</span>
          <button type="button" className="btn xs ghost" onClick={(e) => { e.stopPropagation(); dismissLogin(eid); }}>{L("收起", "Dismiss")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="cli-login-bar err" data-login-bar={eid} data-bar-kind="failed">
      <div className="cli-login-head">
        <span className="cli-login-title" style={{ color: "var(--red)" }}>{session?.error || L("登录失败，请重试", "Login failed, please retry")}</span>
        <div className="cli-login-actions">
          <button type="button" className="btn xs" onClick={(e) => { e.stopPropagation(); void startLogin(eid, { region: session?.region, profileId: session?.profileId }); }}>
            {L("重试", "Retry")}
          </button>
          <button type="button" className="btn xs ghost" onClick={(e) => { e.stopPropagation(); dismissLogin(eid); }}>{L("关闭", "Close")}</button>
        </div>
      </div>
    </div>
  );
}

export function InstallBar({ engineId, showLogin = false }: { engineId: string; showLogin?: boolean }) {
  useStoreSnapshot();
  const tasks = useCliTasks();
  const eid = engineId;
  if (!eid) return null;
  const s = legacyState?.cliInstalls?.[eid] || null;
  const hiddenSession = !s || s.status === "cancelled" ||
    ((s.status === "succeeded" || s.status === "failed") && s.finishedAt && tasks.dismissedInstalls[eid] === s.finishedAt);
  const busy = tasks.installBusyId === eid;
  if (!busy && hiddenSession) return null;
  const status = busy && !s ? "running" : s?.status || "running";
  const pct = Math.max(0, Math.min(100, Number(s?.percent ?? (busy ? 10 : 0))));
  const label = engineLabel(eid);
  const verb = s?.mode === "update" ? L("升级", "Updating") : L("安装", "Installing");

  if (status === "running" || status === "starting") {
    return (
      <div className="cli-login-bar" data-install-bar={eid} data-bar-kind="running">
        <div className="cli-login-head">
          <span className="cli-spinner" aria-hidden="true" />
          <span className="cli-login-title">{L(`正在软件内${verb} ${label}…`, `${verb} ${label}…`)}</span>
          <span className="mono nums" style={{ fontSize: 11.5, fontWeight: 600, color: "var(--brand)" }}>{pct}%</span>
          <button type="button" className="btn xs ghost" data-action="cli-install-cancel" onClick={(e) => { e.stopPropagation(); void cancelInstall(eid); }}>
            {L("取消", "Cancel")}
          </button>
        </div>
        <div className="progress"><span style={{ width: `${pct}%` }} /></div>
        <div className="cli-login-hint">{s?.message || L("正在校验环境与下载官方组件…", "Checking environment and downloading package…")}</div>
      </div>
    );
  }

  if (status === "succeeded") {
    return (
      <div className="cli-login-bar ok" data-install-bar={eid} data-bar-kind="succeeded">
        <div className="cli-login-head">
          <span className="cli-login-ok-icon"><Icon name="checkCircle" size={16} /></span>
          <span className="cli-login-title">{s?.mode === "update" ? L(`${label} 升级完成！`, `${label} updated!`) : L(`${label} 安装完成！`, `${label} ready!`)}</span>
          <div className="cli-login-actions">
            {showLogin ? (
              <button type="button" className="btn xs primary" onClick={(e) => { e.stopPropagation(); requestLogin(eid); }}>
                <Icon name="key" size={13} /> {L("立即登录", "Sign in now")}
              </button>
            ) : null}
            <button type="button" className="btn xs ghost" data-action="cli-install-dismiss" onClick={(e) => { e.stopPropagation(); dismissInstall(eid); }}>
              {L("收起", "Dismiss")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="cli-login-bar err" data-install-bar={eid} data-bar-kind="failed">
      <div className="cli-login-head">
        <span className="cli-login-title" style={{ color: "var(--red)" }}>{s?.error || L("安装失败，请重试", "Install failed, please retry")}</span>
        <div className="cli-login-actions">
          <button type="button" className="btn xs" onClick={(e) => { e.stopPropagation(); void startInstall(eid, s?.mode === "update" ? "update" : "install"); }}>
            {L("重试", "Retry")}
          </button>
          <button type="button" className="btn xs ghost" onClick={(e) => { e.stopPropagation(); dismissInstall(eid); }}>{L("关闭", "Close")}</button>
        </div>
      </div>
    </div>
  );
}
