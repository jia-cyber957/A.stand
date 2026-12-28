import { currentCodexAccountScope } from "../../engines/codex/quota.mjs";
import { redactDiagnostic } from "../diagnostic-redact.mjs";
import { canonicalizeLegacyModelId, isLegacyDefaultModelId } from "./model-refs.mjs";

/** Pool A #53: canonicalize only the modelId part; the accountScope (`engine::profileId`, incl. profileId "default") is never touched. Unmigratable legacy ids are returned unchanged here so persisted buckets are not silently lost at runtime (load-time migration drops them). */
export function canonicalCooldownModelId(modelId, catalog) {
  if (!isLegacyDefaultModelId(modelId)) return String(modelId ?? "");
  return canonicalizeLegacyModelId(modelId, catalog) || String(modelId);
}

export function turnDiagnostic(error) {
  return redactDiagnostic([error?.message || String(error), error?.diagnostic, error?.acpError?.message]
    .filter(Boolean).join(" "));
}

export {
  DEFAULT_COOLDOWN_MS, classifyChannelFailure, cooldownDeadline, failureText,
  isAccountStop, isQuotaDepletion, isRateLimit, parseResetFromText, realResetMs,
} from "../error-classify.mjs";

// ── Cooldown persistence ─────────────────────────────────────────────────────
/**
 * Cooldown entries are bucketed per account scope so two accounts of the same model can cool down
 * independently: a scoped entry is stored under `modelId::accountScope`, while a legacy entry
 * written before scoped buckets existed keeps its plain `modelId` key and stays readable.
 */
export const COOLDOWN_SCOPE_SEPARATOR = "::";

export function cooldownKey(modelId, accountScope) {
  const id = canonicalCooldownModelId(String(modelId ?? ""));
  const scope = String(accountScope ?? "").trim();
  return scope ? `${id}${COOLDOWN_SCOPE_SEPARATOR}${scope}` : id;
}

export function isHardWallReason(reason) {
  return ["quota_depleted", "account_auth_failed", "balance_depleted",
    "weekly_quota_exhausted", "5h_quota_exhausted"].includes(reason);
}

export function rememberAccountRotation(store, modelId, engine, profileId, expected) {
  modelId = canonicalCooldownModelId(modelId, store.settings?.models);
  const accountRotation = store.cooldowns.accountRotation ?? {};
  if (accountRotation[modelId] !== expected || expected?.profileId === profileId) return;
  store.saveCooldowns({ ...store.cooldowns, accountRotation: { ...accountRotation, [modelId]: { engine, profileId } } });
}

function withoutAccountRotation(cooldowns, modelId) {
  if (!Object.hasOwn(cooldowns.accountRotation ?? {}, modelId)) return cooldowns;
  const accountRotation = { ...cooldowns.accountRotation };
  delete accountRotation[modelId];
  return { ...cooldowns, accountRotation };
}

function entryAt(store, key) {
  const entry = store.cooldowns.items?.[key];
  return entry && typeof entry === "object" ? entry : null;
}

export function setCooldown(store, modelId, {
  untilMs, reason, manualOnly = false, accountScope, diagnostic, failStreak,
} = {}) {
  modelId = canonicalCooldownModelId(modelId, store.settings?.models);
  const tailSeq = store.cooldowns.tailSeq + 1;
  const cleanDiagnostic = diagnostic == null || diagnostic === "" ? "" : redactDiagnostic(diagnostic);
  const entry = {
    modelId,
    untilMs: untilMs ?? null,
    untilIso: untilMs == null ? null : new Date(untilMs).toISOString(),
    tailSeq,
    reason: reason || "rate_limit_reached",
    manualOnly: Boolean(manualOnly),
    ...(accountScope && { accountScope }),
    // Pool A #38 contract: only the redacted, length-capped diagnostic is ever persisted.
    ...(cleanDiagnostic && { diagnostic: cleanDiagnostic }),
    ...(Number.isSafeInteger(failStreak) && failStreak > 0 && { failStreak }),
    updatedAt: new Date().toISOString(),
  };
  const key = cooldownKey(modelId, accountScope);
  store.saveCooldowns({ ...store.cooldowns, tailSeq, items: { ...store.cooldowns.items, [key]: entry } });
  return entry;
}

