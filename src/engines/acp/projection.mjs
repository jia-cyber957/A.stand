import fs from "node:fs";
import path from "node:path";
import { toLongFsPath } from "./fs-utils.mjs";
import { acpCwdEquivalent, isNonNegInt, round1 } from "./projection-path.mjs";

// Projection row schema versions this adapter understands. A version bump means the row shape
// may have changed, so the projection sample is ignored and the transcript/RPC paths are used.
const PROJECTION_CACHE_VERSIONS = { tokenUsage: 2, turnBoundary: 2, contextPressure: 5 };
const PROJECTION_BUCKET_FIELDS = ["uncachedInputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];

function validBuckets(buckets) {
  if (!buckets || typeof buckets !== "object") return false;
  return PROJECTION_BUCKET_FIELDS.every((field) => isNonNegInt(buckets[field]));
}

function bucketTotal(buckets) {
  return buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
}

/**
 * Parse one `storages/session_projcache/sessions/<sessionId>.json` document.
 *
 * dsh persists `{ version, record: { identity, rows } }`; each row is `{ ver, seq, val }`.
 * The token usage row is the projection defined in dsh-token-meter:
 * `record.rows.tokenUsage.val = { totals, last: { turn, step, buckets } }`.
 * Returns null for anything that is not that shape; never throws.
 */
export function parseAcpProjectionRecord(raw) {
  let doc = raw;
  if (typeof raw === "string") {
    try {
      doc = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!doc || typeof doc !== "object") return null;
  const record = doc.record && typeof doc.record === "object" ? doc.record : doc;
  const rows = record.rows;
  if (!rows || typeof rows !== "object") return null;
  const row = (key) => (rows[key] && typeof rows[key] === "object" ? rows[key] : null);
  const identity = record.identity && typeof record.identity === "object" ? record.identity : {};
  const tokenUsage = row("tokenUsage");
  const turnBoundary = row("turnBoundary");
  const contextPressure = row("contextPressure");
  return {
    identity: {
      formatVersion: isNonNegInt(identity.formatVersion) ? identity.formatVersion : null,
      cwd: typeof identity.cwd === "string" ? identity.cwd : "",
      isSeeded: identity.isSeeded === true,
      inheritedEventCount: isNonNegInt(identity.inheritedEventCount) ? identity.inheritedEventCount : 0,
    },
    tokenUsage: tokenUsage ? { ver: tokenUsage.ver, seq: tokenUsage.seq, val: tokenUsage.val } : null,
    turnBoundary: turnBoundary ? { ver: turnBoundary.ver, seq: turnBoundary.seq, val: turnBoundary.val } : null,
    contextPressure: contextPressure
      ? { ver: contextPressure.ver, seq: contextPressure.seq, val: contextPressure.val }
      : null,
  };
}

/** Snapshot the projection watermarks a turn must advance past before its sample is trusted. */
export function captureAcpProjectionBaseline(snapshot) {
  if (!snapshot?.tokenUsage) return null;
  const { seq, val } = snapshot.tokenUsage;
  const last = val && typeof val === "object" ? val.last : null;
  if (!last || !isNonNegInt(last.turn) || !isNonNegInt(last.step)) {
    return {
      seq: isNonNegInt(seq) ? seq : null,
      turn: null,
      step: null,
      totals: validBuckets(val?.totals) ? { ...val.totals } : null,
    };
  }
  return {
    seq: isNonNegInt(seq) ? seq : null,
    turn: last.turn,
    step: last.step,
    totals: validBuckets(val?.totals) ? { ...val.totals } : null,
  };
}

/**
 * Decide whether a projection snapshot is a trustworthy sample for the turn that just ran.
 *
 * Freshness requires BOTH: the row watermark advanced past the pre-dispatch baseline AND the
 * provider step advanced. Without a baseline, the sample must match the transcript's last
 * assistant step or have been written after dispatch. Stale/reused sessions are rejected.
 *
 * `usage` is deliberately scoped to the LAST PROVIDER STEP (`tokenUsage.val.last.buckets`),
 * matching the existing transcript/RPC semantics. Whole-turn numbers, when derivable from the
 * session-cumulative `totals` delta, are reported separately under `provenance.turnTotals`.
 */
export function evaluateAcpProjectionUsage(snapshot, options = {}) {
  if (!snapshot) return { ok: false, reason: "no-projection-record" };
  const identity = snapshot.identity || {};
  if (options.cwd && identity.cwd && !acpCwdEquivalent(identity.cwd, options.cwd, options)) {
    return { ok: false, reason: "cwd-mismatch" };
  }
  const tokenUsage = snapshot.tokenUsage;
  if (!tokenUsage) return { ok: false, reason: "missing-tokenUsage-row" };
  if (tokenUsage.ver !== PROJECTION_CACHE_VERSIONS.tokenUsage) {
    return { ok: false, reason: `unsupported-tokenUsage-version:${tokenUsage.ver}` };
  }
  const val = tokenUsage.val;
  if (!val || typeof val !== "object") return { ok: false, reason: "malformed-tokenUsage-row" };
  const last = val.last;
  if (!last || typeof last !== "object") return { ok: false, reason: "no-provider-step-sample" };
  if (!isNonNegInt(last.turn) || !isNonNegInt(last.step) || last.step < 1) {
    return { ok: false, reason: "malformed-provider-step" };
  }
  if (!validBuckets(last.buckets)) return { ok: false, reason: "malformed-tokenUsage-buckets" };

  const seq = isNonNegInt(tokenUsage.seq) ? tokenUsage.seq : null;
  const baseline = options.baseline || null;
  const transcriptLastStep = options.transcriptLastStep || null;
  let freshness = "";
  if (baseline) {
    const advanced =
      (baseline.turn === null && baseline.step === null) ||
      (isNonNegInt(baseline.turn) && last.turn > baseline.turn) ||
      (baseline.turn === last.turn && isNonNegInt(baseline.step) && last.step > baseline.step);
    if (!advanced) return { ok: false, reason: "stale-sample" };
    if (baseline.seq !== null && baseline.seq !== undefined && seq !== null && seq <= baseline.seq) {
      return { ok: false, reason: "stale-watermark" };
    }
    freshness = "advanced-since-dispatch-baseline";
  } else if (
    transcriptLastStep &&
    transcriptLastStep.turn === last.turn &&
    transcriptLastStep.step === last.step
  ) {
    freshness = "matches-transcript-last-step";
  } else if (
    isNonNegInt(options.mtimeMs) &&
    isNonNegInt(options.startedAtMs) &&
    options.mtimeMs >= options.startedAtMs - 5_000
  ) {
    freshness = "projection-mtime-after-dispatch";
  } else {
    return { ok: false, reason: "unverified-freshness" };
  }

  const buckets = last.buckets;
  const totalInput = bucketTotal(buckets);

  let context = null;
  const pressureRow = snapshot.contextPressure;
  if (pressureRow && pressureRow.ver === PROJECTION_CACHE_VERSIONS.contextPressure && pressureRow.val) {
    const pv = pressureRow.val;
    const window = isNonNegInt(pv.contextWindow) ? pv.contextWindow : null;
    const pressure = isNonNegInt(pv.pressureTokens) ? pv.pressureTokens : null;
    const surface = isNonNegInt(pv.surfaceTokens) ? pv.surfaceTokens : null;
    const sampled = isNonNegInt(pv.sampledSurfaceTokens) ? pv.sampledSurfaceTokens : null;
    let tokens = null;
    let field = "";
    if (pressure !== null && surface !== null && sampled !== null) {
      tokens = Math.max(0, pressure + surface - sampled);
      field = "record.rows.contextPressure.val.{pressureTokens + surfaceTokens - sampledSurfaceTokens}";
    } else if (pressure !== null) {
      tokens = pressure;
      field = "record.rows.contextPressure.val.pressureTokens";
    }
    if (tokens !== null && window) {
      context = { tokens, contextWindow: window, contextPct: round1((tokens / window) * 100), field };
    }
  }

  let turnTotals = null;
  let turnTotalsReason = "";
  const totals = val.totals;
  if (!baseline?.totals) {
    turnTotalsReason = "no cumulative totals captured before dispatch";
  } else if (!validBuckets(totals)) {
    turnTotalsReason = "malformed cumulative totals";
  } else {
    const delta = {};
    for (const field of PROJECTION_BUCKET_FIELDS) delta[field] = totals[field] - baseline.totals[field];
    if (PROJECTION_BUCKET_FIELDS.some((field) => delta[field] < 0)) {
      turnTotalsReason = "cumulative totals decreased (retry replacement/compaction); whole-turn delta not derivable";
    } else {
      const deltaInput = bucketTotal(delta);
      turnTotals = {
        ...delta,
        totalInputTokens: deltaInput,
        cacheHitRate: deltaInput > 0 ? round1((delta.cacheReadTokens / deltaInput) * 100) : null,
        scope: "whole-turn",
        basis: "record.rows.tokenUsage.val.totals after minus before dispatch",
      };
    }
  }

  const usage = {
    inputTokens: totalInput,
    cachedInputTokens: buckets.cacheReadTokens,
    cacheWriteInputTokens: buckets.cacheWriteTokens,
    outputTokens: buckets.outputTokens,
    ...(context ? { contextWindow: context.contextWindow } : {}),
  };
  const provenance = {
    source: "projection.session_projcache",
    scope: "last-provider-step",
    sessionId: String(options.sessionId || ""),
    turn: last.turn,
    step: last.step,
    seq,
    tokenUsageSeq: seq,
    formatVersion: identity.formatVersion,
    freshness,
    fields: {
      inputTokens:
        "record.rows.tokenUsage.val.last.buckets.{uncachedInputTokens + cacheReadTokens + cacheWriteTokens}",
      cachedInputTokens: "record.rows.tokenUsage.val.last.buckets.cacheReadTokens",
      cacheWriteInputTokens: "record.rows.tokenUsage.val.last.buckets.cacheWriteTokens",
      outputTokens: "record.rows.tokenUsage.val.last.buckets.outputTokens",
      contextTokens: context ? context.field : null,
      contextWindow: context ? "record.rows.contextPressure.val.contextWindow" : null,
    },
    context,
    turnTotals,
    ...(turnTotalsReason ? { turnTotalsReason } : {}),
    note: "tokenUsage.val.last is the latest provider step; tokenUsage.val.totals is session-cumulative, so it is never reported as a turn total.",
  };
  return { ok: true, usage, provenance, turnTotals, context };
}

// dsh write-behind projection cache: poll long enough to survive a slow Turn-1 flush, but only
// when the cache plugin's sessions directory exists at all (zero overhead for plugin-less dsh).
export const PROJECTION_POLL_ATTEMPTS = 12;
export const PROJECTION_POLL_INTERVAL_MS = 100;

export function projectionCacheSessionsDir(dshHome) {
  return dshHome ? path.join(dshHome, "storages", "session_projcache", "sessions") : "";
}

/**
 * Poll for a fresh projection sample. The sessions directory must already exist; if it does not,
 * the cache plugin is absent and we return immediately instead of waiting 1.2s per turn.
 *
 * `readRecord(dshHome, sessionId)` is injected so the polling contract is unit-testable without
 * spawning dsh. Returns `{ record, evaluated }` for the freshest sample, or null.
 */
export async function readFreshProjectionSample({
  dshHome,
  sessionId,
  baseline,
  options = {},
  readRecord,
  attempts = PROJECTION_POLL_ATTEMPTS,
  intervalMs = PROJECTION_POLL_INTERVAL_MS,
  sleep,
} = {}) {
  if (!dshHome || !sessionId || typeof readRecord !== "function") return null;
  const sessionsDir = projectionCacheSessionsDir(dshHome);
  if (!fs.existsSync(toLongFsPath(sessionsDir))) return null;
  const wait = typeof sleep === "function" ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let best = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const record = readRecord(dshHome, sessionId);
    if (record) {
      const evaluated = evaluateAcpProjectionUsage(record.snapshot, {
        ...options,
        baseline,
        mtimeMs: record.mtimeMs,
      });
      if (evaluated.ok) return { record, evaluated };
      best = { record, evaluated };
    }
    if (attempt < attempts - 1) await wait(intervalMs);
  }
  return best;
}
