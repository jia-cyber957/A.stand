import { useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { ModalShell } from "../components/ModalShell";
import { closeModal } from "../store";
import type { UiModal } from "../types";
import { L, refreshDetect } from "./cli/cli-task-store";
import { CliPresetsTab } from "./cli/CliPresetsTab";
import { CliCustomTab, makeCustomDraft, saveCustomEngine, type CustomDraft } from "./cli/CliCustomTab";

export function CliCatalogModal({ modal }: { modal: UiModal }) {
  const [tab, setTab] = useState<"presets" | "custom">(modal.tab === "custom" ? "custom" : "presets");
  const [draft, setDraft] = useState<CustomDraft>(() => makeCustomDraft(modal.customEngine || null));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const nextTab = modal.tab === "custom" ? "custom" : "presets";
    setTab(nextTab);
    setDraft(makeCustomDraft(modal.customEngine || null));
    setError("");
    setSaving(false);
  }, [modal]);

  const chooseTab = (next: "presets" | "custom") => {
    setTab(next);
    setError("");
    if (next === "custom" && !draft.id && !draft.editingId) setDraft(makeCustomDraft());
  };

  const submitCustom = async () => {
    const message = await saveCustomEngine(draft, setSaving);
    setError(message);
  };

  const isEdit = Boolean(draft.editingId);
  return (
    <ModalShell
      title={L("发现与添加 CLI 引擎", "Discover & add CLI engines")}
      subtitle={L(
        "直接把各家官方 CLI 作为白泽 / 祝融的子 Agent 容器，用自带账号积分零反代运行",
        "Use native official CLIs as Oracle / Hephaestus containers with your own account credits",
      )}
      variant="wide"
      className="cli-catalog-modal"
      footer={
        <>
          {tab !== "custom" ? (
            <button type="button" className="btn" data-action="cli-refresh-detect" onClick={(e) => { e.stopPropagation(); void refreshDetect(); }}>
              <Icon name="refresh" size={13} /> {L("重新检测本机 CLI", "Re-scan local CLIs")}
            </button>
          ) : null}
          <div className="spacer" />
          <button type="button" className="btn" onClick={() => closeModal()}>{L("关闭", "Close")}</button>
          {tab === "custom" ? (
            <button type="button" className="btn primary" disabled={saving} onClick={() => void submitCustom()}>
              {saving ? L("保存中…", "Saving…") : L("保存引擎", "Save engine")}
            </button>
          ) : null}
        </>
      }
    >
      <div className="seg" role="tablist" style={{ alignSelf: "flex-start", marginBottom: 12 }}>
        <button type="button" className={`seg-btn${tab !== "custom" ? " active" : ""}`} role="tab" aria-selected={tab !== "custom"} onClick={() => chooseTab("presets")}>
          {L("官方 CLI 预设", "Official presets")}
        </button>
        <button type="button" className={`seg-btn${tab === "custom" ? " active" : ""}`} role="tab" aria-selected={tab === "custom"} onClick={() => chooseTab("custom")}>
          {isEdit && tab === "custom" ? L("编辑自定义 CLI", "Edit custom CLI") : L("自定义 ACP / Headless CLI", "Custom ACP / Headless CLI")}
        </button>
      </div>
      {tab === "custom" ? (
        <>
          <CliCustomTab
            form={draft}
            onChange={(next) => { setDraft(next); setError(""); }}
            onEditExisting={(existing) => { setDraft(makeCustomDraft(existing)); setError(""); }}
          />
          {error ? <div className="field-hint" role="alert" style={{ color: "var(--red)", marginTop: 10 }}>{error}</div> : null}
        </>
      ) : (
        <CliPresetsTab />
      )}
    </ModalShell>
  );
}
