import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { emptyTurnError, isAccountStop, isUnsupportedReasoning, classifyChannelFailure } from "../src/core/error-classify.mjs";
import { triageStallWithGatekeeper } from "../src/core/gatekeeper.mjs";
import { beginAccountAttempt } from "../src/core/model-cooldown.mjs";
import { dispatchCooldown } from "../src/core/store/cooldowns.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { activeDoubaoProfile, createAccountRotationProxy } from "../src/core/orchestrator/cli-account-rotation.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";

const TIMEOUT = { timeout: 6_000 };
const PRIMARY = "cli:codex:test-primary";
const ALTERNATIVE = "cli:codex:test-alternative";
const PROMPT = "Continue the exact task.\nPreserve this second line.";
const WAIT_JOB = fileURLToPath(new URL("./wait-job.mjs", import.meta.url));

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-d11-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function relayFixture(t, runTurn) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "astand-d11-relay-"));
  const store = new RelayStore(cwd);
  store.updateTopSettings({
    enabled: true, autoFallbackOnLimit: true, longRunCheckinMin: 0,
    roles: { oracle: { queue: [PRIMARY, ALTERNATIVE], customRules: "Read the brief." } },
  });
  const { profile } = store.addCliAccountProfile("codex", "Backup");
  const home = path.join(cwd, "native");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  const relay = new RelayOrchestrator(store, { record() {}, getSummary() { return {}; } });
  t.after(async () => {
    try {
      await relay.shutdown();
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const calls = [];
  relay.engines.codex = {
    id: "codex",
    async readRateLimits() { return null; },
    async runTurn(input) {
      const profileId = process.env.CODEX_HOME === home ? "default" : path.basename(process.env.CODEX_HOME);
      calls.push({ profileId, modelId: input.model.id, sessionId: input.existingSessionId, prompt: input.prompt });
      const result = await runTurn(input, profileId);
      input.onSessionReady?.(result.sessionId);
      return { resolvedModel: input.model.modelName, text: "Done", elapsedMs: 1, usage: { cacheReported: false }, ...result };
    },
  };
  relay.attachQuotaRegistry({
    context: { env: { HOME: cwd, USERPROFILE: cwd, CODEX_HOME: home, LOCALAPPDATA: cwd, APPDATA: cwd } },
    get: () => ({ snapshot: { status: "ok", stale: false, windows: [
      { label: "Fixture allowance", remainingPercent: 64, remaining: 64, unit: "%" },
    ] } }),
  });
  return {
    relay, store, cwd, calls, backup: profile.id,
    ask: (options = {}) => relay.ask({ cwd, prompt: PROMPT, waitSec: 3, ...options }),
    cooldown: (profileId) => store.getActiveCooldown(PRIMARY, { accountScope: `codex::${profileId}` }),
  };
}

await test("short throttling, empty turns and first 5xx return diagnostics without switching accounts", TIMEOUT, async (t) => {
  const errors = [
    new Error("HTTP 429 Too Many Requests; Authorization: Bearer secret-value; Cookie: sid=private-cookie; token=private-token"),
    emptyTurnError("codex", "end_turn"),
    new Error("HTTP 503 Service Unavailable"),
  ];
  let current;
  const ctx = relayFixture(t, async ({ model }) => {
    if (current) throw current;
    return { sessionId: model.id };
  });
  // Isolate single-model transient behavior without #77 cross-queue failover.
  ctx.store.updateTopSettings({ autoFallbackOnLimit: false });
  for (const error of errors) {
    current = error;
    const result = await ctx.ask();
    assert.equal(result.status, "failed", result.text);
    assert.doesNotMatch(result.text, /secret-value|private-cookie|private-token/);
    assert.equal(ctx.relay.getJobDetail(result.jobId).job.failureClass, "transient");
    assert.equal(ctx.cooldown("default"), null);
    current = null;
    assert.equal((await ctx.ask()).status, "completed");
  }
  assert.deepEqual(ctx.calls.map(({ profileId }) => profileId), Array(6).fill("default"));
});

await test("three consecutive failures open the selected account circuit for fifteen minutes", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async () => { throw new Error("CLI exited with code=4"); });
  // Isolate single-model 3-strike circuit breaker without #77 cross-queue failover.
  ctx.store.updateTopSettings({ autoFallbackOnLimit: false });
  const before = Date.now();
  let lastJobId;
  for (let index = 1; index <= 3; index++) {
    const result = await ctx.ask();
    assert.equal(result.status, "failed", result.text);
    const job = ctx.relay.getJobDetail(result.jobId).job;
    lastJobId = result.jobId;
    assert.equal(job.failureClass, index < 3 ? "transient" : "circuit");
    if (index < 3) assert.equal(ctx.cooldown("default"), null);
  }
  const cooldown = ctx.cooldown("default");
  assert.equal(cooldown.reason, "circuit_open");
  assert.equal(cooldown.failStreak, 3);
  assert.ok(cooldown.untilMs >= before + 15 * 60_000 && cooldown.untilMs <= Date.now() + 15 * 60_000);
  assert.deepEqual(ctx.calls.map(({ profileId }) => profileId), ["default", "default", "default"]);
  const snapshot = JSON.parse(fs.readFileSync(path.join(ctx.cwd, "jobs", `${lastJobId}.status.json`), "utf8"));
  assert.equal(snapshot.failureClass, "circuit");
});

