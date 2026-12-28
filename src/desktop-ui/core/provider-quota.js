import { renderSnapshotQuotaBars } from "../modals/quota-bars.js";
import { esc, num } from "./formatting.js";
import { cooldowns, modelById } from "./model-catalog.js";
import { t } from "./translations.js";
import { state } from "./ui-state.js";

function quotaWindowLabel(win, fallbackKey) {
  const minutes = num(win?.windowDurationMins);
  if (minutes && minutes > 0) {
    if (minutes % 1440 === 0) return t("windowDays", minutes / 1440);
    if (minutes % 60 === 0) return t("windowHours", minutes / 60);
    return t("windowMinutes", minutes);
  }
  return t(fallbackKey);
}

export function renderQuotaBars(quota, options) {
  if (quota && Array.isArray(quota.windows)) return renderSnapshotQuotaBars(quota, options);
  const rl = quota && typeof quota === "object" && ("primary" in quota || "secondary" in quota)
    ? quota : state?.codexRateLimits;
  if (!rl) return `<div class="field-hint">${esc(t("quotaUnavailable"))}</div>`;
  const windows = [[rl.primary, "window5h"], [rl.secondary, "window7d"]].flatMap(([window, key]) => {
    const remainingPercent = num(window?.remainingPercent);
    return remainingPercent == null ? [] : [{
      label: quotaWindowLabel(window, key), remainingPercent, resetsAt: window.resetsAtMs,
    }];
  });
  return windows.length ? renderSnapshotQuotaBars({
    source: "official_rpc", status: "ok", usageKnown: true, stale: rl.cached || rl.stale, windows,
  }, options) : `<div class="field-hint">${esc(t("quotaUnavailable"))}</div>`;
}

export function engineCooldownModels(eid) {
  const cd = cooldowns();
  return Object.keys(cd)
    .map((id) => ({ model: modelById(id), cd: cd[id] }))
    .filter((x) => {
      if (!x.model || x.model.engine !== eid) return false;
      // Keep custom API channel cooldowns on their own API channel cards rather than polluting dsh account status.
      if (eid === "deepseek-harness" && x.model.mode === "api" && x.model.source !== "dsh") return false;
      return true;
    });
}
