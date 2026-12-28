// Stateless adapters. Channel credentials and the actual upstream model never come from the request.
export function invalid(message = "Unsupported inference payload") { throw Object.assign(new Error(message),{status:400}); }
function decode(value) { try { return JSON.parse(value || "{}"); } catch { invalid("Invalid function arguments"); } }
function asText(v) {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(x => {
    if (typeof x?.text !== "string") invalid();
    return x.text;
  }).join("");
  invalid();
}
function tool(id,name,args) {
  if (!id || !name) invalid();
  return { id,type:"function",function:{name,arguments:typeof args === "string" ? args : JSON.stringify(args ?? {})} };
}
function definition(t) {
  if (!t?.name) invalid();
  return {type:"function",function:{name:t.name,description:t.description,parameters:t.input_schema || t.parameters || {type:"object",properties:{}}}};
}
function anthMessages(body) {
  const messages = [];
  if(body.system) messages.push({role:"system",content:asText(body.system)});
  for (const msg of body.messages || []) {
    const parts = typeof msg.content === "string" ? [{type:"text",text:msg.content}] : msg.content;
    const texts = [], calls = [];
    for (const p of parts) {
      if(p.type === "text") texts.push(p.text);
      else if(p.type === "tool_use") calls.push(tool(p.id,p.name,p.input));
      else if(p.type === "tool_result") messages.push({role:"tool",tool_call_id:p.tool_use_id,content:asText(p.content)});
      else if(p.type !== "thinking" && p.type !== "redacted_thinking") invalid();
    }
    if(texts.length || calls.length) messages.push({role:msg.role,content:texts.join(""),...(calls.length && {tool_calls:calls})});
  }
  return messages;
}
function gemMessages(body) {
  const messages = [];
  if(body.systemInstruction?.parts) messages.push({role:"system",content:asText(body.systemInstruction.parts)});
  const ids = new Map();
  for(const item of body.contents || []) {
    const texts = [], calls = [];
    for(const p of item.parts || []) {
      if(p.functionCall) {
        const f=p.functionCall, id=f.id || "call_"+(messages.length)+"_"+calls.length;
        ids.set(f.name,id); calls.push(tool(id,f.name,f.args));
      } else if(p.functionResponse) {
        const f=p.functionResponse;
        const id=f.id || ids.get(f.name);
        if (!id) invalid();
        messages.push({role:"tool",tool_call_id:id,content:JSON.stringify(f.response)});
      } else if(typeof p.text === "string") texts.push(p.text);
      else invalid();
    }
    if(texts.length || calls.length) messages.push({role:item.role==="model"?"assistant":"user",content:texts.join(""),...(calls.length && {tool_calls:calls})});
  }
  return messages;
}
function responsesMessages(body) {
  if (body.previous_response_id) invalid("Send full input history; this gateway is stateless");
  const messages = [];
  if(body.instructions) messages.push({role:"system",content:asText(body.instructions)});
  if(typeof body.input === "string") messages.push({role:"user",content:body.input});
  else for (const m of body.input || []) {
    if(m.type === "function_call_output") messages.push({role:"tool",tool_call_id:m.call_id,content:asText(m.output)});
    else if(m.type === "function_call") {
      const call=tool(m.call_id,m.name,m.arguments);
      if(messages.at(-1)?.tool_calls) messages.at(-1).tool_calls.push(call);
      else messages.push({role:"assistant",content:"",tool_calls:[call]});
    } else if(m.role) messages.push({role:m.role==="developer"?"system":m.role,content:asText(m.content)});
    else if(m.type!=="reasoning") invalid();
  }
  return messages;
}
export function toChat(kind, b, model, stream) {
  if (!b || typeof b !== "object" || Array.isArray(b)) invalid();
  let messages,tools,choice=b.tool_choice;
  if(kind==="messages") {
    messages=anthMessages(b); tools=b.tools?.map(definition);
    if(choice) choice=choice.type==="tool"?{type:"function",function:{name:choice.name}}:choice.type==="any"?"required":choice.type;
  } else if(kind==="gemini") {
    messages=gemMessages(b); tools=b.tools?.flatMap(t=>(t.functionDeclarations || invalid()).map(definition));
  } else if(kind==="responses") {
    messages=responsesMessages(b);
    // Chat Completions has no hosted search/namespace executor. Never advertise those
    // as ordinary callable functions. Reject a forced unsupported tool, not all Codex turns.
    tools=b.tools?.filter(t=>t?.type==="function").map(definition);
    if ((choice==="required" && !tools?.length) || (choice?.type && choice.type!=="function") ||
        (choice?.name && !tools?.some(t=>t.function.name===choice.name))) invalid();
    if (!tools?.length) choice=undefined;
    if(choice?.name) choice={type:"function",function:{name:choice.name}};
  } else {messages=b.messages;tools=b.tools;}
  if (!Array.isArray(messages) || !messages.length || b.n>1 || b.generationConfig?.candidateCount>1) invalid();
  const opt=b.generationConfig || b;
  return { model,messages,stream,temperature:opt.temperature,top_p:opt.top_p ?? opt.topP,
    stop:opt.stop ?? opt.stop_sequences ?? opt.stopSequences,
    max_tokens:opt.max_tokens ?? opt.max_completion_tokens ?? opt.max_output_tokens ?? opt.maxOutputTokens,
    tools:tools?.length ? tools : undefined,tool_choice:choice,parallel_tool_calls:b.parallel_tool_calls,
    response_format:b.response_format, ...(stream && { stream_options:{include_usage:true} }) };
}
export function fromChat(kind, data, model, id) {
  const c=data.choices?.[0];
  if(!c?.message) throw new Error("Malformed upstream response");
  const text=c.message.content || "", calls=c.message.tool_calls || [];
  const input=data.usage?.prompt_tokens || 0, output=data.usage?.completion_tokens || 0;
  const usage={input_tokens:input,output_tokens:output};
  if(kind==="chat") return {...data,model};
  if(kind==="messages") return {id,type:"message",role:"assistant",model,
    content:[...(text?[{type:"text",text}]:[]),...calls.map(t=>({type:"tool_use",id:t.id,name:t.function.name,input:decode(t.function.arguments)}))],
    stop_reason:calls.length?"tool_use":c.finish_reason==="length"?"max_tokens":"end_turn",stop_sequence:null,usage};
  if(kind==="gemini") return {candidates:[{index:0,content:{role:"model",parts:[
    ...(text?[{text}]:[]),...calls.map(t=>({functionCall:{id:t.id,name:t.function.name,args:decode(t.function.arguments)}}))]},
    finishReason:c.finish_reason==="length"?"MAX_TOKENS":"STOP"}],
    usageMetadata:{promptTokenCount:input,candidatesTokenCount:output,totalTokenCount:input+output}};
  return {id,object:"response",created_at:Math.floor(Date.now()/1000),model,status:c.finish_reason==="length"?"incomplete":"completed",
    output:[...(text?[{type:"message",role:"assistant",id:"msg_"+id,status:"completed",content:[{type:"output_text",text,annotations:[]}]}]:[]),
      ...calls.map(t=>({type:"function_call",id:"fc_"+t.id,call_id:t.id,name:t.function.name,arguments:t.function.arguments,status:"completed"}))],
    usage:{...usage,total_tokens:input+output}};
}
