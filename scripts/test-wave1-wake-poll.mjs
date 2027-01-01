/**
 * Wave 1 Track B — lock strategy wakeupMode="batch" against per-call individual overrides,
 * relax Mode B 120s poll cap for long-timeout hosts, and clean obsolete Mode B prompts.
 * Runs in-process on port 0 / InMemoryTransport with explicit test timeouts and full cleanup.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { createRelayMcpServer } from "../src/daemon/mcp-factory.mjs";
import { registerPollTool } from "../src/daemon/mcp-tools/poll.mjs";
import { buildClientSetupBundle } from "../src/core/clients-setup.mjs";
import { upsertCodexTomlMcp } from "../src/core/upstream-hosts/markers.mjs";
import {
  buildMcpEntry,
  findHostDescriptor,
  readHostConfiguredToolTimeoutSec,
} from "../src/core/upstream-hosts/catalog.mjs";
import {
  WAKE_MODE_MCP_LONG_POLL,
  WAKE_MODE_TERMINAL_DOORBELL,
  effectiveAskWaitSec,
  pollWakeGuidance,
  resolveBlockingWaitBudget,
  resolveWakeMode,
  wakeModeGuidance,
  wakeReplyLine,
} from "../src/core/upstream/wake-mode.mjs";

const TIMEOUT = 30_000;
const LOOPBACK_MCP = "http://127.0.0.1:45678/mcp";

function tempDir(t, prefix = "astand-wave1-b-") {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, prefix));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function writeText(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

test("Wave1B pure budget: Mode B relaxes 120s cap only for toolTimeoutSec >= 180, Mode A stays 120", { timeout: 8000 }, () => {
  assert.deepEqual(resolveBlockingWaitBudget({ wakeMode: "mcp_long_poll", toolTimeoutSec: 900 }), {
    wakeMode: "mcp_long_poll", toolTimeoutSec: 900, maxWaitSec: 800, defaultWaitSec: 600,
  });
  assert.deepEqual(resolveBlockingWaitBudget({ wakeMode: "mcp_long_poll", toolTimeoutSec: 600 }), {
    wakeMode: "mcp_long_poll", toolTimeoutSec: 600, maxWaitSec: 540, defaultWaitSec: 540,
  });
  for (const timeout of [180, 120, 179, 60, 0, null, undefined, NaN]) {
    const b = resolveBlockingWaitBudget({ wakeMode: "mcp_long_poll", toolTimeoutSec: timeout });
    assert.equal(b.maxWaitSec, 120, `timeout=${timeout} must keep 120 cap`);
    assert.equal(b.defaultWaitSec, 120);
  }
  assert.equal(resolveBlockingWaitBudget({ wakeMode: "mcp_long_poll", toolTimeoutSec: 5000 }).maxWaitSec, 800);
  const modeA = resolveBlockingWaitBudget({ wakeMode: "terminal_doorbell", toolTimeoutSec: 900 });
  assert.equal(modeA.maxWaitSec, 120);
  assert.equal(modeA.defaultWaitSec, 120);

  const bWake = { wakeMode: "mcp_long_poll", ...resolveBlockingWaitBudget({ wakeMode: "mcp_long_poll", toolTimeoutSec: 900 }) };
  assert.equal(effectiveAskWaitSec(bWake, undefined), 600);
  assert.equal(effectiveAskWaitSec(bWake, null), 600);
  assert.equal(effectiveAskWaitSec(bWake, 450), 450);
  assert.equal(effectiveAskWaitSec(bWake, 1200), 800);
  assert.equal(effectiveAskWaitSec(bWake, 0), 0);
  assert.equal(effectiveAskWaitSec(undefined, bWake), 600, "legacy arg order still supported");
  assert.equal(effectiveAskWaitSec(1200, bWake), 800);
  assert.equal(effectiveAskWaitSec(modeA, undefined), 0);
  assert.equal(effectiveAskWaitSec(modeA, 500), 120);

  const base = { wakeMode: WAKE_MODE_MCP_LONG_POLL, hostKey: "codex" };
  assert.match(pollWakeGuidance(base, "batch", { locked: true }), /（已由用户策略锁定，不可覆盖）/);
  assert.doesNotMatch(pollWakeGuidance(base, "individual"), /已由用户策略锁定/);

  const guidanceB = wakeModeGuidance("mcp_long_poll", "codex");
  assert.match(guidanceB, /agent_relay_poll/);
  assert.match(guidanceB, /句柄|handle/i);
  assert.match(guidanceB, /wait-job\.mjs/);
  assert.doesNotMatch(guidanceB, /发一句|继续|门铃|Doorbell \(/);
  const replyB = wakeReplyLine({ wakeMode: "mcp_long_poll", hostKey: "codex", asyncBackgroundMode: true }, { jobId: "job_abc" });
  assert.match(replyB, /agent_relay_poll\(jobIds=\["job_abc"\]/);
  assert.doesNotMatch(replyB, /发一句|继续|门铃|doorbell|wait-job\.mjs|rearm/i);
  assert.match(wakeReplyLine({ wakeMode: "terminal_doorbell" }), /门铃/);
});

test("Wave1B prompts: setup, rules, skill and recovery docs drop proactive '继续' prompts, keep user recovery", { timeout: 8000 }, () => {
  const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
  const setup = buildClientSetupBundle({ iconKey: "codex", label: "Codex CLI" }, "fixture-token", {
    httpUrl: LOOPBACK_MCP, bridgeScript: "stdio-bridge.mjs", rulesFile: "AGENTS.md", skillsFile: "SKILL.md",
  });
  for (const text of [setup.promptZh, setup.promptEn]) {
    assert.match(text, /agent_relay_poll/);
    assert.match(text, /600/);
    assert.match(text, /800/);
    assert.doesNotMatch(text, /稍后请发一句|发一句「继续」|proactively ask the user to send|proactively tell the user/);
  }
  const rules = read("../plugin/rules/AGENTS.md");
  const skill = read("../plugin/skills/agent-relay/SKILL.md");
  const ref = read("../plugin/skills/agent-relay/references/async-and-recovery.md");
  for (const text of [rules, skill, ref]) {
    assert.doesNotMatch(text, /稍后请发一句『继续』|send one short 'continue' message later/);
    assert.match(text, /agent_relay_poll/);
  }
  assert.match(rules, /600/);
  assert.match(rules, /800/);
  assert.match(ref, /user-initiated recovery/i);
  assert.match(ref, /On “继续” or a status request, look up recovery \*\*once\*\*/);
});

