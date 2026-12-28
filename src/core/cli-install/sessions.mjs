import { setTimeout as delay } from "node:timers/promises";
import { safeKill } from "../../engines/base.mjs";

const isWin = process.platform === "win32";

/** @type {Map<string, any>} */
const installs = new Map();

export function publicInstall(session) {
  if (!session) return null;
  return {
    engineId: session.engineId,
    mode: session.mode,
    status: session.status,
    percent: session.percent,
    stage: session.stage,
    message: session.message,
    startedAt: session.startedAt,
    finishedAt: session.finishedAt || 0,
    exitCode: session.exitCode ?? null,
    error: session.error || "",
  };
}

export function emit(session) {
  if (typeof session.onUpdate !== "function") return;
  try {
    session.onUpdate(publicInstall(session));
  } catch {}
}

function installGroupExited(pid, signal = 0) {
  try {
    process.kill(-pid, signal);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

async function stopInstall(session) {
  const { pid } = session.proc;
  const deadline = performance.now() + 8_000;
  if (isWin && pid) {
    if (!(await safeKill(session.proc, { timeoutMs: 4_000 })).verified) return false;
  } else if (pid && !session.groupExited) {
    session.groupExited = installGroupExited(pid, "SIGTERM");
  }
  const forceAt = performance.now() + 2_000;
  let forced = false;
  while (performance.now() < deadline) {
    if (!isWin && pid && !session.groupExited) {
      session.groupExited = installGroupExited(pid);
      if (!session.groupExited && !forced && performance.now() >= forceAt) {
        forced = true;
        session.groupExited = installGroupExited(pid, "SIGKILL");
      }
    }
    if (session.closed && (isWin || !pid || session.groupExited)) return true;
    await delay(25);
  }
  return false;
}

export function getCliInstallSession(engineId) {
  return installs.get(String(engineId || ""));
}

/**
 * True only while a REAL install is running for that engine.
 *
 * The background upgrade queue also publishes an install-shaped session (so the UI can show its
 * progress), but that session must never be mistaken for an install: an upgrade owns the shared
 * per-engine binary lock by itself and is not "blocked by an install".
 */
export function isCliInstallRunning(engineId) {
  const session = installs.get(String(engineId || ""));
  return Boolean(session && session.status === "running" && session.source !== "cli-upgrade");
}

export function setCliInstallSession(engineId, session) {
  installs.set(String(engineId || ""), session);
}

export function getCliInstallStatus(engineId) {
  return publicInstall(installs.get(String(engineId || "")) || null);
}

export function getAllCliInstalls() {
  const out = {};
  for (const [engineId, session] of installs.entries()) out[engineId] = publicInstall(session);
  return out;
}

export async function cancelCliInstall(engineId) {
  const session = installs.get(String(engineId || ""));
  if (!session) return { ok: true, cancelled: false };
  if (session.stopping) return session.stopping;
  if (session.status !== "running") return { ok: true, cancelled: false };
  session.cancelled = true;
  session.stage = "正在停止安装进程";
  session.message = session.stage;
  session.stopping = stopInstall(session).then((verified) => {
    if (!verified) return { ok: false, verified: false, error: "Install process tree exit could not be verified" };
    session.status = "cancelled";
    session.stage = "已取消";
    session.message = "安装已取消";
    session.finishedAt = Date.now();
    // A cancelled install must release the shared per-engine binary lock, otherwise the
    // engine would stay locked against upgrades and dispatch forever.
    try { session.releaseLock?.(); } catch {}
    if (installs.get(session.engineId) === session) installs.delete(session.engineId);
    emit(session);
    return { ok: true, cancelled: true };
  }).finally(() => {
    session.stopping = null;
  });
  emit(session);
  return session.stopping;
}

export async function cancelAllCliInstalls() {
  const results = await Promise.all([...installs.keys()].map(cancelCliInstall));
  return results.every((result) => result.ok);
}
