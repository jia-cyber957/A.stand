/**
 * #41 — 异常 / 主切备 / 熔断 三处页面共用的冷却展示口径（纯前端，只消费后端契约）。
 *
 * 数据源：`/api/state` 的 `accountCooldowns` 数组，每行
 * `{modelId, accountScope, profileId|null, reason, kind, manualOnly, untilMs|null, failStreak?, diagnostic?}`。
 * 状态判定只认 `kind` / `manualOnly`（+ `failStreak`），严禁解析自由文本 `reason`；
 * `diagnostic` 已由后端脱敏，显示层仍必须 `esc()`（调用方负责）。
 * 旧 `state.cooldowns`（按模型）仅在 `accountCooldowns` 缺失时合成单行兼容，绝不与新数组叠加重复显示。
 */

import { fmtCountdown } from "../../core/formatting.js";
import { accountSlotLabel } from "../../core/quota-widget.js";
import { t } from "../../core/translations.js";

export const HARD_COOLDOWN_KINDS = new Set(["auth"]);

function normalizeRow(row, modelId) {
  if (!row || typeof row !== "object") return null;
  const id = String(row.modelId || modelId || "");
  if (!id) return null;
  return {
    modelId: id,
    profileId: typeof row.profileId === "string" && row.profileId ? row.profileId : null,
    accountScope: typeof row.accountScope === "string" ? row.accountScope : "",
    kind: typeof row.kind === "string" ? row.kind : "",
    manualOnly: Boolean(row.manualOnly),
    untilMs: Number.isFinite(Number(row.untilMs)) && row.untilMs != null ? Number(row.untilMs) : null,
    failStreak: Number.isSafeInteger(row.failStreak) && row.failStreak > 0 ? row.failStreak : undefined,
    diagnostic: typeof row.diagnostic === "string" ? row.diagnostic : "",
  };
}

/** Every per-account cooldown row for one model (legacy `cooldowns` only when the new array is absent). */
export function accountCooldownRows(state, modelId) {
  const id = String(modelId || "");
  if (!id) return [];
  if (Array.isArray(state?.accountCooldowns)) {
    return state.accountCooldowns
      .filter((row) => row && String(row.modelId || "") === id)
      .map((row) => normalizeRow(row, id))
      .filter(Boolean);
  }
  const legacy = state?.cooldowns && typeof state.cooldowns === "object" ? state.cooldowns[id] : null;
  const row = normalizeRow(legacy, id);
  // 旧按模型条目是整槽语义（未分账号），合成行标记 slotWide：覆盖该模型全部账号。
  return row ? [{ ...row, slotWide: true }] : [];
}

/** All rows (any model) — used by the engine-level provider/modal surfaces. */
export function allAccountCooldownRows(state) {
  if (Array.isArray(state?.accountCooldowns)) {
    return state.accountCooldowns.map((row) => normalizeRow(row)).filter(Boolean);
  }
  const legacyMap = state?.cooldowns && typeof state.cooldowns === "object" ? state.cooldowns : {};
  return Object.entries(legacyMap)
    .map(([modelId, row]) => {
      const normalized = normalizeRow(row, modelId);
      return normalized ? { ...normalized, slotWide: true } : null;
    })
    .filter(Boolean);
}

/**
 * Model ids belonging to one engine, from the production `/api/state` shape:
 * there is no top-level `models` field — models live in `settings.models`
 * (engine-tagged) and `dshModels` (DeepSeek official-account slice only).
 */
/**
 * Custom API-channel models are merged into `settings.models` by the production
 * projection (`getPublicState` → `resolveChannelModel`) with the SAME engine id
 * `deepseek-harness`, `mode:"api"`, a `channelId` and `source:"custom"`. They are
 * the user's own key+baseUrl channels — never the official DeepSeek account — so
 * they must not mark the official account's circle, however the engine matches.
 * Official identity evidence is only `authType:"account"` / `providerId:"deepseek-account"`
 * (the same evidence the dashboard uses to build `dshModels`).
 */
function isCustomApiModel(m) {
  if (!m || typeof m !== "object") return false;
  if (m.channelId) return true;
  if (m.source === "custom") return true;
  if (m.mode === "api" && !(m.authType === "account" || m.providerId === "deepseek-account")) return true;
  return false;
}

