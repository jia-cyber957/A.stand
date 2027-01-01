import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { closeStrategyPopover } from "../../../core/strategy-bar.js";
import { notifyStore, openModal } from "../../store";
import { state, saveSettings, bilingual } from "./role-headless";
import type { StrategyItem } from "../../types";

function displayName(item: StrategyItem): string {
  return bilingual(item.name, item.nameEn || item.name);
}

function draftFor(item?: StrategyItem) {
  return {
    name: item?.name ?? "",
    description: item?.description ?? "",
    prompt: item?.prompt ?? "",
    wakeupMode: item?.wakeupMode === "individual" ? "individual" : "batch",
  };
}

/** Top 5 strategy capsules + 更多 (N) ▾ overflow popover + cross-zone pointer drag reorder. */
export function StrategyBarCard() {
  const [moreOpen, setMoreOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const popRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);

  const settings = state?.settings || {};
  const strategies: StrategyItem[] = Array.isArray(settings.smartStrategies) ? settings.smartStrategies : [];
  const activeId = settings.activeStrategyId || "";
  const active = strategies.find((item) => item.id === activeId);
  const visible = strategies.slice(0, 5);
  const overflow = strategies.slice(5);
  const activeInMore = overflow.some((item) => item.id === activeId);

  // Keep DOM hidden in sync even after the shared drag helper toggles `hidden` mid-drag.
  useEffect(() => {
    if (popRef.current) popRef.current.hidden = !moreOpen;
  });

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target || moreRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  const openEditor = (id?: string) => {
    setMoreOpen(false);
    closeStrategyPopover();
    const target = id ? strategies.find((item) => item.id === id) : undefined;
    openModal({ type: "strategy", id: target?.id, draft: draftFor(target) });
  };

  const activate = async (id: string) => {
    if (pending || id === activeId) {
      setMoreOpen(false);
      return;
    }
    setPending(true);
    closeStrategyPopover();
    setMoreOpen(false);
    if (state?.settings) state.settings.activeStrategyId = id;
    notifyStore();
    try {
      await saveSettings({ activeStrategyId: id });
    } finally {
      setPending(false);
      notifyStore();
    }
  };

  const preview = active
    ? bilingual(active.description, active.descriptionEn ?? active.description) ||
      (typeof active.prompt === "string" ? active.prompt.split("\n")[0] : "")
    : "";

  return (
    <section className="card pad strategy-card" aria-label={bilingual("智能选型策略", "Model-selection strategy")}>
      <div className="strategy-head">
        <div className="row" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <h2>{bilingual("智能选型策略", "Model-selection strategy")}</h2>
          <details className="strategy-info">
            <summary title={bilingual("主 Agent 综合实时额度与过期时间、策略提示词、T1～T4 梯队选型。", "Strategy guide")}>
              {bilingual("说明", "About")} <Icon name="info" size={14} />
            </summary>
            <div className="strategy-tooltip">
              {bilingual("主 Agent 综合实时额度与过期时间、策略提示词、T1～T4 梯队选型。", "The lead agent chooses from live quota and reset times, the strategy prompt, and model tiers T1–T4.")}
            </div>
          </details>
        </div>
        <div className="row" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button type="button" className="btn xs strategy-edit-btn" data-action="strategy-edit" data-open-strategy-edit="1" disabled={!active} onClick={(e) => { e.stopPropagation(); openEditor(active?.id); }}>
            <Icon name="edit" size={14} /> {bilingual("编辑策略", "Edit strategy")}
          </button>
          <button type="button" className="btn xs strategy-new-btn" data-action="strategy-new" data-open-strategy-new="1" onClick={(e) => { e.stopPropagation(); openEditor(); }}>
            <Icon name="plus" size={14} /> {bilingual("新建策略", "New strategy")}
          </button>
        </div>
      </div>

      {strategies.length ? (
        <>
          <div className="strategy-line" data-strategy-line>
            {visible.map((item) => (
              <button
                key={item.id}
                type="button"
                className="btn xs strategy-pill strategy-pill-top"
                data-strategy={item.id}
                aria-pressed={item.id === activeId}
                title={displayName(item)}
                disabled={pending}
                onClick={(e) => { e.stopPropagation(); void activate(item.id); }}
              >
                <span className="strategy-grip" aria-hidden="true"><Icon name="dots" size={14} /></span>
                {displayName(item)}
              </button>
            ))}
            {overflow.length ? (
              <div className="strategy-more" data-strategy-more ref={moreRef}>
                <button
                  type="button"
                  className="btn xs"
                  data-action="strategy-more"
                  aria-pressed={activeInMore}
                  aria-label={bilingual("更多策略", "More strategies")}
                  aria-expanded={moreOpen}
                  aria-controls="strategy-overflow"
                  onClick={(e) => { e.stopPropagation(); setMoreOpen((v) => !v); }}
                >
                  {bilingual("更多", "More")} ({overflow.length}) ▾
                </button>
                <div id="strategy-overflow" ref={popRef} className="strategy-popover" hidden={!moreOpen}>
                  <div className="strategy-overflow-list">
                    {overflow.map((item) => (
                      <div key={item.id} className="strategy-option-row" data-strategy-row={item.id}>
                        <button
                          type="button"
                          className="btn xs strategy-pill"
                          data-strategy={item.id}
                          aria-pressed={item.id === activeId}
                          title={displayName(item)}
                          disabled={pending}
                          onClick={(e) => { e.stopPropagation(); void activate(item.id); }}
                        >
                          <span className="strategy-grip" aria-hidden="true"><Icon name="dots" size={14} /></span>
                          {displayName(item)}
                        </button>
                        <button
                          type="button"
                          className="icon-btn sm plain strategy-row-edit"
                          data-action="strategy-edit"
                          data-strategy={item.id}
                          title={bilingual("编辑策略", "Edit strategy")}
                          aria-label={bilingual("编辑策略", "Edit strategy")}
                          onClick={(e) => { e.stopPropagation(); openEditor(item.id); }}
                        >
                          <Icon name="edit" size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}
          </div>
          <p className="strategy-preview" data-strategy-preview="1">
            {preview || bilingual("当前策略没有简介。", "This strategy has no description.")}
          </p>
        </>
      ) : (
        <p className="strategy-preview">{bilingual("暂无策略。", "No strategies available.")}</p>
      )}
    </section>
  );
}
