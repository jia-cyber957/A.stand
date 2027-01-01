import { useEffect, useState } from "react";
import { accountIdentity, isAuthHardWall, accountPositionLabel } from "../../../modals/cli-detail/accounts.js";
import { state as legacyState, ui } from "../../../core/ui-state.js";
import { api, applyPayload, refreshState, showError, showToast } from "../../../core/ui-runtime.js";
import { t } from "../../../core/translations.js";
import { engineModelIds, kindLabel, rowSuffix, rowsForEngineAccount, rowsTone, unidentifiedEngineRows } from "../../../pages/roles/cooldown-display.js";
import { Icon } from "../../components/Icon";
import { QuotaWidget } from "../../components/QuotaWidget";
import { Switch } from "../../components/Switch";
import { notifyStore } from "../../store";
import { accountQuotaItem, accountQuotaItems, accountQuotaText, engineLabel, L } from "./detail-data";
import { requestLogin } from "./cli-task-store";

function CooldownLines({ rows, modelNameById }: { rows: any[]; modelNameById: Map<string, string> }) {
  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  if (!rows.length) return null;
  return (
    <div className="cd-acc-note">
      {rows.map((row) => {
        const key = `${row.modelId}:${row.profileId || (row.slotWide ? "all" : "slot")}:${row.accountScope || ""}`;
        const open = openKeys.has(key);
        const suffix = rowSuffix(row);
        const summary = `${rows.length > 1 ? `${modelNameById.get(row.modelId) || row.modelId} · ` : ""}${kindLabel(row)}${suffix ? ` · ${suffix}` : ""}`;
        const clear = async () => {
          try {
            const res = await api("/api/cooldowns/clear", {
              method: "POST",
              body: {
                modelId: row.modelId,
                ...(row.profileId ? { profileId: row.profileId } : {}),
                ...(row.accountScope ? { accountScope: row.accountScope } : {}),
              },
            });
            applyPayload(res);
            if (!res?.state) await refreshState({ silent: true });
            showToast(t("cooldownCleared"));
            notifyStore();
          } catch (err) {
            showError("", err);
          }
        };
        return (
          <div key={key}>
            <div className="cd-acc-note-line">
              <span className="truncate" title={summary}>{summary}</span>
              <span className="cd-acc-note-actions">
                {row.diagnostic ? (
                  <button type="button" className="link-btn" aria-expanded={open} onClick={() => {
                    const next = new Set(openKeys);
                    if (next.has(key)) next.delete(key); else next.add(key);
                    setOpenKeys(next);
                  }}>{open ? L("收起", "Hide") : L("查看原始报错", "View raw error")}</button>
                ) : null}
                <button type="button" className="btn xs" onClick={() => void clear()}>{L("一键解除", "Clear now")}</button>
              </span>
            </div>
            {open && row.diagnostic ? <pre className="cd-acc-diag">{row.diagnostic}</pre> : null}
          </div>
        );
      })}
    </div>
  );
}

export function SlotCooldownBlock({ eid, engineModels }: { eid: string; engineModels: Set<string> }) {
  const st = legacyState || {};
  const modelNameById = new Map<string, string>();
  for (const m of [...(st.settings?.models || []), ...(st.cliSubModels?.[eid] || []), ...(st.codexModels || [])]) {
    if (m?.id) modelNameById.set(String(m.id), String(m.name || m.displayName || m.modelName || m.id));
  }
  const raw = unidentifiedEngineRows(st, eid, engineModels).map((row: any) => ({ ...row, _unid: true }));
  if (!raw.length) return null;
  return <CooldownLines rows={raw} modelNameById={modelNameById} />;
}

