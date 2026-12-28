import { acpStatusActivity, outputPreview } from "../acp-base/output.mjs";
import { proseTitle } from "../base.mjs";
import { sanitizeConstrainedLangOutput } from "./fs-utils.mjs";
import { isPromptProgressUpdate } from "./prompt-deadline.mjs";
import { parseToolActivity, stripShellPreamble } from "./tool-activity.mjs";
import { oneLine } from "./tool-summary.mjs";

const THOUGHT_EMIT_MS = 1500;
const MAX_THOUGHT_TAIL = 140;
const MAX_RESULT_TAIL = 120;

/**
 * Per-turn streaming state: message/thought/tool-call aggregation plus the
 * `session/update` listener that drives the live timeline.
 *
 * `sink.rawUsage` is the shared usage accumulator the caller reads after the
 * prompt RPC settles; `getDeadline()` exposes the turn's progress deadline so real
 * updates can renew it (it is created after the listener is registered).
 */
export function createTurnStream({ onActivity, startedAtMs, getDeadline }) {
  const messages = new Map();
  const actions = [];
  const sink = { rawUsage: null };
  let anonymousMessage = 0;
  let currentMessageId = "";
  // X-ray state: streamed reasoning + per-tool-call lifecycle for the live timeline.
  // Every activity carries a stable `id` so the orchestrator can merge in place instead of
  // pushing 30 duplicate rows for one thought / tool call / streamed answer.
  const toolCalls = new Map(); // toolCallId -> { kind, title, meta, added, removed, summary, detail, startedAt }
  const thought = { open: false, id: "", full: "", startedAt: 0, emitAt: 0, outputChars: 0, seq: 0 };
  // Anchor timestamp for measuring real thinking duration even when dsh flushes a thought block in one burst.
  let stepAnchorAt = startedAtMs;
  const msgKey = String(startedAtMs);

  // 400ms+ -> at least 1s; otherwise a 1-decimal value (0.3s) or an exact integer (12.0 -> 12).
  const formatDuration = (ms) => {
    const sec = Math.max(0, ms) / 1000;
    if (ms >= 400) return Math.max(1, Math.round(sec));
    return Number(sec.toFixed(1));
  };

  const tailOf = (text) => oneLine(text.slice(-MAX_THOUGHT_TAIL * 2), MAX_THOUGHT_TAIL);

  const emitThought = () => {
    if (!thought.open || !thought.full.trim()) return;
    const durationSec = formatDuration(Date.now() - thought.startedAt);
    thought.emitAt = Date.now();
    onActivity?.({
      id: thought.id,
      type: "thought",
      kind: "thought",
      title: "",
      status: "running",
      durationSec,
      summary: `思考: ${tailOf(thought.full) || "…"}`,
      ...outputPreview(thought.full, thought.outputChars),
    });
  };

  // Close the open reasoning block with its exact final duration (idempotent).
  const finalizeThought = () => {
    if (!thought.open) return;
    const now = Date.now();
    const durationSec = formatDuration(Math.max(100, now - thought.startedAt));
    const text = thought.full;
    const id = thought.id;
    thought.open = false;
    thought.id = "";
    thought.full = "";
    stepAnchorAt = now;
    onActivity?.({
      id,
      type: "thought",
      kind: "thought",
      title: "",
      status: "done",
      durationSec,
      summary: `思考 (${durationSec}s): ${tailOf(text) || "…"}`,
      ...outputPreview(text, thought.outputChars),
    });
  };

  const ensureThought = (messageId) => {
    if (thought.open) return;
    const now = Date.now();
    thought.seq += 1;
    thought.open = true;
    thought.id = `thought_${messageId || thought.seq}`;
    thought.full = "";
    // Anchor at the prior step completion (capped at 120s) so burst-flushed reasoning shows real wait time, not 0s.
    thought.startedAt = stepAnchorAt > 0 && now - stepAnchorAt <= 120_000 ? stepAnchorAt : now;
    thought.emitAt = 0;
    thought.outputChars = 0;
  };

  // ACP may omit messageId. Consecutive chunks then belong to the same prose block.
  const emitOutput = (id, status) => {
    const message = messages.get(id);
    if (!message) return;
    const now = Date.now();
    if (status === "running" && now - message.lastPush < 1200) {
      onActivity?.({ type: "touch" });
      return;
    }
    const title = proseTitle(message.text);
    if (!title) return;
    message.lastPush = now;
    onActivity?.({
      id: `msg_${msgKey}_${id}`,
      type: "output",
      kind: "output",
      title,
      status,
      ...outputPreview(message.text),
      summary: title,
    });
  };

  const finishMessage = () => {
    if (currentMessageId) emitOutput(currentMessageId, "done");
    currentMessageId = "";
  };

  const listener = (msg) => {
    if (msg.method !== "session/update") return;
    const update = msg.params?.update || {};
    // Only committed agent progress renews the idle window; config/topology updates and
    // transport keepalives do not.
    if (isPromptProgressUpdate(update)) getDeadline?.()?.touch();
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.text) {
      finalizeThought();
      const id = update.messageId ? `id_${update.messageId}` : currentMessageId || `part_${++anonymousMessage}`;
      if (currentMessageId !== id) finishMessage();
      currentMessageId = id;
      if (!messages.has(id)) messages.set(id, { text: "", lastPush: 0 });
      messages.get(id).text += update.content.text;
      emitOutput(id, "running");
    } else if (update.sessionUpdate === "agent_thought_chunk") {
      finishMessage();
      const text = update.content?.text || "";
      ensureThought(update.messageId);
      if (!text) {
        onActivity?.({ type: "touch" });
        return;
      }
      thought.outputChars += text.length;
      thought.full = outputPreview(thought.full + text).detail;
      if (Date.now() - thought.emitAt >= THOUGHT_EMIT_MS) emitThought();
      else onActivity?.({ type: "touch" });
    } else if (update.sessionUpdate === "tool_call") {
      finalizeThought();
      finishMessage();
      const parsed = parseToolActivity(update.title || update.name || "tool call", update.rawInput);
      if (update.toolCallId) {
        toolCalls.set(update.toolCallId, { ...parsed, startedAt: Date.now() });
      }
      actions.push(parsed.summary);
      onActivity?.({
        id: update.toolCallId || "",
        type: "cmd_start",
        kind: parsed.kind,
        title: parsed.title,
        meta: parsed.meta,
        added: parsed.added,
        removed: parsed.removed,
        status: "running",
        summary: parsed.summary,
        detail: parsed.detail,
      });
    } else if (update.sessionUpdate === "tool_call_update") {
      finalizeThought();
      const tc = update.toolCallId ? toolCalls.get(update.toolCallId) : null;
      const status = String(update.status || "");
      const rawOutput = update.rawOutput;
      const content = Array.isArray(update.content)
        ? update.content.map((c) => c?.content?.text || c?.text || "").filter(Boolean).join("\n")
        : typeof update.content === "string" ? update.content : "";
      const output = content || (typeof rawOutput === "string" ? rawOutput
        : [rawOutput?.stdout, rawOutput?.stderr].filter((value) => typeof value === "string" && value).join("\n"));
      const reportedCode = update.exitCode ?? rawOutput?.exitCode ?? rawOutput?.exit_code ?? update.exit_code;
      const marker = /\[exit\s+code:\s*(-?\d+)\]/gi;
      const codeText = String(reportedCode ?? [...output.matchAll(marker)].at(-1)?.[1] ?? "");
      const exitCode = /^-?\d+$/.test(codeText) ? Number(codeText) : tc?.exitCode ?? null;
      const cleanOutput = stripShellPreamble(output.replace(marker, ""));
      if (["completed", "failed"].includes(status) && !tc) actions.push(update.title || "tool call");
      if (tc) {
        if (cleanOutput) tc.output = cleanOutput;
        tc.exitCode = exitCode;
      }
      const terminal = status === "completed" || status === "failed";
      if (terminal || cleanOutput || exitCode !== null) {
        const rawCaptured = tc?.output || cleanOutput;
        const sanitized = terminal
          ? sanitizeConstrainedLangOutput(rawCaptured, exitCode)
          : { output: rawCaptured, exitCode, falsePositiveCleared: false };
        const effectiveExitCode = sanitized.exitCode;
        const captured = sanitized.output;
        const failed = terminal && (
          (status === "failed" && !sanitized.falsePositiveCleared) ||
          (effectiveExitCode !== null && effectiveExitCode !== 0)
        );
        const durationSec = tc ? Number(((Date.now() - tc.startedAt) / 1000).toFixed(1)) : 0;
        const label = tc?.summary || "tool call";
        const excerpt = oneLine(captured, MAX_RESULT_TAIL);
        onActivity?.({
          id: update.toolCallId || "",
          type: terminal ? (failed ? "cmd_err" : "cmd_done") : "cmd_start",
          kind: tc?.kind || "cmd",
          title: tc?.title || oneLine(label, 76),
          meta: tc?.meta || "",
          added: tc?.added || 0,
          removed: tc?.removed || 0,
          durationSec,
          exitCode: effectiveExitCode,
          status: terminal ? (failed ? "error" : "done") : "running",
          summary: terminal
            ? `${failed ? "✗" : "✓"} ${label} (${Math.round(durationSec)}s)${excerpt ? ` → ${excerpt}` : ""}`
            : label,
          ...outputPreview([tc?.detail, captured].filter(Boolean).join("\n\n"), captured.length),
        });
        if (terminal) {
          toolCalls.delete(update.toolCallId);
          stepAnchorAt = Date.now();
        }
      } else {
        onActivity?.({ type: "touch" });
      }
    } else if (update.sessionUpdate === "usage_update") {
      sink.rawUsage = {
        ...(sink.rawUsage || {}),
        ...(typeof update.used === "number" ? { inputTokens: update.used } : {}),
        ...(typeof update.size === "number" ? { contextWindow: update.size } : {}),
      };
    } else {
      const id = "status_" + msgKey + "_" + String(update.sessionUpdate || "unknown").slice(0, 64);
      const event = acpStatusActivity(update, id);
      if (event) onActivity?.(event);
    }
    if (update.usage || msg.params?.usage) {
      sink.rawUsage = { ...(sink.rawUsage || {}), ...(update.usage || msg.params.usage) };
    }
  };

  return { messages, actions, sink, listener, finishMessage, finalizeThought };
}
