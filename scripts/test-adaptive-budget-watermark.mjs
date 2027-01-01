import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  MemoryPressureError,
  ProcessBudget,
  SLOT_TIER_COLD,
  SLOT_TIER_HOT,
  SLOT_TIER_WARM,
  processBudget,
} from "../src/engines/acp-base/pool.mjs";
import {
  ACP_COLD_IDLE_MS,
  ACP_IDLE_MS,
  ACP_WARM_IDLE_MS,
  resolveIdleMs,
} from "../src/engines/acp-base/lifecycle.mjs";
import { CodexEngine } from "../src/engines/codex.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { UniversalHeadlessEngine } from "../src/engines/universal-headless.mjs";
import { runMounted } from "../src/engines/gateway/mount.mjs";
import { compactStatus } from "../src/daemon/mcp-tools/session.mjs";
import {
  MAX_CONCURRENCY_HARD_LIMIT,
  MIN_CONCURRENCY,
  SystemWatermarkGuard,
  recommendMaxConcurrency,
  sampleMemoryWatermark,
} from "../src/core/system-budget.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { normalizeCliConcurrencyLimits } from "../src/core/store/top-settings.mjs";
import {
  canonicalEntryConcurrencyKey,
  cliConcurrencyBucket,
  createAdmissionMethods,
  resolveCliConcurrencyLimit,
} from "../src/core/orchestrator/admission.mjs";
import { createAskTurnMethods } from "../src/core/orchestrator/ask-turn.mjs";

const HERE = fileURLToPath(import.meta.url);
const GIB = 1024 ** 3;

