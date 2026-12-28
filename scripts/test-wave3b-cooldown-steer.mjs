import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ISOLATED_ENGINES } from "../src/core/cli-profiles/overlay.mjs";
import {
  DEFAULT_COOLDOWN_MS,
  ModelCooldowns,
  classifyChannelFailure,
  cooldownDeadline,
  isAccountStop,
  isQuotaDepletion,
  parseResetFromText,
} from "../src/core/model-cooldown.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import {
  NO_NESTED_RELAY_RULE,
  applyTurn1CustomRules,
  applyTurn1IsolationGuard,
  buildSoftSteerPrompt,
} from "../src/core/orchestrator/prompt.mjs";
import { CLI_PROFILE_ENGINES } from "../src/core/store/cli-accounts.mjs";
import { cooldownKey } from "../src/core/store/cooldowns.mjs";
import { defaultRoleRules, loadRoleRules } from "../src/core/store/role-rules.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { buildCodexStartupArgs, codexWritableRoots } from "../src/engines/codex/connection.mjs";
import { markRateLimitError } from "../src/engines/universal-acp/env.mjs";
import { UniversalHeadlessEngine } from "../src/engines/universal-headless.mjs";

const TIMEOUT = { timeout: 15_000 };
const watchdog = setTimeout(() => {
  console.error("[wave3b] watchdog fired");
  process.exit(1);
}, 120_000);
watchdog.unref?.();

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(check, message, budgetMs = 5_000) {
  const deadline = performance.now() + budgetMs;
  while (!check() && performance.now() < deadline) await delay(10);
  assert.ok(check(), message);
}

// ── Pool A #4 ────────────────────────────────────────────────────────────────
await test("#4 incidental balance/quota/credit wording is no longer a permanent manual lock", TIMEOUT, () => {
  for (const text of [
    "HTTP 429 during a quota window",
    "your credit will refresh soon",
    "balance check failed",
    "insufficient permissions to access this model",
    "rate limit reached",
  ]) {
    assert.equal(isQuotaDepletion(text), false, text);
    assert.equal(isAccountStop(text), false, text);
  }
  assert.equal(isQuotaDepletion("insufficient_quota"), true);
  assert.equal(isQuotaDepletion("HTTP 429 quota window exhausted"), true);
  assert.equal(isAccountStop("HTTP 429 quota window exhausted"), false);
  assert.equal(isQuotaDepletion("账户余额不足"), true);
  // Only a confirmed billing/account stop still needs a human.
  assert.equal(isAccountStop("Upgrade billing"), true);
  assert.equal(isAccountStop("insufficient_quota"), false);
  assert.equal(isAccountStop("billing hard limit reached"), true);
});

await test("#4 real reset moments are parsed from provider text and win over the default window", TIMEOUT, () => {
  const now = 1_800_000_000_000;
  const iso = new Date(now + 3_600_000).toISOString();
  assert.equal(parseResetFromText(`quota resets at ${iso}`, now), Date.parse(iso));
  assert.equal(parseResetFromText("retry after 90 seconds", now), now + 90_000);
  assert.equal(parseResetFromText("额度将在 2 小时后重置", now), now + 2 * 3_600_000);
  assert.equal(parseResetFromText("HTTP 429 Too Many Requests", now), undefined);
  assert.equal(cooldownDeadline({ message: `quota resets at ${iso}` }, now), Date.parse(iso));
  assert.equal(cooldownDeadline({ message: "HTTP 429" }, now), now + DEFAULT_COOLDOWN_MS);
  assert.equal(cooldownDeadline({ resetsAtMs: now + 60_000 }, now), now + 60_000);
});

