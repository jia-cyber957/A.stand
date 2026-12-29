export const DEFAULT_COOLDOWN_MS = 30 * 60_000;

// ── Channel-failure classification ───────────────────────────────────────────
const RATE_LIMIT_RE = /\b429\b|(?:rate|usage)[\s_-]?limit|quota[\s_-]+(?:exceeded|limit)|too many requests/i;
const AUTH_RE = /\b(?:401|403)\b|unauthori[sz]ed|forbidden|access denied|invalid[ _-]?(?:api[ _-]?key|token|credential)|authentication (?:failed|required)|login (?:expired|required)|not logged in|session expired|insufficient[\s_-]+(?:permissions?|scopes?)|未登录|登录(?:已)?(?:失效|过期)/i;
// Explicit provider statements that the account is out of credit. Mere mentions of the words
// "balance" / "credit" / "quota" are NOT enough: a rate-limit or unrelated payload that happens
// to contain them must never be parked in a permanent manual-only cooldown.
const DEPLETION_RE = /insufficient[\s_-]*quota|exceeded your current quota|quota[\s_-]+(?:(?:window|limit)[\s_-]+)?(?:is[\s_-]+)?(?:exhausted|depleted|used up|exceeded)|(?:usage|weekly|daily|5h)[\s_-]+limit[\s_-]+reached|credits_depleted|(?:no|out of) quota(?: remaining| left)?|额度(?:不足|耗尽|已用完)/i;
// A confirmed billing stop requires a human even if an upstream response contains a retry time.
const ACCOUNT_STOP_RE = /(?:insufficient[\s_-]*(?:credits?|funds?|balance))|(?:out of (?:credits?|funds?))|(?:no (?:credits?|balance|funds?) (?:remaining|left))|(?:billing[\s_-]*(?:hard[\s_-]*limit|not[\s_-]*active|suspended|issue))|(?:payment[\s_-]*required)|(?:account (?:suspend|deactivat|disabl|terminat))|(?:organization (?:suspend|disabled))|(?:subscription (?:expired|cancelled|canceled|inactive))|(?:upgrade (?:your )?billing)|(?:exceeded your current quota[^\n]{0,80}billing)|(?:欠费|余额不足|账户(?:已)?(?:停用|封禁|注销))/i;
const RESET_HINT = "(?:reset|resets|resetting|retry|retrying|try again|again|available|refresh|refreshes|renew|renews|恢复|重置|刷新|续期|重试)";
const RESET_UNIT = "(seconds?|secs?|minutes?|mins?|hours?|hrs?|秒|分钟|小时)";
const RESET_ISO_RE = new RegExp(`${RESET_HINT}[^\\n]{0,40}?(\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?)`, "i");
const RESET_RELATIVE_RE = new RegExp(`${RESET_HINT}[^\\n]{0,24}?(\\d+(?:\\.\\d+)?)\\s*${RESET_UNIT}`, "i");
const RESET_RELATIVE_AFTER_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${RESET_UNIT}[^\\n]{0,24}?${RESET_HINT}`, "i");
const CHANNEL_CANCEL_RE = /\b(?:cancelled|canceled|aborted|interrupted|interrupt requested)\b|用户取消|已取消/i;
const CHANNEL_BAD_REQUEST_RE =
  /\b400\b|bad request|invalid request|request (?:too large|invalid)|prompt (?:is )?too long|context (?:length|window)|too many tokens|max(?:imum)? tokens|内容违规|请求(?:参数|格式|过长|超长)/i;
const CHANNEL_SERVER_RE =
  /(?:http|status|code|server|upstream|response)\D{0,16}5\d\d|5\d\d\s+(?:internal server error|bad gateway|service unavailable|gateway timeout)|internal server error|bad gateway|service unavailable|gateway timeout|econnreset|econnrefused|etimedout|epipe|socket hang up|connection (?:error|reset|closed|refused|aborted|terminated|timed out)|network error|fetch failed|disconnected|process (?:exited|terminated)|app-server (?:exited|terminated)|stdin closed|connection lost|连接(?:中断|重置|断开|失败)/i;
const QUEUED_STATUS = /^(?:queued|(?:waiting|position) in (?:the )?queue|排队中|(?:正在)?排队(?:等待)?)(?=$|[\s:：,.·，。-])|\bqueuePosition\s*:\s*[1-9]\d*\b/i;

const ACCOUNT_STOP_CODES = /^(?:billing_hard_limit_reached|billing_not_active|insufficient_(?:balance|credits|funds)|payment_required|(?:account|organization)_(?:suspended|disabled|deactivated|terminated|banned)|subscription_(?:expired|cancelled|canceled|inactive))$/i;
const QUOTA_CODES = /^(?:insufficient_quota|quota_exhausted|usage_limit_reached|credits_exhausted)$/i;
const LOCAL_RESOURCE_FAULT_CODES = new Set([
  "SYSTEM_MEMORY_PRESSURE",
  "PROCESS_BUDGET_BUSY",
  "CLI_CONCURRENCY_LIMIT",
  "NO_ENABLED_ACCOUNTS",
  "NO_ISOLATED_ACCOUNT",
  "DOUBAO_ACCOUNT_UNAVAILABLE",
  "DOUBAO_VAULT_MISMATCH",
  "SESSION_ACCOUNT_MISMATCH",
  "READ_ONLY_MODE_REJECTED",
  "ENOMEM",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOENT",
]);
const LOCAL_RESOURCE_FAULT_RE = /\[(?:SYSTEM_MEMORY_PRESSURE|PROCESS_BUDGET_BUSY|PROBE_DEFERRED|CLI_CONCURRENCY_LIMIT|NO_ENABLED_ACCOUNTS|NO_ISOLATED_ACCOUNT|DOUBAO_ACCOUNT_UNAVAILABLE|DOUBAO_VAULT_MISMATCH|SESSION_ACCOUNT_MISMATCH|READ_ONLY_MODE_REJECTED|MOUNT_UNAVAILABLE|GATEWAY_UNUSED)\]/i;
const REASONING_OPTION = "(?:model[ _-]+reasoning|reasoning(?:[ _-]+(?:effort|level|parameter|setting|mode))?|effort|thought[_ -]level|thinking[_ -]?effort)";
const REASONING_ERROR = new RegExp(
  `\\b(?:invalid|unsupported|unrecognized|unknown)\\s+(?:parameter\\s+)?["']?${REASONING_OPTION}\\b|` +
  `\\b${REASONING_OPTION}\\b["']?(?:\\s+(?:parameter|value|is|are|was|has|been)){0,4}\\s+(?:invalid|unsupported|not supported|not allowed|not available)\\b|` +
  `\\b(?:does not|doesn't|not) support(?:ed)?\\s+(?:the\\s+)?["']?${REASONING_OPTION}\\b`, "i"
);

