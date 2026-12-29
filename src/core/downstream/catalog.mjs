import { CLI_MANIFESTS } from "../cli-catalog/manifest.mjs";
import { quotaCapability } from "../cli-catalog/quotas.mjs";
import { listAllExtensibleCliDefs, RETIRED_CLI_ENGINE_ID } from "../cli-registry.mjs";

/** Same validated catalog for local inspection and quota projection. Never execute custom commands here. */
export function listCliAdapters(custom = []) {
  if (!custom?.length) return CLI_MANIFESTS;
  const extra = listAllExtensibleCliDefs(custom).filter(def => def.custom);
  return [...CLI_MANIFESTS, ...extra.map(def => ({ ...def, quota: quotaCapability(def.id) }))];
}

// ── Pool A #53: legacy `*-default` virtual slots ────────────────────────────
// One-version read-only compatibility ONLY. New writes must never produce these
// ids (see top-settings / MCP rejection). `isDefault` on a real discovered model
// stays valid as recommendation metadata; it is never a model id.
const LEGACY_ENGINE_BY_FIXED_ID = {
  "cli-codex-default": "codex",
  "cli-claude-default": "claude-code",
  "cli-agy-default": RETIRED_CLI_ENGINE_ID,
};

export function legacyDefaultEngine(id) {
  if (typeof id !== "string") return "";
  if (Object.hasOwn(LEGACY_ENGINE_BY_FIXED_ID, id)) return LEGACY_ENGINE_BY_FIXED_ID[id];
  const m = /^cli:([^:]+):default$/.exec(id.trim());
  return m ? m[1] : "";
}

/** True for every retired virtual-default slot. Account `profileId:"default"` is NOT a model id and never matches. */
export function isLegacyDefaultModelId(id) {
  return Boolean(legacyDefaultEngine(id));
}

/** Preserve vendor model IDs (including case and colons), first-seen priority and account metadata.
 * A live model can be recommended (isDefault) without being a retired synthetic default slot. */
export function normalizeModelCatalog(models, engineId = "") {
  const rows = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    const id = model?.id;
    if (typeof id !== "string" || !id.trim() || rows.has(id) || isLegacyDefaultModelId(id)) continue;
    const { apiKey, ...safe } = model;
    if (!safe.engine && engineId) safe.engine = engineId;
    rows.set(id, safe);
  }
  return [...rows.values()];
}

/** Share the live query. Only the orchestrator can publish a fresh-only result after checking
 * the account. Ordinary engine callers keep their last good list on an empty reply or failure. */
export async function readModelCatalog(engine, query, { freshOnly = false } = {}) {
  const pending = engine.modelsPromise ??= Promise.resolve().then(query).finally(() => {
    engine.modelsPromise = null;
  });
  if (freshOnly) return pending;
  try {
    const models = await pending;
    if (models.length) engine.latestModels = models;
    engine.modelsFetchedAt = Date.now();
  } catch (error) {
    if (error?.probeExitUnverified) throw error;
  }
  return engine.latestModels;
}
