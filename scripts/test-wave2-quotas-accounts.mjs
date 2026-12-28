import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeAccountMeta } from "../src/core/cli-profiles/account-fields.mjs";
import { clearCliAccountCache, probeCliAccountInfo, resolveProfileDir } from "../src/core/cli-profiles.mjs";
import { probeMiniMaxAccount } from "../src/core/cli-profiles/probes/minimax.mjs";
import { createAccountRotationProxy, enabledProfileIds } from "../src/core/orchestrator/cli-account-rotation.mjs";
import { QuotaRegistry, isOfficialQuotaInstalled, officialQuotaTargets, parseQuotaJson } from "../src/core/quotas/registry.mjs";
import { readMiniMaxQuota } from "../src/core/quotas/providers/minimax.mjs";
import { readDeepSeekQuota } from "../src/core/quotas/providers/deepseek.mjs";
import { quotaSnapshot, quotaScope } from "../src/core/quotas/schema.mjs";
import { QuotaScheduler, applyLocalQuotaDelta } from "../src/core/quotas/scheduler.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/unified.mjs";
import { RelayStore } from "../src/core/store.mjs";

const TIMEOUT = 20_000;
const identity = (provider, profileId = "default", extra = {}) => ({
  provider, profileId, region: "default", accountScope: quotaScope(`${provider}:${profileId}`),
  source: "official_cli", accountVerified: true, ...extra,
});
const queueStore = (...queue) => ({ getRoleConfig: (role) => ({ queue: role === "oracle" ? queue : [] }) });
const noPlugins = { automaticQuotaTargets: async () => [] };

function tempDir(t, prefix = "astand-wave2-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("MiniMax quota maps mmx subscription errors and uses the isolated mcode OAuth token", { timeout: 30_000 }, async (t) => {
  for (const output of ["No active token-plan subscription", "no token plan subscription", '{"error":{"message":"not subscribed"}}']) {
    assert.deepEqual(await readMiniMaxQuota({ parseJson: parseQuotaJson, run: async (exe, args, { acceptFailure }) => {
      assert.deepEqual([exe, args], ["mmx", ["quota"]]);
      assert.equal(acceptFailure(output), true);
      return output;
    } }), { status: "not_subscribed" });
  }
  const root = tempDir(t);
  const store = new RelayStore(root);
  const { profile } = store.addCliAccountProfile("minimax", "Isolated");
  const home = resolveProfileDir(root, "minimax", profile.id);
  const dir = path.join(home, ".minimax", "auth", "prod", "en", "mcode-public");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ records: { oauth: { accessToken: "backup-fixture" } } }));
  const [target] = await officialQuotaTargets(store, { HOME: root, MMX_CONFIG_DIR: path.join(root, "unrelated") }, root,
    (row) => row.provider === "minimax" && row.profileId === profile.id);
  assert.equal(target.accountVerified, true);
  assert.equal(target.env.MMX_CONFIG_DIR, path.join(home, ".mmx"));
  assert.equal(await isOfficialQuotaInstalled(target, root), true);
  const registry = new QuotaRegistry({
    providers: { minimax: { read: readMiniMaxQuota } },
    run: async () => assert.fail("the isolated account has no MMX session"),
    fetcher: async (url, { headers }) => {
      assert.equal(url, "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode");
      assert.equal(headers.Authorization, "Bearer backup-fixture");
      // The `model_remains` KEY is confirmed by the live probe (see
      // scripts/test-quotas-minimax-session.mjs); the per-model field names of a SUBSCRIBED
      // response are not, because no local MiniMax account has a coding plan.
      return Response.json({ model_remains: [{ model_name: "MiniMax", current_interval_remaining_percent: 76 }] });
    },
  });
  try {
    const snapshot = await registry.refresh(target);
    assert.equal(snapshot.primaryPct, 76);
    assert.equal(fs.existsSync(target.env.MMX_CONFIG_DIR), false);
  } finally {
    await registry.close();
  }
});

