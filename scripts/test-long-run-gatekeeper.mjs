import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildLongRunContext, readLongRunDiffStat, screenLongRunCheckin, takeLongRunCheckin,
} from "../src/core/gatekeeper.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";

const TEN_MIN = 600_000;
const START = 1_800_000_000_000;
const MODEL = { mode: "api", apiKey: "fake-key", baseUrl: "https://inspector.invalid/v1/", modelName: "cheap-inspector" };
const CONTINUE = "VERDICT: CONTINUE\nREASON: Tests are progressing.";
const ALERT = "VERDICT: ALERT\nREASON: The same command is failing repeatedly.";
const WAIT_JOB = fileURLToPath(new URL("./wait-job.mjs", import.meta.url));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-long-run-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function response(content) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
}

function jobState() {
  return { status: "running", startedAt: START, lastLongRunAt: START, lastActivityAt: START, activities: [] };
}

function options(now, extra = {}) {
  return { now, intervalMs: TEN_MIN, armed: true, getModel: () => MODEL, record: () => {}, ...extra };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(t, settings = {}) {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: START });
  const dataDir = tempDir(t);
  const queue = [{ id: "test-model", engine: "deepseek-harness", mode: "api", name: "Local test provider" }];
  const store = {
    dataDir,
    settings: { enabled: true, lang: "en", inspectorEnabled: true, inspectorModelId: "inspector", maxConcurrency: 4,
      channels: [], longRunCheckinMin: 10, silentCheckinMin: 30, ...settings },
    getModelById: (id) => id === "inspector" ? MODEL : null,
    getRoleConfig: () => ({ queue }),
    getActiveCooldown: () => null,
  };
  const relay = new RelayOrchestrator(store, { record: () => {} });
  const turns = new Map();
  const interruptTurn = t.mock.fn();
  relay.engines[queue[0].engine] = {
    runTurn({ prompt }) {
      const turn = deferred();
      turns.set(prompt, turn);
      return turn.promise;
    },
    interruptTurn,
  };
  const finish = (prompt) => {
    const turn = turns.get(prompt) || [...turns.entries()].find(([k]) => k.endsWith(`\n\n${prompt}`))?.[1];
    turn.resolve({ text: "Finished naturally", usage: { cacheReported: false } });
  };
  const start = async (prompt) => {
    const cwd=fs.mkdtempSync(path.join(dataDir,"job-"));
    const launched = await relay.ask({ cwd, prompt, waitSec: settings.asyncBackgroundMode ? undefined : 0 });
    assert.equal(launched.status, "started");
    return relay.jobs.get(launched.jobId);
  };
  const screened = (job) => new Promise((resolve) => {
    const unsubscribe = relay.subscribe(({ jobId }) => {
      if (jobId !== job.jobId || !job.lastSummary.startsWith("Long-run gatekeeper")) return;
      unsubscribe();
      resolve();
    });
  });
  return { relay, start, finish, interruptTurn, screened };
}

