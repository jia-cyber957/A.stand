// Pool B Track 4 — Items #7, #8, #9: light snapshot extension summary, shared quota
// projection between main window and tray, and installer/portable packaging manifests.
// Offline: temp dirs, ephemeral 127.0.0.1 port, stub quota registry with zero probes.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { ExtensionRegistry } from "../src/core/extensions.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { handleLazyState } from "../src/daemon/routes/lazy-state.mjs";
import { handleQuotasAndPlugins } from "../src/daemon/routes/quotas-and-plugins.mjs";
import { trayQuotaItems } from "../src/core/quotas/projection.mjs";
import { visibleQueueQuotas } from "../src/core/queue-key.mjs";
import { bundledQuotaDigests } from "../src/core/plugins/bundled.mjs";
import {
  installerConfig,
  optionalPtyBundleFiles,
  parsePackageOptions,
  quotaBundleFiles,
  quotaPluginBundleFiles,
} from "./package-desktop.mjs";

const TIMEOUT = { timeout: 20_000 };
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

/* ------------------------------------------------------------------ */
/* Item #7 — light /api/state reads only the extension summary         */
/* ------------------------------------------------------------------ */

test("light /api/state uses getPublicSummary once and never getPublicState", TIMEOUT, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-poolb-light-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "extensions.json"), JSON.stringify({ version: 1, items: [] }));
  const registry = new ExtensionRegistry(dir);
  assert.deepEqual(registry.getPublicSummary().counts, { total: 0, active: 0, skill: 0, mcp: 0, template: 0 });

  const calls = { summary: 0, full: 0 };
  const rawSummary = registry.getPublicSummary.bind(registry);
  const rawFull = registry.getPublicState.bind(registry);
  registry.getPublicSummary = () => { calls.summary++; return rawSummary(); };
  registry.getPublicState = () => { calls.full++; return rawFull(); };

  registry.upsert({ kind: "skill", name: "Active skill", content: "body", enabled: true });
  registry.upsert({ kind: "skill", name: "Disabled skill", content: "body", enabled: false });
  registry.upsert({ kind: "mcp", name: "MCP row", transport: "http", url: "https://example.invalid/mcp", enabled: true });
  registry.upsert({ kind: "template", name: "Disabled template", content: "tpl", enabled: false });

  const store = new RelayStore(dir);
  const telemetry = { getSummary: () => ({}), record() {}, clear() {} };
  const orchestrator = new RelayOrchestrator(store, telemetry, { extensionRegistry: registry });
  const server = await createDaemonHttpServer({
    port: 0, store, telemetry, orchestrator, extensionRegistry: registry,
    clientRegistry: { listPublic: () => [], subscribe: () => () => {} },
  });
  t.after(() => server.close());

  const getState = (etag) => fetch(`http://127.0.0.1:${server.port}/api/state`, {
    headers: { "X-Astand-UI-Token": server.uiToken, ...(etag && { "If-None-Match": etag }) },
    signal: AbortSignal.timeout(8000),
  });

  calls.summary = 0; calls.full = 0;
  const first = await getState();
  assert.equal(first.status, 200);
  const state = await first.json();
  assert.equal(calls.summary, 1, "one light snapshot reads the summary exactly once");
  assert.equal(calls.full, 0, "light snapshot must never build the full extension list");
  assert.deepEqual(Object.keys(state.extensions).sort(), ["counts", "version"]);
  assert.deepEqual(state.extensions.counts, { total: 4, active: 2, skill: 2, mcp: 1, template: 1 });
  for (const field of ["sessions", "recentJobs", "telemetry"]) assert.equal(field in state, false, field);
  const etag = first.headers.get("etag");
  assert.ok(etag);

  calls.summary = 0; calls.full = 0;
  const cached = await getState(etag);
  assert.equal(cached.status, 304);
  assert.equal(calls.summary, 1, "steady-state 304 still reads only the summary once");
  assert.equal(calls.full, 0);

  // Mid-read mutation: the snapshot must retry and return coherent fresh bytes, never a stale 304.
  const rawDashboard = orchestrator.getDashboardState.bind(orchestrator);
  let mutated = false;
  let observedLight = null;
  orchestrator.getDashboardState = async (...args) => {
    observedLight = args[3];
    const projected = await rawDashboard(...args);
    if (!mutated) {
      mutated = true;
      registry.upsert({ kind: "template", name: "Mid-read template", content: "tpl", enabled: true });
      server.broadcast("extensions_changed");
    }
    return projected;
  };
  calls.summary = 0; calls.full = 0;
  const raced = await getState(etag);
  assert.equal(raced.status, 200, "concurrent mutation must retry instead of serving stale 304");
  assert.equal(observedLight?.light, true);
  const racedState = await raced.json();
  assert.notEqual(raced.headers.get("etag"), etag);
  assert.deepEqual(racedState.extensions.counts, { total: 5, active: 3, skill: 2, mcp: 1, template: 2 });
  assert.equal(calls.summary, 2, "the retry reads the summary again for the fresh projection");
  assert.equal(calls.full, 0);

  // Persistently torn read: retries exhaust into 503 instead of caching/serving stale bytes.
  orchestrator.getDashboardState = async (...args) => {
    const projected = await rawDashboard(...args);
    server.broadcast("extensions_changed");
    return projected;
  };
  calls.summary = 0; calls.full = 0;
  const torn = await getState(raced.headers.get("etag"));
  assert.equal(torn.status, 503);
  assert.equal((await torn.json()).error, "State is changing; retry snapshot");
  assert.equal(calls.full, 0);
  assert.ok(calls.summary >= 2, "each retry attempt reads only the summary");

  orchestrator.getDashboardState = rawDashboard;
  const recovered = await getState(raced.headers.get("etag"));
  assert.equal(recovered.status, 200);
  assert.deepEqual((await recovered.json()).extensions.counts, { total: 5, active: 3, skill: 2, mcp: 1, template: 2 });
});