test("DeepSeek Harness account grants are verified and report the account API limitation", { timeout: 30_000 }, async (t) => {
  const home = tempDir(t);
  const dsh = path.join(home, "custom-dsh");
  fs.mkdirSync(dsh);
  fs.writeFileSync(path.join(dsh, ".credentials.yaml"), [
    "version: 1", "records:", "  deepseek-account-platform/default:", "    kind: grant", "    payload:",
    "      version: 1", "      token: fixture-grant", "      issuer: https://example.test", "",
  ].join("\n"));
  const [target] = await officialQuotaTargets(null, { DSH_HOME: dsh }, home, (row) => row.provider === "deepseek");
  assert.equal(target.accountVerified, true);
  assert.equal(target.hasApiKey, false);
  const registry = new QuotaRegistry({ providers: { deepseek: { read: readDeepSeekQuota } },
    fetcher: async () => assert.fail("account OAuth must never be sent to the API key balance endpoint") });
  try {
    const snapshot = await registry.refresh(target);
    assert.deepEqual([snapshot.status, snapshot.message, snapshot.displayMode], ["unknown", "账户版无余额接口", "none"]);
    assert.equal(unifiedQuotaItems([registry.get(target)], [], queueStore())[0].message, "账户版无余额接口");
    const store = new RelayStore(home);
    const { profile } = store.addCliAccountProfile("deepseek-harness", "备用");
    const backupDir = resolveProfileDir(home, "deepseek-harness", profile.id);
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(path.join(dsh, ".credentials.yaml"), path.join(backupDir, ".credentials.yaml"));
    const [backup] = await officialQuotaTargets(store, { DSH_HOME: dsh, DEEPSEEK_API_KEY: "sk-main" }, home,
      (row) => row.provider === "deepseek" && row.profileId === profile.id);
    assert.equal(backup.env.DSH_HOME, backupDir);
    assert.equal(backup.hasApiKey, false);
    assert.equal(backup.accountVerified, true);
    assert.notEqual(backup.accountScope, target.accountScope);
    assert.equal((await registry.refresh(backup)).message, "账户版无余额接口");
  } finally {
    await registry.close();
  }
});

test("GET /api/quotas displayMode covers dual_ring / single_ring / value_only / none", { timeout: TIMEOUT }, () => {
  const dual = quotaSnapshot(identity("codex"), { windows: [
    { label: "5h", remainingPercent: 82 }, { label: "7d", remainingPercent: 41 },
  ] });
  assert.deepEqual([dual.displayMode, dual.primaryPct, dual.secondaryPct, dual.valueText],
    ["dual_ring", 82, 41, null]);

  const single = quotaSnapshot(identity("fixture"), { windows: [{ label: "Credits", used: 2, limit: 10 }] });
  assert.deepEqual([single.displayMode, single.primaryPct, single.secondaryPct], ["single_ring", 80, null]);

  // A balance with no total limit must never draw a fake ring — it degrades to value_only.
  const balance = quotaSnapshot(identity("amp"), { windows: [{ label: "Individual credits", remaining: 2.5, unit: "USD" }] });
  assert.deepEqual([balance.displayMode, balance.valueText, balance.primaryPct], ["value_only", "$2.50", null]);
  const points = quotaSnapshot(identity("fixture"), { windows: [{ label: "Points", remaining: 10200, unit: "积分" }] });
  assert.deepEqual([points.displayMode, points.valueText], ["value_only", "10200 积分"]);

  const unknown = quotaSnapshot(identity("fixture"), { windows: [{ label: "Tokens", used: 12345 }] });
  assert.equal(unknown.displayMode, "none");
  const loggedOut = quotaSnapshot(identity("fixture"), { windows: [{ label: "Week", usedPercent: 90 }], status: "unauthenticated" });
  assert.deepEqual([loggedOut.displayMode, loggedOut.primaryPct], ["none", null]);

  const row = { ...identity("codex"), snapshot: dual };
  const [item] = unifiedQuotaItems([row], [], queueStore());
  assert.deepEqual([item.displayMode, item.primaryPct, item.secondaryPct, item.valueText,
    item.accountLabel, item.profileId, item.engineId], ["dual_ring", 82, 41, null, null, "default", "codex"]);
});

