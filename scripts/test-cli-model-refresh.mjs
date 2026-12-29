import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RelayStore } from "../src/core/store.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { listCodexModels } from "../src/engines/codex/models.mjs";
import { createCliDetailModal } from "../src/desktop-ui/modals/cli-detail-modal.js";

const limit = { timeout: 15000 };
const model = (id, name = "one") => ({ id: `cli:${id}:${name}`, modelName: name, engine: id });

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-refresh-"));
  const keys = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CODEX_HOME", "DSH_HOME", "XDG_CONFIG_HOME", "PATH"];
  const saved = new Map(keys.map(key => [key, process.env[key]]));
  for (const key of keys) process.env[key] = root;
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return root;
}

function probes(dataDir = "") {
  const owner = { store: { dataDir, settings: {} }, cliModelProbes: new Map(), cliAccountSnapshots: new Map(), cliAccountProbes: new Map() };
  const events = [];
  const methods = createCliEnginesMethods(() => ops);
  const ops = { emitStateChange(name, event) {
    events.push({ name, ...event, pending: owner.cliModelProbes.has(event.engineId) });
  } };
  const start = ops.startCliModelProbe = methods.private.startCliModelProbe.bind(owner);
  const manual = (id, engine) => start(id, engine, true, "manual", "1", true);
  return { owner, ops, events, start, manual, refresh: methods.public.refreshCliModels.bind(owner),
    invalidate: methods.public.invalidateCliCaches.bind(owner) };
}

test("manual discovery promotes one queued engine, joins active work and always publishes after cleanup", limit, async () => {
  const { owner, events, start, manual, invalidate } = probes();
  const called = [], releases = new Map();
  const engines = ["qoder", "codebuddy", "gemini", "doubao"].map(id => ({ id, latestModels: [],
    listModels() { called.push(id); return new Promise(resolve => releases.set(id, () => resolve([model(id)]))); } }));
  owner.extensibleEngines = new Map(engines.map(engine => [engine.id, { engine }]));
  const batch = engines.map(engine => start(engine.id, engine, true, "background"));
  await tick();
  assert.deepEqual(called, ["qoder", "codebuddy"]);
  assert.equal(manual("doubao", engines[3]), batch[3]);
  releases.get("qoder")();
  await tick();
  assert.deepEqual(called, ["qoder", "codebuddy", "doubao"]);
  invalidate(); // a concurrent global refresh must not invalidate the active completion
  assert.equal(manual("doubao", engines[3]), batch[3]);
  releases.get("doubao")();
  releases.get("codebuddy")();
  await tick();
  releases.get("gemini")();
  assert.ok((await Promise.all(batch)).every(result => result.ok));
  assert.equal(called.length, 4);
  assert.equal(events.length, 4);
  assert.ok(events.every(e => e.name === "cli_models_ready" && !e.pending));
});

test("unchanged, empty, timeout and failed queries finish visibly and never replace a good cache with a fallback", limit, async t => {
  const root = setup(t);
  const { manual, events } = probes(root);
  const id = "gemini";
  const engine = { latestModels: [], listModels: async () => [model(id)] };
  assert.equal((await manual(id, engine)).status, "updated");
  assert.equal((await manual(id, engine)).status, "unchanged");
  const read = () => fs.readFileSync(path.join(root, "cli-models-cache.json"), "utf8");
  const before = read();
  for (const [status, response] of [["empty", []], ["timeout", Error("session/new timed out")], ["failed", Error("private CLI output")]]) {
    engine.listModels = async () => { if (response instanceof Error) throw response; return response; };
    assert.deepEqual(await manual(id, engine), { ok: false, status });
    assert.equal(engine.latestModels[0].id, model(id).id);
    assert.equal(read(), before);
  }
  assert.deepEqual(events.map(e => e.status), ["updated", "unchanged", "empty", "timeout", "failed"]);
  assert.ok(events.every(e => !e.pending));
});

