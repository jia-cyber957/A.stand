import { ROLE_SPECS } from "../core/constants.mjs";
import { resolveCodexBinary } from "../core/paths.mjs";
import { proxyFingerprint, UpstreamProtocolError, utf8EnvChecked } from "./base.mjs";
import { accountScope, classifyCodexError, currentCodexAccountScope, readCodexRateLimits } from "./codex/quota.mjs";
import { codexAccountIdentity } from "./codex/account-identity.mjs";
import { buildCodexStartupArgs, connectCodexAppServer, connectCodexBounded } from "./codex/connection.mjs";
import { ensureCodexThread } from "./codex/thread.mjs";
import { listCodexModels } from "./codex/models.mjs";
import { runCodexReview, runCodexTurn } from "./codex/turn.mjs";
import { hasProcessLeases, processBudget, SLOT_TIER_COLD, SLOT_TIER_WARM } from "./acp-base/pool.mjs";
import { ACP_IDLE_MS, closeAcpClient, resolveIdleMs } from "./acp-base/lifecycle.mjs";

export { codexQuotaExhaustion, currentCodexAccountScope, isFreshCodexQuota } from "./codex/quota.mjs";

export class CodexEngine {
  #latestRateLimits = null;

  constructor(getKeepOfficePlugins, { dataDir = "", reapIdleMs = ACP_IDLE_MS, budget = processBudget,
    resolveBinaryFn = resolveCodexBinary, apiMount = null } = {}) {
    this.apiMount = apiMount;
    this.resolveBinaryFn = resolveBinaryFn;
    this.processBudget = budget;
    this.reapIdleMs = reapIdleMs;
    this.inUse = 0;
    this.id = "codex";
    this.getKeepOfficePlugins = getKeepOfficePlugins;
    this.dataDir = typeof dataDir === "string" ? dataDir : "";
    this.proc = null;
    this.initialized = false;
    this.serverVersion = "";
    this.spawnedWithKeepOffice = null;
    this.proxyFingerprint = "";
    this.nextId = 1;
    this.pending = new Map();
    this.loadedThreads = new Set();
    this.threadRoles = new Map();
    this.threadSandboxes = new Map();
    this.activeTurns = new Map(); // threadId -> current turn ID and pending interrupt
    this.turnListeners = new Map(); // threadId -> callback(msg)
    this.earlyThreadEvents = new Map(); // threadId -> { events, expiresAt } for late-registered turns
    this.stderrRing = [];
    this.connectionGeneration = 0;
    this.connectionAccountScope = null;
    this.connectionAccountIdentity = "";
    this.latestModels = [];
    this.modelsFetchedAt = 0;
    this.connectingPromise = null;
  }

  currentAccountScope() {
    return currentCodexAccountScope();
  }

