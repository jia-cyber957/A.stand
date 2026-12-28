/**
 * L1 → L7 account-card field base shared by every CLI probe, the HTTP layer and the desktop UI.
 *
 *   L1 identity (email / username / nickname)
 *   L2 stable pseudo-identity (userId / accountId / uid / uin)
 *   L3 semantic label (planType / organization)
 *   L4 user note
 *   L5 8-char account fingerprint
 *   L6 refresh time + discovered model count
 *   L7 status badge
 *
 * Only already-probed, non-sensitive strings ever enter this module; no secret is read or stored.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createFileReadCache } from "../file-read-cache.mjs";
const readCachedText = createFileReadCache();
import { ENGINE_ID_RE, PROFILE_ID_RE } from "./ids.mjs";

export const ACCOUNT_FINGERPRINT_LEN = 8;
export const ACCOUNT_NOTE_MAX = 40;
const ACCOUNT_META_FILE = "cli-account-meta.json";

function cleanText(value, max = 160) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

/** Stable 8-char short code used to tell two accounts apart without exposing either of them. */
export function shortAccountFingerprint(seed) {
  const text = String(seed || "").trim();
  if (!text) return "";
  return createHash("sha256").update(text).digest("hex").slice(0, ACCOUNT_FINGERPRINT_LEN);
}

function cleanFingerprint(value) {
  return typeof value === "string" && /^[\da-f]{8}$/i.test(value) ? value.toLowerCase() : "";
}

/**
 * Normalize a raw probe result into the L1 → L7 shape. `accountFingerprint` wins when the probe
 * already computed one (DSH grant hash); otherwise it is derived from whatever identity exists.
 */
export function normalizeAccountFields(raw = {}) {
  const email = cleanText(raw.email);
  const username = cleanText(raw.username);
  const nickname = cleanText(raw.nickname);
  const userId = cleanText(raw.userId);
  const accountId = cleanText(raw.accountId);
  const uid = cleanText(raw.uid);
  const uin = cleanText(raw.uin);
  const identitySeed = accountId || userId || uid || uin || email || username || nickname;
  const modelCount = raw.modelCount;
  return {
    email,
    username,
    nickname,
    userId,
    accountId,
    uid,
    uin,
    planType: cleanText(raw.planType, 40),
    organization: cleanText(raw.organization, 120),
    note: cleanText(raw.note, ACCOUNT_NOTE_MAX),
    accountFingerprint:
      cleanFingerprint(raw.accountFingerprint) ||
      shortAccountFingerprint(identitySeed || cleanText(raw.fingerprintSeed, 400)),
    lastRefresh: cleanText(raw.lastRefresh, 64),
    modelCount: Number.isFinite(modelCount) && modelCount >= 0 ? Math.trunc(modelCount) : null,
    loggedIn: Boolean(raw.loggedIn),
    localConfigOnly: Boolean(raw.localConfigOnly),
  };
}

function metaFile(dataDir) {
  const dir = String(dataDir || "").trim();
  return dir ? path.join(path.resolve(dir), ACCOUNT_META_FILE) : "";
}

function emptyMeta() {
  return { note: "", lastLoginAt: "", accountFingerprint: "" };
}

function cleanMeta(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return emptyMeta();
  return {
    note: cleanText(entry.note, ACCOUNT_NOTE_MAX),
    lastLoginAt: cleanText(entry.lastLoginAt, 64),
    accountFingerprint: cleanFingerprint(entry.accountFingerprint),
  };
}

function readAllMeta(dataDir) {
  const file = metaFile(dataDir);
  if (!file) return {};
  try {
    const parsed = JSON.parse(readCachedText(file));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeAllMeta(dataDir, all) {
  const file = metaFile(dataDir);
  if (!file) return false;
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(all, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, file);
    return true;
  } catch {
    return false;
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch {}
  }
}

/**
 * Per-account sidecar metadata (note / lastLoginAt / accountFingerprint). It lives next to the
 * data dir instead of settings.json so it never collides with the profile normalizer.
 */
export function readAccountMeta(dataDir, engineId, profileId) {
  if (!ENGINE_ID_RE.test(engineId || "") || !PROFILE_ID_RE.test(profileId || "")) return emptyMeta();
  const all = readAllMeta(dataDir);
  return cleanMeta(Object.hasOwn(all, engineId) && all[engineId]?.[profileId]);
}

export function writeAccountMeta(dataDir, engineId, profileId, patch = {}) {
  const engine = String(engineId || "");
  const profile = String(profileId || "");
  if (!ENGINE_ID_RE.test(engine) || !PROFILE_ID_RE.test(profile)) return false;
  const all = readAllMeta(dataDir);
  const prev = cleanMeta(all[engine]?.[profile]);
  const next = {
    note: patch.note !== undefined ? cleanText(patch.note, ACCOUNT_NOTE_MAX) : prev.note,
    lastLoginAt: patch.lastLoginAt !== undefined ? cleanText(patch.lastLoginAt, 64) : prev.lastLoginAt,
    accountFingerprint:
      patch.accountFingerprint !== undefined ? cleanFingerprint(patch.accountFingerprint) : prev.accountFingerprint,
  };
  if (Object.hasOwn(all[engine] || {}, profile) && JSON.stringify(next) === JSON.stringify(prev)) return true;
  return writeAllMeta(dataDir, { ...all, [engine]: { ...(all[engine] || {}), [profile]: next } });
}

export function deleteAccountMeta(dataDir, engineId, profileId) {
  const engine = String(engineId || "");
  const profile = String(profileId || "");
  if (!ENGINE_ID_RE.test(engine) || !PROFILE_ID_RE.test(profile)) return false;
  const all = readAllMeta(dataDir);
  if (!all[engine]?.[profile]) return false;
  const nextEngine = { ...all[engine] };
  delete nextEngine[profile];
  return writeAllMeta(dataDir, { ...all, [engine]: nextEngine });
}

export function withAccountMeta(dataDir, engineId, profileId, account = {}, { persist = false } = {}) {
  const meta = readAccountMeta(dataDir, engineId, profileId);
  const fingerprint = cleanFingerprint(account.accountFingerprint);
  const accountFingerprint = fingerprint || meta.accountFingerprint || shortAccountFingerprint(JSON.stringify([engineId, profileId]));
  const lastLoginAt = account.loggedIn && (!meta.lastLoginAt || (fingerprint && fingerprint !== meta.accountFingerprint))
    ? account.lastRefresh || account.checkedAt || (persist ? new Date().toISOString() : "")
    : meta.lastLoginAt;
  if (persist && (lastLoginAt !== meta.lastLoginAt || accountFingerprint !== meta.accountFingerprint)) {
    writeAccountMeta(dataDir, engineId, profileId, { lastLoginAt, accountFingerprint });
  }
  return { ...account, note: meta.note, lastLoginAt, accountFingerprint };
}
