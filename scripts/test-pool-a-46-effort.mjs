import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RelayOrchestrator, summarizeJobPerf } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { registerAskTool } from "../src/daemon/mcp-tools/ask.mjs";
import { advertisedAcpEffort, parseAcpEffortOptions, recognizedEffortTier, resolveAcpEffortCandidates } from "../src/engines/acp/config-options.mjs";
import { buildClaudeCodeArgs, claudeNativeEffort } from "../src/engines/claude-code.mjs";
import { mapCodexEffort, runCodexReview } from "../src/engines/codex/turn.mjs";
import { runAcpTurn } from "../src/engines/acp/turn.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";

const TIMEOUT = { timeout: 30_000 };

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-pool-a-46-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

await test("Codex: max -> xhigh, other tiers pass through, illegal never drops to low", TIMEOUT, () => {
  assert.equal(mapCodexEffort("max"), "xhigh");
  assert.equal(mapCodexEffort("high"), "high");
  assert.equal(mapCodexEffort("medium"), "medium");
  assert.equal(mapCodexEffort("low"), "low");
  assert.equal(mapCodexEffort("bogus"), "medium");
  assert.notEqual(mapCodexEffort("bogus"), "low");
  assert.equal(mapCodexEffort("off"), "low", "legacy off reads as low via the shared contract");
  assert.equal(mapCodexEffort(undefined), "medium");
});

await test("Claude Code: --effort value keeps max and normalises legacy/invalid inputs", TIMEOUT, () => {
  assert.equal(claudeNativeEffort("max"), "max");
  assert.equal(claudeNativeEffort("high"), "high");
  assert.equal(claudeNativeEffort("medium"), "medium");
  assert.equal(claudeNativeEffort("low"), "low");
  assert.equal(claudeNativeEffort("off"), "low");
  assert.equal(claudeNativeEffort("bogus"), "medium");
  assert.equal(claudeNativeEffort(undefined), null, "omitted tier omits the flag entirely");
  assert.equal(claudeNativeEffort(""), null);

  const args = buildClaudeCodeArgs({ role: "oracle", model: { modelName: "m1" }, effort: "max",
    spec: { developerInstructions: "sys" } });
  assert.equal(args[args.indexOf("--effort") + 1], "max", "spawn argv actually contains --effort max");
  const noEffortArgs = buildClaudeCodeArgs({ role: "oracle", spec: { developerInstructions: "sys" } });
  assert.equal(noEffortArgs.includes("--effort"), false);
});

