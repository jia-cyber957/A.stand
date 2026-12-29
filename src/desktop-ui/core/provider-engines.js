import { cliAccountSlots, hasUsableCliAccount } from "./cli-availability.js";
import { engineIconSvg, iconSvg } from "./icons.js";
import { accountIdentity, accountPositionLabel } from "../modals/cli-detail/accounts.js";
import { esc, fmtCountdown, privacyBlur } from "./formatting.js";
import { cooldowns, engineLabel, modelById, shortEngineLabel } from "./model-catalog.js";
import { engineQuotaItems } from "./quota-select.js";
import { isEn, t } from "./translations.js";
import { state, ui } from "./ui-state.js";
import { engineCooldownModels, renderQuotaBars } from "./provider-quota.js";
import { getCliCatalogModal } from "./view-bridges.js";

const L = (zh, en) => isEn() ? en : zh;

function engineStatusPill(eng) {
  if (!eng || !eng.installed) return `<span class="status-pill off"><span class="dot"></span>${esc(t("statusMissing"))}</span>`;
  if (eng.status === "ready") return `<span class="status-pill on"><span class="dot"></span>${esc(t("statusReady"))}</span>`;
  if (eng.status === "node_too_old") return `<span class="status-pill warn"><span class="dot"></span>${esc(t("statusNodeOld"))}</span>`;
  return `<span class="status-pill warn"><span class="dot"></span>${esc(t("statusLogin"))}</span>`;
}

export function channelCooldownModels(channel) {
  const cd = cooldowns();
  const ids = new Set((channel?.models || []).map((m) => m.id));
  return Object.keys(cd)
    .filter((id) => ids.has(id))
    .map((id) => ({ model: modelById(id) || (channel.models || []).find((m) => m.id === id), cd: cd[id] }))
    .filter((x) => x.model && x.cd);
}

export function engineModelCount(eid) {
  if (eid === "codex") {
    const cm = Array.isArray(state?.codexModels) ? state.codexModels : [];
    return cm.length || 0;
  }
  if (eid === "deepseek-harness") {
    // DSH exposes the same models as a flat catalog and per-channel lists.
    const channels = [...(state?.dshChannels || []), ...(state?.settings?.channels || [])];
    const disabled = new Set(channels.filter(c => c.enabled === false).map(c => c.id));
    const models = [...(state?.dshModels || []), ...channels.filter(c => !disabled.has(c.id)).flatMap(c => c.models || [])];
    return new Set(models.filter(m => m?.id && m.enabled !== false && !disabled.has(m.channelId)).map(m => m.id)).size;
  }
  return (state?.cliSubModels?.[eid] || []).filter((m) => m && !m.isDefault).length;
}