await test("an upstream queue status gets CONTINUE without an inspector request", TIMEOUT, async () => {
  const model = { get baseUrl() { assert.fail("queued turn must not call the inspector"); } };
  const status = { type: "status", summary: "Queued · queuePosition: 2" };
  const verdict = await triageStallWithGatekeeper(model, { upstreamStatus: status });
  assert.equal(verdict.verdict, "CONTINUE");
  const quoted = await triageStallWithGatekeeper(null, { upstreamStatus: { ...status, type: "output" } });
  assert.equal(quoted.verdict, "ALERT");
});

await test("queued and stale results cannot inflate a streak or override a newer success", TIMEOUT, (t) => {
  const store = new RelayStore(temporary(t));
  const scope = "codex::default";
  const fail = () => new Error("upstream transport failure");
  const older = beginAccountAttempt(store, PRIMARY, scope);
  const newer = beginAccountAttempt(store, PRIMARY, scope);
  newer();
  older(fail());
  const first = beginAccountAttempt(store, PRIMARY, scope);
  first(fail());
  first(fail());
  beginAccountAttempt(store, PRIMARY, scope)(Object.assign(new Error("queued"), { isQueued: true }));
  beginAccountAttempt(store, PRIMARY, scope)(fail());
  assert.equal(store.getActiveCooldown(PRIMARY, { accountScope: scope }), null);
  assert.equal(beginAccountAttempt(store, PRIMARY, scope)(fail()), "circuit");
  const cooldown = store.getActiveCooldown(PRIMARY, { accountScope: scope });
  const clock = t.mock.method(Date, "now", () => cooldown.untilMs - 1);
  assert.equal(dispatchCooldown(store, PRIMARY, { accountScope: scope }), cooldown);
  clock.mock.mockImplementation(() => cooldown.untilMs);
  assert.equal(dispatchCooldown(store, PRIMARY, { accountScope: scope }), null);
});

await test("recovery and restart return to queued owner; rotation stays on job and never becomes model-global", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async (_input, profileId) => {
    if (profileId === "default" && ctx.calls.length === 1) {
      throw new Error("HTTP 429 quota exhausted; resets in 60 seconds");
    }
    return { sessionId: `sticky-${profileId}` };
  });
  const result = await ctx.ask();
  assert.equal(result.status, "completed", result.text);
  const backupScope = `codex::${ctx.backup}`;
  const quota = ctx.cooldown("default");
  t.mock.method(Date, "now", () => quota.untilMs + 1);
  const recoveredQuota = await ctx.ask();
  assert.equal(recoveredQuota.status, "completed", recoveredQuota.text);
  assert.equal(ctx.calls.at(-1).profileId,"default");
  assert.equal(ctx.cooldown("default"), null);
  await ctx.relay.shutdown();
  const reopened = new RelayStore(ctx.cwd);
  const relay = new RelayOrchestrator(reopened, { record() {}, getSummary() { return {}; } });
  try {
    relay.engines.codex = ctx.relay.engines.codex;
    assert.equal(reopened.cooldowns.accountRotation?.[PRIMARY],undefined);
    const savedJob = relay.getJobDetail(result.jobId).job;
    assert.equal(savedJob.rotation.toProfileId, ctx.backup);
    assert.equal(savedJob.failureClass, "hard_wall");
    const run = () => relay.ask({ cwd: ctx.cwd, prompt: PROMPT, waitSec: 3 });
    assert.equal((await run()).status, "completed");
    assert.equal(ctx.calls.at(-1).profileId,"default");
    reopened.updateTopSettings({roles:{oracle:{queue:[{modelId:PRIMARY,accountProfileId:ctx.backup},ALTERNATIVE]}}});
    assert.equal((await run()).status, "completed");
    assert.equal(ctx.calls.at(-1).profileId,ctx.backup);
    reopened.setCooldown(PRIMARY, { accountScope: backupScope, reason: "balance_depleted", manualOnly: true });
    reopened.setCooldown(PRIMARY, { accountScope: "codex::default", reason: "account_auth_failed", manualOnly: true });
    assert.equal(reopened.clearAccountCooldown(PRIMARY, { profileId: "missing" }).error, "cooldown_account_not_found");
    assert.equal(reopened.clearAccountCooldown(PRIMARY, { profileId: "default" }).cleared, 1);
    assert.equal(Object.hasOwn(reopened.cooldowns.accountRotation||{}, PRIMARY), false);
    assert.deepEqual(reopened.listAccountCooldowns().map(({ accountScope, kind }) => [accountScope, kind]), [[backupScope, "billing"]]);
  } finally {
    await relay.shutdown();
  }
});

