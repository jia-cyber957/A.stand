/**
 * 2026-12-13 架构复查 — 三项轻量状态/快照去重的离线回归。
 *
 * 1. 主窗保存：同一份写回响应只应用一次（api() 与 saveSettings()/applyPayload() 不重复应用）。
 * 2. 轻快照：只取扩展摘要（getPublicSummary 一次，getPublicState 零次）。
 * 3. 主窗与托盘共用额度展示输入口径，托盘保留在队去重取前 4。
 *
 * 全程离线：前端运行时在 vm 沙箱里求值，后端只起 127.0.0.1 临时端口，额度用假注册表（零探测）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { ExtensionRegistry } from "../src/core/extensions.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { handleLazyState } from "../src/daemon/routes/lazy-state.mjs";
import { handleQuotasAndPlugins } from "../src/daemon/routes/quotas-and-plugins.mjs";
import { createStateHttpCache, versionsApplied } from "../src/desktop-ui/core/state-http-cache.js";

globalThis.window ??= { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {} };
globalThis.document ??= { addEventListener() {}, querySelector: () => null };
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
const { queueQuotaItems } = await import("../src/desktop-ui/core/quota-select.js");
const { ui } = await import("../src/desktop-ui/core/ui-state.js");

const strip = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8")
  .replace(/^import .*;\r?\n/gm, "").replace(/export (?=(async )?function|const)/g, "");

/* ------------------------------------------------------------------ */
/* Item 1 — 主窗保存只应用一次                                          */
/* ------------------------------------------------------------------ */

function createUiRuntimeHarness() {
  const source = strip("../src/desktop-ui/core/ui-runtime.js");
  const prelude = strip("../src/desktop-ui/core/default-endpoint.js") + "\n"
    + strip("../src/desktop-ui/core/sse-connection.js") + "\n";
  const replies = [];
  const requests = [];
  const timers = [];
  const frames = [];
  const counts = { setState: 0, onQuotaAccountState: 0, loadVisiblePanel: 0, renders: 0 };
  let domainCalls = 0;
  let activityCalls = 0;
  class Source {
    static latest;
    listeners = {};
    constructor() { Source.latest = this; }
    addEventListener(type, callback) { this.listeners[type] = callback; }
    close() {}
  }
  const context = vm.createContext({ URL, URLSearchParams, Date, JSON, Object, Number, Math, Error, Boolean, WeakMap, Promise,
    createStateHttpCache, versionsApplied, clearPanels() {}, mergePanels: next => next,
    loadVisiblePanel: () => { counts.loadVisiblePanel++; return Promise.resolve(); },
    configurePanels() {}, installCompositionTracking() {}, isComposing: () => false,
    state: null, ui: { page: "roles", authError: false, offline: false }, t: key => key,
    window: { matchMedia: () => ({}), location: { href: "http://localhost/?uiToken=token-a" } },
    location: { protocol: "http:", hostname: "localhost" }, document: {}, history: { replaceState() {} },
    sessionStorage: { setItem() {}, getItem: () => "" },
    requestAnimationFrame: fn => { frames.push(fn); return frames.length; },
    setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {},
    setInterval() {}, clearInterval() {}, EventSource: Source,
    fetch: async (url, options) => {
      requests.push({ url, options });
      const reply = replies.shift();
      assert.ok(reply, `unexpected fetch ${url}`);
      if (reply.wait) await reply.wait;
      return { status: reply.status, ok: reply.status === 200, headers: { get: () => reply.etag || null }, json: async () => reply.data };
    },
  });
  context.setState = next => { counts.setState++; context.state = next; };
  vm.runInContext(prelude + source
    + "\nglobalThis.subject = { api, applyPayload, saveSettings, refreshState, initializeUiToken, configureRuntime, connectEvents };",
    context);
  const runtime = context.subject;
  runtime.configureRuntime({
    render: () => { counts.renders++; },
    onDomainsChanged: () => { domainCalls++; },
    onActivityState: () => { activityCalls++; },
    onQuotaAccountState: () => { counts.onQuotaAccountState++; },
    onQuotaAuthorizationLost() {},
  });
  const flush = () => { while (frames.length) frames.shift()(); };
  const snapshot = (marker, version) => ({ settings: { enabled: true, marker }, domainVersions: { settings: version } });
  return { context, runtime, replies, requests, timers, frames, counts, flush, snapshot, Source,
    get domainCalls() { return domainCalls; }, get activityCalls() { return activityCalls; } };
}