export function AccountRow({ eid, prof, index, count, eng, liveAcc, loggingIn, isRelay, engineModels, modelNameById, onRefreshAccounts }: {
  eid: string;
  prof: any;
  index: number;
  count: number;
  eng: any;
  liveAcc: any;
  loggingIn: boolean;
  isRelay: boolean;
  engineModels: Set<string>;
  modelNameById: Map<string, string>;
  onRefreshAccounts: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [renameVal, setRenameVal] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [noteOverride, setNoteOverride] = useState<string | null>(null);
  const [unbindArmed, setUnbindArmed] = useState(false);
  useEffect(() => { setEditing(false); setUnbindArmed(false); }, [prof.id]);

  const isDef = prof.id === "default" || prof.isDefault === true;
  const isDisplayPrimary = isDef || prof.isPrimary === true || prof.promotedPrimary === true || prof.isSoleAccount === true || count === 1;
  const account = (isDef ? liveAcc : prof) || {};
  const loggedIn = Boolean(account.loggedIn ?? (isDef && eng.loggedIn));
  const position = accountPositionLabel(index, L);
  const identity = accountIdentity(eid, { ...account, note: "" }, (text: string) => text, L, position);
  const specificIdentity = identity && identity !== position ? identity : "";
  const rawLabel = prof.label || "";
  const label = isDisplayPrimary && /^(?:备用账号|Backup account)$/i.test(rawLabel.trim())
    ? L("默认账号", "Default account")
    : rawLabel || L("默认账号", "Default account");
  const genericLabel = /^(?:默认账号|备用账号|国际版账号|Default account|Backup account|Global account|[0-9]+|profile-[a-f0-9]+)$/i.test(label);
  const note = noteOverride ?? (account.note || prof.note || "");
  const primaryIdentity = /^\d+$|^(豆包 ID|Doubao ID) /i.test(specificIdentity) ? "" : specificIdentity;
  const userLabel = note || (!genericLabel && label !== prof.id ? label : "");
  const accLabel = userLabel || primaryIdentity || label;
  const identityHint = specificIdentity && specificIdentity !== accLabel && !ui.privacyMask ? specificIdentity : "";
  const redactName = ui.privacyMask && !userLabel && primaryIdentity === accLabel;
  const isLoggingThis = loggingIn && (legacyState?.cliLogins?.[eid]?.profileId ? legacyState.cliLogins[eid].profileId === prof.id : isDef);

  const isLocalConfigOnly = Boolean(account.localConfigOnly || account.loginMethod === "local config");
  const noAuthRequired = Boolean(account.noAuthRequired);
  const authRows = rowsForEngineAccount(legacyState, eid, prof.id, engineModels);
  const directAuthRows = (Array.isArray(legacyState?.accountCooldowns) ? legacyState.accountCooldowns : []).filter(
    (row: any) => row && (row.profileId === prof.id || (!row.profileId && isDef)) &&
      (row.kind === "auth" || (row.reason === "account_auth_failed" && (!row.kind || row.manualOnly))) &&
      (!engineModels || !engineModels.size || engineModels.has(row.modelId)),
  );
  const authFailed = !isLoggingThis && (
    isAuthHardWall(authRows, account) || directAuthRows.length > 0 ||
    account.authFailed === true || account.authStatus === "failed" || account.status === "auth_failed"
  );
  const canInAppLogin = Boolean(eng.installed && (eng.extensible || eid === "codex" || eid === "deepseek-harness"));
  const showLoginBtn = !isLoggingThis && canInAppLogin && !noAuthRequired && !(loggedIn && !isLocalConfigOnly);
  const showReloginBtn = authFailed && !noAuthRequired;
  const status = account.status || (!eng.installed ? "not_installed" : "probing");
  const statusText = isLoggingThis
    ? L("登录中…", "Signing in…")
    : authFailed
    ? L("鉴权失效", "Auth failed")
    : noAuthRequired
    ? L("无需登录 · 免费模型可用", "No sign-in needed · free models work")
    : isLocalConfigOnly
    ? L("本地配置可用", "Local config ready")
    : loggedIn
    ? L("已登录", "Signed in")
    : L("待登录", "Sign in needed");
  const statusCls = isLoggingThis || authFailed ? "warn" : loggedIn || noAuthRequired ? "on" : "warn";
  const accTone = authRows.length ? rowsTone(authRows) : "";

  const commitRename = async () => {
    if (!editing) return;
    const value = renameVal.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
    setEditing(false);
    if (value === String(note || "")) return;
    setRenameSaving(true);
    try {
      const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/accounts/${encodeURIComponent(prof.id)}`, {
        method: "PATCH",
        body: { note: value },
      });
      setNoteOverride(res?.profile?.note ?? value);
      await onRefreshAccounts();
    } catch (err) {
      showError("", err);
    } finally {
      setRenameSaving(false);
    }
  };

  const toggleEnabled = async () => {
    try {
      const next = !(prof.enabled !== false);
      if (isDef) {
        const res = await api(`/api/cli-profiles/${encodeURIComponent(eid)}/default`, { method: "PATCH", body: { enabled: next } });
        applyPayload(res);
      } else {
        await api(`/api/cli-engines/${encodeURIComponent(eid)}/accounts/${encodeURIComponent(prof.id)}`, { method: "PATCH", body: { enabled: next } });
      }
      await onRefreshAccounts();
      await refreshState({ silent: true });
      notifyStore();
    } catch (err) {
      showError("", err);
    }
  };

  const removeAccount = async () => {
    if (isDef && !unbindArmed) { setUnbindArmed(true); return; }
    try {
      if (isDef) {
        const res = await api(`/api/cli-profiles/${encodeURIComponent(eid)}/default`, { method: "DELETE" });
        applyPayload(res);
        showToast(L("已在 A.stand 内解绑主账号", "Main account unbound inside A.stand"));
      } else {
        await api(`/api/cli-engines/${encodeURIComponent(eid)}/accounts/${encodeURIComponent(prof.id)}`, { method: "DELETE" });
        showToast(L("已移除隔离账号", "Isolated account removed"));
      }
      setUnbindArmed(false);
      await onRefreshAccounts();
      await refreshState({ silent: true });
      notifyStore();
    } catch (err) {
      setUnbindArmed(false);
      showError("", err);
    }
  };

  const qItem = accountQuotaItem(eid, prof.id);
  const qItems = accountQuotaItems(eid, prof.id);
  const quotaHint = accountQuotaText(eid, prof.id);
  const tags: string[] = [];
  const plan = account.planType || (isDef ? legacyState?.codexRateLimits?.planType : "") || "";
  if (plan) tags.push(String(plan).toUpperCase());
  if (account.organization) tags.push(String(account.organization));
  const modelCount = Number(account.modelCount);
  if (Number.isFinite(modelCount) && modelCount > 0) tags.push(L(`${modelCount} 个模型`, `${modelCount} models`));

  return (
    <div className="cli-detail-acc-row" data-cd-acc-row={prof.id} data-auth-failed={authFailed ? "1" : "0"} data-profile={prof.id}>
      <div className="cli-detail-acc-top">
        <span className="cd-acc-grip" data-rcd-grip={prof.id} title={L("拖拽调整账号顺序", "Drag to reorder accounts")}><Icon name="grip" size={14} /></span>
        <span className={`acc-tone-wrap${accTone ? ` acc-tone-${accTone}` : ""}${isRelay ? " acc-tone-live" : ""}`}>
          <QuotaWidget
            item={qItem || { windows: [], displayMode: "none", engineId: eid, profileId: prof.id }}
            variant="account"
            size={26}
            label={position}
            options={{ cardMode: true, items: qItems, initial: count === 1 ? engineLabel(eid) : "" }}
          />
          {accTone ? <span className={`acc-dot ${accTone === "hard" ? "red" : "amber"}`} aria-hidden="true" /> : null}
          {isRelay ? <span className="acc-dot live" aria-hidden="true" /> : null}
        </span>
        <span className="cd-acc-pos">{position}</span>
        {editing ? (
          <input
            className="input cli-detail-acc-rename"
            autoFocus
            aria-label={L("修改账号备注", "Rename account")}
            placeholder={L("输入备注；清空可恢复名称", "Enter a note; clear to reset")}
            value={renameVal}
            maxLength={40}
            onChange={(e) => setRenameVal(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void commitRename(); }
              if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(false); }
            }}
          />
        ) : loggedIn && !isLoggingThis ? (
          <button type="button" className="cli-detail-acc-name cli-detail-acc-edit" disabled={renameSaving} title={identityHint ? `${L("修改账号备注", "Rename account")} · ${identityHint}` : L("修改账号备注", "Rename account")}
            onClick={() => { setRenameVal(note); setEditing(true); }}>
            <span className={`truncate${redactName ? " privacy-blur" : ""}`}>{accLabel}</span><Icon name="edit" size={12} />
          </button>
        ) : (
          <span className={`cli-detail-acc-name truncate${redactName ? " privacy-blur" : ""}`} title={identityHint}>{accLabel}</span>
        )}
        {isRelay ? <span className="tag green">{L("接力中", "Relaying")}</span> : null}
        {!isDisplayPrimary ? <span className="tag plain">{L("备用", "Backup")}</span> : null}
        <span className="spacer" />
        <span className={`status-pill ${statusCls}`} data-auth-status={authFailed ? "failed" : undefined}><span className="dot" />{statusText}</span>
        {authFailed ? null : status === "error" ? (
          <button type="button" className="btn xs" onClick={() => void onRefreshAccounts()}>{L("重试检测", "Retry account check")}</button>
        ) : null}
        {showReloginBtn ? (
          <button type="button" className="btn xs primary" data-action="cli-login-start" onClick={(e) => { e.stopPropagation(); requestLogin(eid, prof.id, account.region || ""); }}>
            <Icon name="key" size={12} /> {L("重新登录", "Sign in again")}
          </button>
        ) : showLoginBtn ? (
          <button type="button" className="btn xs primary" data-action="cli-login-start" onClick={(e) => { e.stopPropagation(); requestLogin(eid, prof.id); }}>
            <Icon name="key" size={12} /> {L("登录", "Sign in")}
          </button>
        ) : null}
        <Switch sm checked={prof.enabled !== false} label={L("启用/停用该账号参与轮换", "Toggle account in rotation")} onChange={() => void toggleEnabled()} />
        <button
          type="button"
          className={`btn xs danger${isDef && unbindArmed ? " primary" : ""}`}
          title={isDef ? L("仅在 A.stand 内解绑，不删除外部账号文件", "Unbind inside A.stand only — external account files are kept") : L("删除该隔离账号", "Delete isolated account")}
          onClick={() => void removeAccount()}
        >
          {isDef && unbindArmed ? L("确认解绑", "Confirm unbind") : <Icon name="trash" size={13} />}
        </button>
      </div>
      {quotaHint ? <div className="field-hint account-quota-detail">{quotaHint}</div> : null}
      <CooldownLines rows={authRows} modelNameById={modelNameById} />
      {tags.length ? <div className="cli-detail-acc-meta" style={{ display: "flex", gap: 5, flexWrap: "wrap", paddingLeft: 26 }}>{tags.map((tag) => <span className="tag plain mono" key={tag}>{tag}</span>)}</div> : null}
    </div>
  );
}
