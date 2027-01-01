import fs from "node:fs";
import path from "node:path";
import { maskSecret } from "./store.mjs";
import { atomicWriteJson, cleanText, timingSafeEqualString } from "./clients-util.mjs";
import { readConfigJson } from "./store/fs-utils.mjs";
import { GENERIC_PRESET, matchClientPreset, newClientId, newClientToken, presetByKey } from "./clients-presets.mjs";
import { buildClientSetupBundle } from "./clients-setup.mjs";
import { normalizeWakeMode } from "./upstream/wake-mode.mjs";

export { CLIENT_PRESETS, matchClientPreset, newClientId, newClientToken, presetByKey } from "./clients-presets.mjs";

const CLIENT_NAME_MAX = 80;
const CLIENT_ICON_MAX = 32;
const CLIENT_ICON_PATH_MAX = 512;
const CLIENT_ICON_MAX_BYTES = 512 * 1024;
/** O_NOFOLLOW closes the symlink swap window on POSIX; Windows reports it as undefined. */
const CLIENT_ICON_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const CLIENT_ICON_OPEN_FLAGS = fs.constants.O_RDONLY | CLIENT_ICON_NOFOLLOW;
const CLIENT_ICON_EXT = /\.(?:png|jpe?g|webp|ico)$/i;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const CLIENT_ICON_CONTENT_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
]);

/** Content-Type for a whitelisted icon extension, or "" when the file is not an accepted raster image. */
export function clientIconContentType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return CLIENT_ICON_CONTENT_TYPES.get(ext) || "";
}

/** Upstream-reported brand name: printable, trimmed and bounded. */
export function cleanClientBrandName(value) {
  if (typeof value !== "string") return "";
  const compact = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!compact || compact.length > CLIENT_NAME_MAX) return "";
  return compact;
}

/** Upstream-reported icon: a preset key, emoji or short glyph — never a URL, HTML or path. */
export function cleanClientBrandIcon(value) {
  if (typeof value !== "string") return "";
  const icon = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!icon || icon.length > CLIENT_ICON_MAX) return "";
  if (/[<>&"'`\\/:;=]/.test(icon) || /^(?:https?|data|javascript):/i.test(icon)) return "";
  return icon;
}

/**
 * Validate a reported local icon path without reading its bytes. Only an existing,
 * non-symlink regular raster image inside the local filesystem is persisted; the
 * contents are never opened, copied or sent through the API.
 */
export function cleanClientIconPath(value, { lstat = (target) => fs.lstatSync(target) } = {}) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.length > CLIENT_ICON_PATH_MAX || /[\u0000-\u001f\u007f]/.test(text)) return "";
  // Absolute local paths only: UNC shares (`\\server` / `//server`) are rejected alongside `..`.
  if (!path.isAbsolute(text) || /^[/\\]{2}/.test(text) || text.split(/[\\/]/).includes("..")) return "";
  if (!CLIENT_ICON_EXT.test(text)) return "";
  const resolved = path.resolve(text);
  try {
    const stat = lstat(resolved);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > CLIENT_ICON_MAX_BYTES) return "";
  } catch {
    return "";
  }
  return resolved;
}

/** `0` = auto (detect from host config); otherwise integer seconds in 60..900. Returns null on invalid. */
function normalizeToolTimeoutSec(value) {
  if (value === undefined || value === null || value === "") return 0;
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  if (!Number.isInteger(n)) return null;
  return n === 0 || (n >= 60 && n <= 900) ? n : null;
}
const toolTimeoutError = () => Object.assign(new Error("toolTimeoutSec must be 0 (auto) or an integer from 60 to 900."), { status: 400 });

