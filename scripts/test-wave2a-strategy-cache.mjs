import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { buildQueueQuotaView, createStrategySnapshot } from "../src/core/orchestrator/strategy-sync.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { officialQuotaTargets, QuotaRegistry } from "../src/core/quotas/registry.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { normalizeUsage, TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

function tempData(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-wave2a-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const MAIN = "cli:codex:gpt-5-codex";
const SECOND = "cli:codex:test-fast";
const queue = [MAIN, SECOND];
const queueTiers = { [MAIN]: "T1", [SECOND]: "T4" };

test("strategy CRUD, sort, restore, migration, and queue tiers survive reopening the store", { timeout: 8000 }, (t) => {
  const dir = tempData(t);
  let store = new RelayStore(dir);
  const legacy = { ...store.settings, roles: { ...store.settings.roles, oracle: { queue } } };
  delete legacy.smartStrategies;
  delete legacy.activeStrategyId;
  fs.writeFileSync(store.settingsPath, JSON.stringify(legacy));
  store = new RelayStore(dir);
  assert.equal(store.settings.activeStrategyId, "balanced");
  const initialRevision = store.settings.strategyRevision;
  assert.deepEqual(store.getRoleConfig("oracle").queue.map(({ tier }) => tier), ["T2", "T2"]);
  assert.deepEqual(store.settings.smartStrategies.map(({ id }) => id), ["max_quality", "balanced", "free_first"]);

  store.updateTopSettings({ roles: { oracle: { queueTiers }, hephaestus: { effort: "high", customRules: "Writer rule" } } });
  assert.equal(store.settings.strategyRevision, initialRevision + 1);
  const { count, toRole } = store.syncRoleQueue("oracle");
  assert.equal(count, 2);
  assert.equal(toRole, "hephaestus");
  assert.deepEqual(store.settings.roles.hephaestus.queue, queue);
  assert.deepEqual(store.settings.roles.hephaestus.queueTiers, queueTiers);
  assert.equal(store.settings.roles.hephaestus.effort, "high");
  assert.equal(store.settings.roles.hephaestus.customRules, "Writer rule");

  store.updateTopSettings({ strategy: { op: "create", name: "Custom", prompt: "Use T4 for short tasks." } });
  const custom = store.settings.smartStrategies.at(-1);
  assert.equal(custom.builtin, false);
  assert.throws(() => store.updateTopSettings({ enabled: true, strategy: { op: "create", name: "custom" } }), /already exists/);
  assert.equal(store.settings.enabled, false);
  store.updateTopSettings({ strategy: { op: "move", id: custom.id, beforeId: "max_quality" }, activeStrategyId: custom.id });

  const revision = store.settings.strategyRevision;
  store = new RelayStore(dir);
  assert.equal(store.settings.strategyRevision, revision);
  assert.equal(store.settings.smartStrategies[0].id, custom.id);
  assert.equal(store.settings.activeStrategyId, custom.id);
  assert.deepEqual(store.settings.roles.hephaestus.queueTiers, queueTiers);
  store.updateTopSettings({ strategy: { op: "edit", id: "max_quality", name: "Edited", prompt: "Updated prompt" } });
  assert.equal(store.settings.smartStrategies[1].name, "Edited");
  assert.equal(store.settings.activeStrategyId, custom.id);
  store.updateTopSettings({ strategy: { op: "restore", id: "max_quality" } });
  assert.equal(store.settings.smartStrategies[1].nameEn, "Maximum quality");
  store.updateTopSettings({ strategy: { op: "delete", id: custom.id } });
  assert.equal(store.settings.activeStrategyId, "balanced");
  assert.throws(() => store.updateTopSettings({ strategy: { op: "delete", id: "max_quality" } }), {
    status: 400, message: "Built-in strategies cannot be deleted.",
  });
  t.mock.method(store, "saveSettings", () => { throw new Error("simulated disk failure"); });
  assert.throws(() => store.updateTopSettings({ activeStrategyId: "max_quality" }), /simulated disk failure/);
  assert.equal(store.settings.activeStrategyId, "balanced");
});

test("strategy snapshots cap the prompt at the shared limit and mark the cut", { timeout: 5000 }, (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const quality = store.settings.smartStrategies.find(({ id }) => id === "max_quality");
  store.settings.smartStrategies = store.settings.smartStrategies.map((strategy) =>
    strategy.id === "max_quality" ? { ...strategy, prompt: "x".repeat(4205) } : strategy);
  store.settings.activeStrategyId = "max_quality";
  store.settings.strategyRevision = 7;
  const snapshot = createStrategySnapshot(store, { schema: 1, cached: false, items: [] });
  assert.equal(snapshot.activeStrategy.id, "max_quality");
  assert.equal(snapshot.activeStrategy.name, quality.name);
  assert.ok(snapshot.activeStrategy.description, "the description travels with the prompt");
  assert.ok(snapshot.activeStrategy.prompt.length <= 4000, "the sync prompt keeps the stored 4000-char budget");
  assert.match(snapshot.activeStrategy.prompt, /…\[truncated \d+ chars\]$/, "truncation must be explicit");
  assert.equal(snapshot.activeStrategy.version, 7);
  assert.equal(snapshot.activeStrategy.revision, 7);
});

test("deleting a queued channel model persists a new strategy revision", { timeout: 5000 }, (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const channel = store.upsertChannel({ baseUrl: "https://fixture.example", modelNames: ["queued", "unselected"] });
  const [queued, unselected] = channel.models;
  store.updateTopSettings({ roles: { oracle: { queue: [queued.id], queueTiers: { [queued.id]: "T1" } } } });
  const version = store.settings.strategyRevision;
  assert.equal(store.removeChannelModel(channel.id, unselected.modelName), true);
  assert.equal(store.settings.strategyRevision, version);
  assert.equal(store.removeChannelModel(channel.id, queued.modelName), true);
  assert.equal(store.settings.strategyRevision, version + 1);
  assert.equal(new RelayStore(dir).settings.strategyRevision, version + 1);
  assert.deepEqual(store.getRoleConfig("oracle").queueTiers, { [MAIN]: "T2" });
});

test("authenticated REST and per-session MCP snapshots, queue-scoped quota deltas and pre-dispatch strategy gate", { timeout: 15000 }, async (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const telemetry = new TelemetryLogger(dir);
  const orchestrator = new RelayOrchestrator(store, telemetry);
  const clientRegistry = new ClientRegistry(store, dir);
  const { token } = clientRegistry.create({ label: "Fixture upstream" });
  const engine = orchestrator.engines.codex;
  const ids = [];
  engine.runTurn = async ({ model, onSessionReady }) => {
    const sessionId = "fixture-" + ids.push(model.id);
    onSessionReady(sessionId);
    return { sessionId, text: "Test model completed", resolvedModel: model.id, elapsedMs: 100, usage: { cacheReported: false } };
  };
  engine.latestRateLimits = {
    generation: engine.connectionGeneration, accountScope: engine.currentAccountScope(),
    fetchedAtMs: Date.now(), primary: { usedPercent: 20, resetsAtMs: Date.now() + 60000 },
  };
  const initialLimits = engine.latestRateLimits;
  engine.readRateLimits = async () => engine.latestRateLimits;
  orchestrator.getDashboardState = async () => ({ settings: store.getPublicState() });
  const quotas = new QuotaRegistry({ context: { codexEngine: engine } });
  orchestrator.attachQuotaRegistry(quotas);
  const clients = [];
  let server;
  const originalCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  try {
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ account_id: "strategy-fixture" }));
    const targets = await officialQuotaTargets(store);
    const codex = targets.find(({ provider }) => provider === "codex");
    const agy = targets.find(({ provider }) => provider === "agy");
    engine.latestRateLimits = { ...initialLimits, fetchedAtMs: Date.now(),
      accountScope: codex.codexHome, codexIdentity: codex.codexIdentity };
    quotas.save(agy, { windows: [{ label: "Unqueued", usedPercent: 99 }] });
    server = await createDaemonHttpServer({ store, telemetry, orchestrator, clientRegistry, port: 0 });
    const rest = async (route, body, authorized = true) => {
      const headers = { "Content-Type": "application/json" };
      if (authorized) headers["X-Astand-UI-Token"] = server.uiToken;
      return fetch("http://" + server.host + ":" + server.port + route, {
        method: body === undefined ? "GET" : "POST",
        headers, body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
      });
    };
    assert.equal((await rest("/api/roles/sync-queue", { fromRole: "oracle" }, false)).status, 401);
    assert.equal((await rest("/api/roles/sync-queue", { fromRole: "unknown" })).status, 400);
    let response = await rest("/api/settings", { enabled: true, activeStrategyId: "free_first", roles: { oracle: { queue, queueTiers } } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).settings.activeStrategyId, "free_first");
    response = await rest("/api/roles/sync-queue", { fromRole: "oracle" });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).settings.roles.hephaestus.queueTiers, queueTiers);

    async function connect() {
      const client = new Client({ name: "wave2a-test", version: "1.0.0" });
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(new URL(server.mcpUrl()), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      });
      await client.connect(transport, { timeout: 3000 });
      assert.ok(transport.sessionId);
      return { client, sessionId: transport.sessionId };
    }
    async function status(client) {
      const result = await client.callTool({ name: "agent_relay_session", arguments: { action: "status" } }, undefined, { timeout: 3000 });
      return JSON.parse(result.content[0].text).strategySync;
    }
    async function ask(client, modelId, waitSec, idempotencyKey, strategyVersion) {
      return client.callTool({ name: "agent_relay_ask", arguments: { cwd: dir, prompt: "Use the fixture.", modelId, waitSec, idempotencyKey, strategyVersion } }, undefined, { timeout: 5000 });
    }

    const first = await connect();
    const full = await status(first.client);
    assert.equal(full.status, "full");
    assert.equal(full.version, 1);
    assert.equal(full.activeStrategy.id, "free_first");
    assert.ok(full.activeStrategy.prompt);
    assert.deepEqual(full.strategyOrder, store.settings.smartStrategies.map(({ id }) => id),
      "the published sync carries the visible strategy list in its user-defined order");
    assert.deepEqual(full.tiers.oracle.map(({ tier }) => tier), ["T1", "T4"]);
    assert.equal(full.quotas.schema, 1);
    assert.equal(full.quotas.cached, true);
    assert.deepEqual(full.quotas.items.map(({ provider, profileId, engines }) => [provider, profileId, engines]),
      [["codex", "default", ["codex"]]]);
    assert.equal(full.quotas.items[0].remainingPct, 80);
    assert.equal("accountScope" in full.quotas.items[0], false);
    engine.latestRateLimits = { ...engine.latestRateLimits, fetchedAtMs: Date.now() + 1 };
    assert.deepEqual(await status(first.client), { status: "unchanged", version: 1 });

    const second = await connect();
    assert.notEqual(first.sessionId, second.sessionId);
    assert.equal((await status(second.client)).status, "full");
    const smart = await ask(first.client, SECOND, 5);
    assert.equal(smart.isError, false);
    assert.equal(ids.at(-1), SECOND);
    assert.equal(smart.content.length, 1);

    const edit = await rest("/api/settings", { strategy: { op: "edit", id: "free_first", name: "Economy edited", prompt: "Prefer T1 when ready." } });
    assert.equal(edit.status, 200);
    const changed = await status(first.client);
    assert.equal(changed.status, "changed");
    assert.equal(changed.version, 2);
    assert.equal(changed.activeStrategy.prompt, "Prefer T1 when ready.");
    assert.equal("tiers" in changed, false);

    assert.equal((await rest("/api/settings", { activeStrategyId: "max_quality" })).status, 200);
    const blocked = await ask(first.client, SECOND, 5, "strategy-retry");
    assert.match(blocked.content[0].text, /^\[STRATEGY_CHANGED\]/);
    assert.equal(blocked.structuredContent.blocked, true);
    assert.equal(blocked.structuredContent.status, "strategy_changed");
    assert.deepEqual(ids, [SECOND]);
    assert.equal(orchestrator.jobs.size, 1);
    assert.equal(orchestrator.pendingAdmissions.size, 0);
    const delta = blocked.structuredContent.strategySync;
    assert.equal(delta.version, 3);
    assert.equal(delta.mode ?? "smart", "smart", "mode no longer flips (ordered strategy retired), so it may be absent from the delta");
    assert.equal(delta.activeStrategy.id, "max_quality");
    assert.equal("tiers" in delta, false);
    assert.deepEqual(await status(first.client), { status: "unchanged", version: 3 });
    const ordered = await ask(first.client, SECOND, 5, "strategy-retry");
    assert.equal(ordered.isError, false);
    assert.deepEqual(ids, [SECOND, SECOND], "an explicit queued model is honored in ordered mode");
    assert.equal(ordered.content.length, 1);
    const defaultOrder = await ask(first.client, undefined, 5);
    assert.equal(defaultOrder.isError, false);
    assert.equal(ids.at(-1), MAIN, "omitting a model still follows ordered priority");

    const tierEdit = await rest("/api/settings", { roles: { oracle: { queueTiers: { [MAIN]: "T3" } } } });
    assert.equal(tierEdit.status, 200);
    // A tier-only delta must still carry the whole active strategy: the Lead cannot recover the
    // current scheduling prompt from `tiers` alone.
    const tierOnly = await status(first.client);
    assert.equal(tierOnly.status, "changed");
    assert.equal(tierOnly.tiers.oracle[0].tier, "T3");
    assert.equal("quotas" in tierOnly, false, "only the tier changed at this point");
    assert.equal(tierOnly.activeStrategy.id, "max_quality");
    assert.equal(tierOnly.activeStrategy.name, store.settings.smartStrategies.find(({ id }) => id === "max_quality").name);
    assert.equal(tierOnly.activeStrategy.prompt, store.settings.smartStrategies.find(({ id }) => id === "max_quality").prompt);
    assert.equal(tierOnly.activeStrategy.version, store.settings.strategyRevision);
    engine.latestRateLimits = { ...engine.latestRateLimits, primary: { ...engine.latestRateLimits.primary, usedPercent: 25 } };
    store.setCooldown(SECOND, { untilMs: Date.now() + 60000, reason: "rate_limit_reached" });
    const quota = await status(first.client);
    // Pool A #45: quota/cooldown-only deltas are delivered but never bump the strategy version.
    assert.equal(quota.status, "changed");
    assert.equal(quota.version, 4);
    assert.equal("tiers" in quota, false, "the tier delta was already delivered above");
    assert.equal(quota.quotas.items[0].remainingPct, 75);
    assert.equal(quota.cooldowns[SECOND].reason, "rate_limit_reached");
    assert.equal(quota.activeStrategy.id, "max_quality");
    assert.equal(quota.activeStrategy.prompt, store.settings.smartStrategies.find(({ id }) => id === "max_quality").prompt);
    assert.equal((await status(second.client)).version, 2);
    engine.latestRateLimits = { ...engine.latestRateLimits, primary: { ...engine.latestRateLimits.primary, usedPercent: 30 } };
    const dispatchedBefore = ids.length;
    const quotaOnly = await ask(first.client, MAIN, 5);
    // A pure quota refresh must not block dispatch; the delta rides along after the dispatch.
    assert.equal(quotaOnly.isError, false);
    assert.notEqual(quotaOnly.structuredContent?.status, "strategy_changed");
    assert.equal(ids.length, dispatchedBefore + 1);
    const quotaSync = JSON.parse(quotaOnly.content[1].text).strategySync;
    assert.equal(quotaSync.version, 4);
    assert.equal(quotaSync.quotas.items[0].remainingPct, 70);
    assert.equal("tiers" in quotaSync, false);
    assert.equal(quotaSync.activeStrategy.id, "max_quality");
    assert.equal(quotaSync.activeStrategy.prompt,
      store.settings.smartStrategies.find(({ id }) => id === "max_quality").prompt);
    const priorVersion = quotaSync.version;
    const startedCount = ids.length;
    let markPreflightEntered, releasePreflight;
    const preflightEntered = new Promise((resolve) => { markPreflightEntered = resolve; });
    const preflightPause = new Promise((resolve) => { releasePreflight = resolve; });
    const readRateLimits = engine.readRateLimits;
    engine.readRateLimits = async () => {
      engine.readRateLimits = readRateLimits;
      markPreflightEntered();
      await preflightPause;
      return readRateLimits();
    };
    const inFlight = ask(first.client, MAIN, 5);
    try {
      await Promise.race([preflightEntered, inFlight.then(() => assert.fail("expected quota preflight"))]);
      store.updateTopSettings({ activeStrategyId: "balanced" });
      const parallel = await Promise.all([
        ask(first.client, MAIN, 5, "concurrent-a", priorVersion),
        ask(first.client, MAIN, 5, "concurrent-b", priorVersion),
      ]);
      for (const result of parallel) {
        assert.match(result.content[0].text, /^\[STRATEGY_CHANGED\]/);
        assert.equal(result.structuredContent.strategySync.version, priorVersion + 1);
        assert.equal(result.structuredContent.strategySync.activeStrategy.id, "balanced");
      }
    } finally {
      releasePreflight();
      engine.readRateLimits = readRateLimits;
      await inFlight;
    }
    assert.match((await inFlight).content[0].text, /^\[STRATEGY_CHANGED\]/);
    assert.equal(ids.length, startedCount, "neither the stale requests nor the in-flight legacy ask dispatch");
    assert.deepEqual(await status(first.client), { status: "unchanged", version: priorVersion + 1 });
    assert.equal((await ask(first.client, MAIN, 5, "concurrent-a", priorVersion + 1)).isError, false);
    assert.equal(ids.length, startedCount + 1);
    store.updateTopSettings({ strategy: { op: "edit", id: "max_quality", name: "Quality revised" } });
    const revisionOnly = await ask(first.client, MAIN, 5, undefined, priorVersion + 1);
    assert.equal(revisionOnly.structuredContent.status, "strategy_changed");
    const revisionDelta = revisionOnly.structuredContent.strategySync;
    assert.equal(revisionDelta.status, "changed");
    assert.equal(revisionDelta.version, priorVersion + 2);
    assert.equal(revisionDelta.revision, store.settings.strategyRevision);
    // Even a revision-only delta repeats the effective strategy so the Lead is never left without
    // the current scheduling requirement after a blocked dispatch.
    assert.equal(revisionDelta.activeStrategy.id, "balanced");
    assert.equal(revisionDelta.activeStrategy.version, store.settings.strategyRevision);
    assert.equal(revisionDelta.activeStrategy.prompt,
      store.settings.smartStrategies.find(({ id }) => id === "balanced").prompt);
    assert.equal(ids.length, startedCount + 1);
    t.diagnostic("MCP A: full v1 → unchanged v1 → prompt v2 → ordered ask v3 → tier-only activeStrategy v4 → quota/cooldown delta (still v4) → quota-only ask dispatches (still v4) → balanced v5 → revision-only activeStrategy v6. MCP B: independent full v1 → delta v2.");
  } finally {
    try {
      await Promise.allSettled(clients.map((client) => client.close()));
      await server?.close();
    } finally {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      await Promise.all([orchestrator.shutdown(), quotas.close()]);
    }
  }
});

