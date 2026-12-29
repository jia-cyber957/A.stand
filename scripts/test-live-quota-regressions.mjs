import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCooldowns } from "../src/core/store/settings-loader.mjs";
import { syncRoleQueue } from "../src/core/store/top-settings.mjs";
import { isAutoExpiredCooldown } from "../src/core/store/cooldowns.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { QuotaScheduler } from "../src/core/quotas/scheduler.mjs";
import { hasQoderLocalAuth } from "../src/core/cli-profiles/probes/qoder.mjs";
import { readAmp } from "../src/core/cli-profiles/probes/official-state.mjs";
import { parseQoderCredits } from "../src/core/quotas/providers/qoder.mjs";
import { readDoubaoQuota } from "../src/core/quotas/providers/doubao.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/merge.mjs";
import { quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { readPluginPackage } from "../src/core/plugins/storage.mjs";
import { runPlugin } from "../src/core/plugins/runner.mjs";
import { accountQuotaItem, accountQuotaItems, accountQuotaText } from "../src/desktop-ui/core/quota-select.js";
import { renderQuotaWidget } from "../src/desktop-ui/core/quota-widget.js";
import { collectAcpModelOptions } from "../src/engines/universal-acp/options.mjs";
import { hydrateCliModelsFromCache, saveCliModelsCache } from "../src/core/orchestrator/cli-engines.mjs";
import { formatDoubaoCookies } from "../src/core/plugins/doubao-web-auth.mjs";
import { createPluginsView } from "../src/desktop-ui/pages/plugins/plugins-view.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";

globalThis.window ??= {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
};
globalThis.document ??= { addEventListener() {}, querySelector: () => null };
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
const { renderProviderCard } = await import("../src/desktop-ui/pages/providers/provider-cards.js");
const { dismissFloatingLayers } = await import("../src/desktop-ui/core/ui-events.js");

test("retire only manual balance locks on startup, preserving rotation and deadlines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-lock-"));
  const cooldownsPath = path.join(dir, "cooldowns.json");
  try {
    const rotation = { m: { engine: "minimax", profileId: "other" } };
    const items = {
      old: { reason: "balance_depleted", manualOnly: true, tailSeq: 9 },
      auth: { reason: "account_auth_failed", manualOnly: true },
      finite: { reason: "balance_depleted", manualOnly: false, untilMs: 30 },
    };
    const saveCooldowns = data => fs.writeFileSync(cooldownsPath, JSON.stringify(data));
    saveCooldowns({ items, accountRotation: rotation });
    const migrated = loadCooldowns({ cooldownsPath, saveCooldowns });
    assert.deepEqual(migrated.items, { auth: items.auth, finite: items.finite });
    assert.equal(migrated.tailSeq, 9);
    assert.deepEqual(migrated.accountRotation, rotation);
    assert.deepEqual(loadCooldowns({ cooldownsPath, saveCooldowns: assert.fail }), migrated);
    assert.equal(isAutoExpiredCooldown(items.finite, 29), false);
    assert.equal(isAutoExpiredCooldown(items.finite, 30), true);
  } finally {
    fs.unlinkSync(cooldownsPath);
    fs.rmdirSync(dir);
  }
});

test("main account never borrows backup quota", () => {
  ui.quotaItems = [{ engineId: "minimax", profileId: "other", windows: [{ remaining: 200 }] }];
  assert.deepEqual(accountQuotaItem("minimax", "default").windows, []);
  assert.equal(accountQuotaText("minimax", "default", zh => zh), "");
});

test("Qoder native /usage with empty plan and separate add-on", () => {
  const engineId = "qoder-cn";
  const target = { provider: engineId, source: "official_cli", profileId: "default", region: "default" };
  const make = text => ({ engineId, ...quotaSnapshot(target, parseQoderCredits(text)) });
  ui.quotaItems = [make("Plan Credits Used : 0/0\nAdd-on Credits Used : 400/400")];
  assert.equal(accountQuotaText(engineId, "default", zh => zh), "加量包剩余 0 / 400");
  ui.quotaItems = [make("Qoder Plan : Free\nPlan Credits Used : 0/0")];
  assert.equal(accountQuotaText(engineId, "default", zh => zh), "Free · 套餐用量 0 / 0");
});

