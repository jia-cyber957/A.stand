import { state as legacyState } from "../../../core/ui-state.js";
import { Icon } from "../../components/Icon";
import { useStoreSnapshot } from "../../store";
import { allDiscoveredModels, dedupeDiscoveredModels, L, modelPillLabels } from "./detail-data";

export function CliModelsSection({
  eid, modelTab, onTabChange, selectedSet, onToggle, onBulk, onRefresh, refreshing, onSave, saving,
}: {
  eid: string;
  modelTab: "all" | "selected";
  onTabChange: (tab: "all" | "selected") => void;
  selectedSet: Set<string>;
  onToggle: (id: string) => void;
  onBulk: (all: boolean) => void;
  onRefresh: () => void;
  refreshing: boolean;
  onSave: () => void;
  saving: boolean;
}) {
  useStoreSnapshot();
  const st = legacyState || {};
  const discovered = dedupeDiscoveredModels(allDiscoveredModels(st, eid)) as any[];
  const baseNameOf = (m: any) => (m.displayName || m.modelName || m.id);
  const baseNameZhOf = (m: any) => (m.displayNameZh || m.displayName || m.modelName || m.id);
  const isEnglish = st.settings?.lang === "en";
  const pillLabels = modelPillLabels(discovered, isEnglish ? baseNameOf : baseNameZhOf, st.settings?.pricing?.models) as string[];
  const labelById = new Map<string, string>(discovered.map((m, i) => [m.id, pillLabels[i] || baseNameZhOf(m)]));
  const selSet = selectedSet;
  const list = modelTab === "selected" ? discovered.filter((m) => selSet.has(m.id)) : discovered;
  const selectedCount = discovered.filter((m) => selSet.has(m.id)).length;

  return (
    <div className="stack" style={{ gap: 9 }} data-cli-models-section="">
      <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <div className="seg" role="tablist">
          <button type="button" className={`seg-btn${modelTab === "all" ? " active" : ""}`} role="tab" aria-selected={modelTab === "all"} data-cd-tab="all" onClick={() => onTabChange("all")}>
            {L("全部", "All")} ({discovered.length})
          </button>
          <button type="button" className={`seg-btn${modelTab === "selected" ? " active" : ""}`} role="tab" aria-selected={modelTab === "selected"} data-cd-tab="selected" onClick={() => onTabChange("selected")}>
            {L("已选", "Selected")} ({selectedCount})
          </button>
        </div>
        <div className="spacer" />
        {discovered.length ? (
          <>
            <button type="button" className="btn xs" data-cd-bulk="all" onClick={() => onBulk(true)}>{L("全选", "Select all")}</button>
            <button type="button" className="btn xs" data-cd-bulk="none" onClick={() => onBulk(false)}>{L("清空", "Clear")}</button>
          </>
        ) : null}
        <button type="button" className="btn xs primary" data-cd-save-whitelist="" disabled={saving} onClick={onSave}>
          {saving ? L("保存中…", "Saving…") : L("保存白名单", "Save whitelist")}
        </button>
      </div>
      <div className="field-hint">{L(`已启用 ${selectedCount} / ${discovered.length} 个模型`, `${selectedCount} / ${discovered.length} models enabled`)}</div>
      {list.length ? (
        <div className="cli-model-pills">
          {list.map((m) => {
            const checked = selSet.has(m.id);
            return (
              <button key={m.id} type="button" className={`cli-model-pill${checked ? " selected" : ""}`} aria-pressed={checked} data-model={m.id} onClick={() => onToggle(m.id)}>
                <span>{checked ? "✓" : "+"}</span>
                <span>{labelById.get(m.id) || m.id}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="field-hint" style={{ padding: "4px 0" }}>{discovered.length
          ? L("尚未勾选任何模型，切回「全部」点击即可启用。", "No models enabled yet — switch to All and click to enable.")
          : L("尚未发现可用模型：请先完成登录后点「重新获取模型」。", "No models discovered yet — sign in, then click Refresh models.")}</div>
      )}
      <div className="row" style={{ gap: 8, flexWrap: "wrap", paddingTop: 2 }}>
        <button type="button" className="btn xs" data-cd-refresh-models="" disabled={refreshing} aria-busy={refreshing} onClick={onRefresh}>
          <Icon name="refresh" size={13} /> {refreshing ? L("正在获取模型…", "Loading models…") : L("重新获取模型", "Refresh models")}
        </button>
      </div>
    </div>
  );
}