await test("main window applies one write response exactly once", { timeout: 10000 }, async () => {
  const h = createUiRuntimeHarness();
  const { runtime, replies, requests, timers, frames, counts, flush, snapshot, context } = h;
  runtime.initializeUiToken();
  runtime.connectEvents();

  // 初始读：建立基线。
  replies.push({ status: 200, etag: '"a"', data: { settings: { enabled: true, marker: "initial" }, domainVersions: { settings: 0 } } });
  await runtime.refreshState();
  flush();
  const base = { ...counts };
  assert.equal(context.state.settings.marker, "initial");

  // 1) saveSettings：api() 与 saveSettings 各自 applyPayload 同一份响应 → 只应用一次。
  const requestsBefore = requests.length;
  replies.push({ status: 200, data: { ok: true, state: snapshot("write-1", 1) } });
  assert.equal(await runtime.saveSettings({ enabled: false }), true);
  assert.equal(context.state.settings.marker, "write-1");
  assert.equal(counts.setState - base.setState, 1, "setState 只能跑一次");
  assert.equal(counts.onQuotaAccountState - base.onQuotaAccountState, 1, "onQuotaAccountState 只能跑一次");
  assert.equal(counts.loadVisiblePanel - base.loadVisiblePanel, 1, "loadVisiblePanel 只能跑一次");
  assert.equal(frames.length, 1, "scheduleRender 只能排一帧");
  flush();
  assert.equal(counts.renders - base.renders, 1);
  assert.equal(requests.length, requestsBefore + 1, "写回已带快照时不得再回读 /api/state");
  assert.ok(requests.at(-1).url.startsWith("/api/settings"));

  // 2) 另一条「写 + applyPayload」路径：调用方再应用同一份响应对象必须短路，但仍返回 next。
  const base2 = { ...counts };
  replies.push({ status: 200, data: { ok: true, state: snapshot("write-2", 2) } });
  const res = await runtime.api("/api/clients", { method: "POST", body: { label: "x" } });
  assert.equal(context.state.settings.marker, "write-2");
  assert.equal(counts.setState - base2.setState, 1);
  const applied = { ...counts };
  const next = runtime.applyPayload(res);
  assert.ok(next, "applyPayload 必须仍返回 next（saveSettings 因此不会多余回读）");
  assert.equal(next, res.state);
  assert.deepEqual({ ...counts }, applied, "调用方重复应用同一响应不得再次更新状态/调度面板");
  flush();

  // 3) 并发写乱序返回：每个响应只应用一次，调用方补应用不会回退到旧响应。
  let releaseOlder;
  const olderWait = new Promise(resolve => { releaseOlder = resolve; });
  replies.push({ status: 200, data: { ok: true, state: snapshot("older", 3) }, wait: olderWait });
  replies.push({ status: 200, data: { ok: true, state: snapshot("newer", 4) } });
  const base3 = { ...counts };
  const olderCall = runtime.api("/api/settings", { method: "POST", body: { marker: "older" } });
  const newerCall = runtime.api("/api/settings", { method: "POST", body: { marker: "newer" } });
  const newerRes = await newerCall;
  releaseOlder();
  const olderRes = await olderCall;
  assert.equal(context.state.settings.marker, "older", "后到达的响应按到达顺序应用一次");
  assert.equal(counts.setState - base3.setState, 2, "两次写各应用一次");
  const afterBoth = { ...counts };
  runtime.applyPayload(olderRes);
  runtime.applyPayload(newerRes);
  assert.deepEqual({ ...counts }, afterBoth, "已应用过的响应不得被调用方再次应用");
  assert.equal(context.state.settings.marker, "older");
  flush();

  // 4) 迟到的 GET /api/state 不能覆盖更新的写。
  let releaseLate;
  const lateWait = new Promise(resolve => { releaseLate = resolve; });
  replies.push({ status: 200, etag: '"late"', data: { settings: { enabled: true, marker: "late-read" }, domainVersions: { settings: 9 } }, wait: lateWait });
  const lateRead = runtime.refreshState();
  await new Promise(setImmediate);
  replies.push({ status: 200, data: { ok: true, state: snapshot("newer-write", 10) } });
  await runtime.api("/api/settings", { method: "POST", body: {} });
  releaseLate();
  await lateRead;
  assert.equal(context.state.settings.marker, "newer-write", "迟到的读响应不得覆盖新写");

  // 5) 延迟的 SSE 回放（版本向量已被写响应消费）不重复应用、不再回读。
  const scheduled = timers.length;
  const domainBefore = h.domainCalls;
  const renderBefore = counts.renders;
  h.Source.latest.listeners.state_changed({ data: JSON.stringify({ domains: ["settings"], domainVersions: { settings: 10 } }) });
  assert.equal(timers.length, scheduled, "重复版本向量的 SSE 回放不得再调度刷新");
  assert.equal(h.domainCalls, domainBefore, "重复版本向量的 SSE 回放不得再触发域回调");
  assert.equal(counts.renders, renderBefore);

  // 6) 写响应不带快照：applyPayload 返回 null，saveSettings 仍然回读一次。
  assert.equal(runtime.applyPayload({ ok: true }), null);
  const requestsBeforeFallback = requests.length;
  replies.push({ status: 200, data: { ok: true } });
  replies.push({ status: 200, etag: '"b"', data: { settings: { enabled: true, marker: "fallback-read" }, domainVersions: { settings: 11 } } });
  assert.equal(await runtime.saveSettings({ lang: "en" }), true);
  assert.equal(requests.length, requestsBeforeFallback + 2);
  assert.ok(requests.at(-1).url.startsWith("/api/state"), "无快照写必须回读 /api/state");
  assert.equal(context.state.settings.marker, "fallback-read");

  // 7) 托盘写不得触发主窗 applyState / 渲染。
  context.ui.trayMode = true;
  const trayBase = { ...counts };
  const framesBefore = frames.length;
  replies.push({ status: 200, data: { ok: true, state: snapshot("tray-write", 12) } });
  await runtime.api("/api/settings", { method: "POST", body: {} });
  assert.equal(context.state.settings.marker, "fallback-read", "托盘写不得改主窗状态");
  assert.deepEqual({ ...counts }, trayBase);
  assert.equal(frames.length, framesBefore, "托盘写不得触发主窗渲染");
  context.ui.trayMode = false;

  // 8) initializeUiToken() 递增 authGeneration，新会话可以重新应用同一对象。
  const replayed = snapshot("replayed", 13);
  runtime.applyPayload({ state: replayed });
  const afterFirst = counts.setState;
  runtime.applyPayload({ state: replayed });
  assert.equal(counts.setState, afterFirst, "同一会话内同一对象只应用一次");
  context.window.location.href = "http://localhost/?uiToken=token-b";
  runtime.initializeUiToken();
  const afterSession = counts.setState;
  runtime.applyPayload({ state: replayed });
  assert.equal(counts.setState, afterSession + 1, "新认证代次必须能重新应用快照");
  assert.equal(context.state.settings.marker, "replayed");
});