function providerCodes(error) {
  const sources = [error, error?.error, error?.acpError, error?.acpError?.data,
    error?.acpError?.data?.error, error?.response?.data?.error];
  return sources.flatMap((entry) => [entry?.providerCode, entry?.code, entry?.type])
    .filter((value) => typeof value === "string");
}

export function isQuotaDepletion(error) {
  if (isUnsupportedReasoning(error)) return false;
  return isAccountStop(error) || providerCodes(error).some((code) => QUOTA_CODES.test(code)) ||
    DEPLETION_RE.test(failureText(error));
}

/** True only for a confirmed billing / account suspension that no reset window can recover. */
export function isAccountStop(error) {
  if (isUnsupportedReasoning(error)) return false;
  const text = failureText(error).replace(/[_-]/g, " ");
  return providerCodes(error).some((code) => ACCOUNT_STOP_CODES.test(code)) ||
    ACCOUNT_STOP_RE.test(text) ||
    /\b(?:account|organization|subscription) (?:is |has been |has )?(?:suspended|disabled|deactivated|terminated|banned|expired)\b/i.test(text);
}

export function isRateLimit(text) {
  return RATE_LIMIT_RE.test(text);
}

export function failureText(error) {
  return [error?.name, error?.message ?? error, error?.acpError?.message, ...providerCodes(error)]
    .filter((part) => typeof part === "string" && part)
    .join(" ");
}

