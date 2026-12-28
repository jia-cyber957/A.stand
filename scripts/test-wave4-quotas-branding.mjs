import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ClientRegistry, cleanClientBrandIcon, cleanClientBrandName, cleanClientIconPath } from "../src/core/clients.mjs";
import { readClientRegistration } from "../src/daemon/mcp-sessions.mjs";
import { QuotaRegistry, isOfficialQuotaInstalled, officialQuotaTargets, parseQuotaJson } from "../src/core/quotas/registry.mjs";
import { extractDoubaoCookie, listDoubaoAccounts, parseDoubaoQuota, readDoubaoQuota } from "../src/core/quotas/providers/doubao.mjs";
import { parseMiniMaxUsage, readMiniMaxQuota, resolveMiniMaxCredential } from "../src/core/quotas/providers/minimax.mjs";
import { quotaAccountLabel, quotaScope, quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { SAFETY_REFRESH_MS, QuotaScheduler } from "../src/core/quotas/scheduler.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/unified.mjs";
import { quota as qoderQuota } from "../plugins/qoder-quota/index.mjs";
import { quota as workBuddyQuota } from "../plugins/workbuddy-quota/index.mjs";
import { RelayStore } from "../src/core/store.mjs";

const TIMEOUT = 20_000;
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-wave4-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const json = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const readJson = async (file) => {
  try { return JSON.parse(await fs.promises.readFile(file, "utf8")); } catch { return null; }
};
const identity = (provider, profileId = "default", extra = {}) => ({ provider, profileId, region: "default",
  accountScope: quotaScope(`${provider}:${profileId}`), source: "official_cli", accountVerified: true, ...extra });
const queueStore = (...queue) => ({ getRoleConfig: (role) => ({ queue: role === "oracle" ? queue : [] }) });
const noPlugins = { automaticQuotaTargets: async () => [] };

test("MiniMax resolves mmx and mcode credentials per account and never hides a live record", TIMEOUT, async (t) => {
  const home = temp(t);
  const config = path.join(home, ".mmx", "config.json");
  const auth = path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public", "auth.json");
  json(config, { oauth: { access_token: "expired-mmx", refresh_token: "", expires_at: "2020-01-01T00:00:00Z" }, region: "cn" });
  const readJsonSafe = readJson;
  json(auth, { records: { "mcode.cn": { accessToken: "live-mcode", expiresAtMs: Date.now() + 60_000 } } });
  const resolved = await resolveMiniMaxCredential({ home, env: {}, readJson: readJsonSafe });
  assert.equal(resolved.source, "mcode");
  assert.equal(resolved.apiRegion, "cn");
  assert.equal(resolved.token, "live-mcode");

  // A refreshable mmx session is preferred because the CLI can rotate it.
  json(config, { oauth: { access_token: "mmx", refresh_token: "refresh", expires_at: "2020-01-01T00:00:00Z" }, region: "en" });
  const refreshed = await resolveMiniMaxCredential({ home, env: {}, readJson });
  assert.equal(refreshed.source, "mmx");
  assert.equal(refreshed.apiRegion, "en");

  // A structured "login fail" from the token plan endpoint is a rejected/expired session,
  // never the same state as "this account was never configured".
  assert.deepEqual(parseMiniMaxUsage({ base_resp: { status_msg: "login fail: Please carry the API secret key" } }),
    { status: "unauthenticated", error: "mmx_token_expired" });
});

test("MiniMax quota falls back to a live mcode token when the mmx CLI is unavailable", TIMEOUT, async (t) => {
  const home = temp(t);
  json(path.join(home, ".minimax", "auth", "prod", "en", "mcode-public", "auth.json"), {
    records: { "mcode.en": { accessToken: "mcode-fixture", expiresAtMs: Date.now() + 60_000 } },
  });
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    run: async () => { throw Object.assign(new Error("missing"), { quotaCode: "unavailable" }); },
    fetchJson: async (url, { headers }) => {
      // MiniMax Code 的 OAuth 会话（client `mcode-public`）只能读 Open Platform 的 coding plan
      // 端点；旧的 `api.minimax.io/v1/token_plan/remains` 只认 `mmx` 会话，拿 mcode token 去问它
      // 只会拿到 `base_resp 1004 / login fail: Please carry the API secret key`。
      assert.equal(url, "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode");
      assert.equal(headers.Authorization, "Bearer mcode-fixture");
      return { response: { status: 200, ok: true }, json: { model_remains: [
        { model_name: "MiniMax", current_interval_remaining_percent: 77 },
      ] } };
    },
  });
  assert.equal(snapshot.windows[0].remainingPercent, 77);
});

