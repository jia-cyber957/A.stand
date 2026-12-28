/**
 * Process-wide budget shared by the ACP shells and native Codex, with:
 * - Dual-lane isolation: Business Pool (`lane: "business"`) vs Probe Lane (`lane: "probe"`),
 *   so short-lived health/model probes can never evict live L2/L3 warm business contexts;
 * - L1–L4 slot tiers (`hot_sticky`, `warm_restorable`, `cold_disposable`) for weighted LRU;
 * - Background Quarantine async reaper (exponential backoff retry for `verified: false` closes);
 * - OS memory watermark integration (green/yellow/red pre-emptive sweep & red-zone backpressure);
 * - Lightweight ephemeral process ledger for Claude Code & Headless turn processes.
 */

export const DEFAULT_PROCESS_LIMIT = 4;
/** Extra slots above the configured global concurrency, reserved for burst / handoff headroom. */
export const PROCESS_LIMIT_HEADROOM = 2;
/** Dedicated short-lived probe lane concurrency (health / model discovery / cooldown probes). */
export const DEFAULT_PROBE_LIMIT = 2;
/** Default exponential backoff schedule for background Quarantine verification retries. */
export const DEFAULT_QUARANTINE_BACKOFF_MS = Object.freeze([5_000, 15_000, 30_000, 60_000]);
/** Yellow-zone hot_sticky pre-emptive idle threshold (5 minutes). */
export const YELLOW_HOT_IDLE_MS = 5 * 60_000;

export const SLOT_TIER_COLD = "cold_disposable";
export const SLOT_TIER_WARM = "warm_restorable";
export const SLOT_TIER_HOT = "hot_sticky";

const TIER_EVICT_PRIORITY = Object.freeze({
  [SLOT_TIER_COLD]: 1,
  [SLOT_TIER_WARM]: 2,
  [SLOT_TIER_HOT]: 3,
});

function normalizeTier(tier) {
  return Object.hasOwn(TIER_EVICT_PRIORITY, tier) ? tier : SLOT_TIER_HOT;
}

/**
 * Slots to allow for a configured `maxConcurrency`. Never below the historical
 * default, and always `maxConcurrency + headroom`.
 */
export function resolveProcessLimit(maxConcurrency) {
  const concurrency = Number.isSafeInteger(maxConcurrency) && maxConcurrency > 0 ? maxConcurrency : 0;
  return Math.max(DEFAULT_PROCESS_LIMIT, concurrency + PROCESS_LIMIT_HEADROOM);
}

export function hasProcessLeases(state) {
  return Boolean(state?.inUse || state?.pending?.size || state?.activeTurns?.size || state?.turns?.size || state?.connectingPromise ||
    [...(state?.afterglow?.values() || [])].some((entry) => entry.leased));
}

export class ProcessBudgetError extends Error {
  constructor(message = "[PROCESS_BUDGET_BUSY] All engine process slots are leased or could not be safely released; retry later") {
    super(message);
    this.code = "PROCESS_BUDGET_BUSY";
    this.retryable = true;
  }
}

export class MemoryPressureError extends Error {
  constructor(watermark = null) {
    const detail = watermark
      ? `free ${watermark.freeGb} GB / ${watermark.totalGb} GB (${watermark.freePct}%)`
      : "system free memory below red watermark";
    super(`[SYSTEM_MEMORY_PRESSURE] Low system memory (${detail}). Idle CLI slots were flushed; reuse an active session, switch to an API channel, or retry once memory recovers.`);
    this.code = "SYSTEM_MEMORY_PRESSURE";
    this.status = "system_memory_pressure";
    this.retryable = true;
    this.watermark = watermark;
  }
}

