import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { queueQuotaItems } from "../src/desktop-ui/core/quota-select.js";
import { computePickerPlacement, computePickerShiftLeft } from "../src/desktop-ui/core/quota-tip-clamp.js";
import { renderQuotaWidget, quotaExpiryText } from "../src/desktop-ui/core/quota-widget.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";
import { createPluginsView } from "../src/desktop-ui/pages/plugins/plugins-view.js";
import { renderPane } from "../src/desktop-ui/pages/activity/pane-view.js";
import { createActivityActions } from "../src/desktop-ui/pages/activity/actions.js";

/**
 * #42a — unified single-ring quota widget, queue dedupe, picker placement, effort tiers,
 * plugin scheme-A cards + special-risk confirmation, activity diagnostic entry.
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
  const items = queueQuotaItems();
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => `${i.profileId}/${i.region}`), ["default/global", "default/cn", "profile-a/global"]);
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

async function pluginsFixture(rows) {
  let renders = 0;
  const view = createPluginsView({
    api: async (p) => {
      if (p === "/api/plugins") return { plugins: rows };
      throw new Error(`unexpected ${p}`);
    },
    schedule: () => { renders += 1; },
    ui: { modal: null },
    openModal: (m) => { view._modal = m; },
    closeModal: () => {},
    showError: () => {},
    showToast: () => {},
  });
  view.syncPage("plugins");
  await new Promise((r) => setTimeout(r, 20));
  return view;
}

test("plugins page renders scheme-A compact cards; pending update is reviewed, never auto-applied", { timeout: TIMEOUT }, async () => {
  const pending = fakePlugin({
    id: "p2", name: "CodeArts 额度", version: "0.9.4", sourceBound: true,
    pendingUpdate: { version: "0.9.5", addedDomains: ["billing.example.com"], addedPermissions: [] },
  });
  const bound = fakePlugin({ sourceBound: true });
  const view = await pluginsFixture([bound, pending]);
  const html = view.renderPage();
  assert.match(html, /plugin-grid-a/);
  assert.match(html, /plugin-card-a needs-review|class="card pad plugin-card-a disabled needs-review"|needs-review/);
  assert.match(html, /复核更新/);
  assert.match(html, /已绑定源目录/);
  assert.doesNotMatch(html, /card-list/, "old vertical long list is gone");
  assert.doesNotMatch(html, /查看权限/, "expanded-only controls stay folded by default");

  // Expand the pending card: sync/review + test + uninstall become reachable, snapshot bars show.
  await view.handleAction("plugin-expand", { dataset: { plugin: "p2" } });
  const expanded = view.renderPage();
  assert.match(expanded, /复核并同步/);
  assert.match(expanded, /plugin-fold-panel/);
  assert.match(expanded, /billing\.example\.com|api\.kimi\.com/);
});

test("plugin confirm modal: special-risk second checkbox only when the server preview requires it", { timeout: TIMEOUT }, async () => {
  const view = await pluginsFixture([fakePlugin()]);
  const manifest = fakePlugin();
  const normal = view.renderModal({
    type: "plugin", form: "import", key: 1, pending: false, error: "",
    preview: { previewToken: "t1", plugin: manifest },
  });
  assert.match(normal, /id="plugin-consent"/);
  assert.doesNotMatch(normal, /plugin-consent-special/);

  const special = view.renderModal({
    type: "plugin", form: "review", key: 2, pending: false, error: "", isUpdate: true,
    preview: {
      previewToken: "t2", requiresSpecialConfirmation: true,
      pendingUpdate: { version: "2.0.0", addedDomains: ["billing.example.com"], addedPermissions: ["credentials:other-cli"] },
      plugin: { ...manifest, version: "2.0.0" },
    },
  });
  assert.match(special, /id="plugin-consent-special"/);
  assert.match(special, /billing\.example\.com/);
  assert.match(special, /确认更新并同步/);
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
