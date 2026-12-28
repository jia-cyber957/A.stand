import { CLIENT_ICON_KEYS, clientIconSvg, iconSvg } from "../../core/icons.js";
import { clientAvatarMarkup, setClientIconRefresh } from "./client-icons.js";
import { clientTokenPreview, fallbackPrompt, findClient, setupPromptText, visibleClients } from "./client-data.js";
import { esc, fmtInt, fmtRelative, maskToken, modalHeader, overlayShell } from "../../core/formatting.js";
import { isEn, t } from "../../core/translations.js";
import { scheduleRender } from "../../core/ui-runtime.js";
import { ui } from "../../core/ui-state.js";
import { renderHostQuickBar, renderUpstreamHostsSection } from "./host-cards.js";
import { ensureUpstreamHosts } from "./upstream-actions.js";

// Backward-compatible re-export: the prompt helpers live in client-data.js so that
// upstream-actions.js can import them without importing this view module (no import cycle).
export { fallbackPrompt, setupPromptText } from "./client-data.js";

// #32: a fetched icon lands after the first paint, so let the shared runtime repaint.
setClientIconRefresh(scheduleRender);

/** Local bilingual helper: upstream copy stays out of the shared translations table. */
const L = (zh, en) => (isEn() ? en : zh);

function isCodexClient(client) {
  const icon = String(client?.iconKey || client?.customIconKey || "").toLowerCase();
  if (icon === "codex") return true;
  const label = `${client?.label || ""} ${client?.customName || ""} ${client?.name || ""} ${client?.detectedClientName || ""}`;
  return /codex|openai/i.test(label);
}

function setupCodexNotice() {
  return `<div class="conn-banner waiting" style="margin-top:2px">
    <span class="conn-pulse"></span>
    <span style="flex:1">${esc(L(
      "Codex 上游无后台自动唤醒：派发完子 Agent 后台长任务后，请在本轮回复中提醒用户稍后发一句「继续」拉取结果。",
      "Codex upstream has no background auto-wake: after dispatching a long background sub-agent task, tell the user to send a short \"continue\" message later to pull the result."
    ))}</span>
  </div>`;
}

/** Pool A #47 方案 B: 紧凑两段式主脑强弱胶囊（外层直切 + 抽屉联动共用同一标记）。 */
export function leadTierSegment(client) {
  const tier = client?.leadTier === "normal" ? "normal" : "strong";
  const segment = (value, zh, en) => `<button type="button" class="lead-tier-btn ${tier === value ? "active" : ""}" data-action="set-lead-tier" data-client="${esc(client.id)}" data-tier="${value}" aria-pressed="${tier === value}">${esc(L(zh, en))}</button>`;
  return `<span class="lead-tier-seg" role="group" aria-label="${esc(L("主脑能力档位", "Lead strength"))}">${segment("strong", "强主脑", "Strong lead")}${segment("normal", "普通主脑", "Normal lead")}</span>`;
}

function leadTierHint(client) {
  const tier = client?.leadTier === "normal" ? "normal" : "strong";
  return esc(tier === "normal"
    ? L("普通主脑自动补齐更细的梯队边界与防误派护栏，按会话注入。", "Normal lead: finer tier boundaries and mis-dispatch guardrails are injected per session.")
    : L("强主脑注入精简策略骨架，允许自主拆单权衡，按会话注入。", "Strong lead: a lean strategy skeleton is injected per session; free to split and weigh tasks."));
}

