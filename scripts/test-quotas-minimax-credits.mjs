import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCreditLots, parseCreditSummary, quota } from "../plugins/minimax-credits/index.mjs";
import { PluginRegistry } from "../src/core/plugins/registry.mjs";
import { createPluginHttp } from "../src/core/plugins/http-toolbox.mjs";
import { validateManifest } from "../src/core/plugins/manifest.mjs";
import { createMiniMaxCredentialBroker, isMiniMaxBrokerDestination, isTrustedMiniMaxEntry, miniMaxAuthPath, miniMaxTokenFromAuth, MINIMAX_TRUSTED_PACKAGE_DIGEST } from "../src/core/plugins/minimax-broker.mjs";
import { pluginQuotaBindings, pluginQuotaProjection } from "../src/core/quotas/plugin-bridge.mjs";
import { QuotaCacheStore } from "../src/core/quotas/cache-store.mjs";
import { quotaScope, quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/unified.mjs";
import { temp, waitFor } from "./quota-test-helpers.mjs";

const TIMEOUT = { timeout: 30_000 };
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PLUGIN_SOURCE = path.join(ROOT, "plugins", "minimax-credits");
const CN_TOKEN = "cn-fixture-token-value";
const EN_TOKEN = "en-fixture-token-value";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const vaultStub = () => ({
  async get() { return null; },
  async configured() { return new Set(); },
  async set() { throw new Error("vault must not be written by the broker"); },
  async delete() {},
});

async function writeAuth(home, region, token, { expiresAtMs } = {}) {
  const file = miniMaxAuthPath(home, region);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({
    records: { fixture: { accessToken: token, ...(expiresAtMs ? { expiresAtMs } : {}) } },
  }));
  return file;
}

function fakeHost({ configured = [], membership = {}, details = {}, statuses = {} } = {}) {
  const calls = [];
  return {
    calls,
    credentials: { has: async (slot) => configured.includes(slot) },
    http: {
      fetch: async (url, options) => {
        calls.push({ url, options });
        return {
          status: statuses[url] ?? 200,
          ok: (statuses[url] ?? 200) >= 200 && (statuses[url] ?? 200) < 300,
          json: async () => (url.includes("credit/details") ? details : membership),
        };
      },
    },
  };
}

test("credit summary prefers op_credit_summary and only falls back when it is absent", TIMEOUT, () => {
  assert.deepEqual(parseCreditSummary({
    op_credit_summary: { total_remaining_amount: "11459.454", purchased_remaining_amount: "0", free_remaining_amount: "11459.454" },
    opcredit_balance: 0, total_remains_credit: 0,
  }), { total: 11459.454, purchased: 0, free: 11459.454 });
  // A migrated account whose summary is present but unreadable is unknown, not the stale flat zero.
  assert.equal(parseCreditSummary({ op_credit_summary: {}, opcredit_balance: 7 }), null);
  assert.deepEqual(parseCreditSummary({ opcredit_balance: 7 }), { total: 7, purchased: 0, free: 7 });
  assert.equal(parseCreditSummary(null), null);
  assert.equal(parseCreditSummary({ op_credit_summary: { total_remaining_amount: "-1" } }), null);
});

test("zero balance parses as a real zero, and lots keep only live positive remainders", TIMEOUT, () => {
  assert.deepEqual(parseCreditSummary({ op_credit_summary: { total_remaining_amount: "0" } }),
    { total: 0, purchased: 0, free: 0 });
  const now = Date.parse("2026-12-12T00:00:00Z");
  const batches = parseCreditLots({ details: [
    { remaining_amount: "100", expire_at_ms: now + 9 * 86_400_000 },
    { remaining_amount: "0", expire_at_ms: now + 5 * 86_400_000 },
    { remaining_amount: "-0.31", expire_at_ms: now + 20 * 86_400_000 },
    { remaining_amount: "50", expire_at_ms: now - 86_400_000 },
    { remaining_amount: "2000.5", expire_at_ms: now + 27 * 86_400_000 },
    { remaining_amount: "9" },
  ] }, now);
  assert.deepEqual(batches, [
    { amount: 100, unit: "credits", expiresAt: now + 9 * 86_400_000 },
    { amount: 2000.5, unit: "credits", expiresAt: now + 27 * 86_400_000 },
  ]);
  assert.deepEqual(parseCreditLots({}, now), []);
});

