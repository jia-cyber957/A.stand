import { iconSvg } from "../../core/icons.js";
import { esc, modalHeader, overlayShell } from "../../core/formatting.js";
import { isEn, t } from "../../core/translations.js";
import { openModal } from "../../core/ui-runtime.js";
import { state, ui } from "../../core/ui-state.js";

export function renderChannelModal() {
  const form = ui.channelForm || {};
  const providers = state?.providers || [];
  const selectedProvider = providers.find((p) => p.id === form.providerId) || providers[0];
  const models = form.availableModels || [];
  const selected = new Set(form.selectedModels || []);
  const query = (form.search || "").trim().toLowerCase();
  const filtered = models.filter((m) => !query || String(m.id || "").toLowerCase().includes(query));
  const isEdit = Boolean(form.id);

  return overlayShell(`<div class="modal" role="dialog" aria-modal="true" aria-label="${esc(isEdit ? t("editChannel") : t("addChannel"))}">
    ${modalHeader(isEdit ? t("editChannel") : t("addChannel"), t("apiChannels"))}
    <div class="modal-body">
      ${isEdit ? "" : `<div class="channel-note">${iconSvg("info", 14)}<span>${esc(
        isEn()
          ? "After saving, choose the model under DeepSeek (dsh) or another compatible CLI in Roles & Queue. Fallbacks use dsh."
          : "保存后在「角色与队列」选择 DeepSeek（dsh）或其他兼容的 CLI。三档保底由 dsh 接手。"
      )}</span></div>`}
      <div class="field-grid">
        <div class="field">
          <label class="field-label">${esc(t("providerLabel"))}</label>
          <select class="select" data-channel-field="providerId">
            ${providers
              .map((p) => `<option value="${esc(p.id)}" ${p.id === form.providerId ? "selected" : ""}>${esc(isEn() ? p.nameEn || p.nameZh : p.nameZh || p.nameEn)}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field">
          <label class="field-label">${esc(t("channelName"))}</label>
          <input class="input" data-channel-field="name" placeholder="${esc(t("channelNamePlaceholder"))}" value="${esc(form.name || "")}" maxlength="60" />
        </div>
      </div>

      <div class="field">
        <label class="field-label">${esc(t("baseUrl"))}</label>
        <input class="input mono" data-channel-field="baseUrl" placeholder="${esc(selectedProvider?.baseUrl || "https://api.example.com/v1")}" value="${esc(form.baseUrl || "")}" spellcheck="false" autocomplete="off" />
      </div>

      <div class="field">
        <label class="field-label">${esc(t("apiKey"))}</label>
        <input class="input mono" type="password" data-channel-field="apiKey" placeholder="${esc(form.hasApiKey ? t("apiKeyKeep") : t("apiKeyPlaceholder"))}" value="${esc(form.apiKey || "")}" spellcheck="false" autocomplete="new-password" />
      </div>

      <div class="field">
        <div class="row">
          <span class="field-label" style="flex:1">${esc(t("fetchedModels"))}${selected.size ? ` · ${esc(t("selectedCount", selected.size))}` : ""}</span>
          <button class="btn xs" data-action="fetch-channel-models" ${form.fetching ? "disabled" : ""}>${iconSvg("refresh")} ${esc(form.fetching ? t("fetching") : t("autoFetchModels"))}</button>
        </div>
        ${ui.channelFetchError ? `<div class="field-hint" style="color:var(--red)">${esc(ui.channelFetchError)}</div>` : ""}
        ${models.length
          ? `<div class="search-field" style="max-width:none">
              ${iconSvg("search")}
              <input class="input" type="search" data-channel-search="1" data-focus-key="channel-search" placeholder="${esc(t("search"))}" value="${esc(form.search || "")}" />
            </div>
            <div class="model-select-grid">
              ${filtered
                .map(
                  (m) => `<button class="model-option ${selected.has(m.id) ? "selected" : ""}" data-action="toggle-channel-model" data-model="${esc(m.id)}" aria-pressed="${selected.has(m.id)}">
                    ${selected.has(m.id) ? iconSvg("check") : ""}<span>${esc(m.id)}</span>
                  </button>`
                )
                .join("")}
            </div>
            <div class="row">
              <button class="btn xs ghost" data-action="clear-channel-models">${esc(t("clearSelection"))}</button>
            </div>`
          : `<div class="field-hint">${esc(t("noModelsFetched"))}</div>`}
      </div>

      <div class="field">
        <label class="field-label">${esc(t("manualModel"))}</label>
        <div class="field-row">
          <input class="input mono" data-channel-field="manualModel" data-focus-key="channel-manual" placeholder="${esc(selectedProvider?.placeholderModel || "model-name")}" value="${esc(form.manualModel || "")}" spellcheck="false" />
          <button class="btn sm" data-action="add-manual-model">${esc(t("addModel"))}</button>
        </div>
      </div>

      ${form.testResult ? `<div class="field-hint" style="color:${form.testResult.ok ? "var(--green)" : "var(--red)"}">${esc(form.testResult.ok ? t("connOk") : `${t("connFail")}${form.testResult.error ? `: ${form.testResult.error}` : ""}`)}</div>` : ""}
      ${form.error ? `<div class="field-hint" style="color:var(--red)">${esc(form.error)}</div>` : ""}
    </div>
    <div class="modal-foot">
      <button class="btn" data-action="test-channel-form">${iconSvg("zap")} ${esc(t("testConnection"))}</button>
      <div class="spacer"></div>
      <button class="btn" data-action="close-modal">${esc(t("cancel"))}</button>
      <button class="btn primary" data-action="save-channel" ${ui.channelSaving ? "disabled" : ""}>${esc(t("saveChannel"))}</button>
    </div>
  </div>`);
}

export function syncChannelForm() {
  const form = ui.channelForm;
  if (!form) return;
  for (const field of ["name", "baseUrl", "apiKey", "manualModel"]) {
    const el = document.querySelector(`[data-channel-field="${field}"]`);
    if (el) form[field] = el.value;
  }
}

export function openChannelForm(channel) {
  const names = channel ? [...new Set((channel.models || []).map((m) => m.modelName).filter(Boolean))] : [];
  const preset = (state?.providers || []).find((p) => p.id === "deepseek") || (state?.providers || [])[0];
  ui.channelFetchError = "";
  ui.channelForm = {
    id: channel?.id || "",
    name: channel?.name || "",
    providerId: channel?.providerId || preset?.id || "custom",
    baseUrl: channel?.baseUrl || preset?.baseUrl || "",
    apiKey: "",
    hasApiKey: Boolean(channel?.hasApiKey),
    availableModels: names.map((id) => ({ id })),
    selectedModels: names,
    manualModel: "",
    search: "",
    fetching: false,
    testing: false,
    testResult: null,
    error: "",
  };
  openModal({ type: "channel" });
}
