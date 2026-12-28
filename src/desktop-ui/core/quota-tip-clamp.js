/**
 * #31 — keep the sidebar / tray quota hover bubble inside the clipping surface.
 *
 * The bubble is absolutely positioned against its `.qw` circle: the first / last cell
 * align to their own edge, every middle cell centres on `left: 50%`. A wide bubble
 * (e.g. `（2h 59m 重置）` is 198px) therefore sticks out of the 224px sidebar on the
 * second cell and `.sidebar{overflow:hidden}` clips its left edge.
 *
 * The clamp runs once, when the bubble is about to become visible, and writes the
 * measured horizontal offset to `--qw-tip-shift`. CSS reads it through the individual
 * `translate` property (not `transform`), so the correction applies to first / middle /
 * last cells alike and lands in the same frame as the opacity transition instead of
 * sliding in from a clipped position.
 */

const CELL_SELECTOR = ".sidebar-quota-cell, .tray-quota-cell, .pv-account";
const TIP_SELECTOR = ".qw-tip";
const SHIFT_VAR = "--qw-tip-shift";
/** Extreme copy is wrapped instead of being pushed outside the surface. */
const WRAP_INSET = 8;

/**
 * @param {{left:number,width:number}} tipRect    current bubble rect (including any applied shift)
 * @param {{left:number,width:number}} boundsRect clipping surface rect (sidebar / tray popover)
 * @returns {{shift:number,left:number,right:number,width:number,maxWidth:number}}
 *   `shift` is the delta to add to the current offset; `maxWidth` is non-zero only when
 *   the copy is wider than the surface and must wrap.
 */
export function computeQuotaTipShift(tipRect, boundsRect) {
  const boundsLeft = Number(boundsRect?.left) || 0;
  const boundsWidth = Math.max(0, Number(boundsRect?.width) || 0);
  const boundsRight = boundsLeft + boundsWidth;
  const rawWidth = Math.max(0, Number(tipRect?.width) || 0);
  const rawLeft = Number(tipRect?.left) || 0;
  const maxWidth = Math.max(0, boundsWidth - WRAP_INSET * 2);
  const width = Math.min(rawWidth, maxWidth);
  const wrapped = width < rawWidth;
  // A wrapped bubble keeps its centre, so derive its post-wrap left edge from the centre.
  const left = wrapped ? rawLeft + rawWidth / 2 - width / 2 : rawLeft;
  const inset = wrapped ? WRAP_INSET : 0;
  const minLeft = boundsLeft + inset;
  const maxLeft = Math.max(minLeft, boundsRight - inset - width);
  const targetLeft = Math.min(Math.max(left, minLeft), maxLeft);
  return {
    shift: targetLeft - left,
    left: targetLeft,
    right: targetLeft + width,
    width,
    maxWidth: wrapped ? maxWidth : 0,
  };
}

/**
 * Clamp one bubble to its clipping surface. Returns the applied plan, or null when the
 * bubble / surface has no measurable box (detached DOM, collapsed sidebar, …).
 */
export function clampQuotaTip(tip, bounds) {
  if (!tip?.getBoundingClientRect || !bounds?.getBoundingClientRect) return null;
  const boundsRect = bounds.getBoundingClientRect();
  if (!(Number(boundsRect?.width) > 0)) return null;

  const applied = Number.parseFloat(tip.style?.getPropertyValue?.(SHIFT_VAR)) || 0;
  let plan = computeQuotaTipShift(tip.getBoundingClientRect(), boundsRect);

  // One extra reflow only for copy wider than the whole surface: wrap it, then clamp again.
  if (plan.maxWidth > 0 && tip.style) {
    tip.style.maxWidth = `${plan.maxWidth}px`;
    tip.style.whiteSpace = "normal";
    plan = computeQuotaTipShift(tip.getBoundingClientRect(), boundsRect);
  }

  const shift = applied + plan.shift;
  tip.style?.setProperty?.(SHIFT_VAR, `${shift}px`);
  return { ...plan, shift };
}

/** The clipping surface a quota cell lives in: the sidebar or the tray popover. */
export function quotaTipBounds(cell) {
  return cell?.closest?.(".sidebar") || cell?.closest?.(".tray-popover") || cell?.closest?.(".content") || cell?.parentElement || null;
}

function cellOf(event) {
  return event?.target?.closest?.(CELL_SELECTOR) || null;
}

function showTip(cell) {
  const tip = cell?.querySelector?.(TIP_SELECTOR);
  if (tip) clampQuotaTip(tip, quotaTipBounds(cell));
}

function onPointerOver(event) {
  const cell = cellOf(event);
  if (!cell) return;
  // Moving between the circle / label inside the same cell must not re-measure.
  if (event.relatedTarget && cell.contains(event.relatedTarget)) return;
  showTip(cell);
}

function onFocusIn(event) {
  const cell = cellOf(event);
  if (cell) showTip(cell);
}

