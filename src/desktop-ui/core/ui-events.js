import { clampPickerPopover } from "./quota-tip-clamp.js";
import { handleStrategyChange, handleStrategyInput } from "../modals/strategy-modal.js";
import { bindProviderDrag } from "../pages/providers/provider-actions.js";
import { handlePricingChange } from "../pages/settings/pricing-actions.js";
import { handleObsChange } from "../pages/observability/obs-actions.js";
import { bindStrategyEvents, closeStrategyPopover, closeStrategyPopoverOutside } from "./strategy-bar.js";
import { t } from "./translations.js";
import { closeModal, refreshState, saveSettings, scheduleRender, showError, showToast, sidebarViewport } from "./ui-runtime.js";
import { state, ui } from "./ui-state.js";
import { getActivityView, getCliCatalogModal, getCliDetailModal, getExtensionsView } from "./view-bridges.js";

function onInput(event) {
  const el = event.target;
  if (!el || !el.dataset) return;
  if (handleStrategyInput(el)) return;
  if (el.dataset.extField) {
    getExtensionsView().handleInput(el);
    return;
  }
  if (el.dataset.cliField) {
    getCliCatalogModal().handleInput(el);
    return;
  }
  if (el.dataset.cdField) {
    getCliDetailModal().handleInput(el);
    return;
  }
  if (el.dataset.actField) {
    getActivityView().handleInput(el);
    return;
  }
  if (el.dataset.ui === "client-search") {
    ui.clientSearch = el.value;
    scheduleRender();
    return;
  }
  if (el.dataset.ui === "register-name") {
    // Tracked in ui (not just the DOM) so an SSE-driven re-render never drops it.
    ui.registerName = el.value;
    return;
  }
  if (el.dataset.ui === "note-draft" && ui.modal?.type === "routing-note") {
    ui.modal.draft = el.value;
    return;
  }
  if (el.dataset.ui === "picker-search" && ui.picker) {
    ui.picker.search = el.value;
    scheduleRender();
    return;
  }
  if (el.dataset.channelSearch) {
    if (ui.channelForm) ui.channelForm.search = el.value;
    scheduleRender();
    return;
  }
  if (el.dataset.rulesRole) {
    ui.rulesDraft[el.dataset.rulesRole] = el.value;
    return;
  }
  if (el.dataset.clientName) {
    if (ui.modal?.type === "client") ui.modal.nameDraft = el.value;
    return;
  }
  if (el.dataset.channelField) {
    if (ui.channelForm) ui.channelForm[el.dataset.channelField] = el.value;
    return;
  }
}

function onChange(event) {
  const el = event.target;
  if (!el || !el.dataset) return;
  if (handleStrategyChange(el)) return;
  if (handleObsChange(el)) return;
  if (el.dataset.pricingDefault || el.dataset.pricingField) {
    void handlePricingChange(el);
    return;
  }
  if (el.dataset.numberKey) {
    const key = el.dataset.numberKey;
    const min = Number(el.min);
    const max = Number(el.max);
    let value = el.valueAsNumber;
    if (!Number.isFinite(value)) {
      el.value = state?.settings?.[key] ?? "";
      return;
    }
    value = Math.max(min, Math.min(max, Math.round(value)));
    el.value = value;
    void saveSettings({ [key]: value });
    return;
  }
  if (el.dataset.inspectorModel) {
    void saveSettings({ inspectorModelId: el.value, inspectorEnabled: true });
    return;
  }
  if (el.dataset.channelField === "providerId" && ui.channelForm) {
    const provider = (state?.providers || []).find((p) => p.id === el.value);
    ui.channelForm.providerId = el.value;
    if (provider?.baseUrl) ui.channelForm.baseUrl = provider.baseUrl;
    scheduleRender();
  }
}

/**
 * Single floating-layer dismissal controller for the entire console.
 * Every popover, dropdown, and `<details>` info bubble closes uniformly on
 * outside click or Escape instead of wiring ad-hoc per-widget listeners.
 */
