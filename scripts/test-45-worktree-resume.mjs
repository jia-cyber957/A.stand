// Pool A #45 item 1/2: the dedicated-worktree continuation must keep the original engine session
// (usable or rebuilt) and must refuse a checkout/cwd/upstream session that no longer matches.
// Run: node --test --test-concurrency=1 --test-timeout=30000 scripts/test-45-worktree-resume.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createJobWorktree,
  finalizeJobWorktree,
  isWorktreeUsable,
  rebuildJobWorktree,
} from "../src/core/worktree.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";

const GIT_TIMEOUT = 10_000;
// Real adapters return non-empty engine ids (Codex thread ids are UUIDv7). Tests must use a
// production-shaped id instead of a fake null so "resumed" can never pass by accident.
const STRICT_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c46";
const FOREIGN_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c47";
const USABLE_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c49";
const BRANCH_GUARD_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c4a";
const CWD_GUARD_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c4b";

function git(cwd, args, input) {
  // No `-c safe.directory=*` here: fixtures live in the current user's temp dir, so Git's normal
  // ownership trust check applies exactly as it does in production.
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd, input, encoding: "utf8", timeout: GIT_TIMEOUT, windowsHide: true,
  }).trim();
}

function repoFixture(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-45-resume-"));
  const repoRoot = path.join(dir, "repo");
  fs.mkdirSync(repoRoot);
  git(repoRoot, ["init", "--quiet"]);
  fs.writeFileSync(path.join(repoRoot, "tracked.txt"), "base\n");
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), "node_modules/\n.env\nlocal-secrets/\n");
  fs.mkdirSync(path.join(repoRoot, "node_modules"));
  fs.writeFileSync(path.join(repoRoot, "node_modules", "pkg.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(repoRoot, ".env"), "PORT=1\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "--quiet", "-m", "fixture"]);
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, repoRoot, dataDir };
}

/** Open an orchestrator whose engine stub records exactly what the adapter received. */
async function resumeFixture(t) {
  const fixture = repoFixture(t);
  const store = new RelayStore(fixture.dataDir);
  store.updateTopSettings({ enabled: true, allowWorktreeParallelWrite: true });
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(fixture.dataDir));
  t.after(async () => { await orchestrator.shutdown(); });
  const codex = orchestrator.engines.codex;
  codex.latestRateLimits = null;
  codex.readRateLimits = async () => null;
  return { ...fixture, store, orchestrator, codex };
}

/** First turn stub: publish a production-shaped id and leave one unregistered ignored file. */
function retainedFirstTurn(codex, calls, engineId) {
  codex.runTurn = async (options) => {
    calls.push(options);
    fs.mkdirSync(path.join(options.cwd, "local-secrets"), { recursive: true });
    fs.writeFileSync(path.join(options.cwd, "local-secrets", "key.pem"), "SECRET=fixture\n");
    options.onSessionReady?.(engineId);
    return { sessionId: engineId, text: "done", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };
}

function markHostInterrupted(dataDir, jobId) {
  const statusPath = path.join(dataDir, "jobs", `${jobId}.status.json`);
  const snapshot = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  const { resumedBy, ...rest } = snapshot;
  fs.writeFileSync(statusPath, JSON.stringify({
    ...rest, status: "interrupted", hostInterrupted: true,
    error: "Host/MCP exited while job was running",
    finishedAt: Date.now(), updatedAt: Date.now(), pid: 0x7ffffffe,
  }, null, 2), "utf8");
  return JSON.parse(fs.readFileSync(statusPath, "utf8"));
}

test("a usable retained checkout continues the original engine session on the fast path", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir, store, orchestrator, codex } = await resumeFixture(t);
  const calls = [];
  retainedFirstTurn(codex, calls, USABLE_ID);

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  const firstSnapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${first.jobId}.status.json`), "utf8"));
  assert.equal(firstSnapshot.worktree.kept, true, JSON.stringify(firstSnapshot.worktree));
  assert.equal(firstSnapshot.worktree.reason, "unregistered_files", JSON.stringify(firstSnapshot.worktree));
  assert.equal(fs.existsSync(firstSnapshot.worktree.worktreeRoot), true, "the dedicated checkout is retained");

  const session = store.getSessionById(USABLE_ID);
  assert.equal(session.cwd, firstSnapshot.worktree.effectiveCwd);
  const second = await orchestrator.ask({
    cwd: session.cwd, role: "hephaestus", sessionId: USABLE_ID, prompt: "continue", waitSec: 0,
  });
  assert.equal(second.status, "started", second.text);
  await orchestrator.poll(second.jobId, { waitSec: 10 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].existingSessionId, USABLE_ID, "the usable-tree fast path must keep the checkpoint session id");
  assert.equal(calls[1].requireResume, true, "a continuation bound to a known checkout must fail closed");
  assert.equal(calls[1].cwd, session.cwd, "the resumed turn runs in the original project checkout");
  assert.equal(fs.existsSync(calls[1].cwd), true);
  const secondSnapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${second.jobId}.status.json`), "utf8"));
  assert.equal(secondSnapshot.worktree.worktreeRoot, firstSnapshot.worktree.worktreeRoot);
  assert.equal(secondSnapshot.worktree.rebuilt, undefined, "the retained checkout is reused, not rebuilt");
});

