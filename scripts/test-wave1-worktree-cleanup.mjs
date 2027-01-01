// Wave 1 Track D Item 7: silent background cleanup of stale worktrees.
// Run: node --test --test-timeout=90000 scripts/test-wave1-worktree-cleanup.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createJobWorktree,
  acquireWorktreeLease,
  finalizeJobWorktree,
  releaseWorktreeLease,
} from "../src/core/worktree.mjs";
import {
  collectWorktreeReferences,
  createWorktreeJanitor,
  isStaleWorktreeCandidate,
  pruneStaleWorktrees,
} from "../src/core/worktree/cleanup.mjs";

const GIT_TIMEOUT = 10_000;
const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const OLD = NOW - 48 * HOUR;
const FRESH = NOW - 1 * HOUR;
const MIN_AGE = 24 * HOUR;
const CRASH_ERROR = "Host/MCP exited while job was running";

function git(cwd, args) {
  return execFileSync("git", [
    "-c", "safe.directory=*",
    "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid",
    ...args,
  ], { cwd, encoding: "utf8", timeout: GIT_TIMEOUT, windowsHide: true }).trim();
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "astand-worktree-cleanup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, "repo");
  fs.mkdirSync(repoRoot);
  git(repoRoot, ["init", "--quiet"]);
  fs.writeFileSync(path.join(repoRoot, "tracked.txt"), "base\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "--quiet", "-m", "fixture"]);
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir);
  const store = { dataDir, sessions: { records: {} } };
  return { root, repoRoot, dataDir, store };
}

function writeSnapshot(store, jobId, snapshot) {
  const dir = path.join(store.dataDir, "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${jobId}.status.json`), JSON.stringify({ jobId, ...snapshot }), "utf8");
}

function terminalSnapshot(wt, { timestamp = OLD, status = "completed", ...overrides } = {}) {
  return {
    status,
    cwd: wt.effectiveCwd || wt.worktreeRoot,
    worktree: { ...wt },
    updatedAt: timestamp,
    finishedAt: timestamp,
    ...overrides,
  };
}

function candidatesByName(collected) {
  return new Map(collected.candidates.map((candidate) => [candidate.name, candidate]));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("collection only accepts direct real managed directories and matches by canonical path", { timeout: 60_000 }, (t) => {
  const { root, repoRoot, dataDir, store } = fixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_real_old" });
  const worktreesRoot = path.join(dataDir, "worktrees");
  fs.mkdirSync(path.join(worktreesRoot, "bad.name"), { recursive: true });
  fs.mkdirSync(path.join(worktreesRoot, "orphan_dir"), { recursive: true });
  const outsideSameName = path.join(root, "elsewhere", "job_same_basename");
  fs.mkdirSync(outsideSameName, { recursive: true });
  const outsideTarget = path.join(root, "outside_target");
  fs.mkdirSync(outsideTarget, { recursive: true });
  const linkPath = path.join(worktreesRoot, "linked_job");
  let linkCreated = false;
  try {
    fs.symlinkSync(outsideTarget, linkPath, "junction");
    linkCreated = true;
  } catch {
    try {
      fs.symlinkSync(outsideTarget, linkPath, "dir");
      linkCreated = true;
    } catch {}
  }
  fs.mkdirSync(path.join(worktreesRoot, "job_same_basename"));

  writeSnapshot(store, "job_real_old", terminalSnapshot(wt));
  writeSnapshot(store, "job_outside_ref", {
    status: "completed",
    cwd: outsideSameName,
    worktree: { worktreeRoot: outsideSameName, repoRoot, branch: "astand/job_same_basename", jobId: "job_same_basename" },
    updatedAt: OLD,
    finishedAt: OLD,
  });

  const collected = collectWorktreeReferences({ store, orchestrator: { jobs: new Map() } });
  const byName = candidatesByName(collected);
  assert.ok(byName.has("job_real_old"));
  assert.ok(byName.has("orphan_dir"));
  assert.ok(!byName.has("bad.name"), "invalid basename must be skipped");
  assert.ok(!byName.has("linked_job"), "symlinks/junctions must never be candidates");
  if (linkCreated) assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(outsideTarget, "tracked.txt")), false, "link target untouched");

  const real = byName.get("job_real_old");
  assert.equal(real.snapshots.length, 1);
  assert.equal(real.snapshots[0].terminal, true);
  assert.equal(real.snapshots[0].timestamp, OLD);
  assert.equal(isStaleWorktreeCandidate(real, { now: NOW, minAgeMs: MIN_AGE }), true);

  const sameBasename = byName.get("job_same_basename");
  assert.equal(sameBasename.snapshots.length, 0, "same basename at another path must not match");
  assert.equal(isStaleWorktreeCandidate(sameBasename, { now: NOW, minAgeMs: MIN_AGE }), false);
  const orphan = byName.get("orphan_dir");
  assert.equal(orphan.snapshots.length, 0, "unreferenced directories are skipped");
  assert.equal(isStaleWorktreeCandidate(orphan, { now: NOW, minAgeMs: MIN_AGE }), false);
});