await test("three accounts follow the configured primary and backup order", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async (_input, profileId) => {
    if (profileId === "default" || profileId === ctx.backup) throw new Error("HTTP 429 quota exhausted");
    return { sessionId: "second-backup-session" };
  });
  const { profile } = ctx.store.addCliAccountProfile("codex", "Second backup");
  const result = await ctx.ask();
  assert.equal(result.status, "completed", result.text);
  assert.deepEqual(ctx.calls.map(({ profileId }) => profileId), ["default", ctx.backup, profile.id]);
  assert.equal(ctx.store.cooldowns.accountRotation?.[PRIMARY],undefined);
  assert.deepEqual(ctx.relay.getJobDetail(result.jobId).job.rotation, {
    fromProfileId: ctx.backup, toProfileId: profile.id, reason: "quota_depleted", kind: "quota",
  });
});

for (const status of [429, 401, 402]) {
  await test(`a fresh turn rotates on HTTP ${status} within its selected model`, TIMEOUT, async (t) => {
    const ctx = relayFixture(t, async (_input, profileId) => {
      if (profileId === "default") throw Object.assign(new Error(`HTTP ${status}${status === 429 ? " quota exhausted" : ""}`), { status });
      return { sessionId: "backup-session" };
    });
    if (status === 401) ctx.store.updateTopSettings({ autoFallbackOnLimit: false });
    const result = await ctx.ask();
    assert.equal(result.status, "completed", result.text);
    assert.deepEqual(ctx.calls.map(({ profileId, modelId }) => [profileId, modelId]),
      [["default", PRIMARY], [ctx.backup, PRIMARY]]);
    const reason = { 429: "quota_depleted", 401: "account_auth_failed", 402: "balance_depleted" }[status];
    assert.equal(ctx.cooldown("default").reason, reason);
    assert.equal(ctx.cooldown("default").manualOnly, status === 401);
    assert.equal(ctx.cooldown(ctx.backup), null);
    assert.equal(ctx.store.getSessionById(result.sessionId).profileId, ctx.backup);
    assert.deepEqual(ctx.relay.getJobDetail(result.jobId).job.rotation, {
      fromProfileId: "default", toProfileId: ctx.backup, reason,
      kind: { 429: "quota", 401: "auth", 402: "billing" }[status],
    });
  });
}

await test("Doubao hands the selected model to a saved backup through the vault switch callback", TIMEOUT, async (t) => {
  const dir = temporary(t);
  const store = new RelayStore(dir);
  const { profile } = store.addCliAccountProfile("doubao", "Backup");
  const vault = path.join(dir, "cli-profiles", "doubao");
  const env = { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: path.join(dir, "local") };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const fixtureSession = (root, uid) => {
    fs.mkdirSync(path.join(root, uid), { recursive: true });
    fs.writeFileSync(path.join(root, "account"), JSON.stringify({ user_id: uid }));
    fs.writeFileSync(path.join(root, uid, "session"), "opaque local fixture");
  };
  const live = path.join(process.platform === "win32" ? path.join(env.LOCALAPPDATA, "doubao_cli") : path.join(dir, ".doubao"), "doubao-cli-pc-login");
  fixtureSession(live, "fixture-default");
  fixtureSession(path.join(vault, profile.id, "doubao-cli-pc-login"), "fixture-backup");
  const calls = [];
  const model = { id: "cli:doubao:fixture", engine: "doubao" };
  const proxy = createAccountRotationProxy({
    async runTurn(options) {
      assert.equal(options.model, model);
      const profileId = activeDoubaoProfile(store);
      calls.push(profileId);
      if (profileId === "default") throw new Error("HTTP 429 quota exhausted");
      return { sessionId: "doubao-backup" };
    },
  }, { engineId: "doubao", store });
  const result = await proxy.runTurn({ model, switchAccount: async (profileId) => {
    fixtureSession(live, "fixture-backup");
    fs.writeFileSync(path.join(vault, "active.json"), JSON.stringify({ activeProfileId: profileId }));
  } });
  assert.equal(result.sessionId, "doubao-backup");
  assert.deepEqual(calls, ["default", profile.id]);
  assert.equal(store.getActiveCooldown(model.id, { accountScope: "doubao::default" }).reason, "quota_depleted");
  assert.equal(store.getActiveCooldown(model.id, { accountScope: `doubao::${profile.id}` }), null);
});

