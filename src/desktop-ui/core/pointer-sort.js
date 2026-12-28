/**
 * Pointer Events list sorting — the single replacement for every HTML5 drag-and-drop
 * surface in the desktop console (WebView2 silently breaks native DnD).
 *
 * Features that every call site relies on:
 *   • `setPointerCapture` so the drag keeps tracking outside the source element,
 *   • a movement threshold so a plain click never turns into a drag,
 *   • a real placeholder that reserves the drop slot,
 *   • `Escape` / `pointercancel` cancels without persisting anything,
 *   • mouse, pen and touch (touched elements must set `touch-action: none`).
 *
 * The module is intentionally persistence-agnostic: `onDrop(order, meta)` receives the
 * final id order and each caller keeps its original API contract.
 */

const DRAGGING_CLASS = "pointer-sort-dragging";
const PLACEHOLDER_CLASS = "pointer-sort-placeholder";
const ACTIVE_CLASS = "pointer-sort-active";

/** Only one pointer drag may exist at a time, even across independent bindings. */
let active = null;
let clickGuardInstalled = false;
let suppressClickUntil = 0;

function isElement(node) {
  return Boolean(node && node.nodeType === 1 && typeof node.closest === "function");
}

function clickGuard(event) {
  if (Date.now() > suppressClickUntil) return;
  // A drag ends on pointerup, but the browser still dispatches a click right after it.
  event.preventDefault();
  event.stopPropagation();
}

function suppressNextClick() {
  suppressClickUntil = Date.now() + 450;
  if (clickGuardInstalled) return;
  clickGuardInstalled = true;
  document.addEventListener("click", clickGuard, true);
}

function visibleRects(node) {
  return Boolean(node?.getClientRects && node.getClientRects().length);
}

function restoreInlineStyle(node, saved) {
  if (saved === null) node.removeAttribute("style");
  else node.setAttribute("style", saved);
}

/** #42a — the floating drag item hangs off document.body so transformed/overflow ancestors can never clip or offset it. */
function dragHost() {
  return document.body || document.documentElement;
}

function restoreDragItem(state) {
  const { item, originParent, originNext } = state;
  if (!originParent || item.parentElement !== dragHost()) return;
  if (originNext && originNext.parentElement === originParent) {
    originParent.insertBefore(item, originNext);
  } else {
    originParent.appendChild(item);
  }
}

function clearActive() {
  if (!active) return;
  const state = active;
  active = null;
  try {
    state.captureEl?.releasePointerCapture?.(state.pointerId);
  } catch {
    /* capture may already be gone */
  }
  document.removeEventListener("keydown", state.onKeyDown, true);
  document.documentElement.classList.remove(ACTIVE_CLASS);
  if (!state.started) return;
  // Cancel/unbind: the item returns to its ORIGIN slot (originNext), not the placeholder's
  // current slot — the placeholder may have travelled across the list during the drag.
  restoreDragItem(state);
  state.placeholder?.remove();
  restoreInlineStyle(state.item, state.savedStyle);
  state.item.classList.remove(DRAGGING_CLASS);
}

function beginDrag(state, event) {
  const { item, container, config } = state;
  const rect = item.getBoundingClientRect();
  if (!rect.width && !rect.height) return false;
  state.started = true;
  state.savedStyle = item.getAttribute("style");
  state.previousOrder = [...container.querySelectorAll(config.itemSelector)]
    .map((node) => config.idOf(node))
    .filter(Boolean);
  state.grabX = event.clientX - rect.left;
  state.grabY = event.clientY - rect.top;

  const placeholder = document.createElement("div");
  placeholder.className = PLACEHOLDER_CLASS;
  const computed = getComputedStyle(item);
  placeholder.style.width = `${rect.width}px`;
  placeholder.style.height = `${rect.height}px`;
  placeholder.style.flex = "0 0 auto";
  placeholder.style.borderRadius = computed.borderRadius || "8px";
  placeholder.setAttribute("aria-hidden", "true");
  state.placeholder = placeholder;
  state.originParent = item.parentElement;
  state.originNext = item.nextElementSibling;
  item.parentElement?.insertBefore(placeholder, item);
  // Mount the floating item on document.body: fixed positioning inside a transformed or
  // overflow-clipping ancestor (scroll panes, cards) used to break ("断手") mid-drag.
  dragHost()?.appendChild(item);

  item.classList.add(DRAGGING_CLASS);
  item.style.position = "fixed";
  item.style.left = `${rect.left}px`;
  item.style.top = `${rect.top}px`;
  item.style.width = `${rect.width}px`;
  item.style.height = `${rect.height}px`;
  item.style.margin = "0";
  item.style.zIndex = "1000";
  item.style.pointerEvents = "none";
  item.style.boxSizing = "border-box";
  document.documentElement.classList.add(ACTIVE_CLASS);
  return true;
}