await test("context contains three goal lines, ten action steps, error counts, and a real git stat", { timeout: 10_000 }, async (t) => {
  const cwd = tempDir(t);
  const git = (...args) => execFileSync("git", ["-c", "safe.directory=*", ...args], { cwd, timeout: 2_000, stdio: "ignore" });
  git("init", "-q");
  const file = path.join(cwd, "tracked.txt");
  fs.writeFileSync(file, "baseline\n");
  git("add", "tracked.txt");
  fs.appendFileSync(file, "private diff body\n");
  const activities = Array.from({ length: 14 }, (_, i) => ({ kind: "cmd", summary: `step-${i}`, exitCode: 0, detail: "private detail" }));
  Object.assign(activities[7], { exitCode: 128 });
  Object.assign(activities[8], { exitCode: 128, status: "error" });
  Object.assign(activities[9], { type: "cmd_err", exitCode: null, summary: "cmd (exit=-1): step-9" });
  Object.assign(activities[10], { type: "error", exitCode: null });
  activities.push({ type: "triage", summary: "stale verdict" }, { type: "thought", summary: "private reasoning" });
  const context = await buildLongRunContext({
    cwd, activities, title: "private title", sessionId: "private session", taskSummary: "flattened private goal",
    promptPreview: "First goal\r\nSecond goal\nThird goal\nprivate fourth line",
  });
  assert.match(context, /^Initial goal \(up to 3 lines\):\nFirst goal\nSecond goal\nThird goal\nRecent action steps \(10\):/);
  assert.deepEqual([...context.matchAll(/^- \[.*\].*step-(\d+)$/gm)].map((match) => +match[1]),
    [4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.match(context, /Errors in recent steps: 4; nonzero exit code counts: 128: 2, -1: 1/);
  assert.match(context, /git diff --stat:\ntracked\.txt \| 1 \+\n1 file changed, 1 insertion\(\+\)$/);
  assert.doesNotMatch(context, /private|stale verdict|step-[0-3]\b/);
});

await test("context sizes are bounded and git failure uses an unavailable marker", { timeout: 10_000 }, async (t) => {
  const cwd = tempDir(t);
  const body = "words ".repeat(1_000);
  const gitTimeout = t.mock.fn(async () => { throw new Error("git timeout with private stderr"); });
  assert.equal(await readLongRunDiffStat(cwd), "(unavailable)");
  assert.equal(await readLongRunDiffStat(cwd, gitTimeout), "(unavailable)");
  const [bin, args, execOptions] = gitTimeout.mock.calls[0].arguments;
  assert.equal(bin, "git");
  assert.deepEqual(args.slice(0, 3), ["-c", "safe.directory=*", "diff"]);
  assert.ok(args.includes("--no-ext-diff"));
  assert.ok(args.includes("--no-textconv"));
  assert.equal(execOptions.cwd, cwd);
  assert.equal(execOptions.timeout, 2_000);
  assert.equal(execOptions.shell, false);
  assert.ok(execOptions.maxBuffer > 0 && execOptions.maxBuffer <= 16_384);
  const longStat = await readLongRunDiffStat(cwd, async () => ({ stdout: `${body}\n`.repeat(20) }));
  assert.equal(longStat.length, 1_600);
  const context = await buildLongRunContext({
    promptPreview: `\n${body}\n${body}\nprivate fourth line`,
    activities: Array.from({ length: 10 }, () => ({ kind: "cmd", summary: `${body} private tail` })),
  }, async () => longStat);
  assert.ok(context.length < 4_200);
  assert.doesNotMatch(context, /private/);
});

await test("CONTINUE renews at 10 and 20 minutes, and the third trigger forces a wake at 30", { timeout: 5_000 }, async (t) => {
  const job = jobState();
  const record = t.mock.fn();
  const fetch = t.mock.method(globalThis, "fetch", async () => response(CONTINUE));
  const at = (minutes) => START + minutes * 60_000;
  assert.equal(screenLongRunCheckin(job, options(at(10) - 1)), null);
  for (const [minutes, deferrals] of [[10, 1], [20, 2]]) {
    assert.equal(await screenLongRunCheckin(job, options(at(minutes), { record })), false);
    assert.equal(takeLongRunCheckin(job, TEN_MIN, at(minutes)), null);
    assert.equal(job.lastLongRunAt, at(minutes));
    assert.equal(job.longRunDeferrals, deferrals);
    assert.equal(record.mock.calls[deferrals - 1].arguments[0].verdict, "CONTINUE");
    assert.equal(screenLongRunCheckin(job, options(at(minutes + 10) - 1)), null);
  }
  assert.equal(await screenLongRunCheckin(job, options(at(30), { record })), true);
  assert.equal(fetch.mock.callCount(), 2);
  const wake = takeLongRunCheckin(job, TEN_MIN, at(30));
  assert.equal(wake.verdict, "CAP");
  assert.match(wake.reason, /2 consecutive auto-deferrals/);
  assert.equal(job.lastLongRunAt, at(30));
  assert.equal(job.longRunDeferrals, 0);
  assert.equal(takeLongRunCheckin(job, TEN_MIN, at(30)), null);
  assert.equal(job.lastActivityAt, START);
  assert.equal(job.status, "running");
  assert.equal(await screenLongRunCheckin(job, options(at(40))), false);
  assert.equal(job.longRunDeferrals, 1);
});

await test("ALERT is immediately available and concurrent waiters share one screening", { timeout: 5_000 }, async (t) => {
  const job = jobState();
  const now = START + TEN_MIN;
  const api = deferred();
  const record = t.mock.fn();
  const fetch = t.mock.method(globalThis, "fetch", () => api.promise);
  const first = screenLongRunCheckin(job, options(now, { record }));
  const second = screenLongRunCheckin(job, options(now, { record }));
  assert.equal(first, second);
  assert.equal(takeLongRunCheckin(job, TEN_MIN, now), null);
  api.resolve(response(ALERT));
  assert.equal(await first, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(record.mock.callCount(), 1);
  const [url, request] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://inspector.invalid/v1/chat/completions");
  const body = JSON.parse(request.body);
  assert.equal(body.model, MODEL.modelName);
  assert.equal(body.tools, undefined);
  assert.deepEqual(body.messages.map(({ role }) => role), ["system", "user"]);
  assert.deepEqual(takeLongRunCheckin(job, TEN_MIN, now), {
    verdict: "ALERT", reason: "The same command is failing repeatedly.", deferrals: 0,
  });
  assert.equal(job.status, "running");
});

await test("disabled, missing, invalid verdict, and failed inspector requests all fall back", { timeout: 5_000 }, async (t) => {
  const now = START + TEN_MIN;
  const modelLookup = t.mock.fn(() => null);
  const cases = [
    [{ armed: false, getModel: modelLookup }, /^$/],
    [{ getModel: modelLookup }, /unavailable/],
    [{ getModel: () => { throw new Error("private config details"); } }, /unavailable/],
    [{}, /HTTP 503/],
    [{}, /valid verdict/],
    [{}, /valid verdict/],
    [{}, /request timed out/],
    [{}, /request failed/],
  ];
  const replies = [
    () => new Response(null, { status: 503 }),
    () => response("VERDICT: KILL\nREASON: Stop the job now."),
    () => response("VERDICT: CONTINUE\nREASON: OK.\nKILL"),
    (_url, request) => { throw request.signal.reason; },
    () => { throw new Error("private provider details"); },
  ];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    assert.equal(ms, 15_000);
    return AbortSignal.abort(new DOMException("expired", "TimeoutError"));
  });
  const fetch = t.mock.method(globalThis, "fetch", (...args) => replies.shift()(...args));
  for (const [overrides, expected] of cases) {
    const job = jobState();
    assert.equal(await screenLongRunCheckin(job, options(now, overrides)), true);
    const wake = takeLongRunCheckin(job, TEN_MIN, now);
    assert.equal(wake.verdict, "FALLBACK");
    assert.match(wake.reason, expected);
    assert.equal(job.status, "running");
  }
  assert.equal(modelLookup.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 5);
});

await test("single-job poll stays pending after CONTINUE and the engine completes normally", { timeout: 8_000 }, async (t) => {
  const { relay, start, finish, interruptTurn, screened } = fixture(t);
  const prompt = "\nCompile the project.\nRun the tests.\nFourth line is private.";
  const job = await start(prompt);
  job.lastLongRunAt = START - TEN_MIN;
  const fetch = t.mock.method(globalThis, "fetch", async () => response(CONTINUE));
  const didScreen = screened(job);
  let pollResult;
  const poll = relay.poll(job.jobId, { waitSec: 60 }).then((result) => (pollResult = result));
  t.mock.timers.tick(3_000);
  await didScreen;
  assert.equal(pollResult, undefined);
  assert.equal(job.lastLongRunAt, START + 3_000);
  assert.equal(job.lastActivityAt, START);
  assert.match(fs.readFileSync(job.logPath, "utf8"), /Long-run gatekeeper CONTINUE \(1\/2\): Tests are progressing/);
  assert.equal(fetch.mock.callCount(), 1);
  const request = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.match(request.messages[1].content, /Compile the project\.\nRun the tests\./);
  assert.doesNotMatch(request.messages[1].content, /Fourth line/);
  assert.equal(fs.existsSync(path.join(relay.store.dataDir, "jobs", `${job.jobId}.checkpoint.json`)), false);
  finish(prompt);
  assert.equal((await poll).status, "completed");
  assert.equal(interruptTurn.mock.callCount(), 0);
});

await test("async background snapshots renew twice, publish CAP, and honor the doorbell checkpoint", { timeout: 8_000 }, async (t) => {
  const { relay, start, finish, screened } = fixture(t, { asyncBackgroundMode: true });
  const prompt = "Run a long build in the background";
  const job = await start(prompt);
  const base = path.join(relay.store.dataDir, "jobs", job.jobId);
  const snapshot = () => JSON.parse(fs.readFileSync(`${base}.status.json`, "utf8"));
  assert.equal(snapshot().gatekeeperArmed, true);
  assert.equal(snapshot().lastLongRunAt, START);
  const fetch = t.mock.method(globalThis, "fetch", async () => response(CONTINUE));
  for (const deferrals of [1, 2]) {
    const didScreen = screened(job);
    t.mock.timers.tick(TEN_MIN);
    await didScreen;
    assert.equal(snapshot().lastLongRunAt, START + deferrals * TEN_MIN);
    assert.equal(snapshot().longRunDeferrals, deferrals);
    assert.equal(snapshot().longRunAlert, null);
    assert.equal(job.longRunScreening.verdict, "CONTINUE");
  }
  // Keep the separate silence check below its threshold at the long-run CAP.
  job.lastActivityAt = Date.now();
  const didCap = screened(job);
  t.mock.timers.tick(TEN_MIN);
  await didCap;
  assert.deepEqual(snapshot().longRunAlert, {
    at: START + 3 * TEN_MIN,
    verdict: "CAP",
    reason: "Forced wake after 2 consecutive auto-deferrals.",
    deferrals: 2,
  });
  assert.equal(fetch.mock.callCount(), 2);

  const rearmAt = Date.now() + 1;
  fs.writeFileSync(`${base}.checkpoint.json`, JSON.stringify({ rearmAt, longRunAnchorAt: rearmAt }));
  t.mock.timers.tick(3_000);
  assert.equal(snapshot().lastLongRunAt, rearmAt);
  assert.equal(snapshot().longRunAlert, null);
  assert.equal(snapshot().longRunDeferrals, 0);
  const didScreenAgain = screened(job);
  t.mock.timers.tick(TEN_MIN);
  await didScreenAgain;
  assert.equal(snapshot().longRunDeferrals, 1);
  assert.equal(fetch.mock.callCount(), 3);

  await relay.shutdown();
  assert.equal(snapshot().status, "interrupted");
  assert.equal(job.stopGatekeeper, undefined);
  t.mock.timers.tick(TEN_MIN);
  assert.equal(fetch.mock.callCount(), 3);
  finish(prompt);
});

await test("background inspector errors publish a sanitized fallback", { timeout: 8_000 }, async (t) => {
  const { relay, start, finish, screened } = fixture(t, { asyncBackgroundMode: true });
  const prompt = "Continue when the inspector is offline";
  const job = await start(prompt);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("private inspector error"); });
  const didScreen = screened(job);
  t.mock.timers.tick(TEN_MIN);
  await didScreen;
  const file = path.join(relay.store.dataDir, "jobs", `${job.jobId}.status.json`);
  const snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(snapshot.longRunAlert, {
    at: START + TEN_MIN, verdict: "FALLBACK", reason: "Gatekeeper request failed.", deferrals: 0,
  });
  assert.equal(snapshot.lastLongRunAt, START);
  await relay.shutdown();
  finish(prompt);
});

