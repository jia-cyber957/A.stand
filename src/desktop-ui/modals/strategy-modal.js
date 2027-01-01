import { iconSvg } from "../core/icons.js";
import { bilingual, esc, modalHeader, overlayShell } from "../core/formatting.js";
import { t } from "../core/translations.js";
import { api, applyPayload, closeModal, openModal, scheduleRender, showToast } from "../core/ui-runtime.js";
import { state, ui } from "../core/ui-state.js";

export function strategyName(strategy) {
  return bilingual(strategy.name, strategy.nameEn || strategy.name);
}

function fields(strategy) {
  return {
    name: strategy?.name ?? "",
    description: strategy?.description ?? "",
    prompt: strategy?.prompt ?? "",
    wakeupMode: strategy?.wakeupMode === "individual" ? "individual" : "batch",
  };
}

function renderDispatchControls(draft, disabled) {
  const wakeup = draft.wakeupMode === "individual" ? "individual" : "batch";
  const wakeupHint = wakeup === "individual"
    ? bilingual("任意子任务完工即刻唤醒主脑，适合单路探索或低并发场景。", "Wake the lead as soon as each subtask finishes — best for exploration or light parallelism.")
    : t("wakeBatchLockedHint");
  return `<div class="strategy-controls" aria-label="${esc(bilingual("调度控制", "Dispatch controls"))}">
    <div class="strategy-control-card strategy-wake-box">
      <div class="strategy-control-head"><span>${esc(bilingual("多路唤醒方式", "Wake-up mode"))}</span></div>
      <div class="seg block strategy-control-seg">
        <button type="button" class="seg-btn ${wakeup === "batch" ? "active" : ""}" data-action="strategy-wakeup" data-value="batch" aria-pressed="${wakeup === "batch"}" ${disabled}>${esc(bilingual("成批统一", "Batch"))}</button>
        <button type="button" class="seg-btn ${wakeup === "individual" ? "active" : ""}" data-action="strategy-wakeup" data-value="individual" aria-pressed="${wakeup === "individual"}" ${disabled}>${esc(bilingual("逐个即时", "One by one"))}</button>
      </div>
      <p class="field-hint">${esc(wakeupHint)}</p>
    </div>
  </div>`;
}

function editStrategy(id) {
  const settings = state?.settings;
  const strategy = id && settings?.smartStrategies.find((item) => item.id === id);
  openModal({ type: "strategy", id: strategy?.id, draft: fields(strategy) });
}

function renderDeleteConfirmation(modal, strategy, activeStrategyId) {
  const title = bilingual("删除策略？", "Delete strategy?");
  const name = strategyName(strategy);
  const consequences = strategy.id === activeStrategyId
    ? bilingual("删除后将自动切回「均衡主力」。", "Balanced will take effect after deletion.")
    : bilingual("当前生效策略不变。", "The active strategy will not change.");
  const disabled = modal.saving ? "disabled" : "";
  return overlayShell(`<div class="modal narrow" role="alertdialog" aria-modal="true" aria-label="${esc(title)}" aria-describedby="strategy-delete-warning">
    ${modalHeader(title, "", "strategy-delete-cancel")}
    <div class="modal-body">
      <p id="strategy-delete-warning" style="margin:0;overflow-wrap:anywhere">${esc(bilingual(
        `确定删除「${name}」？此操作不可撤销。${consequences}`,
        `Delete “${name}”? This cannot be undone. ${consequences}`))}</p>
      ${modal.error ? `<p class="strategy-error" role="alert">${esc(modal.error)}</p>` : ""}
    </div>
    <div class="modal-foot">
      <div class="spacer"></div>
      <button type="button" class="btn" data-action="strategy-delete-cancel" data-delete-cancel ${disabled}>${esc(t("cancel"))}</button>
      <button type="button" class="btn danger" data-action="strategy-delete-confirm" ${disabled}>${esc(modal.saving ? t("loading") : bilingual("确认删除", "Confirm deletion"))}</button>
    </div>
  </div>`);
}

