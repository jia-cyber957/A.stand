// Slice 1 regression: resumeJobId must never let an old checkpoint sandbox override an
// explicit sandbox tightening (or bypass the current global Hephaestus full-access grant).
// Verifies the full chain: orchestrator.ask through dispatch and ask-turn to ensureCodexThread,
// Codex `thread/resume` params, and the persisted job snapshot sandbox.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { findExtensibleCliDef } from "../src/core/cli-registry.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { ensureCodexThread } from "../src/engines/codex/thread.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";

let nextThreadSeq = 1;

function tempDir(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-resume-sbx-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function makeHarness(t, { allowFullAccess = true } = {}) {
  const root = tempDir(t);
  const cwd = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const store = new RelayStore(dataDir);
  store.updateTopSettings({ enabled: true, allowHephaestusFullAccess: allowFullAccess });
  const orchestrator = new RelayOrchestrator(store, new TelemetryLogger(dataDir));
  t.after(async () => { await orchestrator.shutdown(); });

  const codex = orchestrator.engines.codex;
  codex.latestRateLimits = null;
  codex.readRateLimits = async () => null;
  codex.ensureConnected = async () => {};

  const resumeRequests = [];
  const turnOptions = [];
  codex.runTurn = async (options) => {
    turnOptions.push(options);
    const threadInfo = await ensureCodexThread(codex, {
      request: async (method, params) => {
        if (method === "thread/resume") {
          resumeRequests.push(params);
          return { thread: { id: params.threadId } };
        }
        if (method === "thread/start") {
          const id = `019ac47e-7c1d-7b31-9f0e-${String(nextThreadSeq++).padStart(12, "0")}`;
          return { thread: { id } };
        }
        throw new Error(`Unexpected Codex request in test: ${method}`);
      },
    }, {
      cwd: options.cwd,
      role: options.role,
      modelName: options.model?.modelName || "",
      existingSessionId: options.existingSessionId,
      sandbox: options.sandbox,
      requireResume: options.requireResume,
    });
    options.onSessionReady?.(threadInfo.sessionId);
    return {
      sessionId: threadInfo.sessionId,
      text: "fixture done",
      resolvedModel: "fixture-codex",
      elapsedMs: 2,
      usage: { cacheReported: false },
    };
  };

  return { root, cwd, dataDir, store, orchestrator, codex, resumeRequests, turnOptions };
}

async function seedCheckpoint(harness, { sandbox, omitSandboxField = false, worktree = false } = {}) {
  const first = await harness.orchestrator.ask({
    cwd: harness.cwd,
    role: "hephaestus",
    prompt: "original turn",
    ...(sandbox ? { sandbox } : {}),
    waitSec: 0,
  });
  assert.equal(first.status, "started", first.text);
  const done = await harness.orchestrator.poll(first.jobId, { waitSec: 10 });
  assert.equal(done.status, "completed", done.text);

  const statusPath = path.join(harness.dataDir, "jobs", `${first.jobId}.status.json`);
  const snap = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  if (omitSandboxField) delete snap.sandbox;
  if (worktree) {
    snap.worktree = {
      jobId: first.jobId,
      repoRoot: harness.cwd,
      worktreeRoot: path.join(harness.root, "checkpoint-worktree-not-present"),
      effectiveCwd: harness.cwd,
      branch: `astand/${first.jobId}`,
    };
  }
  const checkpoint = {
    ...snap,
    status: "interrupted",
    hostInterrupted: true,
    error: "Host/MCP exited while job was running",
    finishedAt: Date.now(),
    updatedAt: Date.now(),
    pid: 0x7ffffffe,
  };
  delete checkpoint.stopReason;
  fs.writeFileSync(statusPath, JSON.stringify(checkpoint, null, 2), "utf8");
  return checkpoint;
}

async function runResume(harness, checkpoint, sandbox, { allowFullAccess } = {}) {
  if (allowFullAccess !== undefined) {
    harness.store.updateTopSettings({ allowHephaestusFullAccess: allowFullAccess });
  }
  // A host-interrupted resume starts against a fresh Codex app-server process: no thread is
  // preloaded in memory, so ensureCodexThread must issue `thread/resume` on the wire.
  harness.codex.loadedThreads.clear();
  harness.codex.threadSandboxes.clear();
  const beforeResumeCount = harness.resumeRequests.length;
  const res = await harness.orchestrator.ask({
    cwd: checkpoint.cwd,
    role: "hephaestus",
    resumeJobId: checkpoint.jobId,
    prompt: "resume with tightened sandbox",
    ...(sandbox !== undefined ? { sandbox } : {}),
    waitSec: 10,
  });
  assert.equal(res.status, "completed", res.text);
  assert.equal(harness.resumeRequests.length, beforeResumeCount + 1, "must resume Codex thread via thread/resume");
  const resumeParams = harness.resumeRequests.at(-1);
  const liveJob = harness.orchestrator.jobs.get(res.jobId);
  const persisted = JSON.parse(fs.readFileSync(
    path.join(harness.dataDir, "jobs", `${res.jobId}.status.json`), "utf8",
  ));
  return { res, resumeParams, liveJob, persisted, engineSandbox: harness.turnOptions.at(-1).sandbox };
}

test("resumeJobId: explicit workspace-write overrides checkpoint danger-full-access", { timeout: 15_000 }, async (t) => {
  const harness = await makeHarness(t, { allowFullAccess: true });
  const checkpoint = await seedCheckpoint(harness, { sandbox: "danger-full-access" });
  assert.equal(checkpoint.sandbox, "danger-full-access");

  const out = await runResume(harness, checkpoint, "workspace-write");
  assert.equal(out.resumeParams.sandbox, "workspace-write");
  assert.equal(out.engineSandbox, "workspace-write");
  assert.equal(out.liveJob.sandbox, "workspace-write");
  assert.equal(out.persisted.sandbox, "workspace-write");
});

test("resumeJobId: explicit read-only overrides danger-full-access and takes no writer lock", { timeout: 15_000 }, async (t) => {
  const harness = await makeHarness(t, { allowFullAccess: true });
  const checkpoint = await seedCheckpoint(harness, { sandbox: "danger-full-access", worktree: true });
  assert.equal(checkpoint.sandbox, "danger-full-access");

  const out = await runResume(harness, checkpoint, "read-only");
  assert.equal(out.resumeParams.sandbox, "read-only");
  assert.equal(out.engineSandbox, "read-only");
  assert.equal(out.liveJob.sandbox, "read-only");
  assert.equal(out.persisted.sandbox, "read-only");
  assert.equal(harness.orchestrator.activeWriters.size, 0, "read-only resume must not open workspace write locks");
  assert.equal(fs.existsSync(path.join(harness.root, "checkpoint-worktree-not-present")), false,
    "read-only resume must not rebuild or touch the checkpoint worktree");
});

test("resumeJobId: omitted sandbox inherits checkpoint capped by current global authorization", { timeout: 15_000 }, async (t) => {
  const allowed = await makeHarness(t, { allowFullAccess: true });
  const fullCheckpoint = await seedCheckpoint(allowed, { sandbox: "danger-full-access" });
  const inherited = await runResume(allowed, fullCheckpoint, undefined);
  assert.equal(inherited.resumeParams.sandbox, "danger-full-access");
  assert.equal(inherited.persisted.sandbox, "danger-full-access");

  // Another privileged checkpoint, but global full-access opt-in has been revoked before resume.
  const revokedCheckpoint = await seedCheckpoint(allowed, { sandbox: "danger-full-access" });
  const revoked = await runResume(allowed, revokedCheckpoint, undefined, { allowFullAccess: false });
  assert.equal(revoked.resumeParams.sandbox, "workspace-write");
  assert.equal(revoked.engineSandbox, "workspace-write");
  assert.equal(revoked.persisted.sandbox, "workspace-write");

  // Omitted checkpoint.sandbox defaults to workspace-write, never widened to full access.
  const fallback = await makeHarness(t, { allowFullAccess: true });
  const bareCheckpoint = await seedCheckpoint(fallback, { omitSandboxField: true });
  const bareOut = await runResume(fallback, bareCheckpoint, undefined);
  assert.equal(bareOut.resumeParams.sandbox, "workspace-write");
});

test("resumeJobId: explicit wider sandbox cannot relax a stricter checkpoint", { timeout: 15_000 }, async (t) => {
  for (const checkpointSandbox of ["workspace-write", "read-only"]) {
    const harness = await makeHarness(t, { allowFullAccess: true });
    const checkpoint = await seedCheckpoint(harness, { sandbox: checkpointSandbox });
    const out = await runResume(harness, checkpoint, "danger-full-access");
    assert.equal(out.resumeParams.sandbox, checkpointSandbox,
      `checkpoint ${checkpointSandbox} must not be widened by explicit danger-full-access`);
    assert.equal(out.engineSandbox, checkpointSandbox);
    assert.equal(out.persisted.sandbox, checkpointSandbox);
  }

  // Also when global full-access is off, explicit danger-full-access stays at workspace-write.
  const capped = await makeHarness(t, { allowFullAccess: false });
  const fullCheckpoint = await seedCheckpoint(capped, { sandbox: "workspace-write" });
  const out = await runResume(capped, fullCheckpoint, "danger-full-access", { allowFullAccess: false });
  assert.equal(out.resumeParams.sandbox, "workspace-write");
});

// Grok's ACP descriptor has no enforced read-only mode. The adapter also has no
// guaranteed way to clear an earlier permissionMode=bypassPermissions on load.
async function seedGrokCheckpoint(t, sandbox) {
  const harness = await makeHarness(t);
  const { store, orchestrator, turnOptions } = harness;
  store.updateTopSettings({ roles: { hephaestus: { queue: ["cli:grok:fixture"] } } });
  const grok = new UniversalAcpEngine(findExtensibleCliDef("grok", []));
  orchestrator.engines.grok = grok;
  grok.runTurn = async (options) => {
    turnOptions.push(options);
    const sessionId = options.existingSessionId || "fixture-grok-session";
    options.onSessionReady?.(sessionId);
    return { sessionId, text: "fixture done", resolvedModel: "fixture-grok", elapsedMs: 2, usage: { cacheReported: false } };
  };
  const checkpoint = await seedCheckpoint(harness, { sandbox });
  assert.equal(checkpoint.engine, "grok");
  assert.equal(checkpoint.sandbox, sandbox);
  const resume = {
    cwd: checkpoint.cwd, role: checkpoint.role, resumeJobId: checkpoint.jobId,
    prompt: "continue interrupted work", waitSec: 10, idempotencyKey: "resume-grok",
  };
  return { ...harness, checkpoint, resume };
}

for (const [reason, original, target] of [
  ["explicit read-only", "workspace-write", "read-only"],
  ["revoked global full access", "danger-full-access", "workspace-write"],
  ["revocation during final strategy check", "danger-full-access", "workspace-write"],
]) {
  test(`resumeJobId: reject unsupported downgrade before dispatch (${reason})`, { timeout: 15_000 }, async (t) => {
    const { store, orchestrator, turnOptions, dataDir, checkpoint, resume } = await seedGrokCheckpoint(t, original);
    if (target === "read-only") resume.sandbox = target;
    else if (reason === "revocation during final strategy check") {
      resume.strategyVersion = 1;
      resume.checkStrategy = async (launch) => {
        if (!launch) return;
        store.updateTopSettings({ allowHephaestusFullAccess: false });
        return launch();
      };
    } else store.updateTopSettings({ allowHephaestusFullAccess: false });

    const jobsDir = path.join(dataDir, "jobs");
    const statusPath = path.join(jobsDir, `${checkpoint.jobId}.status.json`);
    const before = fs.readFileSync(statusPath, "utf8");
    const files = fs.readdirSync(jobsDir).sort();
    const result = await orchestrator.ask(resume);
    assert.equal(result.blocked, true, result.text);
    assert.equal(result.status, "unsafe_resume");
    for (const detail of ["[RESUME_SANDBOX_UNSUPPORTED]", "grok", original, target]) {
      assert.ok(result.text.includes(detail), result.text);
    }
    assert.equal(turnOptions.length, 1, "only the original turn should have run");
    assert.deepEqual([...orchestrator.jobs.keys()], [checkpoint.jobId]);
    assert.equal(orchestrator.pendingAdmissions.size, 0);
    assert.equal(orchestrator.pendingBucketAdmissions.size, 0);
    assert.equal(orchestrator.idempotencyJobs.size, 0);
    assert.equal(orchestrator.activeWriters.size, 0);
    assert.deepEqual(fs.readdirSync(jobsDir).sort(), files);
    assert.equal(fs.readFileSync(statusPath, "utf8"), before);
  });
}

test("resumeJobId: unchanged sandbox can resume on an engine without downgrade support", { timeout: 15_000 }, async (t) => {
  const { orchestrator, turnOptions, checkpoint, resume } = await seedGrokCheckpoint(t, "workspace-write");
  const result = await orchestrator.ask({ ...resume, sandbox: "workspace-write" });
  assert.equal(result.status, "completed", result.text);
  assert.equal(turnOptions.length, 2);
  assert.equal(turnOptions[1].existingSessionId, checkpoint.sessionId);
  assert.equal(turnOptions[1].requireResume, true);
  assert.equal(turnOptions[1].sandbox, checkpoint.sandbox);
});

test("non-resume sandbox rules remain unchanged", { timeout: 15_000 }, async (t) => {
  const harness = await makeHarness(t, { allowFullAccess: false });
  const ro = await harness.orchestrator.ask({ cwd: harness.cwd, role: "hephaestus", sandbox: "read-only", prompt: "ro", waitSec: 10 });
  assert.equal(ro.status, "completed", ro.text);
  assert.equal(harness.turnOptions.at(-1).sandbox, "read-only");

  const full = await harness.orchestrator.ask({ cwd: harness.cwd, role: "hephaestus", sandbox: "danger-full-access", prompt: "full", waitSec: 10 });
  assert.equal(full.status, "completed", full.text);
  assert.equal(harness.turnOptions.at(-1).sandbox, "workspace-write");

  harness.store.updateTopSettings({ allowHephaestusFullAccess: true });
  const fullAllowed = await harness.orchestrator.ask({ cwd: harness.cwd, role: "hephaestus", sandbox: "danger-full-access", prompt: "full2", waitSec: 10 });
  assert.equal(fullAllowed.status, "completed", fullAllowed.text);
  assert.equal(harness.turnOptions.at(-1).sandbox, "danger-full-access");
});
