/**
 * Scenario: the MCP transports and the client teardown.
 *
 * Steps 6-8 of the v2 daemon end-to-end suite:
 *   6. the real child-process `dist/stdio-bridge.mjs` (codex auto-match, EOF keeps the daemon alive)
 *   7. SSE `/api/events` `state_changed` on a client update
 *   8. client delete + job detail route
 */
import assert from "node:assert/strict";
import { waitFor, withTimeout } from "../../fixtures/http.mjs";
import { STEP_TIMEOUT_MS } from "./context.mjs";

export async function runMcpTransport(ctx) {
  const log = (step) => console.log(`\n=== ${step}`);

  log("6. Real child-process dist/stdio-bridge.mjs (codex auto-match, EOF leaves daemon alive)");
  const codexCreated = await withTimeout(
    ctx.request("POST", "/api/clients", { headers: ctx.uiHeaders(), body: { label: "Codex Bridge" } }),
    STEP_TIMEOUT_MS,
    "create codex client"
  );
  const codexClient = codexCreated.json.client;
  const codexToken = codexCreated.json.token;
  const bridge = ctx.startBridge(ctx.info.mcpUrl, codexToken);
  try {
    bridge.send({
      jsonrpc: "2.0",
      id: 101,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex_cli", version: "0.9.1" },
      },
    });
    const initMsg = await bridge.waitFor(101);
    assert.ok(initMsg.result, `bridge initialize failed: ${JSON.stringify(initMsg).slice(0, 300)}`);

    bridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    bridge.send({ jsonrpc: "2.0", id: 102, method: "tools/list", params: {} });
    const listMsg = await bridge.waitFor(102);
    const bridgeTools = (listMsg.result?.tools || []).map((tool) => tool.name).sort();
    assert.deepEqual(bridgeTools, [
      "agent_relay_ask",
      "agent_relay_extensions",
      "agent_relay_plugins",
      "agent_relay_poll",
      "agent_relay_pricing",
      "agent_relay_providers_and_queue",
      "agent_relay_session",
    ]);

    // One real tool call over the bridge so recordCall(transportKind="stdio-bridge") is exercised.
    bridge.send({
      jsonrpc: "2.0",
      id: 103,
      method: "tools/call",
      params: { name: "agent_relay_session", arguments: { action: "status" } },
    });
    const bridgeCall = await bridge.waitFor(103);
    assert.ok(bridgeCall.result, `bridge tools/call failed: ${JSON.stringify(bridgeCall).slice(0, 300)}`);

    await waitFor(async () => {
      const state = await ctx.request("GET", "/api/state", { headers: ctx.uiHeaders() });
      const row = state.json.clients.find((client) => client.id === codexClient.id);
      return row?.status === "connected" && row?.transport === "stdio-bridge";
    }, STEP_TIMEOUT_MS, "codex bridge handshake recorded");

    const state = await ctx.request("GET", "/api/state", { headers: ctx.uiHeaders() });
    const codexRow = state.json.clients.find((client) => client.id === codexClient.id);
    assert.equal(codexRow.iconKey, "codex", `expected codex icon, got ${codexRow.iconKey}`);
    assert.equal(codexRow.transport, "stdio-bridge");
    assert.equal(codexRow.status, "connected");
    assert.equal(codexRow.detectedClientName, "codex_cli");
    assert.equal(codexRow.totalCalls, 1, `expected exactly 1 bridged tool call, got ${codexRow.totalCalls}`);

    bridge.closeStdin();
    const exitCode = await withTimeout(bridge.exited, STEP_TIMEOUT_MS, "bridge exit");
    assert.equal(exitCode, 0, `bridge should exit 0 on stdin EOF, got ${exitCode}`);
    // The resident daemon must survive the bridge closing.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const healthAfter = await withTimeout(
      ctx.request("GET", "/api/health"),
      STEP_TIMEOUT_MS,
      "health after bridge EOF"
    );
    assert.equal(healthAfter.status, 200, "daemon died after bridge EOF");
    assert.equal(healthAfter.json.ok, true);
    assert.equal(healthAfter.json.pid, ctx.healthPid, "daemon pid changed after bridge EOF");
    console.log(`   ok: codex icon matched, bridge exit=${exitCode}, daemon pid=${healthAfter.json.pid} still alive`);
  } finally {
    try {
      bridge.child.kill();
    } catch {}
  }

  log("7. SSE /api/events state_changed on client update");
  const events = [];
  const sse = await withTimeout(
    ctx.openSse((payload) => events.push(payload)),
    STEP_TIMEOUT_MS,
    "sse open"
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const ssePatch = await ctx.request("PATCH", `/api/clients/${codexClient.id}`, {
      headers: ctx.uiHeaders(),
      body: { customName: "Codex SSE" },
    });
    assert.equal(ssePatch.status, 200);
    await waitFor(() => events.some((event) => /client_updated|client_changed/.test(event.reason || "")), STEP_TIMEOUT_MS, "state_changed event");
    const evt = events.find((event) => /client_updated|client_changed/.test(event.reason || ""));
    assert.equal(typeof evt.ts, "number");
    console.log(`   ok: SSE event reason=${evt.reason} ts=${evt.ts}`);
  } finally {
    sse.close();
  }

  log("8. Client delete + job detail route");
  const jobDetail = await ctx.request("GET", "/api/jobs/job_does_not_exist", { headers: ctx.uiHeaders() });
  assert.equal(jobDetail.status, 200);
  assert.equal(jobDetail.json.ok, false);
  const deleted = await ctx.request("DELETE", `/api/clients/${codexClient.id}`, { headers: ctx.uiHeaders() });
  assert.equal(deleted.status, 200);
  const finalState = await ctx.request("GET", "/api/state", { headers: ctx.uiHeaders() });
  assert.ok(!finalState.json.clients.some((client) => client.id === codexClient.id), "deleted client still listed");
  const deletedTokenInit = await ctx.mcpPost(codexToken, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex", version: "1" } },
  });
  assert.equal(deletedTokenInit.status, 401, "deleted client token should be rejected");
  const missingSetup = await ctx.request("GET", "/api/clients/cli_ffffffffffff/setup", { headers: ctx.uiHeaders() });
  assert.equal(missingSetup.status, 404);
  console.log("   ok: delete revokes token, 404 for unknown client setup");
}
