import { createHash } from "node:crypto";

/**
 * Deterministic, non-secret account anchors for multi-account plugin credentials.
 *
 * This module is a pure leaf (crypto only) so credential storage, HTTP injection, the worker
 * runner and official quota target builders derive byte-identical hashes without cycles.
 */
export const ANCHORED_SLOT_RE = /^acct:([a-z0-9_-]{1,40}):([a-f0-9]{12,64})$/;
const BASE_SLOT_RE = /^[a-z0-9_-]{1,40}$/;
const HEX_64 = /^[a-f0-9]{64}$/;
const WORKBUDDY_SLOTS = new Set(["cn_oauth", "global_oauth", "cn_desktop", "global_desktop"]);
const QODER_SLOTS = new Set(["global_token", "cn_token"]);
const WORKBUDDY_PLUGINS = new Set(["workbuddy-quota", "codebuddy"]);
const QODER_PLUGINS = new Set(["qoder-quota", "qoder", "qoder-cn"]);
const CODEARTS_PLUGINS = new Set(["codearts-quota", "codearts"]);

export const sha256Hex = (value) => createHash("sha256").update(String(value)).digest("hex");
const shortHash = (value) => sha256Hex(value).slice(0, 24);
const clean = (value, max = 256) => typeof value === "string" || typeof value === "number"
  ? String(value).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "";

export function parseAnchoredSlot(slot) {
  const match = typeof slot === "string" ? ANCHORED_SLOT_RE.exec(slot) : null;
  return match ? { baseSlot: match[1], anchorHash: match[2] } : null;
}

export function slotBaseName(slot) {
  return parseAnchoredSlot(slot)?.baseSlot ?? slot;
}

export const isAnchoredSlot = (slot) => ANCHORED_SLOT_RE.test(typeof slot === "string" ? slot : "");

export function anchoredSlotKey(baseSlot, anchorHash) {
  if (typeof baseSlot !== "string" || !BASE_SLOT_RE.test(baseSlot) || !/^[a-f0-9]{12,64}$/.test(anchorHash || "")) {
    throw new Error("Invalid anchored credential slot");
  }
  return `acct:${baseSlot}:${anchorHash}`;
}

export function domainRegion(domain, fallbackRegion = "") {
  const host = clean(domain, 256).replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
  if (["www.codebuddy.cn", "www.workbuddy.cn", "copilot.tencent.com", "codebuddy.cn", "workbuddy", "codebuddy"].includes(host)) return "cn";
  if (["www.codebuddy.ai", "www.workbuddy.ai", "codebuddy.ai", "workbuddy-ai", "codebuddy-ai"].includes(host)) return "global";
  return fallbackRegion || host;
}

function jsonObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim() || value.length > 512 * 1024) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

export function workBuddyParts(value) {
  const data = jsonObject(value);
  if (!data) {
    const token = typeof value === "string" ? value.trim() : "";
    return token ? { accessToken: token, uid: "", enterpriseId: "", domain: "", region: "", email: "", nickname: "" } : null;
  }
  const auth = data.auth && typeof data.auth === "object" ? data.auth : data;
  const account = data.account && typeof data.account === "object" ? data.account : data;
  const domain = clean(auth.domain ?? data.domain, 256);
  return {
    accessToken: clean(auth.accessToken ?? auth.access_token ?? data.accessToken ?? data.access_token, 16384),
    uid: clean(account.uid ?? auth.uid ?? data.uid, 128),
    enterpriseId: clean(account.enterpriseId ?? auth.enterpriseId ?? data.enterpriseId, 128),
    domain,
    email: clean(account.email ?? auth.email ?? data.email, 256),
    nickname: clean(account.nickname ?? auth.nickname, 120),
  };
}

export function qoderParts(value) {
  const data = jsonObject(value);
  if (!data) {
    const token = typeof value === "string" ? value.trim() : "";
    return { token, userId: "", email: "" };
  }
  const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : {};
  const token = clean(data.token ?? data.accessToken ?? data.access_token ?? data.deviceToken ?? data.device_token ??
    tokens.token ?? tokens.access_token ?? tokens.accessToken, 16384);
  const userId = clean(data.userId ?? data.user_id ?? data.uid ?? data.id ?? data.account?.id ?? data.account?.userId, 128);
  const email = clean(data.email ?? data.user?.email ?? data.account?.email, 256).toLowerCase();
  return { token, userId, email };
}