test("a profile change during discovery never publishes or saves the previous account's result", limit, async t => {
  const root = setup(t);
  const { manual, events } = probes(root);
  let profile = "backup";
  const reply = Promise.withResolvers();
  const id = "qoder";
  const engine = { currentProfileId: () => profile, supportsLaunchOverlay: true, latestModels: [],
    listModels(_force, { launchOverlay }) {
      assert.deepEqual(launchOverlay.extraArgs, ["--config-dir", path.join(root, "cli-profiles", id, "backup")]);
      return reply.promise;
    } };
  const first = manual(id, engine);
  await tick();
  profile = "default";
  reply.resolve([model(id, "backup-only")]);
  assert.equal((await first).status, "superseded");
  assert.deepEqual(engine.latestModels, []);
  assert.equal(fs.existsSync(path.join(root, "cli-models-cache.json")), false);
  assert.equal(events[0].pending, false);
});

test("real ACP and Codex adapters distinguish fresh replies from their fallback catalogs", limit, async () => {
  const acp = new UniversalAcpEngine({ id: "doubao" }, () => null);
  acp.latestModels = [model("doubao")];
  const { manual } = probes();
  assert.equal((await manual("doubao", acp)).status, "failed");
  assert.equal((await acp.listModels(true)).length, 1);
  const codex = { ensureConnected: async () => {}, latestModels: [model("codex")] };
  const ctx = { request: async () => { throw Error("timed out"); } };
  await assert.rejects(listCodexModels(codex, ctx, true, { freshOnly: true }), /timed out/);
  assert.equal((await listCodexModels(codex, ctx, true)).length, 1);
  ctx.request = async () => ({ data: [] });
  assert.deepEqual(await listCodexModels(codex, ctx, true, { freshOnly: true }), []);
  assert.equal(codex.latestModels.length, 1);
});

test("manual refresh targets each CLI protocol without starting other adapters or borrowing a disabled account", limit, async t => {
  const root = setup(t);
  const { owner, ops, refresh } = probes(root);
  const calls = [];
  const ids = { codex: "codex", "deepseek-harness": "dsh", doubao: "doubao", qoder: "qodercli" };
  for (const cmd of Object.values(ids)) fs.writeFileSync(path.join(root, process.platform === "win32" ? cmd + ".exe" : cmd), "", { mode: 0o755 });
  owner.store.getCliAccountProfiles = () => [{ id: "default" }];
  ops.getCliAccountSnapshot = () => ({ loggedIn: true });
  ops.getEngine = id => ({ latestModels: [], [id === "deepseek-harness" ? "listAccountModels" : "listModels"](force, options) {
    assert.ok(force && options.freshOnly);
    calls.push(id);
    return [model(id)];
  } });
  for (const id of Object.keys(ids)) {
    assert.deepEqual(await refresh(id), { ok: true, status: "updated", count: 1 }, id);
    assert.deepEqual(calls.splice(0), [id]);
  }
  owner.store.getCliAccountProfiles = () => [{ id: "default", enabled: false }];
  assert.equal((await refresh("doubao")).status, "login_required");
  assert.equal((await refresh("claude-code")).status, "builtin");
  assert.equal((await refresh("amp")).status, "unsupported");
  assert.equal((await refresh("unknown")).status, "unknown_engine");
  assert.deepEqual(calls, []);
});

test("authenticated HTTP refresh returns the updated light state without a poll or an unrelated CLI", { timeout: 60000 }, async t => {
  const root = setup(t);
  // Keep the system process-tree tools available in the otherwise isolated PATH.
  process.env.PATH = process.platform === "win32"
    ? ["System32", "System32/wbem", "System32/WindowsPowerShell/v1.0"].map(dir => path.join(process.env.SystemRoot, dir)).join(path.delimiter)
    : "/usr/bin:/bin";
  const store = new RelayStore(root);
  const id = "fixture-acp";
  const def = { id, name: "Fixture", protocol: "acp", command: process.execPath,
    args: [path.join(import.meta.dirname, "test-engine-pool-memory.mjs"), "--fixture"] };
  assert.ok(store.upsertCustomCliEngine(def).ok);
  const relay = new RelayOrchestrator(store, {});
  const server = await createDaemonHttpServer({ store, orchestrator: relay, port: 0, telemetry: {}, clientRegistry: { listPublic: () => [] } });
  try {
    const url = `http://127.0.0.1:${server.port}/api/cli-engines/${id}/models/refresh`;
    const post = token => fetch(url, { method: "POST", headers: { "X-Astand-UI-Token": token }, signal: AbortSignal.timeout(45000) });
    assert.ok([401, 403].includes((await post("invalid")).status));
    const res = await post(server.uiToken);
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.status, "updated");
    assert.equal(result.engineId, id);
    assert.deepEqual(result.state.cliModelProbing, []);
    assert.equal(result.state.cliSubModels[id][0].modelName, "fixture");
    assert.deepEqual([...relay.extensibleEngines.keys()], [id]);
  } finally { await server.close(); await relay.shutdown(); }
});

