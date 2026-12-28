import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";

const TIMEOUT = 20_000;
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
};
globalThis.document = { addEventListener() {}, querySelector: () => null, getElementById: () => null };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const { esc } = await import("../src/desktop-ui/core/formatting.js");
const { setState, ui } = await import("../src/desktop-ui/core/ui-state.js");
const { renderQuotaWidget, compactQuotaInlineText, quotaTipPayloadHtml } = await import("../src/desktop-ui/core/quota-widget.js");
const { computePortalPlacement, TOOLTIP_INSET } = await import("../src/desktop-ui/core/tooltip-portal.js");
const { normalizeTheme } = await import("../src/desktop-ui/core/ui-runtime.js");
const { createAccountSection, isAuthHardWall } = await import("../src/desktop-ui/modals/cli-detail/accounts.js");
const { createModelSection, modelPillLabels, dedupeDiscoveredModels } = await import("../src/desktop-ui/modals/cli-detail/models.js");
const { renderSettingsPage } = await import("../src/desktop-ui/pages/settings/settings-view.js");

const read = (p) => fs.readFileSync(path.resolve(p), "utf8");
function assertInside(plan, vw, vh) {
  assert.ok(plan.left >= TOOLTIP_INSET - 0.001, `left ${plan.left} >= 8`);
  assert.ok(plan.right <= vw - TOOLTIP_INSET + 0.001, `right ${plan.right} <= ${vw - 8}`);
  assert.ok(plan.top >= TOOLTIP_INSET - 0.001, `top ${plan.top} >= 8`);
  assert.ok(plan.bottom <= vh - TOOLTIP_INSET + 0.001, `bottom ${plan.bottom} <= ${vh - 8}`);
}

test("#48 inline quota is compact (<=8 chars) and detail lives only in Portal payload", { timeout: TIMEOUT }, () => {
  setState({ settings: { lang: "zh" }, cliAccountProfiles: { minimax: [{ id: "default", isDefault: true, enabled: true }] } });
  ui.quotaItems = [];
  const mm = {
    engineId: "minimax", profileId: "default", region: "cn", displayMode: "value_only", status: "ok",
    valueText: "6267.81 credits", expiresAt: "2026-12-31T00:00:00Z",
    expiryBatches: [{ amount: 67.81, unit: "credits", expiresAt: "2026-12-31" }, { amount: 6200, unit: "credits", expiresAt: "2027-01-31" }],
    windows: [{ label: "Credits", remaining: 6267.814, unit: "credits" }],
  };
  const inline = compactQuotaInlineText(mm);
  assert.ok(inline.length <= 8, `inline "${inline}" <= 8 chars`);
  assert.match(inline, /k$/);
  const html = renderQuotaWidget(mm, { variant: "mark", label: "MiniMax", size: 26 });
  const valueMatch = html.match(/<span class="qw-value">([^<]*)<\/span>/);
  assert.ok(valueMatch, "inline value span present");
  assert.ok(valueMatch[1].length <= 8, `rendered inline "${valueMatch[1]}" <= 8`);
  assert.doesNotMatch(html, /2026-12-31<\/span>/, "no long expiry dumped inline beside value");
  assert.doesNotMatch(html, /class="qw-tip"/, "no local .qw-tip bubble element");
  assert.doesNotMatch(html, /class="qw-expiry"/, "no inline expiry element");
  // Full detail only in the Portal payload (template).
  assert.match(html, /data-qw-tip="1"/);
  assert.match(html, /<template class="qw-tip-payload">/);
  const payload = quotaTipPayloadHtml("value_only", mm, { cardMode: false, items: [mm] });
  assert.match(payload, /6,267\.81|6267\.81/);
  assert.match(payload, /2026-12-31/);
  // Currency compact examples from the contract.
  assert.equal(compactQuotaInlineText({ valueText: "¥42.8", windows: [{ remaining: 42.8, unit: "CNY" }] }), "¥42.8");
  assert.ok(compactQuotaInlineText({ windows: [{ remainingPercent: 86 }] }).length <= 8);
});