test("prune removes only old clean terminal worktrees and keeps dirty ones via finalizeJobWorktree", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir, store } = fixture(t);
  const cleanWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_clean_old" });
  const dirtyWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_dirty_old" });
  const freshWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_fresh" });
  writeSnapshot(store, "job_clean_old", terminalSnapshot(cleanWt));
  writeSnapshot(store, "job_dirty_old", terminalSnapshot(dirtyWt));
  writeSnapshot(store, "job_fresh", terminalSnapshot(freshWt, { timestamp: FRESH }));
  fs.writeFileSync(path.join(dirtyWt.worktreeRoot, "tracked.txt"), "base\nlocal edit\n");

  const summary = pruneStaleWorktrees({ store, orchestrator: { jobs: new Map() }, now: NOW, minAgeMs: MIN_AGE });
  assert.equal(summary.cleaned, 1, JSON.stringify(summary.results));
  assert.ok(summary.retained >= 1);
  assert.equal(fs.existsSync(cleanWt.worktreeRoot), false, "clean stale worktree is removed");
  assert.equal(git(repoRoot, ["branch", "--list", cleanWt.branch]), "", "owned branch removed with clean worktree");

  assert.equal(fs.existsSync(dirtyWt.worktreeRoot), true, "dirty worktree stays safely retained");
  assert.equal(fs.readFileSync(path.join(dirtyWt.worktreeRoot, "tracked.txt"), "utf8").includes("local edit"), true);
  assert.notEqual(git(repoRoot, ["branch", "--list", dirtyWt.branch]), "", "dirty branch kept");
  assert.equal(git(repoRoot, ["rev-parse", dirtyWt.branch]), dirtyWt.baseHead, "autoWip:false leaves no new commit");

  assert.equal(fs.existsSync(freshWt.worktreeRoot), true, "fresh worktree is not stale yet");
  const freshResult = summary.results.find((row) => row.name === "job_fresh");
  assert.equal(freshResult, undefined);
});

test("non-terminal, unknown and resumable snapshots block cleanup; manual stop does not", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir, store } = fixture(t);
  const runningWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_running" });
  const queuedWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_queued" });
  const unknownWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_unknown" });
  const resumableWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_resumable" });
  const manualWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_manual_stop" });

  writeSnapshot(store, "job_running", terminalSnapshot(runningWt, { status: "running" }));
  writeSnapshot(store, "job_queued", terminalSnapshot(queuedWt, { status: "queued" }));
  writeSnapshot(store, "job_unknown", terminalSnapshot(unknownWt, { status: "mystery" }));
  writeSnapshot(store, "job_resumable", terminalSnapshot(resumableWt, {
    status: "interrupted",
    stopReason: "",
    hostInterrupted: true,
    error: CRASH_ERROR,
    sessionId: "sess_resume",
    modelId: "cli:codex:model",
    engine: "codex",
  }));
  writeSnapshot(store, "job_manual_stop", terminalSnapshot(manualWt, {
    status: "interrupted",
    stopReason: "manual_stop",
    error: "Stopped manually",
  }));

  const summary = pruneStaleWorktrees({ store, orchestrator: { jobs: new Map() }, now: NOW, minAgeMs: MIN_AGE });
  assert.equal(fs.existsSync(runningWt.worktreeRoot), true, "running snapshot blocks");
  assert.equal(fs.existsSync(queuedWt.worktreeRoot), true, "queued snapshot blocks");
  assert.equal(fs.existsSync(unknownWt.worktreeRoot), true, "unknown status blocks");
  assert.equal(fs.existsSync(resumableWt.worktreeRoot), true, "resumable interrupted snapshot blocks");
  assert.equal(fs.existsSync(manualWt.worktreeRoot), false, "non-resumable manual-stop interrupted is terminal");
  assert.equal(summary.cleaned, 1, JSON.stringify(summary.results));
});