export function isUnsupportedReasoning(error) {
  const detail = error?.acpError?.data?.details ?? error?.data?.details;
  return REASONING_ERROR.test(failureText(error)) ||
    (typeof detail === "string" && REASONING_ERROR.test(detail));
}

export function isAccountAuthFailure(error) {
  const status = error?.status ?? error?.statusCode ?? error?.response?.status;
  return Number(status) === 401 ||
    /\b401\b|unauthori[sz]ed|invalid[ _-]?(?:api[ _-]?key|token|credential)|authentication (?:failed|required)|login (?:expired|required)|not logged in|session expired|未登录|登录(?:已)?(?:失效|过期)/i.test(failureText(error));
}

export function isUpstreamQueuedStatus(activity) {
  return activity?.type === "status" && QUEUED_STATUS.test(activity.detail || activity.summary || "");
}

/** Local host resource / budget / vault faults must never be blamed on a model or account circuit. */
export function isLocalResourceOrHostFault(error) {
  if (!error) return false;
  if (error.localFault === true || error.noEnabledAccounts === true) return true;
  if (error.status === "system_memory_pressure") return true;
  const code = typeof error.code === "string" ? error.code : "";
  if (code && LOCAL_RESOURCE_FAULT_CODES.has(code)) return true;
  return LOCAL_RESOURCE_FAULT_RE.test(failureText(error));
}

export function isBadRequestError(error) {
  if (!error) return false;
  const status = error.status ?? error.statusCode ?? error.response?.status;
  return Number(status) === 400 || CHANNEL_BAD_REQUEST_RE.test(failureText(error));
}

export function isQueuedFailure(error) {
  return error?.isQueued === true || error?.status === "queued" || error?.code === "queued" ||
    /^(?:\[[\w-]+\]\s*)*\[UPSTREAM_QUEUED\]/i.test(String(error?.message ?? error ?? ""));
}

export function hardWallReason(error, failure = classifyChannelFailure(error)) {
  if (failure === "auth" && isAccountAuthFailure(error)) return "account_auth_failed";
  if (failure !== "quota") return "";
  const status = error?.status ?? error?.statusCode ?? error?.response?.status;
  if (isAccountStop(error)) return "balance_depleted";
  return !isQuotaDepletion(error) &&
    (Number(status) === 402 || /\b(?:http|status|code)\D{0,8}402\b/i.test(failureText(error)))
    ? "balance_depleted" : "quota_depleted";
}

/** Read a real refresh moment out of an upstream message ("resets at 2026-12-07T10:00:00Z"). */
export function parseResetFromText(text, now = Date.now()) {
  const raw = String(text || "");
  if (!raw) return undefined;
  const iso = raw.match(RESET_ISO_RE);
  if (iso) {
    const ms = Date.parse(iso[1].replace(" ", "T"));
    if (Number.isFinite(ms)) return ms;
  }
  const relative = raw.match(RESET_RELATIVE_RE) || raw.match(RESET_RELATIVE_AFTER_RE);
  if (relative) {
    const unit = relative[2].toLowerCase();
    const perUnit = /^(?:h|小时)/.test(unit) ? 3_600_000 : /^(?:m|分钟)/.test(unit) ? 60_000 : 1000;
    const ms = Number(relative[1]) * perUnit;
    if (Number.isFinite(ms) && ms > 0) return now + ms;
  }
  return undefined;
}

function retryAfterMs(error, now) {
  const headers = error?.headers ?? error?.response?.headers;
  const retryAfter = (error?.retryAfter ?? headers?.get?.("retry-after") ?? headers?.["retry-after"] ?? headers?.["Retry-After"])?.toString().trim();
  if (!retryAfter) return undefined;
  return /^\d+(?:\.\d+)?$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
}

