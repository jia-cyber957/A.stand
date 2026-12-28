import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { handleCliAndProfiles } from "../src/daemon/routes/cli-and-profiles.mjs";
import {
  hydrateCliModelsFromCache,
  readActiveDoubaoProfile,
  readCliModelCacheAccountKey,
  readDoubaoLoginIdentity,
  reconcileDoubaoVaultState,
  resolveProfileDir,
  saveCliModelsCache,
  swapDoubaoAccountVault,
  validateDoubaoVaultSwitch,
} from "../src/core/cli-profiles.mjs";
import { createAccountRotationProxy, enabledProfileIds } from "../src/core/orchestrator/cli-account-rotation.mjs";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { RelayStore } from "../src/core/store.mjs";

const TIMEOUT = { timeout: 20_000 };

function fixture(t, prefix = "astand-pool-b-doubao-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const local = path.join(root, "local");
  const bin = path.join(root, "bin");
  fs.mkdirSync(local, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const env = {
    HOME: root, USERPROFILE: root, LOCALAPPDATA: local, APPDATA: path.join(root, "roaming"),
    PATH: bin, CODEX_HOME: path.join(root, "native-codex"), DSH_HOME: path.join(root, "native-dsh"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, "store");
  const vaultRoot = path.join(dataDir, "cli-profiles", "doubao");
  const liveDir = process.platform === "win32"
    ? path.join(local, "doubao_cli", "doubao-cli-pc-login")
    : path.join(root, ".doubao", "doubao-cli-pc-login");
  return { root, local, bin, dataDir, vaultRoot, liveDir };
}

function writeLoginTree(dir, uid) {
  fs.mkdirSync(path.join(dir, uid), { recursive: true });
  fs.writeFileSync(path.join(dir, "account"), JSON.stringify({ user_id: uid }), "utf8");
  fs.writeFileSync(path.join(dir, uid, "session"), `fixture-session-${uid}`, "utf8");
  return dir;
}

function writeVaultLogin(vaultRoot, profileId, uid) {
  return writeLoginTree(path.join(vaultRoot, profileId, "doubao-cli-pc-login"), uid);
}

function writeMarker(vaultRoot, profileId) {
  fs.mkdirSync(vaultRoot, { recursive: true });
  fs.writeFileSync(path.join(vaultRoot, "active.json"),
    JSON.stringify({ activeProfileId: profileId, updatedAt: new Date().toISOString() }, null, 2), "utf8");
}

function readMarker(vaultRoot) {
  return JSON.parse(fs.readFileSync(path.join(vaultRoot, "active.json"), "utf8"));
}

function writeDoubaoProfilesSettings(dataDir, profiles) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "settings.json"),
    JSON.stringify({ version: 3, cliAccountProfiles: { doubao: profiles } }, null, 2), "utf8");
}

function routeRequest(store, method, endpoint, body, orchestratorExtra = {}) {
  const url = new URL("http://127.0.0.1/api/cli-engines/" + endpoint);
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = method;
  let status;
  let data;
  const res = { writeHead(code) { status = code; }, end(result) { data = JSON.parse(result); } };
  const orchestrator = {
    store,
    invalidateCliCaches() {},
    getDashboardState: async () => ({ settings: store.getPublicState(), engines: {}, cliAccounts: {}, cliInstalls: {} }),
    ...orchestratorExtra,
  };
  return handleCliAndProfiles(
    { store, orchestrator, broadcast() {}, quotas: { discardProfile() {} }, buildStatePayload: async () => ({}) },
    req, res, url, url.pathname.split("/").filter(Boolean),
  ).then((handled) => {
    assert.equal(handled, true);
    return { status, data };
  });
}

