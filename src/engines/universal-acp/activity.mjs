import { acpStatusActivity, outputPreview } from "../acp-base/output.mjs";

export function oneLine(text, max = 140) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
export function nonEmptyDetail(val) {
  if (val == null) return "";
  if (typeof val === "string") return val.trim().slice(0, 2000);
  if (Array.isArray(val)) return val.length ? JSON.stringify(val).slice(0, 2000) : "";
  if (typeof val === "object") return Object.keys(val).length ? JSON.stringify(val).slice(0, 2000) : "";
  return String(val).slice(0, 2000);
}
function blockText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(blockText).join("");
  if (value && typeof value === "object") {
    for (const key of ["text", "content", "value", "message"]) {
      if (Object.hasOwn(value, key)) {
        const nested = blockText(value[key]);
        if (nested) return nested;
      }
    }
  }
  return "";
}

/**
 * Extract the visible text of a chunk update.
 *
 * Only CodeBuddy may use the widened shapes (a complete `agent_message`, or an array of content
 * blocks). Every other engine keeps the original `update.content?.text` contract, so OpenCode
 * and the rest cannot observe a new output shape.
 */
export function updateText(update = {}, { widened = false } = {}) {
  if (!widened) {
    const text = update?.content?.text;
    return typeof text === "string" ? text : "";
  }
  for (const key of ["content", "text", "message"]) {
    if (Object.hasOwn(update, key)) {
      const text = blockText(update[key]);
      if (text) return text;
    }
  }
  return "";
}

/**
 * Build the per-turn `session/update` listener. `stream` is the shared turn sink
 * (`{ text, finalText, rawUsage, contextWindow, contextUsed }`) the caller reads after the
 * `session/prompt` RPC settles; per-turn emit throttles and tool/thought buffers
 * stay private to this closure.
 */
export function createTurnStreamListener({ engineId, startedAt, actions, stream, onActivity, armIdle, failTimeout }) {
  const toolMeta = new Map(); // toolCallId -> { title, kind }
  const thoughtBuffers = new Map(); // messageId -> accumulated text
  let lastEmit = 0;
  let lastThoughtEmit = 0;
  const visibleText = () => stream.finalText || stream.text;

  const publish = (status) => {
    const text = visibleText();
    if (!text) return;
    const summary = oneLine(text.slice(-240));
    onActivity?.({ id: "msg_" + startedAt, type: "output", kind: "output", title: summary, status, summary, ...outputPreview(text) });
  };
  const listener = (msg) => {
    if (msg.method === "__exit__") return failTimeout(new Error(`[${engineId}] ACP process exited mid-turn`));
    if (msg.method !== "session/update") return;
    const update = msg.params?.update || {};
    armIdle();
    // #45 fix-1: the complete-answer branch is CodeBuddy-only. Other engines (OpenCode included)
    // keep the original chunk-only behaviour, so their output shape cannot change here.
    const codeBuddy = engineId === "codebuddy";
    const completeAnswer = update.sessionUpdate === "agent_message" && codeBuddy;
    if (update.sessionUpdate === "agent_message_chunk" || completeAnswer) {
      const chunk = updateText(update, { widened: codeBuddy });
      if (!chunk) {
        onActivity?.({ type: "touch" });
        return;
      }
      if (completeAnswer) {
        // CodeBuddy exposes its complete visible answer only as one `agent_message`. Several
        // complete messages are appended, so a follow-up message never drops an earlier answer.
        stream.finalText = stream.finalText ? `${stream.finalText}\n${chunk}` : chunk;
      } else {
        stream.text += chunk;
      }
      if (Date.now() - lastEmit >= 700) {
        lastEmit = Date.now();
        publish("running");
      } else onActivity?.({ type: "touch" });
    } else if (update.sessionUpdate === "agent_thought_chunk") {
      const chunk = String(update.content?.text || "");
      if (chunk) {
        const mid = update.messageId || `thought_${startedAt}`;
        const prev = thoughtBuffers.get(mid);
        const preview = outputPreview((prev?.detail || "") + chunk, (prev?.outputChars || 0) + chunk.length);
        if (thoughtBuffers.size >= 32 && !prev) thoughtBuffers.delete(thoughtBuffers.keys().next().value);
        thoughtBuffers.set(mid, preview);
        const now = Date.now();
        if (now - lastThoughtEmit >= 700) {
          lastThoughtEmit = now;
          onActivity?.({ id: `thought_${mid}`, type: "thought", kind: "thought", title: "", status: "running", summary: `思考: ${oneLine(preview.detail.slice(-240), 120)}`, ...preview });
        }
      }
    } else if (update.sessionUpdate === "tool_call") {
      const callId = update.toolCallId || update.callId || update.id || `tool_${startedAt}_${toolMeta.size}`;
      const title = String(update.title || update.name || "").trim() || "tool call";
      const kind = update.kind || "cmd";
      toolMeta.set(callId, { title, kind });
      actions.push(title);
      onActivity?.({ id: callId, type: "cmd_start", kind, title, status: "running", summary: title, detail: nonEmptyDetail(update.rawInput) });
    } else if (update.sessionUpdate === "tool_call_update" && ["completed", "failed"].includes(String(update.status || ""))) {
      const failed = update.status === "failed";
      const callId = update.toolCallId || update.callId || update.id || `tool_${startedAt}`;
      const prev = toolMeta.get(callId);
      if (!prev) actions.push(update.title || "tool call");
      const title = String(update.title || update.name || prev?.title || "tool call").trim() || "tool call";
      const kind = update.kind || prev?.kind || "cmd";
      onActivity?.({ id: callId, type: failed ? "cmd_err" : "cmd_done", kind, title, status: failed ? "error" : "done", summary: `${failed ? "✗" : "✓"} ${title}`, detail: nonEmptyDetail(update.rawOutput ?? update.content) });
    } else if (update.sessionUpdate === "usage_update") {
      if (typeof update.size === "number") stream.contextWindow = update.size;
      if (typeof update.used === "number") stream.contextUsed = update.used;
    } else {
      const id = "status_" + startedAt + "_" + String(update.sessionUpdate || "unknown").slice(0, 64);
      const event = acpStatusActivity(update, id);
      if (event) onActivity?.(event);
    }
    if (update.usage || msg.params?.usage) stream.rawUsage = { ...(stream.rawUsage || {}), ...(update.usage || msg.params.usage) };
  };
  listener.finish = () => publish("done");
  return listener;
}
