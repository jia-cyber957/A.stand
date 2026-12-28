// Pool B Track 4 — Item #4: CodeBuddy local JSONL usage backfill contracts.
// Offline: fixtures under a temp dir, no real CLI account, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  aggregateCodebuddyUsage,
  countCodebuddyUsageSteps,
  encodeCodebuddyProjectDir,
  findCodebuddySessionFile,
  parseCodebuddyUsageLines,
  readCodebuddyTurnUsage,
  resolveCodebuddyHome,
} from "../src/engines/acp/codebuddy-usage.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { SLOT_TIER_HOT } from "../src/engines/acp-base/pool.mjs";
import { normalizeCwd } from "../src/engines/universal-acp/env.mjs";

const TIMEOUT = { timeout: 20_000 };
const cleanup = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });

function usageLine({ requestId, stepSeq, messageId, raw, usage, type = "assistant" }) {
  const providerData = {
    ...(requestId && { conversationRequestId: requestId }),
    ...(stepSeq !== undefined && { stepSeq }),
    ...(messageId && { messageId }),
    ...(raw && { rawUsage: raw }),
    ...(usage && { usage }),
  };
  return JSON.stringify({ type, providerData });
}

const MOCK_TURN_TWO = [
  usageLine({
    requestId: "turn-2",
    stepSeq: 10,
    raw: {
      prompt_tokens: 300, prompt_cache_hit_tokens: 100, completion_tokens: 50,
      completion_thinking_tokens: 5, credit: 0.02,
    },
  }),
  usageLine({
    requestId: "turn-2",
    stepSeq: 11,
    raw: { prompt_tokens: 200, cache_read_input_tokens: 50, completion_tokens: 20, credit: 0.01 },
  }),
];

function createFakeAcp({ sessionId, configOptions = [], onPrompt }) {
  const state = {
    initialized: true, closing: null, inUse: 0, slotTier: SLOT_TIER_HOT,
    proc: { pid: 424242, killed: false, exitCode: null, signalCode: null, stdin: { end() {} }, once() {}, off() {} },
    cwdKey: "", poolKey: "", cwd: "", extraArgs: [], proxyFingerprint: null,
    budgetTicket: { touch() {}, setTier() {}, release() {}, quarantine() {} },
    afterglow: new Map(), turns: new Map(), promptGenerations: new Map(),
    readOnlyModes: new Map(), listeners: new Map(), sessionRoles: new Map(),
    sessions: new Set(), sessionConfigOptions: new Map(), pending: new Map(),
    stderrRing: [], oraclePermissionAudit: [], calls: [],
    async request(method, params) {
      state.calls.push({ method, params });
      if (method === "session/new") return { sessionId, configOptions };
      if (method === "session/set_config_option") return { configOptions };
      if (method === "session/prompt") {
        await onPrompt?.(state, params);
        state.listeners.get(params.sessionId)?.({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "ok" } } },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    },
    sendRaw() {},
  };
  return state;
}

async function runEngine(t, engineId, { cwd, home, transcript }) {
  const previousHome = process.env.CODEBUDDY_HOME;
  process.env.CODEBUDDY_HOME = home;
  const state = createFakeAcp({
    sessionId: "ses_cb_backfill",
    onPrompt: async () => {
      if (transcript) fs.appendFileSync(transcript, MOCK_TURN_TWO.join("\n") + "\n");
    },
  });
  const engine = new UniversalAcpEngine({
    id: engineId,
    labelEn: engineId,
    protocol: "acp",
    command: process.execPath,
    args: [],
    readOnlyMode: "plan",
    writeMode: "build",
    capabilities: { streaming: true, models: true, sessions: true, tools: true, permissions: true },
  }, () => ({ command: process.execPath }));
  const { key } = normalizeCwd(cwd);
  state.cwdKey = key;
  state.poolKey = key;
  state.cwd = path.resolve(cwd);
  engine.clients.set(key, state);
  try {
    const result = await engine.runTurn({
      cwd,
      role: "hephaestus",
      sandbox: "workspace-write",
      model: { modelName: `${engineId}-fixture` },
      prompt: "hello",
      idleTimeoutMs: 10_000,
      absoluteTimeoutMs: 12_000,
    });
    return { result, calls: state.calls };
  } finally {
    clearTimeout(state.idleTimer);
    engine.clients.clear();
    engine.sessions.clear();
    engine.busy.clear();
    if (previousHome === undefined) delete process.env.CODEBUDDY_HOME;
    else process.env.CODEBUDDY_HOME = previousHome;
  }
}

function fixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  t.after(() => cleanup(dir));
  const cwd = path.join(dir, "workspace");
  fs.mkdirSync(cwd, { recursive: true });
  return { dir, cwd };
}

test("project dir encoding matches CodeBuddy naming and home resolution is explicit", () => {
  assert.equal(encodeCodebuddyProjectDir("C:\\Users\\example\\proj"), "c-Users-example-proj");
  assert.equal(encodeCodebuddyProjectDir("D:\\Work\\Repo\\"), "d-Work-Repo");
  assert.equal(encodeCodebuddyProjectDir("/home/user/proj/"), "-home-user-proj");
  assert.equal(encodeCodebuddyProjectDir("   "), "");
  assert.equal(resolveCodebuddyHome("  /tmp/custom  "), "/tmp/custom");
});

test("multi-step single turn sums all provider usage fields and deduplicates steps", () => {
  const lines = [
    usageLine({
      requestId: "req-1",
      stepSeq: 1,
      raw: {
        prompt_tokens: 1200,
        prompt_cache_hit_tokens: 800,
        cache_creation_input_tokens: 100,
        completion_tokens: 300,
        completion_thinking_tokens: 40,
        credit: 0.125,
      },
    }),
    // Duplicate (conversationRequestId, stepSeq) replaces the earlier step instead of adding.
    usageLine({
      requestId: "req-1",
      stepSeq: 1,
      raw: {
        prompt_tokens: 1200,
        prompt_cache_hit_tokens: 800,
        cache_creation_input_tokens: 100,
        completion_tokens: 300,
        completion_thinking_tokens: 40,
        credit: 0.125,
      },
    }),
    usageLine({
      requestId: "req-1",
      stepSeq: 2,
      raw: { prompt_tokens: 500, cache_read_input_tokens: 200, completion_tokens: 80, credit: 0.05 },
    }),
    usageLine({
      requestId: "req-1",
      stepSeq: 3,
      raw: {
        prompt_tokens: 700,
        prompt_tokens_details: { cached_tokens: 350 },
        completion_tokens: 50,
        completion_thinking_tokens: 10,
        credit: 0.25,
      },
    }),
    usageLine({
      messageId: "msg-1",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        inputTokensDetails: [{ cached_tokens: 30 }],
        outputTokensDetails: [{ reasoning_tokens: 2 }],
      },
    }),
    usageLine({ messageId: "msg-1", usage: {
      inputTokens: 100, outputTokens: 20,
      inputTokensDetails: [{ cached_tokens: 30 }], outputTokensDetails: [{ reasoning_tokens: 2 }],
    } }),
    JSON.stringify({ type: "user", message: "no usage here" }),
    '{"rawUsage": broken',
    "",
  ].join("\n");

  const steps = parseCodebuddyUsageLines(lines);
  assert.equal(steps.length, 4, "3 request steps + 1 message step after deduplication");
  assert.deepEqual(steps.map((step) => step.key), ["req-1:1", "req-1:2", "req-1:3", "message:msg-1"]);
  assert.equal(steps[0].inputTokens, 1200);
  assert.equal(steps[0].cachedInputTokens, 800);
  assert.equal(steps[0].cacheWriteInputTokens, 100);
  assert.equal(steps[0].outputTokens, 300);
  assert.equal(steps[0].thinkingTokens, 40);
  assert.equal(steps[0].credit, 0.125);
  assert.equal(steps[1].cachedInputTokens, 200);
  assert.equal(steps[2].cachedInputTokens, 350);
  assert.equal(steps[3].inputTokens, 100);
  assert.equal(steps[3].outputTokens, 20);
  assert.equal(steps[3].cachedInputTokens, 30);
  assert.equal(steps[3].thinkingTokens, 2);

  assert.deepEqual(aggregateCodebuddyUsage(steps), {
    inputTokens: 2500,
    cachedInputTokens: 1380,
    cacheWriteInputTokens: 100,
    outputTokens: 450,
    totalTokens: 2950,
    thinkingTokens: 52,
    credit: 0.425,
    stepCount: 4,
  });
});

