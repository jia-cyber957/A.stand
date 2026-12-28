import { safeKill } from "../../engines/base.mjs";
import { probeNpmMajor, spawnNpm } from "./spec.mjs";
import { buildCliUpgradeSpec, probeCliInstalledVersion, resolveCliUpgradeTargets } from "./upgrade-targets.mjs";
import { killUpgradeProcess, runCliUpgradeAttempts } from "./upgrade-exec.mjs";
import { emit as emitInstallSession, isCliInstallRunning, setCliInstallSession } from "./sessions.mjs";
import { acquireEngineUpgradeLock, releaseEngineUpgradeLock } from "./upgrade-lock.mjs";

const LOCK_OWNER = "upgrade-manager";

export const CLI_UPGRADE_STATUSES = Object.freeze([
  "queued", "running", "completed", "failed", "deferred_in_use", "cancelled",
]);

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_KILL_TIMEOUT_MS = 8_000;
const MAX_BATCH = 64;
const DEFERRED_MESSAGE = "有任务运行中，已延后升级";

const STATUS_LABELS = {
  queued: "排队中",
  running: "升级中",
  completed: "升级完成",
  failed: "升级失败",
  deferred_in_use: "已延后（有任务运行中）",
  cancelled: "已取消",
};

function emptySnapshot() {
  return {
    active: false,
    batchId: "",
    total: 0,
    completed: 0,
    failed: 0,
    deferred: 0,
    currentEngineId: "",
    items: [],
  };
}

function publicItem(item) {
  return {
    engineId: item.engineId,
    name: item.name,
    status: item.status,
    fromVersion: item.fromVersion,
    targetVersion: item.targetVersion,
    actualVersion: item.actualVersion,
    error: item.error,
    startedAt: item.startedAt,
    finishedAt: item.finishedAt,
  };
}

function statusCount(items, status) {
  return items.reduce((count, item) => count + (item.status === status ? 1 : 0), 0);
}

function isBusyValue(value) {
  if (!value) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") {
    if (Array.isArray(value.jobIds)) return value.jobIds.length > 0;
    return Boolean(value.busy ?? value.running ?? false);
  }
  return Boolean(value);
}

function makeInstallSession(item, startedAt) {
  return {
    engineId: item.engineId,
    mode: "update",
    source: "cli-upgrade",
    status: "running",
    percent: 10,
    stage: "准备升级",
    message: `正在升级 ${item.name || item.engineId}…`,
    startedAt,
    finishedAt: 0,
    exitCode: null,
    error: "",
    cancelled: false,
    onUpdate: null,
    proc: null,
    rawTail: "",
  };
}

/**
 * Background single/batch CLI upgrade queue.
 *
 * - same `source` runs serially (Windows npm global installs cannot share its lock concurrently),
 *   different sources may run in parallel;
 * - an engine with a live task is deferred, never killed; an optional cleanup hook releases only
 *   idle children before upgrading;
 * - known target versions are pinned, then the real on-disk version is re-probed after exit 0;
 * - every step is deadline-bounded and cancellation/timeout waits for a verified process-tree exit.
 */
