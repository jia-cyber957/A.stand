/**
 * Shared per-engine CLI binary lock (#27).
 *
 * Upgrading OR installing a CLI replaces its on-disk binary while it may also be spawning child
 * processes. Dispatch must never start a job on that engine mid-swap, an install must never race
 * an upgrade of the same engine, and a second upgrade of the same engine must never overlap.
 * This module is intentionally tiny and process-local: the upgrade manager, the install runner and
 * the dispatcher all import the same Map, so no new service is required.
 *
 * `kind` records WHICH operation owns the lock so the caller can report an honest message
 * ("being upgraded" vs "being installed") instead of a generic one.
 */
const locks = new Map();

function clean(engineId) {
  return String(engineId || "").trim();
}

/** Try to become the owner of an engine's binary lock. */
export function acquireEngineUpgradeLock(engineId, owner = "cli-upgrade", kind = "upgrade") {
  const id = clean(engineId);
  if (!id) return false;
  if (locks.has(id)) return false;
  locks.set(id, {
    owner: String(owner || "cli-upgrade"),
    kind: kind === "install" ? "install" : "upgrade",
    acquiredAt: Date.now(),
  });
  return true;
}

/** Release only when the caller still owns the lock (stale releases are no-ops). */
export function releaseEngineUpgradeLock(engineId, owner = "cli-upgrade") {
  const id = clean(engineId);
  if (!id) return false;
  const current = locks.get(id);
  if (!current) return false;
  if (owner && current.owner !== String(owner)) return false;
  locks.delete(id);
  return true;
}

export function isEngineUpgrading(engineId) {
  return locks.has(clean(engineId));
}

/**
 * Which operation currently owns the engine lock: "upgrade" | "install" | "".
 * Used for an honest block message; "" means the engine is free.
 */
export function engineLockKind(engineId) {
  return locks.get(clean(engineId))?.kind || "";
}

export function getEngineUpgradeLock(engineId) {
  const entry = locks.get(clean(engineId));
  return entry ? { ...entry } : null;
}

/** Test/teardown helper: drop every lock owned by this process. */
export function clearEngineUpgradeLocks() {
  locks.clear();
}