const isFutureMs = (ms, now) => Number.isFinite(ms) && ms > now && ms <= 8.64e15;

export function cooldownDeadline(error, now = Date.now()) {
  return [error?.resetsAtMs, retryAfterMs(error, now), parseResetFromText(failureText(error), now)]
    .find((ms) => isFutureMs(ms, now)) ?? now + DEFAULT_COOLDOWN_MS;
}

/** Every real refresh moment the provider disclosed, so a depleted account can unlock itself. */
export function realResetMs(error, resetWindows, now) {
  const candidates = [
    error?.resetsAtMs,
    ...(Array.isArray(resetWindows) ? resetWindows : []),
    retryAfterMs(error, now),
    parseResetFromText(failureText(error), now),
  ].filter((ms) => isFutureMs(ms, now));
  return candidates.length ? Math.max(...candidates) : undefined;
}

/**
 * Account faults may rotate within the selected model. User cancellation,
 * invalid/oversized 400 requests and silent/stalled child agents must stay on the check-in path.
 */
export function classifyChannelFailure(err) {
  if (!err || err.isPromptTimeout || err.isInterrupted || isQueuedFailure(err) ||
      isUnsupportedReasoning(err) || isLocalResourceOrHostFault(err)) return null;
  const text = failureText(err);
  const status = err.status ?? err.statusCode ?? err.response?.status;
  if (err.isQuotaDepleted || Number(status) === 402 || /\b(?:http|status|code)\D{0,8}402\b/i.test(text) ||
      isQuotaDepletion(err)) return "quota";
  if (AUTH_RE.test(text) || [401, 403].includes(Number(status))) return "auth";
  if (/\[EMPTY_TURN\]/i.test(text)) return err.isRateLimit ? "rate_limit" : null;
  if (err.isRateLimit || Number(status) === 429 || /\brate_limit_reached\b/i.test(text)) return "rate_limit";
  if (!text || CHANNEL_CANCEL_RE.test(text) || CHANNEL_BAD_REQUEST_RE.test(text)) return null;
  if (isRateLimit(text)) return "rate_limit";
  if ((Number(status) >= 500 && Number(status) < 600) || CHANNEL_SERVER_RE.test(text)) return "server";
  return null;
}

export function countsTowardCircuit(error, failure) {
  if (!error || error.isPromptTimeout || error.isInterrupted || error.guardHeld || error.noEnabledAccounts ||
      isQueuedFailure(error) || isUnsupportedReasoning(error) || isLocalResourceOrHostFault(error)) return false;
  if (failure) return failure !== "auth";
  const text = failureText(error);
  return !CHANNEL_CANCEL_RE.test(text) && !CHANNEL_BAD_REQUEST_RE.test(text);
}

export function markRateLimitError(err, extra = "") {
  if (err?.isInterrupted || err?.isPromptTimeout || isUnsupportedReasoning(err)) return err;
  if (extra && !err.diagnostic) err.diagnostic = extra;
  const kind = classifyChannelFailure(err);
  const text = `${failureText(err)} ${extra}`;
  if (kind === "quota" || isQuotaDepletion(text)) {
    err.isRateLimit = true;
    err.isQuotaDepleted = true;
  } else if (kind !== "auth" && (kind === "rate_limit" || isRateLimit(text))) {
    err.isRateLimit = true;
  }
  return err;
}

export function emptyTurnError(engine, stopReason, stderr = "") {
  const reason = String(stopReason || "unspecified").replace(/[^a-z0-9_-]/gi, "").slice(0, 64);
  const error = new Error(`[${engine}] [EMPTY_TURN] No response text or tool activity (stopReason=${reason}).`);
  if (reason === "queued") error.isQueued = true;
  markRateLimitError(error, `${stderr} ${reason}`);
  return error;
}
