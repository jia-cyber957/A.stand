import { Icon } from "../../components/Icon";
import { notifyStore, openModal } from "../../store";
import { ModelPickerPopover } from "./ModelPickerPopover";
import type { PickerRequest } from "./ModelPickerPopover";
import {
  state, saveSettings, bilingual, API_TIERS, channelSource, mayUseChannel, defaultEntryConcurrency,
} from "./role-headless";

interface RoutingStripProps {
  picker: PickerRequest | null;
  onTogglePicker: (req: PickerRequest) => void;
  onClosePicker: () => void;
}

export function RoutingStrip({ picker, onTogglePicker, onClosePicker }: RoutingStripProps) {
  const cfg = state?.settings || {};
  const note = cfg.temporaryNote || "";
  const channels = cfg.channels || [];
  const revision = cfg.strategyRevision;

  const openNoteModal = () => {
    onClosePicker();
    openModal({ type: "routing-note", draft: note, revision });
  };

  const clearNote = async () => {
    if (!note) return;
    if (state?.settings) state.settings.temporaryNote = "";
    notifyStore();
    await saveSettings({ temporaryNote: "", expectedStrategyRevision: revision });
    notifyStore();
  };

  const clearFallbackTier = async (tier: string) => {
    if (!cfg.apiFallbacks?.[tier]) return;
    if (picker?.role === "fallback" && picker.tier === tier) onClosePicker();
    const optimistic = { ...(cfg.apiFallbacks || {}), [tier]: "" };
    if (state?.settings) state.settings.apiFallbacks = optimistic;
    notifyStore();
    await saveSettings({ apiFallbacks: { [tier]: "" }, expectedStrategyRevision: revision });
    notifyStore();
  };

  return (
    <section className="routing-strip">
      <div className="routing-note">
        <span className="routing-label">
          <Icon name="paperNote" size={14} />{bilingual("临时小纸条", "Temporary note")}
        </span>
        <div className={`note-entry ${note ? "active" : ""}`}>
          <button type="button" className="note-edit" data-action="edit-note" data-edit-note="1" title={note || bilingual("添加临时小纸条", "Add temporary note")} onClick={(e) => { e.stopPropagation(); openNoteModal(); }}>
            <Icon name={note ? "pin" : "plus"} size={14} />
            <span className="truncate">{note || bilingual("添加偏好", "Add a preference")}</span>
          </button>
          {note ? (
            <button
              type="button"
              className="note-remove"
              data-clear-note="1"
              aria-label={bilingual("撕掉纸条", "Remove note")}
              title={bilingual("撕掉纸条", "Remove note")}
              onClick={() => void clearNote()}
            >
              ×
            </button>
          ) : null}
        </div>
      </div>

      <div className="tier-settings">
        <span className="routing-label">
          <Icon name="shield" size={14} />{bilingual("API 保底", "Fallback")}
        </span>
        {API_TIERS.map((tier: string, index: number) => {
          const id = cfg.apiFallbacks?.[tier] || "";
          const entry = channelSource(channels, id);
          const label = !entry
            ? bilingual("未设", "None")
            : !mayUseChannel(entry.channel)
              ? bilingual("停用", "Disabled")
              : entry.model.modelName;
          const req: PickerRequest = {
            role: "fallback",
            index,
            tier,
            currentKey: id,
            revision,
          };
          const open = Boolean(picker && picker.role === "fallback" && picker.tier === tier);
          return (
            <div className="tier-slot" key={tier} style={{ display: "flex", alignItems: "center", gap: 2 }}>
              <button
                type="button"
                className={`tier-trigger${entry ? "" : " empty"}`}
                data-open-picker="fallback"
                data-tier={tier}
                aria-expanded={open}
                title={entry ? `${entry.channel.name} · ${entry.model.modelName}` : label}
                onClick={(e) => { e.stopPropagation(); onTogglePicker(req); }}
              >
                <b>{tier}</b><span className="truncate">{label}</span>
              </button>
              {entry ? (
                <button
                  type="button"
                  data-clear-tier={tier}
                  aria-label={`${tier} ${bilingual("清除", "Clear")}`}
                  title={bilingual("清除本档保底", "Clear fallback")}
                  onClick={(e) => { e.stopPropagation(); void clearFallbackTier(tier); }}
                  style={{ border: 0, background: "transparent", color: "var(--ink-3)", cursor: "pointer", padding: "0 3px", fontSize: 13, lineHeight: 1 }}
                >
                  ×
                </button>
              ) : null}
              {open && picker ? (
                <ModelPickerPopover request={picker} onClose={onClosePicker} defaultConcurrency={defaultEntryConcurrency()} />
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
