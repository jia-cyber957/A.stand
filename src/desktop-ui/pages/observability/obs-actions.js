/**
 * #35 / INTERACTIONS 模块 10 — 观测 v2.1 交互（时间分段 / 自定义日历 / 热力图切换 /
 * 统计设置跳转并定位「观测与统计」/ 中枢策略胶囊跳角色与队列）。
 */

import { scheduleRender } from "../../core/ui-runtime.js";
import { ui } from "../../core/ui-state.js";
import { loadPricing } from "../settings/pricing-actions.js";
import { customPreset } from "./obs-metrics.js";

export const obsActions = new Set([
  "obs-range",
  "obs-custom-preset",
  "obs-heat-mode",
  "obs-goto-pricing",
  "obs-goto-strategy",
  "obs-toggle-runs",
  "obs-toggle-run",
]);

/** Scroll after the rAF-driven render has patched the page zone. */
function scrollToSelector(selector) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      document.querySelector(selector)?.scrollIntoView({ block: "start", behavior: "auto" });
    });
  });
}

export function handleObsAction(action, target) {
  switch (action) {
    case "obs-range": {
      const range = target.dataset.range || "today";
      ui.obsRange = range;
      ui.obsCalendarOpen = range === "custom";
      scheduleRender();
      return;
    }
    case "obs-custom-preset":
      ui.obsCustom = customPreset(target.dataset.preset);
      ui.obsCalendarOpen = true;
      ui.obsRange = "custom";
      scheduleRender();
      return;
    case "obs-heat-mode":
      ui.obsHeatMode = target.dataset.mode === "cost" ? "cost" : "tokens";
      scheduleRender();
      return;
    case "obs-goto-pricing":
      ui.page = "settings";
      ui.modal = null;
      ui.picker = null;
      ui.jobDetail = null;
      ui.scrollTop = 0;
      ui.resetScroll = true;
      void loadPricing();
      scheduleRender();
      scrollToSelector("#settings-observability");
      return;
    case "obs-goto-strategy":
      ui.page = "roles";
      ui.modal = null;
      ui.picker = null;
      ui.jobDetail = null;
      ui.scrollTop = 0;
      ui.resetScroll = true;
      scheduleRender();
      scrollToSelector('[data-zone="page"] .strategy-card');
      return;
    case "obs-toggle-runs":
      ui.obsRunsExpanded = !ui.obsRunsExpanded;
      scheduleRender();
      return;
    case "obs-toggle-run": {
      const runId = target.dataset.run || "";
      if (!runId) return;
      ui.obsRunOpen = ui.obsRunOpen === runId ? "" : runId;
      scheduleRender();
      return;
    }
    default:
      return;
  }
}

/** `change` handler for the custom range inputs (`data-obs-field="from|to"`). */
export function handleObsChange(el) {
  if (!el?.dataset?.obsField) return false;
  ui.obsCustom = { ...(ui.obsCustom || {}), [el.dataset.obsField]: el.value };
  ui.obsRange = "custom";
  scheduleRender();
  return true;
}