test("job completion never blind-refreshes; install/login and 429 refresh exactly one account", { timeout: TIMEOUT }, async (t) => {
  let now = 1_900_000_000_000;
  const first = identity("agy");
  const second = identity("agy", "second");
  const calls = [];
  const registry = new QuotaRegistry({ now: () => now, providers: { agy: { read: async ({ profileId }) => {
    calls.push(profileId);
    return { windows: [{ label: "Weekly", remainingPercent: 50 }] };
  } } } });
  const scheduler = new QuotaScheduler({ env: {}, store: queueStore(), quotas: registry, plugins: noPlugins,
    now: () => now, installed: () => true,
    targets: async (include) => [first, second].filter(include || (() => true)) });
  t.after(async () => { scheduler.close(); await registry.close(); });
  registry.save(first, { windows: [{ label: "Weekly", remainingPercent: 60 }] });
  registry.save(second, { windows: [{ label: "Weekly", remainingPercent: 60 }] });

  // A finished job only calling the old two-argument hook is a no-op.
  await scheduler.postJob({ engine: "agy" }, "default");
  assert.deepEqual(calls, []);

  // Timing ② — in-app login/install and a 429/error refresh only the affected account.
  await scheduler.onInstalledOrLoggedIn({ engine: "agy" }, "second");
  await scheduler.onRateLimited({ engine: "agy" }, "second");
  await scheduler.onQuotaError({ engine: "agy" }, "second");
  assert.deepEqual(calls, ["second", "second", "second"]);
  assert.deepEqual(registry.get(first).snapshot.windows.map(({ remainingPercent }) => remainingPercent), [60]);

  // The low-frequency safety floor is 15–30 minutes, not a 60-second window scan.
  now += 1;
  await scheduler.run(scheduler.officialTask(first), 20 * 60_000);
  assert.equal(calls.length, 3);
  now += 20 * 60_000;
  await scheduler.run(scheduler.officialTask(first), 20 * 60_000);
  assert.equal(calls.length, 4);
});

