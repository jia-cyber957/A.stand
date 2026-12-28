/**
 * Pool A #40 regression suite — three原生 quota probes + ACP `quotaUsage`.
 *
 *   1. Doubao: a target that resolved a REAL uid must not fail its own identity re-check
 *      (`registry.mjs` used to call a null `readAccountIdentity()` → `probe_failed`), and a
 *      cold `<dataDir>/quota-cache.json` must still probe instead of reporting an error.
 *   2. MiniMax backup: an expired token is its own actionable state, never `mmx_not_configured`.
 *   3. Grok: common field variants still produce a window; `usedPercent: 100` stays single_ring 0%.
 *   4. ACP: only an upstream's absolute quota reading is forwarded; token counters and
 *      denominator-less percentages are rejected; a zero reading refreshes exactly once.
 *
 * Everything here is offline: no real CLI, no external quota endpoint, no real token.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { QuotaCacheStore } from "../src/core/quotas/cache-store.mjs";
import { DOUBAO_QUOTA_URL, doubaoLoginRoot, readDoubaoQuota } from "../src/core/quotas/providers/doubao.mjs";
import { parseGrokUsage } from "../src/core/quotas/providers/grok.mjs";
import { parseMiniMaxUsage, readMiniMaxQuota, resolveMiniMaxCredential } from "../src/core/quotas/providers/minimax.mjs";
import { QuotaRegistry, officialQuotaTargets } from "../src/core/quotas/registry.mjs";
import { QuotaScheduler } from "../src/core/quotas/scheduler.mjs";
import { quotaScope, quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/unified.mjs";
import { createAcpQuotaCollector } from "../src/engines/quota-usage.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";

const noPlugins = { automaticQuotaTargets: async () => [] };
const queueStore = () => ({ getRoleConfig: () => ({ queue: [] }) });
const identity = (provider, profileId = "default", extra = {}) => ({ provider, profileId, region: "default",
  accountScope: quotaScope(`${provider}:${profileId}`), source: "official_cli", accountVerified: true, ...extra });

function temp(t, prefix = "astand-a40-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function json(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const readJson = async (file) => {
  try { return JSON.parse(await fs.promises.readFile(file, "utf8")); } catch { return null; }
};

const authFile = (home, region) => path.join(home, ".minimax", "auth", "prod", region, "mcode-public", "auth.json");
const mmxFile = (home) => path.join(home, ".mmx", "config.json");

/**
 * Minimal ACP child: answers the handshake and emits one quota-bearing `usage_update`
 * notification. `--tokens-only` keeps the same token counters but drops the quota payload, so the
 * test can prove context counters are never mistaken for an allowance.
 */
