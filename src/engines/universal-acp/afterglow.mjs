import { isAcpLive, retainAcp } from "../acp-base/lifecycle.mjs";
import { acpStatusActivity } from "../acp-base/output.mjs";

const MAX_UNLEASED_SESSIONS = 128;
const MAX_LATE_CHARS = 120_000;

export function updateTurnId(msg) {
  return msg.params?.turnId ?? msg.params?.update?.turnId;
}

// Track ownership at the prompt RPC boundary, including turns with no afterglow consumer.
export function beginPromptGeneration(state, sessionId) {
  state.afterglow.get(sessionId)?.end("superseded");
  const previous = state.promptGenerations.get(sessionId);
  const retired = previous?.retired ?? new Set();
  if (previous?.turnId != null) retired.add(previous.turnId);
  if (previous?.replyTurnId != null) retired.add(previous.replyTurnId);
  const current = { retired, followedPrompt: Boolean(previous), active: true, turnId: undefined, replyTurnId: undefined };
  state.promptGenerations.set(sessionId, current);
  return current;
}

export function belongsToPrompt(state, sessionId, msg) {
  const current = state.promptGenerations.get(sessionId);
  if (!current) return false;
  const incoming = updateTurnId(msg);
  // Untagged ACP streams are valid. Once an earlier prompt has a turn ID, untagged late
  // updates on that transport can no longer be attributed to the new prompt.
  if (incoming == null) return current.retired.size === 0;
  if (current.retired.has(incoming)) return false;
  current.turnId ??= incoming;
  return incoming === (current.replyTurnId ?? current.turnId);
}

export function bindAfterglow(state, sessionId, onAfterglow, turnId) {
  const owner = state.promptGenerations.get(sessionId);
  // Untagged updates after a repeated prompt's reply cannot be tied to either generation.
  if (owner?.followedPrompt && (turnId ?? owner.replyTurnId ?? owner.turnId) == null) return;
  let release = null;
  let charsLeft = MAX_LATE_CHARS;
  const generation = {
    get leased() { return release !== null; },
    cancel() {
      try { state.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }); } catch {}
    },
    acquire() {
      if (release || state.afterglow.get(sessionId) !== generation || !isAcpLive(state)) return null;
      try {
        process.kill(state.proc.pid, 0);
      } catch (error) {
        if (error.code !== "EPERM") return null;
      }
      const lease = retainAcp(state);
      release = lease;
      return () => {
        if (release !== lease) return;
        release = null;
        lease();
      };
    },
    end(reason) {
      if (state.afterglow.get(sessionId) !== generation) return;
      state.afterglow.delete(sessionId);
      onAfterglow({ type: "end", generation, reason });
      release?.();
      release = null;
    },
    update(msg) {
      const update = msg.params?.update;
      if (!update) return;
      if (state.afterglow.get(sessionId) !== generation || state.promptGenerations.get(sessionId) !== owner) return;
      const expected = turnId ?? owner?.replyTurnId ?? owner?.turnId;
      if (expected != null && updateTurnId(msg) !== expected) return;
      if (!belongsToPrompt(state, sessionId, msg)) return;
      if (update.sessionUpdate === "agent_message_chunk") {
        const text = typeof update.content?.text === "string" ? update.content.text.slice(0, charsLeft) : "";
        charsLeft -= text.length;
        if (text) onAfterglow({ type: "text", generation, text });
      } else {
        const activity = acpStatusActivity(update, `late_status_${sessionId}`);
        if (activity) onAfterglow({ type: "activity", generation, activity });
      }
    },
  };
  state.afterglow.set(sessionId, generation);
  const unleased = [...state.afterglow.values()].filter((entry) => !entry.leased);
  if (unleased.length > MAX_UNLEASED_SESSIONS) unleased[0].end("evicted");
  onAfterglow({ type: "ready", generation });
}