export class ClientRegistry {
  constructor(store, dataDir) {
    if (!store) throw new Error("ClientRegistry requires a RelayStore");
    this.store = store;
    this.dataDir = path.resolve(dataDir || store.dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.clientsPath = path.join(this.dataDir, "clients.json");
    this.listeners = new Set();
    if (!store.secrets.clientTokens || typeof store.secrets.clientTokens !== "object") {
      store.secrets.clientTokens = {};
    }
    this.clients = this.#loadClients();
  }

  #loadClients() {
    const tokens = this.store.secrets.clientTokens;
    const rows = (value) => Array.isArray(value) ? value : value?.clients;
    const raw = readConfigJson(this.clientsPath, {
      validate: (value) => {
        const list = rows(value);
        return Array.isArray(list) && list.every((item) =>
          typeof item?.id === "string" && CLIENT_ID_RE.test(item.id.trim()));
      },
      required: Object.keys(tokens).length > 0,
    });
    const list = rows(raw) ?? [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      const id = item.id.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      const preset = presetByKey(item.iconKey);
      out.push({
        id,
        label: cleanText(item.label, 80) || preset?.label || GENERIC_PRESET.label,
        customName: cleanText(item.customName, 80),
        iconKey: preset ? preset.key : "generic",
        customIconKey: cleanText(item.customIconKey, 40),
        enabled: item.enabled !== false,
        leadTier: item.leadTier === "normal" ? "normal" : "strong",
        status: ["waiting", "connected", "paused"].includes(item.status) ? item.status : "waiting",
        transport: item.transport === "http" || item.transport === "stdio-bridge" ? item.transport : null,
        detectedClientName: cleanText(item.detectedClientName, 120),
        detectedClientVersion: cleanText(item.detectedClientVersion, 80),
        clientName: cleanClientBrandName(item.clientName),
        clientIcon: cleanClientBrandIcon(item.clientIcon),
        clientIconPath: cleanClientIconPath(item.clientIconPath),
        antiRecursionEngines: Array.isArray(item.antiRecursionEngines)
          ? item.antiRecursionEngines.map((x) => String(x)).filter(Boolean)
          : [],
        // Pool A #49: optional per-slot explicit wake-mode override ("" = auto by host).
        wakeMode: normalizeWakeMode(item.wakeMode),
        toolTimeoutSec: normalizeToolTimeoutSec(item.toolTimeoutSec) ?? 0,
        note: cleanText(item.note, 400),
        createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
        firstSeenAt: typeof item.firstSeenAt === "string" ? item.firstSeenAt : "",
        lastSeenAt: typeof item.lastSeenAt === "string" ? item.lastSeenAt : "",
        totalCalls: Number.isFinite(Number(item.totalCalls)) ? Math.max(0, Math.trunc(Number(item.totalCalls))) : 0,
      });
    }
    // Heal token/client drift: tokens without a client slot are unreachable, drop them.
    let secretsDirty = false;
    const validIds = new Set(out.map((c) => c.id));
    for (const id of Object.keys(tokens)) {
      if (!validIds.has(id)) {
        delete tokens[id];
        secretsDirty = true;
      }
    }
    for (const client of out) {
      if (typeof tokens[client.id] !== "string" || !tokens[client.id]) {
        tokens[client.id] = newClientToken();
        secretsDirty = true;
      }
    }
    if (secretsDirty) this.store.saveSecrets();
    return out;
  }

