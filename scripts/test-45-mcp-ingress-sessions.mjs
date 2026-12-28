// Pool A #45 items 4/8 and 10: tolerant tools/call arguments + MCP session lifecycle.
// Run: node --test --test-timeout=60000 scripts/test-45-mcp-ingress-sessions.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import {
  MCP_MAX_SESSIONS,
  MCP_SESSION_IDLE_TTL_MS,
  TOOL_CALL_ARGUMENT_ERROR,
  initializeHandshakeMessage,
  normalizeToolCallArguments,
} from "../src/daemon/mcp-sessions.mjs";

const TIMEOUT_MS = 30_000;

function tempData(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-45-mcp-"));
  t.after(() => {
    assert.equal(path.dirname(dir), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function parseSsePayload(text) {
  const payloads = [];
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const data = frame.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    try { payloads.push(JSON.parse(data)); } catch {}
  }
  return payloads;
}

async function readMcpResponse(response) {
  const text = await response.text();
  if (!text.trim()) return null;
  const contentType = String(response.headers.get("content-type") || "");
  if (contentType.includes("text/event-stream")) {
    return parseSsePayload(text).at(-1) ?? null;
  }
  try { return JSON.parse(text); } catch { return null; }
}

async function postMcp(server, token, body, sessionId = "") {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = "2024-11-05";
  }
  const response = await fetch(`http://${server.host}:${server.port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { response, payload: await readMcpResponse(response) };
}

async function initialize(server, token, id = 1) {
  const { response, payload } = await postMcp(server, token, {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1.0.0" } },
  });
  assert.equal(response.status, 200, JSON.stringify(payload));
  const sessionId = response.headers.get("mcp-session-id");
  assert.ok(sessionId, "initialize must return a session id");
  await postMcp(server, token, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
  return sessionId;
}

async function openFixture(t, options = {}) {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const telemetry = new TelemetryLogger(dir);
  const orchestrator = new RelayOrchestrator(store, telemetry);
  const clientRegistry = new ClientRegistry(store, dir);
  const clientA = clientRegistry.create({ label: "Fixture A" });
  const clientB = clientRegistry.create({ label: "Fixture B" });
  const clientC = clientRegistry.create({ label: "Fixture C" });
  const server = await createDaemonHttpServer({
    store,
    telemetry,
    orchestrator,
    clientRegistry,
    port: 0,
    mcpSessionOptions: options,
  });
  t.after(async () => {
    await server.close();
    await orchestrator.shutdown();
  });
  return { dir, server, orchestrator, clientA, clientB, clientC };
}

test("tools/call arguments: one JSON.parse for strings, objects/omitted untouched, bad values rejected", () => {
  const stringArgs = {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "agent_relay_session", arguments: '{"action":"status"}' },
  };
  const parsed = normalizeToolCallArguments(stringArgs);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value.params.arguments, { action: "status" });
  assert.equal(parsed.value.id, 7);
  assert.equal(parsed.value.params.name, "agent_relay_session");

  const objectArgs = { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "x", arguments: { cwd: "/tmp" } } };
  const objectNormalized = normalizeToolCallArguments(objectArgs);
  assert.equal(objectNormalized.ok, true);
  assert.deepEqual(objectNormalized.value, objectArgs);

  const omitted = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "x" } };
  assert.deepEqual(normalizeToolCallArguments(omitted).value, omitted);

  const empty = normalizeToolCallArguments({ jsonrpc: "2.0", id: 10, method: "tools/call",
    params: { name: "x", arguments: "{}" } });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.value.params.arguments, {});

  const batch = normalizeToolCallArguments([{ jsonrpc: "2.0", id: 11, method: "tools/call",
    params: { name: "x", arguments: '{"a":1}' } }, { jsonrpc: "2.0", id: 12, method: "ping" }]);
  assert.equal(batch.ok, true);
  assert.deepEqual(batch.value[0].params.arguments, { a: 1 });
  assert.equal(batch.value[1].method, "ping");

  for (const bad of ['{"secret":"' + ["sk", "live", "should", "not", "leak"].join("-") + '"', 'null', '[]', '42', '"x"', '"{\\"a\\":1}"']) {
    const result = normalizeToolCallArguments({ jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "x", arguments: bad } });
    assert.equal(result.ok, false, `must reject ${bad}`);
    assert.equal(result.id, 13);
    assert.ok(/Invalid params: tools\/call/.test(result.message));
    assert.ok(!result.message.includes("sk-live"), "the raw argument string must never be echoed");
  }
  assert.match(TOOL_CALL_ARGUMENT_ERROR, /JSON object/);
  assert.equal(MCP_SESSION_IDLE_TTL_MS >= 4 * 60 * 60_000, true);
  assert.equal(MCP_MAX_SESSIONS, 256);

  // A no-session POST may only reserve capacity for the SDK's own single initialize handshake.
  const init = { jsonrpc: "2.0", id: 14, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "x", version: "1" } } };
  assert.equal(initializeHandshakeMessage(init)?.id, 14);
  assert.equal(initializeHandshakeMessage([init])?.id, 14, "a one-message batch matches the SDK's own accept rule");
  assert.equal(initializeHandshakeMessage([init, { jsonrpc: "2.0", id: 17, method: "ping" }]), null,
    "a multi-message batch is never a supported handshake");
  assert.equal(initializeHandshakeMessage({ ...init, params: {} }), null, "malformed initialize params are rejected");
  assert.equal(initializeHandshakeMessage({ jsonrpc: "2.0", id: 15, method: "tools/call", params: {} }), null);
  assert.equal(initializeHandshakeMessage({ jsonrpc: "2.0", id: 16, method: "ping" }), null);
});

test("HTTP fixture: string arguments dispatch, malformed/array/null return -32602 with the same id", { timeout: TIMEOUT_MS }, async (t) => {
  const { server, clientA } = await openFixture(t);
  const sessionId = await initialize(server, clientA.token);

  const valid = await postMcp(server, clientA.token, {
    jsonrpc: "2.0", id: 21, method: "tools/call",
    params: { name: "agent_relay_session", arguments: JSON.stringify({ action: "status" }) },
  }, sessionId);
  assert.equal(valid.response.status, 200);
  assert.equal(valid.payload?.id, 21);
  assert.equal(valid.payload?.error, undefined, JSON.stringify(valid.payload));
  const status = JSON.parse(valid.payload.result.content[0].text);
  assert.equal(typeof status.enabled, "boolean");

  const objectCall = await postMcp(server, clientA.token, {
    jsonrpc: "2.0", id: 22, method: "tools/call",
    params: { name: "agent_relay_session", arguments: { action: "status" } },
  }, sessionId);
  assert.equal(objectCall.payload?.id, 22);
  assert.equal(objectCall.payload?.error, undefined);

  for (const [id, raw] of [[23, '{"action":'], [24, "null"], [25, "[]"], [26, "true"]]) {
    const bad = await postMcp(server, clientA.token, {
      jsonrpc: "2.0", id, method: "tools/call",
      params: { name: "agent_relay_session", arguments: raw },
    }, sessionId);
    assert.equal(bad.response.status, 400);
    assert.equal(bad.payload?.id, id);
    assert.equal(bad.payload?.error?.code, -32602);
    assert.match(bad.payload?.error?.message || "", /Invalid params: tools\/call/);
  }

  // Unknown Zod enum values still go through the original tool schema validation.
  const invalidField = await postMcp(server, clientA.token, {
    jsonrpc: "2.0", id: 27, method: "tools/call",
    params: { name: "agent_relay_session", arguments: '{"action":"not-a-real-action"}' },
  }, sessionId);
  assert.ok(invalidField.payload?.error || invalidField.payload?.result?.isError,
    "Zod field validation must still reject an invalid action");
});

test("session idle/sweep protects running jobs, releases all quiet sessions, and 404s old ids", { timeout: TIMEOUT_MS }, async (t) => {
  const { server, orchestrator, clientA, clientB } = await openFixture(t, {
    idleTtlMs: 1_000, sweepIntervalMs: 10_000, maxSessions: 4,
  });
  const protectedId = await initialize(server, clientA.token, 1);
  // A running job protects every session of that authenticated client, so the quiet session
  // must belong to a different client to prove the unprotected branch is sweepable.
  const idleId = await initialize(server, clientB.token, 2);
  orchestrator.jobs.set("job_fixture_running", {
    jobId: "job_fixture_running", status: "running", client: { clientId: clientA.client.id },
  });
  t.after(() => orchestrator.jobs.delete("job_fixture_running"));

  const stale = Date.now() - server.mcpSessions.idleTtlMs - 5_000;
  server.mcpSessions.sessions.get(protectedId).lastUsedAt = stale;
  server.mcpSessions.sessions.get(idleId).lastUsedAt = stale;
  server.mcpSessions.sweepSessions();
  assert.equal(server.mcpSessions.sessions.has(protectedId), true, "a running job protects its session");
  assert.equal(server.mcpSessions.sessions.has(idleId), false, "a quiet unprotected session is evicted");

  const expired = await postMcp(server, clientB.token, {
    jsonrpc: "2.0", id: 31, method: "tools/call",
    params: { name: "agent_relay_session", arguments: '{"action":"status"}' },
  }, idleId);
  assert.equal(expired.response.status, 404);
  assert.match(expired.payload?.error?.message || "", /initialize again/i);

  orchestrator.jobs.delete("job_fixture_running");
  server.mcpSessions.sweepSessions();
  assert.equal(server.mcpSessions.sessions.has(protectedId), false, "protection ends with the job");
});

test("a live SSE stream protects its session and a clean abort releases it", { timeout: TIMEOUT_MS }, async (t) => {
  const { server, clientA } = await openFixture(t, { idleTtlMs: 1_000, sweepIntervalMs: 10_000, maxSessions: 4 });
  const sessionId = await initialize(server, clientA.token);
  const entry = server.mcpSessions.sessions.get(sessionId);
  const controller = new AbortController();
  const response = await fetch(`http://${server.host}:${server.port}/mcp`, {
    headers: {
      Accept: "text/event-stream",
      Authorization: `Bearer ${clientA.token}`,
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2024-11-05",
    },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  t.after(() => {
    try { reader.cancel().catch(() => {}); } catch {}
    controller.abort();
  });
  for (let i = 0; i < 100 && entry.sseActive !== 1; i++) await delay(10);
  assert.equal(entry.sseActive, 1);
  entry.lastUsedAt = Date.now() - server.mcpSessions.idleTtlMs - 5_000;
  server.mcpSessions.sweepSessions();
  assert.equal(server.mcpSessions.sessions.has(sessionId), true, "an active SSE stream protects the session");

  controller.abort();
  for (let i = 0; i < 100 && entry.sseActive !== 0; i++) await delay(10);
  assert.equal(entry.sseActive, 0, "abort/close releases the SSE protection");
  server.mcpSessions.sweepSessions();
  assert.equal(server.mcpSessions.sessions.has(sessionId), false);
});

test("capacity evicts the least recently used unprotected session, not an arbitrary one", { timeout: TIMEOUT_MS }, async (t) => {
  const { server, orchestrator, clientA, clientB, clientC } = await openFixture(t, {
    idleTtlMs: 4 * 60 * 60_000, sweepIntervalMs: 10_000, maxSessions: 2,
  });
  const oldest = await initialize(server, clientA.token, 1);
  const newer = await initialize(server, clientB.token, 2);
  // The first session is the least recently used one.
  const oldestEntry = server.mcpSessions.sessions.get(oldest);
  const newerEntry = server.mcpSessions.sessions.get(newer);
  oldestEntry.lastUsedAt = 1_000;
  newerEntry.lastUsedAt = 2_000;

  const third = await initialize(server, clientC.token, 3);
  assert.equal(server.mcpSessions.sessions.has(oldest), false, "the least recently used session is evicted");
  assert.equal(server.mcpSessions.sessions.has(newer), true, "a more recently used session survives");
  assert.equal(server.mcpSessions.sessions.has(third), true);
  assert.equal(server.mcpSessions.sessions.size, 2);
  orchestrator.jobs.delete("job_a");
});

test("capacity evicts only unprotected sessions; all-protected rejects retryable without exceeding the cap", { timeout: TIMEOUT_MS }, async (t) => {
  const { server, orchestrator, clientA, clientB, clientC } = await openFixture(t, {
    idleTtlMs: 4 * 60 * 60_000, sweepIntervalMs: 10_000, maxSessions: 2,
  });
  const first = await initialize(server, clientA.token, 1);
  const second = await initialize(server, clientB.token, 2);
  orchestrator.jobs.set("job_a", { jobId: "job_a", status: "running", client: { clientId: clientA.client.id } });
  t.after(() => orchestrator.jobs.delete("job_a"));

  const third = await initialize(server, clientB.token, 3);
  assert.equal(server.mcpSessions.sessions.has(first), true);
  assert.equal(server.mcpSessions.sessions.has(second), false, "the only unprotected session is evicted");
  assert.equal(server.mcpSessions.sessions.size, 2);

  orchestrator.jobs.set("job_b", { jobId: "job_b", status: "running", client: { clientId: clientB.client.id } });
  t.after(() => orchestrator.jobs.delete("job_b"));
  const rejected = await postMcp(server, clientC.token, {
    jsonrpc: "2.0", id: 41, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "C", version: "1" } },
  });
  assert.equal(rejected.response.status, 503);
  assert.equal(rejected.response.headers.get("retry-after"), "15");
  assert.equal(rejected.payload?.id, 41);
  assert.match(rejected.payload?.error?.message || "", /capacity reached/i);
  assert.equal(server.mcpSessions.sessions.size, 2, "an all-protected table never exceeds the cap");
  assert.equal(server.mcpSessions.sessions.has(first), true);
  assert.equal(server.mcpSessions.sessions.has(third), true);

  // Another client must not learn that this session id exists.
  const crossClient = await postMcp(server, clientC.token, {
    jsonrpc: "2.0", id: 42, method: "tools/call",
    params: { name: "agent_relay_session", arguments: '{"action":"status"}' },
  }, first);
  assert.equal(crossClient.response.status, 404);
  assert.match(crossClient.payload?.error?.message || "", /initialize again/i);
});

