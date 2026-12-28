import { createHash } from "node:crypto";

const SOURCES = new Set(["official_rpc", "official_cli", "official_api", "plugin"]);
// `unsupported` = §2.1 form 4 (no quota interface): shown as none, never as an error or fake green.
const STATUSES = new Set(["ok", "unsubscribed", "not_subscribed", "unauthenticated", "refreshable", "unknown", "timeout", "error", "unsupported"]);
const ERRORS = new Set(["unavailable", "unsupported_version", "unrecognized_response", "probe_failed",
  "sqlite_unavailable", "sqlite_busy", "request_failed", "plugin_failed", "not_configured", "mmx_not_configured",
  "mmx_token_expired", "deadline", "account_balance_unavailable"]);
const TRANSIENT = new Set(["timeout", "error", "unknown"]);

export const isTransientQuotaStatus = (status) => TRANSIENT.has(status);

export function quantity(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function quotaDate(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (!String(value).trim()) return null;
  let ms;
  if (/^\d+(?:\.\d+)?$/.test(String(value))) {
    ms = Number(value);
    if (ms === 0) return null;
    if (ms < 1e11) ms *= 1000;
  } else {
    ms = Date.parse(value);
  }
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

export function quotaScope(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 32);
}

function shortText(value, max) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";
}

export function quotaDisplayText(value, max = 80) {
  if (typeof value !== "string" || /(?:[\r\n\u0000-\u001f]|https?:\/\/|\b(?:bearer|basic)\s+|\b(?:authorization|cookie|token|secret|api[-_ ]?key|password)\s*[:=]|\b(?:sk[-_]|gh[pousr]_|ast_)[\w-]+|[A-Za-z0-9_+/=-]{24,})/i.test(value)) return "";
  return shortText(value, max);
}

const ACCOUNT_SLOT = (index) => index === 0 ? "主" : `备${index}`;

/**
 * The one account-label contract consumed by the UI: the first slot of an engine or channel is
 * `主`, then `备1`, `备2`, … in the exact order the account list is shown and persisted.
 */
export function quotaAccountLabel(profiles, profileId, fallback = "", { channelId = null } = {}) {
  if (channelId) return "主";
  if (Array.isArray(profiles)) {
    const index = profiles.findIndex((profile) => profile?.id === profileId);
    if (index >= 0) return ACCOUNT_SLOT(index);
  }
  if (profileId === "default") return "主";
  return quotaDisplayText(fallback, 48) || null;
}

function percent(value) {
  const number = quantity(value);
  return number === null ? null : Math.min(100, number);
}

function normalizeWindow(window) {
  if (!window || typeof window !== "object") return null;
  const label = shortText(window.label, 80);
  if (!label) return null;
  const used = quantity(window.used);
  const limit = quantity(window.limit);
  const remaining = quantity(window.remaining);
  const counted = used ?? (remaining !== null && limit !== null ? Math.max(0, limit - remaining) : null);
  let usedPercent = percent(window.usedPercent);
  let remainingPercent = percent(window.remainingPercent);
  if (usedPercent === null && remainingPercent === null && counted !== null && limit > 0) {
    usedPercent = percent(100 * counted / limit);
  }
  usedPercent ??= remainingPercent === null ? null : 100 - remainingPercent;
  remainingPercent ??= usedPercent === null ? null : 100 - usedPercent;
  if (usedPercent === null && counted === null && remaining === null) return null;
  return { label, usedPercent, remainingPercent, used: counted, limit, remaining,
    unit: shortText(window.unit, 24) || null, resetsAt: quotaDate(window.resetsAt) };
}

const VALUE_UNIT_SYMBOLS = new Map([
  ["usd", "$"], ["usdollar", "$"], ["dollar", "$"],
  ["cny", "¥"], ["rmb", "¥"], ["yuan", "¥"],
  ["eur", "€"], ["euro", "€"],
  ["gbp", "£"], ["jpy", "¥"],
]);

function compactNumber(value) {
  const number = quantity(value);
  if (number === null) return null;
  return Number.isInteger(number) ? String(number) : String(Math.round(number * 100) / 100);
}

/** Human-readable balance for value-only cards ($2.50 / ¥42.8 / 10200 积分). */
export function formatQuotaWindowValue(window) {
  if (!window || typeof window !== "object") return null;
  const number = compactNumber(window.remaining);
  if (number === null) return null;
  const unit = shortText(window.unit, 24);
  const symbol = unit ? VALUE_UNIT_SYMBOLS.get(unit.toLowerCase()) : "";
  if (symbol) {
    const currency = ["$", "€", "£"].includes(symbol)
      ? Number(number).toFixed(2)
      : number;
    return `${symbol}${currency}`;
  }
  return unit ? `${number} ${unit}` : number;
}

const roundPercent = (value) => Math.round(value * 10) / 10;

