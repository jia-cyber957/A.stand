// Pool A #45 item 3: dispatch consumes only ready health info and never waits on a quota RPC.
// Run: node --test --test-timeout=60000 scripts/test-45-zero-preflight.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { codexAccountIdentity } from "../src/engines/codex/account-identity.mjs";
import { accountScope } from "../src/engines/codex/quota.mjs";

function fixture(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-45-preflight-"));
  const dataDir = path.join(dir, "data");
  const cwd = path.join(dir, "cwd");
  const codexHome = path.join(dir, "codex-home");
  fs.mkdirSync(cwd);
  fs.mkdirSync(dataDir);
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ account_id: "preflight-fixture" }));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  const store = new RelayStore(dataDir);
  store.updateTopSettings({ enabled: true });
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(dataDir));
  const engine = orchestrator.engines.codex;
  engine.currentAccountScope = () => accountScope(codexHome);
  t.after(async () => {
    await orchestrator.shutdown();
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cwd, codexHome, store, orchestrator, engine };
}

test("a hanging quota RPC never blocks selection or launch", { timeout: 20_000 }, async (t) => {
  const { cwd, orchestrator, engine } = fixture(t);
  const prompts = [];
  engine.runTurn = async ({ onSessionReady }) => {
    prompts.push("run");
    onSessionReady?.("preflight-session");
    return { sessionId: "preflight-session", text: "started", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };
  engine.latestRateLimits = null;
  let reads = 0;
  engine.readRateLimits = () => {
    reads++;
    return new Promise(() => {}); // never settles
  };

  const started = Date.now();
  const receipt = await orchestrator.ask({ cwd, prompt: "go", waitSec: 0 });
  assert.ok(Date.now() - started < 2_000, `dispatch waited ${Date.now() - started}ms on the quota RPC`);
  assert.equal(receipt.status, "started", receipt.text);
  assert.equal(prompts.length, 1);
  assert.equal(orchestrator.jobs.get(receipt.jobId).modelId, "cli:codex:gpt-5-codex"); // #53 canonical output

  // One engine means one in-flight background check: a burst of dispatches never opens a second
  // quota read for the same engine.
  await delay(50);
  assert.equal(reads, 1, `expected a single-flight quota read, got ${reads}`);
  await Promise.all(Array.from({ length: 5 }, () => orchestrator.ask({ cwd, prompt: "again", waitSec: 0 })));
  await delay(50);
  assert.equal(reads, 1, `the background quota check must stay single-flight per engine, got ${reads}`);
});

test("a fresh exhausted snapshot blocks the exact model before launch without cross-model fallback", { timeout: 20_000 }, async (t) => {
  const { cwd, codexHome, orchestrator, engine } = fixture(t);
  const scope = accountScope(codexHome);
  const identity = codexAccountIdentity(codexHome).identity;
  let runs = 0;
  engine.runTurn = async () => {
    runs++;
    return { sessionId: "should-not-start", text: "unexpected", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };
  engine.readRateLimits = () => new Promise(() => {});
  engine.initialized = true;
  engine.connectionGeneration = 3;
  engine.connectionAccountScope = scope;
  engine.latestRateLimits = {
    accountScope: scope,
    codexIdentity: identity,
    generation: 3,
    fetchedAtMs: Date.now(),
    stale: false,
    primary: { usedPercent: 100, resetsAtMs: Date.now() + 60 * 60_000 },
  };
  const { preflightCodexQuotaCooldowns } = await import("../src/core/model-cooldown.mjs");
  assert.equal(engine.latestRateLimits?.primary?.usedPercent, 100,
    "fixture snapshot must be visible through the engine's in-memory quota cache");
  const direct = preflightCodexQuotaCooldowns(orchestrator.store, [orchestrator.store.getModelById("cli-codex-default")], engine);
  assert.equal(direct.applied, true, JSON.stringify(direct));
  assert.ok(orchestrator.store.getActiveCooldown("cli-codex-default", { accountScope: scope }));

  const receipt = await orchestrator.ask({ cwd, prompt: "go", waitSec: 0 });
  assert.equal(receipt.blocked, true, receipt.text);
  assert.equal(runs, 0, "an already-known hard wall must block before any engine launch");
  assert.match(receipt.text, /5h_quota_exhausted/);
  assert.equal(orchestrator.jobs.size, 0);
  const cooldown = orchestrator.store.getActiveCooldown("cli-codex-default", { accountScope: scope });
  assert.equal(cooldown?.reason, "5h_quota_exhausted");
});