/**
 * `exact` removes only the single bucket identified by `modelId` (+ optional `accountScope`).
 * The default removes every bucket of that model, which is what the panel's "clear cooldown"
 * action and the channel/model re-key cleanup expect.
 */
export function clearCooldown(store, modelId, { accountScope, exact = false } = {}) {
  const items = { ...store.cooldowns.items };
  const rawId = String(modelId ?? "");
  const id = canonicalCooldownModelId(rawId, store.settings?.models);
  const exactKeys = [...new Set([cooldownKey(id, accountScope), cooldownKey(rawId, accountScope)])];
  // Entries persisted before scoped buckets existed keep the plain key plus an accountScope.
  if (accountScope) {
    if (items[id]?.accountScope === accountScope) exactKeys.push(id);
    if (items[rawId]?.accountScope === accountScope) exactKeys.push(rawId);
  }
  const canonOf = (candidate) => canonicalCooldownModelId(String(candidate ?? ""), store.settings?.models);
  const keys = exact
    ? exactKeys
    : Object.keys(items).filter((key) => key === id || key === rawId ||
        canonOf(items[key]?.modelId) === id || canonOf(items[key]?.modelId) === rawId ||
        items[key]?.modelId === id || items[key]?.modelId === rawId);
  let removed = false;
  for (const key of keys) {
    if (!Object.hasOwn(items, key)) continue;
    delete items[key];
    removed = true;
  }
  const next = exact ? store.cooldowns : withoutAccountRotation(store.cooldowns, id);
  if (removed || next !== store.cooldowns) store.saveCooldowns({ ...next, items });
  if (!removed) return false;
  return true;
}

// Expired entries continue to block dispatch until recovery is confirmed or explicitly cleared.
function entryForModelVariant(store, rawId, canonId, accountScope) {
  for (const variant of [...new Set([canonId, rawId])]) {
    const hit = entryAt(store, cooldownKey(variant, accountScope));
    if (hit) return hit;
  }
  return null;
}

export function getActiveCooldown(store, modelId, { accountScope } = {}) {
  const rawId = String(modelId ?? "");
  const canonId = canonicalCooldownModelId(rawId, store.settings?.models);
  const scope = accountScope ?? currentCodexAccountScope();
  const scoped = entryForModelVariant(store, rawId, canonId, scope);
  if (scoped) return scoped;
  if (accountScope === undefined) {
    const model = store.getModelById?.(canonId) || store.getModelById?.(rawId);
    if (model?.engine && model.mode !== "api") {
      const defaultProfile = entryForModelVariant(store, rawId, canonId, `${model.engine}::default`);
      if (defaultProfile) return defaultProfile;
    }
  }
  // Legacy single-bucket entry: unscoped ones apply to every scope, scoped ones only to their own.
  for (const variant of [...new Set([canonId, rawId])]) {
    const legacy = entryAt(store, variant);
    if (legacy && (!legacy.accountScope || legacy.accountScope === scope)) return legacy;
  }
  return null;
}

export function isAutoExpiredCooldown(entry, now = Date.now()) {
  return entry && !entry.manualOnly && Number.isFinite(entry.untilMs) && entry.untilMs <= now &&
    ["quota_depleted", "balance_depleted", "weekly_quota_exhausted", "5h_quota_exhausted", "circuit_open"].includes(entry.reason);
}

export function dispatchCooldown(store, modelId, scope) {
  const entry = store.getActiveCooldown(modelId, scope);
  return isAutoExpiredCooldown(entry) ? null : entry;
}

