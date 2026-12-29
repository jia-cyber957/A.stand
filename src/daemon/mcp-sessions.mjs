import crypto from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createRelayMcpServer } from "./mcp-factory.mjs";
import { extractMcpToken, readJsonBody, sendJson, sendJsonRpcError } from "./http-util.mjs";

// #45: an idle MCP session stays alive for at least four hours. A session with a running job
// owned by the same authenticated client, or a live SSE stream, is never idle-evicted.
export const MCP_SESSION_IDLE_TTL_MS = 4 * 60 * 60_000;
export const MCP_SESSION_SWEEP_MS = 60_000;
export const MCP_MAX_SESSIONS = 256;

export const TOOL_CALL_ARGUMENT_ERROR =
  "Invalid params: tools/call params.arguments must be a JSON object (not null, an array or a primitive).";
const TOOL_CALL_MALFORMED_ERROR =
  "Invalid params: tools/call params.arguments is not valid JSON. Send an object or a JSON-encoded object.";

export const SESSION_EXPIRED_MESSAGE =
  "MCP session not found or expired. Call initialize again to create a new session.";
function sessionNotFoundMessage() {
  return SESSION_EXPIRED_MESSAGE;
}

/**
 * Pool A #45: tolerate the host sending `tools/call.params.arguments` as one JSON string.
 *
 * The server is the single MCP ingress (Streamable HTTP, including the stdio bridge), so this
 * runs exactly once before the SDK's Zod schema sees the message. Only a string is parsed; a
 * standard object (or an omitted field) is left byte-identical for the original Zod field checks.
 * The parsed value must be a non-null, non-array object — `{}` is valid. Nothing from the raw
 * string is echoed back, and the message id / batch shape are preserved.
 */
export function normalizeToolCallArguments(body) {
  const messages = Array.isArray(body) ? body : [body];
  const normalized = [];
  for (const message of messages) {
    if (!message || typeof message !== "object" || message.method !== "tools/call") {
      normalized.push(message);
      continue;
    }
    const params = message.params;
    if (!params || typeof params !== "object" || !Object.hasOwn(params, "arguments")) {
      normalized.push(message);
      continue;
    }
    const raw = params.arguments;
    if (typeof raw !== "string") {
      normalized.push(message);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, id: message.id ?? null, message: TOOL_CALL_MALFORMED_ERROR };
    }
    // One parse only: a double-encoded or otherwise non-object payload is rejected here instead
    // of being parsed again or falling through to a raw Zod `expected record` stack.
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, id: message.id ?? null, message: TOOL_CALL_ARGUMENT_ERROR };
    }
    normalized.push({ ...message, params: { ...params, arguments: parsed } });
  }
  return { ok: true, value: Array.isArray(body) ? normalized : normalized[0] };
}

/**
 * #45: a no-session POST may only enter capacity admission when the SDK's own schema accepts it as
 * the single `initialize` handshake. Batches, ordinary calls and malformed initialize params are
 * rejected before any session is evicted, so a bad request can never shrink the live session table.
 */
export function initializeHandshakeMessage(body) {
  const messages = Array.isArray(body) ? body : [body];
  return messages.length === 1 && isInitializeRequest(messages[0]) ? messages[0] : null;
}

/** Reads the self-registration extension from an MCP initialize request, without side effects. */
export function readClientRegistration(params = {}) {
  const info = params?.clientInfo && typeof params.clientInfo === "object" ? params.clientInfo : {};
  const meta = params?._meta && typeof params._meta === "object" ? params._meta : {};
  const registration = params?.registration && typeof params.registration === "object" ? params.registration : {};
  const pick = (...values) => values.find((value) => typeof value === "string" && value.trim()) || "";
  return {
    clientName: pick(info.clientName, info.displayName, meta.clientName, registration.clientName, params.clientName),
    clientIcon: pick(info.clientIcon, info.icon, meta.clientIcon, registration.clientIcon, params.clientIcon),
    clientIconPath: pick(info.clientIconPath, info.iconPath, meta.clientIconPath, registration.clientIconPath,
      params.clientIconPath),
    // Pool A #49: optional explicit wake-mode declaration from the host itself.
    wakeMode: pick(info.wakeMode, meta.wakeMode, registration.wakeMode, params.wakeMode),
  };
}

