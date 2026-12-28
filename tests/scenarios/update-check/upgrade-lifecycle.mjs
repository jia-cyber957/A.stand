/**
 * Scenario: the CLI upgrade queue lifecycle.
 *
 * One install source at a time, deferred busy engines, verified exits, bounded
 * timeouts, cancel/retry and the shared per-engine binary lock.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  buildCliUpgradeSpec,
  createCliUpgradeManager,
  startCliInstall,
} from "../../../src/core/cli-install.mjs";
import { clearEngineUpgradeLocks, engineLockKind, isEngineUpgrading } from "../../../src/core/cli-install/upgrade-lock.mjs";
import { fakeKillTree, fakeUpgradeChild } from "../../fixtures/mock-cli.mjs";
import { upgradeTarget, waitFor } from "./helpers.mjs";

test("CLI upgrade specs pin the target version and reject unsafe input", { timeout: 2_000 }, () => {
  const locked = buildCliUpgradeSpec({ packageName: "@example/alpha", targetVersion: "2.3.4", npmMajor: 11, allowScripts: ["@example/alpha"] });
  assert.equal(locked.ok, true);
  assert.ok(locked.args.includes("@example/alpha@2.3.4"));
  assert.ok(locked.args.includes("--allow-scripts=@example/alpha"));
  assert.ok(!locked.args.some((arg) => /;|\s/.test(arg)));

  const latest = buildCliUpgradeSpec({ packageName: "@example/alpha", targetVersion: "latest; rm -rf /", npmMajor: 10 });
  assert.equal(latest.ok, true);
  assert.ok(latest.args.includes("@example/alpha@latest"));
  assert.equal(latest.lockedVersion, "");

  assert.equal(buildCliUpgradeSpec({ packageName: "bad package; rm", targetVersion: "1.0.0" }).ok, false);
});

test("CLI batch upgrade serializes one install source and upgrades in order", { timeout: 8_000 }, async () => {
  let active = 0;
  let maxActive = 0;
  const order = [];
  const spawnedArgs = [];
  const manager = createCliUpgradeManager({
    resolveTargets: async ({ engineIds }) => ({ ok: true, items: engineIds.map((id) => upgradeTarget(id)) }),
    spawnUpgrade: (args, item) => {
      spawnedArgs.push(args);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const proc = fakeUpgradeChild({ delayMs: 8 });
      proc.once("close", () => { active -= 1; order.push(item.engineId); });
      return proc;
    },
    probeVersion: async () => "2.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  const started = await manager.start({ engineIds: ["alpha", "beta", "gamma"] });
  assert.equal(started.ok, true, started.error);
  await waitFor(() => !manager.getSnapshot().active, "batch completion");
  const snapshot = manager.getSnapshot();
  assert.equal(snapshot.completed, 3);
  assert.equal(snapshot.failed, 0);
  assert.equal(snapshot.deferred, 0);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ["alpha", "beta", "gamma"]);
  assert.ok(spawnedArgs.every((args) => args.includes("@example/alpha@2.0.0") || args.some((arg) => /@2\.0\.0$/.test(arg))));
  assert.equal(snapshot.items[0].actualVersion, "2.0.0");
});

test("CLI upgrade limits per source but different sources may run in parallel", { timeout: 8_000 }, async () => {
  const activeBySource = new Map();
  const maxBySource = new Map();
  let maxTotal = 0;
  let activeTotal = 0;
  const manager = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [
      upgradeTarget("npm-a"),
      upgradeTarget("npm-b"),
      upgradeTarget("script-a", { source: "script", packageName: "@example/script-a", allowScripts: [] }),
    ] }),
    spawnUpgrade: (args, item) => {
      activeTotal += 1;
      maxTotal = Math.max(maxTotal, activeTotal);
      const source = item.source;
      const active = (activeBySource.get(source) || 0) + 1;
      activeBySource.set(source, active);
      maxBySource.set(source, Math.max(maxBySource.get(source) || 0, active));
      const proc = fakeUpgradeChild({ delayMs: 20 });
      proc.once("close", () => {
        activeTotal -= 1;
        activeBySource.set(source, (activeBySource.get(source) || 1) - 1);
      });
      return proc;
    },
    probeVersion: async () => "2.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  assert.equal((await manager.start({ all: true })).ok, true);
  await waitFor(() => !manager.getSnapshot().active, "mixed-source batch");
  const snapshot = manager.getSnapshot();
  assert.equal(snapshot.completed, 3);
  assert.equal(maxBySource.get("npm"), 1);
  assert.equal(maxBySource.get("script"), 1);
  assert.equal(maxTotal, 2);
});

test("a busy engine is deferred without spawning and idle children are released first", { timeout: 8_000 }, async () => {
  const spawned = [];
  const released = [];
  const manager = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("busy"), upgradeTarget("idle")] }),
    spawnUpgrade: (args, item) => { spawned.push(item.engineId); return fakeUpgradeChild({ delayMs: 5 }); },
    probeVersion: async () => "2.0.0",
    isEngineBusy: (engineId) => engineId === "busy" ? ["job-1"] : [],
    releaseIdleProcesses: (engineId) => { released.push(engineId); return { ok: true, closed: 1 }; },
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  assert.equal((await manager.start({ all: true })).ok, true);
  await waitFor(() => !manager.getSnapshot().active, "deferred batch");
  const snapshot = manager.getSnapshot();
  const busy = snapshot.items.find((item) => item.engineId === "busy");
  assert.equal(busy.status, "deferred_in_use");
  assert.match(busy.error, /任务运行中/);
  assert.equal(snapshot.deferred, 1);
  assert.equal(snapshot.completed, 1);
  assert.deepEqual(spawned, ["idle"]);
  assert.deepEqual(released, ["idle"]);
});

test("exit code 0 without a real version change is marked failed", { timeout: 8_000 }, async () => {
  const manager = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("stuck", { targetVersion: "2.0.0" })] }),
    spawnUpgrade: () => fakeUpgradeChild({ code: 0 }),
    probeVersion: async () => "1.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  assert.equal((await manager.start({ engineIds: ["stuck"] })).ok, true);
  await waitFor(() => !manager.getSnapshot().active, "verification failure");
  const item = manager.getSnapshot().items[0];
  assert.equal(item.status, "failed");
  assert.equal(item.actualVersion, "1.0.0");
  assert.match(item.error, /版本未升级到位|期望 2\.0\.0/);
});

test("timeout kills the process tree and allows a verified retry", { timeout: 8_000 }, async () => {
  let mode = "hang";
  let spawns = 0;
  let kills = 0;
  const manager = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("slow")] }),
    spawnUpgrade: () => {
      spawns += 1;
      return mode === "hang" ? fakeUpgradeChild({ hang: true }) : fakeUpgradeChild({ code: 0, delayMs: 5 });
    },
    probeVersion: async () => mode === "hang" ? "1.0.0" : "2.0.0",
    killTree: async (proc) => { kills += 1; return fakeKillTree(proc); },
    npmMajorProbe: () => 0,
    timeoutMs: 40,
  });
  assert.equal((await manager.start({ engineIds: ["slow"] })).ok, true);
  await waitFor(() => !manager.getSnapshot().active, "timeout completion", 2_000);
  const timedOut = manager.getSnapshot().items[0];
  assert.equal(timedOut.status, "failed");
  assert.match(timedOut.error, /超时/);
  assert.equal(kills, 1);

  mode = "ok";
  assert.equal((await manager.start({ engineIds: ["slow"] })).ok, true);
  await waitFor(() => !manager.getSnapshot().active, "timeout retry");
  assert.equal(manager.getSnapshot().items[0].status, "completed");
  assert.equal(spawns, 2);
});

test("cancel waits for a verified exit and then permits a retry", { timeout: 8_000 }, async () => {
  let mode = "hang";
  let killed = false;
  const manager = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("cancel-me")] }),
    spawnUpgrade: () => mode === "hang" ? fakeUpgradeChild({ hang: true }) : fakeUpgradeChild({ code: 0, delayMs: 5 }),
    probeVersion: async () => "2.0.0",
    killTree: async (proc) => { killed = true; return fakeKillTree(proc); },
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  assert.equal((await manager.start({ engineIds: ["cancel-me"] })).ok, true);
  await waitFor(() => manager.getSnapshot().items[0].status === "running", "upgrade start");
  const cancelled = await manager.cancel({ engineId: "cancel-me" });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  assert.equal(killed, true);
  assert.equal(manager.getSnapshot().items[0].status, "cancelled");
  await waitFor(() => !manager.getSnapshot().active, "cancel batch settle");

  mode = "ok";
  assert.equal((await manager.start({ engineIds: ["cancel-me"] })).ok, true);
  await waitFor(() => !manager.getSnapshot().active, "cancel retry");
  assert.equal(manager.getSnapshot().items[0].status, "completed");
});

test("duplicate upgrade clicks are de-duplicated while the queue is active", { timeout: 8_000 }, async () => {
  let spawns = 0;
  const manager = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("double")] }),
    spawnUpgrade: () => { spawns += 1; return fakeUpgradeChild({ delayMs: 30 }); },
    probeVersion: async () => "2.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  const first = await manager.start({ engineIds: ["double"] });
  const second = await manager.start({ engineIds: ["double"] });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.busy, true);
  assert.equal(second.snapshot.batchId, first.snapshot.batchId);
  await waitFor(() => !manager.getSnapshot().active, "duplicate batch");
  assert.equal(spawns, 1);
});

test("per-engine upgrade lock blocks overlap and is released after a verified exit", { timeout: 8_000 }, async (t) => {
  t.after(clearEngineUpgradeLocks);
  clearEngineUpgradeLocks();
  let secondSpawns = 0;
  const first = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("locked")] }),
    spawnUpgrade: () => fakeUpgradeChild({ hang: true }),
    probeVersion: async () => "2.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  const second = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("locked")] }),
    spawnUpgrade: () => { secondSpawns += 1; return fakeUpgradeChild({ delayMs: 5 }); },
    probeVersion: async () => "2.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  assert.equal((await first.start({ engineIds: ["locked"] })).ok, true);
  await waitFor(() => isEngineUpgrading("locked"), "first upgrade lock");
  assert.equal(isEngineUpgrading("other"), false);

  // A second upgrade of the same engine must be deferred, never overlapped.
  assert.equal((await second.start({ engineIds: ["locked"] })).ok, true);
  await waitFor(() => !second.getSnapshot().active, "second batch settles");
  const deferred = second.getSnapshot().items[0];
  assert.equal(deferred.status, "deferred_in_use");
  assert.match(deferred.error, /正在升级/);
  assert.equal(secondSpawns, 0);

  const cancelled = await first.cancel({ engineId: "locked" });
  assert.equal(cancelled.ok, true);
  await waitFor(() => !isEngineUpgrading("locked"), "lock released after verified exit");
});

test("install and upgrade share one per-engine binary lock", { timeout: 8_000 }, async (t) => {
  t.after(clearEngineUpgradeLocks);
  clearEngineUpgradeLocks();
  let installSpawns = 0;
  let upgradeSpawns = 0;
  const installChild = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.pid = 600_000 + Math.floor(Math.random() * 10_000);
    proc.kill = () => true;
    return proc;
  };

  // --- an upgrade in flight blocks an install of the SAME engine ---------------------------
  const manager = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("codex")] }),
    spawnUpgrade: () => { upgradeSpawns += 1; return fakeUpgradeChild({ hang: true }); },
    probeVersion: async () => "2.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  assert.equal((await manager.start({ engineIds: ["codex"] })).ok, true);
  await waitFor(() => isEngineUpgrading("codex"), "upgrade lock");
  assert.equal(engineLockKind("codex"), "upgrade");

  const blocked = await startCliInstall({
    engineId: "codex",
    spawnInstall: () => { installSpawns += 1; return installChild(); },
    probeNpmVersion: () => 11,
  });
  assert.equal(blocked.ok, false, "an install must not start while the same engine is upgraded");
  assert.match(blocked.error, /upgrad/i);
  assert.equal(installSpawns, 0);
  assert.equal(isEngineUpgrading("codex"), true, "the upgrade keeps the lock");

  // --- an install in flight defers the upgrade of the SAME engine --------------------------
  await manager.cancel({ engineId: "codex" });
  await waitFor(() => !isEngineUpgrading("codex"), "upgrade lock released after cancel");
  const hanging = installChild();
  const install = await startCliInstall({
    engineId: "codex",
    spawnInstall: () => { installSpawns += 1; return hanging; },
    probeNpmVersion: () => 11,
  });
  assert.equal(install.ok, true, install.error);
  assert.equal(engineLockKind("codex"), "install");

  const second = createCliUpgradeManager({
    resolveTargets: async () => ({ ok: true, items: [upgradeTarget("codex")] }),
    spawnUpgrade: () => { upgradeSpawns += 1; return fakeUpgradeChild({ delayMs: 5 }); },
    probeVersion: async () => "2.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  const spawnsBefore = upgradeSpawns;
  assert.equal((await second.start({ engineIds: ["codex"] })).ok, true);
  await waitFor(() => !second.getSnapshot().active, "deferred upgrade batch");
  const deferred = second.getSnapshot().items[0];
  assert.equal(deferred.status, "deferred_in_use");
  assert.match(deferred.error, /安装/);
  assert.equal(upgradeSpawns, spawnsBefore, "the upgrade must never overlap the install");

  // --- the install releases the shared lock when its process exits --------------------------
  hanging.emit("close", 0);
  await waitFor(() => !isEngineUpgrading("codex"), "install lock released");
  assert.equal(installSpawns, 1);
});
