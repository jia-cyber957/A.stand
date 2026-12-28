import assert from "node:assert/strict";
import { test } from "node:test";
import { clampPickerPopover, clampQuotaTip, computePickerPlacement, computeQuotaTipShift } from "../src/desktop-ui/core/quota-tip-clamp.js";

/**
 * #31 — the sidebar quota bubble used to be clipped by `.sidebar{overflow:hidden}` on the
 * middle cells (`agy` cell left=66..110, bubble left=-11, width=198). These are pure DOM
 * stubs: no browser, no daemon, no layout engine.
 */

const TIMEOUT = 5_000;
const SIDEBAR = { left: 0, width: 224 };

function rect(left, width, height = 24) {
  return { left, top: 0, width, height, right: left + width, bottom: height };
}

function bounds(value = SIDEBAR) {
  return { getBoundingClientRect: () => rect(value.left, value.width, 700) };
}

/** A tip whose rect moves with the CSS variable it is given (real browser behaviour). */
function shiftingTip(baseLeft, width) {
  const vars = new Map();
  const style = {
    maxWidth: "",
    whiteSpace: "",
    setProperty(name, value) { vars.set(name, value); },
    getPropertyValue(name) { return vars.get(name) || ""; },
  };
  const shift = () => Number.parseFloat(vars.get("--qw-tip-shift")) || 0;
  return {
    style,
    getBoundingClientRect: () => rect(baseLeft + shift(), width),
    shift,
  };
}

test("middle cell with 198px copy is clamped to the sidebar's left edge", { timeout: TIMEOUT }, () => {
  const tip = shiftingTip(-11, 198);
  const plan = clampQuotaTip(tip, bounds());

  assert.equal(plan.shift, 11, "the clamp moves the bubble right by the clipped 11px");
  assert.equal(tip.style.getPropertyValue("--qw-tip-shift"), "11px");
  assert.equal(plan.left, 0);
  assert.equal(plan.right, 198);
  assert.ok(plan.left >= SIDEBAR.left && plan.right <= SIDEBAR.left + SIDEBAR.width);
});

test("middle cell overflowing the right edge is pulled back inside", { timeout: TIMEOUT }, () => {
  const tip = shiftingTip(37, 197);
  const plan = clampQuotaTip(tip, bounds());

  assert.equal(plan.shift, -10);
  assert.equal(tip.style.getPropertyValue("--qw-tip-shift"), "-10px");
  assert.equal(plan.left, 27);
  assert.equal(plan.right, 224);
});

test("narrow copy (3h reset, 173px) keeps the centred position untouched", { timeout: TIMEOUT }, () => {
  const tip = shiftingTip(1, 173);
  const plan = clampQuotaTip(tip, bounds());

  assert.equal(plan.shift, 0);
  assert.equal(tip.style.getPropertyValue("--qw-tip-shift"), "0px");
  assert.equal(plan.left, 1);
  assert.equal(plan.right, 174);
});

test("first cell keeps its edge alignment when the bubble already fits", { timeout: TIMEOUT }, () => {
  const tip = shiftingTip(28, 173);
  const plan = clampQuotaTip(tip, bounds());

  assert.equal(plan.shift, 0);
  assert.equal(plan.left, 28, "no visual drift from the existing first-child left:0 rule");
  assert.equal(plan.right, 201);
});

test("last cell keeps its edge alignment when the bubble already fits", { timeout: TIMEOUT }, () => {
  const tip = shiftingTip(18, 173);
  const plan = clampQuotaTip(tip, bounds());

  assert.equal(plan.shift, 0);
  assert.equal(plan.left, 18);
  assert.equal(plan.right, 191, "no visual drift from the existing last-child right:0 rule");
});