test("Wave1B catalog: timeout metadata, stdio entries carry timeout without HTTP fields, owned config reader fails closed", { timeout: 10000 }, (t) => {
  const home = tempDir(t, "astand-wave1-home-");
  const env = {};
  const expectedMeta = {
    antigravity: { key: "timeoutSeconds", unit: "s", value: 900 },
    codex: { key: "tool_timeout_sec", unit: "s", value: 900 },
    "claude-code": { key: "timeout", unit: "ms", value: 900000 },
    opencode: { key: "timeout", unit: "ms", value: 900000 },
  };
  for (const [id, meta] of Object.entries(expectedMeta)) {
    const desc = findHostDescriptor(id, { homeDir: home, env });
    assert.deepEqual(desc.toolTimeout, meta, id);
    const stdio = buildMcpEntry(desc, { transport: "stdio", url: LOOPBACK_MCP, token: "tok_stdio_1", bridgeScript: "bridge.mjs" });
    assert.equal(stdio[meta.key], meta.value, `${id} stdio timeout`);
    assert.equal(stdio.url, undefined);
    assert.equal(stdio.serverUrl, undefined);
    assert.equal(stdio.headers, undefined);
    assert.equal(stdio.http_headers, undefined);
    assert.equal(stdio.type === "http" || stdio.type === "remote", false);
  }

  const opts = { env, home };
  const token = "ast_slot_token_codex_123";
  const codexDesc = findHostDescriptor("codex", { homeDir: home, env });
  const writeCodex = (entry) => writeText(codexDesc.mcp.path, upsertCodexTomlMcp("", entry).content);

  writeCodex(buildMcpEntry(codexDesc, { transport: "http", url: LOOPBACK_MCP, token }));
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "codex", token, ...opts }), 900);
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "codex", token: "ast_wrong_slot_token", ...opts }), null);
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "codex", token: "", ...opts }), null);

  // Custom configured timeout values are read from the owned section.
  const custom600 = upsertCodexTomlMcp(fs.readFileSync(codexDesc.mcp.path, "utf8").replace("tool_timeout_sec = 900", "tool_timeout_sec = 600"), {});
  writeText(codexDesc.mcp.path, upsertCodexTomlMcp("", buildMcpEntry(codexDesc, { transport: "http", url: LOOPBACK_MCP, token })).content.replace("tool_timeout_sec = 900", "tool_timeout_sec = 600"));
  assert.ok(custom600.ok);
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "codex", token, ...opts }), 600);

  // Missing timeout field, foreign URL, malformed TOML all fail closed to null.
  writeText(codexDesc.mcp.path, fs.readFileSync(codexDesc.mcp.path, "utf8").replace(/^\s*tool_timeout_sec\s*=\s*\d+.*\n/m, ""));
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "codex", token, ...opts }), null);
  writeCodex(buildMcpEntry(codexDesc, { transport: "http", url: "https://foreign.invalid/mcp", token }));
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "codex", token, ...opts }), null);
  writeText(codexDesc.mcp.path, "[mcp_servers.a-stand\nbroken");
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "codex", token, ...opts }), null);

  // Codex stdio TOML entry also carries timeout and matches by --token arg.
  writeCodex(buildMcpEntry(codexDesc, { transport: "stdio", url: LOOPBACK_MCP, token, bridgeScript: "/opt/bridge/stdio-bridge.mjs" }));
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "codex", token, ...opts }), 900);

  // Antigravity JSON (s), Claude Code JSON (ms -> s), OpenCode container "mcp" (ms -> s).
  const agyDesc = findHostDescriptor("antigravity", { homeDir: home, env });
  writeJson(agyDesc.mcp.path, { mcpServers: { "a-stand": { ...buildMcpEntry(agyDesc, { transport: "http", url: LOOPBACK_MCP, token }), timeoutSeconds: 300 } } });
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "antigravity", token, ...opts }), 300);
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "antigravity", token: "other-token", ...opts }), null);

  const ccDesc = findHostDescriptor("claude-code", { homeDir: home, env });
  writeJson(ccDesc.mcp.path, { mcpServers: { "a-stand": buildMcpEntry(ccDesc, { transport: "http", url: LOOPBACK_MCP, token }) } });
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "claude-code", token, ...opts }), 900);

  const ocDesc = findHostDescriptor("opencode", { homeDir: home, env });
  writeJson(ocDesc.mcp.path, { mcp: { "a-stand": buildMcpEntry(ocDesc, { transport: "http", url: LOOPBACK_MCP, token }) } });
  assert.equal(readHostConfiguredToolTimeoutSec({ hostId: "opencode", token, ...opts }), 900);
});

