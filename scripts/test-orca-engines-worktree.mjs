import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { syncCodexQuotaCooldowns } from "../src/core/model-cooldown.mjs";
import { createJobWorktree, finalizeJobWorktree } from "../src/core/worktree.mjs";
import { safeKill, safeKillAll } from "../src/engines/base.mjs";
import { CodexEngine } from "../src/engines/codex.mjs";

const { execFileSync, spawn } = childProcess;
const model = { engine: "codex", id: "cli-codex-default" };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand orca "));
  assert.equal(path.dirname(fs.realpathSync(dir)), fs.realpathSync(os.tmpdir()));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "commit.gpgSign=false", ...args], {
    cwd, timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  }).trim();
}

function repoFixture(t) {
  const dir = tempDir(t);
  const repoRoot = path.join(dir, "repo");
  git(dir, "init", "--initial-branch=main", repoRoot);
  git(repoRoot, "config", "user.name", "Orca test");
  git(repoRoot, "config", "user.email", "orca@example.invalid");
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), "node_modules\n");
  git(repoRoot, "add", ".gitignore");
  const tree = git(repoRoot, "write-tree");
  const base = git(repoRoot, "commit-tree", tree, "-m", "Base");
  git(repoRoot, "update-ref", "HEAD", base);
  fs.mkdirSync(path.join(repoRoot, "node_modules"));
  return { repoRoot, tree, create: (jobId) => createJobWorktree({ repoRoot, dataDir: dir, jobId }) };
}

function retention(wt, reason) {
  return {
    kept: true, pruned: false, reason, branch: wt.branch, worktreeRoot: wt.worktreeRoot,
    changedFilesCount: 0, commitsCount: 0,
  };
}

function mockChildProcess(t, name, fn) {
  const mocked = t.mock.method(childProcess, name, fn);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return mocked;
}

test("prunes a clean worktree and preserves a worktree with unverified teardown", (t) => {
  const { create, repoRoot } = repoFixture(t);
  const clean = create("clean");
  assert.deepEqual(finalizeJobWorktree(clean), { kept: false, pruned: true });
  assert.equal(fs.existsSync(clean.worktreeRoot), false);
  assert.equal(git(repoRoot, "branch", "--list", clean.branch), "");

  const kept = { ...create("unsafe-stop"), teardownUnverified: true };
  assert.deepEqual(finalizeJobWorktree(kept), retention(kept, "teardown_unverified"));
  assert.equal(git(repoRoot, "rev-parse", "--verify", kept.branch), kept.baseHead);
  assert.ok(fs.lstatSync(path.join(kept.worktreeRoot, "node_modules")).isSymbolicLink());
});

test("keeps a registered path whose checkout was replaced with a standalone repository", (t) => {
  const { create, repoRoot } = repoFixture(t);
  const wt = create("replacement");
  fs.unlinkSync(path.join(wt.worktreeRoot, ".git"));
  git(wt.worktreeRoot, "init");
  fs.writeFileSync(path.join(wt.worktreeRoot, "replacement.txt"), "preserve");
  assert.deepEqual(finalizeJobWorktree(wt), retention(wt, "identity_mismatch"));
  assert.equal(fs.readFileSync(path.join(wt.worktreeRoot, "replacement.txt"), "utf8"), "preserve");
  assert.ok(fs.lstatSync(path.join(wt.worktreeRoot, "node_modules")).isSymbolicLink());
  assert.equal(git(repoRoot, "rev-parse", "--verify", wt.branch), wt.baseHead);
});

test("keeps a worktree containing a nested registered checkout", (t) => {
  const { create, repoRoot } = repoFixture(t);
  const wt = create("parent");
  const nested = path.join(wt.worktreeRoot, "..nested");
  git(repoRoot, "worktree", "add", "--detach", nested, wt.baseHead);
  assert.deepEqual(finalizeJobWorktree(wt), retention(wt, "identity_mismatch"));
  assert.equal(git(nested, "rev-parse", "HEAD"), wt.baseHead);
  assert.ok(fs.lstatSync(path.join(wt.worktreeRoot, "node_modules")).isSymbolicLink());
});