test("Doubao enumerates uid directories, keeps only sign-in cookies and parses the allowance", TIMEOUT, async (t) => {
  const root = temp(t);
  json(path.join(root, "account"), { format: 1, user_id: "999" });
  const storage = {
    values: {
      nested: JSON.stringify({ cookies: [{ name: "sessionid", value: "fixture-session" },
        { name: "unrelated", value: "drop-me" }] }),
      other: "sid_tt=fixture-sid; theme=dark",
    },
  };
  json(path.join(root, "999", "db_storage.json"), storage);
  json(path.join(root, "111", "db_storage.json"), { values: { x: "ttwid=second" } });
  fs.mkdirSync(path.join(root, "local-tools"), { recursive: true });
  const accounts = await listDoubaoAccounts({ root, readJson: async (file) => JSON.parse(await fs.promises.readFile(file, "utf8")) });
  assert.deepEqual(accounts.map(({ uid }) => uid).sort(), ["111", "999", "local-tools"].filter((uid) => uid !== "local-tools"));
  const primary = accounts.find(({ uid }) => uid === "999");
  assert.match(primary.cookie, /sessionid=fixture-session/);
  assert.match(primary.cookie, /sid_tt=fixture-sid/);
  assert.doesNotMatch(primary.cookie, /unrelated|theme|drop-me/);
  assert.equal(extractDoubaoCookie({ cookie: "sessionid=one; other=no" }), "sessionid=one");

  const parsed = parseDoubaoQuota({ code: 0, data: {
    current_subscription: { display: { short_name: "Pro" } },
    window_limit_section: { window_limit_groups: [
      { window_limits: [{ used_percent: 25, start_time: 1, end_time: 2, used_amount: 3, total_amount: 12 }] },
      { feature_group_name: "Agent", window_limits: [{ used_percent: 0, start_time: 0, end_time: 0 }] },
    ] },
    incentive_quota_section: { window_limit_groups: [{ window_limits: [{ used_percent: 50, start_time: 0, end_time: 0 }] }] },
  } });
  assert.equal(parsed.plan, "Pro");
  assert.deepEqual(parsed.windows.map(({ label }) => label), ["5 小时", "Agent", "额度"]);
  assert.equal(parsed.windows[0].used, 3);
  assert.equal(parsed.windows[0].limit, 12);
  assert.equal(parsed.windows[2].usedPercent, 50);
  assert.deepEqual(parseDoubaoQuota({ code: 710012001 }), { status: "unauthenticated" });

  const read = await readDoubaoQuota({
    root, readJson: async (file) => JSON.parse(await fs.promises.readFile(file, "utf8")),
    fetchJson: async (url, options) => {
      assert.equal(url, "https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/");
      assert.equal(options.method, "POST");
      assert.equal(options.headers.Cookie, primary.cookie);
      assert.deepEqual(JSON.parse(options.body), { product_line: "membership" });
      return { response: { status: 200, ok: true }, json: { code: 0, data: {
        window_limit_section: { window_limit_groups: [{ window_limits: [{ used_percent: 10 }] }] },
      } } };
    },
  });
  assert.equal(read.windows[0].usedPercent, 10);
  assert.doesNotMatch(JSON.stringify(read), /fixture-session|fixture-sid/);
  assert.deepEqual(await readDoubaoQuota({ root: path.join(root, "empty"), readJson: async () => null,
    fetchJson: async () => assert.fail("no cookie must not hit the network") }),
  { status: "unauthenticated", error: "not_configured" });
});

test("official targets downlink positional 主/备1/备2 account labels", TIMEOUT, async (t) => {
  const home = temp(t);
  const store = { dataDir: home, settings: { cliAccountProfiles: {
    minimax: [{ id: "default", label: "Main" }, { id: "backup-1", label: "Backup one" },
      { id: "backup-2", label: "Backup two" }],
  } }, getChannelById: () => null };
  const targets = await officialQuotaTargets(store, { HOME: home }, home, ({ provider }) => provider === "minimax");
  assert.deepEqual(targets.map(({ profileId, accountLabel }) => [profileId, accountLabel]),
    [["default", "主"], ["backup-1", "备1"], ["backup-2", "备2"]]);
  assert.equal(quotaAccountLabel([{ id: "x" }], "x"), "主");
  assert.equal(quotaAccountLabel([{ id: "x" }, { id: "y" }], "y"), "备1");
  assert.equal(quotaAccountLabel([], "default"), "主");
  assert.equal(quotaAccountLabel([{ id: "x" }], "channel", "", { channelId: "channel" }), "主");

  const rows = targets.map((target) => ({ ...target, snapshot: quotaSnapshot(target, { windows: [{ label: "Week", remainingPercent: 40 }] }) }));
  const items = unifiedQuotaItems(rows, [], queueStore());
  assert.deepEqual(items.map(({ accountLabel }) => accountLabel), ["主", "备1", "备2"]);
  const missing = unifiedQuotaItems([{ ...identity("minimax"), accountVerified: false }], [], queueStore());
  assert.equal(missing[0].status, "unauthenticated");
});

