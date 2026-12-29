import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { esc } from "../src/desktop-ui/core/formatting.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";
import { createAccountSection, accountIdentity, accountPositionLabel } from "../src/desktop-ui/modals/cli-detail/accounts.js";
import { renderObservabilityPage } from "../src/desktop-ui/pages/observability/observability-view.js";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

/**
 * 白泽前端审查 P2/P3 回归（job_e7b078a9 剩余项）.
 *
 *  1. P2-1 已登录分组文字与分隔线必须用真实存在的令牌（深浅双主题皆可见）。
 *  2. P2-2 观测页链路中盒必须显示真实运行中的本地回环地址，且永不出现局域网 IP。
 *  3. P3   详情弹窗不得再出现「主账号 #1」文案，账号短码 tag 不带 `#` 前缀；
 *          观测页账号标签复用主/备N 顺位口径（不得回落裸「备」）。
 *  4. 收口：无身份账号（仅指纹）按主/备N 顺位显示，用户面不再出现 `#<指纹>`；
 *          全部 `var(--x)` 引用都有真实定义（00-tokens 双主题 / 本地组件 / 运行时注入）。
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const TIMEOUT = 20_000;
const LAN_IP = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;

function readStyle(name) {
  return fs.readFileSync(path.join(ROOT, "src", "desktop-ui", "styles", name), "utf8");
}

/** `--name` declarations of one CSS block (`selector { … }`). */
function blockVars(css, selector) {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `missing selector ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  const body = css.slice(open + 1, close);
  return new Set([...body.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
}

function ruleBody(css, selector) {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `missing selector ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  return css.slice(open + 1, close);
}