test("Wave1B ClientRegistry: toolTimeoutSec validated on create/load/update and surfaced in #public", { timeout: 10000 }, (t) => {
  const dir = tempDir(t);
  const store = new RelayStore(dir);
  const registry = new ClientRegistry(store, dir);
  const auto = registry.create({ label: "Auto" });
  assert.equal(auto.client.toolTimeoutSec, 0);
  const created = registry.create({ label: "Codex", iconKey: "codex", toolTimeoutSec: 900 });
  assert.equal(created.client.toolTimeoutSec, 900);
  for (const bad of [59, 901, 60.5, "not-a-number"]) {
    assert.throws(() => registry.create({ toolTimeoutSec: bad }), (err) => err.status === 400);
  }
  assert.throws(() => registry.update(created.client.id, { toolTimeoutSec: 901 }), (err) => err.status === 400);
  assert.equal(registry.update(created.client.id, { toolTimeoutSec: 600 }).client.toolTimeoutSec, 600);
  assert.equal(registry.update(created.client.id, { toolTimeoutSec: 0 }).client.toolTimeoutSec, 0);
  registry.update(created.client.id, { toolTimeoutSec: 300 });
  const reloaded = new ClientRegistry(new RelayStore(dir), dir);
  assert.equal(reloaded.getPublic(created.client.id).toolTimeoutSec, 300);
});