/**
 * Pool A #38/#41 contract. `kind` is derived from the persisted `reason` (which stays the source of
 * truth for rotation logic); the UI and MCP never infer it from free text.
 */
export const COOLDOWN_KINDS = Object.freeze(["quota", "auth", "billing", "circuit", "rate_limit", "transient"]);

export function cooldownKind(reason) {
  switch (String(reason || "")) {
    case "quota_depleted":
    case "weekly_quota_exhausted":
    case "5h_quota_exhausted": return "quota";
    case "balance_depleted": return "billing";
    case "account_auth_failed": return "auth";
    case "circuit_open": return "circuit";
    case "rate_limit_reached": return "rate_limit";
    default: return "transient";
  }
}

/** `engine::profileId` account buckets expose their profile; Codex home-hash buckets do not. */
export function profileIdFromScope(accountScope) {
  const scope = String(accountScope || "");
  const at = scope.indexOf(COOLDOWN_SCOPE_SEPARATOR);
  return at > 0 ? scope.slice(at + COOLDOWN_SCOPE_SEPARATOR.length) || "default" : null;
}

/**
 * Every persisted bucket, one row per account. Unlike `getAllActiveCooldowns` (legacy, model-keyed,
 * resolved against the current Codex scope) this never hides another account's bucket.
 */
export function listAccountCooldowns(store) {
  const rows = [];
  for (const [key, entry] of Object.entries(store.cooldowns.items ?? {})) {
    const modelId = entry?.modelId;
    if (typeof modelId !== "string" || !modelId) continue;
    const accountScope = typeof entry.accountScope === "string" ? entry.accountScope : "";
    rows.push({
      key,
      modelId,
      accountScope,
      profileId: profileIdFromScope(accountScope),
      reason: entry.reason || "rate_limit_reached",
      kind: cooldownKind(entry.reason),
      manualOnly: Boolean(entry.manualOnly),
      untilMs: Number.isFinite(entry.untilMs) ? entry.untilMs : null,
      ...(entry.failStreak && { failStreak: entry.failStreak }),
      ...(entry.diagnostic && { diagnostic: redactDiagnostic(entry.diagnostic) }),
      updatedAt: entry.updatedAt || null,
    });
  }
  return rows.sort((a, b) => a.modelId.localeCompare(b.modelId) || a.accountScope.localeCompare(b.accountScope));
}

/**
 * Pool A #41 one-click release. `accountScope` (or `profileId` for `engine::profile` buckets) clears
 * exactly one account; omitting both clears the whole model slot. An unknown account is a business
 * error and never falls back to clearing every bucket of the model.
 */
export function clearAccountCooldown(store, modelId, { accountScope, profileId } = {}) {
  const id = String(modelId ?? "");
  if (!id) return { ok: false, error: "modelId_required" };
  const rows = listAccountCooldowns(store).filter((row) => row.modelId === id);
  if (accountScope === undefined && profileId === undefined) {
    return { ok: true, cleared: clearCooldown(store, id) ? rows.length : 0, scope: "slot" };
  }
  const target = rows.find((row) => accountScope !== undefined
    ? row.accountScope === String(accountScope)
    : row.profileId === String(profileId));
  if (!target) return { ok: false, error: "cooldown_account_not_found" };
  const items = { ...store.cooldowns.items };
  delete items[target.key];
  store.saveCooldowns({ ...withoutAccountRotation(store.cooldowns, id), items });
  return { ok: true, cleared: 1, scope: "account", accountScope: target.accountScope };
}

export function getAllActiveCooldowns(store) {
  const active = {};
  for (const entry of Object.values(store.cooldowns.items ?? {})) {
    const modelId = entry?.modelId;
    if (typeof modelId !== "string" || !modelId) continue;
    const visible = getActiveCooldown(store, modelId);
    if (visible) active[modelId] = visible;
  }
  return active;
}