// ---------------------------------------------------------------------------
// Fixture children (never a real CLI, never a-stand.exe)
// ---------------------------------------------------------------------------
if (process.argv.includes("--acp-fixture") || process.argv.includes("--codex-fixture")) {
  let sequence = 0;
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    if (method === "session/cancel" || method === "initialized" || method === "fixture/never") return;
    if (method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } } });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    if (method === "model/list") return send({ id, result: { data: [{ model: "fixture", isDefault: true }] } });
    send({ jsonrpc: "2.0", id, result: method === "session/new"
      ? { sessionId: `session-${++sequence}`, configOptions: [{ id: "model", options: [{ value: "fixture", name: "Fixture" }] }] }
      : {} });
  }).on("close", () => process.exit(0));
} else if (process.argv.includes("--headless-fixture")) {
  // Headless turn child: waits HOLD-<ms> (parsed from the prompt), then prints its own marker.
  const prompt = process.argv.at(-1) || "";
  const marker = /MARKER-[A-Za-z0-9]+/.exec(prompt)?.[0] || "no-marker";
  const holdMs = Number(/HOLD-(\d+)/.exec(prompt)?.[1] ?? 0);
  const keepAlive = setInterval(() => {}, 1000);
  setTimeout(() => {
    clearInterval(keepAlive);
    process.stdout.write(`fixture-stdout ${marker}\n`, () => process.exit(0));
  }, holdMs);
} else {
  const fixture = (fn) => async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-adaptive-"));
    try { return await fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  const until = async (fn, timeoutMs = 5000) => {
    const end = Date.now() + timeoutMs;
    while (!fn()) {
      assert.ok(Date.now() < end, "condition timed out");
      await delay(20);
    }
  };
  const makeAcp = (budget, extra = {}) => new UniversalAcpEngine(
    { id: "fixture", readOnlyMode: "plan", args: [HERE, "--acp-fixture"] },
    () => ({ command: process.execPath }),
    { budget, ...extra },
  );
  const makeCodex = (budget, extra = {}) => new CodexEngine(() => false, {
    budget,
    ...extra,
    resolveBinaryFn: () => ({ command: process.execPath, prefixArgs: [HERE, "--codex-fixture"] }),
  });
  const releaseAll = (budget) => {
    for (const entry of [...budget.entries]) entry.state?.budgetTicket?.release?.();
  };

  // -------------------------------------------------------------------------
  // 1. Hardware recommendation & settings 1..16
  // -------------------------------------------------------------------------
  await test("recommendMaxConcurrency matches the hardware matrix and clamps to [1,16]", { timeout: 10_000 }, () => {
    const matrix = [
      [{ cpus: 2, totalMemBytes: 8 * GIB }, 2],
      [{ cpus: 4, totalMemBytes: 16 * GIB }, 4],
      [{ cpus: 6, totalMemBytes: 16 * GIB }, 5],
      [{ cpus: 8, totalMemBytes: 32 * GIB }, 8],
      [{ cpus: 16, totalMemBytes: 64 * GIB }, 12],
    ];
    for (const [input, expected] of matrix) {
      const out = recommendMaxConcurrency(input);
      assert.equal(out.recommended, expected, JSON.stringify(input));
      assert.equal(out.cpus, input.cpus);
      assert.equal(out.minLimit, MIN_CONCURRENCY);
      assert.equal(out.maxLimit, MAX_CONCURRENCY_HARD_LIMIT);
    }
    // Never below 1, never above the hard cap even on a huge host.
    assert.equal(recommendMaxConcurrency({ cpus: 1, totalMemBytes: 1 * GIB }).recommended, 1);
    assert.equal(recommendMaxConcurrency({ cpus: 128, totalMemBytes: 1024 * GIB }).recommended, 12);
    assert.equal(MIN_CONCURRENCY, 1);
    assert.equal(MAX_CONCURRENCY_HARD_LIMIT, 16);
    // A real host sample is self-consistent and inside the documented range.
    const live = recommendMaxConcurrency();
    assert.ok(Number.isInteger(live.recommended) && live.recommended >= 1 && live.recommended <= 16);
  });

  await test("fresh store auto-matches hardware; a legacy settings.json keeps its manual value", { timeout: 20_000 }, fixture((root) => {
    const fresh = new RelayStore(path.join(root, "fresh"));
    assert.equal(fresh.settings.maxConcurrency, recommendMaxConcurrency().recommended);
    assert.equal(fresh.settings.maxConcurrencyManual, false);
    assert.deepEqual(fresh.settings.cliConcurrencyLimits, {});
    assert.equal(fresh.settings.defaultEntryConcurrency, 2);

    const legacyDir = path.join(root, "legacy");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "settings.json"), JSON.stringify({ maxConcurrency: 5 }));
    const legacy = new RelayStore(legacyDir);
    assert.equal(legacy.settings.maxConcurrency, 5, "a persisted value is never silently re-matched to hardware");
    assert.equal(legacy.settings.maxConcurrencyManual, true);
  }));

  await test("maxConcurrency writes clamp to 1..16 and re-detect restores the hardware match", { timeout: 20_000 }, fixture((root) => {
    const dir = path.join(root, "data");
    const store = new RelayStore(dir);
    store.updateTopSettings({ maxConcurrency: 12 });
    assert.equal(store.settings.maxConcurrency, 12);
    assert.equal(store.settings.maxConcurrencyManual, true);
    const reloaded = new RelayStore(dir);
    assert.equal(reloaded.settings.maxConcurrency, 12);
    assert.equal(reloaded.settings.maxConcurrencyManual, true);

    reloaded.updateTopSettings({ maxConcurrency: 99 });
    assert.equal(reloaded.settings.maxConcurrency, 16, "clamped to the hard limit");
    assert.equal(reloaded.settings.maxConcurrencyManual, true);
    assert.equal(new RelayStore(dir).settings.maxConcurrency, 16);

    reloaded.updateTopSettings({ redetectConcurrency: true });
    const recommended = recommendMaxConcurrency().recommended;
    assert.equal(reloaded.settings.maxConcurrency, recommended);
    assert.equal(reloaded.settings.maxConcurrencyManual, false);
    const after = new RelayStore(dir);
    assert.equal(after.settings.maxConcurrency, recommended);
    assert.equal(after.settings.maxConcurrencyManual, false);
  }));

  await test("normalizeCliConcurrencyLimits strips invalid keys/values/__proto__ and clamps to 1..16", { timeout: 10_000 }, () => {
    const raw = JSON.parse(`{
      "codex": 3,
      "  spaced  ": "4",
      "zero": 0,
      "negative": -2,
      "fraction": 1.5,
      "nullish": null,
      "booleanish": true,
      "huge": 99,
      "tiny": 1,
      "": 5,
      "__proto__": 5,
      "constructor": 2,
      "prototype": 1,
      "${"k".repeat(513)}": 2
    }`);
    const out = normalizeCliConcurrencyLimits(raw);
    assert.deepEqual(out, { codex: 3, spaced: 4, huge: 16, tiny: 1 });
    assert.equal(Object.prototype.hasOwnProperty.call(out, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(out, "constructor"), false);
    assert.equal(Object.getPrototypeOf(out), Object.prototype, "no prototype pollution");
    assert.deepEqual(normalizeCliConcurrencyLimits(null), {});
    assert.deepEqual(normalizeCliConcurrencyLimits([1, 2]), {});
    assert.deepEqual(normalizeCliConcurrencyLimits("nope"), {});
  });

  // -------------------------------------------------------------------------
  // 2. Dual-lane isolation (Probe Lane vs Business Pool)
  // -------------------------------------------------------------------------
  await test("probe lane never evicts a live business slot and rejects past its own cap", { timeout: 10_000 }, async () => {
    const budget = new ProcessBudget({ limit: 1, probeLimit: 2 });
    const killed = [];
    try {
      const business = await budget.acquire({ tier: SLOT_TIER_HOT });
      const state = { initialized: true };
      business.bind(state, async () => { killed.push("business"); return { verified: true }; });
      assert.equal(budget.getStats().hotSticky, 1);

      const probes = await Promise.all([budget.acquire({ lane: "probe" }), budget.acquire({ lane: "probe" })]);
      assert.equal(probes.length, 2);
      assert.equal(budget.entries.size, 3);
      assert.deepEqual(killed, [], "the idle L2 hot_sticky business slot must survive both probes");
      const stats = budget.getStats();
      assert.equal(stats.probes, 2);
      assert.equal(stats.hotSticky, 1);

      await assert.rejects(budget.acquire({ lane: "probe" }), (error) => {
        assert.equal(error.code, "PROCESS_BUDGET_BUSY");
        return true;
      });
      assert.deepEqual(killed, [], "a rejected 3rd probe must not evict the business slot either");
      assert.equal(budget.getStats().hotSticky, 1);
    } finally {
      releaseAll(budget);
      budget.dispose();
    }
  });

  await test("deferrable probes yield under yellow/red watermark while non-deferrable probes still run", { timeout: 10_000 }, async () => {
    let freeBytes = 3.2 * GIB; // 20% of 16 GB -> yellow
    const guard = new SystemWatermarkGuard({
      sampler: () => sampleMemoryWatermark({ freemem: freeBytes, totalmem: 16 * GIB }),
    });
    const budget = new ProcessBudget({ limit: 2, probeLimit: 4, watermarkGuard: guard });
    try {
      assert.equal(guard.level(), "yellow");
      await assert.rejects(budget.acquire({ lane: "probe", deferrable: true }), (error) => {
        assert.equal(error.code, "PROCESS_BUDGET_BUSY");
        assert.match(error.message, /PROBE_DEFERRED/);
        assert.match(error.message, /yellow/);
        return true;
      });
      const nonDeferrable = await budget.acquire({ lane: "probe" });
      assert.equal(nonDeferrable.lane, "probe", "a non-deferrable probe still runs in the yellow zone");
      nonDeferrable.release();

      freeBytes = 1 * GIB; // 6.25% -> red
      assert.equal(guard.sample({ notify: false }).level, "red");
      assert.equal(guard.level(), "red");
      await assert.rejects(budget.acquire({ lane: "probe", deferrable: true }), (error) => {
        assert.equal(error.code, "PROCESS_BUDGET_BUSY");
        assert.match(error.message, /PROBE_DEFERRED/);
        assert.match(error.message, /red/);
        return true;
      });
      assert.equal(budget.entries.size, 0);
    } finally {
      releaseAll(budget);
      budget.dispose();
      guard.stop();
    }
  });

  // -------------------------------------------------------------------------
  // 3. L1-L4 tiered TTLs & weighted LRU eviction
  // -------------------------------------------------------------------------
  await test("resolveIdleMs maps L1-L4 tiers and preserves an explicit short reapIdleMs", { timeout: 10_000 }, () => {
    assert.equal(resolveIdleMs({ slotTier: SLOT_TIER_COLD }), ACP_COLD_IDLE_MS);
    assert.equal(resolveIdleMs({ slotTier: SLOT_TIER_WARM }), ACP_WARM_IDLE_MS);
    assert.equal(resolveIdleMs({ slotTier: SLOT_TIER_HOT }), ACP_IDLE_MS);
    assert.equal(resolveIdleMs({}), ACP_IDLE_MS);
    assert.equal(resolveIdleMs(undefined), ACP_IDLE_MS);
    assert.equal(ACP_COLD_IDLE_MS, 45_000);
    assert.equal(ACP_WARM_IDLE_MS, 6 * 60_000);
    assert.equal(ACP_IDLE_MS, 15 * 60_000);
    // An explicit non-default timer (short unit-test timers) always wins.
    assert.equal(resolveIdleMs({ reapIdleMs: 50 }), 50);
    assert.equal(resolveIdleMs({ slotTier: SLOT_TIER_COLD, reapIdleMs: 50 }), 50);
    assert.equal(resolveIdleMs({ slotTier: SLOT_TIER_HOT, reapIdleMs: ACP_IDLE_MS }), ACP_IDLE_MS);
  });

  await test("weighted LRU evicts cold_disposable first, then warm_restorable, then hot_sticky", { timeout: 10_000 }, async () => {
    const budget = new ProcessBudget({ limit: 3 });
    const killed = [];
    try {
      const register = async (name, tier) => {
        const ticket = await budget.acquire({ tier });
        ticket.bind({ initialized: true }, async () => { killed.push(name); return { verified: true }; });
        return ticket;
      };
      await register("hot", SLOT_TIER_HOT);     // oldest
      await register("warm", SLOT_TIER_WARM);   // middle
      await register("cold", SLOT_TIER_COLD);   // newest
      assert.deepEqual(budget.getStats().hotSticky, 1);

      const fourth = await budget.acquire({ tier: SLOT_TIER_HOT });
      assert.deepEqual(killed, ["cold"], "the newest cold_disposable slot is reclaimed first");
      const fifth = await budget.acquire({ tier: SLOT_TIER_HOT });
      assert.deepEqual(killed, ["cold", "warm"], "warm_restorable goes before hot_sticky");
      const sixth = await budget.acquire({ tier: SLOT_TIER_HOT });
      assert.deepEqual(killed, ["cold", "warm", "hot"], "hot_sticky is the last resort");
      fourth.release();
      fifth.release();
      sixth.release();
      assert.equal(budget.entries.size, 0);
    } finally {
      releaseAll(budget);
      budget.dispose();
    }
  });

  await test("UniversalAcpEngine tiers: a disposable turn goes cold, a second cwd goes hot and never re-demotes the retired one",
    { timeout: 20_000 }, fixture(async (root) => {
      const budget = new ProcessBudget({ limit: 4 });
      const engine = makeAcp(budget);
      const cwdA = path.join(root, "a");
      const cwdB = path.join(root, "b");
      fs.mkdirSync(cwdA, { recursive: true });
      fs.mkdirSync(cwdB, { recursive: true });
      try {
        await engine.runTurn({ cwd: cwdA, role: "oracle", prompt: "OK", disposable: true });
        const [stateA] = [...engine.clients.values()];
        assert.equal(stateA.slotTier, SLOT_TIER_COLD, "a disposable turn retires its slot to cold_disposable");
        assert.equal(budget.getStats().coldDisposable, 1);

        await engine.runTurn({ cwd: cwdB, role: "oracle", prompt: "OK" });
        const states = [...engine.clients.values()];
        assert.equal(states.length, 2, "one child per working directory");
        const stateB = states.find((state) => state !== stateA);
        assert.equal(stateB.slotTier, SLOT_TIER_HOT, "the live cwd client is hot_sticky");
        assert.equal(stateA.slotTier, SLOT_TIER_COLD, "an already-cold sibling is never re-demoted by another cwd");
        const stats = budget.getStats();
        assert.equal(stats.hotSticky, 1);
        assert.equal(stats.coldDisposable, 1);
        assert.equal(stats.warmRestorable, 0);
      } finally {
        await engine.shutdown().catch(() => {});
        releaseAll(budget);
        budget.dispose();
      }
    }));

  // -------------------------------------------------------------------------
  // 4. Background Quarantine async reaper & Codex unverifiedStop self-heal
  // -------------------------------------------------------------------------
  await test("background quarantine reaper frees an unverified slot without any new acquire", { timeout: 20_000 }, async () => {
    const budget = new ProcessBudget({ limit: 1, quarantineBackoffMs: [25, 40] });
    let ticket = null;
    let verifyNow = false;
    let closeCalls = 0;
    try {
      ticket = await budget.acquire();
      ticket.bind({ initialized: true }, async () => {
        closeCalls++;
        if (verifyNow) return { verified: true, exited: true };
        const result = { verified: false, exited: false, survivingPids: [4242] };
        ticket.quarantine(result);
        return result;
      });
      assert.equal(budget.getStats().quarantined, 0);

      const [entry] = [...budget.entries];
      const first = await entry.close();
      assert.equal(first.verified, false);
      assert.equal(closeCalls, 1);
      assert.equal(budget.getStats().quarantined, 1, "an unverified close keeps the slot, quarantined");
      assert.equal(budget.entries.size, 1);

      verifyNow = true; // the next retry can prove the exit
      await until(() => budget.entries.size === 0 && budget.getStats().quarantined === 0);
      assert.ok(closeCalls >= 2, "the background reaper retried the close on its own");
    } finally {
      budget.dispose();
      ticket?.release();
    }
  });

  await test("Codex unverifiedStop self-heals on the next ensureConnected instead of bricking the engine", { timeout: 20_000 }, async () => {
    const budget = new ProcessBudget({ limit: 2 });
    const sleeper = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore", windowsHide: true });
    await new Promise((resolve, reject) => { sleeper.once("spawn", resolve); sleeper.once("error", reject); });
    const codex = makeCodex(budget);
    try {
      // A child whose exit can never be observed: the exact `verified: false` residue that used
      // to pin the engine forever.
      const wrapper = Object.assign(new EventEmitter(), {
        pid: sleeper.pid, exitCode: null, signalCode: null, killed: false,
        stdin: { writable: false, end() {} },
        kill() { return false; },
      });
      codex.proc = wrapper;
      const first = await codex.shutdown();
      assert.equal(first.verified, false, JSON.stringify(first));
      assert.equal(codex.unverifiedStop, true);
      assert.equal(codex.unverifiedProc, wrapper);

      await delay(10);
      // The previous app-server is now provably gone: the next connect must re-verify, not throw.
      wrapper.exitCode = 0;
      wrapper.pid = null;
      await codex.ensureConnected();
      assert.equal(codex.unverifiedStop, false, "the stale unverified flag is cleared");
      assert.equal(codex.unverifiedProc, null);
      assert.equal(codex.initialized, true);
      assert.ok(Number.isInteger(codex.proc?.pid) && codex.proc.pid > 0, "a fresh app-server is connected");
    } finally {
      await codex.shutdown().catch(() => {});
      try { sleeper.kill("SIGKILL"); } catch {}
      releaseAll(budget);
      budget.dispose();
    }
  });

  // -------------------------------------------------------------------------
  // 5. UniversalHeadlessEngine concurrent activeProcs
  // -------------------------------------------------------------------------
  await test("UniversalHeadlessEngine tracks every concurrent child and kills them all on interrupt", { timeout: 20_000 }, fixture(async (root) => {
    const engine = new UniversalHeadlessEngine(
      { id: "fixture-headless", args: [HERE, "--headless-fixture"] },
      () => ({ command: process.execPath }),
    );
    try {
      const first = engine.runTurn({ cwd: root, role: "oracle", prompt: "MARKER-Alpha HOLD-800" });
      const second = engine.runTurn({ cwd: root, role: "oracle", prompt: "MARKER-Beta HOLD-800" });
      await until(() => engine.activeProcs.size === 2);
      assert.equal(processBudget.getStats().ephemeralActive, 2, "both turn processes are in the ephemeral ledger");
      const [a, b] = await Promise.all([first, second]);
      assert.match(a.text, /MARKER-Alpha/);
      assert.doesNotMatch(a.text, /MARKER-Beta/);
      assert.match(b.text, /MARKER-Beta/);
      assert.doesNotMatch(b.text, /MARKER-Alpha/);
      assert.equal(engine.activeProcs.size, 0);
      assert.equal(processBudget.getStats().ephemeralActive, 0);

      const stuckA = engine.runTurn({ cwd: root, role: "oracle", prompt: "MARKER-Gamma HOLD-30000" }).catch(() => "rejected");
      const stuckB = engine.runTurn({ cwd: root, role: "oracle", prompt: "MARKER-Delta HOLD-30000" }).catch(() => "rejected");
      await until(() => engine.activeProcs.size === 2);
      const interrupted = await engine.interruptTurn();
      assert.equal(interrupted.verified, true, JSON.stringify(interrupted));
      assert.equal(engine.activeProcs.size, 0, "interruptTurn kills ALL concurrent children");
      assert.deepEqual(await Promise.all([stuckA, stuckB]), ["rejected", "rejected"]);
      assert.equal(await engine.shutdown().then((r) => r.verified), true);
    } finally {
      await engine.shutdown().catch(() => {});
    }
  }));

  // -------------------------------------------------------------------------
  // 6. Per-entry concurrency limits (canonical account+model buckets + defaultEntryConcurrency)
  // -------------------------------------------------------------------------
  await test("per-entry buckets share canonical account+model keys, entry overrides beat defaultEntryConcurrency, null deletes override",
    { timeout: 20_000 }, fixture(async (root) => {
      const store = new RelayStore(path.join(root, "data"));
      assert.equal(store.settings.defaultEntryConcurrency, 2, "defaultEntryConcurrency defaults to 2");
      store.updateTopSettings({ maxConcurrency: 6, defaultEntryConcurrency: 1, cliConcurrencyLimits: { "channel:ch1": 2, "cli:codex": 3, "codex": 4 } });
      store.updateTopSettings({ defaultEntryConcurrency: 99 });
      assert.equal(store.settings.defaultEntryConcurrency, 16, "defaultEntryConcurrency clamps to 1..16");
      store.updateTopSettings({ defaultEntryConcurrency: 0 });
      assert.equal(store.settings.defaultEntryConcurrency, 1, "defaultEntryConcurrency clamps low to 1");
      store.updateTopSettings({ defaultEntryConcurrency: 1 });
      assert.deepEqual(store.settings.cliConcurrencyLimits, { "channel:ch1": 2, "cli:codex": 3, "codex": 4 });

      const codexModel = { id: "cli:codex:gpt-5-codex", engine: "codex", name: "Codex" };
      const claudeModel = { id: "cli:claude-code:sonnet", engine: "claude-code", name: "Claude" };
      const channelModel = { id: "channel:ch1:gpt", engine: "codex", channelId: "ch1", channelName: "Ch1" };
      const codexKey = canonicalEntryConcurrencyKey(codexModel);
      assert.equal(codexKey, 'entry:["","default","cli:codex:gpt-5-codex"]');
      assert.equal(canonicalEntryConcurrencyKey({ ...codexModel, queueKey: "slot:default:-:cli:codex:gpt-5-codex" }), codexKey);
      assert.equal(cliConcurrencyBucket(codexModel).key, codexKey);
      assert.equal(resolveCliConcurrencyLimit(store, codexModel), 1, "legacy channel/engine keys ignored; defaultEntryConcurrency applies");
      assert.equal(resolveCliConcurrencyLimit(store, channelModel), 1);

      // Legacy read-only fallback on exact bucket.queueKey match.
      const keyedModel = { ...codexModel, queueKey: "slot:default:-:cli:codex:gpt-5-codex" };
      store.updateTopSettings({ cliConcurrencyLimits: { "slot:default:-:cli:codex:gpt-5-codex": 4 } });
      assert.equal(resolveCliConcurrencyLimit(store, keyedModel), 4, "legacy queueKey override is read as fallback");
      assert.equal(resolveCliConcurrencyLimit(store, codexModel), 1, "queueKey override without queueKey does not match plain model");

      // Canonical key override wins over legacy queueKey override, and null deletes the override.
      store.updateTopSettings({ cliConcurrencyLimits: { ...store.settings.cliConcurrencyLimits, [codexKey]: 2 } });
      assert.equal(resolveCliConcurrencyLimit(store, keyedModel), 2, "canonical override wins");
      store.updateTopSettings({ cliConcurrencyLimits: { [codexKey]: null } });
      assert.deepEqual(store.settings.cliConcurrencyLimits, {}, "null value deletes override entry");
      assert.equal(resolveCliConcurrencyLimit(store, codexModel), 1, "deleted override falls back to defaultEntryConcurrency");

      const owner = {
        store,
        running: [],
        pendingAdmissions: new Set(),
        pendingBucketAdmissions: new Map(),
        idempotencyJobs: new Map(),
        jobs: new Map(),
      };
      const admission = createAdmissionMethods((orchestrator) => ({
        runningJobs: () => orchestrator.running,
        pruneFinishedJobs() {},
        syncProcessBudget() {},
        effectiveWaitSec: (waitSec) => waitSec,
        checkEnabled: () => ({ blocked: false }),
        doorbellCommand: () => "noop",
        replayJob: async () => { throw new Error("unexpected replay"); },
        reserveCliBucket: (model) => admission.reserveCliBucket.call(orchestrator, model),
      }));
      let jobSeq = 0;
      const launch = (model) => async ({ release }) => {
        const reservation = admission.reserveCliBucket.call(owner, model);
        if (reservation.blocked) return reservation;
        const jobId = `job-${++jobSeq}`;
        try {
          await delay(20);
          owner.running.push({
            jobId, engine: model.engine, channelId: model.channelId || "", concurrencyBucket: reservation.bucket.key,
          });
          return { started: true, jobId, bucket: reservation.bucket.key };
        } finally {
          reservation.release();
          release({ jobId });
        }
      };
      const ask = (model) => admission.withAdmission.call(owner, { waitSec: 0 }, launch(model));

      const [first, second] = await Promise.all([ask(codexModel), ask(codexModel)]);
      assert.equal(first.started, true);
      assert.equal(first.bucket, codexKey);
      assert.equal(second.blocked, true);
      assert.equal(second.status, "cli_concurrency_limit");
      assert.equal(second.limit, 1);

      const [different, blockedAgain] = await Promise.all([ask(claudeModel), ask(codexModel)]);
      assert.equal(different.started, true);
      assert.equal(blockedAgain.blocked, true);
      assert.equal(blockedAgain.running, 1, "the still-running codex job holds its bucket");

      store.updateTopSettings({ defaultEntryConcurrency: 2 });
      const [c1, c2] = await Promise.all([ask(channelModel), ask(channelModel)]);
      assert.equal(c1.started, true);
      assert.equal(c2.started, true);
      const c3 = await ask(channelModel);
      assert.equal(c3.blocked, true);
      assert.equal(c3.code, "CLI_CONCURRENCY_LIMIT");
      assert.equal(c3.limit, 2, "defaultEntryConcurrency=2 governs un-overridden entries");
    }));

  // -------------------------------------------------------------------------
  // 7. OS memory watermark guard (green / yellow / red)
  // -------------------------------------------------------------------------
  await test("sampleMemoryWatermark classifies green / yellow / red by percentage and absolute floor", { timeout: 10_000 }, () => {
    const at = (freeGib, totalGib) => sampleMemoryWatermark({ freemem: freeGib * GIB, totalmem: totalGib * GIB });
    assert.equal(at(8, 16).level, "green");        // 50% and 8 GB free
    assert.equal(at(4, 16).level, "green");        // exactly 25% and 4 GB free
    assert.equal(at(3.2, 16).level, "yellow");     // 20% (15 <= pct < 25)
    assert.equal(at(2, 8).level, "yellow");        // 25% but under the 3 GB absolute floor
    assert.equal(at(2, 16).level, "red");          // 12.5% (< 15)
    assert.equal(at(1.2, 8).level, "red");         // 15% but under the 1.5 GB absolute floor
    const sample = at(3.2, 16);
    assert.equal(sample.freePct, 20);
    assert.equal(sample.freeGb, 3.2);
    assert.equal(sample.totalGb, 16);
    assert.ok(Number.isInteger(sample.freeMb) && Number.isInteger(sample.totalMb));
    // Free memory is clamped into [0, total].
    assert.equal(sampleMemoryWatermark({ freemem: 64 * GIB, totalmem: 16 * GIB }).freeGb, 16);
  });

  await test("yellow watermark sweeps cold/warm and stale hot idle slots but preserves fresh hot and leased slots",
    { timeout: 20_000 }, async () => {
      let freeBytes = 3.2 * GIB;
      const totalBytes = 16 * GIB;
      const sweeps = [];
      const budget = new ProcessBudget({ limit: 6, yellowHotIdleMs: 60_000 });
      const guard = new SystemWatermarkGuard({
        sampler: () => sampleMemoryWatermark({ freemem: freeBytes, totalmem: totalBytes }),
        onSample: (sample) => { sweeps.push(budget.handleWatermark(sample)); },
      });
      budget.attachWatermarkGuard(guard);
      const killed = [];
      const add = async (name, tier, state = { initialized: true }) => {
        const ticket = await budget.acquire({ tier });
        ticket.bind(state, async () => { killed.push(name); return { verified: true }; });
        return { ticket, state };
      };
      try {
        const cold = await add("cold", SLOT_TIER_COLD);
        const warm = await add("warm", SLOT_TIER_WARM);
        const staleHot = await add("stale-hot", SLOT_TIER_HOT);
        const freshHot = await add("fresh-hot", SLOT_TIER_HOT);
        const leased = await add("leased", SLOT_TIER_HOT, { initialized: true, inUse: 1 });
        const staleEntry = [...budget.entries].find((entry) => entry.state === staleHot.state);
        staleEntry.idleSince = Date.now() - 120_000; // idle longer than yellowHotIdleMs

        const sample = guard.sample();
        assert.equal(sample.level, "yellow");
        await Promise.all(sweeps);
        assert.deepEqual(killed, ["cold", "warm", "stale-hot"], "cold, warm and stale hot are swept in weighted order");
        assert.equal(budget.entries.size, 2, "a fresh hot_sticky slot and a leased slot survive");
        const survivors = [...budget.entries].map((entry) => entry.state);
        assert.ok(survivors.includes(freshHot.state));
        assert.ok(survivors.includes(leased.state));
      } finally {
        guard.stop();
        releaseAll(budget);
        budget.dispose();
      }
    });

  await test("red watermark flushes every unleased slot and back-pressures new business spawns", { timeout: 20_000 }, async () => {
    let freeBytes = 1 * GIB; // 6.25% of 16 GB -> red
    const sweeps = [];
    const budget = new ProcessBudget({ limit: 6 });
    const guard = new SystemWatermarkGuard({
      sampler: () => sampleMemoryWatermark({ freemem: freeBytes, totalmem: 16 * GIB }),
      onSample: (sample) => { sweeps.push(budget.handleWatermark(sample)); },
    });
    budget.attachWatermarkGuard(guard);
    const killed = [];
    const add = async (name, tier, state = { initialized: true }) => {
      const ticket = await budget.acquire({ tier, allowInRedZone: true });
      ticket.bind(state, async () => { killed.push(name); return { verified: true }; });
      return { ticket, state };
    };
    try {
      await add("cold", SLOT_TIER_COLD);
      await add("warm", SLOT_TIER_WARM);
      const freshHot = await add("fresh-hot", SLOT_TIER_HOT);
      const leased = await add("leased", SLOT_TIER_HOT, { initialized: true, inUse: 1 });

      const sample = guard.sample();
      assert.equal(sample.level, "red");
      await Promise.all(sweeps);
      assert.deepEqual(killed.sort(), ["cold", "fresh-hot", "warm"], "ALL unleased idle slots are flushed");
      assert.equal(budget.entries.size, 1, "only the leased slot survives");
      assert.equal([...budget.entries][0].state, leased.state);

      await assert.rejects(budget.acquire({ lane: "business" }), (error) => {
        assert.ok(error instanceof MemoryPressureError);
        assert.equal(error.code, "SYSTEM_MEMORY_PRESSURE");
        assert.equal(error.status, "system_memory_pressure");
        assert.equal(error.retryable, true);
        return true;
      });
      const apiChannel = await budget.acquire({ lane: "business", allowInRedZone: true });
      assert.equal(apiChannel.lane, "business", "a pure API channel bypasses the red-zone guard");
      apiChannel.release();
      assert.ok(freshHot.ticket);
    } finally {
      guard.stop();
      releaseAll(budget);
      budget.dispose();
    }
  });

  await test("ask-turn never records a model cooldown when the engine throws MemoryPressureError", { timeout: 20_000 }, fixture(async (root) => {
    const store = new RelayStore(path.join(root, "data"));
    const recordFailureCalls = [];
    const owner = {
      store,
      activeWriters: new Map(),
      telemetry: { record() {} },
      formatTelemetryFooter: () => "",
      modelCooldowns: {
        beginTurn: () => () => {},
        recordFailure: (...args) => { recordFailureCalls.push(args); return "circuit"; },
      },
    };
    const terminals = [];
    const ops = () => ({
      getEngine: () => owner.engine,
      onSessionReady: () => true,
      recordActivity: () => {},
      roleTurn1Rules: () => "",
      trimOutputIfHuge: (text) => text,
      outputPath: (jobId) => path.join(root, `${jobId}.out`),
      markJobTerminal: (job, status, error) => { terminals.push({ status, error }); job.status = status; },
      saveJobOutput() {},
      writeStatusSnapshot() {},
      doubaoVaultGuards: () => ({}),
    });
    const askTurn = createAskTurnMethods(ops);
    const model = { id: "cli:codex:gpt-5-codex", engine: "codex", name: "Codex" };
    const run = async () => {
      const job = { status: "running", waiters: [], activities: [], logPath: path.join(root, "job.log"), modelDisplayName: "Codex" };
      await askTurn.runAskTurn.call(owner, {
        job, wt: null, wsKey: "ws", repoKey: "repo", jobId: "job-1", role: "oracle", model,
        cleanRequestedSid: null, requestedExisting: null, gitRepo: null, prompt: "do work",
        effectiveCwd: root, effort: "medium", roleCfg: { effort: "medium" },
        effectiveSandbox: "workspace-write", worktreeHint: "", checkpoint: null,
        explicitTitle: "", sessionTitle: "", cleanSlot: "default", consent: null, dispatchRevision: 0,
      });
      return job;
    };

    owner.engine = { runTurn: async () => { throw new MemoryPressureError({ freeGb: 0.9, totalGb: 16, freePct: 5.6 }); } };
    const pressured = await run();
    assert.equal(recordFailureCalls.length, 0, "a memory-pressure failure is not a model/channel failure");
    assert.equal(pressured.failureClass, undefined);
    assert.equal(terminals.at(-1).status, "failed");
    assert.match(terminals.at(-1).error, /SYSTEM_MEMORY_PRESSURE/);

    // Control: an ordinary engine failure still records a cooldown, so the guard above is specific.
    owner.engine = { runTurn: async () => { throw new Error("upstream exploded"); } };
    const ordinary = await run();
    assert.equal(recordFailureCalls.length, 1);
    assert.equal(ordinary.failureClass, "circuit");
  }));

  // -------------------------------------------------------------------------
  // 8. Desktop UI rendering smoke tests (Settings & Observability)
  // -------------------------------------------------------------------------
  globalThis.window = {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
  };
  globalThis.document = { addEventListener() {}, querySelector: () => null, getElementById: () => null };
  globalThis.localStorage = { getItem: () => null, setItem() {} };

  const { setState, ui } = await import("../src/desktop-ui/core/ui-state.js");
  const { renderSettingsPage } = await import("../src/desktop-ui/pages/settings/settings-view.js");
  const { renderObservabilityPage } = await import("../src/desktop-ui/pages/observability/observability-view.js");

  await test("settings page renders the 1..16 concurrency control, hardware recommendation and amber over-hint",
    { timeout: 20_000 }, () => {
      const previousPaths = ui.systemPaths;
      try {
        ui.systemPaths = { dataDir: "—" }; // never touch the network from a render smoke test
        ui.pricing = null;
        setState({
          settings: { lang: "zh", maxConcurrency: 8, models: [] },
          hardwareConcurrency: { recommended: 4, cpus: 4, totalMemGb: 16 },
          daemon: {},
        });
        const over = renderSettingsPage();
        assert.match(over, /<input[^>]*min="1"[^>]*max="16"[^>]*data-number-key="maxConcurrency"/);
        assert.match(over, /data-action="toggle-bool"[^>]*data-key="memoryProtectionEnabled"/);
        assert.match(over, /本机推荐：4 路/);
        assert.match(over, /data-action="redetect-concurrency"/);
        assert.match(over, /class="setting-warn-hint"/);
        assert.match(over, /当前设置（8 路）高于本机推荐（4 路）/);

        setState({
          settings: { lang: "zh", maxConcurrency: 4, models: [] },
          hardwareConcurrency: { recommended: 4, cpus: 4, totalMemGb: 16 },
          daemon: {},
        });
        const matched = renderSettingsPage();
        assert.match(matched, /本机推荐：4 路/);
        assert.doesNotMatch(matched, /setting-warn-hint/, "no warning when the setting matches the recommendation");

        const css = fs.readFileSync(path.resolve("src/desktop-ui/styles/15-settings.css"), "utf8");
        assert.match(css, /\.setting-warn-hint\s*\{[^}]*color:\s*var\(--amber\)/, "the hint uses the shared amber token");
      } finally {
        ui.systemPaths = previousPaths;
      }
    });

  await test("observability page renders the process pool strip, yellow watermark dot and escaped quarantine pids",
    { timeout: 20_000 }, () => {
      const base = {
        daemon: { host: "127.0.0.1", port: 18790, loopbackAddress: "127.0.0.1:18790" },
        clients: [],
        engines: {},
        cliSubModels: {},
        dshModels: [],
        codexModels: [],
        settings: {
          lang: "zh",
          usageMode: "effective",
          models: [],
          channels: [],
          pricing: { defaultCacheMultiplier: 0.1, models: {} },
          roles: { oracle: { queue: [] }, hephaestus: { queue: [] } },
        },
        telemetry: { recent: [], byDay: [] },
        perf: { recent: [] },
        recentJobs: [],
        processPool: {
          total: 6,
          limit: 8,
          active: 1,
          hotSticky: 2,
          warmRestorable: 1,
          coldDisposable: 1,
          probes: 0,
          ephemeralActive: 0,
          quarantined: 1,
          quarantinedPids: [4321],
          watermark: { level: "yellow", freeGb: 2.1, freePct: 18 },
        },
      };
      const previous = { quotaItems: ui.quotaItems, pricing: ui.pricing };
      try {
        ui.obsRange = "today";
        ui.obsCustom = { from: "", to: "" };
        ui.obsHeatMode = "tokens";
        ui.pricing = null;
        ui.quotaItems = [];

        setState(base);
        const html = renderObservabilityPage();
        assert.match(html, /class="obs-pool-strip"/);
        assert.match(html, /class="obs-wm-dot yellow"/);
        assert.match(html, /内存黄区/);
        assert.match(html, /验退滞留/);
        assert.match(html, /title="4321"/);
        assert.match(html, /槽位 6\/8/);

        setState({ ...base, processPool: { ...base.processPool, quarantinedPids: ["<img src=x onerror=alert(1)>"] } });
        const hostile = renderObservabilityPage();
        assert.doesNotMatch(hostile, /<img/);
        assert.match(hostile, /&lt;img/);
      } finally {
        ui.quotaItems = previous.quotaItems;
        ui.pricing = previous.pricing;
      }
    });

  // -------------------------------------------------------------------------
  // 9. Oracle review regressions (P1 red-zone code preservation, reaper shutdown, demotion)
  // -------------------------------------------------------------------------
  await test("mounted runMounted preserves a SYSTEM_MEMORY_PRESSURE code instead of wrapping it",
    { timeout: 20_000 }, async () => {
      const model = {
        id: "channel:ch1:gpt", engine: "codex", mounted: true, channelId: "ch1", mode: "api",
        baseUrl: "https://api.example.com/v1", apiKey: "sk-test-key", modelName: "gpt-x",
      };
      const store = {
        getModelById: (id) => (id === model.id ? model : null),
        settings: { channels: [{ id: "ch1", enabled: true }] },
      };
      const job = { status: "running", interruptRequested: false };
      let shutdownCalls = 0;
      const make = () => ({
        runTurn: async () => { throw new MemoryPressureError({ freeGb: 0.9, totalGb: 16, freePct: 5.6 }); },
        shutdown: async () => { shutdownCalls++; return { verified: true }; },
      });
      await assert.rejects(runMounted(job, store, { model }, make), (error) => {
        assert.ok(error instanceof MemoryPressureError, "the red-zone error survives the mounted catch block");
        assert.equal(error.code, "SYSTEM_MEMORY_PRESSURE", "a mounted turn keeps its code so no cooldown/circuit opens");
        assert.match(error.message, /SYSTEM_MEMORY_PRESSURE/);
        assert.doesNotMatch(error.message, /API 挂载未完成/, "it is never rewritten into the generic mount failure");
        return true;
      });
      assert.equal(shutdownCalls, 1, "the mounted adapter is still torn down");
    });

  await test("ProcessBudget.dispose() stops the quarantine reaper for good; attachWatermarkGuard re-enables it",
    { timeout: 20_000 }, async () => {
      const budget = new ProcessBudget({ limit: 1, quarantineBackoffMs: [25, 40] });
      const guard = new SystemWatermarkGuard({
        sampler: () => sampleMemoryWatermark({ freemem: 8 * GIB, totalmem: 16 * GIB }),
      });
      let closeCalls = 0;
      let ticket = null;
      try {
        ticket = await budget.acquire();
        ticket.bind({ initialized: true }, async () => { closeCalls++; return { verified: false, exited: false }; });

        ticket.quarantine({ verified: false });
        assert.ok(budget.quarantineTimer, "an unverified close arms the background reaper");
        budget.dispose();
        assert.equal(budget.quarantineTimer, null, "dispose() clears the armed timer");
        assert.equal(budget.disposed, true);

        // A late unverified close during shutdown must not re-arm anything.
        ticket.quarantine({ verified: false });
        assert.equal(budget.quarantineTimer, null, "a late quarantine after dispose never re-arms the reaper");
        const disposed = await budget.reapQuarantine({ force: true });
        assert.equal(disposed.attempted, 0, "a disposed pool never closes anything in the background");
        await delay(120);
        assert.equal(closeCalls, 0, "no background retry runs after dispose()");

        budget.attachWatermarkGuard(guard);
        assert.equal(budget.disposed, false, "a fresh guard re-enables scheduling in the same process");
        ticket.quarantine({ verified: false });
        assert.ok(budget.quarantineTimer, "the reaper is armed again");
        await until(() => closeCalls >= 1);
        assert.ok(closeCalls >= 1, "the background reaper retries the unverified close again");
      } finally {
        guard.stop();
        budget.dispose();
        ticket?.release();
      }
    });

  await test("cross-cwd demotion never re-demotes an already warm/cold sibling, and compactStatus omits quarantinedPids",
    { timeout: 20_000 }, fixture(async (root) => {
      const budget = new ProcessBudget({ limit: 8 });
      const engine = makeAcp(budget);
      const cwds = ["a", "b", "c"].map((name) => path.join(root, name));
      for (const dir of cwds) fs.mkdirSync(dir, { recursive: true });
      try {
        await engine.runTurn({ cwd: cwds[0], role: "oracle", prompt: "OK", disposable: true });
        const stateA = [...engine.clients.values()][0];
        assert.equal(stateA.slotTier, SLOT_TIER_COLD);
        const entryA = [...budget.entries].find((entry) => entry.state === stateA);
        const idleSinceA = entryA.idleSince;
        const timerA = stateA.idleTimer;

        await engine.runTurn({ cwd: cwds[1], role: "oracle", prompt: "OK" });
        const stateB = [...engine.clients.values()].find((state) => state !== stateA);
        assert.equal(stateB.slotTier, SLOT_TIER_HOT, "the live cwd client is hot_sticky");
        assert.equal(stateA.slotTier, SLOT_TIER_COLD, "a cold_disposable sibling is never re-demoted");
        assert.equal(stateA.idleTimer, timerA, "its idle timer is not re-armed on every turn");
        assert.equal(entryA.idleSince, idleSinceA, "its idle clock is not reset");

        await engine.runTurn({ cwd: cwds[2], role: "oracle", prompt: "OK" });
        assert.equal(stateB.slotTier, SLOT_TIER_WARM, "a still-hot idle sibling is demoted to warm_restorable");
        const timerB = stateB.idleTimer;

        await engine.runTurn({ cwd: cwds[2], role: "oracle", prompt: "OK" });
        assert.equal(stateB.slotTier, SLOT_TIER_WARM, "an already-warm sibling is never re-demoted");
        assert.equal(stateB.idleTimer, timerB, "its idle timer is not re-armed");
      } finally {
        await engine.shutdown().catch(() => {});
        releaseAll(budget);
        budget.dispose();
      }

      const wire = compactStatus({
        sessions: [], receipts: [], telemetry: {},
        processPool: {
          total: 6, limit: 8, active: 1, hotSticky: 2, warmRestorable: 1, coldDisposable: 1,
          probes: 0, ephemeralActive: 0, quarantined: 1, quarantinedPids: [4321, 4322],
          watermark: { level: "yellow", freePct: 18, freeGb: 2.1, totalGb: 16, sampledAt: 1 },
        },
      });
      assert.equal(wire.processPool.quarantined, 1, "the numeric quarantine count stays on the wire");
      assert.equal("quarantinedPids" in wire.processPool, false, "the MCP wire never ships the pid list");
      assert.deepEqual(wire.processPool.watermark, { level: "yellow", freePct: 18, freeGb: 2.1 });
      assert.equal(wire.processPool.total, 6);
    }));
}