test("Doubao vault mismatch refuses to overwrite the live login during swap and dispatch", TIMEOUT, async (t) => {
  const f = fixture(t);
  writeDoubaoProfilesSettings(f.dataDir, [{ id: "default", label: "默认账号", enabled: true, isDefault: true }]);
  writeVaultLogin(f.vaultRoot, "default", "old-free-account");
  writeLoginTree(f.liveDir, "paid-5101-account");
  writeMarker(f.vaultRoot, "profile-6ee9ed2ee9");

  const swapped = await swapDoubaoAccountVault({ dataDir: f.dataDir, targetProfileId: "default", doubaoBin: "fixture-cli" });
  assert.equal(swapped.ok, false);
  assert.equal(swapped.blocked, true);
  assert.equal(swapped.code, "DOUBAO_VAULT_MISMATCH");
  assert.match(swapped.error, /DOUBAO_VAULT_MISMATCH/);
  assert.match(swapped.error, /核对账号列表|重新登录/);
  assert.equal(readDoubaoLoginIdentity(f.liveDir).userId, "paid-5101-account", "live login must stay untouched");
  assert.equal(readActiveDoubaoProfile(f.dataDir), "profile-6ee9ed2ee9", "refused swap must not rewrite the marker");
  assert.equal(readDoubaoLoginIdentity(path.join(f.vaultRoot, "default", "doubao-cli-pc-login")).userId, "old-free-account");

  // Same mismatch through the rotation/dispatch path refuses before calling switchAccount.
  const store = {
    dataDir: f.dataDir,
    settings: { cliAccountProfiles: { doubao: [{ id: "default", enabled: true, isDefault: true }] } },
    getCliAccountProfiles: () => [{ id: "default", enabled: true, isDefault: true }],
    getActiveCooldown: () => null,
  };
  let switched = 0;
  let launched = 0;
  const proxy = createAccountRotationProxy({
    supportsLaunchOverlay: false,
    async runTurn() { launched += 1; return { sessionId: "never" }; },
  }, { engineId: "doubao", store });
  await assert.rejects(() => proxy.runTurn({
    model: { id: "cli:doubao:5101", engine: "doubao", mode: "cli", selectedBillingId: "default" },
    switchAccount: async () => { switched += 1; },
  }), (error) => error.code === "DOUBAO_VAULT_MISMATCH" && /DOUBAO_VAULT_MISMATCH/.test(error.message));
  assert.equal(switched, 0);
  assert.equal(launched, 0);

  // A snapshot that holds the very same live identity is safe to swap to.
  writeVaultLogin(f.vaultRoot, "default", "paid-5101-account");
  const safe = validateDoubaoVaultSwitch({
    dataDir: f.dataDir, currentProfileId: "profile-6ee9ed2ee9", targetProfileId: "default",
    knownProfileIds: ["default"],
  });
  assert.equal(safe.ok, true);
});

test("Doubao startup reconciliation repairs ghost active markers without touching live login or pending fences", TIMEOUT, (t) => {
  const f = fixture(t);
  let store = new RelayStore(f.dataDir);
  writeVaultLogin(f.vaultRoot, "default", "old-free-account");
  writeLoginTree(f.liveDir, "paid-5101-account");
  writeMarker(f.vaultRoot, "profile-ghost0001");

  // Unmatched live identity: marker falls back to the tracked default slot; live stays intact.
  store = new RelayStore(f.dataDir);
  assert.equal(readMarker(f.vaultRoot).activeProfileId, "default");
  assert.equal(readDoubaoLoginIdentity(f.liveDir).userId, "paid-5101-account");
  assert.equal(readDoubaoLoginIdentity(path.join(f.vaultRoot, "default", "doubao-cli-pc-login")).userId, "old-free-account");
  assert.ok(store);

  // Identity match: if a tracked profile's snapshot matches the live account, active moves to it.
  const backup = store.addCliAccountProfile("doubao", "付费号").profile;
  writeVaultLogin(f.vaultRoot, backup.id, "paid-5101-account");
  writeMarker(f.vaultRoot, "profile-ghost0002");
  store = new RelayStore(f.dataDir);
  assert.equal(readMarker(f.vaultRoot).activeProfileId, backup.id);
  assert.equal(readDoubaoLoginIdentity(f.liveDir).userId, "paid-5101-account");

  // Fail-closed SWITCH_PENDING marker must never be reconciled away.
  writeMarker(f.vaultRoot, "__astand_switch_pending__");
  store = new RelayStore(f.dataDir);
  assert.equal(readMarker(f.vaultRoot).activeProfileId, "__astand_switch_pending__");
  assert.equal(readActiveDoubaoProfile(f.dataDir), null);
  assert.equal(store.isDefaultAccountUnbound("doubao"), false);
});