test("942% cache regression repairs recorded and new input totals while preserving missing usage", { timeout: 5000 }, (t) => {
  const logger = new TelemetryLogger(tempData(t));
  const broken = { cacheReported: true, totalInputTokens: 100, cachedInputTokens: 942, hitRate: 942 };
  logger.record(broken);
  const fixed = normalizeUsage("deepseek-harness", { inputTokens: 100, cachedInputTokens: 942, contextWindow: 2000 });
  assert.equal(fixed.totalInputTokens, 1042);
  assert.equal(fixed.hitRate, 90.4);
  assert.equal(fixed.contextPct, 52.1);
  assert.equal(normalizeUsage("codex", { inputTokens: 100, cachedInputTokens: 25 }).hitRate, 25);
  assert.equal(normalizeUsage("codex", { inputTokens: 0, cachedInputTokens: 10 }).hitRate, 100);
  assert.equal(normalizeUsage("claude-code", { input_tokens: 10, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 }).hitRate, 40);
  logger.record(fixed);
  logger.record(normalizeUsage("codex", { inputTokens: 250 }));
  const summary = logger.getSummary();
  assert.equal(summary.reportedTurns, 2);
  assert.equal(summary.totalInputTokens, 2084);
  assert.equal(summary.totalCachedTokens, 1884);
  assert.deepEqual(summary.chartPoints.map(({ hitRate }) => hitRate), [90.4, 90.4, null]);
  assert.deepEqual(summary.recent.map(({ hitRate }) => hitRate), [null, 90.4, 90.4]);
  assert.equal(summary.cumulativeHitRate, 90.4);
  t.diagnostic("942 cached / 100 uncached → 942 / 1,042 = 90.4% in turn, trend, and cumulative totals.");
});

