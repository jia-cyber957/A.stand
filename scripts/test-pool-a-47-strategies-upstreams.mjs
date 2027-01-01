import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { createStrategySnapshot, leadTierGuidance } from "../src/core/orchestrator/strategy-sync.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

const TIMEOUT = 30_000;

function tempData(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-pool-a47-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const BUILTIN_IDS = ["max_quality", "balanced", "free_first"];

test("#47 built-ins are exactly 3 with wakeupMode only (per-CLI strategy caps removed); legacy 5 ids migrate and customs survive", { timeout: 8000 }, (t) => {
  const dir = tempData(t);
  let store = new RelayStore(dir);
  assert.deepEqual(store.settings.smartStrategies.map(({ id }) => id), BUILTIN_IDS);
  assert.deepEqual(store.settings.smartStrategies.map(({ name }) => name), ["全线顶配", "均衡主力", "免费优先"]);
  assert.equal(store.settings.activeStrategyId, "balanced", "balanced is the default active strategy");
  for (const s of store.settings.smartStrategies) {
    assert.equal(s.wakeupMode, "batch");
    assert.equal("maxConcurrencyPerCliEnabled" in s, false);
    assert.equal("maxConcurrencyPerCli" in s, false);
  }

  // Legacy file: old 5 built-ins (quality edited by the user) + one custom, active=quality.
  const customId = `custom-${crypto.randomUUID()}`;
  const legacy = structuredClone(store.settings);
  legacy.smartStrategies = [
    { id: "ordered", name: "按序兜底", description: "old", prompt: "old ordered prompt" },
    { id: "economy", name: "日常省钱", description: "old eco", prompt: "old economy prompt" },
    { id: "balanced", name: "均衡主力", description: "bal", prompt: "bal prompt" },
    { id: "quality", name: "我的顶配", description: "mine", prompt: "my quality prompt" },
    { id: "speed", name: "极致速度", description: "old speed", prompt: "old speed prompt" },
    { id: customId, name: "我的自定义", description: "c", prompt: "custom prompt", wakeupMode: "individual", maxConcurrencyPerCliEnabled: true, maxConcurrencyPerCli: 0 },
  ];
  legacy.activeStrategyId = "quality";
  fs.writeFileSync(store.settingsPath, JSON.stringify(legacy));
  store = new RelayStore(dir);
  assert.deepEqual(store.settings.smartStrategies.map(({ id }) => id), [...BUILTIN_IDS, customId]);
  assert.equal(store.settings.activeStrategyId, "max_quality");
  const migrated = store.settings.smartStrategies.find(({ id }) => id === "max_quality");
  assert.equal(migrated.name, "我的顶配", "user-edited legacy quality fields carry over");
  assert.equal(migrated.prompt, "my quality prompt");
  const custom = store.settings.smartStrategies.find(({ id }) => id === customId);
  assert.equal(custom.wakeupMode, "individual");
  assert.equal("maxConcurrencyPerCliEnabled" in custom, false, "legacy maxConcurrencyPerCliEnabled stripped on load");
  assert.equal("maxConcurrencyPerCli" in custom, false, "legacy maxConcurrencyPerCli stripped on load");
});

test("#47 wakeupMode persists, legacy maxConcurrencyPerCli payloads are silently ignored, restore defaults, and deleting active custom falls back to balanced", { timeout: 8000 }, (t) => {
  const dir = tempData(t);
  let store = new RelayStore(dir);
  for (const [index, value] of [0, -1, 1.5, null, "1e3", Number.MAX_SAFE_INTEGER + 1].entries()) {
    assert.doesNotThrow(() => store.updateTopSettings({ strategy: {
      op: "create", name: "旧参数策略 " + index, maxConcurrencyPerCliEnabled: true, maxConcurrencyPerCli: value,
    } }), "legacy maxConcurrencyPerCli value must be silently ignored, never HTTP 400");
  }
  for (const row of store.settings.smartStrategies) {
    assert.equal("maxConcurrencyPerCli" in row, false);
    assert.equal("maxConcurrencyPerCliEnabled" in row, false);
  }
  for (const row of [...store.settings.smartStrategies].slice(3)) {
    store.updateTopSettings({ strategy: { op: "delete", id: row.id } });
  }
  assert.equal(store.settings.smartStrategies.length, 3);

  store.updateTopSettings({ strategy: {
    op: "create", name: "并发策略", description: "d", prompt: "p",
    wakeupMode: "individual", maxConcurrencyPerCliEnabled: true, maxConcurrencyPerCli: 1,
  } });
  let created = store.settings.smartStrategies.find(({ name }) => name === "并发策略");
  assert.equal(created.wakeupMode, "individual");
  assert.equal("maxConcurrencyPerCli" in created, false);

  store.updateTopSettings({ strategy: {
    op: "edit", id: created.id, name: "并发策略", description: "d2", prompt: "p2",
    wakeupMode: "batch", maxConcurrencyPerCliEnabled: false, maxConcurrencyPerCli: 99,
  }, activeStrategyId: created.id });
  created = store.settings.smartStrategies.find(({ id }) => id === created.id);
  assert.equal(created.wakeupMode, "batch");

  store = new RelayStore(dir);
  const reopened = store.settings.smartStrategies.find(({ name }) => name === "并发策略");
  assert.equal(reopened.wakeupMode, "batch");
  assert.equal("maxConcurrencyPerCli" in reopened, false);
  assert.equal(store.settings.activeStrategyId, reopened.id);

  store.updateTopSettings({ strategy: {
    op: "edit", id: "free_first", name: "改名免费", description: "x", prompt: "y",
    wakeupMode: "individual", maxConcurrencyPerCliEnabled: true, maxConcurrencyPerCli: 3,
  } });
  store.updateTopSettings({ strategy: { op: "restore", id: "free_first" } });
  const restored = store.settings.smartStrategies.find(({ id }) => id === "free_first");
  assert.equal(restored.name, "免费优先");
  assert.equal(restored.wakeupMode, "batch");
  assert.equal("maxConcurrencyPerCliEnabled" in restored, false);
  assert.equal("maxConcurrencyPerCli" in restored, false);

  store.updateTopSettings({ strategy: { op: "delete", id: reopened.id } });
  assert.equal(store.settings.activeStrategyId, "balanced", "deleting the active custom falls back to balanced");
});

test("R1 + R2: all slots including defaults persist after every selection and real reload", {timeout:8000}, t => {
  const dir = tempData(t);
  let store = new RelayStore(dir);
  for (let i=1; i<=6; i++) store.updateTopSettings({strategy:{op:"create",name:"Plan "+i}});
  const ids = () => store.settings.smartStrategies.map(s=>s.id);
  const expected = ids();
  for (const [from,to] of [[2,0],[8,2],[1,8],[6,5],[5,7]]) {
    const [id] = expected.splice(from, 1);
    store.updateTopSettings({strategy:{op:"move",id,beforeId:expected[to]}});
    expected.splice(to,0,id);
    store.updateTopSettings({activeStrategyId:expected[6]});
    store = new RelayStore(dir);
    assert.deepEqual(ids(),expected);
  }
  for (const value of ["individual", "batch"]) {
    store.updateTopSettings({strategy:{op:"edit",id:expected[6],name:"Batch",
      wakeupMode:value,maxConcurrencyPerCliEnabled:true,maxConcurrencyPerCli:value === "individual" ? 4 : 17}});
    store = new RelayStore(dir);
    const s = createStrategySnapshot(store,{items:[]}).activeStrategy;
    assert.equal(s.wakeupMode, value);
    assert.equal("maxConcurrencyPerCli" in s, false);
    assert.equal("maxConcurrencyPerCliEnabled" in s, false);
  }
});

test("Custom strategy deletion only removes the target and owns the active fallback", { timeout: 8000 }, (t) => {
  const dir = tempData(t);
  let store = new RelayStore(dir);
  const ids = () => store.settings.smartStrategies.map(s => s.id);
  for (let i = 0; i < 6; i++) store.updateTopSettings({ strategy: { op: "create", name: "Delete test " + i } });
  const expected = ids();
  const inactive = expected[3], active = expected[7];
  store.updateTopSettings({ activeStrategyId: active });
  const before = fs.readFileSync(store.settingsPath, "utf8");
  const revision = store.settings.strategyRevision;
  const remove = (id, activeStrategyId) => store.updateTopSettings({
    activeStrategyId, strategy: { op: "delete", id, builtin: false },
  });
  for (const id of BUILTIN_IDS.concat(["quality", "speed", "economy", "ordered"])) {
    assert.throws(() => remove(id), { status: 400, message: "Built-in strategies cannot be deleted." });
    assert.deepEqual(ids(), expected);
    assert.equal(store.settings.strategyRevision, revision);
    assert.equal(fs.readFileSync(store.settingsPath, "utf8"), before);
  }
  remove(inactive, "free_first");
  expected.splice(3, 1);
  store = new RelayStore(dir);
  assert.deepEqual(ids(), expected, "the sixth strategy fills the fifth slot, with all other positions preserved");
  assert.equal(store.settings.activeStrategyId, active, "deleting an inactive strategy keeps the selection");
  assert.equal(store.settings.strategyRevision, revision + 1);
  remove(active, "free_first");
  expected.splice(expected.indexOf(active), 1);
  store = new RelayStore(dir);
  assert.deepEqual(ids(), expected);
  assert.equal(store.settings.activeStrategyId, "balanced", "the server owns the active deletion fallback");
  assert.equal(store.settings.strategyRevision, revision + 2);
  assert.throws(() => remove(active), { status: 400, message: "Unknown strategy." });
});

test("#47 upstream leadTier CRUD defaults strong, validates, and REST rejects bad values", { timeout: 8000 }, (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const registry = new ClientRegistry(store, dir);
  const { client } = registry.create({ label: "Fixture lead" });
  assert.equal(client.leadTier, "strong");
  assert.equal(registry.getPublic(client.id).leadTier, "strong");

  const updated = registry.update(client.id, { leadTier: "normal" });
  assert.equal(updated.client.leadTier, "normal");
  assert.equal(registry.getPublic(client.id).leadTier, "normal");

  assert.throws(() => registry.update(client.id, { leadTier: "weak" }), /leadTier/);

  const reloaded = new ClientRegistry(store, dir);
  assert.equal(reloaded.getPublic(client.id).leadTier, "normal", "leadTier persists across reload");
});

test("#47 strategySync carries lead strength guidance per session tier", { timeout: 8000 }, (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const quotas = { schema: 1, cached: false, items: [] };
  const strong = createStrategySnapshot(store, quotas, { leadTier: "strong" });
  assert.equal(strong.mode, "smart");
  assert.equal(strong.leadTier, "strong");
  assert.match(strong.leadGuidance, /强主脑/);
  assert.match(strong.leadGuidance, /自主拆单/);
  assert.equal(strong.activeStrategy.wakeupMode, store.settings.smartStrategies[1].wakeupMode);
  assert.equal("maxConcurrencyPerCli" in strong.activeStrategy, false);
  assert.equal("maxConcurrencyPerCliEnabled" in strong.activeStrategy, false);

  const normal = createStrategySnapshot(store, quotas, { leadTier: "normal" });
  assert.equal(normal.leadTier, "normal");
  assert.match(normal.leadGuidance, /普通主脑/);
  assert.match(normal.leadGuidance, /防误派护栏/);
  assert.notEqual(normal.leadGuidance, strong.leadGuidance);
  assert.equal(createStrategySnapshot(store, quotas).leadTier, "strong", "missing tier defaults to strong");
  assert.equal(leadTierGuidance("bogus"), leadTierGuidance("strong"));
});

test("#47 MCP sessions inject different lead guidance for strong vs normal upstreams, REST leadTier round-trips", { timeout: TIMEOUT }, async (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const telemetry = new TelemetryLogger(dir);
  const orchestrator = new RelayOrchestrator(store, telemetry);
  const clientRegistry = new ClientRegistry(store, dir);
  const strongClient = clientRegistry.create({ label: "Strong lead" });
  const normalClient = clientRegistry.create({ label: "Normal lead" });
  clientRegistry.update(normalClient.client.id, { leadTier: "normal" });
  orchestrator.getDashboardState = async () => ({ settings: store.getPublicState() });
  let server;
  const mcpClients = [];
  try {
    server = await createDaemonHttpServer({ store, telemetry, orchestrator, clientRegistry, port: 0 });
    const rest = async (route, body, method = "POST") => fetch("http://" + server.host + ":" + server.port + route, {
      method,
      headers: { "Content-Type": "application/json", "X-Astand-UI-Token": server.uiToken },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const bad = await rest(`/api/clients/${normalClient.client.id}`, { leadTier: "weak" }, "PATCH");
    assert.equal(bad.status, 400, "REST rejects an invalid leadTier");
    const good = await rest(`/api/clients/${strongClient.client.id}`, { leadTier: "normal" }, "PATCH");
    assert.equal(good.status, 200);
    assert.equal((await good.json()).client.leadTier, "normal", "REST persists leadTier");
    clientRegistry.update(strongClient.client.id, { leadTier: "strong" });

    // Fixed, anonymous history sent over the same real SDK/HTTP boundary before and after R3.
    for (let i=0;i<100;i++) {
      const ts = new Date(Date.UTC(2026, 10, 1+i%20, 0, i)).toISOString();
      store.sessions.records[i] = {sessionId:"sid-"+i,role:"oracle",slot:"default",turns:i,engine:"codex",
        modelId:"model-"+i, updatedAt:ts,title:"历史会话 "+i, history:"private".repeat(125)};
      store.receipts.items[i] = {jobId:"job-"+i,kind:"result_ack",createdAt:ts,detail:"private".repeat(50)};
      telemetry.record({ts,engine:"codex",modelId:"model-"+(i%3),role:"oracle",totalInputTokens:80,
        cachedInputTokens:50,outputTokens:10,cacheReported:true,debug:"private".repeat(50)});
    }
    async function statusFor(token) {
      const client = new Client({ name: "pool-a47-test", version: "1.0.0" });
      mcpClients.push(client);
      const transport = new StreamableHTTPClientTransport(new URL(server.mcpUrl()), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      });
      await client.connect(transport, { timeout: 5000 });
      const result = await client.callTool(
        { name: "agent_relay_session", arguments: { action: "status" } }, undefined, { timeout: 5000 });
      const wire=result.content[0].text, out=JSON.parse(wire);
      console.log("R3_BYTES", out.strategySync.leadTier, Buffer.byteLength(wire));
      for (const key of ["strategySync","roles","limits","activeJobs","interruptedJobs","wakeMode"]) {
        assert.ok(Object.hasOwn(out,key),key);
      }
      assert.equal(out.sessionCount,100);
      assert.equal(out.receiptCount,100);
      assert.equal(out.telemetry.totalTurns,100);
      assert.equal(out.sessions.length,5);
      assert.equal(out.receipts.length,5);
      assert.equal(out.sessions[0].sessionId,store.listSessions()[0].sessionId);
      assert.equal(out.receipts[0].jobId,store.listReceipts()[0].jobId);
      assert.ok(Buffer.byteLength(wire)<25000);
      assert.ok(!wire.includes("privateprivate") && !wire.includes("精简策略骨架的反面"));
      assert.equal(store.listSessions().length,100);
      assert.equal(store.listReceipts().length,100);
      assert.ok(telemetry.getSummary().byDay.length>1);
      return out.strategySync;
    }
    const strongSync = await statusFor(strongClient.token);
    assert.equal(strongSync.leadTier, "strong");
    assert.match(strongSync.leadGuidance, /强主脑/);
    const normalSync = await statusFor(normalClient.token);
    assert.equal(normalSync.leadTier, "normal");
    assert.match(normalSync.leadGuidance, /普通主脑/);
    assert.notEqual(normalSync.leadGuidance, strongSync.leadGuidance);
  } finally {
    await Promise.allSettled(mcpClients.map((c) => c.close()));
    await server?.close();
    await orchestrator.shutdown();
  }
});

// --- Frontend rendering (real render paths, minimal browser surface) ---
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
};
globalThis.document = { addEventListener() {} };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const { setState, ui } = await import("../src/desktop-ui/core/ui-state.js");
const { renderRolesPage } = await import("../src/desktop-ui/pages/roles/roles-view.js");
const { renderStrategyModal } = await import("../src/desktop-ui/modals/strategy-modal.js");
const { renderClientsPage, renderClientDrawer } = await import("../src/desktop-ui/pages/upstreams/upstreams-view.js");

const MODEL_ID = "cli-codex-5";
const builtinFixture = (id, name) => ({
  id, name, nameEn: name, description: `${name}简介`, descriptionEn: `${name} desc`, prompt: `${name}提示词`,
  wakeupMode: "batch", maxConcurrencyPerCliEnabled: false, maxConcurrencyPerCli: 1, builtin: true,
});
const customFixture = (n) => ({
  id: `custom-${crypto.randomUUID()}`, name: `自定义${n}`, description: "c", prompt: "cp",
  wakeupMode: "batch", maxConcurrencyPerCliEnabled: false, maxConcurrencyPerCli: 1, builtin: false,
});

function seedFrontend({ strategies, activeStrategyId = "balanced", clients = [] } = {}) {
  setState({
    settings: {
      lang: "zh",
      activeStrategyId,
      smartStrategies: strategies,
      customCliEngines: [],
      models: [],
      channels: [],
      roles: {
        oracle: { modelId: MODEL_ID, queue: [MODEL_ID], queueTiers: {}, effort: "medium", customRules: "" },
        hephaestus: { modelId: "", queue: [], queueTiers: {}, effort: "medium", customRules: "" },
      },
    },
    clients,
    cliModelWhitelist: {},
    cliAccountProfiles: { codex: [{ id: "default", label: "", enabled: true, isDefault: true }] },
    engines: { codex: { installed: true, status: "ready", loggedIn: true } },
    codexModels: [{ id: MODEL_ID, displayName: "GPT-5 Codex", modelName: "gpt-5-codex", isDefault: true }],
    cliSubModels: {},
    dshModels: [],
    cooldowns: {},
    sessions: [],
    cliEnginesMeta: {},
  });
  ui.picker = null;
  ui.quotaItems = [];
  ui.quotaLoaded = true;
  ui.quotaLoading = false;
  ui.tierSaving = "";
  ui.queueSaving = false;
  ui.rulesDraft = {};
  ui.rulesOpen = {};
  ui.clientSearch = "";
  ui.showDisabled = false;
  ui.tokenCache = {};
  ui.maskTokens = true;
}

test("#47 roles page: 3 capsules, no ranks/primary/promote/model drag, pool title present", { timeout: TIMEOUT }, () => {
  seedFrontend({ strategies: [builtinFixture("max_quality", "全线顶配"), builtinFixture("balanced", "均衡主力"), builtinFixture("free_first", "免费优先")] });
  const html = renderRolesPage();
  for (const name of ["全线顶配", "均衡主力", "免费优先"]) assert.ok(html.includes(name), `capsule ${name}`);
  assert.doesNotMatch(html, /更多 \(\d+\)/, "no overflow button with only the 3 built-ins");
  assert.doesNotMatch(html, /①|②|③|④|⑤|⑥/, "no rank numbers");
  assert.doesNotMatch(html, /首选/, "no primary badge");
  assert.doesNotMatch(html, /data-action="promote-model"/, "no promote button");
  assert.doesNotMatch(html, /data-queue-drag|queue-grip|draggable="true"/, "no queue drag or HTML5 DnD");
  assert.equal((html.match(/class="strategy-grip"/g) || []).length, 3);
  assert.equal(html.split("可用模型池（按梯队与标签智能选型）").length - 1, 2, "both role cards use the pool title");
  assert.match(html, /data-action="sync-role-queue"/);
  assert.match(html, /data-action="cycle-tier"/);
  assert.match(html, /data-action="remove-model"/);
});

test("#47 roles page: overflow 更多 appears only when total strategies exceed 5", { timeout: TIMEOUT }, () => {
  const strategies = [
    builtinFixture("max_quality", "全线顶配"), builtinFixture("balanced", "均衡主力"), builtinFixture("free_first", "免费优先"),
    customFixture(1), customFixture(2),
  ];
  seedFrontend({ strategies });
  assert.doesNotMatch(renderRolesPage(), /更多 \(\d+\)/, "5 total: still no overflow button");
  seedFrontend({ strategies: [...strategies, customFixture(3)] });
  const html = renderRolesPage();
  assert.match(html, /更多 \(1\) ▾/, "6 total: overflow has one entry");
  const nine = [...strategies, ...[3,4,5,6].map(customFixture)];
  [nine[0], nine[3]] = [nine[3], nine[0]];
  for (const { id } of nine) {
    seedFrontend({ strategies: nine, activeStrategyId: id });
    const rendered = renderRolesPage();
    const top = rendered.split('data-strategy-more>')[0];
    assert.deepEqual([...top.matchAll(/data-strategy="([^"]+)"/g)].map(m => m[1]), nine.slice(0,5).map(x => x.id));
    assert.match(rendered, /更多 \(4\) ▾/);
    assert.equal((rendered.match(/class="strategy-grip"/g) || []).length, 9);
    assert.equal(/data-action="strategy-more" aria-pressed="true"/.test(rendered), nine.slice(5).some(x=>x.id===id));
  }
});

test("#47 strategy modal: wake-only dispatch control, concurrency controls completely removed", { timeout: TIMEOUT }, () => {
  const strategies = [builtinFixture("max_quality", "全线顶配"), builtinFixture("balanced", "均衡主力"), builtinFixture("free_first", "免费优先")];
  seedFrontend({ strategies });
  const base = { name: "均衡主力", description: "简介", prompt: "提示词" };
  const batchHtml = renderStrategyModal({ type: "strategy", id: "balanced", saving: false, draft: {
    ...base, wakeupMode: "batch",
  } });
  assert.match(batchHtml, /strategy-wake-box/);
  assert.match(batchHtml, /多路唤醒方式/);
  assert.match(batchHtml, /data-action="strategy-wakeup" data-value="batch" aria-pressed="true"/);
  assert.match(batchHtml, /成批统一/);
  assert.match(batchHtml, /逐个即时/);
  assert.match(batchHtml, /服务端锁定/);
  assert.doesNotMatch(batchHtml, /strategy-custom-limit|strategy-concurrency|单队列条目最大并发|单 CLI 最大并发/);

  const indHtml = renderStrategyModal({ type: "strategy", id: "balanced", saving: false, draft: {
    ...base, wakeupMode: "individual",
  } });
  assert.match(indHtml, /data-action="strategy-wakeup" data-value="individual" aria-pressed="true"/);
  assert.doesNotMatch(indHtml, /strategy-custom-limit|strategy-concurrency|单队列条目最大并发/);
});

test("#47 upstreams: outer card and drawer both render 强主脑/普通主脑 with pressed state", { timeout: TIMEOUT }, () => {
  seedFrontend({
    strategies: [builtinFixture("balanced", "均衡主力")],
    clients: [{
      id: "lead-1", label: "Antigravity", enabled: true, leadTier: "normal",
      status: "connected", transport: "http", lastSeenAt: new Date().toISOString(), totalCalls: 3,
    }],
  });
  const page = renderClientsPage();
  assert.match(page, /data-action="set-lead-tier" data-client="lead-1" data-tier="strong"/);
  assert.match(page, /data-action="set-lead-tier" data-client="lead-1" data-tier="normal" aria-pressed="true"/);
  assert.ok(page.includes("强主脑") && page.includes("普通主脑"));

  const drawer = renderClientDrawer({ type: "client", clientId: "lead-1", nameDraft: "", iconDraft: "" });
  assert.match(drawer, /主脑能力档位（按会话注入）/);
  assert.match(drawer, /防误派护栏/);
  assert.match(drawer, /data-action="set-lead-tier" data-client="lead-1" data-tier="normal" aria-pressed="true"/);
});
