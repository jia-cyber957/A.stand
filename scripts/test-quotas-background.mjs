import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PluginRegistry } from "../src/core/plugins/registry.mjs";
import { ClientRegistry } from "../src/core/clients.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { runPlugin } from "../src/core/plugins/runner.mjs";
import { readPluginPackage } from "../src/core/plugins/storage.mjs";
import { QuotaCacheStore } from "../src/core/quotas/cache-store.mjs";
import { pluginQuotaProjection } from "../src/core/quotas/plugin-bridge.mjs";
import { officialQuotaTargets, QuotaRegistry } from "../src/core/quotas/registry.mjs";
import { MIN_AUTO_REFRESH_MS, SAFETY_REFRESH_MS, QuotaScheduler } from "../src/core/quotas/scheduler.mjs";
import { quotaScope, quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/unified.mjs";
import { renderSnapshotQuotaBars } from "../src/desktop-ui/modals/quota-bars.js";
import { fixtureSecret, manifest, temp, TIMEOUT, waitFor } from "./quota-test-helpers.mjs";

const workerScript = fileURLToPath(new URL("../dist/worker-host.mjs", import.meta.url));
const identity = (provider, profileId = "default", extra = {}) => ({ provider, profileId, region: "default",
  accountScope: quotaScope(`${provider}:${profileId}`), source: "official_cli", accountVerified: true, ...extra });
const queueStore = (...queue) => ({ getRoleConfig: (role) => ({ queue: role === "oracle" ? queue : [] }) });
const noPlugins = { automaticQuotaTargets: async () => [] };

test("cache v2 discards v1 readings and restores the credential fingerprint", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const target = identity("agy", "work", { credentialStamp: quotaScope("first stamp"), stableAccountIdentity: true });
  const now = Date.now();
  const snapshot = quotaSnapshot(target, { windows: [{ label: "Week", remainingPercent: 52 }] }, now);
  const cache = new QuotaCacheStore(root);
  await fs.writeFile(cache.file, JSON.stringify({ version: 1, entries: [{ snapshot, savedAt: now }] }));
  await cache.load();
  assert.equal(cache.entries.size, 0);
  cache.save(snapshot, now, { credentialStamp: target.credentialStamp });
  await cache.flush();
  const disk = JSON.parse(await fs.readFile(cache.file, "utf8"));
  assert.equal(disk.version, 2);
  assert.equal(disk.entries[0].credentialStamp, target.credentialStamp);
  const reopened = new QuotaCacheStore(root);
  await reopened.load();
  const registry = new QuotaRegistry({ cacheStore: reopened });
  try {
    assert.equal(registry.get(target).snapshot.stale, false);
    const changed = registry.get({ ...target, credentialStamp: quotaScope("new stamp") });
    assert.equal(changed.snapshot.stale, true);
    assert.equal(changed.snapshot.primaryPct, 52);
  } finally {
    await registry.close();
  }
});

