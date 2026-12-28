/**
 * Scenario: the supervised daemon must drain its state on shutdown.
 *
 * When the supervisor closes stdin the daemon removes its `daemon.json` and
 * exits 0; when an engine refuses to shut down it must exit non-zero instead
 * of pretending the shutdown succeeded.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";

const DAEMON_ENTRY = "src/daemon/index.mjs";

test("owned daemon drains and removes its state when the supervisor closes stdin", { timeout: 10_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-daemon-drain-"));
  const child = spawn(process.execPath, [
    DAEMON_ENTRY, "--print-ready", "--port", "0", "--data-dir", dir,
  ], {
    env: { ...process.env, ASTAND_DESKTOP_SUPERVISED: "1", ASTAND_INSTALL_KIND: "portable-zip" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const exited = once(child, "close", { signal: AbortSignal.timeout(9_000) });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited.catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let ready;
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!line.startsWith("ASTAND_DAEMON_READY ")) continue;
    ready = JSON.parse(line.slice("ASTAND_DAEMON_READY ".length));
    break;
  }
  assert.ok(ready?.port > 0, stderr);
  assert.ok(fs.existsSync(path.join(dir, "daemon.json")));
  child.stdin.end();
  assert.deepEqual(await exited, [0, null], stderr);
  assert.equal(fs.existsSync(path.join(dir, "daemon.json")), false);
});

for (const failure of ["return { verified: false }", 'throw new Error("shutdown rejected")']) {
  test(`owned daemon exits nonzero when engine shutdown reports: ${failure}`, { timeout: 10_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-daemon-failed-drain-"));
    const child = spawn(process.execPath, [
      "--input-type=module", "--eval",
      `import { CodexEngine } from "./src/engines/codex.mjs";
       import { main } from "./src/daemon/index.mjs";
       CodexEngine.prototype.shutdown = async () => { ${failure}; };
       await main();`,
      "--", "daemon", "--print-ready", "--port", "0", "--data-dir", dir,
    ], {
      env: { ...process.env, ASTAND_DESKTOP_SUPERVISED: "1", ASTAND_INSTALL_KIND: "portable-zip" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const exited = once(child, "close", { signal: AbortSignal.timeout(9_000) });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited.catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    });
    let ready = false;
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (line.startsWith("ASTAND_DAEMON_READY ")) {
        ready = true;
        break;
      }
    }
    assert.ok(ready, stderr);
    child.stdin.end();
    assert.deepEqual(await exited, [1, null], stderr);
    assert.equal(fs.existsSync(path.join(dir, "daemon.json")), false);
  });
}