test("reasoning token variants and explicit total_tokens are preserved without fabrication", () => {
  const [details] = parseCodebuddyUsageLines(usageLine({
    messageId: "msg-reason",
    raw: { prompt_tokens: 40, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 7 }, total_tokens: 49 },
  }));
  assert.equal(details.thinkingTokens, 7);
  assert.equal(details.totalTokens, 49);
  assert.equal(aggregateCodebuddyUsage([details]).totalTokens, 49);

  const [empty] = parseCodebuddyUsageLines(JSON.stringify({ type: "assistant", providerData: { messageId: "m", rawUsage: { prompt_tokens: 0, prompt_cache_hit_tokens: 0, completion_tokens: 0 } } }));
  assert.equal(empty.inputTokens, 0);
  assert.equal(empty.cachedInputTokens, 0);
  assert.equal(empty.outputTokens, 0);
  const aggregateEmpty = aggregateCodebuddyUsage([empty]);
  assert.equal(aggregateEmpty.inputTokens, 0);
  assert.equal(aggregateEmpty.cachedInputTokens, 0);
  assert.equal(aggregateEmpty.outputTokens, 0);
  assert.equal(aggregateEmpty.totalTokens, 0);
  assert.equal(aggregateEmpty.credit, 0);
});

test("multi-turn delta isolation only sums steps appended after the recorded count", async (t) => {
  const { dir, cwd } = fixture(t, "astand-cb-delta-");
  const home = path.join(dir, "home");
  const sessionId = "session-delta-1";
  const projectDir = path.join(home, "projects", encodeCodebuddyProjectDir(cwd));
  fs.mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, usageLine({
    requestId: "turn-1",
    stepSeq: 1,
    raw: { prompt_tokens: 1000, prompt_cache_hit_tokens: 400, completion_tokens: 100, credit: 0.1 },
  }) + "\n");
  assert.equal(countCodebuddyUsageSteps(sessionId, cwd, { codebuddyHome: home }), 1);

  fs.appendFileSync(file, [
    usageLine({ requestId: "turn-2", stepSeq: 2, raw: { prompt_tokens: 300, prompt_cache_hit_tokens: 100, completion_tokens: 50, credit: 0.02 } }),
    usageLine({ requestId: "turn-2", stepSeq: 3, raw: { prompt_tokens: 200, cache_read_input_tokens: 50, completion_tokens: 20, credit: 0.01 } }),
  ].join("\n") + "\n");

  const delta = await readCodebuddyTurnUsage(sessionId, cwd, 1, { codebuddyHome: home, waitMs: 100, pollMs: 10 });
  assert.ok(delta, "new steps must be returned");
  assert.equal(delta.file, file);
  assert.equal(delta.steps.length, 2);
  assert.equal(delta.usage.inputTokens, 500, "turn-1 prompt tokens must not leak into turn 2");
  assert.equal(delta.usage.cachedInputTokens, 150);
  assert.equal(delta.usage.outputTokens, 70);
  assert.equal(delta.usage.credit, 0.03);

  const none = await readCodebuddyTurnUsage(sessionId, cwd, 3, { codebuddyHome: home, waitMs: 30, pollMs: 10 });
  assert.equal(none, null, "no appended steps means no fabricated usage");
});