test("same-path account switches and unknown identities cannot reuse persisted v2 readings", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const file = path.join(root, ".mmx", "config.json");
  await fs.mkdir(path.dirname(file));
  const target = async (oauth) => {
    await fs.writeFile(file, JSON.stringify({ oauth }));
    const [result] = await officialQuotaTargets(null, { HOME: root }, root, ({ provider }) => provider === "minimax");
    return result;
  };
  const capture = new QuotaCacheStore(root);
  const persisted = new QuotaRegistry({ cacheStore: capture });
  try {
    for (const credentials of [{ accountId: "first", accessToken: "old" }, { accessToken: "old-opaque" }]) {
      persisted.save(await target(credentials), { windows: [{ label: "Week", remainingPercent: 52 }] });
    }
  } finally {
    await persisted.close();
    await capture.flush();
  }

  const cache = new QuotaCacheStore(root);
  await cache.load();
  let mode = "error";
  const registry = new QuotaRegistry({ cacheStore: cache, timeoutMs: 75, providers: { minimax: { read: async ({ signal }) => {
    if (mode === "error") throw new Error("fixture failure");
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  } } } });
  try {
    const switched = await target({ accountId: "second", accessToken: "second-account" });
    assert.equal(cache.entries.size, 1, "two identities in the same slot must compact to one owner");
    assert.equal(registry.get(switched).snapshot, null);
    const failure = await registry.refresh(switched);
    assert.equal(failure.status, "error");
    assert.deepEqual(failure.windows, []);
    const unknown = await target({ accessToken: "new-opaque-credential" });
    assert.equal(registry.get(unknown).credentialChanged, true);
    assert.equal(registry.get(unknown).snapshot, null);
    mode = "timeout";
    const timedOut = await registry.refresh(unknown);
    assert.equal(timedOut.status, "timeout");
    assert.deepEqual(timedOut.windows, []);
    await cache.flush();
    const disk = JSON.parse(await fs.readFile(cache.file, "utf8"));
    const updated = disk.entries.find(({ credentialStamp }) => credentialStamp === unknown.credentialStamp);
    assert.equal(updated.snapshot.usageKnown, false);
    assert.equal(updated.snapshot.primaryPct, null);
    assert.deepEqual(updated.snapshot.windows, []);
  } finally {
    await registry.close();
    await cache.flush();
  }
});

test("the 20-minute safety pass rotates across all targets with bounded work and cleans up its timer", { timeout: 30_000 }, async () => {
  const rows = [
    identity("fresh"), identity("unverified", "default", { accountVerified: false }), identity("uninstalled"),
    identity("missing"), identity("stale"), identity("old"), ...Array.from({ length: 8 }, (_, i) => identity(`other-${i}`)),
  ];
  const started = [];
  let inFlight = 0;
  let peak = 0;
  const snapshots = new Map([["stale", { snapshot: { stale: true, windows: [] }, ageSec: 5 }],
    ["old", { snapshot: { stale: false, windows: [] }, ageSec: SAFETY_REFRESH_MS / 1000 }],
    ["fresh", { snapshot: { stale: false, windows: [] }, ageSec: 10 }]]);
  const scheduler = new QuotaScheduler({
    env: {}, settleMs: 20_000, store: queueStore({ engine: "fresh" }), plugins: noPlugins,
    targets: async (...args) => { assert.deepEqual(args, []); return rows; },
    installed: (target) => target.provider !== "uninstalled",
    quotas: {
      get: ({ provider }) => snapshots.get(provider) ?? { snapshot: null, ageSec: null },
      async refresh({ provider }, { explicit }) {
        assert.equal(explicit, false);
        started.push(provider);
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight--;
        snapshots.set(provider, { snapshot: { stale: false, windows: [] }, ageSec: 0 });
      },
    },
  });
  try {
    scheduler.start();
    const timer = scheduler.safetyTimer;
    assert.equal(timer.hasRef(), false);
    scheduler.start();
    assert.equal(scheduler.safetyTimer, timer);
    const pass = scheduler.runSafetyPass();
    assert.equal(scheduler.runSafetyPass(), pass);
    await pass;
    assert.deepEqual(started, ["missing", "stale", "old", "other-0", "other-1", "other-2", "other-3", "other-4"]);
    assert.equal(peak, 2);
    await scheduler.runSafetyPass();
    assert.deepEqual(started.slice(8), ["other-5", "other-6", "other-7"]);
    let fired = false;
    scheduler.runSafetyPass = () => { fired = true; };
    scheduler.close();
    assert.equal(timer._destroyed, true);
    assert.equal(fired, false);
  } finally {
    scheduler.close();
  }
});

