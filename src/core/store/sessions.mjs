import path from "node:path";
import { normalizeWorkspaceKey } from "../paths.mjs";

export function sessionKey(cwd, role, slot = "default", modelId = "") {
  const cleanSlot = (slot || "default").trim() || "default";
  const base = `${normalizeWorkspaceKey(cwd)}::${role}::${cleanSlot}`;
  return modelId ? `${base}::${modelId}` : base;
}

export function getSession(store, cwd, role, slot = "default", modelId = "") {
  return (
    store.sessions.records[sessionKey(cwd, role, slot, modelId)] ||
    // Backward compatibility with v1 key format
    (slot === "default" ? store.sessions.records[`${normalizeWorkspaceKey(cwd)}::${role}`] : null) ||
    null
  );
}

export function setSession(store, cwd, role, info, slot = "default", modelId = "") {
  const key = sessionKey(cwd, role, slot, modelId || info.modelId || "");
  const prev = store.sessions.records[key];
  store.sessions.records[key] = {
    ...(prev || { createdAt: new Date().toISOString() }),
    ...info,
    cwd: path.resolve(cwd),
    role,
    slot: (slot || "default").trim() || "default",
    updatedAt: new Date().toISOString(),
  };
  store.saveSessions();
  return store.sessions.records[key];
}

export function getSessionById(store, sessionId) {
  const id = String(sessionId || "").trim();
  if (!id) return null;
  return (
    store.sessions.records[id] ||
    Object.values(store.sessions.records).find((r) => r?.sessionId === id) ||
    null
  );
}

export function setSessionById(store, sessionId, info = {}) {
  const id = String(sessionId || "").trim();
  if (!id) return null;
  let prev = store.sessions.records[id] || null;
  for (const [k, v] of Object.entries(store.sessions.records)) {
    if (k !== id && v?.sessionId === id) {
      if (!prev) prev = v;
      delete store.sessions.records[k];
    }
  }
  const rawTitle = typeof info.title === "string" && info.title.trim() ? info.title : prev?.title || "";
  const cleanTitle = String(rawTitle).trim().slice(0, 80);
  const resolvedCwd = info.cwd ? path.resolve(info.cwd) : prev?.cwd || "";
  const record = {
    ...(prev || { createdAt: new Date().toISOString() }),
    ...info,
    sessionId: id,
    cwd: resolvedCwd,
    role: info.role || prev?.role || "oracle",
    slot: (info.slot || prev?.slot || "default").trim() || "default",
    title: cleanTitle,
    createdAt: prev?.createdAt || info.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  store.sessions.records[id] = record;
  store.saveSessions();
  return record;
}

export function deleteSessionById(store, sessionId) {
  for (const [k, v] of Object.entries(store.sessions.records)) {
    if (k === sessionId || v?.sessionId === sessionId) {
      delete store.sessions.records[k];
      store.saveSessions();
      return v;
    }
  }
  return null;
}

export function listSessions(store) {
  return Object.values(store.sessions.records).sort((a, b) =>
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
  );
}
