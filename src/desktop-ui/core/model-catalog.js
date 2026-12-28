import { splitSlot } from "../../core/queue-key.mjs";
import { mayUseChannel, MOUNTS, mountId } from "../../core/store/routing-policy.mjs";
import { isEn } from "./translations.js";
import { hasUsableCliAccount } from "./cli-availability.js";
import { state } from "./ui-state.js";

export const ENGINE_ORDER = ["codex", "deepseek-harness", "doubao", "minimax", "qoder-cn", "qoder", "codebuddy", "opencode", "junie", "kiro", "codearts", "claude-code"];

const ENGINE_FALLBACK_LABELS = {
  codex: { zh: "OpenAI · Codex CLI", en: "OpenAI · Codex CLI", tag: "Codex" },
  "claude-code": { zh: "Anthropic · Claude Code", en: "Anthropic · Claude Code", tag: "Claude" },
  "deepseek-harness": { zh: "DeepSeek Harness (dsh)", en: "DeepSeek Harness (dsh)", tag: "DSH" },
};

export function shortEngineLabel(eid) {
  const map = {
    codex: "Codex",
    "deepseek-harness": "DeepSeek (dsh)",
    "claude-code": "Claude Code",
    opencode: "OpenCode",
    doubao: isEn() ? "Doubao CLI" : "豆包 CLI",
    minimax: "MiniMax",
    "qoder-cn": "Qoder",
    qoder: isEn() ? "Qoder Global" : "Qoder 国际版",
  };
  return map[eid] || engineLabel(eid);
}

export function engineLabel(eid) {
  const meta = state?.cliEnginesMeta?.[eid];
  if (meta) return isEn() ? meta.labelEn || meta.labelZh || eid : meta.labelZh || meta.labelEn || eid;
  const fb = ENGINE_FALLBACK_LABELS[eid];
  return fb ? (isEn() ? fb.en : fb.zh) : eid;
}

export function engineTag(eid) {
  const meta = state?.cliEnginesMeta?.[eid];
  if (meta?.shortTag) return meta.shortTag;
  return ENGINE_FALLBACK_LABELS[eid]?.tag || String(eid || "").slice(0, 4).toUpperCase();
}

export function modelCatalog() {
  const out = [];
  const seen = new Set();
  const add = (model) => {
    if (!model || !model.id || seen.has(model.id)) return;
    // Pool A #53: legacy virtual-default ids never enter the catalog.
    if (model.id === "cli-codex-default" || model.id === "cli-claude-default" ||
        model.id === "cli-agy-default" || /^cli:[^:]+:default$/.test(model.id)) return;
    seen.add(model.id);
    out.push(model);
  };

  const settings = state?.settings || {};
  const engines = state?.engines || {};

  const codexModels = Array.isArray(state?.codexModels) ? state.codexModels : [];
  if (codexModels.length) {
    for (const m of codexModels) {
      add({
        id: m.id,
        name: m.displayName || m.modelName || m.id,
        engine: "codex",
        mode: "cli",
        modelName: m.modelName || "",
        isDefault: Boolean(m.isDefault),
        // Keep the account/channel identity: ordinary CLI models are not all "the default account".
        profileId: m.profileId || "",
        accountLabel: m.accountLabel || "",
        channelId: m.channelId || "",
        channelName: m.channelName || "",
      });
    }
  }
  // Pool A #53: no fabricated Codex default entry. When discovery has not run yet,
  // the canonical Codex model arrives via settings.models below; absent that, the
  // engine simply shows as not-yet-selected instead of a fake default slot.

  for (const m of settings.models || []) {
    if (m.mode !== "cli") continue;
    add({
      id: m.id,
      name: m.name || m.modelName || m.id,
      engine: m.engine || "",
      mode: "cli",
      modelName: m.modelName || "",
      builtin: Boolean(m.builtin),
      profileId: m.profileId || m.accountProfileId || "",
      accountLabel: m.accountLabel || "",
      channelId: m.channelId || "",
      channelName: m.channelName || "",
    });
  }

  const cliSub = state?.cliSubModels || {};
  for (const eid of Object.keys(cliSub)) {
    if (eid === "codex") continue;
    for (const m of cliSub[eid] || []) {
      add({
        id: m.id,
        name: (!isEn() && m.displayNameZh) || m.displayName || m.modelName || m.id,
        engine: m.engine || eid,
        mode: "cli",
        modelName: m.modelName || "",
        isDefault: Boolean(m.isDefault),
        profileId: m.profileId || "",
        accountLabel: m.accountLabel || "",
        channelId: m.channelId || "",
        channelName: m.channelName || "",
      });
    }
  }

  // Pool A #53: extensible CLIs contribute only real discovered models (cliSubModels
  // above). An engine with no discovered model gets NO fabricated default entry —
  // the providers/roles surfaces label it 尚未选择模型 (see cli-detail/models.js).

  for (const m of state?.dshModels || []) {
    const isAcct = m.authType === "account" || m.providerId === "deepseek-account";
    add({
      id: m.id,
      name: m.displayName || m.name || m.modelName || m.id,
      engine: "deepseek-harness",
      mode: "api",
      modelName: m.modelName || "",
      providerId: m.providerId || "dsh",
      channelId: m.channelId || "",
      channelName: isAcct ? (isEn() ? "DeepSeek Account" : "DeepSeek 官方账号") : m.channelName || "",
      authType: m.authType || "",
      source: "dsh",
    });
  }

  for (const channel of settings.channels || []) {
    for (const m of channel.models || []) {
      if (mayUseChannel(channel)) {
        for (const engine of MOUNTS) {
          if (!engines[engine]?.installed) continue;
          add({ id: mountId(engine,m.id), name:m.modelName, engine, mode:"api", source:"mounted",
            channelName:channel.name, modelName:m.modelName, channelId:channel.id, mounted:true, sourceModelId:m.id });
        }
      }
      add({
        id: m.id,
        name: m.name || m.modelName || m.id,
        engine: "deepseek-harness",
        mode: "api",
        modelName: m.modelName || m.name || "",
        providerId: channel.providerId || "",
        channelId: channel.id,
        channelName: channel.name || "",
        source: channel.source || "custom",
      });
    }
  }

  for (const m of settings.models || []) {
    if (m.mode === "cli") continue;
    add({
      id: m.id,
      name: m.name || m.modelName || m.id,
      engine: m.engine || "deepseek-harness",
      mode: "api",
      modelName: m.modelName || "",
      providerId: m.providerId || "",
      source: m.source || "custom",
    });
  }

  return out;
}

