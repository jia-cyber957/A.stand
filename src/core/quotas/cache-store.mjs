import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { codexLedgerKey, matchesCodexQuota, sanitizeCodexRateLimits } from "./codex-snapshot.mjs";
import { quotaDisplayText, quotaSnapshot } from "./schema.mjs";

export const MAX_QUOTA_CACHE_ENTRIES = 128;
const MAX_BYTES = 2 * 1024 * 1024;
const CACHE_VERSION = 2;
const SOURCES = new Set(["official_cli", "official_rpc", "official_api", "plugin"]);
const isId = (value) => typeof value === "string" && /^[a-z0-9_-]{1,80}$/i.test(value);

export function quotaCacheKey({ source, provider, region, profileId, accountScope }) {
  // Official slots hold exactly one owner. Plugin activity and separate meters can coexist.
  return JSON.stringify(source === "plugin" ? ["plugin", provider, region, profileId, accountScope] :
    [source || "official_api", provider, region, profileId]);
}

function sanitizeEntry(entry) {
  const { snapshot: raw, savedAt, codex, credentialStamp, pluginError } = entry || {};
  if (!raw || !SOURCES.has(raw.source) || ![raw.provider, raw.region, raw.profileId].every(isId) ||
      !/^[a-f0-9]{32}$/.test(raw.accountScope) || !Number.isSafeInteger(savedAt) || savedAt <= 0) return null;
  const windows = Array.isArray(raw.windows) ? raw.windows.slice(0, 32).filter(Boolean).map((window) => ({
    label: quotaDisplayText(window.label) || "Usage", unit: quotaDisplayText(window.unit, 24) || null,
    used: window.used, limit: window.limit, remaining: window.remaining,
    usedPercent: window.usedPercent, remainingPercent: window.remainingPercent, resetsAt: window.resetsAt,
  })) : [];
  const snapshot = quotaSnapshot(raw, {
    status: raw.status, stale: raw.stale, estimated: raw.estimated, usageKnown: raw.usageKnown, plan: quotaDisplayText(raw.plan),
    lastRefreshError: raw.lastRefreshError, error: raw.error, observedAt: raw.observedAt,
    backfillingResetTime: raw.backfillingResetTime, lastUsageEventId: raw.lastUsageEventId, windows,
    expiresAt: raw.expiresAt, expiryBatches: raw.expiryBatches,
  }, savedAt);
  if (raw.source === "plugin") {
    if (typeof raw.engineId === "string" && /^[a-z0-9_-]{1,40}$/.test(raw.engineId)) snapshot.engineId = raw.engineId;
    snapshot.accountLabel = quotaDisplayText(raw.accountLabel, 48) || null;
  }
  const rateLimits = raw.provider === "codex" && raw.source === "official_rpc" &&
    /^[a-f0-9]{32}$/.test(codex?.key) && sanitizeCodexRateLimits(codex.rateLimits);
  const diagnostic = raw.source === "plugin" && isId(pluginError?.code) && {
    code: pluginError.code, slot: isId(pluginError.slot) ? pluginError.slot : null,
    host: typeof pluginError.host === "string" && /^[a-z0-9.-]{1,253}$/.test(pluginError.host) ? pluginError.host : null,
    httpStatus: Number.isInteger(pluginError.httpStatus) && pluginError.httpStatus >= 100 && pluginError.httpStatus <= 599
      ? pluginError.httpStatus : null,
  };
  return { snapshot, savedAt,
    ...(/^[a-f0-9]{32}$/.test(credentialStamp) && { credentialStamp }),
    ...(diagnostic && { pluginError: diagnostic }),
    ...(rateLimits && { codex: { key: codex.key, rateLimits } }) };
}

export class QuotaCacheStore {
  constructor(dataDir, { debounceMs = 200 } = {}) {
    this.file = path.join(dataDir, "quota-cache.json");
    this.debounceMs = debounceMs;
    this.entries = new Map();
    this.writing = Promise.resolve();
    this.dirty = false;
    this.timer = null;
  }

  async load() {
    try {
      const stat = await fs.lstat(this.file);
      if (!stat.isFile() || stat.size > MAX_BYTES) return;
      const data = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (data.version !== CACHE_VERSION || !Array.isArray(data.entries)) return;
      this.entries.clear();
      let compacted = false;
      for (const raw of data.entries) {
        const entry = sanitizeEntry(raw);
        if (!entry) continue;
        const key = quotaCacheKey(entry.snapshot);
        if (this.entries.has(key)) {
          compacted = true;
          if (this.entries.get(key).savedAt > entry.savedAt) continue;
          this.entries.delete(key);
        }
        this.entries.set(key, entry);
        if (this.entries.size > MAX_QUOTA_CACHE_ENTRIES) this.entries.delete(this.entries.keys().next().value);
      }
      if (compacted) this.scheduleWrite();
    } catch { /* A missing or damaged display cache can be rebuilt by refresh. */ }
  }

  save(snapshot, savedAt, { codexTarget, codexRateLimits, credentialStamp, pluginError } = {}) {
    if (!snapshot) return;
    // A stale RPC response must not evict the current owner of the single account slot.
    if (codexTarget && codexRateLimits && !matchesCodexQuota(codexRateLimits, codexTarget)) return;
    const key = quotaCacheKey(snapshot);
    const prior = this.entries.get(key);
    const previous = prior?.snapshot.accountScope === snapshot.accountScope ? prior.codex : null;
    const codexKey = codexTarget && codexLedgerKey(codexTarget.codexHome, codexTarget.codexIdentity);
    const candidate = codexKey && matchesCodexQuota(codexRateLimits, codexTarget) &&
      sanitizeCodexRateLimits(codexRateLimits);
    const codex = candidate && candidate.fetchedAtMs >= (previous?.rateLimits.fetchedAtMs ?? 0)
      ? { key: codexKey, rateLimits: candidate } : previous;
    const entry = sanitizeEntry({ snapshot, savedAt, codex, credentialStamp, pluginError });
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > MAX_QUOTA_CACHE_ENTRIES) this.entries.delete(this.entries.keys().next().value);
    this.scheduleWrite();
  }

  readCodexRateLimits({ codexHome, codexIdentity }) {
    const key = codexLedgerKey(codexHome, codexIdentity);
    if (!key) return null;
    let latest = null;
    for (const { codex } of this.entries.values()) {
      if (codex?.key === key && codex.rateLimits.fetchedAtMs >= (latest?.fetchedAtMs ?? 0)) {
        latest = codex.rateLimits;
      }
    }
    return latest && { ...latest, accountScope: codexHome, codexIdentity, cached: true };
  }

  removeOfficial(key) {
    const old = this.entries.get(key);
    if (old && old.snapshot.source !== "plugin" && this.entries.delete(key)) this.scheduleWrite();
  }

  removePlugin(id) {
    for (const [key, { snapshot }] of this.entries) {
      if (snapshot.source !== "plugin" || snapshot.provider !== id) continue;
      this.entries.delete(key);
      this.scheduleWrite();
    }
  }

  scheduleWrite() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => { void this.flush(); }, this.debounceMs);
    this.timer.unref();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this.writing = this.writing.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, entries: [...this.entries.values()] }), { flag: "wx", mode: 0o600 });
        await fs.rename(tmp, this.file);
      } catch {
        this.dirty = true;
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    });
    return this.writing;
  }
}