test("resumeJobId resumes the exact checkpoint session in its usable checkout", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir, store, orchestrator, codex } = await resumeFixture(t);
  const calls = [];
  retainedFirstTurn(codex, calls, STRICT_ID);

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  const checkpoint = markHostInterrupted(dataDir, first.jobId);

  const second = await orchestrator.ask({
    cwd: repoRoot, role: "hephaestus", resumeJobId: first.jobId, prompt: "continue", waitSec: 5,
  });
  assert.equal(second.status, "completed", second.text);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].existingSessionId, STRICT_ID, "a strict restart must name the checkpoint session id");
  assert.equal(calls[1].requireResume, true, "resumeJobId keeps the strict restart contract");
  assert.equal(calls[1].cwd, checkpoint.cwd, "the strict restart runs in the original project checkout");
  assert.equal(store.getSessionById(STRICT_ID).turns, 2, "the original session keeps accumulating turns");
});

test("resumeJobId refuses a foreign upstream session instead of continuing in a new one", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir, store, orchestrator, codex } = await resumeFixture(t);
  const calls = [];
  retainedFirstTurn(codex, calls, STRICT_ID);

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  markHostInterrupted(dataDir, first.jobId);
  const originalSession = { ...store.getSessionById(STRICT_ID) };

  codex.runTurn = async (options) => {
    calls.push(options);
    options.onSessionReady?.(FOREIGN_ID);
    return { sessionId: FOREIGN_ID, text: "foreign output", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };
  const failed = await orchestrator.ask({
    cwd: repoRoot, role: "hephaestus", resumeJobId: first.jobId, prompt: "continue", waitSec: 5,
  });
  assert.equal(failed.status, "failed", failed.text);
  assert.match(failed.text, /could not resume session \[redacted\]/, failed.text);
  assert.match(failed.text, /job was stopped instead of silently continuing on a new session/, failed.text);
  assert.match(failed.text, /checkpoint is preserved/, failed.text);
  assert.equal(failed.text.includes(STRICT_ID), false, "opaque session ids stay out of diagnostics");
  assert.equal(failed.text.includes(FOREIGN_ID), false, "the foreign id is never echoed");
  assert.equal(calls[1].existingSessionId, STRICT_ID);
  assert.equal(calls[1].requireResume, true);
  // The foreign id is never adopted as this continuation, and the original record is untouched.
  assert.equal(store.getSessionById(FOREIGN_ID), null, "the unexpected session is never recorded");
  assert.equal(store.getSessionById(STRICT_ID).turns, originalSession.turns);
  const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${failed.jobId}.status.json`), "utf8"));
  assert.equal(snapshot.status, "failed");
  assert.equal(snapshot.sessionId, STRICT_ID, "the failed job keeps the original session id");
});

test("an ordinary sessionId continuation refuses a different upstream session id", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir, store, orchestrator, codex } = await resumeFixture(t);
  const calls = [];
  retainedFirstTurn(codex, calls, STRICT_ID);

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  const session = store.getSessionById(STRICT_ID);
  const turns = session.turns;

  codex.runTurn = async (options) => {
    calls.push(options);
    options.onSessionReady?.(FOREIGN_ID);
    return { sessionId: FOREIGN_ID, text: "foreign output", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };
  const failed = await orchestrator.ask({
    cwd: session.cwd, role: "hephaestus", sessionId: STRICT_ID, prompt: "continue", waitSec: 5,
  });
  assert.equal(failed.status, "failed", failed.text);
  assert.match(failed.text, /could not resume session \[redacted\]/, failed.text);
  assert.match(failed.text, /job was stopped instead of silently continuing on a new session/, failed.text);
  assert.equal(failed.text.includes(STRICT_ID), false, "opaque session ids stay out of diagnostics");
  assert.equal(failed.text.includes(FOREIGN_ID), false);
  assert.equal(calls[1].existingSessionId, STRICT_ID);
  assert.equal(calls[1].requireResume, true, "a bound sessionId continuation is a strict resume");
  assert.equal(store.getSessionById(FOREIGN_ID), null, "the unexpected session is never recorded");
  assert.equal(store.getSessionById(STRICT_ID).turns, turns);
});

test("a checkout switched to another branch is never used, committed, unlinked or removed", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir, store, orchestrator, codex } = await resumeFixture(t);
  const calls = [];
  retainedFirstTurn(codex, calls, BRANCH_GUARD_ID);

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  const recorded = store.getSessionById(BRANCH_GUARD_ID).worktree;
  const checkout = recorded.worktreeRoot;
  const jobBranch = recorded.branch;
  const userBranch = "user-branch";
  git(checkout, ["checkout", "--quiet", "-b", userBranch]);
  fs.writeFileSync(path.join(checkout, "tracked.txt"), "base\nuser edit\n");
  const commitsBefore = git(checkout, ["rev-list", "--count", "HEAD"]);

  assert.equal(isWorktreeUsable(recorded), false, "an actual branch switch invalidates the fast path");
  const finalized = finalizeJobWorktree(recorded, { autoWip: true });
  assert.equal(finalized.reason, "branch_mismatch", JSON.stringify(finalized));
  assert.equal(fs.existsSync(checkout), true, "the user's checkout is kept");
  assert.equal(fs.readFileSync(path.join(checkout, "tracked.txt"), "utf8").includes("user edit"), true);
  assert.equal(git(checkout, ["rev-parse", "--abbrev-ref", "HEAD"]), userBranch);
  assert.equal(git(checkout, ["rev-list", "--count", "HEAD"]), commitsBefore, "no WIP commit may land on another branch");
  assert.match(git(repoRoot, ["branch", "--list", userBranch]), new RegExp(userBranch));
  assert.match(git(repoRoot, ["branch", "--list", jobBranch]), new RegExp(jobBranch.replace(/[/\\^$*+?.()|[\]{}]/g, "\\$&")));

  const second = await orchestrator.ask({
    cwd: checkout, role: "hephaestus", sessionId: BRANCH_GUARD_ID, prompt: "continue", waitSec: 0,
  });
  assert.equal(second.blocked, true, JSON.stringify(second));
  assert.equal(second.status, "worktree_rebuild_failed", JSON.stringify(second));
  assert.equal(calls.length, 1, "no model may start in a checkout of another branch");
  assert.equal(fs.existsSync(checkout), true);
});

test("a usable checkout whose recorded cwd drifts is refused before a turn", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir, store, orchestrator, codex } = await resumeFixture(t);
  const calls = [];
  retainedFirstTurn(codex, calls, CWD_GUARD_ID);

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  const session = store.getSessionById(CWD_GUARD_ID);
  const originalCwd = session.cwd;
  const otherDir = path.join(session.worktree.worktreeRoot, "other-subdir");
  fs.mkdirSync(otherDir);
  session.worktree.effectiveCwd = otherDir;
  store.saveSessions();

  const inside = await orchestrator.ask({ cwd: originalCwd, role: "hephaestus", sessionId: CWD_GUARD_ID, prompt: "continue", waitSec: 0 });
  assert.equal(inside.blocked, true, JSON.stringify(inside));
  assert.equal(inside.status, "unsafe_resume", JSON.stringify(inside));
  assert.match(inside.text, /does not match session/, inside.text);
  assert.equal(calls.length, 1, "a drifted cwd inside the tree must not start a model");

  const outside = path.join(dataDir, "outside");
  fs.mkdirSync(outside);
  session.worktree.effectiveCwd = outside;
  store.saveSessions();
  const escaped = await orchestrator.ask({ cwd: originalCwd, role: "hephaestus", sessionId: CWD_GUARD_ID, prompt: "continue", waitSec: 0 });
  assert.equal(escaped.blocked, true, JSON.stringify(escaped));
  assert.equal(escaped.status, "worktree_rebuild_failed", JSON.stringify(escaped));
  assert.equal(calls.length, 1, "a cwd escaping the checkout must not start a model");
  assert.equal(fs.readFileSync(path.join(session.worktree.worktreeRoot, "tracked.txt"), "utf8").includes("base"), true);
});

test("rebuild refuses a recorded repository root whose Git identity no longer matches", { timeout: 60_000 }, (t) => {
  const { dir, repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_identity_1" });
  fs.writeFileSync(path.join(wt.worktreeRoot, "saved.txt"), "saved\n");
  assert.equal(finalizeJobWorktree(wt, { autoWip: true }).removed, true);

  const otherRepo = path.join(dir, "other-repo");
  fs.mkdirSync(otherRepo);
  git(otherRepo, ["init", "--quiet"]);
  fs.writeFileSync(path.join(otherRepo, "tracked.txt"), "other\n");
  git(otherRepo, ["add", "."]);
  git(otherRepo, ["commit", "--quiet", "-m", "other fixture"]);
  const rebuilt = rebuildJobWorktree({
    dataDir, worktreeRoot: wt.worktreeRoot, repoRoot: otherRepo, branch: wt.branch, baseHead: wt.baseHead, jobId: "job_identity_1",
  });
  assert.equal(rebuilt.ok, false, JSON.stringify(rebuilt));
  assert.match(rebuilt.error, /not in the recorded repository|not an ancestor/i);
  assert.equal(fs.existsSync(wt.worktreeRoot), false, "a refused rebuild writes no checkout");
});