test("a full table never evicts for an authenticated but invalid no-session POST", { timeout: TIMEOUT_MS }, async (t) => {
  const { server, clientA, clientB, clientC } = await openFixture(t, {
    idleTtlMs: 4 * 60 * 60_000, sweepIntervalMs: 10_000, maxSessions: 2,
  });
  const first = await initialize(server, clientA.token, 1);
  const second = await initialize(server, clientB.token, 2);
  // `first` would be the very next eviction candidate if a bad request reserved capacity.
  server.mcpSessions.sessions.get(first).lastUsedAt = 1_000;
  server.mcpSessions.sessions.get(second).lastUsedAt = 2_000;

  const invalidBodies = [
    { jsonrpc: "2.0", id: 51, method: "tools/call", params: { name: "agent_relay_session", arguments: '{"action":"status"}' } },
    { jsonrpc: "2.0", id: 52, method: "ping" },
    { jsonrpc: "2.0", id: 53, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 54, method: "initialize", params: { protocolVersion: "2024-11-05" } },
  ];
  for (const body of invalidBodies) {
    const bad = await postMcp(server, clientC.token, body);
    assert.equal(bad.response.status, 400, JSON.stringify(bad.payload));
    assert.ok(bad.payload?.error?.message, JSON.stringify(bad.payload));
    assert.equal(server.mcpSessions.sessions.size, 2, "an invalid request must not change the session table");
    assert.equal(server.mcpSessions.sessions.has(first), true, "the eviction candidate survives");
    assert.equal(server.mcpSessions.sessions.has(second), true);
  }

  // A batch containing initialize is also not an admissible handshake.
  const batch = await postMcp(server, clientC.token, [
    { jsonrpc: "2.0", id: 55, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "C", version: "1" } } },
    { jsonrpc: "2.0", id: 56, method: "ping" },
  ]);
  assert.equal(batch.response.status, 400, JSON.stringify(batch.payload));
  assert.equal(server.mcpSessions.sessions.size, 2);

  // Both original sessions still answer on their own ids.
  for (const [token, sessionId, requestId] of [[clientA.token, first, 61], [clientB.token, second, 62]]) {
    const ok = await postMcp(server, token, {
      jsonrpc: "2.0", id: requestId, method: "tools/call",
      params: { name: "agent_relay_session", arguments: '{"action":"status"}' },
    }, sessionId);
    assert.equal(ok.response.status, 200, JSON.stringify(ok.payload));
    assert.equal(ok.payload?.id, requestId);
    assert.equal(ok.payload?.error, undefined);
  }

  // A legitimate new handshake still recycles the least recently used unprotected session.
  const third = await initialize(server, clientC.token, 3);
  assert.equal(server.mcpSessions.sessions.has(first), false, "the legitimate handshake still evicts the oldest");
  assert.equal(server.mcpSessions.sessions.has(second), true);
  assert.equal(server.mcpSessions.sessions.has(third), true);
  assert.equal(server.mcpSessions.sessions.size, 2);
});

test("concurrent initializes cannot race past an all-protected cap", { timeout: TIMEOUT_MS }, async (t) => {
  const { server, orchestrator, clientA, clientB } = await openFixture(t, {
    idleTtlMs: 4 * 60 * 60_000, sweepIntervalMs: 10_000, maxSessions: 1,
  });
  const existing = await initialize(server, clientA.token);
  orchestrator.jobs.set("job_guard", { jobId: "job_guard", status: "running", client: { clientId: clientA.client.id } });
  t.after(() => orchestrator.jobs.delete("job_guard"));

  const attempts = await Promise.all(Array.from({ length: 8 }, (_, index) => postMcp(server, clientB.token, {
    jsonrpc: "2.0", id: 100 + index, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "B", version: "1" } },
  })));
  for (const attempt of attempts) {
    assert.equal(attempt.response.status, 503, JSON.stringify(attempt.payload));
    assert.match(attempt.payload?.error?.message || "", /capacity reached/i);
  }
  assert.equal(server.mcpSessions.sessions.size, 1);
  assert.equal(server.mcpSessions.sessions.has(existing), true);
});
