import { versionsApplied } from "./state-http-cache.js";

/**
 * #55 — SSE / 状态轮询连接状态机（自 ui-runtime.js 自然拆出）。
 *
 * Owns the EventSource lifecycle: poll fallback while the stream is down,
 * exponential-backoff reconnect, staleness watch, and the #44 connection
 * generation anchor reset on every (re)connect / drop. Host state that must
 * stay in ui-runtime.js (auth token, applied domain versions, refresh
 * sequencing, runtime callbacks) is injected through `deps` getters, so this
 * module has no import cycle back into ui-runtime.js.
 */
const POLL_INTERVAL_MS = 8000;
const SSE_STALE_MS = 25000;
const MAX_RECONNECT_MS = 30000;

export function createSseConnection(deps) {
  let es = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let pollTimer = null;
  let lastEventAt = 0;

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (document.hidden) return;
      if (es && es.readyState === 1 && Date.now() - lastEventAt < SSE_STALE_MS) return;
      deps.refreshState({ silent: true });
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = Math.min(MAX_RECONNECT_MS, 1000 * Math.pow(2, Math.min(reconnectAttempt, 5)));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectEvents();
    }, delay);
  }

  /**
   * #23 — a `state_changed` frame carries the domains it touched (`domains` +
   * `domainVersions`). A tick that only moved `quotas` must not drag the whole state
   * document (and a full re-render of every zone) along with it, so the domains are
   * forwarded to the host and only the matching light refresh runs.
   */
  function parseDomains(event) {
    try {
      const data = JSON.parse(event?.data || "{}");
      const domains = Array.isArray(data?.domains) ? data.domains.filter((d) => typeof d === "string" && d) : [];
      const versions = data?.domainVersions && typeof data.domainVersions === "object" ? data.domainVersions : {};
      const reasons = Array.isArray(data?.reasons)
        ? data.reasons.filter((r) => typeof r === "string" && r)
        : String(data?.reason || "").split(",").filter(Boolean);
      return { domains, versions, reasons };
    } catch {
      return { domains: [], versions: {}, reasons: [] };
    }
  }

  function connectEvents() {
    if (!deps.getUiToken()) {
      startPolling();
      return;
    }
    // #44 fix-1 — a new connection is a new epoch: invalidate the SSE tick
    // anchor and any refresh still in flight from the previous connection,
    // so a restarted daemon's colliding (e.g. all-zero) versions apply fresh.
    const replacedPreviousSource = Boolean(es);
    deps.resetConnectionAnchor();
    try {
      if (es) es.close();
    } catch {
      /* ignore */
    }
    let source;
    try {
      source = new EventSource(`${deps.apiBase}/api/events?uiToken=${encodeURIComponent(deps.getUiToken())}`);
    } catch {
      startPolling();
      scheduleReconnect();
      return;
    }
    es = source;

    // A tick with no domain list is a legacy/whole-state change: refresh everything.
    const onEvent = (event) => {
      if (es !== source) return;
      lastEventAt = Date.now();
      const { domains, versions, reasons } = parseDomains(event);
      if (!domains.length && !reasons.length) {
        deps.scheduleRefresh();
        return;
      }

      // A write response already applies its version vector. Skip its SSE replay
      // before domain callbacks too, so neither state nor lazy panels double-fetch.
      // Reconnects clear the vector, preserving restart resynchronization.
      const duplicateTick = versionsApplied(deps.getAppliedDomainVersions(), versions);
      if (duplicateTick) return;
      deps.getRuntime()?.onDomainsChanged?.(domains, versions, reasons);
      // Everything except a pure quota tick still needs the state document.
      if (!domains.length || domains.some((domain) => domain !== "quotas")) deps.scheduleRefresh();
    };

    source.addEventListener("open", () => {
      if (es !== source) return;
      const reconnected = reconnectAttempt > 0;
      reconnectAttempt = 0;
      lastEventAt = Date.now();
      stopPolling();
      // #23 — after a dropped stream we may have missed frames, so re-sync once in full.
      // #44 fix-1 — replacing a live source also resyncs: the anchor was reset
      // for this epoch, and its first snapshot must come from the new daemon.
      if (reconnected || replacedPreviousSource) void deps.refreshState({ silent: true });
      deps.getRuntime()?.onQuotasUpdated?.();
    });
    source.addEventListener("quotas_updated", (event) => {
      if (es !== source) return;
      lastEventAt = Date.now();
      deps.getRuntime()?.onQuotasUpdated?.(parseDomains(event).versions.quotas);
    });
    source.addEventListener("state_changed", onEvent);
    source.addEventListener("state", onEvent);
    source.addEventListener("clients_changed", onEvent);
    source.addEventListener("cli_install", onEvent);
    source.addEventListener("settings_changed", onEvent);
    source.addEventListener("orchestrator_state", onEvent);
    source.addEventListener("message", onEvent);
    source.addEventListener("ping", () => {
      if (es !== source) return;
      lastEventAt = Date.now();
    });
    source.addEventListener("error", () => {
      if (es !== source) return;
      // #44 fix-1 — the stream is dead; invalidate its epoch so a late
      // in-flight response cannot land after the reconnect resync.
      deps.resetConnectionAnchor();
      try {
        source.close();
      } catch {
        /* ignore */
      }
      if (es === source) es = null;
      startPolling();
      scheduleReconnect();
    });
  }

  function watchSseStaleness() {
    setInterval(() => {
      if (!es) return;
      if (es.readyState !== 1) return;
      if (Date.now() - lastEventAt > SSE_STALE_MS) {
        deps.scheduleRefresh(0);
        lastEventAt = Date.now();
      }
    }, SSE_STALE_MS);
  }

  return { connectEvents, startPolling, stopPolling, watchSseStaleness, parseDomains };
}
