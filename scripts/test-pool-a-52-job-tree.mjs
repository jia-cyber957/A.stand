import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { parseTaskkillPids, safeKill, snapshotDescendantPids } from "../src/engines/base.mjs";
import { closeAcpClient } from "../src/engines/acp-base/lifecycle.mjs";
import { parseNpmCmdShim, unwrapNpmCmdShim } from "../src/core/paths.mjs";
import { launchForShell } from "../src/engines/universal-acp/env.mjs";
import {
  createCliUpgradeManager,
  registerCliUpgradeManager,
  shutdownCliUpgradeManagers,
} from "../src/core/cli-install/upgrade-manager.mjs";
import { clearEngineUpgradeLocks } from "../src/core/cli-install/upgrade-lock.mjs";
import { waitForJobAck } from "../src/daemon/job-ack.mjs";

const isWin = process.platform === "win32";

function tempDir(t, name = "astand 52 ") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitFor(check, label, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// --- base.mjs: descendant post-mortem ---------------------------------------------------------

test("safeKill verifies the grandchild is gone, not just the root", { timeout: 20_000 }, async (t) => {
  const script = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });",
    "process.stdout.write(String(g.pid) + '\\n');",
    "setTimeout(() => {}, 60000);",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let grandchild = 0;
  t.after(async () => {
    await safeKill(child);
    if (grandchild && alive(grandchild)) try { process.kill(grandchild, "SIGKILL"); } catch {}
  });
  const [chunk] = await once(child.stdout, "data");
  grandchild = Number(String(chunk).trim());
  assert.ok(grandchild > 0 && alive(grandchild), "grandchild must be running before the kill");

  const result = await safeKill(child, { timeoutMs: 5_000 });
  assert.equal(result.exited, true);
  assert.equal(result.verified, true, JSON.stringify(result));
  assert.ok(result.descendantPids?.includes(grandchild), `captured descendants: ${result.descendantPids}`);
  assert.equal(result.survivingPids, undefined);
  assert.equal(alive(grandchild), false, "grandchild survived a verified kill");
});

test("safeKill keeps the fast path fast when there are no descendants", { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
  await once(child, "spawn");
  const started = Date.now();
  const result = await safeKill(child, { timeoutMs: 5_000 });
  assert.equal(result.verified, true);
  // Windows attaches a conhost.exe to console children, so taskkill may name one descendant;
  // it dies with the tree and must not add survivor polling.
  assert.ok((result.descendantPids || []).length <= 1, `descendants: ${result.descendantPids}`);
  assert.equal(result.survivingPids, undefined);
  // No survivor polling: only the kill itself plus one exit grace window.
  assert.ok(Date.now() - started < 4_000, `took ${Date.now() - started} ms`);
});

// Root spawns a detached grandchild, prints its PID, then exits as soon as stdin hits EOF.
async function spawnRootWithDetachedGrandchild() {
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
  assert.ok(grandchild > 0 && alive(grandchild), "detached grandchild must be running");
  return { child, grandchild };
}

function forceKillQuiet(pid) {
  try { process.kill(pid, "SIGKILL"); } catch {}
}

test("safeKill sweeps a detached grandchild that outlives a root which exited on stdin EOF", { timeout: 20_000 }, async (t) => {
  const { child, grandchild } = await spawnRootWithDetachedGrandchild();
  t.after(() => { forceKillQuiet(grandchild); forceKillQuiet(child.pid); });

  const knownDescendants = await snapshotDescendantPids(child.pid);
  assert.ok(knownDescendants.includes(grandchild), `snapshot ${knownDescendants} must include grandchild ${grandchild}`);

  const exited = once(child, "exit");
  child.stdin.end();
  await exited;
  assert.equal(alive(grandchild), true, "detached grandchild must outlive its root");

  const result = await safeKill(child, { knownDescendants, timeoutMs: 5_000 });
  assert.equal(result.verified, true, JSON.stringify(result));
  assert.equal(result.survivingPids, undefined);
  assert.equal(alive(grandchild), false, "grandchild survived the already-exited sweep");
});

test("closeAcpClient snapshots before stdin EOF, sweeps the grandchild and only then releases the budget", { timeout: 20_000 }, async (t) => {
  const { child, grandchild } = await spawnRootWithDetachedGrandchild();
  t.after(() => { forceKillQuiet(grandchild); forceKillQuiet(child.pid); });
  let released = 0;
  const state = {
    proc: child, initialized: true, pending: new Map(),
    budgetTicket: { release() { released++; } },
  };

  const result = await closeAcpClient(state);
  assert.equal(result.verified, true, JSON.stringify(result));
  assert.equal(alive(grandchild), false, "grandchild survived closeAcpClient");
  assert.equal(released, 1, "verified teardown must release the budget slot exactly once");
});

