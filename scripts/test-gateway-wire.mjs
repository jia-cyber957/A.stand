// Real loopback HTTP both sides. The upstream, never the app gateway, is the fixture.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { openGateway } from "../src/engines/gateway/local.mjs";
import { launchOverlay, runMounted, mountedEngine } from "../src/engines/gateway/mount.mjs";
import { toChat } from "../src/engines/gateway/translate.mjs";
import { mayUseChannel } from "../src/core/store/routing-policy.mjs";

const fn={name:"lookup",description:"read",parameters:{type:"object"}};
const msg={role:"user",content:"read"};
const requests={
 chat:["/v1/chat/completions",{messages:[msg],tools:[{type:"function",function:fn}]},/tool_calls/,/\[DONE\]/],
 messages:["/v1/messages",{system:"system",messages:[msg],tools:[{name:fn.name,input_schema:fn.parameters}]},/tool_use/,/message_stop/],
 responses:["/v1/responses",{input:"read",tools:[{...fn,type:"function"}]},/function_call/,/response.completed/],
 gemini:["/v1beta/models/from-user:generateContent",{contents:[{role:"user",parts:[{text:"read"}]}],tools:[{functionDeclarations:[fn]}]},/functionCall/,/usageMetadata/]
};
const fixtureKey="isolated-upstream-secret";
async function setup(t) {
 const seen=[];
 let code=200,current=true;
 const srv=http.createServer(async(req,res)=>{
   const chunks=[];for await(const data of req) chunks.push(data);
   const body=JSON.parse(Buffer.concat(chunks).toString());
   seen.push({path:req.url,auth:req.headers.authorization,body});
   if(code!==200) {
     res.writeHead(code,{location:"/leak","retry-after":"14"});
     return res.end(fixtureKey);
   }
   const usage={prompt_tokens:4,completion_tokens:7};
   const call={type:"function",id:"c-01",function:{name:"lookup",arguments:'{"k":1}'}};
   if(!body.stream) {
     res.setHeader("content-type","application/json");
     return res.end(JSON.stringify({usage,choices:[{finish_reason:"tool_calls",message:{role:"assistant",content:"你好",tool_calls:[call]}}]}));
   }
   res.writeHead(200,{"content-type":"text/event-stream"});
   const out=(delta,finish_reason=null)=>"data: "+JSON.stringify({choices:[{delta,finish_reason}]})+"\r\n\r\n";
   const s=out({content:"你"})+out({content:"好"})+
     out({tool_calls:[{index:0,...call,function:{name:fn.name,arguments:'{"k":'}}]})+
     out({tool_calls:[{index:0,function:{arguments:"1}"}}]},"tool_calls")+
     "data: "+JSON.stringify({usage,choices:[]})+"\n\ndata: [DONE]\n\n";
   const bytes=Buffer.from(s);const ix=bytes.indexOf("你")+1;
   res.write(bytes.subarray(0,ix));setImmediate(()=>res.end(bytes.subarray(ix)));
 });
 await new Promise(r=>srv.listen(0,"127.0.0.1",r));
 const model={id:"x",modelName:"fixed-model",channelId:"ch",baseUrl:"http://127.0.0.1:"+srv.address().port+"/v1",apiKey:fixtureKey};
 const gate=await openGateway(model,{isCurrent:()=>current,timeoutMs:4000});
 t.after(async()=>{await gate.close();srv.closeAllConnections();await new Promise(r=>srv.close(r));});
 return {seen,model,gate,error:n=>code=n,revoke:()=>current=false};
}
async function post(gate,path,body,headers={authorization:"Bearer "+gate.token}) {
 return fetch(gate.origin+path,{method:"POST",body:JSON.stringify(body),headers:{"content-type":"application/json",...headers},signal:AbortSignal.timeout(4000)});
}
for(const [kind,[path,body,expect,last]] of Object.entries(requests)) {
 for(const stream of [false,true]) test(kind+" "+(stream?"SSE":"JSON")+" text, tools, auth isolation",async t=>{
   const {gate,seen}=await setup(t);
   const route=stream?path.replace(":generateContent",":streamGenerateContent?alt=sse"):path;
   const headers=kind==="messages"?{"x-api-key":gate.token}:kind==="gemini"?{"x-goog-api-key":gate.token}:undefined;
   const out=await post(gate,route,{...body,stream,model:"not-an-upstream",baseUrl:"https://example.invalid/ignored"},headers);
   const text=await out.text();
   assert.equal(out.status,200,text);
   assert.match(text,expect);assert.match(text,/lookup/);assert.match(text,/你/);assert.match(text,/好/);
   if(stream) assert.match(text,last); else JSON.parse(text);
   assert(!text.includes(fixtureKey));assert.equal(seen.length,1);
   const one=seen[0];assert.equal(one.path,"/v1/chat/completions");
   assert.equal(one.auth,"Bearer "+fixtureKey);
   assert.equal(one.body.model,"fixed-model");
   assert.equal(one.body.tools[0].function.name,fn.name);
   assert(!JSON.stringify(one).includes(gate.token));assert.equal(gate.handled,1);
 });
}
test("deny non-loopback authorizations, invalid body, disabled target and provider redirects",async t=>{
 const {gate,seen,error,revoke}=await setup(t);
 const [path,b]=requests.chat;
 assert.equal((await post(gate,path,b,{})).status,401);
 assert.equal((await post(gate,path,b,{authorization:"Bearer "+gate.token,origin:"https://example.invalid"})).status,403);
 assert.equal((await post(gate,path,{})).status,400);
 assert.equal((await post(gate,"/v1/responses",{input:"x",previous_response_id:"1"})).status,400);
 assert.equal(seen.length,0);
 for(const code of [302,401,429,503]){
   error(code); const r=await post(gate,path,b);
   assert.equal(r.status,code===302?502:code);
   assert.equal(r.headers.get("retry-after"),"14");assert(!(await r.text()).includes(fixtureKey));
 }
 revoke();assert.equal((await post(gate,path,b)).status,403);assert.equal(seen.length,4);
 for(const baseUrl of ["file:///x","http://example.invalid","https://a:p@host/v1","http://169.254.169.254/","https://host/v1?secret=1"])
   assert(!mayUseChannel({baseUrl}));
 assert(!mayUseChannel({enabled:false,baseUrl:"https://example.invalid"}));
});
test("tool responses preserve IDs and previous turns in every translated contract",()=>{
 for(const [kind,body] of [
   ["messages",{messages:[{role:"assistant",content:[{type:"tool_use",id:"one",name:"read",input:{a:1}}]},
     {role:"user",content:[{type:"tool_result",tool_use_id:"one",content:"ok"}]}]}],
   ["responses",{input:[{type:"function_call",call_id:"one",name:"read",arguments:'{"a":1}'},
     {type:"function_call_output",call_id:"one",output:"ok"}]}],
   ["gemini",{contents:[{role:"model",parts:[{functionCall:{id:"one",name:"read",args:{a:1}}}]},
     {role:"user",parts:[{functionResponse:{name:"read",response:{ok:true}}}]}]}]
 ]){
   const {messages}=toChat(kind,body,"fixed",false);
   assert.equal(messages[0].tool_calls[0].id,"one");assert.equal(messages[1].tool_call_id,"one");
 }
});
for(const engine of ["codex","claude-code","opencode","codebuddy"]) test("child-only "+engine+" uses a real gateway without exposing credentials",async t=>{
 const {model:base,seen}=await setup(t);
 const model={...base,engine,mounted:true,id:"via:"+engine+":x"};
 const channel={id:model.channelId};
 const store={settings:{channels:[channel]},getModelById:()=>model};
 const opts={role:"hephaestus",model}; const job={status:"running"};
 let shutdown=false;
 const original={...process.env};
 const result=await runMounted(job,store,opts,(_,s,overlay)=>({
   async runTurn(input){
     assert(!JSON.stringify(input).includes(fixtureKey));assert(mountedEngine(job));
     const {env,args}=overlay;
     let origin,token;
     if(engine==="opencode"){
       const c=JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.astand.options;
       origin=c.baseURL.slice(0,-3);token=c.apiKey;
     } else if(engine==="codex"){
       origin=JSON.parse(args.find(a=>a.includes("base_url=")).split("=")[1]).slice(0,-3);token=env.ASTAND_GATEWAY_TOKEN;
     } else {
       origin=env.ANTHROPIC_BASE_URL||env.CODEBUDDY_BASE_URL;token=env.ANTHROPIC_API_KEY||env.CODEBUDDY_API_KEY;
     }
     const [path,body]=engine==="codebuddy"?["/chat/completions",requests.chat[1]]:requests[engine==="codex"?"responses":engine==="opencode"?"chat":"messages"];
     const answer=await post({origin,token},path,body);assert.equal(answer.status,200);await answer.json();
     return {text:"OK",quotaUsage:{no:true}};
   },shutdown(){shutdown=true;}
 }));
 assert.equal(result.text,"OK");assert(!result.quotaUsage);assert.equal(seen.length,1);
 assert.equal(mountedEngine(job),undefined);assert.deepEqual({...process.env},original);
 channel.enabled=false;
 await assert.rejects(runMounted(job,store,opts),/changed or stopped/);
});
test("no speculative overlay for Doubao, CodeBuddy roles equal, unused gateway cannot report success",async t=>{
 const {model:base}=await setup(t);
 assert.throws(()=>launchOverlay("doubao","demo",{}));
 const model={...base,engine:"codebuddy",mounted:true};
 const store={settings:{channels:[{id:"ch"}]},getModelById:()=>model};
  await assert.rejects(runMounted({status:"running"},store,{role:"oracle",model},()=>({runTurn:()=>({text:"not via gateway"})})),/GATEWAY_UNUSED/);
 await assert.rejects(runMounted({status:"running"},store,{role:"hephaestus",model},()=>({runTurn:()=>({text:"not via gateway"})})),/GATEWAY_UNUSED/);
});
