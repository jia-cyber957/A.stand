import { useState } from "react";
import { QuotaWidget } from "../../components/QuotaWidget";
import { ConcurrencyPill } from "../../components/ConcurrencyControl";
import { engineIconSvg } from "../../../core/icons.js";
import { t } from "../../../core/translations.js";
import { ModelPickerPopover } from "./ModelPickerPopover";
import type { PickerRequest } from "./ModelPickerPopover";
import type { ConcTarget } from "./ConcurrencyPopover";
import {
  state, ui, runRoleAction, bilingual, modelById, roleQueue, splitSlot, billParts,
  accountQuotaItem, accountSlotLabel, modelUsesCliQuota, modelReady, engineLabel,
  slotCooldownDisplay, tierLabel, entryConcurrencyContext, entryConcurrencyValue,
  hasExpiringCredits, rowBilling, defaultEntryConcurrency,
} from "./role-headless";

interface QueueRowProps {
  role: string;
  queueKey: string;
  index: number;
  pickerOpen: boolean;
  pickerRequest: PickerRequest | null;
  onTogglePicker: (req: PickerRequest) => void;
  onClosePicker: () => void;
  concTarget: ConcTarget | null;
  onOpenConc: (target: ConcTarget | null) => void;
}

export function QueueRow({ role, queueKey, index, pickerOpen, pickerRequest, onTogglePicker, onClosePicker, concTarget, onOpenConc }: QueueRowProps) {
  const [diagOpen, setDiagOpen] = useState(false);
  const { model, effectiveProfile } = rowBilling(role, queueKey);
  const engineId = model?.engine || "";
  const cfg = state?.settings?.roles?.[role] || {};

  const accountProfileIds: string[] = (Array.isArray(state?.cliAccountProfiles?.[engineId]) ? state.cliAccountProfiles[engineId] : [])
    .filter((p: any) => p && p.enabled !== false)
    .map((p: any) => p.id || "default");
  const selectedFor = (id: string) => entryConcurrencyContext(role, id).selectedBillingId;
  const accounts: string[] = accountProfileIds.flatMap((id) => {
    const zones = (ui.quotaItems || []).filter((row: any) => row.engineId === engineId && row.profileId === id && row.mcodeRegion);
    return zones.length ? zones.map((row: any) => `${id}~${row.mcodeRegion}`) : [id];
  });
  const explicit = new Set(roleQueue(role).filter((id) => modelById(id)?.engine === engineId && !modelById(id)?.channelId).map(selectedFor));
  const selectedSlot = selectedFor(queueKey);
  const usable = model?.channelId ? [] : [selectedSlot, ...accounts.filter((id) => !explicit.has(id))];
  const slotCd = slotCooldownDisplay(state, splitSlot(queueKey).id, engineId, usable);
  const blocked = Boolean(slotCd?.show);
  const diagText = blocked ? slotCd.rows.map((r: any) => r.diagnostic).filter(Boolean).join("\n") : "";

  const tier = cfg.queueTiers?.[queueKey] || "T2";
  const ready = modelReady(model);
  const { profile, region } = billParts(effectiveProfile);
  const pinSlot = model?.channelId
    ? ""
    : `${accountSlotLabel(engineId, profile) || ""}${region === "cn" ? " · CN" : region === "en" ? " · Global" : ""}`;

  const quota = model?.channelId || modelUsesCliQuota(model)
    ? accountQuotaItem(engineId, effectiveProfile)
    : { windows: [], displayMode: "none", status: "unsupported", engineId, profileId: effectiveProfile };
  const quotaItem = (quota || { windows: [], displayMode: "none", engineId, profileId: effectiveProfile }) as any;

  const nowMs = Date.now();
  const isFreeModel = tier === "T4" || model?.free === true || model?.isFree === true;
  const expiringSoon = hasExpiringCredits(quotaItem, nowMs);

  const { key: canonicalKey, value: conc } = entryConcurrencyValue(role, queueKey);
  const modelName = model?.name || t("noModel");

  const cycleTier = () => {
    if (ui.tierSaving === `${role}:${queueKey}`) return;
    void runRoleAction("cycle-tier", { role, model: queueKey });
  };

  return (
    <div className={`queue-item-wrap ${blocked ? "role-cd-blocked" : ""}`} data-queue-row={queueKey} data-conc-canonical={canonicalKey}>
      <div className="queue-item">
        <span className="queue-quota" style={{ flex: "0 0 auto", display: "inline-flex" }}>
          <QuotaWidget
            item={quotaItem}
            variant="mark"
            size={22}
            label={model?.channelName || engineLabel(engineId || "api")}
            options={{ icon: engineIconSvg(engineId || "api", 14) }}
          />
        </span>
        <button
          type="button"
          className="queue-model"
          data-open-picker="row"
          data-picker-role={role}
          data-picker-index={index}
          aria-expanded={pickerOpen}
          title={t("pickModel")}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePicker({ role, index, currentKey: queueKey });
          }}
        >
          <span className="queue-model-name">{modelName}</span>
          <span className="queue-model-meta">
            {engineLabel(engineId || "")}
            {pinSlot && pinSlot !== "主" ? ` · ${pinSlot}` : ""}
            {model?.channelName ? ` · ${model.channelName}` : ""}
            {!ready ? ` · ${t("unready")}` : ""}
          </span>
        </button>
        {blocked ? (
          <span className="role-cd-right" style={{ flex: "0 0 auto" }}>
            <span className={`role-cd-dot ${slotCd.tone === "hard" ? "red" : "amber"}`} />
            <span>{slotCd.rightLabel}</span>
          </span>
        ) : null}
        {isFreeModel ? <span className="queue-sem-tag free">{bilingual("免费", "Free")}</span> : null}
        {expiringSoon ? <span className="queue-sem-tag expiring">{bilingual("快过期", "Expiring")}</span> : null}
        <ConcurrencyPill
          value={conc}
          onClick={(anchor) => {
            const next: ConcTarget = { canonicalKey, modelName, value: conc, anchor };
            const same = concTarget?.anchor === anchor && concTarget.canonicalKey === canonicalKey;
            onOpenConc(same ? null : next);
          }}
        />
        <button
          type="button"
          className={`queue-tier ${tier.toLowerCase()}`}
          title={`${tierLabel(tier)} · ${bilingual("点击切换梯队", "Click to cycle tiers")}`}
          aria-label={tierLabel(tier)}
          disabled={ui.tierSaving === `${role}:${queueKey}`}
          onClick={(e) => { e.stopPropagation(); cycleTier(); }}
        >
          {tierLabel(tier)}
        </button>
        <span className="queue-actions">
          <button
            type="button"
            className="chip-btn danger"
            data-remove-model="1"
            title={t("remove")}
            aria-label={t("remove")}
            onClick={(e) => { e.stopPropagation(); void runRoleAction("remove-model", { role, model: queueKey }); }}
          >
            ×
          </button>
        </span>
      </div>

      {blocked ? (
        <>
          <div className="role-cd-sub">
            <span className="role-cd-sub-left">
              <span className={`role-cd-dot ${slotCd.tone === "hard" ? "red" : "amber"}`} />
              <span className="truncate" title={slotCd.segments.join("；")}>{slotCd.segments.join("；")}</span>
            </span>
            <span className="role-cd-actions">
              {diagText ? (
                <button type="button" className="btn xs ghost" aria-expanded={diagOpen} onClick={() => setDiagOpen((v) => !v)}>
                  {diagOpen ? t("cdHideRaw") : t("cdRawError")}
                </button>
              ) : null}
              <button
                type="button"
                className="btn xs"
                data-clear-cooldown="1"
                title={t("cdClearOnce")}
                onClick={() => void runRoleAction("clear-cooldown", { model: splitSlot(queueKey).id })}
              >
                {bilingual("解除冷却", "Clear cooldown")}
              </button>
            </span>
          </div>
          {diagOpen && diagText ? <div className="role-cd-diag"><pre>{diagText}</pre></div> : null}
        </>
      ) : null}

      {pickerOpen && pickerRequest ? (
        <ModelPickerPopover request={pickerRequest} onClose={onClosePicker} defaultConcurrency={defaultEntryConcurrency()} />
      ) : null}
    </div>
  );
}