export function engineLoginSummary(eid) {
  const acc = state?.cliAccounts?.[eid] || null;
  const subCount = engineModelCount(eid);
  const probing = acc?.status === "probing";
  const primary = cliAccountSlots(state, eid).find((slot) => slot.id === "default");
  const loggedIn = primary?.loggedIn === true;
  // The backend's explicit "usable without any account" verdict (OpenCode free tier).
  const noAuthRequired = primary?.noAuthRequired === true;
  const identity = accountIdentity(eid, acc || {}, (text) => text, L, accountPositionLabel(0, L));
  return { loggedIn, probing, identity, subCount, acc, noAuthRequired };
}
/** Top full-width section tile: pure CLI runtime/container status (no duplicate login buttons). */
export function renderEngineTile(eid) {
  const eng = state?.engines?.[eid] || {};
  const meta = state?.cliEnginesMeta?.[eid] || {};
  const label = engineLabel(eid);
  const isCustom = Boolean(eng.custom || meta.custom);
  const proto = eng.protocol || meta.protocol || (eid === "codex" ? "native" : eid === "deepseek-harness" ? "acp" : "");
  const protoPill =
    proto === "acp"
      ? `<span class="tag blue">ACP</span>`
      : proto === "headless"
      ? `<span class="tag plain">Headless</span>`
      : proto === "native"
      ? `<span class="tag plain">Native</span>`
      : "";
  const subCount = engineModelCount(eid);
  const test = ui.channelTest && ui.channelTest.key === `cli:${eid}` ? ui.channelTest : null;
  const installBarHtml = getCliCatalogModal().renderInstallBar(eid);
  const cliUpd = (ui.updates?.clis || []).find((c) => c.id === eid && c.hasUpdate);

  return `<div class="cli-engine-tile">
    <div class="cli-engine-tile-top" data-action="cd-open" data-engine="${esc(eid)}" style="cursor:pointer">
      <div class="engine-avatar brand sm">${engineIconSvg(eid, 22)}</div>
      <div class="min-w-0" style="flex:1">
        <div class="cli-engine-tile-name">
          <span class="truncate">${esc(label)}</span>
          ${protoPill}
          ${isCustom ? `<span class="tag violet">${esc(isEn() ? "Custom" : "自定义")}</span>` : ""}
        </div>
        <div class="cli-engine-tile-meta">
          <span class="dot-inline ${eng.installed ? "ok" : "off"}"></span>
          <span class="mono truncate">${esc(eng.version || (eng.installed ? (isEn() ? "Installed" : "已安装") : t("statusMissing")))}</span>
          ${subCount > 0 ? `<span>· ${esc(isEn() ? `${subCount} models` : `${subCount} 模型`)}</span>` : ""}
          ${cliUpd ? `<span class="tag blue" style="font-size:11.5px">↑ v${esc(cliUpd.latestVersion)}</span>` : ""}
        </div>
      </div>
    </div>
    ${test
      ? `<div class="cli-engine-tile-test" style="color:${test.ok ? "var(--green)" : "var(--red)"}">${esc(test.ok ? `${t("connOk")}${test.latencyMs ? ` (${test.latencyMs}ms)` : ""}` : `${t("connFail")}${test.error ? `: ${test.error}` : ""}`)}</div>`
      : ""}
    ${installBarHtml}
    <div class="cli-engine-tile-actions">
      <button class="btn xs" data-action="test-cli" data-engine="${esc(eid)}" ${test && test.loading ? "disabled" : ""}>${iconSvg("zap")} ${esc(test && test.loading ? t("testing") : isEn() ? "Test" : "测试")}</button>
      <button class="btn xs" data-action="cd-open" data-engine="${esc(eid)}">${iconSvg("settings", 12)} ${esc(isEn() ? "Details" : "详情")}</button>
      ${isCustom
        ? `<button class="btn xs" data-action="cli-open-custom" data-engine="${esc(eid)}" title="${esc(t("edit"))}">${iconSvg("edit")}</button>
           <button class="btn xs danger" data-action="cli-delete-custom" data-engine="${esc(eid)}" title="${esc(t("delete"))}">${iconSvg("trash")}</button>`
        : ""}
    </div>
  </div>`;
}

