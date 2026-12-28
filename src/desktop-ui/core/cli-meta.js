/**
 * A.stand v2 — single source of truth for per-engine CLI capability metadata.
 *
 * The daemon already declares, for every engine, what the console is allowed to
 * do with it (`/api/state` → `cliEnginePresets` / `cliEnginesMeta`):
 *
 *   inAppInstallable  boolean  — a one-click in-app install path exists
 *   dualRegion        boolean  — the CLI keeps separate CN / Global account pools
 *   regions           Array    — region descriptors: ["cn", "global"] or
 *                                [{ id, labelZh, labelEn }, ...]
 *   extensible        boolean  — false marks the three built-in engines
 *                                (codex / deepseek-harness / claude-code)
 *
 * The console must never keep a second copy of those whitelists: every caller
 * goes through this module. The constants below are deliberately minimal
 * fallbacks that only fire when a state payload predates the backend fields
 * (unit-test mocks, stale daemon), so behaviour degrades to the built-in trio
 * instead of silently resurrecting a hand-maintained list of a dozen CLIs.
 */

/** Last-resort built-in engine ids when the payload carries no `extensible` flag. */
const BUILTIN_ENGINE_FALLBACK = Object.freeze(["codex", "deepseek-harness", "claude-code"]);

/** Built-in engines have no declarative preset record; their protocol is fixed. */
const BUILTIN_PROTOCOL = Object.freeze({
  codex: "native",
  "deepseek-harness": "acp",
  "claude-code": "stream-json",
});

/** Last-resort dual-region engines when the payload carries no `dualRegion`/`regions`. */
const DUAL_REGION_FALLBACK = new Set(["codebuddy", "minimax"]);

const REGION_LABELS = {
  cn: { labelZh: "标准版", labelEn: "Standard" },
  global: { labelZh: "国际版", labelEn: "Global" },
};

/** `cliEnginesMeta[id]` (authoritative) with `engines[id]` as the older fallback. */
export function cliMeta(state, id) {
  if (!id) return null;
  return state?.cliEnginesMeta?.[id] || state?.engines?.[id] || null;
}

/** Declarative preset record from `cliEnginePresets` (null for built-in engines). */
export function cliPreset(state, id) {
  const presets = state?.cliEnginePresets;
  if (!id || !Array.isArray(presets)) return null;
  return presets.find((p) => p?.id === id) || null;
}

/** Built-in engine ids: backend `extensible === false`, else the minimal trio. */
export function builtinEngineIds(state) {
  const meta = state?.cliEnginesMeta || {};
  const declared = Object.keys(meta).filter((id) => meta[id]?.extensible === false);
  if (!declared.length) return [...BUILTIN_ENGINE_FALLBACK];
  // Keep the historical catalog order (codex → dsh → claude) then any extra built-ins.
  const known = BUILTIN_ENGINE_FALLBACK.filter((id) => declared.includes(id));
  return [...known, ...declared.filter((id) => !known.includes(id))];
}

/** Launch protocol for a built-in engine (presets declare their own). */
export function builtinProtocol(state, id) {
  return cliMeta(state, id)?.protocol || BUILTIN_PROTOCOL[id] || "headless";
}

/** Whether the console may offer one-click in-app install for this engine. */
export function isInAppInstallable(state, id) {
  const flag = cliPreset(state, id)?.inAppInstallable ?? cliMeta(state, id)?.inAppInstallable;
  if (typeof flag === "boolean") return flag;
  return BUILTIN_ENGINE_FALLBACK.includes(id);
}

function normalizeRegion(entry) {
  if (typeof entry === "string") {
    const id = entry.trim();
    if (!id) return null;
    const def = REGION_LABELS[id] || { labelZh: id, labelEn: id };
    return { id, labelZh: def.labelZh, labelEn: def.labelEn };
  }
  if (!entry || typeof entry !== "object") return null;
  const id = String(entry.id || entry.region || entry.key || "").trim();
  if (!id) return null;
  const def = REGION_LABELS[id] || { labelZh: id, labelEn: id };
  const labelZh = entry.labelZh || entry.label || entry.name || def.labelZh;
  const labelEn = entry.labelEn || entry.label || entry.name || def.labelEn;
  return { id, labelZh: String(labelZh), labelEn: String(labelEn) };
}

const DEFAULT_DUAL_REGIONS = ["cn", "global"].map(normalizeRegion);

/**
 * Normalized region descriptors for an engine. Length <= 1 means "no region
 * choice" — callers must not render a CN/Global picker in that case.
 */
export function cliRegions(state, id) {
  const preset = cliPreset(state, id);
  const meta = cliMeta(state, id);
  const rawRegions = preset?.regions ?? meta?.regions;
  const declaredDual = preset?.dualRegion ?? meta?.dualRegion;

  const regions = Array.isArray(rawRegions) ? rawRegions.map(normalizeRegion).filter(Boolean) : [];
  if (regions.length > 1) return regions;
  if (declaredDual === true) return DEFAULT_DUAL_REGIONS;
  if (declaredDual === false) return regions;
  if (DUAL_REGION_FALLBACK.has(id)) return DEFAULT_DUAL_REGIONS;
  return regions;
}

/** True when the engine has more than one login region to choose from. */
export function hasRegionChoice(state, id) {
  return cliRegions(state, id).length > 1;
}
