import { processBudget, SLOT_TIER_COLD, SLOT_TIER_WARM } from "./acp-base/pool.mjs";
import { createHash } from "node:crypto";
import path from "node:path";
import { ACP_CANCEL_MS, ACP_IDLE_MS, armAcpIdle, closeAcpClient, releaseAcpClients, retainAcp, setAcpSlotTier } from "./acp-base/lifecycle.mjs";
import { normalizeCwd } from "./universal-acp/env.mjs";
import { probeAcpAccountModels } from "./acp/account-models.mjs";
import { fetchProviderModels, testApiConnection } from "./acp/api-probe.mjs";
import { getOrConnectAcpClient } from "./acp/client.mjs";
import { deferred } from "./acp/prompt-deadline.mjs";
import { readFreshProjectionSample } from "./acp/projection.mjs";
import { countDshTurnEnds, readDshSessionCacheUsage, readProjectionCacheRecord } from "./acp/session-cache.mjs";
import { runAcpTurn } from "./acp/turn.mjs";

export { sanitizeConstrainedLangOutput } from "./acp/fs-utils.mjs";
export { ACP_PROMPT_TIMEOUT_DEFAULTS, isPromptProgressUpdate, PromptDeadline } from "./acp/prompt-deadline.mjs";
export { acpCwdEquivalent } from "./acp/projection-path.mjs";
export {
  captureAcpProjectionBaseline,
  evaluateAcpProjectionUsage,
  parseAcpProjectionRecord,
  PROJECTION_POLL_ATTEMPTS,
  PROJECTION_POLL_INTERVAL_MS,
  projectionCacheSessionsDir,
  readFreshProjectionSample,
} from "./acp/projection.mjs";
export {
  AcpResumeIndeterminateError,
  AcpSessionBusyError,
  isIndeterminateResumeFailure,
  isLeakedToolCallsOutput,
} from "./acp/protocol.mjs";
export { parseAcpEffortOptions, parseAcpModelOptions, resolveAcpEffortCandidates } from "./acp/config-options.mjs";
export { summarizeToolInput } from "./acp/tool-summary.mjs";
export { diffLineCounts, parseToolActivity } from "./acp/tool-activity.mjs";

/**
 * Standard Agent Client Protocol (ACP) adapter over stdio JSON-RPC 2.0.
 * Drives DeepSeek Harness (`dsh --profile acp`) for API-key & general models
 * without ever mutating global user configs — per-profile env vars and isolated
 * plugin directories are passed strictly to the ephemeral child process.
 */
export class AcpEngine {
  constructor(dataDir = "", { reapIdleMs = ACP_IDLE_MS, cancelMs = ACP_CANCEL_MS, budget = processBudget } = {}) {
    this.processBudget = budget;
    this.reapIdleMs = reapIdleMs;
    this.cancelMs = cancelMs;
    this.shuttingDown = false;
    this.id = "deepseek-harness";
    this.dataDir = dataDir ? path.resolve(dataDir) : "";
    this.clients = new Map(); // profileKey -> client state
    this.connecting = new Map(); // profileKey -> Promise<client state>
    // sessionId -> busy guard. Held from prompt dispatch until the ORIGINAL RPC replies
    // (or the child dies). Shared across profiles: a session id is globally unique in dsh.
    this.busySessions = new Map();
    this.latestModels = [];
    this.modelsFetchedAt = 0;
    this.modelsPromise = null;
  }

