import { useEffect, useState } from "react";
import { ui } from "../../../core/ui-state.js";
import { t } from "../../../core/translations.js";
import { clientIconSvg, iconSvg } from "../../../core/icons.js";
import { CLIENT_ICON_KEYS } from "../../../core/icons-brands.js";
import { api, notifyStore, openModal, closeModal, refreshState, setToast, useStoreSnapshot } from "../../store";
import { Switch } from "../../components/Switch";
import { ClientAvatar } from "./ClientAvatar";
import { LeadTierSeg } from "./LeadTierSeg";
import {
  copyClientPrompt, copyTextSafe, findClient, L, loadClientSetup, maskTokenText, patchClient,
  toggleClientEnabled,
} from "./upstream-api";
import type { UiModal } from "../../types";

function leadTierHint(client: any): string {
  return client?.leadTier === "normal"
    ? L("普通主脑自动补齐更细的梯队边界与防误派护栏，按会话注入。", "Normal lead: finer tier boundaries and mis-dispatch guardrails are injected per session.")
    : L("强主脑注入精简策略骨架，允许自主拆单权衡，按会话注入。", "Strong lead: a lean strategy skeleton is injected per session; free to split and weigh tasks.");
}

export function ClientDrawer({ modal }: { modal: UiModal }) {
  useStoreSnapshot();
  const clientId = String(modal.clientId || modal.id || "");
  const client = findClient(clientId);
  const [nameDraft, setNameDraft] = useState(client?.customName || "");
  const [iconDraft, setIconDraft] = useState(client?.customIconKey || client?.iconKey || "generic");
  const [revealed, setRevealed] = useState(Boolean(modal.revealToken));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setNameDraft(client?.customName || "");
    setIconDraft(client?.customIconKey || client?.iconKey || "generic");
    setRevealed(Boolean(modal.revealToken));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId]);

  useEffect(() => {
    if (!clientId || ui.tokenCache[clientId]) return;
    let alive = true;
    api(`/api/clients/${encodeURIComponent(clientId)}/setup`).then((res: any) => {
      if (alive && res?.token) {
        ui.tokenCache[clientId] = res.token;
        notifyStore();
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [clientId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) { e.stopPropagation(); closeModal(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const close = () => closeModal();

  if (!client) {
    return (
      <div className="overlay drawer" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
        <div className="drawer-panel" role="dialog" aria-modal="true" aria-label={t("detailTitle")}>
          <div className="modal-head">
            <div className="modal-head-main"><div className="modal-title">{t("detailTitle")}</div></div>
            <button type="button" className="icon-btn sm plain" aria-label={t("close")} onClick={close} dangerouslySetInnerHTML={{ __html: iconSvg("close", 16) }} />
          </div>
          <div className="modal-body"><div className="empty-state">{t("clientNotFound")}</div></div>
        </div>
      </div>
    );
  }

  const fullToken = ui.tokenCache[client.id] || "";
  const previewOnly = client.maskedToken || "—";
  const tokenText = revealed ? fullToken || previewOnly : fullToken ? maskTokenText(fullToken) : previewOnly;

  const saveName = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const customName = nameDraft.trim().slice(0, 60);
      await patchClient(client.id, { customName });
      modal.nameDraft = customName;
      setToast(t("saved"));
    } catch (err: any) { setToast(err?.message || t("saveFailed"), "error"); }
    finally { setBusy(false); }
  };

  const pickIcon = async (key: string) => {
    const prevDraft = iconDraft;
    const raw = client.raw;
    const prevRaw = raw?.customIconKey;
    setIconDraft(key);
    if (raw) raw.customIconKey = key;
    notifyStore();
    try { await patchClient(client.id, { customIconKey: key }); }
    catch (err: any) {
      if (raw) raw.customIconKey = prevRaw;
      setIconDraft(prevDraft);
      notifyStore();
      setToast(err?.message || t("saveFailed"), "error");
    }
  };

  const confirmResetToken = () => {
    openModal({
      type: "confirm",
      title: t("confirmResetToken"),
      message: t("confirmResetTokenMsg"),
      confirmLabel: t("resetToken"),
      danger: true,
      run: async () => {
        try {
          const res = await patchClient(client.id, { regenerateToken: true });
          if (res?.token) ui.tokenCache[client.id] = res.token;
          setToast(t("saved"));
          openModal({ type: "client", clientId: client.id, revealToken: true });
        } catch (err: any) { setToast(err?.message || t("saveFailed"), "error"); }
      },
    });
  };

  const confirmDelete = () => {
    openModal({
      type: "confirm",
      title: t("confirmDeleteClient"),
      message: t("confirmDeleteClientMsg"),
      confirmLabel: t("delete"),
      danger: true,
      run: async () => {
        try {
          await api(`/api/clients/${encodeURIComponent(client.id)}`, { method: "DELETE" });
          closeModal();
          await refreshState({ silent: true });
          notifyStore();
          setToast(t("saved"));
        } catch (err: any) { setToast(err?.message || t("saveFailed"), "error"); }
      },
    });
  };

  const copyDisconnect = async () => {
    try {
      const setup = await loadClientSetup(client.id, false);
      const text = L(setup.disconnectPromptZh || setup.disconnectPromptEn || "", setup.disconnectPromptEn || setup.disconnectPromptZh || "");
      await copyTextSafe(text, t("disconnectCopied"));
    } catch (err: any) { setToast(err?.message || String(err), "error"); }
  };

  return (
    <div className="overlay drawer" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="drawer-panel" role="dialog" aria-modal="true" aria-label={t("detailTitle")}>
        <div className="modal-head">
          <div className="modal-head-main">
            <div className="modal-title">{client.name}</div>
            <div className="modal-sub">{t("detailTitle")} · {client.transport === "stdio" ? t("transportStdio") : t("transportHttp")}</div>
          </div>
          <button type="button" className="icon-btn sm plain" onClick={close} aria-label={t("close")} dangerouslySetInnerHTML={{ __html: iconSvg("close", 16) }} />
        </div>
        <div className="modal-body">
          <div className="detail-section">
            <div className="row">
              <span className="client-avatar"><ClientAvatar client={client} size={22} iconKeyOverride={iconDraft} /></span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 650, fontSize: 13 }} className="truncate">{client.name}</div>
                <div className="field-hint">{client.connected ? t("connected") : t("awaitingFirst")}</div>
              </div>
              <Switch checked={Boolean(client.enabled)} onChange={(next) => { void toggleClientEnabled(client.id, next); }} label={t("enabledLabel")} />
            </div>
          </div>

          <div className="detail-section">
            <div className="detail-label">{L("主脑能力档位（按会话注入）", "Lead strength (injected per session)")}</div>
            <div className="row"><LeadTierSeg client={client} /></div>
            <div className="setting-desc" style={{ marginTop: 6 }}>{leadTierHint(client)}</div>
          </div>

          <div className="detail-section">
            <div className="detail-label">{t("renameLabel")}</div>
            <div className="field-row">
              <input className="input" maxLength={60} value={nameDraft} placeholder={t("renamePlaceholder")} onChange={(e) => setNameDraft(e.target.value.slice(0, 60))} />
              <button type="button" className="btn sm" disabled={busy} onClick={() => { void saveName(); }}>{t("saveName")}</button>
            </div>
          </div>

          <div className="detail-section">
            <div className="detail-label">{t("iconLabel")}</div>
            <div className="icon-grid">
              {CLIENT_ICON_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  className={`icon-choice ${iconDraft === key ? "selected" : ""}`}
                  title={key}
                  aria-label={key}
                  aria-pressed={iconDraft === key}
                  onClick={() => { void pickIcon(key); }}
                  dangerouslySetInnerHTML={{ __html: clientIconSvg(key, 20) }}
                />
              ))}
            </div>
          </div>

          <div className="detail-section">
            <div className="detail-label">{t("viewPrompt")}</div>
            <div className="row">
              <button type="button" className="btn sm" onClick={() => { loadClientSetup(client.id, true).catch((e: any) => setToast(e?.message || String(e), "error")); }}>{t("viewPrompt")}</button>
              <button type="button" className="btn sm" onClick={() => { void copyClientPrompt(client.id); }}>{t("copyPrompt")}</button>
            </div>
          </div>

          <div className="detail-section">
            <div className="detail-label">{t("disconnectTitle")}</div>
            <div className="setting-desc">{t("disconnectDesc")}</div>
            <div className="row" style={{ marginTop: 4 }}>
              <button type="button" className="btn sm" onClick={() => { void copyDisconnect(); }}>{t("copyDisconnectPrompt")}</button>
            </div>
          </div>

          <div className="detail-section">
            <details className="credential-details">
              <summary className="disclosure" style={{ cursor: "pointer", listStyle: "none" }}>{t("advancedCredential")}</summary>
              <div className="stack" style={{ marginTop: 8, gap: 8 }}>
                <div className="field-hint">{t("resetTokenDesc")}</div>
                <div className="row" style={{ flexWrap: "wrap" }}>
                  <code className="mono credential-token" style={{ flex: 1, minWidth: 180, fontSize: 11, wordBreak: "break-all" }}>{tokenText}</code>
                  <button type="button" className="btn xs" onClick={() => setRevealed((v) => !v)}>{revealed ? L("隐藏凭证", "Hide") : L("显示凭证", "Reveal")}</button>
                  <button type="button" className="btn xs" onClick={() => { void copyTextSafe(fullToken, t("copied")); }}>{t("copy")}</button>
                  <button type="button" className="btn xs" onClick={confirmResetToken}>{t("resetToken")}</button>
                </div>
              </div>
            </details>
          </div>

          <div className="danger-zone">
            <div className="setting-meta">
              <div className="setting-title">{t("deleteClient")}</div>
              <div className="setting-desc">{t("deleteClientDesc")}</div>
            </div>
            <button type="button" className="btn sm danger" onClick={confirmDelete}>{t("delete")}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
