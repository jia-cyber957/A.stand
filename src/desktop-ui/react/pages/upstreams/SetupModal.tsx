import { ui } from "../../../core/ui-state.js";
import { t } from "../../../core/translations.js";
import { iconSvg } from "../../../core/icons.js";
import { ModalShell } from "../../components/ModalShell";
import { closeModal, notifyStore, useStoreSnapshot } from "../../store";
import { HostQuickBar } from "./HostCards";
import {
  copyTextSafe, fallbackPrompt, findClient, L, openClientDrawer, setupPromptText,
} from "./upstream-api";

type TabId = "prompt" | "http" | "stdio";

const TABS: { id: TabId; labelZh: string; labelEn: string }[] = [
  { id: "prompt", labelZh: "AI 接入 Prompt", labelEn: "AI setup prompt" },
  { id: "http", labelZh: "HTTP JSON", labelEn: "HTTP JSON" },
  { id: "stdio", labelZh: "stdio 传话桥", labelEn: "stdio bridge" },
];

export function SetupModal() {
  useStoreSnapshot();
  const setup = ui.setup || {};
  const clientId = setup.clientId || "";
  const client = clientId ? findClient(clientId) : null;
  const connected = Boolean(client?.connected);
  const clientName = client?.name || setup.clientName || "";
  const rawTab = ui.setupTab as TabId;
  const tab: TabId = TABS.some((x) => x.id === rawTab) ? rawTab : "prompt";
  const promptText = setupPromptText(setup) || fallbackPrompt(setup);

  const setTab = (next: TabId) => {
    ui.setupTab = next;
    notifyStore();
  };

  const copyBtn = (text: string, primary = false, label?: string) => (
    <button type="button" className={`btn ${primary ? "primary" : ""}`} onClick={() => { void copyTextSafe(text); }}>
      <span className="display-contents" dangerouslySetInnerHTML={{ __html: iconSvg("copy", 14) }} /> {label || t("copy")}
    </button>
  );

  return (
    <ModalShell
      title={t("setupTitle")}
      subtitle={t("setupSub")}
      variant="wide"
      footer={
        <>
          {connected ? <button type="button" className="btn ghost" onClick={() => openClientDrawer(clientId)}>{t("detailTitle")}</button> : null}
          <div className="spacer" />
          <button type="button" className="btn primary" onClick={() => closeModal()}>{t("close")}</button>
        </>
      }
    >
      <HostQuickBar />
      <div className="tabs" role="tablist">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className={`tab ${tab === item.id ? "active" : ""}`}
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
          >
            {L(item.labelZh, item.labelEn)}
          </button>
        ))}
      </div>

      {tab === "http" ? (
        <div className="field">
          <div className="field-label">{L("HTTP JSON", "HTTP JSON")}</div>
          <div className="prompt-box">{setup.httpConfigJson || t("promptMissing")}</div>
          {setup.httpUrl ? <div className="field-hint mono" style={{ marginTop: 6 }}>{setup.httpUrl}</div> : null}
          <div className="prompt-actions" style={{ marginTop: 8 }}>{copyBtn(setup.httpConfigJson || "", true)}</div>
        </div>
      ) : tab === "stdio" ? (
        <div className="field">
          <div className="field-label">{L("stdio 传话桥", "stdio bridge")}</div>
          <div className="prompt-box">{setup.stdioBridgeConfigJson || setup.stdioCommand || t("promptMissing")}</div>
          {setup.stdioBridgeConfigJson && setup.stdioCommand ? <div className="field-hint mono" style={{ marginTop: 6 }}>{setup.stdioCommand}</div> : null}
          <div className="prompt-actions" style={{ marginTop: 8 }}>{copyBtn(setup.stdioBridgeConfigJson || setup.stdioCommand || "", true)}</div>
        </div>
      ) : (
        <>
          <div className="prompt-hero">
            <div className="prompt-hero-head">
              <div className="prompt-hero-icon" dangerouslySetInnerHTML={{ __html: iconSvg("spark", 18) }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="prompt-hero-title">{t("promptHeroTitle")}</div>
                <div className="prompt-hero-desc">{t("promptHeroDesc")}</div>
              </div>
            </div>
            <div className="prompt-actions">{copyBtn(promptText, true, t("copyPromptBig"))}</div>
          </div>
          <div className="field"><div className="prompt-box">{promptText || t("promptMissing")}</div></div>
        </>
      )}

      <div className="conn-banner waiting codex-mode-note" data-codex-mode="background-poll">
        <span className="conn-pulse" />
        <span style={{ flex: 1 }}>{L(
          "Codex 模式说明：Codex 上游子任务由 A.stand 后台调度，主 Agent 可通过 agent_relay_poll 接回任务结果。",
          "Codex mode: Codex subtasks are scheduled in the background by A.stand; the lead agent retrieves results via agent_relay_poll."
        )}</span>
      </div>

      <div className={`conn-banner ${connected ? "connected" : "waiting"}`}>
        <span className="conn-pulse" />
        <span style={{ flex: 1 }}>{connected ? t("connectedAs", clientName || t("connected")) : t("waitingHandshake")}</span>
        {!connected ? <span className="conn-hint">{t("waitingHint")}</span> : null}
      </div>
    </ModalShell>
  );
}
