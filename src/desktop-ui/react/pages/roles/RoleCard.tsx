import { useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { t } from "../../../core/translations.js";
import { showToast } from "../../../core/ui-runtime.js";
import { notifyStore } from "../../store";
import { QueueRow } from "./QueueRow";
import { ModelPickerPopover } from "./ModelPickerPopover";
import type { PickerRequest } from "./ModelPickerPopover";
import type { ConcTarget } from "./ConcurrencyPopover";
import {
  state, ui, saveSettings, bilingual, roleName, roleQueue, runRoleAction, defaultEntryConcurrency,
} from "./role-headless";

interface RoleCardProps {
  role: "oracle" | "hephaestus";
  picker: PickerRequest | null;
  onTogglePicker: (req: PickerRequest) => void;
  onClosePicker: () => void;
  concTarget: ConcTarget | null;
  onOpenConc: (target: ConcTarget | null) => void;
}

export function RoleCard({ role, picker, onTogglePicker, onClosePicker, concTarget, onOpenConc }: RoleCardProps) {
  const isOracle = role === "oracle";
  const otherRole = isOracle ? "hephaestus" : "oracle";
  const cfg = state?.settings?.roles?.[role] || {};
  const queue = roleQueue(role);
  const [expanded, setExpanded] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [draft, setDraft] = useState<string>(() => cfg.customRules ?? "");
  const [savingRules, setSavingRules] = useState(false);
  const composingRef = useRef(false);
  const dirtyRef = useRef(false);

  if (!composingRef.current && !dirtyRef.current && draft !== (cfg.customRules ?? "") && !savingRules) {
    setDraft(cfg.customRules ?? "");
  }

  const effortRaw = cfg.effort;
  const effort = ["low", "medium", "high", "max"].includes(effortRaw) ? effortRaw : effortRaw === "off" ? "low" : "medium";
  const rules = draft;

  const setEffort = (next: string) => {
    if (state?.settings?.roles?.[role]) state.settings.roles[role].effort = next;
    notifyStore();
    void saveSettings({ roles: { [role]: { effort: next } } }).then(() => notifyStore());
  };

  const saveRules = async () => {
    if (savingRules) return;
    setSavingRules(true);
    ui.rulesSaving = true;
    try {
      const ok = await saveSettings({ roles: { [role]: { customRules: rules } } });
      if (ok) {
        dirtyRef.current = false;
        showToast(t("saved"));
      }
    } finally {
      setSavingRules(false);
      ui.rulesSaving = false;
      notifyStore();
    }
  };

  const addReq: PickerRequest = { role, index: queue.length, currentKey: "" };
  const addPickerOpen = Boolean(picker && picker.role === role && picker.index === queue.length);

  return (
    <div className={`card role-card ${isOracle ? "oracle" : "hephaestus"}`} data-role-card={role}>
      <div className="role-head">
        <div className="role-avatar"><Icon name={isOracle ? "oracle" : "hephaestus"} size={18} /></div>
        <div className="role-head-main">
          <div className="role-name">{roleName(role)}</div>
          <div className="role-sub">{isOracle ? t("roleOracleSub") : t("roleHephaestusSub")}</div>
        </div>
        <span className={`tag ${isOracle ? "blue" : "violet"}`}>{isOracle ? t("roleOracleBadge") : t("roleHephaestusBadge")}</span>
      </div>
      <div className="role-desc">{isOracle ? t("roleOracleDesc") : t("roleHephaestusDesc")}</div>

      <div className="role-body">
        <div className="field">
          <div className="strategy-head queue-head">
            <div className="field-label">{bilingual("可用模型池（按梯队与标签智能选型）", "Available model pool (smart selection by tier & tags)")}</div>
            <div className="row" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <details className="strategy-info">
                <summary title={bilingual("T1 顶尖 · T2 主力 · T3 保底 · T4 免费。梯队与标签用于智能选型，列表平铺不分顺位。", "Tiers guide selection.")}>
                  {bilingual("梯队说明", "Tier guide")} <Icon name="info" size={14} />
                </summary>
                <div className="strategy-tooltip">
                  {bilingual("T1 顶尖 · T2 主力 · T3 保底 · T4 免费。梯队与标签用于智能选型，列表平铺不分顺位。", "T1 Top · T2 Core · T3 Fallback · T4 Free.")}
                </div>
              </details>
              <button
                type="button"
                className="btn xs"
                data-sync-role={role}
                disabled={Boolean(ui.queueSaving) || !queue.length}
                onClick={() => void runRoleAction("sync-role-queue", { role })}
              >
                <Icon name="copy" size={14} /> {bilingual(`同步至${roleName(otherRole)}`, `Sync to ${roleName(otherRole)}`)}
              </button>
            </div>
          </div>

          <div className="queue-list" data-role-queue={role}>
            {queue.length ? (
              (expanded ? queue : queue.slice(0, 4)).map((id, index) => {
                const rowPickerOpen = Boolean(picker && picker.role === role && picker.index === index);
                return (
                  <QueueRow
                    key={`${id}:${index}`}
                    role={role}
                    queueKey={id}
                    index={index}
                    pickerOpen={rowPickerOpen}
                    pickerRequest={rowPickerOpen ? picker : null}
                    onTogglePicker={onTogglePicker}
                    onClosePicker={onClosePicker}
                    concTarget={concTarget}
                    onOpenConc={onOpenConc}
                  />
                );
              })
            ) : (
              <div className="queue-item"><span className="queue-model-meta">{t("noModel")}</span></div>
            )}

            {queue.length > 4 ? (
              <button
                type="button"
                className="queue-more"
                data-expand-queue={role}
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? bilingual("收起 ▴", "Collapse ▴") : bilingual(`展开其余 ${queue.length - 4} 个 ▾`, `Show ${queue.length - 4} more ▾`)}
              </button>
            ) : null}

            <div className="queue-item-wrap">
              <button
                type="button"
                className="add-slot-btn"
                data-open-picker="add"
                data-add-fallback={role}
                aria-expanded={addPickerOpen}
                onClick={(e) => { e.stopPropagation(); onTogglePicker(addReq); }}
              >
                <Icon name="plus" size={14} /> {t("addFallback")}
              </button>
              {addPickerOpen && picker ? (
                <ModelPickerPopover request={picker} onClose={onClosePicker} defaultConcurrency={defaultEntryConcurrency()} />
              ) : null}
            </div>
          </div>
        </div>

        <div className="field">
          <div className="field-label">{t("reasoningEffort")}</div>
          <div className="seg block" role="group" aria-label={t("reasoningEffort")}>
            {([
              ["low", t("effortLow")],
              ["medium", t("effortMedium")],
              ["high", t("effortHigh")],
              ["max", t("effortMax")],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`seg-btn ${effort === value ? "active" : ""}`}
                data-role-effort={value}
                aria-pressed={effort === value}
                onClick={() => setEffort(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <button
            type="button"
            className={`disclosure ${rulesOpen ? "open" : ""}`}
            aria-expanded={rulesOpen}
            data-toggle-rules={role}
            onClick={() => setRulesOpen((v) => !v)}
          >
            <Icon name="chevronRight" size={14} />
            <span>{t("customRules")}</span>
            {rules.trim() ? <span className="tag plain">{t("customRulesConfigured")}</span> : null}
          </button>
          {rulesOpen ? (
            <div className="stack" style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              <textarea
                className="textarea"
                rows={4}
                maxLength={4000}
                autoComplete="off"
                spellCheck={false}
                data-rules-textarea={role}
                placeholder={t("customRulesDesc")}
                value={rules}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={(e) => {
                  composingRef.current = false;
                  dirtyRef.current = true;
                  setDraft(e.currentTarget.value);
                }}
                onChange={(e) => { dirtyRef.current = true; setDraft(e.target.value); }}
              />
              <div className="row" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="field-hint" style={{ flex: 1 }}>{t("customRulesDesc")}</span>
                <button type="button" className="btn xs primary" disabled={savingRules} onClick={() => void saveRules()}>
                  {savingRules ? t("loading") : t("saveRules")}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