await test("single-job full report and checkpoint carry the ALERT explanation", { timeout: 8_000 }, async (t) => {
  const { relay, start, finish, interruptTurn } = fixture(t);
  const prompt = "Inspect a failing build";
  const job = await start(prompt);
  job.lastLongRunAt = START - TEN_MIN;
  t.mock.method(globalThis, "fetch", async () => response(ALERT));
  const poll = relay.poll(job.jobId, { waitSec: 60, detail: "full" });
  t.mock.timers.tick(3_000);
  const result = await poll;
  assert.equal(result.status, "long_run_checkin");
  assert.equal(result.event, "long_run_checkin");
  assert.equal(result.exitCode, 5);
  assert.equal(result.gatekeeper.verdict, "ALERT");
  assert.match(result.text, /Long-run gatekeeper ALERT: The same command is failing repeatedly/);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.checkpointPath, "utf8")).gatekeeper, result.gatekeeper);
  assert.equal(job.status, "running");
  const terminal = relay.poll(job.jobId);
  finish(prompt);
  assert.equal((await terminal).status, "completed");
  assert.equal(interruptTurn.mock.callCount(), 0);
});

await test("completion wins over an in-flight ALERT", { timeout: 8_000 }, async (t) => {
  const { relay, start, finish, interruptTurn } = fixture(t);
  const prompt = "Complete the build";
  const job = await start(prompt);
  job.lastLongRunAt = START - TEN_MIN;
  const apiRequested = deferred();
  const api = deferred();
  t.mock.method(globalThis, "fetch", () => {
    apiRequested.resolve();
    return api.promise;
  });
  const poll = relay.poll(job.jobId, { waitSec: 60 });
  t.mock.timers.tick(3_000);
  await apiRequested.promise;
  const inFlight = screenLongRunCheckin(job, options(Date.now()));
  finish(prompt);
  assert.equal((await poll).status, "completed");
  api.resolve(response(ALERT));
  assert.equal(await inFlight, false);
  assert.equal(takeLongRunCheckin(job, TEN_MIN), null);
  assert.doesNotMatch(fs.readFileSync(job.logPath, "utf8"), /Long-run gatekeeper/);
  assert.equal(interruptTurn.mock.callCount(), 0);
});

