import { visibleQueueQuotas, billSlot } from "../queue-key.mjs";
import { recordChargeIndex, miniRegions } from "../queue-accounts.mjs";
import { officialQuotaEngine } from "./merge.mjs";
import os from "node:os";
import { listCliAdapters } from "../downstream/catalog.mjs";
import { quotaCapability } from "../cli-catalog/quotas.mjs";
import { passiveProviders } from "./providers/index.mjs";
import { officialQuotaTargets } from "./targets.mjs";
import { quotaAccountLabel, quotaScope, quotaSnapshot } from "./schema.mjs";
import { unifiedQuotaItems } from "./unified.mjs";

function passiveRow(engineId, profiles, profileId, data = null) {
  const identity = { provider: engineId, source: data ? "official_cli" : "unavailable",
    profileId, region: "default", accountScope: data?.scope || quotaScope(JSON.stringify([engineId, profileId, "display"])),
    accountLabel: quotaAccountLabel(profiles, profileId) };
  return { ...identity, accountVerified: Boolean(data), refreshing: false,
    snapshot: data ? quotaSnapshot(identity, data) : { status: "unsupported", displayMode: "none", windows: [] } };
}

// No scheduler registration for manual panels, missing readers, or status-line snapshots.
// These rows cannot trigger an executable, change cooldowns, or be persisted as official reads.
async function passiveRows(store, env, existing) {
  const result = [];
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const custom = Array.isArray(store.settings?.customCliEngines) ? store.settings.customCliEngines : [];
  for (const { id, quota } of listCliAdapters(custom)) {
    const passive = quota.hasOfficialQuota && passiveProviders[quota.providerId];
    if (quota.hasOfficialQuota && !passive && !quota.requiresAccountProof) continue;
    const profiles = store.settings?.cliAccountProfiles?.[id] || [];
    for (const p of profiles.length ? profiles : [{ id: "default" }]) {
      if (!p?.id || p.enabled === false || p.defaultAccountUnbound === true) continue;
      if (existing.some(row => row.provider === id && row.profileId === p.id && !row.channelId)) continue;
      const data = passive && p.id === "default" ? await passive(store.dataDir, home, env) : null;
      result.push(passiveRow(id, profiles, p.id, data));
    }
  }
  return result;
}

export function quotaEvidence(item) {
  const info = quotaCapability(item.engineId);
  const plugin = item.source === "plugin";
  return { ...item,
    evidence: plugin ? "plugin" : item.provider === "volc-ark" ? "cli_usage" : info.evidence,
    metric: plugin ? "plugin" : item.provider === "volc-ark" ? "subscription" : info.metric,
    ...(info.pluginId && { companion: info.pluginId }),
    ...(item.displayMode === "none" && info.hint && { hint: info.hint, hintEn: info.hintEn }),
  };
}

// Shared, read-only projection. Only the main window may schedule existing refresh lanes.
// Never serialize targets, bindings, filenames, handles, env or credential proofs.
export async function projectQuotaDisplay({ store, quotas, plugins }, { toleratePluginFailure = false } = {}) {
  const env = quotas.context?.env || process.env;
  const projectionTicket = quotas.beginProjection?.();
  const targets = await officialQuotaTargets(store, env);
  const accepted = quotas.reconcileTargets?.(targets, projectionTicket) !== false;
  const charges=new Map();
  const official = targets.map(target => {
    const {chargeGroup,mcodeRegion,profileId}=target;
    if(chargeGroup && !target.channelId) charges.set(officialQuotaEngine(target)+":"+billSlot(profileId,mcodeRegion),chargeGroup);
    const preferred = mcodeRegion && (miniRegions(store,profileId)[0]||"cn")===mcodeRegion;
    return {...quotas.get(target),...(chargeGroup&&{chargeGroup}),...(mcodeRegion&&{mcodeRegion,preferred})};
  });
  if (accepted) recordChargeIndex(store,charges);
  let pluginRows,bindings;
  try {
    pluginRows = await plugins.list();
    bindings = [...(plugins.quotaBindings?.() || []), ...(await plugins.doubaoQuotaBindings?.() || [])];
  }
  catch (error) {
    if (!toleratePluginFailure) throw error;
    pluginRows = []; bindings = [];
  }
  const passive = await passiveRows(store, env, official);
  const rows = official.map(row => quotaCapability(officialQuotaEngine(row)).requiresAccountProof && !row.accountVerified
    ? { ...row, snapshot: { status: "unsupported", displayMode: "none", windows: [] } } : row);
  // The bundled CodeArts plugin has no native counterpart. A passive placeholder
  // must not steal its slot. Multiple profiles require independent identity proof.
  const available = passive.filter(row => !(quotaCapability(row.provider).evidence === "plugin_only" &&
    passive.filter(p => p.provider === row.provider).length === 1 && row.profileId === "default" &&
    pluginRows.some(p => p.id === quotaCapability(row.provider).pluginId && p.enabled &&
      p.snapshots?.some(s => s.engineId === row.provider && s.profileId === row.profileId))));
  const items = unifiedQuotaItems([...rows, ...available], pluginRows, store, {
    bindings, officialTargets: targets,
  }).map(quotaEvidence);
  const superseded = !accepted || targets.some(t => quotas.isCurrentTarget?.(t) === false);
  return { targets, official, pluginRows, items, superseded };
}

export function trayQuotaItems(items) {
  // In-queue identities, deduplicated by charge account + region, capped at the documented top four.
  return visibleQueueQuotas(items).slice(0, 4);
}

/**
 * Shared retry contract for the main window and tray: never hand back a projection that was
 * superseded by a concurrent quota mutation. Returns null when every attempt was torn so the
 * caller can apply its own surface-specific error handling.
 */
export async function stableQuotaDisplay(ctx, { attempts = 3, toleratePluginFailure = false } = {}) {
  const revision = () => ctx.getDomainVersions?.().quotas ?? 0;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const quotaVersion = revision();
    const projection = await projectQuotaDisplay(ctx, { toleratePluginFailure });
    if (!projection.superseded && revision() === quotaVersion) return { ...projection, quotaVersion };
  }
  return null;
}