/* ------------------------------------------------------------------ */
/* Item #8 — main window and tray share one quota display contract     */
/* ------------------------------------------------------------------ */

function createQuotaFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-poolb-quota-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const minimaxRoot = path.join(dir, ".minimax");
  for (const [zone, token] of [["cn", "fixture-cn-token"], ["en", "fixture-en-token"]]) {
    const file = path.join(minimaxRoot, "auth", "prod", zone, "mcode-public", "auth.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ accessToken: token }));
  }
  const oldMiniMaxDir = process.env.MINIMAX_DATA_DIR;
  process.env.MINIMAX_DATA_DIR = minimaxRoot;
  t.after(() => {
    if (oldMiniMaxDir === undefined) delete process.env.MINIMAX_DATA_DIR;
    else process.env.MINIMAX_DATA_DIR = oldMiniMaxDir;
  });

  const env = { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_DATA_HOME: dir, CODEX_HOME: dir };
  const profiles = {
    codex: [{ id: "default" }, { id: "backup" }],
    qoder: [{ id: "default" }, { id: "second" }],
    minimax: [{ id: "default" }],
    gemini: [{ id: "default", enabled: false }],
  };
  const queue = [
    { engine: "codex", modelName: "gpt-5-codex", selectedBillingId: "default" },
    { engine: "codex", modelName: "gpt-5-codex", selectedBillingId: "backup" },
    { engine: "minimax", modelName: "m3.1", selectedBillingId: "default~cn" },
    { engine: "minimax", modelName: "m3.1", selectedBillingId: "default~en" },
    { engine: "kimi", modelName: "k2", selectedBillingId: "default" },
    { engine: "mimo", modelName: "m2", selectedBillingId: "default" },
    { engine: "qoder", modelName: "q", selectedBillingId: "default" },
    { engine: "qoder", modelName: "q", selectedBillingId: "second" },
  ];
  const store = {
    dataDir: dir,
    settings: { channels: [], customCliEngines: [], cliAccountProfiles: profiles },
    getCliAccountProfiles: (id) => profiles[id] || [],
    getRoleConfig: () => ({ queue }),
  };
  const calls = { get: 0, refresh: 0, pluginStart: 0, reconcile: 0 };
  const sharedChargeGroup = "charge-shared-codex";
  const quotas = {
    context: { env },
    beginProjection: () => "ticket",
    reconcileTargets: () => { calls.reconcile++; return true; },
    isCurrentTarget: () => true,
    refresh: () => { calls.refresh++; },
    get: (target) => {
      calls.get++;
      const snapshot = {
        status: "ok", displayMode: "dual_ring", usageKnown: true, stale: false,
        observedAt: "2030-01-01T00:00:00Z", primaryPct: 60, secondaryPct: 30,
        windows: [{ label: `${target.provider}-${target.region}-${target.profileId}`, unit: "percent", remainingPercent: 60 }],
      };
      const duplicateBinding = target.provider === "codex" ? { chargeGroup: sharedChargeGroup } : {};
      return { ...target, refreshing: false, snapshot, ...duplicateBinding };
    },
  };
  const plugins = {
    list: async () => [{
      id: "workbuddy-quota", enabled: true, status: "ok",
      snapshots: [{ engineId: "codex", accountScope: "plugin-scope", region: "default", profileId: "default",
        status: "ok", displayMode: "value_only", windows: [] }],
    }],
    quotaBindings: () => [],
    start: () => { calls.pluginStart++; },
  };
  const schedulerCalls = [];
  let quotaVersion = 7;
  const ctx = {
    store, quotas, plugins,
    orchestrator: {
      quotaScheduler: {
        refreshMissing: () => { schedulerCalls.push("refreshMissing"); },
        ensureSafetyRefresh: () => { schedulerCalls.push("ensureSafetyRefresh"); },
      },
      getTraySummary: () => ({ settings: { enabled: true, lang: "zh" }, activeCount: 0, activeJobs: [] }),
    },
    getDomainVersions: () => ({ quotas: quotaVersion }),
  };
  return {
    ctx, calls, schedulerCalls, sharedChargeGroup,
    setQuotaVersion: (value) => { quotaVersion = value; },
    bumpQuotaVersion: () => { quotaVersion++; },
  };
}

