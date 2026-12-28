/**
 * Scenario: the zero-token doorbell (`dist/wait-job.mjs`).
 *
 * The doorbell must distinguish completion, stall, a dead host process and an
 * engine error through its exit code, and it must honour the long-run
 * gatekeeper / rearm contract.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WAIT_JOB_BUNDLE } from "../../fixtures/paths.mjs";
import { createTempDir, removeTempDir } from "../../fixtures/temp-dirs.mjs";
import { runWaitJob, writeStatusFile } from "./job-files.mjs";

export async function runWaitJobScript() {
  assert.ok(fs.existsSync(WAIT_JOB_BUNDLE), "dist/wait-job.mjs missing — run npm run build first");
  const bundleText = fs.readFileSync(WAIT_JOB_BUNDLE, "utf8");
  assert.ok(bundleText.startsWith("#!/usr/bin/env node"), "dist/wait-job.mjs must keep its node shebang");
  assert.doesNotMatch(bundleText, /from\s+["']\.\//, "dist/wait-job.mjs must be self-contained with no relative imports");

  const dir = createTempDir("ar-e2e-doorbell-");
  const now = Date.now();
  try {
    writeStatusFile(dir, {
      jobId: "job_doorbell_ok",
      role: "oracle",
      slot: "default",
      title: "Doorbell completed",
      status: "completed",
      pid: process.pid,
      startedAt: now - 42_000,
      updatedAt: now,
      lastActivityAt: now,
      lastSummary: "all good",
      finishedAt: now,
      elapsedSec: 42.3,
      error: null,
      sessionId: "sid-doorbell-1",
      logPath: path.join(dir, "jobs", "job_doorbell_ok.log"),
      outputPath: path.join(dir, "outputs", "job_doorbell_ok.txt"),
    });
    const ok = await runWaitJob(dir, ["job_doorbell_ok"], { timeoutMs: 10_000 });
    assert.equal(ok.code, 0, `wait-job must exit 0 on completion, got ${ok.code}: ${ok.out}`);
    const okLines = ok.out.trim().split("\n");
    assert.equal(okLines.length, 3, `Expected a concise 3-line summary, got:\n${ok.out}`);
    assert.match(okLines[0], /^\[COMPLETED\] job_doorbell_ok \(oracle · Doorbell completed\) · 42s/);
    assert.match(okLines[1], /sessionId=sid-doorbell-1 · last=all good/);
    assert.match(okLines[2], /output=.*job_doorbell_ok\.txt/);

    writeStatusFile(dir, {
      jobId: "job_doorbell_stall",
      role: "hephaestus",
      slot: "default",
      title: "Doorbell stalled",
      status: "running",
      pid: process.pid,
      startedAt: now - 600_000,
      updatedAt: now - 300_000,
      lastActivityAt: now - 300_000,
      lastSummary: "running tests",
      sessionId: "sid-doorbell-2",
      logPath: path.join(dir, "jobs", "job_doorbell_stall.log"),
      outputPath: path.join(dir, "outputs", "job_doorbell_stall.txt"),
    });
    const stall = await runWaitJob(dir, ["--stall-sec", "180", "job_doorbell_stall"], { timeoutMs: 15_000 });
    assert.equal(stall.code, 2, `wait-job must exit 2 on stall, got ${stall.code}: ${stall.out}`);
    assert.match(stall.out, /\[STALL_ALERT\] job_doorbell_stall silent for \d+s/);
    assert.match(stall.out, /last=running tests/);
    assert.match(stall.out, /job_doorbell_stall\.log/);

    writeStatusFile(dir, {
      jobId: "job_doorbell_dead",
      role: "oracle",
      slot: "default",
      title: "Doorbell dead host",
      status: "running",
      pid: 0x7ffffffe,
      startedAt: now - 10_000,
      updatedAt: now,
      lastActivityAt: now,
      lastSummary: "half way",
      sessionId: "sid-doorbell-3",
      logPath: path.join(dir, "jobs", "job_doorbell_dead.log"),
    });
    const dead = await runWaitJob(dir, ["job_doorbell_dead"], { timeoutMs: 10_000 });
    assert.equal(dead.code, 3, `wait-job must exit 3 when the MCP pid is gone, got ${dead.code}: ${dead.out}`);
    assert.match(dead.out, /\[INTERRUPTED\] job_doorbell_dead MCP process \d+ exited/);

    writeStatusFile(dir, {
      jobId: "job_doorbell_fail",
      role: "oracle",
      slot: "default",
      title: "Doorbell failed",
      status: "failed",
      pid: process.pid,
      startedAt: now - 5_000,
      updatedAt: now,
      lastActivityAt: now,
      lastSummary: "boom",
      finishedAt: now,
      elapsedSec: 5,
      error: "engine crashed",
      sessionId: "sid-doorbell-4",
      logPath: path.join(dir, "jobs", "job_doorbell_fail.log"),
    });
    const failed = await runWaitJob(dir, ["job_doorbell_fail"], { timeoutMs: 10_000 });
    assert.equal(failed.code, 1, `wait-job must exit 1 on error, got ${failed.code}: ${failed.out}`);
    assert.match(failed.out, /\[ERROR\] job_doorbell_fail/);

    const managedId = "job_doorbell_managed";
    const managed = { jobId: managedId, status: "running", role: "oracle", title: "Working", pid: process.pid,
      managedSilence: true, startedAt: now - 90_000, lastActivityAt: now - 65_000,
      sessionId: "sid-doorbell-5", lastAction: { kind: "cmd", text: "running checks" } };
    writeStatusFile(dir, managed);
    const args = ["--stall-sec", "1", "--long-run-min", "1", "job_doorbell_ok", managedId];
    const first = await runWaitJob(dir, args, { timeoutMs: 10_000 });
    assert.equal(first.code, 5, first.out);
    assert.match(first.out, /\[LONG_RUN_CHECKIN\] job_doorbell_managed/);
    assert.match(first.out, /--rearm job_doorbell_ok job_doorbell_managed/);
    assert.match(first.out, /sid-doorbell-5.*running checks/);

    const rearmed = await runWaitJob(dir, ["--rearm", "--timeout-sec", "1", ...args], { timeoutMs: 10_000 });
    assert.doesNotMatch(rearmed.out, /LONG_RUN_CHECKIN|STALL_ALERT/, "Rearm must wait for the next interval and honor the gatekeeper");
    const checkPath = path.join(dir, "jobs", `${managedId}.checkpoint.json`);
    const checkpoint = JSON.parse(fs.readFileSync(checkPath, "utf8"));
    assert.ok(checkpoint.longRunAnchorAt >= now);
    fs.writeFileSync(checkPath, JSON.stringify({ ...checkpoint, longRunAnchorAt: Date.now() - 90_000 }));
    const again = await runWaitJob(dir, args, { timeoutMs: 10_000 });
    assert.equal(again.code, 5);
    writeStatusFile(dir, { ...managed, stallAlert: { at: Date.now(), reason: "Waiting on tests" } });
    const raised = await runWaitJob(dir, args, { timeoutMs: 10_000 });
    assert.equal(raised.code, 2);
    assert.match(raised.out, /Waiting on tests/);
  } finally {
    removeTempDir(dir);
  }
  console.log("wait-job.mjs doorbell (exit 0 completed / 2 stall / 3 dead pid / 1 error) PASSED.");
}