test("live in-memory jobs, recent sessions and active leases block cleanup; expired ones allow it", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir, store } = fixture(t);
  const liveWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_live_block" });
  const sessionWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_session_block" });
  const leaseWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_lease_block" });
  writeSnapshot(store, "job_live_block", terminalSnapshot(liveWt));
  writeSnapshot(store, "job_session_block", terminalSnapshot(sessionWt));
  writeSnapshot(store, "job_lease_block", terminalSnapshot(leaseWt));

  const liveJobs = new Map([["job_live_block", {
    jobId: "job_live_block",
    status: "completed",
    cwd: path.join(liveWt.worktreeRoot, "nested-cwd"),
    worktree: { ...liveWt },
  }]]);
  store.sessions.records.sess_recent = {
    sessionId: "sess_recent",
    cwd: sessionWt.effectiveCwd,
    updatedAt: new Date(FRESH).toISOString(),
  };
  const lease = acquireWorktreeLease(leaseWt.worktreeRoot);
  try {
    const blocked = pruneStaleWorktrees({ store, orchestrator: { jobs: liveJobs }, now: NOW, minAgeMs: MIN_AGE });
    assert.equal(blocked.cleaned, 0, JSON.stringify(blocked.results));
    assert.equal(fs.existsSync(liveWt.worktreeRoot), true, "live orchestrator job blocks even terminal snapshot");
    assert.equal(fs.existsSync(sessionWt.worktreeRoot), true, "fresh session timestamp blocks");
    assert.equal(fs.existsSync(leaseWt.worktreeRoot), true, "active lease blocks");
  } finally {
    releaseWorktreeLease(lease);
  }

  liveJobs.clear();
  store.sessions.records.sess_recent.updatedAt = new Date(OLD).toISOString();
  const allowed = pruneStaleWorktrees({ store, orchestrator: { jobs: liveJobs }, now: NOW, minAgeMs: MIN_AGE });
  assert.equal(allowed.cleaned, 3, JSON.stringify(allowed.results));
  assert.equal(fs.existsSync(liveWt.worktreeRoot), false);
  assert.equal(fs.existsSync(sessionWt.worktreeRoot), false);
  assert.equal(fs.existsSync(leaseWt.worktreeRoot), false);
});

test("git worktree prune sweeps stale admin metadata for trusted snapshot repoRoots", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir, store } = fixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_admin_stale" });
  writeSnapshot(store, "job_admin_stale", terminalSnapshot(wt));
  fs.rmSync(wt.worktreeRoot, { recursive: true, force: true });
  const adminDir = path.join(repoRoot, ".git", "worktrees", "job_admin_stale");
  assert.equal(fs.existsSync(adminDir), true, "stale git admin metadata exists before prune");

  const summary = pruneStaleWorktrees({ store, orchestrator: { jobs: new Map() }, now: NOW, minAgeMs: MIN_AGE });
  assert.ok(summary.gitPruned >= 1);
  assert.equal(summary.gitPruneErrors, 0);
  assert.equal(fs.existsSync(adminDir), false, "git worktree prune sweeps stale admin metadata");
  assert.equal(git(repoRoot, ["worktree", "list", "--porcelain"]).includes(wt.worktreeRoot), false);
  assert.equal(finalizeJobWorktree({ ...wt, dataDir }).kept, true, "already-missing checkout is retained, never forced");
});

test("janitor runs an unref'd initial pass, stops cleanly and has no UI/broadcast side effects", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir, store } = fixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_janitor_old" });
  writeSnapshot(store, "job_janitor_old", terminalSnapshot(wt));
  const janitor = createWorktreeJanitor({
    store,
    orchestrator: { jobs: new Map() },
    intervalMs: 10_000,
    minAgeMs: MIN_AGE,
    now: () => NOW,
  });
  try {
    janitor.start();
    assert.equal(janitor.isStarted(), true);
    const deadline = Date.now() + 5000;
    while (fs.existsSync(wt.worktreeRoot) && Date.now() < deadline) await sleep(25);
    assert.equal(fs.existsSync(wt.worktreeRoot), false, "initial janitor pass cleans without awaiting startup");
  } finally {
    janitor.stop();
  }
  assert.equal(janitor.isStarted(), false);

  const stoppedWt = createJobWorktree({ dataDir, repoRoot, jobId: "job_janitor_stopped" });
  writeSnapshot(store, "job_janitor_stopped", terminalSnapshot(stoppedWt));
  const stoppedJanitor = createWorktreeJanitor({
    store,
    orchestrator: { jobs: new Map() },
    intervalMs: 10_000,
    minAgeMs: MIN_AGE,
    now: () => NOW,
  });
  stoppedJanitor.start();
  stoppedJanitor.stop();
  await sleep(80);
  assert.equal(fs.existsSync(stoppedWt.worktreeRoot), true, "stop cancels the pending initial pass");
  const manual = await stoppedJanitor.runOnce();
  assert.equal(manual.cleaned, 1, JSON.stringify(manual.results));
});