  #acquireSessionGuard(sessionId, state) {
    const existing = this.busySessions.get(sessionId);
    if (existing) return { acquired: false, guard: existing };
    const guard = {
      sessionId,
      state,
      startedAt: Date.now(),
      reason: "",
      settled: deferred(),
      stopDone: deferred(),
      released: false,
    };
    this.busySessions.set(sessionId, guard);
    return { acquired: true, guard };
  }

  #releaseSessionGuard(guard) {
    if (!guard || guard.released) return;
    guard.released = true;
    if (this.busySessions.get(guard.sessionId) === guard) this.busySessions.delete(guard.sessionId);
    guard.settled.resolve();
    armAcpIdle(guard.state);
  }

  /** Send `session/cancel` for exactly one session on exactly one client. Never kills shared clients. */
  #sendCancel(state, sessionId, reason = "") {
    if (!state || !sessionId) return false;
    try {
      state.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      return true;
    } catch {
      return false;
    }
  }

  async listAccountModels(force = false, options) {
    return probeAcpAccountModels(this, force, options);
  }

  #profileKey(model, permissionMode = "workspace-write") {
    const keyHash = createHash("sha256").update(model?.apiKey || "").digest("hex").slice(0, 16);
    return `${model?.id || "default"}::${model?.source || "custom"}::${model?.baseUrl || ""}::${model?.modelName || ""}::${keyHash}::${permissionMode}`;
  }

  #readProjectionCacheRecord(dshHome, sessionId) {
    return readProjectionCacheRecord(dshHome, sessionId);
  }

  /**
   * Wait briefly for dsh's write-behind projection cache to publish a sample for this turn.
   * The `turn/end` checkpoint is mandatory, but the write can land a few ms after the session
   * log; polling here avoids losing telemetry to a flush race.
   *
   * Cost is bounded and self-limiting: no cache file at all (dsh without the cache plugin)
   * returns immediately, and polling stops as soon as a fresh sample appears.
   */
  async #readFreshProjectionSample(dshHome, sessionId, baseline, options) {
    return readFreshProjectionSample({
      dshHome,
      sessionId,
      baseline,
      // The record is read from `<sessionId>.json`, so the filename already binds it to this turn.
      options: { ...options, sessionIdMatched: true },
      readRecord: (home, sid) => this.#readProjectionCacheRecord(home, sid),
    });
  }

  async #readDshSessionCacheUsage(dshHome, sessionId, prevTurnCount = 0) {
    return readDshSessionCacheUsage(this.dataDir, dshHome, sessionId, prevTurnCount);
  }

  #countDshTurnEnds(dshHome, sessionId) {
    return countDshTurnEnds(this.dataDir, dshHome, sessionId);
  }

  async #getClient(model, permissionMode = "workspace-write", signal, cwd) {
    return getOrConnectAcpClient(this, {
      profileKey: (m, p) => this.#profileKey(m, p),
      releaseGuard: (guard) => this.#releaseSessionGuard(guard),
    }, model, permissionMode, signal, cwd);
  }

  /** Bound private accessors handed to the turn implementation. */
  #turnDeps(getClient) {
    return {
      getClient,
      acquireGuard: (sessionId, state) => this.#acquireSessionGuard(sessionId, state),
      releaseGuard: (guard) => this.#releaseSessionGuard(guard),
      sendCancel: (state, sessionId, reason) => this.#sendCancel(state, sessionId, reason),
      readProjectionRecord: (dshHome, sessionId) => this.#readProjectionCacheRecord(dshHome, sessionId),
      readFreshProjectionSample: (dshHome, sessionId, baseline, options) =>
        this.#readFreshProjectionSample(dshHome, sessionId, baseline, options),
      countTurnEnds: (dshHome, sessionId) => this.#countDshTurnEnds(dshHome, sessionId),
      readSessionCacheUsage: (dshHome, sessionId, prevTurnCount) =>
        this.#readDshSessionCacheUsage(dshHome, sessionId, prevTurnCount),
    };
  }

  async runTurn(options, disposableOption = Boolean(options?.disposable)) {
    const disposable = Boolean(disposableOption);
    let release;
    let state = null;
    try {
      const deps = this.#turnDeps(async (model, mode, signal) => {
        state = await this.#getClient(model, mode, signal, options.cwd);
        release = retainAcp(state);
        if (!release) throw new Error("ACP process exited before starting the turn");
        return state;
      });
      return await runAcpTurn(this, deps, options);
    } finally {
      if (state) setAcpSlotTier(state, disposable && state.loadedSessions.size <= 1 ? SLOT_TIER_COLD : SLOT_TIER_WARM);
      release?.();
    }
  }

  async interruptTurn(sessionId, model) {
    if (!sessionId) return;
    const matchingProfile = [...this.clients.values()].find((client) => client.profileKey === this.#profileKey(model));
    const state = matchingProfile?.listeners.has(sessionId)
      ? matchingProfile
      : [...this.clients.values()].find((client) => client.listeners.has(sessionId)) || matchingProfile;
    // Manual cancel goes through the same drain path as a timeout so the busy guard is kept
    // until the original session/prompt reply lands.
    const guard = this.busySessions.get(sessionId);
    if (guard) {
      if (typeof guard.cancel === "function") guard.cancel();
      else guard.cancelRequested = true;
      await Promise.race([guard.settled.promise, guard.stopDone.promise]);
      return guard.teardownPending;
    }
    if (!state) return;
    // No turn is registered yet (session-ready race): remember the cancel for the dispatch path.
    if (!state.earlyCancelSessions) state.earlyCancelSessions = new Set();
    state.earlyCancelSessions.add(sessionId);
    this.#sendCancel(state, sessionId, "manual");
  }

  releaseCwd(cwd) {
    const { key } = normalizeCwd(cwd);
    return releaseAcpClients([...this.clients.values()].filter((state) => state.cwdKey === key));
  }

  async fetchProviderModels(options) {
    return fetchProviderModels(options);
  }

  async testApiConnection(options) {
    return testApiConnection(options);
  }

  async shutdown() {
    this.shuttingDown = true;
    try {
      const clients = [...this.clients.values()];
      for (const state of clients) {
        state.initialized = false;
        clearTimeout(state.idleTimer);
      }
      const results = await Promise.all(clients.map((state) => closeAcpClient(state, { force: true })));
      const result = { verified: results.every((r) => r.verified), exited: results.every((r) => r.exited),
        unverifiedPids: results.filter((r) => !r.verified && r.pid).map((r) => r.pid) };
      await Promise.allSettled(this.connecting.values());
      return result;
    } finally {
      this.shuttingDown = false;
    }
  }
}