test("copy wider than the sidebar wraps instead of escaping it", { timeout: TIMEOUT }, () => {
  const tip = shiftingTip(-30, 300);
  const plan = clampQuotaTip(tip, bounds());

  assert.equal(plan.maxWidth, 208, "224px surface minus an 8px inset on each side");
  assert.equal(tip.style.maxWidth, "208px");
  assert.equal(tip.style.whiteSpace, "normal");
  assert.equal(plan.left, 8);
  assert.equal(plan.right, 216);
});

test("repeated hover does not drift the applied shift", { timeout: TIMEOUT }, () => {
  const tip = shiftingTip(-11, 198);
  const surface = bounds();

  clampQuotaTip(tip, surface);
  assert.equal(tip.shift(), 11);
  clampQuotaTip(tip, surface);
  assert.equal(tip.shift(), 11, "the second measurement sees the applied shift and adds no delta");
});

/** Fake `.model-picker`: height is the CSS cap unless an inline maxHeight shrinks it;
 * flipped-up it hangs above the anchor, otherwise below it (mirrors 12-roles.css). */
function fakePicker({ anchorTop, anchorBottom, desiredHeight = 520, viewportHeight = 800, viewportWidth = 1280, topbarBottom = 38 } = {}) {
  const classes = new Set();
  const style = { left: "", maxHeight: "" };
  const gap = 5;
  const height = () => {
    const mh = Number.parseFloat(style.maxHeight);
    return style.maxHeight && Number.isFinite(mh) ? Math.min(desiredHeight, mh) : desiredHeight;
  };
  const rect = () => {
    const h = height();
    const top = classes.has("flip-up") ? anchorTop - gap - h : anchorBottom + gap;
    const left = 10 + (Number.parseFloat(style.left) || 0);
    return { left, top, width: 300, height: h, right: left + 300, bottom: top + h };
  };
  const picker = {
    style,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    getBoundingClientRect: rect,
    ownerDocument: {
      documentElement: { clientHeight: viewportHeight, clientWidth: viewportWidth },
      querySelector: (sel) => (sel === ".topbar" ? { getBoundingClientRect: () => ({ top: 0, bottom: topbarBottom }) } : null),
    },
    parentElement: { getBoundingClientRect: () => ({ top: anchorTop, bottom: anchorBottom, left: 10, right: 310, width: 300, height: anchorBottom - anchorTop }) },
    rect,
    // Search field sits 10px (cascade padding) below the picker top, 31px tall.
    searchRect: () => { const r = rect(); return { top: r.top + 10, bottom: r.top + 10 + 31, height: 31 }; },
  };
  Object.defineProperty(picker, "offsetHeight", { get: height });
  return picker;
}

test("picker placement caps height to the usable side (topbar bound above, viewport bottom below)", { timeout: TIMEOUT }, () => {
  // Near the bottom: below space (207px) cannot fit 520px, above space to the
  // nav bound (38px topbar + 8px inset) is 489px -> flip up capped at 489px.
  const flipped = computePickerPlacement({ anchorTop: 540, anchorBottom: 580, pickerHeight: 520, viewportHeight: 800, topBound: 46 });
  assert.equal(flipped.flipUp, true);
  assert.equal(flipped.aboveSpace, 489);
  assert.equal(flipped.belowSpace, 207);
  assert.equal(flipped.maxHeight, 489);

  // Near the top: fits below, no flip, height untouched.
  const below = computePickerPlacement({ anchorTop: 100, anchorBottom: 140, pickerHeight: 480, viewportHeight: 800, topBound: 46 });
  assert.equal(below.flipUp, false);
  assert.equal(below.maxHeight, 480);

  // Neither side fits the full height: pick the larger side (below, 347 > 329)
  // capped to the bottom inset.
  const neither = computePickerPlacement({ anchorTop: 380, anchorBottom: 440, pickerHeight: 520, viewportHeight: 800, topBound: 46 });
  assert.equal(neither.flipUp, false);
  assert.equal(neither.maxHeight, 347);
});