test("Wave1B poll individual loop: extra.signal abort stops waiting timers without touching subagent jobs", { timeout: 8000 }, async () => {
  let handler;
  const server = { registerTool(_name, _meta, fn) { handler = fn; } };
  let pollManyCalls = 0;
  const orchestrator = {
    poll: async () => ({ status: "running", text: "running" }),
    pollMany: async () => { pollManyCalls += 1; return { status: "running_checkin", text: "snapshot" }; },
  };
  registerPollTool(server, {
    orchestrator,
    clientId: "cli_test",
    recordCall() {},
    getWakeInfo: () => ({ wakeMode: WAKE_MODE_MCP_LONG_POLL }),
    getWakeupMode: () => "individual",
    getWaitBudget: () => ({ wakeMode: "mcp_long_poll", toolTimeoutSec: 900, maxWaitSec: 800, defaultWaitSec: 600 }),
  });
  const controller = new AbortController();
  const started = Date.now();
  const pending = handler({ jobIds: ["job_a", "job_b"], waitSec: 30, detail: "summary", wakeupMode: "individual" }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 150);
  const res = await pending;
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `abort must stop the 30s individual loop promptly, took ${elapsed}ms`);
  assert.equal(pollManyCalls, 1);
  assert.equal(res._meta.wakeupMode, "individual");
  assert.equal(res._meta.wakeupModeLocked, false);
  assert.equal(res._meta.maxWaitSec, 800);
  assert.equal(res._meta.effectiveWaitSec, 30);
});

