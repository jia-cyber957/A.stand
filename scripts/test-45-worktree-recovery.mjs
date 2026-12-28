// Pool A #45 items 7/9: persisted worktree link ownership, safe teardown, auto WIP, and rebuild.
// Run: node --test --test-timeout=60000 scripts/test-45-worktree-recovery.mjs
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
import { normalizeWorkspaceKey } from "../src/core/paths.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";

const GIT_TIMEOUT = 10_000;
// Real adapters return non-empty engine ids (Codex thread ids are UUIDv7). Tests must use a
// production-shaped id instead of a fake null so "resumed" can never pass by accident.
const RESUME_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c44";
const LEGACY_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c45";
const UNREACHABLE_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c48";

function git(cwd, args, input) {
  return execFileSync("git", ["-c", "safe.directory=*", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd, input, encoding: "utf8", timeout: GIT_TIMEOUT, windowsHide: true,
  }).trim();
}

function repoFixture(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-45-wt-"));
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

function manifestPath(dataDir, jobId) {
  return path.join(dataDir, "worktree-links", `${jobId}.json`);
}

test("auto-WIP commits the agent work, keeps the branch, and removes only the dedicated checkout", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_wip_1" });
  assert.ok(fs.existsSync(manifestPath(dataDir, "job_wip_1")), "created links must be persisted outside the worktree");
  const manifest = JSON.parse(fs.readFileSync(manifestPath(dataDir, "job_wip_1"), "utf8"));
  assert.deepEqual(manifest.links.map(({ rel }) => rel).sort(), [".env", "node_modules"],
    "created links and copied config files are both registered");
  assert.deepEqual(manifest.links.filter(({ kind }) => kind === "copy").map(({ rel }) => rel), [".env"]);
  fs.writeFileSync(path.join(wt.worktreeRoot, "agent-change.txt"), "work preserved\n");
  fs.writeFileSync(path.join(wt.worktreeRoot, "tracked.txt"), "base\nagent edit\n");
  fs.mkdirSync(path.join(wt.worktreeRoot, "user-folder"));
  fs.writeFileSync(path.join(wt.worktreeRoot, "user-folder", "note.txt"), "keep\n");

  const result = finalizeJobWorktree(wt, { autoWip: true });
  assert.equal(result.removed, true, JSON.stringify(result));
  assert.equal(result.pruned, false);
  assert.match(result.wipCommit, /^[a-f0-9]{40}$/);
  assert.equal(fs.existsSync(wt.worktreeRoot), false, "the clean WIP worktree is removed");
  assert.match(git(repoRoot, ["branch", "--list", wt.branch]), new RegExp(wt.branch.replace(/[/\\^$*+?.()|[\]{}]/g, "\\$&")));
  assert.equal(git(repoRoot, ["show", `${wt.branch}:agent-change.txt`]).trim(), "work preserved");
  assert.equal(git(repoRoot, ["show", `${wt.branch}:user-folder/note.txt`]).trim(), "keep");
  assert.equal(git(repoRoot, ["show", `${wt.branch}:tracked.txt`]).includes("agent edit"), true);
  // The main checkout's own dependency link target was never removed.
  assert.equal(fs.readFileSync(path.join(repoRoot, "node_modules", "pkg.js"), "utf8").trim(), "module.exports = 1;");
  assert.equal(fs.existsSync(manifestPath(dataDir, "job_wip_1")), false);
});

test("a worktree with only a new ignored file is kept with its branch and a recovery note", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_ignored_1" });
  // The writer creates a new ignored directory that A.stand never registered.
  fs.mkdirSync(path.join(wt.worktreeRoot, "local-secrets"), { recursive: true });
  fs.writeFileSync(path.join(wt.worktreeRoot, "local-secrets", "key.pem"), "SECRET=local-value\n");

  const result = finalizeJobWorktree(wt, { autoWip: true });
  assert.equal(result.kept, true, JSON.stringify(result));
  assert.equal(result.pruned, false);
  assert.equal(result.reason, "unregistered_files", JSON.stringify(result));
  assert.deepEqual(result.unregisteredFiles, ["local-secrets"]);
  // The worktree, its branch and the user's file all survive.
  assert.equal(fs.existsSync(wt.worktreeRoot), true);
  assert.equal(fs.readFileSync(path.join(wt.worktreeRoot, "local-secrets", "key.pem"), "utf8"), "SECRET=local-value\n");
  assert.match(git(repoRoot, ["branch", "--list", wt.branch]), new RegExp(wt.branch.replace(/[/\\^$*+?.()|[\]{}]/g, "\\$&")));
  // The ignored secret never entered a commit.
  assert.throws(() => git(repoRoot, ["show", `${wt.branch}:local-secrets/key.pem`]), /does not exist|path .* not found/);
});

