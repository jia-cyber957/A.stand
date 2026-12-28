import { normalizeEffort } from "../../core/effort.mjs";
import { emptyTurnError } from "../../core/error-classify.mjs";
import { normalizeUsage } from "../../core/telemetry.mjs";
import { attachTurnListener, codexWritableRoots } from "./connection.mjs";
import { trackCodexItems } from "./items.mjs";
import { readNativeQuotaUsage } from "../quota-usage.mjs";

function isToolItem(item) {
  return /^(commandExecution|fileChange|.*ToolCall|webSearch|imageView|imageGeneration)$/i.test(item?.type || "");
}

/**
 * Map A.stand's unified tier onto Codex's native effort vocabulary: `max` becomes Codex's
 * ceiling `xhigh`; every other tier passes through as-is. Input is normalised through the
 * shared contract first (legacy `off` -> `low`, unknown -> `medium`), so an unrecognised
 * value is never silently dropped to `low`.
 */
export function mapCodexEffort(effort) {
  const normalized = normalizeEffort(effort);
  return normalized === "max" ? "xhigh" : normalized;
}

export const CODEX_REVIEW_USAGE_UNAVAILABLE = "codex-review-subagent-usage-not-forwarded";

/**
 * D7 (#22): the startup `-c sandbox_workspace_write.writable_roots=[...]` override makes two
 * non-secret A.stand subdirectories readable. State the read-only contract in the prompt so the
 * model consults existing Skills and exported handoff logs without writing into them.
 */
export function codexDataDirHint(engine, role, sandbox) {
  if (sandbox === "read-only") return "";
  const roots = codexWritableRoots(engine?.dataDir);
  if (!roots.length) return "";
  return [
    "[A.stand shared dirs · READ ONLY]",
    `You may READ (never write, move, or delete) files under: ${roots.join(" ; ")}.`,
    "`extensions/skills` holds reusable Skills. `handoff-logs` holds plain-text transcripts of earlier attempts.",
    "Everything else under the A.stand data directory stays off limits.",
    "",
  ].join("\n");
}

const REVIEW_USAGE_STASH_TTL_MS = 60_000;
const REVIEW_USAGE_STASH_MAX = 32;

/**
 * Correlate `thread/tokenUsage/updated` notifications with exactly one review turn.
 *
 * Usage events can beat the `review/start` response, and a future detached review may report
 * them on `reviewThreadId` instead of the main thread. Events are therefore stashed by
 * `threadId + turnId` (bounded, TTL-swept) until the response pins the real turn, then claimed
 * by exact key. Usage belonging to another turn is never attributed to this review.
 */
export function createReviewUsageTracker(engine, primaryThreadId, { ttlMs = REVIEW_USAGE_STASH_TTL_MS } = {}) {
  const stashed = new Map();
  const aliasRegistrations = new Map();
  let expectedTurnId = "";
  let accepted = null;
  let sweepTimer = null;
  const sweepIntervalMs = Math.max(20, Math.min(1000, Math.floor(ttlMs / 4)));
  const keyFor = (threadId, turnId) => `${threadId}\u0000${turnId}`;

  function stopSweep() {
    if (!sweepTimer) return;
    clearInterval(sweepTimer);
    sweepTimer = null;
  }

  function sweep() {
    const now = Date.now();
    for (const [key, entry] of stashed) {
      if (entry.expiresAt <= now) stashed.delete(key);
    }
    if (!stashed.size) stopSweep();
  }

  function armSweep() {
    if (sweepTimer) return;
    sweepTimer = setInterval(sweep, sweepIntervalMs);
    sweepTimer.unref?.();
  }

  function stash(threadId, turnId, tokenUsage) {
    const key = keyFor(threadId, turnId);
    stashed.delete(key);
    stashed.set(key, {
      raw: tokenUsage.last ?? null,
      contextWindow: tokenUsage.modelContextWindow ?? null,
      expiresAt: Date.now() + ttlMs,
    });
    while (stashed.size > REVIEW_USAGE_STASH_MAX) stashed.delete(stashed.keys().next().value);
    armSweep();
  }

  function claim(threadId, turnId) {
    const key = keyFor(threadId, turnId);
    const entry = stashed.get(key);
    if (!entry) return false;
    stashed.delete(key);
    if (!stashed.size) stopSweep();
    accepted = { raw: entry.raw, contextWindow: entry.contextWindow };
    return true;
  }

  function onUsage(params, listenerThreadId) {
    const tokenUsage = params?.tokenUsage;
    if (!tokenUsage || typeof tokenUsage !== "object") return;
    const owner = String(params?.threadId || listenerThreadId || primaryThreadId);
    const turnId = String(params?.turnId || "");
    if (!expectedTurnId || !turnId || turnId !== expectedTurnId) {
      stash(owner, turnId, tokenUsage);
      return;
    }
    accepted = { raw: tokenUsage.last ?? null, contextWindow: tokenUsage.modelContextWindow ?? null };
  }

  function attachAlias(aliasThreadId, forward) {
    const alias = String(aliasThreadId || "");
    if (!alias || alias === primaryThreadId || aliasRegistrations.has(alias)) return;
    const previous = engine.turnListeners.get(alias);
    aliasRegistrations.set(alias, previous || null);
    // Register through the helper so frames that beat the `review/start` response replay here.
    attachTurnListener(engine, alias, (msg) => {
      if (msg?.method === "thread/tokenUsage/updated") {
        onUsage(msg.params, alias);
        return;
      }
      if (previous) previous(msg);
      else forward?.(msg);
    });
  }

  function expectTurn(reviewThreadId, turnId, forward) {
    expectedTurnId = String(turnId || "");
    const alias = String(reviewThreadId || "");
    if (alias && alias !== primaryThreadId) attachAlias(alias, forward);
    if (!expectedTurnId) return;
    for (const tid of new Set([primaryThreadId, alias].filter(Boolean))) {
      if (claim(tid, expectedTurnId)) return;
    }
  }

  function snapshot() {
    return {
      rawUsage: accepted?.raw ?? null,
      modelContextWindow: accepted?.contextWindow ?? null,
    };
  }

  function dispose() {
    stopSweep();
    stashed.clear();
    for (const [alias, previous] of aliasRegistrations) {
      if (previous) engine.turnListeners.set(alias, previous);
      else engine.turnListeners.delete(alias);
    }
    aliasRegistrations.clear();
  }

  return { expectTurn, onUsage, snapshot, dispose, pendingCount: () => stashed.size };
}

