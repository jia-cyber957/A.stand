
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { PluginRegistry } from "../src/core/plugins/registry.mjs";
import { DOUBAO_QUOTA_PLUGIN_ID as ID, isTrustedDoubaoEntry } from "../src/core/plugins/doubao-web-auth.mjs";
import { QuotaCacheStore } from "../src/core/quotas/cache-store.mjs";
import { QuotaRegistry } from "../src/core/quotas/registry.mjs";
import { projectQuotaDisplay } from "../src/core/quotas/projection.mjs";
import { quotaScope, quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { readPluginPackage } from "../src/core/plugins/storage.mjs";
import { temp } from "./quota-test-helpers.mjs";

const UID_A = "100000000000101", UID_B = "100000000000202", UID_C = "100000000000303";
const A = "sessionid=web-fixture-A", B = "sessionid=web-fixture-B";
const main = { id: "default", label: "默认账号", isDefault: true, enabled: true };
const backup = { id: "profile-test", label: "备用工作号", enabled: true };
const summary = used => JSON.stringify({ code: 0, data: { window_limit_section: {
  window_limit_groups: [{ feature_group_name: "Agent", window_limits: [
    { used_percent: used, start_time: 1_700_000_000_000, end_time: 1_700_018_000_000, used_amount: used, total_amount: 100 },
  ] }],
} } });

async function specimen(t) {
  const dir = await temp(t);
  const home = path.join(dir, "home");
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") };
  const live = process.platform === "win32" ? path.join(env.LOCALAPPDATA, "doubao_cli", "doubao-cli-pc-login")
    : path.join(home, ".doubao", "doubao-cli-pc-login");
  const vault = path.join(dir, "cli-profiles", "doubao");
  const offline = id => path.join(vault, id, "doubao-cli-pc-login");
  const login = async (root, uid) => {
    await fs.mkdir(path.join(root, uid), { recursive: true });
    await fs.writeFile(path.join(root, "account"), JSON.stringify({ format: 1, user_id: uid }));
    await fs.writeFile(path.join(root, uid, "session"), "fixture-encrypted-session");
  };
  const active = async id => {
    await fs.mkdir(vault, { recursive: true });
    await fs.writeFile(path.join(vault, "active.json"), JSON.stringify({ activeProfileId: id }));
  };
  await login(live, UID_A);
  const store = { dataDir: dir, settings: { cliAccountProfiles: { doubao: [{ ...main }] } },
    getCliAccountProfiles: () => store.settings.cliAccountProfiles.doubao.filter(row => !row.defaultAccountUnbound),
    getRoleConfig: () => ({ queue: [] }) };
  const makeCache = async () => {
    const cache = new QuotaCacheStore(dir);
    await cache.load();
    return cache;
  };
  const cache = await makeCache();
  const failed = new Set();
  let beforeRead, web, registry;
  const fetched = [];
  const open = async (cacheStore = cache) => {
    registry = new PluginRegistry(dir, {
      doubaoStore: store, doubaoEnv: env, bundledDir: path.resolve("plugins"), cacheStore,
      authorizeDoubao: async ({ bindSession, signal }) => {
        const current = await web(signal);
        const code = await bindSession(current);
        return code ? { status: "error", lastError: { code } } : { status: "ok", value: { authorized: true } };
      },
      httpOptions: {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        request: async (url, { headers }) => {
          assert.equal(url.hostname, "www.doubao.com");
          assert.ok([A, B].includes(headers.cookie));
          fetched.push(headers.cookie);
          await beforeRead?.(headers.cookie);
          if (failed.has(headers.cookie)) return { status: 401, body: "{}" };
          return { status: 200, body: summary(headers.cookie === A ? 20 : 45) };
        },
      },
    });
    t.after(() => registry.close());
    await registry.ready();
    return registry;
  };
  await open();
  await registry.setEnabled(ID, true);
  const quotas = new QuotaRegistry({ cacheStore: cache, context: { env },
    run: () => assert.fail("projection must not run any CLI"), fetcher: () => assert.fail("unexpected HTTP") });
  t.after(() => quotas.close());
  const row = async () => (await registry.list()).find(item => item.id === ID);
  const option = async id => (await row()).authorizationOptions.find(item =>
    id === "default" ? item.label.includes(" · 主") : item.label.includes(" · 备"));
  const authorize = async (id, fixture) => {
    web = typeof fixture === "function" ? fixture : async () => fixture;
    assert.equal(await registry.start(ID, "authorize", (await option(id)).id), true);
    await registry.activity.get(ID)?.task;
    return row();
  };
  const refresh = async () => {
    await registry.start(ID, "quota");
    await registry.activity.get(ID)?.task;
  };
  const projection = async () => (await projectQuotaDisplay({ store, quotas, plugins: registry })).items
    .filter(item => item.engineId === "doubao").map(item => [item.profileId, item.source, item.windows[0]?.remaining ?? null]);
  return { get registry() { return registry; }, cache, makeCache, open, store, authorize, refresh, projection, option,
    login, active, live, offline, row, fetched, failed, beforeRead: hook => { beforeRead = hook; } };
}

test("Doubao: verified main survives added backup, both credentials & quota remain slot-scoped across restart/vault switch", { timeout: 20_000 }, async t => {
  const f = await specimen(t);
  const bundle = await readPluginPackage(path.resolve("plugins/doubao-quota"));
  assert.equal(isTrustedDoubaoEntry(bundle), true);
  assert.equal(isTrustedDoubaoEntry({ ...bundle, digest: "f".repeat(64) }), false);
  assert.equal((await f.authorize("default", { cookie: A, uid: UID_A })).status, "authorized");
  await f.refresh();
  assert.deepEqual(await f.projection(), [["default", "plugin", 80]]);
  f.store.settings.cliAccountProfiles.doubao.push({ ...backup });
  await f.login(f.offline(backup.id), UID_B);
  const bOpt = await f.option(backup.id);
  assert.equal(bOpt.label, "浏览器授权 · 备1 · 备用工作号");
  assert.doesNotMatch(JSON.stringify(await f.row()), /web-fixture|100000000000/);
  assert.deepEqual(await f.projection(), [["default", "plugin", 80], [backup.id, "official_api", null]]);
  assert.equal((await f.authorize(backup.id, { cookie: A })).lastError.code, "account_binding_mismatch");
  assert.equal((await f.authorize(backup.id, { cookie: B, uid: UID_A })).lastError.code, "account_binding_mismatch");
  assert.equal((await f.authorize(backup.id, { cookie: B })).status, "authorized");
  await f.refresh();
  assert.deepEqual(await f.projection(), [["default", "plugin", 80], [backup.id, "plugin", 55]]);
  assert.ok(f.fetched.includes(A) && f.fetched.includes(B));
  await f.cache.flush();
  await f.registry.close();
  await f.open(await f.makeCache());
  const count = f.fetched.length;
  assert.deepEqual(await f.projection(), [["default", "plugin", 80], [backup.id, "plugin", 55]]);
  assert.equal(f.fetched.length, count, "hydrating a cache must not touch the vendor");

  await f.login(f.offline(main.id), UID_A);  // same UID moved safely from live tree into its own vault
  await f.login(f.live, UID_B);
  await f.active(backup.id);
  assert.deepEqual(await f.projection(), [["default", "plugin", 80], [backup.id, "plugin", 55]]);
  f.failed.add(B);
  await f.refresh();
  assert.deepEqual(await f.projection(), [["default", "plugin", 80], [backup.id, "official_api", null]]);
});

test("Doubao: old legacy cache, stale option, switch during auth/refresh and unbind fail closed", { timeout: 20_000 }, async t => {
  const f = await specimen(t);
  await f.registry.credentials.set(ID, "session_cookie", A);
  const legacy = quotaSnapshot({ provider: ID, source: "plugin", region: "cn", accountScope: quotaScope("legacy") },
    { windows: [{ label: "Legacy", usedPercent: 11 }] });
  f.registry.storeQuota(ID, { snapshots: [{ ...legacy, engineId: "doubao" }], status: "ok", at: Date.now() });
  assert.deepEqual(await f.projection(), [["default", "official_api", null]]);
  assert.equal((await f.row()).snapshots.length, 0);
  assert.deepEqual(await f.registry.automaticQuotaTargets().then(ids => ids.filter(id => id === ID)), []);
  assert.equal((await f.authorize("default", async () => {
    await f.login(f.live, UID_C);
    return { cookie: A, uid: UID_A };
  })).lastError.code, "account_binding_changed");
  await f.login(f.live, UID_A);
  const staleOption = (await f.option("default")).id;
  await f.login(f.live, UID_C);
  await assert.rejects(f.registry.start(ID, "authorize", staleOption), /unavailable/);
  await f.login(f.live, UID_A);
  await f.authorize("default", { cookie: A, uid: UID_A });
  await f.refresh();
  assert.deepEqual(await f.projection(), [["default", "plugin", 80]]);
  f.beforeRead(async () => f.login(f.live, UID_C));
  await f.refresh();
  assert.deepEqual(await f.projection(), [["default", "official_api", null]]);
  assert.equal((await f.row()).snapshots.length, 0);
  await f.login(f.live, UID_A);
  Object.assign(f.store.settings.cliAccountProfiles.doubao[0],
    { defaultAccountUnbound: true, enabled: false, bindingEpoch: "new-epoch" });
  assert.deepEqual(await f.projection(), []);
  assert.equal((await f.row()).authorizationOptions.length, 0);
  Object.assign(f.store.settings.cliAccountProfiles.doubao[0], { defaultAccountUnbound: false, enabled: true });
  assert.deepEqual(await f.projection(), [["default", "official_api", null]]);
});