/* ------------------------------------------------------------------ */
/* Item 2 — 轻快照只取扩展摘要                                          */
/* ------------------------------------------------------------------ */

await test("light /api/state reads the extension summary once and never the full list", { timeout: 20000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-dedup-ext-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 空列表：存储文件已存在 → 不播种内置项。
  fs.writeFileSync(path.join(dir, "extensions.json"), JSON.stringify({ version: 1, items: [] }));
  const registry = new ExtensionRegistry(dir);
  assert.deepEqual(registry.getPublicState().items, []);
  assert.deepEqual(registry.getPublicSummary(), { version: 1, counts: { total: 0, active: 0, skill: 0, mcp: 0, template: 0 } });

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

  const get = (resource, etag) => fetch(`http://127.0.0.1:${server.port}/api/${resource}`, {
    headers: { "X-Astand-UI-Token": server.uiToken, ...(etag && { "If-None-Match": etag }) },
    signal: AbortSignal.timeout(8000),
  });

  calls.summary = 0; calls.full = 0;
  const first = await get("state");
  assert.equal(first.status, 200);
  const state = await first.json();
  assert.equal(calls.summary, 1, "轻快照只允许取一次摘要");
  assert.equal(calls.full, 0, "轻快照不得构造完整明细");
  assert.deepEqual(Object.keys(state.extensions).sort(), ["counts", "version"]);
  const etag = first.headers.get("etag");
  assert.ok(etag);

  // 统计与详情端点一致。
  const detail = await (await get("extensions")).json();
  assert.equal(calls.full, 1, "只有 /api/extensions 才读完整明细");
  assert.deepEqual(state.extensions.counts, detail.counts);
  assert.equal(detail.items.length, 4);
  assert.deepEqual(detail.counts, { total: 4, active: 2, skill: 2, mcp: 1, template: 1 });

  // 稳态 304。
  assert.equal((await get("state", etag)).status, 304);

  // 读中变更 + broadcast：必须重试，且不得给出陈旧 304。
  const rawDashboard = orchestrator.getDashboardState.bind(orchestrator);
  let mutated = false;
  orchestrator.getDashboardState = async (...args) => {
    const projected = await rawDashboard(...args);
    if (!mutated) {
      mutated = true;
      registry.upsert({ kind: "template", name: "Mid-read template", content: "tpl", enabled: true });
      server.broadcast("extensions_changed");
    }
    return projected;
  };
  const raced = await get("state", etag);
  assert.equal(raced.status, 200, "读中变更必须重试而不是给出陈旧 304");
  const racedState = await raced.json();
  assert.notEqual(raced.headers.get("etag"), etag);
  assert.deepEqual(racedState.extensions.counts, registry.getPublicState().counts);
  assert.equal(racedState.extensions.counts.total, 5);
  orchestrator.getDashboardState = rawDashboard;

  // light === false 仍然返回完整明细。
  const full = await rawDashboard(false, false, undefined, { light: false });
  assert.equal(full.extensions.items.length, 5);
  assert.deepEqual(full.extensions.counts, registry.getPublicSummary().counts);
});