test("a slow GET cannot swallow a manual POST or overwrite its fresh state, double clicks join, errors never toast success", limit, async t => {
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  globalThis.requestAnimationFrame = () => 1;
  const runtime = await import("../src/desktop-ui/core/ui-runtime.js");
  runtime.configureRuntime({ render() {} });
  const state = await import("../src/desktop-ui/core/ui-state.js");
  const id = "doubao";
  const snapshot = names => ({ settings: {}, cliSubModels: { [id]: names.map(name => model(id, name)) } });
  state.setState(snapshot(["before"]));
  const requests = [], toasts = [];
  const get = Promise.withResolvers(), post = Promise.withResolvers();
  let response = post.promise;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname, search } = new URL(url, "http://localhost");
    requests.push(init.method + " " + pathname + search);
    if (pathname === "/api/state") return get.promise;
    if (pathname.endsWith("/accounts")) return Response.json({ ok: true, profiles: [] });
    return response;
  });
  const modal = createCliDetailModal({ ...runtime, esc: String, isEn: () => false, isMasked: () => false,
    getState: () => state.state, iconSvg: () => "", engineIconSvg: () => "", engineLabel: String, roleQueue: () => [],
    engineCooldownModels: () => [], renderQuotaBars: () => "", renderLoginBar: () => "", renderInstallBar: () => "",
    showToast: (text, kind) => toasts.push({ text, kind }), showError: text => toasts.push({ text, kind: "error" }) });
  const render = () => modal.renderModal(html => html);
  const click = () => modal.handleAction("cd-refresh-models", {});
  modal.openDetail(id);
  await tick();
  const stale = runtime.refreshState({ silent: true });
  const loading = click();
  await click();
  assert.match(render(), /cd-refresh-models" disabled aria-busy="true"/);
  assert.deepEqual(toasts, []);
  assert.deepEqual(requests, ["GET /api/cli-engines/doubao/accounts", "GET /api/state?forceDetect=0&fetchRateLimits=0",
    "POST /api/cli-engines/doubao/models/refresh"]);
  post.resolve(Response.json({ ok: true, status: "updated", engineId: id, count: 2, state: snapshot(["one", "two"]) }));
  await loading;
  assert.match(render(), /cli:doubao:two/);
  assert.doesNotMatch(render(), /cd-refresh-models" disabled/);
  assert.match(toasts.pop().text, /2/);
  get.resolve(Response.json(snapshot(["stale"])));
  await stale;
  assert.match(render(), /cli:doubao:two/);
  for (const failed of [Response.json({}, { status: 503 }), Response.json({ ok: false, status: "failed" }),
    Response.json({ ok: false, status: "empty" }), Response.json({ ok: false, status: "timeout" })]) {
    response = failed;
    await click();
    assert.equal(toasts.pop().kind, "error");
    assert.match(render(), /cli:doubao:two/);
    assert.doesNotMatch(render(), /cd-refresh-models" disabled/);
  }
  await modal.handleAction("cd-toggle-model", { dataset: { model: "cli:doubao:one" } });
  response = Response.json({ ok: true, status: "updated", engineId: id, count: 3, state: snapshot(["one", "two", "three"]) });
  await click();
  assert.match(render(), /cli:doubao:three/);
  assert.match(render(), /已启用 \(1\)/);
});