if (isWin) {
  test("closeAcpClient never releases the budget while a known grandchild cannot be killed", { timeout: 20_000 }, async (t) => {
    const { child, grandchild } = await spawnRootWithDetachedGrandchild();
    t.after(() => forceKillQuiet(grandchild));
    // Make every taskkill fail (other commands, e.g. the descendant snapshot, run for real):
    // the grandchild genuinely stays alive, so verified must be false and the slot retained.
    const realExecFile = childProcess.execFile;
    const mocked = t.mock.method(childProcess, "execFile", (command, args, opts, callback) => {
      if (command === "taskkill.exe") return callback(new Error("taskkill failed (mocked)"));
      return realExecFile(command, args, opts, callback);
    });
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });

    let released = 0;
    const state = {
      proc: child, initialized: true, pending: new Map(),
      budgetTicket: { release() { released++; } },
    };
    const result = await closeAcpClient(state);
    assert.equal(result.verified, false, JSON.stringify(result));
    assert.ok(result.survivingPids?.includes(grandchild), `survivors: ${result.survivingPids}`);
    assert.equal(released, 0, "unverified teardown must retain the budget slot");
    assert.equal(alive(grandchild), true, "mocked taskkill must leave the grandchild alive for cleanup");
  });

  test("closeAcpClient never claims verified or releases budget when descendant snapshot fails before stdin EOF", { timeout: 20_000 }, async (t) => {
    const { child, grandchild } = await spawnRootWithDetachedGrandchild();
    t.after(() => { forceKillQuiet(grandchild); forceKillQuiet(child.pid); });
    const realExecFile = childProcess.execFile;
    const mocked = t.mock.method(childProcess, "execFile", (command, args, opts, callback) => {
      if (/^(?:wmic|powershell|pwsh|ps)(?:\.exe)?$/i.test(String(command || ""))) {
        return callback(new Error("process table query failed (mocked)"));
      }
      return realExecFile(command, args, opts, callback);
    });
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });

    assert.equal(await snapshotDescendantPids(child.pid), null, "failed process table query must return null, not []");

    let released = 0;
    const state = {
      proc: child, initialized: true, pending: new Map(),
      budgetTicket: { release() { released++; } },
    };
    const result = await closeAcpClient(state);
    assert.equal(result.exited, true, JSON.stringify(result));
    assert.equal(result.verified, false, JSON.stringify(result));
    assert.equal(result.descendantsUnknown, true, JSON.stringify(result));
    assert.equal(released, 0, "unknown descendants after root exit must never release the budget slot");
    assert.equal(alive(grandchild), true, "detached grandchild is still running and was not falsely verified gone");
    const retry = await safeKill(child);
    assert.equal(retry.verified, false, JSON.stringify(retry));
    assert.equal(retry.descendantsUnknown, true, JSON.stringify(retry));
  });
}

test("parseTaskkillPids reads localized taskkill output and drops the root", () => {
  const zh = "成功: 已终止 PID 4242 (属于 PID 1000 子进程)的进程。\r\n成功: 已终止 PID 1000 (属于 PID 9 子进程)的进程。";
  assert.deepEqual(parseTaskkillPids(zh, [1000, 9]), [4242]);
  const en = "SUCCESS: The process with PID 77 (child process of PID 5) has been terminated.";
  assert.deepEqual(parseTaskkillPids(en, [5]), [77]);
  assert.deepEqual(parseTaskkillPids("", [1]), []);
});

// --- daemon/job-ack.mjs: race-free Job enrollment gate -----------------------------------------

