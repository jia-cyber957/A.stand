import os from "node:os";

/**
 * Dependency-free hardware concurrency recommendation and OS memory watermark guard.
 *
 * Lives under `src/core` (Node builtins only) so both `src/core/*` and `src/engines/*`
 * can share the exact same limits and sampling logic without circular dependencies.
 */

export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY_HARD_LIMIT = 16;
export const AUTO_RECOMMEND_CAP = 12;
export const WATERMARK_INTERVAL_MS = 15_000;

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export const WATERMARK_THRESHOLDS = Object.freeze({
  redFreePct: 15,
  redFreeBytes: 1.5 * GIB,
  yellowFreePct: 25,
  yellowFreeBytes: 3 * GIB,
  absoluteFloorMinTotalBytes: 4 * GIB,
});

/**
 * Compute the recommended global concurrency from host logical CPUs and total RAM.
 * Formula: min(cpus, floor(totalMemGB / 3)), clamped to [1, AUTO_RECOMMEND_CAP].
 * Example: 4C / 16 GB -> 4; 2C / 8 GB -> 2; 8C / 32 GB -> 8; 16C / 64 GB -> 12.
 */
export function recommendMaxConcurrency({ cpus, totalMemBytes } = {}) {
  const cpuCount = Number.isFinite(cpus) && cpus > 0
    ? Math.floor(cpus)
    : Math.max(1, (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus()?.length) || 4);
  const totalBytes = Number.isFinite(totalMemBytes) && totalMemBytes > 0
    ? totalMemBytes
    : os.totalmem();
  const totalMemGb = totalBytes / GIB;
  const memBased = Math.max(MIN_CONCURRENCY, Math.floor(totalMemGb / 3));
  const recommended = Math.max(
    MIN_CONCURRENCY,
    Math.min(MAX_CONCURRENCY_HARD_LIMIT, AUTO_RECOMMEND_CAP, cpuCount, memBased),
  );
  return {
    recommended,
    cpus: cpuCount,
    totalMemGb: Number(totalMemGb.toFixed(1)),
    minLimit: MIN_CONCURRENCY,
    maxLimit: MAX_CONCURRENCY_HARD_LIMIT,
  };
}

/**
 * Zero-child-process OS memory watermark sample (green / yellow / red).
 */
export function sampleMemoryWatermark({ freemem, totalmem, now = Date.now() } = {}) {
  const totalBytes = Number.isFinite(totalmem) && totalmem > 0 ? totalmem : os.totalmem();
  const rawFree = Number.isFinite(freemem) && freemem >= 0 ? freemem : os.freemem();
  const freeBytes = Math.max(0, Math.min(totalBytes, rawFree));
  const freePct = totalBytes > 0 ? Number(((freeBytes / totalBytes) * 100).toFixed(1)) : 100;
  const useAbsFloor = totalBytes >= WATERMARK_THRESHOLDS.absoluteFloorMinTotalBytes;

  let level = "green";
  if (freePct < WATERMARK_THRESHOLDS.redFreePct ||
      (useAbsFloor && freeBytes < WATERMARK_THRESHOLDS.redFreeBytes)) {
    level = "red";
  } else if (freePct < WATERMARK_THRESHOLDS.yellowFreePct ||
      (useAbsFloor && freeBytes < WATERMARK_THRESHOLDS.yellowFreeBytes)) {
    level = "yellow";
  }

  return {
    level,
    freePct,
    freeMb: Math.round(freeBytes / MIB),
    totalMb: Math.round(totalBytes / MIB),
    freeGb: Number((freeBytes / GIB).toFixed(2)),
    totalGb: Number((totalBytes / GIB).toFixed(1)),
    sampledAt: now,
  };
}

export class SystemWatermarkGuard {
  constructor({ intervalMs = WATERMARK_INTERVAL_MS, sampler = null, onSample = null } = {}) {
    this.intervalMs = Math.max(50, Number(intervalMs) || WATERMARK_INTERVAL_MS);
    this.sampler = typeof sampler === "function" ? sampler : () => sampleMemoryWatermark();
    this.onSample = typeof onSample === "function" ? onSample : null;
    this.latest = null;
    this.timer = null;
  }

  sample({ notify = true } = {}) {
    const previous = this.latest?.level || null;
    const next = this.sampler();
    this.latest = next;
    if (notify && this.onSample) {
      try {
        this.onSample(next, previous);
      } catch {}
    }
    return next;
  }

  level() {
    return (this.latest || this.sample({ notify: false })).level;
  }

  snapshot() {
    const snap = this.latest || this.sample({ notify: false });
    return { ...snap };
  }

  start() {
    if (this.timer) return this;
    this.sample({ notify: true });
    this.timer = setInterval(() => {
      this.sample({ notify: true });
    }, this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