await test("a short batch poll wakes for an ALERT while another inspector request is pending", { timeout: 8_000 }, async (t) => {
  const { relay, start, finish, interruptTurn, screened } = fixture(t);
  const waiting = await start("Compile project A");
  const blocked = await start("Test project B");
  for (const job of [waiting, blocked]) job.lastLongRunAt = START - TEN_MIN;
  const slowApi = deferred();
  t.mock.method(globalThis, "fetch", (_url, request) => {
    const context = JSON.parse(request.body).messages[1].content;
    return context.includes("Compile project A") ? slowApi.promise : response(ALERT);
  });
  const didScreen = screened(waiting);
  const ids = [waiting.jobId, blocked.jobId];
  const poll = relay.pollMany(ids, { waitSec: 1 });
  const result = await poll;
  assert.equal(result.status, "running_checkin");
  assert.match(result.text, /Long-run gatekeeper ALERT: The same command is failing repeatedly/);
  assert.equal(waiting.longRunDeferrals, undefined);
  assert.equal(waiting.status, "running");
  assert.equal(blocked.status, "running");
  slowApi.resolve(response(CONTINUE));
  await didScreen;
  assert.equal(waiting.longRunDeferrals, 1);
  const terminal = relay.pollMany(ids, { waitSec: 60 });
  finish("Compile project A");
  finish("Test project B");
  assert.equal((await terminal).status, "completed");
  assert.equal(interruptTurn.mock.callCount(), 0);
});