test("auto-WIP never stages ignored files and keeps them out of the commit", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_ignored_2" });
  fs.writeFileSync(path.join(wt.worktreeRoot, "tracked.txt"), "base\nreal change\n");
  // The writer replaces the hydrated local config with its own secret.
  fs.writeFileSync(path.join(wt.worktreeRoot, ".env"), "SECRET=local-value\n");

  const result = finalizeJobWorktree(wt, { autoWip: true });
  assert.equal(result.kept, true, JSON.stringify(result));
  assert.match(result.wipCommit, /^[a-f0-9]{40}$/);
  // The tracked change was saved; the ignored secret was not committed.
  assert.equal(git(repoRoot, ["show", `${wt.branch}:tracked.txt`]).includes("real change"), true);
  assert.throws(() => git(repoRoot, ["show", `${wt.branch}:.env`]), /not in 'astand\/job_ignored_2'|does not exist|path .* not found/);
  // The modified local config is kept for the user instead of being deleted.
  assert.equal(fs.existsSync(wt.worktreeRoot), true);
  assert.equal(fs.readFileSync(path.join(wt.worktreeRoot, ".env"), "utf8"), "SECRET=local-value\n");
  assert.ok(["links_unverified", "unregistered_files"].includes(result.reason), JSON.stringify(result));
});

test("teardown never deletes a replacement the user made at a registered link path", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_replace_1" });
  const linkPath = path.join(wt.worktreeRoot, "node_modules");
  fs.unlinkSync(linkPath);
  fs.mkdirSync(linkPath);
  fs.writeFileSync(path.join(linkPath, "user.js"), "user-owned\n");

  const result = finalizeJobWorktree(wt, { autoWip: true });
  assert.equal(result.reason, "links_unverified", JSON.stringify(result));
  assert.equal(fs.readFileSync(path.join(linkPath, "user.js"), "utf8"), "user-owned\n");
  assert.equal(fs.existsSync(wt.worktreeRoot), true, "an unmatched link keeps the worktree for review");
});

test("a re-pointed registered link is not followed or deleted", { timeout: 60_000 }, (t) => {
  const { dir, repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_repoint_1" });
  const linkPath = path.join(wt.worktreeRoot, "node_modules");
  const outside = path.join(dir, "outside-deps");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n");
  fs.unlinkSync(linkPath);
  fs.symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");

  const result = finalizeJobWorktree(wt, { autoWip: true });
  assert.equal(result.reason, "links_unverified", JSON.stringify(result));
  assert.equal(JSON.parse(JSON.stringify(result.skippedLinks)).some(({ reason }) =>
    reason === "target_changed" || reason === "identity_mismatch"), true);
  assert.equal(fs.existsSync(linkPath), true, "the re-pointed link itself stays");
  assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "outside\n");
  assert.equal(fs.existsSync(wt.worktreeRoot), true);
});

test("rebuilds a pruned branch checkout from the recorded branch and base commit", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_rebuild_1" });
  fs.writeFileSync(path.join(wt.worktreeRoot, "saved.txt"), "saved work\n");
  const finalized = finalizeJobWorktree(wt, { autoWip: true });
  assert.equal(finalized.removed, true);
  assert.equal(fs.existsSync(wt.worktreeRoot), false);

  const rebuilt = rebuildJobWorktree({
    dataDir, worktreeRoot: wt.worktreeRoot, repoRoot, branch: wt.branch, baseHead: wt.baseHead,
    jobId: "job_rebuild_1",
  });
  assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt));
  assert.equal(isWorktreeUsable(rebuilt.wt), true);
  assert.equal(fs.lstatSync(path.join(rebuilt.wt.worktreeRoot, "node_modules")).isSymbolicLink(), true,
    "dependency links are re-attached on rebuild");
  assert.ok(fs.existsSync(manifestPath(dataDir, "job_rebuild_1")), "the rebuilt links are registered again");
  assert.equal(fs.readFileSync(path.join(rebuilt.wt.worktreeRoot, "saved.txt"), "utf8").replace(/\r\n/g, "\n"), "saved work\n");
  assert.equal(git(rebuilt.wt.worktreeRoot, ["rev-parse", "--abbrev-ref", "HEAD"]), wt.branch);
  assert.equal(git(rebuilt.wt.worktreeRoot, ["rev-parse", "HEAD"]), git(repoRoot, ["rev-parse", wt.branch]));

  // Cleaning up a rebuilt checkout uses the same safe path; the branch keeps its WIP commit.
  const cleanup = finalizeJobWorktree(rebuilt.wt, { autoWip: true });
  assert.equal(cleanup.removed, true, JSON.stringify(cleanup));
  assert.equal(git(repoRoot, ["rev-parse", "--verify", wt.branch]).length, 40);
});

