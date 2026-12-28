/**
 * A.stand v2 — CLI detail "账号与状态" section.
 *
 * Renders the real account state (default + isolated profiles) through the L1 → L7 chain,
 * Codex quota bars, cooldown retries and the multi-account rotation hint. Never fabricates
 * usage or authentication: non-Codex engines show an honest status row with no fake bars.
 */

import { ACTIVE_LOGIN_STATUSES } from "./models.js";
import { hasRegionChoice } from "../../core/cli-meta.js";
import { accountQuotaItem, accountQuotaItems, accountQuotaText } from "../../core/quota-select.js";
import { renderQuotaWidget, resolveDisplayMode } from "../../core/quota-widget.js";
import { engineModelIds, kindLabel, relayAccountIndexes, rowSuffix, rowsForEngineAccount, rowsTone, unidentifiedEngineRows } from "../../pages/roles/cooldown-display.js";

/** Positional rotation label shared by provider cards and the detail account rows. */
export function accountPositionLabel(index, L = (zh) => zh) {
  const i = Math.max(0, Number(index) || 0);
  if (i === 0) return L("主", "Main");
  return L(`备${i}`, `B${i}`);
}

export function accountIdentity(eid, account = {}, mask, L, slot = "") {
  const identity = account.email || account.username || account.nickname;
  if (identity) return mask(identity);
  const id = account.userId || account.accountId || account.uid || account.uin || account.loginOwnerId;
  if (id) return eid === "doubao" ? L("豆包 ID", "Doubao ID") + " " + mask(id) : mask(id);
  const named = account.planType || account.organization || account.note;
  if (named) return named;
  // No real identity: speak the pool-A slot wording (主 / 备N) instead of a `#fingerprint`.
  // The fingerprint may only ever surface as a plain `title` hint, never with the legacy `#`.
  return slot || "";
}
function fmtStamp(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const ts = Number.isFinite(Number(raw)) ? Number(raw) : Date.parse(raw);
  if (!Number.isFinite(ts) || Math.abs(ts) > 8.64e15) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** #48 — true when cooldown rows / account verdict prove an auth hard wall.
 *  `kind:"auth"` is authoritative; a bare `account_auth_failed` reason only counts
 *  when kind is absent/manual (mirrors cooldownTone: never override an explicit
 *  quota/billing kind on reason text alone). */
export function isAuthHardWall(rows, account) {
  if ((rows || []).some((row) => row?.kind === "auth" || (row?.reason === "account_auth_failed" && (!row.kind || row.manualOnly)))) return true;
  return account?.authFailed === true || account?.authStatus === "failed" || account?.status === "auth_failed";
}

export function createAccountSection(ctx, models) {
  const {
    esc,
    L,
    iconSvg,
    engineLabel,
    getState,
    isMasked,
    maskText,
    roleQueue,
    renderLoginBar,
    renderInstallBar,
    view,
    rename,
  } = ctx;
  const { allDiscoveredModels } = models;

  const formatAccountDisplay = (eid, account, index = 0) =>
    accountIdentity(eid, account || {}, (text) => text, L, accountPositionLabel(index, L));
  function queueMembershipSummary(eid) {
    const st = getState() || {};
    const modelIdsForEngine = new Set([
      ...(st.settings?.models || []).filter((m) => m.engine === eid).map((m) => m.id),
      ...(st.cliSubModels?.[eid] || []).map((m) => m.id),
    ]);
    const matchPos = (role) => {
      const q = roleQueue(role) || [];
      const idx = q.findIndex((id) => modelIdsForEngine.has(id) || id.startsWith(`cli:${eid}:`));
      return idx >= 0 ? idx + 1 : 0;
    };
    // #47 removed the queue-position concept (去顺位): membership is shown per
    // role only, never as a `白泽 #N` rank label.
    const parts = [];
    if (matchPos("oracle")) parts.push(L("白泽", "Oracle"));
    if (matchPos("hephaestus")) parts.push(L("祝融", "Hephaestus"));
    return parts;
  }

  /** Concise account metadata tags: plan/organization and non-zero model count. */
  function accountMetaTags(source) {
    const tags = [];
    const planType = source?.planType || "";
    const organization = source?.organization || "";
    const modelCount = source?.modelCount;
    if (planType) tags.push(`<span class="tag plain mono">${esc(String(planType).toUpperCase())}</span>`);
    if (organization) tags.push(`<span class="tag plain truncate">${esc(organization)}</span>`);
    if (Number.isFinite(modelCount) && modelCount > 0) {
      tags.push(`<span class="tag plain mono">${esc(L(`${modelCount} 个模型`, `${modelCount} models`))}</span>`);
    }
    return tags.join("");
  }

  function renderAccountsSection(eid, eng) {
    const st = getState() || {};
    const fromState = st.cliAccounts?.[eid];
    const fromDetail = view.accountsData?.account;
    const liveAcc = (fromState?.checkedAt || "") > (fromDetail?.checkedAt || "") ? fromState : fromDetail || fromState;
    const loginSess = st.cliLogins?.[eid] || null;
    const loggingIn = ACTIVE_LOGIN_STATUSES.has(loginSess?.status);
    const defaultUnbound = st.cliDefaultAccountUnbound?.[eid] === true ||
      (Array.isArray(st.settings?.cliAccountProfiles?.[eid]) &&
        st.settings.cliAccountProfiles[eid].some((profile) => profile.id === "default" && profile.defaultAccountUnbound === true));
    const rawProfiles =
      Array.isArray(view.accountsData?.profiles) && view.accountsData.profiles.length > 0
        ? view.accountsData.profiles
        : Array.isArray(st.cliAccountProfiles?.[eid]) && st.cliAccountProfiles[eid].length > 0
        ? st.cliAccountProfiles[eid]
        : defaultUnbound
        ? []
        : [{ id: "default", label: L("默认账号", "Default account"), enabled: true, isDefault: true }];
    const current = st.cliAccountProfiles?.[eid];
    const profiles = Array.isArray(current) && current.length
      ? current.map(profile => ({ ...rawProfiles.find(item => item.id === profile.id), ...profile }))
      : rawProfiles;
    const supportsMulti =
      view.accountsData?.supportsMultiAccountIsolation ??
      ["codex", "deepseek-harness", "qoder", "qoder-cn", "opencode", "codebuddy", "minimax", "doubao", "junie", "kiro", "codearts"].includes(eid);
    const canInAppLogin = eng.installed && Boolean(eng.extensible || eid === "codex" || eid === "deepseek-harness");
    // #41 方案 A 素雅微点（弹窗版）：账号级冷却是逐号单行说明 + 折叠脱敏诊断 + 一键解除，
    // 取代弹窗底部按模型罗列的旧冷却条（判定只认 accountCooldowns 的 kind/manualOnly）。
    const engineModels = engineModelIds(st, eid);
    const modelNameById = new Map();
    for (const m of [...(Array.isArray(st.settings?.models) ? st.settings.models : []), ...(Array.isArray(st.cliSubModels?.[eid]) ? st.cliSubModels[eid] : []), ...(Array.isArray(st.codexModels) ? st.codexModels : [])]) {
      if (m?.id) modelNameById.set(String(m.id), String(m.name || m.displayName || m.modelName || m.id));
    }
    const relayInputs = profiles.map((prof) => {
      const isDef = prof.id === "default" || prof.isDefault === true;
      const account = isDef ? liveAcc : prof;
      return {
        profileId: prof.id,
        enabled: prof.enabled !== false,
        loggedIn: Boolean(account?.loggedIn ?? (isDef && eng.loggedIn)),
      };
    });
    const relayIdx = relayAccountIndexes(st, eid, relayInputs, engineModels);
    if (view && !(view.diagOpen instanceof Set)) view.diagOpen = new Set();
    const enabledMultiCount = profiles.filter((p) => p.enabled).length;
    const discoveredCount = allDiscoveredModels(eid).filter((m) => m && !m.isDefault).length;

    const rowsHtml = profiles
      .map((prof, index) => {
        const isDef = prof.id === "default" || prof.isDefault === true;
        // Display-primary is broader than the backend #1 default slot: a sole remaining account
        // promoted after unbinding #1 keeps its own id/auth dir but reads as the main account.
        const isDisplayPrimary =
          isDef || prof.isPrimary === true || prof.promotedPrimary === true || prof.isSoleAccount === true || profiles.length === 1;
        const account = isDef ? liveAcc : prof;
        const loggedIn = Boolean(account?.loggedIn ?? (isDef && eng.loggedIn));
        const identity = formatAccountDisplay(eid, { ...account, note: "" }, index);
        const position = accountPositionLabel(index, L);
        // The row already carries an explicit 主 / 备N slot badge; a slot-only identity would only
        // duplicate it, so fall back to the real profile label in that case.
        const specificIdentity = identity && identity !== position ? identity : "";
        const rawLabel = prof.label || "";
        const label = isDisplayPrimary && /^(?:备用账号|Backup account)$/i.test(rawLabel.trim())
          ? L("默认账号", "Default account")
          : rawLabel || L("默认账号", "Default account");
        const genericLabel = /^(?:默认账号|备用账号|国际版账号|Default account|Backup account|Global account|[0-9]+|profile-[a-f0-9]+)$/i.test(label);
        const note = view.renameNotes?.get(prof.id) ?? (account?.note || prof.note || "");
        const primaryIdentity = /^\d+$|^(豆包 ID|Doubao ID) /i.test(specificIdentity) ? "" : specificIdentity;
        const userLabel = note || (!genericLabel && label !== prof.id ? label : "");
        const accLabel = userLabel || primaryIdentity || label;
        const identityHint = specificIdentity && specificIdentity !== accLabel && !isMasked() ? specificIdentity : "";
        const redactName = isMasked() && !userLabel && primaryIdentity === accLabel;
        const isLoggingThis = loggingIn && (loginSess?.profileId ? loginSess.profileId === prof.id : isDef);
        const edit = rename?.viewFor(prof.id);
        const hint = L("修改账号备注", "Rename account");
        const nameMarkup = edit?.editing
          ? `<input class="input cli-detail-acc-rename" data-cd-field="renameNote" data-cd-rename-input="${esc(prof.id)}"
               data-focus-key="cd-rename-${esc(prof.id)}" aria-label="${esc(hint)}" placeholder="${esc(L("输入备注；清空可恢复名称", "Enter a note; clear to reset"))}" value="${esc(edit.value)}" maxlength="40" />`
          : loggedIn && !isLoggingThis
          ? `<button type="button" class="cli-detail-acc-name cli-detail-acc-edit" data-action="cd-rename-profile"
               data-profile="${esc(prof.id)}" data-note="${esc(note)}" aria-label="${esc(hint)}"
               title="${esc(identityHint ? hint + " · " + identityHint : hint)}" ${edit?.saving ? "disabled" : ""}>
               <span class="truncate${redactName ? " privacy-blur" : ""}">${esc(accLabel)}</span>${iconSvg("edit", 12)}</button>`
          : `<span class="cli-detail-acc-name truncate${redactName ? " privacy-blur" : ""}" title="${esc(identityHint)}">${esc(accLabel)}</span>`;
        const isLocalConfigOnly = Boolean(account?.localConfigOnly || account?.loginMethod === "local config");
        // The backend's explicit "usable without any account" verdict (OpenCode free tier).
        const noAuthRequired = Boolean(account?.noAuthRequired);
        // #48 (CodeBuddy) — an auth hard wall (`kind:"auth"` / reason `account_auth_failed`
        // in accountCooldowns, or an explicit auth-failed account verdict) must never sit
        // next to a green "已登录" pill: the pill flips to amber/red `鉴权失效` and a
        // `重新登录` button appears instead of the normal login gating.
        const authRows = rowsForEngineAccount(st, eid, prof.id, engineModels);
        const directAuthRows = (Array.isArray(st.accountCooldowns) ? st.accountCooldowns : []).filter(
          (row) => row && (row.profileId === prof.id || (!row.profileId && isDef)) &&
            (row.kind === "auth" || (row.reason === "account_auth_failed" && (!row.kind || row.manualOnly))) &&
            (!engineModels || !engineModels.size || engineModels.has(row.modelId))
        );
        const authFailed = !isLoggingThis && (
          isAuthHardWall(authRows, account) ||
          directAuthRows.length > 0 ||
          account?.authFailed === true ||
          account?.authStatus === "failed" ||
          account?.status === "auth_failed"
        );
        // #25 bug ① / ④ — a signed-in account never shows a black "登录" button or a manual switch button.
        const showLoginBtn = !isLoggingThis && canInAppLogin && !noAuthRequired && !(loggedIn && !isLocalConfigOnly);
        const showReloginBtn = authFailed && eng.installed && !noAuthRequired;
        const status = account?.status || (!eng.installed ? "not_installed" : view.accountsData ? "" : "probing");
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
          : status === "probing"
          ? L("正在检测账号…", "Checking account…")
          : status === "error"
          ? L("检测失败", "Account check failed")
          : status === "not_installed"
          ? L("未安装", "Not installed")
          : status === "unknown"
          ? L("账号状态待确认", "Sign-in status unverified")
          : L("待登录", "Sign in needed");
        const statusCls = isLoggingThis ? "warn" : authFailed ? "warn" : loggedIn || noAuthRequired ? "on" : "warn";
        const metaSource = isDef
          ? {
              ...liveAcc,
              planType: liveAcc?.planType || (eid === "codex" ? st.codexRateLimits?.planType : "") || "",
              modelCount: liveAcc?.modelCount ?? discoveredCount,
            }
          : { ...prof, modelCount: discoveredCount };
        const metaTags = accountMetaTags(metaSource);
        const codeartsHint =
          isDisplayPrimary && eid === "codearts" && !loggedIn
            ? `<div class="cli-detail-multi-tip">${esc(L("华为云 CodeArts 需在门户页面获取并配置 CODEARTS_CLI_AK / CODEARTS_CLI_SK（或完成门户授权）；配置完成后点「刷新检测」即可。", "CodeArts needs CODEARTS_CLI_AK / CODEARTS_CLI_SK from the Huawei Cloud portal (or a completed portal authorization); press Refresh afterwards."))}</div>`
            : "";
        const accRows = rowsForEngineAccount(st, eid, prof.id, engineModels);
        const accTone = accRows.length ? rowsTone(accRows) : "";
        const isRelay = relayIdx.has(index);
        const accNoteHtml = accRows.length
          ? `<div class="cd-acc-note">${accRows
              .map((row) => {
                const key = `${row.modelId}:${row.profileId || "default"}`;
                const open = view.diagOpen?.has?.(key);
                const suffix = rowSuffix(row);
                const summary = `${accRows.length > 1 ? `${modelNameById.get(row.modelId) || row.modelId} · ` : ""}${kindLabel(row)}${suffix ? ` · ${suffix}` : ""}`;
                return `<div class="cd-acc-note-line">
                  <span class="truncate" title="${esc(summary)}">${esc(summary)}</span>
                  <span class="cd-acc-note-actions">
                    ${row.diagnostic ? `<button class="link-btn" data-action="cd-toggle-diag" data-key="${esc(key)}" aria-expanded="${Boolean(open)}">${esc(open ? L("收起", "Hide") : L("查看原始报错", "View raw error"))}</button>` : ""}
                    <button class="btn xs" data-action="clear-cooldown" data-model="${esc(row.modelId)}"${row.profileId ? ` data-profile="${esc(row.profileId)}"` : ""}${row.accountScope ? ` data-scope="${esc(row.accountScope)}"` : ""}>${esc(L("一键解除", "Clear now"))}</button>
                  </span>
                </div>${open && row.diagnostic ? `<pre class="cd-acc-diag">${esc(row.diagnostic)}</pre>` : ""}`;
              })
              .join("")}</div>`
          : "";
        return `<div class="cli-detail-acc-row" data-cd-acc-row="${esc(prof.id)}">
          <div class="cli-detail-acc-top">
            <span class="cd-acc-grip" data-cd-drag="${esc(prof.id)}" title="${esc(L("拖拽调整账号顺序", "Drag to reorder accounts"))}">${iconSvg("grip", 14)}</span>
            <span class="acc-tone-wrap${accTone ? ` acc-tone-${accTone}` : ""}${isRelay ? " acc-tone-live" : ""}">${renderQuotaWidget(accountQuotaItem(eid, prof.id) || { windows: [] }, { variant: "account", label: position, initial: profiles.length === 1 && resolveDisplayMode(accountQuotaItem(eid, prof.id) || { windows: [] }) === "none" ? engineLabel(eid) : "", size: 26, cardMode: true, items: accountQuotaItems(eid, prof.id) })}${accTone ? `<span class="acc-dot ${accTone === "hard" ? "red" : "amber"}" aria-hidden="true"></span>` : ""}${isRelay ? `<span class="acc-dot live" aria-hidden="true"></span>` : ""}</span>
            ${nameMarkup}
            ${isRelay ? `<span class="tag green">${esc(L("接力中", "Relaying"))}</span>` : ""}
            ${!isDisplayPrimary ? `<span class="tag plain">${esc(L("备用", "Backup"))}</span>` : ""}
            <span class="spacer"></span>
            <span class="status-pill ${statusCls}"><span class="dot"></span>${esc(statusText)}</span>
            ${status === "error" ? `<button class="btn xs" data-action="cd-refresh-models">${esc(L("重试检测", "Retry account check"))}</button>` : ""}
            ${showReloginBtn
              ? `<button class="btn xs primary" data-action="cli-login-start" data-engine="${esc(eid)}" data-profile="${esc(prof.id)}">${iconSvg("key")} ${esc(L("重新登录", "Sign in again"))}</button>`
              : showLoginBtn
              ? `<button class="btn xs primary" data-action="cli-login-start" data-engine="${esc(eid)}" data-profile="${esc(prof.id)}">${iconSvg("key")} ${esc(L("登录", "Sign in"))}</button>`
              : ""}
            <button class="switch sm ${prof.enabled ? "on" : ""}" role="switch" aria-checked="${prof.enabled ? "true" : "false"}"
              data-action="${isDef ? "cd-toggle-default" : "cd-toggle-profile"}" data-profile="${esc(prof.id)}"
              title="${esc(L("启用/停用该账号参与轮换", "Toggle account in rotation"))}"></button>
            <button class="btn xs danger" data-action="${isDef ? "cd-unbind-default" : "cd-del-profile"}" data-profile="${esc(prof.id)}"
              title="${esc(isDef ? L("仅在 A.stand 内解绑，不删除外部账号文件", "Unbind inside A.stand only — external account files are kept") : L("删除该隔离账号", "Delete isolated account"))}">${iconSvg("trash")}</button>
          </div>
          ${accountQuotaText(eid, prof.id, L) ? `<div class="field-hint account-quota-detail">${esc(accountQuotaText(eid, prof.id, L))}</div>` : ""}
          ${accNoteHtml}
          ${metaTags ? `<div class="cli-detail-acc-meta">${metaTags}</div>` : ""}
          ${codeartsHint}
        </div>`;
      })
      .join("");

    const multiTip =
      supportsMulti && enabledMultiCount > 1
        ? `<div class="cli-detail-multi-tip">${esc(L(`已启用 ${enabledMultiCount} 个隔离账号：遇 429 限流、5xx 异常或 401 失效时自动轮换下一个。`, `${enabledMultiCount} isolated accounts active: auto-rotates on 429/5xx/401.`))}</div>`
        : "";

    const addProfileHtml = supportsMulti
      ? view.addingProfile
        ? `<div class="stack" style="gap:6px">
            <div class="cli-detail-add-form">
              ${hasRegionChoice(getState(), eid)
                ? `<div class="seg" role="tablist" style="flex-shrink:0">
                    <button class="seg-btn ${view.profileRegionDraft !== "global" ? "active" : ""}" data-action="cd-profile-region" data-region="cn">${esc(L("标准版", "Standard"))}</button>
                    <button class="seg-btn ${view.profileRegionDraft === "global" ? "active" : ""}" data-action="cd-profile-region" data-region="global">${esc(L("国际版", "Global"))}</button>
                  </div>`
                : ""}
              <button class="btn xs primary" data-action="cd-save-profile" ${view.addingLogin ? "disabled" : ""}>${esc(view.addingLogin ? L("正在登录…", "Starting sign-in…") : L("创建并登录", "Create & sign in"))}</button>
              <button class="btn xs ghost" data-action="cd-cancel-add-profile">${esc(L("取消", "Cancel"))}</button>
            </div>
            ${eid === "doubao"
              ? `<div class="cli-detail-multi-tip" style="color:var(--amber)">${esc(L("提示：豆包切号时会短暂切换本机豆包登录态（若外部终端同时在使用豆包也会同步切换），后台会自动备份原号并仅在额度不足或手动切号时执行。", "Note: switching Doubao accounts swaps the local Doubao login session (affecting external Doubao CLI sessions); your original account is backed up automatically."))}</div>`
              : ""}
          </div>`
        : `<button class="cli-detail-add-btn" data-action="cd-open-add-profile">
            ${iconSvg("plus", 13)}
            <span>${esc(L(`添加另一个 ${engineLabel(eid)} 账号（多账号轮换）`, `Add another ${engineLabel(eid)} account (multi-account rotation)`))}</span>
          </button>`
      : "";

    // Unidentified legacy buckets keep a slot-level entry here — never pinned to any
    // account row. The clear carries the host-provided accountScope verbatim (exact
    // bucket), or degrades to a whole-slot clear when the bucket has no scope at all.
    const slotRows = unidentifiedEngineRows(st, eid, engineModels);
    const slotHtml = slotRows.length
      ? `<div class="cd-acc-note">${slotRows
          .map((row) => {
            const key = `${row.modelId}:slot`;
            const open = view.diagOpen?.has?.(key);
            const suffix = rowSuffix(row);
            const summary = `${modelNameById.get(row.modelId) || row.modelId} · ${L("账号未确认", "Account unconfirmed")} · ${kindLabel(row)}${suffix ? ` · ${suffix}` : ""}`;
            return `<div class="cd-acc-note-line">
              <span class="truncate" title="${esc(summary)}">${esc(summary)}</span>
              <span class="cd-acc-note-actions">
                ${row.diagnostic ? `<button class="link-btn" data-action="cd-toggle-diag" data-key="${esc(key)}" aria-expanded="${Boolean(open)}">${esc(open ? L("收起", "Hide") : L("查看原始报错", "View raw error"))}</button>` : ""}
                <button class="btn xs" data-action="clear-cooldown" data-model="${esc(row.modelId)}"${row.accountScope ? ` data-scope="${esc(row.accountScope)}"` : ""}>${esc(L("一键解除", "Clear now"))}</button>
              </span>
            </div>${open && row.diagnostic ? `<pre class="cd-acc-diag">${esc(row.diagnostic)}</pre>` : ""}`;
          })
          .join("")}</div>`
      : "";

    const unboundHint = defaultUnbound && !profiles.length
      ? `<div class="cli-detail-multi-tip">${esc(L(
          "主账号（已解绑）：外部登录文件保留。使用同一账号登录即可恢复主槽位。",
          "Main account (unbound): external login files are kept. Sign in with the same account to restore the main slot."
        ))}</div>`
      : "";

    return `<div class="cli-detail-card">
      ${rowsHtml}
      ${slotHtml}
      ${unboundHint}
      ${multiTip}
      ${addProfileHtml}
    </div>
    ${renderLoginBar(eid)}
    ${renderInstallBar(eid)}`;
  }

  return { formatAccountDisplay, queueMembershipSummary, renderAccountsSection };
}
