/** Shared helpers for the seven model-visible MCP tools. */

export function makeHeartbeat(extra) {
  const token = extra?._meta?.progressToken;
  if (!token || typeof extra?.sendNotification !== "function") return undefined;
  return (progress, message) => {
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress, message },
      })
      .catch(() => {});
  };
}

export function jsonText(payload) {
  return JSON.stringify(payload, null, 2);
}

export function okResult(payload, structured = true) {
  return {
    content: [{ type: "text", text: jsonText(payload) }],
    ...(structured && { structuredContent: payload }),
  };
}

export function errorResult(message) {
  return { content: [{ type: "text", text: String(message || "A.stand error") }], isError: true };
}

/** Convert a thrown store/registry error into a compact MCP error result. */
export function failureResult(prefix, error) {
  return errorResult(`${prefix}: ${error?.message || String(error)}`);
}

/**
 * Credential-safe failure projection for tools that handle URLs / argv.
 *
 * A free-form error message may echo the raw URL userinfo, a path token or an unrecognised
 * secret flag, so the extensions surface never returns it. Only a numeric status, a short
 * machine code, a stable reason token and — when the thrower explicitly marked the message as
 * credential-free — a short sanitized detail survive; the caller keeps the actionable prefix.
 */
export function safeFailureResult(prefix, error) {
  const status = Number(error?.status);
  const code = typeof error?.code === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(error.code) ? error.code : "";
  const reason = safeFailureReason(error);
  const suffix = [
    Number.isFinite(status) && status > 0 ? `status ${status}` : "",
    code ? `[${code}]` : "",
    reason,
  ].filter(Boolean).join(" ");
  const detail = safeFailureDetail(error);
  return errorResult(`${prefix}${suffix ? ` (${suffix})` : ""}${detail ? ` — ${detail}` : ""}`);
}

/**
 * Stable reason tokens derived from a failed call.
 *
 * The raw message is never echoed; these tokens come from a fixed allowlist, so no user-supplied
 * text (URL, argv, secret) can leak through them. They turn "Extensions error (status 400)" into
 * an actionable "Extensions error (status 400 [missing_id] invalid_input) — id is required …".
 */
const REASON_RULES = [
  [/not found|does not exist|不存在|未找到/i, "not_found"],
  [/already exists|conflict|已存在|重复/i, "conflict"],
  [/required|cannot be empty|must not be empty|不能为空|需要|缺少/i, "invalid_input"],
  [/invalid|unsupported|unknown|not allowed|不支持|未知/i, "invalid_input"],
  [/too long|too large|too many|超出|过长/i, "invalid_input"],
  [/permission|denied|forbidden|无权|拒绝/i, "denied"],
  [/timeout|timed out|超时/i, "timeout"],
];

export function safeFailureReason(error) {
  const message = String(error?.message || "");
  for (const [pattern, reason] of REASON_RULES) {
    if (pattern.test(message)) return reason;
  }
  return "";
}

const INLINE_URL = /\bhttps?:\/\/[^\s"'<>]+/gi;

/** Strip every URL down to its origin and collapse whitespace; never keeps userinfo or paths. */
function safeInlineMessage(value) {
  return String(value).replace(INLINE_URL, (match) => safeUrlOrigin(match) || "[REDACTED-URL]");
}

/**
 * Short detail for a failure, but ONLY when the thrower explicitly marked the message as
 * credential-free (`error.safeMessage`). Everything else stays out of the response.
 */
export function safeFailureDetail(error) {
  const raw = typeof error?.safeMessage === "string" ? error.safeMessage : "";
  if (!raw.trim()) return "";
  return redactSecrets(safeInlineMessage(raw)).replace(/\s+/g, " ").trim().slice(0, 160);
}

/**
 * Build a credential-free error for a field/argument validation failure.
 *
 * `safeMessage` is the ONLY channel that may carry a human-readable detail into an MCP error.
 */
export function fieldError(message, code, status = 400) {
  return Object.assign(new Error(message), { status, code, safeMessage: message });
}

/**
 * Strict URL projection: scheme + host + port only. `URL.origin` already drops username,
 * password, pathname, search and hash, so a token hidden in any of those can never leak.
 */
export function safeUrlOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : "";
  } catch {
    return "";
  }
}

/** Command name only (basename, no arguments, no directories, no secret values). */
export function safeCommandName(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const first = raw.split(/\s+/)[0] || "";
  const base = first.split(/[\\/]/).pop() || "";
  return base.replace(/[^\w.@+-]/g, "").slice(0, 80);
}

/** argv projection: count only. Never return the flag names or their values. */
export function safeArgvCount(args) {
  return Array.isArray(args) ? args.length : 0;
}

const TOKEN_PATTERNS = [
  /([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|sig|signature)=)[^&#\s"']+/gi,
  /(--(?:api-key|apikey|token|access-token|secret|password|bearer)(?:=|\s+))[^\s"']+/gi,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(sk-[A-Za-z0-9_-]{6,})/g,
  /\b(gh[pousr]_[A-Za-z0-9]{10,})/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{6,})/g,
];

/** Redact credentials embedded in URLs, argv or free text. */
export function redactSecrets(value) {
  if (typeof value !== "string" || !value) return value;
  let out = value;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, (_match, prefix) => `${prefix}[REDACTED]`);
  return out;
}

const SECRET_ARGV_FLAG = /^--(?:api-?key|apikey|token|access-token|auth-token|secret|password|bearer|authorization)(?:=|$)/i;

/** Redact any string array (argv) or URL field without touching non-secret content. */
export function redactDeep(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      // `["--api-key", "<secret>"]` keeps the flag and replaces the following argv token.
      if (typeof item === "string" && item && SECRET_ARGV_FLAG.test(value[index - 1] || "")) return "[REDACTED]";
      return redactDeep(item);
    });
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]));
  }
  return value;
}