test("plugin quota emits value-only windows with expiry batches and separates regions", TIMEOUT, async () => {
  const now = Date.now();
  const host = fakeHost({
    configured: ["cn_token", "en_token"],
    membership: { op_credit_summary: { total_remaining_amount: "3200.227", purchased_remaining_amount: "0", free_remaining_amount: "3200.227" } },
    details: { details: [{ remaining_amount: "3200.227", expire_at_ms: now + 20 * 86_400_000 }] },
  });
  const result = await quota(host);
  assert.equal(result.snapshots.length, 2);
  const [cn, en] = result.snapshots;
  assert.equal(cn.region, "default");
  assert.equal(en.region, "en");
  assert.deepEqual(cn.windows, [{ label: "Credits", remaining: 3200.227, unit: "credits" }]);
  assert.equal(cn.windows[0].limit, undefined, "no proven total may draw a percentage ring");
  assert.equal(cn.expiryBatches.length, 1);
  assert.equal(cn.expiresAt, cn.expiryBatches[0].expiresAt);
  const slotByHost = Object.fromEntries(host.calls.filter(({ url }) => url.includes("get_membership_info"))
    .map(({ url, options }) => [new URL(url).hostname, options.credentialSlot]));
  assert.deepEqual(slotByHost, { "agent.minimax.cn": "cn_token", "agent.minimax.io": "en_token" });
});

test("unconfigured, expired-token and unknown-shape reads stay honest", TIMEOUT, async () => {
  const missing = await quota(fakeHost({ configured: [] }));
  assert.deepEqual(missing.snapshots, []);
  assert.equal(missing.status, "unauthenticated");

  const denied = await quota(fakeHost({
    configured: ["cn_token"], statuses: { "https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info": 401 },
  }));
  assert.equal(denied.snapshots[0].status, "unauthenticated");
  assert.deepEqual(denied.snapshots[0].windows ?? [], []);

  const unknown = await quota(fakeHost({ configured: ["cn_token"], membership: { something_else: true } }));
  assert.equal(unknown.snapshots[0].status, "unknown");
  assert.equal(unknown.snapshots[0].windows, undefined);

  // Ledger failure drops batches only; the proven balance still reads.
  const host = fakeHost({
    configured: ["cn_token"],
    membership: { op_credit_summary: { total_remaining_amount: "12" } },
    statuses: { "https://agent.minimax.cn/minimax-cloud/api/v1/credit/details?page_number=1&page_size=100": 500 },
  });
  const [snapshot] = (await quota(host)).snapshots;
  assert.equal(snapshot.status, "ok");
  assert.equal(snapshot.windows[0].remaining, 12);
  assert.equal(snapshot.expiryBatches, undefined);
});

test("broker resolves only the exact profile files and never plants or replays dead tokens", TIMEOUT, async (t) => {
  const home = await temp(t);
  await writeAuth(home, "cn", CN_TOKEN, { expiresAtMs: Date.now() + 3_600_000 });
  await writeAuth(home, "en", EN_TOKEN, { expiresAtMs: Date.now() - 1000 });
  const broker = createMiniMaxCredentialBroker(vaultStub(), { home, trusted: true });
  assert.equal(await broker.get("minimax-credits", "cn_token"), CN_TOKEN);
  assert.equal(await broker.get("minimax-credits", "en_token"), null, "expired tokens are not replayed");
  assert.equal(await broker.get("other-plugin", "cn_token"), null, "broker slots stay scoped to this plugin");
  await assert.rejects(() => broker.set("minimax-credits", "cn_token", "planted"), /Host-managed/);
  const configured = await broker.configured();
  assert.ok(configured.has("minimax-credits/cn_token"));
  assert.ok(!configured.has("minimax-credits/en_token"));
  assert.equal(miniMaxTokenFromAuth({ records: { a: { tokens: { access_token: " nested " } } } }), "nested");
  assert.equal(miniMaxTokenFromAuth({ accessToken: "x", expiresAt: 1 }), null);
});

