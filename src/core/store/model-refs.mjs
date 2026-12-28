import { splitSlot } from "../queue-key.mjs";
import crypto from "node:crypto";
import { API_PROVIDERS, CLI_DEFAULT_MODELS_MAP, CLI_ENGINES_META } from "../constants.mjs";
import { MAX_CUSTOM_ENGINES, RETIRED_CLI_ENGINE_ID, sanitizeCustomCliEngine } from "../cli-registry.mjs";

export function isDynamicModelId(id) {
  return typeof id === "string" && (id.startsWith("cli:") || id.startsWith("dsh:"));
}

export function assertCanReuseApiKey(baseUrl, savedBaseUrl) {
  try {
    const origin = new URL(baseUrl).origin;
    if (origin !== "null" && origin === new URL(savedBaseUrl).origin) return;
  } catch {}
  throw new Error("Enter an explicit API key for the new endpoint. / 请为新接口地址输入 API Key。");
}

export function assertCustomId(id) {
  if (String(id).startsWith("slot:") || isDynamicModelId(id) || String(id).startsWith("via:")) throw new Error("Reserved model or channel ID");
}

export function isRetiredCliModelId(id) {
  return id === "cli-agy-default" || (typeof id === "string" && id.startsWith(`cli:${RETIRED_CLI_ENGINE_ID}:`));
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

function catalogModels(catalog) {
  if (!catalog) return [];
  if (Array.isArray(catalog)) return catalog;
  if (catalog instanceof Map) return [...catalog.values()];
  if (catalog instanceof Set) return [...catalog].map((id) => ({ id }));
  if (Array.isArray(catalog.models)) return catalog.models;
  return [];
}

/**
 * Map a legacy virtual-default id to its canonical `cli:<engine>:<realModel>` id.
 * Resolution order: (1) a catalog row for the same engine flagged `isDefault`
 * with a real modelName, (2) the static CLI default map, (3) the manifest
 * placeholderModel. Returns the id unchanged when it is not legacy, and `null`
 * when no real model is known (retired engine, or a no-discovery custom CLI —
 * never guess a `:default` slot).
 */
export function canonicalizeLegacyModelId(id, catalog) {
  if (typeof id !== "string" || !id) return id ?? null;
  const engine = legacyDefaultEngine(id);
  if (!engine) return id;
  if (engine === RETIRED_CLI_ENGINE_ID || isRetiredCliModelId(id)) return null;
  for (const m of catalogModels(catalog)) {
    if (!m || typeof m !== "object") continue;
    const mEngine = String(m.engine || "");
    if (mEngine !== engine) continue;
    const modelName = String(m.modelName || "").trim();
    if (!m.isDefault || !modelName || modelName === "default") continue;
    if (typeof m.id === "string" && m.id.startsWith("cli:") && !isLegacyDefaultModelId(m.id)) return m.id;
    return `cli:${engine}:${modelName}`;
  }
  for (const m of CLI_DEFAULT_MODELS_MAP?.[engine] || []) {
    const modelName = String(m.modelName || "").trim();
    if (m.isDefault && modelName && modelName !== "default") return `cli:${engine}:${modelName}`;
  }
  const placeholder = String(CLI_ENGINES_META?.[engine]?.placeholderModel || "").trim();
  if (placeholder && placeholder !== "default") return `cli:${engine}:${placeholder}`;
  return null;
}

/** Canonicalize a list of model ids, dropping legacy ids with no real model; order-preserving dedupe. */
export function canonicalizeModelIdList(ids, catalog) {
  const out = [];
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = typeof raw === "string" ? raw.trim() : raw?.id ?? raw?.modelId ?? "";
    const canon = typeof id === "string" && id ? canonicalizeLegacyModelId(String(id).trim(), catalog) : null;
    if (canon && !out.includes(canon)) out.push(canon);
  }
  return out;
}

/** Canonicalize `{ [modelId]: value }` maps; values (e.g. profileId "default") are never touched.
 *  Explicit canonical keys always win over migrated legacy keys regardless of key order. */
export function canonicalizeModelIdMap(map, catalog) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  const explicit = [];
  const legacy = [];
  for (const [key, value] of Object.entries(map)) {
    if (isLegacyDefaultModelId(key)) legacy.push([key, value]);
    else explicit.push([key, value]);
  }
  const out = {};
  for (const [key, value] of legacy) {
    const canon = canonicalizeLegacyModelId(key, catalog);
    if (canon) out[canon] = value;
  }
  for (const [key, value] of explicit) {
    const canon = canonicalizeLegacyModelId(key, catalog);
    if (canon) out[canon] = value;
  }
  return out;
}

export const LEGACY_DEFAULT_WRITE_ERROR =
  "旧的 *-default 虚拟默认模型 ID 已废除，拒绝写入。请改用显式 canonical 模型 ID `cli:<engine>:<真实模型>`（例如 cli:codex:gpt-5-codex、cli:claude-code:claude-opus-4-6）；未知模型请先在面板完成模型发现/勾选后再写入。";

/** Throwing guard for every new-write path (queue, tiers keys, accounts keys, pricing, whitelist). */
export function assertNotLegacyDefaultModelId(id) {
  if (isLegacyDefaultModelId(splitSlot(id).id)) {
    throw Object.assign(new Error(`${LEGACY_DEFAULT_WRITE_ERROR} (rejected: ${id})`), { status: 400, code: "LEGACY_DEFAULT_MODEL_ID" });
  }
}

export function isValidModelRef(id, validIds) {
  return !isRetiredCliModelId(id) && !isLegacyDefaultModelId(id) && (validIds.has(id) || isDynamicModelId(id));
}

export function sanitizeCustomCliEngineList(raw) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (out.length >= MAX_CUSTOM_ENGINES) break;
    const result = sanitizeCustomCliEngine(item);
    if (!result.ok || seen.has(result.engine.id)) continue;
    seen.add(result.engine.id);
    out.push(result.engine);
  }
  return out;
}

export function channelAddress(providerId, baseUrl) {
  const provider = (providerId || "").trim().toLowerCase() || "custom";
  let url = (baseUrl || "").trim().replace(/\/+$/, "");
  try {
    url = new URL(url).href.replace(/\/+$/, "");
  } catch {}
  return { providerId: provider, baseUrl: url };
}

export function channelName(providerId, baseUrl) {
  const preset = API_PROVIDERS.find((p) => p.id === providerId && p.id !== "custom");
  if (preset) return preset.nameEn;
  try {
    return new URL(baseUrl).hostname || providerId;
  } catch {
    return providerId;
  }
}

export function cleanModelNames(names = []) {
  return [...new Set(names.map((name) => String(name || "").trim()).filter(Boolean))];
}

export function newModelId() {
  return `custom-${crypto.randomUUID()}`;
}
