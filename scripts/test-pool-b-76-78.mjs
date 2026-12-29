/**
 * Pool B urgent fixes #76 / #77 / #78 regression suite (red-to-green).
 *
 * Covers:
 *   1. #76: Per-queue-entry concurrency bucketing (multiple models on same CLI/account run concurrently).
 *   2. #76: Same queue entry is still strictly capped by maxConcurrencyPerCli.
 *   3. #77: Global memoryProtectionEnabled toggle (default OFF), real rotation-proxy immunity to
 *           SYSTEM_MEMORY_PRESSURE / local resource faults (no circuit_open / failStreak), and
 *           loadCooldowns auto-cleanup of stale SYSTEM_MEMORY_PRESSURE circuit_open records.
 *   4. #77: Automatic queue failover on genuine single-model failure or unavailability, while
 *           honoring safety boundaries (observed side effects, pinned sessionId, autoFallbackOnLimit=false).
 *   5. #78: Multi-window shared clientId concurrent dispatch isolation (no idempotency/receipt/interrupt
 *           cross-talk) and explicit asyncBackgroundMode agent_relay_poll retrieval guidance.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import {
  cliConcurrencyBucket,
  createAdmissionMethods,
  resolveCliConcurrencyLimit,
} from "../src/core/orchestrator/admission.mjs";
import { createAccountRotationProxy } from "../src/core/orchestrator/cli-account-rotation.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { SystemWatermarkGuard, sampleMemoryWatermark } from "../src/core/system-budget.mjs";
import { MemoryPressureError, ProcessBudget, processBudget } from "../src/engines/acp-base/pool.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

const TIMEOUT = 30_000;
const GIB = 1024 ** 3;

function tempData(t, prefix = "astand-p7678-") {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, prefix));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// 1 & 2. #76 Per-queue-entry concurrency bucketing
// ---------------------------------------------------------------------------
test("#76 multiple models on the same CLI / same channel run concurrently while same entry stays capped", { timeout: TIMEOUT }, async (t) => {
  const dir = tempData(t, "astand-76-");
  const store = new RelayStore(path.join(dir, "data"));
  store.updateTopSettings({ maxConcurrency: 8 });
  store.settings = {
    ...store.settings,
    smartStrategies: store.settings.smartStrategies.map((strategy) => ({
      ...strategy,
      maxConcurrencyPerCliEnabled: true,
      maxConcurrencyPerCli: 1,
    })),
  };

  // Same CLI (deepseek-harness), same custom API channel, two distinct queue entries.
  const dshEntryA = {
    id: "custom-model-a",
    queueKey: "custom-model-a",
    engine: "deepseek-harness",
    channelId: "ch-shared",
    channelName: "SharedChannel",
    name: "SharedChannel/model-a",
  };
  const dshEntryB = {
    id: "custom-model-b",
    queueKey: "custom-model-b",
    engine: "deepseek-harness",
    channelId: "ch-shared",
    channelName: "SharedChannel",
    name: "SharedChannel/model-b",
  };
  // Same CLI (codex), same account ("default"), two different models.
  const codexModelA = {
    id: "cli:codex:gpt-5-codex",
    queueKey: "slot:default:-:cli:codex:gpt-5-codex",
    engine: "codex",
    name: "gpt-5-codex",
  };
  const codexModelB = {
    id: "cli:codex:gpt-5-mini",
    queueKey: "slot:default:-:cli:codex:gpt-5-mini",
    engine: "codex",
    name: "gpt-5-mini",
  };
  // Same CLI + same model, two distinct account queue rows.
  const codexModelABackup = {
    id: "cli:codex:gpt-5-codex",
    queueKey: "slot:profile-2:-:cli:codex:gpt-5-codex",
    engine: "codex",
    name: "gpt-5-codex",
  };

  const keys = [dshEntryA, dshEntryB, codexModelA, codexModelB, codexModelABackup].map((m) => cliConcurrencyBucket(m).key);
  assert.equal(new Set(keys).size, 5, `every distinct queue entry must have its own bucket key: ${JSON.stringify(keys)}`);
  for (const m of [dshEntryA, dshEntryB, codexModelA, codexModelB, codexModelABackup]) {
    assert.equal(resolveCliConcurrencyLimit(store, m), 1);
  }

  const owner = {
    store,
    running: [],
    pendingAdmissions: new Set(),
    pendingBucketAdmissions: new Map(),
    idempotencyJobs: new Map(),
    jobs: new Map(),
  };
  const admission = createAdmissionMethods((orch) => ({
    runningJobs: () => orch.running,
    pruneFinishedJobs() {},
    syncProcessBudget() {},
    syncMemoryProtection() {},
    effectiveWaitSec: (waitSec) => waitSec,
    checkEnabled: () => ({ blocked: false }),
    doorbellCommand: () => "noop",
    replayJob: async () => { throw new Error("unexpected replay"); },
    reserveCliBucket: (model) => admission.reserveCliBucket.call(orch, model),
  }));
  let seq = 0;
  const ask = (model) => admission.withAdmission.call(owner, { waitSec: 0 }, async ({ release }) => {
    const reservation = admission.reserveCliBucket.call(owner, model);
    if (reservation.blocked) return reservation;
    const jobId = `job-${++seq}`;
    try {
      await delay(15);
      owner.running.push({
        jobId,
        engine: model.engine,
        modelId: model.id,
        queueKey: model.queueKey,
        channelId: model.channelId || "",
        concurrencyBucket: reservation.bucket.key,
      });
      return { started: true, jobId, bucket: reservation.bucket.key };
    } finally {
      reservation.release();
      release({ jobId });
    }
  });

  // All 5 distinct entries (even sharing CLI/channel/account) launch in parallel!
  const launched = await Promise.all([
    ask(dshEntryA),
    ask(dshEntryB),
    ask(codexModelA),
    ask(codexModelB),
    ask(codexModelABackup),
  ]);
  for (const res of launched) {
    assert.equal(res.started, true, `expected concurrent launch, got: ${JSON.stringify(res)}`);
  }

  // A 2nd concurrent job on the EXACT SAME entry is still blocked by its cap (1).
  const dupDshA = await ask(dshEntryA);
  assert.equal(dupDshA.blocked, true);
  assert.equal(dupDshA.status, "cli_concurrency_limit");
  assert.equal(dupDshA.code, "CLI_CONCURRENCY_LIMIT");
  assert.equal(dupDshA.limit, 1);

  const dupCodexA = await ask(codexModelA);
  assert.equal(dupCodexA.blocked, true);
  assert.equal(dupCodexA.code, "CLI_CONCURRENCY_LIMIT");
});

// ---------------------------------------------------------------------------
// 3. #77 Memory protection global toggle + local fault circuit immunity + load purge
// ---------------------------------------------------------------------------
test("#77 memoryProtectionEnabled defaults OFF, does not reject when OFF, and local resource faults never open circuit", { timeout: TIMEOUT }, async (t) => {
  const dir = tempData(t, "astand-77-mem-");
  const dataDir = path.join(dir, "data");
  const store = new RelayStore(dataDir);
  assert.equal(store.settings.memoryProtectionEnabled, false, "memoryProtectionEnabled must default to false");

  const telemetry = new TelemetryLogger(dataDir);
  const relay = new RelayOrchestrator(store, telemetry);
  t.after(async () => { await relay.shutdown(); });

  // Inject a red-zone sampler into the orchestrator's watermark guard (free 10% < 15%).
  relay.watermarkGuard.sampler = () => sampleMemoryWatermark({ freemem: 1.5 * GIB, totalmem: 16 * GIB });
  relay.syncMemoryProtection();

  // With toggle OFF, processBudget must NOT reject even under red memory pressure.
  assert.equal(processBudget.watermarkGuard, null, "watermarkGuard must be detached when memoryProtectionEnabled=false");
  const ticketOff = await processBudget.acquire({ lane: "business" });
  ticketOff.release();
  await processBudget.assertRedZoneCapacity(); // must not throw

  // Toggle ON -> red memory pressure now enforces backpressure.
  store.updateTopSettings({ memoryProtectionEnabled: true });
  relay.syncMemoryProtection();
  assert.equal(processBudget.watermarkGuard, relay.watermarkGuard);
  await assert.rejects(processBudget.acquire({ lane: "business" }), (err) => {
    assert.ok(err instanceof MemoryPressureError);
    assert.equal(err.code, "SYSTEM_MEMORY_PRESSURE");
    return true;
  });

  // Toggle back OFF -> immediately stops rejecting without restart.
  store.updateTopSettings({ memoryProtectionEnabled: false });
  relay.syncMemoryProtection();
  assert.equal(processBudget.watermarkGuard, null);
  const ticketAgain = await processBudget.acquire({ lane: "business" });
  ticketAgain.release();

  // Real rotation proxy (NOT mocked beginTurn!) throwing MemoryPressureError 3+ times
  // must NEVER write circuit_open or increment failStreak into store.cooldowns.
  const isolatedStore = new RelayStore(path.join(dir, "rotation-data"));
  isolatedStore.addCliAccountProfile("codex", "Backup");
  const model = { id: "cli:codex:gpt-5-codex", engine: "codex", mode: "cli", name: "Codex" };
  const proxy = createAccountRotationProxy({
    supportsLaunchOverlay: true,
    async runTurn() {
      throw new MemoryPressureError({ freeGb: 4.5, totalGb: 31.9, freePct: 14.1 });
    },
  }, { engineId: "codex", store: isolatedStore });

  for (let i = 0; i < 4; i++) {
    await assert.rejects(proxy.runTurn({ model }), (err) => err?.code === "SYSTEM_MEMORY_PRESSURE");
  }
  assert.deepEqual(isolatedStore.cooldowns.items, {}, "SYSTEM_MEMORY_PRESSURE must NEVER record circuit_open or cooldown");

  // Startup loadCooldowns auto-purges legacy persisted SYSTEM_MEMORY_PRESSURE circuit_open entries
  // while preserving genuine account_auth_failed entries.
  const purgeDir = path.join(dir, "purge-data");
  fs.mkdirSync(purgeDir, { recursive: true });
  fs.writeFileSync(path.join(purgeDir, "cooldowns.json"), JSON.stringify({
    items: {
      "cli:doubao:12295726850::doubao::default": {
        modelId: "cli:doubao:12295726850",
        untilMs: Date.now() + 600_000,
        untilIso: new Date(Date.now() + 600_000).toISOString(),
        tailSeq: 81,
        reason: "circuit_open",
        manualOnly: false,
        accountScope: "doubao::default",
        diagnostic: "[SYSTEM_MEMORY_PRESSURE] Low system memory (free 4.72 GB / 31.9 GB (14.8%)).",
        failStreak: 3,
      },
      "cli:codebuddy:deepseek-v4.1-flash::codebuddy::profile-1": {
        modelId: "cli:codebuddy:deepseek-v4.1-flash",
        untilMs: null,
        untilIso: null,
        tailSeq: 78,
        reason: "account_auth_failed",
        manualOnly: true,
        accountScope: "codebuddy::profile-1",
        diagnostic: "Authentication required",
      },
    },
    tailSeq: 81,
    accountRotation: {},
  }, null, 2));
  const reloaded = new RelayStore(purgeDir);
  assert.equal(reloaded.cooldowns.items["cli:doubao:12295726850::doubao::default"], undefined,
    "stale SYSTEM_MEMORY_PRESSURE circuit_open must be purged on load");
  assert.ok(reloaded.cooldowns.items["cli:codebuddy:deepseek-v4.1-flash::codebuddy::profile-1"],
    "real auth cooldown must be preserved");
});

// ---------------------------------------------------------------------------
// 4. #77 Single-model genuine failure automatic failover along role queue
// ---------------------------------------------------------------------------
test("#77 single-model failure/unavailability auto-fails over down the role queue while keeping safety boundaries", { timeout: TIMEOUT }, async (t) => {
  const dir = tempData(t, "astand-77-failover-");
  const store = new RelayStore(path.join(dir, "data"));
  const telemetry = new TelemetryLogger(path.join(dir, "data"));
  const chA = store.upsertChannel({ name: "ChA", providerId: "openai", baseUrl: "https://a.invalid/v1", apiKey: "key-a", modelNames: ["m-fail"] });
  const chB = store.upsertChannel({ name: "ChB", providerId: "openai", baseUrl: "https://b.invalid/v1", apiKey: "key-b", modelNames: ["m-ok"] });
  const mFail = chA.models[0].id;
  const mOk = chB.models[0].id;
  store.updateTopSettings({
    enabled: true,
    autoFallbackOnLimit: true,
    roles: { oracle: { queue: [mFail, mOk] }, hephaestus: { queue: [mFail, mOk] } },
  });

  const relay = new RelayOrchestrator(store, telemetry);
  t.after(async () => { await relay.shutdown(); });

  const tried = [];
  let emitSideEffectBeforeFail = false;
  relay.engines["deepseek-harness"].runTurn = async ({ model, onSessionReady, onActivity }) => {
    tried.push(model.id);
    if (model.id === mFail) {
      if (emitSideEffectBeforeFail) {
        onSessionReady?.("partial-sid");
        onActivity?.({ id: "cmd-1", type: "cmd_done", kind: "cmd", summary: "edited file" });
      }
      throw new Error("HTTP 503 service unavailable");
    }
    onSessionReady?.("ok-sid");
    return { sessionId: "ok-sid", text: "recovered on m-ok", resolvedModel: "m-ok", elapsedMs: 5, usage: { cacheReported: false } };
  };

  // 4a. Runtime failure on mFail (before any observed activity) -> auto-failover to mOk!
  const res = await relay.ask({ role: "oracle", cwd: dir, prompt: "hello", waitSec: 10 });
  assert.equal(res.status, "completed", res.text);
  assert.match(res.text, /recovered on m-ok/);
  assert.deepEqual(tried, [mFail, mOk], "must try primary then automatically fail over to next healthy queue model");

  // 4b. Unavailable/cooled primary at admission -> auto-skips to mOk!
  tried.length = 0;
  store.setCooldown(mFail, { untilMs: Date.now() + 600_000, reason: "quota_depleted" });
  const resCooled = await relay.ask({ role: "oracle", cwd: dir, prompt: "hello 2", waitSec: 10 });
  assert.equal(resCooled.status, "completed", resCooled.text);
  assert.deepEqual(tried, [mOk], "cooled primary must be skipped in favor of next healthy queue model");
  store.clearCooldown(mFail);

  // 4c. Safety boundary 1: if side effects were already observed on mFail, NEVER replay on mOk!
  tried.length = 0;
  emitSideEffectBeforeFail = true;
  const resSideEffect = await relay.ask({ role: "oracle", cwd: dir, prompt: "edit something", waitSec: 10 });
  assert.equal(resSideEffect.status, "failed", "must not replay after observed activity");
  assert.deepEqual(tried, [mFail]);
  emitSideEffectBeforeFail = false;

  // 4d. Safety boundary 2: when autoFallbackOnLimit=false, do NOT cross-model failover.
  tried.length = 0;
  store.updateTopSettings({ autoFallbackOnLimit: false });
  const resNoFallback = await relay.ask({ role: "oracle", cwd: dir, prompt: "strict", waitSec: 10 });
  assert.equal(resNoFallback.status, "failed");
  assert.deepEqual(tried, [mFail]);
});

// ---------------------------------------------------------------------------
// 5. #78 Multi-window shared clientId isolation + asyncBackgroundMode poll guidance
// ---------------------------------------------------------------------------
test("#78 multi-window shared clientId concurrent dispatch isolates receipts/idempotency/interrupt and includes async poll guidance", { timeout: TIMEOUT }, async (t) => {
  const dir = tempData(t, "astand-78-");
  const dataDir = path.join(dir, "data");
  const store = new RelayStore(dataDir);
  const telemetry = new TelemetryLogger(dataDir);
  const relay = new RelayOrchestrator(store, telemetry);
  const clientRegistry = new ClientRegistry(store, dataDir);

  const sharedSlot = clientRegistry.create({ label: "Antigravity Multi-Window", iconKey: "antigravity" });
  const codexSlot = clientRegistry.create({ label: "Codex Host", iconKey: "codex" });

  const CODEX = "cli:codex:gpt-5-codex";
  store.updateTopSettings({
    enabled: true,
    maxConcurrency: 8,
    asyncBackgroundMode: true,
    roles: { oracle: { queue: [CODEX] }, hephaestus: { queue: [CODEX] } },
  });
  // Disable per-entry cap so 3 concurrent windows on same model run in parallel.
  store.settings.smartStrategies = store.settings.smartStrategies.map((s) => ({
    ...s,
    maxConcurrencyPerCliEnabled: false,
  }));
  store.saveSettings();

  const gates = new Map();
  relay.engines.codex.runTurn = async ({ prompt, onSessionReady }) => {
    const tag = String(prompt).match(/WIN-\d/)?.[0] || "UNKNOWN";
    const sid = `sid-${tag}-${Math.random().toString(36).slice(2, 6)}`;
    onSessionReady?.(sid);
    if (gates.has(tag)) await gates.get(tag).promise;
    return { sessionId: sid, text: `RESULT:${tag}`, resolvedModel: "fixture-codex", elapsedMs: 5, usage: { cacheReported: false } };
  };

  const server = await createDaemonHttpServer({ store, telemetry, orchestrator: relay, clientRegistry, port: 0 });
  const clients = [];
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    for (const c of clients) { try { await c.close(); } catch {} }
    await server.close();
    await relay.shutdown();
  });

  const connect = async (token, name) => {
    const client = new Client({ name, version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.mcpUrl()), { requestInit: { headers: { Authorization: "Bearer " + token } } }),
      { timeout: 5000 }
    );
    return client;
  };
  const call = (client, name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 15_000 });

  // Open 3 independent MCP windows sharing the EXACT SAME clientId token!
  const [win1, win2, win3] = await Promise.all([
    connect(sharedSlot.token, "Antigravity"),
    connect(sharedSlot.token, "Antigravity"),
    connect(sharedSlot.token, "Antigravity"),
  ]);
  const codexWin = await connect(codexSlot.token, "codex_cli");

  gates.set("WIN-1", deferred());
  gates.set("WIN-2", deferred());
  gates.set("WIN-3", deferred());

  // 5a. Concurrent dispatch from 3 windows sharing clientId AND using the same idempotencyKey!
  const [r1, r2, r3] = await Promise.all([
    call(win1, "agent_relay_ask", { role: "oracle", slot: "default", sandbox: "read-only", cwd: dir, prompt: "Task WIN-1", idempotencyKey: "shared-step-1" }),
    call(win2, "agent_relay_ask", { role: "oracle", slot: "default", sandbox: "read-only", cwd: dir, prompt: "Task WIN-2", idempotencyKey: "shared-step-1" }),
    call(win3, "agent_relay_ask", { role: "oracle", slot: "default", sandbox: "read-only", cwd: dir, prompt: "Task WIN-3", idempotencyKey: "shared-step-1" }),
  ]);
  const id1 = r1.content[0].text.match(/Job (job_[a-f0-9]+)/)?.[1];
  const id2 = r2.content[0].text.match(/Job (job_[a-f0-9]+)/)?.[1];
  const id3 = r3.content[0].text.match(/Job (job_[a-f0-9]+)/)?.[1];
  assert.ok(id1 && id2 && id3, `all 3 windows must get jobIds: ${[id1, id2, id3].join(", ")}`);
  assert.equal(new Set([id1, id2, id3]).size, 3, "3 windows sharing clientId must NOT collide on idempotencyKey");

  // 5b. Async launch replies MUST explicitly mention asyncBackgroundMode and agent_relay_poll retrieval!
  for (const r of [r1, r2, r3]) {
    const txt = r.content[0].text;
    assert.match(txt, /asyncBackgroundMode/, `Mode A async reply must mention asyncBackgroundMode: ${txt}`);
    assert.match(txt, /agent_relay_poll/, `Mode A async reply must mention agent_relay_poll: ${txt}`);
  }
  const codexAsync = await call(codexWin, "agent_relay_ask", { role: "oracle", slot: "c1", sandbox: "read-only", cwd: dir, prompt: "Task WIN-4", waitSec: 0 });
  assert.match(codexAsync.content[0].text, /asyncBackgroundMode/, `Mode B async reply must mention asyncBackgroundMode: ${codexAsync.content[0].text}`);
  assert.match(codexAsync.content[0].text, /agent_relay_poll/, `Mode B async reply must mention agent_relay_poll: ${codexAsync.content[0].text}`);

  // 5c. Status exposes per-window mcpSessionId ownership so windows distinguish their own jobs!
  const st1 = JSON.parse((await call(win1, "agent_relay_session", { action: "status" })).content[0].text);
  const job1Row = st1.activeJobs.find((j) => j.jobId === id1);
  const job2Row = st1.activeJobs.find((j) => j.jobId === id2);
  assert.ok(job1Row?.mcpSessionId && job2Row?.mcpSessionId, "activeJobs must include mcpSessionId");
  assert.notEqual(job1Row.mcpSessionId, job2Row.mcpSessionId, "different windows must have distinct mcpSessionIds");
  assert.equal(job1Row.ownedByCurrentSession, true);
  assert.equal(job2Row.ownedByCurrentSession, false);

  // 5d. Interrupting without jobId from win2 must ONLY stop win2's job (NOT win1's job)!
  await call(win2, "agent_relay_session", { action: "interrupt", role: "oracle", slot: "default", cwd: dir });
  assert.equal(relay.jobs.get(id1).interruptRequested, undefined, "win2 interrupt must NOT touch win1's running job");
  assert.equal(relay.jobs.get(id2).interruptRequested, true, "win2 interrupt must target win2's own job");

  // Release remaining gates and verify each window gets its OWN exact receipt!
  gates.get("WIN-1").resolve();
  gates.get("WIN-2").resolve();
  gates.get("WIN-3").resolve();

  const [p1, p3] = await Promise.all([
    call(win1, "agent_relay_poll", { jobId: id1, waitSec: 10 }),
    call(win3, "agent_relay_poll", { jobId: id3, waitSec: 10 }),
  ]);
  assert.match(p1.content[0].text, /RESULT:WIN-1/);
  assert.doesNotMatch(p1.content[0].text, /RESULT:WIN-3/);
  assert.match(p3.content[0].text, /RESULT:WIN-3/);
  assert.doesNotMatch(p3.content[0].text, /RESULT:WIN-1/);

  // Cross-client poll isolation: codexWin (different clientId) cannot read sharedSlot's job receipt!
  const crossPoll = await call(codexWin, "agent_relay_poll", { jobId: id1, waitSec: 0 });
  assert.equal(crossPoll.isError, true, "a different clientId must not read another client's job receipt");
});