await test("ACP: dynamic configOptions matched nearest-top by advertised option id", TIMEOUT, () => {
  const thoughtLevel = advertisedAcpEffort([
    { id: "model", category: "model", options: [{ value: "m1" }] },
    { id: "thought_level", options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }] },
  ]);
  assert.equal(thoughtLevel.id, "thought_level");
  assert.equal(resolveAcpEffortCandidates("max", thoughtLevel.values)[0], "xhigh",
    "max against an xhigh-topped thought_level selects xhigh, not high");
  assert.deepEqual(resolveAcpEffortCandidates("max", thoughtLevel.values), ["xhigh", "high"],
    "max收口于顶档：绝不继续降到 low");
  assert.deepEqual(resolveAcpEffortCandidates("high", thoughtLevel.values), ["high", "xhigh"]);
  assert.equal(resolveAcpEffortCandidates("high", ["low", "medium", "high", "max"]).includes("low"), false,
    "high 请求的候选不向下降档");

  const effortOpt = advertisedAcpEffort([
    { id: "effort", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
  ]);
  assert.equal(effortOpt.id, "effort");
  assert.equal(resolveAcpEffortCandidates("max", effortOpt.values)[0], "high");
  assert.equal(resolveAcpEffortCandidates("medium", effortOpt.values)[0], "medium");

  const spaced = parseAcpEffortOptions([
    { id: "reasoning_effort", options: [{ value: "off" }, { value: "low" }, { value: "high" }, { value: "max" }] },
  ]);
  assert.equal(resolveAcpEffortCandidates("max", spaced)[0], "max");
  assert.equal(resolveAcpEffortCandidates("high", spaced)[0], "high");
  assert.equal(resolveAcpEffortCandidates("medium", spaced)[0], "high", "medium climbs to nearest advertised tier above");
  assert.equal(resolveAcpEffortCandidates("low", spaced)[0], "low");
  assert.equal(resolveAcpEffortCandidates("off", spaced)[0], "low",
    "legacy off is normalised to low and never selects the upstream minimum/off path first");

  assert.deepEqual(resolveAcpEffortCandidates("max", null).slice(0, 3), ["max", "xhigh", "high"]);
  assert.equal(resolveAcpEffortCandidates("bogus", null)[0], "medium");

  // Legacy off / disable-only upstream: never re-select a disabled tier.
  assert.equal(resolveAcpEffortCandidates("off", spaced).includes("off"), false);
  assert.deepEqual(resolveAcpEffortCandidates("off", ["off"]), []);
  assert.deepEqual(resolveAcpEffortCandidates("low", ["off", "none", "minimum"]), []);

  // Sentinel boundary: unrecognised upstream strings are dropped, never candidates.
  const SENTINEL = "sk-SENTINEL-12345";
  assert.deepEqual(resolveAcpEffortCandidates("max", [SENTINEL, "low", "high"]), ["high"]);
  assert.deepEqual(resolveAcpEffortCandidates("max", [SENTINEL]), []);
  assert.equal(recognizedEffortTier(SENTINEL), null);
  assert.equal(recognizedEffortTier("HIGH"), "high");
  assert.equal(recognizedEffortTier("normal"), "medium");
  assert.equal(recognizedEffortTier("off"), null);
});

const TOOL_THEN_REASONING_ERROR_FIXTURE = String.raw`
import fs from "node:fs";
import readline from "node:readline";
const [journal] = process.argv.slice(2);
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
let session = 0;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  fs.appendFileSync(journal, JSON.stringify({ method, params }) + "\n");
  const reply = (result = {}) => send({ id, result });
  if (method === "initialize") return reply({ protocolVersion: 1 });
  if (method === "session/new") return reply({ sessionId: "session-" + ++session });
  if (method !== "session/prompt") return reply();
  if (session === 1) {
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "tool_call", toolCallId: "tool-1", title: "read_file", kind: "read",
    } } });
    return send({ id, error: {
      code: -32603, message: "Internal error", data: { details: "Invalid model reasoning" },
    } });
  }
  send({ method: "session/update", params: { sessionId: params.sessionId, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "should not happen" },
  } } });
  reply({ stopReason: "end_turn" });
});
`;