export function createCliUpgradeManager(options = {}) {
  const {
    broadcast = null,
    resolveTargets = (params) => resolveCliUpgradeTargets(params),
    spawnUpgrade = (args) => spawnNpm(args),
    probeVersion = (target) => probeCliInstalledVersion({ engineId: target.engineId }),
    buildSpec = buildCliUpgradeSpec,
    npmMajorProbe = probeNpmMajor,
    isEngineBusy = () => false,
    releaseIdleProcesses = null,
    killTree = safeKill,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    killTimeoutMs = Math.min(DEFAULT_KILL_TIMEOUT_MS, Math.max(1_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)),
    now = () => Date.now(),
  } = options;

  /** @type {null | { active: boolean, batchId: string, currentEngineId: string, items: any[], finishedPromise?: Promise<any> }} */
  let state = null;
  let starting = false;
  let sequence = 0;
  let npmMajorCache = null;
  let closing = false;
  const blocked = new Map(); // engineId -> { proc } when a kill's process-tree exit could not be verified

  function snapshot() {
    if (!state) return emptySnapshot();
    const items = state.items;
    return {
      active: Boolean(state.active),
      batchId: state.batchId,
      total: items.length,
      completed: statusCount(items, "completed"),
      failed: statusCount(items, "failed"),
      deferred: statusCount(items, "deferred_in_use"),
      currentEngineId: state.active ? state.currentEngineId || "" : "",
      items: items.map(publicItem),
    };
  }

  function broadcastChange() {
    if (typeof broadcast !== "function") return;
    try { broadcast("cli_upgrade"); } catch {}
  }

  function newItem(target) {
    return {
      engineId: String(target.engineId || ""),
      name: String(target.name || target.label || target.engineId || ""),
      status: "queued",
      fromVersion: String(target.currentVersion || ""),
      targetVersion: String(target.targetVersion || ""),
      actualVersion: "",
      error: "",
      startedAt: 0,
      finishedAt: 0,
      source: String(target.source || "npm"),
      packageName: String(target.packageName || ""),
      allowScripts: Array.isArray(target.allowScripts) ? [...target.allowScripts] : [],
      proc: null,
      session: null,
      cancelRequested: false,
      killVerified: null,
      finishPromise: null,
      finishResolve: null,
      cancelResolve: null,
    };
  }

  async function clearBlocked(engineId) {
    const prior = blocked.get(engineId);
    if (!prior) return true;
    const result = await killUpgradeProcess(prior.proc, { killTree, killTimeoutMs });
    if (!result.verified) return false;
    blocked.delete(engineId);
    // The process tree is proven gone, so dispatch may use this engine again.
    releaseEngineUpgradeLock(engineId, LOCK_OWNER);
    return true;
  }

  function markDeferred(item, message) {
    item.status = "deferred_in_use";
    item.error = message || DEFERRED_MESSAGE;
    item.finishedAt = now();
    broadcastChange();
  }

  function finishItem(item, status, error) {
    item.status = status;
    item.error = error || "";
    item.finishedAt = now();
    if (status === "failed" && item.killVerified === false) {
      blocked.set(item.engineId, { proc: item.proc });
    }
    broadcastChange();
  }

  function readNpmMajor() {
    if (npmMajorCache !== null) return npmMajorCache;
    try {
      npmMajorCache = Number(npmMajorProbe()) || 0;
    } catch {
      npmMajorCache = 0;
    }
    return npmMajorCache;
  }

  async function runItem(item, batch) {
    if (item.status !== "queued") return;

    // An install owns the SAME per-engine binary lock. Check it BEFORE taking the lock so the
    // deferral message names the real blocker instead of a generic "is upgrading" note.
    if (isCliInstallRunning(item.engineId)) {
      markDeferred(item, "该 CLI 正在安装中，已延后升级");
      return;
    }
    // The shared per-engine lock is taken BEFORE the second in-flight check. Dispatch reads the
    // same lock, so a job can never start between the busy check and the binary swap.
    if (!acquireEngineUpgradeLock(item.engineId, LOCK_OWNER)) {
      markDeferred(item, "该 CLI 正在升级中，已延后");
      return;
    }
    let keepLock = false;
    try {
      let busy = false;
      try {
        busy = isBusyValue(await isEngineBusy(item.engineId));
      } catch {
        busy = false;
      }
      if (item.status !== "queued") return;
      if (busy) {
        markDeferred(item, DEFERRED_MESSAGE);
        return;
      }
      if (isCliInstallRunning(item.engineId)) {
        markDeferred(item, "该 CLI 正在安装中，已延后升级");
        return;
      }
      if (typeof releaseIdleProcesses === "function") {
        let released;
        try {
          released = await releaseIdleProcesses(item.engineId);
        } catch (err) {
          released = { ok: false, error: err?.message || String(err) };
        }
        if (item.status !== "queued") return;
        if (released && released.ok === false) {
          markDeferred(item, released.busy ? DEFERRED_MESSAGE : `无法释放闲置进程：${released.error || "未知原因"}`);
          return;
        }
      }
      // Releasing idle processes is asynchronous: an install may have started in between and
      // taken the shared lock. Re-check before the binary swap so the two never overlap.
      if (isCliInstallRunning(item.engineId)) {
        markDeferred(item, "该 CLI 正在安装中，已延后升级");
        return;
      }

      const startedAt = now();
      const session = makeInstallSession(item, startedAt);
      setCliInstallSession(item.engineId, session);
      item.session = session;
      item.status = "running";
      item.startedAt = startedAt;
      item.finishPromise = new Promise((resolve) => { item.finishResolve = resolve; });
      batch.currentEngineId = item.engineId;
      emitInstallSession(session);
      broadcastChange();

      let result;
      try {
        result = await runCliUpgradeAttempts(item, {
          buildSpec,
          npmMajor: readNpmMajor(),
          spawnUpgrade,
          probeVersion,
          killTree,
          timeoutMs,
          killTimeoutMs,
          now,
        });
      } catch (err) {
        result = { status: "failed", error: err?.message || String(err) };
      }
      finishItem(item, result.status, result.error);

      session.closed = true;
      session.finishedAt = item.finishedAt;
      session.error = item.error;
      session.status = item.status === "completed" ? "succeeded" : item.status === "cancelled" ? "cancelled" : "failed";
      session.stage = STATUS_LABELS[item.status] || session.stage;
      session.message = item.error || session.stage;
      if (item.status === "completed") session.percent = 100;
      emitInstallSession(session);

      if (batch.currentEngineId === item.engineId) batch.currentEngineId = "";
      item.finishResolve?.();
      item.finishResolve = null;
      item.finishPromise = null;
      broadcastChange();
      // An unverified process-tree exit keeps the engine locked until `clearBlocked` proves it gone.
      keepLock = item.killVerified === false;
    } finally {
      if (!keepLock) releaseEngineUpgradeLock(item.engineId, LOCK_OWNER);
    }
  }

  async function runSource(items, batch) {
    for (const item of items) {
      if (item.status !== "queued") continue;
      await runItem(item, batch);
    }
  }

  async function runBatch(batch) {
    try {
      const groups = new Map();
      for (const item of batch.items) {
        const key = item.source || "npm";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      await Promise.all([...groups.values()].map((items) => runSource(items, batch)));
    } catch (err) {
      const message = err?.message || String(err);
      for (const item of batch.items) {
        if (item.status === "queued" || item.status === "running") {
          finishItem(item, "failed", message);
          item.finishResolve?.();
        }
      }
    } finally {
      batch.active = false;
      batch.currentEngineId = "";
      batch.finishedAt = now();
      broadcastChange();
      batch.finishResolve?.();
    }
  }

  function closingResult() {
    return { ok: false, closing: true, error: CLOSING_MESSAGE, snapshot: snapshot() };
  }

  async function start({ engineIds = [], all = false, engineId = "" } = {}) {
    if (closing) return closingResult();
    if (starting || state?.active) {
      return { ok: false, busy: true, error: "CLI upgrade queue is already running", snapshot: snapshot() };
    }
    starting = true;
    try {
      let resolved;
      try {
        const requested = !engineIds.length && typeof engineId === "string" && engineId.trim()
          ? [engineId.trim()]
          : engineIds;
        resolved = await resolveTargets({ engineIds: requested, all });
      } catch (err) {
        return { ok: false, error: err?.message || String(err), snapshot: snapshot() };
      }
      if (!resolved || resolved.ok === false) {
        return { ok: false, error: resolved?.error || "Could not resolve upgrade targets", snapshot: snapshot() };
      }
      const unique = [];
      const seen = new Set();
      for (const target of Array.isArray(resolved.items) ? resolved.items : []) {
        const engineId = String(target?.engineId || "").trim();
        if (!engineId || seen.has(engineId)) continue;
        seen.add(engineId);
        unique.push(target);
      }
      if (!unique.length) {
        return { ok: false, error: "没有可升级的 CLI", snapshot: snapshot() };
      }
      if (unique.length > MAX_BATCH) {
        return { ok: false, error: `At most ${MAX_BATCH} CLIs can be upgraded at once`, snapshot: snapshot() };
      }
      for (const target of unique) {
        if (!blocked.has(target.engineId)) continue;
        if (!await clearBlocked(target.engineId)) {
          return {
            ok: false,
            error: `"${target.engineId}" 的上一次升级进程尚未确认退出，暂不可重试`,
            snapshot: snapshot(),
          };
        }
      }
      // Target resolution and blocked-tree checks are async: shutdown may have begun meanwhile.
      // From here to runBatch() everything is synchronous, so no batch can slip past a drain.
      if (closing) return closingResult();
      const batch = {
        active: true,
        batchId: `cli-upgrade-${now().toString(36)}-${++sequence}`,
        currentEngineId: "",
        items: unique.map(newItem),
        finishedAt: 0,
        finishResolve: null,
      };
      batch.finishedPromise = new Promise((resolve) => { batch.finishResolve = resolve; });
      state = batch;
      broadcastChange();
      runBatch(batch);
      return { ok: true, snapshot: snapshot() };
    } finally {
      starting = false;
    }
  }

  async function cancel({ engineId = "" } = {}) {
    const id = String(engineId || "").trim();
    const batch = state;
    if (!batch) return { ok: true, cancelled: false, snapshot: snapshot() };
    const targets = id ? batch.items.filter((item) => item.engineId === id) : batch.items;
    if (!targets.length) return { ok: true, cancelled: false, snapshot: snapshot() };

    let touched = false;
    const waits = [];
    for (const item of targets) {
      if (item.status === "queued") {
        item.status = "cancelled";
        item.error = "已取消";
        item.finishedAt = now();
        touched = true;
      } else if (item.status === "running") {
        item.cancelRequested = true;
        touched = true;
        if (item.session && !item.session.cancelled) {
          item.session.cancelled = true;
          item.session.stage = "正在停止升级进程";
          item.session.message = item.session.stage;
          emitInstallSession(item.session);
        }
        item.cancelResolve?.();
        waits.push(item.finishPromise || Promise.resolve());
      }
    }
    broadcastChange();
    if (!id && batch.active) {
      await batch.finishedPromise;
    } else if (waits.length) {
      await Promise.allSettled(waits);
    }
    const unverified = targets.filter((item) => item.killVerified === false);
    if (unverified.length) {
      return {
        ok: false,
        cancelled: touched,
        error: "无法确认升级进程树已退出；请稍后重试",
        snapshot: snapshot(),
      };
    }
    return { ok: true, cancelled: touched, snapshot: snapshot() };
  }

  /**
   * Drain for daemon shutdown: refuse new batches, cancel queued items, stop running upgrade
   * trees (verified exit) and retry still-blocked trees, all bounded by `timeoutMs`.
   */
  async function shutdown(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS) {
    closing = true;
    const limit = Math.max(1, Number(timeoutMs) || DEFAULT_SHUTDOWN_TIMEOUT_MS);
    const drain = (async () => {
      const cancelled = await cancel({});
      let cleared = true;
      for (const engineId of [...blocked.keys()]) {
        if (!await clearBlocked(engineId)) cleared = false;
      }
      return { ...cancelled, ok: cancelled.ok && cleared };
    })();
    let timer;
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(null), limit); });
    const result = await Promise.race([drain, timedOut]);
    clearTimeout(timer);
    if (!result) {
      return { ok: false, timedOut: true, error: `升级队列未能在 ${limit} ms 内排空`, snapshot: snapshot() };
    }
    return {
      ok: Boolean(result.ok),
      timedOut: false,
      error: result.ok ? "" : result.error || "无法确认升级进程树已退出",
      snapshot: snapshot(),
    };
  }

  return {
    start,
    cancel,
    shutdown,
    isClosing: () => closing,
    getSnapshot: snapshot,
    getStatus: snapshot,
  };
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const CLOSING_MESSAGE = "A.stand 正在关闭，已拒收新的升级任务";
let defaultManager = null;
const liveManagers = new Set();

