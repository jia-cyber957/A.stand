/**
 * Daemon session helpers for the E2E suite.
 *
 * The suite boots the resident daemon several times; every boot creates a
 * fresh client slot plus one MCP session, and every restart must drop the old
 * session first so the daemon never sees a dangling connection.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createApi, createMcpSession, LONG_CALL_TIMEOUT_MS, startDaemon, stopDaemon } from "../../../fixtures/daemon.mjs";
import { request } from "../../../fixtures/http.mjs";

/** The daemon must never inherit the desktop supervisor flags of the host. */
export function daemonEnv(engineEnv) {
  return {
    ...process.env,
    ...engineEnv,
    // `supervised` makes the daemon shut itself down when stdin ends (we spawn
    // it with stdio "ignore"), so the flags are always cleared explicitly.
    ASTAND_DESKTOP_SUPERVISED: "0",
    ASTAND_INSTALL_KIND: "",
    ASTAND_DESKTOP_VERSION: "",
    ASTAND_UPDATE_PUBLIC_KEY: "",
  };
}

/** Boot the daemon and open one MCP session for the E2E runner client. */
export async function bootDaemon(ctx, engineEnv) {
  ctx.daemon = await startDaemon({ dataDir: ctx.tmpData, env: daemonEnv(engineEnv) });
  ctx.api = createApi(ctx.daemon);
  const created = await ctx.api.raw("POST", "/api/clients", { label: "A.stand E2E Runner" });
  assert.equal(created.ok, true, `client creation failed: ${JSON.stringify(created).slice(0, 300)}`);
  ctx.mcp = createMcpSession(ctx.daemon, created.token);
  await ctx.mcp.connect("e2e-runner");
}

/** Stop the daemon and boot a fresh one (same data dir). */
export async function restartDaemon(ctx, engineEnv) {
  await ctx.mcp?.close();
  await stopDaemon(ctx.daemon);
  ctx.daemon = null;
  await bootDaemon(ctx, engineEnv);
}

/**
 * Call `agent_relay_ask` and follow the "still running" footer until the job
 * settles. A fresh quota observation can land during preflight, so the
 * strategy version is confirmed once and the call is retried.
 */
export async function askWithPoll(mcp, args) {
  let res = await mcp.callTool({ name: "agent_relay_ask", arguments: args }, LONG_CALL_TIMEOUT_MS);
  if (res.structuredContent?.status === "strategy_changed") {
    // A fresh quota observation can land during preflight. Confirm that version and retry once.
    const { version } = res.structuredContent.strategySync;
    assert.ok(Number.isSafeInteger(version));
    res = await mcp.callTool({ name: "agent_relay_ask", arguments: { ...args, strategyVersion: version } }, LONG_CALL_TIMEOUT_MS);
  }
  let text = res.content[0].text;
  let polls = 0;
  while (text.includes("STILL RUNNING") && polls < 4) {
    const match = text.match(/jobId="([^"]+)"/);
    if (!match) break;
    console.log(`  [auto-poll #${++polls}] ${text.split("\n")[0]}`);
    res = await mcp.callTool({ name: "agent_relay_poll", arguments: { jobId: match[1] } }, LONG_CALL_TIMEOUT_MS);
    text = res.content[0].text;
  }
  return text;
}

/** Read one JSON file from the daemon data dir. */
export function readJson(ctx, filename) {
  return JSON.parse(fs.readFileSync(path.join(ctx.tmpData, filename), "utf8"));
}

/** Unauthenticated GET against the daemon. */
export function daemonGet(ctx, urlPath) {
  return request(ctx.daemon.info.port, "GET", urlPath);
}