test("P2-1 供应商分隔线和标签令牌在深浅双主题都有定义，且仓库不再引用未定义令牌", { timeout: TIMEOUT }, () => {
  const tokens = readStyle("00-tokens.css");
  const light = blockVars(tokens, ":root");
  const dark = blockVars(tokens, 'html[data-theme="dark"]');

  const widget = readStyle("28-providers-zones.css");
  const used = [
    ...ruleBody(widget, ".pv-quota-line {").matchAll(/var\((--[\w-]+)/g),
    ...ruleBody(widget, ".pv-quota-divider {").matchAll(/var\((--[\w-]+)/g),
  ].map((match) => match[1]);

  assert.ok(used.length >= 2, "divider and label must both use the theme palette");
  for (const name of used) {
    assert.ok(light.has(name), `${name} must be defined in the light theme`);
    assert.ok(dark.has(name), `${name} must be defined in the dark theme`);
  }

  // The regression token was never declared anywhere in the repo.
  assert.doesNotMatch(widget, /var\(--line-strong\)/);
  assert.doesNotMatch(tokens, /--line-strong\s*:/);
  assert.doesNotMatch(tokens, /--line-strong\s*;/);
});

test("P2-2 链路中盒显示本地回环地址，且永不出现局域网 IP", { timeout: TIMEOUT }, () => {
  const now = Date.now();
  const baseState = {
    daemon: { host: "127.0.0.1", port: 18790, loopbackAddress: "127.0.0.1:18790" },
    clients: [{ id: "c1", name: "千问办公", iconKey: "qwen", connected: true }],
    engines: { codex: { status: "ready", installed: true, loggedIn: true } },
    cliSubModels: {},
    dshModels: [],
    codexModels: [],
    cliAccountProfiles: { codex: [{ id: "default", label: "", isDefault: true }] },
    settings: {
      usageMode: "effective",
      activeStrategyId: "max_quality",
      smartStrategies: [{ id: "max_quality", name: "质量拉满", nameEn: "Maximum quality" }],
      roles: { oracle: { queue: ["cli-codex-default"] }, hephaestus: { queue: ["cli-codex-default"] } },
      models: [{ id: "cli-codex-default", name: "GPT (Codex)", engine: "codex", mode: "cli", builtin: true }],
      channels: [],
      pricing: { defaultCacheMultiplier: 0.1, models: {} },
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
    recentJobs: [],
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
    setState(baseState);
    const html = renderObservabilityPage();

    // The address lives inside the hub box (Logo + A.stand + 地址 + 策略胶囊).
    const hub = html.match(/<div class="obs-flow-box obs-flow-hub">([\s\S]*?)<\/div>/);
    assert.ok(hub, "the hub box must exist");
    assert.match(hub[1], /A\./);
    assert.match(hub[1], /A\.stand/);
    assert.match(hub[1], /obs-hub-addr[^>]*>127\.0\.0\.1:18790</);
    assert.match(hub[1], /obs-policy-pill/);

    // Exactly one place shows it: the sidebar / tray never leak the gateway address.
    assert.equal(html.match(/127\.0\.0\.1:18790/g).length, 1);
    assert.doesNotMatch(html, LAN_IP);

    // A hostile / legacy payload may not smuggle a LAN address into the DOM.
    setState({
      ...baseState,
      daemon: { host: ["192", "168", "1", "50"].join("."), port: 18790, loopbackAddress: ["192", "168", "1", "50"].join(".") + ":18790" },
    });
    const hostile = renderObservabilityPage();
    assert.doesNotMatch(hostile, LAN_IP);
    assert.doesNotMatch(hostile, /192\.168/);
    assert.match(hostile, /obs-hub-addr[^>]*>127\.0\.0\.1:18790</);
  } finally {
    ui.quotaItems = null;
  }
});

test("P2-2/P3 观测页账号标签复用主/备N 顺位口径（不回落到裸「备」）", { timeout: TIMEOUT }, () => {
  const now = Date.now();
  const state = {
    daemon: { host: "127.0.0.1", port: 3426, loopbackAddress: "127.0.0.1:3426" },
    clients: [],
    engines: { codex: { status: "ready", installed: true, loggedIn: true } },
    cliSubModels: {},
    dshModels: [],
    codexModels: [],
    cliAccountProfiles: {
      codex: [
        { id: "default", label: "", isDefault: true },
        { id: "profile-a", label: "国际版" },
      ],
    },
    settings: {
      usageMode: "effective",
      activeStrategyId: "max_quality",
      smartStrategies: [{ id: "max_quality", name: "质量拉满", nameEn: "Maximum quality" }],
      roles: { oracle: { queue: ["cli-codex-default"] }, hephaestus: { queue: [] } },
      models: [{ id: "cli-codex-default", name: "GPT (Codex)", engine: "codex", mode: "cli", builtin: true }],
      channels: [],
      pricing: { defaultCacheMultiplier: 0.1, models: {} },
    },
    telemetry: {
      recent: [{
        ts: now, engine: "codex", role: "oracle", modelId: "cli-codex-default", modelName: "gpt-5.3",
        requests: 1, totalInputTokens: 1000, cachedInputTokens: 800, cacheReported: true, outputTokens: 200,
      }],
      byDay: [],
    },
    perf: {
      recent: [{ ts: new Date(now).toISOString(), engine: "codex", modelName: "gpt-5.3", status: "completed", elapsedMs: 900 }],
    },
    recentJobs: [],
  };

  ui.obsRange = "today";
  ui.obsCustom = { from: "", to: "" };
  ui.obsHeatMode = "tokens";
  ui.pricing = null;

  try {
    // The backup account is the live snapshot of the engine → it must read 备1, never 「备」.
    ui.quotaItems = [{
      engineId: "codex", profileId: "profile-a", displayMode: "dual_ring",
      windows: [{ windowDurationMins: 300, remainingPercent: 30 }],
    }];
    setState(state);
    const html = renderObservabilityPage();
    assert.match(html, /\(备1\)/);
    assert.doesNotMatch(html, /\(备\)/);

    // The default slot still reads 主.
    ui.quotaItems = [{
      engineId: "codex", profileId: "default", displayMode: "dual_ring",
      windows: [{ windowDurationMins: 300, remainingPercent: 30 }],
    }];
    setState(state);
    const main = renderObservabilityPage();
    assert.match(main, /\(主\)/);
  } finally {
    ui.quotaItems = null;
  }
});

test("P2-2 后端 /api/state 只投影 127.0.0.1:port 的本地网关地址", { timeout: TIMEOUT }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-hub-addr-"));
  const server = await createDaemonHttpServer({
    store: { dataDir: dir, getSettings: () => ({}), settings: {} },
    telemetry: { clear() {} },
    orchestrator: {
      getDashboardState: async () => ({ settings: {}, engines: {}, clients: [] }),
      getPerfSummary: () => null,
      subscribe: () => () => {},
      jobs: new Map(),
    },
    clientRegistry: { listPublic: () => [], subscribe: () => () => {} },
    port: 0,
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/state`, {
      headers: { "x-astand-ui-token": server.uiToken },
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.daemon.loopbackAddress, `127.0.0.1:${server.port}`);
    assert.equal(payload.daemon.host, "127.0.0.1");
    assert.doesNotMatch(JSON.stringify(payload.daemon), LAN_IP);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P3 详情弹窗不再出现「主账号 #1」文案，账号短码不带 # 前缀", { timeout: TIMEOUT }, () => {
  const L = (zh) => zh;
  const eng = { installed: true, extensible: true };
  const account = {
    loggedIn: true, status: "ready", email: "owner@example.test", planType: "plus",
    accountFingerprint: "deadbeef", lastLoginAt: "2026-12-07T12:34:56Z", modelCount: 0,
  };
  const state = {
    engines: { codebuddy: eng },
    cliAccounts: { codebuddy: account },
    cliAccountProfiles: { codebuddy: [{ id: "default", enabled: true, isDefault: true }] },
  };
  const ctx = {
    esc, L, iconSvg: () => "", engineLabel: (id) => id, getState: () => state,
    isMasked: () => false, maskText: (text) => text, roleQueue: () => [],
    engineCooldownModels: () => [], fmtCountdown: () => "",
    renderLoginBar: () => "", renderInstallBar: () => "", view: {},
  };
  const section = createAccountSection(ctx, { allDiscoveredModels: () => [] });

  try {
    const html = section.renderAccountsSection("codebuddy", eng);
    // Neither "#deadbeef" nor noisy raw hash tags clutter the simplified account row.
    assert.doesNotMatch(html, /#deadbeef/);
    assert.doesNotMatch(html, /title="账号短码">#/);

    // The unbound main account reads 「主账号（已解绑）」 — no "#1" slot number anywhere.
    const unboundState = {
      ...state,
      cliAccountProfiles: {},
      cliDefaultAccountUnbound: { codebuddy: true },
    };
    const unboundCtx = { ...ctx, getState: () => unboundState };
    const unboundSection = createAccountSection(unboundCtx, { allDiscoveredModels: () => [] });
    const unbound = unboundSection.renderAccountsSection("codebuddy", eng);
    assert.match(unbound, /主账号（已解绑）/);
    assert.doesNotMatch(unbound, /#1/);
    assert.doesNotMatch(unbound, /主账号 #/);
  } finally {
    ui.quotaItems = null;
  }
});

test("收口：无身份账号（仅指纹）按主/备N 顺位显示，用户面不再出现 # 指纹", { timeout: TIMEOUT }, () => {
  const L = (zh) => zh;
  const fingerprintOnly = { accountFingerprint: "0a1b2c3d" };

  // The helper itself: slot wording wins over the fingerprint, and no `#` ever leaves it.
  assert.equal(accountPositionLabel(0, L), "主");
  assert.equal(accountPositionLabel(2, L), "备2");
  assert.equal(accountIdentity("codebuddy", fingerprintOnly, (text) => text, L, "主"), "主");
  assert.equal(accountIdentity("codebuddy", fingerprintOnly, (text) => text, L, "备1"), "备1");
  assert.equal(accountIdentity("codebuddy", fingerprintOnly, (text) => text, L), "");
  assert.equal(
    accountIdentity("codebuddy", { email: "owner@example.test", ...fingerprintOnly }, (text) => text, L, "备1"),
    "owner@example.test",
    "a real identity still wins over the slot wording",
  );

  const eng = { installed: true, loggedIn: true, extensible: true };
  const state = {
    engines: { codebuddy: eng },
    cliAccounts: { codebuddy: { ...fingerprintOnly, loggedIn: true, status: "ready" } },
    cliAccountProfiles: {
      codebuddy: [
        { id: "default", enabled: true, isDefault: true },
        { id: "profile-b", enabled: true, accountFingerprint: "ffeeddcc" },
      ],
    },
  };
  const ctx = {
    esc, L, iconSvg: () => "", engineLabel: (id) => id, getState: () => state,
    isMasked: () => false, maskText: (text) => text, roleQueue: () => [],
    engineCooldownModels: () => [], fmtCountdown: () => "",
    renderLoginBar: () => "", renderInstallBar: () => "", view: {},
  };
  const section = createAccountSection(ctx, { allDiscoveredModels: () => [] });

  try {
    const html = section.renderAccountsSection("codebuddy", eng);
    // Neither the identity line nor any attribute may carry the legacy "#fingerprint".
    assert.doesNotMatch(html, /#0a1b2c3d/);
    assert.doesNotMatch(html, /#ffeeddcc/);
    // Slot wording stays the single pool-A source: 主 for the default row, 备1 for the backup.
    // #42a — the circle ITSELF speaks the slot word; the duplicated adjacent badge is gone.
    const rows = html.split('class="cli-detail-acc-row"').slice(1);
    assert.equal(rows.length, 2);
    assert.match(rows[0], /<span class="qw-initial">主<\/span>/);
    assert.match(rows[1], /<span class="qw-initial">备1<\/span>/);
    assert.doesNotMatch(html, /cd-acc-pos/);
    // A slot-only identity must not be duplicated into the name cell next to the slot badge.
    assert.match(rows[0], /data-action="cd-rename-profile"[\s\S]*?<span class="truncate">默认账号<\/span>/);
    assert.doesNotMatch(html, /账号短码">#/);
  } finally {
    ui.quotaItems = null;
  }
});

test("收口：styles 里每个 var(--x) 都有真实定义（双主题 / 本地组件 / 运行时注入）", { timeout: TIMEOUT }, () => {
  const styleDir = path.join(ROOT, "src", "desktop-ui", "styles");
  const css = new Map(
    fs.readdirSync(styleDir)
      .filter((name) => name.endsWith(".css"))
      .sort()
      .map((name) => [name, fs.readFileSync(path.join(styleDir, name), "utf8")]),
  );

  const tokens = css.get("00-tokens.css");
  assert.ok(tokens, "00-tokens.css must exist");
  const light = blockVars(tokens, ":root");
  const dark = blockVars(tokens, 'html[data-theme="dark"]');
  // Both themes must declare the very same token set (no theme-only gaps).
  assert.deepEqual([...light].filter((name) => !dark.has(name)), [], "light-only tokens");
  assert.deepEqual([...dark].filter((name) => !light.has(name)), [], "dark-only tokens");

  // Component-scoped tokens are declared by their own stylesheet (e.g. --switch-off-bg).
  const local = new Set();
  for (const [name, text] of css) {
    if (name === "00-tokens.css") continue;
    for (const match of text.matchAll(/(--[\w-]+)\s*:/g)) local.add(match[1]);
  }

  // Runtime-injected custom properties (e.g. --qw-size on the quota widget markup).
  const runtime = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) {
        for (const match of fs.readFileSync(full, "utf8").matchAll(/(--[\w-]+)\s*:/g)) runtime.add(match[1]);
      }
    }
  };
  walk(path.join(ROOT, "src", "desktop-ui"));

  const defined = new Set([...light, ...dark, ...local, ...runtime]);
  const missing = [];
  for (const [name, text] of css) {
    for (const match of text.matchAll(/var\(\s*(--[\w-]+)/g)) {
      if (!defined.has(match[1])) missing.push(`${name} → var(${match[1]})`);
    }
  }
  assert.deepEqual([...new Set(missing)], [], "referenced but undefined CSS variables");

  // The two dead tokens from the review must never come back.
  for (const dead of ["--bg-2", "--blue"]) {
    const pattern = new RegExp(`var\\(\\s*${dead}\\b`);
    const offenders = [...css].filter(([, text]) => pattern.test(text)).map(([name]) => name);
    assert.deepEqual(offenders, [], `${dead} has no definition and must not be referenced`);
  }

  // .channel-note paints with a token declared by both themes.
  const noteVars = [...ruleBody(css.get("33-quota-widget.css"), ".channel-note {").matchAll(/var\(\s*(--[\w-]+)/g)]
    .map((match) => match[1]);
  assert.ok(noteVars.length >= 2, ".channel-note must keep its background + text tokens");
  for (const name of noteVars) {
    assert.ok(light.has(name), `.channel-note: ${name} must exist in the light theme`);
    assert.ok(dark.has(name), `.channel-note: ${name} must exist in the dark theme`);
  }
});
