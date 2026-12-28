/**
 * Pool B Track 3 — frontend stability regressions (Items #3, #5, #6).
 *
 *  1. Observability: unreported engines (Doubao) show — / 未上报, while a mixed byDay
 *     day keeps CodeBuddy's exact In/Cache/Out/Cost/HitRate numbers.
 *  2. Single-account CLI detail: a sole promoted profile after unbinding #1 renders as
 *     the main account (no 备用 badge, no 备用账号 label) and the models section agrees
 *     with the header sign-in status (no 当前尚未登录 contradiction).
 *  3. ui-runtime: one write response is applied at most once (also while recovering),
 *     late GET /api/state cannot clobber, replayed SSE ticks are ignored, no-snapshot
 *     writes fall back to refreshState, and tray mode never touches the main window.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

import { esc } from "../src/desktop-ui/core/formatting.js";
import { createStateHttpCache, versionsApplied } from "../src/desktop-ui/core/state-http-cache.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";
import { createAccountSection } from "../src/desktop-ui/modals/cli-detail/accounts.js";
import { createModelSection } from "../src/desktop-ui/modals/cli-detail/models.js";
import { byDayRows, rowUsage } from "../src/desktop-ui/pages/observability/obs-metrics.js";
import { renderObservabilityPage } from "../src/desktop-ui/pages/observability/observability-view.js";

const TIMEOUT = { timeout: 20_000 };
const DAY = 86_400_000;
const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const TODAY_KEY = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

/* ------------------------------------------------------------------ */
/* Item #3 — observability reporting                                    */
/* ------------------------------------------------------------------ */

