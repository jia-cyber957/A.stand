import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * #41 — 异常 / 主切备 / 熔断 3 处页面展示回归。
 *
 * 判定只认后端 accountCooldowns 的 kind/manualOnly/failStreak，绝不解析 reason 文本；
 * diagnostic 显示前必须 esc()；字段缺失（旧任务行）时优雅降级不显示新标记。
 */

const TIMEOUT = 20_000;

globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
};
globalThis.document = { addEventListener() {}, querySelector: () => null };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const fs = await import("node:fs");
const path = await import("node:path");
const { esc, fmtCountdown } = await import("../src/desktop-ui/core/formatting.js");
const uiStateModule = await import("../src/desktop-ui/core/ui-state.js");
const { setState, ui } = uiStateModule;
// `state` is a live module binding; read it through the namespace, never a destructured copy.
const currentState = () => uiStateModule.state;
const { accountScope: codexAccountScope } = await import("../src/engines/codex/quota.mjs");
const { resolveProfileDir } = await import("../src/core/cli-profiles/overlay.mjs");
const {
  legacyCodexProfileId, projectAccountRotations, resolveLegacyCooldownProfileIds,
} = await import("../src/core/orchestrator/cli-account-rotation.mjs");
const { createJobViewMethods } = await import("../src/core/orchestrator/job-view.mjs");
const {
  accountCooldownRows, cooldownTone, engineModelIds, isCircuitRow, relayAccountIndexes, slotCooldownDisplay,
} = await import("../src/desktop-ui/pages/roles/cooldown-display.js");
const { handleRoleAction } = await import("../src/desktop-ui/pages/roles/role-actions.js");
const { renderRolesPage } = await import("../src/desktop-ui/pages/roles/roles-view.js");
const { renderProviderCard } = await import("../src/desktop-ui/pages/providers/provider-cards.js");
const { createAccountSection } = await import("../src/desktop-ui/modals/cli-detail/accounts.js");
const { renderObservabilityPage } = await import("../src/desktop-ui/pages/observability/observability-view.js");

const NOW = Date.now();
const MODEL = "cli-codex-5";
const PROFILES = ["default", "profile-a"];

function codexState(accountCooldowns, extra = {}) {
  return {
    settings: {
      lang: "zh",
      usageMode: "effective",
      activeStrategyId: "",
      smartStrategies: [],
      customCliEngines: [],
      models: [{ id: MODEL, engine: "codex", name: "GPT-5 Codex" }],
      channels: [],
      pricing: { defaultCacheMultiplier: 0.1, models: {} },
      roles: {
        oracle: { modelId: MODEL, queue: [MODEL], queueTiers: {} },
        hephaestus: { modelId: MODEL, queue: [MODEL], queueTiers: {} },
      },
    },
    cliModelWhitelist: {},
    cliAccountProfiles: {
      codex: [
        { id: "default", label: "", enabled: true, isDefault: true },
        { id: "profile-a", label: "备用", enabled: true, loggedIn: true },
      ],
    },
    engines: { codex: { installed: true, extensible: true, status: "ready", loggedIn: true } },
    cliAccounts: { codex: { loggedIn: true, status: "ready" } },
    codexModels: [{ id: MODEL, displayName: "GPT-5 Codex", modelName: "gpt-5-codex", isDefault: true }],
    cliSubModels: {},
    dshModels: [],
    cooldowns: {},
    accountCooldowns,
    sessions: [],
    cliEnginesMeta: {},
    telemetry: { recent: [], byDay: [] },
    perf: { recent: [] },
    recentJobs: [],
    daemon: { host: "127.0.0.1", port: 18790, loopbackAddress: "127.0.0.1:18790" },
    clients: [],
    ...extra,
  };
}

function resetUi() {
  ui.picker = null;
  ui.quotaItems = [];
  ui.tierSaving = "";
  ui.queueSaving = false;
  ui.rulesDraft = {};
  ui.rulesOpen = {};
  ui.cooldownDiagOpen = new Set();
  ui.obsRunsExpanded = false;
  ui.obsRunOpen = "";
  ui.obsRange = "today";
  ui.obsCustom = { from: "", to: "" };
  ui.obsHeatMode = "tokens";
  ui.pricing = null;
}

test("#41 判定只认 kind/manualOnly：reason 文本再像硬墙也不误判红", { timeout: TIMEOUT }, () => {
  resetUi();
  // reason 说 auth，但 kind 是 quota → 黄点（额度），绝不解析文本。
  const tricky = { modelId: MODEL, profileId: "default", reason: "account_auth_failed", kind: "quota", manualOnly: false, untilMs: NOW + 60_000 };
  assert.equal(cooldownTone(tricky), "warn");
  // kind=auth 即使 reason 含糊 → 红点。
  assert.equal(cooldownTone({ ...tricky, kind: "auth", reason: "something" }), "hard");
  assert.equal(cooldownTone({ ...tricky, kind: "billing" }), "warn");
  assert.equal(isCircuitRow({ kind: "transient", failStreak: 3 }), true);
  assert.equal(isCircuitRow({ kind: "transient", failStreak: 2 }), false);

  const state = codexState([tricky]);
  const rows = accountCooldownRows(state, MODEL);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "quota");
});