function runDoorbell(t, { offset = 0, initial = {}, steps = [], flags = [] } = {}) {
  const dataDir = tempDir(t);
  const jobsDir = path.join(dataDir, "jobs");
  const statusFile = path.join(jobsDir, "test-job.status.json");
  const checkpointFile = path.join(jobsDir, "test-job.checkpoint.json");
  fs.mkdirSync(jobsDir);
  fs.writeFileSync(statusFile, JSON.stringify({
    jobId: "test-job", status: "running", startedAt: START, lastLongRunAt: START,
    pid: process.pid, managedSilence: true, lang: "en", ...initial,
  }));
  // Exercise the standalone CLI in a subprocess. Publish snapshots between virtual poll ticks.
  const preload = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    const statusFile = ${JSON.stringify(statusFile)};
    const checkpointFile = ${JSON.stringify(checkpointFile)};
    let now = ${START + offset};
    Date.now = () => now;
    globalThis.setInterval = (tick) => setImmediate(() => {
      const snap = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      for (const { offset, update, expectAnchor } of ${JSON.stringify(steps)}) {
        now = ${START} + offset;
        if (update) fs.writeFileSync(statusFile, JSON.stringify(Object.assign(snap, update)));
        tick();
        if (expectAnchor !== undefined) {
          const cp = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
          assert.equal(cp.longRunAnchorAt, ${START} + expectAnchor);
        }
      }
    });
  `;
  const res = spawnSync(process.execPath, [
    "--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`,
    WAIT_JOB, "--data-dir", dataDir, "--long-run-min", "10", ...flags, "test-job",
  ], { encoding: "utf8", timeout: 4_000 });
  assert.equal(res.error, undefined);
  assert.equal(res.stderr, "");
  return { ...res, dataDir };
}

