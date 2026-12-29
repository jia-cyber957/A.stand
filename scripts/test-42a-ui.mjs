import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { renderQuotaMarkCell } from "../src/desktop-ui/core/queue-quota.js";
import { queueQuotaItems } from "../src/desktop-ui/core/quota-select.js";
import { computePickerPlacement, computePickerShiftLeft } from "../src/desktop-ui/core/quota-tip-clamp.js";
import { renderQuotaWidget, quotaExpiryText } from "../src/desktop-ui/core/quota-widget.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";
import { createPluginsView } from "../src/desktop-ui/pages/plugins/plugins-view.js";
import { renderPane } from "../src/desktop-ui/pages/activity/pane-view.js";
import { createActivityActions } from "../src/desktop-ui/pages/activity/actions.js";

/**
 * #42a — unified single-ring quota widget, queue dedupe, picker placement, effort tiers,
 * plugin list, drawer and local import, activity diagnostic entry.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT = 10_000;
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function useState() {
  setState({ settings: { lang: "zh" }, cliAccountProfiles: {} });
  ui.quotaItems = [];
}

test("dual_ring draws ONE circle with two arcs (no nested second ring)", { timeout: TIMEOUT }, () => {
  useState();
  const html = renderQuotaWidget({
    displayMode: "dual_ring", engineId: "codex", profileId: "default",
    windows: [
      { label: "5h", remainingPercent: 40, windowDurationMins: 300 },
      { label: "7d", remainingPercent: 80, windowDurationMins: 10080 },
    ],
  }, { variant: "mark", label: "Codex", size: 28 });
  assert.equal((html.match(/<svg class="qw-rings"/g) || []).length, 1);
  assert.equal((html.match(/class="qw-track"/g) || []).length, 2, "two split tracks with side gaps");
  assert.equal((html.match(/class="qw-arc/g) || []).length, 2, "two arcs on the same circle");
  assert.match(html, /stroke-dasharray="40\.00 100"/);
  assert.match(html, /stroke-dasharray="80\.00 100"/);
  assert.doesNotMatch(html, /scale\(0\.72\)/);
});

test("single_ring draws one full-span arc; none/value_only draw no ring and no fake green dot", { timeout: TIMEOUT }, () => {
  useState();
  const single = renderQuotaWidget({
    displayMode: "single_ring", windows: [{ label: "w", remainingPercent: 55 }],
  }, { variant: "mark", label: "Grok" });
  assert.equal((single.match(/class="qw-arc/g) || []).length, 1);

  const none = renderQuotaWidget({ displayMode: "none", windows: [] }, { variant: "mark", label: "Amp" });
  assert.doesNotMatch(none, /<svg/, "no quota API must not draw a ring");
  assert.doesNotMatch(none, /qw-dot/, "no fake-green healthy dot");

  const value = renderQuotaWidget({
    displayMode: "value_only", valueText: "$2.50",
    windows: [{ label: "bal", remaining: 2.5, unit: "$" }],
    expiresAt: "2027-01-15T00:00:00Z",
    expiryBatches: [{ amount: 10, unit: "积分", expiresAt: "2027-02-01" }],
  }, { variant: "account", label: "主" });
  assert.doesNotMatch(value, /<svg/);
  assert.doesNotMatch(value, /qw-dot/);
  assert.match(value, /\$2\.50/);
  assert.doesNotMatch(value, /qw-expiry/, "expiry must not be repeated inline");
  assert.match(value, /<template class="qw-tip-payload">.*2027-01-15/, "show expiry in the portal");
  assert.match(quotaExpiryText({ expiresAt: "2027-01-15T00:00:00Z" }), /2027-01-15/);
});

test("lone no-quota account speaks its brand initial instead of 主 (caller-driven)", { timeout: TIMEOUT }, () => {
  useState();
  const bare = renderQuotaWidget(
    { displayMode: "none", windows: [], engineId: "amp", profileId: "default" },
    { variant: "account", label: "主", initial: "Amp" },
  );
  assert.match(bare, /<span class="qw-initial">A<\/span>/);
  const roled = renderQuotaWidget(
    { displayMode: "none", windows: [], engineId: "amp", profileId: "default" },
    { variant: "account", label: "主" },
  );
  assert.match(roled, /<span class="qw-initial">主<\/span>/);
});

test("queue quota dedupes identical effective account+region across both roles", { timeout: TIMEOUT }, () => {
  useState();
  ui.quotaItems = [
    { engineId: "codex", profileId: "default", region: "global", inQueue: true },
    { engineId: "codex", profileId: "default", region: "global", inQueue: true },
    { engineId: "codex", profileId: "default", region: "cn", inQueue: true },
    { engineId: "codex", profileId: "profile-a", region: "global", inQueue: true },
    { engineId: "amp", profileId: "default", region: "default", inQueue: false },
  ];
  ui.quotaItems = ui.quotaItems.map(item => ({ ...item, displayMode: "single_ring", windows: [{ remainingPercent: 0 }] }));
  ui.quotaItems.unshift({ engineId: "junie", inQueue: true, displayMode: "none" },
    { engineId: "amp", inQueue: true, displayMode: "value_only", windows: [] });
  const items = queueQuotaItems();
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => `${i.profileId}/${i.region}`), ["default/global", "default/cn", "profile-a/global"]);
});

test("sidebar and tray share the same masked mark, amount and tooltip, without a fake ring", () => {
  useState();
  const wallet = { engineId: "amp", displayMode: "value_only", accountLabel: "private@example.com",
    valueText: "$2.50", windows: [{ unit: "USD", remaining: 2.5 }] };
  const previous = { privacyMask: ui.privacyMask, trayMode: ui.trayMode };
  try {
    ui.privacyMask = true;
    ui.trayMode = false;
    const side = renderQuotaMarkCell(wallet);
    ui.trayMode = true;
    const tray = renderQuotaMarkCell(wallet);
    assert.equal(side.slice(side.indexOf(">") + 1, side.lastIndexOf("</")), tray.slice(tray.indexOf(">") + 1, tray.lastIndexOf("</")));
    for (const html of [side, tray]) {
      assert.ok(html.includes('class="qw-value">$2.50</span>'));
      assert.match(html, /qw-mark.*qw-has-portal-tip/);
      assert.doesNotMatch(html, /qw-rings|qw-track|private@example/);
    }
    ui.privacyMask = false;
    assert.match(renderQuotaMarkCell(wallet), /private@example/);
    const buddy = { ...wallet, engineId: "codebuddy" };
    setState({ settings: { lang: "zh" }, cliEnginesMeta: { codebuddy: { labelZh: "CodeBuddy CLI" } } });
    ui.trayMode = false;
    const consoleMark = renderQuotaMarkCell(buddy);
    setState({ settings: { lang: "zh" } });
    ui.trayMode = true;
    for (const html of [consoleMark, renderQuotaMarkCell(buddy)]) {
      assert.match(html, /qw-tip-head">CodeBuddy · private@example/);
    }
  } finally { Object.assign(ui, previous); }
});

test("picker placement flips up near the bottom and un-clips the left edge", { timeout: TIMEOUT }, () => {
  assert.equal(computePickerPlacement({ anchorTop: 700, anchorBottom: 760, pickerHeight: 400, viewportHeight: 800 }).flipUp, true);
  assert.equal(computePickerPlacement({ anchorTop: 100, anchorBottom: 140, pickerHeight: 400, viewportHeight: 800 }).flipUp, false);
  assert.equal(computePickerPlacement({ anchorTop: 700, anchorBottom: 760, pickerHeight: 20, viewportHeight: 800 }).flipUp, false);
  assert.equal(computePickerShiftLeft({ left: 2, right: 300, viewportWidth: 1280 }), 6);
  assert.equal(computePickerShiftLeft({ left: 100, right: 1290, viewportWidth: 1280 }), -18);
  assert.equal(computePickerShiftLeft({ left: 100, right: 400, viewportWidth: 1280 }), 0);
});

test("picker flip-up is height-capped to the space above the nav bound, not the raw CSS cap", { timeout: TIMEOUT }, () => {
  // Regression (#42a final blocker): a flipped picker kept its 520px CSS cap,
  // so its top (and the search field) ran under the 38px topbar and was
  // clipped by the .content scroll box — only the search field's bottom edge
  // stayed visible and clickable area was unreachable.
  const plan = computePickerPlacement({ anchorTop: 540, anchorBottom: 580, pickerHeight: 520, viewportHeight: 800 });
  assert.equal(plan.flipUp, true);
  assert.equal(plan.maxHeight, 489, "capped to anchorTop - gap - (38px topbar + 8px inset)");
  assert.ok(plan.maxHeight >= 160, "cap leaves room for the search field plus a scrolling list");
  const below = computePickerPlacement({ anchorTop: 100, anchorBottom: 140, pickerHeight: 480, viewportHeight: 800 });
  assert.equal(below.flipUp, false);
  assert.equal(below.maxHeight, 480);
});

test("picker stays fully operable after every re-render and its search field keeps the keyboard focus key", { timeout: TIMEOUT }, () => {
  // Search typing re-renders the page zone (new picker node, no flip class);
  // app.js must re-clamp after patching or the flipped placement is lost.
  const app = read("src/desktop-ui/app.js");
  assert.match(app, /clampPickerPopover\(/, "app render re-clamps the picker after partition.patch");
  const roles = read("src/desktop-ui/pages/roles/roles-view.js");
  assert.match(roles, /data-focus-key="picker-search"/, "search input focus/selection survives re-renders via restoreFocus");
  // Long lists still scroll inside the capped popover instead of stretching it.
  const pickerCss = read("src/desktop-ui/styles/12-roles.css");
  assert.match(pickerCss, /\.model-picker \{[\s\S]*?overflow: hidden/, "popover itself clips to its capped height");
  assert.match(pickerCss, /\.picker-list \{[\s\S]*?overflow-y: auto/, "search-result list scrolls internally");
  const cascadeCss = read("src/desktop-ui/styles/25-model-picker.css");
  assert.match(cascadeCss, /\.cascade-body \{[\s\S]*?min-height: 0/, "cascade body can shrink under the cap");
  assert.match(cascadeCss, /\.cascade-left \{[\s\S]*?overflow-y: auto/, "engine pane scrolls internally");
  assert.match(cascadeCss, /\.cascade-right \{[\s\S]*?overflow-y: auto/, "model pane scrolls internally");
});

test("effort segmented control is the four #46 tiers (legacy off never offered)", { timeout: TIMEOUT }, () => {
  const roles = read("src/desktop-ui/pages/roles/roles-view.js");
  assert.match(roles, /\["low", t\("effortLow"\)\]/);
  assert.match(roles, /\["max", t\("effortMax"\)\]/);
  assert.doesNotMatch(roles, /\["off",/);
  assert.match(roles, /cfg\.effort === "off" \? "low"/, "legacy off normalizes to low for display");
  const translations = read("src/desktop-ui/core/translations.js");
  assert.match(translations, /effortMax: \["最高", "Max"\]/);
});

function fakePlugin(overrides = {}) {
  return {
    id: "p1", name: "Kimi 额度", version: "1.2.0", author: "QA", license: "MIT",
    allowedDomains: ["api.kimi.com"],
    credentials: [{ id: "token", label: "Token", domains: ["api.kimi.com"], internal: true }],
    authorization: false, authorizationOptions: [],
    configuredSlots: [], enabled: true, running: null, status: "idle", lastError: null,
    snapshots: [{ region: "default", displayMode: "single_ring", windows: [{ label: "周", remainingPercent: 70 }] }],
    ...overrides,
  };
}

async function pluginsFixture(rows, request = () => { throw Error("Unexpected request"); }) {
  const ui = { modal: null };
  const messages = [];
  const view = createPluginsView({
    api: async (path, opts) => path === "/api/plugins" ? { plugins: rows } : request(path, opts?.body),
    schedule() {}, ui, openModal: modal => { ui.modal = modal; }, closeModal: () => { ui.modal = null; },
    showError: (_, err) => { throw err; }, showToast: (text, kind) => messages.push({ text, kind }),
  });
  view.syncPage("plugins");
  await view.handleAction("plugin-retry", { dataset: {} });
  const click = (action, dataset = {}) => view.handleAction("plugin-" + action, { dataset });
  return { view, ui, click, messages };
}

test("plugins use one status per row and keep credentials, sources and diagnostics in the masked drawer", { timeout: TIMEOUT }, async () => {
  useState();
  const local = fakePlugin({ sourceBound: true, sourcePath: "/local/<folder>",
    snapshots: [{ accountLabel: "private@example.com" }], pendingUpdate: { version: "1.3.0" },
    credentials: [{ id: "token", label: "Token", fileExtension: ".info" }, { id: "internal", internal: true }],
    authorization: true, authorizationOptions: [{ id: "cn", label: "CN" }, { id: "global", label: "Global" }] });
  const { view, ui, click } = await pluginsFixture([local, fakePlugin({ id: "p2", enabled: false }), fakePlugin({ id: "p3" })]);
  const html = view.renderPage();
  assert.equal(html.match(/class="plugin-row/g).length, 3);
  assert.equal(html.match(/class="plugin-pill/g).length, 3);
  assert.equal(html.match(/data-action="plugin-quick-auth"/g).length, 1);
  assert.match(html, /需浏览器授权/);
  assert.match(html, /未启用/);
  assert.match(html, /自动复用 CLI/);
  assert.doesNotMatch(html, /插件凭据|待复核|plugin-review|plugin-test|plugin-remove|progressbar|api.kimi|private@example|MIT/);
  await click("quick-auth", { plugin: "p1" });
  assert.equal(ui.modal.form, "authorize");
  assert.match(view.renderModal(ui.modal), /data-option="cn".*data-option="global"/s);
  await click("manage", { plugin: "p1" });
  const drawer = view.renderModal(ui.modal);
  for (const part of ["plugin-drawer", "private@example.com", "api.kimi.com", "&lt;folder&gt;", "plugin-sync", "plugin-test", "plugin-remove", "plugin-import-secret"]) assert.ok(drawer.includes(part), part);
  assert.doesNotMatch(drawer, /plugin-secret-internal|<folder>/);
  ui.privacyMask = true;
  assert.doesNotMatch(view.renderModal(ui.modal), /private@example/);
  local.accountLabels = ["private@example.com"];
  local.authorizationOptions = [{ id: "slot-1", label: "private@example.com" }];
  assert.doesNotMatch(view.renderModal(ui.modal), /private@example/);
  assert.match(view.renderModal(ui.modal), /账号 1/);
  local.authorization = false;
  local.lastError = { code: "credential_expired" };
  assert.match(view.renderPage(), /需配置凭据/);
  assert.doesNotMatch(view.renderPage(), /plugin-quick-auth/);
});

test("folder and zip use one import action, special grants require an explicit click and no checkbox", { timeout: TIMEOUT }, async t => {
  const original = globalThis.document;
  const field = { value: "" };
  globalThis.document = { getElementById: () => field };
  t.after(() => { if (original) globalThis.document = original; else delete globalThis.document; });
  const requests = [];
  const { view, ui, click } = await pluginsFixture([], (url, data) => {
    requests.push([url, data]);
    if (url.endsWith("pick-path")) return { path: data.kind === "zip" ? "/qa.zip" : "/qa" };
    if (url.endsWith("preview")) return { previewToken: data.path, plugin: fakePlugin({ crossCli: true }), requiresSpecialConfirmation: data.path.endsWith(".zip") };
    assert.equal(url, "/api/plugins/install");
    return { ok: true };
  });
  for (const kind of ["folder", "zip"]) {
    await click("import");
    assert.doesNotMatch(view.renderModal(ui.modal), /checkbox|plugin-preview|plugin-review/);
    await click("pick", { kind });
    await click("install");
    if (kind === "zip") {
      assert.match(view.renderModal(ui.modal), /跨 CLI 访问/);
      assert.equal(requests.at(-1)[0], "/api/plugins/preview");
      await click("approve");
    }
    assert.equal(ui.modal, null);
    assert.deepEqual(requests.at(-1), ["/api/plugins/install", { previewToken: field.value, confirmed: true,
      ...(kind === "zip" && { confirmedSpecial: true }) }]);
  }
});

test("sync reports failures, directly updates normal packages and asks only for actual permission increases", { timeout: TIMEOUT }, async () => {
  const requests = [];
  let results = [{ id: "p1", status: "error" }];
  const { view, click, ui, messages } = await pluginsFixture([fakePlugin({ sourceBound: true })], (path, data) => {
    requests.push([path, data]);
    if (path.endsWith("/sync")) return { results };
    if (path.endsWith("/preview")) return { plugin: fakePlugin(), previewToken: "candidate", requiresSpecialConfirmation: true,
      addedDomains: ["billing.example.com"], addedPermissions: ["credential:bill"], isUpdate: true };
    return { ok: true };
  });
  await click("sync", { plugin: "p1" });
  assert.equal(messages.at(-1).kind, "error");
  results = [{ id: "p1", status: "updated" }];
  await click("sync-all");
  assert.equal(requests.length, 2);
  assert.equal(ui.modal, null);
  results = [{ id: "p1", status: "pending" }];
  await click("sync-all");
  assert.match(view.renderModal(ui.modal), /billing.example.com.*credential:bill/s);
  assert.equal(requests.at(-1)[0], "/api/plugins/preview");
  await click("approve");
  assert.deepEqual(requests.at(-1), ["/api/plugins/install", { previewToken: "candidate", confirmed: true, confirmedSpecial: true }]);
});

test("activity exception card exposes the redacted diagnostic via the existing toggle action", { timeout: TIMEOUT }, () => {
  const job = {
    jobId: "job-x", status: "failed", title: "Boom task", role: "oracle",
    engine: "codex", error: "HTTP 429 rate limited", diagnostic: "exitCode=1 · HTTP 429 (redacted)",
    activities: [], finalText: "", cwd: "C:\\p",
  };
  const view = {
    selectedJobId: "job-x", expandedDiagnostics: new Set(),
    expandedPrompts: new Set(), expandedGroups: new Set(), expandedSteps: new Set(), expandedThoughts: new Set(),
    steerDraft: "", steering: false, loading: false, error: "",
  };
  const ctx = {
    esc, L: (zh) => zh, isEn: () => false, iconSvg: () => "", clientIconSvg: () => "",
    engineIconSvg: () => "", roleName: (r) => r, statusTag: () => ({ cls: "red", label: "失败" }),
    fmtElapsedSec: () => "1s", fmtDuration: () => "1s", fmtRelative: () => "now", fmtPct: (v) => `${v}%`,
    isMasked: () => false, maskText: (t) => t,
    meta: {
      isManualStop: () => false,
      resolveUpstream: () => ({ label: "", iconKey: "generic" }),
      resolveJobRoute: () => ({ eng: { id: "codex", label: "Codex" }, channel: "", model: "m" }),
      resolveEngineSwap: () => null,
    },
    view,
  };
  const closed = renderPane(ctx, { summary: job, job });
  assert.match(closed, /data-action="act-toggle-diagnostic"/);
  assert.match(closed, /查看原始报错/);
  assert.doesNotMatch(closed, /HTTP 429 \(redacted\)/, "diagnostic body stays folded until toggled");

  const actions = createActivityActions(
    { ...ctx, api: async () => ({}), scheduleRender: () => {}, showToast: () => {}, showError: () => {}, copyText: async () => {} },
    { selectJob: () => {}, fetchDetail: async () => {}, currentOpenGroups: () => new Set() },
  );
  actions.handleAction("act-toggle-diagnostic", { dataset: { job: "job-x" } });
  assert.ok(view.expandedDiagnostics.has("job-x"));
  const open = renderPane(ctx, { summary: job, job });
  assert.match(open, /exitCode=1 · HTTP 429 \(redacted\)/);
});
