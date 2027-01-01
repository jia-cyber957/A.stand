// Wave 1 Track C: Doubao soft read-only alignment + numeric model id display-name mapping.
// Run: node scripts/test-wave1-doubao-modelname.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CLI_MANIFESTS, getCliManifest } from "../src/core/cli-catalog/manifest.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { writeJobSnapshot, writeJobEvents, readJobSnapshot } from "../src/core/store/job-files.mjs";
import { createJobViewMethods, buildModelDisplayIndex, resolveModelDisplayLabel } from "../src/core/orchestrator/job-view.mjs";
import { createJobPersistenceMethods } from "../src/core/orchestrator/job-persistence.mjs";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { buildSoftReadOnlyPromptBlock } from "../src/core/orchestrator/prompt.mjs";
import { handleLazyState } from "../src/daemon/routes/lazy-state.mjs";

const nodeResolver = () => ({ command: process.execPath, useShell: false });
const RAW_ID = "12295726850";
const MODEL_ID = `cli:doubao:${RAW_ID}`;
const HUMAN_LABEL = "Doubao Seed 2.0 Pro";

const MOCK_ACP = `
import fs from "node:fs";
import readline from "node:readline";
const [scenario, logPath] = process.argv.slice(2);
const sid = "ses_doubao_ro";
const configOptions = [
  { id: "_permissions", category: "permissions", currentValue: "default", options: [] },
  { id: "model", category: "model", currentValue: "12295726850", options: [{ value: "12295726850", name: "Doubao Seed 2.0 Pro" }] },
  { id: "effort", category: "effort", currentValue: "medium", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
];
const pending = new Map();
let nextId = 0;
const log = (line) => fs.appendFileSync(logPath, line + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const optionOf = (res) => res?.result?.outcome?.optionId || "none";
async function onPrompt(msg) {
  const askPerm = (toolCall) => new Promise((resolve) => {
    const id = "srv_" + (++nextId);
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
      sessionId: sid, toolCall,
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
    } });
  });
  const r1 = await askPerm({ kind: "read", title: "Read src/a.mjs" });
  const r2 = await askPerm({ kind: "edit", title: "Edit src/a.mjs" });
  const r3 = await askPerm({ kind: "execute", title: "Shell command", command: "dir" });
  log("perms:" + [optionOf(r1), optionOf(r2), optionOf(r3)].join(","));
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "read-only findings" } } } });
  send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method) {
    const resolve = pending.get(msg.id);
    if (resolve) { pending.delete(msg.id); resolve(msg); }
    return;
  }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock Doubao", version: "2.39.2" } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: {
    sessionId: sid, modes: { availableModes: [{ id: "plan", name: "Plan" }] }, configOptions } });
  if (msg.method === "session/set_mode") {
    log("set_mode:" + msg.params.modeId);
    if (scenario === "soft-refuse") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "plan mode refused" } });
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/set_config_option") {
    log("set_config:" + msg.params.configId + "=" + msg.params.value);
    if (msg.params.configId === "mode") {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params: Unknown configuration." } });
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params.prompt || []).map((p) => p.text || "").join("\\n");
    log("prompt:softBlock=" + text.includes("[Strict Read-Only Task]"));
    void onPrompt(msg);
  }
});
`;

function fixture(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-wave1-c-"));
  t.after(async () => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    assert.match(path.basename(dir), /^astand-wave1-c-[A-Za-z0-9]+$/);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 140 });
  });
  return dir;
}

function viewHarness(store, engines = {}) {
  let api;
  const ops = () => api;
  const base = {
    isGatekeeperArmed: () => false,
    readCodexConfiguredModel: () => "",
    outputPath: (id) => path.join(store.dataDir, "outputs", `${id}.txt`),
    checkpointPath: (id) => path.join(store.dataDir, "jobs", `${id}.checkpoint.json`),
    readLegacyLog: () => null,
    timelineRow: (a) => ({ type: a.type || "log", summary: a.summary || "", kind: a.kind || "" }),
  };
  const view = createJobViewMethods(ops);
  api = Object.assign({ store, engines, jobs: new Map() }, base, view.private, view.public, createJobPersistenceMethods(ops));
  return api;
}

