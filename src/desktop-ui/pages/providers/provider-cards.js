import { hasQuotaReading } from "../../../core/queue-key.mjs";
import { engineIconSvg } from "../../core/icons.js";
import { esc } from "../../core/formatting.js";
import { engineLabel } from "../../core/model-catalog.js";
import { engineModelCount, providerAccounts, providerHasUsableAccount } from "../../core/provider-engines.js";
import { providerQuotaName } from "../../core/queue-quota.js";
import { accountQuotaItems, engineQuotaItems } from "../../core/quota-select.js";
import { renderQuotaWidget } from "../../core/quota-widget.js";
import { isEn, t } from "../../core/translations.js";
import { state, ui } from "../../core/ui-state.js";
import { accountPositionLabel } from "../../modals/cli-detail/accounts.js";
import { engineModelIds, kindLabel, relayAccountIndexes, rowSuffix, rowsForEngineAccount, rowsTone } from "../roles/cooldown-display.js";

const L = (zh, en) => (isEn() ? en : zh);

/**
 * #55 — derive the compact quota-source badge from the real backend fields
 * (`source` / `pluginId` / `advisoryOnly`): native-only → 原生， plugin-only →
 * 插件， both across the engine's accounts → 原生+插件， no quota reading → "".
 */
export function quotaSourceBadgeText(items) {
  const readings = (Array.isArray(items) ? items : []).filter(hasQuotaReading);
  if (!readings.length) return "";
  let native = false;
  let plugin = false;
  for (const item of readings) {
    const isPlugin = item.source === "plugin" || Boolean(item.pluginId) || item.advisoryOnly === true;
    if (isPlugin) plugin = true;
    else native = true;
  }
  if (native && plugin) return L("原生+插件", "Native+Plugin");
  if (plugin) return L("插件", "Plugin");
  return L("原生", "Native");
}

function quotaSourceBadge(eid) {
  const text = quotaSourceBadgeText(engineQuotaItems(eid));
  if (!text) return "";
  return `<span class="pv-source-badge" title="${esc(L("额度来源", "Quota source"))}">${esc(text)}</span>`;
}

function renderAccountWidgets(eid, accounts, hasQuota, balanceNote) {
  // #41 方案 A 素雅微点：异常账号虚线灰 + 黄点（额度 / 限流 / 偶发 / 熔断）或浅红 + 红点（鉴权 / 欠费硬墙）；
  // 已冷却账号之后第一个可用备号 = 接力中，亮绿环 + 绿点。判定只认 accountCooldowns 的 kind/manualOnly。
  const modelIds = engineModelIds(state, eid);
  const relayIdx = relayAccountIndexes(state, eid, accounts, modelIds);
  const channels = engineQuotaItems(eid).filter(item => item.channelId && hasQuotaReading(item));
  const profiles = accounts.map((account, index) => {
    const position = accountPositionLabel(index, L);
    const items = accountQuotaItems(eid, account.profileId).filter(item => !item.channelId);
    const quota = items.find(item => item.preferred && hasQuotaReading(item)) || items.find(hasQuotaReading) || items[0];
    // accountLabel 是真实账号身份（可能是打码邮箱）；缺失时按顺位回退 主/备1/备2。
    const identity = ui.privacyMask ? "" : String(quota?.accountLabel || account.label || "").trim();
    let title = identity && identity !== position ? `${position} · ${identity}` : position;
    const rows = rowsForEngineAccount(state, eid, account.profileId, modelIds);
    const tone = rows.length ? rowsTone(rows) : "";
    if (rows.length) {
      const first = rows[0];
      const suffix = rowSuffix(first);
      title += ` · ${kindLabel(first)}${suffix ? ` · ${suffix}` : ""}${rows.length > 1 ? ` · +${rows.length - 1}` : ""}`;
    }
    const isRelay = relayIdx.has(index);
    if (isRelay) title += ` · ${t("cdRelayTooltip")}`;
    // Keep actual cooldown/relay alerts even when the provider has no quota API.
    if ((!hasQuota || (channels.length && !hasQuotaReading(quota))) && !tone && !isRelay) return "";
    const widgetHtml = hasQuota ? renderQuotaWidget(quota || { displayMode: "none" }, {
      variant: "account", label: position, size: 30, cardMode: true, items,
      tipHeader: title, balanceNote,
    }) : "";
    const hasCustomTip = widgetHtml.includes("qw-has-portal-tip");
    return `<span class="pv-account acc-tone-wrap${tone ? ` acc-tone-${tone}` : ""}${isRelay ? " acc-tone-live" : ""}" data-pv-drag="${esc(eid)}" data-pv-profile="${esc(account.profileId)}" data-pv-node="account:${esc(eid)}:${esc(account.profileId)}"
      ${hasCustomTip ? "" : `title="${esc(title)}"`} aria-label="${esc(title)}">${widgetHtml}${tone ? `<span class="acc-dot ${tone === "hard" ? "red" : "amber"}" aria-hidden="true"></span>` : ""}${isRelay ? `<span class="acc-dot live" aria-hidden="true"></span>` : ""}</span>`;
  });
  // A channel has its own billing identity. It is never a draggable CLI profile.
  for (const item of channels) {
    const tipHeader = (!ui.privacyMask && item.accountLabel) || providerQuotaName(eid);
    const widget = renderQuotaWidget(item, { variant: "account", cardMode: true, size: 30, tipHeader, balanceNote });
    profiles.push(`<span class="pv-account" data-pv-node="channel:${esc(eid)}:${esc(item.channelId)}">${widget}</span>`);
  }
  return profiles.join("");
}

