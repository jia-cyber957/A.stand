import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RelayStore } from "../src/core/store.mjs";
import { canonicalizeModelIdMap } from "../src/core/store/model-refs.mjs";
import { pricingForModel } from "../src/core/store/pricing.mjs";

const CODEX = "cli:codex:gpt-5-codex";

function tempDir(t, prefix = "astand-pool-b-audit-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

test("a-stand-c21-02: failed channel edits never leave store.settings/secrets mutated in memory", (t) => {
  const dir = tempDir(t);
  const store = new RelayStore(dir);
  const channel = store.upsertChannel({
    providerId: "custom", baseUrl: "https://api.example.test/v1",
    apiKey: "fixture-key-original-1234", modelNames: ["m1"],
  });
  assert.ok(channel?.id);
  const beforeSettings = structuredClone(store.settings);
  const beforeSecrets = structuredClone(store.secrets);
  const beforeSettingsBytes = fs.readFileSync(store.settingsPath);
  const beforeSecretsBytes = fs.readFileSync(store.secretsPath);
  const assertUntouched = (label) => {
    assert.deepEqual(store.settings, beforeSettings, `${label}: store.settings mutated`);
    assert.deepEqual(store.secrets, beforeSecrets, `${label}: store.secrets mutated`);
    assert.deepEqual(fs.readFileSync(store.settingsPath), beforeSettingsBytes, `${label}: settings.json bytes changed`);
    assert.deepEqual(fs.readFileSync(store.secretsPath), beforeSecretsBytes, `${label}: secrets.json bytes changed`);
  };

  // 1) Validation error (new endpoint without an explicit key) must not touch memory or disk.
  assert.throws(() => store.upsertChannel({
    id: channel.id, providerId: "custom", baseUrl: "https://other.example.test/v1", modelNames: ["m1"],
  }), /Enter an explicit API key/);
  assertUntouched("validation error");

  // 2) secrets.json write itself fails: nothing is committed to memory or settings.
  const rename = fs.renameSync;
  const secretsFirstFailure = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === store.secretsPath) throw Object.assign(new Error("fixture secrets publish failed"), { code: "EIO" });
    return rename(src, dst);
  });
  try {
    assert.throws(() => store.upsertChannel({
      id: channel.id, providerId: "custom", baseUrl: "https://api.example.test/v1",
      apiKey: "fixture-key-updated-5678", modelNames: ["m1", "m2"],
    }), /fixture secrets publish failed/);
  } finally {
    secretsFirstFailure.mock.restore();
  }
  assertUntouched("secrets write failure");

  // 3) secrets.json written first, then settings.json fails: both in-memory objects stay pristine.
  const settingsFailure = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === store.settingsPath) throw Object.assign(new Error("fixture settings write failed"), { code: "EIO" });
    return rename(src, dst);
  });
  try {
    assert.throws(() => store.upsertChannel({
      id: channel.id, providerId: "custom", baseUrl: "https://api.example.test/v1",
      apiKey: "fixture-key-updated-5678", modelNames: ["m1", "m2"],
    }), /fixture settings write failed/);
  } finally {
    settingsFailure.mock.restore();
  }
  assertUntouched("settings write failure");

  // 4) settings.json committed, then the secrets key-removal write fails: roll back memory AND disk.
  const secretsFailure = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === store.secretsPath) throw Object.assign(new Error("fixture secrets write failed"), { code: "EIO" });
    return rename(src, dst);
  });
  try {
    assert.throws(() => store.deleteChannel(channel.id), /fixture secrets write failed/);
  } finally {
    secretsFailure.mock.restore();
  }
  assertUntouched("key removal write failure");

  // 5) updateTopSettings failure (disk write error) also restores the previous in-memory snapshot.
  const topFailure = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === store.settingsPath) throw Object.assign(new Error("fixture top settings write failed"), { code: "EIO" });
    return rename(src, dst);
  });
  try {
    assert.throws(() => store.updateTopSettings({
      enabled: true, temporaryNote: "changed", inspectorEnabled: true,
      roles: { oracle: { queue: [CODEX] } },
    }), /fixture top settings write failed/);
  } finally {
    topFailure.mock.restore();
  }
  assertUntouched("updateTopSettings failure");

  // 6) upsertModel failure after a key update leaves memory untouched as well.
  const modelFailure = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === store.settingsPath) throw Object.assign(new Error("fixture model write failed"), { code: "EIO" });
    return rename(src, dst);
  });
  try {
    assert.throws(() => store.upsertModel({
      mode: "api", providerId: "custom", baseUrl: "https://api.example.test/v1",
      apiKey: "sk-fixture-model-9012", modelName: "m3", name: "M3",
    }), /fixture model write failed/);
  } finally {
    modelFailure.mock.restore();
  }
  assertUntouched("upsertModel failure");
});