test("a content change invalidates the quota credential stamp even with the same mtime", TIMEOUT, async (t) => {
  const home = temp(t);
  const config = path.join(home, ".mmx", "config.json");
  json(config, { oauth: { accessToken: "first-token", expires_at: "2099-01-01T00:00:00Z" }, region: "cn" });
  const before = (await officialQuotaTargets(null, { HOME: home }, home, ({ provider }) => provider === "minimax"))[0];
  const stat = fs.statSync(config);
  fs.writeFileSync(config, JSON.stringify({ oauth: { accessToken: "other-token", expires_at: "2099-01-01T00:00:00Z" }, region: "cn" }));
  fs.utimesSync(config, stat.atime, stat.mtime);
  const after = (await officialQuotaTargets(null, { HOME: home }, home, ({ provider }) => provider === "minimax"))[0];
  assert.equal(after.accountScope, before.accountScope);
  assert.notEqual(after.credentialStamp, before.credentialStamp);
});

test("the 20-minute safety floor stays cold until activation and dispatches once per wall-clock window", TIMEOUT, async (t) => {
  let now = 1_900_000_000_000;
  const calls = [];
  const target = identity("agy");
  const quotas = new QuotaRegistry({
    now: () => now, ttlMs: SAFETY_REFRESH_MS,
    providers: { agy: { read: async () => {
      calls.push(now);
      return { windows: [{ label: "5h", remainingPercent: 82 - calls.length }] };
    } } },
  });
  const scheduler = new QuotaScheduler({
    env: {}, now: () => now, store: queueStore(), plugins: noPlugins, installed: () => true,
    targets: async (include = () => true) => [target].filter(include), quotas,
  });
  t.after(async () => { scheduler.close(); await quotas.close(); });
  scheduler.start();
  assert.equal(await scheduler.ensureSafetyRefresh(), null);
  now += SAFETY_REFRESH_MS;
  assert.equal(await scheduler.ensureSafetyRefresh(), null);
  assert.deepEqual(calls, [], "a missed interval cannot start idle probes");
  // The real registry records one login event. A missed tick must not re-read fresh data.
  assert.equal(await scheduler.onInstalledOrLoggedIn({ engine: "agy" }), "agy");
  const loginAt = now;
  assert.deepEqual(calls, [loginAt]);
  assert.equal(quotas.get(target).snapshot.primaryPct, 81);
  await scheduler.ensureSafetyRefresh();
  assert.deepEqual(calls, [loginAt]);
  now += SAFETY_REFRESH_MS - 1;
  assert.equal(await scheduler.ensureSafetyRefresh(), null);
  assert.deepEqual(calls, [loginAt]);
  now += 1;
  await Promise.all([scheduler.ensureSafetyRefresh(), scheduler.ensureSafetyRefresh()]);
  assert.equal(await scheduler.ensureSafetyRefresh(), null);
  assert.deepEqual(calls, [loginAt, loginAt + SAFETY_REFRESH_MS]);
  assert.equal(quotas.get(target).snapshot.primaryPct, 80);
});

test("enabling a plugin opens its quota lane immediately while disabled plugins stay closed", TIMEOUT, async (t) => {
  const calls = [];
  const plugins = {
    automaticQuotaTargets: async () => ["enabled-plugin"],
    quotaState: () => ({ snapshots: [], refreshing: false, savedAt: null, credentialChanged: false }),
    refreshQuota: async (id) => { calls.push(id); },
  };
  const scheduler = new QuotaScheduler({ env: {}, store: queueStore(), plugins, quotas: { get: () => ({}) },
    installed: () => true, targets: async () => [] });
  t.after(() => scheduler.close());
  assert.equal(await scheduler.onPluginEnabled("disabled-plugin"), null);
  assert.deepEqual(calls, []);
  assert.equal(await scheduler.onPluginEnabled("enabled-plugin"), "enabled-plugin");
  assert.deepEqual(calls, ["enabled-plugin"]);
});