function isOfficialDshModel(m) {
  return Boolean(m?.id && (m.authType === "account" || m.providerId === "deepseek-account"));
}

export function engineModelIds(state, engineId) {
  const eid = String(engineId || "");
  if (!eid) return new Set();
  const ids = new Set();
  const isDsh = eid === "deepseek-harness";
  for (const m of Array.isArray(state?.settings?.models) ? state.settings.models : []) {
    if (!m || !m.id || m.engine !== eid) continue;
    // Same engineId is NOT official-account evidence: custom API channels excluded above.
    if (isDsh && isCustomApiModel(m)) continue;
    ids.add(String(m.id));
  }
  if (isDsh) {
    // Official account models only, per the `dshModels` evidence.
    for (const m of Array.isArray(state?.dshModels) ? state.dshModels : []) {
      if (isOfficialDshModel(m)) ids.add(String(m.id));
    }
  }
  if (eid === "codex") {
    for (const m of Array.isArray(state?.codexModels) ? state.codexModels : []) {
      if (m?.id) ids.add(String(m.id));
    }
    ids.add("cli:codex:gpt-5-codex");
  }
  for (const m of Array.isArray(state?.cliSubModels?.[eid]) ? state.cliSubModels[eid] : []) {
    if (!m?.id) continue;
    if (isDsh && isCustomApiModel(m) && !isOfficialDshModel(m)) continue;
    ids.add(String(m.id));
  }
  return ids;
}

function rowProfileId(row) {
  return row?.profileId || "default";
}

export function rowMatchesProfile(row, profileId) {
  if (row?.slotWide) return true;
  const wanted = String(profileId || "default");
  // A null profileId is an UNIDENTIFIED bucket (legacy Codex home-path scope the host
  // could not resolve to exactly one account). The UI must never guess it onto the
  // main slot: it matches no account row and keeps only its slot-level entry.
  if (!row?.profileId) return false;
  return row.profileId === wanted;
}

/** Legacy/unidentified engine rows: present in the engine's models but attributed to no account. */
export function unidentifiedEngineRows(state, engineId, modelIds) {
  const ids = modelIds instanceof Set ? modelIds : engineModelIds(state, engineId);
  return allAccountCooldownRows(state).filter(
    (row) => ids.has(row.modelId) && !row.profileId && !row.slotWide,
  );
}

/** Cooldown rows of one engine account, across all of that engine's models. */
export function rowsForEngineAccount(state, engineId, profileId, modelIds) {
  const ids = modelIds instanceof Set ? modelIds : engineModelIds(state, engineId);
  return allAccountCooldownRows(state).filter(
    (row) => ids.has(row.modelId) && rowMatchesProfile(row, profileId),
  );
}

/** 熔断只认 kind / 连败计数，不解析 reason 文本。 */
export function isCircuitRow(row) {
  return row?.kind === "circuit" || (Number.isSafeInteger(row?.failStreak) && row.failStreak >= 3);
}

/** 硬墙（鉴权，人工排查）= 红；其余（额度 / 限流 / 偶发 / 熔断）= 虚线灰 + 黄点。 */
export function cooldownTone(row) {
  if (!row) return "";
  if (HARD_COOLDOWN_KINDS.has(row.kind)) return "hard";
  if (!row.kind && row.manualOnly) return "hard";
  return "warn";
}

export function rowsTone(rows) {
  return (rows || []).some((row) => cooldownTone(row) === "hard") ? "hard" : "warn";
}

export function kindLabel(row) {
  switch (row?.kind) {
    case "quota": return t("cdKindQuota");
    case "auth": return t("cdKindAuth");
    case "billing": return t("cdKindBilling");
    case "rate_limit": return t("cdKindRateLimit");
    case "circuit": return t("cdKindCircuit");
    case "transient": return t("cdKindTransient");
    default: return t("cdKindGeneric");
  }
}

/** 后缀：自动解锁倒计时优先，其次人工处理提示；无信息时为空（绝不臆造时长）。 */
export function rowSuffix(row) {
  const countdown = row?.untilMs ? fmtCountdown(row.untilMs) : "";
  if (countdown) return t("cdUnlocksAfter", countdown);
  if (row?.manualOnly) return t("cdManualFix");
  return "";
}

