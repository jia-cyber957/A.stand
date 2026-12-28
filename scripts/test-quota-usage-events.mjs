/**
 * Regression: `quotaUsage` must come from a REAL upstream event, never from a fabricated guess.
 *
 * The quota scheduler only accepts an absolute remaining amount (or an event-scoped deduction)
 * that names the same account scope, window label and unit as the cached official snapshot.
 * Percentages without a denominator and token counters are rejected on purpose.
 *
 * Covered here:
 *   1. the mapper reports only what the upstream actually sent (and nothing otherwise);
 *   2. the Codex adapter forwards the app-server's own rate-limit reading as `quotaUsage`;
 *   3. an upstream that provides no reading produces NO `quotaUsage` at all;
 *   4. a locally estimated zero really triggers exactly one forced refresh of that account.
 *
 * Watchdog: the whole file must finish within 30s.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { runCodexTurn } from "../src/engines/codex/turn.mjs";
import {
  CODEX_CREDITS_LABEL,
  CODEX_CREDITS_UNIT,
  mapRateLimitQuotaUsage,
  quotaUsageEventId,
  readNativeQuotaUsage,
} from "../src/engines/quota-usage.mjs";
import { QuotaRegistry } from "../src/core/quotas/registry.mjs";
import { QuotaScheduler } from "../src/core/quotas/scheduler.mjs";

const TIMEOUT = { timeout: 10_000 };
const noPlugins = { automaticQuotaTargets: async () => [] };
const queueStore = () => ({ getRoleConfig: () => ({ queue: [] }) });

function codexSnapshot(overrides = {}) {
  return {
    planType: "plus",
    primary: { usedPercent: 40, remainingPercent: 60, windowDurationMins: 300, resetsAtMs: null },
    secondary: { usedPercent: 10, remainingPercent: 90, windowDurationMins: 10080, resetsAtMs: null },
    credits: { balance: 12.5, hasCredits: true, unlimited: false },
    fetchedAtMs: 1_700_000_000_000,
    generation: 3,
    accountScope: "C:\\codex-home",
    stale: false,
    ...overrides,
  };
}

/** Minimal Codex engine double: only the fields runCodexTurn touches. */
function fakeCodexEngine({ latestRateLimits = null } = {}) {
  return {
    activeTurns: new Map(),
    turnListeners: new Map(),
    stderrRing: [],
    latestRateLimits,
  };
}

function fakeCtx(engine) {
  return {
    ensureThread: async () => ({
      sessionId: "thread-fixture",
      reused: false,
      resumedFromDisk: false,
      resolvedModel: "gpt-fixture",
    }),
    request: async (method) => {
      if (method === "turn/start") {
        const listener = engine.turnListeners.get("thread-fixture");
        listener?.({
          method: "turn/completed",
          params: { turn: { id: "turn-fixture", status: "completed", items: [{ type: "agentMessage", text: "ok" }] } },
        });
        return { turn: { id: "turn-fixture" } };
      }
      return {};
    },
    classifyError: (text) => new Error(text),
    setActiveTurnId: () => {},
  };
}

async function runFixtureTurn(engine) {
  return runCodexTurn(engine, fakeCtx(engine), {
    cwd: process.cwd(),
    role: "oracle",
    model: { modelName: "gpt-fixture" },
    prompt: "fixture",
    effort: "medium",
    sandbox: "read-only",
  });
}

test("the mapper reports only the upstream's absolute credits allowance", TIMEOUT, () => {
  const mapped = mapRateLimitQuotaUsage(codexSnapshot());
  assert.ok(mapped, "an upstream credits reading must be mapped");
  assert.equal(mapped.windows.length, 1);
  assert.deepEqual(mapped.windows[0], { label: CODEX_CREDITS_LABEL, unit: CODEX_CREDITS_UNIT, remaining: 12.5 });
  assert.equal(mapped.eventId, quotaUsageEventId(codexSnapshot(), "codex-rate-limits"));
  assert.match(mapped.eventId, /^codex-rate-limits:3:1700000000000$/);

  // The 5h/7d windows are percentages without a denominator: they are dropped, never converted.
  assert.equal(mapped.windows.some((window) => "remainingPercent" in window || "usedPercent" in window), false);
});