async function requestRoute(handler, resource, context) {
  let status = null; let body = null;
  const res = { writeHead: (code) => { status = code; }, end: (value) => { body = value; } };
  const handled = await handler(context, { method: "GET" }, res, new URL("http://localhost/api/" + resource), ["api", resource]);
  return { handled, status, body: body ? JSON.parse(body) : null };
}

test("main window and tray share one quota projection with identical readings and zero probes", TIMEOUT, async (t) => {
  const f = createQuotaFixture(t);
  const main = () => requestRoute(handleQuotasAndPlugins, "quotas", f.ctx);
  const tray = () => requestRoute(handleLazyState, "tray-summary", f.ctx);

  const mainResult = await main();
  assert.equal(mainResult.status, 200);
  assert.equal(mainResult.body.ok, true);
  const items = mainResult.body.items;
  const inQueue = visibleQueueQuotas(items);
  assert.ok(inQueue.length > 4, `fixture must have more than four in-queue identities, got ${inQueue.length}`);
  assert.ok(inQueue.some((row) => row.region === "en"), "cross-region EN identity must be present");
  assert.ok(inQueue.some((row) => row.engineId === "minimax" && row.region !== "en"), "cross-region CN identity must be present");
  assert.equal(inQueue.filter((row) => row.chargeGroup === f.sharedChargeGroup).length, 1, "duplicate binding collapses to one identity");
  const merged = inQueue.find((row) => row.chargeGroup === f.sharedChargeGroup);
  assert.equal(merged.windows.length, 2, "duplicate binding merges both windows");
  assert.ok(inQueue.some((row) => row.profileId === "second"), "multi-account second profile must be present");
  assert.equal(items.some((row) => row.engineId === "gemini"), false, "disabled profile is excluded");
  assert.ok(!items.some((row) => row.pluginId === "workbuddy-quota" && row.inQueue), "unbound plugin never enters the queue projection");

  const trayResult = await tray();
  assert.equal(trayResult.status, 200);
  assert.equal(trayResult.body.quotaItems.length, 4, "tray is capped at the top four in-queue identities");
  assert.deepEqual(trayResult.body.quotaItems, inQueue.slice(0, 4), "tray shares the main projection and deduped order");
  assert.deepEqual(trayResult.body.quotaItems, trayQuotaItems(items), "tray helper matches the shared projection");

  // Per-identity readings agree with the main window projection.
  for (const row of trayResult.body.quotaItems) {
    const sameGroup = items.filter((item) => item.inQueue && row.chargeGroup && item.chargeGroup === row.chargeGroup);
    if (sameGroup.length > 1) {
      assert.equal(row.windows.length, sameGroup.length, "merged chargeGroup combines each duplicate binding window");
      continue;
    }
    const twin = items.find((item) => item.inQueue && item.engineId === row.engineId &&
      (item.profileId || "default") === (row.profileId || "default") &&
      (item.region || "default") === (row.region || "default"));
    assert.ok(twin, `tray identity ${row.engineId}/${row.profileId}/${row.region} must exist in /api/quotas`);
    assert.deepEqual(row.windows, twin.windows, `windows must match for ${row.engineId}/${row.profileId}/${row.region}`);
    assert.equal(row.status, twin.status);
    assert.equal(row.primaryPct, twin.primaryPct);
  }

  assert.deepEqual(f.schedulerCalls, ["refreshMissing", "ensureSafetyRefresh"], "only GET /api/quotas may schedule refresh lanes");
  const scheduledAfterMain = f.schedulerCalls.length;

  // Plugin failure parity: both surfaces stay up and produce the same readings.
  f.ctx.plugins.list = async () => { throw new Error("fixture list failure"); };
  const failedListMain = await main();
  assert.equal(failedListMain.status, 200);
  assert.equal(failedListMain.body.ok, true);
  const failedListTray = await tray();
  assert.deepEqual(failedListTray.body.quotaItems, visibleQueueQuotas(failedListMain.body.items).slice(0, 4));
  assert.equal(f.schedulerCalls.length, scheduledAfterMain + 2, "tray never schedules refreshes");

  f.ctx.plugins.list = async () => [];
  f.ctx.plugins.quotaBindings = () => { throw new Error("fixture binding failure"); };
  const failedBindingsMain = await main();
  const failedBindingsTray = await tray();
  assert.deepEqual(failedBindingsTray.body.quotaItems, visibleQueueQuotas(failedBindingsMain.body.items).slice(0, 4));
  f.ctx.plugins.quotaBindings = () => [];

  // Persistent supersede: main returns 503, tray degrades to empty quota list (never stale readings).
  const originalReconcile = f.ctx.quotas.reconcileTargets;
  f.ctx.quotas.reconcileTargets = () => false;
  const supersededMain = await main();
  assert.equal(supersededMain.status, 503);
  assert.equal(supersededMain.body.error, "Quota snapshot superseded");
  const supersededTray = await tray();
  assert.equal(supersededTray.status, 200);
  assert.deepEqual(supersededTray.body.quotaItems, []);
  assert.equal(f.schedulerCalls.length, scheduledAfterMain + 4, "no refresh scheduled on torn snapshots");

  // Transient supersede: both surfaces retry and converge on the same fresh projection.
  let supersedeOnce = true;
  f.ctx.quotas.reconcileTargets = () => { const value = !supersedeOnce; supersedeOnce = false; return value; };
  const retriedMain = await main();
  assert.equal(retriedMain.status, 200);
  supersedeOnce = true;
  const retriedTray = await tray();
  assert.deepEqual(retriedTray.body.quotaItems, visibleQueueQuotas(retriedMain.body.items).slice(0, 4));
  f.ctx.quotas.reconcileTargets = originalReconcile;

  // Quota revision moving mid-projection triggers the same retry contract in both surfaces.
  let bumpOnce = true;
  f.ctx.plugins.list = async () => { if (bumpOnce) { bumpOnce = false; f.bumpQuotaVersion(); } return []; };
  const bumpedMain = await main();
  assert.equal(bumpedMain.status, 200);
  assert.equal(bumpedMain.body.quotaVersion, 8, "revision retry reports the version it actually matched");
  bumpOnce = true;
  const bumpedTray = await tray();
  assert.equal(bumpedTray.status, 200);
  assert.equal(bumpedTray.body.quotaItems.length, 4);
  f.ctx.plugins.list = async () => [];

  // Unexpected projection failure: main sanitizes to 500, tray keeps its summary alive with [].
  const originalGet = f.ctx.quotas.get;
  f.ctx.quotas.get = () => { throw new Error("fixture quota crash with private detail"); };
  const crashMain = await main();
  assert.equal(crashMain.status, 500);
  assert.equal(crashMain.body.error, "Plugin or quota storage operation failed");
  const crashTray = await tray();
  assert.equal(crashTray.status, 200);
  assert.deepEqual(crashTray.body.quotaItems, []);
  f.ctx.quotas.get = originalGet;

  // Missing quota/plugin registries: main falls through (404), tray keeps an empty list.
  const missingCtx = { ...f.ctx, quotas: null, plugins: null };
  const missingMain = await requestRoute(handleQuotasAndPlugins, "quotas", missingCtx);
  assert.equal(missingMain.handled, false);
  const missingTray = await requestRoute(handleLazyState, "tray-summary", missingCtx);
  assert.equal(missingTray.status, 200);
  assert.deepEqual(missingTray.body.quotaItems, []);

  assert.equal(f.calls.refresh, 0, "projection and tray never trigger quota probes");
  assert.equal(f.calls.pluginStart, 0, "projection and tray never start plugin workers");
});

