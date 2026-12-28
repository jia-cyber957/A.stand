/**
 * Job status-file fixtures for the E2E suite.
 *
 * The daemon writes an atomic `<dataDir>/jobs/<jobId>.status.json` snapshot for
 * every tracked job; the doorbell (`wait-job.mjs`) and the crash-recovery
 * scenarios both read and forge those snapshots.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { trackChild, untrackChild } from "../../fixtures/daemon.mjs";
import { WAIT_JOB_BUNDLE } from "../../fixtures/paths.mjs";

/** Write a job status snapshot (creating `<dataDir>/jobs` when needed). */
export function writeStatusFile(dataDir, snap) {
  const dir = path.join(dataDir, "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${snap.jobId}.status.json`), JSON.stringify(snap, null, 2), "utf8");
}

/** Read one job status snapshot back. */
export function readStatusFile(dataDir, jobId) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${jobId}.status.json`), "utf8"));
}

/**
 * Run the doorbell with a hard wall-clock guard so a logic bug can never hang
 * the suite. The child is registered in the shared child registry, so the
 * suite teardown always reaps it.
 */
export function runWaitJob(dataDir, args, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [WAIT_JOB_BUNDLE, "--data-dir", dataDir, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackChild(child);
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const killer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    // On Windows a killed child settles without a signal, so a timeout is reported explicitly.
    child.on("close", (code) => {
      clearTimeout(killer);
      untrackChild(child);
      resolve({ code, out, timedOut: Date.now() - started >= timeoutMs });
    });
  });
}
