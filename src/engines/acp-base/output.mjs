export { emptyTurnError } from "../../core/error-classify.mjs";

export const ACTIVITY_TAIL_CHARS = 12_000;

export function outputPreview(text, outputChars = text.length) {
  return { detail: text.slice(-ACTIVITY_TAIL_CHARS), outputChars };
}

export function acpStatusActivity(update, id) {
  const values = [update.content?.text, update.text, update.message, update.status, update.state,
    update.queue, update.queuePosition, update.retry, update.retryAfter, update.retryAfterMs,
    update.reason, update.progress];
  const strings = values.flatMap((value) => {
    if (typeof value === "string" || typeof value === "number") return [String(value).trim().slice(0, 300)];
    if (value && typeof value === "object") return Object.entries(value).slice(0, 8)
      .filter(([, entry]) => ["string", "number", "boolean"].includes(typeof entry))
      .map(([key, entry]) => `${key}: ${String(entry).slice(0, 120)}`);
    return [];
  }).filter(Boolean);
  if (!strings.length) return null;
  const detail = [...new Set(strings)].join(" · ");
  // The desktop groups this existing timeline kind into a lightweight notice.
  return { id, type: "status", kind: "interrupt", status: "done", title: detail.slice(0, 140), summary: detail.slice(0, 140), detail };
}