test("Wave1B factory budget from host config file: 900s tool_timeout_sec relaxes Mode B to 600/800", { timeout: TIMEOUT }, async (t) => {
  const home = tempDir(t, "astand-wave1-host-");
  const dir = tempDir(t);
  const store = new RelayStore(dir);
  const telemetry = new TelemetryLogger(dir);
  const orchestrator = new RelayOrchestrator(store, telemetry);
  const registry = new ClientRegistry(store, dir);
  const slot = registry.create({ label: "Codex", iconKey: "codex" });
  const desc = findHostDescriptor("codex", { homeDir: home, env: {} });
  writeText(desc.mcp.path, upsertCodexTomlMcp("", buildMcpEntry(desc, { transport: "http", url: LOOPBACK_MCP, token: slot.token })).content);
  // Point the written TOML's url to the real loopback format check (LOOPBACK_MCP is loopback /mcp).
  store.updateTopSettings({ asyncBackgroundMode: true });
  const mcpServer = createRelayMcpServer({
    store, telemetry, orchestrator, clientRegistry: registry, clientId: slot.client.id, homeDir: home, env: {},
  });
  const client = new Client({ name: "codex_cli", version: "1.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([mcpServer.connect(serverT), client.connect(clientT)]);
    const st = JSON.parse((await client.callTool({ name: "agent_relay_session", arguments: { action: "status" } })).content[0].text);
    assert.equal(st.wakeMode, WAKE_MODE_MCP_LONG_POLL);
    assert.equal(st.maxBlockingWaitSec, 800);
    assert.equal(st.defaultBlockingWaitSec, 600);
    assert.equal(st.toolTimeoutSec, 900);
    assert.equal(st.limits.maxBlockingWaitSec, 800);
    assert.equal(st.limits.defaultBlockingWaitSec, 600);
    assert.equal(st.limits.toolTimeoutSec, 900);
  } finally {
    try { await client.close(); } catch {}
    try { await mcpServer.close(); } catch {}
    try { await orchestrator.shutdown(); } catch {}
  }
});

test("Wave1B MCP end-to-end: batch lock meta, dynamic budget forwarding, zero Mode B doorbell/rearm/继续 leaks", { timeout: TIMEOUT }, async (t) => {
  const dir = tempDir(t);
  const store = new RelayStore(dir);
  const telemetry = new TelemetryLogger(dir);
  const orchestrator = new RelayOrchestrator(store, telemetry);
  const clientRegistry = new ClientRegistry(store, dir);
  const codex = clientRegistry.create({ label: "Codex lead", iconKey: "codex", toolTimeoutSec: 900 });
  const cursor = clientRegistry.create({ label: "Cursor lead", iconKey: "cursor" });

  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  orchestrator.engines.codex.runTurn = async (options) => {
    const prompt = String(options.prompt || "");
    const sessionId = `fixture-${Math.random().toString(36).slice(2, 10)}`;
    options.onSessionReady?.(sessionId);
    if (prompt.includes("SLOW_GATE")) await slowGate;
    return { sessionId, text: "fixture done", resolvedModel: "fixture-codex", elapsedMs: 2, usage: { cacheReported: false } };
  };
  orchestrator.getDashboardState = async () => ({
    engines: { codex: { installed: true, loggedIn: true, status: "ready", version: "9.9.9" } },
    cliAccounts: { codex: [{ id: "default", label: "默认账号", enabled: true, isDefault: true, loggedIn: true, status: "ready" }] },
    cliAccountProfiles: { codex: [{ id: "default", label: "默认账号", enabled: true, isDefault: true, loggedIn: true, status: "ready" }] },
  });
  store.updateTopSettings({ enabled: true, asyncBackgroundMode: true, roles: { oracle: { queue: ["cli:codex:gpt-5-codex"] }, hephaestus: { queue: ["cli:codex:gpt-5-codex"] } } });

  const seen = { ask: [], poll: [], pollMany: [], suspend: [] };
  const origAsk = orchestrator.ask.bind(orchestrator);
  const origPoll = orchestrator.poll.bind(orchestrator);
  const origPollMany = orchestrator.pollMany.bind(orchestrator);
  let forceQueueFull = false;
  orchestrator.ask = (opts) => {
    seen.ask.push(opts);
    if (forceQueueFull) return Promise.resolve({ blocked: true, status: "queue_full", text: "Queue full right now" });
    return origAsk(opts);
  };
  orchestrator.poll = (id, opts) => { seen.poll.push(opts); return origPoll(id, opts); };
  orchestrator.pollMany = (ids, opts) => { seen.pollMany.push(opts); return origPollMany(ids, opts); };
  orchestrator.suspendWait = async (jobId, clientId, opts) => {
    seen.suspend.push({ jobId, clientId, opts });
    return {
      ok: true, status: "running", jobId,
      doorbell: `node "wait-job.mjs" --data-dir "${dir}" ${jobId}`,
      rearm: `node "wait-job.mjs" --rearm ${jobId}`,
      text: `[SUSPENDED_WAIT] Job ${jobId} is waiting for ACP background output. Run the doorbell: node "wait-job.mjs" ${jobId}`,
    };
  };

  const clients = [];
  let server;
  const connect = async (token, name) => {
    const client = new Client({ name, version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.mcpUrl()), { requestInit: { headers: { Authorization: "Bearer " + token } } }),
      { timeout: 5000 }
    );
    return client;
  };
  const call = (client, name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 15000 });
  const setStrategyWake = (mode) => {
    const active = store.settings.smartStrategies.find((s) => s.id === store.settings.activeStrategyId);
    active.wakeupMode = mode;
    store.saveSettings();
  };

  try {
    server = await createDaemonHttpServer({ store, telemetry, orchestrator, clientRegistry, port: 0 });
    const codexClient = await connect(codex.token, "codex_cli");
    const cursorClient = await connect(cursor.token, "Cursor");
    setStrategyWake("batch");

    const st = JSON.parse((await call(codexClient, "agent_relay_session", { action: "status" })).content[0].text);
    assert.equal(st.wakeupMode, "batch");
    assert.equal(st.wakeupModeLocked, true);
    assert.equal(st.maxBlockingWaitSec, 800);
    assert.equal(st.defaultBlockingWaitSec, 600);
    assert.equal(st.toolTimeoutSec, 900);
    assert.equal(st.limits.wakeupMode, "batch");
    assert.equal(st.limits.wakeupModeLocked, true);
    assert.equal(st.limits.maxBlockingWaitSec, 800);
    assert.equal(st.limits.defaultBlockingWaitSec, 600);
    assert.equal(st.limits.toolTimeoutSec, 900);

    const stCur = JSON.parse((await call(cursorClient, "agent_relay_session", { action: "status" })).content[0].text);
    assert.equal(stCur.maxBlockingWaitSec, 120);
    assert.equal(stCur.defaultBlockingWaitSec, 120);
    assert.equal(stCur.wakeupMode, "batch");
    assert.equal(stCur.wakeupModeLocked, true);

    // Omitted waitSec on Mode B 900s-timeout host uses defaultWaitSec=600 and maxWaitMs=800000.
    const fastDone = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "w1-fast", cwd: dir, prompt: "fast Wave1", title: "W1FAST" });
    assert.match(fastDone.content[0].text, /fixture done/);
    assert.equal(seen.ask.at(-1).waitSec, 600);
    assert.equal(seen.ask.at(-1).maxWaitMs, 800000);
    assert.equal(seen.ask.at(-1).wakeMode, WAKE_MODE_MCP_LONG_POLL);

    // Async launches on two jobs for individual/lock poll checks.
    const fastA = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "w1-a", cwd: dir, prompt: "fast A", waitSec: 0 });
    const slowA = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "w1-s", cwd: dir, prompt: "SLOW_GATE W1", waitSec: 0 });
    assert.doesNotMatch(slowA.content[0].text, /wait-job\.mjs|Doorbell \(|doorbell|rearm|发一句|继续/i);
    const fastId = fastA.content[0].text.match(/Job (job_[a-f0-9]+)/)?.[1];
    const slowId = slowA.content[0].text.match(/Job (job_[a-f0-9]+)/)?.[1];
    assert.ok(fastId && slowId);

    // Strategy batch locks out per-call individual override (no throw, batch execution).
    const t0 = Date.now();
    const locked = await call(codexClient, "agent_relay_poll", { jobIds: [fastId, slowId], waitSec: 2, wakeupMode: "individual" });
    assert.ok(Date.now() - t0 >= 1500, "locked batch must run batch path");
    assert.deepEqual(Object.keys(locked._meta).sort(), [
      "effectiveWaitSec", "maxWaitSec", "requestedWakeupMode", "strategyWakeupMode",
      "wakeMode", "wakeupMode", "wakeupModeLocked", "wakeupModeOverrideIgnored",
    ]);
    assert.equal(locked._meta.wakeupMode, "batch");
    assert.equal(locked._meta.strategyWakeupMode, "batch");
    assert.equal(locked._meta.wakeupModeLocked, true);
    assert.equal(locked._meta.requestedWakeupMode, "individual");
    assert.equal(locked._meta.wakeupModeOverrideIgnored, true);
    assert.equal(locked._meta.effectiveWaitSec, 2);
    assert.equal(locked._meta.maxWaitSec, 800);
    assert.match(locked.content[0].text, /^\[WAKEUP_MODE_LOCKED\] 当前用户策略已锁定 wakeupMode="batch"（成批统一），已忽略本次 wakeupMode="individual" 覆盖。/);
    assert.match(locked.content[0].text, /（已由用户策略锁定，不可覆盖）/);

    // Detailed check-in poll in Mode B strips rearm/wait-job/doorbell lines and passes maxWaitMs/wakeMode.
    const inspect = await call(codexClient, "agent_relay_poll", { jobId: slowId, waitSec: 0, detail: "full" });
    assert.match(inspect.content[0].text, /STILL RUNNING/);
    assert.doesNotMatch(inspect.content[0].text, /wait-job\.mjs|Doorbell \(|doorbell|re-?arm|重新挂钟/i);
    assert.equal(seen.poll.at(-1).maxWaitMs, 800000);
    assert.equal(seen.poll.at(-1).wakeMode, WAKE_MODE_MCP_LONG_POLL);

    // suspend_wait in Mode B never leaks doorbell/rearm and forwards budget.
    const susp = await call(codexClient, "agent_relay_session", { action: "suspend_wait", jobId: slowId });
    assert.match(susp.content[0].text, /agent_relay_poll/);
    assert.doesNotMatch(susp.content[0].text, /wait-job\.mjs|Doorbell \(|doorbell|rearm/i);
    assert.equal(seen.suspend.at(-1).opts.maxWaitMs, 800000);
    assert.equal(seen.suspend.at(-1).opts.wakeMode, WAKE_MODE_MCP_LONG_POLL);

    // Non-locked individual strategy still returns on the first terminal job quickly.
    setStrategyWake("individual");
    const indiv = await call(codexClient, "agent_relay_poll", { jobIds: [fastId, slowId], waitSec: 10 });
    assert.equal(indiv._meta.wakeupMode, "individual");
    assert.equal(indiv._meta.wakeupModeLocked, false);
    assert.equal(indiv._meta.wakeupModeOverrideIgnored, false);

    // Blocked non-job results suppress wakeReplyLine.
    forceQueueFull = true;
    const qf = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "w1-qf", cwd: dir, prompt: "should block" });
    assert.equal(qf.content[0].text, "Queue full right now");
    forceQueueFull = false;
  } finally {
    try { releaseSlow(); } catch {}
    for (const client of clients) { try { await client.close(); } catch {} }
    try { await server?.close(); } catch {}
    try { await orchestrator.shutdown(); } catch {}
  }
});