test("job ACK gate: absent env starts immediately, JOB_READY releases, EOF aborts", async () => {
  assert.deepEqual(await waitForJobAck(new PassThrough(), { env: {} }), { waited: false, managed: false });

  const env = { ASTAND_WAIT_JOB_ACK: "1" };
  const ready = new PassThrough();
  const pending = waitForJobAck(ready, { env, timeoutMs: 2_000 });
  assert.equal(env.ASTAND_WAIT_JOB_ACK, undefined, "descendants must never inherit the gate");
  ready.write("JOB_");
  ready.write("READY\n");
  assert.deepEqual(await pending, { waited: true, managed: true, line: "JOB_READY" });

  const unmanaged = new PassThrough();
  const fallback = waitForJobAck(unmanaged, { env: { ASTAND_WAIT_JOB_ACK: "1" }, timeoutMs: 2_000 });
  unmanaged.write("JOB_UNMANAGED\n");
  assert.equal((await fallback).managed, false);

  const closed = new PassThrough();
  const gone = waitForJobAck(closed, { env: { ASTAND_WAIT_JOB_ACK: "1" }, timeoutMs: 2_000 });
  closed.end();
  assert.equal((await gone).eof, true);

  const silent = await waitForJobAck(new PassThrough(), { env: { ASTAND_WAIT_JOB_ACK: "1" }, timeoutMs: 20 });
  assert.equal(silent.timedOut, true);
});

// --- upgrade-manager.mjs: shutdown drain ------------------------------------------------------

function upgradeTarget(engineId) {
  return {
    engineId, name: engineId, source: "npm", packageName: `@example/${engineId}`,
    currentVersion: "1.0.0", targetVersion: "2.0.0", allowScripts: [],
  };
}

function hangingChild() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.pid = 0;
  return proc;
}

function drainManager({ killTree }) {
  const spawned = [];
  const manager = createCliUpgradeManager({
    resolveTargets: async ({ engineIds }) => ({ ok: true, items: engineIds.map(upgradeTarget) }),
    spawnUpgrade: (_args, item) => {
      const proc = hangingChild();
      spawned.push({ engineId: item.engineId, proc });
      return proc;
    },
    probeVersion: async () => "2.0.0",
    killTree,
    npmMajorProbe: () => 0,
    timeoutMs: 30_000,
    killTimeoutMs: 1_000,
  });
  return { manager, spawned };
}

test("shutdown cancels queued items, stops the running tree and refuses new work", { timeout: 10_000 }, async (t) => {
  t.after(() => clearEngineUpgradeLocks());
  const killed = [];
  const { manager, spawned } = drainManager({
    killTree: async (proc) => {
      killed.push(proc);
      setImmediate(() => proc.emit("close", null, "SIGKILL"));
      return { signaled: true, exited: true, verified: true };
    },
  });
  assert.equal((await manager.start({ engineIds: ["alpha", "beta", "gamma"] })).ok, true);
  await waitFor(() => spawned.length === 1, "first upgrade to spawn");

  const result = await manager.shutdown(3_000);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.timedOut, false);
  assert.equal(killed.length, 1, "only the running upgrade tree needs killing");
  assert.equal(spawned.length, 1, "queued items must never spawn after shutdown");
  const statuses = Object.fromEntries(result.snapshot.items.map((item) => [item.engineId, item.status]));
  assert.deepEqual(statuses, { alpha: "cancelled", beta: "cancelled", gamma: "cancelled" });
  assert.equal(result.snapshot.active, false);

  const refused = await manager.start({ engineIds: ["delta"] });
  assert.equal(refused.ok, false);
  assert.equal(refused.closing, true);
  assert.equal(manager.isClosing(), true);
});

test("shutdown is bounded and reports an unverifiable upgrade tree honestly", { timeout: 10_000 }, async (t) => {
  t.after(() => clearEngineUpgradeLocks());
  const { manager, spawned } = drainManager({ killTree: () => new Promise(() => {}) });
  assert.equal((await manager.start({ engineIds: ["stuck"] })).ok, true);
  await waitFor(() => spawned.length === 1, "stuck upgrade to spawn");
  const started = Date.now();
  const result = await manager.shutdown(150);
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 2_000, `shutdown overran its bound: ${Date.now() - started} ms`);
});

test("registered managers are drained together by the daemon shutdown hook", { timeout: 10_000 }, async (t) => {
  t.after(() => clearEngineUpgradeLocks());
  const { manager, spawned } = drainManager({
    killTree: async (proc) => {
      setImmediate(() => proc.emit("close", null, "SIGKILL"));
      return { signaled: true, exited: true, verified: true };
    },
  });
  registerCliUpgradeManager(manager);
  assert.equal((await manager.start({ engineIds: ["hooked"] })).ok, true);
  await waitFor(() => spawned.length === 1, "hooked upgrade to spawn");
  const drained = await shutdownCliUpgradeManagers(3_000);
  assert.ok(drained.drained >= 1);
  assert.equal(manager.isClosing(), true);
  assert.equal(manager.getSnapshot().items[0].status, "cancelled");
});

