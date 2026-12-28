/**
 * 离线 UI 单测 — 本机 AI 宿主一键适配 + 设置页构建版本展示。
 *
 * 不起浏览器、不起守护进程：只 stub 出 ui-runtime 需要的最小 window/document 表面，
 * 然后直接调用真实渲染函数。`ensureUpstreamHosts()` 在没有 uiToken 的环境里必须保持静默
 * （零网络请求），否则这些用例会被真实 fetch 污染。
 */
import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
};
globalThis.document = { addEventListener() {} };
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.requestAnimationFrame = () => 0;

const { setState, ui } = await import("../src/desktop-ui/core/ui-state.js");
const { renderClientsPage, renderSetupModal } = await import("../src/desktop-ui/pages/upstreams/upstreams-view.js");
const { ensureUpstreamHosts } = await import("../src/desktop-ui/pages/upstreams/upstream-actions.js");
const { renderSettingsPage } = await import("../src/desktop-ui/pages/settings/settings-view.js");

const BUILD_DISPLAY = "2.0.0 (3910ef7 · 2026-12-19)";

function seed(overrides = {}) {
  setState({
    settings: { lang: "zh", pricing: {}, customCliEngines: [], models: [], channels: [] },
    clients: [
      {
        id: "lead-1",
        label: "Antigravity",
        enabled: true,
        leadTier: "normal",
        status: "connected",
        transport: "http",
        lastSeenAt: new Date().toISOString(),
        totalCalls: 3,
      },
    ],
    daemon: { host: "127.0.0.1", port: 3426 },
    dataDir: "C:/tmp/astand-hosts-ui",
    buildInfo: { display: BUILD_DISPLAY },
    ...overrides,
  });
  ui.clientSearch = "";
  ui.showDisabled = false;
  ui.tokenCache = {};
  ui.maskTokens = true;
  ui.modal = null;
  ui.setup = null;
  ui.setupTab = "prompt";
  ui.upstreamHosts = null;
  ui.upstreamHostsLoading = false;
  ui.upstreamHostsError = "";
  ui.upstreamHostBusy = "";
  ui.upstreamHostNotice = null;
}

const HOSTS = [
  { id: "antigravity", label: "Antigravity", iconKey: "antigravity", status: "configured" },
  { id: "cursor", label: "Cursor", iconKey: "cursor", status: "needs_update" },
  { id: "codex", label: "Codex", iconKey: "codex", status: "conflict", message: "<script>alert(1)</script>" },
  { id: "claude-code", label: "Claude Code", iconKey: "claude-code", status: "not_configured" },
  { id: "windsurf", label: "Windsurf", iconKey: "windsurf", status: "not_installed" },
];

test("upstreams page renders detected hosts, status pills, actions and escapes conflict text", { timeout: 15000 }, () => {
  seed();
  ui.upstreamHosts = HOSTS;
  const html = renderClientsPage();

  assert.match(html, /本机 AI 宿主一键适配/);
  for (const label of ["Antigravity", "Cursor", "Codex", "Claude Code"]) assert.ok(html.includes(label), `host ${label}`);
  for (const pill of ["已配置", "需更新", "存在冲突", "未配置"]) assert.ok(html.includes(pill), `pill ${pill}`);
  assert.ok(html.includes("MCP · 规则 · Skills"), "sub summary");

  assert.match(html, /data-action="configure-host" data-host="claude-code"/);
  assert.match(html, /data-action="configure-host" data-host="cursor"[^>]*data-transport="http"/);
  assert.match(html, /data-action="remove-host" data-host="antigravity"/);
  assert.match(html, /data-action="host-fallback-prompt" data-host="codex"/);
  assert.match(html, /data-action="refresh-hosts"/);

  // 冲突文案必须整体 HTML 转义，绝不能落成可执行脚本。
  assert.ok(!html.includes("<script>alert(1)</script>"), "raw XSS payload must never render");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "conflict message is escaped");

  // 未安装宿主折叠在 disclosure 里，页面保持清爽。
  assert.match(html, /<details class="hosts-missing">/);
  assert.ok(html.indexOf("Windsurf") > html.indexOf("hosts-missing"), "not_installed host stays collapsed");
  assert.doesNotMatch(html, /onclick=|onerror=/, "no inline event handlers");
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:\/\//i, "no external resource references");
});

test("#47 lead-tier controls and register entry survive the new hosts section", { timeout: 15000 }, () => {
  seed();
  ui.upstreamHosts = HOSTS;
  const html = renderClientsPage();
  assert.match(html, /data-action="set-lead-tier" data-client="lead-1" data-tier="strong"/);
  assert.match(html, /data-action="set-lead-tier" data-client="lead-1" data-tier="normal" aria-pressed="true"/);
  assert.ok(html.includes("强主脑") && html.includes("普通主脑"));
  assert.match(html, /data-action="open-register"/);
  assert.match(html, /data-action="toggle-client"/);
});

test("hosts card covers loading, empty and error-with-retry states", { timeout: 15000 }, () => {
  seed();
  ui.upstreamHostsLoading = true;
  assert.match(renderClientsPage(), /正在探测本机 AI 宿主/);

  seed();
  ui.upstreamHosts = [];
  assert.match(renderClientsPage(), /没有探测到本机 AI 宿主/);

  seed();
  ui.upstreamHostsError = "HTTP 404";
  const failed = renderClientsPage();
  assert.ok(failed.includes("读取本机宿主失败") && failed.includes("HTTP 404"));
  assert.match(failed, /data-action="refresh-hosts"/);
});