test("WorkBuddy falls back to its CN summary host and Qoder tries both global hosts", TIMEOUT, async () => {
  const workbuddyHosts = [];
  const workbuddy = await workBuddyQuota({
    credentials: { has: async (slot) => slot === "cn_oauth" },
    http: { fetch: async (url) => {
      workbuddyHosts.push(new URL(url).hostname);
      if (new URL(url).hostname === "www.workbuddy.cn") return { status: 503, ok: false, json: async () => null };
      return { status: 200, ok: true, json: async () => ({ code: 0, data: {
        CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 20, CycleUsedCapacity: 5 }],
      } }) };
    } },
  });
  assert.deepEqual(workbuddyHosts, ["www.workbuddy.cn", "copilot.tencent.com"]);
  assert.equal(workbuddy.snapshots[0].windows[0].used, 5);

  const qoderHosts = [];
  const qoder = await qoderQuota({
    credentials: { has: async (slot) => slot === "global_token" },
    http: { fetch: async (url) => {
      qoderHosts.push(new URL(url).hostname);
      if (new URL(url).hostname === "openapi.qoder.com") return { status: 401, ok: false, json: async () => ({}) };
      return { status: 200, ok: true, json: async () => ({ displayMode: "qoder",
        qoderUsage: { userType: "pro", userQuota: { total: 20, used: 5 } } }) };
    } },
  });
  assert.deepEqual(qoderHosts, ["openapi.qoder.com", "openapi.qoder.sh"]);
  assert.equal(qoder.snapshots[0].windows[0].used, 5);
});

test("upstream self-registration persists bounded brand metadata and only exposes hasClientIcon", TIMEOUT, async (t) => {
  const root = temp(t);
  const icon = path.join(root, "brand.png");
  fs.writeFileSync(icon, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));
  const registry = new ClientRegistry(new RelayStore(root), root);
  const created = registry.create({ label: "Own slot" });
  const updated = registry.recordHandshake(created.client.id, {
    name: "Cursor", version: "1.2.3", transport: "http",
    clientName: "Acme Cursor", clientIcon: "cursor", clientIconPath: icon,
  });
  assert.deepEqual([updated.clientName, updated.clientIcon, updated.hasClientIcon, updated.iconKey],
    ["Acme Cursor", "cursor", true, "cursor"]);
  assert.equal(updated.label, "Cursor");
  // #32: the host keeps the absolute path; /api/state only carries the availability boolean.
  assert.equal("clientIconPath" in updated, false);
  const reloaded = new ClientRegistry(new RelayStore(root), root).listPublic()[0];
  assert.deepEqual([reloaded.clientName, reloaded.clientIcon, reloaded.hasClientIcon],
    ["Acme Cursor", "cursor", true]);
  assert.equal("clientIconPath" in reloaded, false);
  assert.doesNotMatch(JSON.stringify(reloaded), /PNG/);
  assert.equal(JSON.stringify(reloaded).includes(path.resolve(icon)), false,
    "public state must never leak the registered absolute icon path");

  // Invalid reports never overwrite the validated values and never expose a file's contents.
  const rejected = registry.recordHandshake(created.client.id, {
    clientName: "x".repeat(500), clientIcon: "https://evil.example/icon.png",
    clientIconPath: path.join(root, "..", "secret.png"),
  });
  assert.deepEqual([rejected.clientName, rejected.clientIcon, rejected.hasClientIcon],
    ["Acme Cursor", "cursor", true]);
  assert.equal("clientIconPath" in rejected, false);
  assert.equal(cleanClientBrandName("a\u0000b"), "a b");
  assert.equal(cleanClientBrandIcon("javascript:alert(1)"), "");
  assert.equal(cleanClientIconPath(path.join(root, "missing.png")), "");
  assert.equal(cleanClientIconPath("relative/brand.png"), "");
  assert.equal(cleanClientIconPath(path.join(root, "brand.txt")), "");
});

test("initialize self-registration reads clientInfo, _meta and registration aliases", TIMEOUT, () => {
  assert.deepEqual(readClientRegistration({
    clientInfo: { name: "Cursor", clientName: "Acme", clientIcon: "cursor" },
    clientIconPath: "/tmp/one.png",
  }), { clientName: "Acme", clientIcon: "cursor", clientIconPath: "/tmp/one.png", wakeMode: "" });
  assert.deepEqual(readClientRegistration({
    clientInfo: { name: "Fallback" }, _meta: { clientName: "Meta brand", clientIcon: "meta" },
    registration: { clientIconPath: "/tmp/two.png" },
  }), { clientName: "Meta brand", clientIcon: "meta", clientIconPath: "/tmp/two.png", wakeMode: "" });
  assert.deepEqual(readClientRegistration({ clientInfo: { clientName: 42, clientIcon: "" } }),
    { clientName: "", clientIcon: "", clientIconPath: "", wakeMode: "" });
});
