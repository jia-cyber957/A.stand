import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const TIMEOUT = 20_000;
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
  location: { href: "http://127.0.0.1:3426/", protocol: "http:", hostname: "127.0.0.1" },
};
globalThis.document = { addEventListener() {}, querySelector: () => null, getElementById: () => null, documentElement: { dataset: {} } };
globalThis.location = { href: "http://127.0.0.1:3426/", protocol: "http:", hostname: "127.0.0.1" };
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.requestAnimationFrame = (fn) => fn();

const read = (p) => fs.readFileSync(path.resolve(p), "utf8");
const lineCount = (p) => read(p).split(/\r?\n/).length - (read(p).endsWith("\n") ? 1 : 0);

const {
  DEFAULT_GATEWAY, DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_ORIGIN, DEFAULT_GATEWAY_PORT, resolveApiBase,
} = await import("../src/desktop-ui/core/default-endpoint.js");
const runtime = await import("../src/desktop-ui/core/ui-runtime.js");
const { createSseConnection } = await import("../src/desktop-ui/core/sse-connection.js");
const { renderObservabilityPage } = await import("../src/desktop-ui/pages/observability/observability-view.js");
const obsRuns = await import("../src/desktop-ui/pages/observability/obs-runs.js");
const { quotaSourceBadgeText, renderProviderCard } = await import("../src/desktop-ui/pages/providers/provider-cards.js");
const { setState, ui } = await import("../src/desktop-ui/core/ui-state.js");
runtime.configureRuntime({ render() {}, onDomainsChanged() {}, onQuotasUpdated() {}, onActivityState() {}, resetExtensions() {} });

test("#55 split files stay <=500 lines with core exports intact", { timeout: TIMEOUT }, () => {
  assert.ok(lineCount("src/desktop-ui/pages/observability/observability-view.js") <= 500, "observability-view.js <=500");
  assert.ok(lineCount("src/desktop-ui/core/ui-runtime.js") <= 500, "ui-runtime.js <=500");
  assert.equal(typeof renderObservabilityPage, "function");
  assert.equal(typeof obsRuns.jobStats, "function");
  assert.equal(typeof obsRuns.recentRunRows, "function");
  assert.equal(typeof obsRuns.runRow, "function");
  assert.equal(typeof createSseConnection, "function");
  for (const name of ["api", "applyPayload", "refreshState", "startPolling", "connectEvents", "watchSseStaleness", "ensureSystemPaths", "scheduleRender", "configureRuntime", "initializeUiToken", "hasUiToken"]) {
    assert.equal(typeof runtime[name], "function", `ui-runtime exports ${name}`);
  }
  // No import cycle back into ui-runtime from the extracted connection module.
  assert.doesNotMatch(read("src/desktop-ui/core/sse-connection.js"), /from\s+["'][^"']*ui-runtime\.js["']/);
  assert.doesNotMatch(read("src/desktop-ui/pages/observability/obs-runs.js"), /from\s+["'][^"']*observability-view\.js["']/);
});

test("#55 default endpoint is a single source", { timeout: TIMEOUT }, () => {
  assert.equal(DEFAULT_GATEWAY_HOST, "127.0.0.1");
  assert.equal(DEFAULT_GATEWAY_PORT, 3426);
  assert.equal(DEFAULT_GATEWAY, "127.0.0.1:3426");
  assert.equal(DEFAULT_GATEWAY_ORIGIN, "http://127.0.0.1:3426");
  assert.equal(resolveApiBase({ protocol: "http:", hostname: "127.0.0.1" }), "");
  assert.equal(resolveApiBase({ protocol: "https:", hostname: "tauri.localhost" }), DEFAULT_GATEWAY_ORIGIN);
  assert.equal(resolveApiBase({ protocol: "file:", hostname: "" }), DEFAULT_GATEWAY_ORIGIN);
  assert.equal(resolveApiBase(undefined), "");
  for (const file of [
    "src/desktop-ui/core/ui-runtime.js",
    "src/desktop-ui/pages/upstreams/client-icons.js",
    "src/desktop-ui/pages/settings/settings-view.js",
    "src/desktop-ui/app.js",
  ]) {
    assert.doesNotMatch(read(file), /127\.0\.0\.1:3426/, `${file} must not hard-code the default gateway`);
    assert.match(read(file), /default-endpoint\.js/, `${file} imports the single-source endpoint`);
  }
});