function clientRow(client) {
  const paused = !client.enabled;
  const statusTagHtml = client.connected
    ? `<span class="tag green"><span class="tag-dot"></span>${esc(t("connected"))}</span>`
    : `<span class="tag amber"><span class="tag-dot"></span>${esc(t("awaitingFirst"))}</span>`;
  const transport = client.transport === "stdio"
    ? `<span class="transport stdio">${esc(t("transportStdio"))}</span>`
    : `<span class="transport">${esc(t("transportHttp"))}</span>`;
  const detected = [client.detectedClientName, client.detectedVersion].filter(Boolean).join(" ");
  const metaParts = [];
  if (detected) metaParts.push(esc(detected));
  metaParts.push(`${esc(t("lastActive"))} ${esc(fmtRelative(client.lastSeenAt))}`);
  metaParts.push(`${esc(t("calls"))} ${esc(fmtInt(client.callCount))}`);

  return `<div class="client-row ${paused ? "paused" : ""}" data-action="open-client" data-client="${esc(client.id)}" role="button" tabindex="0" aria-label="${esc(client.name)}">
    <span class="client-avatar">${clientAvatarMarkup(client)}</span>
    <span class="client-main">
      <span class="client-title-line">
        <span class="client-name">${esc(client.name)}</span>
        ${paused ? `<span class="tag plain">${esc(t("paused"))}</span>` : statusTagHtml}

        ${transport}
      </span>
      <span class="client-sub">${metaParts.join('<span class="sep">·</span>')}</span>
    </span>
    <span class="client-side">
      ${client.connected ? "" : `<button class="btn xs copy-prompt" data-action="copy-client-prompt" data-client="${esc(client.id)}">${iconSvg("copy")} ${esc(t("copyPrompt"))}</button>`}
      ${leadTierSegment(client)}
      <button class="switch ${client.enabled ? "on" : ""}" data-action="toggle-client" data-client="${esc(client.id)}" role="switch" aria-checked="${client.enabled}" aria-label="${esc(t("enabledLabel"))}"></button>
      <span class="client-chevron">${iconSvg("chevronRight")}</span>
    </span>
  </div>`;
}

export function renderClientsPage() {
  // 本机宿主列表按需懒加载（首帧不阻塞，失败时卡片内自报错并可重试）。
  ensureUpstreamHosts();
  const all = visibleClients();
  const query = ui.clientSearch.trim().toLowerCase();
  const matches = (c) => {
    if (!query) return true;
    return [c.name, c.label, c.customName, c.detectedClientName, c.iconKey]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(query));
  };
  const active = all.filter((c) => c.enabled && matches(c));
  const disabled = all.filter((c) => !c.enabled && matches(c));

  const toolbar = `<div class="clients-toolbar">
    <div class="search-field">
      ${iconSvg("search")}
      <input class="input" type="search" data-ui="client-search" data-focus-key="client-search" placeholder="${esc(t("searchClients"))}" value="${esc(ui.clientSearch)}" aria-label="${esc(t("searchClients"))}" />
    </div>
    <div class="topbar-spacer"></div>
    <button class="btn primary" data-action="open-register" ${ui.creatingClient ? "disabled" : ""}>${iconSvg("plus")} ${esc(ui.creatingClient ? t("generating") : t("addClient"))}</button>
  </div>`;

  let list = "";
  if (!all.length) {
    list = `<div class="card">
      <div class="empty-state">
        <div class="empty-icon">${iconSvg("inbox", 18)}</div>
        <div style="font-size:13px;font-weight:600;color:var(--ink);margin-bottom:4px">${esc(t("noClients"))}</div>
        <div style="max-width:400px;margin:0 auto 14px">${esc(t("noClientsDesc"))}</div>
        <button class="btn primary" data-action="open-register" ${ui.creatingClient ? "disabled" : ""}>${iconSvg("plus")} ${esc(ui.creatingClient ? t("generating") : t("addClient"))}</button>
      </div>
    </div>`;
  } else if (!active.length && !disabled.length) {
    list = `<div class="card"><div class="empty-state">${iconSvg("search")}<div style="margin-top:8px">${esc(t("noSearchResult"))}</div></div></div>`;
  } else {
    list = `<div class="card-list">${active.map(clientRow).join("")}</div>`;
    if (disabled.length) {
      list += `<div class="clients-disabled">
        <button class="disclosure ${ui.showDisabled ? "open" : ""}" data-action="toggle-disabled" aria-expanded="${ui.showDisabled}">
          ${iconSvg("chevronRight")}
          <span>${esc(t("disabledClients"))} (${disabled.length})</span>
        </button>
        ${ui.showDisabled ? `<div class="card-list" style="margin-top:8px">${disabled.map(clientRow).join("")}</div>` : ""}
      </div>`;
    }
  }

  return `<div class="content-inner wide">
    ${toolbar}
    ${list}
    ${renderUpstreamHostsSection()}
  </div>`;
}

/** Prompt 兜底三通道：一键 Prompt / 手动 HTTP JSON / stdio 传话桥（冲突与未知宿主时的安全降级）。 */
const SETUP_TABS = [
  { id: "prompt", zh: "一键复制 AI 接入 Prompt", en: "Copy AI setup prompt" },
  { id: "http", zh: "手动 HTTP JSON", en: "Manual HTTP JSON" },
  { id: "stdio", zh: "stdio 传话桥", en: "stdio bridge" },
];

