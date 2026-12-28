import http from "node:http";
import crypto from "node:crypto";
import { mayUseChannel } from "../../core/store/routing-policy.mjs";
import { toChat,fromChat,invalid } from "./translate.mjs";
import { relayStream } from "./streams.mjs";

const hash=s=>crypto.createHash("sha256").update(String(s)).digest();
// CodeBuddy -p appends /chat/completions to the origin for OpenAI-format model IDs.
const modes=new Map([["/chat/completions","chat"],["/v1/chat/completions","chat"],["/v1/responses","responses"],["/v1/messages","messages"]]);
const MAX=16*1024*1024;
async function jsonBody(input, status) {
  const parts=[]; let n=0;
  for await(const b of input) {
    if ((n+=b.length)>MAX) throw Object.assign(new Error("Body limit"),{status});
    parts.push(b);
  }
  try { return JSON.parse(Buffer.concat(parts).toString()); }
  catch {throw Object.assign(new Error("Not JSON"),{status});}
}
function json(res,code,body) {
  res.writeHead(code,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
  res.end(JSON.stringify(body));
}
function failure(res,code,kind) {
  // Do not echo upstream text (including traces, secrets or tool arguments) to a CLI or log.
  if(res.destroyed) return;
  if(res.headersSent) return res.destroy();
  const type=code===429?"rate_limit_error":code===401||code===403?"authentication_error":
    code>=500?"api_error":"invalid_request_error";
  const message="A.stand gateway HTTP "+code;
  if(kind==="gemini") return json(res,code,{error:{code,message,status:type}});
  json(res,code,{...(kind==="messages"&&{type:"error"}),error:{type,message}});
}

// A capability has exactly one configured target and expires at turn completion.
// Never accept a base URL, provider auth, redirects, tool endpoints or mutable settings from the CLI.
export async function openGateway(model, {isCurrent=()=>true, timeoutMs=180000}={}) {
  if(!mayUseChannel(model) || !model.modelName || !model.channelId || /[\r\n]/.test(model.apiKey||""))
    throw new Error("[CHANNEL_UNAVAILABLE] Invalid API channel.");
  const target=new URL(model.baseUrl.replace(/\/+$/,"")+"/chat/completions");
  const token=crypto.randomBytes(32).toString("base64url");
  const tokenDigest=hash(token);
  const lifetime=new AbortController();
  let address, handled=0, inflight=0;
  const server=http.createServer({requestTimeout:30000,headersTimeout:10000,maxHeaderSize:16384},async(req,res)=>{
    let kind;
    const cancel=new AbortController();
    res.once("close",()=>cancel.abort());
    const signal=AbortSignal.any([lifetime.signal,cancel.signal,AbortSignal.timeout(timeoutMs)]);
    if(++inflight>6) {inflight--;return failure(res,429);}
    try {
      if(req.headers.host!==address || req.headers.origin || req.headers["sec-fetch-site"] ||
         !req.url.startsWith("/") || req.url.startsWith("//")) return failure(res,403);
      const u=new URL(req.url,"http://"+address);
      const gem=/^\/v1(?:beta)?\/models\/[^/]+:(streamGenerateContent|generateContent)$/.exec(u.pathname);
      kind=gem?"gemini":modes.get(u.pathname);
      const auth=(req.headers.authorization||"").replace(/^Bearer /i,"")||req.headers["x-api-key"]||
        req.headers["x-goog-api-key"]||(gem&&u.searchParams.get("key"))||"";
      if(!crypto.timingSafeEqual(tokenDigest,hash(auth))) return failure(res,401,kind);
      if(!isCurrent()) return failure(res,403,kind);
      if(req.method==="GET" && u.pathname==="/v1/models")
        return json(res,200,{object:"list",data:[{id:model.modelName,object:"model",owned_by:"local"}]});
      if(!kind || req.method!=="POST") return failure(res,404,kind);
      if(!/^application\/json(?:;|$)/i.test(req.headers["content-type"]||"")) return failure(res,415,kind);
      const b=await jsonBody(req,400);
      if (!b || typeof b!=="object") invalid();
      const stream=gem ? gem[1]==="streamGenerateContent":b.stream===true;
      let payload;
      try { payload=toChat(kind,b,model.modelName,stream); } catch {return failure(res,400,kind);}
      if(!isCurrent()) return failure(res,403,kind);
      const headers={"content-type":"application/json","accept":stream?"text/event-stream":"application/json"};
      if(model.apiKey) headers.authorization="Bearer "+model.apiKey;
      const upstream=await fetch(target,{signal,method:"POST",redirect:"manual",body:JSON.stringify(payload),headers});
      if(!upstream.ok) {
        await upstream.body?.cancel();
        if(/^\d{1,6}$/.test(upstream.headers.get("retry-after")||"")) res.setHeader("Retry-After",upstream.headers.get("retry-after"));
        return failure(res,upstream.status>=400?upstream.status:502,kind);
      }
      handled++;
      const id="gw_"+crypto.randomBytes(10).toString("hex");
      if(stream) await relayStream(res,upstream,kind,model.modelName,id,signal);
      else json(res,200,fromChat(kind,await jsonBody(upstream.body,502),model.modelName,id));
    } catch(e) {failure(res,signal.aborted?504:(e?.status===400?400:502),kind);}
    finally {inflight--;}
  });
  server.maxConnections=12;
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  address="127.0.0.1:"+server.address().port;
  return {origin:"http://"+address,token,get handled(){return handled;},close:async()=>{
    lifetime.abort(); server.closeAllConnections();
    await new Promise(r=>server.close(r));
  }};
}
