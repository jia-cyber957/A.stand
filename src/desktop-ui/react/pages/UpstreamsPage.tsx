import { useEffect, useState } from "react";
import { ui } from "../../core/ui-state.js";
import { t } from "../../core/translations.js";
import { iconSvg } from "../../core/icons.js";
import { Icon } from "../components/Icon";
import { Switch } from "../components/Switch";
import { useStoreSnapshot } from "../store";
import { ClientAvatar } from "./upstreams/ClientAvatar";
import { LeadTierSeg } from "./upstreams/LeadTierSeg";
import { HostCardsSection } from "./upstreams/HostCards";
import { SetupModal } from "./upstreams/SetupModal";
import { ClientDrawer } from "./upstreams/ClientDrawer";
import {
  copyClientPrompt, createClientAndOpenSetup, ensureUpstreamHosts, getClients, L,
  openClientDrawer, toggleClientEnabled,
} from "./upstreams/upstream-api";
import type { UiModal } from "../types";

export default function UpstreamsPage() {
  useStoreSnapshot();
  const [query, setQuery] = useState(ui.clientSearch || "");
  const [showDisabled, setShowDisabled] = useState(ui.showDisabled !== false);

  useEffect(() => {
    ui.resetScroll = false;
    ensureUpstreamHosts();
  }, []);

  const all = getClients();
  const q = query.trim().toLowerCase();
  const matches = (c: any) => !q || [c.name, c.label, c.customName, c.detectedClientName, c.iconKey]
    .filter(Boolean).some((v) => String(v).toLowerCase().includes(q));
  const active = all.filter((c) => c.enabled && matches(c));
  const disabled = all.filter((c) => !c.enabled && matches(c));
  const creating = Boolean(ui.creatingClient);

  const renderRow = (client: any) => {
    const paused = !client.enabled;
    const detected = [client.detectedClientName, client.detectedVersion].filter(Boolean).join(" ");
    return (
      <div
        key={client.id}
        className={`client-row ${paused ? "paused" : ""}`}
        data-client={client.id}
        role="button"
        tabIndex={0}
        aria-label={client.name}
        onClick={() => openClientDrawer(client.id)}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openClientDrawer(client.id); }
        }}
      >
        <span className="client-avatar"><ClientAvatar client={client} size={22} /></span>
        <span className="client-main">
          <span className="client-title-line">
            <span className="client-name">{client.name}</span>
            {paused ? <span className="tag plain">{t("paused")}</span>
              : client.connected ? <span className="tag green"><span className="tag-dot" />{t("connected")}</span>
              : <span className="tag amber"><span className="tag-dot" />{t("awaitingFirst")}</span>}
            <span className={`transport ${client.transport === "stdio" ? "stdio" : ""}`}>{client.transport === "stdio" ? t("transportStdio") : t("transportHttp")}</span>
          </span>
          <span className="client-sub">
            {detected ? <><span>{detected}</span><span className="sep">·</span></> : null}
            <span>{t("lastActive")}</span>
            <span className="sep">·</span>
            <span>{t("calls")} {Number(client.callCount || 0).toLocaleString("en-US")}</span>
          </span>
        </span>
        <span className="client-side" onClick={(e) => e.stopPropagation()}>
          {!client.connected ? (
            <button type="button" className="btn xs copy-prompt" onClick={() => { void copyClientPrompt(client.id); }}>
              <Icon name="copy" size={14} /> {t("copyPrompt")}
            </button>
          ) : null}
          <LeadTierSeg client={client} />
          <Switch checked={Boolean(client.enabled)} onChange={(next) => { void toggleClientEnabled(client.id, next); }} label={t("enabledLabel")} />
          <span className="client-chevron" dangerouslySetInnerHTML={{ __html: iconSvg("chevronRight", 15) }} />
        </span>
      </div>
    );
  };

  const addBtn = (primary: boolean) => (
    <button type="button" className={`btn ${primary ? "primary" : ""}`} disabled={creating} onClick={() => { void createClientAndOpenSetup(); }}>
      <Icon name="plus" size={15} /> {creating ? t("generating") : t("addClient")}
    </button>
  );

  return (
    <div className="content-inner wide">
        <div className="clients-toolbar">
          <div className="search-field">
            <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconSvg("search", 16) }} />
            <input
              className="input"
              type="search"
              value={query}
              placeholder={t("searchClients")}
              aria-label={t("searchClients")}
              onChange={(e) => { setQuery(e.target.value); ui.clientSearch = e.target.value; }}
            />
          </div>
          <div className="topbar-spacer" />
          {addBtn(true)}
        </div>

        {!all.length ? (
          <div className="card">
            <div className="empty-state">
              <div className="empty-icon" dangerouslySetInnerHTML={{ __html: iconSvg("inbox", 18) }} />
              <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ink)", marginBottom: 4 }}>{t("noClients")}</div>
              <div style={{ maxWidth: 400, margin: "0 auto 14px" }}>{t("noClientsDesc")}</div>
              {addBtn(true)}
            </div>
          </div>
        ) : !active.length && !disabled.length ? (
          <div className="card"><div className="empty-state"><Icon name="search" size={20} /><div style={{ marginTop: 8 }}>{t("noSearchResult")}</div></div></div>
        ) : (
          <>
            {active.length ? <div className="card-list">{active.map(renderRow)}</div> : null}
            {disabled.length ? (
              <div className="clients-disabled">
                <button
                  type="button"
                  className={`disclosure ${showDisabled ? "open" : ""}`}
                  aria-expanded={showDisabled}
                  onClick={() => { const next = !showDisabled; setShowDisabled(next); ui.showDisabled = next; }}
                >
                  <Icon name="chevronRight" size={13} />
                  <span>{L("已停用", "Disabled")} ({disabled.length})</span>
                </button>
                {showDisabled ? <div className="card-list" style={{ marginTop: 8 }}>{disabled.map(renderRow)}</div> : null}
              </div>
            ) : null}
          </>
        )}

        <HostCardsSection />
    </div>
  );
}

/** Upstream-specific drawer/setup modal slots (also open when switching pages). */
export function PageModals({ modal }: { modal: UiModal }) {
  if (modal.type === "setup") return <SetupModal />;
  if (modal.type === "client") return <ClientDrawer modal={modal} />;
  return null;
}
