/**
 * 「模型供应商」页面卡片渲染（#34 增量改版）。
 *
 * Two card shapes only:
 *   • 已登录 → 48px 品牌图标 + 品牌名 ● N 个模型 › + 底部横向可拖拽账号圆标
 *   • 未登录 → 方案 A 紧凑浅灰卡（灰度图标 + 名称 + 右侧「登录」胶囊），
 *     不再出现 `默`/`#` 假账号圆标与 `0 个模型`。
 *
 * 账号圆标统一 `主 / 备1 / 备2`，并用额度条目的 accountLabel 作为 tooltip 身份；
 * 拖拽由 `core/pointer-sort.js` 的外层卡片横向排序承接（WebView2 下不依赖 HTML5 DnD）。
 */

import { engineIconSvg, iconSvg } from "../../core/icons.js";
import { esc } from "../../core/formatting.js";
import { engineLabel } from "../../core/model-catalog.js";
import { engineLoginSummary, providerAccounts, providerHasUsableAccount } from "../../core/provider-engines.js";
import { accountQuotaItem, accountQuotaItems, engineQuotaItems } from "../../core/quota-select.js";
import { renderQuotaWidget, resolveDisplayMode } from "../../core/quota-widget.js";
import { isEn, t } from "../../core/translations.js";
import { state } from "../../core/ui-state.js";
import { accountPositionLabel } from "../../modals/cli-detail/accounts.js";
import { engineModelIds, kindLabel, relayAccountIndexes, rowSuffix, rowsForEngineAccount, rowsTone } from "../roles/cooldown-display.js";

const L = (zh, en) => (isEn() ? en : zh);

/** True when a quota item actually carries a quota reading (not a placeholder row). */
function hasQuotaReading(item) {
  if (!item || typeof item !== "object") return false;
  if (Array.isArray(item.windows) && item.windows.length) return true;
  if (item.displayMode && item.displayMode !== "none") return true;
  return item.primaryPct != null || Boolean(item.valueText);
}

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

function renderAccountWidgets(eid, accounts) {
  // #41 方案 A 素雅微点：异常账号虚线灰 + 黄点（额度 / 限流 / 偶发 / 熔断）或浅红 + 红点（鉴权 / 欠费硬墙）；
  // 已冷却账号之后第一个可用备号 = 接力中，亮绿环 + 绿点。判定只认 accountCooldowns 的 kind/manualOnly。
  const modelIds = engineModelIds(state, eid);
  const relayIdx = relayAccountIndexes(state, eid, accounts, modelIds);
  return accounts
    .map((account, index) => {
      const position = accountPositionLabel(index, L);
      const quota = accountQuotaItem(eid, account.profileId);
      const items = accountQuotaItems(eid, account.profileId);
      // accountLabel 是真实账号身份（可能是打码邮箱）；缺失时按顺位回退 主/备1/备2。
      const identity = String(quota?.accountLabel || account.label || "").trim();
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
      // Keep card hover tooltips razor-short (numbers first, zero verbose paragraphs).
      // Detailed explanations live inside the account detail modal.
      const shortNote = eid === "doubao"
        ? (quota?.status === "unsupported" ? L("请在插件页浏览器授权豆包", "Authorize Doubao in Plugins") : L("暂无额度", "No quota"))
        : eid === "codebuddy" || eid.startsWith("qoder")
        ? L("暂无额度", "No quota")
        : "";
      const tipHeader = title !== position ? title : "";
      // #42a — the circle itself speaks 主 / 备n (or the brand initial for a lone no-quota
      // account); no repeated position label or multiline quota dump underneath the circle.
      const loneNoQuota = accounts.length === 1 && resolveDisplayMode(quota || { windows: [] }) === "none";
      const widgetHtml = renderQuotaWidget(quota || { windows: [] }, {
        variant: "account",
        label: position,
        initial: loneNoQuota ? engineLabel(eid) : "",
        size: 30,
        cardMode: true,
        items,
        tipHeader,
        tipNote: shortNote,
      });
      const hasCustomTip = widgetHtml.includes("qw-has-tip");
      return `<span class="pv-account acc-tone-wrap${tone ? ` acc-tone-${tone}` : ""}${isRelay ? " acc-tone-live" : ""}" data-pv-drag="${esc(eid)}" data-pv-profile="${esc(account.profileId)}" data-pv-node="account:${esc(eid)}:${esc(account.profileId)}"
        ${hasCustomTip ? "" : `title="${esc(title)}"`} aria-label="${esc(title)}">${widgetHtml}${tone ? `<span class="acc-dot ${tone === "hard" ? "red" : "amber"}" aria-hidden="true"></span>` : ""}${isRelay ? `<span class="acc-dot live" aria-hidden="true"></span>` : ""}</span>`;
    })
    .join("");
}

export function renderProviderCard(eid, { inQueue = false } = {}) {
  if (!providerHasUsableAccount(eid)) return renderSignedOutProviderCard(eid);
  const accounts = providerAccounts(eid);
  const { subCount } = engineLoginSummary(eid);
  const probingModels = Array.isArray(state?.cliModelProbing) && state.cliModelProbing.includes(eid);
  const modelCount = subCount > 0
    ? L(`${subCount} 个模型`, `${subCount} models`)
    : probingModels
    ? L("拉取模型中…", "Loading models…")
    : L("暂无模型", "No models");

  return `<article class="pv-card" data-pv-node="card:${esc(eid)}">
    <div class="pv-card-icon" data-pv-node="icon:${esc(eid)}" data-action="cd-open" data-engine="${esc(eid)}">${engineIconSvg(eid, 48)}</div>
    <div class="pv-card-main" data-pv-node="main:${esc(eid)}">
      <button class="pv-card-top" data-pv-node="top:${esc(eid)}" data-action="cd-open" data-engine="${esc(eid)}">
        <span class="pv-card-name truncate">${esc(engineLabel(eid))}</span>
        <span class="pv-dot ${inQueue ? "on" : ""}" title="${esc(inQueue ? L("队列在用", "In queue") : L("未在队列", "Not in queue"))}"></span>
        ${quotaSourceBadge(eid)}
        <span class="spacer"></span>
        <span class="pv-card-count">${esc(modelCount)}</span>
        ${iconSvg("chevronRight", 14)}
      </button>
      <div class="pv-account-row" data-pv-account-row data-pv-node="accounts:${esc(eid)}" data-pv-engine="${esc(eid)}">${renderAccountWidgets(eid, accounts)}</div>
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
