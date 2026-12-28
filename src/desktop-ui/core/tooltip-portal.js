/**
 * #48 — the one global quota tooltip Portal (`#astand-tooltip-portal`).
 *
 * The bubble lives on `document.body` (position:fixed, z-index 9999, pointer-events:none)
 * so no card / sidebar / modal `overflow:hidden` can clip it. Anchors are `.qw` widgets
 * carrying `data-qw-tip` plus a hidden `<template class="qw-tip-payload">` with the full
 * detail rows; hovering/focusing an anchor copies that payload into the Portal and places
 * it next to the anchor with automatic flipping and an >=8px viewport clamp.
 */
export const TOOLTIP_PORTAL_ID = "astand-tooltip-portal";
export const TOOLTIP_GAP = 7;
export const TOOLTIP_INSET = 8;

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Pure placement geometry (unit-testable without a DOM).
 * Prefers above the anchor; flips below when above cannot fit, otherwise picks the
 * roomier side. The result is always clamped into
 * `[inset, vw-inset] x [inset, vh-inset]` (when the bubble itself fits).
 */
export function computePortalPlacement({
  anchor = {},
  tip = {},
  viewport = {},
  gap = TOOLTIP_GAP,
  inset = TOOLTIP_INSET,
} = {}) {
  const vw = Math.max(0, num(viewport.width));
  const vh = Math.max(0, num(viewport.height));
  const width = vw > 0 ? Math.min(Math.max(0, num(tip.width)), Math.max(0, vw - inset * 2)) : Math.max(0, num(tip.width));
  const height = vh > 0 ? Math.min(Math.max(0, num(tip.height)), Math.max(0, vh - inset * 2)) : Math.max(0, num(tip.height));
  const aLeft = num(anchor.left);
  const aTop = num(anchor.top);
  const aRight = num(anchor.right, aLeft + num(anchor.width));
  const aBottom = num(anchor.bottom, aTop + num(anchor.height));
  const aCenterX = num(anchor.centerX, (aLeft + aRight) / 2);

  const aboveSpace = aTop - gap - inset;
  const belowSpace = vh > 0 ? vh - inset - (aBottom + gap) : Infinity;
  let placement = "above";
  if (height > aboveSpace && belowSpace >= height) placement = "below";
  else if (height > aboveSpace && height > belowSpace) placement = "below";

  let top = placement === "above" ? aTop - gap - height : aBottom + gap;
  let left = aCenterX - width / 2;
  if (vw > 0) left = Math.min(Math.max(left, inset), Math.max(inset, vw - inset - width));
  if (vh > 0) top = Math.min(Math.max(top, inset), Math.max(inset, vh - inset - height));
  return { placement, left, top, width, height, right: left + width, bottom: top + height };
}

/** Create (or reuse) the singleton Portal element under `doc.body`. */
export function ensureTooltipPortal(doc = typeof document !== "undefined" ? document : null) {
  if (!doc?.body) return null;
  let portal = doc.getElementById?.(TOOLTIP_PORTAL_ID) || doc.querySelector?.(`#${TOOLTIP_PORTAL_ID}`);
  if (!portal) {
    portal = doc.createElement("div");
    portal.id = TOOLTIP_PORTAL_ID;
    portal.className = "qw-portal";
    portal.setAttribute("role", "tooltip");
    portal.setAttribute("aria-hidden", "true");
    doc.body.appendChild(portal);
  }
  return portal;
}

export function hideTooltipPortal(doc = typeof document !== "undefined" ? document : null) {
  const portal = doc?.getElementById?.(TOOLTIP_PORTAL_ID);
  if (!portal) return;
  portal.classList?.remove("is-visible");
  portal.setAttribute?.("aria-hidden", "true");
  portal.removeAttribute?.("data-anchor-engine");
  currentAnchor = null;
}

let currentAnchor = null;

function payloadOf(anchor) {
  const tpl = anchor?.querySelector?.("template.qw-tip-payload");
  return tpl?.innerHTML || "";
}

