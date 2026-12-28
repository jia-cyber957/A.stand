import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createActivityView } from "../src/desktop-ui/pages/activity/activity-view.js";

const WAIT_JOB = fileURLToPath(new URL("./wait-job.mjs", import.meta.url));
const results = [];
const watchdog = setTimeout(() => {
  console.error("FAIL  watchdog: regression test exceeded 20000ms");
  process.exit(1);
}, 20_000);

async function test(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push(false);
    console.error(`FAIL  ${name}: ${err?.stack || err}`);
  }
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const snapshotPath = (dir, jobId) => path.join(dir, "jobs", `${jobId}.status.json`);

function writeSnapshot(dir, snap) {
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.writeFileSync(snapshotPath(dir, snap.jobId), JSON.stringify(snap, null, 2));
}

function runWaiter(dir, jobIds, timeoutSec) {
  const args = [WAIT_JOB, "--data-dir", dir, "--stall-sec", "600", "--timeout-sec", String(timeoutSec), ...jobIds];
  const res = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 4_000 });
  assert.equal(res.error, undefined, `wait-job failed to spawn: ${res.error}`);
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

function baseSnap(dir, jobId, status, extra = {}) {
  return {
    jobId, role: "oracle", slot: "default", title: `Job ${jobId}`, status, pid: process.pid,
    startedAt: Date.now() - 5_000, lastActivityAt: Date.now(), elapsedSec: 5,
    sessionId: `session-${jobId}`, lastSummary: "working", managedSilence: true,
    logPath: path.join(dir, "jobs", `${jobId}.log`), ...extra,
  };
}