test("#41 角色页：全部账号冷却才显示子状态行，且跨角色同步", { timeout: TIMEOUT }, () => {
  resetUi();
  const rows = [
    { modelId: MODEL, profileId: "default", kind: "quota", manualOnly: false, untilMs: NOW + 12 * 60_000, diagnostic: "quota <script>alert(1)</script> done" },
    { modelId: MODEL, profileId: "profile-a", kind: "auth", manualOnly: true, untilMs: null, diagnostic: "401 token expired" },
  ];
  setState(codexState(rows));
  ui.cooldownDiagOpen = new Set([MODEL]);
  const html = renderRolesPage();
  // 两张角色卡都出现同一子状态行（跨角色同步）。
  assert.equal(html.split("role-cd-sub").length - 1 >= 2, true);
  assert.match(html, /全账号不可用/);
  assert.match(html, /主：额度耗尽/);
  assert.match(html, /备1：鉴权失效/);
  assert.match(html, /一键解除/);
  assert.match(html, /role-cd-dot red/);
  // 诊断已展开且已转义。
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  // 旧卡底冷却行已彻底移除。
  assert.doesNotMatch(html, /cooldown-row/);
});

test("#41 角色页：只有一个账号冷却（备号可用）时不显示子状态行；熔断单独触发", { timeout: TIMEOUT }, () => {
  resetUi();
  setState(codexState([
    { modelId: MODEL, profileId: "default", kind: "quota", manualOnly: false, untilMs: NOW + 60_000, diagnostic: "x" },
  ]));
  let html = renderRolesPage();
  assert.doesNotMatch(html, /role-cd-sub/);
  assert.doesNotMatch(html, /全账号不可用/);

  const display = slotCooldownDisplay(codexState([
    { modelId: MODEL, profileId: "default", kind: "transient", failStreak: 3, untilMs: NOW + 15 * 60_000 },
  ]), MODEL, "codex", PROFILES);
  assert.equal(display.show, true, "连败 3 次单独触发显示");
  assert.equal(display.circuit, true);
  assert.match(display.rightLabel, /连败熔断/);

  setState(codexState([
    { modelId: MODEL, profileId: "default", kind: "transient", failStreak: 3, untilMs: NOW + 15 * 60_000 },
  ]));
  html = renderRolesPage();
  assert.match(html, /role-cd-sub/);
  assert.match(html, /连败熔断/);
});

test("#41 旧 state.cooldowns 按模型兼容：accountCooldowns 缺失时仍显示", { timeout: TIMEOUT }, () => {
  resetUi();
  const state = codexState(undefined);
  state.accountCooldowns = undefined;
  state.cooldowns = { [MODEL]: { manualOnly: true, untilMs: null, reason: "balance_depleted" } };
  setState(state);
  const html = renderRolesPage();
  assert.match(html, /role-cd-sub/);
  assert.match(html, /一键解除/);
});

test("#41 供应商卡片：异常微点（虚线黄点 / 浅红红点）+ 接力备号亮环绿点", { timeout: TIMEOUT }, () => {
  resetUi();
  // 绿点只认已发生的实际接力：accountRotations 持久映射就是证据（#38）。
  setState(codexState([
    { modelId: MODEL, profileId: "default", kind: "quota", manualOnly: false, untilMs: NOW + 60_000 },
  ], { accountRotations: { [MODEL]: { engine: "codex", profileId: "profile-a" } } }));
  let html = renderProviderCard("codex");
  assert.match(html, /acc-tone-warn/);
  assert.match(html, /acc-dot amber/);
  assert.match(html, /acc-tone-live/);
  assert.match(html, /acc-dot live/);
  assert.match(html, /当前接力活跃中/);

  resetUi();
  setState(codexState([
    { modelId: MODEL, profileId: "default", kind: "auth", manualOnly: true, untilMs: null },
  ]));
  html = renderProviderCard("codex");
  assert.match(html, /acc-tone-hard/);
  assert.match(html, /acc-dot red/);
  assert.match(html, /鉴权失效/);
  // 无接力证据时不得预测绿点。
  assert.doesNotMatch(html, /acc-dot live/);
});

