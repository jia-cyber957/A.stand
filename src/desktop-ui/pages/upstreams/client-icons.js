/**
 * #32 — upstream self-registered brand icons.
 *
 * The daemon only exposes `hasClientIcon` on `/api/state`; the bytes live behind the
 * controlled `GET /api/clients/:id/icon` route. The desktop console runs under
 * `img-src data:`, so the image is fetched once with the UI token, converted to a data
 * URL and cached here. Every consumer keeps the existing inline SVG brand mark as the
 * fallback when the route is unavailable or the image itself fails to decode.
 */

import { clientIconSvg } from "../../core/icons.js";
import { resolveApiBase } from "../../core/default-endpoint.js";
import { esc } from "../../core/formatting.js";

const ICON_ROUTE = "/api/clients/";
const MAX_ICON_BYTES = 512 * 1024;
const FAILED_RETRY_MS = 60_000;

/** id -> { status: "loading" | "ready" | "failed", dataUrl, failedAt } */
const iconCache = new Map();
let refreshHook = null;
let fallbackBound = false;

/** The page runtime owns re-rendering; keeping it injectable keeps this module Node-testable. */
export function setClientIconRefresh(fn) {
  refreshHook = typeof fn === "function" ? fn : null;
}

export function resetClientIconCacheForTests() {
  iconCache.clear();
  refreshHook = null;
  fallbackBound = false;
}

/** Same origin contract as core/ui-runtime.js: relative in the daemon, absolute under Tauri. */
function apiBase() {
  return resolveApiBase(globalThis.location);
}

function uiToken() {
  try {
    return globalThis.sessionStorage?.getItem("astand_ui_token") || "";
  } catch {
    return "";
  }
}

function base64FromBytes(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function fetchClientIcon(clientId) {
  const headers = {};
  const token = uiToken();
  if (token) headers["X-Astand-UI-Token"] = token;
  const res = await fetch(`${apiBase()}${ICON_ROUTE}${encodeURIComponent(clientId)}/icon`, {
    method: "GET",
    headers,
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const contentType = String(res.headers?.get?.("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!contentType.startsWith("image/")) throw new Error("Icon route did not return an image");
  const blob = await res.blob();
  if (!blob?.size || blob.size > MAX_ICON_BYTES) throw new Error("Icon size is out of bounds");
  return `data:${contentType};base64,${base64FromBytes(new Uint8Array(await blob.arrayBuffer()))}`;
}

function loadIcon(clientId, entry) {
  fetchClientIcon(clientId)
    .then((dataUrl) => {
      if (iconCache.get(clientId) !== entry) return;
      entry.status = "ready";
      entry.dataUrl = dataUrl;
    })
    .catch(() => {
      if (iconCache.get(clientId) !== entry) return;
      entry.status = "failed";
      entry.dataUrl = "";
      entry.failedAt = Date.now();
    })
    .finally(() => {
      try {
        refreshHook?.();
      } catch {
        /* a dead render hook must never break the icon cache */
      }
    });
}

/** Start the one-shot fetch when a client reports an icon and has none cached yet. */
function iconEntry(client) {
  const existing = iconCache.get(client.id);
  if (existing?.status === "ready") return existing;
  if (existing?.status === "loading") return existing;
  if (existing?.status === "failed" && Date.now() - existing.failedAt < FAILED_RETRY_MS) return existing;
  const entry = { status: "loading", dataUrl: "", failedAt: 0 };
  iconCache.set(client.id, entry);
  loadIcon(client.id, entry);
  return entry;
}

/**
 * Avatar markup for one upstream. A registered icon is only rendered once its data URL
 * is cached; until then (and forever after a failure) the inline SVG preset is used.
 */
export function clientAvatarMarkup(client, size = 22) {
  const iconKey = client?.iconKey || "generic";
  if (!client?.id || !client?.hasClientIcon) return clientIconSvg(iconKey, size);
  const entry = iconEntry(client);
  if (entry.status !== "ready") return clientIconSvg(iconKey, size);
  bindClientIconFallback();
  return `<img class="client-avatar-img" src="${entry.dataUrl}" width="${size}" height="${size}" alt="" loading="lazy" data-client-icon="${esc(client.id)}" data-icon-key="${esc(iconKey)}" data-icon-size="${size}" />`;
}

/**
 * `<img>` decode failures fall back to the inline SVG. Exported so the deterministic
 * unit test can exercise the same branch without a real browser document.
 */
export function handleClientIconError(target) {
  const id = target?.dataset?.clientIcon;
  if (!id) return false;
  const entry = iconCache.get(id);
  if (entry) {
    entry.status = "failed";
    entry.dataUrl = "";
    entry.failedAt = Date.now();
  }
  const holder = target?.ownerDocument?.createElement?.("span");
  if (!holder || typeof target.replaceWith !== "function") return true;
  holder.innerHTML = clientIconSvg(target.dataset.iconKey || "generic", Number(target.dataset.iconSize) || 22);
  if (holder.firstElementChild) target.replaceWith(holder.firstElementChild);
  return true;
}

/** One delegated capture-phase listener survives every partial re-render. */
function bindClientIconFallback() {
  if (fallbackBound || typeof document === "undefined" || !document.addEventListener) return;
  fallbackBound = true;
  document.addEventListener(
    "error",
    (event) => {
      const target = event?.target;
      if (!target?.dataset?.clientIcon) return;
      handleClientIconError(target);
    },
    true
  );
}
