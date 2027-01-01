import { engineIconSvg } from "../../../core/icons.js";
import { state as legacyState, ui } from "../../../core/ui-state.js";
import { isEn, t } from "../../../core/translations.js";
import * as cardsMod from "../../../pages/providers/provider-cards.js";
import { accountQuotaItems, engineModelCount, engineQuotaItems, hasLiveQuotaReading, L, modelCountLabel, positionLabel, providerAccounts, providerTitleName, engineLabel } from "./provider-data";
import { engineModelIds, kindLabel, relayAccountIndexes, rowSuffix, rowsForEngineAccount, rowsTone } from "../../../pages/roles/cooldown-display.js";
import { QuotaWidget } from "../../components/QuotaWidget";
import { useStoreSnapshot } from "../../store";

const quotaSourceBadgeText = (cardsMod as any).quotaSourceBadgeText as (items: any[]) => string;

function AccountWidgets({ eid, accounts, hasQuota, balanceNote }: { eid: string; accounts: any[]; hasQuota: boolean; balanceNote: string }) {
  useStoreSnapshot();
  const appState = legacyState || {};
  const modelIds = engineModelIds(appState, eid);
  const relayIdx: Set<number> = relayAccountIndexes(appState, eid, accounts, modelIds);
  const channelItems = engineQuotaItems(eid).filter((item) => item.channelId && hasLiveQuotaReading(item));

  const nodes = accounts.map((account, index) => {
    const position = positionLabel(index);
    const items = accountQuotaItems(eid, account.profileId).filter((item) => !item.channelId);
    const quota = items.find((item) => item.preferred && hasLiveQuotaReading(item)) || items.find(hasLiveQuotaReading) || items[0];
    const identity = ui.privacyMask ? "" : String(quota?.accountLabel || account.label || "").trim();
    let title = identity && identity !== position ? `${position} · ${identity}` : position;
    const rows = rowsForEngineAccount(appState, eid, account.profileId, modelIds);
    const tone = rows.length ? rowsTone(rows) : "";
    if (rows.length) {
      const suffix = rowSuffix(rows[0]);
      title += ` · ${kindLabel(rows[0])}${suffix ? ` · ${suffix}` : ""}${rows.length > 1 ? ` · +${rows.length - 1}` : ""}`;
    }
    const isRelay = relayIdx.has(index);
    if (isRelay) title += ` · ${t("cdRelayTooltip")}`;
    if ((!hasQuota || (channelItems.length > 0 && !hasLiveQuotaReading(quota))) && !tone && !isRelay) return null;
    const widgetItem = quota || { displayMode: "none", engineId: eid, profileId: account.profileId };
    const hasCustomTip = hasQuota;
    return (
      <span
        key={account.profileId}
        className={`pv-account acc-tone-wrap${tone ? ` acc-tone-${tone}` : ""}${isRelay ? " acc-tone-live" : ""}`}
        data-pv-drag={eid}
        data-pv-profile={account.profileId}
        data-pv-node={`account:${eid}:${account.profileId}`}
        title={hasCustomTip ? undefined : title}
        aria-label={title}
      >
        {hasQuota ? (
          <QuotaWidget
            item={widgetItem}
            variant="account"
            size={30}
            label={position}
            options={{ cardMode: true, items, tipHeader: title, balanceNote }}
          />
        ) : null}
        {tone ? <span className={`acc-dot ${tone === "hard" ? "red" : "amber"}`} aria-hidden="true" /> : null}
        {isRelay ? <span className="acc-dot live" aria-hidden="true" /> : null}
      </span>
    );
  });

  return (
    <>
      {nodes}
      {channelItems.map((item) => {
        const tipHeader = (!ui.privacyMask && item.accountLabel) || providerTitleName(eid);
        return (
          <span className="pv-account" key={`ch-${item.channelId}`} data-pv-node={`channel:${eid}:${item.channelId}`}>
            <QuotaWidget item={item} variant="account" size={30} options={{ cardMode: true, tipHeader, balanceNote }} />
          </span>
        );
      })}
    </>
  );
}

