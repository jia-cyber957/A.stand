import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { resolveProfileDir } from "./cli-profiles/overlay.mjs";
import { isProfileModel, splitSlot, billSlot, billParts } from "./queue-key.mjs";

const known = new WeakMap();
export function recordChargeIndex(store,index) {
  if (store && typeof store === "object") known.set(store,index);
}
export function chargeKey(store, engine, billing) {
  return known.get(store)?.get(engine + ":" + billing) || engine + ":" + billing;
}
export function regionHome(store, profile) {
  if (profile === "default") return process.env.MINIMAX_DATA_DIR || process.env.MAVIS_DATA_DIR ||
    path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".minimax");
  return path.join(resolveProfileDir(store.dataDir,"minimax",profile),".minimax");
}
// MiniMax Code 0.8 resolves runtime region before loading the ACP credential.
// Prefer explicit process setting, then the CLI's saved region, then its sole login.
export function miniRegions(store, profile) {
  if (!store?.dataDir) return [];
  const root=regionHome(store,profile);
  const zones=["cn","en"].filter(z=>fs.existsSync(path.join(root,"auth","prod",z,"mcode-public","auth.json")));
  if (zones.length<2) return zones;
  let active = profile==="default" ? process.env.MAVIS_REGION : "";
  if (!zones.includes(active)) {
    try { active=JSON.parse(fs.readFileSync(path.join(root,"preferences","mcode-region.json"),"utf8"))?.regions?.prod; }
    catch { /* Legacy MCode default is cn. Never read credential bodies here. */ }
  }
  return active==="en" ? ["en","cn"] : zones;
}
export function expandAccounts(store,engine,profiles) {
  if (engine!=="minimax") return profiles;
  return profiles.flatMap(id=>{
    const zones=miniRegions(store,id);
    return zones.length ? zones.map(z=>billSlot(id,z)) : [id];
  });
}
export function effectiveBill(store,model,pin) {
  if (!isProfileModel(model)) return "";
  const profiles = store.settings?.cliAccountProfiles?.[model.engine] || [];
  const first=profiles.find(p=>p.enabled!==false && !p.defaultAccountUnbound);
  const selected=pin || model.profileId || first?.id || "default";
  const {profile,region}=billParts(selected);
  if (model.engine!=="minimax" || region || (profile!=="default" && !profiles.some(p=>p.id===profile))) return selected;
  return billSlot(profile,miniRegions(store,profile)[0]);
}
export function queueEntry(store,key,tier,profile,role) {
  const slot=splitSlot(key);
  const model=store.getModelById(slot.id);
  if (!model) return null;
  const pin=slot.billing || profile;
  const requested=effectiveBill(store,model,pin);
  return {...model,tier,queueRole:role,queueKey:key,
    ...(pin && {accountProfileId:pin}),...(requested && {selectedBillingId:requested})};
}
// Checked at dispatch and again before each attempt. Only the chosen account and the
// remaining idle pool may run, never another explicit row in this same role.
export function accountCandidates(store,model,eligible) {
  const all = expandAccounts(store,model.engine,eligible);
  if (!model.queueRole || !model.selectedBillingId) return all;
  const selected=model.selectedBillingId;
  if (!all.includes(selected)) return [];
  const reserved = new Set([chargeKey(store,model.engine,selected)]);
  for (const row of store.getRoleConfig(model.queueRole).queue) {
    if (row.engine===model.engine && row.selectedBillingId) reserved.add(chargeKey(store,model.engine,row.selectedBillingId));
  }
  const result=[selected];
  for(const id of all){
    const key=chargeKey(store,model.engine,id);
    if(!reserved.has(key)){reserved.add(key);result.push(id);}
  }
  return result;
}
export function normalizeSlotQueue(store,keys,accounts,previous) {
  const seen = new Set();
  return keys.filter(key=>{
    const slot=splitSlot(key);
    const model=store.getModelById(slot.id);
    if (!model) return false;
    const selected=effectiveBill(store,model,slot.billing || accounts?.[key]);
    if(slot.billing && !previous.has(key)){
      const enabled=(store.getCliAccountProfiles?.(model.engine) || store.settings.cliAccountProfiles?.[model.engine] || []).filter(p=>p.enabled!==false && !p.defaultAccountUnbound);
      const native=slot.profile==="default" && !store.settings.cliAccountProfiles?.[model.engine]?.length;
      if(!isProfileModel(model) || (!native && !enabled.some(p=>p.id===slot.profile)) ||
          (slot.region && (model.engine!=="minimax" || !miniRegions(store,slot.profile).includes(slot.region)))) {
        throw Object.assign(new Error("账号或区域不可用，请重新选择 / Account or region unavailable"),{status:400});
      }
    }
    const token=JSON.stringify([slot.id,chargeKey(store,model.engine,selected)]);
    if(seen.has(token)) return false;
    seen.add(token);
    return true;
  });
}
