import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { ClaudeCodeEngine } from "../src/engines/claude-code.mjs";
import { createAskTurnMethods } from "../src/core/orchestrator/ask-turn.mjs";

const SID = "fixture-session";
const PARTIAL = "First step done; the rest was not verified.";
const assistant = (text = PARTIAL) => ({
  type: "assistant", session_id: SID, message: { content: [{ type: "text", text }] },
});
const result = (text) => ({ type: "result", subtype: "success", session_id: SID, result: text });
const incomplete = { frames: [assistant()], code: 7, stderr: "synthetic CLI stop" };
const childScript = `
const fixture = JSON.parse(process.argv[1]);
process.stdin.resume();
process.stdin.on("end", () => {
  for (const frame of fixture.frames) console.log(JSON.stringify(frame));
  if (fixture.stderr) console.error(fixture.stderr);
  process.exitCode = fixture.code;
});
`;

function isolatedChild(t, ...fixtures) {
  const envKeys = ["PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  const savedEnv = envKeys.map((key) => [key, process.env[key]]);
  for (const key of envKeys) delete process.env[key];
  const fakeBinary = path.resolve(process.platform === "win32" ? "fixture-claude.exe" : "fixture-claude");
  // No PATH lookup or real Claude binary is allowed. Only the local Node executable is launched.
  t.mock.method(childProcess, "execFileSync", (command, args) => {
    assert.equal(command, process.platform === "win32" ? "where.exe" : "which");
    assert.deepEqual(args, ["claude"]);
    return fakeBinary;
  });
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    assert.equal(command, fakeBinary);
    assert.ok(args.includes("stream-json"));
    const fixture = fixtures.shift();
    assert.ok(fixture, "unexpected extra CLI launch");
    const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};
    return spawn(process.execPath, ["--input-type=module", "-e", childScript, JSON.stringify(fixture)], {
      ...options, env, timeout: 3000,
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(fixtures.length, 0);
  });
}

async function runTurn({ onOutput } = {}) {
  const adapter = new ClaudeCodeEngine();
  const calls = [], activity = [], accountFailures = [], usage = [];
  const job = { status: "running", activities: activity, waiters: [] };
  const ops = {
    getEngine: () => ({ runTurn: (options) => { calls.push(options); return adapter.runTurn(options); } }),
    roleTurn1Rules: () => "",
    onSessionReady: (current, sid, expected) => {
      if (expected && sid !== expected) return false;
      current.sessionId = sid;
    },
    recordActivity: (current, event) => {
      activity.push(event);
      if (event.type === "output") onOutput?.(current);
    },
    trimOutputIfHuge: (value) => value,
    outputPath: () => "fixture-output.txt",
    markJobTerminal: (current, status, error) => Object.assign(current, { status, error }),
  };
  const relay = {
    activeWriters: new Map(),
    store: {
      getRoleConfig: () => ({ queue: [] }),
      getActiveCooldown: () => null,
      setSessionById() {},
    },
    modelCooldowns: {
      beginTurn: () => () => {},
      recordFailure: (_model, kind) => { accountFailures.push(kind); return kind; },
    },
    telemetry: { record: (item) => usage.push(item) },
    formatTelemetryFooter: () => "[fixture telemetry]",
  };
  await createAskTurnMethods(() => ops).runAskTurn.call(relay, {
    job, jobId: "fixture-job", role: "oracle", model: {
      id: "cli:claude-code:fixture", engine: "claude-code", mode: "api", name: "Fixture Claude",
    },
    prompt: "Synthetic test only", effectiveCwd: process.cwd(), roleCfg: {},
    effectiveSandbox: "read-only", worktreeHint: "", cleanSlot: "default",
  });
  assert.equal(adapter.activeProcs.size, 0);
  return { job, calls, activity, accountFailures, usage };
}

const time = { timeout: 8000 };

test("assistant text followed by nonzero exit without a result fails but keeps partial context", time, async (t) => {
  isolatedChild(t, incomplete);
  const { job, activity, usage } = await runTurn();
  assert.equal(job.status, "failed");
  assert.match(job.error, /claude exited \(7\).*synthetic CLI stop/);
  assert.equal(job.result, undefined);
  assert.ok(job.finalText.includes(PARTIAL), "terminal output must retain the partial text");
  assert.ok(activity.some((event) => event.kind === "output" && event.detail === PARTIAL));
  assert.deepEqual(usage, []);
});

test("nonzero without text still fails and preserves rate limit classification", time, async (t) => {
  isolatedChild(t, { frames: [], code: 1, stderr: "rate limit reached" });
  const { job, accountFailures } = await runTurn();
  assert.equal(job.status, "failed");
  assert.match(job.error, /claude exited \(1\).*rate limit reached/);
  assert.equal(job.result, undefined);
  assert.ok(!job.finalText);
  assert.deepEqual(accountFailures, ["rate_limit"]);
});

test("zero exit with result completes with the authoritative result text", time, async (t) => {
  isolatedChild(t, { frames: [assistant(), result("Completed fixture")], code: 0 });
  const { job, usage } = await runTurn();
  assert.equal(job.status, "completed");
  assert.match(job.result.text, /^Completed fixture/);
  assert.ok(!job.result.text.includes(PARTIAL));
  assert.equal(usage.length, 1);
});

test("zero exit without result keeps legacy assistant-text completion", time, async (t) => {
  isolatedChild(t, { frames: [assistant()], code: 0 });
  const { job } = await runTurn();
  assert.equal(job.status, "completed");
  assert.ok(job.result.text.startsWith(PARTIAL));
});

test("manual cancellation is interrupted, not failed or completed", time, async (t) => {
  isolatedChild(t, incomplete);
  const { job, accountFailures, usage } = await runTurn({
    onOutput: (current) => { current.interruptRequested = true; },
  });
  assert.equal(job.status, "interrupted");
  assert.equal(job.result, undefined);
  assert.deepEqual(accountFailures, []);
  assert.deepEqual(usage, []);
});

test("a confirmed soft steer resumes the same session and carries partial context", time, async (t) => {
  isolatedChild(t, incomplete, { frames: [result("Corrected fixture")], code: 0 });
  const { job, calls, accountFailures } = await runTurn({
    onOutput: (current) => {
      current.softSteer = {
        cancellation: Promise.resolve({ cancelled: true }),
        sessionId: SID,
        message: "Continue with corrected scope",
      };
    },
  });
  assert.equal(job.status, "completed");
  assert.match(job.result.text, /^Corrected fixture/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].existingSessionId, SID);
  assert.equal(calls[1].requireResume, true);
  assert.ok(calls[1].prompt.includes("Continue with corrected scope"));
  assert.ok(calls[1].prompt.includes(PARTIAL));
  assert.deepEqual(accountFailures, []);
});
