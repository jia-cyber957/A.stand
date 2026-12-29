import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { normalizeWorkspaceKey } from "../src/core/paths.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { git, gitCommit } from "../tests/fixtures/git.mjs";
import { createTempDir, removeTempDir } from "../tests/fixtures/temp-dirs.mjs";

function fixture(t) {
  const dir = createTempDir("astand-registration-");
  const root = fs.realpathSync(dir);
  const repo = path.join(root, "repo");
  const cwd = path.join(repo, "Nested");
  const dataDir = path.join(root, "data");
  let relay, finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  t.after(async () => {
    finish();
    if (relay) {
      await Promise.all([...relay.jobs.keys()].map((id) => relay.poll(id, { waitSec: 2 })));
      await relay.shutdown();
    }
    removeTempDir(dir);
  });
  fs.mkdirSync(cwd, { recursive: true });
  git(repo, "init", "--quiet");
  git(repo, "config", "core.hooksPath", path.join(root, "no-hooks"));
  fs.writeFileSync(path.join(cwd, "seed"), "fixture");
  git(repo, "add", "Nested/seed");
  gitCommit(repo, "fixture");

  const store = new RelayStore(dataDir);
  store.updateTopSettings({ enabled: true, maxConcurrency: 3, allowWorktreeParallelWrite: true });
  relay = new RelayOrchestrator(store, new TelemetryLogger(dataDir));
  const calls = [];
  const run = (method) => async ({ sandbox }) => {
    calls.push(method);
    if (sandbox !== "read-only") await gate;
    return { sessionId: method + "-" + sandbox, text: "ok", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };
  relay.engines.codex = { readRateLimits: async () => null, runTurn: run("ask"), runReview: run("review") };

  // Listeners are synchronous and swallow exceptions. Snapshot the first notification and assert outside.
  const starts = new Map();
  relay.subscribe(({ reason, jobId }) => {
    if (reason !== "job_status" || starts.has(jobId)) return;
    const job = relay.jobs.get(jobId);
    starts.set(jobId, {
      status: job?.status,
      writers: new Map(relay.activeWriters),
      pending: relay.pendingAdmissions.size,
      buckets: relay.pendingBucketAdmissions.size,
      indexed: [...relay.idempotencyJobs.values()].includes(jobId),
      disk: fs.existsSync(path.join(dataDir, "jobs", jobId + ".status.json")),
    });
  });
  return { relay, cwd, repo, starts, calls, finish };
}

for (const method of ["ask", "review"]) {
  test(method + " registers both writer keys before notifying and releases them on completion", { timeout: 15_000 }, async (t) => {
    const { relay, cwd, repo, starts, calls, finish } = fixture(t);
    const first = await relay[method]({ cwd, prompt: "task", instructions: "review", waitSec: 0, idempotencyKey: "first" });
    assert.equal(first.status, "started", first.text);
    const { jobId } = first;
    const writers = new Map([cwd, repo].map((p) => [normalizeWorkspaceKey(p), jobId]));
    assert.deepEqual(starts.get(jobId), { status: "running", writers, pending: 0, buckets: 0, indexed: true, disk: true });
    assert.equal(relay.jobs.get(jobId).worktree, undefined);

    // A pinned ask cannot escape into a new worktree. Both contenders use only the shared repo key.
    const sibling = path.join(repo, "Sibling");
    fs.mkdirSync(sibling);
    const blocked = method === "ask"
      ? await relay.review({ cwd: sibling, waitSec: 0 })
      : await relay.ask({ cwd: sibling, prompt: "continue", sessionId: "pinned", waitSec: 0 });
    assert.equal(blocked.blocked, true, blocked.text);
    assert.match(blocked.text, /writ/i);
    assert.deepEqual(calls, [method]);
    assert.equal(relay.jobs.size, 1);
    assert.equal(relay.pendingAdmissions.size + relay.pendingBucketAdmissions.size, 0);

    const reader = await relay.ask({ cwd, prompt: "inspect", sandbox: "read-only", waitSec: 3 });
    assert.equal(reader.status, "completed", reader.text);
    assert.deepEqual(starts.get(reader.jobId).writers, writers);
    assert.deepEqual(relay.activeWriters, writers);
    finish();
    const done = await relay.poll(jobId, { waitSec: 3 });
    assert.equal(done.status, "completed", done.text);
    assert.equal(relay.activeWriters.size, 0);
  });
}
