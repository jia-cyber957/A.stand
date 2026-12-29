import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { classifyChannelFailure, RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { syncCodexQuotaCooldowns } from "../src/core/model-cooldown.mjs";
import { QuotaCacheStore } from "../src/core/quotas/cache-store.mjs";
import { QuotaRegistry } from "../src/core/quotas/registry.mjs";
import { codexQuotaTarget, projectCodexRateLimits } from "../src/core/quotas/codex-snapshot.mjs";
import { AcpEngine } from "../src/engines/acp.mjs";
import { CodexEngine } from "../src/engines/codex.mjs";
import { currentCodexAccountScope, normalizeAccountScope } from "../src/engines/codex/quota.mjs";
import { cooldownKey } from "../src/core/store/cooldowns.mjs";
import { getCliManifest } from "../src/core/cli-catalog/manifest.mjs";
import { markRateLimitError, UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const START = 1_800_000_000_000;
const COOLDOWN_MS = 30 * 60_000;
const SWEEP_MS = 5_000;
const TIMEOUT = { timeout: 8_000 };
const CODEX_DEFAULT = "cli:codex:gpt-5-codex";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check, message) {
  const deadline = performance.now() + 2_000;
  while (!check() && performance.now() < deadline) await delay(10);
  assert.ok(check(), message);
}

async function provider(t, respond = () => ({ data: [{ id: "alpha" }], choices: [{ message: { content: "OK" } }] })) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString();
      const request = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      };
      requests.push(request);
      const response = await respond(request);
      res.writeHead(response.status || 200, { "content-type": "application/json", ...response.headers });
      res.end(JSON.stringify(response.body || response));
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, options) => {
    assert.equal(new URL(input.url || input).origin, origin, "Requests must use the loopback provider");
    return fetch(input, options);
  });
  return { baseUrl: `${origin}/v1`, requests };
}

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "astand-cooldown-"));
  const relays = [];
  const telemetry = { record: t.mock.fn(), getSummary: () => ({}) };
  let now = START;
  t.mock.method(Date, "now", () => now);
  t.mock.method(CodexEngine.prototype, "readRateLimits", async () => null);
  const store = new RelayStore(cwd);
  store.updateTopSettings({ enabled: true, lang: "en", longRunCheckinMin: 0 });
  t.after(async () => {
    for (const relay of relays.reverse()) {
      if (!relay.shuttingDown) await relay.shutdown();
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return {
    cwd, store, telemetry,
    setNow(value) { now = value; },
    start(activeStore = store) {
      const relay = new RelayOrchestrator(activeStore, telemetry);
      relays.push(relay);
      return relay;
    },
  };
}

function queue(store, ...ids) {
  store.updateTopSettings({ roles: { oracle: { queue: ids, selectionMode: "smart", customRules: "" } } });
}

function channel(store, baseUrl, apiKey, ...modelNames) {
  return store.upsertChannel({ baseUrl, apiKey, modelNames });
}

function cool(store, id, untilMs) {
  return store.setCooldown(id, { untilMs, reason: "rate_limit_reached" });
}

function healthyTurn(model, sessionId, reused = false) {
  return { text: "Done", resolvedModel: model.modelName || model.name, sessionId, reused, elapsedMs: 1,
    usage: { cacheReported: false } };
}

function ask(relay, cwd, options = {}) {
  return relay.ask({ cwd, prompt: "Answer the user's question", waitSec: 2, ...options });
}

function review(relay, cwd, options = {}) {
  return relay.review({ cwd, instructions: "Review the requested change", waitSec: 2, ...options });
}

function assertDeadline(store, id, untilMs, reason = "rate_limit_reached") {
  const cooldown = store.getActiveCooldown(id);
  assert.ok(cooldown, `Expected a cooldown for ${id}`);
  assert.equal(cooldown.untilMs, untilMs);
  assert.equal(cooldown.untilIso, new Date(untilMs).toISOString());
  assert.equal(cooldown.manualOnly, false);
  assert.equal(cooldown.reason, reason);
  return cooldown;
}

function assertHi(request, model, key) {
  assert.ok(request, "Expected a recovery request");
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.authorization, `Bearer ${key}`);
  assert.equal(request.body.model, model);
  assert.deepEqual(request.body.messages, [{ role: "user", content: "hi" }]);
  assert.equal(request.body.max_tokens, 1);
  assert.equal(request.body.tools, undefined);
}

await test("every static local import and re-export in src forms an acyclic graph", TIMEOUT, async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entryPoints = fs.readdirSync(path.join(root, "src"), { recursive: true })
    .filter((name) => /\.[cm]?js$/.test(name)).map((name) => `src/${name.replaceAll("\\", "/")}`);
  const seen = new Set(entryPoints);
  const graph = new Map(entryPoints.map((file) => [file, []]));
  await build({
    absWorkingDir: root, entryPoints, bundle: true, write: false, logLevel: "silent",
    format: "esm", platform: "node", outdir: "dist",
    plugins: [{
      name: "static-source-imports",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path: specifier, importer, kind }) => {
          if (kind === "entry-point") return { path: path.posix.normalize(specifier), namespace: "source" };
          if (kind === "import-statement" && specifier.startsWith(".")) {
            const target = path.posix.join(path.posix.dirname(importer), specifier);
            if (seen.has(target)) graph.get(importer).push(target);
            else assert.ok(!/\.[cm]?js$/.test(target), `Unresolved JavaScript import ${importer} -> ${target}`);
          }
          return { path: specifier, external: true };
        });
        builder.onLoad({ filter: /.*/, namespace: "source" }, ({ path: file }) => ({
          contents: fs.readFileSync(path.join(root, file), "utf8"), loader: "js",
        }));
      },
    }],
  });
  assert.ok(graph.has("src/core/error-classify.mjs"));
  assert.deepEqual(graph.get("src/core/error-classify.mjs"), [], "the classifier must stay a leaf");
  const complete = new Set();
  const stack = new Set();
  function visit(file) {
    assert.ok(!stack.has(file), `Static import cycle: ${[...stack, file].join(" -> ")}`);
    if (complete.has(file)) return;
    stack.add(file);
    for (const target of graph.get(file)) visit(target);
    stack.delete(file);
    complete.add(file);
  }
  for (const file of graph.keys()) visit(file);
});

