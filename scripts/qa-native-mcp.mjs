// Optional installed CLI smoke test. Run only via qa-native-gateway.py with a fresh private home.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { normalizeUsage, TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
const dir=process.cwd();
assert(path.basename(dir).startsWith("astand-empty-profile-") && dir===process.env.HOME && process.env.CODEX_HOME===dir);
assert(!fs.existsSync(path.join(dir,"auth.json")) && process.env.HTTPS_PROXY==="http://127.0.0.1:1");
let hits=0;
const server=http.createServer(async(req,res)=>{
 const chunks=[];for await(const b of req)chunks.push(b);
 const parsed=JSON.parse(Buffer.concat(chunks).toString());
 assert.equal(req.headers.authorization,"Bearer dry-run-only");
 assert.equal(req.url,"/v1/chat/completions");
 assert.equal(parsed.model,"local-fixture");
 console.log("UPSTREAM",++hits,"stream:",parsed.stream,"tools:",parsed.tools?.length);
 const content="LOCAL_PROVIDER_OK";
 const usage={prompt_tokens:8,completion_tokens:3,total_tokens:11};
 if(parsed.stream) {
  res.writeHead(200,{"content-type":"text/event-stream"});
  for(const [delta,finish_reason] of [[{role:"assistant",content},null],[{},"stop"]])
    res.write("data: "+JSON.stringify({id:"chatcmpl-1",choices:[{index:0,delta,finish_reason}],usage})+"\n\n");
  res.end("data: [DONE]\n\n");
 }else res.end(JSON.stringify({choices:[{message:{role:"assistant",content},finish_reason:"stop"}],usage}));
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const target=process.argv[2]||"codex";
const data=path.join(dir,"data");
fs.mkdirSync(data);
const store = new RelayStore(data);
const routed=process.argv.includes("--exhausted");
const dsh=target==="deepseek-harness";
const role=target==="codebuddy"?"hephaestus":"oracle";
const main=dsh?"localFixture":"via:"+target+":localFixture";
store.upsertModel({id:"localFixture",mode:"api",name:"Local fixture",modelName:"local-fixture",providerId:"custom",
  apiKey:"dry-run-only",baseUrl:"http://127.0.0.1:"+server.address().port+"/v1"});
const selected=routed?"cli:codex:local-native":main;
store.updateTopSettings({enabled:true,roles:{[role]:{queue:[selected],queueTiers:{[selected]:"T1"}}},
  apiFallbacks:routed?{T1:main}:{}});
if(routed){
 assert(dsh);
 store.setCooldown(selected,{reason:"quota_depleted",accountScope:"codex::default",untilMs:Date.now()+900000});
}
assert.equal(store.getModelById(main)?.engine,target);
const telemetry = new TelemetryLogger(data);
const relay = new RelayOrchestrator(store,telemetry);
const clientRegistry=new ClientRegistry(store,data);
const {token}=clientRegistry.create({label:"gateway-smoke"});
const daemon=await createDaemonHttpServer({store,clientRegistry,telemetry,orchestrator:relay,port:0});
const client=new Client({name:"isolated-gateway",version:"1.0"});
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(daemon.mcpUrl()),{requestInit:{headers:{Authorization:"Bearer "+token}}}),{timeout:5000});
  const status=JSON.parse((await client.callTool({name:"agent_relay_session",arguments:{action:"status"}})).content[0].text).strategySync;
  const result=await client.callTool({name:"agent_relay_ask",arguments:{role,modelId:selected,strategyVersion:status.version,
    prompt:"Reply only LOCAL_PROVIDER_OK. Do not use tools.",waitSec:35,cwd:dir}},undefined,{timeout:42000});
  console.log("status",result.structuredContent?.status||"answered","matches local sentinel",JSON.stringify(result).includes("LOCAL_PROVIDER_OK"),"requests",hits);
  if(!hits || result.isError || !JSON.stringify(result).includes("LOCAL_PROVIDER_OK")){
    const b=result.content[0]?.text??"";
    console.log("status/code",(b.match(/\b[A-Z][A-Z0-9_]{3,}\b/g)||[]).filter(m=>m.length<25).slice(0,8));
    throw new Error("No completed response, see status");
  }
  const job=[...relay.jobs.values()].find(j=>j.modelId===main);
  assert.equal(job?.engine,target);
  if(role==="oracle") assert.equal(job.sandbox,"read-only");
  assert.equal(job.status,"completed");
  if(routed) assert.equal(job.fallbackChain?.at(-1)?.tier,"T1");
  if(routed) console.log("PASS hard limit, exactly one T1 switch after no remaining native account");
  console.log("PASS isolated authenticated MCP -> stored queue -> "+target+" -> local fixture -> completion");
}finally{
  await client.close();await daemon.close();await relay.shutdown();server.closeAllConnections();server.close();
}
