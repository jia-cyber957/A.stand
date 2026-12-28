import { iconSvg } from "./icons.js";
import { strategyName } from "../modals/strategy-modal.js";
import { bilingual, esc } from "./formatting.js";
import { scheduleRender, saveSettings } from "./ui-runtime.js";
import { state } from "./ui-state.js";

const MAX_VISIBLE_STRATEGIES = 5;
let moreOpen = false;
let pending = false;

export function closeStrategyPopover() {
  if (!moreOpen) return false;
  moreOpen = false;
  return true;
}

export function closeStrategyPopoverOutside(target) {
  return !target.closest("[data-strategy-more]") && closeStrategyPopover();
}

export function strategyInfo(label, details) {
  return `<details class="strategy-info">
    <summary title="${esc(details)}">${esc(label)} ${iconSvg("info", 14)}</summary>
    <div class="strategy-tooltip">${esc(details)}</div>
  </details>`;
}

export function renderStrategyCard() {
  const { activeStrategyId } = state.settings;
  const smartStrategies = Array.isArray(state.settings.smartStrategies) ? state.settings.smartStrategies : [];
  const active = smartStrategies.find((item) => item.id === activeStrategyId);
  const title = bilingual("智能选型策略", "Model-selection strategy");
  const prompt = typeof active?.prompt === "string" ? active.prompt.split("\n")[0] : "";
  const preview = active && (bilingual(active.description, active.descriptionEn ?? active.description) || prompt);
  const visible = smartStrategies.slice(0, MAX_VISIBLE_STRATEGIES);
  const overflow = smartStrategies.slice(MAX_VISIBLE_STRATEGIES);
  const activeInMore = overflow.some(item => item.id === activeStrategyId);
  const showMore = overflow.length > 0;
  return `<section class="card pad strategy-card" aria-label="${esc(title)}">
    <div class="strategy-head">
      <div class="row">
        <h2>${esc(title)}</h2>
        ${strategyInfo(bilingual("说明", "About"), bilingual(
          "主 Agent 综合实时额度与过期时间、策略提示词、T1～T4 梯队选型。",
          "The lead agent chooses from live quota and reset times, the strategy prompt, and model tiers T1–T4."
        ))}
      </div>
      <div class="row">
        <button class="btn xs" data-action="strategy-edit" ${active ? "" : "disabled"}>${iconSvg("edit", 14)} ${esc(bilingual("编辑策略", "Edit strategy"))}</button>
        <button class="btn xs" data-action="strategy-new">${iconSvg("plus", 14)} ${esc(bilingual("新建策略", "New strategy"))}</button>
      </div>
    </div>
    ${active ? `<div class="strategy-line" data-strategy-line>
      ${visible.map((item) => renderActivation(item, activeStrategyId)).join("")}
      ${showMore ? `<div class="strategy-more" data-strategy-more>
        <button class="btn xs" data-action="strategy-more" aria-pressed="${activeInMore}" aria-label="${esc(bilingual("更多策略", "More strategies"))}" aria-expanded="${moreOpen}" aria-controls="strategy-overflow">${esc(bilingual("更多", "More"))} (${overflow.length}) ▾</button>
        <div id="strategy-overflow" class="strategy-popover" ${moreOpen ? "" : "hidden"}>
          <div class="strategy-overflow-list">
            ${overflow.map((item) => renderOverflow(item, activeStrategyId)).join("")}
          </div>
          <button class="btn xs" data-action="strategy-new">${iconSvg("plus", 14)} ${esc(bilingual("新建自定义策略", "New custom strategy"))}</button>
        </div>
      </div>` : ""}
    </div>
    <p class="strategy-preview">${esc(preview || bilingual("当前策略没有简介。", "This strategy has no description."))}</p>`
      : `<p class="strategy-preview">${esc(bilingual("暂无策略。", "No strategies available."))}</p>`}
  </section>`;
}

function renderActivation(item, activeId) {
  const name = strategyName(item);
  return `<button class="btn xs strategy-pill strategy-pill-top" data-action="strategy-activate" data-strategy="${esc(item.id)}"
    aria-pressed="${item.id === activeId}" title="${esc(name)}" ${pending ? "disabled" : ""}><span class="strategy-grip" aria-hidden="true">${iconSvg("dots", 14)}</span>${esc(name)}</button>`;
}

function renderOverflow(item, activeId) {
  const edit = bilingual("编辑策略", "Edit strategy");
  return `<div class="strategy-option-row" data-strategy-row="${esc(item.id)}">
    ${renderActivation(item, activeId)}
    <button class="icon-btn sm plain strategy-row-edit" data-action="strategy-edit" data-strategy="${esc(item.id)}" title="${esc(edit)}" aria-label="${esc(edit)}">${iconSvg("edit", 14)}</button>
  </div>`;
}