// --- paths.mjs: npm .cmd shim unwrapping ------------------------------------------------------

const STANDARD_SHIM = [
  "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\demo cli\\bin\\run.js" %*',
  "",
].join("\r\n");

function shimFixture(t) {
  // CJK, spaces and `&` in every path component the launcher touches.
  const root = path.join(tempDir(t, "astand 项目文件 & "), "agent relay & 工具");
  const entryDir = path.join(root, "node_modules", "demo cli", "bin");
  fs.mkdirSync(entryDir, { recursive: true });
  const entry = path.join(entryDir, "run.js");
  fs.writeFileSync(entry, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  const write = (name, body) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, body);
    return file;
  };
  return { root, entry, write };
}

test("standard npm shims parse; custom or non-node wrappers are left alone", () => {
  assert.deepEqual(parseNpmCmdShim(STANDARD_SHIM), { nodeArgs: [], target: "node_modules\\demo cli\\bin\\run.js" });
  const legacy = STANDARD_SHIM.replace(
    /endLocal & goto[^\r\n]*/,
    '"%_prog%" --max-old-space-size=4096 "%dp0%\\node_modules\\demo cli\\bin\\run.js" %*\r\nENDLOCAL\r\nEXIT /b %errorlevel%',
  );
  assert.deepEqual(parseNpmCmdShim(legacy).nodeArgs, ["--max-old-space-size=4096"]);
  // Custom env logic, a native target, a second command, or a missing node fallback: not a shim.
  assert.equal(parseNpmCmdShim(STANDARD_SHIM.replace("CALL :find_dp0", "CALL :find_dp0\r\nSET FOO=bar")), null);
  assert.equal(parseNpmCmdShim('@ECHO off\r\n"%dp0%\\node_modules\\x\\amp.exe"   %*\r\n'), null);
  assert.equal(parseNpmCmdShim(STANDARD_SHIM.replace("run.js", "run.exe")), null);
  assert.equal(parseNpmCmdShim(STANDARD_SHIM.replace('  SET "_prog=node"\r\n', "")), null);
  assert.equal(parseNpmCmdShim(STANDARD_SHIM + 'calc.exe & "%_prog%" "%dp0%\\x.js" %*\r\n'), null);
});

test("unwrapNpmCmdShim resolves node + entry under CJK, space and & paths", (t) => {
  const { root, entry, write } = shimFixture(t);
  const shim = write("demo.cmd", STANDARD_SHIM);
  const direct = unwrapNpmCmdShim(shim, { resolveNode: () => process.execPath });
  assert.deepEqual(direct, { command: process.execPath, prefixArgs: [entry], shim });

  const custom = write("custom.cmd", STANDARD_SHIM.replace("SETLOCAL", "SETLOCAL\r\nSET NODE_OPTIONS=--inspect"));
  assert.equal(unwrapNpmCmdShim(custom, { resolveNode: () => process.execPath }), null);
  const missing = write("missing.cmd", STANDARD_SHIM.replace("run.js", "gone.js"));
  assert.equal(unwrapNpmCmdShim(missing, { resolveNode: () => process.execPath }), null);
  assert.equal(unwrapNpmCmdShim(path.join(root, "absent.cmd")), null);
  assert.equal(unwrapNpmCmdShim("relative.cmd"), null);
});

if (isWin) {
  test("launchForShell spawns a standard shim without cmd.exe and keeps & / spaces intact", { timeout: 20_000 }, (t) => {
    const { write } = shimFixture(t);
    const shim = write("demo.cmd", STANDARD_SHIM);
    const args = ["a & b", "中文 参数", 'q"uote'];
    const launched = launchForShell(shim, args, true);
    assert.notEqual(path.basename(launched.command).toLowerCase(), "cmd.exe");
    assert.equal(launched.windowsVerbatimArguments, false);
    assert.equal(launched.shim, shim);
    const out = execFileSync(launched.command, launched.args, { encoding: "utf8", timeout: 10_000, windowsHide: true });
    assert.deepEqual(JSON.parse(out), args);

    const custom = write("custom.cmd", STANDARD_SHIM.replace("SETLOCAL", "SETLOCAL\r\nSET FOO=bar"));
    const kept = launchForShell(custom, ["x"], true);
    assert.match(path.basename(kept.command).toLowerCase(), /^cmd(\.exe)?$/);
    assert.equal(kept.windowsVerbatimArguments, true);
  });
}
