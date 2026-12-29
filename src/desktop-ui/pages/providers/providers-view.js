import { hasQuotaReading } from "../../../core/queue-key.mjs";
import { engineIconSvg, iconSvg } from "../../core/icons.js";
import { esc, privacyBlur } from "../../core/formatting.js";
import { channelCooldownModels, engineModelCount, providerHasUsableAccount } from "../../core/provider-engines.js";
import { isEn, t } from "../../core/translations.js";
import { state, ui } from "../../core/ui-state.js";
import { ENGINE_ORDER, modelById, roleQueue } from "../../core/model-catalog.js";
import { engineQuotaItems } from "../../core/quota-select.js";
import { renderProviderCard } from "./provider-cards.js";
import { createProviderSeats } from "./provider-seats.js";
import { providerRoster, quotaAuthorities } from "../../core/quota-authority.js";

const L = (zh, en) => (isEn() ? en : zh);
const providerSeats = createProviderSeats();

function providerName(providerId) {
  const provider = (state?.providers || []).find((p) => p.id === providerId);
  if (!provider) return providerId || "API";
  return isEn() ? provider.nameEn || provider.nameZh : provider.nameZh || provider.nameEn;
}

function channelTestHint(channel) {
  if (!(ui.channelTest && ui.channelTest.key === `channel:${channel.id}`)) return "";
  const test = ui.channelTest;
  const text = test.loading
    ? t("testing")
    : test.ok
    ? t("connOk")
    : `${t("connFail")}${test.error ? `: ${test.error}` : ""}`;
  return `<div class="channel-row-test" style="color:${test.ok ? "var(--green)" : "var(--red)"}">${esc(text)}</div>`;
}

/** 喜鹊风单行堆叠：图标 + 渠道名 + 打码 Key + 地址 + 模型数，右侧操作与开关。 */
function renderChannelRow(channel) {
  const readOnly = channel.source === "dsh" || channel.readOnly;
  const enabled = channel.enabled !== false;
  const models = channel.models || [];
  const rawKey = channel.maskedApiKey || (channel.hasApiKey ? t("keyMasked") : "");
  const cooled = channelCooldownModels(channel);
  const cooledTitle = cooled
    .map((x) => x.model.name || x.model.modelName || x.model.id)
    .join(" · ");
  const modelCount = L(`${models.length} 个模型`, `${models.length} models`);
  return `<div class="channel-row${readOnly ? " readonly" : ""}">
    <div class="channel-row-id">
      <span class="channel-row-ico">${engineIconSvg(channel.providerId === "deepseek" ? "deepseek-harness" : "api", 20)}</span>
      <div class="channel-row-info">
        <div class="channel-row-name">
          <span class="truncate">${esc(channel.name || providerName(channel.providerId))}</span>
          ${readOnly ? `<span class="tag plain">${esc(t("readOnly"))}</span>` : ""}
          ${cooled.length
            ? `<span class="tag amber" title="${esc(cooledTitle)}">⏳ ${esc(isEn() ? `${cooled.length} cooling` : `${cooled.length} 个冷却`)}</span>`
            : ""}
        </div>
        <div class="channel-row-sub">
          ${rawKey ? `<span class="mono" title="${esc(L("API Key", "API Key"))}">${privacyBlur(rawKey, ui.privacyMask)}</span>` : ""}
          ${rawKey ? `<span class="channel-row-sep">·</span>` : ""}
          <span class="mono truncate" title="${esc(ui.privacyMask ? "" : channel.baseUrl || "")}">${privacyBlur(channel.baseUrl, ui.privacyMask)}</span>
          <span class="channel-row-sep">·</span>
          <span class="channel-row-count">${esc(modelCount)}</span>
        </div>
      </div>
    </div>
    <div class="channel-row-actions">
      ${readOnly
        ? ""
        : `<button class="icon-btn sm" data-action="test-channel" data-channel="${esc(channel.id)}" title="${esc(isEn() ? "Test" : "测试")}" aria-label="${esc(isEn() ? "Test" : "测试")}">${iconSvg("zap", 14)}</button>
           <button class="icon-btn sm" data-action="edit-channel" data-channel="${esc(channel.id)}" title="${esc(t("edit"))}" aria-label="${esc(t("edit"))}">${iconSvg("edit", 14)}</button>
           <button class="icon-btn sm" data-action="delete-channel" data-channel="${esc(channel.id)}" title="${esc(t("delete"))}" aria-label="${esc(t("delete"))}">${iconSvg("trash", 14)}</button>`}
      ${readOnly
        ? `<button class="switch sm on" role="switch" aria-checked="true" aria-disabled="true" disabled
             title="${esc(L("只读渠道，始终启用", "Read-only channel — always enabled"))}"></button>`
        : `<button class="switch sm${enabled ? " on" : ""}" role="switch" aria-checked="${enabled}"
             data-action="toggle-channel-enabled" data-channel="${esc(channel.id)}"
             title="${esc(enabled ? L("停用渠道", "Disable channel") : L("启用渠道", "Enable channel"))}"></button>`}
    </div>
    ${channelTestHint(channel)}
  </div>`;
}

