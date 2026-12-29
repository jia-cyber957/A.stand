import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AcpEngine } from "../src/engines/acp.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { UniversalHeadlessEngine } from "../src/engines/universal-headless.mjs";
import { executionCapabilities } from "../src/core/downstream/execution.mjs";
import { listCliManifests } from "../src/core/cli-catalog/manifest.mjs";
import { CodexEngine } from "../src/engines/codex.mjs";
import { DEFAULT_PROCESS_LIMIT, ProcessBudget, hasProcessLeases, processBudget, resolveProcessLimit } from "../src/engines/acp-base/pool.mjs";
import { closeAcpClient, retainAcp } from "../src/engines/acp-base/lifecycle.mjs";
import { ModelCooldowns } from "../src/core/model-cooldown.mjs";
import { QuotaScheduler, SAFETY_REFRESH_MS } from "../src/core/quotas/scheduler.mjs";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { createDashboardMethods } from "../src/core/orchestrator/dashboard.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { checkUpdates, clearUpdateCache } from "../src/core/cli-install/update-check.mjs";
import { cachedProbeAccount, saveProbeAccount, saveProbeVersions } from "../src/core/orchestrator/cli-probe-cache.mjs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const HERE = fileURLToPath(import.meta.url);

if (process.argv.includes("--fixture") || process.argv.includes("--codex-fixture")) {
  let sequence = 0;
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "session/cancel" || method === "initialized" || method === "fixture/never") return;
    if (method === "session/prompt") {
      if (params.prompt[0].text.endsWith("hang")) return;
      send({ method: "session/update", params: { sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } } });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    if (method === "model/list") return send({ id, result: { data: [{ model: "fixture", isDefault: true }] } });
    send({ jsonrpc: "2.0", id, result: method === "session/new"
      ? { sessionId: `session-${++sequence}`, configOptions: [{ id: "model", options: [{ value: "fixture", name: "Fixture" }] }] }
      : {} });
  }).on("close", () => process.exit(0));
} else {
  const fixture = (fn) => async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-pool-"));
    try { await fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  const until = async (fn) => {
    const end = Date.now() + 5000;
    while (!fn()) { assert.ok(Date.now() < end, "condition timed out"); await delay(20); }
  };
  const makeAcp = (budget, extra = {}) => new UniversalAcpEngine({ id: "fixture", readOnlyMode: "plan",
    args: [HERE, "--fixture"] }, () => ({ command: process.execPath }), { budget, ...extra });
  const makeCodex = (budget, extra = {}) => new CodexEngine(() => false, { budget, ...extra,
    resolveBinaryFn: () => ({ command: process.execPath, prefixArgs: [HERE, "--codex-fixture"] }) });
  const run = (engine, cwd, prompt = "OK", extra = {}) => engine.runTurn({ cwd, role: "oracle", prompt, ...extra });

  await test("CLI protocol declarations bound resume and sandbox tightening across every descriptor", { timeout: 5000 }, () => {
    for (const def of listCliManifests()) {
      const caps = executionCapabilities(def);
      assert.deepEqual(caps, executionCapabilities(def.id));
      assert.equal(caps.protocol, def.protocol);
      assert.equal(caps.supportsResume, def.capabilities.sessions, def.id);
      assert.equal(caps.supportsResumeSandboxTightening, def.id === "codex", def.id);
    }
    const forged = { id: "custom", capabilities: { sessions: true, supportsResumeSandboxTightening: true } };
    assert.equal(executionCapabilities({ ...forged, protocol: "headless" }).supportsResume, false);
    assert.equal(executionCapabilities({ ...forged, protocol: "acp" }).supportsResumeSandboxTightening, false);
    assert.equal(executionCapabilities("unknown").supportsResumeSandboxTightening, false);
  });

  await test("headless refuses strict resume before spawn and reaps at the earlier deadline", { timeout: 10_000 }, fixture(async root => {
    let resolutions = 0;
    const engine = new UniversalHeadlessEngine({ id: "local-fixture", protocol: "headless", args: ["-e", "setTimeout(() => {}, 8000)"] },
      () => { resolutions++; return { command: process.execPath }; });
    const before = processBudget.getStats().ephemeralActive;
    try {
      await assert.rejects(run(engine, root, "continue", { requireResume: true, existingSessionId: "old" }),
        error => error.sessionResumeFailed === true);
      assert.equal(resolutions, 0);
      await assert.rejects(run(engine, root, "hang", { timeoutMs: 6000, absoluteTimeoutMs: 160 }),
        error => error.isPromptTimeout && /160ms/.test(error.message));
      assert.equal(engine.activeProcs.size, 0);
      assert.equal(processBudget.getStats().ephemeralActive, before);
    } finally { await engine.shutdown(); }
  }));

  await test("ACP health handshake uses its own child and returns its probe slot", { timeout: 10_000 }, fixture(async root => {
    const budget = new ProcessBudget({ limit: 1 });
    const engine = makeAcp(budget);
    try {
      await run(engine, root);
      const [worker] = engine.clients.values();
      const health = await engine.healthCheck();
      assert.equal(health.ok, true, health.error);
      assert.deepEqual([...engine.clients.values()], [worker]);
      assert.equal(worker.sessions.size, 1);
      assert.equal(budget.entries.size, 1);
    } finally { await engine.shutdown(); }
  }));

  await test("DSH unacknowledged prompt deadline destroys child before releasing guard and pending", { timeout: 10_000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-memory-"));
    const originalPath = process.env.PATH;
    const engine = new AcpEngine(root, { cancelMs: 100, reapIdleMs: 50 });
    let state, sibling;
    try {
      const binDir = path.join(root, "bin");
      const binJs = path.join(binDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
      fs.mkdirSync(path.dirname(binJs), { recursive: true });
      fs.writeFileSync(path.join(binDir, process.platform === "win32" ? "dsh.exe" : "dsh"), "", { mode: 0o755 });
      fs.writeFileSync(binJs, `process.argv.push("--fixture"); import(${JSON.stringify(pathToFileURL(HERE).href)});`);
      process.env.PATH = binDir + path.delimiter + originalPath;
      await assert.rejects(engine.runTurn({ cwd: root, role: "oracle", prompt: "hang",
        model: { id: "fixture", source: "dsh" }, idleTimeoutMs: 100, absoluteTimeoutMs: 500,
        onSessionReady() {
          state = [...engine.clients.values()][0];
          sibling = assert.rejects(state.request("fixture/never", {}, 0), /exited|closed/);
        },
      }), (error) => {
        assert.equal(error.isPromptTimeout, true);
        assert.equal(error.guardHeld, false, JSON.stringify({ message: error.message, proc: state.proc.pid,
          exitCode: state.proc.exitCode, signalCode: state.proc.signalCode }));
        return true;
      });
      assert.ok(state.proc.exitCode !== null || state.proc.signalCode !== null);
      await sibling;
      assert.equal(state.pending.size, 0);
      assert.equal(state.inUse, 0);
      assert.equal(engine.busySessions.size, 0);
      assert.equal(engine.clients.size, 0);
      await delay(80);
      assert.equal(engine.clients.size, 0);
    } finally {
      await engine.shutdown();
      process.env.PATH = originalPath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test("one singleton budget is used by all three shells", { timeout: 1000 }, () => {
    assert.equal(new AcpEngine().processBudget, processBudget);
    assert.equal(new UniversalAcpEngine({ id: "fixture" }).processBudget, processBudget);
    assert.equal(new CodexEngine().processBudget, processBudget);
  });

  await test("LRU admission counts reservations and preserves every type of lease", { timeout: 3000 }, async () => {
    const budget = new ProcessBudget({ limit: 2 });
    const killed = [];
    const register = async (name) => {
      const ticket = await budget.acquire();
      const state = { initialized: true, pending: new Map(), activeTurns: new Map(), afterglow: new Map() };
      ticket.bind(state, async () => { killed.push(name); ticket.release(); return { verified: true }; });
      return { state, ticket };
    };
    const a = await register("a"), b = await register("b");
    a.ticket.touch();
    const c = await register("c");
    assert.deepEqual(killed, ["b"]);
    a.state.activeTurns.set("turn", {});
    c.state.afterglow.set("background", { leased: true });
    await assert.rejects(budget.acquire(), { code: "PROCESS_BUDGET_BUSY", retryable: true });
    a.state.activeTurns.clear();
    a.state.pending.set(1, {});
    await assert.rejects(budget.acquire(), { code: "PROCESS_BUDGET_BUSY" });
    a.state.pending.clear();
    a.state.inUse = 1;
    await assert.rejects(budget.acquire(), { code: "PROCESS_BUDGET_BUSY" });
    assert.deepEqual(killed, ["b"]);
    a.state.inUse = 0;
    const d = await budget.acquire();
    assert.deepEqual(killed, ["b", "a"]);
    c.ticket.release(); d.release();
    const [first, second] = await Promise.all([budget.acquire(), budget.acquire()]);
    await assert.rejects(budget.acquire(), { code: "PROCESS_BUDGET_BUSY" });
    first.release(); second.release();
    assert.equal(budget.entries.size, 0);
  });

  await test("unverified eviction retains its slot and fails retryably", { timeout: 1000 }, async () => {
    const budget = new ProcessBudget({ limit: 1 });
    const ticket = await budget.acquire();
    ticket.bind({ initialized: true }, async () => ({ verified: false }));
    await assert.rejects(budget.acquire(), { code: "PROCESS_BUDGET_BUSY" });
    assert.equal(budget.entries.size, 1);
    ticket.release();
  });

  await test("ACP and Codex really share LRU, protect suspended output, and deduplicate connections", { timeout: 15_000 }, fixture(async (root) => {
    const budget = new ProcessBudget({ limit: 2 });
    const acp = makeAcp(budget);
    const codex = makeCodex(budget);
    const other = makeAcp(budget);
    try {
      const turns = await Promise.all([run(acp, root), run(acp, root)]);
      assert.equal(turns.length, 2);
      assert.equal(acp.clients.size, 1);
      assert.equal(budget.entries.size, 1);
      let generation;
      await run(acp, root, "OK", { onAfterglow(event) { generation = event.generation; } });
      const release = generation.acquire();
      assert.ok(release);
      await codex.listModels(true);
      const oldCodex = codex.proc;
      await run(other, root);
      assert.equal(codex.proc, null, "idle Codex was evicted instead of the afterglow lease");
      assert.ok(oldCodex.exitCode !== null || oldCodex.signalCode !== null);
      assert.equal(acp.clients.size, 1);
      const [otherState] = other.clients.values();
      const held = retainAcp(otherState);
      await assert.rejects(codex.ensureConnected(), { code: "PROCESS_BUDGET_BUSY" });
      held(); release();
      await codex.ensureConnected();
      assert.equal(budget.entries.size, 2);
    } finally {
      await Promise.all([acp.shutdown(), codex.shutdown(), other.shutdown()]);
      assert.equal(budget.entries.size, 0);
    }
  }));

  await test("Codex idle timer sleeps, respects pending and active turns, and reconnects on demand", { timeout: 10_000 }, fixture(async () => {
    const budget = new ProcessBudget({ limit: 1 });
    const codex = makeCodex(budget, { reapIdleMs: 60 });
    try {
      await codex.listModels(true);
      const first = codex.proc;
      codex.activeTurns.set("active", {});
      codex.armIdle();
      await delay(140);
      assert.equal(codex.proc, first);
      codex.activeTurns.clear();
      codex.pending.set("held", { reject() {} });
      codex.armIdle();
      await delay(140);
      assert.equal(codex.proc, first);
      codex.pending.clear();
      codex.armIdle();
      await until(() => codex.proc === null);
      assert.equal(budget.entries.size, 0);
      await codex.listModels(true);
      assert.ok(codex.proc && codex.proc !== first);
      await until(() => codex.proc === null);
      assert.equal(budget.entries.size, 0);
    } finally { await codex.shutdown(); }
  }));

  await test("model catalog probes are one-shot and never borrow a live ACP work client", { timeout: 10_000 }, fixture(async (root) => {
    const budget = new ProcessBudget({ limit: 2 });
    const engine = makeAcp(budget);
    try {
      await run(engine, root);
      const [state] = engine.clients.values();
      const held = retainAcp(state);
      try {
        const models = await engine.listModels(true);
        assert.ok(models.some((model) => model.modelName === "fixture"));
        assert.deepEqual([...engine.clients.values()], [state]);
        assert.equal(state.sessions.size, 1, "discovery did not create a session on the work client");
        assert.equal(budget.entries.size, 1, "probe child exited before returning");
      } finally { held(); }
    } finally { await engine.shutdown(); }
    const models = await engine.listModels(true);
    assert.ok(models.some((model) => model.modelName === "fixture"));
    assert.equal(engine.clients.size, 0);
    assert.equal(budget.entries.size, 0);
  }));

  await test("failed spawn returns its budget reservation and keeps the work pool empty", { timeout: 5000 }, fixture(async (root) => {
    const budget = new ProcessBudget({ limit: 1 });
    const engine = new UniversalAcpEngine({ id: "fixture" }, () => ({ command: path.join(root, "missing-executable") }), { budget });
    try {
      const health = await engine.healthCheck();
      assert.equal(health.ok, false);
      assert.equal(budget.entries.size, 0);
      await engine.listModels(true);
      assert.equal(budget.entries.size, 0);
      assert.equal(engine.clients.size, 0);
    } finally { await engine.shutdown(); }
  }));

  await test("custom signature replacement shuts down old shell; isolated operations always clean up", { timeout: 20_000 }, fixture(async (root) => {
    const def = { id: "memory-fixture", name: "Memory fixture", command: process.execPath, args: [HERE, "--fixture"], protocol: "acp",
      readOnlyMode: "plan", writeMode: "build", enabled: true };
    const owner = { engines: {}, extensibleEngines: new Map(), store: { dataDir: root,
      settings: { customCliEngines: [def] } } };
    const methods = createCliEnginesMethods(() => ({})).private;
    const get = (isolated = false) => methods.getEngine.call(owner, def.id, isolated);
    const first = get();
    let stopped = 0;
    const shutdown = first.shutdown.bind(first);
    first.shutdown = async () => { stopped++; return shutdown(); };
    let next, isolated;
    try {
      await run(first, root);
      def.args = [HERE, "--fixture", "--changed"];
      next = get();
      assert.notEqual(next, first);
      await run(next, root);
      assert.equal(stopped, 1);
      assert.equal(first.clients.size, 0);
      isolated = get(true);
      isolated.cancelMs = 100;
      assert.notEqual(isolated, next);
      await run(isolated, root);
      assert.equal(isolated.clients.size, 0);
      await assert.rejects(run(isolated, root, "hang", { idleTimeoutMs: 100, absoluteTimeoutMs: 150 }));
      assert.equal(isolated.clients.size, 0);
      const [state] = next.clients.values();
      const release = retainAcp(state);
      def.args = [HERE, "--fixture", "--changed-again"];
      assert.throws(get, { code: "PROCESS_BUDGET_BUSY" });
      assert.equal(stopped, 1);
      release();
    } finally { await first.shutdown(); await next?.shutdown(); await isolated?.shutdown(); }
  }));

  await test("cold dashboard and wall-clock jumps spawn nothing and keep missing auth neutral", { timeout: 5000 }, fixture(async (root) => {
    const keys = ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CODEX_HOME", "DSH_HOME", "XDG_CONFIG_HOME"];
    const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const bin = path.join(root, "bin"); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, process.platform === "win32" ? "qwen.cmd" : "qwen"), "", { mode: 0o755 });
    for (const key of keys) process.env[key] = key === "PATH" ? bin : root;
    const store = new RelayStore(path.join(root, "data"));
    const owner = { store, engines: { codex: { latestModels: [] }, "deepseek-harness": { latestModels: [] } },
      telemetry: { getSummary: () => ({}) }, cliAccountSnapshots: new Map(), cliAccountProbes: new Map(),
      cliModelProbes: new Map(), extensibleEngines: new Map() };
    const ops = { recentJobs: () => [], runningJobs: () => [], interruptedJobs: () => [], emitStateChange() {} };
    const methods = createCliEnginesMethods(() => ops);
    for (const [name, fn] of Object.entries(methods.private)) ops[name] = fn.bind(owner);
    const dashboard = createDashboardMethods(() => ops).getDashboardState.bind(owner);
    const saved = {};
    const spawnCalls = [];
    for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) {
      saved[name] = childProcess[name];
      childProcess[name] = (...args) => { spawnCalls.push([name, args[0]]); throw new Error("unexpected automatic child"); };
    }
    syncBuiltinESMExports();
    try {
      let result = await dashboard();
      assert.equal(result.engines.qwen.installed, true);
      assert.equal(result.engines.qwen.status, "unknown");
      assert.equal(result.cliAccounts.qwen.status, "unknown");
      assert.deepEqual(result.cliModelProbing, []);
      saveProbeAccount(store.dataDir, "qwen", "default", { status: "ready", loggedIn: true, email: "fixture@example.invalid", secret: "never-persist" });
      saveProbeVersions(store.dataDir, { qwen: { version: "1.2.3", binaryPath: result.engines.qwen.binaryPath } });
      result = await dashboard();
      assert.equal(result.cliAccounts.qwen.loggedIn, true);
      assert.equal(result.engines.qwen.version, "1.2.3");
      assert.equal(cachedProbeAccount(store.dataDir, "qwen", "default").secret, undefined);
      const realNow = Date.now;
      const future = new Date(realNow() + 7 * 24 * 60 * 60_000);
      fs.utimesSync(path.join(bin, process.platform === "win32" ? "qwen.cmd" : "qwen"), future, future);
      Date.now = () => realNow() + 24 * 60 * 60_000;
      try { await dashboard(); } finally { Date.now = realNow; }
      await delay(80);
      assert.deepEqual(spawnCalls, []);
    } finally {
      Object.assign(childProcess, saved); syncBuiltinESMExports();
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }));

  await test("quota scheduler startup and time jumps stay cache-only until explicit work", { timeout: 2000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 10_000 });
    let targets = 0;
    const scheduler = new QuotaScheduler({ store: {}, quotas: {}, plugins: { automaticQuotaTargets: async () => [] },
      env: {}, targets: async () => { targets++; return []; }, settleMs: 1 });
    try {
      scheduler.start();
      t.mock.timers.tick(SAFETY_REFRESH_MS * 5);
      await scheduler.ensureSafetyRefresh();
      assert.equal(targets, 0);
      assert.equal(scheduler.startTimer, undefined);
      await scheduler.refreshStartup();
      assert.equal(targets, 1);
    } finally { scheduler.close(); }
  });

  await test("update reads use cached versions and only a forced user check probes a missing version", { timeout: 5000 }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-update-probe-"));
    const originalPath = process.env.PATH;
    const marker = path.join(root, "probed");
    const script = path.join(root, "version.cjs");
    fs.writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");console.log("fixture 1.2.3");`);
    const binary = path.join(root, process.platform === "win32" ? "qwen.cmd" : "qwen");
    fs.writeFileSync(binary, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "%~dp0version.cjs" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    process.env.PATH = root;
    t.mock.method(globalThis, "fetch", async () => Response.json({ version: "2.0.0", tag_name: "v2.0.0" }));
    clearUpdateCache();
    try {
      const detectedEngines = { qwen: { installed: true, version: "", binaryPath: binary } };
      const cached = await checkUpdates({ detectedEngines });
      assert.equal(cached.ok, true);
      assert.equal(fs.existsSync(marker), false);
      const explicit = await checkUpdates({ detectedEngines, force: true });
      assert.equal(fs.readFileSync(marker, "utf8"), "1");
      assert.match(explicit.clis.find((row) => row.engineId === "qwen").currentVersion, /1\.2\.3/);
    } finally {
      process.env.PATH = originalPath;
      clearUpdateCache();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test("cooldown startup does not health-probe a persisted CLI before any dispatch", { timeout: 2000 }, async () => {
    let probes = 0;
    const model = { id: "cli:fixture:default", engine: "fixture", mode: "cli" };
    const store = { settings: { enabled: true }, cooldowns: { items: { legacy: {
      modelId: model.id, untilMs: 1, reason: "probe_failed", accountScope: "fixture::default" } } },
      getRoleConfig: () => ({ queue: [model] }), getModelById: () => model };
    const cooldown = new ModelCooldowns(store, { createCliEngine: () => { probes++; throw new Error("unexpected startup probe"); }, onChange() {} });
    try {
      await delay(50);
      cooldown.sweep({ automatic: true });
      assert.equal(probes, 0);
      assert.equal(cooldown.probing.size, 0);
    } finally { await cooldown.shutdown(); }
  });

  await test("a slot retired by an unverified close is retried and freed instead of leaking", { timeout: 30_000 }, async () => {
    const budget = new ProcessBudget({ limit: 1 });
    // A real child PID behind a wrapper that never reports an exit: the kill lands, but the
    // close cannot prove it — the exact Windows `verified: false` residue that used to pin a
    // slot until the daemon restarted.
    const sleeper = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore", windowsHide: true });
    await new Promise((resolve, reject) => { sleeper.once("spawn", resolve); sleeper.once("error", reject); });
    const proc = Object.assign(new EventEmitter(), {
      pid: sleeper.pid, exitCode: null, signalCode: null, killed: false,
      stdin: { writable: false, end() {} },
      kill() { return false; },
    });
    const ticket = await budget.acquire();
    const state = { proc, pending: new Map(), budgetTicket: ticket, initialized: true };
    ticket.bind(state, () => closeAcpClient(state, { force: true }));
    try {
      const first = await closeAcpClient(state, { force: true });
      assert.equal(first.verified, false, `expected an unverified close, got ${JSON.stringify(first)}`);
      assert.equal(budget.entries.size, 1, "an unverified close must not free the slot");
      assert.equal(state.closing, null, "a retired slot must stay retryable");
      assert.equal(state.unverifiedExit?.verified, false);
      // The child really is gone now, so the next admission retries the sweep and frees the slot.
      proc.exitCode = 0;
      const next = await budget.acquire();
      assert.equal(budget.entries.size, 1);
      const [only] = budget.entries;
      assert.equal(only.state, null, "the retired slot was reclaimed and a fresh slot granted");
      next.release();
      assert.equal(budget.entries.size, 0);
    } finally {
      try { sleeper.kill("SIGKILL"); } catch {}
      ticket.release();
    }
  });

  await test("an unverified health probe keeps a bound, reclaimable slot instead of an orphan", { timeout: 20_000 }, fixture(async (root) => {
    const budget = new ProcessBudget({ limit: 1 });
    const engine = makeAcp(budget);
    const originalPath = process.env.PATH;
    const emptyBin = path.join(root, "empty-bin");
    fs.mkdirSync(emptyBin, { recursive: true });
    try {
      // No process-table tooling and no taskkill on PATH: the exit cannot be verified.
      process.env.PATH = emptyBin;
      const health = await engine.healthCheck();
      assert.equal(health.ok, false);
      assert.match(health.error || "", /could not be verified/);
      assert.equal(budget.entries.size, 1, "the slot is retained, never silently dropped");
      const [entry] = budget.entries;
      assert.ok(entry.state, "the probe reservation must stay bound (no orphan slot)");
      assert.equal(typeof entry.close, "function");
      assert.equal(entry.state.closing, null, "a retired probe slot must stay retryable");
      assert.equal(hasProcessLeases(entry.state), false, "a retired probe slot must be reclaimable");
    } finally {
      process.env.PATH = originalPath;
      await engine.shutdown();
      for (const entry of [...budget.entries]) entry.state?.budgetTicket?.release();
    }
  }));

  await test("the process pool follows the configured maxConcurrency", { timeout: 15_000 }, fixture(async (root) => {
    assert.equal(resolveProcessLimit(1), DEFAULT_PROCESS_LIMIT);
    assert.equal(resolveProcessLimit(6), DEFAULT_PROCESS_LIMIT + 4);
    assert.equal(resolveProcessLimit(undefined), DEFAULT_PROCESS_LIMIT);
    const budget = new ProcessBudget({ limit: 1 });
    budget.setLimit(resolveProcessLimit(6));
    const tickets = [];
    for (let i = 0; i < budget.limit; i++) tickets.push(await budget.acquire());
    assert.equal(budget.entries.size, 8);
    await assert.rejects(budget.acquire(), { code: "PROCESS_BUDGET_BUSY" });
    for (const ticket of tickets) ticket.release();
    assert.equal(budget.entries.size, 0);

    const previous = processBudget.limit;
    const store = new RelayStore(path.join(root, "data"));
    store.settings = { ...store.settings, maxConcurrency: 6 };
    const relay = new RelayOrchestrator(store, { record() {} });
    try {
      assert.equal(processBudget.limit, 8, "orchestrator startup aligns the global pool with maxConcurrency");
    } finally {
      await relay.shutdown();
      processBudget.setLimit(previous);
    }
  }));
}