await test("exhausting current model accounts yields a snapshot and a later dispatch respects model choice", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async ({ model }) => {
    if (model.id === PRIMARY) throw new Error("HTTP 429 retry after 90 seconds; quota exhausted");
    return { sessionId: "explicit-new-task" };
  });
  // Strict single-model mode (autoFallbackOnLimit: false) returns snapshots instead of auto-walking the queue.
  ctx.store.updateTopSettings({ autoFallbackOnLimit: false });
  const started = await ctx.ask({ waitSec: 0 });
  assert.equal(started.modelId, PRIMARY);
  const failed = await ctx.relay.poll(started.jobId, { waitSec: 3 });
  assert.equal(failed.status, "failed", failed.text);
  assert.match(failed.text, /HTTP 429 retry after 90 seconds/);
  assert.match(failed.text, /Healthy alternatives[^\n]*cli:codex:test-alternative/);
  assert.match(failed.text, /Quota snapshot:[^\n]*"remainingPct":64/);
  assert.match(failed.text, /Cooldown snapshot:[^\n]*"untilIso":"[^"]+"/);
  assert.deepEqual(ctx.calls.map(({ profileId, modelId }) => [profileId, modelId]),
    [["default", PRIMARY], [ctx.backup, PRIMARY]]);
  assert.ok(ctx.cooldown("default"));
  assert.ok(ctx.cooldown(ctx.backup));

  const explicit = await ctx.ask({ modelId: PRIMARY });
  assert.equal(explicit.status, "model_unavailable", explicit.text);
  assert.match(explicit.text, /quota_depleted/);
  assert.match(explicit.text, /Healthy alternatives[^\n]*cli:codex:test-alternative/);
  assert.equal(ctx.calls.length, 2);
  ctx.store.updateTopSettings({ autoFallbackOnLimit: false });
  // #28: the primary is cooling, so a fresh no-model ask must fail instead of silently letting
  // the next queue model take the job (regardless of autoFallbackOnLimit).
  const fresh = await ctx.ask();
  assert.equal(fresh.status, "model_unavailable", fresh.text);
  assert.match(fresh.text, /Healthy alternatives[^\n]*cli:codex:test-alternative/);
  assert.match(fresh.text, /Quota snapshot:[^\n]*"remainingPct":64/);
  assert.equal(ctx.calls.length, 2, "a cooled primary must never be replaced by another queue model");
  // The Lead decides explicitly: naming the healthy alternative is the only way to use it.
  const explicitAlt = await ctx.ask({ modelId: ALTERNATIVE });
  assert.equal(explicitAlt.status, "completed", explicitAlt.text);
  assert.equal(ctx.calls.at(-1).modelId, ALTERNATIVE);
});

for (const reason of ["HTTP 429 quota exhausted", "HTTP 402 quota exhausted", "HTTP 401 Unauthorized"]) {
  await test(`a resumed turn hands off after ${reason} and persists the new account binding`, TIMEOUT, async (t) => {
    const ctx = relayFixture(t, async ({ existingSessionId }, profileId) => {
      if (profileId === "default") throw new Error(reason);
      return { sessionId: existingSessionId || "clean-backup-session", reused: Boolean(existingSessionId) };
    });
    ctx.store.setSessionById("old-session", { cwd: ctx.cwd, engine: "codex", modelId: PRIMARY, turns: 8 });
    const result = await ctx.ask({ sessionId: "old-session" });
    assert.equal(result.status, "completed", result.text);
    assert.equal(result.sessionId, "clean-backup-session");
    assert.deepEqual(ctx.calls.map(({ profileId, modelId, sessionId }) => [profileId, modelId, sessionId]),
      [["default", PRIMARY, "old-session"], [ctx.backup, PRIMARY, null]]);
    const log = path.join(ctx.cwd, "handoff-logs", `${result.jobId}.log`);
    assert.ok(ctx.calls[1].prompt.includes(log));
    assert.ok(ctx.calls[1].prompt.includes(PROMPT));
    assert.match(ctx.calls[1].prompt, /Read the brief\./);
    assert.ok(fs.readFileSync(log, "utf8").includes(reason));
    assert.equal(ctx.store.getSessionById("old-session").turns, 8);
    const newSession = ctx.store.getSessionById(result.sessionId);
    assert.equal(newSession.turns, 1);
    assert.equal(newSession.profileId, ctx.backup);
    ctx.store.clearCooldown(PRIMARY);
    const resumed = await ctx.ask({ sessionId: newSession.sessionId });
    assert.equal(resumed.reused, true);
    assert.equal(ctx.calls.at(-1).profileId, ctx.backup);
    assert.equal(ctx.calls.at(-1).sessionId, newSession.sessionId);
  });
}

await test("a resumed turn with no healthy backup returns the session-specific failure", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async () => { throw new Error("HTTP 429 quota exhausted"); });
  ctx.store.setSessionById("old-session", { cwd: ctx.cwd, engine: "codex", modelId: PRIMARY, turns: 8 });
  ctx.store.setCooldown(PRIMARY, { accountScope: `codex::${ctx.backup}`, untilMs: Date.now() + 90_000 });
  const receipt = await ctx.ask({ sessionId: "old-session" });
  assert.equal(receipt.status, "failed", receipt.text);
  assert.match(receipt.text, /\[SESSION_MODEL_RATE_LIMITED\].*quota exhausted/);
  assert.match(receipt.text, /Healthy alternatives[^\n]*cli:codex:test-alternative/);
  assert.match(receipt.text, /Cooldown snapshot:[^\n]*"quota_depleted"/);
  assert.match(receipt.text, /Quota snapshot:[^\n]*"remainingPct":64/);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].sessionId, "old-session");
  assert.equal(ctx.store.getSessionById("old-session").turns, 8);
  assert.equal(fs.existsSync(path.join(ctx.cwd, "handoff-logs", `${receipt.jobId}.log`)), false);
});