test("GET /api/quotas only backfills verified misses and caps both request and global concurrency", { timeout: 30_000 }, async (t) => {
  const dataDir = await temp(t);
  const store = new RelayStore(dataDir);
  const paths = [path.join(dataDir, ".agy", "auth.json"), path.join(dataDir, ".grok", "auth.json")];
  for (const file of paths) {
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, "{}");
  }
  const plugins = new PluginRegistry(dataDir);
  const started = [];
  const unblock = [];
  const providers = Object.fromEntries(["codex", "agy", "grok", "amp", "copilot"].map((id) => [id, { read: () => {
    started.push(id);
    return new Promise((resolve) => unblock.push(() => resolve({ status: "not_subscribed" })));
  } }]));
  const env = { HOME: dataDir, CODEX_HOME: path.join(dataDir, "nonexistent"), AMP_API_KEY: "fixture", GH_TOKEN: "gho_fixture_only" };
  const quotas = new QuotaRegistry({ providers, context: { env } });
  const quotaScheduler = new QuotaScheduler({ store, quotas, plugins, env, installed: () => true });
  t.after(() => quotaScheduler.close());
  let server;
  try {
    server = await createDaemonHttpServer({ store, orchestrator: { quotaScheduler, subscribe: () => () => {} },
      clientRegistry: new ClientRegistry(store, dataDir), plugins, quotas, port: 0 });
    const get = async () => {
      const response = await fetch(`http://${server.host}:${server.port}/api/quotas`, {
        headers: { "X-Astand-UI-Token": server.uiToken }, signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 200);
      return (await response.json()).official;
    };
    const rows = await get();
    assert.equal(rows.find((row) => row.provider === "codex").accountVerified, false);
    assert.equal(rows.find((row) => row.provider === "agy").snapshot, null);
    assert.deepEqual(started, ["agy", "grok"]);
    await get();
    assert.deepEqual(started, ["agy", "grok", "amp"]);
    await get();
    assert.deepEqual(started, ["agy", "grok", "amp"]);
    unblock.shift()();
    await waitFor(() => quotas.active === 2, 1000);
    await get();
    assert.deepEqual(started, ["agy", "grok", "amp", "copilot"]);
  } finally {
    for (const release of unblock) release();
    if (server) await server.close();
    else await Promise.all([plugins.close(), quotas.close()]);
  }
});

test("WorkBuddy OAuth slots are configured internally and empty credentials restore as unauthenticated", { timeout: 30_000 }, async (t) => {
  const dataDir = await temp(t);
  const cacheStore = new QuotaCacheStore(dataDir);
  const registry = new PluginRegistry(dataDir, { cacheStore, workerScript,
    httpOptions: { request: async () => assert.fail("empty credentials must not make a plugin request") } });
  const directory = fileURLToPath(new URL("../plugins/workbuddy-quota/", import.meta.url));
  const id = "workbuddy-quota";
  try {
    await registry.install((await registry.preview(directory)).previewToken, true);
    await registry.setEnabled(id, true);
    assert.equal(await registry.start(id, "quota"), true);
    await registry.activity.get(id).task;
    let [row] = await registry.list();
    assert.equal(row.status, "unauthenticated");
    assert.equal(row.lastError.code, "credential_missing");
    assert.deepEqual(row.snapshots, []);
    await cacheStore.flush();
    const restartedCache = new QuotaCacheStore(dataDir);
    await restartedCache.load();
    const restarted = new PluginRegistry(dataDir, { cacheStore: restartedCache });
    try {
      [row] = await restarted.list();
      assert.equal(row.status, "unauthenticated");
      assert.equal(row.lastError?.code, "credential_missing");
      assert.deepEqual(row.snapshots, []);
      await restarted.credentials.set(id, "cn_oauth", JSON.stringify({ accessToken: fixtureSecret, uid: "u" }));
      [row] = await restarted.list();
      assert.deepEqual(row.configuredSlots, ["cn_oauth"]);
      assert.deepEqual(row.publicConfiguredSlots, []);
      assert.deepEqual(await restarted.automaticQuotaTargets(), [id]);
    } finally {
      await restarted.close();
    }
  } finally {
    await registry.close();
    await cacheStore.flush();
  }
});