await test("Universal ACP: an Invalid-reasoning failure after tool execution is not blindly replayed", TIMEOUT, async (t) => {
  const dir = temporary(t);
  const fixture = path.join(dir, "tool-acp.mjs");
  const journal = path.join(dir, "journal.jsonl");
  fs.writeFileSync(fixture, TOOL_THEN_REASONING_ERROR_FIXTURE);
  const engine = new UniversalAcpEngine({ id: "minimax", readOnlyMode: "plan", writeMode: "default", args: [fixture, journal] },
    () => ({ command: process.execPath }));
  try {
    await assert.rejects(
      engine.runTurn({ cwd: dir, role: "oracle", model: { modelName: "fixture-model" }, prompt: "go",
        effort: "high", signal: AbortSignal.timeout(10_000), absoluteTimeoutMs: 5_000 }),
      (error) => {
        assert.match(error.message, /Invalid model reasoning/);
        assert.equal(error.acpToolsExecuted, true, "the failed turn executed a tool");
        return true;
      },
    );
    const calls = fs.readFileSync(journal, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(calls.filter(({ method }) => method === "session/new").length, 1);
    assert.equal(calls.filter(({ method }) => method === "session/prompt").length, 1,
      "no stripped retry may replay a turn that already ran tools");
  } finally {
    assert.equal((await engine.shutdown()).verified, true);
  }
});

const SENTINEL_FIXTURE = String.raw`
import fs from "node:fs";
import readline from "node:readline";
const [journal] = process.argv.slice(2);
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
let session = 0;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  fs.appendFileSync(journal, JSON.stringify({ method, params }) + "\n");
  const reply = (result = {}) => send({ id, result });
  if (method === "initialize") return reply({ protocolVersion: 1 });
  if (method === "session/new") return reply({ sessionId: "session-" + ++session, configOptions: [
    { id: "custom-reasoning", category: "reasoning_effort", options: [{ value: "sk-SENTINEL-12345" }] },
  ] });
  if (method !== "session/prompt") return reply();
  send({ method: "session/update", params: { sessionId: params.sessionId, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" },
  } } });
  reply({ stopReason: "end_turn" });
});
`;

await test("ACP sentinel effort string never reaches appliedEffort or the wire", TIMEOUT, async (t) => {
  const dir = temporary(t);
  const fixture = path.join(dir, "sentinel-acp.mjs");
  const journal = path.join(dir, "journal.jsonl");
  fs.writeFileSync(fixture, SENTINEL_FIXTURE);
  const engine = new UniversalAcpEngine({ id: "minimax", readOnlyMode: "plan", writeMode: "default", args: [fixture, journal] },
    () => ({ command: process.execPath }));
  try {
    const result = await engine.runTurn({ cwd: dir, role: "oracle", model: { modelName: "fixture-model" },
      prompt: "go", effort: "max", signal: AbortSignal.timeout(10_000), absoluteTimeoutMs: 5_000 });
    assert.equal(result.appliedEffort, "unapplied");
    assert.equal(JSON.stringify(result).includes("sk-SENTINEL-12345"), false,
      "sentinel must not appear anywhere in the result that telemetry persists");
    const calls = fs.readFileSync(journal, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(
      calls.filter(({ method, params }) => method === "session/set_config_option" && params.configId === "custom-reasoning"),
      [], "the sentinel value is never sent back upstream either");
  } finally {
    assert.equal((await engine.shutdown()).verified, true);
  }
});

await test("runAcpTurn normal completion reports unapplied when no recognised effort was applied", TIMEOUT, async (t) => {
  const dir = temporary(t);
  const SENTINEL = "sk-SENTINEL-12345";
  async function runScenario({ advertisedValues, rejectEffortConfig }) {
    const calls = [];
    const state = {
      agentVersion: "test",
      dshHome: dir,
      stderrRing: [],
      loadedSessions: new Set(),
      sessionRoles: new Map(),
      listeners: new Map(),
      sessionEffortOptions: new Map(),
      earlyCancelSessions: new Set(),
      request: async (method, params = {}) => {
        calls.push({ method, params });
        if (method === "session/new") {
          return { sessionId: "sess-1", configOptions: [
            { id: "reasoning_effort", options: advertisedValues.map((value) => ({ value })) },
          ] };
        }
        if (method === "session/set_config_option") {
          if (rejectEffortConfig && params.configId === "reasoning_effort") {
            throw new Error("upstream rejected reasoning_effort config");
          }
          return {};
        }
        if (method === "session/prompt") {
          state.listeners.get(params.sessionId)?.({
            method: "session/update",
            params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "done" },
            } },
          });
          return { stopReason: "end_turn" };
        }
        return {};
      },
    };
    const deps = {
      getClient: async () => state,
      acquireGuard: (sessionId) => ({
        acquired: true,
        guard: { sessionId, settled: { resolve() {} }, stopDone: { resolve() {} } },
      }),
      releaseGuard() {},
      sendCancel() {},
      readProjectionRecord: () => null,
      countTurnEnds: () => 0,
      readSessionCacheUsage: async () => null,
      readFreshProjectionSample: async () => null,
    };
    const result = await runAcpTurn({ id: "deepseek-harness", cancelMs: 1000 }, deps, {
      cwd: dir, role: "oracle", model: { modelName: "m1" }, effort: "max", prompt: "go",
      onActivity() {}, signal: AbortSignal.timeout(10_000),
      idleTimeoutMs: 5_000, absoluteTimeoutMs: 5_000,
    });
    return { result, calls };
  }

  // Upstream advertises only a sentinel value: no candidate exists, nothing is sent,
  // and the normal (non-interrupted) completion must not fall back to the requested tier.
  const sentinelOnly = await runScenario({ advertisedValues: [SENTINEL], rejectEffortConfig: false });
  assert.equal(sentinelOnly.result.text, "done");
  assert.equal(sentinelOnly.result.appliedEffort, "unapplied",
    "sentinel-only upstream must report unapplied on the success path, not the requested max");
  assert.equal(JSON.stringify(sentinelOnly.result).includes(SENTINEL), false,
    "sentinel must not be returned or persisted anywhere in the result");
  assert.deepEqual(
    sentinelOnly.calls.filter(({ method, params }) => method === "session/set_config_option" && params.configId === "reasoning_effort").map(({ params }) => params.value),
    [], "no recognised candidate means no effort config is sent upstream");

  // Every recognised config request is rejected: max is attempted only inside the top band,
  // the prompt still completes normally, and the result stays honestly unapplied.
  const allRejected = await runScenario({ advertisedValues: ["low", "high", "xhigh", "max"], rejectEffortConfig: true });
  assert.equal(allRejected.result.text, "done");
  assert.equal(allRejected.result.appliedEffort, "unapplied",
    "all-rejected effort config must report unapplied on the success path, not the requested max");
  assert.deepEqual(
    allRejected.calls.filter(({ method, params }) => method === "session/set_config_option" && params.configId === "reasoning_effort").map(({ params }) => params.value),
    ["max", "xhigh", "high"], "max attempts stay inside the top band and never descend to low");
});