test("clampPickerPopover flipped up keeps the whole search field below the nav top edge", { timeout: TIMEOUT }, () => {
  const picker = fakePicker({ anchorTop: 540, anchorBottom: 580, desiredHeight: 520 });
  const plan = clampPickerPopover(picker);
  assert.equal(plan.flipUp, true);
  assert.equal(plan.maxHeight, 489);
  assert.equal(picker.style.maxHeight, "489px");
  const r = picker.rect();
  assert.equal(r.top, 46, "picker top lands exactly on the nav bound, never under the topbar");
  assert.equal(r.bottom, 535);
  const search = picker.searchRect();
  assert.ok(search.top >= 46 && search.bottom <= 800 - 8, `search field fully inside bounds (${search.top}..${search.bottom})`);
  assert.ok(plan.maxHeight > search.height + 40, "room remains for the scrolling list under the search field");
});

test("clampPickerPopover below placement keeps search and list inside the viewport bottom", { timeout: TIMEOUT }, () => {
  const picker = fakePicker({ anchorTop: 100, anchorBottom: 140, desiredHeight: 480 });
  const plan = clampPickerPopover(picker);
  assert.equal(plan.flipUp, false);
  assert.equal(picker.classList.contains("flip-up"), false);
  const r = picker.rect();
  assert.equal(r.top, 145);
  assert.equal(r.bottom, 625);
  const search = picker.searchRect();
  assert.ok(search.top >= 46 && search.bottom <= 800 - 8, `search field fully inside bounds (${search.top}..${search.bottom})`);
});

test("clampPickerPopover caps to the bottom when neither side fits, so the search field stays operable", { timeout: TIMEOUT }, () => {
  const picker = fakePicker({ anchorTop: 380, anchorBottom: 440, desiredHeight: 520 });
  const plan = clampPickerPopover(picker);
  assert.equal(plan.flipUp, false);
  const r = picker.rect();
  assert.equal(r.bottom, 792, "picker bottom stops at the viewport bottom inset");
  const search = picker.searchRect();
  assert.ok(search.top >= 46 && search.bottom <= 792, `search field fully inside bounds (${search.top}..${search.bottom})`);
});

test("clampPickerPopover is idempotent across re-renders (search typing path does not shrink-drift)", { timeout: TIMEOUT }, () => {
  const picker = fakePicker({ anchorTop: 540, anchorBottom: 580, desiredHeight: 520 });
  clampPickerPopover(picker);
  const first = { ...picker.rect(), maxHeight: picker.style.maxHeight };
  // A search-input re-render recreates the node; the re-clamp clears the inline
  // cap, re-measures the natural height and must land on the identical plan.
  clampPickerPopover(picker);
  const search = picker.searchRect();
  assert.equal(picker.style.maxHeight, first.maxHeight);
  assert.deepEqual(picker.rect(), { left: first.left, top: first.top, width: first.width, height: first.height, right: first.right, bottom: first.bottom });
  assert.ok(search.top >= 46 && search.bottom <= 792, "search field still fully operable after re-clamp");
});

test("right-aligned fallback menu stays inside the content on a narrow screen", () => {
  const picker = fakePicker({anchorTop: 250, anchorBottom: 280, viewportWidth: 735});
  picker.closest = () => ({clientWidth: 660, getBoundingClientRect: () => ({left: 64})});
  picker.parentElement.getBoundingClientRect = () => ({top: 250, bottom: 280, left: 350, right: 440});
  picker.getBoundingClientRect = () => {
    const left = picker.style.left ? 350 + parseFloat(picker.style.left) : 440 - 382;
    return {left, right: left + 382, height: 240};
  };
  for (let i = 0; i < 2; i++) {
    clampPickerPopover(picker);
    assert.equal(picker.getBoundingClientRect().left, 72);
  }
});

test("pure geometry reports the delta for the reported agy failure", { timeout: TIMEOUT }, () => {
  const plan = computeQuotaTipShift(rect(-11, 198), rect(0, 224));

  assert.equal(plan.shift, 11);
  assert.equal(plan.left, 0);
  assert.equal(plan.right, 198);
});