export function renderStrategyModal(modal) {
  const { smartStrategies, activeStrategyId } = state.settings;
  const strategy = smartStrategies.find((item) => item.id === modal.id);
  if (modal.confirmDelete && strategy && strategy.builtin !== true) {
    return renderDeleteConfirmation(modal, strategy, activeStrategyId);
  }
  const disabled = modal.saving ? "disabled" : "";
  const title = strategy
    ? bilingual("编辑智能选型策略", "Edit selection strategy")
    : bilingual("新建智能选型策略", "New selection strategy");
  const kind = (item) => item.builtin === true ? bilingual("内置策略", "Built-in") : bilingual("自定义", "Custom");
  const active = bilingual("当前生效", "Active");
  const newStrategy = bilingual("+ 新建", "+ New");
  return overlayShell(`<div class="modal strategy-modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    ${modalHeader(title)}
    <div class="modal-body strategy-modal-body">
      <div class="strategy-editor-picker">
        <label for="strategy-edit-select">${esc(bilingual("选择要编辑的策略", "Choose strategy to edit"))}</label>
        <div class="row">
          <select class="input" id="strategy-edit-select" data-strategy-picker ${disabled}>
            <option value="" ${strategy ? "" : "selected"}>${esc(bilingual("新建自定义策略", "New custom strategy"))}</option>
            ${smartStrategies.map((item) => `<option value="${esc(item.id)}" ${item.id === modal.id ? "selected" : ""}>${esc(strategyName(item))} · ${esc(kind(item))}${item.id === activeStrategyId ? ` · ${esc(active)}` : ""}</option>`).join("")}
          </select>
          <button class="btn" data-action="strategy-new" ${disabled}>${esc(newStrategy)}</button>
        </div>
        <div class="strategy-editor-meta">
          ${strategy ? `<span class="tag plain">${esc(kind(strategy))}</span>` : ""}
          ${strategy?.id === activeStrategyId ? `<span class="tag green">${esc(active)}</span>` : ""}
          <span class="field-hint">${esc(bilingual("切换编辑对象不会改变当前生效策略。", "Changing the editor selection leaves the active strategy in place."))}</span>
        </div>
      </div>
      ${renderField("name", bilingual("策略名称", "Strategy name"), modal.draft.name, 60, disabled)}
      ${renderField("description", bilingual("一句话简介", "Short description"), modal.draft.description, 180, disabled)}
      ${renderDispatchControls(modal.draft, disabled)}
      ${renderField("prompt", bilingual("给主 Agent 的调度要求提示词", "Scheduling prompt for the lead agent"), modal.draft.prompt, 4000, disabled)}
      ${modal.error ? `<p class="strategy-error" role="alert">${esc(modal.error)}</p>` : ""}
    </div>
    <div class="modal-foot">
      ${strategy ? `<button class="btn ${strategy.builtin === true ? "" : "danger"}" data-action="${strategy.builtin === true ? "strategy-restore" : "strategy-delete"}" ${disabled}>
        ${iconSvg(strategy.builtin === true ? "refresh" : "trash", 14)}
        ${esc(strategy.builtin === true ? t("resetDefault") : bilingual("删除策略", "Delete strategy"))}
      </button>` : ""}
      <div class="spacer"></div>
      <button class="btn" data-action="close-modal">${esc(t("cancel"))}</button>
      <button class="btn primary" data-action="strategy-save" ${disabled}>${esc(modal.saving ? t("loading") : bilingual("保存策略", "Save strategy"))}</button>
    </div>
  </div>`);
}

function renderField(key, label, value, limit, disabled) {
  const attrs = `id="strategy-${key}" data-strategy-field="${key}" data-focus-key="strategy-${key}" autocomplete="off" spellcheck="false" maxlength="${limit}" ${disabled}`;
  return `<div class="field">
    <label class="field-label" for="strategy-${key}">${esc(label)}</label>
    ${key === "prompt"
      ? `<textarea class="textarea" rows="6" ${attrs}>${esc(value)}</textarea>`
      : `<input class="input" type="text" value="${esc(value)}" ${attrs} ${key === "name" ? "required" : ""}>`}
  </div>`;
}

export function handleStrategyInput(el) {
  const key = el.dataset.strategyField;
  if (!key || ui.modal?.type !== "strategy") return false;
  ui.modal.draft[key] = el.value;
  if (ui.modal.error) {
    ui.modal.error = "";
    scheduleRender();
  }
  return true;
}

export function handleStrategyChange(el) {
  if (el.dataset.strategyPicker === undefined || ui.modal?.type !== "strategy") return false;
  editStrategy(el.value);
  return true;
}

async function submitStrategy(modal, op) {
  modal.saving = true;
  modal.error = "";
  scheduleRender();
  try {
    const strategy = { op, id: modal.id };
    if (op === "edit" || op === "create") {
      const { name, description, prompt, wakeupMode } = modal.draft;
      Object.assign(strategy, { name, description, prompt, wakeupMode });
    }
    const result = await api("/api/settings", { method: "POST", body: { strategy } });
    applyPayload(result);
    if (ui.modal === modal) {
      if (op === "restore") editStrategy(modal.id);
      else closeModal();
    }
    const message = op === "restore" ? bilingual("已恢复默认策略", "Strategy defaults restored")
      : op === "delete" ? bilingual("已删除策略", "Strategy deleted") : t("saved");
    showToast(message);
  } catch (err) {
    modal.error = err?.message || t("saveFailed");
  } finally {
    modal.saving = false;
    scheduleRender();
  }
}

export async function handleStrategyAction(action, target) {
  if (action === "strategy-edit" || action === "strategy-new") {
    editStrategy(action === "strategy-new" ? "" : target.dataset.strategy || state.settings.activeStrategyId);
    return true;
  }
  const modal = ui.modal;
  if (modal?.type !== "strategy" || modal.saving) return false;
  if (modal.confirmDelete) {
    if (action === "strategy-delete-cancel") {
      modal.confirmDelete = false;
      modal.error = "";
      scheduleRender();
      return true;
    }
    if (action !== "strategy-delete-confirm") return false;
    const selected = state.settings.smartStrategies.find((item) => item.id === modal.id);
    if (selected && selected.builtin !== true) await submitStrategy(modal, "delete");
    return true;
  }
  if (action === "strategy-wakeup") {
    modal.draft.wakeupMode = target.dataset.value === "individual" ? "individual" : "batch";
    scheduleRender();
  } else if (action === "strategy-delete") {
    const selected = state.settings.smartStrategies.find((item) => item.id === modal.id);
    if (!selected || selected.builtin === true) return true;
    modal.confirmDelete = true;
    modal.error = "";
    scheduleRender();
  } else if (action === "strategy-restore") {
    await submitStrategy(modal, "restore");
  } else if (action === "strategy-save") {
    const key = modal.draft.name.trim().toLowerCase();
    const duplicate = state.settings.smartStrategies.some((item) => item.id !== modal.id &&
      [item.name, item.nameEn].some((name) => name?.toLowerCase() === key));
    if (!key || duplicate) {
      modal.error = duplicate
        ? bilingual("已有同名策略。", "A strategy with this name already exists.")
        : bilingual("请输入策略名称。", "Enter a strategy name.");
      scheduleRender();
    } else {
      await submitStrategy(modal, modal.id ? "edit" : "create");
    }
  } else {
    return false;
  }
  return true;
}