test("Doubao 2.38+ encrypted session reports unsupported (not unauthenticated) and clear UI copy", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-doubao-sess-"));
  try {
    fs.writeFileSync(path.join(dir, "account"), JSON.stringify({ format: 1, user_id: "1493572460481802" }));
    fs.mkdirSync(path.join(dir, "1493572460481802"), { recursive: true });
    fs.writeFileSync(path.join(dir, "1493572460481802", "session"), Buffer.from("DCSWopaque-encrypted-session"));
    const result = await readDoubaoQuota({
      root: dir,
      readJson: async (f) => JSON.parse(await fs.promises.readFile(f, "utf8")),
      fetchJson: async () => assert.fail("encrypted session must not hit the network"),
    });
    assert.deepEqual(result, { status: "unsupported", error: "not_configured" });
    ui.quotaItems = [{
      engineId: "doubao",
      profileId: "default",
      displayMode: "none",
      status: "unsupported",
      message: "豆包 CLI 2.38+ 会话已加密且无官方额度接口，暂无法读取额度",
      windows: [],
    }];
    assert.equal(accountQuotaText("doubao", "default", zh => zh, true), "会话已加密 · 无额度接口");
    assert.match(accountQuotaText("doubao", "default", zh => zh, false), /加密/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkBuddy OAuth authorize -> quota round-trip injects enterprise headers and renders clear plugin card states", async () => {
  const bundle = await readPluginPackage(path.resolve("plugins/workbuddy-quota"));
  const vault = new Map();
  const credentials = {
    get: async (id, slot) => vault.get(`${id}/${slot}`) ?? null,
    set: async (id, slot, value) => { vault.set(`${id}/${slot}`, value); },
    delete: async (id, slot) => { vault.delete(`${id}/${slot}`); },
    configured: async () => new Set(vault.keys()),
  };
  let tokenPolls = 0;
  let accountPolls = 0;
  let openedUrl = "";
  let seenSummaryHeaders = null;
  const httpOptions = {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async (url, { headers }) => {
      if (url.pathname.startsWith("/v2/plugin/auth/state")) {
        return { status: 200, body: JSON.stringify({ code: 0, data: { state: "st-123", authUrl: "https://www.workbuddy.cn/login?platform=workbuddy&state=st-123" } }) };
      }
      if (url.pathname.startsWith("/v2/plugin/auth/token")) {
        if (++tokenPolls === 1) return { status: 200, body: JSON.stringify({ code: 11217, msg: "login ing..." }) };
        return { status: 200, body: JSON.stringify({ code: 0, data: { accessToken: "wb-tok-abc", refreshToken: "wb-ref-xyz", expiresIn: 3600, domain: "https://www.workbuddy.cn/path" } }) };
      }
      if (url.pathname.startsWith("/v2/plugin/login/account")) {
        if (++accountPolls === 1) return { status: 200, body: JSON.stringify({ code: 12151, msg: "waiting" }) };
        return { status: 200, body: JSON.stringify({ code: 0, data: { uid: "u-999", enterpriseId: "ent-42" } }) };
      }
      if (url.pathname === "/billing/meter/get-user-resource-summary") {
        seenSummaryHeaders = headers;
        return { status: 200, body: JSON.stringify({ code: 0, data: {
          PlanName: "Pro",
          CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: 1000, CycleUsedCapacity: 250, CycleRemainCapacity: 750 }],
          Packages: [],
        } }) };
      }
      return { status: 404, body: "{}" };
    },
  };
  const authRes = await runPlugin(bundle, {
    action: "authorize",
    option: "cn",
    credentials,
    httpOptions,
    openBrowser: async (url) => { openedUrl = url; return { ok: true }; },
  });
  assert.equal(authRes.status, "ok");
  assert.equal(authRes.value?.authorized, true);
  assert.match(openedUrl, /^https:\/\/www\.workbuddy\.cn\/login\?platform=workbuddy&state=st-123&version=5\.9\.3&loginSessionId=[0-9a-f]{32}$/);
  const saved = JSON.parse(vault.get("workbuddy-quota/cn_oauth"));
  assert.equal(saved.domain, "www.workbuddy.cn");
  assert.equal(saved.refreshToken, "wb-ref-xyz");

  const quotaRes = await runPlugin(bundle, { action: "quota", credentials, httpOptions });
  assert.equal(quotaRes.status, "ok");
  assert.equal(seenSummaryHeaders["x-user-id"], "u-999");
  assert.equal(seenSummaryHeaders["x-enterprise-id"], "ent-42");
  assert.equal(seenSummaryHeaders["x-tenant-id"], "ent-42");
  assert.equal(quotaRes.value.snapshots[0].plan, "Pro");
  assert.equal(quotaRes.value.snapshots[0].windows[0].used, 250);

  // Verify plugins-view renders clear states for WorkBuddy
  const makeCard = async (overrides) => {
    const view = createPluginsView({
      api: async () => ({ plugins: [{
        id: "workbuddy-quota", name: "WorkBuddy Quota", version: "1.0.0",
        allowedDomains: ["www.workbuddy.cn"], authorization: true,
        authorizationOptions: [{ id: "cn", label: "WorkBuddy CN" }, { id: "global", label: "WorkBuddy AI" }],
        credentials: [
          { id: "cn_oauth", label: "CN OAuth", internal: true },
          { id: "cn_desktop", label: "CN Desktop", internal: false },
        ],
        configuredSlots: [], snapshots: [], enabled: false, running: null, status: "idle",
        ...overrides,
      }] }),
      schedule: () => {}, ui: {}, openModal: () => {}, closeModal: () => {}, showError: () => {}, showToast: () => {},
    });
    view.syncPage("plugins");
    await new Promise((r) => setTimeout(r, 15));
    return { list: view.renderPage(), drawer: view.renderModal({ form: "manage", id: "workbuddy-quota", key: 1 }) };
  };
  const disabledHtml = await makeCard({ enabled: false });
  assert.match(disabledHtml.list, /未启用/);
  assert.doesNotMatch(disabledHtml.list, /plugin-quick-auth/);
  const runningHtml = await makeCard({ enabled: true, running: "authorize" });
  assert.match(runningHtml.list, /等待浏览器授权/);
  assert.match(runningHtml.drawer, /data-action="plugin-cancel-auth"/);
  const authorizedHtml = await makeCard({
    enabled: true, configuredSlots: ["cn_oauth"], status: "ok",
    snapshots: [{ region: "cn", windows: [{ label: "Base credits", used: 250, limit: 1000, remaining: 750, remainingPercent: 75, unit: "credits" }] }],
  });
  assert.match(authorizedHtml.list, /已就绪/);
  assert.doesNotMatch(authorizedHtml.list, /plugin-quick-auth/);
  assert.match(authorizedHtml.list, /m9 12 2 2 4-4/); // check shield, not alert shield
  assert.doesNotMatch(authorizedHtml.list + authorizedHtml.drawer, /Base credits|role="progressbar"/);
});