test("local cache subtraction is account/window/unit scoped and token-delta safe", { timeout: TIMEOUT }, async (t) => {
  const target = identity("amp");
  const registry = new QuotaRegistry({ providers: { amp: { read: async () => ({ windows: [] }) } } });
  const scheduler = new QuotaScheduler({ env: {}, store: queueStore(), quotas: registry, plugins: noPlugins,
    installed: () => true, targets: async (include) => [target].filter(include || (() => true)) });
  t.after(async () => { scheduler.close(); await registry.close(); });
  registry.save(target, { windows: [{ label: "Individual credits", unit: "USD", remaining: 10, limit: 100 }] });

  const applied = scheduler.applyLocalUsage(target, { accountScope: target.accountScope, eventId: "evt-1",
    windows: [{ label: "Individual credits", unit: "USD", deducted: 2 }] });
  assert.equal(applied.ok, true);
  assert.equal(applied.snapshot.windows[0].remaining, 8);
  assert.equal(applied.snapshot.windows[0].remainingPercent, 8);
  // The same upstream event is idempotent instead of double-subtracting.
  const again = scheduler.applyLocalUsage(target, { accountScope: target.accountScope, eventId: "evt-1",
    windows: [{ label: "Individual credits", unit: "USD", deducted: 2 }] });
  assert.equal(again.idempotent, true);
  assert.equal(registry.get(target).snapshot.windows[0].remaining, 8);
  assert.equal(registry.get(target).snapshot.lastUsageEventId, "evt-1");
  // The idempotency cursor is persisted on the snapshot, so a fresh scheduler cannot double-apply.
  const restarted = new QuotaScheduler({ env: {}, store: queueStore(), quotas: registry, plugins: noPlugins,
    installed: () => true, targets: async () => [target] });
  try {
    const replay = restarted.applyLocalUsage(target, { accountScope: target.accountScope, eventId: "evt-1",
      windows: [{ label: "Individual credits", unit: "USD", deducted: 2 }] });
    assert.equal(replay.idempotent, true);
    assert.equal(registry.get(target).snapshot.windows[0].remaining, 8);
  } finally { restarted.close(); }

  // Token counters, percent-only guesses and other accounts/units are rejected, never converted.
  for (const [update, reason] of [
    [{ accountScope: target.accountScope, windows: [{ label: "Individual credits", unit: "USD", usedTokens: 500 }] }, "token_delta_not_convertible"],
    [{ accountScope: target.accountScope, windows: [{ label: "Individual credits", unit: "USD", remainingPercent: 50 }] }, "percent_without_denominator"],
    [{ accountScope: quotaScope("other"), eventId: "x", windows: [{ label: "Individual credits", unit: "USD", deducted: 1 }] }, "account_mismatch"],
    [{ accountScope: target.accountScope, eventId: "x", windows: [{ label: "Individual credits", unit: "CNY", deducted: 1 }] }, "unit_mismatch"],
    [{ accountScope: target.accountScope, windows: [{ label: "Individual credits", unit: "USD", deducted: 1 }] }, "missing_event_id"],
  ]) {
    const result = scheduler.applyLocalUsage(target, update);
    assert.equal(result.ok, false, reason);
    assert.ok(String(result.reason).includes(reason) || result.reason === reason, `${reason}: ${result.reason}`);
  }
  assert.equal(registry.get(target).snapshot.windows[0].remaining, 8);

  // Absolute remaining values are accepted only for the same account/window/unit and are idempotent.
  const absolute = applyLocalQuotaDelta(registry.get(target).snapshot, {
    accountScope: target.accountScope, windows: [{ label: "Individual credits", unit: "USD", remaining: 0 }],
  });
  assert.deepEqual([absolute.ok, absolute.zero, absolute.snapshot.windows[0].remaining], [true, true, 0]);

  // Production entry point: the job's engine/profile resolves to exactly one cached account.
  const byAccount = await scheduler.applyAccountUsage({ engine: "amp" }, "default", {
    windows: [{ label: "Individual credits", unit: "USD", remaining: 6 }],
  });
  assert.equal(byAccount.ok, true, byAccount.reason);
  assert.equal(registry.get(target).snapshot.windows[0].remaining, 6);
  const missing = await scheduler.applyAccountUsage({ engine: "amp" }, "not-an-account", {
    windows: [{ label: "Individual credits", unit: "USD", remaining: 1 }],
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "target_not_found");
  assert.equal(registry.get(target).snapshot.windows[0].remaining, 6, "no write may target the wrong account");
});

test("#1 can be disabled and rotation/quota scheduling skips it while keeping backups", { timeout: TIMEOUT }, async (t) => {
  const dataDir = tempDir(t);
  const home = path.join(dataDir, "home");
  fs.mkdirSync(path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public"), { recursive: true });
  fs.writeFileSync(path.join(home, ".minimax", "auth", "prod", "cn", "mcode-public", "auth.json"),
    JSON.stringify({ refreshToken: "fixture" }));
  const store = new RelayStore(dataDir);
  const backup = store.addCliAccountProfile("minimax", "Backup").profile;
  const patched = store.updateCliAccountProfile("minimax", "default", { enabled: false });
  assert.equal(patched.ok, true);
  assert.equal(patched.profile.enabled, false);
  assert.equal(store.getCliAccountProfiles("minimax").find((profile) => profile.id === "default").enabled, false);
  assert.deepEqual(enabledProfileIds(store, "minimax"), [backup.id]);

  const targets = await officialQuotaTargets(store, { HOME: home, LOCALAPPDATA: path.join(home, "local") }, home);
  const minimax = targets.filter((target) => target.provider === "minimax").map((target) => target.profileId);
  assert.ok(!minimax.includes("default"), "a disabled #1 must not be scheduled");
  assert.ok(minimax.includes(backup.id));
});

test("#1 unbind persists across restart, is hidden from profiles and never touches the native CLI dir", { timeout: TIMEOUT }, async (t) => {
  const dataDir = tempDir(t);
  const nativeDir = path.join(dataDir, "native-codex");
  fs.mkdirSync(nativeDir, { recursive: true });
  const nativeAuth = path.join(nativeDir, "auth.json");
  fs.writeFileSync(nativeAuth, JSON.stringify({ tokens: { account_id: "native-account" } }));
  const before = fs.readFileSync(nativeAuth);

  let store = new RelayStore(dataDir);
  writeAccountMeta(dataDir, "codex", "default", { accountFingerprint: "deadbeef" });
  const unbound = store.deleteCliAccountProfile("codex", "default");
  assert.deepEqual([unbound.ok, unbound.unbound], [true, true]);
  assert.deepEqual(store.getCliAccountProfiles("codex"), []);
  assert.equal(store.isDefaultAccountUnbound("codex"), true);
  assert.deepEqual(fs.readFileSync(nativeAuth), before, "native login directory must stay untouched");
  assert.equal(fs.existsSync(nativeAuth), true);

  store = new RelayStore(dataDir);
  assert.equal(store.isDefaultAccountUnbound("codex"), true);
  assert.deepEqual(store.getCliAccountProfiles("codex"), []);
  assert.equal(store.getRawCliAccountProfiles("codex").find((profile) => profile.id === "default").defaultAccountUnbound, true);
  const targets = await officialQuotaTargets(store, { CODEX_HOME: nativeDir }, dataDir);
  assert.ok(!targets.some((target) => target.provider === "codex" && target.profileId === "default"));
  assert.deepEqual(fs.readFileSync(nativeAuth), before);
});

test("re-login and same-fingerprint login rebind #1 and dedupe the extra profile; reorder persists", { timeout: TIMEOUT }, async (t) => {
  const dataDir = tempDir(t);
  let store = new RelayStore(dataDir);
  writeAccountMeta(dataDir, "minimax", "default", { accountFingerprint: "deadbeef" });
  store.deleteCliAccountProfile("minimax", "default");
  const duplicate = store.addCliAccountProfile("minimax", "Same account").profile;
  store = new RelayStore(dataDir);
  const reconciled = store.reconcileCliAccountLogin("minimax", duplicate.id, "deadbeef");
  assert.equal(reconciled.rebound, true);
  assert.equal(reconciled.duplicateOf, "default");
  assert.equal(reconciled.removedProfileId, duplicate.id);
  assert.deepEqual(store.getCliAccountProfiles("minimax").map(({ id }) => id), ["default"]);

  // The same dedupe also applies while #1 is active: no second row for the same fingerprint.
  const sameAgain = store.addCliAccountProfile("minimax", "Same again").profile;
  const activeDuplicate = store.reconcileCliAccountLogin("minimax", sameAgain.id, "deadbeef");
  assert.deepEqual([activeDuplicate.duplicateOf, activeDuplicate.removedProfileId], ["default", sameAgain.id]);
  assert.deepEqual(store.getCliAccountProfiles("minimax").map(({ id }) => id), ["default"]);

  // Clicking login again after unbinding also restores the #1 slot even without a fingerprint.
  store.deleteCliAccountProfile("minimax", "default");
  assert.deepEqual(store.getCliAccountProfiles("minimax"), []);
  assert.equal(store.reconcileCliAccountLogin("minimax", "default", "").rebound, true);
  assert.equal(store.getCliAccountProfiles("minimax")[0].id, "default");

  const second = store.addCliAccountProfile("minimax", "Second").profile;
  const third = store.addCliAccountProfile("minimax", "Third").profile;
  const reordered = store.reorderCliAccountProfiles("minimax", [third.id, "default", second.id]);
  assert.equal(reordered.ok, true);
  assert.deepEqual(reordered.profiles.map(({ id }) => id), [third.id, "default", second.id]);
  assert.deepEqual(store.reorderCliAccountProfiles("minimax", ["not-an-account"]).ok, false);
  store = new RelayStore(dataDir);
  assert.deepEqual(store.getCliAccountProfiles("minimax").map(({ id }) => id), [third.id, "default", second.id]);
});

test("MiniMax probe recognizes mcode records/mmx oauth even when the CLI binary cannot be resolved", { timeout: TIMEOUT }, async (t) => {
  const root = tempDir(t);
  const profile = path.join(root, "profile");
  const missing = { command: path.join(root, "missing-mcode") };
  fs.mkdirSync(path.join(profile, ".minimax", "auth", "prod", "cn", "mcode-public"), { recursive: true });
  fs.writeFileSync(path.join(profile, ".minimax", "auth", "prod", "cn", "mcode-public", "auth.json"),
    JSON.stringify({ schemaVersion: 1, records: {
      "com.minimax.mcode.oauth.prod.cn": { accessToken: "fixture-access", refreshToken: "fixture-refresh" },
    } }));
  clearCliAccountCache("minimax");
  const mcode = await probeMiniMaxAccount(missing, profile);
  assert.deepEqual([mcode.loggedIn, mcode.detail], [true, "cn"]);
  const account = await probeCliAccountInfo("minimax", missing, profile);
  assert.deepEqual([account.loggedIn, account.status], [true, "ready"]);

  const mmxProfile = path.join(root, "mmx-profile");
  fs.mkdirSync(path.join(mmxProfile, ".mmx"), { recursive: true });
  fs.writeFileSync(path.join(mmxProfile, ".mmx", "config.json"),
    JSON.stringify({ oauth: { access_token: "fixture", refresh_token: "fixture" }, region: "cn" }));
  clearCliAccountCache("minimax");
  const mmx = await probeMiniMaxAccount(missing, mmxProfile);
  assert.deepEqual([mmx.loggedIn, mmx.detail], [true, "mmx"]);

  const emptyProfile = path.join(root, "empty");
  fs.mkdirSync(path.join(emptyProfile, ".minimax", "auth", "prod", "en", "mcode-public"), { recursive: true });
  fs.writeFileSync(path.join(emptyProfile, ".minimax", "auth", "prod", "en", "mcode-public", "auth.json"),
    JSON.stringify({ records: { "com.minimax.mcode.oauth.prod.en": { schemaVersion: 1 } } }));
  clearCliAccountCache("minimax");
  assert.deepEqual((await probeMiniMaxAccount(missing, emptyProfile)).loggedIn, false);
});

test("zero enabled isolated accounts refuses to run instead of falling back to the native login", { timeout: TIMEOUT }, async (t) => {
  const dataDir = tempDir(t);
  const store = new RelayStore(dataDir);
  let nativeRuns = 0;
  const base = {
    supportsLaunchOverlay: false,
    async runTurn() { nativeRuns += 1; return { sessionId: "native-login" }; },
  };
  const model = { id: "cli:codex:default", engine: "codex", mode: "cli" };

  // #1 paused and no enabled backup: a hard refusal, never the native ~/.codex login.
  store.updateCliAccountProfile("codex", "default", { enabled: false });
  const paused = createAccountRotationProxy(base, { engineId: "codex", store });
  assert.notEqual(paused, base, "the rotation proxy must exist even with zero accounts");
  await assert.rejects(() => paused.runTurn({ model }),
    (error) => /NO_ENABLED_ACCOUNTS/.test(error.message) && error.noEnabledAccounts === true);

  // #1 unbound and no enabled backup is the same hard refusal.
  store.updateCliAccountProfile("codex", "default", { enabled: true });
  store.deleteCliAccountProfile("codex", "default");
  const unbound = createAccountRotationProxy(base, { engineId: "codex", store });
  await assert.rejects(() => unbound.runTurn({ model }), /NO_ENABLED_ACCOUNTS/);
  assert.equal(nativeRuns, 0, "the native login directory must never be used");
});

test("a single non-default backup keeps its isolated env instead of the native main account", { timeout: TIMEOUT }, async (t) => {
  const dataDir = tempDir(t);
  const store = new RelayStore(dataDir);
  const backup = store.addCliAccountProfile("codex", "Only backup").profile;
  // Unbind #1: only one non-default backup remains enabled.
  store.deleteCliAccountProfile("codex", "default");
  assert.deepEqual(enabledProfileIds(store, "codex"), [backup.id]);
  const expectedDir = resolveProfileDir(dataDir, "codex", backup.id);
  const nativeHome = path.join(dataDir, "native-home");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = nativeHome;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  const envSeen = [];
  const selected = [];
  const base = {
    supportsLaunchOverlay: false,
    async runTurn() {
      envSeen.push(process.env.CODEX_HOME);
      return { sessionId: "backup-session" };
    },
  };
  const proxy = createAccountRotationProxy(base, { engineId: "codex", store });
  assert.notEqual(proxy, base, "a lone non-default backup still needs the isolation overlay");
  const result = await proxy.runTurn({
    model: { id: "cli:codex:default", engine: "codex", mode: "cli" },
    onProfileSelected: (profileId) => selected.push(profileId),
  });
  assert.equal(result.sessionId, "backup-session");
  assert.deepEqual(envSeen, [expectedDir], "CODEX_HOME must point at the isolated backup dir");
  assert.notEqual(envSeen[0], nativeHome, "the native #1 login dir must never be used");
  assert.deepEqual(selected, [backup.id]);
  assert.equal(proxy.currentProfileId(), backup.id);
  assert.equal(process.env.CODEX_HOME, nativeHome, "the process env must be restored after the turn");
});