export function renderProviderCard(eid, { usable = providerHasUsableAccount(eid), mountedCount = 0 } = {}) {
  if (!usable) return renderSignedOutProviderCard(eid);
  const accounts = providerAccounts(eid);
  const subCount = engineModelCount(eid);
  const probingModels = Array.isArray(state?.cliModelProbing) && state.cliModelProbing.includes(eid);
  const modelCount = subCount > 0
    ? L(`${subCount} 个模型`, `${subCount} models`)
    : probingModels
    ? L("拉取模型中…", "Loading models…")
    : L("暂无模型", "No models");

  const badge = quotaSourceBadge(eid);
  const balanceNote = mountedCount ? L(`含 ${mountedCount} 个队列挂载模型`, `${mountedCount} queued via API`)
    : eid === "amp" ? L("按量余额", "Pay-as-you-go") : "";
  const widgets = renderAccountWidgets(eid, accounts, Boolean(badge), balanceNote);
  const name = providerQuotaName(eid);
  const sub = !badge && accounts.length > 1 ? L(`${accounts.length} 个账号`, `${accounts.length} accounts`) : "";
  const id = esc(eid);
  const open = `data-action="cd-open" data-engine="${id}"`;
  return `<article class="pv-card" data-pv-node="card:${id}" data-quota="${badge ? "yes" : "no"}" ${badge ? "" : open}>
    <div class="pv-card-icon" data-pv-node="icon:${id}" ${open}>${engineIconSvg(eid, badge ? 42 : 36)}${badge ? "" : widgets}</div>
    <div class="pv-card-main" data-pv-node="main:${id}">
      <button class="pv-card-top" data-pv-node="top:${id}" ${open}>
        <span class="pv-card-label">
          <span class="pv-card-name" title="${esc(engineLabel(eid))}">${esc(name)}</span>
          ${badge}${sub ? `<span class="pv-card-sub">${esc(sub)}</span>` : ""}
        </span>
        <span class="pv-card-count">${esc(modelCount)} ›</span>
      </button>
      ${badge ? `<div class="pv-account-row" data-pv-account-row data-pv-node="accounts:${id}" data-pv-engine="${id}">${widgets}</div>` : ""}
    </div>
  </article>`;
}

function renderSignedOutProviderCard(eid) {
  const action = "cd-open";
  const name = engineLabel(eid);
  return `<article class="pv-compact-card" data-pv-node="card:${esc(eid)}" data-action="cd-open" data-engine="${esc(eid)}">
    <button class="pv-compact-hit" data-action="${action}" data-engine="${esc(eid)}" title="${esc(L(`查看 ${name} 详情`, `Details for ${name}`))}">
      <span class="pv-compact-icon">${engineIconSvg(eid, 36)}</span>
      <span class="pv-compact-name truncate">${esc(name)}</span>
    </button>
    <button class="pv-login-pill" data-action="${action}" data-engine="${esc(eid)}">${esc(L("查看详情", "Details"))}</button>
  </article>`;
}