test("host injection keeps each region token on its own exact domain", TIMEOUT, async (t) => {
  const home = await temp(t);
  await writeAuth(home, "cn", CN_TOKEN);
  await writeAuth(home, "en", EN_TOKEN);
  const manifest = validateManifest(JSON.parse(await fs.readFile(path.join(PLUGIN_SOURCE, "plugin.json"), "utf8")));
  const seen = [];
  const http = createPluginHttp(manifest, createMiniMaxCredentialBroker(vaultStub(), { home, trusted: true }), {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async (url, { headers }) => {
      seen.push({ host: url.hostname, authorization: headers.authorization });
      return { status: 200, body: "{}" };
    },
  });
  await http("https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info",
    { method: "POST", body: "{}", credentialSlot: "cn_token" });
  await http("https://agent.minimax.io/matrix/api/v1/commerce/get_membership_info",
    { method: "POST", body: "{}", credentialSlot: "en_token" });
  assert.deepEqual(seen, [
    { host: "agent.minimax.cn", authorization: `Bearer ${CN_TOKEN}` },
    { host: "agent.minimax.io", authorization: `Bearer ${EN_TOKEN}` },
  ]);
  await assert.rejects(
    () => http("https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info", { credentialSlot: "en_token" }),
    /outside its HTTPS permissions|Credential cannot be used/);
});

const transport = (seen, { total = "3200.227", failDetails = false } = {}) => ({
  lookup: async () => [{ address: "8.8.8.8", family: 4 }],
  request: async (url, { headers }) => {
    seen.push({ host: url.hostname, authorization: headers.authorization ?? null });
    const body = url.pathname.includes("credit/details")
      ? (failDetails ? { error: "ledger down" } : { details: [{ remaining_amount: total, expire_at_ms: Date.now() + 20 * 86_400_000 }] })
      : { op_credit_summary: { total_remaining_amount: total, purchased_remaining_amount: "0", free_remaining_amount: total } };
    return { status: url.pathname.includes("credit/details") && failDetails ? 500 : 200, body: JSON.stringify(body) };
  },
});

test("registry runs the bundled plugin end to end and hides it when disabled", TIMEOUT, async (t) => {
  const root = await temp(t);
  const home = path.join(root, "home");
  await writeAuth(home, "cn", CN_TOKEN, { expiresAtMs: Date.now() + 3_600_000 });
  const seen = [];
  const registry = new PluginRegistry(path.join(root, "state"), {
    minimaxHome: home, httpOptions: transport(seen),
  });
  t.after(() => registry.close());
  await registry.install((await registry.preview(PLUGIN_SOURCE)).previewToken, true);
  await registry.setEnabled("minimax-credits", true);
  assert.ok((await registry.automaticQuotaTargets()).includes("minimax-credits"),
    "a logged-in host profile makes the plugin an automatic quota target");
  await registry.start("minimax-credits", "quota");
  await waitFor(async () => !(await registry.list())[0]?.running);
  const [listed] = await registry.list();
  assert.equal(listed.status, "ok");
  assert.equal(listed.snapshots.length, 1);
  const [snapshot] = listed.snapshots;
  assert.equal(snapshot.displayMode, "value_only");
  assert.equal(snapshot.valueText, "3200.23 credits");
  assert.equal(snapshot.expiryBatches.length, 1);
  assert.ok(snapshot.expiresAt);
  assert.ok(!JSON.stringify(listed).includes(CN_TOKEN), "the token never reaches listing output");
  assert.deepEqual(seen.map(({ authorization }) => authorization), [`Bearer ${CN_TOKEN}`, `Bearer ${CN_TOKEN}`]);

  // Host-observed digest proves the CN reading belongs to the logged-in profile account,
  // and an unsubscribed native reading is replaced by the credits without losing identity.
  const manifest = validateManifest(JSON.parse(await fs.readFile(path.join(PLUGIN_SOURCE, "plugin.json"), "utf8")));
  const store = { getRoleConfig: () => ({ queue: [{ engine: "minimax" }] }) };
  const target = {
    provider: "minimax", source: "official_cli", profileId: "default", region: "default",
    accountScope: quotaScope("minimax-account"), accountLabel: "主", accountVerified: true,
    bindingIdentities: [digest(CN_TOKEN)],
  };
  const official = { ...target, refreshing: false,
    snapshot: quotaSnapshot({ ...target, source: "official_cli" }, { status: "not_subscribed" }) };
  const result = { status: "ok", credentialHashes: { cn_token: [digest(CN_TOKEN)] } };
  const projected = pluginQuotaProjection(manifest, { ...result, value: { snapshots: [snapshot] } });
  const bindings = pluginQuotaBindings(manifest, result, projected);
  assert.equal(bindings.length, 1);
  const [row] = unifiedQuotaItems([official], [{ id: "minimax-credits", enabled: true, running: null, snapshots: projected }],
    store, { officialTargets: [target], bindings });
  assert.equal(row.displayMode, "value_only");
  assert.equal(row.accountLabel, "主");
  assert.equal(row.accountScope, target.accountScope);
  assert.ok(row.expiryBatches?.length, "expiry batches survive the native-first merge");

  await registry.setEnabled("minimax-credits", false);
  const [disabled] = await registry.list();
  assert.deepEqual(disabled.snapshots, [], "disabled plugin data must not surface");
});

