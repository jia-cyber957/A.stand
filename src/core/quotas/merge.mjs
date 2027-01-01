import { matchesBill } from "../queue-key.mjs";
import { modelUsesCliQuota, officialQuotaEngine } from "../cli-catalog/quotas.mjs";
import { creditsScope } from "../plugins/profile-credits.mjs";
import { doubaoSlotIdentity } from "../plugins/doubao-accounts.mjs";
import { quotaDisplay, quotaExpiry, quotaScope } from "./schema.mjs";

export { officialQuotaEngine };

/**
 * The host-verified identity of an official quota target.
 *
 * A plugin snapshot may only be fused into an official account when the host itself observed
 * the same credential (never a plugin-reported `profileId`, label, engine or account id).
 * `channelId` is part of the key so an API channel can never be merged into a CLI account.
 */
export function officialQuotaKey(target) {
  return JSON.stringify([
    "official",
    officialQuotaEngine(target),
    target.channelId || "",
    target.provider,
    target.region,
    target.profileId,
    target.accountScope,
  ]);
}

function pluginQuotaKey(pluginId, snapshot) {
  return JSON.stringify(["plugin", pluginId, snapshot.accountScope]);
}

function hashList(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string" && entry) : [];
}

/**
 * Resolve the single official account a plugin reading can be fused with.
 *
 * Proof requires all of:
 *   1. a host-approved engine/region binding (manifest or host-registered multi-account bridge);
 *   2. HOST-observed credential or account-anchor digests (from host injection, never worker
 *      output) intersecting the official target's host-observed `bindingIdentities`;
 *   3. an exact, unique match. Zero or several candidates stay unbound instead of guessing.
 */