export function codeArtsParts(value) {
  const data = jsonObject(value);
  if (!data) return null;
  const node = data.credentials && typeof data.credentials === "object" ? data.credentials : data;
  const access = clean(node.access_key_id ?? node.accessKey, 256);
  if (!access) return null;
  return {
    access,
    station: (node.station ?? node.stationType) === "international" ? "international" : "cn",
    userId: clean(node.userId ?? node.user_id ?? node.accountId ?? node.account_id ?? node.uid, 128),
  };
}

/** Short hex anchor hash for an anchored storage slot, or null when identity is unavailable. */
export function derivePluginCredentialAnchor(pluginId, baseSlot, value) {
  const parsedSlot = parseAnchoredSlot(baseSlot);
  if (parsedSlot) return parsedSlot.anchorHash;
  if (typeof baseSlot !== "string" || !BASE_SLOT_RE.test(baseSlot)) return null;
  if (WORKBUDDY_PLUGINS.has(pluginId) && WORKBUDDY_SLOTS.has(baseSlot)) {
    const parts = workBuddyParts(value);
    if (!parts?.uid) return null;
    const region = domainRegion(parts.domain, baseSlot.startsWith("cn_") ? "cn" : "global");
    return shortHash(JSON.stringify(["workbuddy", region, parts.uid, parts.enterpriseId || ""]));
  }
  if (QODER_PLUGINS.has(pluginId) && QODER_SLOTS.has(baseSlot)) {
    const parts = qoderParts(value);
    const region = baseSlot === "cn_token" ? "cn" : "global";
    if (parts.userId) return shortHash(JSON.stringify(["qoder", region, "uid", parts.userId]));
    if (parts.email) return shortHash(JSON.stringify(["qoder", region, "email", parts.email]));
    if (parts.token) return shortHash(JSON.stringify(["qoder", region, "token", sha256Hex(parts.token)]));
    return null;
  }
  if (CODEARTS_PLUGINS.has(pluginId) && baseSlot === "sts") {
    const parts = codeArtsParts(value);
    if (!parts) return null;
    return shortHash(JSON.stringify(["codearts", parts.station, parts.userId || "ak:" + sha256Hex(parts.access)]));
  }
  return null;
}

/** Stable host-verified identity hashes (sha256 hex) for a WorkBuddy/CodeBuddy account. */
export function codeBuddyIdentityHashes({ uid, region, domain, email, accessToken } = {}) {
  const id = clean(uid, 128);
  const zone = domainRegion(domain, region === "cn" || region === "global" ? region : "");
  const mail = clean(email, 256).toLowerCase();
  const token = clean(accessToken, 16384);
  return [
    token ? sha256Hex(token) : "",
    id && zone ? sha256Hex(`codebuddy:${zone}:${id}`) : "",
    id ? sha256Hex(`codebuddy-uid:${id}`) : "",
    mail ? sha256Hex(`codebuddy-email:${mail}`) : "",
  ].filter((hash) => HEX_64.test(hash));
}

export function qoderIdentityHashes(value, region = "") {
  const { token, userId, email } = qoderParts(value);
  return [...new Set([
    token ? sha256Hex(token) : "",
    userId ? sha256Hex(`qoder:${userId}`) : "",
    email ? sha256Hex(`qoder-email:${email}`) : "",
    token && region ? sha256Hex(`qoder-region:${region}:${token}`) : "",
  ].filter((hash) => HEX_64.test(hash)))];
}

export function codeArtsIdentityHashes(value) {
  const parts = codeArtsParts(value);
  if (!parts) return [];
  return [...new Set([
    sha256Hex(`codearts:${parts.station}:${parts.userId || parts.access}`),
    sha256Hex(`codearts-ak:${parts.access}`),
    ...(parts.userId ? [sha256Hex(`codearts-uid:${parts.userId}`)] : []),
  ].filter((hash) => HEX_64.test(hash)))];
}

/** Host-side identity digests for an injected/read credential; never derived from worker output. */
export function credentialIdentityHashes(pluginId, slotName, rawValue) {
  if (typeof rawValue !== "string" || !rawValue) return [];
  const base = slotBaseName(slotName);
  if (pluginId === "workbuddy-quota" && WORKBUDDY_SLOTS.has(base)) {
    const parts = workBuddyParts(rawValue);
    if (!parts) return [];
    return codeBuddyIdentityHashes({ ...parts,
      region: domainRegion(parts.domain, base.startsWith("cn_") ? "cn" : "global") });
  }
  if (pluginId === "qoder-quota" && QODER_SLOTS.has(base)) {
    return qoderIdentityHashes(rawValue, base === "cn_token" ? "cn" : "global");
  }
  if (pluginId === "codearts-quota" && base === "sts") return codeArtsIdentityHashes(rawValue);
  return [];
}

export function uniqueHexHashes(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter((hash) => HEX_64.test(hash)))];
}