test("#48 portal geometry flips and clamps >=8px on all edges", { timeout: TIMEOUT }, () => {
  const vp = { width: 800, height: 600 };
  const tip = { width: 200, height: 80 };
  // top edge (modal near top): must flip below
  let p = computePortalPlacement({ anchor: { left: 300, top: classesTop(), bottom: 40, width: 28, height: 28 }, tip, viewport: vp });
  function classesTop() { return 12; }
  assert.equal(p.placement, "below");
  assertInside(p, 800, 600);
  // left edge
  p = computePortalPlacement({ anchor: { left: 2, top: 200, bottom: 228, right: 30, width: 28, height: 28 }, tip, viewport: vp });
  assert.equal(p.left, TOOLTIP_INSET);
  assertInside(p, 800, 600);
  // right edge
  p = computePortalPlacement({ anchor: { left: 770, top: 200, bottom: 228, right: 798, width: 28, height: 28 }, tip, viewport: vp });
  assert.equal(p.right, 800 - TOOLTIP_INSET);
  assertInside(p, 800, 600);
  // bottom edge: stays above, clamped inside
  p = computePortalPlacement({ anchor: { left: 300, top: 560, bottom: 588, right: 328, width: 28, height: 28 }, tip, viewport: vp });
  assert.equal(p.placement, "above");
  assertInside(p, 800, 600);
  // modal near top but centered horizontally: still inside
  p = computePortalPlacement({ anchor: { left: 386, top: 8, bottom: 36, right: 414, width: 28, height: 28 }, tip, viewport: vp });
  assertInside(p, 800, 600);
  // oversized bubble: clamped width/height to viewport minus insets
  p = computePortalPlacement({ anchor: { left: 0, top: 0, bottom: 28, right: 28, width: 28, height: 28 }, tip: { width: 2000, height: 2000 }, viewport: vp });
  assertInside(p, 800, 600);
});

test("#48 system theme falls back to light; settings render has no system option", { timeout: TIMEOUT }, () => {
  assert.equal(normalizeTheme("system"), "light");
  assert.equal(normalizeTheme("dark"), "dark");
  assert.equal(normalizeTheme("light"), "light");
  assert.equal(normalizeTheme(undefined), "light");
  ui.theme = "system";
  setState({ settings: { lang: "zh", maxConcurrency: 3, models: [] }, daemon: {} });
  const html = renderSettingsPage();
  assert.doesNotMatch(html, /跟随系统/);
  assert.doesNotMatch(html, /data-theme="system"/);
  assert.match(html, /data-theme="light"/);
  assert.match(html, /data-theme="dark"/);
  assert.match(html, /浅色为默认，可切换深色。/);
  const runtime = read("src/desktop-ui/core/ui-runtime.js");
  assert.doesNotMatch(runtime, /themeSystem|prefers-color-scheme/, "runtime has no system/matchMedia theme path");
  const events = read("src/desktop-ui/core/ui-events.js");
  assert.doesNotMatch(events, /prefers-color-scheme/, "no media-query theme listener");
  const rust = read("desktop/src-tauri/src/main.rs");
  // The exit path may drain the daemon off the UI thread. Only exempt that one-shot worker.
  const shutdown = /std::thread::spawn\(move \|\| \{\s*daemon::kill_owned\(&app\.state::<daemon::DaemonState>\(\)\);\s*app\.exit\(0\);\s*\}\);/;
  assert.doesNotMatch(rust.replace(shutdown, ""), /start_theme_watcher|thread::spawn|from_millis\(250\)/, "no 250ms polling thread");
  assert.match(rust, /apply_saved_theme_once/, "startup reads saved theme once");
});