test("keeps the job branch when its tip advances after the final tip check", (t) => {
  const { create, repoRoot, tree } = repoFixture(t);
  const wt = create("advanced");
  const next = git(repoRoot, "commit-tree", tree, "-p", wt.baseHead, "-m", "Advance tip");
  mockChildProcess(t, "execFileSync", (cmd, args, opts) => {
    if (args.includes("update-ref") && args.includes("-d")) {
      git(repoRoot, "update-ref", `refs/heads/${wt.branch}`, next, wt.baseHead);
    }
    return execFileSync(cmd, args, opts);
  });
  assert.deepEqual(finalizeJobWorktree(wt), retention(wt, "branch_tip_changed"));
  assert.equal(fs.existsSync(wt.worktreeRoot), false);
  assert.equal(git(repoRoot, "rev-parse", "--verify", wt.branch), next);
});

test("Git refuses to prune work written after the dirty check and hydration unlink", (t) => {
  const { create, repoRoot } = repoFixture(t);
  const wt = create("late-write");
  const lateFile = path.join(wt.worktreeRoot, "late.txt");
  mockChildProcess(t, "execFileSync", (cmd, args, opts) => {
    if (args.includes("worktree") && args.includes("remove")) {
      assert.equal(fs.existsSync(path.join(wt.worktreeRoot, "node_modules")), false);
      fs.writeFileSync(lateFile, "preserve me");
    }
    return execFileSync(cmd, args, opts);
  });
  assert.deepEqual(finalizeJobWorktree(wt), retention(wt, "dirty_worktree"));
  assert.equal(fs.readFileSync(lateFile, "utf8"), "preserve me");
  assert.equal(git(repoRoot, "rev-parse", "--verify", wt.branch), wt.baseHead);
});

test("safeKill verifies a real child exit and reports an unverified stubborn child", async (t) => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], {
    stdio: "ignore", windowsHide: true,
  });
  t.after(() => safeKill(child));
  await once(child, "spawn");
  const stopped = await safeKill(child);
  assert.equal(stopped.exited, true);
  assert.equal(stopped.verified, true);
  assert.ok(child.exitCode !== null || child.signalCode !== null);

  const stubborn = Object.assign(new EventEmitter(), { pid: 123, kill: () => true });
  const opts = { timeoutMs: 5, treeGraceMs: 5, forceWindowsTree: false };
  assert.deepEqual(await safeKill(stubborn, opts), {
    signaled: true, exited: false, verified: false, pid: 123, method: "sigkill",
  });
  stubborn.kill = () => false;
  assert.equal((await safeKill(stubborn, opts)).signaled, false);
  assert.deepEqual(await safeKillAll([child, stubborn], opts), {
    exited: false, verified: false, unverifiedPids: [123],
  });
});

if (process.platform === "win32") {
  test("successful Windows taskkill delivery is independent of exit evidence", async (t) => {
    const stubborn = Object.assign(new EventEmitter(), { pid: 456, kill: t.mock.fn(() => true) });
    const taskkill = mockChildProcess(t, "execFile", (_command, _args, _opts, callback) => callback(null));
    assert.deepEqual(await safeKill(stubborn, { treeGraceMs: 5 }), {
      signaled: true, exited: false, verified: false, pid: 456, method: "taskkill_tree", treeVerified: false,
    });
    assert.deepEqual(taskkill.mock.calls[0].arguments.slice(0, 2), ["taskkill.exe", ["/pid", "456", "/t", "/f"]]);
    assert.equal(stubborn.kill.mock.callCount(), 0);
  });

  test("failed Windows taskkill cannot verify the tree after the wrapper exits", async (t) => {
    const wrapper = Object.assign(new EventEmitter(), {
      pid: 456,
      kill: t.mock.fn(() => {
        wrapper.emit("exit");
        return true;
      }),
    });
    mockChildProcess(t, "execFile", (_command, _args, _opts, callback) => callback(new Error("Taskkill failed")));
    assert.deepEqual(await safeKill(wrapper), {
      signaled: true, exited: true, verified: false, pid: 456, method: "sigkill", treeVerified: false,
    });
    assert.deepEqual(wrapper.kill.mock.calls[0].arguments, ["SIGKILL"]);
    assert.deepEqual(await safeKillAll([wrapper]), { exited: true, verified: false, unverifiedPids: [456] });
  });
}

async function syncedCooldown(engine) {
  const entries = new Map();
  const store = {
    getActiveCooldown: (id) => entries.get(id),
    setCooldown: (id, entry) => entries.set(id, entry),
  };
  await syncCodexQuotaCooldowns(store, [model], engine);
  return entries.get(model.id);
}