test("cached credits survive a compliant restart through the shared cache", TIMEOUT, async (t) => {
  const root = await temp(t);
  const home = path.join(root, "home");
  await writeAuth(home, "cn", CN_TOKEN);
  const dataDir = path.join(root, "state");
  const cache = new QuotaCacheStore(dataDir);
  await cache.load();
  const registry = new PluginRegistry(dataDir, { cacheStore: cache, minimaxHome: home, httpOptions: transport([]) });
  await registry.install((await registry.preview(PLUGIN_SOURCE)).previewToken, true);
  await registry.setEnabled("minimax-credits", true);
  await registry.start("minimax-credits", "quota");
  await waitFor(async () => !(await registry.list())[0]?.running);
  await cache.flush();
  await registry.close();

  const reloaded = new QuotaCacheStore(dataDir);
  await reloaded.load();
  const restarted = new PluginRegistry(dataDir, {
    cacheStore: reloaded, minimaxHome: home,
    httpOptions: { lookup: async () => { throw new Error("offline restart must not call out"); },
      request: async () => { throw new Error("offline restart must not call out"); } },
  });
  t.after(() => restarted.close());
  const [listed] = await restarted.list();
  assert.equal(listed.snapshots.length, 1, "enabled plugin restores its cached reading after restart");
  assert.equal(listed.snapshots[0].displayMode, "value_only");
  assert.ok(!JSON.stringify(listed).includes(CN_TOKEN));
});

test("nested token extraction inherits the earliest expiry along its ancestor chain", TIMEOUT, async (t) => {
  const now = Date.now();
  // Parent record expired, token lives only in the nested tokens object: must not resurrect.
  assert.equal(miniMaxTokenFromAuth({ records: { a: { expiresAtMs: now - 1000, tokens: { access_token: "nested-dead" } } } }, now), null);
  // Root-level nested tokens inherit the root expiry; records are peer entries with their own expiry.
  assert.equal(miniMaxTokenFromAuth({ expiresAt: now - 1000, tokens: { access_token: "nested-dead" } }, now), null);
  assert.equal(miniMaxTokenFromAuth({ expiresAt: now - 1000, records: { a: { expiresAtMs: now + 3_600_000, tokens: { access_token: "peer-live" } } } }, now), "peer-live");
  // Earliest expiry wins across fields along the chain.
  assert.equal(miniMaxTokenFromAuth({ records: { a: { expiresAtMs: now + 3_600_000, expires_at: now - 1, accessToken: "dead-earliest" } } }, now), null);
  assert.equal(miniMaxTokenFromAuth({ records: { a: { expiresAtMs: now + 3_600_000, tokens: { access_token: "dead-nested-earliest", expiresAt: now - 1 } } } }, now), null);
  // An expiry field that cannot be proven live fails closed.
  assert.equal(miniMaxTokenFromAuth({ records: { a: { expiresAt: "not-a-date", accessToken: "unverifiable" } } }, now), null);
  // Valid nested token under a valid parent still resolves.
  assert.equal(miniMaxTokenFromAuth({ records: { a: { expiresAtMs: now + 3_600_000, tokens: { access_token: "nested-live" } } } }, now), "nested-live");
  assert.equal(miniMaxTokenFromAuth({ records: { a: { expiresAtMs: now + 3_600_000, tokens: { access_token: "nested-live", expiresAt: now + 7_200_000 } } } }, now), "nested-live");

  // Through the host HTTP exit: an expired nested token is never sent.
  const home = await temp(t);
  const file = miniMaxAuthPath(home, "cn");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({
    records: { fixture: { expiresAtMs: now - 1000, tokens: { access_token: CN_TOKEN } } },
  }));
  const manifest = validateManifest(JSON.parse(await fs.readFile(path.join(PLUGIN_SOURCE, "plugin.json"), "utf8")));
  const seen = [];
  const http = createPluginHttp(manifest, createMiniMaxCredentialBroker(vaultStub(), { home, trusted: true }), {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async (url, { headers }) => { seen.push(headers.authorization ?? null); return { status: 200, body: "{}" }; },
  });
  await assert.rejects(
    () => http("https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info", { credentialSlot: "cn_token" }),
    /credential/);
  assert.deepEqual(seen, [], "no request carrying an expired token may leave the host");

  await fs.writeFile(file, JSON.stringify({
    records: { fixture: { expiresAtMs: now + 3_600_000, tokens: { access_token: CN_TOKEN } } },
  }));
  await http("https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info", { credentialSlot: "cn_token" });
  assert.deepEqual(seen, [`Bearer ${CN_TOKEN}`], "a live nested token still injects on its exact domain");
});

