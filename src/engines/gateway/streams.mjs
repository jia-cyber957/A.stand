import { fromChat } from "./translate.mjs";
import { once } from "node:events";

async function* frames(body) {
  const decoder=new TextDecoder();
  let carry="", total=0;
  for await(const chunk of body) {
    total+=chunk.byteLength;
    if(total>24*1024*1024) throw new Error("Inference output limit");
    carry+=decoder.decode(chunk,{stream:true});
    const events=carry.split(/\r?\n\r?\n/);
    carry=events.pop();
    for (const event of events) {
      const data=event.split(/\r?\n/).filter(l=>l.startsWith("data:")).map(l=>l.slice(5).trim()).join("\n");
      if (data==="[DONE]") return;
      if (data) yield JSON.parse(data);
    }
  }
  if(carry.trim() && carry.trim()!=="data: [DONE]") throw new Error("Interrupted event");
}

// Stream text incrementally. Assemble fragmented tool arguments only before sending a tool block.
export async function relayStream(out, upstream, kind, model, id, signal) {
  let sequence=0;
  out.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-store","X-Accel-Buffering":"no"});
  const event=async(data,type="")=>{
    const frame=type ? {type,...data,...(kind==="responses" && {sequence_number:sequence++})} : data;
    if(!out.write((type?"event: "+type+"\n":"")+"data: "+(typeof frame==="string"?frame:JSON.stringify(frame))+"\n\n"))
      await once(out,"drain",{signal});
  };
  const calls=new Map();
  let text="", finish="", usage={};
  const msgId="msg_"+id;
  const base={id,object:"response",created_at:Math.floor(Date.now()/1000),model,status:"in_progress",output:[]};
  if(kind==="messages") await event({message:{type:"message",role:"assistant",id,model,content:[],stop_reason:null,stop_sequence:null,
    usage:{input_tokens:0,output_tokens:0}}},"message_start");
  if(kind==="responses") {
    await event({response:base},"response.created");
    await event({response:base},"response.in_progress");
  }
  for await(const part of frames(upstream.body)) {
    if(part.error) throw new Error("Provider error");
    if(part.usage) usage=part.usage;
    if(kind==="chat") await event({...part,model});
    const choice=part.choices?.[0];
    if(!choice) continue;
    if(choice.finish_reason) finish=choice.finish_reason;
    const delta=choice.delta || {};
    for(const t of delta.tool_calls || []) {
      const ix=t.index ?? 0;
      if (!calls.has(ix)) calls.set(ix,{type:"function",id:t.id || "call_"+ix,function:{name:"",arguments:""}});
      const call=calls.get(ix);
      if(t.id) call.id=t.id;
      call.function.name+=t.function?.name || "";
      call.function.arguments+=t.function?.arguments || "";
    }
    const value=delta.content;
    if(!value) continue;
    if(kind==="messages") {
      if(!text) await event({index:0,content_block:{type:"text",text:""}},"content_block_start");
      await event({index:0,delta:{type:"text_delta",text:value}},"content_block_delta");
    }
    if(kind==="gemini") await event({candidates:[{index:0,content:{role:"model",parts:[{text:value}]}}]});
    if(kind==="responses") {
      if(!text) {
        await event({output_index:0,item:{id:msgId,type:"message",role:"assistant",status:"in_progress",content:[]}},"response.output_item.added");
        await event({item_id:msgId,output_index:0,content_index:0,part:{type:"output_text",text:"",annotations:[]}},"response.content_part.added");
      }
      await event({item_id:msgId,output_index:0,content_index:0,delta:value},"response.output_text.delta");
    }
    text+=value;
  }
  if(!finish) throw new Error("Stream missing finish reason");
  const completion={usage,choices:[{finish_reason:finish,message:{content:text,tool_calls:[...calls.values()]}}]};
  const final=fromChat(kind,completion,model,id);
  if(kind==="chat") await event("[DONE]");
  if(kind==="messages") {
    if(text) await event({index:0},"content_block_stop");
    for(const [index,b] of final.content.entries()) if(b.type==="tool_use"){
      await event({index,content_block:{...b,input:{}}},"content_block_start");
      await event({index,delta:{type:"input_json_delta",partial_json:JSON.stringify(b.input)}},"content_block_delta");
      await event({index},"content_block_stop");
    }
    await event({delta:{stop_reason:final.stop_reason,stop_sequence:null},usage:final.usage},"message_delta");
    await event({},"message_stop");
  }
  if(kind==="gemini") {
    final.candidates[0].content.parts=final.candidates[0].content.parts.filter(p=>p.functionCall);
    await event(final);
  }
  if(kind==="responses") {
    for(const [output_index,item] of final.output.entries()) {
      const ref={output_index,item_id:item.id};
      if(item.type==="message") {
        await event({...ref,content_index:0,text},"response.output_text.done");
        await event({...ref,content_index:0,part:item.content[0]},"response.content_part.done");
      } else {
        await event({output_index,item:{...item,arguments:"",status:"in_progress"}},"response.output_item.added");
        await event({...ref,delta:item.arguments},"response.function_call_arguments.delta");
        await event({...ref,arguments:item.arguments},"response.function_call_arguments.done");
      }
      await event({output_index,item},"response.output_item.done");
    }
    await event({response:final},"response."+final.status);
  }
  out.end();
}