test("#55 provider card quota-source badge derives from real fields", { timeout: TIMEOUT }, () => {
  const base = { engineId: "codex", profileId: "default", displayMode: "dual_ring", windows: [{ label: "5h", remainingPercent: 50 }] };
  assert.equal(quotaSourceBadgeText([{ ...base, source: "native", pluginId: null, advisoryOnly: false }]), "原生");
  assert.equal(quotaSourceBadgeText([{ ...base, source: "plugin", pluginId: "p1", advisoryOnly: true }]), "插件");
  assert.equal(
    quotaSourceBadgeText([
      { ...base, source: "native", pluginId: null, advisoryOnly: false },
      { ...base, source: "plugin", pluginId: "p1", advisoryOnly: true },
    ]),
    "原生+插件"
  );
  // No quota reading -> no badge (never a fake label); pluginId alone without a reading stays badge-less.
  assert.equal(quotaSourceBadgeText([]), "");
  assert.equal(quotaSourceBadgeText([{ ...base, windows: [], displayMode: "none", source: "plugin", pluginId: "p1" }]), "");
  // Hostile pluginId can never inject markup: the badge text is derived, not echoed.
  assert.equal(quotaSourceBadgeText([{ ...base, source: "plugin", pluginId: "<script>alert(1)</script>" }]), "插件");

  const seed = (items) => {
    setState({
      settings: { lang: "zh" },
      engines: { codex: { status: "ready", installed: true, loggedIn: true } },
      cliAccountProfiles: { codex: [{ id: "default", label: "", enabled: true, isDefault: true }] },
      cliSubModels: {}, codexModels: [], dshModels: [],
    });
    ui.quotaItems = items;
  };
  seed([{ ...base, source: "native", pluginId: null, advisoryOnly: false }]);
  assert.match(renderProviderCard("codex"), /pv-source-badge[^>]*>原生</);
  seed([{ ...base, source: "plugin", pluginId: "p1", advisoryOnly: true }]);
  assert.match(renderProviderCard("codex"), /pv-source-badge[^>]*>插件</);
  seed([]);
  assert.doesNotMatch(renderProviderCard("codex"), /pv-source-badge/);
  // Badge goes through esc() at the render site.
  assert.match(read("src/desktop-ui/pages/providers/provider-cards.js"), /pv-source-badge[\s\S]{0,160}esc\(text\)/);
});

