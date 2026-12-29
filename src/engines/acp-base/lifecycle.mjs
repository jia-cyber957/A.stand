import { safeKill, snapshotDescendantPids } from "../base.mjs";
import { spawnCli } from "../../core/downstream/execution.mjs";
import { hasProcessLeases, SLOT_TIER_COLD, SLOT_TIER_HOT, SLOT_TIER_WARM } from "./pool.mjs";

export const ACP_IDLE_MS = 15 * 60_000;
export const ACP_WARM_IDLE_MS = 6 * 60_000;
export const ACP_COLD_IDLE_MS = 45_000;
export const ACP_CANCEL_MS = 4_000;

/** Reserve before launch. The caller binds the ticket to its transport until verified exit. */
export async function spawnAcpChild(engine, bin, args, { cwd, env, signal, tier, allowInRedZone = false }) {
  signal?.throwIfAborted();
  const slotTier = engine.probeOnly ? SLOT_TIER_COLD : tier;
  const ticket = await engine.processBudget.acquire({
    lane: engine.probeOnly ? "probe" : "business", tier: slotTier, allowInRedZone,
    deferrable: Boolean(engine.probeOnly && engine.deferrableProbe),
  });
  try {
    signal?.throwIfAborted();
    if (engine.shuttingDown) throw new Error("ACP engine is shutting down");
    return { proc: spawnCli(bin, args, { cwd, env }), ticket, slotTier };
  } catch (error) {
    ticket.release();
    throw error;
  }
}

export function resolveIdleMs(state) {
  // Respect an explicit non-default reapIdleMs (e.g., short timers in unit tests).
  if (Number.isFinite(state?.reapIdleMs) && state.reapIdleMs > 0 && state.reapIdleMs !== ACP_IDLE_MS) {
    return state.reapIdleMs;
  }
  if (state?.slotTier === SLOT_TIER_COLD) return ACP_COLD_IDLE_MS;
  if (state?.slotTier === SLOT_TIER_WARM) return ACP_WARM_IDLE_MS;
  return Number.isFinite(state?.reapIdleMs) && state.reapIdleMs > 0 ? state.reapIdleMs : ACP_IDLE_MS;
}

export function setAcpSlotTier(state, tier) {
  if (!state) return;
  const normalized = tier === SLOT_TIER_COLD || tier === SLOT_TIER_WARM ? tier : SLOT_TIER_HOT;
  state.slotTier = normalized;
  state.budgetTicket?.setTier?.(normalized);
  if (isAcpLive(state) && !hasProcessLeases(state)) armAcpIdle(state);
}

export function isAcpLive(state) {
  return Boolean(state?.initialized && !state.closing && state.proc?.pid &&
    !state.proc.killed && state.proc.exitCode == null && state.proc.signalCode == null);
}

export function armAcpIdle(state) {
  clearTimeout(state.idleTimer);
  if (!isAcpLive(state) || hasProcessLeases(state)) return;
  const delayMs = resolveIdleMs(state);
  state.idleTimer = setTimeout(() => {
    if (isAcpLive(state) && !hasProcessLeases(state)) void closeAcpClient(state);
  }, delayMs);
  state.idleTimer.unref();
}

export function retainAcp(state) {
  if (!isAcpLive(state)) return null;
  clearTimeout(state.idleTimer);
  state.inUse = (state.inUse || 0) + 1;
  state.budgetTicket?.touch();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.inUse--;
    state.budgetTicket?.touch();
    armAcpIdle(state);
  };
}

export function closeAcpClient(state, { force = false } = {}) {
  if (state.closing) return state.closing;
  clearTimeout(state.idleTimer);
  state.initialized = false;
  const stopping = (async () => {
    if (!state.proc.pid) return { exited: true, verified: true, pid: null };
    // Snapshot descendants BEFORE the graceful stdin close below: the root may
    // exit on EOF while a detached grandchild keeps running, after which no
    // process-table scan can attribute that grandchild to this root. The list
    // is persisted on the state so an unverified retry still sweeps the same
    // PIDs instead of reporting a false verified exit.
    let knownDescendants = [...(state.knownDescendantPids || [])];
    let descendantsUnknown = Boolean(state.descendantsUnknown);
    try {
      const snapshot = await snapshotDescendantPids(state.proc.pid);
      if (snapshot === null) {
        // Process table read failed: do NOT treat as "zero descendants". If the root
        // exits on stdin EOF below, safeKill must refuse `verified: true` so the budget
        // slot is not prematurely released while an unseen grandchild may still run.
        descendantsUnknown = true;
        state.descendantsUnknown = true;
      } else {
        knownDescendants = [...new Set([...knownDescendants, ...snapshot])];
        state.knownDescendantPids = knownDescendants;
        descendantsUnknown = false;
        state.descendantsUnknown = false;
      }
    } catch {
      descendantsUnknown = true;
      state.descendantsUnknown = true;
    }
    if (state.proc.exitCode == null && state.proc.signalCode == null) {
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          state.proc.off("exit", finish);
          resolve();
        };
        const timer = setTimeout(finish, force ? 1000 : 350);
        state.proc.once("exit", finish);
        state.proc.stdin?.end();
      });
    }
    return safeKill(state.proc, { knownDescendants, descendantsUnknown });
  })().catch(() => ({ exited: false }));
  state.closing = stopping;
  void stopping.then((result) => {
    if (result.verified) {
      state.unverifiedExit = null;
      const error = new Error("ACP process closed");
      for (const request of state.pending.values()) request.reject(error);
      state.pending.clear();
      state.budgetTicket?.release();
      state.onClosed?.();
    } else {
      // Keep the proof of the failed verification on the state, clear `closing`,
      // and register the retired slot in the background Quarantine reaper so it
      // is retried asynchronously with exponential backoff. The slot is NOT released here.
      state.unverifiedExit = result;
      state.budgetTicket?.quarantine?.(result);
    }
    if (!result.verified && state.closing === stopping) state.closing = null;
  });
  return stopping;
}

export async function releaseAcpClients(states) {
  const results = await Promise.all(states.map((state) =>
    hasProcessLeases(state) ? { exited: false } : closeAcpClient(state)
  ));
  return { verified: results.every((result) => result?.verified) };
}