test("a-stand-c22-02: canonicalizeModelIdMap explicit canonical keys always win regardless of order", () => {
  const catalog = [{ id: CODEX, engine: "codex", modelName: "gpt-5-codex", isDefault: true }];
  for (const map of [
    { "cli-codex-default": "T3", [CODEX]: "T1" },
    { [CODEX]: "T1", "cli-codex-default": "T3" },
  ]) {
    const out = canonicalizeModelIdMap(map, catalog);
    assert.equal(out[CODEX], "T1", JSON.stringify(Object.keys(map)));
    assert.equal(Object.hasOwn(out, "cli-codex-default"), false);
  }
  assert.deepEqual(canonicalizeModelIdMap({ "cli-codex-default": "profile-a" }, catalog), { [CODEX]: "profile-a" });
});

test("a-stand-c22-02: role queue tiers/accounts explicit canonical entries beat legacy rows in any order", (t) => {
  for (const legacyFirst of [true, false]) {
    const dir = tempDir(t);
    const rawTiers = legacyFirst
      ? { "cli-codex-default": "T3", [CODEX]: "T1" }
      : { [CODEX]: "T1", "cli-codex-default": "T3" };
    const rawAccounts = legacyFirst
      ? { "cli-codex-default": "profile-a", [CODEX]: "default" }
      : { [CODEX]: "default", "cli-codex-default": "profile-a" };
    const queue = legacyFirst
      ? [{ id: "cli-codex-default", tier: "T4", accountProfileId: "profile-b" }, CODEX]
      : [CODEX, { id: "cli-codex-default", tier: "T4", accountProfileId: "profile-b" }];
    writeJson(path.join(dir, "settings.json"), {
      version: 3,
      roles: {
        oracle: { queue, queueTiers: rawTiers, queueAccounts: rawAccounts, modelId: CODEX },
      },
      models: [],
      channels: [],
    });
    const store = new RelayStore(dir);
    const role = store.settings.roles.oracle;
    assert.deepEqual(role.queue, [CODEX]);
    assert.equal(role.queueTiers[CODEX], "T1", `explicit canonical tier must win (legacyFirst=${legacyFirst})`);
    assert.equal(role.queueAccounts[CODEX], "default", `explicit canonical account pin must win (legacyFirst=${legacyFirst})`);
  }
});