test("#41 接力下标：只认实际接力证据，不预测下一个可用备号", { timeout: TIMEOUT }, () => {
  resetUi();
  const accounts = [
    { profileId: "default", enabled: true, loggedIn: true },
    { profileId: "profile-a", enabled: true, loggedIn: true },
    { profileId: "profile-b", enabled: true, loggedIn: true },
  ];
  const modelIds = new Set([MODEL]);
  const cooledMainAndB1 = [
    { modelId: MODEL, profileId: "default", kind: "quota", manualOnly: false, untilMs: NOW + 60_000 },
    { modelId: MODEL, profileId: "profile-a", kind: "quota", manualOnly: false, untilMs: NOW + 60_000 },
  ];
  // 主+备1 都冷却但无实际接力证据 → 不给备2 绿点（禁止预测）。
  let s = codexState(cooledMainAndB1);
  assert.deepEqual([...relayAccountIndexes(s, "codex", accounts, modelIds)], []);
  // 持久接力映射指向备2 → 备2 亮绿（备2 未冷却）。
  s = codexState(cooledMainAndB1, { accountRotations: { [MODEL]: { engine: "codex", profileId: "profile-b" } } });
  assert.deepEqual([...relayAccountIndexes(s, "codex", accounts, modelIds)], [2]);
  // 活跃任务的实际 rotation 同样是证据。
  s = codexState(cooledMainAndB1, {
    activeJobs: [{ jobId: "j-run", engine: "codex", modelId: MODEL, rotation: { fromProfileId: "profile-a", toProfileId: "profile-b", kind: "quota" } }],
  });
  assert.deepEqual([...relayAccountIndexes(s, "codex", accounts, modelIds)], [2]);
  // 反例：主号健康、仅备1冷却 → 绝不给备2 预测绿点。
  s = codexState([
    { modelId: MODEL, profileId: "profile-a", kind: "quota", manualOnly: false, untilMs: NOW + 60_000 },
  ]);
  assert.deepEqual([...relayAccountIndexes(s, "codex", accounts, modelIds)], []);
  // 卡片层同断言：主号健康仅备1冷却时无绿点。
  setState(s);
  assert.doesNotMatch(renderProviderCard("codex"), /acc-dot live/);
  // 全可用且无证据 → 无接力。
  s = codexState([]);
  assert.deepEqual([...relayAccountIndexes(s, "codex", accounts, modelIds)], []);
  // 接力映射指向已冷却的备号本身 → 不亮绿（它只应显示冷却点）。
  s = codexState(cooledMainAndB1, { accountRotations: { [MODEL]: { engine: "codex", profileId: "profile-a" } } });
  assert.deepEqual([...relayAccountIndexes(s, "codex", accounts, modelIds)], []);
});

test("#41 详情弹窗：逐号单行说明 + 折叠脱敏诊断 + 一键解除，接力备号带接力中标", { timeout: TIMEOUT }, () => {
  resetUi();
  const eng = { installed: true, extensible: true, loggedIn: true };
  const localState = {
    engines: { codex: eng },
    cliAccounts: { codex: { loggedIn: true, status: "ready", email: "owner@example.test" } },
    cliAccountProfiles: {
      codex: [
        { id: "default", enabled: true, isDefault: true },
        { id: "profile-a", enabled: true, loggedIn: true, label: "alt@example.test" },
      ],
    },
    settings: { models: [{ id: MODEL, engine: "codex", name: "GPT-5 Codex" }] },
    cooldowns: {},
    // 实际接力证据（持久映射）——备号亮环/接力中标只认这个。
    accountRotations: { [MODEL]: { engine: "codex", profileId: "profile-a" } },
    accountCooldowns: [
      { modelId: MODEL, profileId: "default", kind: "auth", manualOnly: true, untilMs: null, diagnostic: "401 <b>expired</b> token" },
    ],
  };
  const diagKey = `${MODEL}:default`;
  const ctx = {
    esc, L: (zh) => zh, iconSvg: () => "", engineLabel: (id) => id, getState: () => localState,
    isMasked: () => false, maskText: (text) => text, roleQueue: () => [],
    renderLoginBar: () => "", renderInstallBar: () => "",
    view: { accountsData: null, diagOpen: new Set([diagKey]) },
  };
  const section = createAccountSection(ctx, { allDiscoveredModels: () => [] });
  const html = section.renderAccountsSection("codex", eng);
  assert.match(html, /cd-acc-note/);
  assert.match(html, /鉴权失效/);
  assert.match(html, /查看原始报错|收起/);
  assert.match(html, /一键解除/);
  assert.match(html, /data-profile="default"/);
  // 诊断展开且转义。
  assert.match(html, /cd-acc-diag/);
  assert.match(html, /401 &lt;b&gt;expired&lt;\/b&gt; token/);
  assert.doesNotMatch(html, /<b>expired<\/b>/);
  // 主号红点微标 + 备号接力亮环与「接力中」标。
  assert.match(html, /acc-tone-hard/);
  assert.match(html, /acc-tone-live/);
  assert.match(html, /接力中/);
  // 旧底部按模型冷却条已移除。
  assert.doesNotMatch(html, /cli-detail-cooldown/);
});

