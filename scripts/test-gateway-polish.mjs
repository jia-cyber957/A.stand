import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { RelayStore } from "../src/core/store.mjs";
import { quotaEvidence, trayQuotaItems } from "../src/core/quotas/projection.mjs";
import { buildCodexStartupArgs } from "../src/engines/codex/connection.mjs";
globalThis.window={matchMedia:()=>({matches:false,addEventListener(){}}),addEventListener(){}};
globalThis.document={addEventListener(){}};
globalThis.localStorage={getItem:()=>null,setItem(){}};
const { hasExpiringCredits } = await import("../src/desktop-ui/pages/roles/roles-view.js");
const { quotaTipPayloadHtml } = await import("../src/desktop-ui/core/quota-widget.js");
function home(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "astand-checked-"));
  t.after(()=>{assert.equal(path.dirname(fs.realpathSync(dir)),parent);fs.rmSync(dir,{recursive:true,force:true})});
  return dir;
}
const now = Date.parse("2030-04-01T08:00:00Z");
const later = minutes=>new Date(now+minutes*60000).toISOString();
const rolling = {label:"5h",remainingPercent:100,resetsAt:later(298)};
const week = {label:"weekly",remainingPercent:73,resetsAt:later(7200)};
const snapshot = {engineId:"codex",windows:[rolling,week],displayMode:"dual_ring"};
test("5h reset is never expiry; distinguish real credit deadlines and unspent long cycles",()=>{
  assert.equal(hasExpiringCredits(snapshot,now),false);
  assert.equal(hasExpiringCredits({windows:[{...rolling,label:"5 小时",resetsAt:later(1)}]},now),false);
  const isExpiring = (w)=>hasExpiringCredits({windows:[{...week,resetsAt:later(42),...w}]},now);
  assert.equal(isExpiring({}),true); assert.equal(isExpiring({remainingPercent:4}),false);
  assert.equal(isExpiring({label:"monthly"}),true); assert.equal(isExpiring({resetsAt:later(-1)}),false);
  const credit = {windows:[{unit:"credits",remaining:32}],expiresAt:later(1440*7)};
  assert.equal(hasExpiringCredits(credit,now),true);
  assert.equal(hasExpiringCredits({...credit,stale:true},now),false);
  assert.equal(hasExpiringCredits({...credit,expiresAt:later(7*1440+1)},now),false);
  assert.equal(hasExpiringCredits({...snapshot,expiryBatches:[{amount:3,expiresAt:later(2)}]},now),true);
});
test("Minimax keeps plugin authority; balance is readable without exposing source or timestamps",()=>{
  const plugin=quotaEvidence({engineId:"minimax",source:"plugin",displayMode:"value_only",stale:true,
    updatedAt:"2030-04-01T03:30:46Z",windows:[{unit:"credits",label:"积分",remaining:5981.16}]});
  assert.equal(plugin.evidence,"plugin");assert.equal(plugin.metric,"plugin");
  for(const cardMode of [true,false]){
    const tooltip=quotaTipPayloadHtml("value_only",plugin,{cardMode});
    assert.match(tooltip,/5,?981/);assert.match(tooltip,/上次读数|Last reading/);
    assert.doesNotMatch(tooltip,/插件|仅展示|缓存已过期|2030-04-01|03:30:46|Display only/i);
    const regular=quotaTipPayloadHtml("dual_ring",snapshot,{cardMode});
    assert.match(regular,/100%/);assert.match(regular,/73%/);
  }
  const empty=quotaTipPayloadHtml("none",{engineId:"codex",status:"unknown",evidence:"native",windows:[]});
  assert.match(empty,/暂无可用读数|Reading unavailable/);assert.doesNotMatch(empty,/0%/);
});
test("tray shows the same account+region row, even if shared by multiple roles",()=>{
  const a={...snapshot,inQueue:true,profileId:"primary",region:"cn",role:"oracle"};
  const b={...a,region:"global"};const c={...a,profileId:"backup",stale:true};
  const shown=trayQuotaItems([{...a,inQueue:false,profileId:"off"},a,{...a,role:"hephaestus"},b,c]);
  assert.deepEqual(shown,[a,b,c]);assert.equal(shown[2],c);
});
test("new installs disable periodic check-in; upgrade keeps the user's chosen timer",t=>{
  const dir=home(t);
  const store=new RelayStore(dir);
  assert.equal(store.settings.longRunCheckinMin,0);
  for(const value of [15,30,60,0]){
    store.updateTopSettings({longRunCheckinMin:value,silentCheckinMin:3});
    const reopened=new RelayStore(dir);
    assert.equal(reopened.settings.longRunCheckinMin,value);assert.equal(reopened.settings.silentCheckinMin,3);
  }
});
test("Codex clean home: no dangling override for node_repl; keep a disabled one if declared",t=>{
  const dir=home(t), cfg=path.join(dir,"config.toml");
  const args=()=>buildCodexStartupArgs(false,{configTomlPath:cfg,dataDir:dir});
  assert(!args().includes("mcp_servers.node_repl.enabled=false"));
  fs.writeFileSync(cfg,'[mcp_servers.node_repl]\ncommand = "test"\n');
  assert(args().includes("mcp_servers.node_repl.enabled=false"));
});
