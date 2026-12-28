/**
 * Scenario phase: boot the daemon and prove the master hard switch blocks.
 *
 * Covers steps 1-2 of the original monolithic E2E script: the offline CSP
 * guard, the engine fixtures, the daemon/MCP handshake and the default-OFF
 * master switch.
 */
import assert from "node:assert/strict";
import { prepareEngineFixtures } from "../../../fixtures/mock-cli.mjs";
import { E2E_TEST_ENTRY } from "../../../fixtures/paths.mjs";
import { runDesktopHtmlStrictCsp } from "../desktop-csp.mjs";
import { runAcpActivity } from "../acp.mjs";
import { runDurableHandoff } from "../durable-handoff.mjs";
import { runWaitJobScript } from "../wait-job.mjs";
import { bootDaemon, daemonGet } from "./session.mjs";

export async function runBoot(ctx) {
  console.log("=== 1. Verifying dist/desktop.html offline CSP & v2 daemon MCP handshake ===");
  runDesktopHtmlStrictCsp();
  const { engineEnv, dshConfigPath, dshConfig } = prepareEngineFixtures(ctx.tmpData, E2E_TEST_ENTRY);
  ctx.engineEnv = engineEnv;
  ctx.dshConfigPath = dshConfigPath;
  ctx.dshConfig = dshConfig;
  // These fixtures own separate directories and subprocesses from the daemon under test.
  ctx.localChecks = Promise.allSettled([runWaitJobScript(), runDurableHandoff(), runAcpActivity()]);
  await bootDaemon(ctx, engineEnv);

  const health = await daemonGet(ctx, "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.pid, ctx.daemon.proc.pid);

  const toolNames = (await ctx.mcp.listTools()).map((tool) => tool.name).sort();
  console.log("Tools registered:", toolNames.join(", "));
  assert.deepEqual(toolNames, [
    "agent_relay_ask",
    "agent_relay_extensions",
    "agent_relay_plugins",
    "agent_relay_poll",
    "agent_relay_pricing",
    "agent_relay_providers_and_queue",
    "agent_relay_session",
  ]);
  assert.ok(!toolNames.some((name) => name.startsWith("agent_relay_ui_") || name === "agent_relay_console"),
    "Retired v1 app-only tools must not be exposed by the v2 daemon");
  console.log("v2 daemon startup, /api/health and Streamable HTTP MCP handshake PASSED.");

  console.log("\n=== 2. Testing Master Hard Switch (default OFF -> must block) ===");
  const blockedRes = await ctx.mcp.callTool({
    name: "agent_relay_ask",
    arguments: { role: "oracle", cwd: ctx.tmpWork, prompt: "hello" },
  });
  const blockedText = blockedRes.content[0].text;
  assert.ok(blockedText.includes("master switch is OFF"), `Expected hard block, got: ${blockedText}`);
  console.log("Hard switch block OK.");
}
