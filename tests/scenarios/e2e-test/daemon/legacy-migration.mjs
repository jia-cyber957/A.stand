/**
 * Scenario phase: legacy library migration + channel CRUD + secret isolation.
 *
 * Step 3 of the original monolithic E2E script: the v1 settings/secrets layout
 * must migrate into channels, every API key must stay out of the dashboard
 * payload and out of `settings.json`, and the channel CRUD must behave.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { RelayStore } from "../../../../src/core/store.mjs";
import { stopDaemon } from "../../../fixtures/daemon.mjs";
import { bootDaemon, readJson } from "./session.mjs";

/** Seed a v1-style settings.json / secrets.json pair into the data dir. */
export function seedLegacyLibrary(dataDir) {
  const key = "sk-legacy-shared-1234";
  const otherKey = "fixture-legacy-separate-5678";
  const entry = (id, modelName, baseUrl, providerId = "custom") => ({
    id, modelName, name: "Old display name", mode: "api", providerId, baseUrl, builtin: false,
  });
  fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({
    version: 2,
    inspectorModelId: "custom-legacy-a",
    roles: { oracle: { modelId: "custom-legacy-a", queue: ["custom-legacy-a", "custom-legacy-b"] } },
    models: [
      entry("custom-legacy-a", "model-alpha", " https://LEGACY.EXAMPLE/v1/ ", " Custom "),
      { ...entry("custom-legacy-b", "model-beta", "https://legacy.example/v1"), apiKey: key },
      entry("custom-legacy-other", "model-alpha", "https://legacy.example/v1"),
    ],
  }));
  fs.writeFileSync(path.join(dataDir, "secrets.json"), JSON.stringify({
    apiKeys: { "custom-legacy-a": key, "custom-legacy-other": otherKey },
  }));
  return { key, otherKey };
}