test("Doubao delete-active reconciliation and single-account promotion keep ids/dirs intact", TIMEOUT, async (t) => {
  const f = fixture(t);
  const store = new RelayStore(f.dataDir);
  const backup = store.addCliAccountProfile("doubao", "备用账号").profile;
  assert.equal(backup.label, "备用账号");
  writeVaultLogin(f.vaultRoot, "default", "old-free-account");
  writeVaultLogin(f.vaultRoot, backup.id, "backup-account");
  writeLoginTree(f.liveDir, "backup-account");
  writeMarker(f.vaultRoot, backup.id);

  // Deleting the currently active backup profile must not leave a ghost activeProfileId.
  const deleted = store.deleteCliAccountProfile("doubao", backup.id);
  assert.equal(deleted.ok, true);
  assert.deepEqual(store.getCliAccountProfiles("doubao").map((profile) => profile.id), ["default"]);
  assert.equal(readActiveDoubaoProfile(f.dataDir), "default", "active marker must be reconciled to a tracked profile");

  // Deleting default with one backup left promotes it to the sole primary without redirecting
  // its vault dir or changing its id (unbind semantics remain intact).
  const second = store.addCliAccountProfile("doubao", "备用账号").profile;
  const secondVault = writeVaultLogin(f.vaultRoot, second.id, "second-account");
  writeMarker(f.vaultRoot, "default");
  const unbound = store.deleteCliAccountProfile("doubao", "default");
  assert.deepEqual([unbound.ok, unbound.unbound], [true, true]);
  assert.equal(store.isDefaultAccountUnbound("doubao"), true);
  const visible = store.getCliAccountProfiles("doubao");
  assert.equal(visible.length, 1);
  assert.equal(visible[0].id, second.id, "isolated vault id must never be redirected to default");
  assert.equal(visible[0].label, "默认账号", "generic backup label must be normalized for the sole main account");
  assert.equal(visible[0].isSoleAccount, true);
  assert.equal(visible[0].isPrimary, true);
  assert.equal(visible[0].promotedPrimary, true);
  assert.equal(fs.existsSync(secondVault), true, "the vault snapshot of the promoted account stays intact");
  assert.equal(readActiveDoubaoProfile(f.dataDir), "default");
});

test("Doubao route DELETE active profile switches the live vault to the remaining account and recycles its dir", TIMEOUT, async (t) => {
  const f = fixture(t);
  const store = new RelayStore(f.dataDir);
  const backup = store.addCliAccountProfile("doubao", "备用账号").profile;
  writeVaultLogin(f.vaultRoot, "default", "default-account");
  const backupVault = writeVaultLogin(f.vaultRoot, backup.id, "backup-account");
  writeLoginTree(f.liveDir, "backup-account");
  writeMarker(f.vaultRoot, backup.id);

  const response = await routeRequest(store, "DELETE", `doubao/accounts/${backup.id}`);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.ok, true);
  assert.deepEqual(response.data.profiles.map((profile) => profile.id), ["default"]);
  assert.equal(readActiveDoubaoProfile(f.dataDir), "default");
  assert.equal(readDoubaoLoginIdentity(f.liveDir).userId, "default-account", "live vault must switch to the remaining account");
  assert.equal(fs.existsSync(backupVault), false, "deleted profile vault directory must be recycled");
  assert.equal(fs.existsSync(path.join(f.vaultRoot, "default", "doubao-cli-pc-login")), true);
});