test("quota cooldown uses exhausted windows and ignores stale or expired snapshots", async () => {
  const now = Date.now();
  const limits = {
    fetchedAtMs: now, rateLimitReachedType: null,
    primary: { usedPercent: 25, resetsAtMs: now + 60_000 },
    secondary: { usedPercent: 100, resetsAtMs: now + 360_000 },
  };
  const sync = (snapshot) => syncedCooldown({ readRateLimits: async () => snapshot });
  assert.deepEqual(await sync(limits), {
    reason: "weekly_quota_exhausted", untilMs: limits.secondary.resetsAtMs,
  });
  assert.equal((await sync({ ...limits, primary: { ...limits.primary, usedPercent: 100 } })).untilMs,
    limits.secondary.resetsAtMs);
  const laterPrimary = { usedPercent: 100, resetsAtMs: now + 720_000 };
  assert.equal((await sync({ ...limits, primary: laterPrimary })).untilMs, laterPrimary.resetsAtMs);
  assert.equal(await sync({ ...limits, stale: true }), undefined);
  assert.equal(await sync({ ...limits, fetchedAtMs: now - 45_001 }), undefined);
});

test("Codex binds quota replies and notifications to the spawning account and connection", async (t) => {
  const dir = tempDir(t);
  const homes = [path.join(dir, "account-a"), path.join(dir, "account-b")];
  const oldHome = process.env.CODEX_HOME;
  const oldPath = process.env.PATH;
  process.env.CODEX_HOME = homes[0];
  process.env.PATH = dir;
  fs.writeFileSync(path.join(dir, process.platform === "win32" ? "codex.exe" : "codex"), "");
  t.after(() => {
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  });

  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const processes = [];
  const requestEvents = new EventEmitter();
  let delayReply = false;
  let rejectReply = false;
  mockChildProcess(t, "spawn", (_command, _args, { env }) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null,
    });
    const rateLimits = { secondary: { usedPercent: env.CODEX_HOME === homes[0] ? 100 : 20, resetsAt } };
    const send = (msg) => proc.stdout.write(JSON.stringify(msg) + "\n");
    proc.stdin.on("data", (chunk) => {
      const { id, method } = JSON.parse(chunk);
      if (method === "initialize") send({ id, result: {} });
      if (method !== "account/rateLimits/read") return;
      if (delayReply) requestEvents.emit("pending", () => send({ id, result: { rateLimits } }));
      else if (rejectReply) send({ id, error: { message: "Quota RPC failed" } });
      else send({ id, result: { rateLimits } });
    });
    proc.kill = () => {
      proc.signalCode = "SIGTERM";
      proc.emit("exit", null, proc.signalCode);
      proc.stdout.end();
      proc.stderr.end();
      return true;
    };
    processes.push({ home: env.CODEX_HOME, notify: () => send({
      method: "account/rateLimits/updated", params: { rateLimits },
    }) });
    return proc;
  });

  const engine = new CodexEngine();
  t.after(() => engine.shutdown());
  assert.deepEqual(await syncedCooldown(engine), {
    reason: "weekly_quota_exhausted", untilMs: resetsAt * 1000, accountScope: engine.currentAccountScope(),
  });
  const first = engine.latestRateLimits;
  delayReply = true;
  const pending = once(requestEvents, "pending");
  const oldRead = engine.readRateLimits(true);
  const [oldReply] = await pending;
  process.env.CODEX_HOME = homes[1];
  processes[0].notify();
  oldReply();
  assert.equal(await oldRead, null);
  assert.equal(engine.latestRateLimits, null);

  delayReply = false;
  assert.equal(await syncedCooldown(engine), undefined);
  assert.deepEqual(processes.map(({ home }) => home), homes);
  const second = engine.latestRateLimits;
  assert.notEqual(second.accountScope, first.accountScope);
  assert.ok(second.generation > first.generation);
  await engine.shutdown();
  await engine.readRateLimits(false);
  assert.equal(engine.latestRateLimits.accountScope, second.accountScope);
  assert.ok(engine.latestRateLimits.generation > second.generation);

  process.env.CODEX_HOME = homes[0];
  assert.ok(await syncedCooldown(engine));
  rejectReply = true;
  assert.equal(await engine.readRateLimits(true), null);
  assert.equal(engine.latestRateLimits.stale, true);
  assert.equal(await syncedCooldown(engine), undefined);
});