export function modelById(id) {
  id=splitSlot(id).id;
  if (!id) return null;
  const catalog = modelCatalog();
  const hit = catalog.find((m) => m.id === id);
  if (hit) return hit;
  // Pool A #53 read-compat for display only: legacy ids resolve to their canonical model.
  const legacyCanon = { "cli-codex-default": "cli:codex:gpt-5-codex", "cli-claude-default": "cli:claude-code:claude-opus-4-6" }[id];
  if (legacyCanon) {
    const hit2 = catalog.find((m) => m.id === legacyCanon);
    if (hit2) return hit2;
    const parts = legacyCanon.slice(4).split(":");
    return { id: legacyCanon, name: parts.slice(1).join(":"), engine: parts[0], mode: "cli" };
  }
  if (String(id).startsWith("cli:")) {
    const rest = String(id).slice(4);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      return { id, name: rest.slice(sep + 1), engine: rest.slice(0, sep), mode: "cli" };
    }
  }
  if (String(id).startsWith("dsh:")) {
    const rest = String(id).slice(4);
    const sep = rest.indexOf(":");
    return {
      id,
      name: sep > 0 ? rest.slice(sep + 1) : rest,
      engine: "deepseek-harness",
      mode: "api",
    };
  }
  return { id, name: id, engine: "", mode: "api" };
}

export function modelReady(model) {
  if (!model) return false;
  if (!model.engine) return true;
  if (model.mounted) return Boolean(state?.engines?.[model.engine]?.installed);
  if (model.mode === "api" && model.authType !== "account") return true;
  return hasUsableCliAccount(state, model.engine, model.profileId);
}

export function apiModels() {
  return modelCatalog().filter((m) => m.mode === "api" && !m.mounted);
}

export function roleQueue(role) {
  const cfg = state?.settings?.roles?.[role];
  if (!cfg) return [];
  const queue = Array.isArray(cfg.queue) ? cfg.queue.filter(Boolean) : [];
  if (queue.length) return [...new Set(queue)];
  return cfg.modelId ? [cfg.modelId] : [];
}

export function cooldowns() {
  return state?.cooldowns || {};
}

/** `""` and `"default"` both name the main slot of a CLI account list. */
export function sameAccountSlot(a, b) {
  const norm = (value) => String(value || "").trim() || "default";
  return norm(a) === norm(b);
}

/**
 * #29 — the CLI account a queue entry is pinned to (`roles.{role}.queueAccounts`).
 *
 * Returns "" for the main slot, which is also the answer for every legacy config that has no
 * `queueAccounts` field at all: an unpinned entry keeps running on the account rotation as before.
 */
export function queueAccountPin(role, modelId) {
  const pins = state?.settings?.roles?.[role]?.queueAccounts;
  return splitSlot(modelId).billing || String(pins?.[modelId] || "").trim();
}
