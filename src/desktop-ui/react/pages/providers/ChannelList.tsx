import { useState } from "react";
import { t } from "../../../core/translations.js";
import { api, applyPayload, refreshState, showError, showToast } from "../../../core/ui-runtime.js";
import { state as legacyState, ui } from "../../../core/ui-state.js";
import { channelCooldownModels } from "../../../core/provider-engines.js";
import * as channelFormMod from "../../../pages/providers/channel-form.js";
const openChannelForm: (channel: any | null) => void = (channelFormMod as any).openChannelForm;
import { Icon } from "../../components/Icon";
import { Switch } from "../../components/Switch";
import { notifyStore, openModal } from "../../store";
import { L, providerName } from "./provider-data";

interface TestState { loading: boolean; ok: boolean; error: string }

function openChannelModal(channel: any | null): void {
  openChannelForm(channel);
  notifyStore();
}

export function ChannelList({ channels, onOpenAdd }: { channels: any[]; onOpenAdd: () => void }) {
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const privacyMask = Boolean(ui.privacyMask);

  const testChannel = async (channel: any) => {
    const id = String(channel.id);
    setTests((prev) => ({ ...prev, [id]: { loading: true, ok: false, error: "" } }));
    try {
      const res = await api("/api/test-connection", {
        method: "POST",
        body: { mode: "api", baseUrl: channel.baseUrl, channelId: channel.id, modelId: channel.models?.[0]?.id },
      });
      setTests((prev) => ({ ...prev, [id]: { loading: false, ok: Boolean(res?.ok), error: res?.error || "" } }));
    } catch (err: any) {
      setTests((prev) => ({ ...prev, [id]: { loading: false, ok: false, error: err?.message || "" } }));
    }
  };

  const toggleEnabled = async (channel: any, next: boolean) => {
    try {
      const res = await api(`/api/channels/${encodeURIComponent(channel.id)}/enable`, {
        method: "POST",
        body: { enabled: next },
      });
      applyPayload(res);
      if (!res?.state) await refreshState({ silent: true });
      showToast(next ? L("渠道已启用", "Channel enabled") : L("渠道已停用", "Channel disabled"));
      notifyStore();
    } catch (err) {
      showError("", err);
    }
  };

  const deleteChannel = (channel: any) => {
    openModal({
      type: "confirm",
      title: t("confirmDeleteChannel"),
      message: t("confirmDeleteChannelMsg"),
      confirmLabel: t("delete"),
      danger: true,
      run: async () => {
        try {
          const res = await api(`/api/channels/${encodeURIComponent(channel.id)}`, { method: "DELETE" });
          applyPayload(res);
          if (!res?.state) await refreshState({ silent: true });
          showToast(t("channelDeleted"));
          notifyStore();
        } catch (err) {
          showError("", err);
        }
      },
    });
  };

  return (
    <div className="pv-zone" data-pv-node="zone:channels">
      <div className="section-head">
        <span className="section-title">{t("apiChannels")}</span>
        <span className="section-sub nums">{channels.length}</span>
      </div>
      {channels.length ? (
        <div className="channel-stack">
          {channels.map((channel) => {
            const readOnly = channel.source === "dsh" || Boolean(channel.readOnly);
            const enabled = channel.enabled !== false;
            const models = Array.isArray(channel.models) ? channel.models : [];
            const rawKey = channel.maskedApiKey || (channel.hasApiKey ? t("keyMasked") : "");
            const cooled = channelCooldownModels(channel) || [];
            const cooledTitle = cooled.map((x: any) => x.model.name || x.model.modelName || x.model.id).join(" · ");
            const customChannel = (legacyState?.settings?.channels || []).find((c: any) => c.id === channel.id);
            const test = tests[String(channel.id)];
            return (
              <div className={`channel-row${readOnly ? " readonly" : ""}`} key={channel.id} data-channel={channel.id}>
                <div className="channel-row-id">
                  <span className="channel-row-ico">
                    <Icon engine={channel.providerId === "deepseek" ? "deepseek-harness" : "api"} size={20} />
                  </span>
                  <div className="channel-row-info">
                    <div className="channel-row-name">
                      <span className="truncate">{channel.name || providerName(channel.providerId)}</span>
                      {readOnly ? <span className="tag plain">{t("readOnly")}</span> : null}
                      {cooled.length ? (
                        <span className="tag amber" title={cooledTitle}>⏳ {L(`${cooled.length} 个冷却`, `${cooled.length} cooling`)}</span>
                      ) : null}
                    </div>
                    <div className="channel-row-sub">
                      {rawKey ? (
                        <>
                          <span className={`mono${privacyMask ? " privacy-blur" : ""}`}>{rawKey}</span>
                          <span className="channel-row-sep">·</span>
                        </>
                      ) : null}
                      <span className={`mono truncate${privacyMask ? " privacy-blur" : ""}`} title={privacyMask ? "" : channel.baseUrl || ""}>
                        {channel.baseUrl || (readOnly ? L("只读挂载", "Read-only mount") : "—")}
                      </span>
                      <span className="channel-row-sep">·</span>
                      <span className="channel-row-count">{L(`${models.length} 个模型`, `${models.length} models`)}</span>
                    </div>
                  </div>
                </div>
                <div className="channel-row-actions">
                  {!readOnly ? (
                    <>
                      <button type="button" className="icon-btn sm" title={L("测试", "Test")} aria-label={L("测试", "Test")} disabled={Boolean(test?.loading)} onClick={() => void testChannel(customChannel || channel)}>
                        <Icon name="zap" size={14} />
                      </button>
                      <button type="button" className="icon-btn sm" title={t("edit")} aria-label={t("edit")} onClick={() => openChannelModal(customChannel || channel)}>
                        <Icon name="edit" size={14} />
                      </button>
                      <button type="button" className="icon-btn sm" title={t("delete")} aria-label={t("delete")} onClick={() => deleteChannel(customChannel || channel)}>
                        <Icon name="trash" size={14} />
                      </button>
                    </>
                  ) : null}
                  {readOnly ? (
                    <Switch sm checked disabled onChange={() => {}} label={L("只读渠道，始终启用", "Read-only channel — always enabled")} />
                  ) : (
                    <Switch
                      sm
                      checked={enabled}
                      label={enabled ? L("停用渠道", "Disable channel") : L("启用渠道", "Enable channel")}
                      onChange={(next) => void toggleEnabled(customChannel || channel, next)}
                    />
                  )}
                </div>
                {test ? (
                  <div className="channel-row-test" role="status" style={{ color: test.loading ? "var(--ink-3)" : test.ok ? "var(--green)" : "var(--red)" }}>
                    {test.loading ? t("testing") : test.ok ? t("connOk") : `${t("connFail")}${test.error ? `: ${test.error}` : ""}`}
                  </div>
                ) : null}
              </div>
            );
          })}
          <button type="button" className="channel-add-row" onClick={onOpenAdd}>
            <Icon name="plus" size={13} /> {t("addChannel")}
          </button>
        </div>
      ) : (
        <div className="card">
          <div className="empty-state">
            <div className="empty-icon"><Icon name="database" size={18} /></div>
            <div style={{ fontWeight: 600, color: "var(--ink)", marginBottom: 4 }}>{t("noChannels")}</div>
            <div style={{ maxWidth: 340, margin: "0 auto 14px" }}>{t("noChannelsDesc")}</div>
            <button type="button" className="btn primary" onClick={onOpenAdd}>
              <Icon name="plus" size={14} /> {t("addChannel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