/** Bottom-left column: Account-first cards (1 card per account; clicking opens the same CLI detail modal). */
export function renderCliAccountCards(eid) {
  const eng = state?.engines?.[eid] || {};
  const rl = state?.codexRateLimits;
  const showQuota = eid === "codex" && Boolean(rl);
  const { loggedIn, probing, identity, subCount, acc, noAuthRequired } = engineLoginSummary(eid);
  const loginSess = state?.cliLogins?.[eid] || null;
  const loggingIn = Boolean(
    loginSess && (loginSess.status === "starting" || loginSess.status === "waiting_browser" || loginSess.status === "waiting_qr")
  );
  const canInAppLogin = Boolean(
    eng.installed && (eng.extensible || ["doubao", "qoder", "qoder-cn", "minimax", "opencode", "codebuddy", "junie", "kiro", "codearts"].includes(eid))
  );
  const loginBarHtml = eng.installed ? getCliCatalogModal().renderLoginBar(eid) : "";
  const cooled = engineCooldownModels(eid);
  const cliShort = shortEngineLabel(eid);
  const planBadge =
    eid === "codex" && (rl?.planType || acc?.planType)
      ? String(rl?.planType || acc?.planType).toUpperCase()
      : eid === "deepseek-harness" && loggedIn
      ? isEn() ? "Official" : "官方"
      : acc?.loginMethod === "minimax_oauth" && loggedIn
      ? "OAuth"
      : "";
  const isLocalConfigOnly = Boolean(acc?.localConfigOnly || acc?.loginMethod === "local config");
  const rawProfiles = Array.isArray(state?.cliAccountProfiles?.[eid]) && state.cliAccountProfiles[eid].length > 0
    ? state.cliAccountProfiles[eid]
    : [{ id: "default", label: "", enabled: true, isDefault: true }];

  const defaultTitle =
    identity && identity !== "已登录" && identity !== "Signed in"
      ? identity
      : loggedIn
      ? eid === "codex"
        ? isEn() ? "ChatGPT local session" : "ChatGPT 本地登录态"
        : eid === "deepseek-harness"
        ? isEn() ? "DeepSeek Official Account" : "DeepSeek 官方账号"
        : `${cliShort} ${isEn() ? "Account" : "默认账号"}`
      : loggingIn
      ? isEn() ? "Signing in…" : "正在登录…"
      : noAuthRequired
      ? isEn() ? "No sign-in needed" : "无需登录"
      : isEn() ? "Not signed in" : "未登录";

  const identitySpecific = Boolean(identity && identity !== "已登录" && identity !== "Signed in");

  return rawProfiles
    .map((prof, index) => {
      const isDef = prof.id === "default" || prof.isDefault;
      // Magpie-style blur: only sensitive identity text is blurred; provider/engine
      // names, model counts and plan badges stay crisp.
      const profileIdentity = isDef
        ? ""
        : accountIdentity(eid, prof, (text) => text, L, accountPositionLabel(index, L));
      const profileTitle = [...new Set([prof.label || prof.id, profileIdentity].filter(Boolean))].join(" · ");
      const titleHtml = isDef
        ? identitySpecific
          ? privacyBlur(identity, ui.privacyMask)
          : esc(defaultTitle)
        : privacyBlur(profileTitle, ui.privacyMask);
      const cardLoggedIn = isDef ? loggedIn : prof.enabled !== false && prof.loggedIn === true;
      // Usable without a login session (OpenCode free tier) — never a forged account.
      const cardNoAuth = isDef ? noAuthRequired : prof.noAuthRequired === true;
      const signingIn = loggingIn && (loginSess.profileId ? loginSess.profileId === prof.id : isDef);
      const checking = isDef ? probing : prof.status === "probing";
      const probeError = (isDef ? acc : prof)?.status === "error";
      const statusDot = signingIn ? "warn" : checking || prof.enabled === false ? "off" : cardLoggedIn || cardNoAuth ? "ok" : "warn";
      const statusLine = isDef
        ? signingIn
          ? isEn() ? "Waiting for sign-in confirmation…" : "登录中 · 等待授权确认…"
          : checking
          ? isEn() ? "Checking sign-in…" : "正在检测账号状态…"
          : probeError
          ? L("账号检测失败 · 打开详情重试", "Account check failed — open details to retry")
          : noAuthRequired
          ? L("无需登录 · 免费模型可用", "No sign-in needed · free models work")
          : isLocalConfigOnly
          ? L("本地配置可用", "Local config ready")
          : cardLoggedIn
          ? `${isEn() ? "Ready" : "正常可用"}${subCount > 0 ? ` · ${isEn() ? `${subCount} models` : `${subCount} 个模型`}` : ""}`
          : acc?.status === "unknown"
          ? L("账号状态待确认", "Sign-in status unverified")
          : isEn() ? "Not signed in — click Sign in" : "待登录 · 点击右侧登录"
        : signingIn ? L("正在登录…", "Signing in…")
        : checking ? L("正在检测账号状态…", "Checking sign-in…")
        : probeError ? L("账号检测失败 · 打开详情重试", "Account check failed — open details to retry")
        : prof.enabled === false ? L("已暂停", "Paused")
        : cardLoggedIn ? L("已登录 · 参与轮换", "Signed in · Active in rotation")
        : cardNoAuth ? L("无需登录 · 免费模型可用", "No sign-in needed · free models work")
        : prof.localConfigOnly ? L("本地配置可用", "Local config ready")
        : L("待登录", "Sign in needed");
      const badge = isDef ? planBadge : prof.planType;

      return `<div class="cli-account-card ${cardLoggedIn ? "signed-in" : ""}">
        <div class="cli-account-top">
          <div class="engine-avatar brand sm" data-action="cd-open" data-engine="${esc(eid)}" style="cursor:pointer">${engineIconSvg(eid, 22)}</div>
          <div class="cli-account-main" data-action="cd-open" data-engine="${esc(eid)}" style="cursor:pointer">
            <div class="cli-account-title">
              <span class="truncate">${titleHtml}</span>
              <span class="tag plain" style="font-size:11.5px">${esc(cliShort)}</span>
              ${badge ? `<span class="tag blue" style="font-size:11.5px">${esc(badge)}</span>` : ""}
              ${!isDef ? `<span class="tag plain" style="font-size:11.5px">${esc(isEn() ? "Isolated" : "独立账号")}</span>` : ""}
            </div>
            <div class="cli-account-sub">
              <span class="dot-inline ${statusDot}"></span>
              <span class="truncate">${esc(statusLine)}</span>
            </div>
          </div>
          <div class="cli-account-right">
            ${isDef && eid === "codex"
              ? `<button class="icon-btn sm" data-action="refresh-quota" title="${esc(t("refreshQuota"))}">${iconSvg("refresh", 13)}</button>`
              : ""}
            ${isDef && !cardLoggedIn && !loggingIn && canInAppLogin
              ? `<button class="btn xs primary" data-action="cli-login-start" data-engine="${esc(eid)}">${iconSvg("key")} ${esc(isEn() ? "Sign in" : "登录")}</button>`
              : `<button class="btn xs ghost" data-action="cd-open" data-engine="${esc(eid)}" title="${esc(isEn() ? "Open CLI details" : "查看详情")}">${iconSvg("chevronRight", 13)}</button>`}
          </div>
        </div>
        ${isDef && showQuota
          ? `<div class="cli-account-extra">${renderQuotaBars()}${rl?.cached ? `<div class="field-hint" style="margin-top:4px;font-size:11.5px">${esc(isEn() ? "Showing cached quota — click refresh when online." : "显示上次缓存额度 · 连通 chatgpt.com 后点右上角刷新")}</div>` : ""}</div>`
          : isDef && eid === "codex" && cardLoggedIn
          ? `<div class="cli-account-extra"><div class="field-hint" style="font-size:11.5px">${esc(isEn() ? "5h/7d quota unavailable (cannot reach chatgpt.com — click refresh when online)." : "暂未同步 5h/7d 额度（需可访问 chatgpt.com 后点右上角刷新）")}</div></div>`
          : ""}
        ${isDef && cooled.length
          ? `<div class="row wrap" style="gap:6px;padding:0 12px 10px 48px">${cooled
              .map(
                (x) => `<span class="tag amber">⏳ ${esc(x.model.name)} · ${esc(x.cd.manualOnly ? t("balanceDepleted") : fmtCountdown(x.cd.untilMs))}
                  <button class="chip-btn" data-action="clear-cooldown" data-model="${esc(x.model.id)}" title="${esc(t("restore"))}">${esc(t("restore"))}</button>
                </span>`
              )
              .join("")}</div>`
          : ""}
        ${isDef && loginBarHtml ? `<div class="cli-account-login-slot">${loginBarHtml}</div>` : ""}
      </div>`;
    })
    .join("");
}