test("CLI model cache is isolated per account and switching accounts invalidates and re-probes", TIMEOUT, async (t) => {
  const f = fixture(t);
  writeDoubaoProfilesSettings(f.dataDir, [
    { id: "default", label: "默认账号", enabled: true, isDefault: true },
    { id: "profile-backup", label: "备用", enabled: true, isDefault: false },
  ]);
  const modelsA = [{ id: "cli:doubao:5101", modelName: "5101", displayName: "5101", engine: "doubao" }];
  const modelsB = [{ id: "cli:doubao:person-model", modelName: "person-model", displayName: "person-model", engine: "doubao" }];
  writeMarker(f.vaultRoot, "default");
  saveCliModelsCache(f.dataDir, "doubao", "1.0.0", modelsA);
  writeMarker(f.vaultRoot, "profile-backup");
  saveCliModelsCache(f.dataDir, "doubao", "1.0.0", modelsB);

  const engineA = { latestModels: [] };
  writeMarker(f.vaultRoot, "default");
  assert.deepEqual(hydrateCliModelsFromCache(f.dataDir, "doubao", "1.0.0", engineA).map((m) => m.id), ["cli:doubao:5101"]);
  const engineB = { latestModels: [] };
  writeMarker(f.vaultRoot, "profile-backup");
  assert.deepEqual(hydrateCliModelsFromCache(f.dataDir, "doubao", "1.0.0", engineB).map((m) => m.id), ["cli:doubao:person-model"]);
  // Switching back on the same engine must replace the previous account's catalog, not keep it.
  writeMarker(f.vaultRoot, "default");
  assert.deepEqual(hydrateCliModelsFromCache(f.dataDir, "doubao", "1.0.0", engineB).map((m) => m.id), ["cli:doubao:5101"]);

  // A brand new engine under an account with no cache never inherits the other account's list.
  const fresh = { latestModels: [] };
  writeMarker(f.vaultRoot, "profile-uncached");
  assert.equal(hydrateCliModelsFromCache(f.dataDir, "doubao", "1.0.0", fresh), null);
  assert.deepEqual(fresh.latestModels, []);

  // Old unkeyed cache files remain readable for a single-account install (backward compatibility).
  const legacyDir = path.join(f.root, "legacy-store");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "settings.json"), JSON.stringify({
    version: 3, cliAccountProfiles: { codex: [{ id: "default", label: "默认账号", enabled: true, isDefault: true }] },
  }), "utf8");
  fs.writeFileSync(path.join(legacyDir, "cli-models-cache.json"), JSON.stringify({
    version: 1,
    engines: { codex: { version: "1.0.0", models: [{ id: "cli:codex:legacy-model", modelName: "legacy-model", engine: "codex" }] } },
  }), "utf8");
  const legacyEngine = { latestModels: [] };
  assert.deepEqual(hydrateCliModelsFromCache(legacyDir, "codex", "1.0.0", legacyEngine).map((m) => m.id), ["cli:codex:legacy-model"]);

  // invalidateCliCaches invalidates the engine cache and starts a fresh non-blocking probe for the
  // newly active account, storing the new catalog under that account's key.
  let invalidated = 0;
  let probes = 0;
  const fakeEngine = {
    id: "doubao",
    descriptor: { id: "doubao" },
    latestModels: [],
    modelsFetchedAt: 123,
    invalidateModelsCache() { invalidated += 1; },
    async listModels() {
      probes += 1;
      this.latestModels = [{ id: "cli:doubao:probed-model", modelName: "probed-model", engine: "doubao" }];
      return this.latestModels;
    },
  };
  const store = new RelayStore(f.dataDir);
  const owner = {
    store, engines: {},
    extensibleEngines: new Map([["doubao", { engine: fakeEngine }]]),
    cliModelProbes: new Map(), cliAccountSnapshots: new Map(), cliAccountProbes: new Map(),
    shuttingDown: false, emitStateChange() {},
  };
  const ops = { recentJobs: () => [], runningJobs: () => [], interruptedJobs: () => [], emitStateChange() {} };
  const methods = createCliEnginesMethods(() => ops);
  for (const [key, fn] of Object.entries(methods.private)) ops[key] = fn.bind(owner);
  writeMarker(f.vaultRoot, "profile-backup");
  methods.public.invalidateCliCaches.call(owner, "doubao");
  const probePromise = owner.cliModelProbes.get("doubao");
  assert.ok(probePromise, "invalidateCliCaches must trigger startCliModelProbe");
  await Promise.race([
    probePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("model probe timed out")), 5000)),
  ]);
  assert.ok(invalidated >= 1, "engine.invalidateModelsCache must be called");
  assert.ok(probes >= 1, "a fresh discovery probe must run");
  const cache = JSON.parse(fs.readFileSync(path.join(f.dataDir, "cli-models-cache.json"), "utf8"));
  const key = readCliModelCacheAccountKey(f.dataDir, "doubao");
  assert.match(key, /^profile-backup/);
  assert.deepEqual(cache.accounts.doubao[key].models.map((m) => m.id), ["cli:doubao:probed-model"]);
  assert.deepEqual(cache.accounts.doubao.default.models.map((m) => m.id), ["cli:doubao:5101"], "account A's cache stays intact");
});