test("all three reference plugin packages execute through the built standalone quota worker", TIMEOUT, async () => {
  assert.ok((await fs.stat(workerScript)).size > 0);
  const cases = [
    ["workbuddy-quota", ["codebuddy"], {
      global_oauth: JSON.stringify({ accessToken: fixtureSecret, uid: "fixture-user" }),
    }, { code: 0, data: { CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 20, CycleUsedCapacity: 5 }] } }],
    ["qoder-quota", ["qoder", "qoder-cn"], { global_token: fixtureSecret, cn_token: fixtureSecret },
      { displayMode: "qoder", qoderUsage: { userType: "pro", userQuota: { total: 20, used: 5 } } }],
    ["codearts-quota", ["codearts"], { sts: JSON.stringify({ accessKey: "fixture-access", secretKey: fixtureSecret,
      securityToken: "fixture-session", station: "international" }) }, { code: 0, data: {
      package: { package_name_en: "Pro" },
      metrics: [{ name: "usageTotalPackageCredit", package_credit_amount: 20, package_credit_remain: 15 }],
    } }],
  ];
  for (const [id, engines, slots, response] of cases) {
    const directory = fileURLToPath(new URL(`../plugins/${id}/`, import.meta.url));
    const bundle = await readPluginPackage(directory);
    const result = await runPlugin({ ...bundle, directory }, { workerScript, timeoutMs: 2000,
      // CodeArts declares a local-signing slot; the registry only passes this after the
      // special double confirmation reviewed this exact manifest.
      approvedSpecial: id === "codearts-quota",
      credentials: { get: async (_id, slot) => slots[slot] || null },
      httpOptions: { lookup: async () => [{ address: "8.8.8.8", family: 4 }],
        request: async () => ({ status: 200, body: JSON.stringify(response) }) },
    });
    assert.equal(result.status, "ok", `${id}: ${JSON.stringify(result.lastError)}`);
    const snapshots = pluginQuotaProjection(bundle.manifest, result);
    assert.deepEqual(snapshots.map(({ engineId }) => engineId), engines);
    for (const snapshot of snapshots) assert.equal(snapshot.windows[0]?.remainingPercent, 75, id);
  }
});