export async function runLegacyMigration(ctx) {
  console.log("\n=== 3. Testing legacy migration, channel CRUD and secret isolation ===");
  await ctx.mcp.close();
  await stopDaemon(ctx.daemon);
  ctx.daemon = null;
  const legacy = seedLegacyLibrary(ctx.tmpData);
  ctx.legacy = legacy;
  const settingsPath = path.join(ctx.tmpData, "settings.json");
  const secretsPath = path.join(ctx.tmpData, "secrets.json");
  const legacySettings = fs.readFileSync(settingsPath, "utf8");
  const legacySecrets = fs.readFileSync(secretsPath, "utf8");
  fs.writeFileSync(secretsPath, "{");
  assert.throws(() => new RelayStore(ctx.tmpData), /Cannot read secrets\.json/);
  assert.equal(fs.readFileSync(settingsPath, "utf8"), legacySettings);
  assert.equal(fs.readFileSync(secretsPath, "utf8"), "{");
  fs.writeFileSync(secretsPath, legacySecrets);
  await bootDaemon(ctx, ctx.engineEnv);

  const checkSecretIsolation = (state, key) => {
    assert.ok(!JSON.stringify(state).includes(key), "API key leaked into dashboard payload");
    assert.ok(!fs.readFileSync(path.join(ctx.tmpData, "settings.json"), "utf8").includes(key), "API key leaked into settings.json");
  };
  const migrated = await ctx.api.getState();
  assert.match(migrated.settings.roles.oracle.customRules, /优先独立审查与诊断.*授权/);
  assert.match(migrated.settings.roles.hephaestus.customRules, /只改工单明确列出的文件/);
  assert.deepEqual(migrated.channels, migrated.settings.channels);
  assert.equal(migrated.channels.length, 2, "Normalize the address and group only models with the same key");
  const [shared, separate] = migrated.channels;
  assert.equal(shared.name, "legacy.example");
  assert.equal(shared.baseUrl, "https://legacy.example/v1");
  assert.deepEqual(shared.models, [
    { id: "custom-legacy-a", modelName: "model-alpha" },
    { id: "custom-legacy-b", modelName: "model-beta" },
  ]);
  assert.deepEqual(separate.models.map((model) => model.id), ["custom-legacy-other"]);
  assert.equal(migrated.settings.inspectorModelId, "custom-legacy-a");
  assert.deepEqual(migrated.settings.roles.oracle.queue, ["custom-legacy-a", "custom-legacy-b"]);
  const migratedModel = migrated.settings.models.find((model) => model.id === "custom-legacy-b");
  assert.equal(migratedModel.name, "model-beta");
  assert.equal(migratedModel.channelId, shared.id);
  assert.equal(migratedModel.hasApiKey, true);
  assert.deepEqual(readJson(ctx, "secrets.json").apiKeys, { [shared.id]: legacy.key, [separate.id]: legacy.otherKey });
  assert.ok(!readJson(ctx, "settings.json").models.some((model) => model.id.startsWith("custom-legacy-")));
  checkSecretIsolation(migrated, legacy.key);
  checkSecretIsolation(migrated, legacy.otherKey);
  assert.equal(migrated.dshChannels.length, 1);
  assert.equal(migrated.dshChannels[0].readOnly, true);
  assert.equal(migrated.dshChannels[0].models.length, 2);
  assert.ok(migrated.dshModels.every((model) => model.channelId === migrated.dshChannels[0].id));
  checkSecretIsolation(migrated, "sk-dsh-fixture-3333");
  await ctx.api.deleteChannel(separate.id);

  const key = ["sk", "mock", "channel", "9999"].join("-");
  const mockApiServer = http.createServer((req, res) => {
    if (req.url === "/v1/models" && req.headers.authorization === `Bearer ${key}`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-chat" }, { id: "mock-reasoner" }] }));
    } else {
      res.writeHead(401).end();
    }
  });
  await new Promise((resolve) => mockApiServer.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${mockApiServer.address().port}/v1`;

  try {
    const fetched = await ctx.api.fetchModels({ baseUrl, apiKey: key });
    assert.equal(fetched.ok, true);
    assert.deepEqual(fetched.models.map((model) => model.id), ["mock-chat", "mock-reasoner"]);

    const created = await ctx.api.upsertChannel({
      name: "Local relay", providerId: "custom", baseUrl, apiKey: key,
      modelNames: ["mock-chat", "mock-reasoner"], setAsInspector: true,
    });
    const channelId = created.lastSavedChannelId;
    const channel = created.state.channels.find((item) => item.id === channelId);
    const [chat, reasoner] = channel.models;
    assert.equal(channel.name, "Local relay");
    assert.equal(channel.hasApiKey, true);
    assert.equal(channel.maskedApiKey, "sk-m••••9999");
    assert.equal(created.settings.inspectorModelId, chat.id);
    assert.ok(channel.models.every((model) => model.id.startsWith("custom-")));
    assert.equal(readJson(ctx, "secrets.json").apiKeys[channelId], key);
    checkSecretIsolation(created, key);

    const newEndpoint = baseUrl.replace("127.0.0.1", "localhost");
    const keyRequired = /explicit API key.*新接口地址/;
    await assert.rejects(ctx.api.upsertChannel({
      id: channelId, baseUrl: newEndpoint, apiKey: " ", modelNames: ["mock-chat"],
    }), keyRequired);
    for (const ref of [{ channelId }, { modelId: chat.id }]) {
      const endpoint = { ...ref, baseUrl: newEndpoint };
      const fetchedRef = await ctx.api.fetchModels(endpoint);
      const tested = await ctx.api.testConnection({ ...endpoint, mode: "api" });
      for (const result of [fetchedRef, tested]) {
        assert.equal(result.ok, false);
        assert.match(result.error, keyRequired);
      }
    }
    const reservedId = migrated.dshModels[0].id;
    await assert.rejects(ctx.api.upsertModel({ id: reservedId, baseUrl, modelName: "shadow" }), /Reserved/);
    await assert.rejects(ctx.api.upsertChannel({ id: reservedId, modelNames: ["shadow"] }), /Reserved/);

    await ctx.api.updateSettings({
      roles: {
        oracle: { queue: [chat.id, reasoner.id, "custom-legacy-a"] },
        hephaestus: { queue: [chat.id] },
      },
    });
    const edited = await ctx.api.upsertChannel({
      id: channelId, name: "Renamed relay", apiKey: " ", modelNames: ["mock-reasoner", "manual-model"],
    });
    const afterEdit = edited.state.channels.find((item) => item.id === channelId);
    assert.equal(afterEdit.name, "Renamed relay");
    assert.equal(afterEdit.createdAt, channel.createdAt);
    assert.deepEqual(afterEdit.models[0], reasoner);
    assert.equal(afterEdit.models[1].modelName, "manual-model");
    assert.equal(edited.settings.inspectorModelId, "");
    assert.deepEqual(edited.settings.roles.oracle.queue, [reasoner.id, "custom-legacy-a"]);
    assert.deepEqual(edited.settings.roles.hephaestus.queue, [ctx.codexModelId]);
    assert.equal(readJson(ctx, "secrets.json").apiKeys[channelId], key);
    checkSecretIsolation(edited, key);
    assert.equal((await ctx.api.fetchModels({ channelId })).ok, true);
    const connection = await ctx.api.testConnection({ mode: "api", channelId });
    assert.equal(connection.ok, true);
    assert.equal(connection.modelFound, true);

    const legacyBatch = await ctx.api.upsertModel({
      baseUrl, apiKey: key, modelNames: ["mock-reasoner", "batch-compat"],
    });
    assert.equal(legacyBatch.savedIds[0], reasoner.id);
    const legacySingle = await ctx.api.upsertModel({ baseUrl, apiKey: key, modelName: "single-compat" });
    assert.equal(legacySingle.settings.models.find((model) => model.id === legacySingle.lastSavedModelId).channelId, channelId);
    await ctx.api.deleteModel(legacySingle.lastSavedModelId);

    const duplicate = await ctx.api.upsertModel({ baseUrl, apiKey: key, modelName: "mock-reasoner" });
    const removed = await ctx.api.removeChannelModel(channelId, { modelId: reasoner.id });
    assert.deepEqual(removed.state.channels.find((item) => item.id === channelId).models.map((model) => model.id),
      [afterEdit.models[1].id, legacyBatch.savedIds[1], duplicate.lastSavedModelId]);
    assert.deepEqual(removed.settings.roles.oracle.queue, ["custom-legacy-a"]);
    await ctx.api.removeChannelModel(channelId, { modelName: "mock-reasoner" });
    const manualId = afterEdit.models[1].id;
    await ctx.api.updateSettings({
      roles: { hephaestus: { queue: [manualId] } }, inspectorModelId: manualId,
    });
    const deleted = await ctx.api.deleteChannel(channelId);
    assert.deepEqual(deleted.state.channels.map((item) => item.id), [shared.id]);
    assert.equal(deleted.settings.inspectorModelId, "");
    assert.deepEqual(deleted.settings.roles.hephaestus.queue, [ctx.codexModelId]);
    assert.deepEqual(readJson(ctx, "secrets.json").apiKeys, { [shared.id]: legacy.key });
  } finally {
    mockApiServer.close();
  }

  await ctx.api.updateSettings({ inspectorModelId: "custom-legacy-a" });
  await ctx.mcp.close();
  await stopDaemon(ctx.daemon);
  ctx.daemon = null;
  const persistedStore = new RelayStore(ctx.tmpData);
  assert.equal(persistedStore.getModelById("custom-legacy-a").apiKey, legacy.key);
  assert.equal(persistedStore.getModelById("custom-legacy-a").channelId, shared.id);
  assert.equal(persistedStore.getRoleConfig("oracle").model.id, "custom-legacy-a");
  await bootDaemon(ctx, ctx.engineEnv);
  const reloaded = await ctx.api.getState();
  assert.deepEqual(reloaded.channels, [shared]);
  assert.equal(reloaded.settings.inspectorModelId, "custom-legacy-a");
  assert.equal(fs.readFileSync(ctx.dshConfigPath, "utf8"), ctx.dshConfig);
  console.log("Legacy migration, channel CRUD, saved-key reuse and secret isolation PASSED.");
}