test("#48 CodeBuddy auth hard wall: amber/red pill + relogin, never green signed-in", { timeout: TIMEOUT }, () => {
  assert.equal(isAuthHardWall([{ kind: "auth" }], {}), true);
  assert.equal(isAuthHardWall([{ reason: "account_auth_failed", manualOnly: true }], {}), true);
  assert.equal(isAuthHardWall([{ kind: "quota", reason: "account_auth_failed" }], {}), false, "explicit quota kind wins over reason text");
  const eng = { installed: true, extensible: true, loggedIn: true };
  const localState = {
    engines: { codebuddy: eng },
    cliAccounts: { codebuddy: { loggedIn: true, status: "ready", email: "owner@example.test" } },
    cliAccountProfiles: { codebuddy: [{ id: "default", enabled: true, isDefault: true }] },
    settings: { lang: "zh", models: [{ id: "cli-codebuddy-hy", engine: "codebuddy", name: "Hy4 flash" }] },
    cliSubModels: { codebuddy: [{ id: "cli-codebuddy-hy", displayName: "Hy4 flash" }] },
    cooldowns: {},
    accountCooldowns: [{ modelId: "cli-codebuddy-hy", profileId: "default", kind: "auth", reason: "account_auth_failed", manualOnly: true, untilMs: null }],
  };
  const ctx = {
    esc, L: (zh) => zh, iconSvg: () => "", engineLabel: (id) => id, getState: () => localState,
    isMasked: () => false, maskText: (t) => t, roleQueue: () => [],
    renderLoginBar: () => "", renderInstallBar: () => "",
    view: { accountsData: null, diagOpen: new Set() },
  };
  const html = createAccountSection(ctx, { allDiscoveredModels: () => [] }).renderAccountsSection("codebuddy", eng);
  assert.match(html, /鉴权失效/);
  assert.match(html, /重新登录/);
  assert.doesNotMatch(html, /status-pill on[^>]*><span class="dot"><\/span>已登录/, "green signed-in pill must not coexist with auth failure");
  assert.doesNotMatch(html, />已登录</, "no green 已登录 text on the failed account row pill");
});

test("#48 discovered models: same-name entries get multiplier/id suffixes, dup ids collapse", { timeout: TIMEOUT }, () => {
  const pricing = { "hy4flash-free": { cacheMultiplier: 0 }, hy4flash: { cacheMultiplier: 0.03 } };
  const models = [
    { id: "hy4flash-free", displayName: "Hy4 flash", displayNameZh: "Hy4 flash" },
    { id: "hy4flash", displayName: "Hy4 flash", displayNameZh: "Hy4 flash" },
    { id: "hy4flash", displayName: "Hy4 flash", displayNameZh: "Hy4 flash" },
  ];
  assert.equal(dedupeDiscoveredModels(models).length, 2);
  const labels = modelPillLabels(models, (m) => m.displayName, pricing);
  assert.deepEqual(labels, ["Hy4 flash · x0.00", "Hy4 flash · x0.03"]);
  assert.equal(new Set(labels).size, labels.length, "no two identical pill labels");
  // Fallback to id when no multiplier is configured anywhere.
  const byId = modelPillLabels(models, (m) => m.displayName, {});
  assert.deepEqual(byId, ["Hy4 flash · hy4flash-free", "Hy4 flash · hy4flash"]);
  // And through the real section renderer: pills carry the suffixes.
  const st = {
    settings: { lang: "zh", pricing: { models: pricing }, models: [] },
    cliSubModels: { codebuddy: models },
  };
  const section = createModelSection({
    esc, L: (zh) => zh, isEn: () => false, iconSvg: () => "", getState: () => st,
    view: { modelTab: "all", selectedSet: new Set(models.map((m) => m.id)), accountsData: null },
  });
  const html = section.renderModelsSection("codebuddy");
  assert.match(html, /Hy4 flash · x0\.00/);
  assert.match(html, /Hy4 flash · x0\.03/);
  assert.equal((html.match(/Hy4 flash/g) || []).length, 2);
});

test("#48 CSS/template have exactly one global portal and no local absolute bubble", { timeout: TIMEOUT }, () => {
  const css = read("src/desktop-ui/styles/33-quota-widget.css");
  assert.match(css, /#astand-tooltip-portal\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*9999/, "portal is fixed 9999");
  assert.doesNotMatch(css, /\.qw-tip\s*\{/, "no local .qw-tip rule remains");
  assert.doesNotMatch(css, /\.qw-has-tip:hover/, "no hover-local bubble reveal remains");
  assert.match(css, /\.qw-value\s*\{[^}]*text-overflow:\s*ellipsis/, "inline value truncates");
  const tpl = read("src/desktop-ui/template.html");
  assert.equal((tpl.match(/id="astand-tooltip-portal"/g) || []).length, 1, "exactly one portal in template");
  const app = read("src/desktop-ui/app.js");
  assert.match(app, /installTooltipPortal\(\)/);
  assert.doesNotMatch(app, /installQuotaTipClamp/, "old local clamp installer no longer wired");
});