await test("native review reuses the session account and hands off within the same model", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async () => ({ sessionId: "unused" }));
  const reviewCalls = [];
  ctx.relay.engines.codex.runReview = async (options) => {
    const profileId = process.env.CODEX_HOME === ctx.store.dataDir + path.sep + "native"
      ? "default" : path.basename(process.env.CODEX_HOME || "");
    reviewCalls.push({
      profileId, modelId: options.model.id, sessionId: options.existingSessionId,
      existingProfileId: options.existingProfileId, customRules: options.customRules,
    });
    if (profileId === "default") throw Object.assign(new Error("HTTP 429 quota exhausted"), { status: 429 });
    options.onSessionReady?.("review-backup-session");
    return { sessionId: "review-backup-session", text: "review ok", resolvedModel: options.model.modelName, elapsedMs: 1, usage: { cacheReported: false } };
  };

  // A resumed review belongs to #1; when #1 is limited the same model hands off to its backup.
  ctx.store.setSessionById("rev-old", { cwd: ctx.cwd, engine: "codex", modelId: PRIMARY, profileId: "default", turns: 2 });
  const handed = await ctx.relay.ask({ mode: "review", cwd: ctx.cwd, sessionId: "rev-old", waitSec: 3 });
  assert.equal(handed.status, "completed", handed.text);
  assert.deepEqual(reviewCalls.map(({ profileId, sessionId }) => [profileId, sessionId]),
    [["default", "rev-old"], [ctx.backup, null]]);
  assert.equal(reviewCalls[0].existingProfileId, "default");
  assert.match(reviewCalls[1].customRules || "", /\[Account Handoff\]/);
  assert.ok(reviewCalls[1].customRules.includes(path.join(ctx.cwd, "handoff-logs", `${handed.jobId}.log`)));
  assert.ok(fs.existsSync(path.join(ctx.cwd, "handoff-logs", `${handed.jobId}.log`)));
  assert.equal(ctx.store.getSessionById("rev-old").turns, 2);
  assert.equal(ctx.store.getSessionById(handed.sessionId).profileId, ctx.backup);
  ctx.store.clearCooldown(PRIMARY);

  // After a restart the persisted owner is used first: a #1-unbound review must not fall back to #1.
  const owned = [];
  ctx.relay.engines.codex.runReview = async (options) => {
    const profileId = process.env.CODEX_HOME === ctx.store.dataDir + path.sep + "native"
      ? "default" : path.basename(process.env.CODEX_HOME || "");
    owned.push({ profileId, sessionId: options.existingSessionId, existingProfileId: options.existingProfileId });
    if (profileId !== ctx.backup) throw new Error("wrong account used for a resumed review");
    const sessionId = options.existingSessionId || "review-owned-session";
    options.onSessionReady?.(sessionId);
    return { sessionId, text: "owned", resolvedModel: options.model.modelName, elapsedMs: 1, usage: { cacheReported: false } };
  };
  ctx.store.setSessionById("rev-owned", { cwd: ctx.cwd, engine: "codex", modelId: PRIMARY, profileId: ctx.backup, turns: 4 });
  const reused = await ctx.relay.ask({ mode: "review", cwd: ctx.cwd, sessionId: "rev-owned", waitSec: 3 });
  assert.equal(reused.status, "completed", reused.text);
  assert.deepEqual(owned.map(({ profileId, sessionId }) => [profileId, sessionId]),
    [[ctx.backup, "rev-owned"]], "the persisted account owns the resumed review");
  assert.equal(owned[0].existingProfileId, ctx.backup);
  assert.equal(reused.sessionId, "rev-owned");
  assert.equal(ctx.store.getSessionById("rev-owned").turns, 5);
});

await test("fresh native review records the hard-wall handoff and redacts terminal diagnostics", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async () => ({ sessionId: "unused" }));
  const accounts = [];
  ctx.relay.engines.codex.runReview = async () => {
    const profileId = path.basename(process.env.CODEX_HOME || "");
    accounts.push(profileId);
    if (profileId === "native") throw new Error("HTTP 401 Unauthorized; Authorization: Bearer review-auth-secret");
    throw new Error("CLI exited with code=4; Cookie: sid=review-cookie; token=review-token");
  };
  const result = await ctx.relay.ask({ mode: "review", cwd: ctx.cwd, instructions: PROMPT, waitSec: 3 });
  assert.equal(result.status, "failed");
  assert.deepEqual(accounts, ["native", ctx.backup]);
  assert.match(result.text, /code=4/);
  assert.doesNotMatch(result.text, /review-auth-secret|review-cookie|review-token/);
  const { job } = ctx.relay.getJobDetail(result.jobId);
  assert.equal(job.rotation.kind, "auth");
  assert.equal(job.failureClass, "transient");
  assert.equal(ctx.cooldown("default").manualOnly, true);
  assert.doesNotMatch(ctx.cooldown("default").diagnostic, /review-auth-secret/);
  assert.equal(ctx.cooldown(ctx.backup), null);
});

