import { useEffect, useState } from "react";
import { api, applyPayload, refreshState } from "../../core/ui-runtime.js";
import { state } from "../../core/ui-state.js";
import { t } from "../../core/translations.js";
import { bilingual } from "../../core/formatting.js";
import { ModalShell } from "../components/ModalShell";
import { SegControl } from "../components/SegControl";
import { closeModal, setToast, useStoreSnapshot } from "../store";
import type { StrategyItem, UiModal } from "../types";

type WakeMode = "batch" | "individual";
interface Draft {
  name: string;
  description: string;
  prompt: string;
  wakeupMode: WakeMode;
}

function toDraft(item?: Partial<StrategyItem> | null, fallback?: Draft): Draft {
  return {
    name: String(item?.name ?? fallback?.name ?? ""),
    description: String(item?.description ?? fallback?.description ?? ""),
    prompt: String(item?.prompt ?? fallback?.prompt ?? ""),
    wakeupMode: item?.wakeupMode === "individual" ? "individual" : "batch",
  };
}

function displayName(item: StrategyItem): string {
  return bilingual(item.name, item.nameEn || item.name);
}

/** Strategy editor matching prototype 02-roles: only wake-up mode, zero concurrency controls. */
export function StrategyModal({ modal }: { modal: UiModal }) {
  const { state: appState } = useStoreSnapshot();
  const strategies = (appState?.settings?.smartStrategies || []) as StrategyItem[];
  const activeStrategyId = appState?.settings?.activeStrategyId || "";
  const initial = strategies.find((item) => item.id === modal.id);

  const [selectedId, setSelectedId] = useState<string>(initial?.id || "");
  const [draft, setDraft] = useState<Draft>(() => toDraft(modal.draft && Object.keys(modal.draft).length ? { ...initial, ...modal.draft } : initial));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    const next = strategies.find((item) => item.id === modal.id);
    setSelectedId(next?.id || "");
    setDraft(toDraft(modal.draft && Object.keys(modal.draft).length ? { ...next, ...modal.draft } : next));
    setConfirmDelete(false);
    setError("");
    // Only re-initialize when the modal instance / target strategy changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal]);

  const selected = strategies.find((item) => item.id === selectedId);
  const isCustom = Boolean(selected && selected.builtin !== true);
  const kindLabel = (item: StrategyItem) => item.builtin === true ? bilingual("内置策略", "Built-in") : bilingual("自定义", "Custom");
  const activeLabel = bilingual("当前生效", "Active");

  const chooseStrategy = (id: string) => {
    const next = strategies.find((item) => item.id === id);
    setSelectedId(next?.id || "");
    setDraft(toDraft(next));
    setConfirmDelete(false);
    setError("");
  };

  const submit = async (op: "edit" | "create" | "restore" | "delete") => {
    if (saving) return;
    if (op === "edit" || op === "create") {
      const key = draft.name.trim().toLowerCase();
      const duplicate = strategies.some((item) => item.id !== selectedId &&
        [item.name, item.nameEn].some((name) => name?.toLowerCase() === key));
      if (!key || duplicate) {
        setError(duplicate ? bilingual("已有同名策略。", "A strategy with this name already exists.") : t("nameRequired"));
        return;
      }
    }
    setSaving(true);
    setError("");
    try {
      const payload: Record<string, unknown> = { op, ...(selectedId ? { id: selectedId } : {}) };
      if (op === "edit" || op === "create") {
        payload.name = draft.name.trim();
        payload.description = draft.description;
        payload.prompt = draft.prompt;
        payload.wakeupMode = draft.wakeupMode;
      }
      const res = await api("/api/settings", { method: "POST", body: { strategy: payload } });
      const applied = applyPayload(res);
      if (!applied && !res?.state && !res?.settings) {
        await refreshState({ silent: true });
      }
      if (op === "restore") {
        const fresh = (state?.settings?.smartStrategies as StrategyItem[] | undefined)?.find((item) => item.id === selectedId);
        if (fresh) setDraft(toDraft(fresh));
        setSaving(false);
        setToast(bilingual("已恢复默认策略", "Strategy defaults restored"));
        return;
      }
      closeModal();
      setToast(op === "delete" ? bilingual("已删除策略", "Strategy deleted") : t("saved"));
    } catch (err: any) {
      setError(err?.message || t("saveFailed"));
      setSaving(false);
    }
  };

  if (confirmDelete && isCustom && selected) {
    return (
      <ModalShell
        title={bilingual("删除策略？", "Delete strategy?")}
        variant="narrow"
        role="alertdialog"
        onClose={() => { if (!saving) setConfirmDelete(false); }}
        footer={
          <>
            <div className="spacer" />
            <button type="button" className="btn" disabled={saving} onClick={() => setConfirmDelete(false)}>{t("cancel")}</button>
            <button type="button" className="btn danger" disabled={saving} onClick={() => void submit("delete")}>{saving ? t("loading") : bilingual("确认删除", "Confirm deletion")}</button>
          </>
        }
      >
        <p style={{ margin: 0, overflowWrap: "anywhere" }}>
          {bilingual(`确定删除「${displayName(selected)}」？此操作不可撤销。`, `Delete “${displayName(selected)}”? This cannot be undone. `)}
          {selected.id === activeStrategyId
            ? bilingual("删除后将自动切回默认策略。", "The default strategy will take effect after deletion.")
            : bilingual("当前生效策略不变。", "The active strategy will not change.")}
        </p>
        {error ? <p className="strategy-error" role="alert">{error}</p> : null}
      </ModalShell>
    );
  }

  const title = selected ? bilingual("编辑智能选型策略", "Edit selection strategy") : bilingual("新建智能选型策略", "New selection strategy");
  const wakeHint = draft.wakeupMode === "individual"
    ? bilingual("任意子任务完工即刻唤醒主脑，适合单路探索或低并发场景。", "Wake the lead as soon as each subtask finishes — best for exploration or light parallelism.")
    : t("wakeBatchLockedHint");

  return (
    <ModalShell
      title={title}
      className="strategy-modal"
      footer={
        <>
          {selected ? (
            selected.builtin === true ? (
              <button type="button" className="btn" disabled={saving} onClick={() => void submit("restore")}>{t("resetDefault")}</button>
            ) : (
              <button type="button" className="btn danger" disabled={saving} onClick={() => setConfirmDelete(true)}>{bilingual("删除策略", "Delete strategy")}</button>
            )
          ) : null}
          <div className="spacer" />
          <button type="button" className="btn" disabled={saving} onClick={() => closeModal()}>{t("cancel")}</button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void submit(selectedId ? "edit" : "create")}>
            {saving ? t("loading") : bilingual("保存策略", "Save strategy")}
          </button>
        </>
      }
    >
      <div className="strategy-modal-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="strategy-editor-picker">
          <label className="field-label" htmlFor="react-strategy-picker">{bilingual("选择要编辑的策略", "Choose strategy to edit")}</label>
          <div className="row">
            <select id="react-strategy-picker" className="input" value={selectedId} disabled={saving} onChange={(e) => chooseStrategy(e.target.value)}>
              <option value="">{bilingual("新建自定义策略", "New custom strategy")}</option>
              {strategies.map((item) => (
                <option key={item.id} value={item.id}>
                  {displayName(item)} · {kindLabel(item)}{item.id === activeStrategyId ? ` · ${activeLabel}` : ""}
                </option>
              ))}
            </select>
            <button type="button" className="btn" disabled={saving} onClick={() => chooseStrategy("")}>{bilingual("+ 新建", "+ New")}</button>
          </div>
          <div className="strategy-editor-meta" style={{ marginTop: 8 }}>
            {selected ? <span className="tag plain">{kindLabel(selected)}</span> : null}
            {selected?.id === activeStrategyId ? <span className="tag green">{activeLabel}</span> : null}
            <span className="field-hint">{bilingual("切换编辑对象不会改变当前生效策略。", "Changing the editor selection leaves the active strategy in place.")}</span>
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="react-strategy-name">{bilingual("策略名称", "Strategy name")}</label>
          <input id="react-strategy-name" className="input" type="text" maxLength={60} required value={draft.name} disabled={saving}
            onChange={(e) => { setDraft({ ...draft, name: e.target.value }); setError(""); }} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="react-strategy-desc">{bilingual("一句话简介", "Short description")}</label>
          <input id="react-strategy-desc" className="input" type="text" maxLength={180} value={draft.description} disabled={saving}
            onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
        </div>

        <div className="field">
          <div className="strategy-wake-box">
            <div className="strategy-control-head"><span>{bilingual("多路唤醒方式", "Wake-up mode")}</span></div>
            <SegControl
              block
              ariaLabel={bilingual("多路唤醒方式", "Wake-up mode")}
              disabled={saving}
              value={draft.wakeupMode}
              onChange={(wakeupMode) => setDraft({ ...draft, wakeupMode })}
              options={[
                { value: "batch", label: bilingual("成批统一", "Batch") },
                { value: "individual", label: bilingual("逐个即时", "One by one") },
              ]}
            />
            <p className="field-hint" data-wake-hint={draft.wakeupMode}>{wakeHint}</p>
          </div>
        </div>

        <div className="field" style={{ marginBottom: 0 }}>
          <label className="field-label" htmlFor="react-strategy-prompt">{bilingual("给主 Agent 的调度要求提示词", "Scheduling prompt for the lead agent")}</label>
          <textarea id="react-strategy-prompt" className="textarea" rows={6} maxLength={4000} value={draft.prompt} disabled={saving}
            onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} />
        </div>
        {error ? <p className="strategy-error" role="alert">{error}</p> : null}
      </div>
    </ModalShell>
  );
}