export async function runCodexTurn(engine, ctx, { cwd, role, model, effort = "medium", sandbox, prompt, existingSessionId, onActivity, onSessionReady, requireResume }) {
  const t0 = Date.now();
  const threadInfo = await ctx.ensureThread({
    cwd,
    role,
    modelName: model?.modelName || "",
    existingSessionId,
    sandbox,
    requireResume,
  });
  const threadId = threadInfo.sessionId;
  engine.activeTurns.set(threadId, { id: "", interruptPending: false });
  onSessionReady?.(threadId);

  let finalText = "";
  let streamedText = "";
  let lastRawUsage = null;
  let modelContextWindow = null;
  const actions = [];
  let turnId = "";
  const timeline = trackCodexItems(onActivity, actions);
  let toolObserved = false;

  const completedPromise = new Promise((resolve, reject) => {
    // A resumed thread can still carry a previous turn's trailing frames: never replay them into
    // a brand-new turn. Only notifications that arrive after this point belong to it.
    attachTurnListener(engine, threadId, (msg) => {
      const { method, params } = msg;
      if (method === "__process_exit__") {
        reject(new Error(`codex app-server terminated mid-turn (code=${params.code})`));
        return;
      }
      if (method === "thread/tokenUsage/updated") {
        if (params?.tokenUsage?.last) lastRawUsage = params.tokenUsage.last;
        if (params?.tokenUsage?.modelContextWindow) {
          modelContextWindow = params.tokenUsage.modelContextWindow;
        }
      } else if (method === "error" && params?.willRetry === false) {
        const msgText =
          typeof params.error === "string"
            ? params.error
            : params.error?.message || JSON.stringify(params.error || params);
        reject(ctx.classifyError(`Codex stream error: ${msgText}`));
      } else if (method === "turn/completed") {
        resolve(params?.turn || { status: "completed" });
      } else {
        if (isToolItem(params?.item)) toolObserved = true;
        if (method === "item/agentMessage/delta" && params?.delta) streamedText += params.delta;
        const message = timeline.handle(method, params);
        if (message) finalText = message;
      }
    }, { replay: false });
  });

  try {
    // CRITICAL CACHE RULE: never pass per-turn disabledPluginIds here;
    // desktop plugins are disabled cleanly once via startup -c flags.
    const codexEffort = mapCodexEffort(effort);
    // Stable per-engine prefix (same on every turn) so the prompt cache prefix never shifts.
    const dataDirHint = codexDataDirHint(engine, role, sandbox);
    const startRes = await ctx.request("turn/start", {
      threadId,
      effort: codexEffort,
      summary: "detailed",
      input: [{ type: "text", text: dataDirHint ? dataDirHint + prompt : prompt }],
    });
    turnId = startRes?.turn?.id || "";
    ctx.setActiveTurnId(threadId, turnId);

    const completedTurn = await completedPromise;
    const elapsedMs = Date.now() - t0;
    const usage = normalizeUsage(
      "codex",
      lastRawUsage ? { ...lastRawUsage, modelContextWindow } : null
    );

    if (completedTurn?.status === "failed" || completedTurn?.error) {
      const errMsg =
        typeof completedTurn.error === "string"
          ? completedTurn.error
          : JSON.stringify(completedTurn.error || "turn failed");
      throw ctx.classifyError(`Codex turn failed: ${errMsg}`);
    }

    const interrupted = completedTurn?.status === "interrupted";
    const items = completedTurn?.items || [];
    const text = finalText.trim() || streamedText.trim() || items.findLast((item) => item.type === "agentMessage")?.text?.trim() || "";
    if (!text && !interrupted && !toolObserved && !actions.length && !items.some(isToolItem)) {
      throw emptyTurnError("codex", completedTurn?.status, engine.stderrRing?.join("\n"));
    }
    // Native upstream quota event: the app-server's own rate-limit reading for THIS account.
    // No upstream reading means no quota usage at all — never a fabricated percentage.
    const quotaUsage = readNativeQuotaUsage(engine);
    return {
      sessionId: threadId,
      turnId,
      interrupted,
      reused: threadInfo.reused,
      resumedFromDisk: threadInfo.resumedFromDisk,
      resolvedModel: threadInfo.resolvedModel || model?.modelName || "gpt-6.2-sol",
      appliedEffort: codexEffort,
      text,
      usage,
      ...(quotaUsage ? { quotaUsage } : {}),
      actions,
      elapsedMs,
    };
  } finally {
    engine.turnListeners.delete(threadId);
    engine.activeTurns.delete(threadId);
    timeline.finish();
  }
}