  #matchesQuotaScope(snapshot) {
    return snapshot?.generation === this.connectionGeneration &&
      snapshot.accountScope === this.currentAccountScope();
  }

  isCurrentQuotaSnapshot(snapshot) {
    return Boolean(this.initialized && snapshot && this.latestRateLimits === snapshot);
  }

  get latestRateLimits() {
    return this.#matchesQuotaScope(this.#latestRateLimits) ? this.#latestRateLimits : null;
  }

  set latestRateLimits(snapshot) {
    this.#latestRateLimits = snapshot;
  }

  get rateLimitsFetchedAt() {
    return this.latestRateLimits?.fetchedAtMs ?? 0;
  }

  #invalidateQuotaSnapshot() {
    if (this.#latestRateLimits) this.#latestRateLimits = { ...this.#latestRateLimits, stale: true };
  }

  /**
   * Bound accessor for the private transport helpers, so the protocol modules can
   * stay out of the class body without widening the engine's public surface.
   */
  #ctx() {
    return {
      sendRaw: (obj) => this.#sendRaw(obj),
      request: (method, params, timeoutMs) => this.#request(method, params, timeoutMs),
      setActiveTurnId: (threadId, id) => this.#setActiveTurnId(threadId, id),
      classifyError: (errText) => classifyCodexError(this, errText),
      invalidateQuota: () => this.#invalidateQuotaSnapshot(),
      matchesQuotaScope: (snapshot) => this.#matchesQuotaScope(snapshot),
    };
  }

  async ensureConnected() {
    clearTimeout(this.idleTimer);
    if (this.stopping) await this.stopping;
    if (this.unverifiedStop) {
      // Never brick the engine on a stale unverified flag: actively re-verify the previous
      // app-server exit. Only a still-unverified retry fails the caller.
      const retried = await this.shutdown();
      if (!retried.verified) throw new Error("Could not verify exit of the previous Codex app-server");
    }
    try { await connectCodexBounded(() => this.#connectOnce()); }
    finally { this.armIdle(); }
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    if (!this.initialized || this.connectingPromise || this.stopping || hasProcessLeases(this)) return;
    this.budgetTicket?.touch();
    this.idleTimer = setTimeout(() => {
      if (this.initialized && !this.connectingPromise && !hasProcessLeases(this)) void this.shutdown();
    }, resolveIdleMs(this));
    this.idleTimer.unref?.();
  }

  async #withLease(run) {
    clearTimeout(this.idleTimer);
    this.inUse++;
    this.budgetTicket?.touch();
    try { return await run(); }
    finally { this.inUse--; this.armIdle(); }
  }

  /**
   * One connect pass. Resolves `true` once `this` holds a connection bound to the account scope it
   * resolves right now, `false` when the scope flipped mid-flight or another connect is still
   * running and the bounded loop should try again.
   */
  async #connectOnce() {
    const keepOffice = Boolean(this.getKeepOfficePlugins?.());
    const env = { ...await utf8EnvChecked(), ...this.apiMount?.env };
    const scope = accountScope(env.CODEX_HOME);
    if (scope !== this.currentAccountScope()) return false;
    const fp = proxyFingerprint(env);
    const identity = codexAccountIdentity(scope, env).identity;
    if (this.connectingPromise) {
      await this.connectingPromise;
      return false;
    }
    const busy = this.pending.size > 0 || this.activeTurns.size > 0;
    if (this.proc && !this.proc.killed && this.initialized && this.spawnedWithKeepOffice === keepOffice &&
        this.connectionAccountScope === scope && this.connectionAccountIdentity === identity) {
      const proxyFlipped = Boolean(this.proxyFingerprint) && this.proxyFingerprint !== fp;
      if (!proxyFlipped || busy) return true;
    } else if (this.proc && !this.proc.killed && this.initialized && busy) {
      // The account scope moved while a turn is still streaming on the current connection. Tearing
      // it down would kill live work, so report "not settled" and let the caller retry or fail.
      return false;
    }

    this.connectingPromise = (async () => {
      if (this.proc) {
        const stopped = await this.shutdown();
        if (!stopped.verified) throw new Error("Could not verify exit of the previous Codex app-server");
      }

      const bin = this.resolveBinaryFn();
      if (!bin) {
        throw new Error("Codex CLI not found. Install via: npm install -g @openai/codex");
      }

      const args = buildCodexStartupArgs(keepOffice, { codexHome: env.CODEX_HOME, dataDir: this.dataDir });
      if (this.apiMount) args.push(...this.apiMount.args);
      this.spawnedWithKeepOffice = keepOffice;
      const generation = ++this.connectionGeneration;
      this.connectionAccountScope = scope;
      this.connectionAccountIdentity = identity;
      this.latestRateLimits = null;
      this.loadedThreads.clear();
      this.threadSandboxes.clear();
      this.stderrRing = [];

      const ticket = this.budgetTicket = await this.processBudget.acquire({
        lane: this.probeOnly ? "probe" : "business",
        tier: this.probeOnly ? SLOT_TIER_COLD : SLOT_TIER_WARM,
      });
      this.slotTier = this.probeOnly ? SLOT_TIER_COLD : SLOT_TIER_WARM;
      ticket.bind(this, () => this.shutdown());
      try {
        await connectCodexAppServer(this, this.#ctx(), { bin, args, env, scope, fp, generation });
      } catch (error) {
        if (this.proc) await this.shutdown();
        else ticket.release();
        throw error;
      }
    })();

    try {
      await this.connectingPromise;
    } finally {
      this.connectingPromise = null;
    }
    return scope === this.currentAccountScope() && identity === codexAccountIdentity(scope).identity;
  }

  #sendRaw(obj) {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  #request(method, params = {}, timeoutMs = 45_000) {
    clearTimeout(this.idleTimer);
    this.budgetTicket?.touch();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.armIdle();
        reject(new UpstreamProtocolError("codex", this.serverVersion, method, `timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          this.armIdle();
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          this.armIdle();
          reject(e);
        },
      });
      try {
        this.#sendRaw({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.armIdle();
        reject(error);
      }
    });
  }

  async readRateLimits(force = false) {
    return this.#withLease(() => readCodexRateLimits(this, this.#ctx(), force));
  }

  async listModels(force = false, options) {
    return this.#withLease(() => listCodexModels(this, this.#ctx(), force, options));
  }

  async #ensureThread(options) {
    return ensureCodexThread(this, this.#ctx(), options);
  }

  async runTurn(options) {
    return this.#withLease(() => runCodexTurn(this, { ...this.#ctx(), ensureThread: (opts) => this.#ensureThread(opts) }, options));
  }

  async runReview(options) {
    return this.#withLease(() => runCodexReview(this, { ...this.#ctx(), ensureThread: (opts) => this.#ensureThread(opts) }, options));
  }

  async compactSession(sessionId) {
    return this.#withLease(async () => {
      await this.ensureConnected();
      return this.#request("thread/compact/start", { threadId: sessionId });
    });
  }

  async forkSession(sessionId, cwd, role) {
    return this.#withLease(async () => {
      await this.ensureConnected();
      const spec = ROLE_SPECS[role] || ROLE_SPECS.oracle;
      const res = await this.#request("thread/fork", {
        threadId: sessionId,
        cwd,
        sandbox: spec.sandbox,
        approvalPolicy: "never",
      });
      const newId = res?.thread?.id;
      if (newId) {
        this.loadedThreads.add(newId);
        this.threadRoles.set(newId, role);
      }
      return { sessionId: newId };
    });
  }

  async steerTurn(sessionId, text) {
    return this.#withLease(async () => {
      await this.ensureConnected();
      const active = this.activeTurns.get(sessionId);
      return this.#request("turn/steer", {
        threadId: sessionId,
        ...(active?.id ? { expectedTurnId: active.id } : {}),
        input: [{ type: "text", text }],
      });
    });
  }

  #setActiveTurnId(threadId, id) {
    const turn = this.activeTurns.get(threadId);
    if (!turn || !id) return;
    turn.id = id;
    if (turn.interruptPending) {
      turn.interruptPending = false;
      void this.#request("turn/interrupt", { threadId, turnId: id }).catch(() => {});
    }
  }

  async interruptTurn(sessionId) {
    const turn = this.activeTurns.get(sessionId);
    if (!turn) return;
    if (!turn.id) {
      turn.interruptPending = true;
      return;
    }
    return this.#request("turn/interrupt", { threadId: sessionId, turnId: turn.id });
  }

  async deleteSession(sessionId) {
    return this.#withLease(async () => {
      if (!sessionId) return;
      try {
        await this.ensureConnected();
        await this.#request("thread/delete", { threadId: sessionId });
      } catch {}
      this.loadedThreads.delete(sessionId);
      this.threadRoles.delete(sessionId);
      this.threadSandboxes.delete(sessionId);
    });
  }

  async healthCheck() {
    return this.#withLease(async () => {
      const t0 = Date.now();
      await this.ensureConnected();
      const rateLimits = await this.readRateLimits(true);
      return {
        ok: true,
        engine: "codex",
        version: this.serverVersion,
        latencyMs: Date.now() - t0,
        rateLimits,
      };
    });
  }

  shutdown() {
    if (this.stopping) return this.stopping;
    clearTimeout(this.idleTimer);
    const p = this.proc || this.unverifiedProc;
    const ticket = this.budgetTicket;
    this.initialized = false;
    this.connectionAccountScope = null;
    this.loadedThreads.clear();
    this.#invalidateQuotaSnapshot();
    const stopping = (p ? closeAcpClient({ proc: p, pending: this.pending, budgetTicket: ticket })
      : Promise.resolve({ verified: true, exited: true })).then((result) => {
      if (result.verified) {
        this.unverifiedStop = false;
        this.unverifiedProc = null;
        for (const pending of this.pending.values()) pending.reject(new Error("Codex process closed"));
        this.pending.clear();
        ticket?.release();
        if (this.proc === p) this.proc = null;
      } else {
        // Keep the engine retryable instead of permanently bricked: the background
        // Quarantine reaper retries `shutdown()` and `ensureConnected()` re-verifies.
        this.unverifiedStop = true;
        this.unverifiedProc = p;
        ticket?.quarantine?.(result);
      }
      return { ...result, unverifiedPids: !result.verified && p?.pid ? [p.pid] : [] };
    });
    this.stopping = stopping;
    void stopping.finally(() => { if (this.stopping === stopping) this.stopping = null; }).catch(() => {});
    return stopping;
  }
}