  #persist() {
    atomicWriteJson(this.clientsPath, { version: 1, clients: this.clients });
  }

  #notify(reason, clientId) {
    for (const fn of this.listeners) {
      try {
        fn({ reason, clientId, ts: Date.now() });
      } catch {}
    }
  }

  subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #record(clientId) {
    return this.clients.find((c) => c.id === clientId) || null;
  }

  #token(clientId) {
    const tokens = this.store.secrets.clientTokens || {};
    return typeof tokens[clientId] === "string" ? tokens[clientId] : "";
  }

  #public(client) {
    if (!client) return null;
    return {
      id: client.id,
      label: client.label,
      customName: client.customName,
      iconKey: client.iconKey,
      customIconKey: client.customIconKey,
      enabled: client.enabled,
      leadTier: client.leadTier === "normal" ? "normal" : "strong",
      status: client.status,
      transport: client.transport,
      detectedClientName: client.detectedClientName,
      detectedClientVersion: client.detectedClientVersion,
      clientName: client.clientName,
      clientIcon: client.clientIcon,
      // The registered absolute icon path stays on the host: /api/state only tells the console
      // whether an icon exists, and the bytes are served by GET /api/clients/:id/icon.
      hasClientIcon: Boolean(client.clientIconPath),
      antiRecursionEngines: [...client.antiRecursionEngines],
      // Only surfacing a non-empty override keeps the legacy public payload byte-identical.
      ...(client.wakeMode ? { wakeMode: client.wakeMode } : {}),
      toolTimeoutSec: client.toolTimeoutSec || 0,
      maskedToken: maskSecret(this.#token(client.id)),
      createdAt: client.createdAt,
      firstSeenAt: client.firstSeenAt,
      lastSeenAt: client.lastSeenAt,
      totalCalls: client.totalCalls,
    };
  }

  listPublic() {
    return [...this.clients]
      .sort((a, b) =>
        String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || a.id.localeCompare(b.id)
      )
      .map((client) => this.#public(client));
  }

  getPublic(clientId) {
    return this.#public(this.#record(clientId));
  }

  /**
   * Plaintext token for an existing slot, for the controlled upstream-host writer that must
   * write a real MCP entry. Returns "" for an unknown slot; nothing else in the codebase reads it.
   */
  getSetupToken(clientId) {
    const client = this.#record(clientId);
    return client ? this.#token(client.id) : "";
  }

  /**
   * Read the icon a client registered during its handshake. The caller only ever passes a
   * client id: the absolute path is replayed from the host's own registry, so no request can
   * ask for an arbitrary file. The registered path is re-run through cleanClientIconPath (the
   * same validator the handshake used) on every read, so non-raster extensions, UNC paths and
   * files that grew past the cap are rejected. The descriptor is opened with O_NOFOLLOW (POSIX)
   * and re-verified with fstat — regular file, same size as the validated path — so bytes cannot
   * be redirected to a symlink swapped in after validation. Windows has no O_NOFOLLOW, so there
   * the post-open lstat/fstat dev+ino identity check closes the same window.
   */
  readClientIcon(clientId, { lstat = (target) => fs.lstatSync(target) } = {}) {
    const client = this.#record(clientId);
    if (!client) return { ok: false, status: 404, error: "Client not found" };
    const registered = client.clientIconPath;
    if (!registered) return { ok: false, status: 404, error: "Client has no registered icon" };
    const verified = cleanClientIconPath(registered, { lstat });
    if (!verified || verified !== registered) {
      return { ok: false, status: 404, error: "Client icon is unavailable" };
    }
    const contentType = clientIconContentType(verified);
    if (!contentType) return { ok: false, status: 404, error: "Client icon is unavailable" };
    let stat;
    try {
      stat = lstat(verified);
    } catch {
      return { ok: false, status: 404, error: "Client icon is unavailable" };
    }
    if (!stat || stat.isSymbolicLink?.() || !stat.isFile?.()) {
      return { ok: false, status: 404, error: "Client icon is unavailable" };
    }
    if (!(stat.size > 0)) return { ok: false, status: 404, error: "Client icon is unavailable" };
    if (stat.size > CLIENT_ICON_MAX_BYTES) return { ok: false, status: 413, error: "Client icon is too large" };
    let fd = -1;
    try {
      fd = fs.openSync(verified, CLIENT_ICON_OPEN_FLAGS);
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size <= 0) {
        return { ok: false, status: 404, error: "Client icon is unavailable" };
      }
      if (opened.size > CLIENT_ICON_MAX_BYTES) {
        return { ok: false, status: 413, error: "Client icon is too large" };
      }
      // The descriptor must be the very file that was validated: a replaced file is refused.
      const identityKnown = Number.isFinite(stat.dev) && Number.isFinite(stat.ino);
      if (opened.size !== stat.size ||
          (identityKnown && (opened.dev !== stat.dev || opened.ino !== stat.ino))) {
        return { ok: false, status: 404, error: "Client icon is unavailable" };
      }
      if (!CLIENT_ICON_NOFOLLOW) {
        // Windows cannot open with O_NOFOLLOW: re-lstat the path and require the descriptor and
        // the current path entry to denote the same non-symlink regular file (dev + ino).
        const current = lstat(verified);
        if (!current || current.isSymbolicLink?.() || !current.isFile?.() ||
            current.dev !== opened.dev || current.ino !== opened.ino) {
          return { ok: false, status: 404, error: "Client icon is unavailable" };
        }
      }
      const data = fs.readFileSync(fd);
      if (!data.length) return { ok: false, status: 404, error: "Client icon is unavailable" };
      if (data.length > CLIENT_ICON_MAX_BYTES) {
        return { ok: false, status: 413, error: "Client icon is too large" };
      }
      return { ok: true, data, contentType };
    } catch {
      return { ok: false, status: 404, error: "Client icon is unavailable" };
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  create({ label, iconKey, note, reusePending = false, wakeMode, toolTimeoutSec } = {}) {
    if (wakeMode !== undefined && String(wakeMode).trim() && !normalizeWakeMode(wakeMode)) {
      throw Object.assign(new Error("wakeMode must be \"terminal_doorbell\" or \"mcp_long_poll\"."), { status: 400 });
    }
    const cleanTimeout = normalizeToolTimeoutSec(toolTimeoutSec);
    if (cleanTimeout === null) throw toolTimeoutError();
    if (reusePending && !cleanText(label, 80) && !presetByKey(iconKey)) {
      const existing = this.clients.find(
        (c) => c.status === "waiting" && !c.firstSeenAt && !c.customName && c.totalCalls === 0 && c.enabled !== false
      );
      if (existing) {
        return { client: this.#public(existing), token: this.#token(existing.id), reused: true };
      }
    }
    const preset = presetByKey(iconKey);
    const now = new Date().toISOString();
    const client = {
      id: newClientId(),
      label: cleanText(label, 80) || preset?.label || GENERIC_PRESET.label,
      customName: "",
      iconKey: preset ? preset.key : "generic",
      customIconKey: "",
      enabled: true,
      leadTier: "strong",
      status: "waiting",
      transport: null,
      detectedClientName: "",
      detectedClientVersion: "",
      clientName: "",
      clientIcon: "",
      clientIconPath: "",
      antiRecursionEngines: [...(preset?.antiRecursionEngines || [])],
      wakeMode: normalizeWakeMode(wakeMode),
      toolTimeoutSec: cleanTimeout,
      note: cleanText(note, 400),
      createdAt: now,
      firstSeenAt: "",
      lastSeenAt: "",
      totalCalls: 0,
    };
    const token = newClientToken();
    this.clients.push(client);
    this.store.secrets.clientTokens[client.id] = token;
    this.#persist();
    this.store.saveSecrets();
    this.#notify("client_created", client.id);
    return { client: this.#public(client), token };
  }

  authenticate(token) {
    const provided = typeof token === "string" ? token.trim() : "";
    if (!provided) return { ok: false, status: 401, error: "Missing A.stand client token" };
    const tokens = this.store.secrets.clientTokens || {};
    let matchedId = "";
    for (const [clientId, stored] of Object.entries(tokens)) {
      if (typeof stored !== "string" || !stored) continue;
      if (timingSafeEqualString(provided, stored) && !matchedId) matchedId = clientId;
    }
    if (!matchedId) return { ok: false, status: 401, error: "Invalid A.stand client token" };
    const client = this.#record(matchedId);
    if (!client) return { ok: false, status: 401, error: "Unknown A.stand client" };
    if (client.enabled === false) {
      return { ok: false, status: 403, error: "This A.stand client slot is paused" };
    }
    return { ok: true, client: this.#public(client) };
  }

  recordHandshake(clientId, { name, version, transport, clientName, clientIcon, clientIconPath, wakeMode } = {}) {
    const client = this.#record(clientId);
    if (!client) return null;
    const now = new Date().toISOString();
    const detectedName = cleanText(name, 120);
    const preset = matchClientPreset(detectedName);
    if (preset) {
      client.iconKey = preset.key;
      client.label = preset.label;
      client.antiRecursionEngines = [...preset.antiRecursionEngines];
    }
    // Brand metadata is reported once by the client itself; sanitize it before it can reach
    // clients.json or the state API, and never read the reported path's contents.
    const brandName = cleanClientBrandName(clientName);
    const brandIcon = cleanClientBrandIcon(clientIcon);
    const brandIconPath = cleanClientIconPath(clientIconPath);
    if (brandName) {
      client.clientName = brandName;
      // A manually renamed slot always wins. Without a preset, the upstream's own name becomes
      // the visible label so no manual configuration is needed.
      if (!client.customName && !preset) client.label = brandName;
    }
    if (brandIcon) {
      client.clientIcon = brandIcon;
      const iconPreset = presetByKey(brandIcon);
      if (iconPreset) client.iconKey = iconPreset.key;
    }
    if (brandIconPath) client.clientIconPath = brandIconPath;
    // Pool A #49: a host may declare its wake capability once at handshake; only the two
    // sanctioned modes are stored, anything else leaves the auto judgement untouched.
    const declaredWakeMode = normalizeWakeMode(wakeMode);
    if (declaredWakeMode) client.wakeMode = declaredWakeMode;
    // Never clobber a richer earlier handshake (e.g. the initialize-body fallback) with empty info:
    // some clients send `initialized` without the SDK retaining getClientVersion().
    if (detectedName) client.detectedClientName = detectedName;
    const detectedVersion = cleanText(version, 80);
    if (detectedVersion) client.detectedClientVersion = detectedVersion;
    if (transport === "http" || transport === "stdio-bridge") client.transport = transport;
    client.status = client.enabled === false ? "paused" : "connected";
    if (!client.firstSeenAt) client.firstSeenAt = now;
    client.lastSeenAt = now;
    this.#persist();
    this.#notify("client_connected", client.id);
    return this.#public(client);
  }

  recordCall(clientId, transport) {
    const client = this.#record(clientId);
    if (!client) return null;
    client.totalCalls += 1;
    client.lastSeenAt = new Date().toISOString();
    if (transport === "http" || transport === "stdio-bridge") client.transport = transport;
    this.#persist();
    this.#notify("client_call", client.id);
    return this.#public(client);
  }

  update(clientId, { customName, customIconKey, enabled, leadTier, wakeMode, toolTimeoutSec, regenerateToken } = {}) {
    const client = this.#record(clientId);
    if (!client) return null;
    if (leadTier !== undefined && leadTier !== "strong" && leadTier !== "normal") {
      throw Object.assign(new Error("leadTier must be \"strong\" or \"normal\"."), { status: 400 });
    }
    const cleanTimeout = normalizeToolTimeoutSec(toolTimeoutSec);
    if (toolTimeoutSec !== undefined && cleanTimeout === null) throw toolTimeoutError();
    if (toolTimeoutSec !== undefined) client.toolTimeoutSec = cleanTimeout;
    const normalizedWakeMode = wakeMode === undefined ? undefined : normalizeWakeMode(wakeMode);
    if (wakeMode !== undefined && String(wakeMode).trim() && !normalizedWakeMode) {
      throw Object.assign(new Error("wakeMode must be \"terminal_doorbell\" or \"mcp_long_poll\"."), { status: 400 });
    }
    if (leadTier !== undefined) client.leadTier = leadTier;
    if (normalizedWakeMode !== undefined) client.wakeMode = normalizedWakeMode;
    if (customName !== undefined) client.customName = cleanText(customName, 80);
    if (customIconKey !== undefined) client.customIconKey = cleanText(customIconKey, 40);
    if (typeof enabled === "boolean") {
      client.enabled = enabled;
      client.status = enabled ? (client.firstSeenAt ? "connected" : "waiting") : "paused";
    }
    let token = "";
    if (regenerateToken) {
      token = newClientToken();
      this.store.secrets.clientTokens[client.id] = token;
      this.store.saveSecrets();
    }
    this.#persist();
    this.#notify("client_updated", client.id);
    return { client: this.#public(client), ...(token ? { token } : {}) };
  }

  delete(clientId) {
    const idx = this.clients.findIndex((c) => c.id === clientId);
    if (idx < 0) return false;
    this.clients.splice(idx, 1);
    if (this.store.secrets.clientTokens && Object.hasOwn(this.store.secrets.clientTokens, clientId)) {
      delete this.store.secrets.clientTokens[clientId];
      this.store.saveSecrets();
    }
    this.#persist();
    this.#notify("client_deleted", clientId);
    return true;
  }

  buildSetupBundle(clientId, options = {}) {
    const client = this.#record(clientId);
    if (!client) return null;
    return buildClientSetupBundle(client, this.#token(clientId), options);
  }
}