function obsJobs() {
  const base = [
    { jobId: "j-ok", role: "oracle", engine: "codex", modelDisplayName: "gpt-5.3", status: "completed", elapsedSec: 7.2, finishedAt: NOW, startedAt: NOW - 7200 },
    { jobId: "j-rot", role: "hephaestus", engine: "codex", modelDisplayName: "gpt-5.3", status: "completed", elapsedSec: 12.8, finishedAt: NOW - 60_000, startedAt: NOW - 72_800, rotation: { fromProfileId: "default", toProfileId: "profile-a", kind: "quota" }, diagnostic: "主号额度耗尽已切备" },
    { jobId: "j-tr", role: "oracle", engine: "doubao", modelDisplayName: "doubao-seed", status: "failed", elapsedSec: 14.1, finishedAt: NOW - 120_000, startedAt: NOW - 134_100, failureClass: "transient", error: "exitCode=4 第 1 次偶发退出" },
    { jobId: "j-ci", role: "hephaestus", engine: "codebuddy", modelDisplayName: "sonnet", status: "failed", elapsedSec: 23.4, finishedAt: NOW - 180_000, startedAt: NOW - 203_400, failureClass: "circuit", error: "exitCode=4 (3/3)" },
    { jobId: "j-ok2", role: "oracle", engine: "codex", modelDisplayName: "gpt-5.3", status: "completed", elapsedSec: 9.4, finishedAt: NOW - 240_000, startedAt: NOW - 249_400 },
    { jobId: "j-ok3", role: "oracle", engine: "codex", modelDisplayName: "gpt-5.3", status: "completed", elapsedSec: 18.2, finishedAt: NOW - 300_000, startedAt: NOW - 318_200 },
    { jobId: "j-ok4", role: "hephaestus", engine: "codex", modelDisplayName: "gpt-5.3", status: "completed", elapsedSec: 11.0, finishedAt: NOW - 360_000, startedAt: NOW - 371_000 },
  ];
  return base;
}

test("#41 观测近期运行记录：6 列 + 原位切备/偶发/熔断 + 点行展开 + 底部展开更多", { timeout: TIMEOUT }, () => {
  resetUi();
  const state = codexState([], { recentJobs: obsJobs() });
  state.cliAccountProfiles.codex.push({ id: "profile-a", enabled: true, loggedIn: true });
  setState(state);
  let html = renderObservabilityPage();
  assert.match(html, /obs-run-head6/);
  assert.match(html, /引擎·账号/);
  assert.match(html, />切备</);
  assert.match(html, />偶发</);
  assert.match(html, />熔断</);
  // 默认只显示 5 条，底部展开更多箭头。
  assert.equal(html.split("obs-run-row6").length - 1, 5);
  assert.match(html, /展开更多/);
  assert.match(html, /obs-toggle-runs/);
  assert.doesNotMatch(html, /obs-runs-scroll/);

  // 点开切备行看诊断。
  ui.obsRunOpen = "j-rot";
  html = renderObservabilityPage();
  assert.match(html, /obs-run-diag/);
  assert.match(html, /主号额度耗尽已切备/);

  // 展开全部：带内部滚轮 + 收起。
  ui.obsRunsExpanded = true;
  html = renderObservabilityPage();
  assert.equal(html.split("obs-run-row6").length - 1, 7);
  assert.match(html, /obs-runs-scroll/);
  assert.match(html, /收起/);
});

test("#41 返工阻塞：生产形态 state（无顶层 models）下 doubao 模型只登记在 settings.models 也能亮微点", { timeout: TIMEOUT }, () => {
  resetUi();
  const DM1 = "cli:doubao:seed-code";
  const DM2 = "cli:doubao:seed-lite";
  const state = codexState([
    { modelId: DM1, profileId: "default", kind: "quota", manualOnly: false, untilMs: NOW + 30 * 60_000 },
    { modelId: DM2, profileId: "default", kind: "auth", manualOnly: true, untilMs: null },
  ]);
  // 生产形态：/api/state 没有顶层 models，模型只在 settings.models（+ cliSubModels）。
  delete state.models;
  state.settings.models = [
    { id: DM1, engine: "doubao", name: "Seed Code" },
    { id: DM2, engine: "doubao", name: "Seed Lite" },
  ];
  state.engines.doubao = { installed: true, extensible: true, status: "ready", loggedIn: true };
  state.cliAccounts.doubao = { loggedIn: true, status: "ready" };
  state.cliAccountProfiles.doubao = [{ id: "default", enabled: true, isDefault: true }];
  state.cliSubModels = {};
  setState(state);
  assert.equal(engineModelIds(state, "doubao").has(DM1), true);
  assert.equal(engineModelIds(state, "doubao").has(DM2), true);
  const html = renderProviderCard("doubao");
  assert.match(html, /acc-tone-hard/, "auth 行存在时主号应为浅红硬墙微点");
  assert.match(html, /acc-dot red/);
  // tooltip 报第一行；色调由全部行决定（存在硬墙行即红）。
  assert.match(html, /额度耗尽/);
});