test("directory scan fallback finds the session when the encoded cwd differs slightly", (t) => {
  const { dir } = fixture(t, "astand-cb-scan-");
  const home = path.join(dir, "home");
  const sessionId = "session-scan-1";
  // Direct encoding would be d-Work-Repo, but CodeBuddy wrote a slightly different project folder name.
  const stored = path.join(home, "projects", "d-work-repo-legacy", `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(stored), { recursive: true });
  fs.writeFileSync(stored, usageLine({ requestId: "r", stepSeq: 1, raw: { prompt_tokens: 10 } }) + "\n");

  assert.equal(encodeCodebuddyProjectDir("D:\\Work\\Repo"), "d-Work-Repo");
  assert.equal(findCodebuddySessionFile(sessionId, "D:\\Work\\Repo", { codebuddyHome: home }), stored);
  assert.equal(findCodebuddySessionFile(sessionId, "D:\\Other\\Place", { codebuddyHome: home }), stored);
  assert.equal(findCodebuddySessionFile("../escape", "D:\\Work\\Repo", { codebuddyHome: home }), "");
  assert.equal(findCodebuddySessionFile("a/b", "D:\\Work\\Repo", { codebuddyHome: home }), "");
});

test("missing transcript or non-CodeBuddy engine returns null cleanly without estimates", async (t) => {
  const { dir, cwd } = fixture(t, "astand-cb-missing-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  assert.equal(findCodebuddySessionFile("missing-sid", cwd, { codebuddyHome: home }), "");
  assert.equal(countCodebuddyUsageSteps("missing-sid", cwd, { codebuddyHome: home }), 0);
  assert.equal(await readCodebuddyTurnUsage("missing-sid", cwd, 0, { codebuddyHome: home, waitMs: 30, pollMs: 10 }), null);
  assert.equal(await readCodebuddyTurnUsage("", cwd, 0, { codebuddyHome: home, waitMs: 10, pollMs: 10 }), null);

  // A transcript for the session exists, but a non-CodeBuddy engine must never read it.
  const projectDir = path.join(home, "projects", encodeCodebuddyProjectDir(path.resolve(cwd)));
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, "ses_cb_backfill.jsonl");
  fs.writeFileSync(transcript, usageLine({
    requestId: "foreign-turn",
    stepSeq: 1,
    raw: { prompt_tokens: 9999, prompt_cache_hit_tokens: 4444, completion_tokens: 1111, credit: 9.99 },
  }) + "\n");
  const { result } = await runEngine(t, "opencode", { cwd, home, transcript });
  assert.equal(result.sessionId, "ses_cb_backfill");
  assert.equal(result.usage.totalInputTokens, null);
  assert.equal(result.usage.cachedInputTokens, null);
  assert.equal(result.usage.outputTokens, null);
  assert.equal(result.usage.cacheReported, false);
  assert.equal(result.usageProvenance.source, "none", "non-CodeBuddy engines ignore the CodeBuddy transcript");
  assert.equal(result.usage.credit, undefined);
});

test("UniversalAcpEngine CodeBuddy turn backfills only the new JSONL steps", async (t) => {
  const { dir, cwd } = fixture(t, "astand-cb-engine-");
  const home = path.join(dir, "home");
  const sessionId = "ses_cb_backfill";
  const projectDir = path.join(home, "projects", encodeCodebuddyProjectDir(path.resolve(cwd)));
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, usageLine({
    requestId: "turn-1",
    stepSeq: 1,
    raw: { prompt_tokens: 1000, prompt_cache_hit_tokens: 400, completion_tokens: 100, credit: 0.1 },
  }) + "\n");

  const { result } = await runEngine(t, "codebuddy", { cwd, home, transcript });
  assert.equal(result.text, "ok");
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.resolvedModel, "codebuddy-fixture");
  assert.equal(result.usage.totalInputTokens, 500, "turn-2 only (turn-1's 1000 tokens are isolated)");
  assert.equal(result.usage.cachedInputTokens, 150);
  assert.equal(result.usage.outputTokens, 70);
  assert.equal(result.usage.hitRate, 30);
  assert.equal(result.usage.cacheReported, true);
  assert.equal(result.usage.credit, 0.03);
  assert.equal(result.usage.thinkingTokens, 5);
  assert.equal(result.usageProvenance.source, "session-cache");
});
