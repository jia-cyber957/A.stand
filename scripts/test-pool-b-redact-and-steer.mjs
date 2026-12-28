// Pool B Track 4 — Item #4: diagnostic redaction, ACP displayName model alignment,
// and the four soft_steer documentation/copy surfaces.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { redactDiagnostic } from "../src/core/diagnostic-redact.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { SLOT_TIER_HOT } from "../src/engines/acp-base/pool.mjs";
import { normalizeCwd } from "../src/engines/universal-acp/env.mjs";
import { MAX_SOFT_STEER_ROUNDS } from "../src/core/orchestrator/ask-turn.mjs";
import { createSessionOpsMethods } from "../src/core/orchestrator/session-ops.mjs";
import { registerSessionTool } from "../src/daemon/mcp-tools/session.mjs";

const TIMEOUT = { timeout: 20_000 };
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const cleanup = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });

const MODEL_OPTIONS = [
  { value: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash" },
  { value: "alpha-model", name: "Alpha" },
  { value: "beta-model", name: "Beta" },
  { value: "gamma-model", name: "Gamma" },
  { value: "delta-model", name: "Delta" },
  { value: "epsilon-model", name: "Epsilon" },
  { value: "zeta-model", name: "Zeta" },
];
const CONFIG_OPTIONS = [{ id: "model", category: "model", currentValue: "5101", options: MODEL_OPTIONS }];

function createFakeAcp({ sessionId, configOptions, text }) {
  const state = {
    initialized: true, closing: null, inUse: 0, slotTier: SLOT_TIER_HOT,
    proc: { pid: 424243, killed: false, exitCode: null, signalCode: null, stdin: { end() {} }, once() {}, off() {} },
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
        state.listeners.get(params.sessionId)?.({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    },
    sendRaw() {},
  };
  return state;
}

async function runConfigure(t, model) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "astand-poolb-config-"));
  t.after(() => cleanup(dir));
  const cwd = path.join(dir, "cwd");
  fs.mkdirSync(cwd);
  const state = createFakeAcp({ sessionId: "ses_cfg_1", configOptions: CONFIG_OPTIONS, text: "configured" });
  const engine = new UniversalAcpEngine({
    id: "deepseek-harness",
    labelEn: "DeepSeek Harness",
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
      model,
      prompt: "configure",
      idleTimeoutMs: 10_000,
      absoluteTimeoutMs: 12_000,
    });
    return { result, calls: state.calls };
  } finally {
    clearTimeout(state.idleTimer);
    engine.clients.clear();
    engine.sessions.clear();
    engine.busy.clear();
  }
}

test("diagnostic redaction preserves readable model slugs while removing real secrets", () => {
  const safe = [
    "person-deepseek-v4-1-flash-261017",
    "5101",
    "opencode/deepseek-v4.1-flash-free",
    "claude-sonnet-4-5-20250929-thinking",
  ];
  for (const value of safe) assert.equal(redactDiagnostic(value), value, value);

  const cases = [
    ["Bearer abcdef123456", "Bearer [redacted]"],
    ["Basic dXNlcjpwYXNz", "Basic [redacted]"],
    ["api_key=supersecretvalue", "api_key=[redacted]"],
    ["https://user:pass@example.com/path", "https://[redacted]@example.com/path"],
    ["https://example.com/cb?token=abc123&x=1", "?token=[redacted]&x=1"],
    ["sk-abcdefghijklmnop", "[redacted]"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart", "[redacted]"],
    ["550e8400-e29b-41d4-a716-446655440000", "[redacted]"],
    ["a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", "[redacted]"],
    ["AbCdEfGhIjKlMnOpQrStUvWxYz1234567890", "[redacted]"],
  ];
  for (const [input, expected] of cases) {
    const output = redactDiagnostic(input);
    assert.ok(output.includes(expected), `${input} -> ${output}`);
  }
  assert.ok(!redactDiagnostic("Authorization: Bearer abcdef123456").includes("abcdef123456"));
  assert.ok(!redactDiagnostic("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6").includes("a1b2c3d4"));
  assert.ok(!redactDiagnostic("AbCdEfGhIjKlMnOpQrStUvWxYz1234567890").includes("AbCdEfGh"));
  assert.equal(redactDiagnostic("line1\nline2\u0007").includes("\n"), false, "output stays one line");
  assert.ok(redactDiagnostic("x".repeat(500)).length <= 240);
});

test("#configureSession aligns a model by displayName and reports the resolved value", async (t) => {
  const { result, calls } = await runConfigure(t, {
    modelName: "5101",
    displayName: "DeepSeek V4.1 Flash",
  });
  assert.equal(result.resolvedModel, "person-deepseek-v4-1-flash-261017");
  const modelCalls = calls.filter((msg) => msg.method === "session/set_config_option" && msg.params?.configId === "model");
  assert.equal(modelCalls.length, 1);
  assert.equal(modelCalls[0].params.value, "person-deepseek-v4-1-flash-261017");
  assert.equal(modelCalls.some((msg) => msg.params?.value === "5101"), false, "raw numeric alias is never sent upstream");

  const zh = await runConfigure(t, { modelName: "5101", displayNameZh: "DeepSeek V4.1 Flash" });
  assert.equal(zh.result.resolvedModel, "person-deepseek-v4-1-flash-261017");
});

test("#configureSession unmatched model error lists preview models and an actionable refresh hint", async (t) => {
  await assert.rejects(
    runConfigure(t, { modelName: "ghost-model", displayName: "Ghost" }),
    (error) => {
      assert.match(error.message, /\[deepseek-harness\] ACP did not advertise model ghost-model/);
      assert.match(error.message, /available: person-deepseek-v4-1-flash-261017 \(DeepSeek V4\.1 Flash\), alpha-model \(Alpha\), beta-model \(Beta\), gamma-model \(Gamma\), delta-model \(Delta\), …\)/);
      assert.match(error.message, /Refresh the CLI model list in 「模型供应商」 or switch account\./);
      assert.equal(error.message.includes("zeta-model"), false, "preview stays capped at five models");
      return true;
    },
  );
});