/**
 * The backend contract for the four unified quota widgets:
 *   dual_ring  · two independent windows with a real percentage
 *   single_ring· exactly one window that carries a remaining/total denominator
 *   value_only · a balance/points reading with no total limit to divide by
 *   none       · no quota, unknown, unsubscribed or logged out
 * Token counts alone never produce a ring or a currency value.
 */
export function quotaDisplay(windows, status = "ok") {
  const none = { displayMode: "none", primaryPct: null, secondaryPct: null, valueText: null };
  if (["unsupported", "unauthenticated", "refreshable", "unsubscribed", "not_subscribed"].includes(status)) return none;
  const list = Array.isArray(windows) ? windows : [];
  const ringed = list.filter((window) => quantity(window?.remainingPercent) !== null);
  if (ringed.length >= 2) {
    return {
      displayMode: "dual_ring",
      primaryPct: roundPercent(percent(ringed[0].remainingPercent)),
      secondaryPct: roundPercent(percent(ringed[1].remainingPercent)),
      valueText: null,
    };
  }
  if (ringed.length === 1) {
    return {
      displayMode: "single_ring",
      primaryPct: roundPercent(percent(ringed[0].remainingPercent)),
      secondaryPct: null,
      valueText: null,
    };
  }
  for (const window of list) {
    const valueText = formatQuotaWindowValue(window);
    if (valueText !== null) return { displayMode: "value_only", primaryPct: null, secondaryPct: null, valueText };
  }
  return none;
}

/**
 * §2.1 optional expiry attachments (Pool A #37/#39 base): `expiresAt` is a single expiry date,
 * `expiryBatches` lists credit/grant batches. Both are independent of window `resetsAt`.
 */
export function quotaExpiry(data = {}) {
  const expiresAt = quotaDate(data.expiresAt);
  const expiryBatches = (Array.isArray(data.expiryBatches) ? data.expiryBatches.slice(0, 16) : [])
    .filter((batch) => batch && typeof batch === "object")
    .map((batch) => ({
      amount: quantity(batch.amount),
      unit: shortText(batch.unit, 24) || null,
      expiresAt: quotaDate(batch.expiresAt),
    }))
    .filter((batch) => batch.expiresAt && batch.amount !== null);
  return {
    ...(expiresAt && { expiresAt }),
    ...(expiryBatches.length && { expiryBatches }),
  };
}

export function quotaSnapshot(identity, data = {}, now = Date.now()) {
  const windows = Array.isArray(data.windows) ? data.windows.slice(0, 32).map(normalizeWindow).filter(Boolean) : [];
  const usageKnown = data.usageKnown !== false && windows.length > 0 &&
    !["unsupported", "unauthenticated", "unsubscribed", "not_subscribed", "refreshable"].includes(data.status);
  let status = STATUSES.has(data.status) ? data.status : usageKnown ? "ok" : "unknown";
  if (status === "ok" && !usageKnown) status = "unknown";
  const source = SOURCES.has(identity.source) ? identity.source : "official_api";
  const display = quotaDisplay(usageKnown ? windows : [], status);
  return {
    provider: identity.provider,
    region: identity.region || "default",
    profileId: identity.profileId || "default",
    accountScope: identity.accountScope || "default",
    source,
    ...(source === "plugin" ? { advisoryOnly: true } : {}),
    usageKnown,
    ...(data.estimated === true && { estimated: true }),
    stale: data.stale === true,
    backfillingResetTime: data.backfillingResetTime === true,
    status,
    lastRefreshError: isTransientQuotaStatus(data.lastRefreshError) ? data.lastRefreshError : null,
    plan: shortText(data.plan, 80) || null,
    ...(shortText(data.account, 160) && { account: shortText(data.account, 160) }),
    // Persisted idempotency cursor for upstream usage-deduction events.
    ...(typeof data.lastUsageEventId === "string" && /^[\w:.-]{1,120}$/.test(data.lastUsageEventId)
      ? { lastUsageEventId: data.lastUsageEventId } : {}),
    ...display,
    ...quotaExpiry(data),
    windows: usageKnown ? windows : [],
    observedAt: quotaDate(data.observedAt) || new Date(now).toISOString(),
    error: ERRORS.has(data.error) ? data.error : null,
    ...(data.error === "account_balance_unavailable" && { message: "账户版无余额接口" }),
  };
}

export function quotaHttpStatus(response) {
  if (response.status === 401 || response.status === 403) return { status: "unauthenticated" };
  if (!response.ok) return { status: "error", error: "request_failed" };
  return null;
}

export function quotaStatus(value) {
  const status = String(value || "").toLowerCase().replace(/[ -]+/g, "_");
  if (["not_logged_in", "not_authenticated", "unauthenticated", "unauthorized", "expired"].includes(status)) return "unauthenticated";
  if (["unsubscribed", "not_subscribed", "no_subscription"].includes(status)) return "unsubscribed";
  if (["timeout", "error", "unknown"].includes(status)) return status;
  return undefined;
}