await test("Codex review/start sends no unsupported effort and honestly reports unapplied", TIMEOUT, async () => {
  async function fakeReview(effort) {
    const engine = { turnListeners: new Map(), activeTurns: new Map(), stderrRing: [], dataDir: "" };
    const captured = {};
    const ctx = {
      ensureThread: async () => ({ sessionId: "thread-1", reused: false, resolvedModel: "gpt-x" }),
      request: async (method, params) => {
        captured.method = method;
        captured.params = params;
        setTimeout(() => engine.turnListeners.get("thread-1")?.({
          method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } },
        }), 0);
        return { turn: { id: "turn-1" } };
      },
      setActiveTurnId() {},
      classifyError: (message) => new Error(message),
    };
    const options = { cwd: process.cwd(), model: { modelName: "gpt-x" }, target: { type: "uncommittedChanges" } };
    if (effort !== undefined) options.effort = effort;
    const result = await runCodexReview(engine, ctx, options);
    return { captured, result };
  }

  const withMax = await fakeReview("max");
  assert.equal(withMax.captured.method, "review/start");
  assert.equal("effort" in withMax.captured.params, false,
    "review/start (codex-cli 0.172.0) accepts only threadId/target/delivery");
  assert.deepEqual(Object.keys(withMax.captured.params).sort(), ["delivery", "target", "threadId"]);
  assert.equal(withMax.result.appliedEffort, "", "native review never claims the requested tier was applied");

  const without = await fakeReview(undefined);
  assert.equal("effort" in without.captured.params, false);
  assert.equal(without.result.appliedEffort, "");
});

await test("ask MCP review branch forwards a normalised effort, and omits it when absent", TIMEOUT, async () => {
  let handler = null;
  const server = { registerTool(_name, _schema, fn) { handler = fn; } };
  const seen = [];
  registerAskTool(server, {
    orchestrator: { ask: async (args) => { seen.push(args); return { status: "completed", text: "ok" }; } },
    clientContext: () => ({}),
    recordCall() {},
    getStrategyVersion: () => 1,
    syncStrategy: async () => ({ status: "unchanged" }),
  });
  assert.equal(typeof handler, "function");

  await handler({ mode: "review", cwd: "C:\\repo", effort: "max" }, {});
  assert.equal(seen.at(-1).effort, "max");

  await handler({ mode: "review", cwd: "C:\\repo" }, {});
  assert.equal("effort" in seen.at(-1), false, "absent effort keeps the role default downstream");

  await handler({ mode: "review", cwd: "C:\\repo", effort: "off" }, {});
  assert.equal(seen.at(-1).effort, "low");
});

