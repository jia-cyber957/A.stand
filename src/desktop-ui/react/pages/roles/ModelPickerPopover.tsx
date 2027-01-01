import { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { QuotaWidget } from "../../components/QuotaWidget";
import { t } from "../../../core/translations.js";
import { refreshQuotas } from "../../store";
import {
  state, ui, saveSettings, bilingual, shortEngineLabel, ENGINE_ORDER, engineLabel, modelById,
  modelCatalog, modelReady, queueAccountPin, roleQueue, billParts, billSlot, splitSlot, slotKey,
  mayUseChannel, usableCliSlots, accountQuotaItem, accountGroupLabel,
} from "./role-headless";

export interface PickerRequest {
  role: string; // "oracle" | "hephaestus" | "fallback"
  index: number;
  tier?: string;
  currentKey?: string;
  revision?: number;
}

interface Props {
  request: PickerRequest;
  onClose: () => void;
  defaultConcurrency: number;
}

interface CatalogModel {
  id: string;
  name: string;
  engine: string;
  mode?: string;
  modelName?: string;
  channelId?: string;
  channelName?: string;
  mounted?: boolean;
  profileId?: string;
  [key: string]: unknown;
}

interface AccountGroup {
  key: string;
  label: string;
  snapshot: Record<string, unknown>;
  items: CatalogModel[];
  accountId: string;
}

export function ModelPickerPopover({ request, onClose, defaultConcurrency }: Props) {
  const [search, setSearch] = useState("");
  const [activeEngine, setActiveEngine] = useState<string>(() => modelById(request.currentKey || "")?.engine || "");
  const [savingKey, setSavingKey] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

  const backup = request.role === "fallback";
  const query = search.trim().toLowerCase();
  const channels = state?.settings?.channels || [];
  const engines: Record<string, any> = backup ? {} : (state?.engines || {});

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    el.classList.remove("flip-up");
    const rect = el.getBoundingClientRect();
    if (rect.bottom > (window.innerHeight || 768) - 8) el.classList.add("flip-up");
  });

  const channelCatalog: CatalogModel[] = channels
    .filter(mayUseChannel)
    .flatMap((ch: any) => (ch.models || []).map((m: any) => ({
      ...m,
      id: m.id,
      engine: ch.id,
      channelId: ch.id,
      channelName: ch.name,
      name: m.modelName || m.name || m.id,
      mode: "api",
    })));

  const rawCatalog: CatalogModel[] = backup
    ? channelCatalog
    : modelCatalog().filter((m: CatalogModel) => {
        if (m.mounted) return true;
        if (m.channelId && channels.some((ch: any) => ch.id === m.channelId && ch.enabled === false)) return false;
        if (!modelReady(m)) return false;
        const wl = state?.cliModelWhitelist?.[m.engine];
        return m.mode === "api" || !Array.isArray(wl) || wl.includes(m.id) || wl.includes(m.modelName);
      });

  const filtered = rawCatalog.filter((m) => {
    if (!query) return true;
    return [m.name, m.modelName, m.id, m.channelName, engineLabel(m.engine)]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(query));
  });

  const groups = new Map<string, CatalogModel[]>();
  for (const model of filtered) {
    const key = model.engine || "deepseek-harness";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(model);
  }

  const allIds = backup
    ? [...groups.keys()]
    : [
        ...ENGINE_ORDER.filter((id) => id in engines || groups.has(id)),
        ...Object.keys(engines).filter((id) => !ENGINE_ORDER.includes(id)),
        ...[...groups.keys()].filter((id) => !ENGINE_ORDER.includes(id) && !(id in engines)),
      ];
  const leftEngines = [...new Set(allIds)].filter(
    (eid) => (groups.get(eid)?.length || 0) > 0 && (!engines[eid] || engines[eid].installed !== false),
  );
  const effectiveEngine = leftEngines.includes(activeEngine) ? activeEngine : leftEngines[0] || "";

  const roleQueueList: string[] = backup ? [] : roleQueue(request.role);

  const accountGroupsForEngine = (items: CatalogModel[]): AccountGroup[] => {
    const out: AccountGroup[] = [];
    const channelItems = items.filter((m) => m.mounted || Boolean(m.channelId));
    const localModels = items.filter((m) => !m.mounted && !m.channelId);

    if (channelItems.length) {
      const byCh = new Map<string, CatalogModel[]>();
      for (const m of channelItems) {
        const cid = m.channelId || m.engine;
        if (!byCh.has(cid)) byCh.set(cid, []);
        byCh.get(cid)!.push(m);
      }
      for (const [cid, ms] of byCh) {
        const label = query && !backup
          ? `${shortEngineLabel(ms[0].engine)} · ${ms[0].channelName || cid}`
          : (ms[0].channelName || (backup ? eidName(cid, channels) : cid));
        const baseQuota = accountQuotaItem("deepseek-harness", cid);
        const snapshot = baseQuota
          ? { ...baseQuota, channelId: baseQuota.channelId || cid }
          : { windows: [], displayMode: "none", engineId: "deepseek-harness", profileId: cid, channelId: cid };
        out.push({ key: `ch:${cid}:${label}`, label: label || cid, snapshot, items: ms, accountId: "" });
      }
    }

    if (localModels.length) {
      const eid = localModels[0].engine || "deepseek-harness";
      const profiles = Array.isArray(state?.cliAccountProfiles?.[eid]) ? usableCliSlots(state, eid) : [];
      if (!profiles.length) {
        const label = query ? `${engineLabel(eid)} · ${accountGroupLabel(eid, "default")}` : accountGroupLabel(eid, "default");
        const snapshot = accountQuotaItem(eid, "default") || { windows: [], displayMode: "none", engineId: eid, profileId: "default" };
        out.push({ key: `acc:${eid}:default`, label, snapshot, items: localModels, accountId: "default" });
      } else {
        for (const profile of profiles) {
          const id = profile.id || "default";
          const models = localModels.filter((m) => !m.profileId || m.profileId === id);
          if (!models.length) continue;
          const zones = (ui.quotaItems || []).filter((row: any) => row.engineId === eid && !row.channelId && row.profileId === id && row.mcodeRegion);
          const regions = [...new Set(zones.map((q: any) => q.mcodeRegion))];
          const baseLabel = (query ? `${engineLabel(eid)} · ` : "") + accountGroupLabel(eid, id, profile);
          for (const z of (regions.length ? regions : [""]) as string[]) {
            const bill = billSlot(id, z);
            const suffix = z === "en" ? " · Global" : z === "cn" ? " · CN" : "";
            const quota = accountQuotaItem(eid, bill) || { windows: [], displayMode: "none", engineId: eid, profileId: bill };
            out.push({ key: `acc:${eid}:${bill}`, label: baseLabel + suffix, snapshot: quota, items: models, accountId: bill });
          }
        }
      }
    }
    return out;
  };

  const isPicked = (m: CatalogModel, accountId: string): boolean => {
    if (backup) return (request.currentKey || state?.settings?.apiFallbacks?.[request.tier || ""]) === m.id;
    const parts = billParts(accountId);
    return roleQueueList.some((q) => {
      if (splitSlot(q).id !== m.id) return false;
      if (!accountId) return true;
      const pin = queueAccountPin(request.role, q);
      const qp = billParts(pin || parts.profile);
      return qp.profile === parts.profile;
    });
  };

  const handlePick = async (m: CatalogModel, accountId: string) => {
    if (savingKey) return;
    if (backup) {
      const tier = request.tier;
      if (!tier) return;
      setSavingKey(m.id);
      onClose();
      try {
        await saveSettings({ apiFallbacks: { [tier]: m.id }, expectedStrategyRevision: request.revision ?? state?.settings?.strategyRevision });
      } finally {
        setSavingKey("");
      }
      return;
    }

    const role = request.role;
    const parts = billParts(accountId);
    const profile = accountId ? parts.profile : "";
    const region = accountId ? parts.region || "" : "";
    const cfg = state?.settings?.roles?.[role] || {};

    if (request.index < roleQueueList.length) {
      setSavingKey(m.id);
      onClose();
      try {
        const next = roleQueueList.slice();
        const key = slotKey(m.id, profile, region);
        next.splice(request.index, 1, key);
        const accounts = { ...(cfg.queueAccounts || {}) };
        if (profile) accounts[key] = profile;
        await saveSettings({ roles: { [role]: { queue: next, queueAccounts: accounts, modelId: next[0] || "" } } });
        void refreshQuotas();
      } finally {
        setSavingKey("");
      }
      return;
    }

    setSavingKey(m.id);
    try {
      const key = slotKey(m.id, profile, region);
      const idx = roleQueueList.findIndex((q) => q === key);
      const accounts = { ...(cfg.queueAccounts || {}) };
      let next: string[];
      if (idx >= 0) {
        next = roleQueueList.filter((_, i) => i !== idx);
        delete accounts[roleQueueList[idx]];
      } else {
        next = [...roleQueueList, key];
        if (profile) accounts[key] = profile;
      }
      await saveSettings({ roles: { [role]: { queue: next, queueAccounts: accounts, modelId: next[0] || "" } } });
      void refreshQuotas();
    } finally {
      setSavingKey("");
    }
  };

  const groupHeader = (group: AccountGroup) => (
    <div className="picker-group-label picker-account-head">
      <QuotaWidget item={group.snapshot as any} variant="account" size={22} label={group.label} />
      <span className="truncate" style={{ minWidth: 0, flex: 1 }}>{group.label}</span>
      <span className="tag plain">{group.items.length}</span>
    </div>
  );

  const modelButton = (m: CatalogModel, group: AccountGroup) => {
    const picked = isPicked(m, group.accountId);
    return (
      <button
        key={`${group.key}:${m.id}`}
        type="button"
        className={`picker-item ${picked ? "selected" : ""}`}
        style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", minWidth: 0 }}
        data-picker-model={m.id}
        disabled={Boolean(savingKey)}
        onClick={(e) => { e.stopPropagation(); void handlePick(m, group.accountId); }}
        title={m.name}
      >
        <span className={`dot ${modelReady(m) || backup ? "ok" : "warn"}`} style={{ flex: "0 0 auto" }} />
        <span className="truncate" style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {m.name}
        </span>
        <span style={{ flex: "0 0 16px", display: "inline-flex", justifyContent: "flex-end" }}>
          {picked ? <Icon name="check" size={13} /> : null}
        </span>
      </button>
    );
  };

  const renderEngineGroups = (items: CatalogModel[]) =>
    accountGroupsForEngine(items).map((group) => (
      <div className="picker-group" key={group.key}>
        {groupHeader(group)}
        {group.items.map((m) => modelButton(m, group))}
      </div>
    ));

  const renderRight = () => {
    if (!filtered.length) {
      return <div className="empty-state" style={{ padding: 18 }}>{t("noSearchResult")}</div>;
    }
    if (query) {
      return (
        <div className="picker-list" style={{ maxHeight: 286 }}>
          {leftEngines.map((eid) => <div key={eid}>{renderEngineGroups(groups.get(eid) || [])}</div>)}
        </div>
      );
    }
    return (
      <div className="cascade-body">
        <div className="cascade-left">
          {leftEngines.map((eid) => {
            const count = (groups.get(eid) || []).length;
            const active = eid === effectiveEngine;
            const label = backup ? eidName(eid, channels) : shortEngineLabel(eid);
            return (
              <button
                key={eid}
                type="button"
                className={`cascade-engine-btn ${active ? "active" : ""}`}
                data-picker-engine={eid}
                onClick={(e) => { e.stopPropagation(); setActiveEngine(eid); }}
              >
                <span className="cascade-engine-ico">
                  {backup ? <Icon name="link" size={16} /> : <Icon engine={eid} size={16} />}
                </span>
                <span className="truncate" style={{ flex: 1, minWidth: 0, textAlign: "left" }}>{label}</span>
                <span className="tag plain nums" style={{ height: 17, fontSize: 10 }}>{count}</span>
              </button>
            );
          })}
        </div>
        <div className="cascade-right">
          {effectiveEngine ? renderEngineGroups(groups.get(effectiveEngine) || []) : null}
        </div>
      </div>
    );
  };

  const clearCurrentFallback = async () => {
    const tier = request.tier;
    if (!tier || !request.currentKey) return;
    onClose();
    await saveSettings({ apiFallbacks: { [tier]: "" }, expectedStrategyRevision: request.revision ?? state?.settings?.strategyRevision });
  };

  return (
    <div
      ref={rootRef}
      className="model-picker cascade-picker"
      data-model-picker={request.role}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="search-field" style={{ maxWidth: "none" }}>
        <Icon name="search" size={14} />
        <input
          className="input"
          type="search"
          autoComplete="off"
          placeholder={t("pickModelSearch")}
          aria-label={t("pickModelSearch")}
          data-picker-search="1"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {renderRight()}
      <div className="field-hint" style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", paddingTop: 2 }}>
        {backup ? (
          <>
            <span>{bilingual("单击模型即写入该档保底", "Click a model to set this tier")}</span>
            {request.currentKey ? (
              <button type="button" className="btn xs tier-clear" onClick={(e) => { e.stopPropagation(); void clearCurrentFallback(); }}>
                {bilingual("清除本档保底", "Clear fallback")}
              </button>
            ) : null}
          </>
        ) : (
          <>
            <span>{bilingual(`勾选即按默认并发 ${defaultConcurrency} 入队`, `Checked models enqueue at default concurrency ${defaultConcurrency}`)}</span>
            <span style={{ flexShrink: 0, color: "var(--ink-2)" }}>{bilingual("入队后点行内数字可单独改", "Click row number to override")}</span>
          </>
        )}
      </div>
    </div>
  );
}

function eidName(eid: string, channels: any[]): string {
  return channels.find((c: any) => c.id === eid)?.name || eid;
}