test("status refreshes at most three queued targets in the background and reuses cached identities", { timeout: 5000 }, async (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(dir));
  // Pool A #50: agy is barred from Oracle; deepseek-harness is a verified read-only quota engine.
  const queued = ["cli:deepseek-harness:deepseek-reasoner", "cli:kiro:kiro-auto", MAIN];
  store.updateTopSettings({ roles: { oracle: { queue: queued }, hephaestus: { queue: ["cli:amp:amp-coding", "cli:mimo:mimo-coding"] } } });
  const requests = [];
  let finish;
  const refreshing = new Promise((resolve) => { finish = resolve; });
  orchestrator.engines.codex.readRateLimits = () => assert.fail("status must not await a Codex RPC");
  orchestrator.attachQuotaRegistry({
    get: () => ({ snapshot: null }),
    refresh(target) { requests.push(target.provider); return refreshing; },
  });
  try {
    const status = await orchestrator.sessionAction({ action: "status" });
    assert.equal(status.roles.oracle.queue.length, 3);
    const view = await buildQueueQuotaView(orchestrator);
    assert.equal(view.items.length, 5);
    assert.deepEqual(requests, ["deepseek", "kiro", "codex"]);
    const { promise } = orchestrator.queueQuotaTargets;
    await buildQueueQuotaView(orchestrator);
    assert.equal(orchestrator.queueQuotaTargets.promise, promise);
    orchestrator.queueQuotaTargets.expiresAt = 0;
    await buildQueueQuotaView(orchestrator);
    assert.notEqual(orchestrator.queueQuotaTargets.promise, promise);
  } finally {
    finish();
    await orchestrator.shutdown();
  }
});

test("successive status calls reach the fourth continuously stale quota target", { timeout: 5000 }, async (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(dir));
  store.updateTopSettings({ roles: {
    oracle: { queue: ["cli:deepseek-harness:deepseek-reasoner", "cli:kiro:kiro-auto", MAIN] }, hephaestus: { queue: ["cli:amp:amp-coding"] },
  } });
  const requests = [];
  orchestrator.attachQuotaRegistry({
    get: () => ({ refreshing: false, snapshot: { stale: true, windows: [] }, ageSec: 10 }),
    async refresh({ provider }) { requests.push(provider); },
  });
  try {
    await orchestrator.sessionAction({ action: "status" });
    await buildQueueQuotaView(orchestrator);
    assert.deepEqual(requests, ["deepseek", "kiro", "codex"]);
    await orchestrator.sessionAction({ action: "status" });
    await buildQueueQuotaView(orchestrator);
    assert.deepEqual(requests.slice(3), ["amp", "deepseek", "kiro"]);
  } finally {
    await orchestrator.shutdown();
  }
});