test("the mapper returns nothing when the upstream provided no usable reading", TIMEOUT, () => {
  assert.equal(mapRateLimitQuotaUsage(null), null);
  assert.equal(mapRateLimitQuotaUsage(undefined), null);
  assert.equal(mapRateLimitQuotaUsage(codexSnapshot({ credits: null })), null, "no credits block at all");
  assert.equal(mapRateLimitQuotaUsage(codexSnapshot({ credits: { hasCredits: false } })), null, "no credits on the plan");
  assert.equal(mapRateLimitQuotaUsage(codexSnapshot({ credits: { hasCredits: true, unlimited: true, balance: 99 } })), null,
    "an unlimited plan has no consumable balance");
  assert.equal(mapRateLimitQuotaUsage(codexSnapshot({ credits: { hasCredits: true, balance: null } })), null,
    "a missing balance is not a zero balance");
  assert.equal(mapRateLimitQuotaUsage(codexSnapshot({ stale: true })), null, "a stale reading is not a reading");
  assert.equal(mapRateLimitQuotaUsage(codexSnapshot({ fetchedAtMs: 0 })), null, "a reading without a timestamp has no id");
  assert.equal(readNativeQuotaUsage({ latestRateLimits: null }), null);
});

test("a Codex turn forwards the upstream rate-limit reading as quotaUsage", TIMEOUT, async () => {
  const engine = fakeCodexEngine({ latestRateLimits: codexSnapshot() });
  const result = await runFixtureTurn(engine);
  assert.ok(result.quotaUsage, "the turn must carry the upstream quota reading");
  assert.equal(result.quotaUsage.windows[0].remaining, 12.5);
  assert.equal(result.quotaUsage.windows[0].unit, CODEX_CREDITS_UNIT);
  assert.ok(result.quotaUsage.eventId, "the reading needs an event id for idempotency");
});

test("a Codex turn without an upstream reading reports no quotaUsage at all", TIMEOUT, async () => {
  const engine = fakeCodexEngine({ latestRateLimits: null });
  const result = await runFixtureTurn(engine);
  assert.equal(result.quotaUsage, undefined, "no upstream reading means no quota usage — never a guess");
  assert.equal(Object.hasOwn(result, "quotaUsage"), false);
});

test("a locally estimated zero triggers exactly one forced refresh of that account", TIMEOUT, async (t) => {
  const calls = [];
  // A quota TARGET names one account (provider/region/profile/channel) and carries no engine.
  const target = {
    provider: "agy", source: "official_cli", profileId: "default", region: "default",
    accountScope: "scope-agy", accountVerified: true,
  };
  const registry = new QuotaRegistry({ providers: { agy: { read: async () => {
    calls.push("refresh");
    return { windows: [{ label: "Weekly", unit: "额度", remaining: 10, limit: 100 }] };
  } } } });
  const scheduler = new QuotaScheduler({
    env: {}, store: queueStore(), quotas: registry, plugins: noPlugins,
    installed: () => true, targets: async (include) => [target].filter(include || (() => true)),
  });
  t.after(async () => { scheduler.close(); await registry.close(); });
  registry.save(target, { windows: [{ label: "Weekly", unit: "额度", remaining: 10, limit: 100 }] });

  const applied = scheduler.applyLocalUsage(target, {
    accountScope: target.accountScope, eventId: "evt-zero",
    windows: [{ label: "Weekly", unit: "额度", remaining: 0 }],
  });
  assert.equal(applied.ok, true, applied.reason);
  assert.equal(applied.zero, true);
  await scheduler.settle();
  // The zero estimate must really have forced one upstream refresh of that account.
  assert.deepEqual(calls, ["refresh"], "归零必须真正触发一次强制刷新");

  // A non-zero estimate must never trigger a refresh.
  calls.length = 0;
  const partial = scheduler.applyLocalUsage(target, {
    accountScope: target.accountScope, eventId: "evt-partial",
    windows: [{ label: "Weekly", unit: "额度", remaining: 5 }],
  });
  assert.equal(partial.ok, true, partial.reason);
  assert.equal(partial.zero, false);
  await scheduler.settle();
  assert.deepEqual(calls, [], "未归零绝不能触发刷新");
});