async function testOrchestratorManualStop() {
  const dir = tempDir("stop-status-orch-");
  const open = () => new RelayOrchestrator(new RelayStore(dir), new TelemetryLogger(dir));
  const snapshot = (id) => JSON.parse(fs.readFileSync(snapshotPath(dir, id), "utf8"));
  let child, engineExit, jobId, requestedSession, runningSnap;
  const sessionId = "manual-stop-session";
  try {
    const orchestrator = open();
    orchestrator.store.updateTopSettings({ enabled: true });
    orchestrator.engines.codex = {
      readRateLimits: async () => null,
      async runTurn({ onSessionReady }) {
        child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", timeout: 5_000 });
        engineExit = once(child, "exit");
        onSessionReady(sessionId);
        await engineExit;
        return { text: "Engine process exited", usage: { cacheReported: false } };
      },
      async interruptTurn(sid) {
        requestedSession = sid;
        runningSnap = snapshot(jobId);
        child.kill();
      },
    };
    const started = await orchestrator.ask({ role: "oracle", cwd: dir, prompt: "Manual stop regression", waitSec: 0 });
    assert.equal(started.status, "started");
    jobId = started.jobId;
    assert.equal(started.sessionId, sessionId);
    assert.equal(orchestrator.jobs.get(jobId).status, "running");
    const pendingPoll = orchestrator.poll(jobId, { waitSec: 5 });
    assert.equal((await orchestrator.stopJob(jobId)).ok, true);
    assert.equal(requestedSession, sessionId);
    assert.equal(child.killed, true);
    assert.deepEqual(await engineExit, [null, "SIGTERM"]);
    assert.equal((await pendingPoll).stopReason, "manual_stop");
    assert.equal(orchestrator.jobs.get(jobId).stopReason, "manual_stop");
    assert.equal(runningSnap.status, "running");
    assert.equal(snapshot(jobId).status, "interrupted");
    for (const snap of [runningSnap, snapshot(jobId)]) {
      assert.equal(snap.stopReason, "manual_stop");
      assert.equal(snap.error, "Stopped manually");
      assert.notEqual(snap.error, "Host/MCP exited while job was running");
    }
    const pollStopped = async (orch, id) => {
      const polled = await orch.poll(id, { waitSec: 0 });
      assert.equal(polled.status, "interrupted");
      assert.equal(polled.stopReason, "manual_stop");
      assert.match(polled.text, /\[STOPPED\].*Stopped manually/);
      assert.doesNotMatch(polled.text, /Host\/MCP exited while job was running/);
    };
    await pollStopped(orchestrator, jobId);
    orchestrator.jobs.delete(jobId);
    await pollStopped(orchestrator, jobId);

    const orphan = { ...runningSnap, pid: 0x7fffffff };
    writeSnapshot(dir, { ...orphan, jobId: "job_pending_stop" });
    writeSnapshot(dir, { ...orphan, jobId: "job_legacy_stop", stopReason: undefined, error: "", interruptRequested: true });
    writeSnapshot(dir, { ...orphan, jobId: "job_crashed", stopReason: undefined, error: "" });
    const restarted = open();
    restarted.engines.codex.readRateLimits = async () => null;
    assert.deepEqual((await restarted.sessionAction({ action: "status" })).interruptedJobs.map((j) => j.jobId), ["job_crashed"]);
    for (const id of [jobId, "job_pending_stop", "job_legacy_stop"]) {
      assert.equal(snapshot(id).error, "Stopped manually");
      assert.equal(snapshot(id).stopReason, "manual_stop");
      await pollStopped(restarted, id);
      const { recovered: [row] } = await restarted.sessionAction({ action: "recover", jobId: id });
      assert.equal(row.resumable, false);
      assert.equal(row.stopReason, "manual_stop");
      assert.equal(row.error, "Stopped manually");
    }
    restarted.jobs.delete("job_crashed");
    const crash = await restarted.poll("job_crashed", { waitSec: 0 });
    assert.equal(crash.status, "interrupted");
    assert.match(crash.text, /\[INTERRUPTED\].*Host\/MCP exited while job was running/);
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await engineExit?.catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testWaitJobManualStopSummary() {
  const dir = tempDir("stop-status-wait-");
  try {
    writeSnapshot(dir, baseSnap(dir, "job_stop_reason", "interrupted", { stopReason: "manual_stop", error: "" }));
    writeSnapshot(dir, baseSnap(dir, "job_interrupt_flag", "interrupted", { interruptRequested: true, error: "" }));
    writeSnapshot(dir, baseSnap(dir, "job_error_text", "interrupted", { error: "Stopped manually" }));
    writeSnapshot(dir, baseSnap(dir, "job_host_exit", "interrupted", { error: "" }));
    writeSnapshot(dir, baseSnap(dir, "job_pending_stop", "running", { pid: 0x7fffffff, stopReason: "manual_stop" }));
    for (const id of ["job_stop_reason", "job_pending_stop"]) {
      const single = runWaiter(dir, [id], 1);
      assert.equal(single.status, 1, single.stderr);
      assert.ok(single.stdout.includes(`[INTERRUPTED] ${id} `));
      assert.match(single.stdout, /reason=manual stop requested/);
    }
    const run = runWaiter(dir, ["job_stop_reason", "job_interrupt_flag", "job_error_text", "job_host_exit"], 0);
    assert.equal(run.status, 1, run.stderr);
    const blocks = run.stdout.split(/(?=\[INTERRUPTED\])/);
    const blockFor = (id) => blocks.find((b) => b.includes(`[INTERRUPTED] ${id} `)) || "";
    for (const id of ["job_stop_reason", "job_interrupt_flag", "job_error_text"]) {
      assert.match(blockFor(id), /reason=manual stop requested/, `${id}: ${run.stdout}`);
    }
    // #50: alive pid + no error + no stopReason is NOT a host exit — it is unknown, honestly labelled.
    assert.match(blockFor("job_host_exit"), /reason=interrupted \(no error recorded\)/, run.stdout);
    assert.doesNotMatch(blockFor("job_host_exit"), /host\/MCP exited while running/, run.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testWaitJobGroupedTimeoutKeepsRunning() {
  const dir = tempDir("stop-status-group-");
  try {
    writeSnapshot(dir, baseSnap(dir, "job_done", "completed", { elapsedSec: 3 }));
    writeSnapshot(dir, baseSnap(dir, "job_still_running", "running", { elapsedSec: 8 }));
    const run = runWaiter(dir, ["job_done", "job_still_running"], 1);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /\[COMPLETED\] job_done /);
    assert.match(run.stdout, /\[RUNNING\] job_still_running /);
    assert.match(run.stdout, /sessionId=session-job_still_running · last=working · log=/);
    assert.doesNotMatch(run.stdout, /\[INTERRUPTED\] job_still_running/);
    assert.match(run.stdout, /\[TIMEOUT\] still running after 1s/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testActivityViewRefreshesTerminalDetail() {
  const job = { jobId: "job_view", status: "running", role: "oracle", title: "View job", elapsedSec: 1 };
  const state = { activeJobs: [job], recentJobs: [], interruptedJobs: [] };
  let fetches = 0;
  let fetchDetail = async () => ({ ok: true, job: { ...job, activities: [] } });
  const view = createActivityView({
    esc: (v) => String(v ?? ""), api: async () => (fetches++, fetchDetail()),
    iconSvg: () => "", clientIconSvg: () => "", engineIconSvg: () => "", engineLabel: (id) => id,
    normalizeClientIconKey: (id) => id, scheduleRender: () => {}, showToast: () => {}, showError: () => {},
    copyText: async () => {}, isEn: () => false, getState: () => state, findClient: () => null,
    roleName: (role) => role, statusTag: (status) => ({ cls: `tag-${status}`, label: status }),
    fmtElapsedSec: (s) => `${s}s`, fmtDuration: (s) => `${s}s`, fmtRelative: () => "", fmtPct: (v) => `${v}%`, refreshState: () => {},
  });
  view.selectJob(job.jobId);
  await new Promise(setImmediate);
  assert.equal(fetches, 1);
  assert.match(view.renderPage(), /data-action="stop-job"/);
  assert.match(view.renderPage(), /class="act-steer-bar"/);

  let failDetail;
  fetchDetail = () => new Promise((_, reject) => { failDetail = reject; });
  state.activeJobs = [];
  state.recentJobs = [{ ...job, status: "interrupted", stopReason: "manual_stop", error: "Stopped manually" }];
  const assertStopped = () => {
    const html = view.renderPage();
    assert.doesNotMatch(html, /data-action="stop-job"|class="act-steer-bar"/);
    assert.match(html, /<span class="tag tag-interrupted">已手动停止<\/span>/);
  };
  assertStopped();
  view.onStateUpdated();
  view.onStateUpdated();
  assert.equal(fetches, 2, "terminal status drift must trigger one detail refresh");
  failDetail(new Error("Transient detail request failure"));
  await new Promise(setImmediate);
  view.onStateUpdated();
  view.onStateUpdated();
  assert.equal(fetches, 2, "SSE must not repeat a failed terminal detail refresh");
  assertStopped();
}

async function testOrchestratorUpstreamCancelled() {
  const dir = tempDir("upstream-cancelled-orch-");
  const orchestrator = new RelayOrchestrator(new RelayStore(dir), new TelemetryLogger(dir));
  const snapshot = (id) => JSON.parse(fs.readFileSync(snapshotPath(dir, id), "utf8"));
  let mode = "upstream";
  try {
    orchestrator.store.updateTopSettings({ enabled: true });
    orchestrator.engines.codex = {
      readRateLimits: async () => null,
      async runTurn({ onSessionReady }) {
        if (mode === "upstream") {
          onSessionReady("sess-upstream-50");
          return {
            sessionId: "sess-upstream-50", text: "", interrupted: true, upstreamCancelled: true,
            stopReason: "upstream_cancelled_exit_plan",
            interruptReason: "[codex] Upstream CLI cancelled after ExitPlanMode was blocked in read-only mode",
            usage: { cacheReported: false },
          };
        }
        onSessionReady("sess-complete-50");
        return {
          sessionId: "sess-complete-50", text: "completed hello", resolvedModel: "fake-model",
          appliedEffort: "medium", reused: false, resumedFromDisk: false, elapsedMs: 1,
          usage: { cacheReported: false, totalInputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1, hitRate: null, contextPct: null },
          usageProvenance: { scope: "turn", skipReason: "cache-not-reported" },
        };
      },
    };
    const started = await orchestrator.ask({ role: "oracle", cwd: dir, prompt: "Upstream cancelled regression", waitSec: 0 });
    assert.equal(started.status, "started");
    const polled = await orchestrator.poll(started.jobId, { waitSec: 5 });
    assert.equal(polled.status, "interrupted");
    const snap = snapshot(started.jobId);
    assert.equal(snap.status, "interrupted");
    assert.ok(snap.error && snap.error.includes("ExitPlanMode"), `snapshot error must be recorded: ${snap.error}`);
    assert.equal(snap.stopReason, "upstream_cancelled_exit_plan");
    assert.equal(snap.outputPath, "", "interrupted-without-output must not fabricate an outputPath");
    assert.equal(fs.existsSync(path.join(dir, "outputs", `${started.jobId}.txt`)), false);

    mode = "complete";
    const doneStarted = await orchestrator.ask({ role: "oracle", cwd: dir, prompt: "Completed regression", waitSec: 0 });
    const donePolled = await orchestrator.poll(doneStarted.jobId, { waitSec: 5 });
    assert.equal(donePolled.status, "completed");
    const doneSnap = snapshot(doneStarted.jobId);
    const expectedOut = path.join(dir, "outputs", `${doneStarted.jobId}.txt`);
    assert.equal(doneSnap.outputPath, expectedOut);
    assert.equal(fs.existsSync(expectedOut), true);
    assert.match(fs.readFileSync(expectedOut, "utf8"), /completed hello/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testWaitJobUpstreamCancelledSummary() {
  const dir = tempDir("upstream-cancelled-wait-");
  try {
    writeSnapshot(dir, baseSnap(dir, "job_upstream_err", "interrupted", {
      stopReason: "upstream_cancelled_exit_plan", outputPath: "",
      error: "[codebuddy] Upstream CLI cancelled after ExitPlanMode was blocked in read-only mode",
    }));
    writeSnapshot(dir, baseSnap(dir, "job_upstream_only", "interrupted", {
      stopReason: "upstream_cancelled", error: null, outputPath: "",
    }));
    writeSnapshot(dir, baseSnap(dir, "job_upstream_plain", "interrupted", {
      stopReason: "cancelled", error: null, outputPath: "",
    }));
    writeSnapshot(dir, baseSnap(dir, "job_dead_pid", "interrupted", { pid: 0x7fffffff, error: "" }));
    writeSnapshot(dir, baseSnap(dir, "job_host_exit_reason", "interrupted", { stopReason: "host_exit", error: "" }));
    const run = runWaiter(dir, ["job_upstream_err", "job_upstream_only", "job_upstream_plain", "job_dead_pid", "job_host_exit_reason"], 0);
    assert.equal(run.status, 1, run.stderr);
    const blocks = run.stdout.split(/(?=\[(?:INTERRUPTED|ERROR|COMPLETED)\])/);
    const blockFor = (id) => blocks.find((b) => b.includes(`[INTERRUPTED] ${id} `)) || "";
    assert.match(blockFor("job_upstream_err"), /Upstream CLI cancelled after ExitPlanMode/, run.stdout);
    assert.doesNotMatch(blockFor("job_upstream_err"), /host\/MCP exited while running/, run.stdout);
    assert.match(blockFor("job_upstream_only"), /reason=upstream CLI cancelled \(upstream_cancelled\)/, run.stdout);
    assert.doesNotMatch(blockFor("job_upstream_only"), /host\/MCP exited while running/, run.stdout);
    assert.match(blockFor("job_upstream_plain"), /reason=upstream CLI cancelled \(cancelled\)/, run.stdout);
    assert.match(blockFor("job_dead_pid"), /reason=host\/MCP exited while running/, run.stdout);
    assert.match(blockFor("job_host_exit_reason"), /reason=host\/MCP exited while running/, run.stdout);
    // Empty outputPath must never be printed as a fabricated output=... suffix on interrupted/error lines.
    assert.doesNotMatch(blockFor("job_upstream_only"), /output=/, run.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

await test("orchestrator manual stop, restart recovery and disk poll", testOrchestratorManualStop);
await test("wait-job manual stop vs host-exit reasons", testWaitJobManualStopSummary);
await test("wait-job grouped timeout keeps running jobs as RUNNING", testWaitJobGroupedTimeoutKeepsRunning);
await test("orchestrator upstream-cancelled records error/stopReason and no fake outputPath; completed keeps real outputPath", testOrchestratorUpstreamCancelled);
await test("wait-job upstream-cancelled vs real host-exit vs dead-pid reasons", testWaitJobUpstreamCancelledSummary);
await test("activity-view applies terminal summary and deduplicates failed detail fetch", testActivityViewRefreshesTerminalDetail);
clearTimeout(watchdog);
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
