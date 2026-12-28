/**
 * Pool A #18 regression: Codex `review/start` usage honesty + B4 hardening.
 *
 * Covers:
 *  - honest degradation when upstream never forwards review sub-agent usage;
 *  - a distinct `reviewThreadId` alias still delivers usage;
 *  - early / out-of-order usage events are correlated by `threadId + turnId` and never
 *    cross-attributed to a sibling turn;
 *  - telemetry excludes unreported review turns from the coverage denominator;
 *  - the engine never backfills usage via `thread/read`.
 *
 * All runs are offline and in-process; explicit watchdog kills the process on timeout.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { routeThreadNotification } from "../src/engines/codex/connection.mjs";
import { CODEX_REVIEW_USAGE_UNAVAILABLE, runCodexReview } from "../src/engines/codex/turn.mjs";

const WATCHDOG_MS = 20_000;
const watchdog = setTimeout(() => {
  console.error(`test-codex-review-usage timed out after ${WATCHDOG_MS}ms`);
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

const cleanupDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/**
 * Minimal Codex app-server stand-in. `script` decides which notifications are emitted for the
 * review request; every inbound request is recorded so `thread/read` can be asserted absent.
 */
function createFakeEngine({ reviewThreadId, turnId, onReview, onUsageBeforeReply }) {
  const engine = {
    turnListeners: new Map(),
    activeTurns: new Map(),
    earlyThreadEvents: new Map(),
    stderrRing: [],
    requests: [],
  };
  // Same routing the real app-server transport uses: deliver, or buffer when the owning turn
  // has not registered its listener yet.
  const emit = (threadId, msg) => {
    routeThreadNotification(engine, { ...msg, params: { ...msg.params, threadId } });
  };
  const ctx = {
    ensureThread: async () => ({ sessionId: "thread-main", reused: false, resumedFromDisk: false }),
    setActiveTurnId: () => {},
    classifyError: (err) => (err instanceof Error ? err : new Error(String(err))),
    async request(method, params) {
      engine.requests.push({ method, params });
      if (method === "thread/read") throw new Error("thread/read must never be called for review usage");
      if (method !== "review/start") throw new Error(`unexpected request: ${method}`);
      onUsageBeforeReply?.({ emit, reviewThreadId, turnId, primaryThreadId: "thread-main" });
      // Reply first, then stream notifications on the next macrotask so the review listener and
      // any alias listener are registered exactly as they are in the real app-server transport.
      await new Promise((resolve) => setImmediate(resolve));
      setImmediate(() => onReview?.({ emit, reviewThreadId, turnId, primaryThreadId: "thread-main" }));
      return { reviewThreadId: reviewThreadId ?? params.threadId, turn: { id: turnId, status: "completed" } };
    },
  };
  return { engine, ctx };
}

function usageNotification(threadId, turnId, last) {
  return { method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last } } };
}

async function reviewWith({ reviewThreadId, turnId = "turn-review", onReview, onUsageBeforeReply }) {
  const { engine, ctx } = createFakeEngine({ reviewThreadId, turnId, onReview, onUsageBeforeReply });
  const res = await runCodexReview(engine, ctx, {
    cwd: process.cwd(),
    model: { modelName: "fixture-codex" },
    target: { type: "uncommittedChanges" },
  });
  return { res, engine };
}

function assertNoThreadRead(engine) {
  assert.ok(
    !engine.requests.some((req) => req.method === "thread/read"),
    "review must never call thread/read to backfill usage"
  );
}

