import { getCliManifest } from "../../core/cli-catalog/manifest.mjs";
import { isLocalResourceOrHostFault } from "../../core/error-classify.mjs";
import { MOUNTS } from "../../core/store/routing-policy.mjs";
import { CodexEngine } from "../codex.mjs";
import { ClaudeCodeEngine } from "../claude-code.mjs";
import { UniversalAcpEngine } from "../universal-acp.mjs";
import { openGateway } from "./local.mjs";

const running=new WeakMap();
export function mountedEngine(job) { return running.get(job); }

// Child-scoped only. Only an ephemeral loopback ticket reaches the child (never the provider credential).
export function launchOverlay(engine, modelName, {origin,token}) {
  if(!/^[\w./:@+-][\w./:@+-]{0,190}$/.test(modelName) || modelName.startsWith("-") ||
     ["constructor","prototype","__proto__"].includes(modelName)) throw new Error("Unsupported remote model identifier");
  const env={NO_PROXY:"127.0.0.1,localhost,::1",no_proxy:"127.0.0.1,localhost,::1"};
  const args=[];
  let selected=modelName;
  switch(engine) {
    case "codex":
      env.ASTAND_GATEWAY_TOKEN=token;
      for (const flag of ['model_provider="astand"','model_providers.astand.name="A.stand"',
        'model_providers.astand.base_url="'+origin+'/v1"','model_providers.astand.env_key="ASTAND_GATEWAY_TOKEN"',
        'model_providers.astand.wire_api="responses"','model_providers.astand.requires_openai_auth=false',
        'model_providers.astand.supports_websockets=false']) args.push("-c",flag);
      break;
    case "claude-code":
      Object.assign(env,{ANTHROPIC_BASE_URL:origin,ANTHROPIC_API_KEY:token,ANTHROPIC_AUTH_TOKEN:"",
        CLAUDE_CODE_USE_BEDROCK:"0",CLAUDE_CODE_USE_VERTEX:"0",CLAUDE_CODE_USE_FOUNDRY:"0",
        ANTHROPIC_MODEL:modelName,ANTHROPIC_DEFAULT_HAIKU_MODEL:modelName,ANTHROPIC_DEFAULT_SONNET_MODEL:modelName,
        ANTHROPIC_DEFAULT_OPUS_MODEL:modelName,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1"});
      break;
    case "codebuddy":
      Object.assign(env,{ CODEBUDDY_AUTH_TOKEN:"", CODEBUDDY_API_KEY:token, CODEBUDDY_BASE_URL:origin,
        CODEBUDDY_MODEL:modelName, CODEBUDDY_SMALL_FAST_MODEL:modelName });
      break;
    case "opencode":
      selected="astand/"+modelName;
      env.OPENCODE_CONFIG_CONTENT=JSON.stringify({model:selected,small_model:selected,enabled_providers:["astand"],
        provider:{astand:{npm:"@ai-sdk/openai-compatible",name:"A.stand",
          options:{baseURL:origin+"/v1",apiKey:token},models:{[modelName]:{name:modelName}}}}});
      break;
    default: throw new Error("This CLI has no supported API mount.");
  }
  return {env,args,selected};
}

function factory(engine,store,overlay) {
  switch(engine) {
    case "codex":return new CodexEngine(()=>store.settings.codexKeepOfficePlugins,{dataDir:store.dataDir,apiMount:overlay});
    case "claude-code":return new ClaudeCodeEngine();
    case "codebuddy":return new ClaudeCodeEngine({mountedBuddy:true});
    default:return new UniversalAcpEngine(getCliManifest(engine));
  }
}

// A separate process for API work, never an account/session from a pooled native CLI.
export async function runMounted(job,store,opts,make=factory) {
  const model=opts.model;
  if(!model.mounted || !MOUNTS.includes(model.engine))
    throw new Error("[MOUNT_UNAVAILABLE] Unsupported API mount.");
  const isCurrent=()=>{
    const fresh=store.getModelById(model.id);
    const channel=store.settings.channels.find(c=>c.id===model.channelId);
    return job.status==="running" && !job.interruptRequested && channel && channel.enabled!==false &&
      fresh?.mounted && fresh.channelId===model.channelId && fresh.baseUrl===model.baseUrl &&
      fresh.apiKey===model.apiKey && fresh.modelName===model.modelName;
  };
  if(!isCurrent()) throw new Error("The selected channel has changed or stopped.");
  const gate=await openGateway(model,{isCurrent});
  let adapter;
  try {
    const overlay=launchOverlay(model.engine,model.modelName,gate);
    if(!isCurrent()) throw new Error("The selected channel has changed or stopped.");
    adapter=make(model.engine, store,overlay);
    running.set(job,adapter);
    const {apiKey,baseUrl,...publicModel}=model;
    const sanitize=s=>typeof s==="string" ? s.replaceAll(gate.token,"[ticket]") : s;
    const result=await adapter.runTurn({...opts,model:{...publicModel,modelName:overlay.selected},
      launchOverlay:{env:overlay.env},onActivity:event=>opts.onActivity?.({...event,summary:sanitize(event.summary),detail:sanitize(event.detail)})});
    if(!gate.handled && !result.interrupted) throw new Error("[GATEWAY_UNUSED] CLI 未使用指定的本机 API 入口，未确认为成功。");
    return {...result,quotaUsage:undefined,text:sanitize(result.text),resolvedModel:model.modelName};
  } catch(error) {
    if(error?.guardHeld) throw Object.assign(new Error("Gateway subprocess did not exit cleanly"),{guardHeld:true});
    // Local resource / memory pressure faults must keep their `code` so the orchestrator never
    // mistakes them for a model/channel failure (no cooldown, no circuit breaker).
    if(isLocalResourceOrHostFault(error)) throw error;
    throw new Error("API 挂载未完成（"+model.engine+"），请核对渠道、模型与 CLI 支持。未回退至订阅。");
  } finally {
    running.delete(job);
    await gate.close();
    const closed=await adapter?.shutdown?.();
    if(closed?.verified===false) throw Object.assign(new Error("Gateway subprocess teardown unverified"),{guardHeld:true});
  }
}