export function rowSummaryText(row, engineId = "") {
  // Unidentified legacy buckets are never labelled as the main account.
  const slot = !row?.profileId && !row?.slotWide
    ? t("cdUnknownAccount")
    : accountSlotLabel(engineId, rowProfileId(row)) || "主";
  const suffix = rowSuffix(row);
  return `${slot}：${kindLabel(row)}${suffix ? `（${suffix}）` : ""}`;
}

/**
 * 角色队列行的槽位级判定：只在「全部账号都在冷却」或「任一账号连败熔断」时显示子状态行。
 * `accountProfileIds` 由调用方按该引擎的账号列表给出（顺序即主→备顺位）；缺省时退回行内出现的账号。
 */
export function slotCooldownDisplay(state, modelId, engineId = "", accountProfileIds) {
  const rows = accountCooldownRows(state, modelId);
  if (!rows.length) return null;
  const known = [
    ...new Set(
      (Array.isArray(accountProfileIds) && accountProfileIds.length ? accountProfileIds : [])
        .map((id) => String(id || "default"))
        // Unidentified rows (null profileId, not slot-wide) belong to no known account.
        .concat(rows.filter((row) => row.profileId || row.slotWide).map(rowProfileId)),
    ),
  ];
  const allCooled = known.length > 0 && known.every((pid) => rows.some((row) => rowMatchesProfile(row, pid)));
  const circuit = rows.some(isCircuitRow);
  const countdown = rows.map((row) => (row.untilMs ? fmtCountdown(row.untilMs) : "")).find(Boolean) || "";
  return {
    show: Boolean(allCooled || circuit),
    allCooled,
    circuit,
    tone: rowsTone(rows),
    rows,
    knownProfiles: known,
    rightLabel: circuit
      ? `${t("cdKindCircuit")}${countdown ? ` · ${countdown}` : ""}`
      : t("cdAllAccountsDown"),
    segments: rows.map((row) => rowSummaryText(row, engineId)),
  };
}

/**
 * 接力备号绿点只认「已经发生的同模型实际接力」，绝不预测：
 *  - 持久 `accountRotation`（#38，dashboard 只投影安全、当前有效账号映射），或
 *  - 活跃任务的 `rotation.toProfileId`。
 * 「主号健康、仅备1冷却」没有接力证据 ⇒ 无绿点（不会顺延预测备2）；
 * 已冷却的备号本身也不亮绿。`accounts` 为调用方已算好顺位 / 登录态的列表。
 */
export function relayProfileIds(state, engineId, modelIds) {
  const ids = modelIds instanceof Set ? modelIds : null;
  const eid = String(engineId || "");
  const out = new Set();
  const rotations = state?.accountRotations && typeof state.accountRotations === "object"
    ? state.accountRotations : null;
  if (rotations) {
    for (const [modelId, entry] of Object.entries(rotations)) {
      if (ids && !ids.has(modelId)) continue;
      if (!entry?.profileId || typeof entry.profileId !== "string") continue;
      if (entry.engine && eid && entry.engine !== eid) continue;
      out.add(entry.profileId);
    }
  }
  for (const job of Array.isArray(state?.activeJobs) ? state.activeJobs : []) {
    const to = job?.rotation?.toProfileId;
    if (!to || typeof to !== "string") continue;
    if (job.engine && eid && job.engine !== eid) continue;
    if (ids && job.modelId && !ids.has(String(job.modelId))) continue;
    out.add(to);
  }
  return out;
}

export function relayAccountIndexes(state, engineId, accounts, modelIds) {
  const list = Array.isArray(accounts) ? accounts : [];
  const relayProfiles = relayProfileIds(state, engineId, modelIds);
  const out = new Set();
  if (!relayProfiles.size) return out;
  for (let i = 1; i < list.length; i += 1) {
    const account = list[i];
    const pid = account?.profileId || "default";
    if (!relayProfiles.has(pid)) continue;
    if (account?.enabled === false || account?.loggedIn !== true) continue;
    if (rowsForEngineAccount(state, engineId, pid, modelIds).length > 0) continue;
    out.add(i);
  }
  return out;
}
