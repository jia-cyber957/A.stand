/**
 * Pool A #49: multi-host adaptive wake — Mode A (terminal_doorbell) vs Mode B (mcp_long_poll).
 * Backend core only: pure wake-mode judgement, ask/status exposure, waitSec contracts,
 * and poll batch/individual wakeupMode behaviour. Runs in-process on port 0, 30s watchdog.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import {
  MODE_B_DEFAULT_WAIT_SEC,
  WAKE_MODE_MCP_LONG_POLL,
  WAKE_MODE_TERMINAL_DOORBELL,
  effectiveAskWaitSec,
  normalizeWakeMode,
  resolveBlockingWaitBudget,
  resolveWakeMode,
} from "../src/core/orchestrator/wake-mode.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

const TIMEOUT = 30_000;
const CODEX = "cli:codex:gpt-5-codex";

function tempData(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-pool-a49-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("#49 pure wake-mode judgement: capable hosts, standard hosts, async-off, explicit override", { timeout: 8000 }, () => {
  // Mode A: doorbell-capable hosts with async background mode ON.
  for (const input of [
    { clientInfo: { name: "Antigravity" }, asyncBackgroundMode: true },
    { detectedClientName: "agy", asyncBackgroundMode: true },
    { brandKey: "antigravity", asyncBackgroundMode: true },
    { clientInfo: { name: "Claude Code" }, asyncBackgroundMode: true },
    { iconKey: "claude-code", asyncBackgroundMode: true },
  ]) {
    const wake = resolveWakeMode(input);
    assert.equal(wake.wakeMode, WAKE_MODE_TERMINAL_DOORBELL, JSON.stringify(input));
    assert.equal(wake.mode, "A");
  }
  // Mode B: standard MCP hosts even with async ON.
  for (const input of [
    { clientInfo: { name: "codex_cli" }, asyncBackgroundMode: true },
    { clientInfo: { name: "Cursor" }, asyncBackgroundMode: true },
    { clientInfo: { name: "Windsurf" }, asyncBackgroundMode: true },
    { clientInfo: { name: "VS Code / Cline" }, asyncBackgroundMode: true },
    { clientInfo: { name: "WorkBuddy" }, asyncBackgroundMode: true },
    { clientInfo: { name: "some-unknown-mcp-host" }, asyncBackgroundMode: true },
    { asyncBackgroundMode: true },
  ]) {
    const wake = resolveWakeMode(input);
    assert.equal(wake.wakeMode, WAKE_MODE_MCP_LONG_POLL, JSON.stringify(input));
    assert.equal(wake.mode, "B");
    assert.match(wake.guidance, /agent_relay_poll/);
    assert.match(wake.guidance, /不会承诺|no automatic background wakeup/);
  }
  // Codex Mode B stays in agent_relay_poll long-poll — never tells the user to send "继续".
  const codexGuidance = resolveWakeMode({ clientInfo: { name: "codex" }, asyncBackgroundMode: true }).guidance;
  assert.doesNotMatch(codexGuidance, /发一句|「继续」|『继续』|门铃/);
  assert.match(codexGuidance, /agent_relay_poll/);
  // asyncBackgroundMode OFF forces Mode B even for Antigravity.
  assert.equal(
    resolveWakeMode({ clientInfo: { name: "Antigravity" }, asyncBackgroundMode: false }).wakeMode,
    WAKE_MODE_MCP_LONG_POLL
  );
  assert.equal(resolveWakeMode({ clientInfo: { name: "Antigravity" } }).wakeMode, WAKE_MODE_MCP_LONG_POLL);
  // Explicit per-slot/host override wins both ways; invalid values fall through to auto.
  assert.equal(
    resolveWakeMode({ wakeMode: "terminal_doorbell", clientInfo: { name: "unknown-host" }, asyncBackgroundMode: false }).wakeMode,
    WAKE_MODE_TERMINAL_DOORBELL
  );
  assert.equal(
    resolveWakeMode({ wakeMode: "mcp_long_poll", clientInfo: { name: "Antigravity" }, asyncBackgroundMode: true }).wakeMode,
    WAKE_MODE_MCP_LONG_POLL
  );
  assert.equal(
    resolveWakeMode({ wakeMode: "carrier-pigeon", clientInfo: { name: "Antigravity" }, asyncBackgroundMode: true }).wakeMode,
    WAKE_MODE_TERMINAL_DOORBELL
  );
  assert.equal(normalizeWakeMode(" TERMINAL_DOORBELL "), WAKE_MODE_TERMINAL_DOORBELL);
  assert.equal(normalizeWakeMode("bogus"), "");
});

test("#49 effectiveAskWaitSec: explicit always wins, omitted splits A/B, waitSec=0 async on both", { timeout: 8000 }, () => {
  const a = resolveWakeMode({ clientInfo: { name: "Antigravity" }, asyncBackgroundMode: true });
  const b = resolveWakeMode({ clientInfo: { name: "codex_cli" }, asyncBackgroundMode: true });
  assert.equal(effectiveAskWaitSec(undefined, a), 0);
  assert.equal(effectiveAskWaitSec(undefined, b), MODE_B_DEFAULT_WAIT_SEC);
  assert.equal(effectiveAskWaitSec(null, b), MODE_B_DEFAULT_WAIT_SEC);
  for (const wake of [a, b]) {
    assert.equal(effectiveAskWaitSec(0, wake), 0, "waitSec=0 is immediate async on every host");
    assert.equal(effectiveAskWaitSec(30, wake), 30, "explicit waitSec>0 keeps its semantics");
    assert.equal(effectiveAskWaitSec(120, wake), 120);
  }
  // Dynamic Mode B budget from host tool timeout + (wakeInfo, waitSec) signature.
  const relaxed = { ...b, ...resolveBlockingWaitBudget({ wakeMode: b.wakeMode, toolTimeoutSec: 900 }) };
  assert.equal(relaxed.maxWaitSec, 800);
  assert.equal(relaxed.defaultWaitSec, 600);
  assert.equal(effectiveAskWaitSec(relaxed, undefined), 600);
  assert.equal(effectiveAskWaitSec(relaxed, 500), 500);
  assert.equal(effectiveAskWaitSec(relaxed, 900), 800, "explicit waitSec clamps to maxWaitSec");
  assert.equal(effectiveAskWaitSec(relaxed, 0), 0);
  assert.equal(effectiveAskWaitSec({ ...a, ...resolveBlockingWaitBudget({ wakeMode: a.wakeMode, toolTimeoutSec: 900 }) }, undefined), 0, "Mode A omitted stays async");
});

test("#49 bundled wake table follows the effective wait for both hosts with async on", { timeout: 8000 }, () => {
  const read = file => fs.readFileSync(new URL("../plugin/" + file, import.meta.url), "utf8");
  const rules = read("rules/AGENTS.md");
  const skill = read("skills/agent-relay/SKILL.md");
  const reference = read("skills/agent-relay/references/async-and-recovery.md");
  for (const name of ["Antigravity", "Codex"]) {
    const wake = resolveWakeMode({ clientInfo: { name }, asyncBackgroundMode: true });
    const mode = "`" + wake.wakeMode + "`";
    assert.ok(rules.includes(mode) && skill.includes(mode), "Undocumented wake mode: " + wake.wakeMode);
    const rows = reference.split(/\r?\n/).map(line => line.split("|").map(cell => cell.trim()))
      .filter(cells => cells[1] === mode);
    assert.deepEqual(rows.map(cells => cells[2]), [String(effectiveAskWaitSec(undefined, wake))], name);
  }
});

test("#49 MCP ask/status expose wakeMode; doorbell only for Mode A; poll batch vs individual", { timeout: TIMEOUT }, async (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const telemetry = new TelemetryLogger(dir);
  const orchestrator = new RelayOrchestrator(store, telemetry);
  const clientRegistry = new ClientRegistry(store, dir);

  const agy = clientRegistry.create({ label: "AG lead", iconKey: "antigravity" });
  const codex = clientRegistry.create({ label: "Codex lead", iconKey: "codex" });
  const cursor = clientRegistry.create({ label: "Cursor lead", iconKey: "cursor" });
  const unknown = clientRegistry.create({ label: "Mystery lead" });

  // Fixture engine: instant replies, except prompts containing SLOW_GATE park on a gate
  // the test releases manually — this is what separates batch from individual wakeup.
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
  store.updateTopSettings({ enabled: true, roles: { oracle: { queue: [CODEX] }, hephaestus: { queue: [CODEX] } } });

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
  const call = (client, name, args, timeout = 15000) => client.callTool({ name, arguments: args }, undefined, { timeout });
  const statusOf = async (client) => JSON.parse((await call(client, "agent_relay_session", { action: "status" })).content[0].text);
  const setWakeupMode = (mode) => {
    const active = store.settings.smartStrategies.find((s) => s.id === store.settings.activeStrategyId);
    active.wakeupMode = mode;
    store.saveSettings();
  };

  try {
    server = await createDaemonHttpServer({ store, telemetry, orchestrator, clientRegistry, port: 0 });
    const agyClient = await connect(agy.token, "Antigravity");
    const codexClient = await connect(codex.token, "codex_cli");
    const cursorClient = await connect(cursor.token, "Cursor");
    const unknownClient = await connect(unknown.token, "some-unknown-mcp-host");

    // Async background ON: Antigravity = Mode A, everyone else = Mode B, in status AND strategySync.
    store.updateTopSettings({ asyncBackgroundMode: true });
    const agyStatus = await statusOf(agyClient);
    assert.equal(agyStatus.wakeMode, WAKE_MODE_TERMINAL_DOORBELL);
    assert.equal(agyStatus.limits.wakeMode, WAKE_MODE_TERMINAL_DOORBELL);
    assert.equal(agyStatus.strategySync.wakeMode, WAKE_MODE_TERMINAL_DOORBELL);
    assert.match(agyStatus.wakeGuidance, /terminal_doorbell|门铃/);
    for (const [client, label] of [[codexClient, "codex"], [cursorClient, "cursor"], [unknownClient, "unknown"]]) {
      const st = await statusOf(client);
      assert.equal(st.wakeMode, WAKE_MODE_MCP_LONG_POLL, label);
      assert.equal(st.strategySync.wakeMode, WAKE_MODE_MCP_LONG_POLL, label);
      assert.match(st.wakeGuidance, /agent_relay_poll/, label);
      assert.doesNotMatch(st.wakeGuidance, /自动唤醒当前对话|automatically wakes/, label);
    }

    // Mode A ask, waitSec omitted -> async launch + doorbell + wakeMode exposure.
    const agyAsk = await call(agyClient, "agent_relay_ask", { role: "oracle", slot: "a49-a", cwd: dir, prompt: "fast task A", title: "A49A" });
    assert.match(agyAsk.content[0].text, /^\[Started · async\]/, agyAsk.content[0].text);
    assert.match(agyAsk.content[0].text, /Doorbell \(zero-token background wakeup\): node ".+wait-job\.mjs"/, agyAsk.content[0].text);
    assert.match(agyAsk.content[0].text, /wakeMode=terminal_doorbell/);

    // Mode B ask, waitSec omitted (async ON globally!) -> blocking completion with clean
    // final text (no spurious poll-again instruction on a finished job) and no doorbell promise.
    const codexAsk = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "a49-b", cwd: dir, prompt: "fast task B", title: "A49B" });
    assert.doesNotMatch(codexAsk.content[0].text, /^\[Started · async\]/, codexAsk.content[0].text);
    assert.match(codexAsk.content[0].text, /fixture done/, codexAsk.content[0].text);
    assert.doesNotMatch(codexAsk.content[0].text, /Doorbell \(zero-token background wakeup\)/, codexAsk.content[0].text);
    assert.doesNotMatch(codexAsk.content[0].text, /请用 agent_relay_poll/, "completed blocking turn must not ask caller to poll again");

    // waitSec=0 is immediate async on BOTH modes (true parallel launches never block);
    // Mode B strips doorbell strings and emits honest long-poll guidance with zero "继续" prompts.
    const bZero = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "a49-b0", cwd: dir, prompt: "fast B0", waitSec: 0 });
    assert.match(bZero.content[0].text, /^\[Started · async\]/, bZero.content[0].text);
    assert.match(bZero.content[0].text, /mcp_long_poll/, bZero.content[0].text);
    assert.match(bZero.content[0].text, /agent_relay_poll\(jobIds=\["job_/);
    assert.doesNotMatch(bZero.content[0].text, /Doorbell \(|wait-job\.mjs|\brearm\b|--rearm|发一句|继续/i, bZero.content[0].text);
    const aZero = await call(agyClient, "agent_relay_ask", { role: "oracle", slot: "a49-a0", cwd: dir, prompt: "fast A0", waitSec: 0 });
    assert.match(aZero.content[0].text, /^\[Started · async\]/);
    assert.match(aZero.content[0].text, /Doorbell \(zero-token background wakeup\)/);

    // Explicit waitSec>0 keeps blocking semantics on Mode B.
    const bWait = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "a49-bw", cwd: dir, prompt: "fast BW", waitSec: 30 });
    assert.doesNotMatch(bWait.content[0].text, /^\[Started · async\]/);
    assert.match(bWait.content[0].text, /fixture done/);

    // asyncBackgroundMode OFF: even Antigravity falls back to Mode B (status + ask).
    store.updateTopSettings({ asyncBackgroundMode: false });
    const agyOff = await statusOf(agyClient);
    assert.equal(agyOff.wakeMode, WAKE_MODE_MCP_LONG_POLL);
    const agyOffAsk = await call(agyClient, "agent_relay_ask", { role: "oracle", slot: "a49-aoff", cwd: dir, prompt: "fast AOFF" });
    assert.doesNotMatch(agyOffAsk.content[0].text, /^\[Started · async\]/, agyOffAsk.content[0].text);
    assert.doesNotMatch(agyOffAsk.content[0].text, /Doorbell \(zero-token background wakeup\)/);
    assert.match(agyOffAsk.content[0].text, /fixture done/);

    // ---- poll wakeupMode: individual returns on first terminal, batch waits. ----
    const fast = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "a49-fast", cwd: dir, prompt: "fast poll", waitSec: 0 });
    const slow = await call(codexClient, "agent_relay_ask", { role: "oracle", slot: "a49-slow", cwd: dir, prompt: "SLOW_GATE poll", waitSec: 0 });
    const fastId = fast.content[0].text.match(/Job (job_[a-f0-9]+)/)?.[1];
    const slowId = slow.content[0].text.match(/Job (job_[a-f0-9]+)/)?.[1];
    assert.ok(fastId && slowId && fastId !== slowId, `need two jobIds: ${fast.content[0].text} / ${slow.content[0].text}`);

    setWakeupMode("individual");
    const t0 = Date.now();
    const indiv = await call(codexClient, "agent_relay_poll", { jobIds: [fastId, slowId], waitSec: 20 });
    const indivElapsed = Date.now() - t0;
    assert.ok(indivElapsed < 10_000, `individual poll must return on first terminal job, took ${indivElapsed}ms`);
    assert.match(indiv.content[0].text, /wakeupMode: individual/);
    assert.match(indiv.content[0].text, new RegExp(`=== Job ${fastId} \\([^)]*completed\\) ===`));
    assert.match(indiv.content[0].text, new RegExp(`=== Job ${slowId} \\([^)]*running\\) ===`));
    assert.match(indiv.content[0].text, /Wake mode: mcp_long_poll/);

    setWakeupMode("batch");
    const t1 = Date.now();
    const batch = await call(codexClient, "agent_relay_poll", { jobIds: [fastId, slowId], waitSec: 2 });
    const batchElapsed = Date.now() - t1;
    assert.ok(batchElapsed >= 1_500, `batch poll must wait out its budget while a job still runs, took ${batchElapsed}ms`);
    assert.match(batch.content[0].text, /wakeupMode: batch/);
    assert.match(batch.content[0].text, new RegExp(`=== Job ${slowId} \\([^)]*running\\) ===`));

    // Batch lock: under a `batch` strategy the server locks batch mode and ignores per-call
    // `wakeupMode: "individual"` overrides instead of short-circuiting or throwing.
    const t2 = Date.now();
    const override = await call(codexClient, "agent_relay_poll", { jobIds: [fastId, slowId], waitSec: 2, wakeupMode: "individual" });
    const overrideElapsed = Date.now() - t2;
    assert.ok(overrideElapsed >= 1_500, `locked batch must ignore individual override and wait out budget, took ${overrideElapsed}ms`);
    assert.match(override.content[0].text, /wakeupMode: batch/);
    assert.match(override.content[0].text, /\[WAKEUP_MODE_LOCKED\]/);
    assert.match(override.content[0].text, /（已由用户策略锁定，不可覆盖）/);
    assert.deepEqual(
      Object.fromEntries(Object.entries(override._meta).filter(([k]) => ["wakeupMode", "strategyWakeupMode", "wakeupModeLocked", "requestedWakeupMode", "wakeupModeOverrideIgnored"].includes(k))),
      { wakeupMode: "batch", strategyWakeupMode: "batch", wakeupModeLocked: true, requestedWakeupMode: "individual", wakeupModeOverrideIgnored: true }
    );

    // Non-locked `individual` strategy: per-call overrides (including back to batch) are honored.
    setWakeupMode("individual");
    const indOverride = await call(codexClient, "agent_relay_poll", { jobIds: [fastId, slowId], waitSec: 2, wakeupMode: "batch" });
    assert.equal(indOverride._meta.wakeupMode, "batch");
    assert.equal(indOverride._meta.wakeupModeLocked, false);
    assert.equal(indOverride._meta.wakeupModeOverrideIgnored, false);
    setWakeupMode("batch");

    // Release the slow job; batch poll now collects both completions.
    releaseSlow();
    const done = await call(codexClient, "agent_relay_poll", { jobIds: [fastId, slowId], waitSec: 20 });
    assert.match(done.content[0].text, new RegExp(`=== Job ${fastId} \\([^)]*completed\\) ===`));
    assert.match(done.content[0].text, new RegExp(`=== Job ${slowId} \\([^)]*completed\\) ===`));
    assert.doesNotMatch(done.content[0].text, /running\) ===/);

    // Single-job poll also carries the wake metadata.
    const single = await call(codexClient, "agent_relay_poll", { jobId: fastId, waitSec: 0 });
    assert.match(single.content[0].text, /Wake mode: mcp_long_poll/);

    // Seven-tool contract untouched by #49.
    const tools = (await codexClient.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, [
      "agent_relay_ask", "agent_relay_extensions", "agent_relay_plugins", "agent_relay_poll",
      "agent_relay_pricing", "agent_relay_providers_and_queue", "agent_relay_session",
    ]);
    t.diagnostic("Mode A doorbell, Mode B honest long-poll, waitSec contracts, poll batch/individual all OK.");
  } finally {
    try { releaseSlow(); } catch {}
    for (const client of clients) { try { await client.close(); } catch {} }
    try { await server?.close(); } catch {}
    try { await orchestrator.shutdown(); } catch {}
  }
});