export async function runCodexReview(engine, ctx, { cwd, model, effort, existingSessionId, customRules, target = { type: "uncommittedChanges" }, onActivity, onSessionReady }) {
  const t0 = Date.now();
  const threadInfo = await ctx.ensureThread({
    cwd,
    role: "oracle",
    modelName: model?.modelName || "",
    existingSessionId,
    sandbox:"workspace-write",
    customRules,
  });
  const threadId = threadInfo.sessionId;
  engine.activeTurns.set(threadId, { id: "", interruptPending: false });
  onSessionReady?.(threadId);

  let finalText = "";
  const timeline = trackCodexItems(onActivity);
  const usageTracker = createReviewUsageTracker(engine, threadId);
  let expectedTurnId = "";

  const onMessage = (msg) => {
    const { method, params } = msg;
    if (method === "__process_exit__") {
      rejectReview(new Error("codex app-server terminated during review"));
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      usageTracker.onUsage(params, threadId);
      return;
    }
    if (method === "error" && params?.willRetry === false) {
      const msgText =
        typeof params.error === "string"
          ? params.error
          : params.error?.message || JSON.stringify(params.error || params);
      rejectReview(ctx.classifyError(`Codex review error: ${msgText}`));
      return;
    }
    if (method === "turn/completed") {
      // Same-thread turns must never cross-attribute: only the review turn we started counts.
      const completedId = String(params?.turn?.id || "");
      if (expectedTurnId && completedId && completedId !== expectedTurnId) return;
      resolveReview(params?.turn || { status: "completed" });
      return;
    }
    const message = timeline.handle(method, params);
    if (message) finalText = message;
  };

  let resolveReview = () => {};
  let rejectReview = () => {};
  const completedPromise = new Promise((resolve, reject) => {
    resolveReview = resolve;
    rejectReview = reject;
    attachTurnListener(engine, threadId, onMessage, { replay: false });
  });

  try {
    // Upstream `review/start` (codex-cli 0.172.0) accepts only threadId/target/delivery —
    // there is no effort field to send, so nothing is transmitted and nothing is claimed
    // applied. The requested tier stays visible via the orchestrator's requestedEffort and
    // its explicit "该引擎 review 未应用档位" receipt note.
    void effort;
    const startRes = await ctx.request("review/start", {
      threadId,
      delivery: "inline",
      target,
    });
    const turnId = startRes?.turn?.id || "";
    expectedTurnId = String(turnId);
    ctx.setActiveTurnId(threadId, turnId);
    // Native `review/start` stays the only review path; no `turn/start` fallback and no
    // `thread/read` backfill (it replays the parent thread's stale usage).
    usageTracker.expectTurn(startRes?.reviewThreadId, turnId, onMessage);
    const completedTurn = await completedPromise;
    const { rawUsage, modelContextWindow } = usageTracker.snapshot();
    const usage = normalizeUsage(
      "codex",
      rawUsage ? { ...rawUsage, modelContextWindow } : null
    );
    // Same contract as a normal turn: only a real upstream reading is forwarded.
    const quotaUsage = readNativeQuotaUsage(engine);
    return {
      sessionId: threadId,
      turnId,
      interrupted: completedTurn?.status === "interrupted",
      reused: threadInfo.reused,
      resolvedModel: threadInfo.resolvedModel || model?.modelName || "gpt-6.2-sol",
      appliedEffort: "",
      text: finalText || "(review completed with empty text)",
      usage,
      ...(quotaUsage ? { quotaUsage } : {}),
      ...(usage.cacheReported ? {} : { usageUnavailable: CODEX_REVIEW_USAGE_UNAVAILABLE }),
      elapsedMs: Date.now() - t0,
    };
  } finally {
    usageTracker.dispose();
    engine.turnListeners.delete(threadId);
    engine.activeTurns.delete(threadId);
    timeline.finish();
  }
}