test("Single-account promotion, orphan profile dir cleanup and first-account-after-unbind reuse", TIMEOUT, async (t) => {
  const f = fixture(t);
  const store = new RelayStore(f.dataDir);

  // Isolated-dir engine: deleting default leaves the backup's id + isolated dir intact and marks it primary.
  const codexBackup = store.addCliAccountProfile("codex", "备用账号").profile;
  const codexDir = resolveProfileDir(f.dataDir, "codex", codexBackup.id);
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, "auth.json"), JSON.stringify({ fixture: true }), "utf8");
  const unbound = store.deleteCliAccountProfile("codex", "default");
  assert.deepEqual([unbound.ok, unbound.unbound], [true, true]);
  assert.equal(store.isDefaultAccountUnbound("codex"), true);
  assert.deepEqual(enabledProfileIds(store, "codex"), [codexBackup.id], "isolation must stay on the profile id");
  assert.equal(fs.existsSync(path.join(codexDir, "auth.json")), true, "isolated auth dir must stay intact");
  const promoted = store.getCliAccountProfiles("codex");
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].id, codexBackup.id);
  assert.equal(promoted[0].label, "默认账号");
  assert.equal(promoted[0].isSoleAccount, true);
  assert.equal(promoted[0].isPrimary, true);
  assert.equal(promoted[0].promotedPrimary, true);

  // First account added after unbinding with zero visible accounts reuses the default slot: no
  // redundant profile-xxx clone directory is created.
  const codexRoot = path.join(f.dataDir, "cli-profiles", "codex");
  fs.rmSync(codexRoot, { recursive: true, force: true });
  const secondStore = new RelayStore(path.join(f.root, "store2"));
  secondStore.deleteCliAccountProfile("codex", "default");
  assert.deepEqual(secondStore.getCliAccountProfiles("codex"), []);
  const restored = secondStore.addCliAccountProfile("codex", "备用账号");
  assert.equal(restored.ok, true);
  assert.equal(restored.profile.id, "default");
  assert.equal(restored.reusedDefault, true);
  assert.equal(restored.profile.label, "默认账号");
  assert.equal(secondStore.isDefaultAccountUnbound("codex"), false);
  assert.deepEqual(secondStore.getCliAccountProfiles("codex").map((profile) => profile.id), ["default"]);
  const secondRoot = path.join(f.root, "store2", "cli-profiles", "codex");
  const createdDirs = fs.existsSync(secondRoot)
    ? fs.readdirSync(secondRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : [];
  assert.deepEqual(createdDirs, [], "no redundant profile-xxx directory may be created");
  const rebound = secondStore.reconcileCliAccountLogin("codex", "default", "deadbeef");
  assert.equal(rebound.rebound, true);
  assert.equal(rebound.duplicateOf, "default");
  assert.equal(rebound.removedProfileId, "default");
  assert.deepEqual(secondStore.getCliAccountProfiles("codex").map((profile) => profile.id), ["default"]);
  assert.equal(secondStore.getRawCliAccountProfiles("codex")[0].pendingRebind, undefined);

  // Route DELETE recycles the deleted profile dir and stale orphan dirs, keeping checkpoints and active.json.
  const cleanupRoot = path.join(f.root, "store3");
  const cleanupStore = new RelayStore(cleanupRoot);
  const b1 = cleanupStore.addCliAccountProfile("codex", "B1").profile;
  const b2 = cleanupStore.addCliAccountProfile("codex", "B2").profile;
  const engineRoot = path.join(cleanupRoot, "cli-profiles", "codex");
  for (const [name, marker] of [[b1.id, "b1"], [b2.id, "b2"], ["profile-orphan1234", "orphan"], [".rollback-keep", "checkpoint"]]) {
    fs.mkdirSync(path.join(engineRoot, name), { recursive: true });
    fs.writeFileSync(path.join(engineRoot, name, "data.txt"), marker, "utf8");
  }
  fs.writeFileSync(path.join(engineRoot, "active.json"), "{}", "utf8");
  const deleted = await routeRequest(cleanupStore, "DELETE", `codex/accounts/${b1.id}`);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.deepEqual(deleted.data.profiles.map((profile) => profile.id).sort(), ["default", b2.id].sort());
  assert.equal(fs.existsSync(path.join(engineRoot, b1.id)), false, "deleted profile dir must be removed");
  assert.equal(fs.existsSync(path.join(engineRoot, "profile-orphan1234")), false, "orphan profile dir must be recycled");
  assert.equal(fs.existsSync(path.join(engineRoot, b2.id)), true, "referenced profile dir must stay");
  assert.equal(fs.existsSync(path.join(engineRoot, ".rollback-keep")), true, "rollback checkpoints must stay");
  assert.equal(fs.existsSync(path.join(engineRoot, "active.json")), true, "housekeeping files must stay");
});
