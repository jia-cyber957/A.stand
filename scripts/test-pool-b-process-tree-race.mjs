// Pool B Track 1 Task A: Windows safeKill taskkill-after-root-exit race & Quarantine release.
// Run: node --test --test-timeout=20000 scripts/test-pool-b-process-tree-race.mjs
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";

import { isTaskkillProcessGone, safeKill, snapshotDescendantPids } from "../src/core/process-tree.mjs";
import { closeAcpClient } from "../src/engines/acp-base/lifecycle.mjs";
import { ProcessBudget } from "../src/engines/acp-base/pool.mjs";

const isWin = process.platform === "win32";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function until(check, label, ms = 8_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function forceKillQuiet(pid) {
  try { process.kill(pid, "SIGKILL"); } catch {}
}

function mockTaskkill(t, handler) {
  const realExecFile = childProcess.execFile;
  const mocked = t.mock.method(childProcess, "execFile", (command, args, opts, callback) => {
    if (String(command || "").toLowerCase().startsWith("taskkill")) return handler(args, callback);
    return realExecFile(command, args, opts, callback);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return mocked;
}

function mockProcessTableFailure(t) {
  const realExecFile = childProcess.execFile;
  const mocked = t.mock.method(childProcess, "execFile", (command, args, opts, callback) => {
    if (/^(?:wmic|powershell|pwsh|ps)(?:\.exe)?$/i.test(String(command || ""))) {
      return callback(new Error("process table query failed (mocked)"));
    }
    return realExecFile(command, args, opts, callback);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

async function spawnSleeper(t) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
  });
  t.after(() => forceKillQuiet(child.pid));
  await once(child, "spawn");
  return child;
}

// Root spawns a detached grandchild, prints its PID, then exits on stdin EOF.
async function spawnRootWithDetachedGrandchild(t) {
  const script = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true, windowsHide: true });",
    "g.unref();",
    "process.stdout.write(String(g.pid) + '\\n');",
    "process.stdin.resume();",
    "process.stdin.once('end', () => process.exit(0));",
    "setTimeout(() => {}, 60000);",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const grandchild = await new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) resolve(Number(buf.slice(0, nl).trim()));
    });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("root exited before reporting its grandchild")));
  });
  t.after(() => {
    forceKillQuiet(grandchild);
    forceKillQuiet(child.pid);
  });
  assert.ok(grandchild > 0 && alive(grandchild), "detached grandchild must be running");
  return { child, grandchild };
}

test("isTaskkillProcessGone recognises localized process-gone taskkill output only", () => {
  for (const text of [
    'ERROR: The process with PID 4242 could not be terminated.\nReason: There is no running instance of the task.',
    'ERROR: The process "4242" not found.',
    "错误: 没有找到进程 \"4242\"。",
    "错误: 找不到进程 4242。",
  ]) {
    assert.equal(isTaskkillProcessGone(text), true, text);
  }
  for (const text of [
    "ERROR: Access is denied.",
    "ERROR: The process with PID 4242 could not be terminated.\nReason: Access is denied.",
    "taskkill failed (mocked)",
    "",
    null,
  ]) {
    assert.equal(isTaskkillProcessGone(text), false, String(text));
  }
});