test("all four soft_steer copy surfaces document non-Codex soft_steer (3 rounds) and Codex native steer", () => {
  assert.equal(MAX_SOFT_STEER_ROUNDS, 3);

  const rules = fs.readFileSync(path.join(ROOT, "plugin", "rules", "AGENTS.md"), "utf8");
  const item7 = rules.split(/\r?\n/).find((line) => line.startsWith("7. **Non-Interrupting Check-ins**"));
  assert.ok(item7, "rules item 7 must exist");
  assert.match(item7, /soft_steer/);
  assert.match(item7, /up to 3 rounds/);
  assert.match(item7, /Codex supports native mid-turn `steer`/);
  assert.match(item7, /non-Codex resumable ACP engines/);
  assert.doesNotMatch(item7, /steer \(Codex\)/);

  const reference = fs.readFileSync(path.join(ROOT, "plugin", "skills", "agent-relay", "references", "async-and-recovery.md"), "utf8");
  const section = reference.slice(reference.indexOf("## 2."), reference.indexOf("## 3."));
  assert.ok(section.length > 0);
  assert.match(section, /soft_steer/);
  assert.match(section, /up to 3 rounds/);
  assert.match(section, /non-Codex resumable ACP engines/);
  assert.match(section, /non-resumable turns/);
  assert.match(section, /same `sessionId`/);
  assert.doesNotMatch(section, /ACP v1 does not support mid-turn steer/);
  assert.doesNotMatch(section, /steer \(Codex\)/);

  let registered = null;
  const server = { registerTool(name, meta) { registered = { name, meta }; } };
  registerSessionTool(server, {
    orchestrator: {},
    clientRegistry: {},
    clientContext: () => ({}),
    clientId: "test-client",
    recordCall() {},
    syncStrategy: async () => ({}),
  });
  assert.equal(registered.name, "agent_relay_session");
  const description = registered.meta.description;
  assert.match(description, /action='steer' supports Codex native mid-turn steer/);
  assert.match(description, /non-Codex resumable soft_steer/);
  assert.match(description, /resumes the same sessionId, up to 3 rounds per job/);
  assert.doesNotMatch(description, /supported on Codex\./);

  const opsSource = fs.readFileSync(path.join(ROOT, "src", "core", "orchestrator", "session-ops.mjs"), "utf8");
  assert.equal(opsSource.includes("Mid-turn steer is currently supported on Codex."), false);
  assert.match(opsSource, /non-Codex resumable engines support soft_steer/);
});

test("session-ops steer fallback message is accurate for non-Codex while Codex native steer still works", async () => {
  const ops = () => ({ runningJobs: () => [], getEngine: () => null });
  const methods = createSessionOpsMethods(ops, () => "");
  const store = {
    getRoleConfig: () => ({ model: null }),
    getSessionById: (id) => ({
      sessionId: id,
      engine: "deepseek-harness",
      role: "oracle",
      slot: "default",
      cwd: process.cwd(),
      modelId: "",
    }),
  };
  const fallback = await methods.sessionAction.call({ store }, {
    action: "steer",
    sessionId: "sess-acp",
    message: "focus on the parser",
  });
  assert.equal(fallback.ok, false);
  assert.match(fallback.text, /non-Codex resumable engines support soft_steer/);
  assert.match(fallback.text, /up to 3 rounds/);
  assert.match(fallback.text, /Codex supports native session steer/);
  assert.equal(fallback.text.includes("Mid-turn steer is currently supported on Codex."), false);

  const codexCalls = [];
  const codexStore = {
    getRoleConfig: () => ({ model: null }),
    getSessionById: (id) => ({ sessionId: id, engine: "codex", role: "oracle", slot: "default", cwd: process.cwd(), modelId: "" }),
  };
  const codex = await methods.sessionAction.call({
    store: codexStore,
    engines: { codex: { steerTurn: async (sessionId, message) => { codexCalls.push([sessionId, message]); } } },
  }, { action: "steer", sessionId: "sess-codex", message: "native correction" });
  assert.equal(codex.ok, true);
  assert.deepEqual(codexCalls, [["sess-codex", "native correction"]]);
});
