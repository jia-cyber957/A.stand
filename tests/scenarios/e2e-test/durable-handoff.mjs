/**
 * Scenario: the durable handoff / scoped recovery.
 *
 * An interrupted job must be recoverable only inside its own scope, the
 * continuation must run in the recorded dedicated checkout and must fail
 * closed, and the durable receipt must survive a daemon restart.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { RelayOrchestrator, selectRoleModels, summarizeJobPerf } from "../../../src/core/orchestrator.mjs";
import { RelayStore } from "../../../src/core/store.mjs";
import { TelemetryLogger } from "../../../src/core/telemetry.mjs";
import { createJobWorktree } from "../../../src/core/worktree.mjs";
import { git, gitCommit } from "../../fixtures/git.mjs";
import { createTempDir, removeTempDir } from "../../fixtures/temp-dirs.mjs";
import { writeStatusFile } from "./job-files.mjs";

export async function runDurableHandoff() {
  const dir = createTempDir("ar-e2e-handoff-");
  const repo = path.join(dir, "source");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "fixture\n");
  git(repo, "add", "tracked.txt");
  gitCommit(repo, "Handoff fixture base", { name: "Handoff Fixture" });
  // #45: the durable handoff fixture must use a REAL dedicated checkout whose branch and jobId
  // follow the shipped contract (`astand/<jobId>`), so the continuation goes through the genuine
  // usable/bound path instead of a fake directory that could only be rebuilt from a bogus branch.
  const worktreeRecord = createJobWorktree({
    repoRoot: fs.realpathSync(repo), dataDir: dir, jobId: "job_interrupted_fixture",
  });
  const worktree = worktreeRecord.effectiveCwd;
  const now = Date.now();
  // A real adapter (Codex thread ids are UUIDv7) never returns an empty session id.
  const checkpointSession = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c61";
  const interrupted = {
    jobId: "job_interrupted_fixture", role: "hephaestus", slot: "default", status: "running",
    engine: "codex", modelId: "cli-codex-default", sessionId: checkpointSession,
    title: "Continue original work", cwd: worktree, originalCwd: repo, conversationId: "fixture-conversation",
    startedAt: now - 80_000, updatedAt: now - 70_000, pid: 0x7ffffffe,
    worktree: { ...worktreeRecord },
  };
  writeStatusFile(dir, interrupted);
  writeStatusFile(dir, { ...interrupted, jobId: "job_stopped_fixture", status: "interrupted", error: "Stopped by user" });
  writeStatusFile(dir, { ...interrupted, jobId: "job_other_fixture", conversationId: "another-conversation" });
  writeStatusFile(dir, { ...interrupted, jobId: "job_alive_fixture", pid: process.pid });
  const store = new RelayStore(dir);
  store.settings.enabled = true;
  store.saveSettings();
  const relay = new RelayOrchestrator(store, new TelemetryLogger(dir));
  try {
    await testRecovery();
  } finally {
    await relay.shutdown();
    removeTempDir(dir);
  }
  console.log("Scoped recovery, exact worktree continuation, and durable receipt PASSED.");

  async function testRecovery() {
    relay.engines.codex.readRateLimits = async () => null;
    let resumedTurns = 0;
    relay.engines.codex.runTurn = async ({ existingSessionId, requireResume, cwd, onSessionReady }) => {
      resumedTurns++;
      assert.equal(existingSessionId, checkpointSession, "the continuation must name the checkpoint session");
      assert.equal(cwd, worktree, "the continuation must run in the recorded dedicated checkout");
      // Strict resume: adapters that see `false` open a new thread instead of continuing.
      assert.equal(requireResume, true, "a bound worktree continuation must fail closed");
      onSessionReady(existingSessionId);
      return { sessionId: existingSessionId, reused: true, resolvedModel: "fixture", text: "Finished original work",
        usage: { cacheReported: false }, elapsedMs: 1 };
    };
    const scope = { cwd: repo, conversationId: "fixture-conversation" };
    const recover = await relay.sessionAction({ action: "recover", ...scope });
    assert.deepEqual(new Set(recover.jobIds), new Set([interrupted.jobId, "job_alive_fixture"]));
    assert.equal(recover.recovered.find((row) => row.jobId === interrupted.jobId)?.resumable, true);
    assert.equal(recover.recovered.find((row) => row.jobId === "job_alive_fixture")?.status, "running");
    assert.equal((await relay.sessionAction({ action: "recover", cwd: repo })).status, "scope_required");
    assert.equal((await relay.sessionAction({ action: "recover", jobId: interrupted.jobId, ...scope, conversationId: "elsewhere" })).status, "not_found");
    assert.equal((await relay.sessionAction({ action: "ack", jobId: interrupted.jobId })).ok, false);
    const args = { cwd: repo, role: "hephaestus", prompt: "Continue the original task", waitSec: 5 };
    assert.equal((await relay.ask({ ...args, resumeJobId: "job_stopped_fixture" })).status, "unsafe_resume");
    const resumed = await relay.ask({ ...args, resumeJobId: interrupted.jobId });
    assert.match(resumed.text, /Finished original work/);
    assert.equal(resumedTurns, 1, "the checkpoint must be continued exactly once");
    assert.equal((await relay.ask({ ...args, resumeJobId: interrupted.jobId })).status, "unsafe_resume");
    const recoveredResult = await relay.sessionAction({ action: "recover", ...scope });
    assert.equal(recoveredResult.recovered.find((row) => row.jobId === resumed.jobId)?.resultUnread, true);

    const restart = new RelayOrchestrator(new RelayStore(dir), new TelemetryLogger(dir));
    try {
      const output = await restart.poll(resumed.jobId);
      assert.match(output.text, /Finished original work/);
      assert.equal((await restart.sessionAction({ action: "ack", jobId: resumed.jobId })).duplicate, false);
      assert.equal((await restart.sessionAction({ action: "ack", jobId: resumed.jobId })).duplicate, true);
      const done = await restart.sessionAction({ action: "recover", jobId: resumed.jobId });
      assert.equal(done.recovered[0].resultUnread, false);
      assert.equal(done.recovered[0].userAccepted, false);
    } finally {
      await restart.shutdown();
    }

    const queue = [{ id: "codex", engine: "codex" }, { id: "flash", engine: "deepseek-harness" }];
    assert.deepEqual(selectRoleModels({ queue, selectionMode: "smart", requestedModelId: "flash" }).models, [queue[1]]);
    assert.deepEqual(selectRoleModels({ queue }).models, queue);
    assert.deepEqual(selectRoleModels({ queue, requestedModelId: "flash" }).models, [queue[1]]);
    assert.ok(selectRoleModels({ queue, selectionMode: "smart", requestedModelId: "unlisted" }).error);
    assert.deepEqual(selectRoleModels({ queue, selectionMode: "smart", requestedModelId: "codex", resumeRecord: { modelId: "flash", engine: "deepseek-harness" } }).models, [queue[1]]);

    // Per-job local performance telemetry (job-perf.jsonl) must record timing & effort fields.
    const perfRows = relay.telemetry.readJobPerf(10);
    const resumedPerf = perfRows.find((row) => row.jobId === resumed.jobId);
    assert.ok(resumedPerf, "Expected resumed job to append a job-perf.jsonl row");
    assert.equal(resumedPerf.status, "completed");
    assert.equal(resumedPerf.role, "hephaestus");
    assert.equal(resumedPerf.requestedEffort, "medium");
    assert.ok(Number.isFinite(resumedPerf.elapsedMs));
    const synth = summarizeJobPerf({
      jobId: "job_perf_synth",
      role: "hephaestus",
      slot: "default",
      title: "Timing test",
      engine: "deepseek-harness",
      modelId: "dsh:x",
      resolvedModel: "deepseek-v4",
      selectionMode: "smart",
      requestedEffort: "high",
      appliedEffort: "max",
      status: "completed",
      startedAt: 1000,
      finishedAt: 9000,
      firstActivityAt: 1800,
      firstToolAt: 2500,
      firstEditAt: 4500,
      activities: [
        { kind: "thought", durationSec: 2.5 },
        { kind: "cmd", durationSec: 3.0, exitCode: 0 },
        { kind: "cmd", durationSec: 1.5, exitCode: 1 },
        { kind: "read" },
        { kind: "edit" },
      ],
    });
    assert.equal(synth.elapsedMs, 8000);
    assert.equal(synth.firstActivityMs, 800);
    assert.equal(synth.firstToolMs, 1500);
    assert.equal(synth.firstEditMs, 3500);
    assert.equal(synth.cmdCount, 2);
    assert.equal(synth.failedCmdCount, 1);
    assert.equal(synth.cmdDurationMs, 4500);
    assert.equal(synth.thoughtDurationMs, 2500);
    assert.equal(synth.readSearchCount, 1);
    assert.equal(synth.editWriteCount, 1);
    assert.equal(synth.requestedEffort, "high");
    assert.equal(synth.appliedEffort, "max");
  }
}