test("a-stand-c22-02: legacy model rows / whitelist / pricing / cooldowns never shadow explicit canonical entries", (t) => {
  const dir = tempDir(t);
  const sharedId = "custom-shared-explicit";
  const explicitModel = {
    id: sharedId, name: "Explicit CLI row", mode: "cli", engine: "codex", modelName: "explicit-model",
    providerId: "codex", baseUrl: "", builtin: false,
  };
  const legacyApiModel = {
    id: sharedId, name: "Legacy API row", mode: "api", engine: "deepseek-harness", modelName: "legacy-model",
    providerId: "custom", baseUrl: "https://api.example.test/v1", builtin: false,
  };
  writeJson(path.join(dir, "settings.json"), {
    version: 3,
    models: [legacyApiModel, explicitModel],
    channels: [],
    cliModelWhitelist: { codex: ["cli-codex-default", CODEX] },
    pricing: {
      defaultCacheMultiplier: 0.1,
      models: {
        "cli-codex-default": { inputPer1M: 1, outputPer1M: 1, cacheReadPer1M: 0, cacheMultiplier: 0.1 },
        [CODEX]: { inputPer1M: 9, outputPer1M: 9, cacheReadPer1M: 0, cacheMultiplier: 0.2 },
      },
    },
    roles: {
      oracle: { queue: [CODEX], queueTiers: { [CODEX]: "T1" }, modelId: CODEX },
    },
  });
  writeJson(path.join(dir, "secrets.json"), { apiKeys: {}, clientTokens: {} });
  writeJson(path.join(dir, "cooldowns.json"), {
    tailSeq: 99,
    items: {
      "cli-codex-default::codex::default": {
        modelId: "cli-codex-default", accountScope: "codex::default", tailSeq: 99,
        untilMs: Date.now() + 60_000, reason: "quota_depleted",
      },
      [`${CODEX}::codex::default`]: {
        modelId: CODEX, accountScope: "codex::default", tailSeq: 1,
        untilMs: Date.now() + 60_000, reason: "rate_limit",
      },
    },
    accountRotation: {
      "cli-codex-default": { engine: "codex", profileId: "legacy-account" },
      [CODEX]: { engine: "codex", profileId: "default" },
    },
  });
  const store = new RelayStore(dir);
  const model = store.getModelById(sharedId);
  assert.equal(model?.name, "Explicit CLI row", "explicit canonical model row must survive a legacy API duplicate");
  assert.ok(store.settings.models.some((row) => row.id === sharedId && row.mode === "cli"));
  assert.ok(!store.settings.channels.some((channel) => channel.models.some((row) => row.id === sharedId)),
    "the shadowed legacy API row must not be migrated into a channel");
  assert.deepEqual(store.settings.cliModelWhitelist.codex, [CODEX],
    "explicit canonical whitelist entry must win over the legacy duplicate");
  assert.equal(pricingForModel(store.settings.pricing, CODEX).inputPer1M, 9,
    "explicit canonical pricing must win over the legacy key");
  assert.equal(pricingForModel(store.settings.pricing, CODEX).cacheMultiplier, 0.2);
  const cooldown = store.getActiveCooldown(CODEX, { accountScope: "codex::default" });
  assert.equal(cooldown?.reason, "rate_limit", "explicit canonical cooldown bucket must win over legacy tailSeq");
  assert.equal(store.cooldowns.accountRotation[CODEX]?.profileId, "default",
    "explicit canonical rotation entry must win over legacy key");
});

test("a-stand-c22-02: explicit channel models are never overwritten by legacy model rows", (t) => {
  const dir = tempDir(t);
  writeJson(path.join(dir, "settings.json"), {
    version: 3,
    models: [{
      id: "custom-channel-model", name: "Legacy API copy", mode: "api", engine: "deepseek-harness",
      modelName: "legacy-name", providerId: "custom", baseUrl: "https://api.example.test/v1", builtin: false,
    }],
    channels: [{
      id: "channel-explicit", name: "Explicit", providerId: "custom", baseUrl: "https://api.example.test/v1",
      models: [{ id: "custom-channel-model", modelName: "explicit-model" }],
    }],
  });
  const store = new RelayStore(dir);
  const channel = store.settings.channels.find((row) => row.id === "channel-explicit");
  assert.deepEqual(channel.models.map((row) => [row.id, row.modelName]), [["custom-channel-model", "explicit-model"]]);
  assert.equal(store.getModelById("custom-channel-model")?.modelName, "explicit-model");
});