export function dismissFloatingLayers(target) {
  let needsRender = false;
  if (typeof document !== "undefined") {
    for (const details of document.querySelectorAll("details.strategy-info[open], details[data-floating-layer][open]")) {
      if (!target || !details.contains(target)) details.open = false;
    }
  }
  if (target ? closeStrategyPopoverOutside(target) : closeStrategyPopover()) {
    needsRender = true;
  }
  if (ui.picker && (!target || (!target.closest?.(".model-picker") && !target.closest?.('[data-action="open-picker"]')))) {
    ui.picker = null;
    needsRender = true;
  }
  if (ui.obsCalendarOpen && (!target || (
    !target.closest?.(".obs-calendar") &&
    !target.closest?.('[data-action="obs-range"][data-range="custom"]')
  ))) {
    ui.obsCalendarOpen = false;
    needsRender = true;
  }
  return needsRender;
}

function onKeydown(event) {
  // #44 — Enter/Escape while an IME candidate is being confirmed belong to
  // the IME, not to submit/close actions. The real keydown after
  // compositionend reaches the handlers normally.
  if (event.isComposing) return;
  if (getActivityView().handleKeydown(event)) return;
  if (event.key === "Escape") {
    if (ui.modal) {
      closeModal();
      return;
    }
    const hadOpenDetails = typeof document !== "undefined" &&
      Boolean(document.querySelector("details.strategy-info[open], details[data-floating-layer][open]"));
    if (dismissFloatingLayers(null)) {
      scheduleRender();
      return;
    }
    if (hadOpenDetails) return;
  }
  if (event.key === "Enter" && event.target?.dataset?.numberKey) {
    event.preventDefault();
    event.target.blur();
    return;
  }
  if (event.key === "Enter" && event.target?.dataset?.channelField === "manualModel") {
    event.preventDefault();
    document.querySelector('[data-action="add-manual-model"]')?.click();
    return;
  }
  if ((event.key === "Enter" || event.key === " ") && event.target?.dataset?.action === "open-client") {
    event.preventDefault();
    event.target.click();
    return;
  }
  if (event.key === "Enter" && event.target?.dataset?.action === "open-job") {
    event.preventDefault();
    event.target.click();
  }
}

export function bindEvents(onActionClick) {
  document.addEventListener("click", (event) => {
    onActionClick(event).catch((err) => showError("", err));
  });
  bindStrategyEvents();
  bindProviderDrag();
  getCliDetailModal().bindAccountDrag();
  document.addEventListener("input", onInput);
  document.addEventListener("change", onChange);
  // `<details>` toggle does not bubble, so the pricing folds are tracked in the capture phase
  // and survive a zone re-render.
  document.addEventListener("toggle", (event) => {
    const el = event.target;
    if (el?.dataset?.pricingTable) ui.pricingTableOpen = Boolean(el.open);
    else if (el?.dataset?.pricingCli) (ui.pricingCliOpen ??= {})[el.dataset.pricingCli] = Boolean(el.open);
  }, true);
  document.addEventListener("keydown", onKeydown);
  let placementFrame;
  window.addEventListener("resize", () => {
    if (!ui.picker || placementFrame) return;
    placementFrame = requestAnimationFrame(() => {
      placementFrame = null;
      clampPickerPopover(document.querySelector(".model-picker"));
    });
  });
  sidebarViewport.addEventListener("change", (event) => {
    if (!event.matches) ui.narrowSidebarOpen = false;
    scheduleRender();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    refreshState({ silent: true });
  });

  window.addEventListener("error", (event) => {
    if (event?.error?.message) ui.fatal = `${t("fatalTitle")}: ${event.error.message}`;
  });
  window.addEventListener("unhandledrejection", (event) => {
    const message = event?.reason?.message || String(event?.reason || "");
    if (message) showToast(message, "error");
  });
}
