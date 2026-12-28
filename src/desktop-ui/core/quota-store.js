import { api, getQuotaEpoch, scheduleRender } from "./ui-runtime.js";
import { ui } from "./ui-state.js";
import { createQuotaRefresh } from "./quota-refresh.js";
import { quotaAuthorities, quotaAuthorityChanged } from "./quota-authority.js";
import { accountQuotaItem, engineQuotaItems, queueQuotaItems, quotaItems } from "./quota-select.js";

/**
 * #25 — one shared `/api/quotas` cache for every surface that shows the circular quota
 * widget (sidebar footer, tray popover, provider cards/detail modal, role queue rows).
 *
 * The daemon owns the refresh cadence (see INTERACTIONS 模块 8): the console only reads
 * the cache and re-reads it when the SSE stream reports the `quotas` domain or the
 * `quotas_updated` event. Pure selectors live in `quota-select.js`.
 */
const cycle = createQuotaRefresh({
  read: () => api("/api/quotas"),
  epoch: getQuotaEpoch,
  apply(items) {
    const changed = ui.quotaError || JSON.stringify(ui.quotaItems) !== JSON.stringify(items);
    ui.quotaItems = items;
    ui.quotaError = "";
    ui.quotaLoaded = true;
    if (changed) scheduleRender();
  },
  onError(error) {
    ui.quotaError = error?.message || String(error || "");
    scheduleRender();
  },
  onLoading(active) {
    const loading = active && ui.quotaItems === null;
    if (ui.quotaLoading === loading) return;
    ui.quotaLoading = loading;
    scheduleRender();
  },
});

export { accountQuotaItem, engineQuotaItems, queueQuotaItems, quotaItems };
export const refreshQuotas = cycle.request;

export function clearQuotas() {
  cycle.invalidate();
  ui.quotaItems = null;
  ui.quotaLoading = false;
  ui.quotaLoaded = false;
  ui.quotaError = "";
  scheduleRender();
}

export function invalidateChangedQuotaAccounts(previous, next) {
  if (!previous) return;
  const oldOwners = quotaAuthorities(previous);
  const newOwners = quotaAuthorities(next);
  const engines = new Set([...oldOwners.keys(), ...newOwners.keys()]);
  const changed = (engine, profile) => quotaAuthorityChanged(oldOwners, newOwners, engine, profile);
  const hasChanges = [...engines].some((engine) =>
    [...new Set([...(oldOwners.get(engine)?.keys() || []), ...(newOwners.get(engine)?.keys() || [])])]
      .some((profile) => changed(engine, profile)));
  if (!hasChanges) return;
  // A known backup addition must not blow away the quota retained by another account.
  cycle.invalidate();
  if (Array.isArray(ui.quotaItems)) {
    ui.quotaItems = ui.quotaItems.filter((item) => item.channelId || !changed(item.engineId, item.profileId || "default"));
  }
  void refreshQuotas();
}