test("#41 返工阻塞：deepseek-harness 只认官方账号模型，自定义渠道模型不算到官方账号头上", { timeout: TIMEOUT }, () => {
  resetUi();
  const state = codexState([]);
  state.dshModels = [
    { id: "dsh-official-1", authType: "account" },
    { id: "dsh-official-2", providerId: "deepseek-account" },
    { id: "dsh-custom-1", authType: "api", providerId: "some-channel" },
    { id: "dsh-custom-2" },
  ];
  const ids = engineModelIds(state, "deepseek-harness");
  assert.equal(ids.has("dsh-official-1"), true);
  assert.equal(ids.has("dsh-official-2"), true);
  assert.equal(ids.has("dsh-custom-1"), false);
  assert.equal(ids.has("dsh-custom-2"), false);
});

test("#41 守界：观测只消费已脱敏 diagnostic；旧记录只有 raw error 时凭证形状绝不出 DOM", { timeout: TIMEOUT }, () => {
  resetUi();
  const state = codexState([], {
    recentJobs: [
      { jobId: "j-diag", role: "oracle", engine: "codex", modelDisplayName: "gpt-5.3", status: "failed", elapsedSec: 3, finishedAt: NOW, startedAt: NOW - 3000, failureClass: "hard_wall", diagnostic: "CLEAN-DIAG-ONLY" },
      { jobId: "j-raw", role: "oracle", engine: "codex", modelDisplayName: "gpt-5.3", status: "failed", elapsedSec: 2, finishedAt: NOW - 5000, startedAt: NOW - 7000, error: "Bearer eyJhbGciSECRETVALUE cookie=sessid=TOPSECRET99 https://user:PASSSECRET@example.com/x" },
    ],
  });
  setState(state);
  ui.obsRunOpen = "j-diag";
  const html = renderObservabilityPage();
  // 基本渲染保留：hard_wall 红标。
  assert.match(html, />硬墙</);
  // 已脱敏 diagnostic 正常展开。
  assert.match(html, /CLEAN-DIAG-ONLY/);
  // 只有 raw error 的旧记录：凭证形状一律不进 DOM（error 无等同脱敏保证，不回退）。
  assert.doesNotMatch(html, /SECRETVALUE/);
  assert.doesNotMatch(html, /TOPSECRET99/);
  assert.doesNotMatch(html, /PASSSECRET/);
});

test("#41 返工：一键解除遇到 404 cooldown_account_not_found 提示「该账号冷却已不存在」并刷新", { timeout: TIMEOUT }, async () => {
  resetUi();
  const initial = codexState([]);
  initial.settings.lang = "zh";
  setState(initial);
  // 真实 /api/state shape（顶层 settings）——刷新结果必须被真正应用到 state。
  const refreshed = codexState([]);
  refreshed.settings.lang = "en";
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes("/api/cooldowns/clear")) {
      return { ok: false, status: 404, json: async () => ({ ok: false, error: "cooldown_account_not_found" }) };
    }
    if (String(url).includes("/api/state")) {
      return { ok: true, status: 200, headers:new Headers(), json: async () => refreshed };
    }
    return { ok: true, status: 200, headers:new Headers(), json: async () => ({ updated: true }) };
  };
  globalThis.requestAnimationFrame = () => 0;
  try {
    await handleRoleAction("clear-cooldown", { dataset: { model: MODEL, profile: "profile-a" } });
    assert.equal(ui.toast, "该账号冷却已不存在");
    const clearCall = calls.find((c) => c.url.includes("/api/cooldowns/clear"));
    assert.ok(clearCall, "应调用精确解除接口");
    assert.deepEqual(JSON.parse(clearCall.options.body), { modelId: MODEL, profileId: "profile-a" });
    assert.ok(calls.some((c) => c.url.includes("/api/state")), "404 后应刷新 state");
    assert.equal(currentState().settings.lang, "en", "刷新返回的真实 state 已应用（标记 en 生效）");
  } finally {
    globalThis.fetch = originalFetch;
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    ui.toastTimer = null;
  }
});

test("#41 返工：普通 404（not_found）不走「已不存在」提示、不刷新，按正常报错", { timeout: TIMEOUT }, async () => {
  resetUi();
  ui.toast = "";
  const initial = codexState([]);
  initial.settings.lang = "zh";
  setState(initial);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes("/api/cooldowns/clear")) {
      return { ok: false, status: 404, json: async () => ({ ok: false, error: "not_found" }) };
    }
    const refreshed = codexState([]);
    refreshed.settings.lang = "en";
    return { ok: true, status: 200, headers:new Headers(), json: async () => refreshed };
  };
  globalThis.requestAnimationFrame = () => 0;
  try {
    await handleRoleAction("clear-cooldown", { dataset: { model: MODEL, profile: "profile-a" } });
    assert.notEqual(ui.toast, "该账号冷却已不存在");
    assert.equal(ui.toast, "not_found");
    assert.equal(calls.some((c) => c.url.includes("/api/state")), false, "普通 404 不应触发刷新");
    assert.equal(currentState().settings.lang, "zh", "state 未被刷新覆盖");
  } finally {
    globalThis.fetch = originalFetch;
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    ui.toastTimer = null;
    ui.toast = "";
  }
});

