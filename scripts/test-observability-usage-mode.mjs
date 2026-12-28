import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RelayStore } from "../src/core/store.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { heatmapCells, summarize, usageTokens, weekWindow } from "../src/desktop-ui/pages/observability/obs-metrics.js";
import { renderObservabilityPage } from "../src/desktop-ui/pages/observability/observability-view.js";
import { renderPricingCard, usageModeOf } from "../src/desktop-ui/pages/settings/pricing-card.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";

const TEST_SETTINGS = {
  usageMode: "effective",
  models: [{ id: "cli-codex-default", name: "GPT (Codex)", engine: "codex", mode: "cli", builtin: true }],
  channels: [],
  pricing: { defaultCacheMultiplier: 0.1, models: {} },
};

function seedState(mode) {
  setState({
    codexModels: [],
    engines: {},
    cliSubModels: {},
    dshModels: [],
    // #53 — the legacy virtual-default id never enters the catalog; seed a real
    // canonical model so the pricing table has a row to render (assertions unchanged).
    settings: { ...TEST_SETTINGS, usageMode: mode, models: [{ id: "cli:codex:gpt-5-codex", name: "GPT (Codex)", engine: "codex", mode: "cli", builtin: true }] },
  });
  ui.pricing = null;
}

test("usageModeOf defaults safely", { timeout: 15000 }, () => {
  assert.equal(usageModeOf({ usageMode: "effective" }), "effective");
  assert.equal(usageModeOf({ usageMode: "raw" }), "raw");
  assert.equal(usageModeOf({ usageMode: "bogus" }), "effective");
  assert.equal(usageModeOf(undefined), "effective");
});

test("effective vs raw totals share the same raw cache breakdown", { timeout: 15000 }, () => {
  const config = { defaultCacheRatio: 0.1, models: {} };
  const rows = [{
    ts: Date.now(),
    engine: "codex",
    role: "oracle",
    requests: 1,
    totalInputTokens: 1000,
    cachedInputTokens: 800,
    cacheReported: true,
    outputTokens: 200,
  }];
  const summary = summarize(rows, config);
  assert.equal(summary.fresh, 200);
  assert.equal(summary.cached, 800);
  assert.equal(summary.output, 200);
  // 有效 = 新增输入 200 + 输出 200 + 缓存 800 × 0.1 = 480.
  assert.equal(usageTokens(summary, "effective"), 480);
  // 全额缓存 = 新增输入 200 + 输出 200 + 原始缓存 800 = 1200.
  assert.equal(usageTokens(summary, "raw"), 1200);
  assert.equal(summary.effective, 480);
  assert.equal(summary.rawTokens, 1200);
  assert.equal(summary.roleRequests.oracle, 1);
});

test("50-week heatmap window always yields 50 week columns", { timeout: 15000 }, () => {
  const config = { defaultCacheRatio: 0.1, models: {} };
  // Thursday noon local time — the Sunday/Monday boundary must still settle on 50 columns.
  const now = new Date(2026, 11, 10, 12, 0, 0).getTime();
  const cells = heatmapCells([], weekWindow(now, 50), "tokens", config);
  assert.equal(cells.weeks, 50);
  assert.equal(cells.cells.length, 350);
});

test("观测与统计 keeps ratio + price table fully editable under BOTH bases", { timeout: 20000 }, () => {
  for (const mode of ["effective", "raw"]) {
    seedState(mode);
    const html = renderPricingCard();

    assert.match(html, /id="settings-observability"/);
    assert.match(html, /观测与统计/);
    assert.match(html, /总消耗统计口径/);
    assert.match(html, /data-action="set-usage-mode" data-mode="effective"/);
    assert.match(html, /data-action="set-usage-mode" data-mode="raw"/);
    assert.match(
      html,
      new RegExp(`data-mode="${mode}" aria-pressed="true"`)
    );

    // Hard rule: no disabled / opacity / gray treatment anywhere in the card.
    assert.doesNotMatch(html, /\bdisabled\b/i, `${mode}: must not disable any control`);
    assert.doesNotMatch(html, /opacity/i, `${mode}: must not fade any control`);
    assert.doesNotMatch(html, /(?:is-disabled|opacity-|[-\s]muted\b|[-\s]gray\b|text-gray)/i, `${mode}: must not gray out any control`);

    // Default ratio and the 4 price cells stay present and editable.
    assert.match(html, /data-pricing-default="1"/);
    for (const field of ["input", "output", "cache", "ratio"]) {
      assert.match(html, new RegExp(`data-pricing-field="${field}"`));
    }
    assert.match(html, /data-pricing-table="1"/);
    assert.doesNotMatch(html, /<input[^>]*\bdisabled\b/i);
  }
});

