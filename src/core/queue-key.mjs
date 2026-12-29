// Model references remain vendor ids; only the queue addresses include an account.
// Reserved prefix, no filesystem path or secret accepted as an account/region.
const rowRe = /^slot:([a-z0-9][a-z0-9_-]{0,31}):(cn|en|-):((?!slot:)[^\r\n]{1,384})$/;
const regionRe = /^([a-z0-9][a-z0-9_-]{0,31})~(cn|en)$/;
export function splitSlot(key) {
  const m = rowRe.exec(String(key || ""));
  if (!m) return { id:key, profile:"", region:"", billing:"" };
  const region = m[2] === "-" ? "" : m[2];
  return { id:m[3], profile:m[1], region, billing:billSlot(m[1],region) };
}
export function billSlot(profile, region) {
  return region ? profile + "~" + region : profile;
}
export function billParts(id) {
  const m = regionRe.exec(String(id || ""));
  return m ? { profile:m[1],region:m[2] } : { profile:id,region:"" };
}
export function slotKey(modelId, profile, region="") {
  if (!profile) return modelId;
  const key = "slot:" + profile + ":" + (region || "-") + ":" + modelId;
  if (!rowRe.test(key)) throw Object.assign(new Error("Invalid account selection"),{status:400});
  return key;
}
export function typedRows(entries) {
  if (!Array.isArray(entries)) return entries;
  const ids = entries.map(row => typeof row === "string" ? row : row?.id || row?.modelId);
  return entries.map((row,i) => {
    const profile = row?.accountProfileId || row?.profileId;
    const id = ids[i];
    if (!profile || !id || id.startsWith("slot:") || (!row.region && ids.indexOf(id) === ids.lastIndexOf(id))) return row;
    const zone = row.region === "global" ? "en" : row.region === "default" ? "" : row.region;
    return {...row, id:slotKey(id,profile,zone)};
  });
}
export const isProfileModel = m => !!m && !m.channelId && !m.mounted &&
  (m.mode !== "api" || (m.engine === "deepseek-harness" && m.authType === "account"));
export const zoneOf = row => row?.region === "en" || row?.region === "global" ? "en" : "cn";
export const matchesBill = (row, selected) => {
  const {profile, region} = billParts(selected);
  return (row.profileId || "default") === profile && (!region || zoneOf(row) === region);
};
// Sidebar and tray must skip empty readings before pagination, including the tray's four-slot cap.
export function hasQuotaReading(item) {
  if (!item || item.displayMode === "none") return false;
  const windows = Array.isArray(item.windows) ? item.windows : [];
  if (item.displayMode === "value_only") {
    return /[0-9]/.test(item.valueText || "") || windows.some(w => Number.isFinite(w?.remaining));
  }
  // Older snapshots derive the shape from their windows, as the widget does.
  const ring = item.displayMode === "single_ring" || item.displayMode === "dual_ring";
  return windows.some(w => Number.isFinite(w?.remainingPercent) || Number.isFinite(w?.usedPercent) ||
    (Number.isFinite(w?.remaining) && (!ring || w.limit > 0)));
}

// The same verified charge account may be visible through several model/CLI aliases.
// Never add balances, replace one tenant with another, or infer identity from labels.
export function visibleQueueQuotas(items) {
  const groups = new Map();
  for (const row of items || []) {
    if (!row.inQueue || !hasQuotaReading(row)) continue;
    const key = row.chargeGroup || JSON.stringify([row.engineId || row.provider || row.source,
      row.channelId || "",row.profileId || row.accountScope || row.accountLabel || "default",row.region || "default"]);
    const prev = groups.get(key);
    if (!prev) { groups.set(key,row); continue; }
    if (!row.chargeGroup) continue;
    const quality = x => (x.displayMode && x.displayMode !== "none" ? 4 : 0) + (x.stale ? 0 : 2);
    const best = quality(row)>quality(prev) || (quality(row)===quality(prev) &&
      (Date.parse(row.observedAt)||0)>(Date.parse(prev.observedAt)||0)) ? row : prev;
    const all = new Map();
    for (const win of [...(prev.windows || []),...(row.windows || []),...(best.windows || [])]) {
      all.set(JSON.stringify([win.label,win.unit,win.windowMinutes]),win);
    }
    groups.set(key,{...best,windows:[...all.values()]});
  }
  return [...groups.values()];
}