/**
 * #42a — model-picker popover placement (roles queue): flip UP when the anchored popover
 * would run past the viewport bottom, and nudge sideways so its left edge is never clipped.
 * Pure planners first (unit-testable), DOM applier second.
 *
 * Final-blocker fix: flipping up alone was not enough — the popover kept its
 * viewport-based CSS height cap, so near the bottom its top ran under the
 * 38px topbar and was clipped by the `.content` scroll box, leaving only the
 * search field's bottom edge visible (and unclickable). Placement therefore
 * caps the popover height to the usable space on the chosen side: above the
 * anchor that space ends at the nav bound (`topBound` = topbar bottom + inset,
 * passed by the DOM applier), below it ends at the viewport bottom inset.
 * The search field (`flex: 0 0 auto`) always survives the cap; the list panes
 * shrink and scroll internally instead.
 */
export const PICKER_GAP = 5;
export const PICKER_BOTTOM_INSET = 8;
/** Fallback nav bound when no `.topbar` can be measured: 38px bar + 8px inset. */
export const PICKER_TOP_BOUND = 46;

export function computePickerPlacement({
  anchorTop = 0,
  anchorBottom = 0,
  pickerHeight = 0,
  viewportHeight = 0,
  topBound = PICKER_TOP_BOUND,
  bottomInset = PICKER_BOTTOM_INSET,
  gap = PICKER_GAP,
} = {}) {
  const belowSpace = Math.max(0, Number(viewportHeight) - Number(bottomInset) - (Number(anchorBottom) + Number(gap)));
  const aboveSpace = Math.max(0, Number(anchorTop) - Number(gap) - Number(topBound));
  const flipUp = Number(pickerHeight) > belowSpace && aboveSpace > belowSpace;
  const available = flipUp ? aboveSpace : belowSpace;
  const maxHeight = Math.min(Math.max(0, Number(pickerHeight) || 0), available);
  return { flipUp, belowSpace, aboveSpace, maxHeight };
}

export function computePickerShiftLeft({ left = 0, right = 0, viewportWidth = 0, inset = 8 } = {}) {
  const vw = Math.max(0, Number(viewportWidth) || 0);
  if (!vw) return 0;
  let delta = 0;
  if (Number(left) < inset) delta = inset - Number(left);
  else if (Number(right) > vw - inset) delta = (vw - inset) - Number(right);
  return delta;
}

/** Apply flip/shift/height-cap to the open `.model-picker`. Returns the plan, or null without a measurable popover. Idempotent: the inline cap is cleared before re-measuring, so repeated calls (open, engine switch, search re-render) land on the same plan instead of shrink-drifting. */
export function clampPickerPopover(picker) {
  if (!picker?.getBoundingClientRect) return null;
  const anchor = picker.parentElement;
  if (!anchor?.getBoundingClientRect) return null;
  picker.classList?.remove?.("flip-up");
  if (picker.style) {
    picker.style.left = "";
    picker.style.maxHeight = "";
  }
  const clip = picker.closest?.(".content");
  const leftBound = clip?.getBoundingClientRect?.().left || 0;
  const width = clip?.clientWidth || picker.ownerDocument?.documentElement?.clientWidth || 0;
  // A tier menu is right-aligned to a narrow chip. Constrain it to the
  // scrollport, not to the whole window (which includes the sidebar).
  if (picker.style && width) picker.style.maxWidth = `${Math.max(0, width - 16)}px`;
  const anchorRect = anchor.getBoundingClientRect();
  const height = picker.offsetHeight || picker.getBoundingClientRect().height || 0;
  const doc = picker.ownerDocument;
  // The popover lives inside the `.content` scroll box below the 38px topbar;
  // anything above the topbar's bottom edge is clipped away by that box.
  let topBound = PICKER_TOP_BOUND;
  try {
    const topbarBottom = doc?.querySelector?.(".topbar")?.getBoundingClientRect?.()?.bottom;
    if (Number.isFinite(Number(topbarBottom)) && Number(topbarBottom) > 0) topBound = Number(topbarBottom) + 8;
  } catch { /* keep the fallback bound */ }
  const plan = computePickerPlacement({
    anchorTop: anchorRect.top,
    anchorBottom: anchorRect.bottom,
    pickerHeight: height,
    viewportHeight: doc?.documentElement?.clientHeight || 0,
    topBound,
  });
  if (plan.flipUp) picker.classList?.add?.("flip-up");
  if (plan.maxHeight > 0 && picker.style) picker.style.maxHeight = `${plan.maxHeight}px`;
  const rect = picker.getBoundingClientRect();
  const shift = computePickerShiftLeft({
    left: rect.left - leftBound,
    right: rect.right - leftBound,
    viewportWidth: width,
  });
  if (shift && picker.style) picker.style.left = `${rect.left - anchorRect.left + shift}px`;
  return { ...plan, topBound, shift };
}

/**
 * Install the delegated clamp on a document. Idempotent; returns a cleanup function.
 * Called once from `boot()`, before the tray-popover early return, so both the console
 * sidebar and the tray popover are covered.
 */
const installations = new WeakMap();

export function installQuotaTipClamp(doc = typeof document !== "undefined" ? document : null) {
  if (!doc?.addEventListener) return () => {};
  const existing = installations.get(doc);
  if (existing) return existing;
  doc.addEventListener("pointerover", onPointerOver);
  doc.addEventListener("focusin", onFocusIn);
  const cleanup = () => {
    doc.removeEventListener("pointerover", onPointerOver);
    doc.removeEventListener("focusin", onFocusIn);
    installations.delete(doc);
  };
  installations.set(doc, cleanup);
  return cleanup;
}
