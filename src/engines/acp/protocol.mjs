function extractLeadingJsonObject(text) {
  if (!text.startsWith("{")) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { json: text.slice(0, i + 1), remainder: text.slice(i + 1) };
    }
  }
  return null;
}

/**
 * Detect the raw `{"content":"","tool_calls":[...]}` protocol dump that a misbehaving upstream
 * sometimes emits as assistant prose instead of executing the tools.
 *
 * Conservative by construction: the trimmed output must START with `{` (or a ```json fence), the
 * whole payload must be a tool_calls envelope with empty content, and any bytes outside the JSON
 * object may only be stray closing braces/commas. A normal answer that merely mentions
 * `"tool_calls"` in prose or a documentation snippet cannot match.
 */
export function isLeakedToolCallsOutput(text) {
  if (typeof text !== "string") return false;
  let body = text.trim();
  if (!body) return false;
  const fenced = body.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i);
  if (fenced) body = fenced[1].trim();
  if (!body.startsWith("{")) return false;
  if (!/"tool_calls"\s*:\s*\[/.test(body)) return false;
  if (!(/"content"\s*:\s*""/.test(body) || /"type"\s*:\s*"function"/.test(body))) return false;

  const extracted = extractLeadingJsonObject(body);
  if (extracted) {
    const tail = extracted.remainder.trim();
    if (tail && !/^[}\]\s,;]*$/.test(tail)) return false;
    try {
      const parsed = JSON.parse(extracted.json);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      if (!Array.isArray(parsed.tool_calls)) return false;
      if (typeof parsed.content === "string" && parsed.content.trim() !== "") return false;
      return true;
    } catch {
      // Malformed/truncated dump (e.g. one extra trailing `}`): still a leak when structurally
      // tool_calls-shaped and an empty content field proves it is not human prose.
      return true;
    }
  }

  // Unbalanced object (truncated mid-stream). Accept only when the payload is unambiguous and no
  // natural-language lines leak outside it.
  if (!/[}\]][\s}\]]*$/.test(body)) return false;
  const proseLines = body.split(/\r?\n/).filter((line) => {
    const clean = line.trim();
    if (!clean) return false;
    if (/^[{"}\],;\s]*$/.test(clean)) return false;
    if (!/\s/.test(clean)) return false;
    return !/[{}[\]]/.test(clean);
  });
  return proseLines.length === 0;
}

/** Raised when a prompt is requested for a session that already has an unacknowledged turn. */
export class AcpSessionBusyError extends Error {
  constructor(sessionId, detail = "") {
    super(
      `[deepseek-harness] session ${sessionId} is busy: ${detail || "a prompt is already in flight"}. ` +
        "Wait for the in-flight turn to settle (or cancel it) before sending another prompt."
    );
    this.name = "AcpSessionBusyError";
    this.sessionId = sessionId;
    this.isSessionBusy = true;
  }
}

/** Raised when a delta resume cannot be distinguished from a busy/failed upstream session. */
export class AcpResumeIndeterminateError extends Error {
  constructor(sessionId, cause) {
    const detail = String(cause?.message || cause || "unknown error");
    super(
      `[deepseek-harness] session/resume for ${sessionId} failed indeterminately: ${detail}. ` +
        "Refusing to silently start a new session and drop the resumed delta; retry after the session settles."
    );
    this.name = "AcpResumeIndeterminateError";
    this.sessionId = sessionId;
    this.isResumeIndeterminate = true;
    this.cause = cause;
  }
}

/**
 * A resume failure is indeterminate when it may mean "the session is still active" rather than
 * "the session does not exist". Only an explicit unknown/unresumable/not-found error is treated
 * as a definitive miss that may fall back to a fresh session.
 */
export function isIndeterminateResumeFailure(err) {
  const detail = String(err?.message || err || "").toLowerCase();
  if (!detail) return true;
  if (/\b(unknown session|not resumable|no such session|session not found|does not exist)\b/.test(detail)) {
    return false;
  }
  if (/(already active|in flight|busy|timeout|timed out|aborted|cancelled|canceled|econnreset|epipe|exited)/.test(detail)) {
    return true;
  }
  // Unknown/unclassified upstream errors are treated as indeterminate on purpose: retrying is
  // recoverable, silently starting a new session is not.
  return true;
}