test("byDayRows keeps per-engine reporting on a mixed day", TIMEOUT, () => {
  const bounds = { from: Date.now() - DAY, to: Date.now() };
  const rows = byDayRows({
    byDay: [{
      date: TODAY_KEY,
      turns: 3,
      reportedTurns: 2,
      byEngine: {
        doubao: { turns: 1, totalInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        codebuddy: { turns: 2, totalInputTokens: 1000, cachedInputTokens: 800, outputTokens: 200 },
      },
    }],
  }, bounds);
  const doubao = rows.find((row) => row.engine === "doubao");
  const codebuddy = rows.find((row) => row.engine === "codebuddy");
  assert.ok(doubao && codebuddy);
  assert.equal(doubao.cacheReported, false, "all-zero legacy bucket on a mixed day stays unreported");
  assert.equal(rowUsage(doubao).reported, false);
  assert.equal(codebuddy.cacheReported, true);
  assert.equal(rowUsage(codebuddy).reported, true);

  // Explicit per-entry flags win over the legacy token heuristic.
  const flagged = byDayRows({
    byDay: [{
      date: TODAY_KEY,
      turns: 4,
      reportedTurns: 2,
      byModel: {
        "cli:a:m": { engine: "a", turns: 1, cacheReported: false, totalInputTokens: 500, cachedInputTokens: 100, outputTokens: 20 },
        "cli:b:m": { engine: "b", turns: 1, reportedTurns: 0, totalInputTokens: 500, cachedInputTokens: 100, outputTokens: 20 },
        "cli:c:m": { engine: "c", turns: 1, reportedTurns: 1, totalInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        "cli:d:m": { engine: "d", turns: 1, cacheReported: true, totalInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      },
    }],
  }, bounds);
  assert.equal(flagged.find((row) => row.engine === "a").cacheReported, false);
  assert.equal(flagged.find((row) => row.engine === "b").cacheReported, false);
  assert.equal(flagged.find((row) => row.engine === "c").cacheReported, true);
  assert.equal(flagged.find((row) => row.engine === "d").cacheReported, true);

  // rowUsage: cacheReported:false always wins; explicit tokens without a false flag report.
  assert.equal(rowUsage({ cacheReported: false, totalInputTokens: 100, cachedInputTokens: 50, outputTokens: 10 }).reported, false);
  assert.equal(rowUsage({ cacheReported: true }).reported, true);
  assert.equal(rowUsage({ totalInputTokens: 0 }).reported, true);
  assert.equal(rowUsage({}).reported, false);
});

test("observability renders Doubao as — / 未上报 and CodeBuddy with exact numbers", TIMEOUT, () => {
  setState({
    daemon: { host: "127.0.0.1", port: 18790, loopbackAddress: "127.0.0.1:18790" },
    clients: [],
    engines: { codebuddy: { status: "ready", installed: true, loggedIn: true } },
    cliSubModels: {},
    dshModels: [],
    codexModels: [],
    settings: {
      lang: "zh",
      usageMode: "effective",
      models: [],
      channels: [],
      pricing: { defaultCacheMultiplier: 0.1, models: { "cli:codebuddy:m1": { inputPer1M: 1000, outputPer1M: 2000, cacheReadPer1M: 500 } } },
      roles: { oracle: { queue: [] }, hephaestus: { queue: [] } },
    },
    telemetry: {
      recent: [],
      byDay: [{
        date: TODAY_KEY,
        turns: 3,
        reportedTurns: 2,
        byModel: {
          "cli:codebuddy:m1": { engine: "codebuddy", turns: 2, totalInputTokens: 1000, cachedInputTokens: 800, outputTokens: 200 },
          "cli:doubao:m2": { engine: "doubao", turns: 1, totalInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        },
      }],
    },
    perf: { recent: [] },
    recentJobs: [],
  });
  ui.pricing = null;
  ui.obsRange = "7d";
  ui.obsCustom = { from: "", to: "" };
  ui.obsHeatMode = "tokens";
  ui.obsCalendarOpen = false;
  try {
    const html = renderObservabilityPage();
    const rows = html.split('<div class="obs-engine-row">').slice(1);
    const doubaoRow = rows.find((row) => row.includes("doubao"));
    const codebuddyRow = rows.find((row) => row.includes("codebuddy"));
    assert.ok(doubaoRow, "Doubao engine row must render");
    assert.ok(codebuddyRow, "CodeBuddy engine row must render");

    // Doubao: no fake zero metrics/cost; requests stay visible; 未上报 tag in the right slot.
    assert.doesNotMatch(doubaoRow, /¥0\.00/);
    assert.match(doubaoRow, /<em>输入<\/em>—</);
    assert.match(doubaoRow, /<em>缓存<\/em>—</);
    assert.match(doubaoRow, /<em>输出<\/em>—</);
    assert.match(doubaoRow, /<em>请求数<\/em>1</);
    assert.match(doubaoRow, /<span class="nums">—<\/span>/);
    assert.match(doubaoRow, /class="tag plain" title="上游未上报用量">未上报</);

    // CodeBuddy: exact compact numbers, cost ¥1.00, hit rate 80.0%.
    assert.match(codebuddyRow, /<em>输入<\/em>200</);
    assert.match(codebuddyRow, /<em>缓存<\/em>800</);
    assert.match(codebuddyRow, /<em>输出<\/em>200</);
    assert.match(codebuddyRow, /<em>请求数<\/em>2</);
    assert.match(codebuddyRow, /<span class="nums">¥1\.00<\/span>/);
    assert.match(codebuddyRow, /class="tag green nums">80\.0%</);
  } finally {
    ui.pricing = null;
    ui.obsRange = "today";
  }
});

/* ------------------------------------------------------------------ */
/* Item #5 — single-account detail & unified sign-in status             */
/* ------------------------------------------------------------------ */

test("sole promoted account renders as primary and models section stays signed in", TIMEOUT, () => {
  const L = (zh) => zh;
  const eid = "doubao";
  const promoted = {
    id: "profile-promoted",
    label: "备用账号",
    enabled: true,
    loggedIn: true,
    isPrimary: true,
    isSoleAccount: true,
    promotedPrimary: true,
  };
  const state = {
    engines: { [eid]: { installed: true, extensible: true, loggedIn: true } },
    cliAccounts: { [eid]: { status: "logged_out", loggedIn: false, checkedAt: "2026-12-20T00:00:00.000Z" } },
    cliAccountProfiles: { [eid]: [promoted] },
    cliDefaultAccountUnbound: { [eid]: true },
    cliSubModels: { [eid]: [{ id: "cli:doubao:5101", modelName: "5101", displayName: "5101" }] },
    settings: { models: [], cliAccountProfiles: { [eid]: [promoted] } },
  };
  const view = { accountsData: null, modelTab: "all", selectedSet: null, renameNotes: new Map(), diagOpen: new Set() };
  const ctx = {
    esc,
    L,
    isEn: () => false,
    iconSvg: () => "",
    engineLabel: () => "豆包 CLI",
    getState: () => state,
    isMasked: () => false,
    maskText: (text) => text,
    roleQueue: () => [],
    renderLoginBar: () => "",
    renderInstallBar: () => "",
    view,
  };
  ui.quotaItems = null;
  try {
    const accountsHtml = createAccountSection(ctx, { allDiscoveredModels: () => [] }).renderAccountsSection(eid, state.engines[eid]);
    assert.match(accountsHtml, /data-cd-acc-row="profile-promoted"/);
    assert.match(accountsHtml, /默认账号/);
    assert.match(accountsHtml, /已登录/);
    // No 备用 / Backup badge and no raw 备用账号 label for the sole remaining account.
    assert.doesNotMatch(accountsHtml, /备用/);
    assert.doesNotMatch(accountsHtml, /Backup/);
    // Backend-default slot actions are not hijacked; isolated profile actions remain.
    assert.match(accountsHtml, /data-action="cd-toggle-profile"/);
    assert.match(accountsHtml, /data-action="cd-del-profile"/);
    assert.doesNotMatch(accountsHtml, /data-action="cd-unbind-default"/);

    const modelsHtml = createModelSection(ctx).renderModelsSection(eid);
    assert.doesNotMatch(modelsHtml, /当前尚未登录/);
    assert.doesNotMatch(modelsHtml, /Not signed in yet/);
    assert.match(modelsHtml, /cli-model-pill/);

    // Control: a genuinely logged-out engine (all evidence logged out) still shows the notice.
    const loggedOutState = {
      ...state,
      engines: { [eid]: { installed: true, extensible: true, loggedIn: false, status: "unauthenticated" } },
      cliAccounts: { [eid]: { status: "logged_out", loggedIn: false, checkedAt: "2026-12-20T00:00:00.000Z" } },
      cliAccountProfiles: { [eid]: [{ id: "profile-promoted", label: "默认账号", enabled: true, loggedIn: false, status: "logged_out" }] },
    };
    const loggedOutModels = createModelSection({ ...ctx, getState: () => loggedOutState }).renderModelsSection(eid);
    assert.match(loggedOutModels, /当前尚未登录/);
  } finally {
    ui.quotaItems = null;
  }
});

/* ------------------------------------------------------------------ */
/* Item #6 — main window applies one write response at most once        */
/* ------------------------------------------------------------------ */

function createUiRuntimeHarness() {
  const strip = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "").replace(/export (?=(async )?function|const)/g, "");
  const replies = [];
  const requests = [];
  const timers = [];
  const frames = [];
  const counts = { setState: 0, onQuotaAccountState: 0, loadVisiblePanel: 0, renders: 0 };
  let domainCalls = 0;
  class Source {
    static latest;
    listeners = {};
    constructor() { Source.latest = this; }
    addEventListener(type, callback) { this.listeners[type] = callback; }
    close() {}
  }
  const context = vm.createContext({
    URL, URLSearchParams, Date, JSON, Object, Number, Math, Error, Boolean, WeakMap, Promise, Set,
    createStateHttpCache, versionsApplied,
    clearPanels() {}, mergePanels: (next) => next,
    loadVisiblePanel: () => { counts.loadVisiblePanel++; return Promise.resolve(); },
    configurePanels() {}, installCompositionTracking() {}, isComposing: () => false,
    state: null, ui: { page: "roles", authError: false, offline: false }, t: (key) => key,
    window: { matchMedia: () => ({}), location: { href: "http://localhost/?uiToken=token-a" } },
    location: { protocol: "http:", hostname: "localhost" }, document: {}, history: { replaceState() {} },
    sessionStorage: { setItem() {}, getItem: () => "" },
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout() {}, setInterval() {}, clearInterval() {}, EventSource: Source,
    fetch: async (url, options) => {
      requests.push({ url, options });
      const reply = replies.shift();
      assert.ok(reply, `unexpected fetch ${url}`);
      if (reply.wait) await reply.wait;
      return { status: reply.status, ok: reply.status === 200, headers: { get: () => reply.etag || null }, json: async () => reply.data };
    },
  });
  context.setState = (next) => { counts.setState++; context.state = next; };
  const prelude = strip("../src/desktop-ui/core/default-endpoint.js") + "\n"
    + strip("../src/desktop-ui/core/sse-connection.js") + "\n";
  vm.runInContext(prelude + strip("../src/desktop-ui/core/ui-runtime.js")
    + "\nglobalThis.subject = { api, applyPayload, saveSettings, refreshState, initializeUiToken, configureRuntime, connectEvents };",
    context);
  const runtime = context.subject;
  runtime.configureRuntime({
    render: () => { counts.renders++; },
    onDomainsChanged: () => { domainCalls++; },
    onActivityState: () => {},
    onQuotaAccountState: () => { counts.onQuotaAccountState++; },
    onQuotaAuthorizationLost() {},
  });
  const flush = () => { while (frames.length) frames.shift()(); };
  const snapshot = (marker, version) => ({ settings: { enabled: true, marker }, domainVersions: { settings: version } });
  return {
    context, runtime, replies, requests, timers, frames, counts, flush, snapshot, Source,
    get domainCalls() { return domainCalls; },
  };
}

test("main-window save applies once; late reads and SSE replays cannot clobber; tray skips", TIMEOUT, async () => {
  const h = createUiRuntimeHarness();
  const { runtime, replies, requests, timers, frames, counts, flush, snapshot, context } = h;
  runtime.initializeUiToken();
  runtime.connectEvents();

  // Baseline read.
  const beforeBaseline = counts.setState;
  replies.push({ status: 200, etag: '"a"', data: { settings: { enabled: true, marker: "initial" }, domainVersions: { settings: 0 } } });
  await runtime.refreshState();
  flush();
  assert.equal(context.state.settings.marker, "initial");
  assert.equal(counts.setState - beforeBaseline, 1);

  // 1) saveSettings applies its write snapshot exactly once even while offline / authError was set.
  for (const flag of ["offline", "authError"]) {
    context.ui[flag] = true;
    const base = { ...counts };
    const framesBefore = frames.length;
    replies.push({ status: 200, data: { ok: true, state: snapshot(`write-${flag}`, flag === "offline" ? 1 : 2) } });
    assert.equal(await runtime.saveSettings({ enabled: false }), true);
    assert.equal(context.state.settings.marker, `write-${flag}`);
    assert.equal(context.ui.offline, false);
    assert.equal(context.ui.authError, false);
    assert.equal(counts.setState - base.setState, 1, `${flag}: setState must run exactly once`);
    assert.equal(counts.onQuotaAccountState - base.onQuotaAccountState, 1, `${flag}: onQuotaAccountState once`);
    assert.equal(counts.loadVisiblePanel - base.loadVisiblePanel, 1, `${flag}: loadVisiblePanel once`);
    assert.equal(frames.length - framesBefore, 1, `${flag}: scheduleRender queues one frame`);
    flush();
    assert.equal(counts.renders - base.renders, 1, `${flag}: one render`);
  }

  // The exact same snapshot object is applied at most once per auth generation, even if
  // recovering is set again before the caller re-applies it.
  const sticky = snapshot("sticky", 3);
  runtime.applyPayload({ state: sticky });
  flush();
  const afterSticky = counts.setState;
  context.ui.offline = true;
  runtime.applyPayload({ state: sticky });
  assert.equal(counts.setState, afterSticky, "same snapshot object must not be re-applied while recovering");
  context.ui.offline = false;

  // 2) A late GET /api/state initiated before the write is discarded and cannot clobber.
  let releaseLate;
  const lateWait = new Promise((resolve) => { releaseLate = resolve; });
  replies.push({
    status: 200, etag: '"late"',
    data: { settings: { enabled: true, marker: "late-read" }, domainVersions: { settings: 9 } },
    wait: lateWait,
  });
  const lateRead = runtime.refreshState();
  await new Promise(setImmediate);
  replies.push({ status: 200, data: { ok: true, state: snapshot("newer-write", 10) } });
  assert.equal(await runtime.saveSettings({ enabled: true }), true);
  releaseLate();
  await lateRead;
  assert.equal(context.state.settings.marker, "newer-write", "late GET must not overwrite the newer write");
  flush();

  // 3) Delayed SSE replay with versions <= appliedDomainVersions is ignored entirely.
  const timersBefore = timers.length;
  const domainBefore = h.domainCalls;
  const rendersBefore = counts.renders;
  h.Source.latest.listeners.state_changed({ data: JSON.stringify({ domains: ["settings"], domainVersions: { settings: 10 } }) });
  h.Source.latest.listeners.state_changed({ data: JSON.stringify({ domains: ["settings"], domainVersions: { settings: 9 } }) });
  assert.equal(timers.length, timersBefore, "replayed SSE tick must not schedule a refresh");
  assert.equal(h.domainCalls, domainBefore, "replayed SSE tick must not trigger domain callbacks");
  assert.equal(context.state.settings.marker, "newer-write");
  flush();
  assert.equal(counts.renders, rendersBefore, "replayed SSE tick must not render");

  // 4) A write response without a state snapshot falls back to refreshState({ silent: true }).
  const requestsBefore = requests.length;
  replies.push({ status: 200, data: { ok: true } });
  replies.push({ status: 200, etag: '"b"', data: { settings: { enabled: true, marker: "fallback-read" }, domainVersions: { settings: 11 } } });
  assert.equal(await runtime.saveSettings({ lang: "en" }), true);
  assert.equal(requests.length, requestsBefore + 2, "no-snapshot write must re-read /api/state once");
  assert.ok(requests.at(-1).url.startsWith("/api/state"), "fallback must be GET /api/state");
  assert.equal(context.state.settings.marker, "fallback-read");

  // 5) Tray mode writes never apply or render main-window state.
  context.ui.trayMode = true;
  const trayBase = { ...counts };
  const trayFrames = frames.length;
  replies.push({ status: 200, data: { ok: true, state: snapshot("tray-write", 12) } });
  await runtime.api("/api/settings", { method: "POST", body: {} });
  assert.equal(context.state.settings.marker, "fallback-read", "tray write must not change main state");
  assert.deepEqual({ ...counts }, trayBase, "tray write must not apply or schedule renders");
  assert.equal(frames.length, trayFrames, "tray write must not queue a render frame");
  replies.push({ status: 200, data: { ok: true, state: snapshot("tray-save", 13) } });
  assert.equal(await runtime.saveSettings({ enabled: true }), true);
  assert.equal(context.state.settings.marker, "fallback-read", "tray saveSettings must stay inert");
  assert.deepEqual({ ...counts }, trayBase, "tray saveSettings must not apply or render");
  context.ui.trayMode = false;
});
