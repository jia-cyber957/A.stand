/**
 * A.stand v2 — "实时任务" detail change detection.
 *
 * The rail polls `/api/jobs/:id` on every state tick. Re-rendering only when the
 * payload really changed keeps the chat stream free of flicker, but comparing plain
 * string lengths is not enough: a fixed-size rolling tail window keeps its length
 * while the visible text keeps moving, which made the preview look frozen.
 * Every text field therefore contributes `length + tail hash` to the signature.
 */

import { normText, contentSignature } from "./text-utils.js";

/** Fields that identify a job detail payload revision, in stable order. */
export function computeDetailSignature(job) {
  if (!job) return "";
  const acts = Array.isArray(job.activities) ? job.activities : [];
  const last = acts.length ? acts[acts.length - 1] : null;
  return [
    job.jobId || "",
    job.status || "",
    job.stopReason || "",
    job.channelName || "",
    job.modelDisplayName || "",
    acts.length,
    last?.id ?? "",
    last?.status || "",
    last?.kind || last?.type || "",
    contentSignature(normText(last?.summary || "")),
    contentSignature(normText(last?.detail || "")),
    contentSignature(normText(job.finalText || "")),
    contentSignature(normText(job.error || "")),
    job.outputChars ?? "",
    job.updatedAt ?? "",
    job.hitRate ?? "",
  ].join("|");
}

/**
 * Characters generated so far, shown in the live status bar.
 * Prefers the daemon-reported `outputChars` and otherwise sums what the client
 * already holds, so the counter never invents numbers the backend did not send.
 */
export function countGeneratedChars(job) {
  const reported = Number(job?.outputChars);
  if (Number.isFinite(reported) && reported >= 0) return Math.round(reported);
  const acts = Array.isArray(job?.activities) ? job.activities : [];
  let total = normText(job?.finalText || "").length;
  for (const a of acts) {
    total += normText(a?.detail || "").length + normText(a?.summary || "").length;
  }
  return total;
}

/**
 * The tail-window elision banner is only honest when a genuinely long assistant
 * preview was clipped. A 72-char reply must never claim "仅显示最新 N 字".
 */
export const STREAM_WINDOW_MIN_CHARS = 3500;

/** Assistant preview text the client actually holds (final answer first, then prose). */
export function assistantPreviewText(job) {
  const final = normText(job?.finalText || "");
  if (final.trim()) return final;
  const acts = Array.isArray(job?.activities) ? job.activities : [];
  return acts
    .filter((a) => ["output", "message", "assistant"].includes(String(a?.kind || a?.type || "").toLowerCase()))
    .map((a) => normText(a?.detail || a?.title || a?.summary || ""))
    .join("");
}

/**
 * Detects a truncated stream (tail-window rendering): the daemon reports more
 * generated characters than the payload carries. Returns `null` when the client
 * has no evidence of truncation, so no hint is ever fabricated.
 */
export function streamWindowHint(job) {
  const reported = Number(job?.outputChars);
  if (!Number.isFinite(reported) || reported <= 0) return null;
  const shown = assistantPreviewText(job).length;
  if (!shown || reported <= shown) return null;
  // Below the tail-window size nothing was elided, so the banner would be a lie.
  if (shown < STREAM_WINDOW_MIN_CHARS) return null;
  return { totalChars: Math.round(reported), shownChars: shown };
}