async function testHonestDegradation() {
  const { res, engine } = await reviewWith({
    onReview: ({ emit, primaryThreadId, turnId }) => {
      emit(primaryThreadId, { method: "item/completed", params: { item: { type: "exitedReviewMode", review: "Review OK" } } });
      emit(primaryThreadId, { method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    },
  });
  assert.equal(res.usage.cacheReported, false);
  assert.equal(res.usage.hitRate, null);
  assert.equal(res.usage.totalInputTokens, null);
  assert.equal(res.usageUnavailable, CODEX_REVIEW_USAGE_UNAVAILABLE);
  assert.match(res.text, /Review OK/);
  assertNoThreadRead(engine);
}

async function testAliasReviewThreadUsage() {
  const { res, engine } = await reviewWith({
    reviewThreadId: "thread-review-alias",
    onReview: ({ emit, reviewThreadId, turnId }) => {
      emit(reviewThreadId, usageNotification("thread-review-alias", turnId, {
        inputTokens: 200, cachedInputTokens: 150, outputTokens: 20,
      }));
      emit(reviewThreadId, { method: "item/completed", params: { item: { type: "exitedReviewMode", review: "Alias review" } } });
      emit(reviewThreadId, { method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    },
  });
  assert.equal(res.usage.cacheReported, true);
  assert.equal(res.usage.totalInputTokens, 200);
  assert.equal(res.usage.cachedInputTokens, 150);
  assert.equal(res.usage.hitRate, 75);
  assert.equal(res.usageUnavailable, undefined);
  assertNoThreadRead(engine);
}

async function testEarlyUsageBeforeResponse() {
  const { res } = await reviewWith({
    onUsageBeforeReply: ({ emit, primaryThreadId, turnId }) => {
      // Arrives BEFORE the `review/start` response resolves.
      emit(primaryThreadId, usageNotification(primaryThreadId, turnId, {
        inputTokens: 400, cachedInputTokens: 300, outputTokens: 40,
      }));
    },
    onReview: ({ emit, primaryThreadId, turnId }) => {
      emit(primaryThreadId, { method: "item/completed", params: { item: { type: "exitedReviewMode", review: "Early usage" } } });
      emit(primaryThreadId, { method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    },
  });
  assert.equal(res.usage.cacheReported, true);
  assert.equal(res.usage.totalInputTokens, 400);
  assert.equal(res.usage.hitRate, 75);
}

async function testOutOfOrderAndForeignTurnRejected() {
  const { res } = await reviewWith({
    turnId: "turn-review-2",
    onReview: ({ emit, primaryThreadId, turnId }) => {
      // A stale sibling turn's usage must never be attributed to this review.
      emit(primaryThreadId, usageNotification(primaryThreadId, "turn-previous", {
        inputTokens: 999, cachedInputTokens: 999, outputTokens: 1,
      }));
      // The correct review usage arrives after completion ordering starts but before we resolve.
      emit(primaryThreadId, usageNotification(primaryThreadId, turnId, {
        inputTokens: 120, cachedInputTokens: 30, outputTokens: 12,
      }));
      // A completion for the foreign turn must not resolve the review.
      emit(primaryThreadId, { method: "turn/completed", params: { turn: { id: "turn-previous", status: "completed" } } });
      emit(primaryThreadId, { method: "item/completed", params: { item: { type: "exitedReviewMode", review: "Ordered" } } });
      emit(primaryThreadId, { method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    },
  });
  assert.equal(res.usage.totalInputTokens, 120);
  assert.equal(res.usage.cachedInputTokens, 30);
  assert.equal(res.usage.hitRate, 25);
  assert.equal(res.turnId, "turn-review-2");
}

async function testEarlyAliasNotificationsBeforeResponse() {
  const { res } = await reviewWith({
    reviewThreadId: "thread-review-early-alias",
    turnId: "turn-review-early-alias",
    onUsageBeforeReply: ({ emit, reviewThreadId, turnId }) => {
      // Exact same flush as the `review/start` request, so the alias thread has no listener yet.
      emit(reviewThreadId, usageNotification(reviewThreadId, turnId, {
        inputTokens: 200, cachedInputTokens: 100, outputTokens: 25,
      }));
      emit(reviewThreadId, { method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      emit(reviewThreadId, { method: "item/completed", params: { item: { type: "exitedReviewMode", review: "Early alias review" } } });
    },
  });
  assert.equal(res.usage.cacheReported, true);
  assert.equal(res.usage.totalInputTokens, 200);
  assert.equal(res.usage.cachedInputTokens, 100);
  assert.equal(res.usage.hitRate, 50);
  assert.equal(res.turnId, "turn-review-early-alias");
  assert.match(res.text, /Early alias review/);
  assert.equal(res.usageUnavailable, undefined);
}

async function testTelemetryExcludesReviewFromDenominator() {
  const dir = tempDir("ar-codex-review-tel-");
  const telemetry = new TelemetryLogger(dir);
  telemetry.record({ role: "oracle", engine: "codex", cacheReported: true, totalInputTokens: 100, cachedInputTokens: 90, outputTokens: 10, hitRate: 90 });
  telemetry.record({ role: "oracle", engine: "codex", cacheReported: true, totalInputTokens: 100, cachedInputTokens: 50, outputTokens: 10, hitRate: 50 });
  telemetry.record({
    role: "oracle",
    engine: "codex",
    jobKind: "review",
    cacheReported: false,
    usageSkipReason: CODEX_REVIEW_USAGE_UNAVAILABLE,
    totalInputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    hitRate: null,
  });
  const summary = telemetry.getSummary();
  assert.equal(summary.totalTurns, 3, "totalTurns must stay unchanged");
  assert.equal(summary.reportedTurns, 2);
  assert.equal(summary.unreportedReviewTurns, 1);
  assert.equal(summary.coverageTurns, 2, "review turn must be removed from the coverage denominator");
  assert.equal(summary.cumulativeHitRate, 70, "review turn must not dilute the cumulative hit rate");

  // Non-review unreported turns still count against coverage.
  telemetry.record({ role: "oracle", engine: "codex", cacheReported: false, usageSkipReason: "cache-not-reported" });
  const withNonReview = telemetry.getSummary();
  assert.equal(withNonReview.unreportedReviewTurns, 1);
  assert.equal(withNonReview.coverageTurns, 3);
}

async function testReviewErrorDoesNotLeakListener() {
  const { engine, ctx } = createFakeEngine({
    onReview: () => {},
  });
  ctx.request = async (method) => {
    engine.requests.push({ method });
    throw new Error("review/start failed");
  };
  await assert.rejects(
    () => runCodexReview(engine, ctx, { cwd: process.cwd(), model: { modelName: "fixture-codex" } }),
    /review\/start failed/
  );
  assert.equal(engine.turnListeners.size, 0, "review listener must be cleaned up on failure");
  assert.equal(engine.activeTurns.size, 0, "active turn must be cleaned up on failure");
}

async function main() {
  await testHonestDegradation();
  await testAliasReviewThreadUsage();
  await testEarlyUsageBeforeResponse();
  await testOutOfOrderAndForeignTurnRejected();
  await testEarlyAliasNotificationsBeforeResponse();
  await testTelemetryExcludesReviewFromDenominator();
  await testReviewErrorDoesNotLeakListener();
  console.log("Codex review usage honesty, alias correlation, ordering and telemetry denominator PASSED.");
}

try {
  await main();
} finally {
  clearTimeout(watchdog);
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
}
