import { quantity, quotaStatus } from "../schema.mjs";

/**
 * Grok's `usage --json` output is not version-stable: different CLI builds report the same
 * allowance as `usedPercent`, `used_percent`, `percentUsed`, `remaining` or a nested object.
 * Only percentages (or an absolute remaining WITH its own total) may become a ring; an
 * absolute balance without a denominator stays a value-only reading.
 */
const USED_PERCENT = ["usedPercent", "used_percent", "percentUsed", "percent_used", "usedPct", "used_pct"];
const REMAINING_PERCENT = ["remainingPercent", "remaining_percent", "percentRemaining", "percent_remaining",
  "remainingPct", "remaining_pct"];
const REMAINING = ["remaining", "remainingQuota", "remaining_quota", "balance", "creditsLeft", "credits_left"];
const LIMIT = ["limit", "total", "quota", "entitlement", "totalQuota", "total_quota"];
const RESETS_AT = ["resetsAt", "resets_at", "resetAt", "reset_at", "resetTime", "reset_time"];
const UNIT = ["unit", "currency"];
const PLAN = ["plan", "planType", "plan_type", "tier"];
const CONTAINERS = ["usage", "data", "quota", "rateLimit", "rate_limit", "limits"];

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Top level first, then the common wrapper objects Grok CLI builds use. */
function sourcesOf(json) {
  const sources = [json];
  for (const key of CONTAINERS) {
    if (isObject(json?.[key])) sources.push(json[key]);
  }
  return sources;
}

function pick(sources, keys) {
  for (const source of sources) {
    if (!isObject(source)) continue;
    for (const key of keys) {
      const value = source[key];
      if (value !== undefined && value !== null && value !== "") return value;
    }
  }
  return undefined;
}

function pickNumber(sources, keys) {
  return quantity(pick(sources, keys));
}

function pickText(sources, keys, max) {
  const value = pick(sources, keys);
  return typeof value === "string" ? value.trim().slice(0, max) || undefined : undefined;
}

export function parseGrokUsage(json, { legacyPercent = true } = {}) {
  if (!isObject(json)) return { status: "unknown", error: "unrecognized_response" };
  const status = quotaStatus(json.status) || quotaStatus(json.usage?.status) || quotaStatus(json.data?.status);
  if (status) return { status };
  const sources = sourcesOf(json);
  const label = pickText(sources, ["label", "window", "windowLabel", "window_label"], 80) || "Usage";
  const unit = pickText(sources, UNIT, 24);
  const resetsAt = pick(sources, RESETS_AT);
  const usedPercent = pickNumber(sources, USED_PERCENT);
  const remainingPercent = pickNumber(sources, REMAINING_PERCENT);
  const limit = pickNumber(sources, LIMIT);
  const remaining = pickNumber(sources, REMAINING);
  const plan = pickText(sources, PLAN, 80);
  const base = { label, ...(resetsAt !== undefined ? { resetsAt } : {}) };
  const percentUnit = /^(?:%|percent|percentage)$/i.test(unit || "");
  let window;
  if (usedPercent !== null) window = { ...base, usedPercent };
  else if (remainingPercent !== null) window = { ...base, remainingPercent };
  // `remaining: 75, unit: "%"` is explicitly a percentage, not a 75-unit balance.
  else if (remaining !== null && percentUnit) window = { ...base, remainingPercent: remaining };
  else if (remaining !== null && limit !== null && limit > 0) {
    window = { ...base, remaining, limit, ...(unit ? { unit } : {}) };
  // Preserve the legacy decoder for recorded fixtures. New CLI reads cannot infer
  // a percentage from a bare number: a 75-credit wallet is not a 75% meter.
  } else if (legacyPercent && remaining !== null && !unit && remaining <= 100) window = { ...base, remainingPercent: remaining };
  else if (remaining !== null) window = { ...base, remaining, ...(unit ? { unit } : {}) };
  return { plan, windows: window ? [window] : [] };
}

export async function readGrokQuota({ run, parseJson }) {
  return parseGrokUsage(parseJson(await run("grok", ["usage", "--json"])), { legacyPercent: false });
}
