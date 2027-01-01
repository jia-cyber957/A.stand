import { isEn } from "../../../core/translations.js";
import { state as legacyState } from "../../../core/ui-state.js";
import * as qsMod from "../../../core/quota-select.js";
import * as mcMod from "../../../core/model-catalog.js";
import { dedupeDiscoveredModels, modelPillLabels, ACTIVE_LOGIN_STATUSES } from "../../../modals/cli-detail/models.js";

const qs: any = qsMod;
const mc: any = mcMod;

export const L = (zh: string, en: string): string => (isEn() ? en : zh);
export { ACTIVE_LOGIN_STATUSES, dedupeDiscoveredModels, modelPillLabels };

export const accountQuotaItems = (eid: string, profileId: string): any[] => qs.accountQuotaItems(eid, profileId) || [];
export const accountQuotaItem = (eid: string, profileId: string): any => qs.accountQuotaItem(eid, profileId) || null;
export const accountQuotaText = (eid: string, profileId: string): string => qs.accountQuotaText(eid, profileId, L) || "";
export const engineLabel = (eid: string): string => mc.engineLabel(eid) || eid;

export function roleQueueOf(st: any, role: string): string[] {
  const cfg = st?.settings?.roles?.[role];
  if (!cfg) return [];
  const queue = Array.isArray(cfg.queue) ? cfg.queue.filter(Boolean) : [];
  if (queue.length) return [...new Set(queue)] as string[];
  return cfg.modelId ? [cfg.modelId] : [];
}

/** Read-only queue membership summary (Oracle / Hephaestus labels). */
export function queueMembershipLabels(st: any, eid: string): string[] {
  const modelIds = new Set<string>([
    ...(Array.isArray(st?.settings?.models) ? st.settings.models : []).filter((m: any) => m.engine === eid).map((m: any) => String(m.id)),
    ...(Array.isArray(st?.cliSubModels?.[eid]) ? st.cliSubModels[eid] : []).map((m: any) => String(m.id)),
  ]);
  const parts: string[] = [];
  for (const [role, zh, en] of [["oracle", "白泽", "Oracle"], ["hephaestus", "祝融", "Hephaestus"]] as const) {
    const q = roleQueueOf(st, role);
    if (q.some((id) => modelIds.has(id) || id.startsWith(`cli:${eid}:`))) parts.push(L(zh, en));
  }
  return parts;
}

/** Discovered model list for the CLI (mirrors models.js allDiscoveredModels). */
export function allDiscoveredModels(st: any, eid: string): any[] {
  const source = st || legacyState || {};
  if (eid === "deepseek-harness") {
    const fromDsh = (source.dshModels || []).filter((m: any) => m && (m.authType === "account" || m.providerId === "deepseek-account"));
    if (fromDsh.length) {
      return fromDsh.map((x: any) => ({
        id: x.id,
        modelName: x.modelName || x.name,
        displayName: x.displayName || x.name || x.modelName || x.id,
        displayNameZh: x.displayName || x.name || x.modelName || x.id,
      }));
    }
    const acctCh = (source.dshChannels || []).find((c: any) => c.authType === "account" || c.providerId === "deepseek-account");
    if (acctCh?.models?.length) {
      return acctCh.models.map((x: any) => ({
        id: x.id,
        modelName: x.modelName || x.name,
        displayName: x.name || x.modelName || x.id,
        displayNameZh: x.name || x.modelName || x.id,
      }));
    }
    return [];
  }
  const sub = (Array.isArray(source.cliSubModels?.[eid]) ? source.cliSubModels[eid] : [])
    .filter((m: any) => m?.id && !/^cli:[^:]+:default$/.test(m.id) && m.id !== "cli-codex-default" && m.id !== "cli-claude-default");
  const concrete = sub.filter((m: any) => m && !m.isDefault);
  if (concrete.length) return concrete;
  if (eid === "codex") {
    const cm = Array.isArray(source.codexModels) && source.codexModels.length
      ? source.codexModels
      : (source.models || []).filter((x: any) => x.engine === "codex");
    return cm.map((x: any) => ({
      id: x.id,
      modelName: x.modelName || x.name,
      displayName: x.displayName || x.name || x.modelName || x.id,
      displayNameZh: x.displayName || x.name || x.modelName || x.id,
    }));
  }
  return sub;
}

export function initialWhitelist(eid: string): Set<string> {
  const st = legacyState || {};
  const saved = st.cliModelWhitelist?.[eid];
  if (Array.isArray(saved)) return new Set(saved.map(String));
  return new Set(allDiscoveredModels(st, eid).map((m) => String(m.id)));
}