test("recreates a fully pruned job/branch and refuses unknown non-empty state or a busy branch", { timeout: 60_000 }, (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_rebuild_2" });
  assert.deepEqual(finalizeJobWorktree(wt), { kept: false, pruned: true });
  assert.equal(fs.existsSync(path.join(dataDir, "worktrees", "job_rebuild_2")), false);
  try { git(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${wt.branch}`]); assert.fail("branch should be pruned"); } catch {}
  // An explicitly allowed empty recovery directory may be re-used.
  fs.mkdirSync(path.join(dataDir, "worktrees", "job_rebuild_2"), { recursive: true });

  const rebuilt = rebuildJobWorktree({
    dataDir, worktreeRoot: wt.worktreeRoot, repoRoot, branch: wt.branch, baseHead: wt.baseHead,
    jobId: "job_rebuild_2",
  });
  assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt));
  assert.equal(git(rebuilt.wt.worktreeRoot, ["rev-parse", "HEAD"]), wt.baseHead);

  // The branch is now checked out, so a second rebuild must refuse instead of hijacking it.
  const busy = rebuildJobWorktree({
    dataDir, worktreeRoot: wt.worktreeRoot, repoRoot, branch: wt.branch, baseHead: wt.baseHead,
    jobId: "job_rebuild_2",
  });
  assert.equal(busy.ok, false);
  assert.match(busy.error, /already checked out/i);

  assert.deepEqual(finalizeJobWorktree(rebuilt.wt), { kept: false, pruned: true });
  const unknown = path.join(dataDir, "worktrees", "job_rebuild_2");
  fs.mkdirSync(unknown, { recursive: true });
  fs.writeFileSync(path.join(unknown, "user.txt"), "unknown state\n");
  const blocked = rebuildJobWorktree({
    dataDir, worktreeRoot: wt.worktreeRoot, repoRoot, branch: wt.branch, baseHead: wt.baseHead,
    jobId: "job_rebuild_2",
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /unregistered files/i);
  assert.equal(fs.readFileSync(path.join(unknown, "user.txt"), "utf8"), "unknown state\n");
  assert.ok(blocked.recovery.baseHead);
  assert.ok(blocked.text.includes("Recovery point"));

  const wrongBranch = rebuildJobWorktree({
    dataDir, worktreeRoot: wt.worktreeRoot, repoRoot, branch: "astand/someone_else", baseHead: wt.baseHead,
    jobId: "job_rebuild_2",
  });
  assert.equal(wrongBranch.ok, false);
  assert.match(wrongBranch.error, /does not belong/i);
});

test("a rebuild never touches another worktree or branch of the same repository", { timeout: 60_000 }, (t) => {
  const { dir, repoRoot, dataDir } = repoFixture(t);
  const wt = createJobWorktree({ dataDir, repoRoot, jobId: "job_rebuild_3" });
  // Another job's checkout of the same repository stays live.
  const other = createJobWorktree({ dataDir, repoRoot, jobId: "job_rebuild_4" });
  assert.equal(fs.existsSync(other.worktreeRoot), true);
  // This job's own checkout is removed, leaving a stale registration for its branch.
  fs.rmSync(wt.worktreeRoot, { recursive: true, force: true });

  const rebuilt = rebuildJobWorktree({
    dataDir, worktreeRoot: wt.worktreeRoot, repoRoot, branch: wt.branch, baseHead: wt.baseHead,
    jobId: "job_rebuild_3",
  });
  assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt));
  assert.equal(fs.existsSync(other.worktreeRoot), true, "the other checkout is untouched");
  assert.match(git(repoRoot, ["branch", "--list", other.branch]), new RegExp(other.branch.replace(/[/\\^$*+?.()|[\]{}]/g, "\\$&")));
  assert.equal(git(repoRoot, ["worktree", "list", "--porcelain"]).includes(other.worktreeRoot.replace(/\\/g, "/")) ||
    git(repoRoot, ["worktree", "list", "--porcelain"]).includes(other.worktreeRoot), true);
  assert.equal(fs.existsSync(path.join(dir, "repo", "tracked.txt")), true, "the main checkout is untouched");
  assert.deepEqual(finalizeJobWorktree(rebuilt.wt), { kept: false, pruned: true });
  assert.deepEqual(finalizeJobWorktree(other), { kept: false, pruned: true });
});

test("session continuation rebuilds a worktree pruned after an unchanged handoff", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const store = new RelayStore(dataDir);
  store.updateTopSettings({ enabled: true, allowWorktreeParallelWrite: true });
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(dataDir));
  t.after(async () => { await orchestrator.shutdown(); });
  const codex = orchestrator.engines.codex;
  codex.latestRateLimits = null;
  codex.readRateLimits = async () => null;
  const calls = [];
  codex.runTurn = async ({ cwd, existingSessionId, requireResume, onSessionReady }) => {
    calls.push({ cwd, existingSessionId, requireResume, exists: fs.existsSync(cwd) });
    onSessionReady(RESUME_ID);
    return { sessionId: RESUME_ID, text: "done", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  const firstSnapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${first.jobId}.status.json`), "utf8"));
  assert.equal(firstSnapshot.worktree.pruned, true);
  assert.equal(fs.existsSync(firstSnapshot.worktree.worktreeRoot), false);
  assert.ok(calls[0].existingSessionId == null, "a fresh turn must not claim an existing engine session");
  assert.equal(calls[0].requireResume, false);
  const session = store.getSessionById(RESUME_ID);
  assert.ok(session?.worktree?.branch, "the session must persist its worktree identity for recovery");
  assert.equal(session.worktree.worktreeRoot, firstSnapshot.worktree.worktreeRoot);
  const worktreeIdentity = { ...session.worktree };
  // Simulate a legacy session record from before this release: the worktree identity is only in
  // the persisted job snapshot, not on the session itself.
  delete session.worktree;
  store.saveSessions();

  const second = await orchestrator.ask({
    cwd: session.cwd,
    role: "hephaestus",
    sessionId: RESUME_ID,
    prompt: "continue the original task",
    waitSec: 0,
  });
  assert.equal(second.status, "started", second.text);
  await orchestrator.poll(second.jobId, { waitSec: 10 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].cwd, session.cwd);
  assert.equal(calls[1].exists, true, "the continuation must run in a rebuilt dedicated worktree, not a missing directory");
  // #45: a confirmed rebuild must continue the ORIGINAL engine session, not silently start a new one.
  assert.equal(calls[1].existingSessionId, RESUME_ID, "the rebuild must keep the checkpoint session id");
  assert.equal(calls[1].requireResume, true, "a continuation bound to a known checkout must fail closed");
  assert.equal(normalizeWorkspaceKey(calls[1].cwd), normalizeWorkspaceKey(firstSnapshot.worktree.worktreeRoot));
  assert.ok(calls[1].cwd.startsWith(path.join(dataDir, "worktrees")), "the turn runs inside the project worktree root");
  const secondSnapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${second.jobId}.status.json`), "utf8"));
  assert.equal(secondSnapshot.worktree.rebuilt, true, JSON.stringify(secondSnapshot.worktree));
  assert.equal(secondSnapshot.worktree.branch, worktreeIdentity.branch);
  assert.equal(fs.existsSync(secondSnapshot.worktree.worktreeRoot), false,
    `a clean resumed turn prunes its rebuilt worktree again: ${JSON.stringify(secondSnapshot.worktree)}`);
  assert.ok(secondSnapshot.worktree.baseHead, "the recovery point survives for the next continuation");
});

test("a legacy session in an emptied directory with a stale registration is recovered from its job checkpoint", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const store = new RelayStore(dataDir);
  store.updateTopSettings({ enabled: true, allowWorktreeParallelWrite: true });
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(dataDir));
  t.after(async () => { await orchestrator.shutdown(); });
  const codex = orchestrator.engines.codex;
  codex.latestRateLimits = null;
  codex.readRateLimits = async () => null;
  const calls = [];
  codex.runTurn = async ({ cwd, existingSessionId, requireResume, onSessionReady }) => {
    calls.push({ cwd, existingSessionId, requireResume, exists: fs.existsSync(cwd) });
    onSessionReady(LEGACY_ID);
    return { sessionId: LEGACY_ID, text: "done", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${first.jobId}.status.json`), "utf8"));
  const worktreeRoot = snapshot.worktree.worktreeRoot;
  const branch = snapshot.worktree.branch;

  // The writer's worktree is emptied (the ".git" marker is gone) but the directory still exists,
  // and the Git registration is stale — exactly the #38 "entered an empty directory" case.
  fs.rmSync(worktreeRoot, { recursive: true, force: true });
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const session = store.getSessionById(LEGACY_ID);
  delete session.worktree; // legacy session record: no worktree identity
  store.saveSessions();

  const second = await orchestrator.ask({
    cwd: worktreeRoot,
    role: "hephaestus",
    sessionId: LEGACY_ID,
    prompt: "continue the original task",
    waitSec: 0,
  });
  assert.equal(second.status, "started", second.text);
  await orchestrator.poll(second.jobId, { waitSec: 10 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].cwd, worktreeRoot);
  assert.equal(calls[1].exists, true, "the continuation must not run in an empty directory");
  assert.equal(calls[1].existingSessionId, LEGACY_ID, "the legacy recovery keeps the checkpoint session id");
  assert.equal(calls[1].requireResume, true, "a continuation bound to a known checkout must fail closed");
  const secondSnapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${second.jobId}.status.json`), "utf8"));
  assert.equal(secondSnapshot.worktree.rebuilt, true, JSON.stringify(secondSnapshot.worktree));
  assert.equal(secondSnapshot.worktree.branch, branch);
});

test("a session that cannot be rebuilt is refused before any turn starts", { timeout: 60_000 }, async (t) => {
  const { repoRoot, dataDir } = repoFixture(t);
  const store = new RelayStore(dataDir);
  store.updateTopSettings({ enabled: true, allowWorktreeParallelWrite: true });
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(dataDir));
  t.after(async () => { await orchestrator.shutdown(); });
  const codex = orchestrator.engines.codex;
  codex.latestRateLimits = null;
  codex.readRateLimits = async () => null;
  let turns = 0;
  codex.runTurn = async ({ onSessionReady }) => {
    turns++;
    onSessionReady(UNREACHABLE_ID);
    return { sessionId: UNREACHABLE_ID, text: "done", resolvedModel: "fixture", elapsedMs: 1, usage: { cacheReported: false } };
  };

  const first = await orchestrator.ask({ cwd: repoRoot, role: "hephaestus", worktree: true, prompt: "first", waitSec: 0 });
  assert.equal(first.status, "started", first.text);
  await orchestrator.poll(first.jobId, { waitSec: 10 });
  const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${first.jobId}.status.json`), "utf8"));
  const worktreeRoot = snapshot.worktree.worktreeRoot;

  // The dedicated checkout is gone, the branch is gone and the recorded base commit no longer
  // exists, so no safe rebuild is possible.
  fs.rmSync(worktreeRoot, { recursive: true, force: true });
  try { git(repoRoot, ["show-ref", "--verify", "--quiet", snapshot.worktree.branch]); git(repoRoot, ["branch", "-D", snapshot.worktree.branch]); } catch {}
  const statusPath = path.join(dataDir, "jobs", `${first.jobId}.status.json`);
  const stale = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  stale.worktree.baseHead = "0".repeat(40);
  fs.writeFileSync(statusPath, JSON.stringify(stale, null, 2), "utf8");
  const session = store.getSessionById(UNREACHABLE_ID);
  delete session.worktree;
  store.saveSessions();

  const second = await orchestrator.ask({
    cwd: worktreeRoot,
    role: "hephaestus",
    sessionId: UNREACHABLE_ID,
    prompt: "continue the original task",
    waitSec: 0,
  });
  assert.equal(second.blocked, true, JSON.stringify(second));
  assert.equal(second.status, "worktree_rebuild_failed", JSON.stringify(second));
  assert.match(second.text, /WORKTREE_REBUILD_FAILED/);
  assert.ok(second.recovery, "a readable recovery point is reported");
  assert.equal(turns, 1, "no turn may start when the worktree cannot be rebuilt");
});
