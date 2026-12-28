import { matchesBill } from "../queue-key.mjs";
import { modelUsesCliQuota } from "../cli-catalog/quotas.mjs";
import { officialQuotaEngine, unifiedQuotaItems } from "./merge.mjs";

export { officialQuotaEngine, unifiedQuotaItems };

export function modelMatchesQuotaTarget(model, target) {
  if (model.channelId) return target.channelId === model.channelId;
  const bill=model.selectedBillingId || model.accountProfileId;
  return (!bill || matchesBill(target,bill)) && !target.channelId && modelUsesCliQuota(model) && model.engine === officialQuotaEngine(target);
}

export function quotaQueueModels(store) {
  return ["oracle", "hephaestus"].flatMap((role) => store.getRoleConfig?.(role)?.queue || []);
}