test("#41 观测降级：任务行还没有 rotation/failureClass 时只显示普通状态，不报错", { timeout: TIMEOUT }, () => {
  resetUi();
  const state = codexState([], {
    recentJobs: [{ jobId: "j1", role: "oracle", engine: "codex", modelDisplayName: "gpt-5.3", status: "completed", elapsedSec: 1, finishedAt: NOW, startedAt: NOW - 1000 }],
    perf: { recent: [{ ts: new Date(NOW).toISOString(), engine: "codex", modelName: "gpt-5.3", status: "completed", elapsedMs: 900 }] },
  });
  setState(state);
  const html = renderObservabilityPage();
  assert.match(html, /obs-run-row6/);
  assert.match(html, /已完成/);
  assert.doesNotMatch(html, /obs-toggle-runs"/);
  assert.doesNotMatch(html, />切备</);
});

test("#41 阻塞1：混合 settings.models（含自定义渠道）+ dshModels 时，卡片与弹窗都不得把自定义渠道冷却算到官方账号", { timeout: TIMEOUT }, () => {
  resetUi();
  const CUSTOM = "custom-channel-model-1";
  const OFFICIAL = "dsh:deepseek-account:deepseek-v4-pro";
  const s = codexState([
    { modelId: CUSTOM, profileId: "default", kind: "auth", manualOnly: true, untilMs: null, diagnostic: "custom channel auth failed" },
  ]);
  // Production /api/state shape: custom channel models are merged INTO settings.models
  // (engine deepseek-harness, mode api, channelId, source custom — see resolveChannelModel),
  // while the official slice lives in dshModels with official identity evidence.
  s.settings.models = [
    { id: OFFICIAL, engine: "deepseek-harness", mode: "api", authType: "account", providerId: "deepseek-account", source: "dsh" },
    { id: CUSTOM, engine: "deepseek-harness", mode: "api", channelId: "channel-xyz", source: "custom", providerId: "some-channel", name: "Custom 1" },
    { id: "custom-channel-model-2", engine: "deepseek-harness", mode: "api", channelId: "channel-xyz", authType: "api", providerId: "some-channel", name: "Custom 2" },
  ];
  s.dshModels = [
    { id: OFFICIAL, authType: "account", providerId: "deepseek-account" },
    { id: CUSTOM, authType: "api", providerId: "some-channel", channelId: "dsh:some-channel" },
  ];
  s.engines["deepseek-harness"] = { installed: true, extensible: true, status: "ready", loggedIn: true };
  s.cliAccounts["deepseek-harness"] = { loggedIn: true, status: "ready" };
  s.cliAccountProfiles["deepseek-harness"] = [{ id: "default", enabled: true, isDefault: true }];
  const ids = engineModelIds(s, "deepseek-harness");
  assert.equal(ids.has(CUSTOM), false, "自定义渠道模型不得进入官方模型集合");
  assert.equal(ids.has("custom-channel-model-2"), false);
  assert.equal(ids.has(OFFICIAL), true, "官方账号模型仍在集合内");
  setState(s);
  const card = renderProviderCard("deepseek-harness");
  assert.doesNotMatch(card, /acc-dot red/, "卡片不得因自定义渠道冷却亮红点");
  assert.doesNotMatch(card, /acc-tone-hard/);
  assert.doesNotMatch(card, /鉴权失效/);
  // 弹窗同样不得出现自定义渠道的说明/解除。
  const eng = { installed: true, extensible: true, loggedIn: true };
  const ctx = {
    esc, L: (zh) => zh, iconSvg: () => "", engineLabel: (id) => id, getState: () => s,
    isMasked: () => false, maskText: (text) => text, roleQueue: () => [],
    renderLoginBar: () => "", renderInstallBar: () => "",
    view: { accountsData: null, diagOpen: new Set() },
  };
  const modal = createAccountSection(ctx, { allDiscoveredModels: () => [] }).renderAccountsSection("deepseek-harness", eng);
  assert.doesNotMatch(modal, /cd-acc-note/, "弹窗不得为自定义渠道冷却渲染解除行");
  assert.doesNotMatch(modal, new RegExp(`data-model="${CUSTOM}"`));
  // 正向对照：官方模型冷却仍正常标到官方账号上（证明过滤不是把冷却全关掉）。
  setState({ ...s, accountCooldowns: [{ modelId: OFFICIAL, profileId: "default", kind: "auth", manualOnly: true, untilMs: null }] });
  const card2 = renderProviderCard("deepseek-harness");
  assert.match(card2, /acc-dot red/, "官方模型冷却时卡片应亮红点");
});

test("#41 阻塞2：宿主按账号目录精确分辨旧 Codex 桶；未知桶不标账号、只留槽位入口", { timeout: TIMEOUT }, () => {
  resetUi();
  const dataDir = path.join(process.cwd(), ".tmp41-fixture");
  const fakeStore = {
    dataDir,
    getCliAccountProfiles: (eid) => eid === "codex"
      ? [{ id: "default", enabled: true, isDefault: true }, { id: "profile-a", enabled: true }]
      : [],
  };
  const backupScope = codexAccountScope(resolveProfileDir(dataDir, "codex", "profile-a"));
  const unknownScope = codexAccountScope(resolveProfileDir(dataDir, "codex", "profile-unknown39"));
  const defaultScope = codexAccountScope(process.env.CODEX_HOME);
  assert.equal(legacyCodexProfileId(fakeStore, backupScope), "profile-a", "真实备号目录哈希精确命中备号");
  assert.equal(legacyCodexProfileId(fakeStore, defaultScope), "default", "原生主目录命中主号");
  assert.equal(legacyCodexProfileId(fakeStore, unknownScope), null, "未知哈希不猜账号");
  assert.equal(legacyCodexProfileId(fakeStore, "codex::profile-a"), null, "新式作用域不是旧桶，不走此路");
  const rows = resolveLegacyCooldownProfileIds(fakeStore, [
    { modelId: MODEL, accountScope: backupScope, profileId: null, kind: "auth" },
    { modelId: MODEL, accountScope: unknownScope, profileId: null, kind: "quota" },
  ]);
  assert.equal(rows[0].profileId, "profile-a");
  assert.equal(rows[0].accountScope, backupScope, "原 accountScope 保留供精确解除，存储 key 不变");
  assert.equal(rows[1].profileId, null, "未知桶保留未识别身份");
  // 安全 profileId：来自账号目录的既有 id，绝不是路径/secret。
  assert.doesNotMatch(String(rows[0].profileId), /[\\/:]/);
  // 投影结果（追加安全 profileId 后）：不误清同模型其他号——精确清除仍按原 scope/账号定位单桶。
  assert.equal(projectAccountRotations({
    cooldowns: { accountRotation: { [MODEL]: { engine: "codex", profileId: "profile-a" }, "gone-model": { engine: "codex", profileId: "missing" } } },
    getCliAccountProfiles: fakeStore.getCliAccountProfiles,
    getModelById: (id) => id === MODEL ? { id: MODEL, engine: "codex" } : null,
  })[MODEL].profileId, "profile-a");

  // UI 层（消费 dashboard 已分辨的 profileId）：备号桶标到备号，绝不标到主号。
  const resolved = codexState([
    { modelId: MODEL, accountScope: backupScope, profileId: "profile-a", kind: "auth", manualOnly: true, untilMs: null },
  ]);
  setState(resolved);
  const card = renderProviderCard("codex");
  assert.match(card, /acc-dot red/);
  const modalState = {
    engines: { codex: { installed: true, extensible: true, loggedIn: true } },
    cliAccounts: { codex: { loggedIn: true, status: "ready" } },
    cliAccountProfiles: { codex: [{ id: "default", enabled: true, isDefault: true }, { id: "profile-a", enabled: true, loggedIn: true, label: "alt" }] },
    settings: { models: [{ id: MODEL, engine: "codex", name: "GPT-5 Codex" }] },
    cooldowns: {}, accountCooldowns: resolved.accountCooldowns, accountRotations: {},
  };
  const mkCtx = (st) => ({
    esc, L: (zh) => zh, iconSvg: () => "", engineLabel: (id) => id, getState: () => st,
    isMasked: () => false, maskText: (t) => t, roleQueue: () => [],
    renderLoginBar: () => "", renderInstallBar: () => "",
    view: { accountsData: null, diagOpen: new Set() },
  });
  let modal = createAccountSection(mkCtx(modalState), { allDiscoveredModels: () => [] })
    .renderAccountsSection("codex", modalState.engines.codex);
  // 解除按钮只出现在备号行（携带已分辨的 profile-a），主行不得有精确解除按钮。
  assert.match(modal, /data-action="clear-cooldown"[^>]*data-profile="profile-a"/);
  assert.doesNotMatch(modal, /data-action="clear-cooldown"[^>]*data-profile="default"/);

  // 未知桶：主备卡片都不得因此亮点；弹窗只留槽位级入口（账号未确认），不在任何账号行下。
  const unknown = codexState([
    { modelId: MODEL, accountScope: unknownScope, profileId: null, kind: "auth", manualOnly: true, untilMs: null, diagnostic: "unknown bucket diag" },
  ]);
  setState(unknown);
  assert.doesNotMatch(renderProviderCard("codex"), /acc-dot red/, "未知桶不得标到主号或任何账号");
  modalState.accountCooldowns = unknown.accountCooldowns;
  modal = createAccountSection(mkCtx(modalState), { allDiscoveredModels: () => [] })
    .renderAccountsSection("codex", modalState.engines.codex);
  assert.match(modal, /账号未确认/, "未知桶保留槽位级入口");
  assert.ok(modal.includes(`data-scope="${unknownScope}"`), "槽位入口携带原 accountScope 精确解除");
  assert.match(modal, /data-action="clear-cooldown"[^>]*data-scope=/, "槽位入口本身是解除按钮");
  assert.doesNotMatch(modal, /data-action="clear-cooldown"[^>]*data-profile=/, "未知桶的解除不得归任何账号");
});

function jobViewHarness(dataDir) {
  const context = { store: { dataDir, settings: {}, getModelById: () => null }, jobs: new Map() };
  let methods;
  const ops = () => methods;
  methods = Object.fromEntries(Object.entries({
    ...createJobViewMethods(ops).private,
    timelineRow: () => ({}),
    outputPath: (id) => `${id}.out`,
    readCodexConfiguredModel: () => "",
    checkpointPath: (id) => `${id}.checkpoint`,
  }).map(([name, method]) => [name, typeof method === "function" ? method.bind(context) : method]));
  return methods;
}

test("#41 阻塞5：job-view 真实任务投影安全 diagnostic，喂给观测渲染后脱敏哨兵不泄漏", { timeout: TIMEOUT }, async () => {
  resetUi();
  const root = fs.mkdtempSync(path.join(process.cwd(), ".tmp41-jobview-"));
  try {
    const jobsDir = path.join(root, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const secret = "Bearer TOPSECRET41TOKEN cookie=sessid=TOPSECRET41";
    const safeText = "上游返回额度不足已切备";
    // 历史磁盘任务：只有 raw error（无 diagnostic 字段）+ 混入不安全 rotation 补充字段。
    fs.writeFileSync(path.join(jobsDir, "job_hist1.status.json"), JSON.stringify({
      jobId: "job_hist1", role: "oracle", engine: "codex", modelId: MODEL, modelDisplayName: "gpt-5.3",
      status: "failed", startedAt: NOW - 5000, finishedAt: NOW - 1000,
      error: `${safeText} ${secret} https://user:PASS41@example.com/x`,
      failureClass: "hard_wall",
      rotation: { fromProfileId: "default", toProfileId: "profile-a", kind: "quota", reason: "quota_depleted", rawDump: secret },
    }));
    const view = jobViewHarness(root);
    const diskRows = await view.readDiskRecentJobs(120, new Set(), Date.now());
    const hist = diskRows.find((r) => r.jobId === "job_hist1");
    assert.ok(hist, "历史任务应被投影");
    assert.match(hist.diagnostic || "", new RegExp(safeText));
    assert.doesNotMatch(hist.diagnostic || "", /TOPSECRET41|PASS41/);
    assert.match(hist.diagnostic || "", /\[redacted\]/);
    assert.equal(hist.rotation.rawDump, undefined, "rotation 只投影明确安全字段");
    assert.equal(hist.rotation.toProfileId, "profile-a");
    // 内存任务：同样走 summarizeJob 的公共投影。
    const mem = view.summarizeJob({
      jobId: "job_mem1", role: "oracle", engine: "codex", modelId: MODEL, modelDisplayName: "gpt-5.3",
      status: "failed", startedAt: NOW - 3000, finishedAt: NOW - 500, lastActivityAt: NOW - 500,
      activities: [], error: `${safeText} ${secret}`, failureClass: "circuit",
      rotation: { fromProfileId: "default", toProfileId: "profile-a", kind: "quota" },
    }, NOW);
    assert.match(mem.diagnostic || "", new RegExp(safeText));
    assert.doesNotMatch(mem.diagnostic || "", /TOPSECRET41/);
    // 真实投影值进观测渲染：点开旧记录，脱敏诊断可展开、哨兵不泄漏。
    setState(codexState([], { recentJobs: [hist, mem] }));
    ui.obsRunOpen = "job_hist1";
    const html = renderObservabilityPage();
    assert.match(html, /obs-run-diag/, "真实诊断（分类摘要之外）可以展开");
    assert.match(html, new RegExp(safeText));
    assert.match(html, /\[redacted\]/);
    assert.doesNotMatch(html, /TOPSECRET41|PASS41/);
    // 内存任务同样可展开且不泄漏。
    ui.obsRunOpen = "job_mem1";
    const html2 = renderObservabilityPage();
    assert.match(html2, /obs-run-diag/);
    assert.doesNotMatch(html2, /TOPSECRET41/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
