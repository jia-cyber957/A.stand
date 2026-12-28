import { killProcessTree, openExternalUrl } from "./browser.mjs";

/** @type {Map<string, any>} */
const activeSessions = new Map();

export function toPublicSnapshot(session) {
  if (!session) return null;
  return {
    engineId: session.engineId,
    profileId: session.profileId || "",
    mode: session.mode,
    region: session.region,
    status: session.status,
    authUrl: session.authUrl,
    userCode: session.userCode,
    qrDataUrl: session.qrDataUrl,
    message: session.message,
    ...(session.manualCommand && { manualCommand: session.manualCommand }),
    error: session.error,
    startedAt: session.startedAt,
    finishedAt: session.finishedAt,
  };
}

export function getCliLoginStatus(engineId) {
  return toPublicSnapshot(activeSessions.get(engineId) || null);
}

export function getAllCliLoginStatuses() {
  const out = {};
  for (const [id, session] of activeSessions.entries()) {
    out[id] = toPublicSnapshot(session);
  }
  return out;
}

export function cancelCliLogin(engineId) {
  const session = activeSessions.get(engineId);
  if (!session) return { ok: true, cancelled: false };
  session.cancelled = true;
  clearTimeout(session.timer);
  clearTimeout(session.startupTimer);
  if (session.logPoll) clearTimeout(session.logPoll);
  if (session.credPoll) clearTimeout(session.credPoll);
  if (session.proc && !["succeeded", "failed", "needs_manual_login"].includes(session.status)) {
    session.status = "cancelled";
    session.finishedAt = Date.now();
    session.message = "已取消登录";
    // Verifiable tree kill (shared with the engine adapters); fire-and-forget keeps cancel sync.
    void killProcessTree(session.proc);
  }
  if (typeof session.onUpdate === "function") {
    try {
      session.onUpdate(toPublicSnapshot(session));
    } catch {}
  }
  activeSessions.delete(engineId);
  return { ok: true, cancelled: true };
}

export function cancelAllCliLogins() {
  for (const id of [...activeSessions.keys()]) {
    cancelCliLogin(id);
  }
}

export function reopenCliLoginBrowser(engineId) {
  const session = activeSessions.get(engineId);
  if (!session?.authUrl) {
    return { ok: false, error: "No active browser login URL for this CLI" };
  }
  return openExternalUrl(session.authUrl);
}

export function registerCliLoginSession(engineId, session) {
  activeSessions.set(engineId, session);
}

export function hasActiveCliLogin(engineId) {
  return activeSessions.has(engineId);
}