/* ------------------------------------------------------------------ */
/* Item 3 — 主窗与托盘共用额度投影，托盘保留在队去重取前 4              */
/* ------------------------------------------------------------------ */

await test("main window and tray share one quota projection; tray keeps the in-queue top four", { timeout: 20000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-dedup-quota-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const minimaxRoot = path.join(dir, ".minimax");
  for (const [zone, token] of [["cn", "fixture-cn-token"], ["en", "fixture-en-token"]]) {
    const file = path.join(minimaxRoot, "auth", "prod", zone, "mcode-public", "auth.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ accessToken: token }));
  }
  const oldMiniMaxDir = process.env.MINIMAX_DATA_DIR;
  process.env.MINIMAX_DATA_DIR = minimaxRoot;
  t.after(() => { if (oldMiniMaxDir === undefined) delete process.env.MINIMAX_DATA_DIR; else process.env.MINIMAX_DATA_DIR = oldMiniMaxDir; });

  const env = { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_DATA_HOME: dir, CODEX_HOME: dir };
  const profiles = {
    codex: [{ id: "default" }, { id: "backup" }],
    qoder: [{ id: "default" }, { id: "second" }],
    minimax: [{ id: "default" }],
  };
  // 两个角色排同一个队列 → 双角色排队；同一账号的重复绑定用共享 chargeGroup 表达。
  const queue = [
    { engine: "codex", modelName: "gpt-5-codex", selectedBillingId: "default" },
    { engine: "codex", modelName: "gpt-5-codex", selectedBillingId: "backup" },
    { engine: "minimax", modelName: "m3.1", selectedBillingId: "default~cn" },
    { engine: "minimax", modelName: "m3.1", selectedBillingId: "default~en" },
    { engine: "kimi", modelName: "k2", selectedBillingId: "default" },
    { engine: "mimo", modelName: "m2", selectedBillingId: "default" },
    { engine: "qoder", modelName: "q", selectedBillingId: "default" },
    { engine: "qoder", modelName: "q", selectedBillingId: "second" },
    { engine: "agy", modelName: "a", selectedBillingId: "default" },
  ];
  const store = {
    dataDir: dir,
    settings: { channels: [], customCliEngines: [], cliAccountProfiles: profiles },
    getCliAccountProfiles: (id) => profiles[id] || [],
    getRoleConfig: () => ({ queue }),
  };

  const quotaCalls = { get: 0, refresh: 0 };
  const sharedChargeGroup = "charge-shared-codex";
  const quotas = {
    context: { env },
    beginProjection: () => "ticket",
    reconcileTargets: () => true,
    isCurrentTarget: () => true,
    refresh: () => { quotaCalls.refresh++; },
    get: (target) => {
      quotaCalls.get++;
      const snapshot = {
        status: "ok", displayMode: "dual_ring", usageKnown: true, stale: false,
        observedAt: "2030-01-01T00:00:00Z", primaryPct: 60, secondaryPct: 30,
        windows: [{ label: `${target.provider}-${target.region}-${target.profileId}`, unit: "percent", remainingPercent: 60 }],
      };
      // codex 的两个 profile 是同一张已验证计费账号的重复绑定。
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
    start: () => { quotaCalls.refresh++; },
  };

  const schedulerCalls = [];
  const ctx = {
    store, quotas, plugins,
    orchestrator: {
      quotaScheduler: {
        refreshMissing: () => { schedulerCalls.push("refreshMissing"); },
        ensureSafetyRefresh: () => { schedulerCalls.push("ensureSafetyRefresh"); },
      },
      getTraySummary: () => ({ settings: { enabled: true, lang: "zh" }, activeJobs: [] }),
    },
    getDomainVersions: () => ({ quotas: 7 }),
  };

  const get = async (handler, name) => {
    let body; let code;
    const res = { writeHead: (status) => { code = status; }, end: (value) => { body = value; } };
    await handler(ctx, { method: "GET" }, res, new URL("http://localhost/api/" + name), ["api", name]);
    return { code, body: body ? JSON.parse(body) : null };
  };
  const main = async () => {
    const result = await get(handleQuotasAndPlugins, "quotas");
    assert.equal(result.code, 200);
    return result.body;
  };
  const tray = async () => {
    const result = await get(handleLazyState, "tray-summary");
    assert.equal(result.code, 200);
    return result.body;
  };
  const expected = (items) => {
    ui.quotaItems = items;
    const projection = queueQuotaItems();
    ui.quotaItems = null;
    return projection;
  };

  const mainBody = await main();
  const items = mainBody.items;
  const inQueue = expected(items);
  assert.ok(inQueue.length > 4, `在队身份应多于 4 个，实际 ${inQueue.length}`);
  assert.ok(inQueue.some(row => row.region === "en"), "跨区样本必须含 EN 行");
  assert.ok(inQueue.some(row => row.engineId === "minimax" && row.region !== "en"), "跨区样本必须含 CN 行");
  assert.equal(inQueue.filter(row => row.chargeGroup === sharedChargeGroup).length, 1, "重复绑定必须折叠成一个身份");
  assert.ok(inQueue.some(row => row.profileId === "second"), "多账号样本必须保留第二个账号身份");
  const merged = inQueue.find(row => row.chargeGroup === sharedChargeGroup);
  assert.ok(merged, "重复绑定必须折叠成一个身份");
  assert.equal(merged.windows.length, 2, "折叠后的身份必须合并两个重复绑定的窗口");
  assert.ok(!items.some(row => row.pluginId === "workbuddy-quota" && row.inQueue), "未绑定插件不得进入在队投影");

  const trayBody = await tray();
  assert.equal(trayBody.quotaItems.length, 4, "托盘必须取前四");
  assert.deepEqual(trayBody.quotaItems, inQueue.slice(0, 4), "托盘必须与主窗在队投影同源且取前四");
  assert.deepEqual(schedulerCalls, ["refreshMissing", "ensureSafetyRefresh"], "只有 GET /api/quotas 可以调度刷新");

  // 插件失败：两端都不得崩，托盘仍与主窗同源。
  plugins.list = async () => { throw new Error("fixture list failure"); };
  const failedList = await main();
  assert.equal(failedList.ok, true);
  const trayFailedList = await tray();
  assert.deepEqual(trayFailedList.quotaItems, expected(failedList.items).slice(0, 4));
  assert.equal(schedulerCalls.length, 4, "托盘永不调度刷新");

  plugins.list = async () => [];
  plugins.quotaBindings = () => { throw new Error("fixture binding failure"); };
  const failedBindings = await main();
  const trayFailedBindings = await tray();
  assert.deepEqual(trayFailedBindings.quotaItems, expected(failedBindings.items).slice(0, 4));
  assert.equal(schedulerCalls.length, 6);

  // 主窗 3 次尝试后仍被取代 → 503；托盘不受影响。
  quotas.reconcileTargets = () => false;
  const superseded = await get(handleQuotasAndPlugins, "quotas");
  assert.equal(superseded.code, 503);
  assert.equal(superseded.body.error, "Quota snapshot superseded");
  quotas.reconcileTargets = () => true;

  // 零新增探测。
  assert.equal(quotaCalls.refresh, 0, "投影与托盘都不得触发新的额度探测");
});