await test("ask-turn refreshes the exact failed account and applies native quota usage", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async (_input, profileId) => {
    if (profileId === "default") throw Object.assign(new Error("HTTP 429 quota exhausted"), { status: 429 });
    return {
      sessionId: "quota-backup-session",
      quotaUsage: { eventId: "evt-native-1", windows: [{ label: "Fixture allowance", unit: "%", remaining: 60 }] },
    };
  });
  const applied = [];
  ctx.relay.quotaScheduler = {
    postJob: () => {},
    onRateLimited: (...args) => applied.push(["rate", ...args]),
    onQuotaError: (...args) => applied.push(["quota", ...args]),
    applyAccountUsage: async (model, profileId, update) => {
      applied.push(["usage", model, profileId, update]);
      return { ok: true };
    },
  };
  const result = await ctx.ask();
  assert.equal(result.status, "completed", result.text);
  const rate = applied.find(([kind]) => kind === "quota");
  assert.ok(rate, "the default account's depleted quota must refresh that exact profile");
  assert.deepEqual(rate[1], { engine: "codex", channelId: undefined });
  assert.equal(rate[2], "default");
  const usage = applied.find(([kind]) => kind === "usage");
  assert.ok(usage, "upstream native usage must reach the quota scheduler");
  assert.equal(usage[2], ctx.backup, "the successful backup owns the native reading, not #1");
  assert.equal(usage[3].eventId, "evt-native-1");
  assert.equal(usage[3].windows[0].remaining, 60);
});

await test("ask-turn never fabricates a quota reading when the upstream reports none", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async () => ({ sessionId: "no-quota-session" }));
  const applied = [];
  ctx.relay.quotaScheduler = {
    postJob: () => {},
    onRateLimited: () => {},
    onQuotaError: () => {},
    applyAccountUsage: async (...args) => { applied.push(args); return { ok: true }; },
  };
  const result = await ctx.ask();
  assert.equal(result.status, "completed", result.text);
  assert.equal(applied.length, 0, "no upstream reading means no quota usage is ever applied");
});

await test("a native review forwards the upstream quota reading to the quota scheduler", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async () => ({ sessionId: "unused" }));
  const applied = [];
  ctx.relay.engines.codex.runReview = async (options) => {
    options.onSessionReady?.("review-quota-session");
    return {
      sessionId: "review-quota-session", text: "review ok", resolvedModel: options.model.modelName, elapsedMs: 1,
      usage: { cacheReported: false },
      quotaUsage: { eventId: "evt-review-1", windows: [{ label: "Credits", unit: "credits", remaining: 4 }] },
    };
  };
  ctx.relay.quotaScheduler = {
    postJob: () => {},
    onRateLimited: () => {},
    onQuotaError: () => {},
    applyAccountUsage: async (model, profileId, update) => { applied.push([model, profileId, update]); return { ok: true }; },
  };
  const result = await ctx.relay.ask({ mode: "review", cwd: ctx.cwd, waitSec: 3 });
  assert.equal(result.status, "completed", result.text);
  assert.equal(applied.length, 1, "the review must forward the upstream quota reading");
  assert.equal(applied[0][1], "default", "the reading belongs to the account that ran the review");
  assert.equal(applied[0][2].eventId, "evt-review-1");
});

await test("an API-channel model is never blocked by a CLI binary lock", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async () => ({ sessionId: "unused" }));
  const apiModel = ctx.store.upsertModel({
    mode: "api", providerId: "custom", baseUrl: "https://api.fixture.local/v1",
    apiKey: "sk-fixture-key", modelName: "fixture-api-model",
  });
  ctx.store.updateTopSettings({ roles: { oracle: { queue: [apiModel.id] } } });
  ctx.relay.engines["deepseek-harness"] = {
    id: "deepseek-harness",
    async readRateLimits() { return null; },
    async runTurn(input) {
      input.onSessionReady?.("api-session");
      return {
        sessionId: "api-session", text: "api ok", elapsedMs: 1,
        resolvedModel: input.model.modelName, usage: { cacheReported: false },
      };
    },
  };
  const { acquireEngineUpgradeLock, releaseEngineUpgradeLock } = await import("../src/core/cli-install/upgrade-lock.mjs");
  // The API channel lives on the deepseek-harness engine: upgrading THAT engine's CLI binary
  // must never block an API-channel request.
  assert.equal(acquireEngineUpgradeLock("deepseek-harness", "d11-api-test"), true);
  try {
    const result = await ctx.ask();
    assert.equal(result.status, "completed", result.text);
  } finally {
    releaseEngineUpgradeLock("deepseek-harness", "d11-api-test");
  }
});