test("setup modal restores the 3 fallback tabs plus the one-click host strip", { timeout: 15000 }, () => {
  seed();
  ui.upstreamHosts = HOSTS;
  ui.setup = {
    clientId: "",
    clientName: "Antigravity",
    token: "tok",
    httpUrl: "http://127.0.0.1:3426/mcp",
    promptZh: "接入提示词",
    promptEn: "",
    httpConfigJson: '{"mcpServers":{"a-stand":{}}}',
    stdioBridgeConfigJson: '{"command":"node"}',
    stdioCommand: "node bridge.mjs",
  };

  for (const tab of ["prompt", "http", "stdio"]) {
    ui.setupTab = tab;
    const html = renderSetupModal();
    for (const id of ["prompt", "http", "stdio"]) {
      assert.match(html, new RegExp(`data-action="setup-tab" data-tab="${id}"`), `tab ${id} always rendered`);
    }
    assert.match(html, new RegExp(`class="tab active"[^>]*data-tab="${tab}"`), `tab ${tab} is active`);
    assert.match(html, /本机宿主一键直连/, "quick one-click strip");
    assert.match(html, /data-action="configure-host" data-host="claude-code"/);
  }

  ui.setupTab = "prompt";
  const prompt = renderSetupModal();
  assert.match(prompt, /data-action="copy-prompt"/);
  assert.ok(prompt.includes("接入提示词"));

  ui.setupTab = "http";
  const http = renderSetupModal();
  assert.match(http, /data-action="copy-http"/);
  assert.ok(http.includes("mcpServers"));

  ui.setupTab = "stdio";
  const stdio = renderSetupModal();
  assert.match(stdio, /data-action="copy-stdio"/);
  assert.ok(stdio.includes("node bridge.mjs"));

  // 冲突时引导回三个兜底标签页，且文案必须转义。
  ui.upstreamHostNotice = { hostId: "codex", kind: "conflict", message: "<img src=x onerror=alert(1)>" };
  const conflicted = renderSetupModal();
  assert.ok(conflicted.includes("检测到冲突"));
  assert.ok(!conflicted.includes("<img src=x onerror=alert(1)>"));
  assert.ok(conflicted.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.doesNotMatch(conflicted, /onclick=|onerror="?>/);
});

test("settings page shows the real build identifier, escaped", { timeout: 15000 }, () => {
  seed();
  const html = renderSettingsPage();
  assert.ok(html.includes("构建版本"), "build version label");
  assert.ok(html.includes(BUILD_DISPLAY), "state.buildInfo.display is rendered");
  assert.match(html, new RegExp(`title="${BUILD_DISPLAY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), "tooltip carries the same value");

  seed({ buildInfo: { display: '2.0.0 <script>alert(1)</script>' } });
  const escaped = renderSettingsPage();
  assert.ok(!escaped.includes("<script>alert(1)</script>"));
  assert.ok(escaped.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

  seed({ buildInfo: undefined, version: "2.0.1" });
  assert.ok(renderSettingsPage().includes("2.0.1"), "falls back to state.version");
});

test("ensureUpstreamHosts stays silent without a UI token (offline unit-test host)", { timeout: 15000 }, () => {
  seed();
  ensureUpstreamHosts();
  assert.equal(ui.upstreamHosts, null, "no fetch, cache untouched");
  assert.equal(ui.upstreamHostsLoading, false);
  assert.equal(ui.upstreamHostsError, "");
});

test("host card keeps the daemon's clientId on the fallback button and renders warnings", { timeout: 15000 }, () => {
  seed();
  ui.upstreamHosts = [
    {
      id: "codex",
      label: "Codex",
      iconKey: "codex",
      status: "conflict",
      clientId: "cli_123",
      warnings: ["检测到 AGENTS.override.md，它会覆盖 A.stand 写入的 AGENTS.md 规则块。", "<img src=x onerror=alert(1)>"],
    },
    { id: "cursor", label: "Cursor", iconKey: "cursor", status: "configured" },
  ];

  const html = renderClientsPage();
  assert.match(html, /data-action="host-fallback-prompt" data-host="codex" data-client="cli_123"/);
  // A host without an attributed slot must not emit an empty data-client attribute.
  assert.match(html, /data-action="host-fallback-prompt" data-host="cursor"(?![^>]*data-client)/);

  assert.ok(html.includes("AGENTS.override.md"), "the daemon warning is rendered");
  assert.match(html, /class="tag amber host-warn"/);
  assert.ok(!html.includes("<img src=x onerror=alert(1)>"), "warnings are escaped");
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));

  // The same payload renders identically in the setup modal's quick strip.
  ui.setup = { clientId: "", clientName: "Codex", token: "tok", httpUrl: "http://127.0.0.1:3426/mcp", promptZh: "p" };
  const modal = renderSetupModal();
  assert.match(modal, /data-action="host-fallback-prompt" data-host="codex" data-client="cli_123"/);
  assert.ok(modal.includes("AGENTS.override.md"));
});