/* --------------------------------------------------------------------------
   #34 — provider card data helpers. The card markup (48px brand mark, account
   circles, pointer-events sorting) lives in pages/providers/provider-cards.js.
   Accounts are ordered by `主 / 备1 / 备2`; the persistence contract stays
   `PUT /api/cli-profiles/:engineId/reorder` with `{ profileIds }`.
   -------------------------------------------------------------------------- */

export function providerAccounts(eid) {
  const { identity } = engineLoginSummary(eid);
  const specific = identity && identity !== "已登录" && identity !== "Signed in" ? identity : "";
  return cliAccountSlots(state, eid).map((profile) => ({
    profileId: profile.id,
    label: profile.note || profile.label || (profile.id === "default" ? specific || engineLabel(eid) : profile.id),
    loggedIn: profile.loggedIn,
    noAuthRequired: profile.noAuthRequired,
    enabled: profile.enabled,
  }));
}

export const providerHasUsableAccount = (eid) => hasUsableCliAccount(state, eid);

/** queue → signed-in → not signed in; the order inside a zone stays stable. */
export function providerCardGroups(engineIds) {
  const groups = { queue: [], signed: [], signedOut: [] };
  for (const eid of engineIds) {
    if (!providerHasUsableAccount(eid)) groups.signedOut.push(eid);
    else if (engineQuotaItems(eid).some((item) => item.inQueue)) groups.queue.push(eid);
    else groups.signed.push(eid);
  }
  return groups;
}