test("shared disk cache restores official and plugin readings offline and excludes credentials", TIMEOUT, async (t) => {
  const root = await temp(t);
  const source = path.join(root, "source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify(manifest));
  await fs.writeFile(path.join(source, "index.mjs"), `export async function quota(host) {
    const secret = await host.credentials.get("plain");
    return { engineId: "fixture-engine", profileId: "work", accountLabel: "团队账号",
      plan: secret, headers: { Authorization: secret }, windows: [{ label: secret, usedPercent: 20 }] };
  }`);
  const cache = new QuotaCacheStore(root);
  const official = new QuotaRegistry({ cacheStore: cache });
  const plugins = new PluginRegistry(root, { cacheStore: cache, workerScript, timeoutMs: 2500 });
  const target = identity("agy", "work");
  try {
    official.save(target, { account: fixtureSecret, plan: "Bearer " + fixtureSecret,
      headers: { authorization: fixtureSecret }, windows: [{ label: "Week", usedPercent: 60 }] });
    await plugins.install((await plugins.preview(source)).previewToken, true);
    await plugins.setEnabled(manifest.id, true);
    assert.deepEqual(await plugins.automaticQuotaTargets(), []);
    await plugins.configure(manifest.id, "plain", { value: fixtureSecret });
    assert.deepEqual(await plugins.automaticQuotaTargets(), [manifest.id]);
    await plugins.refreshQuota(manifest.id);
    await cache.flush();
    const disk = await fs.readFile(path.join(root, "quota-cache.json"), "utf8");
    assert.ok(!disk.includes(fixtureSecret));
    assert.doesNotMatch(disk, /authorization|headers/i);
    assert.equal(JSON.parse(disk).entries.length, 2);
    assert.ok(!(await fs.readdir(root)).some((name) => name.endsWith(".tmp")));
  } finally {
    await Promise.all([official.close(), plugins.close()]);
    await cache.flush();
  }

  const reloaded = new QuotaCacheStore(root);
  await reloaded.load();
  const offline = () => assert.fail("restoring quota must not run a probe");
  const restored = new QuotaRegistry({ cacheStore: reloaded, run: offline, fetcher: offline });
  const restoredPlugins = new PluginRegistry(root, { cacheStore: reloaded, run: offline });
  try {
    const row = restored.get(target);
    assert.equal(row.snapshot.windows[0].remainingPercent, 40);
    assert.equal(restored.get({ ...target, accountScope: quotaScope("different") }).snapshot, null);
    const [plugin] = await restoredPlugins.list();
    assert.equal(plugin.snapshots[0].windows[0].remainingPercent, 80);
    const hidden=unifiedQuotaItems([row],[plugin],queueStore({engine:"fixture-engine"}))[1];
    assert.equal(hidden.inQueue,false,"idle account must not appear in queue");
    const [officialItem, pluginItem]=unifiedQuotaItems([row],[plugin],queueStore({engine:"fixture-engine",accountProfileId:"work"}));
    assert.deepEqual(Object.keys(officialItem), Object.keys(pluginItem));
    assert.deepEqual([pluginItem.engineId, pluginItem.profileId, pluginItem.accountLabel, pluginItem.inQueue,
      pluginItem.source, pluginItem.advisoryOnly, pluginItem.pluginId],
    ["fixture-engine", "work", "团队账号", true, "plugin", true, manifest.id]);
    await restoredPlugins.configure(manifest.id, "plain", { value: "new-credential" });
    assert.deepEqual((await restoredPlugins.list())[0].snapshots, []);
    await reloaded.flush();
    assert.ok(!JSON.parse(await fs.readFile(reloaded.file, "utf8")).entries.some(({ snapshot }) => snapshot.source === "plugin"));
  } finally {
    await Promise.all([restored.close(), restoredPlugins.close()]);
    await reloaded.flush();
  }
});

test("scheduled startup runs the queue and plugins at two-wide priority, then eligible official targets one at a time", TIMEOUT, async () => {
  const targets = [identity("extra-a"), identity("queued"), identity("extra-b"),
    identity("unlogged", "default", { accountVerified: false }), identity("uninstalled")];
  const started = [];
  const active = new Map();
  const hold = (key) => new Promise((release) => { started.push(key); active.set(key, () => { active.delete(key); release(); }); });
  const empty = { snapshots: [], refreshing: false };
  const scheduler = new QuotaScheduler({ env: {}, store: queueStore({ engine: "queued" }), targets: async () => targets,
    installed: (target) => target.provider !== "uninstalled", quotas: { get: () => ({}), refresh: ({ provider }) => hold(provider) },
    plugins: { automaticQuotaTargets: async () => ["plugin"], quotaState: () => empty, refreshQuota: hold },
  });
  const done = scheduler.refreshStartup();
  try {
    await waitFor(() => started.length === 2, 1000);
    assert.deepEqual(started, ["queued", "plugin"]);
    active.get("queued")();
    assert.equal(active.has("extra-a"), false);
    active.get("plugin")();
    await waitFor(() => active.has("extra-a"), 1000);
    assert.equal(active.has("extra-b"), false);
    active.get("extra-a")();
    await waitFor(() => active.has("extra-b"), 1000);
    active.get("extra-b")();
    await done;
    assert.deepEqual(started, ["queued", "plugin", "extra-a", "extra-b"]);
    assert.equal(scheduler.refreshStartup(), done);
  } finally {
    scheduler.close();
    for (const release of active.values()) release();
    await done;
  }
});

test("automatic cooldown, a single post-reset bypass, and explicit profile-scoped refresh", TIMEOUT, async () => {
  let now = 1_900_000_000_000;
  const first = identity("agy");
  const second = identity("agy", "second");
  const calls = [];
  const registry = new QuotaRegistry({ now: () => now, providers: { agy: { read: async ({ profileId }) => {
    calls.push(profileId);
    return { status: "timeout", windows: [{ label: "Partial", usedPercent: 99 }] };
  } } } });
  const scheduler = new QuotaScheduler({ env: {}, store: queueStore(), quotas: registry, plugins: noPlugins,
    now: () => now, installed: () => true, targets: async (include) => [first, second].filter(include || (() => true)),
  });
  const started = now;
  try {
    registry.save(first, { windows: [{ label: "Usable", usedPercent: 60, resetsAt: now + 1000 }] });
    registry.save(second, { windows: [{ label: "Second", usedPercent: 25 }] });
    await scheduler.refreshStartup();
    assert.deepEqual(calls, []);
    now += 1000;
    const task = scheduler.officialTask(first);
    await scheduler.run(task, MIN_AUTO_REFRESH_MS);
    await scheduler.run(task, MIN_AUTO_REFRESH_MS);
    const fallback = registry.get(first).snapshot;
    assert.deepEqual(calls, ["default"]);
    assert.equal(fallback.lastRefreshError, "timeout");
    assert.equal(fallback.stale, true);
    assert.equal(fallback.observedAt, new Date(started).toISOString());
    assert.deepEqual(fallback.windows.map(({ label, usedPercent }) => [label, usedPercent]), [["Usable", 60]]);
    // D8: a finished job no longer blind-refreshes; only an explicit install/login/429/zero
    // trigger refreshes that one account, and a duplicate trigger stays single-flighted.
    scheduler.postJob({ engine: "agy" }, "second");
    await scheduler.serial;
    assert.deepEqual(calls, ["default"]);
    await scheduler.onInstalledOrLoggedIn({ engine: "agy" }, "second");
    await scheduler.onRateLimited({ engine: "agy" }, "second");
    // Background triggers share the failure cooldown, even across different reasons.
    assert.deepEqual(calls, ["default", "second"]);
    now += 60_000;
    await scheduler.onRateLimited({ engine: "agy" }, "second");
    assert.deepEqual(calls, ["default", "second", "second"]);
    await registry.refresh(first, { force: true });
    assert.deepEqual(calls, ["default", "second", "second", "default"]);
  } finally {
    scheduler.close();
    await registry.close();
  }
});

test("the auto-refresh option and the offline environment switch disable every background entry point", TIMEOUT, async () => {
  for (const options of [{ autoRefresh: false, env: {} }, { env: { ASTAND_DISABLE_AUTO_QUOTA: "1" } }]) {
    const fail = () => assert.fail("disabled refresh must not discover targets");
    const scheduler = new QuotaScheduler({ ...options, store: {}, targets: fail,
      plugins: { automaticQuotaTargets: fail } });
    try {
      scheduler.start();
      scheduler.postJob({ engine: "agy" });
      await scheduler.refreshStartup();
      await scheduler.serial;
      assert.equal(scheduler.startTimer, undefined);
    } finally { scheduler.close(); }
  }
});

test("quota cards show refresh activity and retain usable bars after a timeout", TIMEOUT, () => {
  const loading = renderSnapshotQuotaBars(null, { refreshing: true });
  assert.match(loading, /刷新中…/);
  assert.doesNotMatch(loading, /暂未读取到额度/);
  const cached = renderSnapshotQuotaBars({ status: "timeout", lastRefreshError: "timeout", stale: true, source: "plugin",
    windows: [{ label: "Weekly", remainingPercent: 40 }] });
  assert.match(cached, /role="progressbar"[^>]*aria-valuenow="40"/);
  assert.match(cached, /上次刷新超时，暂显示缓存/);
  assert.match(cached, /插件/);
});

test("the bundled daemon stays cold, emits quota SSE on plugin enable and serves the cache offline", { timeout: 15_000 }, async (t) => {
  const root = await temp(t);
  const source = path.join(root, "source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "plugin.json"), JSON.stringify({ ...manifest, credentials: [] }));
  await fs.writeFile(path.join(source, "index.mjs"), `export function quota() {
    return { engineId: "fixture-engine", windows: [{ label: "Weekly", remainingPercent: 77 }] };
  }`);
  const registry = new PluginRegistry(root);
  try {
    await registry.install((await registry.preview(source)).previewToken, true);
    await registry.setEnabled(manifest.id, true);
  } finally { await registry.close(); }

  const daemon = fileURLToPath(new URL("../dist/daemon.mjs", import.meta.url));
  const home = path.join(root, "home");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(systemroot|windir|lang|tz)$/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, CODEX_HOME: home,
    PATH: path.dirname(process.execPath), ASTAND_DESKTOP_SUPERVISED: "1" });

  async function withDaemon(off, run) {
    const child = spawn(process.execPath, [daemon, "--port", "0", "--data-dir", root, "--print-ready"], {
      env: { ...env, ASTAND_DISABLE_AUTO_QUOTA: off ? "1" : "0" }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const exited = once(child, "exit");
    exited.catch(() => {});
    const lines = createInterface(child.stdout);
    const stop = AbortSignal.timeout(5500);
    try {
      const [line] = await once(lines, "line", { signal: stop });
      assert.match(line, /^ASTAND_DAEMON_READY /);
      const { port, uiToken } = JSON.parse(line.slice("ASTAND_DAEMON_READY ".length));
      const origin = `http://127.0.0.1:${port}`;
      const headers = { "X-Astand-UI-Token": uiToken };
      await run(origin, headers);
      if (off) {
        const timeout = once(AbortSignal.timeout(3000), "abort").then(() => assert.fail("quit did not stop the daemon"));
        assert.deepEqual(await Promise.race([exited, timeout]), [0, null]);
      }
    } finally {
      lines.close();
      child.stdin.end();
      const kill = setTimeout(() => child.kill(), 2500);
      try { assert.deepEqual(await exited, [0, null]); } finally { clearTimeout(kill); }
    }
  }

  const pluginItem = async (origin, headers) => {
    const response = await fetch(`${origin}/api/quotas`, { headers, signal: AbortSignal.timeout(1500) });
    assert.equal(response.status, 200);
    const data = await response.json();
    return data.items.find((item) => item.pluginId === manifest.id);
  };

  await withDaemon(false, async (origin, headers) => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5500)]);
    const response = await fetch(`${origin}/api/events`, { headers, signal });
    try {
      assert.equal(response.status, 200);
      const tray = await fetch(origin + "/api/tray-summary", { headers, signal });
      assert.equal(tray.status, 200);
      assert.ok(!(await tray.json()).quotaItems.some(item => item.pluginId === manifest.id));
      const cold = await pluginItem(origin, headers);
      assert.equal(cold.refreshing, false);
      assert.deepEqual(cold.windows, [], "cold reads must not trigger an enabled plugin");
      const toggle = async enabled => {
        const response = await fetch(origin + "/api/plugins/" + manifest.id + "/enable", {
          method: "POST", headers: { ...headers, "Content-Type": "application/json" },
          signal, body: JSON.stringify({ enabled }),
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).ok, true);
      };
      await toggle(false);
      assert.equal(await pluginItem(origin, headers), undefined);
      await toggle(true);
      let events = "";
      for await (const chunk of response.body) {
        events += Buffer.from(chunk).toString("utf8");
        if (!events.includes("event: quotas_updated\n")) continue;
        if ((await pluginItem(origin, headers)).windows[0]?.remainingPercent === 77) break;
      }
      assert.match(events, /event: quotas_updated/);
      const activated = await pluginItem(origin, headers);
      assert.equal(activated.engineId, "fixture-engine");
      assert.equal(activated.windows[0].remainingPercent, 77);
    } finally { controller.abort(); }
  });
  await withDaemon(true, async (origin, headers) => {
    const item = await pluginItem(origin, headers);
    assert.equal(item.refreshing, false);
    assert.equal(item.windows[0].remainingPercent, 77);
    const requestQuit = (headers) => fetch(`${origin}/api/quit`, { method: "POST", headers, signal: AbortSignal.timeout(1500) });
    const denied = await requestQuit();
    assert.equal(denied.status, 401);
    await denied.text();
    const quit = await requestQuit(headers);
    assert.equal(quit.status, 200);
    assert.deepEqual(await quit.json(), { ok: true });
  });
});