test("Qoder local auth check detects non-empty .auth/user and rejects empty/missing", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "astand-qoder-home-"));
  try {
    assert.equal(hasQoderLocalAuth("qoder", "", home), false);
    const authDir = path.join(home, ".qoder", ".auth");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "user"), "");
    assert.equal(hasQoderLocalAuth("qoder", "", home), false);
    fs.writeFileSync(path.join(authDir, "user"), "signed-in-payload");
    assert.equal(hasQoderLocalAuth("qoder", "", home), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Provider cards show bare balances, clean no-quota rows and real quota rings", () => {
  setState({
    settings: { lang: "zh" },
    engines: {
      minimax: { installed: true, status: "ready", loggedIn: true },
      doubao: { installed: true, status: "ready", loggedIn: true },
      codebuddy: { installed: true, status: "ready", loggedIn: true },
    },
    cliAccounts: {
      minimax: { loggedIn: true, status: "ready" },
      doubao: { loggedIn: true, status: "ready" },
      codebuddy: { loggedIn: true, status: "ready" },
    },
    cliAccountProfiles: {
      minimax: [{ id: "default", isDefault: true, enabled: true, loggedIn: true }],
      doubao: [{ id: "default", isDefault: true, enabled: true, loggedIn: true }],
      codebuddy: [{ id: "default", isDefault: true, enabled: true, loggedIn: true }],
    },
  });
  ui.quotaItems = [
    {
      engineId: "minimax", profileId: "default", region: "cn", displayMode: "value_only", status: "ok",
      valueText: "6267.81 credits", expiresAt: "2026-12-31T00:00:00Z",
      windows: [{ label: "Credits", remaining: 6267.814, unit: "credits" }],
    },
    {
      engineId: "minimax", profileId: "default", region: "en", displayMode: "value_only", status: "ok",
      valueText: "3000.85 credits",
      windows: [{ label: "Credits", remaining: 3000.848, unit: "credits" }],
    },
    {
      engineId: "doubao", profileId: "default", region: "default", displayMode: "none", status: "unsupported",
      message: "豆包 CLI 2.38+ 会话已加密且无官方额度接口，暂无法读取额度", windows: [],
    },
    {
      engineId: "codebuddy", profileId: "default", region: "default", displayMode: "single_ring", status: "ok",
      windows: [{ label: "Total credits", used: 1739.99, limit: 1800, remaining: 60.01, remainingPercent: 3.3, unit: "credits" }],
    },
  ];
  assert.equal(accountQuotaItems("minimax", "default").length, 2);
  const mmHtml = renderProviderCard("minimax");
  assert.doesNotMatch(mmHtml, /pv-quota-text/, "no stacked text block under card");
  const visible = mmHtml.split("<template")[0];
  assert.match(visible, /qw-value_only/);
  assert.match(visible, /6,267\.81 积分/);
  assert.match(visible, /12\/31 到期/);
  assert.doesNotMatch(mmHtml, /qw-circle|qw-track|qw-rings|qw-initial/);
  assert.match(mmHtml, /qw-tip/, "balance carries hover tooltip");
  assert.match(mmHtml, /CN[\s\S]*6,267\.81/, "tooltip includes CN credits");
  assert.match(mmHtml, /Global[\s\S]*3,000\.85/, "tooltip includes Global credits");
  assert.match(mmHtml, /2026-12-31/, "tooltip includes expiry date");

  const dbHtml = renderProviderCard("doubao");
  assert.doesNotMatch(dbHtml, /pv-quota-text/);
  assert.match(dbHtml, /data-quota="no"/);
  assert.doesNotMatch(dbHtml, /pv-account-row|qw-initial|qw-circle/);

  const cbHtml = renderProviderCard("codebuddy");
  assert.doesNotMatch(cbHtml, /pv-quota-text/);
  assert.match(cbHtml, /qw-single_ring/);
  assert.match(cbHtml, /60\.01 \/ 1,800/);
});