await test("orchestrator review passes effort to the engine and notes an unapplied tier explicitly", TIMEOUT, async (t) => {
  const dir = temporary(t);
  const store = new RelayStore(dir);
  store.updateTopSettings({
    enabled: true,
    roles: { oracle: { queue: ["cli:codex:test-primary"], customRules: "Read the brief." } },
  });
  const telemetryRecords = [];
  const perfRecords = [];
  const relay = new RelayOrchestrator(store, {
    record(entry) { telemetryRecords.push(entry); },
    recordJobPerf(entry) { perfRecords.push(entry); },
    getSummary() { return {}; },
  });
  t.after(async () => { await relay.shutdown(); });
  const reviewCalls = [];
  let appliedEffortToReport = "";
  relay.engines.codex = {
    id: "codex",
    async readRateLimits() { return null; },
    async runReview(options) {
      reviewCalls.push(options);
      options.onSessionReady?.("review-session");
      return {
        sessionId: "review-session", text: "review ok", resolvedModel: options.model.modelName,
        elapsedMs: 1, usage: { cacheReported: false },
        ...(appliedEffortToReport ? { appliedEffort: appliedEffortToReport } : {}),
      };
    },
  };

  const unapplied = await relay.ask({ mode: "review", cwd: dir, effort: "max", waitSec: 3 });
  assert.equal(unapplied.status, "completed", unapplied.text);
  assert.equal(reviewCalls[0].effort, "max", "review mode forwards the requested tier to the engine");
  assert.match(unapplied.text, /该引擎 review 未应用档位/, "receipt states the tier was not applied");
  assert.equal(unapplied.appliedEffort, "", "orchestrator must not backfill the requested tier as applied");
  assert.equal(unapplied.requestedEffort, "max", "the requested tier is still visible as requested");
  // Receipt, telemetry and the real job-perf projection (via markJobTerminal ->
  // summarizeJobPerf) must agree: requested=max everywhere, applied stays empty.
  const reviewTelemetry = telemetryRecords.find((r) => r.jobId === unapplied.jobId && r.jobKind === "review");
  assert.ok(reviewTelemetry, "review telemetry record was written");
  assert.equal(reviewTelemetry.requestedEffort, "max");
  assert.equal(reviewTelemetry.appliedEffort, "", "telemetry must not claim the requested tier was applied");
  const unappliedPerf = perfRecords.find((r) => r.jobId === unapplied.jobId);
  assert.ok(unappliedPerf, "job-perf record was written through the real terminal projection");
  assert.equal(unappliedPerf.requestedEffort, "max");
  assert.equal(unappliedPerf.appliedEffort, "", "job-perf must not backfill the requested tier as applied");

  appliedEffortToReport = "xhigh";
  const applied = await relay.ask({ mode: "review", cwd: dir, effort: "max", waitSec: 3 });
  assert.equal(applied.status, "completed", applied.text);
  assert.doesNotMatch(applied.text, /未应用档位/);
  const appliedPerf = perfRecords.find((r) => r.jobId === applied.jobId);
  assert.ok(appliedPerf, "applied review also writes a job-perf record");
  assert.equal(appliedPerf.requestedEffort, "max");
  assert.equal(appliedPerf.appliedEffort, "xhigh");

  // summarizeJobPerf projection contract: an explicit "" or "unapplied" is preserved
  // verbatim; only a genuinely missing field (old records) falls back to the request.
  const base = { jobId: "j", requestedEffort: "max", startedAt: 1000, finishedAt: 2000 };
  assert.equal(summarizeJobPerf({ ...base, appliedEffort: "" }).appliedEffort, "");
  assert.equal(summarizeJobPerf({ ...base, appliedEffort: "unapplied" }).appliedEffort, "unapplied");
  assert.equal(summarizeJobPerf({ ...base }).appliedEffort, "max",
    "legacy records with no appliedEffort field keep the old projection fallback");
  assert.equal(summarizeJobPerf({ ...base, appliedEffort: null }).appliedEffort, "max");
});
