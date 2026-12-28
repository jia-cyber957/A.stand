/**
 * Milestone 1 (v2 standalone daemon) end-to-end verification — thin runner.
 *
 * The scenarios live under `tests/scenarios/e2e-v2-daemon/`; this entry point
 * only boots the resident daemon, runs the scenarios in order and owns the
 * process lifecycle (overall timeout, child cleanup, temp-dir removal).
 *
 * Every step has its own hard timeout; the whole script is bounded by
 * OVERALL_TIMEOUT_MS. All servers use ephemeral ports (port: 0) and all child
 * processes are killed in finally.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupChildren, standaloneTestEnv, startDaemon } from "../tests/fixtures/daemon.mjs";
import { BRIDGE_BUNDLE, DAEMON_BUNDLE } from "../tests/fixtures/paths.mjs";
import { printScenarioSummary } from "../tests/fixtures/suite-runner.mjs";
import { runV2DaemonSuite, V2_OVERALL_TIMEOUT_MS } from "../tests/scenarios/e2e-v2-daemon/index.mjs";

const STEP_TIMEOUT_MS = 15_000;
const OVERALL_TIMEOUT_MS = V2_OVERALL_TIMEOUT_MS;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "astand-v2-e2e-"));

async function main() {
  assert.ok(fs.existsSync(DAEMON_BUNDLE), "dist/daemon.mjs missing — run npm run build first");
  assert.ok(fs.existsSync(BRIDGE_BUNDLE), "dist/stdio-bridge.mjs missing — run npm run build first");

  const daemon = await startDaemon({
    dataDir: DATA_DIR,
    env: standaloneTestEnv(),
    readyTimeoutMs: STEP_TIMEOUT_MS,
  });
  const { results } = await runV2DaemonSuite({ dataDir: DATA_DIR, daemon });
  printScenarioSummary(results, "\nALL v2 DAEMON E2E CHECKS PASSED!");
}

const overallTimer = setTimeout(() => {
  console.error(`\nFATAL: overall timeout after ${OVERALL_TIMEOUT_MS}ms`);
  void cleanup().finally(() => process.exit(1));
}, OVERALL_TIMEOUT_MS);
overallTimer.unref?.();

async function cleanup() {
  cleanupChildren();
  fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

try {
  await main();
} catch (err) {
  console.error("\nv2 DAEMON E2E FAILED:", err?.stack || err?.message || String(err));
  process.exitCode = 1;
} finally {
  clearTimeout(overallTimer);
  await cleanup();
}