await test("sweep probes expired Qoder accounts independently using the dispatch overlay", TIMEOUT, async (t) => {
  const { cwd, store, start } = fixture(t);
  const id = "cli:qoder:qoder-model";
  const added = store.addCliAccountProfile("qoder", "Secondary");
  assert.equal(added.ok, true);
  const secondary = store.getCliAccountProfiles("qoder").find(({ id }) => id !== "default").id;
  const scope = `qoder::${secondary}`;
  const defaultScope = "qoder::default";
  const defaultDone = deferred();
  t.after(() => defaultDone.resolve());
  // Pool A #53/#50 fixture route: qoder cannot be actively added to the Oracle
  // queue (read-only default-deny), so persist it directly as a historical
  // queued config — the sweep under test only needs the model queued.
  store.settings.roles.oracle.queue = [id];
  store.settings.roles.oracle.modelId = id;
  store.saveSettings();
  store.setCooldown(id, { accountScope: defaultScope, untilMs: START });
  store.setCooldown(id, { accountScope: scope, untilMs: START });
  const relay = start();
  const launches = [];
  relay.modelCooldowns.createCliEngine = (engine) => ({
    async runTurn(input) {
      assert.equal(engine, "qoder");
      assert.equal(input.model.id, id);
      assert.match(input.prompt, /^hi\n/);
      const args = input.launchOverlay?.extraArgs ?? [];
      launches.push(args);
      if (!args.length) {
        await defaultDone.promise;
        throw new Error("HTTP 429 Too Many Requests");
      }
      return { text: "OK" };
    },
  });
  relay.modelCooldowns.sweep();
  relay.modelCooldowns.sweep();
  await waitFor(() => !store.getActiveCooldown(id, { accountScope: scope }), "secondary probe should clear its own bucket");
  assert.equal(store.getActiveCooldown(id, { accountScope: defaultScope }).untilMs, START);
  assert.deepEqual(launches, [[], ["--config-dir", path.join(cwd, "cli-profiles", "qoder", secondary)]]);
  defaultDone.resolve();
  await waitFor(() => store.getActiveCooldown(id, { accountScope: defaultScope })?.untilMs > START, "default probe should recool its own bucket");
  assert.equal(store.getActiveCooldown(id, { accountScope: scope }), null);
  assert.equal(launches.length, 2);
});