await test("explicit account stops and provider codes take precedence over HTTP authentication status", TIMEOUT, () => {
  const stops = [
    new Error("subscription expired"),
    new Error("HTTP 403: account suspended"),
    Object.assign(new Error("HTTP 403: Forbidden"), { providerCode: "account_suspended" }),
    Object.assign(new Error("Forbidden"), { acpError: { data: { code: "subscription_expired" } }, status: 403 }),
  ];
  for (const error of stops) {
    assert.equal(classifyChannelFailure(error), "quota");
    assert.equal(isAccountStop(error), true);
    assert.equal(markRateLimitError(error).isQuotaDepleted, true);
  }
  assert.equal(classifyChannelFailure({ status: 403, code: "insufficient_quota" }), "quota");
  for (const error of [new Error("HTTP 401 Unauthorized"), new Error("HTTP 403 Forbidden"), { status: 403 }]) {
    assert.equal(classifyChannelFailure(error), "auth");
    assert.equal(isAccountStop(error), false);
    assert.equal(markRateLimitError(error).isRateLimit, undefined);
  }
});

await test("#4 quota failures unlock themselves unless the account is confirmed stopped", TIMEOUT, async (t) => {
  const cwd = tempDir("astand-wave3b-cool-");
  const store = new RelayStore(cwd);
  store.updateTopSettings({ enabled: false });
  const cooldowns = new ModelCooldowns(store, {
    createCliEngine: () => null,
    resetWindows: () => null,
    onChange: () => {},
  });
  t.after(async () => {
    await cooldowns.shutdown();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const model = store.getModelById("cli:claude-code:claude-opus-4-6");
  assert.equal(model.engine, "claude-code");
  const resetIso = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const resetMs = Date.parse(resetIso);
  const scopeA = { id: "claude-code", currentAccountScope: () => "acct-a" };
  const scopeB = { id: "claude-code", currentAccountScope: () => "acct-b" };

  // ① Explicit refresh moment -> deadline locked to it, auto unlock.
  cooldowns.recordFailure(model, "quota", { message: `insufficient_quota; quota resets at ${resetIso}` }, scopeA);
  const withReset = store.getActiveCooldown(model.id, { accountScope: "acct-a" });
  assert.equal(withReset.manualOnly, false);
  assert.equal(withReset.reason, "quota_depleted");
  assert.equal(withReset.untilMs, resetMs);

  // ② Confirmed billing stop with no refresh window -> finite cooldown.
  cooldowns.recordFailure(model, "quota", { message: "insufficient_quota: Upgrade billing" }, scopeB);
  const hardStop = store.getActiveCooldown(model.id, { accountScope: "acct-b" });
  assert.equal(hardStop.manualOnly, false);
  assert.equal(hardStop.reason, "balance_depleted");
  assert.ok(hardStop.untilMs > Date.now());

  // ③ Depletion wording without a refresh moment and without a hard stop -> default cycle + probe.
  const before = Date.now();
  cooldowns.recordFailure({ ...model, id: "cli:claude-code:other" }, "quota", { message: "insufficient_quota" }, scopeA);
  const soft = store.getActiveCooldown("cli:claude-code:other", { accountScope: "acct-a" });
  assert.equal(soft.manualOnly, false);
  assert.equal(soft.reason, "quota_depleted");
  assert.ok(soft.untilMs >= before + DEFAULT_COOLDOWN_MS - 5_000);

  // Scoped buckets survive a restart independently (Wave 2C #11).
  const reopened = new RelayStore(cwd);
  assert.equal(reopened.getActiveCooldown(model.id, { accountScope: "acct-a" }).untilMs, resetMs);
  assert.equal(reopened.getActiveCooldown(model.id, { accountScope: "acct-b" }).manualOnly, false);
  assert.equal(cooldownKey(model.id, "acct-a"), `${model.id}::acct-a`);

  // Legacy unscoped entries stay visible for every scope.
  const legacy = reopened.setCooldown("legacy-model", { untilMs: Date.now() + 60_000, reason: "rate_limit_reached" });
  assert.equal(reopened.getActiveCooldown("legacy-model", { accountScope: "acct-a" }), legacy);
});

// ── Pool A #7 ────────────────────────────────────────────────────────────────
await test("#7 Turn-1 forbids nested delegation and Codex disables the a-stand MCP at runtime only", TIMEOUT, (t) => {
  const prompt = applyTurn1CustomRules("Do the task", "RULES", true);
  assert.equal(prompt, "[Role Custom Rules]\nRULES\n[/Role Custom Rules]\n\nDo the task");
  const guarded = applyTurn1IsolationGuard(prompt, true);
  assert.match(guarded, /Nested Delegation Disabled/);
  assert.match(guarded, /a-stand/);
  assert.match(guarded, /agent_relay_ask/);
  assert.equal(applyTurn1IsolationGuard(guarded, true), guarded, "guard must be idempotent");
  assert.equal(applyTurn1IsolationGuard("Turn 2 prompt", false), "Turn 2 prompt");
  assert.ok(NO_NESTED_RELAY_RULE.includes("agent_relay_session"));

  const home = tempDir("astand-wave3b-codex-home-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Missing config.toml must not emit unknown mcp_servers.<name>.enabled=false (Codex exits code=1).
  const emptyArgs = buildCodexStartupArgs(false, { codexHome: home, dataDir: home });
  const roots = codexWritableRoots(home);
  assert.deepEqual(roots, [path.join(home, "extensions", "skills"), path.join(home, "handoff-logs")]);
  const writableRootsArg = emptyArgs.find((arg) => arg.startsWith("sandbox_workspace_write.writable_roots="));
  assert.deepEqual(JSON.parse(writableRootsArg.slice(writableRootsArg.indexOf("=") + 1)), roots);
  assert.equal(emptyArgs.includes("mcp_servers.a-stand.enabled=false"), false);
  assert.equal(emptyArgs.includes("mcp_servers.agent-relay.enabled=false"), false);
  assert.deepEqual(fs.readdirSync(home), []);

  // Only servers declared in config.toml are disabled at runtime (read-only inspection).
  const cfgPath = path.join(home, "config.toml");
  fs.writeFileSync(cfgPath, '[mcp_servers.a-stand]\nurl = "http://127.0.0.1:3426/mcp"\n', "utf8");
  const oneArgs = buildCodexStartupArgs(false, { codexHome: home });
  assert.ok(oneArgs.includes("mcp_servers.a-stand.enabled=false"), oneArgs.join(" "));
  assert.equal(oneArgs.includes("mcp_servers.agent-relay.enabled=false"), false);

  fs.writeFileSync(
    cfgPath,
    '[mcp_servers.a-stand]\nurl = "http://127.0.0.1:3426/mcp"\n[mcp_servers."agent-relay"]\ncommand = "node"\n',
    "utf8"
  );
  const bothArgs = buildCodexStartupArgs(false, { codexHome: home });
  assert.ok(bothArgs.includes("mcp_servers.a-stand.enabled=false"), bothArgs.join(" "));
  assert.ok(bothArgs.includes("mcp_servers.agent-relay.enabled=false"), bothArgs.join(" "));

  // A.stand must never touch an external user config file: no fs writes, no config path in argv.
  const source = fs.readFileSync(new URL("../src/engines/codex/connection.mjs", import.meta.url), "utf8");
  assert.equal(/writeFile|appendFile|createWriteStream/.test(source), false);
  assert.equal(bothArgs.some((arg) => arg.includes("config.toml")), false);
});

// ── Pool A #8 ────────────────────────────────────────────────────────────────
await test("#8 default role rules carry a generic read discipline and upgrade cleanly", TIMEOUT, () => {
  for (const role of ["oracle", "hephaestus"]) {
    const rules = defaultRoleRules(role);
    assert.match(rules, /读文件纪律/);
    assert.match(rules, /20～35 行/);
    assert.match(rules, /批量搜索/);
    assert.match(rules, /索引|代码地图/);
    assert.match(rules, /命令失败先查原因再重试/);
    const readRule = rules.split("\n").find((line) => line.includes("读文件纪律"));
    assert.doesNotMatch(readRule, /aoci/i, "the read-discipline rule must stay project-agnostic");
    assert.doesNotMatch(readRule, /docs\//);

    const lines = rules.split("\n");
    const readIndex = lines.findIndex((line) => line.includes("读文件纪律"));
    const legacy = [...lines.slice(0, readIndex), ...lines.slice(readIndex + 1)]
      .map((line, index) => line.replace(/^\d+\./, `${index + 1}.`))
      .join("\n");
    assert.equal(loadRoleRules(legacy, role), rules, "shipped legacy template upgrades");
    assert.equal(loadRoleRules(rules.split("\n").slice(0, -1).join("\n"), role), rules);
    assert.equal(loadRoleRules(rules, role), rules);
    assert.equal(loadRoleRules("my own rules", role), "my own rules");
    assert.equal(loadRoleRules("", role), "");
  }
  const rules = defaultRoleRules("hephaestus");
  assert.doesNotMatch(rules, /aoci|docs\//i);
  const previous = rules.replace(/^2\..*$/m, "2. 严禁修改 docs/ 活文档与 aoci*.txt 索引文件（由主 Agent 统一收口）。");
  assert.equal(loadRoleRules(previous, "hephaestus"), rules);
  assert.equal(loadRoleRules(previous + "\nCustom.", "hephaestus"), previous + "\nCustom.");
});

// ── Wave 2C #11 ──────────────────────────────────────────────────────────────
await test("#11 all isolated CLI engines persist their secondary accounts", TIMEOUT, (t) => {
  const cwd = tempDir("astand-wave3b-profiles-");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  assert.equal(ISOLATED_ENGINES.length, 11);
  assert.deepEqual([...CLI_PROFILE_ENGINES].sort(), [...ISOLATED_ENGINES].sort());

  const store = new RelayStore(cwd);
  for (const engineId of ISOLATED_ENGINES) {
    const added = store.addCliAccountProfile(engineId, `Second ${engineId}`);
    assert.equal(added.ok, true, `${engineId}: ${added.error || ""}`);
  }
  const reopened = new RelayStore(cwd);
  for (const engineId of ISOLATED_ENGINES) {
    const profiles = reopened.getCliAccountProfiles(engineId);
    assert.equal(profiles.length, 2, `${engineId} lost a profile after restart`);
    assert.equal(profiles[0].id, "default");
    assert.equal(profiles[1].label, `Second ${engineId}`);
  }
});

// ── Pool A #12 ───────────────────────────────────────────────────────────────
await test("#12 soft steer interrupts a non-Codex turn and resumes the same session", TIMEOUT, async (t) => {
  const cwd = tempDir("astand-wave3b-steer-");
  const modelId = "cli:claude-code:claude-opus-4-6";
  const store = new RelayStore(cwd);
  store.updateTopSettings({ enabled: true, lang: "en", longRunCheckinMin: 0 });
  store.updateTopSettings({ roles: { oracle: { queue: [modelId], selectionMode: "ordered", customRules: "" } } });
  const relay = new RelayOrchestrator(store, { record() {}, getSummary: () => ({}) });
  t.after(async () => {
    if (!relay.shuttingDown) await relay.shutdown();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const calls = [];
  let announceFirstTurn;
  const firstTurnStarted = new Promise((resolve) => { announceFirstTurn = resolve; });
  let releaseInterrupt;
  const interrupted = new Promise((resolve) => { releaseInterrupt = resolve; });
  relay.engines["claude-code"] = {
    id: "claude-code",
    currentAccountScope: () => "",
    runTurn: async (input) => {
      calls.push(input);
      input.onSessionReady?.("sess-1");
      if (calls.length === 1) {
        announceFirstTurn();
        await interrupted;
        return { text: "partial progress", sessionId: "sess-1", reused: false, elapsedMs: 1, usage: { cacheReported: false }, interrupted: true };
      }
      return { text: "corrected result", sessionId: "sess-1", reused: true, elapsedMs: 1, usage: { cacheReported: false } };
    },
    interruptTurn: async () => { releaseInterrupt(); return true; },
    shutdown: async () => {},
  };

  const started = await relay.ask({ cwd, prompt: "Long running task", role: "oracle", waitSec: 0 });
  assert.equal(started.status, "started", started.text);
  await firstTurnStarted;

  const steer = await relay.sessionAction({ action: "steer", jobId: started.jobId, message: "Focus on the parser module" });
  assert.equal(steer.ok, true, steer.text);
  assert.equal(steer.steerMode, "soft_steer");
  assert.equal(steer.sessionId, "sess-1");

  await waitFor(() => relay.jobs.get(started.jobId)?.status !== "running", "the steered job must settle");
  const job = relay.jobs.get(started.jobId);
  assert.equal(job.status, "completed", job.error || "");
  assert.equal(calls.length, 2, "the interrupted turn must be resumed exactly once");
  assert.equal(calls[1].existingSessionId, "sess-1");
  assert.equal(calls[1].requireResume, true);
  assert.match(calls[1].prompt, /Mid-run Correction from the Lead Agent/);
  assert.match(calls[1].prompt, /Focus on the parser module/);
  assert.match(calls[1].prompt, /partial progress/);
  assert.match(calls[0].prompt, /Nested Delegation Disabled/, "Turn 1 carries the anti-nesting guard");
  assert.doesNotMatch(calls[1].prompt, /Nested Delegation Disabled/, "Turn 2 keeps a stable prefix");
  assert.match(job.result.text, /corrected result/);
});

await test("soft steer rejects a different resumed session ID and preserves the original job and snapshot", TIMEOUT, async () => {
  const cwd = tempDir("astand-wave3b-steer-id-");
  const store = new RelayStore(cwd);
  store.updateTopSettings({ enabled: true, lang: "en", longRunCheckinMin: 0 });
  store.updateTopSettings({ roles: { oracle: { queue: ["cli:claude-code:claude-opus-4-6"] } } });
  const relay = new RelayOrchestrator(store, { record() {}, getSummary: () => ({}) });
  const originalId = "original-session";
  const foreignId = "foreign-session";
  const interruption = Promise.withResolvers();
  let jobId;
  let observed;
  const snapshot = () => JSON.parse(fs.readFileSync(path.join(cwd, "jobs", jobId + ".status.json"), "utf8"));
  relay.engines["claude-code"] = {
    id: "claude-code",
    async runTurn(input) {
      if (!input.requireResume) {
        input.onSessionReady(originalId);
        await interruption.promise;
        return { text: "partial progress", sessionId: originalId, interrupted: true };
      }
      assert.equal(input.existingSessionId, originalId);
      input.onSessionReady(foreignId);
      observed = [relay.jobs.get(jobId).sessionId, snapshot().sessionId];
      return { text: "foreign output", sessionId: foreignId, usage: { cacheReported: false } };
    },
    interruptTurn: async () => { interruption.resolve(); return true; },
    shutdown: async () => {},
  };
  try {
    const started = await relay.ask({ cwd, prompt: "Long running task", role: "oracle", waitSec: 0 });
    jobId = started.jobId;
    await waitFor(() => relay.jobs.get(jobId)?.sessionId === originalId, "first turn must publish its session");
    const steer = await relay.sessionAction({ action: "steer", jobId, message: "Change course" });
    assert.equal(steer.ok, true, steer.text);
    await waitFor(() => relay.jobs.get(jobId)?.status === "failed", "foreign resume must fail");
    assert.deepEqual(observed, [originalId, originalId]);
    assert.equal(relay.jobs.get(jobId).sessionId, originalId);
    assert.equal(snapshot().sessionId, originalId);
    assert.match(snapshot().error, /Soft steer could not resume session original-session/);
    assert.equal(store.getSessionById(foreignId), null);
  } finally {
    interruption.resolve();
    await relay.shutdown();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

await test("#12 engines without a resumable session are refused instead of silently ignored", TIMEOUT, async (t) => {
  const cwd = tempDir("astand-wave3b-steer-refuse-");
  const store = new RelayStore(cwd);
  const relay = new RelayOrchestrator(store, { record() {}, getSummary: () => ({}) });
  t.after(async () => {
    if (!relay.shuttingDown) await relay.shutdown();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const job = {
    jobId: "job_fake",
    status: "running",
    role: "oracle",
    slot: "default",
    cwd,
    engine: "universal-headless",
    modelId: "cli:universal-headless:mock-model",
    sessionId: "",
    activities: [],
    waiters: [],
  };
  relay.jobs.set(job.jobId, job);
  const result = await relay.sessionAction({ action: "steer", jobId: job.jobId, message: "change course" });
  assert.equal(result.ok, false);
  assert.equal(result.steerMode, "unsupported");
  assert.match(result.text, /universal-headless/);
  const headless = new UniversalHeadlessEngine({ id: job.engine });
  relay.engines[job.engine] = headless;
  job.sessionId = "non-resumable-placeholder";
  const interrupt = t.mock.method(headless, "interruptTurn", async () => true);
  const refused = await relay.sessionAction({ action: "steer", jobId: job.jobId, message: "change course" });
  assert.equal(refused.steerMode, "unsupported");
  assert.equal(interrupt.mock.callCount(), 0);
});

await test("confirmed Claude process cancellation resumes the first-turn session and refuses the fourth correction", TIMEOUT, async () => {
  const cwd = tempDir("astand-steer-limit-");
  const modelId = "cli:claude-code:claude-opus-4-6";
  const store = new RelayStore(cwd);
  store.updateTopSettings({ enabled: true, longRunCheckinMin: 0, roles: { oracle: { queue: [modelId] } } });
  const relay = new RelayOrchestrator(store, { record() {} });
  const calls = [];
  let active;
  let refusals = 1;
  relay.engines["claude-code"] = {
    runTurn(input) {
      calls.push(input);
      input.onSessionReady("original-first-turn-session");
      return new Promise((resolve, reject) => { active = { resolve, reject }; });
    },
    async interruptTurn(sid) {
      assert.equal(sid, "original-first-turn-session");
      if (refusals-- > 0) return false;
      active.reject(new Error("claude exited (null):"));
      await delay(10);
      return { verified: true, exited: true };
    },
    shutdown() { active?.reject(new Error("fixture shutdown")); },
  };
  try {
    const { jobId } = await relay.ask({ cwd, prompt: "First turn", role: "oracle", waitSec: 0 });
    await waitFor(() => calls.length === 1, "first turn should acquire a session ID");
    const steer = () => relay.sessionAction({ action: "steer", jobId, message: "Correct course" });
    assert.equal((await steer()).ok, false);
    for (let round = 1; round <= 3; round++) {
      assert.equal((await steer()).ok, true);
      await waitFor(() => calls.length === round + 1, "correction should resume after cancellation");
      assert.equal(calls[round].existingSessionId, "original-first-turn-session");
      assert.equal(calls[round].requireResume, true);
    }
    const rejected = await steer();
    assert.equal(rejected.ok, false);
    assert.equal(rejected.steerMode, "limit");
    active.resolve({ sessionId: "original-first-turn-session", text: "done", usage: { cacheReported: false } });
    assert.equal((await relay.poll(jobId, { waitSec: 2 })).status, "completed");
    assert.equal(calls.length, 4);
  } finally {
    await relay.shutdown();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

await test("#12 steer prompt keeps the correction and drops unrelated noise", TIMEOUT, () => {
  const prompt = buildSoftSteerPrompt("Only touch src/core", "x".repeat(4000));
  assert.match(prompt, /Only touch src\/core/);
  assert.ok(prompt.length < 2_000, "the continuation prompt must stay small");
  assert.match(prompt, /Do not restart from scratch/);
});

clearTimeout(watchdog);