await test("doorbell waits through the 10m and 20m renewals, then wakes for CAP at 30m", { timeout: 5_000 }, (t) => {
  const result = runDoorbell(t, {
    initial: { gatekeeperArmed: true },
    steps: [
      { offset: TEN_MIN }, // due while the inspector is still running
      { offset: TEN_MIN + 1_500, update: { lastLongRunAt: START + TEN_MIN, longRunDeferrals: 1 }, expectAnchor: TEN_MIN },
      { offset: 2 * TEN_MIN },
      { offset: 2 * TEN_MIN + 15_000, update: { lastLongRunAt: START + 2 * TEN_MIN, longRunDeferrals: 2 }, expectAnchor: 2 * TEN_MIN },
      { offset: 3 * TEN_MIN, update: {
        longRunAlert: { at: START + 3 * TEN_MIN, verdict: "CAP", reason: "Forced wake after 2 deferrals." },
      } },
    ],
  });
  assert.equal(result.status, 5);
  assert.match(result.stdout, /^\[LONG_RUN_CHECKIN\]/);
  assert.match(result.stdout, /gatekeeper=CAP · reason=Forced wake after 2 deferrals\./);
  const repeat = spawnSync(process.execPath, [WAIT_JOB, "--data-dir", result.dataDir, "--long-run-min", "10", "--timeout-sec", "0.1", "test-job"], { encoding: "utf8", timeout: 4_000 });
  assert.equal(repeat.status, 1);
  assert.match(repeat.stdout, /\[TIMEOUT\]/);
});

await test("doorbell rearm ignores a stale alert and immediately emits a new ALERT", { timeout: 5_000 }, (t) => {
  const result = runDoorbell(t, {
    offset: TEN_MIN + 1_500,
    flags: ["--rearm"],
    initial: {
      gatekeeperArmed: true,
      longRunAlert: { at: START + TEN_MIN, verdict: "CAP", reason: "Old alert." },
    },
    steps: [
      { offset: TEN_MIN + 3_000, expectAnchor: TEN_MIN + 1_500 },
      { offset: TEN_MIN + 4_500, update: {
        longRunAlert: {
          at: START + TEN_MIN + 4_500, verdict: "ALERT", reason: "Repeat failure.\nBearer mocktoken123",
        },
      } },
    ],
  });
  assert.equal(result.status, 5);
  assert.match(result.stdout, /^\[LONG_RUN_CHECKIN\]/);
  assert.match(result.stdout, /gatekeeper=ALERT · reason=Repeat failure\. Bearer \[redacted\]/);
  assert.doesNotMatch(result.stdout, /Old alert|mocktoken123/);
});

await test("doorbell falls back immediately unarmed and after a bounded grace if an armed verdict never arrives", { timeout: 10_000 }, (t) => {
  const unarmed = runDoorbell(t, { offset: TEN_MIN });
  assert.equal(unarmed.status, 5);
  assert.match(unarmed.stdout, /^\[LONG_RUN_CHECKIN\]/);
  assert.doesNotMatch(unarmed.stdout, /gatekeeper=/);

  const armed = runDoorbell(t, {
    offset: TEN_MIN,
    initial: { gatekeeperArmed: true },
    steps: [
      // If grace ends too early this snapshot will never reach the output.
      { offset: TEN_MIN + 19_500, update: { title: "Waited for verdict" } },
      { offset: TEN_MIN + 24_000 },
    ],
  });
  assert.equal(armed.status, 5);
  assert.match(armed.stdout, /^\[LONG_RUN_CHECKIN\].*Waited for verdict/);
  assert.doesNotMatch(armed.stdout, /gatekeeper=/);

  const offline = runDoorbell(t, { offset: TEN_MIN, initial: { gatekeeperArmed: true, pid: 0 } });
  assert.equal(offline.status, 3);
  assert.match(offline.stdout, /^\[INTERRUPTED\].*MCP process .* exited/);
});
