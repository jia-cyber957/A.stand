import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { QuotaCacheStore } from "../src/core/quotas/cache-store.mjs";
import { pluginQuotaBindings, pluginQuotaProjection } from "../src/core/quotas/plugin-bridge.mjs";
import { QuotaRegistry } from "../src/core/quotas/registry.mjs";
import { quotaScope, quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/unified.mjs";
import { temp, TIMEOUT } from "./quota-test-helpers.mjs";
import { validateManifest } from "../src/core/plugins/manifest.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const accountScope = quotaScope("account-a");
const target = (extra = {}) => ({
  provider: "minimax", source: "official_cli", profileId: "default", region: "default",
  accountScope, accountLabel: "主", accountVerified: true, bindingIdentities: [digest("token-a")],
  ...extra,
});
const officialRow = (identity, data, extra = {}) => ({
  ...identity, refreshing: false,
  snapshot: quotaSnapshot({ ...identity, source: "official_cli" }, data),
  ...extra,
});
const pluginSnapshot = (scope, data, extra = {}) => ({
  ...quotaSnapshot({ provider: "minimax-credits", region: "default", profileId: "claimed-backup",
    accountScope: scope, source: "plugin" }, data),
  engineId: "minimax", accountLabel: "插件自报官方账号", ...extra,
});
const pluginRow = (snapshots) => ({
  id: "minimax-credits", name: "MiniMax credits", version: "1.0.0", enabled: true,
  running: null, status: "ok", snapshots,
});
const evidence = (pluginAccountScope, hashes, extra = {}) => ({
  pluginId: "minimax-credits", pluginAccountScope, engineId: "minimax", region: "default",
  credentialHashes: hashes, ...extra,
});
const queueStore = (...queue) => ({ getRoleConfig: (role) => ({ queue: role === "oracle" ? queue : [] }) });

test("an official subscription wins, duplicates collapse, and plugin expiry fills only missing fields", TIMEOUT, () => {
  const scope = quotaScope("plugin-a");
  const official = officialRow(target(), {
    windows: [{ label: "5h", remainingPercent: 80 }], plan: "M Plan",
    observedAt: "2026-12-11T00:00:00Z",
  });
  const plugin = pluginRow([pluginSnapshot(scope, {
    windows: [{ label: "Credits", remaining: 1200, unit: "credits" }],
    expiresAt: "2027-01-31T00:00:00Z",
    expiryBatches: [{ amount: 1000, unit: "credits", expiresAt: "2026-12-31" }],
    observedAt: "2026-12-11T00:10:00Z",
  })]);
  const items = unifiedQuotaItems([official], [plugin], queueStore(), {
    targets: undefined, officialTargets: [target()],
    bindings: [evidence(scope, [digest("token-a")])],
  });
  assert.equal(items.length, 1, "same engine + host account must not produce two rows");
  const [row] = items;
  assert.equal(row.source, "official_cli");
  assert.equal(row.pluginId, null);
  assert.equal(row.advisoryOnly, false);
  assert.equal(row.engineId, "minimax");
  assert.equal(row.profileId, "default");
  assert.equal(row.accountScope, accountScope);
  assert.equal(row.accountLabel, "主");
  assert.equal(row.displayMode, "single_ring");
  assert.equal(row.primaryPct, 80);
  assert.equal(row.expiresAt, "2027-01-31T00:00:00.000Z");
  assert.deepEqual(row.expiryBatches, [{ amount: 1000, unit: "credits", expiresAt: "2026-12-31T00:00:00.000Z" }]);

  const duplicated = unifiedQuotaItems([
    officialRow(target(), { windows: [{ label: "5h", remainingPercent: 20 }], observedAt: "2026-12-10T00:00:00Z" }),
    officialRow(target(), { windows: [{ label: "5h", remainingPercent: 80 }], observedAt: "2026-12-11T00:00:00Z" }),
  ], [], queueStore(), { officialTargets: [target()] });
  assert.equal(duplicated.length, 1);
  assert.equal(duplicated[0].primaryPct, 80);
});

test("an unusable official reading falls back to plugin data while keeping the official identity", TIMEOUT, () => {
  const scope = quotaScope("plugin-b");
  const official = officialRow(target(), { status: "unsubscribed" });
  const plugin = pluginRow([pluginSnapshot(scope, {
    windows: [{ label: "Credits", remaining: 250, unit: "credits" }],
    expiresAt: "2027-02-01T00:00:00Z",
  }, { observedAt: "2026-12-11T00:00:00Z" })]);
  const [row] = unifiedQuotaItems([official], [plugin], queueStore(), {
    officialTargets: [target()], bindings: [evidence(scope, [digest("token-a")])],
  });
  assert.equal(row.source, "plugin");
  assert.equal(row.pluginId, "minimax-credits");
  assert.equal(row.advisoryOnly, true);
  assert.equal(row.provider, "minimax", "the fused row stays the official engine/account");
  assert.equal(row.engineId, "minimax");
  assert.equal(row.profileId, "default");
  assert.equal(row.accountScope, accountScope);
  assert.equal(row.accountLabel, "主", "plugin self-reported labels never rename the host account");
  assert.equal(row.displayMode, "value_only");
  assert.equal(row.valueText, "250 credits");
  assert.equal(row.expiresAt, "2027-02-01T00:00:00.000Z");
});

test("regions, channels, different accounts and ambiguous bindings never merge", TIMEOUT, () => {
  const scope = quotaScope("plugin-c");
  const plugin = pluginRow([pluginSnapshot(scope, { windows: [{ label: "Credits", remaining: 10, unit: "credits" }] })]);
  // Region mismatch: same credential digest but a different region is not proof.
  const otherRegion = target({ region: "en", accountScope: quotaScope("account-en") });
  const regionItems = unifiedQuotaItems([officialRow(otherRegion, { windows: [{ label: "Week", remainingPercent: 50 }] })],
    [plugin], queueStore(), {
      officialTargets: [otherRegion],
      bindings: [evidence(scope, [digest("token-a")], { region: "default" })],
    });
  assert.equal(regionItems.length, 2);
  assert.equal(regionItems[1].source, "plugin");
  assert.equal(regionItems[1].engineId, null, "an unbound collision with an official engine is blanked");

  // Different host account: credential digests differ, so the plugin stays independent.
  const different = target({ accountScope: quotaScope("account-other"), bindingIdentities: [digest("token-other")] });
  const accountItems = unifiedQuotaItems([officialRow(different, { windows: [{ label: "Week", remainingPercent: 60 }] })],
    [plugin], queueStore(), {
      officialTargets: [different], bindings: [evidence(scope, [digest("token-a")])],
    });
  assert.equal(accountItems.length, 2);

  // Two official accounts share the same credential digest: ambiguous, never guess.
  const first = target({ profileId: "default", accountScope: quotaScope("amb-a") });
  const second = target({ profileId: "backup", accountScope: quotaScope("amb-b") });
  const ambiguous = unifiedQuotaItems([
    officialRow(first, { windows: [{ label: "Week", remainingPercent: 40 }] }),
    officialRow(second, { windows: [{ label: "Week", remainingPercent: 30 }] }),
  ], [plugin], queueStore(), {
    officialTargets: [first, second], bindings: [evidence(scope, [digest("token-a")])],
  });
  assert.equal(ambiguous.length, 3);

  // A channel is isolated from a CLI account even when the secret and engine match.
  const channel = target({ channelId: "channel-a", profileId: "channel-a", accountScope: quotaScope("channel-a"),
    bindingIdentities: [digest("token-a")] });
  const channelItems = unifiedQuotaItems([
    officialRow(target(), { windows: [{ label: "Week", remainingPercent: 40 }] }),
    officialRow(channel, { windows: [{ label: "Week", remainingPercent: 30 }] }),
  ], [plugin], queueStore(), {
    officialTargets: [target(), channel],
    bindings: [evidence(scope, [digest("token-a")], { channelId: "channel-b" })],
  });
  assert.equal(channelItems.length, 3);
  // The bound evidence still matched the CLI target, so the CLI row is fused once. The channel
  // row stays separate and the channel-scoped evidence candidate never impersonates it.
  assert.equal(channelItems.filter((row) => row.engineId === "minimax" && row.source === "official_cli").length, 2);
  assert.equal(channelItems.filter((row) => row.source === "plugin").length, 1);
});

test("plugin evidence requires a host-reviewed binding and host-observed credential digests", TIMEOUT, () => {
  const manifest = validateManifest({
    id: "minimax-credits", name: "MiniMax credits", version: "1.0.0", author: "Test", license: "MIT",
    entry: "index.mjs", allowedDomains: ["api.example.com"],
    credentials: [{ id: "token", label: "Host token", domains: ["api.example.com"] }],
    quotaBinding: { engineId: "minimax", region: "default", credentialSlot: "token" },
  });
  const result = {
    status: "ok", value: { windows: [{ label: "Credits", remaining: 10, unit: "credits" }] },
    credentialHashes: { token: [digest("token-a")] },
  };
  const snapshots = pluginQuotaProjection(manifest, result);
  assert.equal(pluginQuotaBindings(manifest, result, snapshots).length, 1);
  assert.deepEqual(pluginQuotaBindings(manifest, result, snapshots)[0].credentialHashes, [digest("token-a")]);
  // Worker-reported labels/profile/engine are not evidence: the host digest still proves the
  // same binding, and a pure plugin package without a host-reviewed binding never gets one.
  assert.deepEqual(pluginQuotaBindings(manifest, { ...result, value: { ...result.value,
    profileId: "default", accountLabel: "官方主号", engineId: "minimax" } }, snapshots)[0].credentialHashes,
  [digest("token-a")]);
  assert.deepEqual(pluginQuotaBindings({ ...manifest, quotaBinding: undefined }, result, snapshots), []);
  assert.deepEqual(pluginQuotaBindings(manifest, { ...result, credentialHashes: {} }, snapshots), []);
});

test("expiry fields persist through the shared cache and the merged item", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const cache = new QuotaCacheStore(root);
  const snapshot = quotaSnapshot({ ...target(), source: "official_cli" }, {
    windows: [{ label: "Credits", remaining: 10, unit: "credits" }],
    expiresAt: "2027-03-01T00:00:00Z",
    expiryBatches: [{ amount: 5, unit: "credits", expiresAt: "2027-02-01" }],
  });
  cache.save(snapshot, Date.now());
  await cache.flush();
  const reloaded = new QuotaCacheStore(root);
  await reloaded.load();
  const registry = new QuotaRegistry({ cacheStore: reloaded, run: async () => assert.fail("offline restart must not probe") });
  t.after(() => registry.close());
  const row = registry.get(target());
  assert.equal(row.snapshot.expiresAt, "2027-03-01T00:00:00.000Z");
  const [item] = unifiedQuotaItems([row], [], queueStore(), { officialTargets: [target()] });
  assert.equal(item.expiresAt, "2027-03-01T00:00:00.000Z");
  assert.deepEqual(item.expiryBatches, [{ amount: 5, unit: "credits", expiresAt: "2027-02-01T00:00:00.000Z" }]);
});
