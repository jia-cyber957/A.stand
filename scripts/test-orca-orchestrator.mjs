import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";

function fixture(t, maxConcurrency = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-orca-"));
  const dataDir = path.join(dir, "data");
  const open = () => new RelayOrchestrator(new RelayStore(dataDir), new TelemetryLogger(dataDir));
  const orchestrator = open();
  orchestrator.store.updateTopSettings({ enabled: true, maxConcurrency, allowWorktreeParallelWrite: true });
  const running = () => [...orchestrator.jobs.values()].filter((job) => job.status === "running").length;
  const calls = [];
  let peakRunning = 0;
  let quotaReads = 0;
  const turns = Promise.withResolvers();
  const run = (method) => async ({ onSessionReady }) => {
    calls.push(method);
    peakRunning = Math.max(peakRunning, running());
    const sessionId = `session-${calls.length}`;
    onSessionReady(sessionId);
    await turns.promise;
    return { sessionId, text: "Engine result", resolvedModel: "test-model", elapsedMs: 100, usage: { cacheReported: false } };
  };
  orchestrator.engines.codex = {
    async readRateLimits() {
      quotaReads++;
      await delay(50);
      return null;
    },
    runTurn: run("ask"),
    runReview: run("review"),
  };
  orchestrator.engines["claude-code"] = { runTurn: run("claude") };
  t.after(async () => {
    turns.resolve();
    await orchestrator.drainQueuedJobs?.();
    await Promise.all([...orchestrator.jobs.keys()].map((jobId) => orchestrator.poll(jobId, { waitSec: 2 })));
    await orchestrator.shutdown?.().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, dataDir, open, orchestrator, calls, running,
    peakRunning: () => peakRunning,
    quotaReads: () => quotaReads,
    finishTurns: turns.resolve,
    snapshot: (jobId) => JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${jobId}.status.json`), "utf8")),
    ask: (args) => orchestrator.ask({ cwd: dir, prompt: "Orca ask", waitSec: 0, ...args }),
    review: (args) => orchestrator.review({ cwd: dataDir, instructions: "Orca review", waitSec: 0, ...args }),
  };
}

for (const maxConcurrency of [1, 2]) {
  test(`ask and review start without waiting for a delayed quota preflight (${maxConcurrency} slot cap)`, async (t) => {
    const ctx = fixture(t, maxConcurrency);
    const burst = Array.from({ length: 8 }, (_, i) =>
      i % 2 ? ctx.ask({ prompt: `Orca ask ${i}` }) : ctx.review({ instructions: `Orca review ${i}` }));
    // #45: the quota read runs in the background; admission slots are released as soon as the
    // selected model is launched (or enqueued), so no request stays parked in pendingAdmissions.
    const receipts = await Promise.all(burst);
    assert.equal(receipts.filter(({ status }) => status === "started").length, maxConcurrency);
    assert.equal(receipts.filter(({ status }) => status === "queued").length, 8 - maxConcurrency);
    assert.equal(new Set(receipts.map(({ jobId }) => jobId)).size, 8, "capacity overflow queues distinct jobs instead of rejecting");
    assert.equal(ctx.orchestrator.queuedJobs().length, 8 - maxConcurrency);
    assert.deepEqual(ctx.calls, ["review", "ask"].slice(0, maxConcurrency));
    assert.equal(ctx.running(), maxConcurrency);
    // One bounded background quota check per engine at a time, never more than the dispatch burst.
    assert.ok(ctx.quotaReads() >= 1 && ctx.quotaReads() <= maxConcurrency);
    assert.equal(ctx.peakRunning(), maxConcurrency);
    assert.equal(ctx.orchestrator.pendingAdmissions.size, 0);
    ctx.finishTurns();
    await orchestratorDrain(ctx.orchestrator);
    assert.equal(ctx.orchestrator.queuedJobs().length, 0);
    assert.equal(ctx.peakRunning(), maxConcurrency, "queued jobs never exceed global maxConcurrency");
  });

  async function orchestratorDrain(orchestrator) {
    for (let i = 0; i < 50 && orchestrator.queuedJobs().length; i++) {
      await orchestrator.drainQueuedJobs();
      await delay(10);
    }
    await Promise.all([...orchestrator.jobs.keys()].map((jobId) => orchestrator.poll(jobId, { waitSec: 2 })));
  }
}

test("non-Codex review transfers its only slot and idempotency key to ask", async (t) => {
  const ctx = fixture(t);
  ctx.orchestrator.store.settings.roles.oracle.queue = ["cli-claude-default"];
  const args = { idempotencyKey: "delegated", clientContext: { clientId: "reviewer" } };
  const [first, retry] = await Promise.all([ctx.review(args), ctx.review(args)]);
  assert.equal(first.status, "started");
  assert.equal(first.engine, "claude-code");
  assert.equal(first.jobId, retry.jobId);
  assert.equal(retry.deduplicated, true);
  assert.equal(ctx.snapshot(first.jobId).idempotencyScope, "reviewer");
  assert.equal(ctx.orchestrator.pendingAdmissions.size, 0);
  assert.deepEqual(ctx.calls, ["claude"]);
});

test("scoped retries share a job during preflight, while running and after restart", async (t) => {
  const ctx = fixture(t, 2);
  const args = { idempotencyKey: "  request-7  ", clientContext: { clientId: "lead-a" } };
  const launch = ctx.ask(args);
  const duplicate = ctx.ask({ ...args, idempotencyKey: "request-7" });
  const waitingRetry = ctx.ask({ ...args, waitSec: 2 });
  const otherClient = ctx.review({ ...args, clientContext: { clientId: "lead-b" } });
  const [first, second, other] = await Promise.all([launch, duplicate, otherClient]);
  assert.equal(first.status, "started");
  assert.equal(second.status, "started");
  assert.equal(second.jobId, first.jobId);
  assert.equal(second.deduplicated, true);
  const doorbell = (receipt) => receipt.text.split("\n").find((line) => line.startsWith("Doorbell (zero-token background wakeup):"));
  assert.match(doorbell(first), /node ".*wait-job\.mjs" .*job_/);
  assert.ok(doorbell(first).endsWith(` ${first.jobId}`));
  assert.equal(doorbell(second), doorbell(first));
  assert.equal(doorbell(await ctx.ask(args)), doorbell(first));
  assert.equal(other.status, "started");
  assert.notEqual(other.jobId, first.jobId);
  assert.deepEqual(ctx.calls, ["ask", "review"]);
  assert.equal(ctx.snapshot(first.jobId).idempotencyKey, "request-7");
  assert.equal(ctx.snapshot(first.jobId).idempotencyScope, "lead-a");
  assert.equal(ctx.snapshot(other.jobId).idempotencyScope, "lead-b");

  // Item 3D: reusing the same idempotencyKey with a different mode/prompt/cwd is an explicit conflict.
  const conflict = await ctx.review({ ...args, idempotencyKey: "request-7" });
  assert.equal(conflict.blocked, true);
  assert.equal(conflict.status, "idempotency_conflict");
  assert.equal(conflict.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(conflict.jobId, first.jobId);

  ctx.finishTurns();
  const waited = await waitingRetry;
  assert.equal(waited.status, "completed");
  assert.equal(waited.jobId, first.jobId);
  assert.equal(waited.deduplicated, true);
  assert.match(waited.text, /Engine result/);
  await ctx.orchestrator.poll(other.jobId, { waitSec: 1 });

  const afterCompletion = await ctx.ask(args);
  assert.equal(afterCompletion.status, "completed");
  assert.equal(afterCompletion.jobId, first.jobId);
  assert.equal(afterCompletion.deduplicated, true);

  const restarted = ctx.open();
  restarted.engines.codex.readRateLimits = async () => assert.fail("retry entered engine preflight");
  for (const [jobId, clientId] of [[first.jobId, "lead-a"], [other.jobId, "lead-b"]]) {
    const receipt = await restarted.review({ ...args, clientContext: { clientId }, waitSec: 0 });
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.jobId, jobId);
    assert.equal(receipt.deduplicated, true);
    assert.match(receipt.text, /Engine result/);
  }
});

test("a named caller can replay a failed job restored from its snapshot", async (t) => {
  const ctx = fixture(t);
  ctx.orchestrator.engines.codex.runReview = async () => { throw new Error("review engine failed"); };
  const args = { idempotencyKey: "failed-review", clientContext: { name: "stdio-client" }, waitSec: 1 };
  const first = await ctx.review(args);
  assert.equal(first.status, "failed");
  assert.equal(ctx.snapshot(first.jobId).idempotencyScope, "stdio-client");
  const restarted = ctx.open();
  restarted.engines.codex.readRateLimits = async () => assert.fail("retry entered engine preflight");
  const retry = await restarted.review(args);
  assert.equal(retry.status, "failed");
  assert.equal(retry.jobId, first.jobId);
  assert.equal(retry.deduplicated, true);
  assert.match(retry.text, /review engine failed/);
});

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, input, timeout: 5_000, encoding: "utf8", windowsHide: true }).trim();
}

function makeRepo(dir) {
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  git(cwd, ["init", "--quiet"]);
  const tree = git(cwd, ["mktree"], "");
  const head = git(cwd, ["-c", "user.name=Orca Test", "-c", "user.email=test@example.invalid", "commit-tree", tree, "-m", "Fixture"]);
  git(cwd, ["update-ref", "HEAD", head]);
  return cwd;
}

for (const method of ["ask", "review"]) {
  test(`${method} surfaces initial snapshot errors and releases admission for a retry`, async (t) => {
    const ctx = fixture(t);
    const cwd = method === "ask" ? makeRepo(ctx.dir) : ctx.dir;
    const args = { cwd, idempotencyKey: "persist-retry", ...(method === "ask" && { role: "hephaestus", worktree: true }) };
    const renameSync = fs.renameSync;
    let failSnapshot = true;
    t.mock.method(fs, "renameSync", (source, target) => {
      if (failSnapshot && target.endsWith(".status.json")) {
        throw Object.assign(new Error("simulated status snapshot write failure"), { code: "EACCES" });
      }
      return renameSync(source, target);
    });
    const error = /Could not persist initial state for job .*simulated status snapshot write failure/;
    await Promise.all([
      assert.rejects(ctx[method](args), error),
      assert.rejects(ctx[method](args), error),
    ]);
    assert.equal(ctx.orchestrator.jobs.size, 0);
    assert.equal(ctx.orchestrator.activeWriters.size, 0);
    assert.equal(ctx.orchestrator.pendingAdmissions.size, 0);
    assert.deepEqual(ctx.calls, []);
    assert.deepEqual(fs.readdirSync(path.join(ctx.dataDir, "jobs")), []);
    if (method === "ask") {
      assert.deepEqual(fs.readdirSync(path.join(ctx.dataDir, "worktrees")), []);
      assert.equal(git(cwd, ["branch", "--list", "astand/*"]), "");
    }

    failSnapshot = false;
    const retry = await ctx[method](args);
    assert.equal(retry.status, "started");
    assert.equal(retry.deduplicated, undefined);
    assert.equal(ctx.snapshot(retry.jobId).idempotencyKey, args.idempotencyKey);
  });
}

test("finishing a turn before the interrupt reply retains an unverified clean worktree", async (t) => {
  const ctx = fixture(t);
  const cwd = makeRepo(ctx.dir);
  const interrupt = Promise.withResolvers();
  ctx.orchestrator.engines.codex.interruptTurn = async () => {
    ctx.finishTurns();
    return interrupt.promise;
  };
  const { jobId } = await ctx.ask({ cwd, role: "hephaestus", worktree: true });
  const job = ctx.orchestrator.jobs.get(jobId);
  const { worktreeRoot, branch } = job.worktree;
  const stopped = ctx.orchestrator.stopJob(jobId);
  try {
    await setImmediate();
    assert.equal(job.status, "running");
    assert.equal(fs.existsSync(worktreeRoot), true);
  } finally {
    interrupt.resolve({ verified: false });
  }
  assert.equal((await stopped).ok, true);
  const receipt = await ctx.orchestrator.poll(jobId, { waitSec: 1 });
  assert.equal(receipt.status, "interrupted");
  assert.match(receipt.text, /Engine teardown could not be verified/);
  assert.equal(job.teardownUnverified, true);
  assert.equal(ctx.snapshot(jobId).worktree.reason, "teardown_unverified");
  assert.equal(fs.existsSync(worktreeRoot), true);
  assert.equal(git(cwd, ["branch", "--list", branch]), `+ ${branch}`);
});

test("a turn which rejects with the ACP guard still held preserves its clean worktree", async (t) => {
  const ctx = fixture(t);
  const cwd = makeRepo(ctx.dir);
  ctx.orchestrator.engines["deepseek-harness"].runTurn = async () => {
    throw Object.assign(new Error("ACP session/cancel was not acknowledged"), { guardHeld: true });
  };
  ctx.orchestrator.store.settings.roles.hephaestus.queue = ["dsh:deepseek-account:deepseek-v4-pro"];
  const receipt = await ctx.ask({ cwd, role: "hephaestus", worktree: true, waitSec: 1 });
  assert.equal(receipt.status, "failed", receipt.text);
  assert.match(receipt.text, /ACP session\/cancel was not acknowledged/);
  const worktree = ctx.snapshot(receipt.jobId).worktree;
  assert.equal(worktree.reason, "teardown_unverified");
  assert.equal(fs.existsSync(worktree.worktreeRoot), true);
  assert.equal(git(cwd, ["branch", "--list", worktree.branch]), `+ ${worktree.branch}`);
});

test("shutdown awaits every engine and reports rejected and unverified stops", async (t) => {
  const ctx = fixture(t);
  const { orchestrator } = ctx;
  const cwd = makeRepo(ctx.dir);
  const { jobId } = await ctx.ask({ cwd, role: "hephaestus", worktree: true });
  const { worktreeRoot, branch } = ctx.snapshot(jobId).worktree;
  const stop = Promise.withResolvers();
  orchestrator.engines.codex.shutdown = async () => {
    ctx.finishTurns();
    return stop.promise;
  };
  orchestrator.engines["claude-code"].shutdown = () => { throw new Error("teardown failed"); };
  const finalEngine = t.mock.fn(async () => ({ verified: true }));
  orchestrator.extensibleEngines.set("external", { engine: { shutdown: finalEngine } });
  const shutdown = orchestrator.shutdown();
  try {
    await setImmediate();
    assert.equal(fs.existsSync(worktreeRoot), true);
  } finally {
    stop.resolve({ verified: false });
  }
  assert.deepEqual(await shutdown, {
    ok: false, unverified: ["codex"], errors: ["claude-code: teardown failed"],
  });
  assert.equal(finalEngine.mock.callCount(), 1);
  await setImmediate();
  assert.equal(ctx.snapshot(jobId).worktree.reason, "teardown_unverified");
  assert.equal(fs.existsSync(worktreeRoot), true);
  assert.equal(git(cwd, ["branch", "--list", branch]), `+ ${branch}`);
});