function setupTabBar(active) {
  const tabs = SETUP_TABS.map(
    (tab) => `<button type="button" class="tab ${tab.id === active ? "active" : ""}" role="tab" aria-selected="${tab.id === active}" data-action="setup-tab" data-tab="${tab.id}">${esc(L(tab.zh, tab.en))}</button>`
  ).join("");
  return `<div class="tabs" role="tablist">${tabs}</div>`;
}

function setupCodePanel(label, text, copyAction, extraText = "") {
  return `<div class="field">
    <div class="field-label">${esc(label)}</div>
    <div class="prompt-box">${esc(text || t("promptMissing"))}</div>
    ${extraText ? `<div class="field-hint mono" style="margin-top:6px">${esc(extraText)}</div>` : ""}
    <div class="prompt-actions" style="margin-top:8px">
      <button class="btn" data-action="${copyAction}">${iconSvg("copy")} ${esc(t("copy"))}</button>
    </div>
  </div>`;
}

function setupTabPanel(active, setup, promptText) {
  if (active === "http") return setupCodePanel(L("手动 HTTP JSON", "Manual HTTP JSON"), setup.httpConfigJson, "copy-http");
  if (active === "stdio") {
    const bridge = setup.stdioBridgeConfigJson || "";
    return setupCodePanel(L("stdio 传话桥", "stdio bridge"), bridge || setup.stdioCommand, "copy-stdio", bridge ? setup.stdioCommand : "");
  }
  return `<div class="prompt-hero">
      <div class="prompt-hero-head">
        <div class="prompt-hero-icon">${iconSvg("spark")}</div>
        <div style="flex:1;min-width:0">
          <div class="prompt-hero-title">${esc(t("promptHeroTitle"))}</div>
          <div class="prompt-hero-desc">${esc(t("promptHeroDesc"))}</div>
        </div>
      </div>
      <div class="prompt-actions">
        <button class="btn primary" data-action="copy-prompt">${iconSvg("copy")} ${esc(t("copyPromptBig"))}</button>
      </div>
    </div>
    <div class="field">
      <div class="prompt-box">${esc(promptText || t("promptMissing"))}</div>
    </div>`;
}

export function renderSetupModal() {
  const setup = ui.setup || {};
  const client = setup.clientId ? findClient(setup.clientId) : null;
  const connected = Boolean(client && client.connected);
  const clientName = client?.name || setup.clientName || "";
  const promptText = setupPromptText(setup) || fallbackPrompt(setup);
  const tab = SETUP_TABS.some((x) => x.id === ui.setupTab) ? ui.setupTab : "prompt";
  ensureUpstreamHosts();

  return overlayShell(`<div class="modal wide" role="dialog" aria-modal="true" aria-label="${esc(t("setupTitle"))}">
    ${modalHeader(t("setupTitle"), t("setupSub"))}
    <div class="modal-body">
      ${renderHostQuickBar()}
      ${setupTabBar(tab)}
      ${setupTabPanel(tab, setup, promptText)}
      ${isCodexClient(client) || isCodexClient({ name: setup.clientName }) ? setupCodexNotice() : ""}
      <div class="conn-banner ${connected ? "connected" : "waiting"}">
        <span class="conn-pulse"></span>
        <span style="flex:1">${esc(connected ? t("connectedAs", clientName || client?.name || "") : t("waitingHandshake"))}</span>
        ${connected ? "" : `<span class="conn-hint">${esc(t("waitingHint"))}</span>`}
      </div>
    </div>
    <div class="modal-foot">
      ${connected ? `<button class="btn ghost" data-action="open-client" data-client="${esc(setup.clientId || "")}">${esc(t("detailTitle"))}</button>` : ""}
      <div class="spacer"></div>
      <button class="btn primary" data-action="close-modal">${esc(t("close"))}</button>
    </div>
  </div>`);
}