const MOCK_ACP = `
import readline from "node:readline";
const tokensOnly = process.argv.includes("--tokens-only");
const sid = "ses_quota_fixture";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock", version: "1.0.0" } } });
  }
  if (msg.method === "session/new") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: [] } });
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
      sessionUpdate: "usage_update", used: 1234, size: 200000,
      ...(tokensOnly ? {} : { quota: { label: "Credits", unit: "credits", remaining: 0 } }),
    } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" },
    } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

test("Doubao: uid + window probes ok on a cold quota cache (never probe_failed)", { timeout: 30_000 }, async (t) => {
  const root = temp(t, "astand-a40-doubao-");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const home = path.join(root, "home");
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "AppData", "Local"),
    APPDATA: path.join(home, "AppData", "Roaming") };
  const loginRoot = doubaoLoginRoot({ env, home, platform: process.platform });
  json(path.join(loginRoot, "account"), { user_id: "fixture-uid" });
  json(path.join(loginRoot, "fixture-uid", "db_storage.json"),
    { cookies: [{ name: "sessionid", value: "fixture-session" }] });

  const [target] = await officialQuotaTargets(null, env, home, (row) => row.provider === "doubao");
  assert.equal(target.doubaoUid, "fixture-uid");
  assert.equal(target.accountVerified, true);
  // The regression: a resolved uid used to be paired with a null identity reader.
  assert.equal(typeof target.verifyAccount, "function");
  assert.equal(await target.verifyAccount(), true, "the same uid must re-resolve from the same login tree");

  const cacheStore = new QuotaCacheStore(dataDir);
  await cacheStore.load();
  assert.equal(fs.existsSync(path.join(dataDir, "quota-cache.json")), false, "cold install has no cache file");
  assert.equal(cacheStore.entries.size, 0);

  const registry = new QuotaRegistry({
    providers: { doubao: { read: readDoubaoQuota } },
    cacheStore,
    fetcher: async (url, options) => {
      assert.equal(url, DOUBAO_QUOTA_URL);
      assert.match(options.headers.Cookie, /sessionid=fixture-session/);
      return Response.json({ code: 0, data: {
        window_limit_section: { window_limit_groups: [{ window_limits: [
          { used_percent: 25, start_time: 0, end_time: 0, used_amount: 25, total_amount: 100 },
        ] }] },
      } });
    },
  });
  try {
    const snapshot = await registry.refresh(target);
    assert.equal(snapshot.error, null, `cold probe must not fail: ${JSON.stringify(snapshot)}`);
    assert.notEqual(snapshot.error, "probe_failed");
    assert.equal(snapshot.status, "ok");
    assert.equal(snapshot.usageKnown, true);
    assert.equal(snapshot.displayMode, "single_ring");
    assert.equal(snapshot.primaryPct, 75);
    assert.ok(snapshot.windows.length > 0, "a real window is required — no fake green on an empty reading");

    const [item] = unifiedQuotaItems([registry.get(target)], [], queueStore());
    assert.equal(item.status, "ok");
    assert.equal(item.displayMode, "single_ring");

    await cacheStore.flush();
    assert.equal(fs.existsSync(path.join(dataDir, "quota-cache.json")), true, "a real probe warms the cold cache");
    assert.equal(cacheStore.entries.size, 1);
  } finally {
    await registry.close();
  }
});

test("MiniMax backup: an expired token is 'expired', not 'not configured'", { timeout: 20_000 }, async (t) => {
  const home = temp(t, "astand-a40-minimax-");
  json(authFile(home, "cn"), { records: { "mcode.cn": {
    accessToken: "fixture-expired", expiresAtMs: Date.now() - 60_000,
  } } });

  let requested = false;
  const snapshot = await readMiniMaxQuota({
    home, env: {}, readJson,
    fetchJson: async () => { requested = true; return { response: { status: 200, ok: true }, json: {} }; },
  });
  assert.equal(requested, false, "an expired token must never be replayed upstream");
  assert.deepEqual(snapshot, { status: "unauthenticated", error: "mmx_token_expired" });

  // A non-refreshable expired mmx session is equally "expired" instead of unconfigured.
  const mmxHome = temp(t, "astand-a40-minimax-mmx-");
  json(mmxFile(mmxHome), { oauth: { access_token: "dead-mmx", expires_at: "2020-01-01T00:00:00Z" }, region: "cn" });
  const resolved = await resolveMiniMaxCredential({ home: mmxHome, env: {}, readJson });
  assert.equal(resolved.source, "mmx");
  assert.equal(resolved.expired, true);
  assert.equal(resolved.refreshable, false);
  assert.deepEqual(await readMiniMaxQuota({
    home: mmxHome, env: {}, readJson,
    run: async () => assert.fail("an expired non-refreshable session must not spawn a CLI"),
    fetchJson: async () => assert.fail("an expired non-refreshable session must not hit the network"),
  }), { status: "unauthenticated", error: "mmx_token_expired" });

  // Genuinely missing credentials keep the original "not configured" state.
  const emptyHome = temp(t, "astand-a40-minimax-empty-");
  const missing = await readMiniMaxQuota({
    home: emptyHome, env: {}, readJson,
    run: async () => assert.fail("no credential must not spawn a CLI"),
    fetchJson: async () => assert.fail("no credential must not hit the network"),
  });
  assert.deepEqual(missing, { status: "unauthenticated", error: "mmx_not_configured" });

  // The mmx CLI rejecting the only session is the same actionable state, never probe_failed.
  const cliHome = temp(t, "astand-a40-minimax-cli-");
  json(mmxFile(cliHome), { oauth: {
    access_token: "fixture-live", expires_at: "2099-01-01T00:00:00Z",
  }, region: "cn" });
  const rejected = await readMiniMaxQuota({
    home: cliHome, env: {}, readJson,
    run: async () => { throw Object.assign(new Error("mmx rejected the session"), { quotaStatus: "unauthenticated" }); },
    fetchJson: async () => assert.fail("a rejected CLI session must not be replaced by a network guess"),
  });
  assert.deepEqual(rejected, { status: "unauthenticated", error: "mmx_token_expired" });

  // The upstream's own rejection message is mapped to the same distinguishable state.
  assert.deepEqual(parseMiniMaxUsage({ base_resp: { status_msg: "login fail: Please carry the API secret key" } }),
    { status: "unauthenticated", error: "mmx_token_expired" });
  assert.deepEqual(parseMiniMaxUsage({ error: { code: 3, message: "No credentials found." } }),
    { status: "unauthenticated", error: "mmx_not_configured" });
});

test("Grok: field variants keep the window and usedPercent=100 stays single_ring 0%", { timeout: 10_000 }, () => {
  const provider = { provider: "grok", source: "official_cli" };
  const cases = [
    [{ status: "ok", usedPercent: 25 }, 75],
    [{ status: "ok", used_percent: 25 }, 75],
    [{ status: "ok", percentUsed: 25 }, 75],
    [{ status: "ok", remaining: 75 }, 75],
    [{ status: "ok", remaining: 75, unit: "%" }, 75],
    [{ status: "ok", remainingPercent: 75 }, 75],
    [{ status: "ok", remaining: 25, limit: 100 }, 25],
    [{ status: "ok", data: { used_percent: 60 } }, 40],
  ];
  for (const [payload, expected] of cases) {
    const snapshot = quotaSnapshot(provider, parseGrokUsage(payload));
    assert.equal(snapshot.usageKnown, true, `window must not be dropped: ${JSON.stringify(payload)}`);
    assert.equal(snapshot.status, "ok", JSON.stringify(payload));
    assert.equal(snapshot.displayMode, "single_ring", JSON.stringify(payload));
    assert.equal(snapshot.primaryPct, expected, JSON.stringify(payload));
  }
  // Full usage is a REAL 0% remaining, not "no quota interface".
  const exhausted = quotaSnapshot(provider, parseGrokUsage({ status: "ok", usedPercent: 100 }));
  assert.equal(exhausted.usageKnown, true);
  assert.equal(exhausted.displayMode, "single_ring");
  assert.equal(exhausted.primaryPct, 0);
  assert.equal(exhausted.windows[0].remainingPercent, 0);
  // Logged-out still wins over any stale numbers.
  assert.equal(quotaSnapshot(provider, parseGrokUsage({ status: "not_logged_in", usedPercent: 10 })).status,
    "unauthenticated");
});

test("ACP collector: only real absolute quota readings become quotaUsage", { timeout: 10_000 }, () => {
  const collector = createAcpQuotaCollector({ engineId: "mock", now: () => 1_700_000_000_000 });
  const seen = [];
  const wrapped = collector.wrap((msg) => seen.push(msg));
  const update = (value) => ({ method: "session/update", params: { sessionId: "s", update: value } });

  // Context/token counters are NOT a quota reading.
  wrapped(update({ sessionUpdate: "usage_update", used: 1234, size: 200_000 }));
  assert.equal(collector.usage(), null);

  // A percentage without the upstream's own denominator is a guess, not a reading.
  wrapped(update({ sessionUpdate: "usage_update", quota: { label: "Credits", remainingPercent: 50 } }));
  assert.equal(collector.usage(), null);

  // Token counters smuggled into a quota container are rejected too.
  wrapped(update({ sessionUpdate: "usage_update", quota: { label: "Credits", remainingTokens: 10 } }));
  assert.equal(collector.usage(), null);

  // An absolute balance is accepted and keeps the upstream's label/unit.
  wrapped(update({ sessionUpdate: "usage_update", used: 99, size: 200_000,
    quota: { label: "Credits", unit: "credits", remaining: 0 } }));
  assert.deepEqual(collector.usage(), {
    eventId: "acp-quota:mock:0:1700000000000",
    windows: [{ label: "Credits", unit: "credits", remaining: 0 }],
  });
  assert.equal(seen.length, 4, "the collector must never swallow the streaming updates");

  // A percentage paired with a real total is still an absolute reading.
  const percent = createAcpQuotaCollector({ engineId: "mock", now: () => 1_700_000_000_100 });
  percent.collect(update({ sessionUpdate: "usage_update",
    quota: { label: "Credits", unit: "credits", remainingPercent: 40, limit: 10 } }));
  assert.equal(percent.usage().windows[0].remaining, 4);

  // Both supported wrapper shapes: `_meta.quota` and an explicit quota_update notification.
  const meta = createAcpQuotaCollector({ engineId: "mock", now: () => 1_700_000_000_200 });
  meta.collect(update({ sessionUpdate: "usage_update", _meta: { quota: { label: "Weekly", remaining: 3 } } }));
  assert.equal(meta.usage().windows[0].remaining, 3);
  const explicit = createAcpQuotaCollector({ engineId: "mock", now: () => 1_700_000_000_300 });
  explicit.collect(update({ sessionUpdate: "quota_update", label: "Weekly", unit: "credits", remaining: 2 }));
  assert.deepEqual(explicit.usage().windows[0], { label: "Weekly", unit: "credits", remaining: 2 });

  // The wrapper preserves the streaming listener's finish() hook.
  let finished = 0;
  const finishedCollector = createAcpQuotaCollector();
  const passthrough = finishedCollector.wrap(Object.assign(() => {}, { finish: () => { finished += 1; } }));
  passthrough.finish();
  assert.equal(finished, 1);
});

test("Universal ACP turn forwards a real quota notification as quotaUsage", { timeout: 30_000 }, async (t) => {
  const root = temp(t, "astand-a40-acp-");
  const mock = path.join(root, "mock-acp.mjs");
  fs.writeFileSync(mock, MOCK_ACP, "utf8");
  const descriptor = (extra = []) => ({ id: "mock-acp", labelEn: "Mock ACP", protocol: "acp",
    command: process.execPath, args: [mock, ...extra], readOnlyMode: "plan", writeMode: "build" });
  const resolver = () => ({ command: process.execPath, useShell: false });
  const turn = async (extra = []) => {
    const engine = new UniversalAcpEngine(descriptor(extra), resolver);
    try {
      return await engine.runTurn({ cwd: root, role: "oracle", model: { modelName: "mock" }, prompt: "quota fixture" });
    } finally {
      await engine.shutdown();
    }
  };

  const result = await turn();
  assert.equal(result.text, "ok");
  assert.ok(result.quotaUsage, "a real upstream quota notification must reach the turn result");
  assert.deepEqual(result.quotaUsage.windows, [{ label: "Credits", unit: "credits", remaining: 0 }]);
  assert.match(result.quotaUsage.eventId, /^acp-quota:mock-acp:0:\d+$/);

  // Same token counters, no quota payload → NO quotaUsage at all (never a fabricated reading).
  const tokensOnly = await turn(["--tokens-only"]);
  assert.equal(tokensOnly.quotaUsage, undefined);
  assert.equal(Object.hasOwn(tokensOnly, "quotaUsage"), false);
});

test("ACP zero quotaUsage refreshes that account exactly once (wrong account/no cache rejected)", { timeout: 20_000 }, async (t) => {
  let refreshes = 0;
  const target = identity("agy", "default", { accountScope: quotaScope("acp-zero-account") });
  const registry = new QuotaRegistry({ providers: { agy: { read: async () => {
    refreshes += 1;
    return { windows: [{ label: "Credits", unit: "credits", remaining: 0, limit: 20 }] };
  } } } });
  const scheduler = new QuotaScheduler({ env: {}, store: queueStore(), quotas: registry, plugins: noPlugins,
    installed: () => true, targets: async (include) => [target].filter(include || (() => true)) });
  t.after(async () => { scheduler.close(); await registry.close(); });
  registry.save(target, { windows: [{ label: "Credits", unit: "credits", remaining: 10, limit: 20 }] });

  const collector = createAcpQuotaCollector({ engineId: "agy", now: () => 1_700_000_000_000 });
  collector.collect({ method: "session/update", params: { sessionId: "s", update: {
    sessionUpdate: "usage_update", quota: { label: "Credits", unit: "credits", remaining: 0 },
  } } });
  const usage = collector.usage();
  const applied = await scheduler.applyAccountUsage({ engine: "agy" }, "default", usage);
  assert.equal(applied.ok, true, applied.reason);
  assert.equal(applied.zero, true);
  await scheduler.settle();
  assert.equal(refreshes, 1, "归零必须只单刷一次");

  // The exact same upstream event is an idempotent replay.
  const replay = await scheduler.applyAccountUsage({ engine: "agy" }, "default", usage);
  assert.equal(replay.idempotent, true);
  await scheduler.settle();
  assert.equal(refreshes, 1);

  // A different event id carrying the SAME real zero reading is still not a second refresh.
  const duplicate = { eventId: "acp-quota:agy:0:1700000000001", windows: usage.windows };
  const again = await scheduler.applyAccountUsage({ engine: "agy" }, "default", duplicate);
  assert.equal(again.idempotent, true);
  await scheduler.settle();
  assert.equal(refreshes, 1, "重复事件绝不能触发第二次强制刷新");

  // A reading for a different slot is rejected instead of written to another account.
  const wrongAccount = await scheduler.applyAccountUsage({ engine: "agy" }, "backup", duplicate);
  assert.deepEqual([wrongAccount.ok, wrongAccount.reason], [false, "target_not_found"]);
  const foreignScope = scheduler.applyLocalUsage(target, {
    ...duplicate, accountScope: quotaScope("some-other-account"),
  });
  assert.deepEqual([foreignScope.ok, foreignScope.reason], [false, "account_mismatch"]);

  // No cached snapshot: nothing is fabricated and no refresh is attempted.
  const emptyRegistry = new QuotaRegistry({ providers: { agy: { read: async () => {
    throw new Error("no cache must not trigger a probe");
  } } } });
  const emptyScheduler = new QuotaScheduler({ env: {}, store: queueStore(), quotas: emptyRegistry, plugins: noPlugins,
    installed: () => true, targets: async (include) => [target].filter(include || (() => true)) });
  try {
    const missing = await emptyScheduler.applyAccountUsage({ engine: "agy" }, "default", usage);
    assert.deepEqual([missing.ok, missing.reason], [false, "no_snapshot"]);
    await emptyScheduler.settle();
  } finally {
    emptyScheduler.close();
    await emptyRegistry.close();
  }
});