await test("concurrent default and secondary Codex probes keep their environments and cooldown buckets isolated", TIMEOUT, async (t) => {
  const { cwd, store, start } = fixture(t);
  const nativeHome = path.join(cwd, "native");
  const originalHome = process.env.CODEX_HOME;
  const secondaryDone = deferred();
  const launches = [];
  t.after(() => {
    if (originalHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalHome;
  });
  process.env.CODEX_HOME = nativeHome;
  const nativeScope = currentCodexAccountScope();
  assert.equal(store.addCliAccountProfile("codex", "Secondary").ok, true);
  const secondary = store.getCliAccountProfiles("codex").find(({ id }) => id !== "default").id;
  const secondaryHome = path.join(cwd, "cli-profiles", "codex", secondary);
  const secondaryScope = `codex::${secondary}`;
  const defaultScope = "codex::default";
  const foreignScope = normalizeAccountScope(secondaryHome);
  const bucket = (scope) => store.cooldowns.items[cooldownKey(CODEX_DEFAULT, scope)];
  const expire = (scope) => store.setCooldown(CODEX_DEFAULT, { accountScope: scope, untilMs: START });
  queue(store, CODEX_DEFAULT);
  expire(secondaryScope);
  const relay = start();
  relay.modelCooldowns.createCliEngine = () => ({
    async runTurn() {
      launches.push(process.env.CODEX_HOME);
      if (launches.length === 1) {
        await secondaryDone.promise;
        assert.equal(process.env.CODEX_HOME, secondaryHome);
        return { text: "OK" };
      }
      if (process.env.CODEX_HOME === nativeHome) throw new Error("HTTP 429 Too Many Requests");
      return { text: "OK" };
    },
  });
  try {
    relay.modelCooldowns.sweep();
    await waitFor(() => launches.length === 1, "secondary probe must hold the profile environment");
    assert.equal(process.env.CODEX_HOME, secondaryHome);
    const nativeBuckets = [defaultScope, nativeScope, undefined];
    for (const scope of nativeBuckets) expire(scope);
    const foreign = expire(foreignScope);
    relay.modelCooldowns.sweep();
    await delay(20);
    assert.deepEqual(launches, [secondaryHome]);
    secondaryDone.resolve();
    await waitFor(() => relay.modelCooldowns.probing.size === 0, "every queued probe must settle");
    assert.equal(bucket(secondaryScope), undefined);
    assert.equal(bucket(foreignScope), foreign);
    for (const scope of nativeBuckets) assert.equal(bucket(scope)?.untilMs, START + COOLDOWN_MS);
    assert.deepEqual(launches, [secondaryHome, nativeHome, nativeHome, nativeHome]);
    assert.equal(process.env.CODEX_HOME, nativeHome);
  } finally {
    secondaryDone.resolve();
    await relay.shutdown();
  }
});

await test("ask persists the 30-minute quota deadline and startup releases the API model at expiry", TIMEOUT, async (t) => {
  const api = await provider(t);
  const { cwd, store, start, setNow, telemetry } = fixture(t);
  const { id } = channel(store, api.baseUrl, "api-alpha", "alpha").models[0];
  queue(store, id);
  let limited = true;
  const runTurn = t.mock.method(AcpEngine.prototype, "runTurn", async ({ model }) => {
    if (limited) throw new Error("HTTP 429 quota exhausted");
    return healthyTurn(model, "recovered-session");
  });
  const original = start();
  const failed = await ask(original, cwd);
  assert.equal(failed.status, "failed", failed.text);
  assert.match(failed.text, /\[ALL_ENGINES_EXHAUSTED\]/);
  const saved = assertDeadline(store, id, START + COOLDOWN_MS, "quota_depleted");
  await original.shutdown();

  setNow(START + 5 * 60_000);
  const beforeExpiry = new RelayStore(cwd);
  assert.deepEqual(beforeExpiry.getActiveCooldown(id), saved);
  const earlyRestart = start(beforeExpiry);
  await delay(0);
  const blocked = await ask(earlyRestart, cwd);
  assert.equal(blocked.status, "all_exhausted", blocked.text);
  assert.equal(runTurn.mock.callCount(), 1);
  assert.deepEqual(api.requests, []);
  assert.deepEqual(beforeExpiry.getActiveCooldown(id), saved);
  await earlyRestart.shutdown();

  setNow(saved.untilMs);
  const expiredStore = new RelayStore(cwd);
  assert.deepEqual(expiredStore.getActiveCooldown(id), saved);
  assert.deepEqual(expiredStore.getAllActiveCooldowns()[id], saved);
  const restarted = start(expiredStore);
  await waitFor(() => !expiredStore.getActiveCooldown(id), "Startup should restore eligibility at the quota deadline");
  assert.deepEqual(api.requests, [], "A known quota deadline does not require an upstream probe");
  assert.equal(new RelayStore(cwd).getActiveCooldown(id), null);
  assert.equal(restarted.jobs.size, 0);
  assert.deepEqual(expiredStore.listSessions(), []);
  assert.equal(telemetry.record.mock.callCount(), 0);
  assert.equal(runTurn.mock.callCount(), 1, "Quota release should not start another delegated turn");

  limited = false;
  const result = await ask(restarted, cwd);
  assert.equal(result.status, "completed", result.text);
  assert.equal(result.sessionId, "recovered-session");
  assert.equal(runTurn.mock.callCount(), 2);
});

for (const resetsAtMs of [undefined, START + 7 * 60_000]) {
  await test(resetsAtMs ? "native review preserves the provider reset deadline" : "native review defaults to 30 minutes", TIMEOUT, async (t) => {
    const { cwd, store, start } = fixture(t);
    queue(store, CODEX_DEFAULT);
    const runReview = t.mock.method(CodexEngine.prototype, "runReview", async () => {
      const message = resetsAtMs ? "HTTP 429 quota exhausted" : "Codex review error: HTTP 429 quota exhausted";
      throw Object.assign(new Error(message), { isRateLimit: true, resetsAtMs: resetsAtMs ?? START + 5 * 60 * 60_000 });
    });
    const result = await review(start(), cwd);
    assert.equal(result.status, "failed", result.text);
    assert.match(result.text, /\[ALL_ENGINES_EXHAUSTED\]/);
    assert.equal(runReview.mock.callCount(), 1);
    assertDeadline(store, CODEX_DEFAULT, resetsAtMs ?? START + COOLDOWN_MS, "quota_depleted");
  });
}

await test("persisted Codex cooldown applies only to the normalized account scope", TIMEOUT, async (t) => {
  const { cwd, store, start } = fixture(t);
  const originalHome = process.env.CODEX_HOME;
  t.after(() => {
    if (originalHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalHome;
  });
  const accountA = path.join(cwd, "account-a");
  process.env.CODEX_HOME = accountA;
  queue(store, CODEX_DEFAULT);
  const first = start();
  const codex = first.engines.codex;
  codex.runTurn = async () => assert.fail("An exhausted account must not start a turn");
  codex.isCurrentQuotaSnapshot = () => true;
  codex.readRateLimits = async () => ({
    fetchedAtMs: START, accountScope: codex.currentAccountScope(),
    primary: { usedPercent: 100, resetsAtMs: START + COOLDOWN_MS },
  });
  assert.match((await ask(first, cwd)).text, /ALL_ENGINES_EXHAUSTED/);
  const scopeA = codex.currentAccountScope();
  assert.equal(store.getActiveCooldown(CODEX_DEFAULT).accountScope, scopeA);
  await first.shutdown();

  process.env.CODEX_HOME = accountA + path.sep + ".";
  const reopened = new RelayStore(cwd);
  assert.equal(reopened.getActiveCooldown(CODEX_DEFAULT).accountScope, scopeA);

  process.env.CODEX_HOME = path.join(cwd, "account-b");
  const second = start(reopened);
  const scopeB = second.engines.codex.currentAccountScope();
  assert.equal(reopened.getActiveCooldown(CODEX_DEFAULT, { accountScope: scopeB }), null);
  assert.equal(reopened.getActiveCooldown(CODEX_DEFAULT, { accountScope: scopeA }).reason, "5h_quota_exhausted");
  assert.equal(Object.hasOwn(reopened.getAllActiveCooldowns(), CODEX_DEFAULT), false);
  second.engines.codex.runTurn = async ({ model }) => healthyTurn(model, "new-account");
  assert.equal((await ask(second, cwd)).status, "completed");

  second.engines.codex.runTurn = async () => { throw new Error("HTTP 429 quota exhausted"); };
  assert.equal((await ask(second, cwd)).status, "failed");
  assert.equal(reopened.getActiveCooldown(CODEX_DEFAULT).accountScope, scopeB);
  assert.equal(reopened.getActiveCooldown(CODEX_DEFAULT, { accountScope: scopeA }).reason, "5h_quota_exhausted");
  const legacy = cool(reopened, "legacy", START + COOLDOWN_MS);
  assert.equal(reopened.getActiveCooldown("legacy", { accountScope: scopeB }), legacy);
});

await test("restarting restores a fresh Codex ledger snapshot; expired windows and new logins cannot cool the model", TIMEOUT, async (t) => {
  const { cwd, store, setNow, start } = fixture(t);
  const home = process.env.CODEX_HOME;
  process.env.CODEX_HOME = cwd;
  t.after(() => {
    if (home === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = home;
  });
  const authPath = path.join(cwd, "auth.json");
  fs.writeFileSync(authPath, JSON.stringify({ account_id: "account-a" }));
  const target = codexQuotaTarget();
  const cacheStore = new QuotaCacheStore(cwd);
  const writer = new QuotaRegistry({ cacheStore });
  writer.recordCodexRateLimits(target, { accountScope: target.codexHome, codexIdentity: target.codexIdentity,
    fetchedAtMs: START, planType: "pro", primary: { usedPercent: 100, remainingPercent: 0, resetsAtMs: START + 20_000 } });
  await cacheStore.flush();
  await writer.close();

  const restored = new QuotaCacheStore(cwd);
  await restored.load();
  const engine = start().engines.codex;
  const reader = new QuotaRegistry({ cacheStore: restored, context: { codexEngine: engine } });
  t.after(() => reader.close());
  const models = [{ id: CODEX_DEFAULT, engine: "codex" }];
  assert.equal(projectCodexRateLimits(engine).primary.remainingPercent, 0);
  assert.equal(projectCodexRateLimits(engine).cached, true);
  await syncCodexQuotaCooldowns(store, models, engine);
  assert.equal(store.getActiveCooldown(CODEX_DEFAULT).untilMs, START + 20_000);

  store.clearCooldown(CODEX_DEFAULT);
  setNow(START + 20_001);
  await syncCodexQuotaCooldowns(store, models, engine);
  assert.equal(store.getActiveCooldown(CODEX_DEFAULT), null);
  setNow(START + 45_001);
  assert.equal(projectCodexRateLimits(engine).stale, true);
  await syncCodexQuotaCooldowns(store, models, engine);
  assert.equal(store.getActiveCooldown(CODEX_DEFAULT), null);

  setNow(START);
  fs.writeFileSync(authPath, JSON.stringify({ account_id: "account-b" }));
  assert.equal(projectCodexRateLimits(engine), null);
  await syncCodexQuotaCooldowns(store, models, engine);
  assert.equal(store.getActiveCooldown(CODEX_DEFAULT), null);
});

await test("periodic API recovery is single-flight, recools on 429, and leaves healthy traffic independent", TIMEOUT, async (t) => {
  const firstProbe = deferred();
  let probeCount = 0;
  const api = await provider(t, async () => {
    if (++probeCount === 1) {
      await firstProbe.promise;
      return { status: 429, body: { error: { message: "Too Many Requests" } } };
    }
    return { choices: [{ message: { content: "OK" } }] };
  });
  t.after(() => firstProbe.resolve());
  const { cwd, store, start, setNow, telemetry } = fixture(t);
  const [a, b, c] = ["alpha", "beta", "gamma"]
    .map((name) => channel(store, api.baseUrl, `key-${name}`, name).models[0].id);
  queue(store, a, b, c);
  const initialDeadline = START + SWEEP_MS;
  const original = cool(store, a, initialDeadline);
  const runTurn = t.mock.method(AcpEngine.prototype, "runTurn", async ({ model }) =>
    healthyTurn(model, `${model.modelName}-session`));
  t.mock.timers.enable({ apis: ["setInterval"] });
  const relay = start();
  await delay(0);
  assert.deepEqual(api.requests, []);

  setNow(initialDeadline);
  t.mock.timers.tick(SWEEP_MS);
  await waitFor(() => api.requests.length === 1, "The periodic tick should probe an idle expired model");
  assertHi(api.requests[0], "alpha", "key-alpha");
  assert.deepEqual(store.getActiveCooldown(a), original);
  assert.equal(relay.jobs.size, 0);
  t.mock.timers.tick(SWEEP_MS);
  const [pinned, ...results] = await Promise.all([
    ask(relay, cwd, { modelId: a }), ask(relay, cwd, { modelId: b }), review(relay, fs.mkdtempSync(path.join(cwd,'review-')), { modelId: c }),
  ]);
  assert.equal(pinned.status, "model_unavailable", pinned.text);
  assert.match(pinned.text, /awaiting health check/);
  assert.match(pinned.text, /Healthy alternatives[^\n]*beta/);
  for (const result of results) assert.equal(result.status, "completed", result.text);
  assert.deepEqual(results.map(({ sessionId }) => sessionId), ["beta-session", "gamma-session"]);
  assert.deepEqual(runTurn.mock.calls.map(({ arguments: [input] }) => input.model.id).sort(), [b, c].sort());
  assert.deepEqual(store.listSessions().map(({ sessionId }) => sessionId).sort(), ["beta-session", "gamma-session"]);
  assert.equal(telemetry.record.mock.callCount(), 2);
  const recoolDeadline = initialDeadline + COOLDOWN_MS;
  firstProbe.resolve();
  await waitFor(() => store.getActiveCooldown(a)?.untilMs === recoolDeadline, "A failed probe should start a new cooldown");
  const renewed = assertDeadline(new RelayStore(cwd), a, recoolDeadline);
  assert.ok(renewed.tailSeq > original.tailSeq, "A renewed cooldown should move to the tail");
  assert.equal(api.requests.length, 1);
  assert.deepEqual(Object.keys(store.getAllActiveCooldowns()), [a]);

  store.updateTopSettings({ roles: { oracle: { queue: [a, b, c], selectionMode: "ordered" } } });
  setNow(recoolDeadline - 1);
  t.mock.timers.tick(SWEEP_MS);
  const healthy = await ask(relay, cwd, { modelId: b });
  assert.equal(healthy.sessionId, "beta-session");
  assert.equal(api.requests.length, 1);

  setNow(recoolDeadline);
  // #28: the cooled primary is never silently replaced; the Lead names the healthy model.
  const duringRecovery = await ask(relay, cwd, { modelId: b });
  assert.equal(duringRecovery.sessionId, "beta-session");
  await waitFor(() => api.requests.length === 2, "Dispatch should trigger a new probe without a periodic tick");
  assertHi(api.requests[1], "alpha", "key-alpha");
  await waitFor(() => !store.getActiveCooldown(a), "A successful probe should clear the renewed cooldown");
  const restored = await ask(relay, cwd);
  assert.equal(restored.status, "completed", restored.text);
  assert.equal(restored.sessionId, "alpha-session");
  assert.equal(api.requests.length, 2);
});

await test("a CLI expiry uses an isolated read-only hi turn while a healthy model runs", TIMEOUT, async (t) => {
  const { cwd, store, start, setNow, telemetry } = fixture(t);
  const healthyId = "cli:codex:healthy";
  queue(store, CODEX_DEFAULT, healthyId);
  cool(store, CODEX_DEFAULT, START + SWEEP_MS);
  const finishHealthy = deferred();
  t.after(() => finishHealthy.resolve());
  const shutdown = t.mock.method(CodexEngine.prototype, "shutdown", async () => {});
  const runTurn = t.mock.method(CodexEngine.prototype, "runTurn", async ({ model, onSessionReady, prompt }) => {
    if (model.id === healthyId) {
      onSessionReady?.("healthy-cli-session");
      await finishHealthy.promise;
      return healthyTurn(model, "healthy-cli-session");
    }
    if (prompt.startsWith("hi\n")) return { ...healthyTurn(model, "isolated-probe-session"), text: "OK" };
    return healthyTurn(model, "restored-cli-session");
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const relay = start();
  await delay(0);
  const launched = await ask(relay, cwd, { waitSec: 0, modelId: healthyId });
  assert.equal(launched.status, "started", launched.text);
  assert.equal(launched.modelId, healthyId);
  assert.equal(runTurn.mock.callCount(), 1);

  setNow(START + SWEEP_MS);
  t.mock.timers.tick(SWEEP_MS);
  await waitFor(() => !store.getActiveCooldown(CODEX_DEFAULT), "An expired CLI model should be restored in the background");
  assert.equal(runTurn.mock.callCount(), 2);
  const probe = runTurn.mock.calls[1];
  const [input] = probe.arguments;
  assert.equal(input.model.id, CODEX_DEFAULT);
  assert.match(input.prompt, /^hi\b/i);
  assert.match(input.prompt, /Reply with OK\./i);
  assert.equal(input.sandbox, "read-only");
  assert.ok(!input.existingSessionId);
  assert.notEqual(probe.this, relay.engines.codex);
  await waitFor(() => shutdown.mock.calls.some((call) => call.this === probe.this), "The isolated probe adapter should shut down");
  assert.ok(shutdown.mock.calls.every((call) => call.this !== relay.engines.codex));
  const inspected = await relay.poll(launched.jobId, { waitSec: 0 });
  assert.equal(inspected.status, "manual_inspect", inspected.text);
  assert.equal(relay.jobs.size, 1);
  assert.equal(store.getSessionById("isolated-probe-session"), null);
  assert.equal(telemetry.record.mock.callCount(), 0);
  finishHealthy.resolve();
  const finished = await relay.poll(launched.jobId, { waitSec: 2 });
  assert.equal(finished.status, "completed", finished.text);
  const restored = await ask(relay, cwd);
  assert.equal(restored.status, "completed", restored.text);
  assert.equal(runTurn.mock.calls[2].arguments[0].model.id, CODEX_DEFAULT);
  assert.equal(runTurn.mock.calls[2].this, relay.engines.codex);
});

await test("insufficient permissions is authentication failure and does not cool the model", TIMEOUT, async (t) => {
  const { cwd, store, start } = fixture(t);
  const a = "cli:codex:restricted";
  const b = "cli:codex:healthy";
  queue(store, a, b);
  const forbidden = markRateLimitError(new Error("insufficient permissions to access this model"));
  assert.equal(classifyChannelFailure(forbidden), "auth");
  assert.ok(!forbidden.isQuotaDepleted);
  assert.ok(!forbidden.isRateLimit);
  t.mock.method(CodexEngine.prototype, "runTurn", async ({ model }) => {
    if (model.id === a) throw forbidden;
    return healthyTurn(model, "authorized-session");
  });
  const relay = start();
  store.updateTopSettings({ autoFallbackOnLimit: false });
  const result = await ask(relay, cwd);
  assert.equal(result.status, "failed", result.text);
  assert.match(result.text, /insufficient permissions.*model/);
  assert.match(result.text, /Healthy alternatives[^\n]*cli:codex:healthy/);
  assert.deepEqual(store.getAllActiveCooldowns(), {});
  assert.doesNotMatch(result.text, /\[(ALL_ENGINES_EXHAUSTED|SESSION_MODEL_RATE_LIMITED)\]/);
  const explicit = await ask(relay, cwd, { modelId: b });
  assert.equal(explicit.status, "completed", explicit.text);
  assert.equal(explicit.sessionId, "authorized-session");
});

await test("a hot session reports its own 429 and a fresh session can use the healthy fallback", TIMEOUT, async (t) => {
  const { cwd, store, start } = fixture(t);
  const a = "cli:codex:hot";
  const b = "cli:codex:healthy";
  queue(store, a, b);
  const hotId = "hot-cli-session";
  store.setSessionById(hotId, { cwd, engine: "codex", modelId: a, turns: 2 });
  const runTurn = t.mock.method(CodexEngine.prototype, "runTurn", async ({ model }) => {
    if (model.id === a) throw new Error("HTTP 429 quota exhausted");
    return healthyTurn(model, "fresh-cli-session");
  });
  const relay = start();
  const hot = await ask(relay, cwd, { sessionId: hotId });
  assert.equal(hot.status, "failed", hot.text);
  assert.match(hot.text, /\[SESSION_MODEL_RATE_LIMITED\]/);
  assert.doesNotMatch(hot.text, /\[ALL_ENGINES_EXHAUSTED\]/);
  assert.equal(runTurn.mock.callCount(), 1);
  assert.equal(runTurn.mock.calls[0].arguments[0].existingSessionId, hotId);
  assert.equal(store.getSessionById(hotId).turns, 2);
  assertDeadline(store, a, START + COOLDOWN_MS, "quota_depleted");
  const pinnedReview = await review(relay, cwd, { sessionId: hotId });
  assert.equal(pinnedReview.status, "session_model_rate_limited", pinnedReview.text);
  assert.match(pinnedReview.text, /\[SESSION_MODEL_RATE_LIMITED\]/);
  store.updateTopSettings({ autoFallbackOnLimit: false });
  const fresh = await ask(relay, cwd);
  assert.equal(fresh.status, "model_unavailable", fresh.text);
  assert.match(fresh.text, /Healthy alternatives[^\n]*cli:codex:healthy/);
  store.updateTopSettings({ autoFallbackOnLimit: true });
  const explicitFresh = await ask(relay, cwd, { modelId: b });
  assert.equal(explicitFresh.status, "completed", explicitFresh.text);
  assert.equal(explicitFresh.sessionId, "fresh-cli-session");
  assert.deepEqual(runTurn.mock.calls.map(({ arguments: [input] }) => input.model.id), [a, b]);
});

await test("successful connection tests and key edits clear only their matching cooldowns", TIMEOUT, async (t) => {
  const api = await provider(t, ({ authorization }) => authorization === "Bearer bad-key"
    ? { status: 401, body: { error: "bad key" } }
    : { data: [{ id: "alpha" }, { id: "beta" }] });
  const { cwd, store, start } = fixture(t);
  const primary = channel(store, api.baseUrl, "old-key", "alpha", "beta");
  const [a, b] = primary.models.map(({ id }) => id);
  const { id: c } = channel(store, api.baseUrl, "other-key", "gamma").models[0];
  // A custom Node executable is installed, not authenticated. Give the connection test a
  // real local CLI probe with explicit synthetic login evidence, never a developer's account.
  const engine = "claude-code";
  const win = process.platform === "win32";
  fs.writeFileSync(path.join(cwd, win ? "claude.cmd" : "claude"), win
    ? "@echo off\r\necho fixture 1.0.0\r\n" : "#!/bin/sh\necho 'fixture 1.0.0'\n", { mode: 0o700 });
  const saved = Object.fromEntries(["PATH","HOME","USERPROFILE","ANTHROPIC_API_KEY"].map(k => [k, process.env[k]]));
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v == null) delete process.env[k]; else process.env[k] = v; });
  Object.assign(process.env, { HOME: cwd, USERPROFILE: cwd, PATH: cwd });
  delete process.env.ANTHROPIC_API_KEY;
  const cliModel = `cli:${engine}:${engine}-model`;
  for (const id of [a, c, cliModel, CODEX_DEFAULT]) cool(store, id, START + COOLDOWN_MS);
  store.setCooldown(b, { reason: "balance_depleted", manualOnly: true });
  const relay = start();

  const failed = await relay.testConnection({ mode: "api", channelId: primary.id, apiKey: "bad-key" });
  assert.equal(failed.ok, false);
  assert.ok(store.getActiveCooldown(a));
  assert.ok(store.getActiveCooldown(b));
  const modelResult = await relay.testConnection({ mode: "api", modelId: a });
  assert.equal(modelResult.ok, true, modelResult.error);
  assert.equal(store.getActiveCooldown(a), null);
  assert.ok(store.getActiveCooldown(b));
  cool(store, a, START + COOLDOWN_MS);
  const channelResult = await relay.testConnection({ mode: "api", channelId: primary.id });
  assert.equal(channelResult.ok, true, channelResult.error);
  assert.equal(store.getActiveCooldown(a), null);
  assert.equal(store.getActiveCooldown(b), null);
  assert.ok(store.getActiveCooldown(c));
  assert.deepEqual(api.requests.map(({ method, url }) => [method, url]), Array(3).fill(["GET", "/v1/models"]));

  const unauth = await relay.testConnection({ mode: "cli", engine });
  assert.equal(unauth.ok, false);
  assert.ok(store.getActiveCooldown(cliModel), "no login evidence cannot clear cooldowns");
  process.env.ANTHROPIC_API_KEY = "fixture-local-only";
  const cliResult = await relay.testConnection({ mode: "cli", engine });
  assert.equal(cliResult.ok, true, cliResult.error);
  assert.equal(store.getActiveCooldown(cliModel), null);
  assert.ok(store.getActiveCooldown(CODEX_DEFAULT));
  cool(store, a, START + COOLDOWN_MS);
  store.setCooldown(b, { reason: "balance_depleted", manualOnly: true });
  store.upsertChannel({ id: primary.id, apiKey: "new-key", modelNames: ["alpha", "beta"] });
  assert.equal(store.getModelById(a).apiKey, "new-key");
  assert.equal(store.getModelById(b).apiKey, "new-key");
  assert.equal(store.getActiveCooldown(a), null);
  assert.equal(store.getActiveCooldown(b), null);

  cool(store, a, START + COOLDOWN_MS);
  cool(store, b, START + COOLDOWN_MS);
  store.upsertModel({ id: a, mode: "api", modelName: "alpha", apiKey: "model-key" });
  assert.equal(store.getModelById(a).apiKey, "model-key");
  assert.equal(store.getModelById(b).apiKey, "new-key");
  assert.equal(store.getActiveCooldown(a), null);
  assert.deepEqual(Object.keys(new RelayStore(cwd).getAllActiveCooldowns()).sort(), [b, c, CODEX_DEFAULT].sort());
});

await test("probe outcomes honor Retry-After and distinguish transient failures from depleted balance", TIMEOUT, async (t) => {
  const api = await provider(t, ({ body }) => {
    if (body.model === "rate") return { status: 429, headers: { "Retry-After": "90" }, body: { error: "Try later" } };
    if (body.model === "quota") return { status: 429, body: { error: { code: "insufficient_quota", message: "Upgrade billing" } } };
    return { status: 503, body: { error: "Service unavailable" } };
  });
  const { store, start } = fixture(t);
  const [rate, quota, transient, unqueued] = channel(store, api.baseUrl, "probe-key", "rate", "quota", "transient", "unqueued").models.map(({ id }) => id);
  const initial = cool(store, unqueued, START);
  for (const id of [rate, quota, transient]) cool(store, id, START);
  queue(store, rate, quota, transient, CODEX_DEFAULT);
  const relay = start();
  await waitFor(() => store.getActiveCooldown(transient)?.reason === "probe_failed" &&
    store.getActiveCooldown(quota)?.untilMs > START && store.getActiveCooldown(rate)?.untilMs > START, "Each queued expiry should settle");
  assertDeadline(store, rate, START + 90_000);
  assert.equal(store.getActiveCooldown(transient).untilMs, START + COOLDOWN_MS);
  assert.equal(store.getActiveCooldown(quota).reason, "balance_depleted");
  assert.equal(store.getActiveCooldown(quota).untilMs, START + COOLDOWN_MS);
  assert.deepEqual(store.getActiveCooldown(unqueued), initial);
  assert.equal(api.requests.length, 3);
  const { roles } = await relay.sessionAction({ action: "status" });
  const cooledIds = [rate, quota, transient].sort((a, b) => store.getActiveCooldown(a).tailSeq - store.getActiveCooldown(b).tailSeq);
  assert.deepEqual(roles.oracle.queue.map(({ id }) => id), [CODEX_DEFAULT, ...cooledIds]);
  assert.deepEqual(store.settings.roles.oracle.queue, [rate, quota, transient, CODEX_DEFAULT]);
});

await test("shutdown terminates an in-flight read-only ACP child and preserves the expired cooldown", TIMEOUT, async (t) => {
  const { cwd, store, start } = fixture(t);
  const engine = "kimi";
  const marker = path.join(cwd, "probe.json");
  const script = "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, cwd: process.cwd() })); setInterval(() => {}, 1000);";
  // #50: a headless shell cannot enforce Oracle read-only. Use the real ACP transport
  // and subprocess lifecycle, with its external CLI binary pinned to a local fixture.
  const id = "cli:kimi:fixture";
  queue(store, id);
  const expired = cool(store, id, START);
  const relay = start();
  relay.modelCooldowns.createCliEngine = (name) => {
    assert.equal(name, engine);
    return new UniversalAcpEngine({...getCliManifest(name), args:["-e", script, "--", marker]}, () => ({command:process.execPath, useShell:false}));
  };
  // Never-used CLIs no longer auto-probe on startup.
  relay.modelCooldowns.sweep();
  await waitFor(() => fs.existsSync(marker) && fs.statSync(marker).size > 0, "The CLI probe should start a real subprocess");
  const child = JSON.parse(fs.readFileSync(marker, "utf8"));
  assert.notEqual(child.cwd, cwd);
  assert.equal(path.resolve(path.dirname(child.cwd)), path.resolve(os.tmpdir()));
  assert.match(path.basename(child.cwd), /^astand-model-probe-[A-Za-z0-9]+$/);
  t.after(() => fs.rmSync(child.cwd, { recursive: true, force: true, maxRetries: 3 }));
  assert.ok(process.kill(child.pid, 0));
  await relay.shutdown();
  await waitFor(() => {
    try { process.kill(child.pid, 0); return false; }
    catch (err) { return err.code === "ESRCH"; }
  }, "Shutdown should terminate the probing subprocess");
  assert.equal(fs.existsSync(child.cwd), false);
  assert.deepEqual(new RelayStore(cwd).getActiveCooldown(id), expired);
});