export function renderClientDrawer(modal) {
  const client = findClient(modal.clientId);
  if (!client) {
    return overlayShell(`<div class="drawer-panel">${modalHeader(t("detailTitle"))}<div class="modal-body"><div class="empty-state">${esc(t("clientNotFound"))}</div></div></div>`, "drawer");
  }
  const draftName = modal.nameDraft != null ? modal.nameDraft : client.customName || "";
  const draftIcon = modal.iconDraft || client.customIconKey || client.iconKey;
  const draftAvatar = modal.iconDraft ? clientIconSvg(draftIcon, 22) : clientAvatarMarkup(client, 22);
  const fullToken = ui.tokenCache[client.id] || "";
  const tokenText = fullToken ? (ui.maskTokens ? maskToken(fullToken) : fullToken) : clientTokenPreview(client);

  return overlayShell(`<div class="drawer-panel" role="dialog" aria-modal="true" aria-label="${esc(t("detailTitle"))}">
    ${modalHeader(client.name, `${t("detailTitle")} · ${client.transport === "stdio" ? t("transportStdio") : t("transportHttp")}`, "close-modal")}
    <div class="modal-body">
      <div class="detail-section">
        <div class="row">
          <span class="client-avatar">${draftAvatar}</span>
          <div style="flex:1;min-width:0">
            <div style="font-weight:650;font-size:13px" class="truncate">${esc(client.name)}</div>
            <div class="field-hint">${esc(client.connected ? t("connected") : t("awaitingFirst"))} · ${esc(t("lastActive"))} ${esc(fmtRelative(client.lastSeenAt))}</div>
          </div>
          <button class="switch ${client.enabled ? "on" : ""}" data-action="toggle-client" data-client="${esc(client.id)}" role="switch" aria-checked="${client.enabled}" aria-label="${esc(t("enabledLabel"))}"></button>
        </div>
      </div>

      <div class="detail-section">
        <div class="detail-label">${esc(L("主脑能力档位（按会话注入）", "Lead strength (injected per session)"))}</div>
        <div class="row">${leadTierSegment(client)}</div>
        <div class="setting-desc" style="margin-top:6px">${leadTierHint(client)}</div>
      </div>

      <div class="detail-section">
        <div class="detail-label">${esc(t("renameLabel"))}</div>
        <div class="field-row">
          <input class="input" data-client-name="${esc(client.id)}" data-focus-key="client-name" placeholder="${esc(t("renamePlaceholder"))}" value="${esc(draftName)}" maxlength="60" />
          <button class="btn sm" data-action="save-client-name" data-client="${esc(client.id)}">${esc(t("saveName"))}</button>
        </div>
      </div>

      <div class="detail-section">
        <div class="detail-label">${esc(t("iconLabel"))}</div>
        <div class="icon-grid">
          ${CLIENT_ICON_KEYS.map(
            (key) => `<button class="icon-choice ${key === draftIcon ? "selected" : ""}" data-action="pick-client-icon" data-client="${esc(client.id)}" data-icon="${key}" title="${esc(key)}" aria-label="${esc(key)}" aria-pressed="${key === draftIcon}">${clientIconSvg(key, 20)}</button>`
          ).join("")}
        </div>
      </div>

      <div class="detail-section">
        <div class="detail-label">${esc(t("viewPrompt"))}</div>
        <div class="row">
          <button class="btn sm" data-action="view-prompt" data-client="${esc(client.id)}">${iconSvg("spark")} ${esc(t("viewPrompt"))}</button>
          <button class="btn sm" data-action="copy-client-prompt" data-client="${esc(client.id)}">${iconSvg("copy")} ${esc(t("copyPrompt"))}</button>
        </div>
      </div>

      <div class="detail-section">
        <div class="detail-label">${esc(t("disconnectTitle"))}</div>
        <div class="setting-desc">${esc(t("disconnectDesc"))}</div>
        <div class="row" style="margin-top:4px">
          <button class="btn sm" data-action="copy-disconnect-prompt" data-client="${esc(client.id)}">${iconSvg("copy")} ${esc(t("copyDisconnectPrompt"))}</button>
        </div>
      </div>

      <div class="detail-section">
        <details>
          <summary class="disclosure" style="cursor:pointer;list-style:none">${esc(t("advancedCredential"))}</summary>
          <div class="stack" style="margin-top:8px;gap:8px">
            <div class="setting-desc">${esc(t("resetTokenDesc"))}</div>
            <div class="row">
              <button class="btn xs" data-action="reset-token" data-client="${esc(client.id)}">${iconSvg("refresh")} ${esc(t("resetToken"))}</button>
            </div>
          </div>
        </details>
      </div>

      <div class="danger-zone">
        <div class="setting-meta">
          <div class="setting-title">${esc(t("deleteClient"))}</div>
          <div class="setting-desc">${esc(t("deleteClientDesc"))}</div>
        </div>
        <button class="btn sm danger" data-action="delete-client" data-client="${esc(client.id)}">${iconSvg("trash")} ${esc(t("delete"))}</button>
      </div>
    </div>
  </div>`, "drawer");
}
