/**
 * Checks the real bundled daemon's path that native quit uses. No desktop HWND,
 * provider commands, user home, or live daemon port is used.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const script = path.join(repo, "dist", "daemon.mjs");
const prefix = ".astand-native-quit-";

function within(task, ms, description) {
  let timer;
  return Promise.race([task, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(description)), ms);
  })]).finally(() => clearTimeout(timer));
}

function start(root, dataDir, port, owned) {
  const home = path.join(root, "home");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|systemdrive|windir|comspec|pathext)$/i.test(key)));
  Object.assign(env, {
    PATH: path.dirname(process.execPath),
    HOME: home, USERPROFILE: home,
    TEMP: root, TMP: root, TMPDIR: root,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    ASTAND_DESKTOP_SUPERVISED: "1", ASTAND_DISABLE_AUTO_QUOTA: "1",
    ASTAND_WAIT_JOB_ACK: "1",
  });
  const child = spawn(process.execPath, [script, "--data-dir", dataDir, "--port", String(port), "--print-ready"], {
    cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const exit = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: "spawn failed" }));
  });
  owned.push({ child, exit });
  const lineReader = createInterface({ input: child.stdout });
  const ready = new Promise((resolve) => {
    lineReader.on("line", (line) => {
      if (!line.startsWith("ASTAND_DAEMON_READY ")) return;
      try { resolve(JSON.parse(line.slice("ASTAND_DAEMON_READY ".length))); }
      catch { resolve(null); }
    });
  });
  child.stdin.on("error", () => {});
  child.stdin.write("JOB_READY\n");
  return { child, exit, ready: within(Promise.race([ready, exit.then(() => null)]), 8_000, "daemon not ready") };
}

test("bundled daemon EOF drains only the owned server and permits immediate restart on the same port", {timeout: 35_000}, async () => {
  assert.ok(fs.existsSync(script), "build dist/daemon.mjs first");
  const root = fs.mkdtempSync(path.join(repo, prefix));
  const dataDir = path.join(root, "data");
  const processes = [];
  try {
    const owner = start(root, dataDir, 0, processes);
    const first = await owner.ready;
    assert.ok(first?.pid === owner.child.pid && first.host === "127.0.0.1" && first.port > 0 && !first.reused);

    // A process reporting reuse owns no actual listener. Its exit must leave the current owner alive.
    const reuse = start(root, dataDir, first.port, processes);
    const reused = await reuse.ready;
    assert.ok(reused?.reused);
    assert.equal(reused.pid, first.pid);
    assert.equal((await within(reuse.exit, 4_000, "reused helper did not exit")).code, 0);
    const url = "http://127.0.0.1:" + first.port + "/api/health";
    assert.equal((await fetch(url, {signal: AbortSignal.timeout(3_000)})).status, 200);

    owner.child.stdin.end();
    assert.equal((await within(owner.exit, 12_000, "owned server did not drain after private stdin EOF")).code, 0);
    assert.equal(fs.existsSync(path.join(dataDir, "daemon.json")), false);
    await assert.rejects(fetch(url, {signal: AbortSignal.timeout(2_000)}));

    const reopened = start(root, dataDir, first.port, processes);
    const next = await reopened.ready;
    assert.ok(next?.pid === reopened.child.pid && !next.reused);
    assert.equal(next.port, first.port);
    assert.equal((await fetch(url, {signal: AbortSignal.timeout(3_000)})).status, 200);
    reopened.child.stdin.end();
    assert.equal((await within(reopened.exit, 10_000, "reopened server did not drain")).code, 0);
  } finally {
    await Promise.all(processes.map(async ({child, exit}) => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await within(exit, 3_000, "isolated native fixture still alive");
    }));
    const target = fs.realpathSync(root);
    if (path.dirname(target) === fs.realpathSync(repo) && path.basename(target).startsWith(prefix)) {
      fs.rmSync(target, {recursive: true, force: true});
    }
  }
});
