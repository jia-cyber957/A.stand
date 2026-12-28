// Optional installed CLI smoke test. Run only via qa-native-gateway.py with a fresh private home.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { runMounted } from "../src/engines/gateway/mount.mjs";
import { CodexEngine } from "../src/engines/codex.mjs";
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
const model={id:"via:codex:fixture",mounted:true,mode:"api",engine:"codex",channelId:"one",modelName:"local-fixture",
  apiKey:"dry-run-only",baseUrl:"http://127.0.0.1:"+server.address().port+"/v1"};
const store={getModelById:()=>model,settings:{channels:[{id:"one"}]},dataDir:dir};
const create=http.createServer;
http.createServer=function(options,handler){
 return create(options,(req,res)=>{
  const parts=[];
  req.on("data",data=>parts.push(data));
  req.on("end",()=>{
   try {
    const b=JSON.parse(Buffer.concat(parts).toString());
    console.log("contract",Object.keys(b),"tools",[...new Set((b.tools||[]).map(t=>[t.type,!!t.name].join(":")))],
        "inputs",[...new Set((b.input||[]).map(i=>i.type))]);
   } catch {}
  });
  return handler(req,res);
 });
};
let adapter;const timeout=setTimeout(()=>adapter?.shutdown(),40000);
try {
 const result=await runMounted({status:"running"},store,{model,cwd:dir,sandbox:"read-only",role:"oracle",prompt:"Reply only LOCAL_PROVIDER_OK. Do not use tools.",effort:"low",onActivity:()=>{}},
   (id,source,overlay)=>{
    adapter=new CodexEngine(()=>false,{dataDir:dir,apiMount:overlay});
    const turn=adapter.runTurn.bind(adapter);
    adapter.runTurn=async input=>{
     try {return await turn(input);} catch(e){
       console.log("CLI error (sanitized)",String(e.message).replaceAll(overlay.env.ASTAND_GATEWAY_TOKEN,"[redacted]").replaceAll(model.apiKey,"[redacted]").slice(0,730));throw e;
     }
    };
    return adapter;
   });
 assert(hits>0 && result.text.includes("LOCAL_PROVIDER_OK"));
 console.log("PASS real Codex -> scoped gateway -> fixture -> CLI output");
} finally { clearTimeout(timeout);server.closeAllConnections();server.close(); }