export function renderProvidersPage() {
  const engines = state?.engines || {};
  const allIds = Object.keys(engines);
  const orderedIds = [
    ...ENGINE_ORDER.filter((id) => id in engines),
    ...allIds.filter((id) => !ENGINE_ORDER.includes(id)).sort(),
  ];
  const visibleEngineIds = orderedIds.filter((id) => {
    const e = engines[id];
    return Boolean(e && (e.installed || e.custom));
  });
  const displayedIds = visibleEngineIds.length ? visibleEngineIds : ENGINE_ORDER.filter((id) => id in engines);
  const hiddenCount = Math.max(0, orderedIds.length - displayedIds.length);

  // Bottom API Channels: strictly user-added / third-party API channels (DeepSeek official account lives on the left!).
  const customChannels = state?.settings?.channels || [];
  const extraApiChannels = (state?.dshChannels || []).filter(
    (c) =>
      c.authType !== "account" &&
      c.providerId !== "deepseek-account" &&
      !customChannels.some((x) => x.id === c.id)
  );
  const channels = [...customChannels.map((c) => ({ ...c, source: c.source || "custom" })), ...extraApiChannels];

  // Queue membership comes from configured role IDs, not the asynchronous quota projection.
  const queuedEngines = new Set();
  const queuedDshModels = new Set();
  const disabled = new Set(channels.filter(c => c.enabled === false).map(c => c.id));
  for (const role of ["oracle", "hephaestus"]) {
    for (const modelId of roleQueue(role)) {
      const model = modelById(modelId);
      const nativeAccount = model?.authType === "account" || model?.providerId === "deepseek-account";
      if (!model?.engine || disabled.has(model.channelId)) continue;
      if (model.engine === "deepseek-harness" && model.channelId && !nativeAccount) {
        queuedDshModels.add(model.id);
      } else if (model.mode !== "cli" && !nativeAccount && !model.mounted) continue;
      queuedEngines.add(model.engine);
    }
  }
  const owners = quotaAuthorities(state);
  const hasLiveQuota = (eid) => engineQuotaItems(eid).some(hasQuotaReading);
  const groups = providerSeats(displayedIds.map((id) => ({
    id, queued: queuedEngines.has(id),
    usable: providerHasUsableAccount(id) || (id === "deepseek-harness" && queuedDshModels.size > 0 && engines[id].installed),
    roster: providerRoster(owners, id), quota: hasLiveQuota(id), models: engineModelCount(id) > 0,
  })), Array.isArray(ui.quotaItems));
  const { signedWithQuota, signedWithoutQuota } = groups;

  const grid = (key, ids, extraClass = "pv-grid-3") => (ids.length
    ? `<div class="pv-card-grid ${extraClass}" data-pv-node="grid:${key}">${ids.map((id) => renderProviderCard(id, {
      usable: key !== "signed-out", mountedCount: id === "deepseek-harness" ? queuedDshModels.size : 0,
    })).join("")}</div>`
    : "");
  const zone = (key, title, ids, extraClass) => (ids.length
    ? `<div class="pv-zone" data-pv-node="zone:${key}">
        <div class="section-head" data-pv-node="heading:${key}"><span class="section-title">${esc(title)}</span><span class="section-sub nums">${ids.length}</span></div>
        ${grid(key, ids, extraClass)}
      </div>`
    : "");
  const signedZone = groups.signed.length
    ? `<div class="pv-zone" data-pv-node="zone:signed">
        <div class="section-head" data-pv-node="heading:signed"><span class="section-title">${esc(L("已登录", "Signed in"))}</span><span class="section-sub nums">${groups.signed.length}</span></div>
        ${grid("signed-with-quota", signedWithQuota)}
        ${signedWithQuota.length && signedWithoutQuota.length
          ? `<div class="pv-quota-divider" data-pv-node="divider:quota"><span class="pv-quota-line"></span>${esc(L("以下已登录 · 无额度接口", "Signed in · No Quota API"))}<span class="pv-quota-line"></span></div>`
          : ""}
        ${grid("signed-without-quota", signedWithoutQuota)}
      </div>`
    : "";

  return `<div class="content-inner" data-pv-node="providers">
    <div class="section-head" data-pv-node="heading:providers">
      <span class="section-title">${esc(t("cliEngines"))}</span>
      <span class="section-sub nums">${displayedIds.length}</span>
      <div class="spacer"></div>
      <button class="btn xs" data-action="open-channel">${iconSvg("plus")} ${esc(t("addChannel"))}</button>
      <button class="btn xs primary" data-action="cli-open-catalog">${iconSvg("plus")} ${esc(isEn() ? "Add CLI" : "添加 CLI")}</button>
    </div>
    ${zone("queue", L("队列在用", "In queue"), groups.queue)}
    ${signedZone}
    ${zone("signed-out", L("未登录", "Not signed in"), groups.signedOut, "pv-signedout-grid")}
    ${hiddenCount > 0
      ? `<div class="field-hint" data-pv-node="hint:providers" style="margin-top:-4px">${esc(
          isEn()
            ? `${hiddenCount} more official CLI presets available (OpenAI Codex, Claude Code, Kimi, CodeBuddy, Qwen…) — click “Add CLI” to install or add a custom ACP CLI.`
            : `另有 ${hiddenCount} 个官方 CLI 预设可按需接入（OpenAI Codex、Claude Code、Kimi、CodeBuddy、Qwen 等），点击右上角「添加 CLI」一键安装或自定义。`
        )}</div>`
      : ""}

    <div class="pv-zone" data-pv-node="zone:channels">
      <div class="section-head">
        <span class="section-title">${esc(t("apiChannels"))}</span>
        <span class="section-sub nums">${channels.length}</span>
      </div>
      ${channels.length
        ? `<div class="channel-stack">${channels.map(renderChannelRow).join("")}
            <button class="channel-add-row" data-action="open-channel">${iconSvg("plus", 13)} ${esc(t("addChannel"))}</button>
          </div>`
        : `<div class="card"><div class="empty-state">
            <div class="empty-icon">${iconSvg("database", 18)}</div>
            <div style="font-weight:600;color:var(--ink);margin-bottom:4px">${esc(t("noChannels"))}</div>
            <div style="max-width:340px;margin:0 auto 14px">${esc(t("noChannelsDesc"))}</div>
            <button class="btn primary" data-action="open-channel">${iconSvg("plus")} ${esc(t("addChannel"))}</button>
          </div></div>`}
    </div>
  </div>`;
}