await test("dispatch refuses an engine that is being upgraded", TIMEOUT, async (t) => {
  const ctx = relayFixture(t, async () => ({ sessionId: "should-not-run" }));
  const { acquireEngineUpgradeLock, releaseEngineUpgradeLock } = await import("../src/core/cli-install/upgrade-lock.mjs");
  assert.equal(acquireEngineUpgradeLock("codex", "d11-test"), true);
  try {
    const blocked = await ctx.ask({ modelId: PRIMARY });
    assert.equal(blocked.status, "engine_upgrading", blocked.text);
    assert.match(blocked.text, /\[ENGINE_UPGRADING\]/);
    assert.equal(ctx.calls.length, 0, "no engine turn may start while the CLI is upgrading");
  } finally {
    releaseEngineUpgradeLock("codex", "d11-test");
  }
  const resumed = await ctx.ask({ modelId: PRIMARY });
  assert.equal(resumed.status, "completed", resumed.text);
});

await test("merged doorbell wakes on failure before a pending stall and prints every status", TIMEOUT, (t) => {
  const dataDir = temporary(t);
  const jobs = path.join(dataDir, "jobs");
  fs.mkdirSync(jobs);
  const now = Date.now();
  const snap = (jobId, status, fields) => fs.writeFileSync(path.join(jobs, `${jobId}.status.json`), JSON.stringify({
    jobId, status, role: "oracle", pid: process.pid, startedAt: now - 8000, lastActivityAt: now,
    logPath: `${jobId}.log`, outputPath: `${jobId}.txt`, ...fields,
  }));
  snap("job_running", "running", { stallAlert: { at: now, reason: "pending alert" } });
  snap("job_completed", "completed");
  snap("job_failed", "failed", { error: "fixture failure" });
  snap("job_stopped", "interrupted", { stopReason: "manual_stop", error: "Stopped manually" });
  // Structured `status=stopped` + `stopReason=manual` must win even without an error string.
  snap("job_stopped_structured", "stopped", { stopReason: "manual" });
  // A quota failure whose free text happens to contain "manual stop" is NOT a manual stop.
  snap("job_quota_trap", "interrupted", { stopReason: "quota_depleted", error: "manual stop text trap" });
  const started = performance.now();
  const result = spawnSync(process.execPath, [WAIT_JOB, "--data-dir", dataDir, "--timeout-sec", "30",
    "job_running", "job_completed", "job_failed", "job_stopped", "job_stopped_structured", "job_quota_trap"], { timeout: 3_000, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout);
  assert.ok(performance.now() - started < 3000);
  assert.match(result.stdout, /\[RUNNING\] job_running.* · \d+s/);
  assert.match(result.stdout, /\[COMPLETED\] job_completed/);
  assert.match(result.stdout, /\[ERROR\] job_failed[^]*error=fixture failure[^]*log=job_failed\.log · output=job_failed\.txt/);
  assert.match(result.stdout, /\[INTERRUPTED\] job_stopped[^]*reason=manual stop requested[^]*output=job_stopped\.txt/);
  const lines = result.stdout.split(/\r?\n/);
  const reasonOf = (id) => {
    const index = lines.findIndex((line) => line.includes(id));
    return index >= 0 ? lines[index + 1] || "" : "";
  };
  assert.match(reasonOf("job_stopped_structured"), /reason=manual stop requested/);
  assert.match(reasonOf("job_quota_trap"), /reason=manual stop text trap/);
  assert.doesNotMatch(reasonOf("job_quota_trap"), /manual stop requested/);
  const [label, command] = result.stdout.trim().split(/\r?\n/).slice(-2);
  assert.equal(label, "[REMAINING_JOBS]");
  assert.equal(command, `node "${WAIT_JOB}" --data-dir "${dataDir}" --timeout-sec 30 job_running`);
});

const ACP_FIXTURE = String.raw`
import fs from "node:fs";
import readline from "node:readline";
const [journal, failRetry] = process.argv.slice(2);
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
let session = 0;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  fs.appendFileSync(journal, JSON.stringify({ method, params, account: process.env.TEST_ACP_ACCOUNT }) + "\n");
  const reply = (result = {}) => send({ id, result });
  if (method === "initialize") return reply({ protocolVersion: 1 });
  if (method === "session/new") return reply({ sessionId: "session-" + ++session });
  if (method !== "session/prompt") return reply();
  if (session === 1) return send({ id, error: {
    code: -32603, message: "Internal error", data: { details: "Invalid model reasoning" },
  } });
  if (failRetry === "true") return send({ id, error: { code: 429, message: "retry fixture error" } });
  send({ method: "session/update", params: { sessionId: params.sessionId, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reasoning-free response" },
  } } });
  reply({ stopReason: "end_turn" });
});
`;

for (const failRetry of [false, true]) {
  await test(`unsupported ACP reasoning retries once on a clean session (retry error=${failRetry})`, TIMEOUT, async (t) => {
    const dir = temporary(t);
    const fixture = path.join(dir, "acp.mjs");
    const journal = path.join(dir, "journal.jsonl");
    fs.writeFileSync(fixture, ACP_FIXTURE);
    // Pool A #50: declare the real MiniMax read-only mode explicitly (was implicit "plan" fallback).
    const engine = new UniversalAcpEngine({ id: "minimax", readOnlyMode: "plan", writeMode: "default", args: [fixture, journal, String(failRetry)] },
      () => ({ command: process.execPath }));
    const model = { id: "cli:minimax:fixture", modelName: "fixture-model" };
    try {
      const turn = engine.runTurn({ cwd: dir, role: "oracle", model, prompt: PROMPT, effort: "high",
        launchOverlay: { env: { TEST_ACP_ACCOUNT: "isolated-test-account" } },
        signal: AbortSignal.timeout(4_000), absoluteTimeoutMs: 2_000 });
      if (failRetry) {
        await assert.rejects(turn, (error) => {
          assert.match(error.message, /Invalid model reasoning/);
          assert.doesNotMatch(error.message, /retry fixture error/);
          assert.equal(isAccountStop(error), false);
          assert.equal(classifyChannelFailure(error), null);
          return true;
        });
      } else {
        const result = await turn;
        assert.equal(result.text, "Reasoning-free response");
        assert.equal(result.sessionId, "session-2");
        assert.equal(result.resolvedModel, model.modelName);
        assert.equal(result.appliedEffort, "default");
      }
      const requests = fs.readFileSync(journal, "utf8").trim().split("\n").map(JSON.parse);
      assert.equal(requests.filter(({ method }) => method === "initialize").length, 1);
      assert.equal(requests.filter(({ method }) => method === "session/new").length, 2);
      assert.ok(requests.every(({ account }) => account === "isolated-test-account"));
      const prompts = requests.filter(({ method }) => method === "session/prompt").map(({ params }) => params);
      assert.deepEqual(prompts.map(({ sessionId }) => sessionId), ["session-1", "session-2"]);
      assert.deepEqual(prompts[0].prompt, prompts[1].prompt);
      const options = (sessionId) => requests.filter(({ method, params }) =>
        method === "session/set_config_option" && params.sessionId === sessionId).map(({ params }) => [params.configId, params.value]);
      // set_mode already applied the mode and this fixture advertises no `mode` config option.
      assert.deepEqual(options("session-1"), [["model", model.modelName]]);
      assert.deepEqual(options("session-2"), [["model", model.modelName]]);
    } finally {
      assert.equal((await engine.shutdown()).verified, true);
    }
  });
}

await test("advertised ACP reasoning retries once stripped on the same model, with no minimum step (Pool A #46)", { timeout: 30_000 }, async (t) => {
  const dir = temporary(t);
  const fixture = path.join(dir, "advertised-acp.mjs");
  const journal = path.join(dir, "journal.jsonl");
  fs.writeFileSync(fixture, ACP_FIXTURE
    .replace('return reply({ sessionId: "session-" + ++session });', `return reply({
      sessionId: "session-" + ++session, configOptions: [
        { id: "model-selection", category: "model", currentValue: "other",
          options: [{ value: "fixture-model" }, { value: "other" }] },
        { id: "custom-reasoning", category: "reasoning_effort",
          options: [{ options: [{ value: "HIGH" }, { value: "LOW" }] }] },
      ],
    });`));
  const engine = new UniversalAcpEngine({ id: "minimax", readOnlyMode: "plan", writeMode: "default", args: [fixture, journal, "false"] },
    () => ({ command: process.execPath }));
  const model = { id: "cli:minimax:fixture", modelName: "fixture-model" };
  try {
    const result = await engine.runTurn({ cwd: dir, role: "oracle", model, prompt: PROMPT, effort: "high",
      signal: AbortSignal.timeout(10_000), absoluteTimeoutMs: 2000 });
    assert.equal(result.resolvedModel, model.modelName);
    // Pool A #46 new contract (old: HIGH -> LOW minimum -> stripped, 3 sessions/prompts):
    // exactly ONE same-model retry with reasoning stripped, i.e. 2 sessions/prompts.
    assert.equal(result.sessionId, "session-2");
    assert.equal(result.appliedEffort, "default");
    const calls = fs.readFileSync(journal, "utf8").trim().split("\n").map(JSON.parse);
    const config = (id) => calls.filter(({ method, params }) => method === "session/set_config_option" && params.configId === id)
      .map(({ params }) => [params.sessionId, params.value]);
    assert.deepEqual(config("model-selection"), [["session-1", model.modelName], ["session-2", model.modelName]]);
    assert.deepEqual(config("custom-reasoning"), [["session-1", "HIGH"]]);
    assert.deepEqual(config("reasoning_effort"), []);
    const prompts = calls.filter(({ method }) => method === "session/prompt").map(({ params }) => params.prompt);
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts, Array(2).fill(prompts[0]));
  } finally {
    assert.equal((await engine.shutdown()).verified, true);
  }
});

await test("reasoning errors are specific parameter failures", TIMEOUT, () => {
  for (const message of ["Invalid model reasoning", "unsupported reasoning", "reasoning_effort is invalid",
    "thinkingEffort is not supported"]) {
    assert.equal(isUnsupportedReasoning(message), true, message);
  }
  assert.equal(isUnsupportedReasoning("insufficient permissions to access this reasoning model"), false);
});
