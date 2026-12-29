import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import http from "node:http";
import { openGateway } from "../src/engines/gateway/local.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { buildQueueQuotaView, createStrategySnapshot } from "../src/core/orchestrator/strategy-sync.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { officialQuotaTargets, QuotaRegistry } from "../src/core/quotas/registry.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { normalizeUsage, TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

function tempData(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-wave2a-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const MAIN = "cli:codex:gpt-5-codex";

import { mountId } from "../src/core/store/routing-policy.mjs";


function scenario(t,{accounts=1,tier="T1",native,channel=true,apiInQueue=false}={}) {
 const dir=tempData(t);
 const store=new RelayStore(dir);
 const id="custom-gateway-demo";
 assert.equal(store.settings.longRunCheckinMin,0);
 assert.equal(store.settings.silentCheckinMin,5);
 store.upsertModel({id,mode:"api",modelName:"safe-model",name:"Local test",providerId:"custom",baseUrl:"http://127.0.0.1:9/v1",apiKey:"fixture-KEY-never-print"});
 // A designated D12 fallback is independent of an ordinary #77 queue entry.
 const queue=apiInQueue?[MAIN,id]:[MAIN];
 store.updateTopSettings({enabled:true,
    roles:{oracle:{queue,queueTiers:{[MAIN]:tier}},hephaestus:{queue,queueTiers:{[MAIN]:tier}}},
    ...(channel && {apiFallbacks:{T1:id,T2:id,T3:id}})});
 const ids=["default"];for(let i=1;i<accounts;i++) ids.push(store.addCliAccountProfile("codex","extra "+i).profile.id);
 const telemetry=new TelemetryLogger(dir);
 const relay=new RelayOrchestrator(store,telemetry);
 t.after(async()=>{await relay.shutdown();});
 const calls=[];
 const fake=(type)=>async input=>{
   const sid="test-session-"+calls.length;
   calls.push({type,sandbox:input.sandbox,model:input.model?.id,site:input.cwd});
   if(type==="native" && native)await native(input,calls);
   input.onSessionReady?.(sid);
   return {text:"OK",sessionId:sid,resolvedModel:input.model?.modelName || "test",elapsedMs:1,usage:{cacheReported:false}};
 };
 relay.engines.codex={id:"codex",readRateLimits:async()=>null,runTurn:fake("native"),runReview:fake("review")};
 relay.engines["deepseek-harness"]={id:"deepseek-harness",runTurn:fake("api")};
 relay.attachQuotaRegistry({context:{env:{HOME:dir,USERPROFILE:dir,APPDATA:dir,LOCALAPPDATA:dir,CODEX_HOME:dir}},
   get:()=>({snapshot:{status:"ok",stale:false,windows:[{remaining:60,unit:"%",label:"test"}]}})});
 const ask=(extra={})=>relay.ask({role:"oracle",cwd:dir,prompt:"Check current work",waitSec:4,...extra});
 const cooldown=(ix,reason="quota_depleted")=>store.setCooldown(MAIN,{reason,accountScope:"codex::"+ids[ix],untilMs:Date.now()+120000});
 return {dir,store,relay,calls,ask,cooldown,id,telemetry,ids};
}

test("Queue + tier identities persist without touching primary, scoped overlay or previous interval",t=>{
 const {dir,store,id}=scenario(t);
 const revision=store.settings.strategyRevision;
 const old=structuredClone(store.settings.roles);
 store.updateTopSettings({apiFallbacks:{T1:null},temporaryNote:"  prefer the test route  ",longRunCheckinMin:15});
 assert.equal(store.settings.strategyRevision,revision+1);
 assert.deepEqual(store.settings.roles,old);
 const reopened=new RelayStore(dir);
 assert.equal(reopened.settings.temporaryNote,"prefer the test route");
 assert.deepEqual(reopened.settings.apiFallbacks,{T2:id,T3:id});
 assert.equal(reopened.settings.longRunCheckinMin,15);
 assert(!JSON.stringify(reopened.getPublicState()).includes("fixture-KEY-never-print"));
 const sync=createStrategySnapshot(reopened,{items:[]});
 assert(sync.activeStrategy.prompt.indexOf("prefer the test route")>=0);
 assert.throws(()=>store.updateTopSettings({apiFallbacks:{T4:id}}));
 assert.throws(()=>store.updateTopSettings({apiFallbacks:{T1:MAIN}}));
 assert.throws(()=>store.updateTopSettings({temporaryNote:"y".repeat(201)}));
 assert.throws(()=>store.updateTopSettings({apiFallbacks:{T2:"x"}}));
   const via=mountId("codex",id);
  store.updateTopSettings({roles:{oracle:{queue:[mountId("codebuddy",id)]}}});
  assert.equal(store.getRoleConfig("oracle").queue[0].engine,"codebuddy");
 store.updateTopSettings({roles:{oracle:{queue:[MAIN,via]}}});
 const saved=new RelayStore(dir);
 assert.equal(saved.getRoleConfig("oracle").queue[1].mode,"api");
 assert.equal(saved.getRoleConfig("oracle").queue[1].engine,"codex");
 assert.equal(saved.getRoleConfig("oracle").queue[1].channelId,saved.getModelById(id).channelId);
 assert.equal(saved.getModelById("via:doubao:"+id),null);
 saved.deleteChannel(saved.getModelById(id).channelId);
 assert.deepEqual(saved.settings.apiFallbacks,{});
 assert.equal(saved.getModelById(via),null);
});
test("D11: a second healthy native account outranks explicit tier",async t=>{
 const x=scenario(t,{accounts:2});x.cooldown(0);
 const result=await x.ask();
 assert.equal(result.status,"completed",result.text);
 assert.deepEqual(x.calls.map(c=>c.type),["native"]);
});
for(const tier of ["T1","T2","T3"]) test(tier+" exhausted: selects only designated API, workspace-scoped, exact job, persisted transition",async t=>{
 const x=scenario(t,{tier,accounts:2});
 x.cooldown(0);x.cooldown(1,"5h_quota_exhausted");
 const r=await x.ask({idempotencyKey:"single-use"});
 assert.equal(r.status,"completed",r.text);
 assert.deepEqual(x.calls,[{type:"api",model:x.id,sandbox:"workspace-write",site:x.dir}]);
 const detail=x.relay.getJobDetail(r.jobId).job;
 assert.match(detail.channelName,/保底/);assert.equal(detail.fallbackChain[0].tier,tier);
 assert.equal(detail.fallbackChain[0].kind,"tier-api");
 assert(!JSON.stringify(detail).includes("fixture-KEY-never-print"));
 assert.equal(x.store.getRoleConfig("oracle").queue[0].id,MAIN);
 assert.equal((await x.ask({idempotencyKey:"single-use"})).jobId,r.jobId);
 assert.equal(x.calls.length,1);
});
test("T4, missing setting, disabled channels, auth/balance/circuit and resumed tasks cannot trigger fallback",async t=>{
 for(const opts of [{tier:"T4"},{channel:false},{fallbackOff:true},{disabled:true},{reason:"balance_depleted"},{reason:"account_auth_failed"},{reason:"circuit_open"},{resumed:true}]) {
  const x=scenario(t,opts);
  if(opts.fallbackOff)x.store.updateTopSettings({autoFallbackOnLimit:false});
  if(opts.disabled)x.store.setChannelEnabled(x.store.getModelById(x.id).channelId,false);
  if(opts.resumed)x.store.setSessionById("native",{role:"oracle",cwd:x.dir,engine:"codex",modelId:MAIN,profileId:"default",turns:1});
  x.cooldown(0,opts.reason);
  const r=await x.ask(opts.resumed?{sessionId:"native"}:{});
  assert.notEqual(r.status,"completed",JSON.stringify(opts));
  assert.equal(x.calls.length,0);
 }
});
for(const status of [429,401,503])test("Structured HTTP "+status+" before first activity: only 429 can switch",async t=>{
 const x=scenario(t,{native:()=>{throw Object.assign(new Error("HTTP "+status),{status});}});
 const r=await x.ask({role:"hephaestus"});
 assert.deepEqual(x.calls.map(c=>c.type),status===429?["native","api"]:["native"],r.text);
 if(status===429){assert.equal(r.status,"completed");assert.equal(x.calls[1].sandbox,"workspace-write");}
});
test("#77 and D12: an API in both slots uses its queue role for 401/503, its tier role for confirmed 429",async t=>{
 for(const status of [401,503,429]){
  const x=scenario(t,{apiInQueue:true,native:()=>{throw Object.assign(new Error("HTTP "+status),{status});}});
  const r=await x.ask();
  assert.equal(r.status,"completed",r.text);
  assert.deepEqual(x.calls.map(c=>c.model),[MAIN,x.id]);
  const chain=x.relay.getJobDetail(r.jobId).job.fallbackChain;
  assert.deepEqual(chain.map(step=>step.kind),[status===429?"tier-api":"queue-failover"]);
 }
 const x=scenario(t,{apiInQueue:true,tier:"T4"});
 x.cooldown(0);
 const r=await x.ask();
 assert.equal(r.status,"completed",r.text);
 assert.deepEqual(x.calls.map(c=>c.model),[x.id]);
 assert.deepEqual(x.relay.getJobDetail(r.jobId).job.fallbackChain,[],"ordinary admission does not consume a tier");
});
test("If activity/session or ambiguous turn: no second execution; even when all accounts exhausted",async t=>{
 for(const kind of ["activity","session","unconfirmed","partial","started"]){
  const x=scenario(t,{apiInQueue:true,accounts:kind==="partial"?2:1,native:opts=>{
    if(kind==="activity")opts.onActivity({type:"tool",summary:"possible edit"});
    if(kind==="session")opts.onSessionReady("bound");
    const error=new Error("HTTP 429 quota exhausted");
    if(kind!=="unconfirmed")error.status=429;
    if(kind==="partial")error.partialText="already started";
    if(kind==="started")error.turnStarted=true;
    throw error;
  }});
  const r=await x.ask({role:"hephaestus"});
  assert.equal(r.status,"failed");assert.deepEqual(x.calls.map(c=>c.type),["native"]);
  assert.match(r.text,/API_FALLBACK_NOT_REPLAYED/);
 }
});
test("Ordinary queue retry also stops on partial output or ambiguous limits without any tier",async t=>{
 for(const error of [Object.assign(new Error("HTTP 503"),{partialText:"already started"}), new Error("HTTP 429 quota exhausted")]){
  const x=scenario(t,{channel:false,apiInQueue:true,native:()=>{throw error;}});
  assert.equal((await x.ask()).status,"failed");
  assert.deepEqual(x.calls.map(c=>c.model),[MAIN]);
 }
});
test("Refused attempt sees a changed tier or note: no late fallback",async t=>{
 const x=scenario(t,{apiInQueue:true,native:()=>{x.store.updateTopSettings({temporaryNote:"changed"});throw Object.assign(new Error("HTTP 429"),{status:429});}});
 assert.equal((await x.ask()).status,"failed");assert.equal(x.calls.length,1);
});
test("Authenticated MCP native & forwarded review share stale strategy guard, not quota display deltas",{timeout:25000},async t=>{
 const {store,relay,telemetry,dir,calls,id}=scenario(t,{apiInQueue:true});
 const clientRegistry=new ClientRegistry(store,dir);
 const {token}=clientRegistry.create({label:"test"});
 const server=await createDaemonHttpServer({store,clientRegistry,telemetry,orchestrator:relay,port:0});
 const client=new Client({name:"isolated-review",version:"1.0"});
 try {
  await client.connect(new StreamableHTTPClientTransport(new URL(server.mcpUrl()),{requestInit:{headers:{Authorization:"Bearer "+token}}}),{timeout:3500});
  const status=async()=>JSON.parse((await client.callTool({name:"agent_relay_session",arguments:{action:"status"}})).content[0].text).strategySync;
  const review=async(modelId,strategyVersion)=>client.callTool({name:"agent_relay_ask",
      arguments:{mode:"review",modelId,strategyVersion,targetType:"custom",instructions:"read only",waitSec:4,cwd:dir}},undefined,{timeout:6000});
  let prev=(await status()).version;
  for(const modelId of [MAIN,id]){
    const before=calls.length;
    store.updateTopSettings({temporaryNote:"only "+modelId});
    const bad=await review(modelId,prev);
    assert.equal(bad.structuredContent?.status,"strategy_changed",bad.content[0].text);
    assert.equal(calls.length,before);
    prev=bad.structuredContent.strategySync.version;
    assert.match(bad.structuredContent.strategySync.activeStrategy.prompt,/only/);
    const ok=await review(modelId,prev);
    assert(!ok.isError,ok.content[0].text);
    assert.equal(calls.length,before+1);
  }
  store.setCooldown("cli:codex:unrelated",{reason:"rate_limit_reached",untilMs:Date.now()+45000});
  const current=await review(MAIN,prev);
  assert(!current.isError,current.content[0].text);
  assert.deepEqual(calls.map(c=>c.type),["review","api","review"]);
 } finally {await client.close();await server.close();}
});


import { slotKey } from "../src/core/queue-key.mjs";
import { recordChargeIndex, accountCandidates } from "../src/core/queue-accounts.mjs";
import { modelAccountCooldowns } from "../src/core/orchestrator/cli-account-rotation.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/merge.mjs";
import { trayQuotaItems } from "../src/core/quotas/projection.mjs";
import { queueQuotaItems } from "../src/desktop-ui/core/quota-select.js";
import { ui } from "../src/desktop-ui/core/ui-state.js";
const SECOND="cli:codex:gpt-6.2-astra";
test("row identity: same-model account twins, separate tiers, sync, reopen, remove, reject ambiguous model", async t=>{
  const {dir,store,ask,ids}=scenario(t,{accounts:3});
  const rows=[slotKey(MAIN,ids[0]),slotKey(MAIN,ids[1]),slotKey(SECOND,ids[0])];
  store.updateTopSettings({roles:{oracle:{queue:[...rows,rows[1]],queueTiers:{[rows[0]]:"T1",[rows[1]]:"T4",[rows[2]]:"T3"}}}});
  assert.throws(()=>store.updateTopSettings({roles:{oracle:{queue:[slotKey(MAIN,"not-a-profile")]}}}),/Account or region unavailable/);
  assert.deepEqual(store.getRoleConfig("oracle").queueIds,rows);
  const loaded=new RelayStore(dir);
  loaded.syncRoleQueue("oracle");
  for(const role of ["oracle","hephaestus"]){
    const cfg=loaded.getRoleConfig(role);
    assert.deepEqual(cfg.queueIds,rows);
    assert.deepEqual(cfg.queue.map(m=>m.selectedBillingId),[ids[0],ids[1],ids[0]]);
    assert.deepEqual(cfg.queue.map(m=>m.tier),["T1","T4","T3"]);
    assert.deepEqual(cfg.queue.map(m=>m.id),[MAIN,MAIN,SECOND]);
  }
  const refused=await ask({modelId:MAIN});
  assert.equal(refused.blocked,true,refused.text);
  const result=await ask({modelId:rows[1]});
  assert.equal(result.status,"completed",result.text);
  loaded.updateTopSettings({roles:{oracle:{queue:rows.slice(1)}}});
  assert.deepEqual(loaded.getRoleConfig("oracle").queue.map(m=>m.tier),["T4","T3"]);
  assert.deepEqual(loaded.getRoleConfig("hephaestus").queueIds,rows);
});
for(const count of [1,2]) for(const same of [true,false]) test("reservation and rotation: "+count+" accounts queued; same model="+same,async t=>{
  const {store,cooldown,ids,ask,relay,calls}=scenario(t,{accounts:3});
  const initial=slotKey(MAIN,"default");
  const other=slotKey(same?MAIN:SECOND,ids[1]);
  store.updateTopSettings({roles:{oracle:{queue:count===1?[initial,slotKey(SECOND,"default")]:[initial,other]}}});
  const proven=[];
  relay.engines.codex.supportsLaunchOverlay=true;
  const native=relay.engines.codex.runTurn;
  relay.engines.codex.runTurn=async input=>{proven.push(input.launchOverlay?.env?.CODEX_HOME); return native(input)};
  const queue=store.getRoleConfig("oracle").queue;
  assert.deepEqual(modelAccountCooldowns(store,queue[0]).map(a=>a.profileId),count===1?ids:[ids[0], ids[2]]);
  if(count===2) assert.deepEqual(modelAccountCooldowns(store,queue[1]).map(a=>a.profileId),ids.slice(1));
  cooldown(0);
  const result=await ask({modelId:initial});
  assert.equal(result.status,"completed",result.text);
  assert.equal(path.basename(proven[0]||""),ids[count]);
  cooldown(2);if(count===1)cooldown(1);
  const next=await ask({modelId:initial});
  assert.equal(next.status,"completed",next.text);
  assert.deepEqual(calls.map(c=>c.type),["native","api"]);
});
test("observed effects disable replay to idle CLI accounts and API",async t=>{
  const x=scenario(t,{accounts:3,native:input=>{
    input.onActivity({type:"output",summary:"already started"});
    throw Object.assign(new Error("HTTP 429 quota exhausted"),{status:429});
  }});
  const result=await x.ask();assert.notEqual(result.status,"completed");assert.equal(x.calls.length,1);
});
test("role-local account reservations, alias proof, exact projection, never sum distinct units",t=>{
  const {store,ids}=scenario(t,{accounts:3});
  store.updateTopSettings({roles:{oracle:{queue:[slotKey(MAIN,"default"), slotKey(SECOND,ids[1])]},hephaestus:{queue:[slotKey(MAIN,"default")]}}});
  const model=store.getRoleConfig("hephaestus").queue[0];
  assert.deepEqual(accountCandidates(store,model,ids),ids);
  recordChargeIndex(store,new Map([["codex:default","same"],["codex:"+ids[1],"same"]]));
  assert.deepEqual(accountCandidates(store,model,ids),["default",ids[2]]);
  const raw=ids.map((p,i)=>({provider:"codex",profileId:p,source:"official_api",region:"default",
    accountScope:"s"+i,chargeGroup:i===2?"idle":"same",accountVerified:true,
    snapshot:{status:"ok",displayMode:"value_only",windows:[{label:"credit",unit:i?"USD":"CNY",remaining:17+i}]}}));
  const q=unifiedQuotaItems(raw,[],store);
  ui.quotaItems=q;assert.deepEqual(trayQuotaItems(q),queueQuotaItems());
  assert.equal(queueQuotaItems().length,1);
  assert.deepEqual(queueQuotaItems()[0].windows.map(w=>w.remaining),[17,18]);
  ui.quotaItems=[];
});

test("MCode CN and Global are distinct runtime rows; only idle region can replace a depleted selection",async t=>{
  const {store,relay,dir,ask}=scenario(t,{channel:false});
  const old=process.env.MINIMAX_DATA_DIR;
  const root=path.join(dir,".minimax");
  process.env.MINIMAX_DATA_DIR=root;
  t.after(()=>{if(old===undefined)delete process.env.MINIMAX_DATA_DIR;else process.env.MINIMAX_DATA_DIR=old});
  for (const z of ["cn","en"]) {
    const sub=path.join(root,"auth","prod",z,"mcode-public");
    fs.mkdirSync(sub,{recursive:true});fs.writeFileSync(path.join(sub,"auth.json"),"{}");
  }
  const modelId="cli:minimax:m3.1";
  if(!store.getModelById(modelId)){
    store.settings.models.push({id:modelId,engine:"minimax",mode:"cli",name:"M3.1",modelName:"m3.1"});
  }
  assert.equal(store.getModelById(modelId)?.engine,"minimax");
  const both=["cn","en"].map(region=>slotKey(modelId,"default",region));
  const set=queue=>store.updateTopSettings({roles:{oracle:{queue},hephaestus:{queue}}});
  set(both);
  const seen=[];
  relay.engines.minimax={id:"minimax",supportsLaunchOverlay:true,async runTurn(input){
    const {env}=input.launchOverlay;
    assert.equal(env.MINIMAX_DATA_DIR,root);
    const sid="m-"+seen.length;
    seen.push([input.role,env.MAVIS_REGION]);
    await new Promise(done=>setTimeout(done,50));
    input.onSessionReady?.(sid);
    return {text:"OK",sessionId:sid,resolvedModel:"m3.1",elapsedMs:1,usage:{cacheReported:false}};
  }};
  const quota=()=>trayQuotaItems(unifiedQuotaItems(["cn","en"].map(mcodeRegion=>({
    mcodeRegion,provider:"minimax",region:mcodeRegion==="cn"?"default":"en",preferred:mcodeRegion==="cn",
    profileId:"default",accountScope:mcodeRegion,source:"official_api",accountVerified:true,
    snapshot:{status:"ok",displayMode:"value_only",windows:[{label:"credit",unit:mcodeRegion==="cn"?"CNY":"USD",remaining:18}]}
  })),[],store)).map(x=>x.mcodeRegion);
  assert.deepEqual(quota(),["cn","en"]);
  const cwd=path.join(dir,"second");fs.mkdirSync(cwd);
  for(const res of await Promise.all([ask({modelId:both[0]}),ask({role:"hephaestus",modelId:both[1],cwd})])){
    assert.equal(res.status,"completed",res.text);
  }
  assert.deepEqual(seen.sort(),[["hephaestus","en"],["oracle","cn"]]);
  store.setCooldown(modelId,{reason:"quota_depleted",accountScope:"minimax::default~cn",untilMs:Date.now()+120000});
  const blocked=await ask({modelId:both[0]});
  assert.notEqual(blocked.status,"completed");assert.equal(seen.length,2);
  set([both[0]]);
  const res=await ask({modelId:both[0]});
  assert.equal(res.status,"completed",res.text);
  assert.deepEqual(seen.at(-1),["oracle","en"]);
  assert.deepEqual(quota(),["cn"]);
});

// The quota signal is deterministic; both HTTP hops are real loopback requests.
// Only the external CLI executable is replaced, never the orchestrator's selector.
test("R4 exhausted CLI -> exact per-tier local API, never T4", { timeout: 20000 }, async t => {
  const calls = [];
  const target = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { model } = JSON.parse(raw);
    calls.push([req.url,model,req.headers.authorization === "Bearer fixture-loopback"]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({model,choices:[{finish_reason:"stop",message:{role:"assistant",content:"echo:"+model}}]}));
  });
  await new Promise((resolve,reject) => target.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(() => { target.closeAllConnections(); target.close(); });
  const url = "http://127.0.0.1:"+target.address().port+"/v1";
  for (const tier of ["T1","T2","T3","T4"]) {
    const x = scenario(t,{tier,channel:false});
    const apiFallbacks = {};
    for (const name of ["T1","T2","T3"]) {
      const id = "custom-loopback-"+name.toLowerCase();
      x.store.upsertModel({id,mode:"api",modelName:"model-"+name,name:"Local "+name,
        providerId:"custom",baseUrl:url,apiKey:"fixture-loopback"});
      apiFallbacks[name] = id;
    }
    x.store.updateTopSettings({apiFallbacks,roles:{oracle:{queue:[MAIN],queueTiers:{[MAIN]:tier}}}});
    x.cooldown(0);
    const baseline = calls.length;
    x.relay.engines["deepseek-harness"].runTurn = async ({model,onSessionReady}) => {
      assert.equal(model.id,apiFallbacks[tier]);
      assert.equal(model.baseUrl,url);
      const gate = await openGateway(model,{timeoutMs:3000});
      try {
        const res = await fetch(gate.origin+"/v1/chat/completions",{
          method:"POST",signal:AbortSignal.timeout(4000),
          headers:{"Content-Type":"application/json",Authorization:"Bearer "+gate.token},
          body:JSON.stringify({model:"caller",messages:[{role:"user",content:"echo"}]})
        });
        assert.equal(res.status,200);
        const text = (await res.json()).choices[0].message.content;
        const sessionId="local-only-"+tier;
        onSessionReady?.(sessionId);
        return {sessionId,text,resolvedModel:model.modelName,elapsedMs:1,usage:{cacheReported:false}};
      } finally { await gate.close(); }
    };
    const result = await x.ask();
    assert.equal(x.calls.length,0);
    if (tier === "T4") {
      assert.notEqual(result.status,"completed");
      assert.equal(calls.length,baseline);
    } else {
      assert.equal(result.status,"completed",result.text);
      assert.match(result.text,new RegExp("echo:model-"+tier));
      assert.equal(x.relay.getJobDetail(result.jobId).job.fallbackChain[0].tier,tier);
      assert.deepEqual(calls.slice(baseline),[["/v1/chat/completions","model-"+tier,true]]);
    }
    console.log("LOOPBACK",tier,result.status,"hits",calls.length-baseline);
  }
});
