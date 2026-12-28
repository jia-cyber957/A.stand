/**
 * Unified reasoning effort contract (Pool A #46 base, 2026-12-11).
 *
 * Public tiers are exactly `low / medium / high / max` (UI: 低 / 中 / 高 / 最高). The legacy `off`
 * value written by older builds is accepted on read and downgraded to `low`; it never maps to a
 * "minimum / omit" path any more. Engines translate `max` to their own native ceiling
 * (e.g. Codex `xhigh`, Claude Code `--effort max`, ACP nearest-top option) in their adapters.
 */
export const EFFORT_LEVELS = Object.freeze(["low", "medium", "high", "max"]);

/** Legacy values accepted on input only. */
export const LEGACY_EFFORT_ALIASES = Object.freeze({ off: "low" });

/** Every value an external writer (REST / MCP / settings file) may send. */
export const EFFORT_INPUTS = Object.freeze([...EFFORT_LEVELS, ...Object.keys(LEGACY_EFFORT_ALIASES)]);

export function isEffortInput(value) {
  return typeof value === "string" && EFFORT_INPUTS.includes(value.trim().toLowerCase());
}

export function normalizeEffort(value, fallback = "medium") {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (EFFORT_LEVELS.includes(key)) return key;
  if (Object.hasOwn(LEGACY_EFFORT_ALIASES, key)) return LEGACY_EFFORT_ALIASES[key];
  return fallback;
}
