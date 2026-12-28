/**
 * Extract the official DeepSeek Account models that `dsh --profile acp` dynamically
 * returns in `session/new -> result.configOptions`.
 *
 * Only the `"deepseek-account"` group is used: ACP also advertises `"deepseek-official"`
 * even when no API key is configured, while `"deepseek-account"` requires the logged-in
 * account session. Returns [] for malformed input and never throws.
 */
export function parseAcpModelOptions(configOptions) {
  if (!Array.isArray(configOptions)) return [];
  const modelOption = configOptions.find((opt) => opt && (opt.id === "model" || opt.category === "model"));
  if (!modelOption || !Array.isArray(modelOption.options)) return [];

  const out = [];
  const seen = new Set();
  for (const group of modelOption.options) {
    if (!group || typeof group !== "object") continue;
    if (String(group.group || "").trim() !== "deepseek-account") continue;
    const groupName = String(group.name || "").trim() || "DeepSeek Account";
    const entries = Array.isArray(group.options) ? group.options : [];
    for (const opt of entries) {
      let parsed;
      try {
        parsed = JSON.parse(opt?.value);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed) || parsed.length < 2) continue;
      const providerId = String(parsed[0] || "").trim();
      const modelName = String(parsed[1] || "").trim();
      if (!providerId || !modelName) continue;
      const id = `dsh:${providerId}:${modelName}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const displayName = String(opt?.name || "").trim() || modelName;
      out.push({
        id,
        name: displayName,
        displayName,
        modelName,
        mode: "api",
        engine: "deepseek-harness",
        providerId,
        channelName: groupName,
        baseUrl: "",
        source: "dsh",
        authType: "account",
        readonly: true,
        description: String(opt?.description || ""),
        apiKey: "",
      });
    }
  }
  return out;
}

/**
 * Extract supported `reasoning_effort` values advertised in ACP `configOptions`.
 * Returns null if `reasoning_effort` is absent or empty.
 */
export function parseAcpEffortOptions(configOptions) {
  return advertisedAcpEffort(configOptions)?.values.map((value) => value.trim().toLowerCase()) ?? null;
}

import { normalizeEffort } from "../../core/effort.mjs";

const REASONING_IDS = new Set(["reasoning_effort", "thought_level", "effort", "thinkingEffort"]);
const EFFORT_RANK = ["off", "none", "disabled", "minimal", "min", "low", "medium", "normal", "high", "xhigh", "max"];

/** Canonical rank for a public or upstream effort value; `null` when unrecognised. */
function effortRankOf(value) {
  switch (String(value || "").trim().toLowerCase()) {
    case "off":
    case "none":
    case "disabled":
    case "minimal":
    case "min":
    case "minimum":
      return 0;
    case "low":
      return 1;
    case "medium":
    case "normal":
    case "default":
      return 2;
    case "high":
      return 3;
    case "xhigh":
    case "extra-high":
    case "extra_high":
      return 4;
    case "max":
    case "maximum":
      return 5;
    default:
      return null;
  }
}

export function advertisedAcpEffort(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  const opt = configOptions.find((o) => o?.id && (REASONING_IDS.has(o.id) || REASONING_IDS.has(o.category)));
  if (!opt || !Array.isArray(opt.options)) return null;
  const values = [];
  const seen = new Set();
  for (const entry of opt.options) {
    const items = Array.isArray(entry?.options) ? entry.options : [entry];
    for (const item of items) {
      const val = typeof item === "string" ? item : typeof item?.value === "string" ? item.value : "";
      const norm = val.trim().toLowerCase();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      values.push(val);
    }
  }
  if (!values.length) return null;
  const minimum = EFFORT_RANK.map((rank) => values.find((value) => value.trim().toLowerCase() === rank)).find(Boolean);
  return { id: opt.id, values, minimum: minimum ?? values[0] };
}

const CANONICAL_TIER_BY_RANK = { 1: "low", 2: "medium", 3: "high", 4: "xhigh", 5: "max" };

/**
 * The only effort values allowed to leave this adapter boundary (into receipts/telemetry):
 * the recognised tiers `low / medium / high / xhigh / max`. Anything else — a disable word
 * (`off`/`none`/…), an unrecognised upstream string, or a sentinel-looking token — maps to
 * `null` so callers can drop it instead of persisting it verbatim.
 */
export function recognizedEffortTier(value) {
  const rank = effortRankOf(value);
  return rank !== null && rank >= 1 ? CANONICAL_TIER_BY_RANK[rank] : null;
}

/**
 * Dynamically map A.stand's unified 4 tiers (`low` / `medium` / `high` / `max`; legacy `off`
 * reads as `low` via `normalizeEffort`) onto the values an ACP upstream actually advertises
 * in its dynamic `configOptions` — whatever the option id (`reasoning_effort`, `thought_level`,
 * `effort`, …). Candidates only收口 toward the top: an exact tier wins, otherwise the closest
 * higher advertised tier, and descending is allowed only inside the top band (`max` may fall
 * back `max → xhigh → high`, never below `high`). Disable words (`off`/`none`/`minimum`, rank
 * 0) and unrecognised strings are never candidates, so legacy `off` can never re-select a
 * disabled tier and no sentinel-looking upstream value can leak into `appliedEffort`.
 * Returns candidate values (lower-cased) in try-order; `[]` means nothing applicable.
 */
export function resolveAcpEffortCandidates(requestedEffort, supportedOptions = null) {
  const eff = normalizeEffort(requestedEffort);
  const requestedRank = effortRankOf(eff);
  const canonical = ["low", "medium", "high", "xhigh", "max"];
  if (Array.isArray(supportedOptions) && supportedOptions.length > 0) {
    const seen = new Set();
    const ranked = [];
    for (const raw of supportedOptions) {
      const value = String(raw || "").trim().toLowerCase();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      const rank = effortRankOf(value);
      if (rank !== null && rank >= 1) ranked.push({ value, rank });
    }
    const exact = ranked.filter((e) => e.rank === requestedRank).sort((a, b) => a.rank - b.rank);
    const above = ranked.filter((e) => e.rank > requestedRank).sort((a, b) => a.rank - b.rank);
    const belowTopBand = ranked
      .filter((e) => e.rank < requestedRank && e.rank >= 3)
      .sort((a, b) => b.rank - a.rank);
    return [...exact, ...above, ...belowTopBand].map((e) => e.value);
  }
  // Upstream advertised nothing: try the requested tier, climb to the ceiling, and only
  // descend inside the top band (max -> xhigh -> high).
  return [
    eff,
    ...canonical.filter((v) => effortRankOf(v) > requestedRank),
    ...canonical.filter((v) => effortRankOf(v) < requestedRank && effortRankOf(v) >= 3).reverse(),
  ];
}
