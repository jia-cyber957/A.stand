import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayStore } from "../src/core/store.mjs";

const CLIENT = { id: "fixture-slot", leadTier: "strong" };
const TOKEN = "dec14-fixture-client-token";
const CHANNEL_ID = "channel-dec14-fixture";
const CHANNEL_KEY = "dec14-fixture-channel-key";
const EXPLICIT_ID = "cli:codex:gpt-5-codex";
const LEGACY_IDS = ["cli-codex-default", "cli:codex:default"];

function tempDir(t) {
  const prefix = path.join(path.resolve(os.tmpdir()), "astand-dec14-config-");
  const root = fs.mkdtempSync(prefix);
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(prefix) && root.length > prefix.length);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function json(file, data) {
  fs.writeFileSync(file, JSON.stringify(data) + "\n");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function seedClient(root) {
  const store = new RelayStore(root);
  json(store.secretsPath, { apiKeys: {}, clientTokens: { [CLIENT.id]: TOKEN } });
  return new RelayStore(root);
}

function assertReadError(t, name, file, restrictedPath, open) {
  const read = fs.readFileSync;
  const patch = t.mock.method(fs, "readFileSync", (...args) => {
    if (args[0] === restrictedPath) throw Object.assign(new Error("fixture read denied"), { code: "EACCES" });
    return read(...args);
  });
  try {
    assert.throws(open, name);
  } finally {
    patch.mock.restore();
  }
  assert.deepEqual(fs.readFileSync(restrictedPath), file);
}

test("true first start and valid empty settings remain supported", (t) => {
  const root = tempDir(t);
  const store = new RelayStore(root);
  assert.equal(readJson(store.settingsPath).version, 3);
  assert.deepEqual(store.settings.channels, []);
  assert.deepEqual(new ClientRegistry(store).listPublic(), []);
  json(store.settingsPath, {});
  assert.deepEqual(new RelayStore(root).settings.channels, []);
});

for (const [label, source] of [
  ["broken JSON", "{\n  invalid settings"],
  ["invalid root", "null\n"],
  ["malformed channel list", '{"channels":false}\n'],
  ["missing settings despite existing channel key", null],
]) {
  test(`settings: ${label} never overwrites config or removes existing channel keys`, (t) => {
    const root = tempDir(t);
    const settings = path.join(root, "settings.json");
    const secrets = path.join(root, "secrets.json");
    if (source !== null) fs.writeFileSync(settings, source);
    json(secrets, { apiKeys: { [CHANNEL_ID]: CHANNEL_KEY }, clientTokens: {} });
    const originalSecrets = fs.readFileSync(secrets);
    const errors = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try { new RelayStore(root); } catch (error) { errors.push(error.message); }
    }
    assert.deepEqual(fs.readFileSync(secrets), originalSecrets, "channel key bytes changed");
    if (source !== null) assert.deepEqual(fs.readFileSync(settings), Buffer.from(source), "settings bytes changed");
    else assert.equal(fs.existsSync(settings), false, "lost settings must not be replaced with empty defaults");
    assert.equal(errors.length, 2, "each load must fail instead of using guessed defaults");
    assert.ok(errors.every((message) => /settings\.json/.test(message)));
  });
}

test("settings: filesystem read error leaves intact bytes and channel keys", (t) => {
  const root = tempDir(t);
  const store = new RelayStore(root);
  json(store.secretsPath, { apiKeys: { [CHANNEL_ID]: CHANNEL_KEY }, clientTokens: {} });
  const settings = fs.readFileSync(store.settingsPath);
  const secrets = fs.readFileSync(store.secretsPath);
  assertReadError(t, /settings\.json/, settings, store.settingsPath, () => new RelayStore(root));
  assert.deepEqual(fs.readFileSync(store.secretsPath), secrets);
});

for (const [label, source] of [
  ["broken JSON", "{\n  invalid clients"],
  ["invalid root", '{"clients":null}\n'],
  ["malformed slot", '{"clients":[{}]}\n'],
  ["missing list despite existing token", null],
]) {
  test(`clients: ${label} cannot consume tokens or overwrite source`, (t) => {
    const root = tempDir(t);
    const store = seedClient(root);
    const clients = path.join(root, "clients.json");
    if (source !== null) fs.writeFileSync(clients, source);
    const secrets = fs.readFileSync(store.secretsPath);
    let error;
    try { new ClientRegistry(store); } catch (caught) { error = caught; }
    assert.deepEqual(fs.readFileSync(store.secretsPath), secrets);
    assert.equal(store.secrets.clientTokens[CLIENT.id], TOKEN);
    if (source !== null) assert.deepEqual(fs.readFileSync(clients), Buffer.from(source));
    else assert.equal(fs.existsSync(clients), false);
    assert.match(error?.message ?? "", /clients\.json/);
    json(clients, [CLIENT]); // Restore the legacy-format list; the same token must still work.
    const recovered = new ClientRegistry(new RelayStore(root));
    assert.equal(recovered.authenticate(TOKEN).ok, true);
  });
}

