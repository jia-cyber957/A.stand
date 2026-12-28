/**
 * #55 — single source for the local gateway default endpoint.
 *
 * The daemon serves this UI, so relative `/api/...` URLs are the contract.
 * Only two hosting modes need an absolute origin fallback: `file://` documents
 * and Tauri's asset host (`tauri.localhost`), which is not the daemon.
 * Pages that know the real running port (observability hub, settings) keep
 * reading `daemon.loopbackAddress` / `daemon.port` and only fall back here.
 */
export const DEFAULT_GATEWAY_HOST = "127.0.0.1";
export const DEFAULT_GATEWAY_PORT = 3426;
export const DEFAULT_GATEWAY = `${DEFAULT_GATEWAY_HOST}:${DEFAULT_GATEWAY_PORT}`;
export const DEFAULT_GATEWAY_ORIGIN = `http://${DEFAULT_GATEWAY}`;

/** `""` for same-origin hosting, otherwise the default gateway origin. */
export function resolveApiBase(loc) {
  const target = loc === undefined ? globalThis.location : loc;
  try {
    const { protocol, hostname } = target || {};
    if (protocol === "http:" || protocol === "https:") {
      if (/^tauri\.localhost$/i.test(hostname || "")) return DEFAULT_GATEWAY_ORIGIN;
      return "";
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_GATEWAY_ORIGIN;
}