export function ProviderCard({ eid, usable, mountedCount = 0, onOpen }: { eid: string; usable: boolean; mountedCount?: number; onOpen: (eid: string) => void }) {
  useStoreSnapshot();
  const name = providerTitleName(eid);
  const open = () => onOpen(eid);
  const handleOpenClick = (event: React.MouseEvent) => { event.stopPropagation(); open(); };

  if (!usable) {
    return (
      <article className="pv-compact-card" data-pv-node={`card:${eid}`} data-engine={eid} onClick={handleOpenClick}>
        <button type="button" className="pv-compact-hit" title={L(`查看 ${name} 详情`, `Details for ${name}`)} onClick={handleOpenClick}>
          <span className="pv-compact-icon" dangerouslySetInnerHTML={{ __html: engineIconSvg(eid, 36) }} />
          <span className="pv-compact-name truncate">{isEn() ? name : (engineLabel(eid) || name)}</span>
        </button>
        <button type="button" className="pv-login-pill" onClick={handleOpenClick}>{L("查看详情", "Details")}</button>
      </article>
    );
  }

  const accounts = providerAccounts(eid);
  const subCount = engineModelCount(eid);
  const probing = Array.isArray(legacyState?.cliModelProbing) && legacyState.cliModelProbing.includes(eid);
  const countText = modelCountLabel(subCount, Boolean(probing));
  const badge = quotaSourceBadgeText(engineQuotaItems(eid));
  const balanceNote = mountedCount
    ? L(`含 ${mountedCount} 个队列挂载模型`, `${mountedCount} queued via API`)
    : eid === "amp" ? L("按量余额", "Pay-as-you-go") : "";

  if (!badge) {
    // Signed-in without quota API: clean single-row white card with brand icon, ZERO grey placeholder circles.
    const sub = accounts.length > 1 ? L(`${accounts.length} 个账号`, `${accounts.length} accounts`) : "";
    return (
      <article className="pv-card" data-quota="no" data-pv-node={`card:${eid}`} data-engine={eid} onClick={handleOpenClick}>
        <div className="pv-card-icon" data-pv-node={`icon:${eid}`}>
          <span dangerouslySetInnerHTML={{ __html: engineIconSvg(eid, 36) }} />
        </div>
        <div className="pv-card-main">
          <button type="button" className="pv-card-top" data-pv-node={`top:${eid}`} onClick={handleOpenClick}>
            <span className="pv-card-label">
              <span className="pv-card-name" title={engineLabel(eid)}>{name}</span>
              {sub ? <span className="pv-card-sub">{sub}</span> : null}
            </span>
            <span className="pv-card-count">{countText} ›</span>
          </button>
        </div>
      </article>
    );
  }

  return (
    <article className="pv-card" data-quota="yes" data-pv-node={`card:${eid}`} data-engine={eid}>
      <div className="pv-card-icon" data-pv-node={`icon:${eid}`} onClick={handleOpenClick} style={{ cursor: "pointer" }}>
        <span dangerouslySetInnerHTML={{ __html: engineIconSvg(eid, 42) }} />
      </div>
      <div className="pv-card-main" data-pv-node={`main:${eid}`}>
        <button type="button" className="pv-card-top" data-pv-node={`top:${eid}`} onClick={handleOpenClick}>
          <span className="pv-card-label">
            <span className="pv-card-name" title={engineLabel(eid)}>{name}</span>
            <span className="pv-source-badge" title={L("额度来源", "Quota source")}>{badge}</span>
          </span>
          <span className="pv-card-count">{countText} ›</span>
        </button>
        <div className="pv-account-row" data-pv-account-row="" data-pv-node={`accounts:${eid}`} data-pv-engine={eid} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <AccountWidgets eid={eid} accounts={accounts} hasQuota={true} balanceNote={balanceNote} />
        </div>
      </div>
    </article>
  );
}
