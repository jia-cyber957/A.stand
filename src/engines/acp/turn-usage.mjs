import { normalizeUsage } from "../../core/telemetry.mjs";

/**
 * Resolve the turn's telemetry sample and its provenance.
 *
 * Precedence (strongest first):
 *   1. RPC `result.usage`      - the provider's own per-turn report; never overridden.
 *   2. Fresh projection cache  - exact per-step buckets incl. explicit 0 cache reads.
 *   3. Session transcript      - last assistant/message usage (older samples, unchanged).
 *   4. Whatever `usage_update` notifications carried.
 *
 * Returns `{ usage, usageProvenance, diskSnap }`; never fabricates a cache sample.
 */
export async function resolveTurnUsage(deps, { model, state, sessionId, prevTurnEnds, projectionBaseline, cwd, startedAtMs, rawUsage, rpcStopReason }) {
  const usageEngine = model?.providerId === "deepseek" ? "deepseek" : "openai";
  const hasRpcCache = normalizeUsage(usageEngine, rawUsage).cacheReported;
  let diskSnap = null;
  let effectiveRaw = rawUsage;
  if (!hasRpcCache || !rpcStopReason) {
    diskSnap = await deps.readSessionCacheUsage(state.dshHome, sessionId, prevTurnEnds);
    if (!hasRpcCache && diskSnap?.usage) {
      effectiveRaw = { ...(rawUsage || {}), ...diskSnap.usage };
    }
  }

  // Projection-cache sample: preferred when it is FRESH and strictly more informative than
  // the transcript/RPC sample. A stale/reused record never overrides a real provider sample.
  const projectionSample = await deps.readFreshProjectionSample(state.dshHome, sessionId, projectionBaseline, {
    transcriptLastStep: diskSnap?.lastStep || null,
    sessionId,
    cwd,
    startedAtMs,
  });
  const projectionEval = projectionSample?.evaluated || { ok: false, reason: "no-projection-record" };
  const transcriptHasCache = !hasRpcCache && diskSnap?.usage?.cachedInputTokens !== undefined;
  const useProjection = projectionEval.ok && !hasRpcCache;
  let usageProvenance;
  let usage;
  if (hasRpcCache) {
    usage = normalizeUsage(model?.providerId === "deepseek" ? "deepseek" : "openai", effectiveRaw);
    usageProvenance = {
      source: "rpc",
      scope: "rpc-usage-field",
      ...(diskSnap?.lastStep ? { turn: diskSnap.lastStep.turn, step: diskSnap.lastStep.step } : {}),
      ...(projectionEval.ok ? { projectionSkipReason: "stronger rpc telemetry present" } : { projectionSkipReason: projectionEval.reason }),
    };
  } else if (useProjection) {
    usage = normalizeUsage(model?.providerId === "deepseek" ? "deepseek" : "openai", projectionEval.usage);
    usageProvenance = projectionEval.provenance;
  } else if (transcriptHasCache) {
    usage = normalizeUsage(model?.providerId === "deepseek" ? "deepseek" : "openai", effectiveRaw);
    usageProvenance = {
      source: "transcript",
      scope: "last-assistant-step",
      ...(diskSnap?.lastStep ? { turn: diskSnap.lastStep.turn, step: diskSnap.lastStep.step } : {}),
      projectionSkipReason: projectionEval.reason,
    };
  } else {
    usage = normalizeUsage(model?.providerId === "deepseek" ? "deepseek" : "openai", effectiveRaw);
    usageProvenance = { source: "none", scope: "unreported", projectionSkipReason: projectionEval.reason };
  }
  if (projectionEval.ok) {
    // Expose the projection detail (fields, whole-turn totals) regardless of which sample won.
    usageProvenance.projection = projectionEval.provenance;
    if (projectionEval.turnTotals) usageProvenance.turnTotals = projectionEval.turnTotals;
  }
  if (!usage?.cacheReported) {
    // Transparent unreported reason for `telemetry.jsonl`; never fabricate a cache sample.
    const skipReason = String(
      usageProvenance?.skipReason ||
        usageProvenance?.projectionSkipReason ||
        usageProvenance?.reason ||
        (hasRpcCache ? "cache-not-reported-by-upstream" : "projection-cache-unavailable")
    ).trim().slice(0, 200) || "cache-not-reported-by-upstream";
    usageProvenance = { ...usageProvenance, skipReason };
  }
  return { usage, usageProvenance, diskSnap };
}