test("#55 SSE connection machine: quota tick, dedupe, error reset", { timeout: TIMEOUT }, () => {
  const instances = [];
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.readyState = 1; this.listeners = {}; this.closed = false; instances.push(this); }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    close() { this.closed = true; }
    fire(name, data) { for (const fn of this.listeners[name] || []) fn({ data: data === undefined ? undefined : JSON.stringify(data) }); }
  };
  let applied = null;
  let resets = 0;
  const domainCalls = [];
  let quotaCalls = 0;
  let refreshSchedules = 0;
  const conn = createSseConnection({
    apiBase: "http://127.0.0.1:3426",
    getUiToken: () => "tok-1",
    resetConnectionAnchor: () => { resets += 1; },
    getAppliedDomainVersions: () => applied,
    getRuntime: () => ({ onDomainsChanged: (d, v, r) => domainCalls.push([d, v, r]), onQuotasUpdated: () => { quotaCalls += 1; } }),
    refreshState: async () => {},
    scheduleRefresh: () => { refreshSchedules += 1; },
  });
  assert.deepEqual(conn.parseDomains({ data: "not-json" }), { domains: [], versions: {}, reasons: [] });
  assert.deepEqual(conn.parseDomains({ data: JSON.stringify({ domains: ["quotas", ""], domainVersions: { quotas: 3 }, reason: "tick" }) }),
    { domains: ["quotas"], versions: { quotas: 3 }, reasons: ["tick"] });

  conn.connectEvents();
  assert.equal(instances.length, 1);
  assert.match(instances[0].url, /\/api\/events\?uiToken=tok-1$/);
  assert.equal(resets, 1, "new connection resets the anchor epoch");

  // Pure quota tick forwards domains but must not drag a full state refresh.
  instances[0].fire("state_changed", { domains: ["quotas"], domainVersions: { quotas: 2 }, reasons: [] });
  assert.deepEqual(domainCalls, [[["quotas"], { quotas: 2 }, []]]);
  assert.equal(refreshSchedules, 0);

  // Duplicate tick (already-applied version vector) is dropped entirely.
  applied = { quotas: 2 };
  instances[0].fire("state_changed", { domains: ["quotas"], domainVersions: { quotas: 2 }, reasons: [] });
  assert.equal(domainCalls.length, 1, "duplicate SSE tick deduped");

  // Non-quota tick schedules the light refresh again.
  instances[0].fire("state_changed", { domains: ["settings"], domainVersions: { settings: 5 }, reasons: [] });
  assert.equal(refreshSchedules, 1);
  instances[0].fire("quotas_updated");
  assert.equal(quotaCalls, 1);

  // Stream death resets the epoch and closes the source.
  instances[0].fire("error");
  assert.equal(resets, 2);
  assert.equal(instances[0].closed, true);
  conn.stopPolling(); // error path started the poll fallback interval; do not leak it into the test runner
});

test("#55 observability KPI口径 regression after split", { timeout: TIMEOUT }, () => {
  const now = Date.now();
  setState({
    daemon: { host: "127.0.0.1", port: 18790, loopbackAddress: "127.0.0.1:18790" },
    clients: [], engines: {}, cliSubModels: {}, dshModels: [], codexModels: [],
    settings: {
      usageMode: "effective",
      models: [{ id: "cli:codex:gpt-5-codex", name: "GPT (Codex)", engine: "codex", mode: "cli" }],
      channels: [], pricing: { defaultCacheMultiplier: 0.1, models: {} },
      roles: { oracle: { queue: [] }, hephaestus: { queue: [] } },
    },
    telemetry: {
      recent: [{ ts: now, engine: "codex", role: "oracle", modelId: "cli:codex:gpt-5-codex", modelName: "gpt-5.3", requests: 1, totalInputTokens: 1000, cachedInputTokens: 800, cacheReported: true, outputTokens: 200 }],
      byDay: [],
    },
    perf: { recent: [] }, recentJobs: [],
  });
  ui.pricing = null;
  ui.obsRange = "today"; ui.obsCustom = { from: "", to: "" }; ui.obsHeatMode = "tokens"; ui.obsCalendarOpen = false;
  const html = renderObservabilityPage();
  assert.match(html, /kpi-label">有效总消耗</);
  assert.match(html, /kpi-value">480</);
  assert.match(html, /当前口径：有效总消耗（缓存 × 0\.1）/);
});

test("#55A settings paths compat via /api/system/paths", { timeout: TIMEOUT }, async () => {
  setState({ settings: { lang: "zh" }, daemon: {}, engines: {}, cliSubModels: {}, dshModels: [], codexModels: [] });
  ui.systemPaths = undefined;
  const seen = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ paths: { dataDir: "D:\\Astand\\data" } }) };
  };
  try {
    runtime.ensureSystemPaths();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(seen.length, 1);
    assert.match(seen[0], /\/api\/system\/paths$/);
    assert.equal(ui.systemPaths?.dataDir, "D:\\Astand\\data");
    const { renderSettingsPage } = await import("../src/desktop-ui/pages/settings/settings-view.js");
    assert.match(renderSettingsPage(), /Astand\\data/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