export class ProcessBudget {
  constructor({
    limit = DEFAULT_PROCESS_LIMIT,
    probeLimit = DEFAULT_PROBE_LIMIT,
    quarantineBackoffMs = DEFAULT_QUARANTINE_BACKOFF_MS,
    watermarkGuard = null,
    yellowHotIdleMs = YELLOW_HOT_IDLE_MS,
  } = {}) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Process budget limit must be a positive integer");
    if (!Number.isInteger(probeLimit) || probeLimit < 1) throw new Error("Probe lane limit must be a positive integer");
    this.limit = limit;
    this.probeLimit = probeLimit;
    this.quarantineBackoffMs = Array.isArray(quarantineBackoffMs) && quarantineBackoffMs.length
      ? [...quarantineBackoffMs]
      : [...DEFAULT_QUARANTINE_BACKOFF_MS];
    this.yellowHotIdleMs = Math.max(0, Number(yellowHotIdleMs) || YELLOW_HOT_IDLE_MS);
    this.watermarkGuard = watermarkGuard || null;
    this.entries = new Set();
    this.ephemeralProcs = new Set();
    this.sequence = 0;
    this.serial = Promise.resolve();
    this.quarantineTimer = null;
    this.reapingQuarantine = false;
    // Set by dispose(); blocks any late quarantine from re-arming the background reaper.
    this.disposed = false;
  }

  attachWatermarkGuard(guard) {
    this.watermarkGuard = guard || null;
    // A fresh orchestrator in the same process re-enables scheduling through a real guard.
    if (guard) this.disposed = false;
    return this;
  }

  /**
   * Re-align the pool with the configured global concurrency. When lowered below the
   * current resident count, asynchronously sweeps surplus unleased cold/warm slots.
   */
  setLimit(limit) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Process budget limit must be a positive integer");
    const previous = this.limit;
    this.limit = limit;
    if (limit < previous) {
      const surplus = this.#laneEntries("business").length - limit;
      if (surplus > 0) void this.sweepIdle({ maxEvict: surplus, tiers: [SLOT_TIER_COLD, SLOT_TIER_WARM, SLOT_TIER_HOT] }).catch(() => {});
    }
    return this.limit;
  }

  #laneEntries(lane) {
    const out = [];
    for (const entry of this.entries) {
      if (entry.lane === lane) out.push(entry);
    }
    return out;
  }

  /**
   * A slot may be reclaimed when it is bound to a state that is not mid-close and
   * holds no lease. `initialized` is deliberately NOT required so retired slots with
   * unverified exits stay retryable.
   */
  #reclaimable(entry) {
    const state = entry.state;
    return Boolean(state && typeof entry.close === "function" && !entry.evicting && !state.closing && !hasProcessLeases(state));
  }

  #evictRank(entry) {
    if (entry.quarantined || !entry.state?.initialized) return 0;
    return TIER_EVICT_PRIORITY[normalizeTier(entry.tier)] ?? 3;
  }

  #sortCandidates(entries) {
    return entries.sort((a, b) => {
      const rankDiff = this.#evictRank(a) - this.#evictRank(b);
      if (rankDiff !== 0) return rankDiff;
      return a.used - b.used;
    });
  }

  async #tryEvict(entry) {
    if (!this.#reclaimable(entry)) return false;
    entry.evicting = true;
    // A synchronous throw from close() must never strand `evicting = true` on the entry.
    let result;
    try { result = await entry.close(); } catch { result = { verified: false }; }
    if (result?.verified) {
      this.entries.delete(entry);
      return true;
    }
    entry.evicting = false;
    this.#markQuarantined(entry, result);
    return false;
  }

  #markQuarantined(entry, result = null) {
    if (!this.entries.has(entry)) return;
    const now = Date.now();
    entry.quarantined = true;
    entry.lastUnverified = result || entry.lastUnverified || { verified: false };
    const attempt = entry.quarantineAttempts || 0;
    const delayMs = this.quarantineBackoffMs[Math.min(attempt, this.quarantineBackoffMs.length - 1)];
    entry.nextRetryAt = now + delayMs;
    this.#scheduleQuarantineReap();
  }

  #scheduleQuarantineReap() {
    if (this.disposed) return;
    if (this.quarantineTimer) {
      clearTimeout(this.quarantineTimer);
      this.quarantineTimer = null;
    }
    let earliest = Infinity;
    for (const entry of this.entries) {
      if (!entry.quarantined) continue;
      const at = Number.isFinite(entry.nextRetryAt) ? entry.nextRetryAt : Date.now();
      if (at < earliest) earliest = at;
    }
    if (!Number.isFinite(earliest)) return;
    const waitMs = Math.max(10, earliest - Date.now());
    this.quarantineTimer = setTimeout(() => {
      this.quarantineTimer = null;
      void this.reapQuarantine();
    }, waitMs);
    this.quarantineTimer.unref?.();
  }

  /**
   * Background Quarantine async reaper: retries `entry.close()` with exponential backoff
   * and frees the slot the moment verification succeeds. Never blocks `acquire()`.
   */
  async reapQuarantine({ force = false } = {}) {
    if (this.disposed) return { attempted: 0, reclaimed: 0, remaining: this.quarantinedCount() };
    if (this.reapingQuarantine) return { attempted: 0, reclaimed: 0, remaining: this.quarantinedCount() };
    this.reapingQuarantine = true;
    let attempted = 0;
    let reclaimed = 0;
    try {
      const now = Date.now();
      const due = [...this.entries].filter((entry) =>
        entry.quarantined && (force || (entry.nextRetryAt ?? 0) <= now) && this.#reclaimable(entry));
      for (const entry of due) {
        // Re-check right before closing: acquire() may have reclaimed or leased the slot meanwhile.
        if (this.disposed || !this.#reclaimable(entry)) continue;
        attempted++;
        entry.evicting = true;
        let result;
        try { result = await entry.close(); } catch { result = { verified: false }; }
        if (result?.verified) {
          this.entries.delete(entry);
          reclaimed++;
        } else {
          entry.evicting = false;
          entry.quarantineAttempts = (entry.quarantineAttempts || 0) + 1;
          this.#markQuarantined(entry, result);
        }
      }
    } finally {
      this.reapingQuarantine = false;
      if (!this.disposed) this.#scheduleQuarantineReap();
    }
    return { attempted, reclaimed, remaining: this.quarantinedCount() };
  }

  quarantinedCount() {
    let count = 0;
    for (const entry of this.entries) {
      if (entry.quarantined || (entry.state && !entry.state.initialized && !entry.state.closing && !hasProcessLeases(entry.state))) {
        count++;
      }
    }
    return count;
  }

  /**
   * Proactively sweep unleased idle slots matching `tiers` (and optional per-tier min idle age).
   */
  async sweepIdle({
    tiers = [SLOT_TIER_COLD, SLOT_TIER_WARM, SLOT_TIER_HOT],
    minIdleByTier = null,
    maxEvict = Infinity,
    includeQuarantine = true,
  } = {}) {
    const allowed = new Set(tiers);
    const now = Date.now();
    const candidates = this.#sortCandidates([...this.entries].filter((entry) => {
      if (!this.#reclaimable(entry)) return false;
      const isRetired = entry.quarantined || !entry.state?.initialized;
      if (isRetired) return includeQuarantine;
      const tier = normalizeTier(entry.tier);
      if (!allowed.has(tier)) return false;
      const minIdle = minIdleByTier?.[tier] ?? 0;
      const idleFor = now - (entry.idleSince || entry.touchedAt || now);
      return idleFor >= minIdle;
    }));
    let evicted = 0;
    for (const entry of candidates) {
      if (evicted >= maxEvict) break;
      if (await this.#tryEvict(entry)) evicted++;
    }
    return { evicted };
  }

  /**
   * Called by the 15s OS memory watermark guard on yellow/red samples.
   */
  async handleWatermark(sample) {
    if (!sample) return { evicted: 0 };
    if (sample.level === "yellow") {
      return this.sweepIdle({
        tiers: [SLOT_TIER_COLD, SLOT_TIER_WARM, SLOT_TIER_HOT],
        minIdleByTier: {
          [SLOT_TIER_COLD]: 0,
          [SLOT_TIER_WARM]: 0,
          [SLOT_TIER_HOT]: this.yellowHotIdleMs,
        },
      });
    }
    if (sample.level === "red") {
      return this.sweepIdle({
        tiers: [SLOT_TIER_COLD, SLOT_TIER_WARM, SLOT_TIER_HOT],
      });
    }
    return { evicted: 0 };
  }

  /**
   * Check whether a new heavy CLI spawn should be rejected under OS red memory watermark.
   * Existing warm reuse and pure API channels bypass this guard.
   */
  async assertRedZoneCapacity({ allowInRedZone = false } = {}) {
    if (allowInRedZone || !this.watermarkGuard) return;
    let snap = this.watermarkGuard.sample({ notify: false });
    if (snap.level !== "red") return;
    await this.sweepIdle({ tiers: [SLOT_TIER_COLD, SLOT_TIER_WARM, SLOT_TIER_HOT] });
    snap = this.watermarkGuard.sample({ notify: false });
    if (snap.level === "red") throw new MemoryPressureError(snap);
  }

  /** Lightweight ledger for turn-scoped ephemeral processes (Claude Code / Headless). */
  trackEphemeral(engineId, proc = null) {
    const token = { engineId: String(engineId || "ephemeral"), pid: proc?.pid ?? null, startedAt: Date.now() };
    this.ephemeralProcs.add(token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.ephemeralProcs.delete(token);
    };
  }

  /** Reserve BEFORE spawning. Serial admission also counts children still initializing. */
  acquire({ lane = "business", tier = SLOT_TIER_HOT, allowInRedZone = false, deferrable = false } = {}) {
    const targetLane = lane === "probe" ? "probe" : "business";
    const initialTier = normalizeTier(tier);
    const admission = this.serial.then(async () => {
      if (targetLane === "probe" && deferrable && this.watermarkGuard) {
        // A background/unforced probe is always deferrable: never spawn a short-lived discovery
        // or cooldown child while the host already sits in the yellow/red memory watermark.
        const level = this.watermarkGuard.level();
        if (level === "yellow" || level === "red") {
          throw new ProcessBudgetError(`[PROBE_DEFERRED] Background probe deferred while memory watermark is ${level}`);
        }
      }
      if (targetLane === "business" && !allowInRedZone && this.watermarkGuard) {
        await this.assertRedZoneCapacity({ allowInRedZone: false });
      }

      const cap = targetLane === "probe" ? this.probeLimit : this.limit;
      let laneList = this.#laneEntries(targetLane);
      if (laneList.length >= cap) {
        // Strict lane isolation: probes may ONLY reclaim retired/idle probe slots,
        // NEVER evicting a live L2/L3 business slot.
        const candidates = this.#sortCandidates(laneList.filter((entry) => this.#reclaimable(entry)));
        for (const entry of candidates) {
          if (!this.#reclaimable(entry)) continue;
          await this.#tryEvict(entry);
          laneList = this.#laneEntries(targetLane);
          if (laneList.length < cap) break;
        }
      }
      if (laneList.length >= cap) throw new ProcessBudgetError();

      const now = Date.now();
      const entry = {
        lane: targetLane,
        tier: initialTier,
        state: null,
        close: null,
        used: ++this.sequence,
        touchedAt: now,
        idleSince: now,
        evicting: false,
        quarantined: false,
        quarantineAttempts: 0,
        nextRetryAt: 0,
        lastUnverified: null,
      };
      this.entries.add(entry);
      return {
        lane: targetLane,
        bind: (state, close) => { entry.state = state; entry.close = close; },
        touch: () => {
          const ts = Date.now();
          entry.used = ++this.sequence;
          entry.touchedAt = ts;
          if (!hasProcessLeases(entry.state)) entry.idleSince = ts;
        },
        setTier: (nextTier) => {
          entry.tier = normalizeTier(nextTier);
          if (!hasProcessLeases(entry.state)) entry.idleSince = Date.now();
        },
        quarantine: (result) => { this.#markQuarantined(entry, result); },
        release: () => {
          this.entries.delete(entry);
          if (entry.quarantined) this.#scheduleQuarantineReap();
        },
      };
    });
    this.serial = admission.catch(() => {});
    return admission;
  }

  getStats() {
    let active = 0;
    let hotSticky = 0;
    let warmRestorable = 0;
    let coldDisposable = 0;
    let probes = 0;
    let quarantined = 0;
    const quarantinedPids = [];

    for (const entry of this.entries) {
      const isRetired = entry.quarantined ||
        (entry.state && !entry.state.initialized && !entry.state.closing && !hasProcessLeases(entry.state));
      if (isRetired) {
        quarantined++;
        const pid = entry.state?.proc?.pid ?? entry.state?.unverifiedProc?.pid;
        if (Number.isInteger(pid) && pid > 0) quarantinedPids.push(pid);
        continue;
      }
      if (entry.lane === "probe") {
        probes++;
        continue;
      }
      if (!entry.state || hasProcessLeases(entry.state)) {
        active++;
        continue;
      }
      const tier = normalizeTier(entry.tier);
      if (tier === SLOT_TIER_COLD) coldDisposable++;
      else if (tier === SLOT_TIER_WARM) warmRestorable++;
      else hotSticky++;
    }

    return {
      limit: this.limit,
      probeLimit: this.probeLimit,
      total: this.entries.size,
      active,
      hotSticky,
      warmRestorable,
      coldDisposable,
      probes,
      quarantined,
      quarantinedPids: quarantinedPids.slice(0, 12),
      ephemeralActive: this.ephemeralProcs.size,
      watermark: this.watermarkGuard ? this.watermarkGuard.snapshot() : null,
    };
  }

  dispose() {
    // Stop the background reaper for good: a late unverified close (e.g. an engine teardown
    // still running during orchestrator shutdown) must not re-arm a timer after disposal.
    this.disposed = true;
    if (this.quarantineTimer) {
      clearTimeout(this.quarantineTimer);
      this.quarantineTimer = null;
    }
  }
}

export const processBudget = new ProcessBudget();

/** Shared ACP pool lookup and connection deduplication; shells keep protocol/session policy. */
export async function pooledAcpClient(engine, key, connect, { reuse = () => true, close } = {}) {
  if (engine.shuttingDown) throw new Error("ACP engine is shutting down");
  if (engine.connecting.has(key)) return engine.connecting.get(key);
  const existing = engine.clients.get(key);
  if (existing?.initialized && !existing.closing && existing.proc?.pid && !existing.proc.killed &&
      existing.proc.exitCode == null && existing.proc.signalCode == null && reuse(existing)) {
    existing.budgetTicket?.touch();
    return existing;
  }
  // Defer connect by one microtask so even an immediately failing connect is deduplicated.
  const pending = Promise.resolve().then(async () => {
    if (existing && !(await close(existing)).verified) throw new Error("Previous ACP process exit could not be verified");
    if (engine.shuttingDown) throw new Error("ACP engine is shutting down");
    return connect();
  });
  engine.connecting.set(key, pending);
  try { return await pending; }
  finally { if (engine.connecting.get(key) === pending) engine.connecting.delete(key); }
}
