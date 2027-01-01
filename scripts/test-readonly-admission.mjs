// Role parity: enforce explicit sandboxes, never infer them from the name.
// Run: node --test --test-timeout=120000 scripts/test-readonly-admission.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";


import { CLI_MANIFESTS } from "../src/core/cli-catalog/manifest.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { UniversalHeadlessEngine } from "../src/engines/universal-headless.mjs";

const nodeResolver = () => ({ command: process.execPath, useShell: false });

// Mock ACP child: logs every mode/prompt RPC to a file so tests can prove prompt count === 0.
const MOCK_ACP = `
import fs from "node:fs";
import readline from "node:readline";
const [scenario, logPath] = process.argv.slice(2);
const sid = "ses_ro_1";
const declaresMode = new Set(["declare-mode", "fail-config-mode"]).has(scenario);
const configOptions = declaresMode ? [{ id: "mode", category: "mode", currentValue: "build", options: [] }] : [];
const log = (line) => fs.appendFileSync(logPath, line + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock RO", version: "1.0.0" } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions } });
  if (msg.method === "session/load") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/set_mode") {
    log("set_mode:" + msg.params.modeId);
    if (scenario === "fail-set-mode") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "mode refused by engine" } });
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/set_config_option") {
    log("set_config:" + msg.params.configId + "=" + msg.params.value);
    if (scenario === "fail-config-mode" && msg.params.configId === "mode") {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "config mode refused" } });
    }
    if (msg.params.configId === "mode" && !declaresMode) {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown configuration" } });
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
  }
  if (msg.method === "session/prompt") {
    log("prompt");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "hello from mock" } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;

const MOCK_HEADLESS = `
process.stdout.write(JSON.stringify(process.argv.slice(2)));
`;

function fixture(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-readonly-admission-"));
  const mockAcp = path.join(dir, "mock-acp.mjs");
  const mockHeadless = path.join(dir, "mock-headless.mjs");
  const logPath = path.join(dir, "rpc.log");
  const cwd = path.join(dir, "cwd");
  fs.mkdirSync(cwd);
  fs.writeFileSync(mockAcp, MOCK_ACP, "utf8");
  fs.writeFileSync(mockHeadless, MOCK_HEADLESS, "utf8");
  t.after(async()=>{
    assert.equal(path.dirname(fs.realpathSync(dir)),root);
    assert.match(path.basename(dir),/^astand-readonly-admission-[A-Za-z0-9]+$/);
    await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:140});
    assert(!fs.existsSync(dir));
  });
  return { dir, cwd, mockAcp, mockHeadless, logPath };
}

function acpDescriptor(mockAcp, logPath, scenario, overrides = {}) {
  return {
    id: "opencode",
    labelEn: "Mock OpenCode",
    protocol: "acp",
    command: process.execPath,
    args: [mockAcp, scenario, logPath],
    readOnlyMode: "plan",
    writeMode: "build",
    capabilities: { streaming: true, models: true, sessions: true, tools: true, permissions: true, readOnlyTerminal: true },
    ...overrides,
  };
}

async function runAcp(t, { scenario, overrides = {}, sandbox="read-only", role="oracle" }) {
  const fx = fixture(t);
  const engine = new UniversalAcpEngine(acpDescriptor(fx.mockAcp, fx.logPath, scenario, overrides), nodeResolver);
  try {
    const result = await engine.runTurn({
      cwd: fx.cwd, role, sandbox, model: { modelName: "mock-model" }, prompt: "inspect only",
      idleTimeoutMs: 10_000, absoluteTimeoutMs: 12_000,
    });
    return { result, log: fs.existsSync(fx.logPath) ? fs.readFileSync(fx.logPath, "utf8") : "" };
  } catch (err) {
    return { error: err, log: fs.existsSync(fx.logPath) ? fs.readFileSync(fx.logPath, "utf8") : "" };
  } finally {
    await Promise.race([engine.shutdown(), new Promise((resolve) => setTimeout(resolve, 2_000))]);
  }
}

test("normal turn: both roles run CodeBuddy despite absent plan support",async t=>{
  for(const role of ["oracle","hephaestus"]){
    const res=await runAcp(t,{role,scenario:"ok",sandbox:"workspace-write",
      overrides:{id:"codebuddy",readOnlyMode:"",capabilities:{permissions:false}}});
    assert.ifError(res.error);
    assert.match(res.log,/^set_mode:build$/m);
    assert.match(res.log,/^prompt$/m);
    assert.doesNotMatch(res.log,/bypassPermissions/);
  }
});

test("universal-acp: declared read-only mode is sent verbatim and prompt runs on accept", { timeout: 60_000 }, async (t) => {
  const plan = await runAcp(t, { scenario: "ok" });
  assert.equal(plan.error, undefined, plan.error?.message);
  assert.match(plan.result.text, /hello from mock/);
  assert.match(plan.log, /^set_mode:plan$/m);
  assert.match(plan.log, /^prompt$/m);

  const readOnly = await runAcp(t, { scenario: "ok", overrides: { readOnlyMode: "read-only" } });
  assert.equal(readOnly.error, undefined, readOnly.error?.message);
  assert.match(readOnly.log, /^set_mode:read-only$/m, 'engines declaring "read-only" must not be sent "plan"');
  assert.doesNotMatch(readOnly.log, /^set_mode:plan$/m);
});

test("universal-acp: successful set_mode(plan) without a mode config option skips set_config_option and runs read-only turn", { timeout: 60_000 }, async (t) => {
  const { error, result, log } = await runAcp(t, { scenario: "ok" });
  assert.equal(error, undefined, error?.message);
  assert.match(result.text, /hello from mock/);
  assert.match(log, /^set_mode:plan$/m);
  assert.match(log, /^prompt$/m);
  assert.doesNotMatch(log, /^set_config:mode=/m,
    "no redundant set_config_option(mode) may be sent when the engine does not advertise a mode option");
});

test("universal-acp: advertised mode config option is still applied after set_mode succeeds", { timeout: 60_000 }, async (t) => {
  const { error, result, log } = await runAcp(t, { scenario: "declare-mode" });
  assert.equal(error, undefined, error?.message);
  assert.match(result.text, /hello from mock/);
  assert.match(log, /^set_mode:plan$/m);
  assert.match(log, /^set_config:mode=plan$/m);
  assert.match(log, /^prompt$/m);
});

test("universal-acp: set_mode refusal throws READ_ONLY_MODE_REJECTED and prompt is never sent", { timeout: 60_000 }, async (t) => {
  const { error, log } = await runAcp(t, { scenario: "fail-set-mode" });
  assert.ok(error, "turn must reject");
  assert.match(error.message, /\[READ_ONLY_MODE_REJECTED\]/);
  assert.equal(error.code, "READ_ONLY_MODE_REJECTED");
  assert.match(error.message, /mode refused by engine/, "set_mode error must not be masked by config fallback error");
  assert.match(log, /^set_mode:plan$/m);
  assert.match(log, /^set_config:mode=plan$/m, "config option fallback is attempted after set_mode refusal");
  assert.equal((log.match(/^prompt$/gm) || []).length, 0, "session/prompt call count must be 0");
});

test("universal-acp: set_config_option(mode) refusal throws READ_ONLY_MODE_REJECTED and prompt is never sent", { timeout: 60_000 }, async (t) => {
  const { error, log } = await runAcp(t, { scenario: "fail-config-mode" });
  assert.ok(error, "turn must reject");
  assert.match(error.message, /\[READ_ONLY_MODE_REJECTED\]/);
  assert.equal(error.code, "READ_ONLY_MODE_REJECTED");
  assert.equal((log.match(/^prompt$/gm) || []).length, 0, "session/prompt call count must be 0");
});

test("universal-acp: undeclared/default read-only mode is refused before any prompt", { timeout: 60_000 }, async (t) => {
  for (const readOnlyMode of ["", "default"]) {
    const { error, log } = await runAcp(t, { scenario: "ok", overrides: { readOnlyMode } });
    assert.ok(error, `readOnlyMode=${JSON.stringify(readOnlyMode)} must reject`);
    assert.match(error.message, /\[READ_ONLY_MODE_REJECTED\]/);
    assert.equal((log.match(/^prompt$/gm) || []).length, 0, "session/prompt call count must be 0");
  }
});

test("headless presets and custom: normal runs; explicit sandbox still enforced",async t=>{
  const fx=fixture(t);
  for(const role of ["oracle","hephaestus"]){
    const e=new UniversalHeadlessEngine({id:"mock-headless",labelEn:"Mock",protocol:"headless",
      command:process.execPath,args:[fx.mockHeadless,"-p","{prompt}"],capabilities:{}},nodeResolver);
    await assert.rejects(e.runTurn({cwd:fx.cwd,role,sandbox:"read-only",prompt:"test"}),/SANDBOX_UNAVAILABLE/);
    assert.match((await e.runTurn({cwd:fx.cwd,role,prompt:"fixture xyz",timeoutMs:8000})).text,/fixture xyz/);
  }
});

test("every installed manifest, preset and custom ref: selectable and syncable in both directions",t=>{
  const {dir}=fixture(t);
  const store=new RelayStore(dir);
  store.upsertCustomCliEngine({id:"mycli",name:"Fake",protocol:"headless",command:"mycli",args:["{prompt}"]});
  const all=[...CLI_MANIFESTS.map(x=>x.id),"mycli"].filter(id=>id!=="antigravity").map(id=>"cli:"+id+":mock");
  assert(all.includes("cli:codebuddy:mock"));
  for(const [a,b] of [["oracle","hephaestus"],["hephaestus","oracle"]]){
    store.updateTopSettings({roles:{[a]:{queue:all},[b]:{queue:[]}}});
    assert.deepEqual(store.settings.roles[a].queue,all);
    store.syncRoleQueue(a);
    assert.deepEqual(store.settings.roles[b].queue,all);
  }
});

test("queue write: historical non-read-only entries survive reload and ordinary saves until the user deletes them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-ro-history-"));
  try {
    const seed = new RelayStore(dir);
    // Simulate a pre-#50 settings.json that already holds a CodeBuddy entry in the Oracle queue.
    seed.settings.roles.oracle.queue = ["cli:codex:gpt-5-codex", "cli:codebuddy:deepseek-v4.1-flash"];
    seed.settings.roles.oracle.modelId = "cli:codex:gpt-5-codex";
    seed.saveSettings();

    const store = new RelayStore(dir);
    assert.deepEqual(store.settings.roles.oracle.queue, ["cli:codex:gpt-5-codex", "cli:codebuddy:deepseek-v4.1-flash"],
      "reading legacy config must not silently drop the historical entry");

    store.updateTopSettings({ lang: "en" });
    assert.deepEqual(store.settings.roles.oracle.queue, ["cli:codex:gpt-5-codex", "cli:codebuddy:deepseek-v4.1-flash"],
      "an ordinary save that never touches the queue must not empty it");

    store.updateTopSettings({
      roles: { oracle: { queue: ["cli:codex:gpt-5-codex", "cli:codebuddy:deepseek-v4.1-flash"] } },
    });
    assert.deepEqual(store.settings.roles.oracle.queue, ["cli:codex:gpt-5-codex", "cli:codebuddy:deepseek-v4.1-flash"],
      "re-saving the same queue (historical entry included) must not error or drop it");

    store.updateTopSettings({ roles: { oracle: { queue: ["cli:codex:gpt-5-codex"] } } });
    assert.deepEqual(store.settings.roles.oracle.queue, ["cli:codex:gpt-5-codex"],
      "deleting the historical entry in settings must succeed without error");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("real dispatch paths, safe local recording engine, writable fixture and shared lock",{timeout:30000},async t=>{
  const {dir,cwd}=fixture(t);
  const store=new RelayStore(dir);
  const id="cli:codebuddy:deepseek-v4.1-flash";
  const ids=[id,"cli:amp:mock","cli:mycli:mock"];
  store.upsertCustomCliEngine({id:"mycli",name:"Fake",protocol:"headless",command:"mycli",args:["{prompt}"]});
  store.updateTopSettings({enabled:true,roles:{oracle:{queue:ids}}});
  store.syncRoleQueue("oracle");
  const o=new RelayOrchestrator(store,new TelemetryLogger(dir));
  t.after(()=>o.shutdown());
  const seen=[];
  for (const engine of ["codebuddy","amp","mycli"]) {
    o.engines[engine]={id:engine,async runTurn(options){
      assert.equal(options.sandbox,"workspace-write");
      assert.equal(options.cwd,cwd);
      const key=options.role+"-"+engine;
      fs.writeFileSync(path.join(cwd,key),"OK");
      seen.push(key);
      return {text:"OK",sessionId:"test-"+key,elapsedMs:1,usage:{}};
    }};
  }
  for(const role of ["oracle","hephaestus"]) for(const modelId of ids){
    const r=await o.ask({role,cwd,prompt:"write only to isolated fixture",modelId,waitSec:5});
    assert.equal(r.status,"completed",r.text);
    assert.equal(fs.readFileSync(path.join(cwd,role+"-"+modelId.split(":")[1]),"utf8"),"OK");
  }
  assert.equal(seen.length,6);
});
