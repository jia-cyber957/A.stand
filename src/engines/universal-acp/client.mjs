import { resolveCliBinary } from "../../core/downstream/execution.mjs";
import { bindAcpTransport, initializeAcp } from "../acp-base/transport.mjs";
import { decideOraclePermission } from "../acp-base/permissions.mjs";
import { armAcpIdle, closeAcpClient, spawnAcpChild } from "../acp-base/lifecycle.mjs";
import { SLOT_TIER_HOT } from "../acp-base/pool.mjs";
import { markRateLimitError } from "./env.mjs";
import { beginPromptGeneration, belongsToPrompt } from "./afterglow.mjs";

/**
 * Spawn one ACP child for a working directory and wire its JSON-RPC transport.
 * The state object is registered on `engine.clients` as soon as the handshake
 * completes (or earlier for a cancellable one-shot probe).
 */
export async function connectAcpClient(engine, { cwdKey, poolKey, normalizedCwd, env, extraArgs, fingerprint, signal, initializeTimeoutMs = 20_000 }) {
  signal?.throwIfAborted();
  const args = [...(engine.descriptor.args || []), ...extraArgs];
  const { proc, ticket, slotTier } = await spawnAcpChild(engine, resolveCliBinary(engine), args, {
    cwd: normalizedCwd, env, signal, tier: SLOT_TIER_HOT,
  });
  const state = { budgetTicket: ticket, slotTier,
    inUse: engine.probeOnly ? 1 : 0, proc, cwdKey, poolKey, extraArgs, reapIdleMs: engine.reapIdleMs,
    afterglow: new Map(), turns: new Map(), promptGenerations: new Map(), cwd: normalizedCwd,
    proxyFingerprint: fingerprint, initialized: false, agentInfo: null,
    readOnlyModes: new Map(),
    listeners: new Map(), sessionRoles: new Map(), sessions: new Set(), sessionConfigOptions: new Map() };
  state.onClosed = () => { if (engine.clients.get(poolKey) === state) engine.clients.delete(poolKey); };
  ticket.bind(state, () => closeAcpClient(state, { force: true }));
  bindAcpTransport(state, {
    timeoutError: (method, timeoutMs) =>
      Object.assign(new Error(`[${engine.id}] ACP ${method} timeout after ${timeoutMs}ms`), { method }),
    responseError: (method, error) =>
      Object.assign(new Error(`[${engine.id}] ACP ${method}: ${JSON.stringify(error)}`), { acpError: error }),
    exitError: (code, signal) => new Error(`[${engine.id}] ACP process exited (code=${code}, signal=${signal})`),
    stderrLines: 40,
    selectPermission(role, options, params) {
      const sessionId = params?.sessionId || "";
      // A terminal is only granted to a session whose read-only mode was actually applied by
      // the engine, and only when the descriptor explicitly claims read-only terminal support.
      const readOnlyModeApplied = Boolean(state.readOnlyModes?.get(sessionId));
      const decision = decideOraclePermission(
        readOnlyModeApplied ? engine.descriptor : { ...engine.descriptor, capabilities: { ...engine.descriptor.capabilities, readOnlyTerminal: false } },
        role, options, params,
      );
      try {
        const audit = state.oraclePermissionAudit ??= [];
        audit.push({
          sessionId,
          tool: String(params?.toolCall?.title || params?.title || "").slice(0, 120),
          allowed: decision.allowed,
          reason: decision.reason,
          ...(decision.command && { command: decision.command.slice(0, 500) }),
          at: Date.now(),
        });
        if (audit.length > 50) audit.shift();
      } catch {}
      return decision.option;
    },
    onServerRequest(_msg, answer) {
      answer({ error: { code: -32601, message: "Method not supported" } });
    },
    onRequestStart(method, params) {
      return method === "session/prompt" ? beginPromptGeneration(state, params.sessionId) : null;
    },
    onRequestFinish(generation, value) {
      if (!generation) return;
      generation.active = false;
      if (value !== undefined) generation.replyTurnId = value?.turnId;
    },
    onExit(code) {
      if (!state.closing) ticket.release();
      for (const listener of state.listeners.values()) listener({ method: "__exit__", params: { code } });
      state.listeners.clear();
      for (const generation of state.afterglow.values()) generation.end("exited");
      for (const sid of state.sessions) {
        if (engine.sessions.get(sid) === poolKey) engine.sessions.delete(sid);
      }
      if (!state.closing && engine.clients.get(poolKey) === state) engine.clients.delete(poolKey);
    },
    onMessage(msg) {
      if (msg.method === "session/update" && msg.params?.update?.sessionUpdate === "config_option_update") {
        if (Array.isArray(msg.params.update.configOptions)) {
          state.lastConfigOptions = msg.params.update.configOptions;
          if (msg.params.sessionId) state.sessionConfigOptions.set(msg.params.sessionId, state.lastConfigOptions);
        }
      }
      const sessionId = msg.params?.sessionId;
      const listener = sessionId ? state.listeners.get(sessionId) : null;
      if (listener) {
        if (msg.method !== "session/update" ||
            (state.promptGenerations.get(sessionId)?.active && belongsToPrompt(state, sessionId, msg))) listener(msg);
      } else if (msg.method === "session/update") state.afterglow.get(sessionId)?.update(msg);
    },
  });
  // A one-shot probe must be able to stop a subprocess before initialize completes.
  engine.clients.set(poolKey, state);
  try {
    const init = await initializeAcp(state, initializeTimeoutMs);
    signal?.throwIfAborted();
    if (engine.shuttingDown) throw new Error("ACP engine is shutting down");
    state.agentInfo = init?.agentInfo || null;
    state.initialized = true;
    armAcpIdle(state);
    return state;
  } catch (err) {
    state.inUse = 0;
    await closeAcpClient(state, { force: true });
    if (proc.pid == null && engine.clients.get(poolKey) === state) engine.clients.delete(poolKey);
    throw markRateLimitError(err, state.stderrRing.join("\n"));
  }
}
