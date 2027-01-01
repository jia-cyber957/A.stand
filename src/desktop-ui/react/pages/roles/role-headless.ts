import { state, ui } from "../../../core/ui-state.js";
import { saveSettings } from "../../../core/ui-runtime.js";
import { bilingual, roleName } from "../../../core/formatting.js";
import { shortEngineLabel } from "../../../core/model-catalog.js";
// @ts-expect-error headless model-catalog exports more members than the legacy stub
import { ENGINE_ORDER, engineLabel, modelById, modelCatalog, modelReady, queueAccountPin, roleQueue, apiModels } from "../../../core/model-catalog.js";
import { billParts, billSlot, splitSlot, slotKey } from "../../../../core/queue-key.mjs";
import { API_TIERS, channelSource, mayUseChannel } from "../../../../core/store/routing-policy.mjs";
import { usableCliSlots } from "../../../core/cli-availability.js";
// @ts-expect-error quota-select exports accountQuotaItem beyond the legacy stub
import { accountQuotaItem } from "../../../core/quota-select.js";
// @ts-expect-error quota-widget exports account slot label helpers
import { accountGroupLabel, accountSlotLabel } from "../../../core/quota-widget.js";
import { modelUsesCliQuota } from "../../../../core/cli-catalog/quotas.mjs";
import { slotCooldownDisplay } from "../../../pages/roles/cooldown-display.js";
import { handleRoleAction } from "../../../pages/roles/role-actions.js";
import { notifyStore } from "../../store";

export {
  state, ui, saveSettings, bilingual, roleName, shortEngineLabel, ENGINE_ORDER, engineLabel, modelById,
  modelCatalog, modelReady, queueAccountPin, roleQueue, apiModels, billParts, billSlot, splitSlot,
  slotKey, API_TIERS, channelSource, mayUseChannel, usableCliSlots, accountQuotaItem,
  accountGroupLabel, accountSlotLabel, modelUsesCliQuota, slotCooldownDisplay,
};

export const TIER_ORDER = ["T1", "T2", "T3", "T4"] as const;

export function tierLabel(tier: string): string {
  const map: Record<string, [string, string]> = {
    T1: ["顶尖", "Top"],
    T2: ["主力", "Core"],
    T3: ["保底", "Fallback"],
    T4: ["免费", "Free"],
  };
  const pair = map[tier] || map.T2;
  return bilingual(`${tier} ${pair[0]}`, `${tier} ${pair[1]}`);
}

export async function runRoleAction(action: string, dataset: Record<string, string | number | undefined>): Promise<void> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(dataset)) if (v !== undefined) clean[k] = String(v);
  notifyStore();
  await handleRoleAction(action, { dataset: clean } as unknown as HTMLElement);
  notifyStore();
}

export function defaultEntryConcurrency(): number {
  const n = Number(state?.settings?.defaultEntryConcurrency);
  return Number.isSafeInteger(n) && n > 0 ? Math.max(1, Math.min(16, n)) : 2;
}

/**
 * Canonical cross-role concurrency key — mirrors `canonicalEntryConcurrencyKey` in
 * `src/core/orchestrator/admission.mjs`:
 * `"entry:" + JSON.stringify([model.channelId || "", billing, model.id])`.
 */
export function entryConcurrencyContext(role: string, queueKey: string): { canonicalKey: string; queueKey: string; selectedBillingId: string } {
  const model = modelById(queueKey);
  const slot = splitSlot(queueKey);
  const pin = queueAccountPin(role, queueKey);
  const engineId = model?.engine || "";
  const baseBilling = pin || slot.billing || model?.profileId || "default";
  const bp = billParts(baseBilling);
  const quotaRegion = !bp.region && engineId ? accountQuotaItem(engineId, baseBilling)?.mcodeRegion : "";
  const selectedBillingId = billSlot(bp.profile || "default", bp.region || quotaRegion || "");
  const billingParts = billParts(selectedBillingId || model?.profileId || "default");
  const billing = billSlot(billingParts.profile || "default", billingParts.region || "");
  const id = model?.id || slot.id || queueKey;
  const canonicalKey = "entry:" + JSON.stringify([model?.channelId || "", billing, id]);
  return { canonicalKey, queueKey, selectedBillingId };
}

export function entryConcurrencyValue(role: string, queueKey: string): { key: string; value: number } {
  const { canonicalKey } = entryConcurrencyContext(role, queueKey);
  const limits = (state?.settings?.cliConcurrencyLimits || {}) as Record<string, unknown>;
  for (const candidate of [canonicalKey, queueKey]) {
    const v = Number(limits[candidate]);
    if (limits[candidate] != null && Number.isSafeInteger(v) && v > 0) {
      return { key: canonicalKey, value: Math.max(1, Math.min(16, v)) };
    }
  }
  return { key: canonicalKey, value: defaultEntryConcurrency() };
}

/** Save or reset (`null`) a per-entry concurrency override optimistically for both roles. */
export async function saveEntryConcurrency(canonicalKey: string, next: number | null): Promise<boolean> {
  const current = { ...((state?.settings?.cliConcurrencyLimits || {}) as Record<string, number | null>) };
  if (next === null) {
    current[canonicalKey] = null;
    const optimistic = { ...current };
    delete optimistic[canonicalKey];
    if (state?.settings) state.settings.cliConcurrencyLimits = optimistic;
    notifyStore();
  } else {
    const clamped = Math.max(1, Math.min(16, Math.round(next)));
    current[canonicalKey] = clamped;
    if (state?.settings) state.settings.cliConcurrencyLimits = { ...current, [canonicalKey]: clamped };
    notifyStore();
  }
  return saveSettings({ cliConcurrencyLimits: current } as Record<string, unknown>);
}

/** Rolling resets are not forfeited credits — matches roles-view.js `hasExpiringCredits`. */
export function hasExpiringCredits(quota: any, now = Date.now()): boolean {
  if (!quota || quota.stale) return false;
  const soon = (x: unknown) => Date.parse(String(x)) > now && Date.parse(String(x)) <= now + 7 * 86400000;
  if (quota.expiryBatches?.some((b: any) => b?.amount > 0 && soon(b.expiresAt))) return true;
  return (quota.windows || []).some((w: any) => {
    if (soon(quota.expiresAt) && /credit|point|积分/i.test(w.unit || w.label) && w.remaining > 0) return true;
    const period = String(w.label || "").trim();
    return /^(weekly|monthly|7 days?|30 days?|168h|720h|每周|每月)$/i.test(period) &&
      w.remainingPercent >= 50 && Date.parse(w.resetsAt) > now && Date.parse(w.resetsAt) - now <= 6 * 3600000;
  });
}

export function rowBilling(role: string, queueKey: string): { effectiveProfile: string; model: any } {
  const model = modelById(queueKey);
  const { selectedBillingId } = entryConcurrencyContext(role, queueKey);
  const effectiveProfile = model?.channelId || selectedBillingId;
  return { effectiveProfile, model };
}