/**
 * Owns the per-client MCP session table and the /mcp request handler.
 * Auth always runs first: clientRegistry.authenticate() must pass before any
 * session is created, resumed or closed.
 */
export function createMcpSessionHub({
  store,
  telemetry,
  orchestrator,
  clientRegistry,
  extensionRegistry = null,
  plugins = null,
  quotas = null,
  doctorOptions,
  broadcast,
  logEvent,
  idleTtlMs = MCP_SESSION_IDLE_TTL_MS,
  sweepIntervalMs = MCP_SESSION_SWEEP_MS,
  maxSessions = MCP_MAX_SESSIONS,
}) {
  const sessions = new Map(); // mcp-session-id -> { transport, server, clientId, transportKind, lastUsedAt, sseActive }
  // Serializes capacity checks and new-session creation so concurrent initialize requests can
  // never both observe a free slot and overshoot the cap.
  let initializationChain = Promise.resolve();

  function clientHasRunningJob(clientId) {
    try {
      for (const job of orchestrator?.jobs?.values?.() ?? []) {
        if (job?.status === "running" && job.client?.clientId === clientId) return true;
      }
    } catch {}
    return false;
  }

  function isSessionProtected(entry) {
    return Boolean(entry && (entry.sseActive > 0 || clientHasRunningJob(entry.clientId)));
  }

  function evictionCandidate() {
    let oldestId = null;
    let oldestTs = Infinity;
    for (const [sid, entry] of sessions.entries()) {
      if (isSessionProtected(entry)) continue;
      if (entry.lastUsedAt < oldestTs) {
        oldestTs = entry.lastUsedAt;
        oldestId = sid;
      }
    }
    return oldestId;
  }

  /** Reserve capacity for one new session; only unprotected sessions may be evicted. */
  function reserveCapacity() {
    if (sessions.size < maxSessions) return true;
    const oldestId = evictionCandidate();
    if (!oldestId) return false;
    const evicted = sessions.get(oldestId);
    sessions.delete(oldestId);
    closeSessionEntry(evicted);
    logEvent("mcp_session_evicted", { sessionId: oldestId, clientId: evicted.clientId, transport: evicted.transportKind });
    return true;
  }

  function closeSessionEntry(entry) {
    try {
      entry?.server?.close?.()?.catch?.(() => {});
    } catch {}
    try {
      entry?.transport?.close?.()?.catch?.(() => {});
    } catch {}
  }

  function registerSession({ transport, server, clientId, transportKind, sessionId }) {
    sessions.set(sessionId, {
      transport,
      server,
      clientId,
      transportKind,
      lastUsedAt: Date.now(),
      sseActive: 0,
    });
    broadcast("client_session_opened");
  }

  function dropSession(sessionId, closeHandles = false) {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    sessions.delete(sessionId);
    if (closeHandles) closeSessionEntry(entry);
    broadcast("client_session_closed");
  }

  function sweepSessions(now = Date.now()) {
    const cutoff = now - idleTtlMs;
    for (const [sid, entry] of [...sessions.entries()]) {
      if (entry.lastUsedAt >= cutoff || isSessionProtected(entry)) continue;
      logEvent("mcp_session_evicted", { sessionId: sid, clientId: entry.clientId, transport: entry.transportKind });
      dropSession(sid, true);
    }
  }

  const sessionSweeper = setInterval(() => sweepSessions(), sweepIntervalMs);
  sessionSweeper.unref?.();

  async function withInitializationLock(run) {
    const previous = initializationChain;
    const current = previous.then(run, run);
    initializationChain = current.catch(() => {});
    return current;
  }

  async function createSessionFor({ clientId, transportKind }) {
    const holder = { sessionId: "" };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (sessionId) => {
        holder.sessionId = sessionId;
        registerSession({ transport, server, clientId, transportKind, sessionId });
        logEvent("mcp_session_opened", { sessionId, clientId, transport: transportKind });
      },
    });
    transport.onclose = () => {
      if (holder.sessionId) {
        logEvent("mcp_session_closed", { sessionId: holder.sessionId, clientId, transport: transportKind });
        dropSession(holder.sessionId);
      }
    };
    const server = createRelayMcpServer({
      store,
      telemetry,
      orchestrator,
      clientRegistry,
      clientId,
      getMcpSessionId: () => holder.sessionId,
      // Pool A #47: this session's upstream lead strength (strong/normal) is injected
      // into its strategySync guidance; the factory re-resolves it live per sync.
      leadTier: clientRegistry.getPublic?.(clientId)?.leadTier,
      transportKind,
      extensionRegistry,
      plugins,
      quotas,
      broadcast,
      doctorOptions,
      onEvent: (reason) => broadcast(reason),
      onToolCall: (info) => logEvent("mcp_tool_call", info),
    });
    await server.connect(transport);
    return { transport, server };
  }

  function captureInitializeHandshake(body, clientId, transportKind) {
    const messages = Array.isArray(body) ? body : [body];
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      if (message.method !== "initialize") continue;
      const params = message.params && typeof message.params === "object" ? message.params : null;
      if (!params) continue;
      const info = params.clientInfo && typeof params.clientInfo === "object" ? params.clientInfo : {};
      // Self-registration is an extension on the standard MCP initialize body: a client may
      // report its brand name, icon key and a local icon path once. Only strings are accepted;
      // ClientRegistry bounds them and validates the path without reading its contents.
      const { clientName, clientIcon, clientIconPath, wakeMode } = readClientRegistration(params);
      if (!info.name && !info.version && !clientName && !clientIcon && !clientIconPath && !wakeMode) continue;
      try {
        const updated = clientRegistry.recordHandshake(clientId, {
          name: typeof info.name === "string" ? info.name : "",
          version: typeof info.version === "string" ? info.version : "",
          transport: transportKind,
          clientName,
          clientIcon,
          clientIconPath,
          wakeMode,
        });
        logEvent("client_handshake", {
          clientId,
          detectedClientName: info.name || "",
          detectedClientVersion: info.version || "",
          reportedClientName: updated?.clientName || "",
          reportedClientIcon: Boolean(updated?.clientIcon),
          hasClientIconPath: Boolean(updated?.clientIconPath),
          matchedIcon: updated?.iconKey || "generic",
          transport: transportKind,
        });
        broadcast("client_connected");
      } catch {}
    }
  }

  async function handleMcp(req, res, url) {
    const transportKind = req.headers["x-astand-transport"] === "stdio-bridge" ? "stdio-bridge" : "http";
    const auth = clientRegistry.authenticate(extractMcpToken(req, url));
    if (!auth.ok) {
      logEvent("mcp_auth_failed", {
        status: auth.status || 401,
        reason: auth.error || "Unauthorized",
        method: req.method,
        transport: transportKind,
      });
      sendJsonRpcError(res, auth.status || 401, auth.error || "Unauthorized");
      return;
    }
    const clientId = auth.client.id;
    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId = typeof sessionIdHeader === "string" ? sessionIdHeader.trim() : "";

    if (req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJsonRpcError(res, body.status, body.error, body.status === 413 ? -32001 : -32700);
        return;
      }
      const normalized = normalizeToolCallArguments(body.value);
      if (!normalized.ok) {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: normalized.id,
          error: { code: -32602, message: normalized.message },
        });
        return;
      }
      const messageBody = normalized.value;
      const messages = Array.isArray(messageBody) ? messageBody : [messageBody];
      if (!sessionId) {
        // Validate the handshake with the SDK's own initialize schema BEFORE reserving capacity:
        // an authenticated but malformed/non-initialize POST has no session side effect at all.
        const initializeMessage = initializeHandshakeMessage(messageBody);
        if (!initializeMessage) {
          const hasInitialize = messages.some((message) =>
            message && typeof message === "object" && message.method === "initialize");
          const id = messages.length === 1 ? (messages[0]?.id ?? null) : null;
          const error = messages.length > 1 && hasInitialize
            ? { code: -32600, message: "Invalid Request: Only one initialization request is allowed" }
            : hasInitialize
            ? { code: -32602, message: "Invalid params: initialize must carry protocolVersion, capabilities and clientInfo." }
            : { code: -32000, message: "Bad Request: Mcp-Session-Id header is required for a non-initialize request." };
          sendJson(res, 400, { jsonrpc: "2.0", id, error });
          return;
        }
      }
      // Fallback handshake capture: some stateless clients never send `notifications/initialized`.
      captureInitializeHandshake(messageBody, clientId, transportKind);

      if (sessionId) {
        const session = sessions.get(sessionId);
        if (!session) {
          sendJsonRpcError(res, 404, sessionNotFoundMessage());
          return;
        }
        if (session.clientId !== clientId) {
          // Never confirm another authenticated client's session id; it is indistinguishable
          // from an expired one from this caller's point of view.
          sendJsonRpcError(res, 404, sessionNotFoundMessage());
          return;
        }
        session.lastUsedAt = Date.now();
        session.transportKind = transportKind;
        await session.transport.handleRequest(req, res, messageBody);
        return;
      }

      const created = await withInitializationLock(async () => {
        if (!reserveCapacity()) return { capacity: false };
        const session = await createSessionFor({ clientId, transportKind });
        // Keep the reservation lock across the initialize exchange so a burst of concurrent
        // initializes observes one consistent session table.
        await session.transport.handleRequest(req, res, messageBody);
        return { capacity: true, ...session };
      });
      if (!created.capacity) {
        const messages = Array.isArray(messageBody) ? messageBody : [messageBody];
        const initialize = messages.find((message) => message?.method === "initialize");
        if (!res.headersSent && !res.writableEnded) {
          res.setHeader("Retry-After", "15");
          sendJson(res, 503, {
            jsonrpc: "2.0",
            id: initialize?.id ?? null,
            error: {
              code: -32000,
              message: `MCP session capacity reached (${maxSessions}). Every session is protected by a running job or an active SSE stream; retry after a job finishes.`,
            },
          });
        }
      }
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      if (!sessionId) {
        sendJsonRpcError(res, 400, "Mcp-Session-Id header is required");
        return;
      }
      const session = sessions.get(sessionId);
      if (!session) {
        sendJsonRpcError(res, 404, sessionNotFoundMessage());
        return;
      }
      if (session.clientId !== clientId) {
        sendJsonRpcError(res, 404, sessionNotFoundMessage());
        return;
      }
      session.lastUsedAt = Date.now();
      if (req.method === "GET") {
        // A GET /mcp request is the MCP SSE stream. Track it by real response events, never by
        // sniffing the Accept header; either a clean close or an error releases the protection.
        session.sseActive = (session.sseActive || 0) + 1;
        let released = false;
        const releaseSse = () => {
          if (released) return;
          released = true;
          session.sseActive = Math.max(0, (session.sseActive || 0) - 1);
        };
        res.once("close", releaseSse);
        res.once("error", releaseSse);
        try {
          await session.transport.handleRequest(req, res);
        } finally {
          releaseSse();
        }
        return;
      }
      await session.transport.handleRequest(req, res);
      if (req.method === "DELETE") dropSession(sessionId, true);
      return;
    }

    res.setHeader("Allow", "GET, POST, DELETE");
    sendJsonRpcError(res, 405, "Method Not Allowed");
  }

  return {
    sessions,
    handleMcp,
    // Exposed for lifecycle regression tests; production only calls the timer.
    sweepSessions,
    isSessionProtected,
    idleTtlMs,
    maxSessions,
    stopSweeper: () => clearInterval(sessionSweeper),
  };
}