test("doubao manifest keeps plan soft read-only and stays eligible in Oracle queue", { timeout: 30_000 }, () => {
  const doubao = getCliManifest("doubao") || CLI_MANIFESTS.find((m) => m.id === "doubao");
  assert.equal(doubao.readOnlyMode, "plan");
  assert.equal(doubao.writeMode, "bypass_permissions");
  assert.equal(doubao.capabilities.readOnlySoftFallback, true);
  assert.equal(doubao.capabilities.readOnlyTerminal, false);
  assert.equal(doubao.capabilities.permissions, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-db-queue-"));
  try {
    const store = new RelayStore(dir);
    store.updateTopSettings({ roles: { oracle: { queue: [MODEL_ID] } } });
    store.syncRoleQueue("oracle");
    assert.ok(store.settings.roles.oracle.queue.includes(MODEL_ID), "Doubao must remain in Oracle queue");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("soft read-only ACP: set_mode best-effort, zero set_config_option(mode), fail-closed permissions", { timeout: 60_000 }, async (t) => {
  const dir = fixture(t);
  for (const [scenario, readOnlyMode] of [["soft-ok", "plan"], ["soft-refuse", "plan"], ["soft-refuse", ""]]) {
    const logPath = path.join(dir, `${scenario}-${readOnlyMode}.log`);
    const cwd = path.join(dir, `cwd-${scenario}-${readOnlyMode || "empty"}`);
    fs.mkdirSync(cwd, { recursive: true });
    const base = getCliManifest("doubao");
    const engine = new UniversalAcpEngine({
      ...base, id: "doubao", command: process.execPath, args: [path.join(dir, "mock.mjs"), scenario, logPath],
      readOnlyMode,
    }, nodeResolver);
    fs.writeFileSync(path.join(dir, "mock.mjs"), MOCK_ACP, "utf8");
    try {
      const res = await engine.runTurn({
        cwd, role: "oracle", sandbox: "read-only", model: { modelName: RAW_ID }, effort: "medium",
        prompt: buildSoftReadOnlyPromptBlock(), idleTimeoutMs: 10_000, absoluteTimeoutMs: 20_000,
      });
      assert.match(res.text, /read-only findings/);
      const log = fs.readFileSync(logPath, "utf8");
      assert.match(log, new RegExp(`^set_mode:${readOnlyMode || "plan"}$`, "m"));
      assert.doesNotMatch(log, /^set_config:mode=/m, "soft branch must never send set_config_option(mode)");
      assert.doesNotMatch(log, /-32602/);
      assert.match(log, /^perms:allow,reject,reject$/m, "read allowed, write and shell rejected");
      const state = [...engine.clients.values()][0];
      assert.equal(state.sessionRoles.get("ses_doubao_ro"), "read-only");
      assert.equal(state.readOnlyModes.get("ses_doubao_ro"), undefined);
      assert.equal(state.oraclePermissionAudit.filter((row) => row.allowed).length, 1);
    } finally {
      await Promise.race([engine.shutdown(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
    }
  }
});

test("model display resolver: live catalog, account disk cache priority, legacy, store catalog", { timeout: 30_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-db-cache-"));
  try {
    const store = new RelayStore(dir);
    fs.writeFileSync(path.join(dir, "cli-models-cache.json"), JSON.stringify({
      version: 2,
      engines: { doubao: { models: [
        { id: `cli:doubao:${RAW_ID}`, modelName: RAW_ID, displayName: "Legacy Doubao Label" },
        { id: "cli:doubao:33333", modelName: "33333", displayName: "Legacy Only Model" },
      ] } },
      accounts: { doubao: {
        "acctB:bbbbbbbb": { models: [{ id: `cli:doubao:${RAW_ID}`, modelName: RAW_ID, displayName: "Account B Doubao" }] },
        "acctA:aaaaaaaa": { models: [{ id: "cli:doubao:44444", modelName: "44444", displayName: "Any Account Model" }] },
      } },
    }));
    store.settings.models.push({ id: "cli:custom:999001", engine: "custom", modelName: "999001",
      name: "999001", displayName: "Store Display Name", mode: "cli" });
    const engines = { doubao: { latestModels: [{ id: MODEL_ID, modelName: RAW_ID, displayName: HUMAN_LABEL }] } };
    const index = buildModelDisplayIndex(store, engines);
    assert.equal(resolveModelDisplayLabel(index, { engine: "doubao", modelId: MODEL_ID, raw: RAW_ID }), HUMAN_LABEL);
    assert.equal(resolveModelDisplayLabel(index, { engine: "doubao", modelId: `cli:doubao:${RAW_ID}`, raw: "", accountProfileId: "acctB" }),
      HUMAN_LABEL, "live catalog has priority when present");
    delete engines.doubao.latestModels;
    const diskIndex = buildModelDisplayIndex(store, engines);
    assert.equal(resolveModelDisplayLabel(diskIndex, { engine: "doubao", raw: RAW_ID, modelId: MODEL_ID, accountProfileId: "acctB" }),
      "Account B Doubao");
    assert.equal(resolveModelDisplayLabel(diskIndex, { engine: "doubao", raw: RAW_ID, modelId: MODEL_ID }), "Legacy Doubao Label");
    assert.equal(resolveModelDisplayLabel(diskIndex, { engine: "doubao", raw: "33333" }), "Legacy Only Model");
    assert.equal(resolveModelDisplayLabel(diskIndex, { engine: "doubao", raw: "44444" }), "Any Account Model");
    assert.equal(resolveModelDisplayLabel(diskIndex, { engine: "custom", modelId: "cli:custom:999001", raw: "999001" }), "Store Display Name");

    const cliMethods = createCliEnginesMethods(() => ({ readCodexConfiguredModel: () => "gpt-codex-config" }));
    const displayModelName = cliMethods.private.displayModelName.bind({ store });
    assert.equal(displayModelName({ engine: "doubao", modelName: RAW_ID, displayName: HUMAN_LABEL }), HUMAN_LABEL);
    assert.equal(displayModelName({ engine: "codex", modelName: "gpt-codex", displayName: "GPT Codex Name" }), "GPT Codex Name");
    assert.equal(displayModelName({ engine: "codex" }), "gpt-codex-config (Codex CLI)");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("job views map live/disk summaries, fallback chains, timelines and snapshots without losing raw ids", { timeout: 30_000 }, async (t) => {
  const dir = fixture(t);
  const store = new RelayStore(dir);
  const engines = {
    doubao: { latestModels: [
      { id: MODEL_ID, modelName: RAW_ID, displayName: HUMAN_LABEL },
      { id: "cli:doubao:88888", modelName: "88888", displayName: "Doubao Seed 1.5 Lite" },
    ] },
    codex: { latestModels: [{ id: "cli:codex:77777", modelName: "77777", displayName: "GPT-6.5" }] },
  };
  const api = viewHarness(store, engines);
  const now = Date.now();
  const liveJob = {
    jobId: "job_live_num_1", role: "oracle", engine: "doubao", status: "completed",
    startedAt: now - 5_000, finishedAt: now - 1_000, lastActivityAt: now - 1_000,
    modelId: MODEL_ID, resolvedModel: RAW_ID, modelDisplayName: RAW_ID, activities: [],
  };
  api.jobs.set(liveJob.jobId, liveJob);
  const sum = api.summarizeJob(liveJob, now);
  assert.equal(sum.modelDisplayName, HUMAN_LABEL);
  assert.equal(sum.resolvedModel, RAW_ID);
  assert.equal(sum.resolvedModelName, RAW_ID);
  assert.equal(sum.rawModelId, MODEL_ID);
  assert.equal(sum.modelId, MODEL_ID);
  assert.equal(liveJob.resolvedModel, RAW_ID, "raw resolvedModel is never overwritten");
  assert.equal(api.formatJobModelDisplay({ engine: "codex", resolvedModel: "77777", modelId: "cli:codex:77777" }), "GPT-6.5 (Codex CLI)");

  const fallbackChain = [{
    fromEngine: "doubao", fromModelName: RAW_ID, fromModelId: MODEL_ID,
    toEngine: "doubao", toModelName: "88888", toModelId: "cli:doubao:88888",
  }];
  const snap = {
    ...liveJob, jobId: "job_disk_num_1", status: "completed", modelDisplayName: RAW_ID, fallbackChain,
  };
  writeJobSnapshot(store, snap);
  writeJobEvents(store, snap.jobId, "inspect", [
    { id: "a1", type: "fallback", summary: `queue failover · ${RAW_ID} → 88888` },
    { id: "a2", type: "output", summary: RAW_ID },
  ]);
  const recent = await api.readDiskRecentJobs(20, new Set(api.jobs.keys()), now);
  const row = recent.find((item) => item.jobId === snap.jobId);
  assert.equal(row.modelDisplayName, HUMAN_LABEL);
  assert.equal(row.resolvedModel, RAW_ID);
  assert.equal(row.fallbackChain[0].fromModelName, HUMAN_LABEL);
  assert.equal(row.fallbackChain[0].toModelName, "Doubao Seed 1.5 Lite");
  assert.equal(row.fallbackChain[0].fromModelId, MODEL_ID);
  assert.equal(row.fallbackChain[0].toModelId, "cli:doubao:88888");
  assert.equal(row.fallbackChain[0].fromRawModelName, RAW_ID);
  assert.equal(row.fallbackChain[0].toRawModelName, "88888");
  assert.equal(row.previousModelName, HUMAN_LABEL);

  const detail = api.getJobDetail(snap.jobId).job;
  assert.equal(detail.modelDisplayName, HUMAN_LABEL);
  assert.equal(detail.fallbackChain[0].fromModelName, HUMAN_LABEL);
  assert.equal(detail.activities[0].summary, `queue failover · ${HUMAN_LABEL} → Doubao Seed 1.5 Lite`);
  assert.equal(detail.activities[1].summary, RAW_ID, "non-fallback timeline summaries stay untouched");
  liveJob.activities = [{ id: "l1", type: "fallback", summary: `queue failover · ${RAW_ID} → 88888` }];
  liveJob.fallbackChain = fallbackChain;
  assert.equal(api.getJobDetail(liveJob.jobId).job.activities[0].summary, detail.activities[0].summary);

  const queued = api.buildStatusSnapshot({ ...liveJob, status: "queued", queuedAt: now - 100, queuePosition: 2 }, "queued");
  assert.equal(queued.finishedAt, null);
  assert.equal(queued.queuedAt, now - 100);
  assert.equal(queued.queuePosition, 2);
  assert.equal(queued.modelDisplayName, HUMAN_LABEL);
  assert.equal(queued.resolvedModel, RAW_ID);

  // Legacy unchanged fallback entries keep exact shape (no spurious keys added).
  const legacyChain = [{ fromEngine: "codex", fromModelName: "Codex fixture", toEngine: "claude-code", toModelName: "Claude fixture" }];
  const legacy = api.summarizeJob({ ...liveJob, jobId: "job_legacy", engine: "codex", fallbackChain: legacyChain });
  assert.deepEqual(legacy.fallbackChain, legacyChain);
});

test("ask-turn prepends soft read-only block every turn and persists resolved display name", { timeout: 45_000 }, async (t) => {
  const dir = fixture(t);
  const store = new RelayStore(dir);
  const modelId = `cli:opencode:${RAW_ID}`;
  store.updateTopSettings({ enabled: true, roles: { oracle: { queue: [modelId] } } });
  const o = new RelayOrchestrator(store, new TelemetryLogger(dir));
  const prompts = [];
  o.engines.opencode = {
    id: "opencode",
    descriptor: { id: "opencode", capabilities: { readOnlySoftFallback: true, readOnlyTerminal: false } },
    latestModels: [{ id: modelId, modelName: RAW_ID, displayName: HUMAN_LABEL }],
    async runTurn(options) {
      prompts.push(options.prompt);
      return { text: "ok", sessionId: "ses_wave1_num", resolvedModel: RAW_ID, usage: { cacheReported: false } };
    },
    async shutdown() {},
  };
  t.after(async () => { await Promise.race([o.shutdown(), new Promise((r) => setTimeout(r, 3_000))]); });

  const first = await o.ask({ role: "oracle", modelId, cwd: dir, prompt: "inspect repo", sandbox: "read-only", waitSec: 10 });
  assert.equal(first.status, "completed", first.text);
  const second = await o.ask({ role: "oracle", modelId, sessionId: first.sessionId, cwd: dir, prompt: "continue inspect", sandbox: "read-only", waitSec: 10 });
  assert.equal(second.status, "completed", second.text);
  assert.equal(prompts.length, 2);
  for (const p of prompts) assert.ok(p.includes(buildSoftReadOnlyPromptBlock()), "every turn carries soft read-only block");

  const detail = o.getJobDetail(second.jobId).job;
  assert.equal(detail.modelDisplayName, HUMAN_LABEL);
  assert.equal(detail.resolvedModel, RAW_ID);
  assert.equal(detail.resolvedModelName, RAW_ID);
  const session = store.getSessionById(first.sessionId);
  assert.equal(session.modelDisplayName, HUMAN_LABEL);
  assert.equal(session.resolvedModel, RAW_ID);
  assert.equal(readJobSnapshot(store, second.jobId).modelDisplayName, HUMAN_LABEL);
  assert.equal(readJobSnapshot(store, second.jobId).resolvedModel, RAW_ID);

  let body = "";
  await handleLazyState({ store }, { method: "GET" }, { writeHead() {}, end(text) { body = text; } },
    new URL("http://localhost/api/state/sessions"), ["state", "sessions"]);
  const items = JSON.parse(body).items;
  assert.equal(items.find((s) => s.sessionId === first.sessionId).modelDisplayName, HUMAN_LABEL);
  assert.equal(items.find((s) => s.sessionId === first.sessionId).resolvedModel, RAW_ID);
});
