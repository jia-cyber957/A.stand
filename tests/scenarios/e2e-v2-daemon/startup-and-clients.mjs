/**
 * Scenario: daemon startup, UI-token auth and the client lifecycle.
 *
 * Steps 1-5 of the v2 daemon end-to-end suite:
 *   1. ephemeral daemon startup & /api/health
 *   2. UI token auth enforcement (401 / 200 / 421 anti DNS-rebinding)
 *   3. client CRUD + the AI setup prompt bundle
 *   4. the real Streamable HTTP MCP handshake (+ session hijack protection)
 *   5. paused client -> 403, invalid token -> 401
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTimeout } from "../../fixtures/http.mjs";
import { STEP_TIMEOUT_MS } from "./context.mjs";

export async function runStartupAndClients(ctx) {
  const log = (step) => console.log(`\n=== ${step}`);

  log("1. Ephemeral daemon startup & /api/health");
  assert.ok(ctx.info.port > 0, "daemon did not bind an ephemeral port");
  assert.equal(ctx.info.host, "127.0.0.1");
  assert.match(ctx.info.mcpUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.ok(ctx.info.uiToken && ctx.info.uiToken.length >= 32, "uiToken missing/short");
  const health = await withTimeout(
    ctx.request("GET", "/api/health"),
    STEP_TIMEOUT_MS,
    "health"
  );
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(typeof health.json.pid, "number");
  assert.equal(typeof health.json.version, "string");
  const daemonFile = path.join(ctx.dataDir, "daemon.json");
  assert.ok(fs.existsSync(daemonFile), "daemon.json was not written");
  const daemonRecord = JSON.parse(fs.readFileSync(daemonFile, "utf8"));
  assert.equal(daemonRecord.pid, health.json.pid);
  assert.equal(daemonRecord.port, ctx.info.port);
  ctx.healthPid = health.json.pid;
  console.log(`   ok: port=${ctx.info.port} pid=${health.json.pid} version=${health.json.version}`);

  log("2. UI token auth enforcement");
  const noToken = await withTimeout(ctx.request("GET", "/api/state"), STEP_TIMEOUT_MS, "state no token");
  assert.equal(noToken.status, 401, `expected 401 without token, got ${noToken.status}`);
  const badToken = await ctx.request("GET", "/api/state", {
    headers: { "X-Astand-UI-Token": "deadbeef" },
  });
  assert.equal(badToken.status, 401, `expected 401 with bad token, got ${badToken.status}`);
  const goodState = await withTimeout(
    ctx.request("GET", "/api/state?forceDetect=0&fetchRateLimits=0", { headers: ctx.uiHeaders() }),
    STEP_TIMEOUT_MS,
    "state with token"
  );
  assert.equal(goodState.status, 200, `expected 200 with token, got ${goodState.status}`);
  assert.equal(goodState.json.ok, undefined); // dashboard payload, not an ok envelope
  assert.ok(goodState.json.daemon, "state payload missing daemon block");
  assert.equal(goodState.json.daemon.port, ctx.info.port);
  assert.equal(goodState.json.daemon.mcpUrl, ctx.info.mcpUrl);
  assert.ok(Array.isArray(goodState.json.providers) && goodState.json.providers.length > 0);
  assert.ok(goodState.json.cliEnginesMeta);
  const { cliEnginesMeta, cliEnginePresets } = goodState.json;
  assert.equal(cliEnginePresets.length, 18);
  for (const engine of [...Object.values(cliEnginesMeta), ...cliEnginePresets]) {
    for (const field of ["inAppInstallable", "dualRegion", "hasAccountProbe", "hasOfficialQuota"]) {
      assert.equal(typeof engine[field], "boolean", `${engine.id}.${field}`);
    }
    assert.ok(engine.regions === null || Array.isArray(engine.regions) && engine.regions.every((region) => typeof region === "string"));
  }
  assert.deepEqual(cliEnginesMeta.minimax.regions, ["cn", "global"]);
  assert.equal(cliEnginesMeta.codex.hasOfficialQuota, true);
  assert.ok(Array.isArray(goodState.json.clients));
  assert.ok(Array.isArray(goodState.json.clientPresets) && goodState.json.clientPresets.length === 8);
  assert.ok(goodState.json.perf && typeof goodState.json.perf.total === "number", "perf summary missing");
  // Anti DNS-rebinding: a foreign Host header is rejected.
  const badHost = await ctx.request("GET", "/api/health", { headers: { Host: "evil.example.com" } });
  assert.equal(badHost.status, 421, `expected 421 for foreign Host, got ${badHost.status}`);
  console.log("   ok: 401 without token, 200 with token, 421 on foreign Host");

  log("3. Client CRUD + AI setup prompt bundle");
  const created = await withTimeout(
    ctx.request("POST", "/api/clients", {
      headers: ctx.uiHeaders(),
      body: { label: "Cursor Laptop", iconKey: "cursor", note: "e2e" },
    }),
    STEP_TIMEOUT_MS,
    "create client"
  );
  assert.equal(created.status, 201, `create failed: ${created.status} ${created.text.slice(0, 200)}`);
  const cursorClient = created.json.client;
  const cursorToken = created.json.token;
  assert.match(cursorClient.id, /^cli_[0-9a-f]{12}$/, `bad client id: ${cursorClient.id}`);
  assert.match(cursorToken, /^ast_[0-9a-f]{32}$/, "bad token format");
  assert.equal(cursorClient.status, "waiting");
  assert.equal(cursorClient.enabled, true);
  assert.equal(cursorClient.iconKey, "cursor");
  assert.match(cursorClient.maskedToken, /^ast_/, "masked token must be masked");
  assert.ok(!cursorClient.maskedToken.includes(cursorToken.slice(4)), "masked token leaks the raw token");

  const listed = await ctx.request("GET", "/api/state", { headers: ctx.uiHeaders() });
  const listedClient = listed.json.clients.find((client) => client.id === cursorClient.id);
  assert.ok(listedClient, "created client missing from /api/state");
  assert.equal(listedClient.customName, "");

  const patched = await withTimeout(
    ctx.request("PATCH", `/api/clients/${cursorClient.id}`, {
      headers: ctx.uiHeaders(),
      body: { customName: "Cursor Dev", customIconKey: "vscode" },
    }),
    STEP_TIMEOUT_MS,
    "patch client"
  );
  assert.equal(patched.status, 200);
  assert.equal(patched.json.client.customName, "Cursor Dev");
  assert.equal(patched.json.client.customIconKey, "vscode");

  const setup = await withTimeout(
    ctx.request("GET", `/api/clients/${cursorClient.id}/setup`, { headers: ctx.uiHeaders() }),
    STEP_TIMEOUT_MS,
    "setup bundle"
  );
  assert.equal(setup.status, 200);
  const bundle = setup.json;
  assert.equal(bundle.httpUrl, ctx.info.mcpUrl);
  assert.equal(bundle.token, cursorToken);
  assert.match(bundle.stdioCommand, /^node ".+stdio-bridge\.mjs" --url "http:\/\/127\.0\.0\.1:\d+\/mcp" --token "ast_[0-9a-f]{32}"$/);
  assert.ok(bundle.httpConfigJson.includes(ctx.info.mcpUrl), "httpConfigJson missing url");
  assert.ok(bundle.httpConfigJson.includes(`Bearer ${cursorToken}`), "httpConfigJson missing bearer token");
  assert.ok(bundle.stdioBridgeConfigJson.includes("stdio-bridge.mjs"), "stdio config missing bridge script");
  for (const prompt of [bundle.promptZh, bundle.promptEn]) {
    assert.ok(prompt.includes(ctx.info.mcpUrl), "prompt missing HTTP URL");
    assert.ok(prompt.includes(cursorToken), "prompt missing token");
    assert.ok(prompt.includes("Authorization: Bearer"), "prompt missing Authorization header");
    assert.ok(prompt.includes("X-Astand-Token"), "prompt missing X-Astand-Token header");
    assert.ok(prompt.includes(bundle.stdioCommand), "prompt missing stdio bridge command");
    assert.ok(prompt.includes('agent_relay_session(action="status")'), "prompt missing handshake call");
    assert.ok(prompt.includes("sessionId"), "prompt missing sessionId guidance");
    assert.ok(prompt.includes("oracle") && prompt.includes("hephaestus"), "prompt missing role summary");
    assert.ok(prompt.includes("a-stand"), "prompt missing a-stand server name");
  }
  console.log(`   ok: client=${cursorClient.id} setup bundle prompts contain URL+token+bridge command`);

  log("4. Real Streamable HTTP MCP handshake (cursor auto-match + totalCalls)");
  const beforeCalls = (await ctx.request("GET", "/api/state", { headers: ctx.uiHeaders() }))
    .json.clients.find((client) => client.id === cursorClient.id).totalCalls;
  const httpSession = await withTimeout(
    ctx.runMcpHandshake(cursorToken, "Cursor"),
    STEP_TIMEOUT_MS,
    "http mcp handshake"
  );
  const afterCursor = await withTimeout(
    ctx.request("GET", "/api/state", { headers: ctx.uiHeaders() }),
    STEP_TIMEOUT_MS,
    "state after mcp"
  );
  const cursorAfter = afterCursor.json.clients.find((client) => client.id === cursorClient.id);
  assert.equal(cursorAfter.status, "connected", `expected connected, got ${cursorAfter.status}`);
  assert.equal(cursorAfter.iconKey, "cursor", `expected cursor icon, got ${cursorAfter.iconKey}`);
  assert.equal(cursorAfter.detectedClientName, "Cursor");
  assert.equal(cursorAfter.transport, "http");
  assert.ok(cursorAfter.firstSeenAt, "firstSeenAt not set");
  assert.ok(cursorAfter.lastSeenAt, "lastSeenAt not set");
  // Only real tool invocations count (initialize / tools/list are not calls).
  assert.equal(cursorAfter.totalCalls, beforeCalls + 1, `expected ${beforeCalls + 1} calls, got ${cursorAfter.totalCalls}`);
  assert.ok(httpSession.sessionId);
  // A second tool call on the same session must increment again.
  const secondCall = await ctx.mcpPost(
    cursorToken,
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "agent_relay_session", arguments: { action: "status" } } },
    httpSession.sessionId,
    { "mcp-protocol-version": "2025-06-18" }
  );
  assert.equal(secondCall.status, 200);
  const afterSecond = await ctx.request("GET", "/api/state", { headers: ctx.uiHeaders() });
  const cursorSecond = afterSecond.json.clients.find((client) => client.id === cursorClient.id);
  assert.equal(cursorSecond.totalCalls, beforeCalls + 2, `expected ${beforeCalls + 2} calls, got ${cursorSecond.totalCalls}`);
  // Session hijack protection (#45 contract): another authenticated client's session id is
  // indistinguishable from an expired/nonexistent one — same 404 + same message, never executed,
  // while the owning client can keep using its session.
  const otherCreated = await ctx.request("POST", "/api/clients", {
    headers: ctx.uiHeaders(),
    body: { label: "Other Client" },
  });
  const hijack = await ctx.mcpPost(
    otherCreated.json.token,
    { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
    httpSession.sessionId,
    { "mcp-protocol-version": "2025-06-18" }
  );
  const bogusSession = await ctx.mcpPost(
    otherCreated.json.token,
    { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} },
    "qa-nonexistent-session-id",
    { "mcp-protocol-version": "2025-06-18" }
  );
  const expiredMessage = "MCP session not found or expired. Call initialize again to create a new session.";
  assert.equal(hijack.status, 404, `session hijack should be rejected with 404, got ${hijack.status}`);
  assert.equal(hijack.json?.error?.message, expiredMessage, `hijack error message drifted: ${hijack.text.slice(0, 200)}`);
  assert.equal(hijack.json?.result, undefined, "hijacked tools/list must not execute");
  assert.equal(bogusSession.status, hijack.status, "nonexistent session must be indistinguishable from a foreign one");
  assert.equal(bogusSession.json?.error?.message, hijack.json?.error?.message, "nonexistent session message must match the foreign-session message");
  const ownerStillUsable = await ctx.mcpPost(
    cursorToken,
    { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} },
    httpSession.sessionId,
    { "mcp-protocol-version": "2025-06-18" }
  );
  assert.equal(ownerStillUsable.status, 200, `owning client must keep using its session, got ${ownerStillUsable.status}: ${ownerStillUsable.text.slice(0, 200)}`);
  await ctx.request("DELETE", `/api/clients/${otherCreated.json.client.id}`, { headers: ctx.uiHeaders() });
  console.log(`   ok: session=${httpSession.sessionId} icon=${cursorAfter.iconKey} calls=${cursorSecond.totalCalls}`);

  log("5. Paused client -> 403, invalid token -> 401");
  const paused = await withTimeout(
    ctx.request("PATCH", `/api/clients/${cursorClient.id}`, {
      headers: ctx.uiHeaders(),
      body: { enabled: false },
    }),
    STEP_TIMEOUT_MS,
    "pause client"
  );
  assert.equal(paused.status, 200);
  assert.equal(paused.json.client.status, "paused");
  assert.equal(paused.json.client.enabled, false);
  const pausedInit = await ctx.mcpPost(cursorToken, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Cursor", version: "1" } },
  });
  assert.equal(pausedInit.status, 403, `paused client should get 403, got ${pausedInit.status}`);
  assert.equal(pausedInit.json.error.code, -32001);
  const invalidInit = await ctx.mcpPost("ast_00000000000000000000000000000000", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Cursor", version: "1" } },
  });
  assert.equal(invalidInit.status, 401, `invalid token should get 401, got ${invalidInit.status}`);
  const resumed = await ctx.request("PATCH", `/api/clients/${cursorClient.id}`, {
    headers: ctx.uiHeaders(),
    body: { enabled: true },
  });
  assert.equal(resumed.json.client.status, "connected", "re-enabled client should return to connected");
  console.log("   ok: 403 paused, 401 invalid, re-enable restores connected");

  ctx.cursorClient = cursorClient;
  ctx.cursorToken = cursorToken;
}
