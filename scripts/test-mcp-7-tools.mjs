/**
 * Wave 2A #26 regression: the 7-tool MCP surface, fold-in of review, whitelist admission,
 * pricing schema/REST, extensions redaction (no hard delete) and plugin safety boundaries.
 *
 * Runs fully in-process against an ephemeral daemon (port 0) with a temp data dir.
 * Watchdog: the whole file must finish within 30s.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ClientRegistry } from "../src/core/clients.mjs";
import { ExtensionRegistry } from "../src/core/extensions/registry.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { PluginRegistry } from "../src/core/plugins/registry.mjs";
import { officialQuotaTargets, QuotaRegistry } from "../src/core/quotas/registry.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { MODEL_ENABLE_GUIDANCE } from "../src/core/store/models.mjs";

const TIMEOUT_MS = 30_000;
const CODEX = "cli:codex:gpt-5-codex";
const CLAUDE = "cli:claude-code:claude-opus-4-6";
const SEVEN = [
  "agent_relay_ask",
  "agent_relay_extensions",
  "agent_relay_plugins",
  "agent_relay_poll",
  "agent_relay_pricing",
  "agent_relay_providers_and_queue",
  "agent_relay_session",
];

function tempData(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-mcp7-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function openSse(url, eventName, timeoutMs = 4000) {
  let markSeen;
  const seen = new Promise((resolve) => { markSeen = resolve; });
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });
  const req = http.get(url, { headers: { Accept: "text/event-stream" } }, (res) => {
    markReady(true);
    let buffer = "";
    let current = "";
    res.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("event:")) current = line.slice(6).trim();
        else if (line.startsWith("data:") && current === eventName) {
          markSeen(true);
          res.destroy();
          req.destroy();
          return;
        }
      }
    });
    res.on("error", () => {});
  });
  req.on("error", () => markSeen(false));
  setTimeout(() => {
    req.destroy();
    markReady(false);
    markSeen(false);
  }, timeoutMs).unref?.();
  return { ready, seen };
}

test("7 MCP tools, review fold-in, whitelist, pricing, extensions/plugins safety and steer attribution", { timeout: TIMEOUT_MS }, async (t) => {
  const dir = tempData(t);
  const store = new RelayStore(dir);
  const telemetry = new TelemetryLogger(dir);
  const extensionRegistry = new ExtensionRegistry(dir);
  const plugins = new PluginRegistry(dir);
  const orchestrator = new RelayOrchestrator(store, telemetry, { extensionRegistry });
  const env = { HOME: dir, CODEX_HOME: path.join(dir, ".codex"), DEEPSEEK_API_KEY: "sk-fixture" };
  const quotaRegistry = new QuotaRegistry({ context: { env }, providers: {} });
  orchestrator.attachQuotaRegistry(quotaRegistry);
  const model = { id: "cli:mimo:dynamic", modelName: "dynamic", displayName: "MiMo Dynamic" };
  orchestrator.engines["deepseek-harness"].latestModels = [
    { id: "dsh:deepseek-account:dynamic", displayName: "DSH Dynamic", modelName: "dynamic", apiKey: "do-not-expose" },
  ];
  orchestrator.extensibleEngines.set("mimo", { engine: { baseEngine: { latestModels: [model] } } });
  for (const target of await officialQuotaTargets(store, env, dir, (row) => ["kimi-mimo", "deepseek"].includes(row.provider))) {
    quotaRegistry.save(target, { stale: target.provider === "deepseek",
      windows: [{ label: "Week", remainingPercent: { kimi: 31, mimo: 58, default: 74 }[target.region] }] });
  }
  const clientRegistry = new ClientRegistry(store, dir);
  const { client: created, token } = clientRegistry.create({ label: "SteerMCP" });

  const reviewCalls = [];
  const crossEngineCalls = [];
  const askCalls = [];
  const steerCalls = [];
  orchestrator.engines.codex.runReview = async (options) => {
    reviewCalls.push(options);
    options.onSessionReady?.("rev-session-1");
    return { sessionId: "rev-session-1", text: "Native codex review OK", resolvedModel: "fixture-codex", elapsedMs: 7, usage: { cacheReported: false } };
  };
  orchestrator.engines.codex.runTurn = async (options) => {
    askCalls.push(options);
    options.onSessionReady?.("ask-session-1");
    return { sessionId: "ask-session-1", text: "ask completed", resolvedModel: "fixture", elapsedMs: 4, usage: { cacheReported: false } };
  };
  orchestrator.engines.codex.steerTurn = async (sessionId, text) => { steerCalls.push([sessionId, text]); };
  orchestrator.engines["claude-code"].runTurn = async (options) => {
    crossEngineCalls.push(options);
    throw new Error("cross-model fallback must never happen");
  };
  // Deterministic + fast provider inventory (no real binary probing in tests).
  orchestrator.getDashboardState = async () => ({
    engines: Object.fromEntries(["codex", "kimi", "mimo", "deepseek-harness"].map((id) =>
      [id, { installed: true, loggedIn: true, status: "ready", version: "9.9.9" }])),
    cliAccounts: Object.fromEntries(["codex", "kimi", "mimo", "deepseek-harness"].map((id) =>
      [id, { loggedIn: true, status: "ready" }])),
    cliAccountProfiles: {
      codex: [{ id: "default", label: "默认账号", enabled: true, isDefault: true, loggedIn: true, status: "ready" }],
    },
  });
  orchestrator.getCliAccountSnapshot = () => ({ loggedIn: true, status: "ready" });

  store.updateTopSettings({ enabled: true, roles: { oracle: { queue: [CODEX, CLAUDE] }, hephaestus: { queue: [CODEX] } } });
  await plugins.ready().catch(() => {});

  const clients = [];
  let server;
  try {
    server = await createDaemonHttpServer({
      store, telemetry, orchestrator, clientRegistry, extensionRegistry, plugins, quotas: quotaRegistry, port: 0,
    });
    const mcpClient = new Client({ name: "wave2a-mcp7", version: "1.0.0" });
    clients.push(mcpClient);
    const transport = new StreamableHTTPClientTransport(new URL(server.mcpUrl()), {
      requestInit: { headers: { Authorization: "Bearer " + token } },
    });
    await mcpClient.connect(transport, { timeout: 5000 });
    const call = async (name, args, timeout = 10000) =>
      mcpClient.callTool({ name, arguments: args }, undefined, { timeout });

    // ---- 1. Exact 7-tool surface -------------------------------------------------------------
    const tools = (await mcpClient.listTools()).tools;
    assert.deepEqual(tools.map((tool) => tool.name).sort(), SEVEN);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", tool.name);
      assert.ok(Object.keys(tool.inputSchema.properties).length, tool.name);
    }
    const schemas = Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema.properties]));
    const queueSchema = schemas.agent_relay_providers_and_queue;
    assert.deepEqual([queueSchema.queueRole.type, queueSchema.queueModelIds.type, queueSchema.queueModelIds.items.type,
      queueSchema.queueTiersJson.type, queueSchema.queueAccountsJson.type], ["string", "array", "string", "string", "string"]);
    assert.equal(queueSchema.queueUpdates.type, "array");
    const pricingSchema = schemas.agent_relay_pricing;
    assert.deepEqual([pricingSchema.pricingModelsJson.type, pricingSchema.pricingDefaultCacheMultiplier.type,
      pricingSchema.update.type], ["string", "number", "object"]);
    const nullQueue = await call("agent_relay_providers_and_queue", { queueUpdates: [null] });
    assert.equal(nullQueue.isError, true);
    assert.match(nullQueue.content[0].text, /queueUpdates entries/);
    const discovery = await call("agent_relay_providers_and_queue", {});
    assert.equal(Boolean(discovery.isError), false, discovery.content[0].text);
    const discovered = JSON.parse(discovery.content[0].text);
    assert.doesNotMatch(discovery.content[0].text, /do-not-expose/);
    for (const [id, pct] of [["kimi", 31], ["mimo", 58], ["deepseek-harness", 74]]) {
      assert.equal(discovered.clis.find((cli) => cli.engine === id).accounts[0].quota.remainingPct, pct);
    }
    assert.equal(discovered.clis.find((cli) => cli.engine === "deepseek-harness").accounts[0].quota.stale, true);
    assert.ok(discovered.legacyModels.some((row) => row.modelId === model.id));
    assert.ok(discovered.legacyModels.some((row) => row.modelId === "dsh:deepseek-account:dynamic"));
    const askTool = tools.find((tool) => tool.name === "agent_relay_ask");
    assert.deepEqual(askTool.inputSchema.properties.mode.enum, ["ask", "review"]);
    assert.equal(tools.some((tool) => tool.name === "agent_relay_review"), false);
    const extTool = tools.find((tool) => tool.name === "agent_relay_extensions");
    assert.equal(extTool.inputSchema.properties.action.enum.includes("delete"), false);
    const pluginTool = tools.find((tool) => tool.name === "agent_relay_plugins");
    assert.deepEqual(pluginTool.inputSchema.properties.action.enum, ["list", "setEnabled", "test", "refresh"]);
    assert.equal(JSON.stringify(pluginTool.inputSchema).includes("install"), false);

    // ---- 2. review is folded into ask and uses native review/start (no cross-model fallback) --
    const reviewOk = await call("agent_relay_ask", { mode: "review", cwd: dir, targetType: "uncommittedChanges", waitSec: 10 });
    assert.equal(Boolean(reviewOk.isError), false, reviewOk.content?.[0]?.text);
    assert.equal(reviewCalls.length, 1, "Codex runReview must be invoked exactly once");
    assert.equal(askCalls.length, 0, "review must not fall through to a normal ask turn");
    assert.equal(crossEngineCalls.length, 0);
    assert.match(reviewOk.content[0].text, /Native codex review OK/);

    // A rate-limited Codex review must fail in place instead of degrading to the next queue model.
    orchestrator.engines.codex.runReview = async () => {
      throw Object.assign(new Error("429 rate limited"), { isRateLimit: true, status: 429 });
    };
    const reviewFail = await call("agent_relay_ask", { mode: "review", cwd: dir, waitSec: 10 });
    assert.equal(Boolean(reviewFail.isError), true);
    assert.match(reviewFail.content?.[0]?.text || "", /429|rate limited/i);
    assert.equal(crossEngineCalls.length, 0, "D11: review must never fall back to a different model");
    assert.equal(askCalls.length, 0);
    orchestrator.engines.codex.runReview = async (options) => {
      reviewCalls.push(options);
      options.onSessionReady?.("rev-session-2");
      return { sessionId: "rev-session-2", text: "Native codex review OK 2", resolvedModel: "fixture-codex", elapsedMs: 3, usage: { cacheReported: false } };
    };
    store.clearCooldown(CODEX);

    // ---- 3. Three-state whitelist: unset vs explicit empty ------------------------------------
    // Codex explicit single selection, claude-code unset (legacy = all discovered allowed).
    store.settings.cliModelWhitelist = { codex: [CODEX] };
    store.saveSettings();
    const unsetView = await call("agent_relay_providers_and_queue", {});
    const unsetPayload = JSON.parse(unsetView.content[0].text);
    assert.match(unsetPayload.guidance, new RegExp(MODEL_ENABLE_GUIDANCE));
    assert.ok(unsetPayload.models.some((model) => model.modelId === CODEX && model.selected === true));
    assert.ok(unsetPayload.models.every((model) => model.selected === true), "`models` is strictly the explicit selection");
    const legacyClaude = unsetPayload.legacyModels.find((model) => model.modelId === CLAUDE);
    assert.ok(legacyClaude, "unset engine keeps legacy dispatch access, but only in legacyModels");
    assert.deepEqual([legacyClaude.selected, legacyClaude.available, legacyClaude.whitelistConfigured],
      [false, true, false], "a legacy unset CLI is available but NOT disguised as manually checked");
    assert.match(legacyClaude.enableGuidance, new RegExp(MODEL_ENABLE_GUIDANCE));
    assert.ok(unsetPayload.unconfiguredEngines.includes("claude-code"));
    assert.ok(unsetPayload.queues.oracle.modelIds.includes(CLAUDE));

    // Explicit empty array = zero checked: dispatch is blocked and the inventory hides it.
    store.settings.cliModelWhitelist = { codex: [CODEX], "claude-code": [] };
    store.saveSettings();
    const checkedView = await call("agent_relay_providers_and_queue", {});
    const checkedPayload = JSON.parse(checkedView.content[0].text);
    assert.equal(checkedPayload.models.some((model) => model.modelId === CLAUDE), false);
    assert.equal(checkedPayload.legacyModels.some((model) => model.modelId === CLAUDE), false,
      "an explicitly empty whitelist is not legacy-open");
    assert.ok(checkedPayload.models.every((model) => model.selected === true && model.whitelistConfigured === true));
    assert.ok(checkedPayload.legacyModels.every((model) =>
      model.selected === false && model.available === true && model.whitelistConfigured === false));
    const version = JSON.parse((await call("agent_relay_session", { action: "status" })).content[0].text).strategySync.version;
    const blocked = await call("agent_relay_ask", {
      role: "oracle", cwd: dir, prompt: "should be blocked", modelId: CLAUDE, waitSec: 0, strategyVersion: version,
    });
    assert.match(blocked.content[0].text, /\[NO_ENABLED_MODELS\]/);
    assert.match(blocked.content[0].text, /模型供应商/);
    assert.equal(crossEngineCalls.length, 0);

    // The legacy REST `modelId` write path must honour the same whitelist as `queue`.
    const disabledModel = "cli:claude-code:claude-sonnet-4-6";
    const beforeModelId = store.settings.roles.oracle.modelId;
    store.updateTopSettings({ roles: { oracle: { modelId: disabledModel } } });
    assert.equal(store.settings.roles.oracle.queue.includes(disabledModel), false,
      "a model with an empty whitelist cannot be promoted through REST modelId");
    assert.equal(store.settings.roles.oracle.modelId, beforeModelId);

    // ---- 4. queue + per-model account pin, atomic strategyRevision write ----------------------
    // Re-enable Claude explicitly so queue admission keeps both entries (explicit selection wins).
    store.settings.cliModelWhitelist = { codex: [CODEX], "claude-code": [CLAUDE] };
    store.saveSettings();
    const profile = store.addCliAccountProfile("codex", "Alt account");
    assert.equal(profile.ok, true, profile.error);
    const revision = store.settings.strategyRevision;
    const updated = await call("agent_relay_providers_and_queue", {
      queueUpdates: [{
        role: "oracle",
        modelIds: [CODEX, CLAUDE],
        queueTiers: { [CODEX]: "T1", [CLAUDE]: "T3" },
        queueAccounts: { [CODEX]: profile.profile.id },
      }],
      expectedStrategyRevision: revision,
    });
    const updatedPayload = JSON.parse(updated.content[0].text);
    assert.equal(updatedPayload.ok, true);
    assert.equal(store.settings.strategyRevision, revision + 1);
    assert.equal(store.settings.roles.oracle.queueAccounts[CODEX], profile.profile.id);
    assert.deepEqual(store.settings.roles.oracle.queueTiers, { [CODEX]: "T1", [CLAUDE]: "T3" });
    assert.equal(updatedPayload.queues.oracle.queue.find((row) => row.modelId === CODEX).accountProfileId, profile.profile.id);
    const stale = await call("agent_relay_providers_and_queue", {
      queueUpdates: [{ role: "oracle", modelIds: [CLAUDE] }],
      expectedStrategyRevision: revision,
    });
    assert.equal(Boolean(stale.isError), true);
    assert.match(stale.content[0].text, /revision/i);
    assert.deepEqual(store.settings.roles.oracle.queue, [CODEX, CLAUDE]);
    const reopened = new RelayStore(dir);
    assert.equal(reopened.settings.roles.oracle.queueAccounts[CODEX], profile.profile.id);
    assert.equal(reopened.settings.strategyRevision, revision + 1);
    const invalidFlat = await call("agent_relay_providers_and_queue", { queueRole: "oracle", queueTiersJson: '{"x":"T5"}' });
    assert.equal(invalidFlat.isError, true);
    assert.match(invalidFlat.content[0].text, /queueTiersJson/);
    const flat = await call("agent_relay_providers_and_queue", {
      queueUpdates: [{ role: "oracle", modelIds: [CLAUDE], queueTiers: { [CODEX]: "T4" } }],
      queueRole: "oracle", queueModelIds: [CODEX, CLAUDE], queueTiersJson: JSON.stringify({ [CODEX]: "T2", [CLAUDE]: "T3" }),
      queueAccountsJson: JSON.stringify({ [CODEX]: profile.profile.id }), expectedStrategyRevision: revision + 1,
    });
    assert.equal(Boolean(flat.isError), false, flat.content[0].text);
    assert.deepEqual(store.settings.roles.oracle.queue, [CODEX, CLAUDE]);
    assert.equal(store.settings.roles.oracle.queueTiers[CODEX], "T2");
    assert.equal(store.settings.roles.oracle.queueAccounts[CODEX], profile.profile.id);

    // ---- 5. pricing: full inventory (unchecked included) + atomic batch write ----------------
    const sse = openSse(
      `http://${server.host}:${server.port}/api/events?uiToken=${encodeURIComponent(server.uiToken)}`,
      "settings_updated"
    );
    assert.equal(await sse.ready, true, "SSE handshake must succeed");
    const pricingGet = await fetch(`http://${server.host}:${server.port}/api/pricing`, {
      headers: { "X-Astand-UI-Token": server.uiToken }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(pricingGet.status, 200);
    const pricingJson = await pricingGet.json();
    assert.equal(pricingJson.ok, true);
    assert.equal(pricingJson.defaultCacheMultiplier, 0.1);
    assert.ok(pricingJson.models.some((model) => model.modelId === CODEX && model.selected === true));
    assert.ok(pricingJson.models.some((model) => model.selected === false),
      "pricing must list unchecked discovered models too");
    assert.ok(pricingJson.models.some((model) => model.modelId === "cli:claude-code:claude-opus-4-6"),
      "the full discovered CLI catalog is priced, not just the checked queue");
    const pricingPut = await fetch(`http://${server.host}:${server.port}/api/pricing`, {
      method: "PUT",
      headers: { "X-Astand-UI-Token": server.uiToken, "Content-Type": "application/json" },
      body: JSON.stringify({
        defaultCacheMultiplier: 0.25,
        models: [
          { modelId: CODEX, inputPer1M: 1.5, outputPer1M: 6, cacheReadPer1M: 0.15, cacheMultiplier: 0.2 },
          { modelId: CLAUDE, inputPer1M: 3 },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(pricingPut.status, 200);
    const pricingSaved = (await pricingPut.json()).pricing;
    assert.equal(pricingSaved.defaultCacheMultiplier, 0.25);
    assert.deepEqual(pricingSaved.models[CODEX], { inputPer1M: 1.5, outputPer1M: 6, cacheReadPer1M: 0.15, cacheMultiplier: 0.2 });
    assert.equal(pricingSaved.models[CLAUDE].inputPer1M, 3);
    assert.equal(pricingSaved.models[CLAUDE].outputPer1M, 0, "partial rows keep zero defaults");
    assert.equal(await sse.seen, true, "PUT /api/pricing must broadcast the settings_updated SSE event");
    assert.equal(JSON.parse(fs.readFileSync(store.settingsPath, "utf8")).pricing.defaultCacheMultiplier, 0.25);
    // Legacy settings without `pricing` migrate to the default schema on load.
    const legacyDir = tempData(t);
    const legacyStore = new RelayStore(legacyDir);
    const legacyRaw = JSON.parse(fs.readFileSync(legacyStore.settingsPath, "utf8"));
    delete legacyRaw.pricing;
    fs.writeFileSync(legacyStore.settingsPath, JSON.stringify(legacyRaw));
    const migrated = new RelayStore(legacyDir);
    assert.deepEqual(migrated.settings.pricing, { defaultCacheMultiplier: 0.1, models: {} });
    assert.ok("pricing" in JSON.parse(fs.readFileSync(migrated.settingsPath, "utf8")));

    const pricingTool = await call("agent_relay_pricing", {
      update: { defaultCacheMultiplier: 0.4, models: [{ modelId: CODEX, outputPer1M: 9 }] },
    });
    const pricingToolPayload = JSON.parse(pricingTool.content[0].text);
    assert.equal(pricingToolPayload.defaultCacheMultiplier, 0.4);
    assert.equal(pricingToolPayload.models.find((model) => model.modelId === CODEX).outputPer1M, 9);
    assert.equal(pricingToolPayload.models.find((model) => model.modelId === CODEX).inputPer1M, 1.5, "untouched fields survive");
    assert.equal(pricingToolPayload.models.some((model) => model.modelId === CLAUDE), true);
    assert.ok(pricingToolPayload.models.some((row) => row.modelId === model.id));
    assert.equal((await call("agent_relay_pricing", { pricingModelsJson: "{}", pricingDefaultCacheMultiplier: 0 })).isError, true);
    const flatPricing = await call("agent_relay_pricing", {
      update: { defaultCacheMultiplier: 0.6, models: [{ modelId: CODEX, cacheMultiplier: 0.8 }] },
      pricingDefaultCacheMultiplier: 0.5,
      pricingModelsJson: JSON.stringify([{ modelId: CODEX, cacheMultiplier: null }, { modelId: CLAUDE, cacheMultiplier: 0 }]),
    });
    assert.equal(Boolean(flatPricing.isError), false, flatPricing.content[0].text);
    const flatPrices = JSON.parse(flatPricing.content[0].text);
    assert.equal(flatPrices.defaultCacheMultiplier, 0.5);
    assert.equal(flatPrices.models.find((row) => row.modelId === CODEX).cacheMultiplier, null);
    const persistedPricing = new RelayStore(dir);
    assert.equal(persistedPricing.settings.pricing.models[CODEX].cacheMultiplier, null);
    assert.equal(persistedPricing.settings.pricing.models[CLAUDE].cacheMultiplier, 0);
    persistedPricing.updatePricing({ defaultCacheMultiplier: 0.7 });
    assert.equal(persistedPricing.settings.pricing.models[CODEX].cacheMultiplier, null);
    assert.equal(persistedPricing.getModelPricing(CODEX).cacheMultiplier, 0.7);
    assert.equal(persistedPricing.getModelPricing(CLAUDE).cacheMultiplier, 0);

    // ---- 5b. API-channel models: explicit user configuration, never "legacy" -----------------
    const apiModel = store.upsertModel({
      mode: "api", providerId: "custom", baseUrl: "https://api.fixture.local/v1",
      apiKey: "sk-fixture-key", modelName: "fixture-api-model",
    });
    const apiInventory = JSON.parse((await call("agent_relay_providers_and_queue", {})).content[0].text);
    const apiRow = apiInventory.models.find((model) => model.modelId === apiModel.id);
    assert.ok(apiRow, "an API-channel model must be listed as an explicit selection");
    assert.equal(apiRow.selected, true);
    assert.equal(apiRow.mode, "api");
    assert.equal(apiInventory.legacyModels.some((model) => model.modelId === apiModel.id), false,
      "an API-channel model is never legacy");
    assert.equal("enableGuidance" in apiRow, false,
      "the CLI whitelist guidance never applies to an API-channel model");
    const apiPricing = await (await fetch(`http://${server.host}:${server.port}/api/pricing`, {
      headers: { "X-Astand-UI-Token": server.uiToken }, signal: AbortSignal.timeout(5000),
    })).json();
    const apiPrice = apiPricing.models.find((model) => model.modelId === apiModel.id);
    assert.ok(apiPrice, "the pricing inventory must list the API-channel model too");
    assert.equal(apiPrice.selected, apiRow.selected,
      "pricing and providers must agree on what `selected` means");

    // ---- 6. extensions: strict URL/argv projection + no hard delete --------------------------
    const secretUrl = "https://u:secret@api.example.com/v1/tok_abc?k=1";
    const extItem = extensionRegistry.upsert({
      kind: "mcp",
      name: "fixture-mcp",
      transport: "http",
      url: secretUrl,
      command: "node",
      args: ["server.js", "--custom-secret", "foo"],
      envKeys: ["API_KEY"],
    });
    const extList = await call("agent_relay_extensions", { action: "list" });
    const extText = extList.content[0].text;
    for (const fragment of ["secret", "u:", "tok_abc", "k=1", "custom-secret", "foo"]) {
      assert.equal(extText.includes(fragment), false, `MCP output leaked "${fragment}"`);
    }
    const extPayload = JSON.parse(extText);
    const listed = extPayload.items.find((item) => item.id === extItem.id);
    assert.ok(listed);
    assert.equal("content" in listed, false, "MCP output must not dump skill bodies");
    assert.equal(Object.hasOwn(listed, "url"), false, "raw URL must never be returned");
    assert.equal(Object.hasOwn(listed, "args"), false, "raw argv must never be returned");
    assert.equal(listed.urlOrigin, "https://api.example.com", "only scheme+host+port survives");
    assert.equal(listed.command, "node");
    assert.equal(listed.argCount, 3);
    assert.deepEqual(Object.keys(listed).filter((key) => ![
      "id", "kind", "name", "description", "enabled", "roles", "mountMode", "sourcePath", "managedPath",
      "transport", "urlOrigin", "command", "argCount", "envKeys", "builtin", "createdAt", "updatedAt",
    ].includes(key)), []);
    assert.equal(JSON.stringify(listed).includes("foo"), false);
    assert.equal(JSON.stringify(listed).includes("custom-secret"), false);

    // Error paths use the same projection: a registry error that echoes the raw URL/argv must not leak.
    const originalUpdate = extensionRegistry.update;
    extensionRegistry.update = () => {
      throw Object.assign(new Error(`rejected ${secretUrl} --custom-secret foo`), { status: 400 });
    };
    let leaky;
    try {
      leaky = await call("agent_relay_extensions", { action: "update", id: extItem.id, name: "renamed" });
    } finally {
      extensionRegistry.update = originalUpdate;
    }
    assert.equal(Boolean(leaky.isError), true);
    for (const fragment of ["secret", "tok_abc", "custom-secret", "foo", "api.example.com"]) {
      assert.equal(leaky.content[0].text.includes(fragment), false, `error path leaked "${fragment}"`);
    }
    assert.match(leaky.content[0].text, /status 400/);

    // A failure must still be ACTIONABLE: a stable reason code plus (for our own credential-free
    // validation errors) a short sanitized detail — without ever echoing the raw message.
    const missingId = await call("agent_relay_extensions", { action: "update", name: "renamed" });
    assert.equal(Boolean(missingId.isError), true);
    assert.match(missingId.content[0].text, /missing_id/, missingId.content[0].text);
    assert.match(missingId.content[0].text, /id is required/, missingId.content[0].text);
    assert.match(missingId.content[0].text, /status 400/, missingId.content[0].text);
    const unknownId = "ext_ffffffffffff";
    const missing = await call("agent_relay_extensions", { action: "update", id: unknownId, name: "renamed" });
    assert.equal(Boolean(missing.isError), true);
    assert.match(missing.content[0].text, /not_found/, missing.content[0].text);
    assert.equal(missing.content[0].text.includes(unknownId), false, "the raw id must never be echoed");

    const deleteAttempt = await call("agent_relay_extensions", { action: "delete", id: extItem.id }).catch((error) => ({ isError: true, error }));
    assert.equal(Boolean(deleteAttempt.isError), true, "hard delete must be rejected");
    assert.ok(extensionRegistry.get(extItem.id), "extension must still exist after the rejected delete");

    const skillItem = extensionRegistry.upsert({ kind: "skill", name: "fixture-skill", content: "short body", roles: ["oracle"] });
    const disabled = await call("agent_relay_extensions", { action: "update", id: skillItem.id, enabled: false, mountMode: "auto" });
    const disabledItem = JSON.parse(disabled.content[0].text).item;
    assert.equal(disabledItem.enabled, false);
    assert.equal(disabledItem.mountMode, "inject", "auto maps short bodies to inject");
    const longSkill = await call("agent_relay_extensions", {
      action: "upsert", kind: "skill", name: "long-skill", content: "x".repeat(2000), mountMode: "auto",
    });
    assert.equal(JSON.parse(longSkill.content[0].text).item.mountMode, "path_index", "auto maps long bodies to path_index");

    // ---- 7. plugins: list/enable/test/refresh only, never install or credentials --------------
    const pluginList = await call("agent_relay_plugins", { action: "list" });
    assert.equal(JSON.parse(pluginList.content[0].text).ok, true);
    const install = await call("agent_relay_plugins", { action: "install", id: "evil" }).catch((error) => ({ isError: true, error }));
    assert.equal(Boolean(install.isError), true, "install must not be an accepted action");
    const credentialRead = await call("agent_relay_plugins", { action: "credentials", id: "evil" }).catch((error) => ({ isError: true, error }));
    assert.equal(Boolean(credentialRead.isError), true);
    const uninstall = await call("agent_relay_plugins", { action: "uninstall", id: "evil" }).catch((error) => ({ isError: true, error }));
    assert.equal(Boolean(uninstall.isError), true);
    assert.equal((await plugins.list()).length, 0, "no plugin may be installed through MCP");

    // ---- 8. steer attribution: MCP (source+client name) vs UI --------------------------------
    const jobId = "job_steer_fixture";
    const job = {
      jobId, role: "oracle", slot: "default", cwd: dir, engine: "codex", modelId: CODEX,
      sessionId: "steer-session", status: "running", activities: [], waiters: [],
      logPath: path.join(dir, "jobs", `${jobId}.log`), startedAt: Date.now(),
    };
    orchestrator.jobs.set(jobId, job);
    const steered = await call("agent_relay_session", { action: "steer", jobId, message: "focus the parser" });
    assert.match(steered.content[0].text, /Steered active turn/);
    assert.deepEqual(steerCalls.at(-1), ["steer-session", "focus the parser"]);
    const mcpActivity = job.activities.find((activity) => activity.type === "steer");
    assert.equal(mcpActivity.steerSource, "mcp");
    assert.equal(mcpActivity.steerClientName, "SteerMCP");

    const uiSteer = await fetch(`http://${server.host}:${server.port}/api/session-action`, {
      method: "POST",
      headers: { "X-Astand-UI-Token": server.uiToken, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "steer", jobId, message: "ui correction" }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(uiSteer.status, 200);
    const uiActivity = job.activities.filter((activity) => activity.type === "steer").at(-1);
    assert.equal(uiActivity.steerSource, "ui");
    assert.equal(uiActivity.steerClientName, "");
    assert.equal(orchestrator.jobs.get(jobId).status, "running", "steering must never end the job");

    assert.equal(created.label, "SteerMCP");
    t.diagnostic("7 tools, native review (no cross-model fallback), 3-state whitelist, pricing REST+SSE, redacted extensions, plugin safety, steer attribution all OK.");
  } finally {
    for (const client of clients) {
      try { await client.close(); } catch {}
    }
    try { await server?.close(); } catch {}
    try { await orchestrator.shutdown(); } catch {}
    try { await plugins.close(); } catch {}
  }
});