/** No measuring needed any more: the visible capsules are equal-width flex items. */
export function layoutStrategies() {}

async function update(patch) {
  if (pending) return;
  pending = true;
  scheduleRender();
  try {
    await saveSettings(patch);
  } finally {
    pending = false;
    scheduleRender();
  }
}

export async function handleStrategyBarAction(action, target) {
  const id = target.dataset.strategy;
  switch (action) {
    case "strategy-more":
      moreOpen = !moreOpen;
      scheduleRender();
      return true;
    case "strategy-activate": {
      closeStrategyPopover();
      await update({ activeStrategyId: id });
      return true;
    }
    default:
      return false;
  }
}

export function bindStrategyEvents() {
  // The popover is nested, not a sibling list: retain both sets of real slots
  // during drag and project the final slot back to the store's move-before contract.
  let drag = null;
  let skipClick = false;
  document.addEventListener("click", event => {
    if (!skipClick || !event.detail) return;
    skipClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  document.addEventListener("pointerdown", event => {
    if (drag || pending || !event.isPrimary || event.button !== 0) return;
    skipClick = false;
    const source = event.target.closest(".strategy-line .strategy-pill:enabled");
    if (!source) return;
    const line = source.closest("[data-strategy-line]");
    drag = { pointer: event.pointerId, source, line, startX: event.clientX, startY: event.clientY,
      order: state.settings.smartStrategies.map(item => item.id), revision: state.settings.strategyRevision,
      popover: line.querySelector(".strategy-popover"), trigger: line.querySelector("[data-action=strategy-more]") };
    source.setPointerCapture(event.pointerId);
  }, true);

  function locate(event) {
    const { source, line, popover, trigger, order } = drag;
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    drag.target?.classList.remove("strategy-drop-target");
    drag.target = null;
    if (!hit || !line.contains(hit)) return;
    if (trigger?.contains(hit)) {
      popover.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      return;
    }
    const target = hit.closest(".strategy-option-row")?.querySelector(".strategy-pill") ||
      hit.closest(".strategy-pill");
    if (!target || source === target || !order.includes(target.dataset.strategy)) return;
    drag.target = target;
    target.classList.add("strategy-drop-target");
  }

  document.addEventListener("pointermove", event => {
    if (!drag || event.pointerId !== drag.pointer) return;
    const { source, startX, startY } = drag;
    if (!drag.ghost) {
      if (Math.hypot(event.clientX-startX, event.clientY-startY) < 5) return;
      const bounds = source.getBoundingClientRect();
      const ghost = document.createElement("span");
      ghost.className = "btn xs strategy-pill strategy-ghost pointer-sort-dragging";
      ghost.textContent = source.title;
      ghost.setAttribute("aria-hidden", "true");
      ghost.style.width = bounds.width + "px";
      ghost.style.height = bounds.height + "px";
      document.body.append(ghost);
      drag.ghost = ghost;
      source.classList.add("strategy-drag-source");
      document.documentElement.classList.add("pointer-sort-active");
    }
    event.preventDefault();
    drag.ghost.style.left = event.clientX + "px";
    drag.ghost.style.top = event.clientY + "px";
    locate(event);
  }, { capture:true, passive:false });

  function finish(commit) {
    if (!drag) return;
    const { source, target, order, pointer, popover, trigger, revision, ghost } = drag;
    drag = null;
    if (source.hasPointerCapture(pointer)) source.releasePointerCapture(pointer);
    if (!ghost) return;
    skipClick = true;
    ghost.remove();
    source.classList.remove("strategy-drag-source");
    target?.classList.remove("strategy-drop-target");
    document.documentElement.classList.remove("pointer-sort-active");
    if (popover) {
      popover.hidden = !moreOpen;
      trigger.setAttribute("aria-expanded", String(moreOpen));
    }
    if (!commit || !target) { scheduleRender(); return; }
    const id = source.dataset.strategy;
    const slot = order.indexOf(target.dataset.strategy);
    const beforeId = order.filter(other => other !== id)[slot] || null;
    void update({ strategy: { op:"move", id, beforeId }, expectedStrategyRevision:revision });
  }
  document.addEventListener("pointerup", event => {
    if (event.pointerId !== drag?.pointer) return;
    if (drag.ghost) locate(event);
    finish(true);
  }, true);
  for (const type of ["pointercancel","lostpointercapture"]) {
    document.addEventListener(type, event => {
      if (event.pointerId === drag?.pointer) finish(false);
    }, true);
  }
  window.addEventListener("blur", () => finish(false));
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !drag) return;
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  }, true);
}
