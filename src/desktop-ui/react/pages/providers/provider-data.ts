import { isEn } from "../../../core/translations.js";
import { state as legacyState, ui } from "../../../core/ui-state.js";
import { api, applyPayload, refreshState } from "../../../core/ui-runtime.js";
import * as mcMod from "../../../core/model-catalog.js";
import * as qsMod from "../../../core/quota-select.js";
import * as peMod from "../../../core/provider-engines.js";
import * as qMod from "../../../core/queue-quota.js";
import * as seatsMod from "../../../pages/providers/provider-seats.js";
import * as qaMod from "../../../core/quota-authority.js";
import { hasQuotaReading } from "../../../../core/queue-key.mjs";

const mc: any = mcMod;
const qs: any = qsMod;
const pe: any = peMod;
const qa: any = qaMod;

export const L = (zh: string, en: string): string => (isEn() ? en : zh);
export const hasLiveQuotaReading = hasQuotaReading as (item: unknown) => boolean;
export const engineQuotaItems = (eid: string): any[] => qs.engineQuotaItems(eid) || [];
export const accountQuotaItems = (eid: string, profileId: string): any[] => qs.accountQuotaItems(eid, profileId) || [];
export const engineModelCount = (eid: string): number => Number(pe.engineModelCount(eid)) || 0;
export const providerAccounts = (eid: string): any[] => pe.providerAccounts(eid) || [];
export const providerHasUsableAccount = (eid: string): boolean => Boolean(pe.providerHasUsableAccount(eid));
export const engineLabel = (eid: string): string => mc.engineLabel(eid) || eid;
export const modelById = (id: string): any => mc.modelById(id);

const providerSeats = (seatsMod as any).createProviderSeats();

function roleQueueOf(appState: any, role: string): string[] {
  const cfg = appState?.settings?.roles?.[role];
  if (!cfg) return [];
  const queue = Array.isArray(cfg.queue) ? cfg.queue.filter(Boolean) : [];
  if (queue.length) return [...new Set(queue)] as string[];
  return cfg.modelId ? [cfg.modelId] : [];
}

export interface ProviderGroupsResult {
  displayedIds: string[];
  hiddenCount: number;
  channels: any[];
  queue: string[];
  signed: string[];
  signedWithQuota: string[];
  signedWithoutQuota: string[];
  signedOut: string[];
  queuedDshCount: (eid: string) => number;
}

/** Mirrors headless providers-view.js grouping with queue dedupe and stable quota seats. */
export function computeProviderGroups(appState: any): ProviderGroupsResult {
  const engines = appState?.engines || {};
  const allIds = Object.keys(engines);
  const engineOrder: string[] = mc.ENGINE_ORDER || [];
  const orderedIds = [
    ...engineOrder.filter((id) => id in engines),
    ...allIds.filter((id) => !engineOrder.includes(id)).sort(),
  ];
  const visibleEngineIds = orderedIds.filter((id) => Boolean(engines[id] && (engines[id].installed || engines[id].custom)));
  const displayedIds = visibleEngineIds.length ? visibleEngineIds : engineOrder.filter((id) => id in engines);
  const hiddenCount = Math.max(0, orderedIds.length - displayedIds.length);

  const customChannels = Array.isArray(appState?.settings?.channels) ? appState.settings.channels : [];
  const extraApiChannels = (Array.isArray(appState?.dshChannels) ? appState.dshChannels : []).filter(
    (c: any) => c.authType !== "account" && c.providerId !== "deepseek-account" && !customChannels.some((x: any) => x.id === c.id),
  );
  const channels = [
    ...customChannels.map((c: any) => ({ ...c, source: c.source || "custom" })),
    ...extraApiChannels,
  ];

  const queuedEngines = new Set<string>();
  const queuedDshModels = new Set<string>();
  const disabled = new Set<string>(channels.filter((c: any) => c.enabled === false).map((c: any) => String(c.id)));
  for (const role of ["oracle", "hephaestus"]) {
    for (const modelId of roleQueueOf(appState, role)) {
      const model = modelById(modelId);
      const nativeAccount = model?.authType === "account" || model?.providerId === "deepseek-account";
      if (!model?.engine || disabled.has(model.channelId)) continue;
      if (model.engine === "deepseek-harness" && model.channelId && !nativeAccount) {
        queuedDshModels.add(model.id);
      } else if (model.mode !== "cli" && !nativeAccount && !model.mounted) {
        continue;
      }
      queuedEngines.add(model.engine);
    }
  }

  const owners = qa.quotaAuthorities(appState);
  const hasLiveQuota = (eid: string) => engineQuotaItems(eid).some(hasLiveQuotaReading);
  const groups = providerSeats(displayedIds.map((id) => ({
    id,
    queued: queuedEngines.has(id),
    usable: providerHasUsableAccount(id) || (id === "deepseek-harness" && queuedDshModels.size > 0 && Boolean(engines[id]?.installed)),
    roster: qa.providerRoster(owners, id),
    quota: hasLiveQuota(id),
    models: engineModelCount(id) > 0,
  })), Array.isArray(ui.quotaItems));

  return {
    displayedIds,
    hiddenCount,
    channels,
    queue: groups.queue || [],
    signed: groups.signed || [],
    signedWithQuota: groups.signedWithQuota || [],
    signedWithoutQuota: groups.signedWithoutQuota || [],
    signedOut: groups.signedOut || [],
    queuedDshCount: (eid: string) => (eid === "deepseek-harness" ? queuedDshModels.size : 0),
  };
}

export function providerName(providerId: string): string {
  const provider = (legacyState?.providers || []).find((p: any) => p.id === providerId);
  if (!provider) return providerId || "API";
  return L(provider.nameZh || provider.nameEn, provider.nameEn || provider.nameZh);
}

export function modelCountLabel(count: number, probing: boolean): string {
  if (count > 0) return L(`${count} 个模型`, `${count} models`);
  return probing ? L("拉取模型中…", "Loading models…") : L("暂无模型", "No models");
}

export function positionLabel(index: number): string {
  return index === 0 ? L("主", "Main") : L(`备${index}`, `B${index}`);
}

export async function persistAccountOrder(eid: string, profileIds: string[]): Promise<void> {
  const res = await api(`/api/cli-profiles/${encodeURIComponent(eid)}/reorder`, {
    method: "PUT",
    body: { profileIds },
  });
  applyPayload(res);
  if (!res?.state) await refreshState({ silent: true });
}

export function providerTitleName(eid: string): string {
  const fn = (qMod as any).providerQuotaName;
  return fn ? fn(eid) : engineLabel(eid);
}
