// Pool A #45 item 1: component-level contract for continuing an existing engine session.
// Pure helpers only — no engine, no git, no model launch.
// Run: node --test --test-concurrency=1 --test-timeout=30000 scripts/test-45-resume-contract.mjs
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  resumeTurnPlan,
  sessionBindingFailure,
  sessionBindingIssue,
  sessionResumeFailure,
  shouldRequireResume,
  shouldReuseSession,
} from "../src/core/orchestrator/session-binding.mjs";
import { finalizeJobWorktree, isWorktreeUsable, rebuildJobWorktree } from "../src/core/worktree.mjs";
import { turnDiagnostic } from "../src/core/model-cooldown.mjs";

// Real adapters return non-empty engine ids (Codex thread ids are UUIDv7).
const CHECKPOINT_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c44";
const FRESH_ID = "019ac47e-7c1d-7b31-9f0e-5d7b0f2a9c45";
const CWD = path.resolve("fixture-worktree");
const SESSION = { sessionId: CHECKPOINT_ID, cwd: CWD, engine: "codex", modelId: "cli-codex-default" };

const plan = (overrides = {}) => resumeTurnPlan({
  boundCheckout: true, cleanRequestedSid: CHECKPOINT_ID, checkpoint: null,
  existing: SESSION, effectiveCwd: CWD, engineId: "codex", modelId: "cli-codex-default",
  ...overrides,
});

test("a bound checkout continuation is a strict resume of the same session id", () => {
  const resumed = plan();
  assert.equal(resumed.issue, "");
  assert.equal(resumed.existingSessionId, CHECKPOINT_ID, "the exact checkpoint session is continued");
  assert.equal(resumed.requireResume, true, "adapters must fail closed instead of opening a new session");
  assert.equal(resumed.firstTurn, false);
});

test("a resumeJobId checkpoint keeps its strict contract on a bound checkout", () => {
  const resumed = plan({ checkpoint: { jobId: "job_fixture_45" } });
  assert.equal(resumed.requireResume, true);
  assert.equal(resumed.existingSessionId, CHECKPOINT_ID);
});

test("a checkpoint restart stays strict even without a worktree record", () => {
  const resumed = plan({ boundCheckout: false, checkpoint: { jobId: "job_fixture_45" } });
  assert.equal(resumed.issue, "");
  assert.equal(resumed.requireResume, true, "resumeJobId always requires a real resume");
  assert.equal(resumed.existingSessionId, CHECKPOINT_ID);
});

test("dispatch and ask-turn share one plan, so a mismatch never reaches the adapter", () => {
  // The same helper is used by the pre-launch gate and the turn entry; a refused plan carries no
  // session id and no requireResume flag, so no adapter can open a replacement session.
  const refused = plan({ existing: { ...SESSION, modelId: "cli-codex-other" } });
  assert.equal(refused.issue, "session_model_mismatch");
  assert.deepEqual(Object.keys(refused), ["issue"]);
});

test("a real adapter returning the same id is accepted, a missing one is not invented", () => {
  assert.equal(shouldReuseSession({
    cleanRequestedSid: CHECKPOINT_ID, existing: SESSION, effectiveCwd: CWD, engineId: "codex", modelId: "cli-codex-default",
  }), true);
  // The plan never fabricates a session id when the caller asked for a fresh turn.
  const fresh = plan({ cleanRequestedSid: "", boundCheckout: false, existing: null });
  assert.equal(fresh.issue, "");
  assert.equal(fresh.existingSessionId, null, "a fresh entry must not claim an engine session");
  assert.equal(fresh.requireResume, false, "a fresh entry keeps the permissive contract");
  assert.equal(fresh.firstTurn, true);
});

test("a bound checkout that no longer matches cwd, engine or model fails before the model", () => {
  for (const [overrides, issue] of [
    [{ effectiveCwd: path.join(CWD, "other-subdir") }, "session_cwd_mismatch"],
    [{ effectiveCwd: path.resolve(CWD, "..", "outside") }, "session_cwd_mismatch"],
    [{ engineId: "claude-code" }, "session_engine_mismatch"],
    [{ modelId: "cli-codex-other" }, "session_model_mismatch"],
  ]) {
    const result = plan(overrides);
    assert.equal(result.issue, issue, `unexpected issue for ${JSON.stringify(overrides)}`);
    assert.equal(result.existingSessionId, undefined, "a refused binding never produces a session plan");
    assert.equal(result.requireResume, undefined, "a refused binding never reaches the adapter");
  }
});