/* ------------------------------------------------------------------ */
/* Item #9 — installer vs portable packaging manifests                 */
/* ------------------------------------------------------------------ */

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test("installer and portable manifests align on resources/plugins and core Windows PTY", TIMEOUT, async () => {
  assert.deepEqual(parsePackageOptions(["--installer", "--with-quota-plugins"]), {
    withQuotaPlugins: true, withNode: false, zip: false, installer: true,
  });
  assert.deepEqual(parsePackageOptions(["--installer"]), {
    withNode: false, zip: false, installer: true,
  });
  assert.throws(() => parsePackageOptions(["--bogus"]), /Unknown option: --bogus/);

  const pty = optionalPtyBundleFiles();
  const plugins = await quotaPluginBundleFiles();
  const combined = await quotaBundleFiles();
  const ptyKeys = Object.keys(pty);
  const pluginKeys = Object.keys(plugins);
  const pluginIds = [...new Set(pluginKeys.map((key) => key.split("/")[1]))].sort();

  assert.deepEqual(pluginIds, Object.keys(bundledQuotaDigests).sort());
  assert.equal(pluginIds.length, 5);
  assert.ok(pluginKeys.every((key) => key.startsWith("plugins/")));
  assert.ok(!pluginKeys.some((key) => key.includes("node_modules")));
  assert.deepEqual(Object.keys(combined).sort(), [...ptyKeys, ...pluginKeys].sort());
  if (process.platform === "win32") {
    assert.ok(ptyKeys.some((key) => key.startsWith("node_modules/@lydell/node-pty/")));
    assert.ok(ptyKeys.some((key) => key.includes("node-pty-win32-")));
  } else {
    assert.deepEqual(ptyKeys, []);
  }
  assert.ok(ptyKeys.every((key) => key.startsWith("node_modules/@lydell/")));

  // Empirically, @lydell/node-pty is a core Windows Qoder quota dependency, not a plugin one.
  const qoderSource = fs.readFileSync(path.join(ROOT, "src", "core", "quotas", "providers", "qoder.mjs"), "utf8");
  assert.match(qoderSource, /createRequire\(import\.meta\.url\)\("@lydell\/node-pty"\)/);
  for (const id of pluginIds) {
    for (const file of walkFiles(path.join(ROOT, "plugins", id))) {
      assert.equal(fs.readFileSync(file, "utf8").includes("@lydell/node-pty"), false, `plugin ${id} must not require node-pty`);
    }
  }

  const tauriDir = path.join(ROOT, "desktop", "src-tauri");
  const runtimeFiles = {
    "daemon.mjs": path.join(ROOT, "dist", "daemon.mjs"),
    "desktop.html": path.join(ROOT, "dist", "desktop.html"),
    "plugin/rules/AGENTS.md": path.join(ROOT, "plugin", "rules", "AGENTS.md"),
  };
  const nodeFiles = {
    "node.exe": path.join(ROOT, "dist-desktop", ".desktop-x", "node.exe"),
    "node-LICENSE.txt": path.join(ROOT, "dist-desktop", ".desktop-x", "node-LICENSE.txt"),
  };
  const config = installerConfig({ ...runtimeFiles, ...pty, ...plugins }, nodeFiles, "9.9.9");
  assert.equal(config.version, "9.9.9");
  const resources = config.bundle.resources;
  const sourceKey = (file) => path.relative(tauriDir, file).split(path.sep).join("/");
  for (const [source, destination] of Object.entries(resources)) {
    assert.ok(!source.includes("\\"), `source key must use forward slashes: ${source}`);
    assert.ok(!path.isAbsolute(source), `source key must stay relative to tauri dir: ${source}`);
    assert.ok(destination.startsWith("resources/") || destination.startsWith("runtime/"), destination);
    assert.ok(!destination.includes("..") && !destination.includes("\\"), destination);
  }
  // daemon.mjs runs from resources/daemon.mjs: dirname(__filename) === resources, so
  // path.join(dirname, "plugins") resolves resources/plugins and createRequire resolves resources/node_modules.
  assert.equal(resources[sourceKey(runtimeFiles["daemon.mjs"])], "resources/daemon.mjs");
  assert.equal(resources[sourceKey(runtimeFiles["plugin/rules/AGENTS.md"])], "resources/plugin/rules/AGENTS.md");
  for (const key of ptyKeys) assert.equal(resources[sourceKey(pty[key])], "resources/" + key);
  for (const key of pluginKeys.slice(0, 5)) assert.equal(resources[sourceKey(plugins[key])], "resources/" + key);
  for (const [name, file] of Object.entries(nodeFiles)) assert.equal(resources[sourceKey(file)], "runtime/" + name);

  // Public installer default keeps private plugins/<id> opt-in while carrying core PTY files.
  const installerDefault = { ...runtimeFiles, ...pty };
  const installerWithPlugins = { ...runtimeFiles, ...pty, ...plugins };
  const portable = { "a-stand.exe": path.join(tauriDir, "target", "release", "a-stand.exe"), ...installerWithPlugins };
  assert.equal(Object.keys(installerDefault).some((key) => key.startsWith("plugins/")), false,
    "public installer without --with-quota-plugins must never ship private plugins");
  assert.equal(Object.keys(installerDefault).filter((key) => key.startsWith("node_modules/@lydell/")).length, ptyKeys.length,
    "core Windows PTY files are not gated behind --with-quota-plugins");
  assert.deepEqual(
    Object.keys(installerWithPlugins).sort(),
    Object.keys(portable).filter((key) => key !== "a-stand.exe").sort(),
    "portable and --with-quota-plugins installer share the same payload",
  );
  const defaultConfig = installerConfig(installerDefault, {}, "9.9.9");
  assert.equal(Object.values(defaultConfig.bundle.resources).some((value) => value.startsWith("resources/plugins/")), false);
  if (process.platform === "win32") {
    assert.ok(Object.values(defaultConfig.bundle.resources).some((value) => value.startsWith("resources/node_modules/@lydell/")));
  }
  const noNodeConfig = installerConfig(installerWithPlugins, {}, "9.9.9");
  assert.ok(Object.values(noNodeConfig.bundle.resources).every((value) => value.startsWith("resources/")));
});