if (isWin) {
  test("Windows taskkill losing the race with an already-exited root still verifies the empty tree", { timeout: 20_000 }, async (t) => {
    const child = await spawnSleeper(t);
    let taskkillCalls = 0;
    mockTaskkill(t, (_args, callback) => {
      taskkillCalls++;
      // Simulate the root exiting on its own between the graceful wait and taskkill.
      try { child.kill("SIGKILL"); } catch {}
      callback(new Error("taskkill failed"), "", `ERROR: The process "${child.pid}" not found.\r\n`);
    });
    const result = await safeKill(child, { timeoutMs: 5_000, treeGraceMs: 500 });
    assert.equal(taskkillCalls, 1);
    assert.equal(result.exited, true, JSON.stringify(result));
    assert.equal(result.verified, true, JSON.stringify(result));
    assert.equal(result.treeVerified, true, JSON.stringify(result));
    assert.equal(result.survivingPids, undefined);
    assert.equal(alive(child.pid), false);
  });

  test("Windows taskkill failure poisons a tree, but a later close after the root has exited reclaims verified", { timeout: 20_000 }, async (t) => {
    const child = await spawnSleeper(t);
    const mocked = mockTaskkill(t, (_args, callback) => {
      try { child.kill("SIGKILL"); } catch {}
      // Generic failure (not process-gone) must stay unverified while the race is unresolved.
      callback(new Error("taskkill failed"), "", "ERROR: Access is denied.\r\n");
    });
    const first = await safeKill(child, { timeoutMs: 5_000, treeGraceMs: 500 });
    assert.equal(first.exited, true, JSON.stringify(first));
    assert.equal(first.verified, false, JSON.stringify(first));
    assert.equal(first.treeVerified, false, JSON.stringify(first));

    mocked.mock.restore();
    syncBuiltinESMExports();
    const retry = await safeKill(child, { timeoutMs: 5_000 });
    assert.equal(retry.exited, true, JSON.stringify(retry));
    assert.equal(retry.verified, true, JSON.stringify(retry));
    assert.notEqual(retry.treeVerified, false, JSON.stringify(retry));
    assert.equal(retry.survivingPids, undefined);
  });

  test("dead root with a surviving detached descendant is swept on retry and then verifies", { timeout: 20_000 }, async (t) => {
    const { child, grandchild } = await spawnRootWithDetachedGrandchild(t);
    const knownDescendants = await snapshotDescendantPids(child.pid);
    assert.ok(knownDescendants.includes(grandchild), `snapshot ${knownDescendants} must include ${grandchild}`);
    const exited = once(child, "exit");
    child.stdin.end();
    await exited;
    assert.equal(alive(grandchild), true, "detached grandchild must outlive its root");

    const mocked = mockTaskkill(t, (_args, callback) => callback(new Error("taskkill failed"), "", "ERROR: Access is denied.\r\n"));
    const first = await safeKill(child, { knownDescendants, timeoutMs: 1_500, descendantGraceMs: 100 });
    assert.equal(first.exited, true, JSON.stringify(first));
    assert.equal(first.verified, false, JSON.stringify(first));
    assert.ok(first.survivingPids?.includes(grandchild), `survivors: ${first.survivingPids}`);
    assert.equal(alive(grandchild), true);

    mocked.mock.restore();
    syncBuiltinESMExports();
    const retry = await safeKill(child, { timeoutMs: 5_000, descendantGraceMs: 1_000 });
    assert.equal(retry.exited, true, JSON.stringify(retry));
    assert.equal(retry.verified, true, JSON.stringify(retry));
    assert.equal(retry.survivingPids, undefined);
    assert.equal(alive(grandchild), false, "grandchild survived the retry sweep");
  });

  test("Quarantine background reaper releases the slot once the raced child is proven gone", { timeout: 20_000 }, async (t) => {
    const budget = new ProcessBudget({ limit: 1, quarantineBackoffMs: [25, 40] });
    const child = await spawnSleeper(t);
    const mocked = mockTaskkill(t, (_args, callback) => {
      try { child.kill("SIGKILL"); } catch {}
      callback(new Error("taskkill failed"), "", "ERROR: Access is denied.\r\n");
    });
    const ticket = await budget.acquire();
    const state = { proc: child, initialized: true, pending: new Map(), budgetTicket: ticket };
    ticket.bind(state, () => closeAcpClient(state));
    t.after(() => {
      budget.dispose();
      ticket.release();
    });

    const first = await closeAcpClient(state);
    assert.equal(first.exited, true, JSON.stringify(first));
    assert.equal(first.verified, false, JSON.stringify(first));
    assert.equal(budget.entries.size, 1, "unverified close must keep the slot quarantined");
    assert.equal(budget.getStats().quarantined, 1);

    mocked.mock.restore();
    syncBuiltinESMExports();
    await until(() => budget.entries.size === 0 && budget.getStats().quarantined === 0,
      "quarantine reaper to reclaim the slot");
    assert.equal(state.unverifiedExit, null, "a verified retry clears the unverified residue");
  });

  test("genuine survivors still refuse verified and unknown descendants stay tainted after root exit", { timeout: 20_000 }, async (t) => {
    // (a) Known detached grandchild that cannot be killed stays a real survivor.
    {
      const { child, grandchild } = await spawnRootWithDetachedGrandchild(t);
      const knownDescendants = await snapshotDescendantPids(child.pid);
      assert.ok(knownDescendants.includes(grandchild), `snapshot ${knownDescendants} must include ${grandchild}`);
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;

      const mocked = mockTaskkill(t, (_args, callback) => callback(new Error("taskkill failed"), "", "ERROR: Access is denied.\r\n"));
      const first = await safeKill(child, { knownDescendants, timeoutMs: 1_500, descendantGraceMs: 100 });
      assert.equal(first.verified, false, JSON.stringify(first));
      assert.ok(first.survivingPids?.includes(grandchild), `survivors: ${first.survivingPids}`);
      assert.equal(alive(grandchild), true);
      const retry = await safeKill(child, { timeoutMs: 1_500, descendantGraceMs: 100 });
      assert.equal(retry.verified, false, JSON.stringify(retry));
      assert.ok(retry.survivingPids?.includes(grandchild), `retry survivors: ${retry.survivingPids}`);
      mocked.mock.restore();
      syncBuiltinESMExports();
    }

    // (b) A failed descendant snapshot taints the child; an explicit fresh array after the root
    // has already exited must not clear the taint (the orphans can no longer be attributed).
    {
      const { child, grandchild } = await spawnRootWithDetachedGrandchild(t);
      mockProcessTableFailure(t);
      assert.equal(await snapshotDescendantPids(child.pid), null, "failed process table query must return null");
      let released = 0;
      const state = {
        proc: child, initialized: true, pending: new Map(),
        budgetTicket: { release() { released++; } },
      };
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;
      const result = await closeAcpClient(state);
      assert.equal(result.exited, true, JSON.stringify(result));
      assert.equal(result.verified, false, JSON.stringify(result));
      assert.equal(result.descendantsUnknown, true, JSON.stringify(result));
      assert.equal(released, 0, "unknown descendants after root exit must never release the slot");
      assert.equal(alive(grandchild), true);

      const retryOmitted = await safeKill(child);
      assert.equal(retryOmitted.verified, false, JSON.stringify(retryOmitted));
      assert.equal(retryOmitted.descendantsUnknown, true, JSON.stringify(retryOmitted));
      const retryFreshArray = await safeKill(child, { knownDescendants: [] });
      assert.equal(retryFreshArray.verified, false, JSON.stringify(retryFreshArray));
      assert.equal(retryFreshArray.descendantsUnknown, true, JSON.stringify(retryFreshArray));
    }
  });
}