test("clients: filesystem read error leaves intact bytes and slot tokens", (t) => {
  const root = tempDir(t);
  const store = seedClient(root);
  const clients = path.join(root, "clients.json");
  json(clients, { clients: [CLIENT] });
  const secrets = fs.readFileSync(store.secretsPath);
  assertReadError(t, /clients\.json/, fs.readFileSync(clients), clients, () => new ClientRegistry(store));
  assert.deepEqual(fs.readFileSync(store.secretsPath), secrets);
  assert.equal(store.secrets.clientTokens[CLIENT.id], TOKEN);
});

test("explicit empty client list still cleans a genuine orphan token", (t) => {
  const root = tempDir(t);
  const store = seedClient(root);
  json(path.join(root, "clients.json"), { version: 1, clients: [] });
  assert.deepEqual(new ClientRegistry(store).listPublic(), []);
  assert.deepEqual(readJson(store.secretsPath).clientTokens, {});
});

test("rejected client patch leaves live values and the next recordCall save unchanged", (t) => {
  const root = tempDir(t);
  const store = seedClient(root);
  const listPath = path.join(root, "clients.json");
  json(listPath, { clients: [CLIENT] });
  const registry = new ClientRegistry(store);
  const originalList = fs.readFileSync(listPath);
  const originalSecrets = fs.readFileSync(store.secretsPath);
  const notices = [];
  registry.subscribe((notice) => notices.push(notice.reason));
  assert.throws(() => registry.update(CLIENT.id, {
    leadTier: "normal", wakeMode: "unsupported", enabled: false, regenerateToken: true,
  }), (error) => error.status === 400 && /wakeMode/.test(error.message));
  assert.deepEqual(fs.readFileSync(listPath), originalList);
  assert.deepEqual(fs.readFileSync(store.secretsPath), originalSecrets);
  const live = registry.getPublic(CLIENT.id);
  registry.recordCall(CLIENT.id, "http");
  const relaunched = new ClientRegistry(new RelayStore(root)).getPublic(CLIENT.id);
  assert.deepEqual(
    [live.leadTier, live.enabled, relaunched.leadTier, relaunched.enabled, relaunched.totalCalls, ...notices],
    ["strong", true, "strong", true, 1, "client_call"],
  );
  const updated = registry.update(CLIENT.id, { leadTier: "normal", wakeMode: "mcp_long_poll" }).client;
  assert.equal(updated.leadTier, "normal");
  assert.equal(updated.wakeMode, "mcp_long_poll");
  assert.equal(new ClientRegistry(new RelayStore(root)).getPublic(CLIENT.id).wakeMode, "mcp_long_poll");
});

for (const [label, order] of [
  ["old then explicit", [0, 2]],
  ["explicit then old", [2, 0]],
  ["explicit then two old variants", [2, 0, 1]],
  ["between two old variants", [1, 2, 0]],
]) {
  test(`model migration: ${label}, explicit metadata wins and survives reload`, (t) => {
    const root = tempDir(t);
    const store = new RelayStore(root);
    const explicit = {
      ...store.getModelById(EXPLICIT_ID), name: "Explicit name", modelName: "explicit-fixture-model", isDefault: false,
    };
    const rows = [
      ...LEGACY_IDS.map((id, i) => ({ ...explicit, id, name: `Legacy ${i}`, modelName: "old-model", isDefault: true })),
      explicit,
    ];
    store.settings.models = order.map((idx) => rows[idx]);
    store.saveSettings();
    const migrated = new RelayStore(root);
    const persisted = readJson(store.settingsPath).models.filter((row) => row.id === EXPLICIT_ID);
    assert.equal(persisted.length, 1);
    const modelMetadata = ({ name, modelName, isDefault }) => ({ name, modelName, isDefault });
    assert.deepEqual(
      [migrated.getModelById(EXPLICIT_ID), persisted[0], new RelayStore(root).getModelById(EXPLICIT_ID)].map(modelMetadata),
      Array(3).fill(modelMetadata(explicit)),
    );
    assert.ok(readJson(store.settingsPath).models.every((row) => !LEGACY_IDS.includes(row.id)));
  });
}
