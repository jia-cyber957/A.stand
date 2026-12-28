const SCROLL_PRESERVE_SELECTORS = [
  ".nav",
  ".modal-body",
  ".cli-preset-list",
  ".cascade-left",
  ".cascade-right",
  ".picker-list",
  ".model-check-grid",
  ".prompt-box",
  ".code-box",
  ".json-box",
];

export function captureInnerScrolls(root) {
  const saved = [];
  for (const sel of SCROLL_PRESERVE_SELECTORS) {
    const nodes = root.querySelectorAll(sel);
    nodes.forEach((node, idx) => {
      if (node.scrollTop > 0 || node.scrollLeft > 0) {
        saved.push({ sel, idx, top: node.scrollTop, left: node.scrollLeft });
      }
    });
  }
  return saved;
}

export function restoreInnerScrolls(root, saved) {
  for (const item of saved) {
    const nodes = root.querySelectorAll(item.sel);
    const node = nodes[item.idx];
    if (!node) continue;
    if (item.top > 0) node.scrollTop = item.top;
    if (item.left > 0) node.scrollLeft = item.left;
  }
}

export function cssEscape(value) {
  return String(value).replace(/["\\]/g, "\\$&");
}

/* ==========================================================================
   #44 — IME composition guard.

   An SSE-driven zone re-render used to replace the very input/textarea the
   user was composing into (拼音/语音), killing the candidate window and the
   selection. Composition is now tracked explicitly: while any element is
   composing, renders still run (ui-runtime) and only the partition renderer's
   zone/shell holding that element is deferred. The draft itself is
   tracked by the existing input handlers, so the post-composition render
   draws from the current draft model — structure redraw and draft survival
   stay decoupled, and SSE keeps flowing (no global freeze).
   ========================================================================== */
const composingElements = new Set();
const compositionIdleSubscribers = new Set();

function pruneComposing() {
  for (const el of composingElements) {
    // Only prune on positive evidence of detachment; stub/unknown nodes stay.
    if (el && el.isConnected === false) composingElements.delete(el);
  }
}

export function isComposing() {
  pruneComposing();
  return composingElements.size > 0;
}

export function composingContains(root) {
  if (!root) return false;
  pruneComposing();
  for (const el of composingElements) {
    if (el === root) return true;
    if (typeof root.contains === "function" && root.contains(el)) return true;
  }
  return false;
}

export function trackCompositionStart(el) {
  if (el) composingElements.add(el);
}

export function trackCompositionEnd(el) {
  pruneComposing();
  const had = el ? composingElements.delete(el) : composingElements.size > 0;
  if (!had) return false;
  if (el) composingElements.delete(el);
  else composingElements.clear();
  if (composingElements.size === 0) {
    for (const notify of [...compositionIdleSubscribers]) {
      try { notify(); } catch { /* a subscriber must never break composition teardown */ }
    }
  }
  return true;
}

/** Listen for compositionstart/update/end on `doc`; `onIdle` runs when composition finishes. */
export function installCompositionTracking(doc, onIdle) {
  if (!doc || typeof doc.addEventListener !== "function") return () => {};
  if (typeof onIdle === "function") compositionIdleSubscribers.add(onIdle);
  const onStart = (event) => trackCompositionStart(event?.target);
  const onUpdate = (event) => trackCompositionStart(event?.target);
  const onEnd = (event) => trackCompositionEnd(event?.target);
  doc.addEventListener("compositionstart", onStart);
  doc.addEventListener("compositionupdate", onUpdate);
  doc.addEventListener("compositionend", onEnd);
  return () => {
    doc.removeEventListener?.("compositionstart", onStart);
    doc.removeEventListener?.("compositionupdate", onUpdate);
    doc.removeEventListener?.("compositionend", onEnd);
    if (typeof onIdle === "function") compositionIdleSubscribers.delete(onIdle);
  };
}

export function captureFocus() {
  const active = document.activeElement;
  const key = active?.dataset?.focusKey || null;
  let caret = null;
  let selectionStart = null;
  let selectionEnd = null;
  let selectionDirection = null;
  try {
    if (key && typeof active.selectionStart === "number") {
      caret = active.selectionStart;
      selectionStart = active.selectionStart;
      selectionEnd = typeof active.selectionEnd === "number" ? active.selectionEnd : active.selectionStart;
      selectionDirection = active.selectionDirection || null;
    }
  } catch { /* Browser input type has no selection. */ }
  return { key, caret, selectionStart, selectionEnd, selectionDirection, element: active || null };
}

/**
 * #44 — refocus only when the captured element actually left the DOM.
 * An element that survived the render (still connected and still the active
 * element) is never re-focused and its selection is never moved. Only a
 * genuinely replaced node with the same focus key gets focus + selection
 * back; the field value comes from the new node's rendered draft, not from
 * resurrecting the dead node's DOM value.
 */
export function restoreFocus(root, captured) {
  if (!captured?.key || !root) return false;
  const previous = captured.element;
  const activeNow = typeof document !== "undefined" ? document.activeElement : null;
  if (previous && previous.isConnected !== false && activeNow === previous) return false;
  if (previous && previous.isConnected !== false && typeof root.contains === "function" && root.contains(previous)) return false;
  const el = root.querySelector(`[data-focus-key="${cssEscape(captured.key)}"]`);
  if (!el || el === activeNow || el === previous) return false;
  el.focus({ preventScroll: true });
  const start = captured.selectionStart ?? captured.caret;
  if (start != null && typeof el.setSelectionRange === "function") {
    try {
      el.setSelectionRange(start, captured.selectionEnd ?? start, captured.selectionDirection || undefined);
    } catch { /* Browser input type has no selection. */ }
  }
  return true;
}