function moveDrag(state, event) {
  const { item, container, placeholder, config } = state;
  const x = event.clientX - state.grabX;
  const y = event.clientY - state.grabY;
  item.style.left = `${x}px`;
  item.style.top = `${y}px`;

  // Insert the placeholder before the first sibling whose midpoint is past the pointer.
  // Hidden entries (strategy overflow / collapsed pills) contribute no geometry and are skipped.
  const siblings = [...container.children].filter(
    (node) => node !== item && node !== placeholder && node.matches?.(config.itemSelector)
  );
  let before = null;
  for (const sibling of siblings) {
    if (!visibleRects(sibling)) continue;
    const rect = sibling.getBoundingClientRect();
    const past = config.axis === "x"
      ? event.clientX < rect.left + rect.width / 2
      : event.clientY < rect.top + rect.height / 2;
    if (past) {
      before = sibling;
      break;
    }
  }
  if (before) {
    if (placeholder.nextElementSibling !== before || placeholder.parentElement !== container) {
      container.insertBefore(placeholder, before);
    }
    return;
  }
  const last = siblings.filter(visibleRects).pop() || null;
  if (last) {
    if (placeholder.previousElementSibling !== last || placeholder.parentElement !== container) {
      container.insertBefore(placeholder, last.nextSibling);
    }
  } else if (placeholder.parentElement !== container) {
    container.insertBefore(placeholder, item);
  }
}

function finishDrag(state, event, cancelled) {
  if (!state.started) {
    clearActive();
    return;
  }
  const { item, container, placeholder, config } = state;
  const previousOrder = state.previousOrder || [];
  item.classList.remove(DRAGGING_CLASS);
  restoreInlineStyle(item, state.savedStyle);
  let order = previousOrder;
  if (!cancelled && placeholder) {
    // Materialise the placeholder position into the real DOM before reading the order.
    container.insertBefore(item, placeholder);
    order = [...container.querySelectorAll(config.itemSelector)]
      .map((node) => config.idOf(node))
      .filter(Boolean);
  }
  clearActive();
  config.onFinish?.();
  if (cancelled) return;
  if (!order.length || order.join("\u0000") === previousOrder.join("\u0000")) return;
  suppressNextClick();
  try {
    config.onDrop(order, {
      item,
      container,
      from: config.idOf(item),
      previousOrder,
      event,
    });
  } catch (err) {
    // Never let a persistence failure wedge the pointer state machine.
    console.error("[pointer-sort] onDrop failed", err);
  }
}

/**
 * @param {object} config
 *   itemSelector      sortable item selector (required)
 *   handleSelector    optional grip selector; omitted = drag the whole item
 *   containerSelector optional common ancestor selector (default: item.parentElement)
 *   axis              "x" | "y" (default "y")
 *   threshold         movement in px before a drag begins (default 5)
 *   idOf              item → stable id (required)
 *   onDrop            (orderedIds, meta) => void, called only when the order changed
 *   onFinish          () => void, called after any actual drag has restored the DOM
 *   isDisabled        () => boolean, evaluated on pointerdown
 *   ignoreSelector    elements inside the item that must not start a drag when no handle
 * @returns {() => void} unbind
 */
export function bindPointerSort(config) {
  if (!isElement(document.documentElement) || typeof config?.itemSelector !== "string") {
    return () => {};
  }
  const settings = {
    handleSelector: "",
    containerSelector: "",
    axis: "y",
    threshold: 5,
    isDisabled: () => false,
    ignoreSelector: "input, textarea, select, a, [contenteditable='true']",
    onDrop: () => {},
    ...config,
  };
  const threshold = Math.max(3, Number(settings.threshold) || 5);

  function onPointerDown(event) {
    if (active) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.isPrimary === false) return;
    const target = event.target;
    if (!isElement(target)) return;
    if (settings.isDisabled()) return;

    const handle = settings.handleSelector ? target.closest(settings.handleSelector) : null;
    if (settings.handleSelector && !handle) return;
    const item = (handle || target).closest(settings.itemSelector);
    if (!item) return;
    if (!settings.handleSelector && target.closest(settings.ignoreSelector)) return;
    const container = settings.containerSelector
      ? item.closest(settings.containerSelector)
      : item.parentElement;
    // The module reorders direct children of the scoped container; nested anchors are unsupported.
    if (!container || !container.contains(item) || item.parentElement !== container) return;

    const state = {
      pointerId: event.pointerId,
      captureEl: target,
      startX: event.clientX,
      startY: event.clientY,
      started: false,
      item,
      container,
      config: settings,
      placeholder: null,
      savedStyle: null,
      previousOrder: [],
      onKeyDown: null,
    };
    state.onKeyDown = (keyEvent) => {
      if (keyEvent.key !== "Escape" || active !== state) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      finishDrag(state, keyEvent, true);
    };
    active = state;
    try {
      target.setPointerCapture?.(event.pointerId);
    } catch {
      /* pointer capture is best-effort */
    }
    document.addEventListener("keydown", state.onKeyDown, true);
  }

  function onPointerMove(event) {
    if (!active || active.pointerId !== event.pointerId) return;
    if (!active.started) {
      const dx = event.clientX - active.startX;
      const dy = event.clientY - active.startY;
      if (Math.hypot(dx, dy) < threshold) return;
      if (!beginDrag(active, event)) {
        clearActive();
        return;
      }
    }
    event.preventDefault();
    moveDrag(active, event);
  }

  function onPointerUp(event) {
    if (!active || active.pointerId !== event.pointerId) return;
    finishDrag(active, event, false);
  }

  function onPointerCancel(event) {
    if (!active || active.pointerId !== event.pointerId) return;
    finishDrag(active, event, true);
  }

  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("pointermove", onPointerMove, { capture: true, passive: false });
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("pointercancel", onPointerCancel, true);

  return () => {
    if (active?.config === settings) clearActive();
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("pointercancel", onPointerCancel, true);
  };
}