test("host trust and destination contracts are pure exact-match predicates; unauthorized broker exposes no slot value", TIMEOUT, async (t) => {
  const manifest = validateManifest(JSON.parse(await fs.readFile(path.join(PLUGIN_SOURCE, "plugin.json"), "utf8")));
  // Trust requires the fixed identity shape *and* the pinned package-byte fingerprint.
  assert.equal(isTrustedMiniMaxEntry({ manifest, digest: MINIMAX_TRUSTED_PACKAGE_DIGEST }), true);
  assert.equal(isTrustedMiniMaxEntry({ manifest, digest: "0".repeat(64) }), false, "any other fingerprint is rejected");
  assert.equal(isTrustedMiniMaxEntry({ manifest: { ...manifest, allowedDomains: ["unrelated.example.com"] }, digest: MINIMAX_TRUSTED_PACKAGE_DIGEST }), false);
  assert.equal(isTrustedMiniMaxEntry({ digest: MINIMAX_TRUSTED_PACKAGE_DIGEST }), false);
  assert.equal(isTrustedMiniMaxEntry(null), false);

  // Each broker slot has exactly one host-fixed destination.
  assert.equal(isMiniMaxBrokerDestination("cn_token", "agent.minimax.cn"), true);
  assert.equal(isMiniMaxBrokerDestination("en_token", "agent.minimax.io"), true);
  assert.equal(isMiniMaxBrokerDestination("cn_token", "agent.minimax.io"), false, "regions never cross");
  assert.equal(isMiniMaxBrokerDestination("en_token", "agent.minimax.cn"), false);
  assert.equal(isMiniMaxBrokerDestination("cn_token", "unrelated.example.com"), false);
  assert.equal(isMiniMaxBrokerDestination("unknown_slot", "agent.minimax.cn"), false);

  // Broker construction defaults to deny; without explicit host trust no slot value is exposed,
  // even when a live host profile record exists on disk.
  const home = await temp(t);
  await writeAuth(home, "cn", CN_TOKEN, { expiresAtMs: Date.now() + 3_600_000 });
  await writeAuth(home, "en", EN_TOKEN, { expiresAtMs: Date.now() + 3_600_000 });
  for (const options of [{}, { trusted: false }]) {
    const broker = createMiniMaxCredentialBroker(vaultStub(), { home, ...options });
    assert.equal(await broker.get("minimax-credits", "cn_token"), null);
    assert.equal(await broker.get("minimax-credits", "en_token"), null);
    const configured = await broker.configured();
    assert.ok(!configured.has("minimax-credits/cn_token"));
    assert.ok(!configured.has("minimax-credits/en_token"));
  }
});