test("the mismatch reason is a readable refusal and never names the session id", () => {
  const issue = sessionBindingIssue({
    boundCheckout: true, cleanRequestedSid: CHECKPOINT_ID, existing: SESSION,
    effectiveCwd: path.join(CWD, "elsewhere"), engineId: "codex", modelId: "cli-codex-default",
  });
  assert.equal(issue, "session_cwd_mismatch");
  const err = sessionBindingFailure(issue, "job_fixture_45");
  assert.equal(err.sessionResumeFailed, true);
  assert.match(err.message, /^\[SESSION_BINDING_MISMATCH\]/);
  assert.match(err.message, /No model turn was started/);
  assert.equal(err.message.includes(CHECKPOINT_ID), false);
});

test("non-worktree and fresh entry keep the pre-existing permissive behaviour", () => {
  assert.equal(shouldRequireResume({ boundCheckout: false, cleanRequestedSid: CHECKPOINT_ID, checkpoint: null }), false,
    "a non-worktree continuation keeps its existing contract");
  assert.equal(shouldRequireResume({ boundCheckout: true, cleanRequestedSid: "", checkpoint: null }), false,
    "a fresh entry is never forced into a strict resume");
  assert.equal(shouldRequireResume({ boundCheckout: true, cleanRequestedSid: CHECKPOINT_ID, checkpoint: null }), true);
});

test("a failed resume is a readable failure redacted at the diagnostic exit", () => {
  const err = sessionResumeFailure({ expected: CHECKPOINT_ID, actual: "", jobId: "job_fixture_45" });
  assert.equal(err.sessionResumeFailed, true);
  assert.match(err.message, /^Restart could not resume session /);
  assert.match(err.message, /job_fixture_45/);
  assert.match(err.message, /checkpoint is preserved/);
  assert.equal(err.expectedSessionId, CHECKPOINT_ID);
  assert.match(err.message, /did not return the original session/);
  // The one diagnostic exit that surfaces to callers redacts the opaque id.
  const diagnostic = turnDiagnostic(err);
  assert.equal(diagnostic.includes(CHECKPOINT_ID), false, "the surfaced diagnostic must not echo the session id");
  assert.match(diagnostic, /could not resume session \[redacted\]/);
});

test("a soft steer keeps its own label and reports the foreign upstream session", () => {
  const err = sessionResumeFailure({ expected: CHECKPOINT_ID, actual: FRESH_ID, jobId: "job_fixture_45", label: "Soft steer" });
  assert.match(err.message, /^Soft steer could not resume session /);
  assert.match(err.message, /reported a different upstream session/);
  assert.equal(err.actualSessionId, FRESH_ID);
  assert.equal(turnDiagnostic(err).includes(FRESH_ID), false);
});

test("a record without a live Git identity is never treated as usable or cleanable", () => {
  const missing = path.resolve("fixture-missing-checkout");
  assert.equal(isWorktreeUsable({}), false);
  assert.equal(isWorktreeUsable({ worktreeRoot: missing, repoRoot: missing, branch: "astand/job_fixture_45" }), false);
  const retained = finalizeJobWorktree({});
  assert.equal(retained.kept, true);
  assert.equal(retained.pruned, false);
  assert.equal(retained.reason, "identity_mismatch");
  const refused = rebuildJobWorktree({
    dataDir: path.resolve("fixture-data"), repoRoot: path.resolve("fixture-repo"),
    worktreeRoot: missing, branch: "not-this-job", jobId: "job_fixture_45",
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not belong to this job/);
});

test("a fresh session id from a real-shaped adapter is never adopted as the continuation", () => {
  // The continuation plan targets CHECKPOINT_ID; an adapter returning FRESH_ID is a mismatch that
  // ask-turn converts into a resume failure (the foreign id is never recorded as the session).
  assert.notEqual(FRESH_ID, CHECKPOINT_ID);
  const resumed = plan();
  assert.equal(resumed.existingSessionId, CHECKPOINT_ID);
  const err = sessionResumeFailure({ expected: CHECKPOINT_ID, actual: FRESH_ID, jobId: "job_fixture_45" });
  assert.match(err.message, /reported a different upstream session/);
  assert.equal(err.message.includes(FRESH_ID), false);
});