/** Make a manager reachable from the daemon's shutdown sequence. */
export function registerCliUpgradeManager(manager) {
  if (manager && typeof manager.shutdown === "function") liveManagers.add(manager);
  return manager;
}

/** Drain every registered upgrade queue in parallel; `ok` only when all were drained. */
export async function shutdownCliUpgradeManagers(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS) {
  const managers = [...liveManagers];
  const results = await Promise.all(managers.map(async (manager) => {
    try {
      return await manager.shutdown(timeoutMs);
    } catch (err) {
      return { ok: false, timedOut: false, error: err?.message || String(err) };
    }
  }));
  return {
    ok: results.every((result) => result?.ok),
    drained: managers.length,
    errors: results.filter((result) => !result?.ok).map((result) => result?.error || "unknown"),
  };
}

export function getCliUpgradeManager(options) {
  if (!defaultManager) defaultManager = registerCliUpgradeManager(createCliUpgradeManager(options || {}));
  return defaultManager;
}

export async function startCliUpgrade(params = {}, options) {
  return getCliUpgradeManager(options).start(params);
}

export const startCliUpgrades = startCliUpgrade;

export function getCliUpgradeStatus() {
  return getCliUpgradeManager().getSnapshot();
}

export async function cancelCliUpgrade(params = {}) {
  return getCliUpgradeManager().cancel(params);
}
