import { useEffect } from "react";
import { bindPointerSort } from "../../core/pointer-sort.js";
import { refreshQuotas } from "../../core/quota-store.js";
import { state as legacyState, ui } from "../../core/ui-state.js";
import { t } from "../../core/translations.js";
import { showError, showToast } from "../../core/ui-runtime.js";
import * as channelFormMod from "../../pages/providers/channel-form.js";
const openChannelForm: (channel: any | null) => void = (channelFormMod as any).openChannelForm;
import { Icon } from "../components/Icon";
import { notifyStore, openModal, useStoreSnapshot } from "../store";
import type { UiModal } from "../types";
import { computeProviderGroups, L, persistAccountOrder } from "./providers/provider-data";
import { ProviderCard } from "./providers/ProviderCard";
import { ChannelList } from "./providers/ChannelList";
import { ChannelFormModal } from "./providers/ChannelFormModal";

export default function ProvidersPage() {
  const { state: appState } = useStoreSnapshot();

  useEffect(() => {
    if (ui.quotaItems === null && !ui.quotaLoading) void refreshQuotas();
  }, []);

  useEffect(() => {
    return bindPointerSort({
      itemSelector: "[data-pv-drag]",
      containerSelector: "[data-pv-account-row]",
      axis: "x",
      threshold: 5,
      idOf: (node: HTMLElement) => node.dataset.pvProfile || "",
      onDrop: (order: string[], meta: { item: HTMLElement }) => {
        const eid = meta.item.dataset.pvDrag || meta.item.closest("[data-pv-engine]")?.getAttribute("data-pv-engine") || "";
        if (!eid || !order.length) return;
        void (async () => {
          try {
            await persistAccountOrder(eid, order);
            showToast(L("账号顺序已保存", "Account order saved"));
            notifyStore();
          } catch (err) {
            showError("", err);
          }
        })();
      },
    });
  }, []);

  const groups = computeProviderGroups(appState || legacyState || {});
  const openDetail = (eid: string) => openModal({ type: "cli-detail", engineId: eid });
  const openAddChannel = () => { openChannelForm(null); notifyStore(); };
  const openCatalog = () => openModal({ type: "cli-catalog", tab: "presets" });

  const renderGrid = (key: string, ids: string[], usable: boolean, extraClass = "") => (
    ids.length ? (
      <div className={`pv-card-grid ${extraClass}`.trim()} data-pv-node={`grid:${key}`}>
        {ids.map((id) => (
          <ProviderCard key={id} eid={id} usable={usable} mountedCount={groups.queuedDshCount(id)} onOpen={openDetail} />
        ))}
      </div>
    ) : null
  );

  return (
    <div className="content-inner" data-pv-node="providers">
      <div className="section-head" data-pv-node="heading:providers">
        <span className="section-title">{t("cliEngines")}</span>
        <span className="section-sub nums">{groups.displayedIds.length}</span>
        <div className="spacer" />
        <button type="button" className="btn xs" data-action="open-channel" onClick={(e) => { e.stopPropagation(); openAddChannel(); }}>
          <Icon name="plus" size={13} /> {t("addChannel")}
        </button>
        <button type="button" className="btn xs primary" data-action="cli-open-catalog" onClick={(e) => { e.stopPropagation(); openCatalog(); }}>
          <Icon name="plus" size={13} /> {L("添加 CLI", "Add CLI")}
        </button>
      </div>

      {groups.queue.length ? (
        <section className="pv-zone" data-pv-node="zone:queue">
          <div className="section-head" data-pv-node="heading:queue">
            <span className="section-title">{L("队列在用", "In queue")}</span>
            <span className="section-sub nums">{groups.queue.length}</span>
          </div>
          {renderGrid("queue", groups.queue, true)}
        </section>
      ) : null}

      {groups.signed.length ? (
        <section className="pv-zone" data-pv-node="zone:signed">
          <div className="section-head" data-pv-node="heading:signed">
            <span className="section-title">{L("已登录", "Signed in")}</span>
            <span className="section-sub nums">{groups.signed.length}</span>
          </div>
          {renderGrid("signed-with-quota", groups.signedWithQuota, true)}
          {groups.signedWithQuota.length && groups.signedWithoutQuota.length ? (
            <div className="pv-quota-divider" data-pv-node="divider:quota">
              <span className="pv-quota-line" />
              <span className="pv-quota-divider-text">{L("以下已登录 · 无额度接口", "Signed in · No Quota API")}</span>
              <span className="pv-quota-line" />
            </div>
          ) : null}
          {renderGrid("signed-without-quota", groups.signedWithoutQuota, true)}
        </section>
      ) : null}

      {groups.signedOut.length ? (
        <section className="pv-zone" data-pv-node="zone:signed-out">
          <div className="section-head" data-pv-node="heading:signed-out">
            <span className="section-title">{L("未登录", "Not signed in")}</span>
            <span className="section-sub nums">{groups.signedOut.length}</span>
          </div>
          {renderGrid("signed-out", groups.signedOut, false, "pv-signedout-grid")}
        </section>
      ) : null}

      {groups.hiddenCount > 0 ? (
        <div className="field-hint" data-pv-node="hint:providers" style={{ marginTop: -4 }}>
          {L(
            `另有 ${groups.hiddenCount} 个官方 CLI 预设可按需接入（OpenAI Codex、Claude Code、Kimi、CodeBuddy、Qwen 等），点击右上角「添加 CLI」一键安装或自定义。`,
            `${groups.hiddenCount} more official CLI presets available (OpenAI Codex, Claude Code, Kimi, CodeBuddy, Qwen…) — click "Add CLI" to install or add a custom ACP CLI.`,
          )}
        </div>
      ) : null}

      <ChannelList channels={groups.channels} onOpenAdd={openAddChannel} />
    </div>
  );
}

/** API channel modal slot owned by the Providers page pair. */
export function PageModals({ modal }: { modal: UiModal }) {
  if (modal.type === "channel") return <ChannelFormModal modal={modal} />;
  return null;
}
