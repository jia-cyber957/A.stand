import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { QuotaRegistry, officialQuotaTargets } from "../src/core/quotas/registry.mjs";
import { QuotaCacheStore, quotaCacheKey } from "../src/core/quotas/cache-store.mjs";
import { QuotaScheduler } from "../src/core/quotas/scheduler.mjs";
import { quotaScope, quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { temp, waitFor } from "./quota-test-helpers.mjs";

const target = (provider, owner = provider) => ({
  provider, source: "official_cli", profileId: "default", region: "default",
  accountScope: quotaScope(owner), accountVerified: true, stableAccountIdentity: true,
});
const good = { windows: [{ label: "Credits", remaining: 2.5, unit: "USD" }] };
const sdkFile = (login, time) => {
  const user = { host: "https://github.com", login };
  return JSON.stringify({ last_logged_in_user: user, logged_in_users: [user], last_run: time });
};

test("200 Copilot config touches and SDK preference rewrites change neither owner nor pool capacity", async t => {
  const dir = await temp(t), file = path.join(dir, ".copilot", "config.json");
  await fs.mkdir(path.dirname(file));
  const cache = new QuotaCacheStore(dir);
  let calls = 0;
  const quotas = new QuotaRegistry({ cacheStore: cache, providers: { copilot: { read: async () => {
    calls++; return { status: "unknown", error: "unrecognized_response" };
  } } } });
  const others = ["amp", "qoder", "qoder-cn", ...Array.from({ length: 124 }, (_, i) => "other" + i)];
  for (const id of others) quotas.save(target(id), good);
  const get = async () => (await officialQuotaTargets(null, { HOME: dir }, dir, t => t.provider === "copilot"))[0];
  let first;
  for (let i = 0; i < 200; i++) {
    if (i % 5 === 0) await fs.writeFile(file, sdkFile("test-user", i));
    await fs.utimes(file, 1700000000 + i, 1700000000 + i);
    const next = await get();
    first ??= next;
    assert.equal(next.accountVerified, true);
    assert.equal(first.accountScope, next.accountScope);
    assert.equal(first.credentialStamp, next.credentialStamp);
    await quotas.refresh(next);
    quotas.save(next, { status: "unknown" });
    assert.equal(quotas.cache.size, 128);
    assert.equal(cache.entries.size, 128);
  }
  assert.equal(calls, 1);
  await cache.flush();
  const restored = new QuotaCacheStore(dir);
  await restored.load();
  assert.equal(restored.entries.size, 128);
  for (const id of ["amp", "qoder", "qoder-cn"]) {
    assert.equal(quotas.get(target(id)).snapshot.valueText, "$2.50");
    assert.equal(restored.entries.get(quotaCacheKey(target(id))).snapshot.valueText, "$2.50");
  }
  await fs.writeFile(file, sdkFile("next-user", 0));
  const switched = await get();
  assert.notEqual(first.accountScope, switched.accountScope);
  assert.equal(quotaCacheKey(first), quotaCacheKey(switched));
  assert.notEqual(quotaCacheKey(first), quotaCacheKey({ ...first, source: "official_api" }));
  assert.equal(quotas.get(switched).snapshot, null);
  await quotas.close();
});

test("v2 compaction takes one newest owner and never migrates the old account's windows", async t => {
  const cache = new QuotaCacheStore(await temp(t));
  const a = target("copilot", "old"), b = target("copilot", "new");
  await fs.writeFile(cache.file, JSON.stringify({ version: 2, entries: [
    { snapshot: quotaSnapshot(a, good), savedAt: 1000 },
    { snapshot: quotaSnapshot(b, { status: "unknown" }), savedAt: 2000 },
  ] }));
  await cache.load(); await cache.flush();
  assert.equal(cache.entries.size, 1);
  assert.equal(JSON.parse(await fs.readFile(cache.file, "utf8")).entries.length, 1);
  const service = new QuotaRegistry({ cacheStore: cache });
  assert.equal(service.get(a).snapshot, null);
  assert.equal(service.get(b).snapshot.usageKnown, false);
  await service.close();
});

test("late successes and late errors after switch or unbind cannot resurrect a prior reading", async t => {
  for (const action of ["switch", "unbind", "failure"]) {
    const cache = new QuotaCacheStore(await temp(t));
    let release;
    const q = new QuotaRegistry({ cacheStore: cache, providers: { amp: { read: async () =>
      new Promise((resolve, reject) => { release = () => action === "failure" ? reject(Error("fixture")) : resolve(good); })
    } } });
    const a = target("amp", "A"), b = target("amp", "B");
    q.save(a, good);
    const old = q.refresh(a, { force: true });
    await waitFor(() => !!release);
    const staleTicket = q.beginProjection();
    q.reconcileTargets(action === "unbind" ? [] : [b]);
    assert.equal(q.reconcileTargets([a], staleTicket), false);
    if (action !== "unbind") q.save(b, { windows: [{ label: "Other", remaining: 8, unit: "USD" }] });
    release();
    assert.equal(await old, null);
    assert.equal(q.get(a).snapshot, null);
    assert.equal(q.get(b).snapshot?.valueText, action === "unbind" ? undefined : "$8.00");
    await q.close(); await cache.flush();
    assert.equal(cache.entries.size, action === "unbind" ? 0 : 1);
  }
});

test("a slow scheduler cannot reacquire a superseded account after local eligibility completes", async () => {
  let resolve, calls = 0;
  const owner = target("amp", "A"), next = target("amp", "B");
  const q = new QuotaRegistry({ providers: { amp: { read: async () => { calls++; return good; } } } });
  const scheduler = new QuotaScheduler({ quotas: q, env: {},
    installed: () => new Promise(done => { resolve = done; }) });
  q.reconcileTargets([owner]);
  const pending = scheduler.refreshMissing([owner], [q.get(owner)]);
  await waitFor(() => !!resolve);
  q.reconcileTargets([next]);
  q.save(next, good);
  resolve(true);
  await pending;
  assert.equal(calls, 0);
  assert.equal(q.get(next).snapshot.valueText, "$2.50");
  q.discardProfile("amp", "default");
  assert.equal(q.get(next).snapshot, null);
  assert.equal(await q.refresh(next, { force: true }), null);
  scheduler.close(); await q.close();
});

test("GET backfill shares scheduler cooldown, skips both Qoder PTYs and cannot self-trigger", async () => {
  let now = 1_900_000_000_000, calls = 0;
  const rows = ["qoder", "qoder-cn", "amp"].map(id => target(id));
  const q = new QuotaRegistry({ now: () => now, providers: { amp: { read: async () => {
    calls++; return { status: "error" };
  } } } });
  const scheduler = new QuotaScheduler({ quotas: q, installed: () => true, now: () => now, env: {} });
  const spin = () => scheduler.refreshMissing(rows, rows.map(r => q.get(r)));
  await Promise.all(Array.from({ length: 100 }, spin));
  assert.equal(calls, 1);
  assert.deepEqual([...q.cache.values()].map(x => x.snapshot.provider), ["amp"]);
  q.cache.clear();
  await spin(); assert.equal(calls, 1);
  now += 60001;
  await spin(); assert.equal(calls, 1);
  now += 20 * 60000;
  await spin(); assert.equal(calls, 2);
  scheduler.close(); await q.close();
});

test("same verified user retains transient data, but logout and unbinding clear both pools", async t => {
  const cache = new QuotaCacheStore(await temp(t));
  const q = new QuotaRegistry({ cacheStore: cache });
  const user = target("amp");
  q.save(user, good);
  for (const failure of [{ windows: [] }, { status: "timeout" }, { status: "unknown" }]) {
    const old = q.save(user, failure);
    assert.equal(old.valueText, "$2.50");
    assert.equal(old.stale, true);
  }
  assert.equal(q.save(user, { status: "unauthenticated" }).displayMode, "none");
  q.reconcileTargets([{ ...user, accountVerified: false }]);
  assert.equal(cache.entries.size, 0); assert.equal(q.cache.size, 0);
  await q.close(); await cache.flush();
});