test("Strategy overflow popover omits pin arrow and uses centered hover-inverted capsule with hover-only edit", () => {
  const barSrc = fs.readFileSync(path.resolve("src/desktop-ui/core/strategy-bar.js"), "utf8");
  const cssSrc = fs.readFileSync(path.resolve("src/desktop-ui/styles/29-roles-strategy.css"), "utf8");
  assert.doesNotMatch(barSrc, /data-action="strategy-pin"/, "no redundant up-arrow pin button in markup");
  assert.match(barSrc, /class="icon-btn sm plain strategy-row-edit" data-action="strategy-edit"/, "hover-only edit button inside overflow row");
  assert.match(cssSrc, /\.strategy-option-row \.strategy-pill[\s\S]*?text-align:\s*center/, "overflow capsule text is centered");
  assert.match(cssSrc, /\.strategy-option-row:hover > \.strategy-pill[\s\S]*?background:\s*var\(--seg-active-bg\)/, "hover highlights capsule black with inverted ink");
  assert.match(cssSrc, /\.strategy-row-edit[\s\S]*?opacity:\s*0;[\s\S]*?\.strategy-option-row:hover > \.strategy-row-edit[\s\S]*?opacity:\s*1;/, "edit icon hidden at rest and revealed on hover");
});

test("readAmp resolves active + userID into stableAccount identity", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "astand-amp-home-"));
  try {
    const dir = path.join(home, ".local", "share", "amp");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "accounts.json"), JSON.stringify({
      version: 1,
      active: "u-amp-1",
      accounts: [{ userID: "u-amp-1", email: "user@example.com" }],
    }));
    const res = readAmp(home, {});
    assert.equal(res.loggedIn, true);
    assert.equal(res.stableAccount?.accountId, "u-amp-1");
    assert.equal(res.stableAccount?.email, "user@example.com");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("unifiedQuotaItems inQueue matches only the selected account(s) in role queues", () => {
  const official = [
    { provider: "codebuddy", source: "official_api", profileId: "default", region: "default", accountScope: "s1", snapshot: { status: "ok", displayMode: "single_ring", windows: [{ label: "Total", remainingPercent: 10 }] } },
    { provider: "codebuddy", source: "official_api", profileId: "profile-b1", region: "default", accountScope: "s2", snapshot: { status: "ok", displayMode: "single_ring", windows: [{ label: "Total", remainingPercent: 50 }] } },
  ];
  const storeOne = { getRoleConfig: (role) => role === "oracle" ? { queue: [{ id: "m1", engine: "codebuddy" }] } : { queue: [] } };
  const itemsOne = unifiedQuotaItems(official, [], storeOne);
  assert.deepEqual(itemsOne.map((i) => [i.profileId, i.inQueue]), [["default", true], ["profile-b1", false]]);

  const storeBackup = { getRoleConfig: (role) => role === "oracle" ? { queue: [{ id: "m1", engine: "codebuddy", accountProfileId: "profile-b1" }] } : { queue: [] } };
  const itemsBackup = unifiedQuotaItems(official, [], storeBackup);
  assert.deepEqual(itemsBackup.map((i) => [i.profileId, i.inQueue]), [["default", false], ["profile-b1", true]]);

  const storeBoth = { getRoleConfig: (role) => role === "oracle" ? { queue: [{ id: "m1", engine: "codebuddy" }, { id: "m2", engine: "codebuddy", accountProfileId: "profile-b1" }] } : { queue: [] } };
  const itemsBoth = unifiedQuotaItems(official, [], storeBoth);
  assert.deepEqual(itemsBoth.map((i) => [i.profileId, i.inQueue]), [["default", true], ["profile-b1", true]]);
});