test("观测页渲染：首卡随口径联动 + 三盒链路中盒显示本地回环地址", { timeout: 20000 }, () => {
  const now = Date.now();
  const baseState = {
    daemon: { host: "127.0.0.1", port: 18790, loopbackAddress: "127.0.0.1:18790" },
    clients: [{ id: "c1", name: "千问办公", iconKey: "qwen", connected: true }],
    engines: { codex: { status: "ready", installed: true, loggedIn: true } },
    cliSubModels: {},
    dshModels: [],
    codexModels: [],
    settings: {
      ...TEST_SETTINGS,
      activeStrategyId: "max_quality",
      smartStrategies: [{ id: "max_quality", name: "质量拉满", nameEn: "Maximum quality" }],
      roles: {
        oracle: { queue: ["cli-codex-default"] },
        hephaestus: { queue: ["cli-codex-default"] },
      },
    },
    telemetry: {
      recent: [{
        ts: now, engine: "codex", role: "oracle", modelId: "cli-codex-default", modelName: "gpt-5.3",
        requests: 1, totalInputTokens: 1000, cachedInputTokens: 800, cacheReported: true, outputTokens: 200,
      }],
      byDay: [],
    },
    perf: {
      recent: [{ ts: new Date(now).toISOString(), engine: "codex", modelName: "gpt-5.3", status: "completed", elapsedMs: 900, firstActivityMs: 840 }],
    },
    recentJobs: [{ jobId: "j1", startedAt: now, status: "failed", fallbackChain: [{ fromEngine: "a" }] }],
  };
  ui.obsRange = "today";
  ui.obsCustom = { from: "", to: "" };
  ui.obsHeatMode = "tokens";
  ui.pricing = null;
  ui.quotaItems = [{
    engineId: "codex", profileId: "default", displayMode: "dual_ring",
    windows: [
      { windowDurationMins: 300, remainingPercent: 22 },
      { windowDurationMins: 10080, remainingPercent: 78 },
    ],
  }];

  try {
    setState({ ...baseState, settings: { ...baseState.settings, usageMode: "effective" } });
    const effective = renderObservabilityPage();
    assert.match(effective, /kpi-label">有效总消耗</);
    assert.match(effective, /kpi-value">480</);
    assert.match(effective, /入 200 · 出 200 · 缓 800/);
    assert.match(effective, /统计设置/);
    assert.match(effective, /实时调用链路/);
    assert.match(effective, /A\.stand/);
    assert.match(effective, /实时 · 调度中枢正在路由/);
    assert.match(effective, /obs-flow-hub/);
    assert.match(effective, /obs-flow-down/);
    assert.match(effective, /50 周/);
    // The hub box shows the running loopback gateway address — and only ever a loopback one.
    assert.match(effective, /obs-hub-addr[^>]*>127\.0\.0\.1:18790</);
    assert.doesNotMatch(effective, /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/);
    assert.doesNotMatch(effective, /obs-chain-grid/);

    setState({ ...baseState, settings: { ...baseState.settings, usageMode: "raw" } });
    const raw = renderObservabilityPage();
    assert.match(raw, /kpi-label">总消耗</);
    assert.match(raw, /kpi-value">1,200</);
    assert.match(raw, /入 200 · 出 200 · 缓 800/);

    // Empty chain keeps the hub but offers an honest downstream empty state.
    setState({
      ...baseState,
      settings: { ...baseState.settings, usageMode: "effective", roles: { oracle: { queue: [] }, hephaestus: { queue: [] } } },
      telemetry: { recent: [], byDay: [] },
      perf: { recent: [] },
      recentJobs: [],
      clients: [],
    });
    const empty = renderObservabilityPage();
    assert.match(empty, /暂无调用 · 等待上游请求/);
    assert.match(empty, /obs-flow-empty/);
  } finally {
    ui.quotaItems = null;
  }
});

test("settings.usageMode persists and reloads from settings.json", { timeout: 20000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-usage-mode-"));
  try {
    const first = new RelayStore(dir);
    assert.equal(first.settings.usageMode, "effective");
    first.updateTopSettings({ usageMode: "raw" });
    const reloaded = new RelayStore(dir);
    assert.equal(reloaded.settings.usageMode, "raw");
    // Invalid values are ignored instead of poisoning the persisted setting.
    reloaded.updateTopSettings({ usageMode: "bogus" });
    assert.equal(reloaded.settings.usageMode, "raw");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("telemetry summary exposes the incremental raw/fresh cache fields", { timeout: 20000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-telemetry-"));
  try {
    const tel = new TelemetryLogger(dir);
    tel.record({
      engine: "codex",
      role: "oracle",
      cacheReported: true,
      totalInputTokens: 1000,
      cachedInputTokens: 800,
      outputTokens: 200,
      hitRate: 80,
    });
    const summary = tel.getSummary(5);
    assert.equal(summary.totalFreshTokens, 200);
    assert.equal(summary.totalCachedTokens, 800);
    assert.equal(summary.totalRawTokens, 1200);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
