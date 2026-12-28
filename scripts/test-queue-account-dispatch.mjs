/**
 * #29 regression: a role-queue entry can be pinned to one CLI account.
 *
 *   ① `{ id, accountProfileId }` queue rows and the `queueAccounts` map both load/save the pin;
 *   ② an unpinned legacy queue (no account field at all) keeps running on 主 (default) with no
 *      forced migration and no error;
 *   ③ dispatch starts the job on the bound account (its profile overlay), never on 主 by accident.
 *
 * Everything runs in-process against a temp data dir; the Codex engine is a fixture so no CLI is
 * spawned. Watchdog: each case must finish within 20s.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveProfileDir } from "../src/core/cli-profiles.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";

const TIMEOUT = 20_000;
const CODEX = "cli:codex:gpt-5-codex";

function tempData(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-queue-account-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Replace the real Codex adapter with a recorder while keeping the account-rotation layer. */
function recordCodexTurns(orchestrator, calls) {
  const engine = orchestrator.engines.codex;
  engine.supportsLaunchOverlay = true;
  engine.latestRateLimits = null;
  engine.readRateLimits = async () => null;
  engine.runTurn = async (options) => {
    calls.push(options);
    options.onSessionReady?.("queue-account-session");
    return {
      sessionId: "queue-account-session",
      text: "fixture completed",
      resolvedModel: options.model.id,
      elapsedMs: 1,
      usage: { cacheReported: false },
    };
  };
  return engine;
}

async function withOrchestrator(t, dir, fn) {
  const store = new RelayStore(dir);
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(dir));
  try {
    return await fn({ store, orchestrator });
  } finally {
    await orchestrator.shutdown();
  }
}

test("an inline accountProfileId queue row survives a store reopen as a queueAccounts pin", { timeout: TIMEOUT }, (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const added = store.addCliAccountProfile("codex", "Backup");
  assert.equal(added.ok, true, added.error);
  const backup = added.profile.id;

  const raw = JSON.parse(fs.readFileSync(store.settingsPath, "utf8"));
  raw.roles.oracle.queue = [{ id: CODEX, accountProfileId: backup }];
  raw.roles.oracle.modelId = CODEX;
  raw.roles.oracle.queueTiers = { [CODEX]: "T2" };
  delete raw.roles.oracle.queueAccounts;
  fs.writeFileSync(store.settingsPath, JSON.stringify(raw));

  const reopened = new RelayStore(dir);
  assert.deepEqual(reopened.settings.roles.oracle.queue, [CODEX], "rows normalize to plain ids");
  assert.deepEqual(reopened.settings.roles.oracle.queueAccounts, { [CODEX]: backup });
  const config = reopened.getRoleConfig("oracle");
  assert.equal(config.queue[0].accountProfileId, backup);
});

test("a legacy queue without account fields defaults to 主 without migration or error", { timeout: TIMEOUT }, async (t) => {
  const dir = tempData(t);
  const calls = [];
  const store = new RelayStore(dir);
  assert.equal(store.addCliAccountProfile("codex", "Backup").ok, true);

  // Strip every account field from disk and reopen: normalization must not rewrite the file just
  // to invent an empty queueAccounts map.
  const raw = JSON.parse(fs.readFileSync(store.settingsPath, "utf8"));
  raw.roles.oracle.queue = [CODEX];
  raw.roles.oracle.modelId = CODEX;
  raw.roles.oracle.queueTiers = { [CODEX]: "T2" };
  delete raw.roles.oracle.queueAccounts;
  fs.writeFileSync(store.settingsPath, JSON.stringify(raw));
  const legacy = new RelayStore(dir);
  assert.equal("queueAccounts" in JSON.parse(fs.readFileSync(legacy.settingsPath, "utf8")).roles.oracle, false,
    "loading a legacy config must not force a migration");
  assert.deepEqual(legacy.getRoleConfig("oracle").queueAccounts, {});
  assert.equal(legacy.getRoleConfig("oracle").queue[0].accountProfileId, undefined);

  await withOrchestrator(t, dir, async ({ store: liveStore, orchestrator }) => {
    liveStore.updateTopSettings({ enabled: true, roles: { oracle: { queue: [CODEX], queueTiers: { [CODEX]: "T2" } } } });
    assert.deepEqual(liveStore.settings.roles.oracle.queueAccounts, {}, "no pin means the implicit 主 slot");

    recordCodexTurns(orchestrator, calls);
    const result = await orchestrator.ask({
      role: "oracle", cwd: dir, prompt: "Legacy queue default account.", modelId: CODEX, waitSec: 10,
    });
    assert.equal(result.status, "completed", result.text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].preferredProfileId,"default","legacy resolves 主 for this job, settings stay unpinned");
    assert.equal(calls[0].launchOverlay?.env?.CODEX_HOME || "", "", "主 runs in the native login directory");
    assert.equal(orchestrator.jobs.get(result.jobId).accountProfileId,"default");
  });
});

test("dispatch lands on the account a queue entry is bound to, not the first account", { timeout: TIMEOUT }, async (t) => {
  const dir = tempData(t);
  const calls = [];
  await withOrchestrator(t, dir, async ({ store, orchestrator }) => {
    const added = store.addCliAccountProfile("codex", "Backup");
    assert.equal(added.ok, true, added.error);
    const backup = added.profile.id;
    store.updateTopSettings({
      enabled: true,
      roles: { oracle: { queue: [CODEX], queueTiers: { [CODEX]: "T1" }, queueAccounts: { [CODEX]: backup } } },
    });
    assert.equal(store.getRoleConfig("oracle").queueAccounts[CODEX], backup);

    recordCodexTurns(orchestrator, calls);
    const result = await orchestrator.ask({
      role: "oracle", cwd: dir, prompt: "Run on the bound account.", modelId: CODEX, waitSec: 10,
    });
    assert.equal(result.status, "completed", result.text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].preferredProfileId, backup);
    assert.equal(calls[0].launchOverlay?.env?.CODEX_HOME, resolveProfileDir(dir, "codex", backup),
      "the selected account overlay must be the bound profile, never 主");
    assert.equal(orchestrator.jobs.get(result.jobId).accountProfileId, backup);
  });
});