test("doubao-quota plugin injects www.doubao.com Cookie via host boundary and parses windows", async () => {
  const bundle = await readPluginPackage(path.resolve("plugins/doubao-quota"));
  const vault = new Map([["doubao-quota/session_cookie", "Cookie: sessionid=secret-db-tok; sid_tt=abc"]]);
  const credentials = {
    get: async (id, slot) => vault.get(`${id}/${slot}`) ?? null,
    configured: async () => new Set(vault.keys()),
  };
  let seenHeaders = null;
  const res = await runPlugin(bundle, {
    action: "quota",
    credentials,
    httpOptions: {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async (_url, { headers }) => {
        seenHeaders = headers;
        return {
          status: 200,
          body: JSON.stringify({
            code: 0,
            data: {
              window_limit_section: {
                window_limit_groups: [{
                  feature_group_name: "Agent",
                  window_limits: [
                    { used_percent: 20, start_time: 1_700_000_000_000, end_time: 1_700_000_000_000 + 5 * 3600_000, used_amount: 20, total_amount: 100 },
                  ],
                }],
              },
            },
          }),
        };
      },
    },
  });
  assert.equal(res.status, "ok");
  assert.equal(seenHeaders.cookie, "sessionid=secret-db-tok; sid_tt=abc");
  assert.equal(res.value.snapshots[0].engineId, "doubao");
  assert.equal(res.value.snapshots[0].windows[0].label, "5 小时");
  assert.equal(res.value.snapshots[0].windows[0].remaining, 80);
  assert.doesNotMatch(JSON.stringify(res.value), /secret-db-tok/);
});

