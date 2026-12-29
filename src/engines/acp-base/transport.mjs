import readline from "node:readline";
import { armAcpIdle } from "./lifecycle.mjs";

export function initializeAcp(state, timeoutMs) {
  return state.request("initialize", {
    protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agent-relay", version: "1.0.0" },
  }, timeoutMs);
}

/** Attach line-delimited JSON-RPC to one ACP child. The adapter owns sessions and policy. */
export function bindAcpTransport(state, {
  timeoutError, responseError, exitError, onExit, onMessage, selectPermission,
  onServerRequest, onRequestStart, onRequestFinish, stderrLines,
}) {
  const { proc } = state;
  let nextId = 1;
  const pending = state.pending = new Map();
  const stderrRing = state.stderrRing = [];

  const sendRaw = state.sendRaw = (message) => {
    if (!proc.stdin?.writable) throw new Error("ACP stdin closed");
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  };

  state.request = (method, params = {}, timeoutMs = 45_000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const context = onRequestStart?.(method, params);
    // Session prompts can provide their own progress-based deadline.
    const timer = timeoutMs > 0 ? setTimeout(() => {
      pending.delete(id);
      armAcpIdle(state);
      pendingRequest.reject(timeoutError(method, timeoutMs));
    }, timeoutMs) : null;
    timer?.unref?.();
    const pendingRequest = {
      method,
      resolve(value) {
        clearTimeout(timer);
        onRequestFinish?.(context, value);
        resolve(value);
      },
      reject(error) {
        clearTimeout(timer);
        onRequestFinish?.(context);
        reject(error);
      },
    };
    pending.set(id, pendingRequest);
    try {
      sendRaw({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      pending.delete(id);
      armAcpIdle(state);
      pendingRequest.reject(error);
    }
  });

  const rejectPending = (error) => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  proc.stdin.on("error", () => {});
  proc.on("error", rejectPending);
  proc.on("exit", (code, signal) => {
    state.initialized = false;
    clearTimeout(state.idleTimer);
    rejectPending(exitError(code, signal));
    onExit?.(code);
  });

  const answer = (id, reply) => {
    try { sendRaw({ jsonrpc: "2.0", id, ...reply }); } catch {}
  };
  readline.createInterface({ input: proc.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const request = pending.get(msg.id);
      if (!request) return;
      pending.delete(msg.id);
      armAcpIdle(state);
      if (msg.error) request.reject(responseError(request.method, msg.error));
      else request.resolve(msg.result);
    } else if (msg.id !== undefined && msg.method === "session/request_permission") {
      const params = msg.params || {};
      const options = Array.isArray(params.options) ? params.options : [];
      const role = state.sessionRoles.get(params.sessionId) || "unbound";
      const selected = role==="unbound" ? null : selectPermission(role, options, params);
      const outcome = selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" };
      answer(msg.id, { result: { outcome } });
    } else if (msg.id !== undefined && msg.method && onServerRequest) {
      onServerRequest(msg, (reply) => answer(msg.id, reply));
    } else if (msg.method) {
      onMessage(msg);
    }
  });

  readline.createInterface({ input: proc.stderr }).on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    stderrRing.push(trimmed);
    if (stderrRing.length > stderrLines) stderrRing.shift();
  });
}