function anchorOf(event) {
  const t = event?.target;
  if (!t?.closest) return null;
  const direct = t.closest("[data-qw-tip]");
  if (direct) return direct;
  const cell = t.closest(".sidebar-quota-cell, .tray-quota-cell, .pv-account, .queue-quota, .picker-account-head");
  return cell?.querySelector?.("[data-qw-tip]") || null;
}

function place(doc, portal, anchor) {
  const rect = anchor.getBoundingClientRect();
  const pr = portal.getBoundingClientRect();
  const viewport = {
    width: doc.documentElement?.clientWidth || doc.defaultView?.innerWidth || num(rect.right),
    height: doc.documentElement?.clientHeight || doc.defaultView?.innerHeight || num(rect.bottom),
  };
  const plan = computePortalPlacement({ anchor: rect, tip: { width: pr.width, height: pr.height }, viewport });
  portal.style.left = `${Math.round(plan.left)}px`;
  portal.style.top = `${Math.round(plan.top)}px`;
  if (plan.width && plan.width < pr.width) portal.style.maxWidth = `${Math.round(plan.width)}px`;
  portal.dataset.placement = plan.placement;
  return plan;
}

export function showTooltipForAnchor(anchor, doc = typeof document !== "undefined" ? document : null) {
  if (!anchor || !doc?.body) return null;
  const portal = ensureTooltipPortal(doc);
  if (!portal) return null;
  const html = payloadOf(anchor);
  if (!html) return null;
  if (currentAnchor !== anchor || portal.innerHTML !== html) portal.innerHTML = html;
  currentAnchor = anchor;
  portal.classList.add("is-visible");
  portal.setAttribute("aria-hidden", "false");
  // Measure after making it visible so offsetWidth reflects the real bubble.
  const plan = place(doc, portal, anchor);
  return plan;
}

function onEnter(event) {
  const anchor = anchorOf(event);
  if (!anchor) return;
  if (currentAnchor === anchor && document.getElementById?.(TOOLTIP_PORTAL_ID)?.classList?.contains("is-visible")) return;
  showTooltipForAnchor(anchor, event.target?.ownerDocument || document);
}

function onLeave(event) {
  const anchor = anchorOf(event);
  if (!anchor || currentAnchor !== anchor) return;
  const related = event.relatedTarget;
  if (related && anchor.contains?.(related)) return;
  hideTooltipPortal(event.target?.ownerDocument || document);
}

function onReposition(event) {
  const doc = event.target?.ownerDocument || (event.currentTarget?.ownerDocument) || document;
  const portal = doc?.getElementById?.(TOOLTIP_PORTAL_ID);
  if (!portal || !currentAnchor || !portal.classList?.contains("is-visible")) return;
  if (!currentAnchor.isConnected) { hideTooltipPortal(doc); return; }
  place(doc, portal, currentAnchor);
}

const installations = new WeakMap();

/**
 * Install delegated Portal listeners on a document (idempotent).
 * Covers pointer/mouse hover, keyboard focus, and scroll/resize repositioning.
 */
export function installTooltipPortal(doc = typeof document !== "undefined" ? document : null) {
  if (!doc?.addEventListener) return () => {};
  const existing = installations.get(doc);
  if (existing) return existing;
  ensureTooltipPortal(doc);
  const enter = (e) => onEnter(e);
  const leave = (e) => onLeave(e);
  const reposition = (e) => onReposition(e);
  doc.addEventListener("pointerover", enter);
  doc.addEventListener("mouseover", enter);
  doc.addEventListener("focusin", enter);
  doc.addEventListener("pointerout", leave);
  doc.addEventListener("mouseout", leave);
  doc.addEventListener("focusout", leave);
  doc.addEventListener("scroll", reposition, true);
  doc.defaultView?.addEventListener?.("resize", reposition);
  const cleanup = () => {
    doc.removeEventListener("pointerover", enter);
    doc.removeEventListener("mouseover", enter);
    doc.removeEventListener("focusin", enter);
    doc.removeEventListener("pointerout", leave);
    doc.removeEventListener("mouseout", leave);
    doc.removeEventListener("focusout", leave);
    doc.removeEventListener("scroll", reposition, true);
    doc.defaultView?.removeEventListener?.("resize", reposition);
    installations.delete(doc);
  };
  installations.set(doc, cleanup);
  return cleanup;
}