test("syncRoleQueue copies queueAccounts so synced roles stay pinned to the exact same account", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-sync-qa-"));
  try {
    const store = new RelayStore(dir);
    // Pool A #50 upgrade: CodeBuddy is barred from the Oracle queue, so the sync scenario now
    // uses a verified read-only engine (OpenCode). The original account-pin assertion is kept
    // verbatim in substance, and the CodeBuddy ban + account preservation are asserted below.
    const added = store.addCliAccountProfile("opencode", "备1");
    const backupId = added?.profile?.id || added?.id;
    assert.ok(backupId, "backup profile id should be created");
    store.updateTopSettings({
      roles: {
        oracle: {
          queue: ["cli:codex:gpt-5-codex", "cli:opencode:opencode/example-free"],
          queueAccounts: { "cli:opencode:opencode/example-free": backupId },
        },
        hephaestus: {
          queue: ["cli:codex:gpt-5-codex"],
          queueAccounts: {},
        },
      },
    });
    const result = syncRoleQueue(store, "oracle");
    assert.deepEqual(result.settings.roles.hephaestus.queue, store.settings.roles.oracle.queue);
    assert.deepEqual(result.settings.roles.hephaestus.queueAccounts, {
      "cli:opencode:opencode/example-free": backupId,
    });
  // CodeBuddy now has equal admission and account pinning on both roles.
    const cbAdded = store.addCliAccountProfile("codebuddy", "备1");
    const cbBackupId = cbAdded?.profile?.id || cbAdded?.id;
    assert.ok(cbBackupId, "codebuddy backup profile id should be created");
    store.updateTopSettings({roles:{oracle:{queue:["cli:codex:gpt-5-codex","cli:codebuddy:deepseek-v4.1-flash"]}}});
    assert.deepEqual(store.settings.roles.oracle.queue,["cli:codex:gpt-5-codex","cli:codebuddy:deepseek-v4.1-flash"]);
    assert.ok(
      store.getCliAccountProfiles("codebuddy").some((p) => p.id === cbBackupId),
      "Oracle write must not delete the backup account",
    );
    // Hephaestus may still hold CodeBuddy, pinned to that exact backup account.
    store.updateTopSettings({
      roles: {
        hephaestus: {
          queue: ["cli:codebuddy:deepseek-v4.1-flash"],
          queueAccounts: { "cli:codebuddy:deepseek-v4.1-flash": cbBackupId },
        },
      },
    });
    assert.deepEqual(store.settings.roles.hephaestus.queueAccounts, {
      "cli:codebuddy:deepseek-v4.1-flash": cbBackupId,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("QuotaScheduler retries a restored failed timeout snapshot once on startup", async () => {
  let refreshes = 0;
  const target = { provider: "qoder-cn", region: "default", profileId: "default", accountScope: "s-qcn", accountVerified: true, qoderDirectory: "/tmp/.qoder-cn" };
  let snapshot = { status: "timeout", error: "deadline", usageKnown: false, windows: [] };
  const scheduler = new QuotaScheduler({
    env: {}, // external refresh stays disabled; only the injected synthetic scheduler is enabled
    store: { dataDir: os.tmpdir(), getRoleConfig: () => ({ queue: [] }) },
    quotas: {
      get: () => ({ snapshot, refreshing: false, savedAt: Date.now() - 60_000, credentialChanged: false }),
      refresh: async () => {
        refreshes += 1;
        snapshot = { status: "ok", usageKnown: true, windows: [{ label: "Add-on credits", used: 400, limit: 400, remaining: 0 }] };
        return snapshot;
      },
    },
    plugins: { automaticQuotaTargets: async () => [] },
    targets: async () => [target],
    installed: async () => true,
  });
  await scheduler.runStartup();
  assert.equal(refreshes, 1, "restored timeout snapshot must retry once on startup");
  scheduler.close();
});

test("dual_ring draws split top(5h) and bottom(weekly) right-to-left arcs and orders 5h first in tooltip", () => {
  const html = renderQuotaWidget({
    displayMode: "dual_ring",
    windows: [
      { label: "5h", remainingPercent: 11 },
      { label: "weekly", remainingPercent: 86 },
    ],
  }, { variant: "account", label: "主", size: 30, cardMode: true });
  const paths = html.match(/<path\b[^>]*>/g) || [];
  assert.equal(paths.length, 4, "dual_ring must render 2 separate tracks + 2 separate fills (no closed 360 track)");
  assert.match(paths[1], /stroke-dasharray="11\.00 100"/, "top arc must be 5h (11%)");
  assert.match(paths[1], /A [\d.]+ [\d.]+ 0 0 1 /, "top arc sweeps clockwise left->right (shrinks right-to-left)");
  assert.match(paths[3], /stroke-dasharray="86\.00 100"/, "bottom arc must be weekly (86%)");
  assert.match(paths[3], /A [\d.]+ [\d.]+ 0 0 0 /, "bottom arc sweeps counter-clockwise left->right (shrinks right-to-left)");
  const idx5h = html.indexOf("5 小时");
  const idxWk = html.indexOf("每周");
  assert.ok(idx5h > 0 && idxWk > idx5h, "tooltip must display 5h above weekly");
});

test("unifiedQuotaItems resolves unpinned queue model to reordered primary enabled profile", () => {
  const official = [
    {
      provider: "codebuddy", source: "official_api", profileId: "default", region: "default",
      accountScope: "cb-old-default", accountLabel: "备1", accountVerified: true, refreshing: false,
      snapshot: quotaSnapshot({ provider: "codebuddy", profileId: "default", accountScope: "cb-old-default" }, {
        windows: [{ label: "Total credits", unit: "credits", remaining: 60, limit: 1800 }],
      }),
    },
    {
      provider: "codebuddy", source: "official_api", profileId: "profile-b9b793d209", region: "default",
      accountScope: "cb-reordered-main", accountLabel: "主", accountVerified: true, refreshing: false,
      snapshot: quotaSnapshot({ provider: "codebuddy", profileId: "profile-b9b793d209", accountScope: "cb-reordered-main" }, {
        windows: [{ label: "Total credits", unit: "credits", remaining: 191, limit: 830 }],
      }),
    },
  ];
  const store = {
    getCliAccountProfiles: () => [
      { id: "profile-b9b793d209", enabled: true },
      { id: "default", enabled: true },
    ],
    getRoleConfig: (role) => role === "oracle"
      ? { queue: [{ engine: "codebuddy", accountProfileId: "profile-b9b793d209" }] }
      : { queue: [{ engine: "codebuddy" }] }, // unpinned = uses primary (#1 enabled = profile-b9b793d209)
  };
  const items = unifiedQuotaItems(official, [], store);
  assert.equal(items.find((x) => x.profileId === "profile-b9b793d209")?.inQueue, true);
  assert.equal(items.find((x) => x.profileId === "default")?.inQueue, false);
});

test("collectAcpModelOptions falls back to currentModelId and CLI model cache hydrates synchronously", () => {
  const opts = collectAcpModelOptions({ models: { availableModels: [], currentModelId: "dfmodel" } });
  assert.deepEqual(opts, [{ value: "dfmodel", name: "dfmodel" }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-mcache-"));
  try {
    const models = [
      { id: "cli:minimax:default", modelName: "", displayName: "MiniMax (Default)", isDefault: true, engine: "minimax" },
      { id: "cli:minimax:MiniMax-M2.7", modelName: "MiniMax-M2.7", displayName: "MiniMax-M2.7", isDefault: false, engine: "minimax" },
    ];
    saveCliModelsCache(dir, "minimax", "0.8.0", models);
    const engine = { latestModels: [] };
    hydrateCliModelsFromCache(dir, "minimax", "0.8.0", engine);
    // #53: hydration drops the retired virtual default, not the concrete model.
    assert.deepEqual(engine.latestModels.map(m => m.id), ["cli:minimax:MiniMax-M2.7"]);
    assert.equal(engine.latestModels[0].modelName, "MiniMax-M2.7");
    assert.equal(engine.latestModels[0].isDefault, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doubao-quota unverified legacy reading stays unassigned even for a sole slot", () => {
  const cookie = formatDoubaoCookies([
    { name: "sessionid", value: "abc123", domain: ".doubao.com" },
    { name: "sid_tt", value: "xyz789", domain: "www.doubao.com" },
    { name: "evil", value: "dropme", domain: ".doubao.com" },
    { name: "ttwid", value: "wronghost", domain: ".notdoubao.com" },
  ]);
  assert.equal(cookie, "sessionid=abc123; sid_tt=xyz789");

  const official = [{
    provider: "doubao", source: "official_api", profileId: "default", region: "default",
    accountScope: "db-main", accountLabel: "主", accountVerified: false, refreshing: false,
    snapshot: quotaSnapshot({ provider: "doubao", profileId: "default", accountScope: "db-main" }, { status: "unsupported" }),
  }];
  const plugins = [{
    id: "doubao-quota", enabled: true, status: "ok", running: null,
    snapshots: [quotaSnapshot({ provider: "doubao-quota", source: "plugin", region: "cn", profileId: "default", accountScope: "db-plug" }, {
      engineId: "doubao", plan: "Pro", windows: [{ label: "5 小时", usedPercent: 25 }],
    })],
  }];
  const items = unifiedQuotaItems(official, plugins, { getCliAccountProfiles: () => [{ id: "default", enabled: true }], getRoleConfig: () => ({ queue: [] }) });
  const db = items.find((x) => x.engineId === "doubao");
  assert.ok(db, "native slot remains visible without plugin proof");
  assert.equal(db.displayMode, "none");
  assert.equal(db.windows.length, 0);
  assert.equal(items.some(row => row.source === "plugin"), false);
});

test("dismissFloatingLayers closes open details info bubbles, model picker, and obs calendar uniformly", () => {
  const detailsA = { open: true, contains: (t) => t === "insideA" };
  const detailsB = { open: true, contains: () => false };
  const prevDoc = globalThis.document;
  globalThis.document = {
    querySelectorAll: () => [detailsA, detailsB],
    querySelector: () => null,
    addEventListener() {},
  };
  ui.picker = { role: "oracle", index: 0 };
  ui.obsCalendarOpen = true;
  try {
    const outsideTarget = { closest: () => null };
    const changed = dismissFloatingLayers(outsideTarget);
    assert.equal(changed, true);
    assert.equal(detailsA.open, false);
    assert.equal(detailsB.open, false);
    assert.equal(ui.picker, null);
    assert.equal(ui.obsCalendarOpen, false);
  } finally {
    globalThis.document = prevDoc;
  }
});