export function resolvePluginBinding(evidence, targets) {
  if (!evidence || typeof evidence !== "object" || !evidence.engineId || !evidence.region) return null;
  const hashes = new Set([
    ...hashList(evidence.credentialHashes),
    ...hashList(evidence.anchorHashes),
    ...hashList(evidence.credentialAnchorHashes),
  ]);
  if (!hashes.size || !Array.isArray(targets)) return null;
  const targetRegion = (row) => row.region || "default";
  const evidenceRegion = evidence.region || "default";
  const candidates = targets.filter((target) => {
    if (!target || target.accountVerified === false) return false;
    if (officialQuotaEngine(target) !== evidence.engineId) return false;
    // Official codebuddy / qoder targets carry region "default" plus an optional host-verified
    // accountRegion; WorkBuddy/Qoder plugin readings carry cn / global. Allow that pairing only
    // when regions are compatible — exact uid/account anchor hashes still have to intersect.
    if (targetRegion(target) !== evidenceRegion) {
      if (targetRegion(target) !== "default") return false;
      if (target.accountRegion && evidenceRegion !== "default" && target.accountRegion !== evidenceRegion) return false;
    }
    if ((target.channelId || null) !== (evidence.channelId || null)) return false;
    return hashList(target.bindingIdentities).some((hash) => hashes.has(hash));
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function item(target, snapshot, { engineId, pluginId = null, inQueue, refreshing }) {
  const windows = snapshot?.usageKnown === false || !Array.isArray(snapshot?.windows) ? [] : snapshot.windows;
  return {
    key: JSON.stringify([target.source, target.provider, target.region, target.profileId, target.accountScope]),
    source: target.source, pluginId, advisoryOnly: target.source === "plugin", engineId: engineId ?? null,
    provider: target.provider, profileId: target.profileId, region: target.region, accountScope: target.accountScope,
    accountLabel: target.accountLabel || snapshot?.accountLabel || null,
    ...(target.chargeGroup && {chargeGroup:target.chargeGroup}),
    ...(target.mcodeRegion && {mcodeRegion:target.mcodeRegion,preferred:!!target.preferred}),
    ...(target.channelId && { channelId: target.channelId }),
    error: snapshot?.error ?? null, plan: snapshot?.plan ?? null, inQueue: Boolean(inQueue), refreshing: Boolean(refreshing), status: snapshot?.status ??
      (target.doubaoHint === "session" ? "unsupported" : target.accountVerified === false ? "unauthenticated" : "unknown"),
    ...(snapshot?.estimated === true && { estimated: true }),
    stale: snapshot?.stale ?? false, lastRefreshError: snapshot?.lastRefreshError ?? null,
    message: snapshot?.message ?? (target.doubaoHint === "session" ? "豆包 CLI 2.38+ 会话已加密且无官方额度接口，暂无法读取额度" :
      target.doubaoHint === "missing" ? "缺少豆包登录快照，请在此账号重新登录" : null),
    observedAt: snapshot?.observedAt ?? null,
    ...quotaDisplay(windows, snapshot?.status),
    windows,
    ...quotaExpiry(snapshot || {}),
  };
}

const usageTime = (snapshot) => Date.parse(snapshot?.observedAt || "") || 0;
const officialSnapshot = (entry) => entry?.snapshot ?? entry?.row?.snapshot ?? null;

function isUsable(row) {
  const snapshot = officialSnapshot(row);
  return snapshot?.usageKnown === true && snapshot.status === "ok" &&
    (row.item ?? quotaDisplay(snapshot.windows, snapshot.status)).displayMode !== "none";
}

/** Deterministic duplicate selection: a usable reading first, then the newest observation. */
function preferSnapshot(current, candidate) {
  const currentUsable = isUsable(current ? { snapshot: current } : null);
  const candidateUsable = isUsable(candidate ? { snapshot: candidate } : null);
  if (currentUsable !== candidateUsable) return candidateUsable ? candidate : current;
  return usageTime(candidate) > usageTime(current) ? candidate : current;
}

function preferOfficial(current, candidate) {
  if (!current) return candidate;
  if (!candidate) return current;
  const currentUsable = isUsable(current);
  const candidateUsable = isUsable(candidate);
  if (currentUsable !== candidateUsable) return candidateUsable ? candidate : current;
  const currentKnown = officialSnapshot(current)?.usageKnown === true;
  const candidateKnown = officialSnapshot(candidate)?.usageKnown === true;
  if (currentKnown !== candidateKnown) return candidateKnown ? candidate : current;
  return usageTime(officialSnapshot(candidate)) > usageTime(officialSnapshot(current)) ? candidate : current;
}

/** Semantic expiry merge: keep the chosen reading's fields and only fill what it is missing. */
function mergedExpiry(primary, secondary) {
  const chosen = quotaExpiry(primary || {});
  const backup = quotaExpiry(secondary || {});
  const expiresAt = chosen.expiresAt || backup.expiresAt;
  const unique = [];
  const seen = new Set();
  for (const batch of [...(chosen.expiryBatches || []), ...(backup.expiryBatches || [])]) {
    const key = JSON.stringify([batch.amount, batch.unit, batch.expiresAt]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(batch);
  }
  unique.sort((a, b) => (Date.parse(a.expiresAt) - Date.parse(b.expiresAt)) || (a.amount - b.amount));
  return {
    ...(expiresAt && { expiresAt }),
    ...(unique.length && { expiryBatches: unique.slice(0, 16) }),
  };
}

function mergeBound(officialRow, pluginRow) {
  const officialItem = officialRow.item;
  const pluginItem = pluginRow.item;
  const officialWins = isUsable(officialRow);
  const primary = officialWins ? officialItem : pluginItem;
  const secondary = officialWins ? pluginItem : officialItem;
  return {
    ...primary,
    // Identity always comes from the host-approved official account, even when the visible
    // reading is plugin data. The plugin may never rename or impersonate the official account.
    key: officialItem.key,
    source: primary.source,
    pluginId: primary.pluginId,
    advisoryOnly: primary.source === "plugin",
    engineId: officialItem.engineId,
    provider: officialItem.provider,
    region: officialItem.region,
    profileId: officialItem.profileId,
    accountScope: officialItem.accountScope,
    accountLabel: officialItem.accountLabel ?? primary.accountLabel ?? null,
    inQueue: officialItem.inQueue,
    ...(officialItem.chargeGroup && {chargeGroup:officialItem.chargeGroup}),
    ...(officialItem.mcodeRegion && {mcodeRegion:officialItem.mcodeRegion,preferred:officialItem.preferred}),
    refreshing: officialItem.refreshing || pluginItem.refreshing,
    ...mergedExpiry(primary, secondary),
  };
}

/**
 * Contract §2.1 ledger: pure official, pure plugin, and complementary readings are folded into
 * one stable item per engine + account. An unbound plugin reading remains an independent,
 * advisory-only item; a self-reported engine colliding with an official engine is blanked so the
 * UI can never mistake it for the official account.
 */
export function unifiedQuotaItems(official, plugins, store, { bindings = [], officialTargets = null } = {}) {
  const models = store?.getRoleConfig ? ["oracle", "hephaestus"].flatMap((role) => store.getRoleConfig(role)?.queue || []) : [];
  const cliEngines = new Set(models.filter((model) => !model.channelId).map((model) => model.engine));
  const targets = Array.isArray(officialTargets) ? officialTargets : [];
  const groups = new Map();
  const order = [];

  const ensure = (key) => {
    if (!groups.has(key)) {
      groups.set(key, { key, official: [], plugins: [] });
      order.push(key);
    }
    return groups.get(key);
  };

  const primaryProfileFor = (engine) => {
    const profiles = store?.getCliAccountProfiles?.(engine) || [];
    const enabled = profiles.find((profile) => profile && profile.enabled !== false && profile.defaultAccountUnbound !== true);
    return enabled?.id || "default";
  };

  for (const row of Array.isArray(official) ? official : []) {
    if (!row) continue;
    const engineId = officialQuotaEngine(row);
    const key = officialQuotaKey(row);
    const group = ensure(key);
    const selectedProfile = (model) => model.selectedBillingId || model.accountProfileId || model.profileId || primaryProfileFor(model.engine);
    const entry = {
      row,
      item: item(row, row.snapshot ?? null, { engineId, inQueue: models.some((model) =>
        model.channelId
          ? model.channelId === row.channelId
          : !row.channelId && model.engine === engineId && modelUsesCliQuota(model) && matchesBill(row,selectedProfile(model)) &&
      (!row.mcodeRegion || selectedProfile(model).includes("~") || row.preferred ||
        !official.some(other=>other.provider===row.provider && other.profileId===row.profileId && other.preferred))), refreshing: row.refreshing }),
    };
    group.official.push(entry);
  }

  const evidence = (Array.isArray(bindings) ? bindings : []).filter(Boolean);
  const pluginEntries = [];
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (!plugin?.enabled) continue;
    const snapshots = Array.isArray(plugin.snapshots) && plugin.snapshots.length ? plugin.snapshots : [{
      provider: plugin.id, source: "plugin", region: "default", profileId: "default",
      accountScope: quotaScope(`${plugin.id}:default`),
      status: plugin.status === "error" || plugin.status === "timeout" ? plugin.status : "unknown",
    }];
    for (const snapshot of snapshots) {
      let target = plugin.profileCredits ? targets.find(row => row.provider === "minimax" && row.accountVerified &&
        row.profileId === snapshot.profileId && row.region === snapshot.region &&
        row.bindingIdentities?.some(hash => creditsScope(row.profileId, row.region, hash) === snapshot.accountScope)) : snapshot.accountScope
        ? evidence.map((entry) => entry.pluginId === plugin.id && entry.pluginAccountScope === snapshot.accountScope
          ? resolvePluginBinding(entry, targets) : null).find(Boolean)
        : null;
      if (plugin.id === "doubao-quota") {
        // The worker cannot bind itself or claim the sole slot. Only host records that match
        // the currently verified local UID and the current slot epoch can attach a reading.
        const bound = evidence.filter(entry => entry.pluginId === plugin.id &&
          entry.pluginAccountScope === snapshot.accountScope && entry.profileId === snapshot.profileId &&
          typeof entry.doubaoIdentity === "string");
        const configured = store?.settings?.cliAccountProfiles?.doubao;
        const slot = configured?.find(profile => profile.id === snapshot.profileId);
        target = bound.length === 1 && !slot?.defaultAccountUnbound && slot?.enabled !== false ? targets.find(row =>
          row.provider === "doubao" && row.profileId === bound[0].profileId && row.doubaoUid &&
          doubaoSlotIdentity(row.profileId, row.doubaoUid, slot?.bindingEpoch) === bound[0].doubaoIdentity &&
          groups.get(officialQuotaKey(row))?.official.length) : null;
        // Do not project unassigned legacy web data into the shared quota UI at all.
        if (!target) continue;
      }
      if (plugin.profileCredits && !target) continue;
      const pluginItem = item(
        { ...snapshot, source: "plugin", provider: plugin.id, accountScope: snapshot.accountScope },
        snapshot,
        { pluginId: plugin.id, engineId: snapshot.engineId ?? null,
          inQueue: cliEngines.has(snapshot.engineId) && models.some(model=>!model.channelId && model.engine===snapshot.engineId &&
        matchesBill(snapshot,model.selectedBillingId || model.accountProfileId || primaryProfileFor(model.engine))), refreshing: plugin.running === "quota" },
      );
      if (target) {
        const key = officialQuotaKey(target);
        const group = ensure(key);
        const bound = { plugin, snapshot, item: { ...pluginItem, engineId: officialQuotaEngine(target),
          region: target.region, profileId: target.profileId, accountScope: target.accountScope } };
        const index = group.plugins.findIndex((candidate) => candidate.plugin.id === plugin.id &&
          candidate.snapshot.accountScope === snapshot.accountScope);
        if (index < 0) group.plugins.push(bound);
        else if (preferSnapshot(group.plugins[index].snapshot, snapshot) === snapshot) group.plugins[index] = bound;
      } else {
        pluginEntries.push({ plugin, snapshot, item: pluginItem });
      }
    }
  }

  // An unbound plugin that claims an official engine must not look like that official account.
  const officialEngines = new Set((Array.isArray(official) ? official : []).map((row) => officialQuotaEngine(row)));
  for (const entry of pluginEntries) {
    const key = pluginQuotaKey(entry.plugin.id, entry.snapshot);
    const group = ensure(key);
    group.plugins.push(entry);
    if (entry.item.engineId && officialEngines.has(entry.item.engineId)) {
      entry.item.engineId = null;
      entry.item.inQueue = false;
    }
  }

  const output = [];
  for (const key of order) {
    const group = groups.get(key);
    if (!group) continue;
    if (group.official.length && group.plugins.length) {
      const officialRow = group.official.reduce((best, candidate) => preferOfficial(best, candidate));
      const pluginRow = group.plugins.reduce((best, candidate) => {
        if (!best) return candidate;
        return preferSnapshot(best.snapshot, candidate.snapshot) === candidate.snapshot ? candidate : best;
      }, null);
      output.push(mergeBound(officialRow, pluginRow));
      continue;
    }
    if (group.official.length) {
      output.push(group.official.reduce((best, candidate) => preferOfficial(best, candidate)).item);
      continue;
    }
    if (group.plugins.length) {
      const best = group.plugins.reduce((current, candidate) => {
        if (!current) return candidate;
        return preferSnapshot(current.snapshot, candidate.snapshot) === candidate.snapshot ? candidate : current;
      }, null);
      output.push(best.item);
    }
  }
  return output;
}
