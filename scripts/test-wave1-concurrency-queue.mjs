/**
 * Wave 1 Track A — 3-layer concurrency model, bounded FIFO queue (MAX_QUEUED_JOBS=20),
 * Item 3D duplicate-dispatch / idempotency-conflict protection, and maxWaitMs/wakeMode plumbing.
 * Runs in-process (port 0) with explicit test timeouts and full cleanup.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import {
  canonicalEntryConcurrencyKey,
  cliConcurrencyBucket,
  resolveCliConcurrencyLimit,
} from "../src/core/orchestrator/admission.mjs";
import { createStrategySnapshot } from "../src/core/orchestrator/strategy-sync.mjs";
import {
  STRATEGY_CONTROL_DEFAULTS,
  normalizeStrategyControls,
  normalizeSmartStrategies,
} from "../src/core/store/top-settings.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { lightDashboard } from "../src/daemon/state-snapshot.mjs";

const CODEX = "cli:codex:gpt-5-codex";
const MINI = "cli:codex:gpt-5-mini";

function tempDir(t, prefix = "astand-wave1-a-") {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, prefix));
  t.after(() => {
    try {
      assert.equal(path.dirname(fs.realpathSync(dir)), root);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function until(fn, timeoutMs = 5000, label = "condition") {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (fn()) return;
    if (Date.now() >= end) assert.fail(`Timed out waiting for ${label}`);
    await delay(25);
  }
}

function makeHarness(t, settingsPatch = {}) {
  const dir = tempDir(t);
  const dataDir = path.join(dir, "data");
  const store = new RelayStore(dataDir);
  const telemetry = new TelemetryLogger(dataDir);
  const orchestrator = new RelayOrchestrator(store, telemetry);
  store.updateTopSettings({
    enabled: true,
    maxConcurrency: 2,
    allowWorktreeParallelWrite: false,
    roles: { oracle: { queue: [CODEX] }, hephaestus: { queue: [CODEX] } },
    ...settingsPatch,
  });
  const gates = new Map();
  const startedPrompts = [];
  let runningEngineCount = 0;
  let peakEngineCount = 0;
  orchestrator.engines.codex.readRateLimits = async () => null;
  orchestrator.engines.codex.runTurn = async (options) => {
    const tag = String(options.prompt || "").match(/TAG-[A-Za-z0-9_-]+/)?.[0] || options.prompt.slice(0, 24);
    startedPrompts.push(options.prompt);
    runningEngineCount++;
    peakEngineCount = Math.max(peakEngineCount, runningEngineCount);
    try {
      for (const [key, gate] of gates) {
        if (options.prompt.includes(key)) await gate.promise;
      }
      const sid = `sid-${tag}-${Math.random().toString(36).slice(2, 7)}`;
      options.onSessionReady?.(sid);
      if (options.prompt.includes("FAIL_FAST")) throw new Error("fixture engine failure");
      return { sessionId: sid, text: `done:${tag}`, resolvedModel: "fixture-codex", elapsedMs: 5, usage: { cacheReported: false } };
    } finally {
      runningEngineCount--;
    }
  };
  orchestrator.getDashboardState = async () => ({ settings: store.getPublicState() });
  t.after(async () => {
    for (const g of gates.values()) g.resolve();
    try { await orchestrator.shutdown(); } catch {}
  });
  return {
    dir, dataDir, store, telemetry, orchestrator, gates, startedPrompts,
    peakEngineCount: () => peakEngineCount,
    hold: (tag) => {
      const gate = deferred();
      gates.set(tag, gate);
      return gate;
    },
    ask: (args) => orchestrator.ask({ role: "oracle", cwd: dir, prompt: "task", waitSec: 0, ...args }),
  };
}

test("W1-A Item 1: defaultEntryConcurrency defaults/clamps, canonical bucket keys shared across roles, strategy per-CLI fields stripped", { timeout: 20_000 }, (t) => {
  const dir = tempDir(t);
  const store = new RelayStore(path.join(dir, "data"));
  assert.equal(store.settings.defaultEntryConcurrency, 2);

  // Legacy settings.json with strategy maxConcurrencyPerCli fields: ignored & stripped on load, wakeupMode kept.
  const legacy = structuredClone(store.settings);
  legacy.defaultEntryConcurrency = 99;
  legacy.smartStrategies = legacy.smartStrategies.map((s, i) => ({
    ...s, wakeupMode: i === 1 ? "individual" : "batch", maxConcurrencyPerCliEnabled: true, maxConcurrencyPerCli: 1,
  }));
  fs.writeFileSync(store.settingsPath, JSON.stringify(legacy));
  const loaded = new RelayStore(path.join(dir, "data"));
  assert.equal(loaded.settings.defaultEntryConcurrency, 16, "loadSettings clamps defaultEntryConcurrency to 16");
  for (const s of loaded.settings.smartStrategies) {
    assert.equal("maxConcurrencyPerCli" in s, false);
    assert.equal("maxConcurrencyPerCliEnabled" in s, false);
  }
  assert.equal(loaded.settings.smartStrategies[1].wakeupMode, "individual", "wakeupMode intact");

  assert.equal("maxConcurrencyPerCli" in STRATEGY_CONTROL_DEFAULTS, false);
  assert.deepEqual(normalizeStrategyControls({ wakeupMode: "individual", maxConcurrencyPerCli: 5 }), { wakeupMode: "individual" });
  for (const s of normalizeSmartStrategies([{ id: "balanced", name: "B", maxConcurrencyPerCli: 3, maxConcurrencyPerCliEnabled: true }])) {
    assert.equal("maxConcurrencyPerCli" in s, false);
  }
  const snap = createStrategySnapshot(loaded, { items: [] });
  assert.equal("maxConcurrencyPerCli" in snap.activeStrategy, false);
  assert.equal("maxConcurrencyPerCliEnabled" in snap.activeStrategy, false);

  // Canonical entry key: slot:<profile>:<region>:<modelId> vs modelId + pin share ONE bucket across oracle/hephaestus.
  const slotRow = { id: CODEX, queueKey: `slot:profile-2:-:${CODEX}`, engine: "codex", selectedBillingId: "profile-2" };
  const pinRow = { id: CODEX, queueKey: CODEX, engine: "codex", accountProfileId: "profile-2", selectedBillingId: "profile-2" };
  assert.equal(canonicalEntryConcurrencyKey(slotRow), canonicalEntryConcurrencyKey(pinRow));
  assert.equal(cliConcurrencyBucket(slotRow).key, canonicalEntryConcurrencyKey(pinRow));
  const regionA = canonicalEntryConcurrencyKey({ id: "m1", queueKey: "slot:p1:cn:m1", selectedBillingId: "p1~cn" });
  const regionB = canonicalEntryConcurrencyKey({ id: "m1", queueKey: "m1", accountProfileId: "p1~cn", selectedBillingId: "p1~cn" });
  assert.equal(regionA, regionB, "region billing id normalizes via billSlot/billParts");

  // Precedence: canonical override > legacy queueKey exact match > defaultEntryConcurrency; null deletes.
  loaded.updateTopSettings({ defaultEntryConcurrency: 3 });
  assert.equal(resolveCliConcurrencyLimit(loaded, pinRow), 3);
  loaded.updateTopSettings({ cliConcurrencyLimits: { [CODEX]: 5, [canonicalEntryConcurrencyKey(pinRow)]: 4 } });
  assert.equal(resolveCliConcurrencyLimit(loaded, pinRow), 4, "canonical key wins over legacy queueKey");
  assert.equal(resolveCliConcurrencyLimit(loaded, slotRow), 4, "both pin styles resolve the same canonical override");
  loaded.updateTopSettings({ cliConcurrencyLimits: { [slotRow.queueKey]: 5 } });
  assert.equal(resolveCliConcurrencyLimit(loaded, slotRow), 5, "read-only legacy bucket.queueKey fallback works for exact queueKey");
  loaded.updateTopSettings({ cliConcurrencyLimits: { [canonicalEntryConcurrencyKey(pinRow)]: 4 } });
  loaded.updateTopSettings({ cliConcurrencyLimits: { [canonicalEntryConcurrencyKey(pinRow)]: null } });
  assert.equal(resolveCliConcurrencyLimit(loaded, pinRow), 3, "null override falls back to defaultEntryConcurrency");
  loaded.updateTopSettings({ cliConcurrencyLimits: { [canonicalEntryConcurrencyKey(pinRow)]: 6 } });
  loaded.updateTopSettings({ cliConcurrencyLimits: {} });
  assert.equal(resolveCliConcurrencyLimit(loaded, pinRow), 3, "omitted override in replacement map falls back to defaultEntryConcurrency");

  const rev = loaded.settings.strategyRevision;
  loaded.updateTopSettings({ defaultEntryConcurrency: 4 });
  assert.equal(loaded.settings.strategyRevision, rev + 1, "bumpStrategyRevisionIfChanged tracks defaultEntryConcurrency");
});

test("W1-A REST: /api/settings and /api/state expose defaultEntryConcurrency and strip legacy per-strategy cap fields without 400", { timeout: 20_000 }, async (t) => {
  const h = makeHarness(t);
  const clientRegistry = new ClientRegistry(h.store, h.dir);
  const server = await createDaemonHttpServer({
    store: h.store, telemetry: h.telemetry, orchestrator: h.orchestrator, clientRegistry, port: 0,
  });
  t.after(async () => { await server.close().catch(() => {}); });
  const base = `http://${server.host}:${server.port}`;
  const rest = (route, body, method = "POST") => fetch(base + route, {
    method,
    headers: { "Content-Type": "application/json", "X-Astand-UI-Token": server.uiToken },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });

  const sRes = await rest("/api/settings", undefined, "GET");
  assert.equal(sRes.status, 200);
  assert.equal((await sRes.json()).settings.defaultEntryConcurrency, 2);

  const badLegacy = await rest("/api/settings", {
    defaultEntryConcurrency: 3,
    strategy: { op: "edit", id: "balanced", name: "均衡主力", wakeupMode: "individual", maxConcurrencyPerCli: 0, maxConcurrencyPerCliEnabled: true },
  });
  assert.equal(badLegacy.status, 200, "legacy command.maxConcurrencyPerCli is ignored, never HTTP 400");
  const body = await badLegacy.json();
  assert.equal(body.settings.defaultEntryConcurrency, 3);
  const edited = body.settings.smartStrategies.find((s) => s.id === "balanced");
  assert.equal(edited.wakeupMode, "individual");
  assert.equal("maxConcurrencyPerCli" in edited, false);

  // /api/state.settings carries defaultEntryConcurrency (force real dashboard method).
  const realDash = Object.getPrototypeOf(h.orchestrator).getDashboardState;
  const dash = await realDash.call(h.orchestrator, false, false, undefined, { light: true });
  assert.equal(dash.settings.defaultEntryConcurrency, 3);
  assert.equal(dash.limits.defaultEntryConcurrency, 3);
});

test("W1-A Item 4: bounded FIFO queue (20), status/snapshot visibility, locks released on enqueue, drain & stop & skip-locked promotion", { timeout: 30_000 }, async (t) => {
  const h = makeHarness(t, { maxConcurrency: 1, defaultEntryConcurrency: 4 });
  const { orchestrator } = h;

  const g1 = h.hold("TAG-Q1");
  const first = await h.ask({ prompt: "TAG-Q1 job", clientContext: { clientId: "c-a", clientLabel: "Client A" } });
  assert.equal(first.status, "started");
  const runningJob = orchestrator.jobs.get(first.jobId);
  assert.equal(runningJob.status, "running");
  assert.equal(orchestrator.freeSlots(), 0);

  // Second job is queued as a real persisted job, releasing pendingAdmissions and writer locks.
  const second = await h.ask({ prompt: "TAG-Q2 job", idempotencyKey: "queue-idem-1", clientContext: { clientId: "c-a", clientLabel: "Client A" } });
  assert.equal(second.status, "queued");
  assert.ok(second.jobId);
  assert.equal(second.queuePosition, 1);
  const qJob = orchestrator.jobs.get(second.jobId);
  assert.equal(qJob.status, "queued");
  assert.ok(qJob.queuedAt > 0 && qJob.queueSeq > 0 && qJob.concurrencyBucket);
  assert.ok(orchestrator.queuedRunners.get(second.jobId), "start thunk stored in non-serialized queuedRunners");
  assert.equal(orchestrator.pendingAdmissions.size, 0, "pendingAdmissions released on enqueue (no deadlock)");
  assert.equal(orchestrator.activeWriters.size, 1, "queued job does not hold activeWriters");
  assert.equal(qJob.writerKeys.length, 0);
  const snapOnDisk = JSON.parse(fs.readFileSync(path.join(h.dataDir, "jobs", `${second.jobId}.status.json`), "utf8"));
  assert.equal(snapOnDisk.status, "queued");
  assert.ok(snapOnDisk.queuedAt > 0 && snapOnDisk.queuePosition === 1);

  // Explicit idempotencyKey retry on queued job replays as queued (deduplicated), not a second job.
  const retry = await h.ask({ prompt: "TAG-Q2 job", idempotencyKey: "queue-idem-1", clientContext: { clientId: "c-a", clientLabel: "Client A" } });
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.jobId, second.jobId);
  assert.equal(retry.status, "queued");
  assert.equal(orchestrator.queuedJobs().length, 1);

  // Non-capacity blocks never auto-queue even when global concurrency is full.
  const invalid = await h.ask({ prompt: "invalid model", modelId: "cli:codex:nonexistent-model", sandbox: "read-only" });
  assert.equal(invalid.blocked, true);
  assert.notEqual(invalid.status, "queued");
  const beforeCount = orchestrator.queuedJobs().length;
  orchestrator.store.settings.enabled = false;
  const masterOff = await h.ask({ prompt: "TAG-QX", sandbox: "read-only" });
  assert.equal(masterOff.blocked, true);
  assert.notEqual(masterOff.status, "queued");
  orchestrator.store.settings.enabled = true;
  assert.equal(orchestrator.queuedJobs().length, beforeCount);

  // Status / dashboard / state-snapshot expose freeSlots, queue counts, callerOccupancy and queued activeJobs.
  const status = await orchestrator.sessionAction({ action: "status" });
  assert.equal(status.freeSlots, 0);
  assert.equal(status.runningCount, 1);
  assert.equal(status.queuedCount, 1);
  assert.equal(status.queueLimit, 20);
  assert.equal(status.limits.freeSlots, 0);
  assert.equal(status.limits.defaultEntryConcurrency, 4);
  assert.equal(status.limits.queuedCount, 1);
  assert.equal(status.limits.queueLimit, 20);
  assert.deepEqual(status.callerOccupancy.find((c) => c.clientId === "c-a"), {
    clientId: "c-a", clientName: "Client A", running: 1, queued: 1,
  });
  const qRow = status.activeJobs.find((j) => j.jobId === second.jobId);
  assert.ok(qRow, "queued job included in status.activeJobs");
  assert.equal(qRow.status, "queued");
  assert.ok(qRow.queuedAt > 0 && qRow.queuePosition === 1);
  assert.equal(orchestrator.getTraySummary().activeCount, 1, "tray running count excludes queued jobs");

  const realDash = Object.getPrototypeOf(orchestrator).getDashboardState;
  const dash = await realDash.call(orchestrator, false, false, undefined, { light: true });
  assert.equal(dash.runningCount, 1);
  assert.equal(dash.queuedCount, 1);
  assert.ok(dash.activeJobs.some((j) => j.jobId === second.jobId && j.status === "queued" && j.queuePosition === 1));
  const light = lightDashboard(dash);
  assert.equal(light.freeSlots, 0);
  assert.equal(light.limits.freeSlots, 0);
  assert.ok(light.activeJobs.some((j) => j.jobId === second.jobId && j.status === "queued"));

  // Polling visibility for queued jobs: waitSec=0, pollMany aggregate status "queued", checkin-report text, waitSec>0 promotion.
  const p0 = await orchestrator.poll(second.jobId, { waitSec: 0 });
  assert.equal(p0.status, "queued");
  assert.equal(p0.jobId, second.jobId);
  assert.equal(p0.queuePosition, 1);
  assert.equal(p0.freeSlots, 0);
  const pm = await orchestrator.pollMany([second.jobId, "job_missing_x"], { waitSec: 0 });
  assert.equal(pm.status, "queued");
  assert.match(pm.text, /queued/);
  const report = await orchestrator.buildCheckinReport(qJob, "manual_inspect", "summary");
  assert.doesNotMatch(report.text, /STILL RUNNING/);
  assert.match(report.text, /QUEUED/);

  // Queue FIFO up to MAX_QUEUED_JOBS=20 -> 21st returns QUEUE_FULL with no jobId.
  const overflowIds = [];
  for (let i = 0; i < 19; i++) {
    const r = await h.ask({ prompt: `TAG-BULK-${i} job` });
    assert.equal(r.status, "queued", `bulk job ${i} queued`);
    overflowIds.push(r.jobId);
  }
  assert.equal(orchestrator.queuedJobs().length, 20);
  const qFull = await h.ask({ prompt: "TAG-OVERFLOW" });
  assert.equal(qFull.blocked, true);
  assert.equal(qFull.status, "queue_full");
  assert.equal(qFull.code, "QUEUE_FULL");
  assert.equal("jobId" in qFull, false, "queue_full carries no jobId");

  // poll(queued, waitSec>0) waits for promotion and then for completion; stopJob cancels queued cleanly.
  const cancelled = await h.ask({ prompt: "TAG-CANCELME" });
  assert.equal(cancelled.status, "queue_full", "queue still full before cancel");
  const cancelTarget = overflowIds[5];
  const cancelPoll = orchestrator.poll(cancelTarget, { waitSec: 10 });
  await delay(50);
  const stopRes = await orchestrator.stopJob(cancelTarget);
  assert.equal(stopRes.ok, true);
  const cancelledRes = await cancelPoll;
  assert.equal(cancelledRes.status, "interrupted");
  assert.equal(orchestrator.queuedRunners.has(cancelTarget), false);
  assert.equal(orchestrator.queuedJobs().length, 19);

  // Now a slot is occupied by `first`; cancel that 1st queued job? Already cancelled one freed a queue slot:
  const refill = await h.ask({ prompt: "TAG-REFILL" });
  assert.equal(refill.status, "queued");

  // Complete `first` -> automatic microtask drain promotes FIFO head (second.jobId) without manual drain call.
  const promotedDonePromise = orchestrator.poll(second.jobId, { waitSec: 15 });
  g1.resolve();
  const promotedRes = await promotedDonePromise;
  assert.equal(promotedRes.status, "completed", `promoted job completed: ${promotedRes.text || JSON.stringify(promotedRes).slice(0, 200)}`);
  assert.equal(qJob.status, "completed");
  assert.ok(qJob.startedAt >= qJob.queuedAt, "promotion resets startedAt");
  assert.equal(orchestrator.queuedRunners.has(second.jobId), false);
  await until(() => orchestrator.queuedJobs().length === 0, 10_000, "all queued jobs auto-drained after gate release");

  assert.ok(h.peakEngineCount() <= 1, `global maxConcurrency=1 respected during auto-drain (peak=${h.peakEngineCount()})`);
});

test("W1-A Item 4: cross-entry failover before enqueue, entry cap queues, skip-locked fairness, settings POST drain & shutdown interrupts queue", { timeout: 30_000 }, async (t) => {
  const h = makeHarness(t, { maxConcurrency: 8, defaultEntryConcurrency: 1 });
  h.store.upsertChannel({ name: "ChX", providerId: "openai", baseUrl: "https://x.invalid/v1", apiKey: "key-x", modelNames: ["mx"] });
  const chModels = h.store.settings.channels[0].models.map((m) => m.id);
  h.store.updateTopSettings({ roles: { oracle: { queue: [CODEX, ...chModels] } } });
  const { orchestrator } = h;
  const otherEngine = orchestrator.engines["deepseek-harness"];

  // Cross-entry failover: entry 1 (CODEX) at entry cap 1; canWalkAdmission should walk to healthy entry 2 instead of queueing!
  const gCodex = h.hold("TAG-ENTRY1");
  const a1 = await h.ask({ prompt: "TAG-ENTRY1 first", role: "oracle" });
  assert.equal(a1.status, "started");
  // API channel model runs on deepseek-harness engine in store? Check engine: upsertChannel models use channel engine; mock getEngine via codex if needed.
  let chStarted = 0;
  otherEngine.runTurn = async () => {
    chStarted++;
    return { sessionId: "sid-ch-" + chStarted, text: "ch done", resolvedModel: "mx", elapsedMs: 2, usage: { cacheReported: false } };
  };
  const a2 = await h.ask({ prompt: "TAG-WALK different prompt", role: "oracle", sandbox: "read-only" });
  assert.equal(a2.status, "started", `walks past capped entry 1 to entry 2: ${JSON.stringify(a2).slice(0, 200)}`);
  assert.notEqual(a2.jobId, a1.jobId);
  assert.equal(orchestrator.queuedJobs().length, 0);

  // Fill entry cap on pinned modelId (no failover for explicit modelId) -> queues.
  const qEntry = await h.ask({ prompt: "TAG-ENTRY-FULL", modelId: CODEX, sandbox: "read-only" });
  assert.equal(qEntry.status, "queued", "entry cap full with explicit modelId enqueues");
  await orchestrator.stopJob(qEntry.jobId);
  gCodex.resolve();
  await orchestrator.poll(a1.jobId, { waitSec: 5 });

  // Skip-locked fairness: global maxConcurrency=2 with two workspaces; A blocked on session/workspace lock of running job, B independent.
  orchestrator.store.updateTopSettings({ maxConcurrency: 2, defaultEntryConcurrency: 4 });
  const dirA = fs.mkdtempSync(path.join(h.dir, "ws-a-"));
  const dirB = fs.mkdtempSync(path.join(h.dir, "ws-b-"));
  const gB1 = h.hold("TAG-LOCK-A1");
  const rA1 = await h.ask({ cwd: dirA, prompt: "TAG-LOCK-A1 run", role: "hephaestus", sandbox: "workspace-write" });
  assert.equal(rA1.status, "started");
  const gB2 = h.hold("TAG-BLOCK-ONE");
  const rB1 = await h.ask({ cwd: dirB, prompt: "TAG-BLOCK-ONE run", role: "hephaestus", sandbox: "workspace-write" });
  assert.equal(rB1.status, "started", "second global slot used by dirB");

  // Queue 1: same workspace as rA1 -> workspace locked while rA1 runs.
  const qLocked = await h.ask({ cwd: dirA, prompt: "TAG-LOCKED-NEXT run", role: "hephaestus", sandbox: "workspace-write" });
  assert.equal(qLocked.status, "queued", `expected queued behind workspace lock, got ${JSON.stringify(qLocked)}`);
  // Queue 2: after freeing global slot, dirB2 (distinct non-git path? non-git shares activeWriters per dir; use fresh subdir dirC) can promote.
  const dirC = fs.mkdtempSync(path.join(h.dir, "ws-c-"));
  const qFree = await h.ask({ cwd: dirC, prompt: "TAG-FREE-NEXT run", role: "hephaestus", sandbox: "workspace-write" });
  assert.equal(qFree.status, "queued");
  // Release the unrelated global slot (rB1 on dirB) while rA1 (dirA lock holder) keeps running:
  // qLocked needs dirA (still busy) AND global slot; qFree only needs global slot -> must skip qLocked and promote qFree!
  gB2.resolve();
  await until(() => orchestrator.jobs.get(qFree.jobId)?.status === "running" || orchestrator.jobs.get(qFree.jobId)?.status === "completed",
    5000, "unrelated queued job promoted while locked sibling skipped");
  assert.equal(orchestrator.jobs.get(qLocked.jobId)?.status, "queued", "workspace-locked queued job stays queued, does not block others");
  gB1.resolve();
  await until(() => orchestrator.jobs.get(qLocked.jobId)?.status !== "queued", 5000, "locked job promotes after workspace frees");
  await Promise.all([orchestrator.poll(rA1.jobId, { waitSec: 5 }), orchestrator.poll(rB1.jobId, { waitSec: 5 })]);
  gCodex.resolve();

  // HTTP POST /api/settings raising maxConcurrency triggers drain.
  const h2 = makeHarness(t, { maxConcurrency: 1, defaultEntryConcurrency: 4 });
  const holdA = h2.hold("TAG-HTTP-HOLD");
  const j1 = await h2.ask({ prompt: "TAG-HTTP-HOLD run", sandbox: "read-only" });
  assert.equal(j1.status, "started");
  const j2 = await h2.ask({ prompt: "TAG-HTTP-NEXT run", sandbox: "read-only" });
  assert.equal(j2.status, "queued");
  const clientRegistry = new ClientRegistry(h2.store, h2.dir);
  const server = await createDaemonHttpServer({ store: h2.store, telemetry: h2.telemetry, orchestrator: h2.orchestrator, clientRegistry, port: 0 });
  try {
    const resp = await fetch(`http://${server.host}:${server.port}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astand-UI-Token": server.uiToken },
      body: JSON.stringify({ maxConcurrency: 3 }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(resp.status, 200);
    await until(() => ["running", "completed"].includes(h2.orchestrator.jobs.get(j2.jobId)?.status), 5000, "settings POST promoted queued job");
  } finally {
    holdA.resolve();
    await server.close().catch(() => {});
  }

  // Shutdown marks queued jobs interrupted without draining them.
  const h3 = makeHarness(t, { maxConcurrency: 1, defaultEntryConcurrency: 4 });
  const gS = h3.hold("TAG-SHUT-HOLD");
  const s1 = await h3.ask({ prompt: "TAG-SHUT-HOLD" });
  const s2 = await h3.ask({ prompt: "TAG-SHUT-QUEUED" });
  assert.equal(s1.status, "started");
  assert.equal(s2.status, "queued");
  const shutPromise = h3.orchestrator.shutdown();
  gS.resolve();
  await shutPromise;
  assert.equal(h3.orchestrator.jobs.get(s2.jobId).status, "interrupted");
  assert.equal(h3.orchestrator.queuedRunners.has(s2.jobId), false);
});

test("W1-A recovery & wait-job.mjs: orphaned queued snapshots marked interrupted; doorbell watches queued without stall/long-run false alarms", { timeout: 25_000 }, (t) => {
  const dir = tempDir(t);
  const dataDir = path.join(dir, "data");
  const store = new RelayStore(dataDir);
  store.updateTopSettings({ enabled: true });
  const deadPid = 99999999;
  const jobsDir = path.join(dataDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, "job_queuedorphan.status.json"), JSON.stringify({
    jobId: "job_queuedorphan", role: "oracle", slot: "default", status: "queued", queuedAt: Date.now() - 5000,
    queuePosition: 1, startedAt: Date.now() - 5000, updatedAt: Date.now() - 5000, pid: deadPid,
  }));
  const orch = new RelayOrchestrator(store, new TelemetryLogger(dataDir));
  t.after(() => { void orch.shutdown().catch(() => {}); });
  assert.equal(JSON.parse(fs.readFileSync(path.join(jobsDir, "job_queuedorphan.status.json"), "utf8")).status, "interrupted");
  assert.equal(orch.jobs.get("job_queuedorphan")?.status, "interrupted");

  // Live queued job owned by THIS process -> survives a sibling orchestrator startup check in wait-job (not dead pid).
  const waitScript = path.resolve("scripts/wait-job.mjs");
  // 1) Dead daemon pid on a queued job -> wait-job exits 3 and reports exit cleanly.
  fs.writeFileSync(path.join(jobsDir, "job_qdead.status.json"), JSON.stringify({
    jobId: "job_qdead", role: "oracle", slot: "default", status: "queued", queuedAt: Date.now(),
    queuePosition: 1, startedAt: Date.now() - 5000, lastActivityAt: Date.now() - 999_000, pid: deadPid,
  }));
  const deadRun = spawnSync(process.execPath, [waitScript, "--data-dir", dataDir, "--timeout-sec", "5", "job_qdead"],
    { encoding: "utf8", timeout: 10_000 });
  assert.equal(deadRun.status, 3, `dead pid queued job must exit 3: ${deadRun.stdout} ${deadRun.stderr}`);
  assert.match(deadRun.stdout, /job_qdead/);

  // 2) Live-pid queued job with ancient lastActivityAt: stays active blocker, NO stall alert, exits 1 on timeout with [QUEUED].
  fs.writeFileSync(path.join(jobsDir, "job_qlive.status.json"), JSON.stringify({
    jobId: "job_qlive", role: "oracle", slot: "default", status: "queued", queuedAt: Date.now(),
    queuePosition: 2, startedAt: Date.now() - 600_000, lastActivityAt: Date.now() - 600_000, pid: process.pid,
  }));
  const liveRun = spawnSync(process.execPath, [waitScript, "--data-dir", dataDir, "--stall-sec", "1", "--timeout-sec", "2", "job_qlive"],
    { encoding: "utf8", timeout: 10_000 });
  assert.equal(liveRun.status, 1, `queued job must stay blocker until timeout (1), got ${liveRun.status}: ${liveRun.stdout}`);
  assert.match(liveRun.stdout, /\[QUEUED\] job_qlive/);
  assert.doesNotMatch(liveRun.stdout, /STALL_ALERT|LONG_RUN_CHECKIN/);
});

test("W1-A Item 3D + wake plumbing: duplicate dispatch protection, mcpSession isolation, idempotency conflict, maxWaitMs & Mode B text", { timeout: 30_000 }, async (t) => {
  const h = makeHarness(t, { maxConcurrency: 6, defaultEntryConcurrency: 4 });
  const { orchestrator } = h;

  // 1. Identical active requests without idempotencyKey attach to active job with visible prefix; engine runs once.
  const askRO = (args) => h.ask({ sandbox: "read-only", ...args });
  const gate = h.hold("TAG-DUP-PROTECT");
  const a1 = await askRO({ prompt: "TAG-DUP-PROTECT same", clientContext: { clientId: "win-client", mcpSessionId: "mcp-win-1" } });
  assert.equal(a1.status, "started");
  const dup = await askRO({ prompt: "TAG-DUP-PROTECT   same", clientContext: { clientId: "win-client", mcpSessionId: "mcp-win-1" } });
  assert.equal(dup.jobId, a1.jobId);
  assert.equal(dup.deduplicated, true);
  assert.ok(dup.text.startsWith(`[DUPLICATE_DISPATCH_PROTECTED] Reusing active job ${a1.jobId}; do not launch it again.`));
  assert.equal(h.startedPrompts.length, 1, "engine runTurn invoked only once for duplicate active request");

  // In-flight / still-active identical requests merge.
  const [c1, c2] = await Promise.all([
    askRO({ prompt: "TAG-DUP-PROTECT same", cwd: h.dir, clientContext: { clientId: "win-client", mcpSessionId: "mcp-win-1" }, waitSec: 0 }),
    askRO({ prompt: "TAG-DUP-PROTECT same", cwd: h.dir, clientContext: { clientId: "win-client", mcpSessionId: "mcp-win-1" }, waitSec: 0 }),
  ]);
  assert.equal(c1.jobId, a1.jobId, "still active -> merges with first running job");
  assert.equal(c2.jobId, a1.jobId);

  // Different mcpSessionId windows (same clientId) NEVER merge.
  const otherWin = await askRO({ prompt: "TAG-DUP-PROTECT same", clientContext: { clientId: "win-client", mcpSessionId: "mcp-win-2" } });
  assert.equal(otherWin.status, "started");
  assert.notEqual(otherWin.jobId, a1.jobId);

  // Idempotency conflict on same idempotencyKey with different prompt / cwd / mode.
  const withKey = await askRO({ prompt: "TAG-KEYED original prompt", idempotencyKey: "ik-1", clientContext: { clientId: "win-client" } });
  assert.equal(withKey.status, "started");
  const sameKeyReplay = await askRO({ prompt: "TAG-KEYED original prompt", idempotencyKey: "ik-1", clientContext: { clientId: "win-client" } });
  assert.equal(sameKeyReplay.jobId, withKey.jobId);
  assert.equal(sameKeyReplay.deduplicated, true);
  for (const mutate of [
    { prompt: "TAG-KEYED DIFFERENT prompt", idempotencyKey: "ik-1", clientContext: { clientId: "win-client" } },
    { prompt: "TAG-KEYED original prompt", cwd: h.dataDir, idempotencyKey: "ik-1", clientContext: { clientId: "win-client" } },
    { mode: "review", instructions: "TAG-KEYED original prompt", idempotencyKey: "ik-1", clientContext: { clientId: "win-client" } },
  ]) {
    const r = await orchestrator.ask({ role: "oracle", waitSec: 0, sandbox: "read-only", ...mutate });
    assert.equal(r.blocked, true);
    assert.equal(r.status, "idempotency_conflict");
    assert.equal(r.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(r.jobId, withKey.jobId);
  }

  // Completed jobs never auto-merge without idempotencyKey.
  gate.resolve();
  await until(() => orchestrator.jobs.get(a1.jobId)?.status === "completed", 5000, "first dup job completes");
  const afterDone = await askRO({ prompt: "TAG-DUP-PROTECT same", clientContext: { clientId: "win-client", mcpSessionId: "mcp-win-1" } });
  assert.equal(afterDone.status, "started");
  assert.notEqual(afterDone.jobId, a1.jobId);
  assert.equal(afterDone.deduplicated, undefined);
  assert.doesNotMatch(afterDone.text, /DUPLICATE_DISPATCH_PROTECTED/);

  // 2. maxWaitMs honored: bounded blocking wait returns check-in around maxWaitMs, not 120s default.
  const slowGate = h.hold("TAG-MAXWAIT");
  const t0 = Date.now();
  const blockingReceipt = await orchestrator.ask({
    role: "oracle", cwd: h.dir, prompt: "TAG-MAXWAIT blocking", sandbox: "read-only", waitSec: 30, maxWaitMs: 350, clientContext: { clientId: "mw-client" },
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 4000, `maxWaitMs=350 must cap blocking wait well under 120s (took ${elapsed}ms)`);
  assert.equal(blockingReceipt.jobId !== undefined, true);
  assert.match(blockingReceipt.text, /STILL RUNNING|agent_relay_poll/);
  slowGate.resolve();
  await orchestrator.poll(blockingReceipt.jobId, { waitSec: 5 });

  // 3. wakeMode="mcp_long_poll" text contracts across asyncLaunchText, buildCheckinReport (summary/full/long_run), poll, suspendWait.
  const modeB = await askRO({ prompt: "TAG-MODEB task", waitSec: 0, wakeMode: "mcp_long_poll" });
  assert.equal(modeB.status, "started");
  assert.match(modeB.text, /agent_relay_poll/);
  assert.doesNotMatch(modeB.text, /Doorbell \(zero-token background wakeup\)|wake-capable host/);
  const modeA = await askRO({ prompt: "TAG-MODEA task", waitSec: 0, wakeMode: "terminal_doorbell" });
  assert.match(modeA.text, /Doorbell \(zero-token background wakeup\):/);

  const modeBJob = orchestrator.jobs.get(modeB.jobId);
  for (const detail of ["summary", "full"]) {
    for (const reason of ["running_checkin", "long_run_checkin"]) {
      const rep = await orchestrator.buildCheckinReport(modeBJob, reason, detail, undefined, { wakeMode: "mcp_long_poll" });
      assert.equal(rep.rearm, null);
      assert.doesNotMatch(rep.text, /wait-job\.mjs|Doorbell \(|doorbell|re-arm|重新挂钟/i);
      assert.match(rep.text, /agent_relay_poll/);
    }
  }
  const modeBGate = h.hold("TAG-MODEB-RUN");
  const modeBR = await askRO({ prompt: "TAG-MODEB-RUN run", waitSec: 0, wakeMode: "mcp_long_poll" });
  const pollB = await orchestrator.poll(modeBR.jobId, { waitSec: 0, wakeMode: "mcp_long_poll", detail: "summary" });
  assert.equal(pollB.rearm, null);
  assert.doesNotMatch(pollB.text, /wait-job\.mjs|doorbell/i);
  modeBGate.resolve();
  await orchestrator.poll(modeBR.jobId, { waitSec: 5 });

  // suspendWait Mode B: fake suspended-capable job with acpGeneration acquire handle.
  const fakeJob = {
    jobId: "job_fakesusp1", role: "oracle", slot: "default", engine: "codex", modelId: CODEX, status: "completed",
    startedAt: Date.now(), lastActivityAt: Date.now(), lastCheckinAt: Date.now(), lastLongRunAt: Date.now(),
    activities: [], waiters: [], writerKeys: [], result: { status: "completed", jobId: "job_fakesusp1", text: "part" },
    acpGeneration: { acquire: () => () => {}, cancel() {}, end() {} },
  };
  orchestrator.jobs.set(fakeJob.jobId, fakeJob);
  const suspB = await orchestrator.suspendWait(fakeJob.jobId, undefined, { wakeMode: "mcp_long_poll" });
  assert.equal(suspB.ok, true, JSON.stringify(suspB));
  assert.equal("doorbell" in suspB, false);
  assert.doesNotMatch(suspB.text, /wait-job\.mjs|doorbell/i);
  assert.match(suspB.text, /agent_relay_poll\(jobId=/);
  // sessionAction plumbing also forwards wakeMode/maxWaitMs.
  const suspA = orchestrator.suspendWait(fakeJob.jobId, undefined, { wakeMode: "terminal_doorbell" });
  assert.ok(suspA.doorbell, "terminal_doorbell mode keeps doorbell on suspendWait");
});
