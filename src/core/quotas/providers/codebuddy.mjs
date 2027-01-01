import fs from "node:fs/promises";
import path from "node:path";
import { domainRegion } from "../../plugins/account-anchors.mjs";
import { quantity, quotaHttpStatus, quotaScope } from "../schema.mjs";

const DOMAINS = new Map([
  ["www.codebuddy.cn", "cn"], ["codebuddy.cn", "cn"], ["www.workbuddy.cn", "cn"], ["copilot.tencent.com", "cn"],
  ["www.codebuddy.ai", "global"], ["codebuddy.ai", "global"], ["www.workbuddy.ai", "global"],
]);
const ALIAS_HOST = new Map([
  ["workbuddy", "www.workbuddy.cn"], ["workbuddy-ai", "www.workbuddy.ai"],
  ["codebuddy", "www.codebuddy.cn"], ["codebuddy-ai", "www.codebuddy.ai"],
]);

function clean(value, max = 256) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

function expiryMs(value) {
  if (typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()))) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n;
  }
  if (typeof value === "string" && value.trim()) {
    const ts = Date.parse(value);
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  return 0;
}

/** Parse one `.info` document into normalized non-secret identity fields plus its access token. */
export function parseCodeBuddyInfo(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let blob;
  try { blob = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch { return null; }
  if (!blob || typeof blob !== "object") return null;
  const auth = blob.auth && typeof blob.auth === "object" ? blob.auth : blob;
  const account = blob.account && typeof blob.account === "object" ? blob.account
    : (Array.isArray(blob.accounts) ? blob.accounts.find((item) => item && typeof item === "object") : null) || blob;
  if ([blob, auth, account].some((node) => node && (node.lastLogin === false || node.loggedIn === false))) return null;
  const accessToken = clean(auth.accessToken ?? auth.access_token ?? blob.accessToken ?? blob.access_token ?? blob.token ?? account.accessToken, 16384);
  const uid = clean(account.uid ?? auth.uid ?? blob.uid ?? account.userId ?? account.uin, 128);
  if (!accessToken || !uid) return null;
  const rawName = clean(auth.domain ?? blob.domain, 256).replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
  const rawDomain = ALIAS_HOST.get(rawName) || rawName;
  const region = DOMAINS.get(rawDomain) || domainRegion(rawDomain, rawDomain.includes("ai") ? "global" : "cn");
  const domain = DOMAINS.has(rawDomain) ? rawDomain : region === "global" ? "www.codebuddy.ai" : "www.codebuddy.cn";
  const expiresAt = expiryMs(auth.expiresAt ?? auth.expires_at ?? blob.expiresAt ?? blob.expires_at);
  if (expiresAt > 0 && expiresAt <= Date.now()) return null;
  const enterpriseId = clean(account.enterpriseId ?? auth.enterpriseId ?? blob.enterpriseId, 128);
  return {
    uid, enterpriseId, domain, region, expiresAt, accessToken,
    email: clean(account.email ?? auth.email ?? blob.email, 256),
    nickname: clean(account.nickname ?? auth.nickname ?? blob.nickname, 120),
    auth: { accessToken, expiresAt, uid, domain, enterpriseId },
    identity: quotaScope(JSON.stringify(["codebuddy", domainRegion(domain, region), uid, enterpriseId])),
  };
}

/** All distinct, unexpired CodeBuddy `.info` logins across extension auth and local_storage. */
export async function codeBuddyLogins(home, env = {}) {
  if (!home) return [];
  const dirs = [
    path.join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth"),
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "CodeBuddyExtension", "Data", "Public", "auth") : "",
    path.join(home, ".codebuddy", "local_storage"),
  ].filter(Boolean).map((dir) => path.resolve(dir));
  // Extension auth dir is the authoritative active login source; local_storage is legacy.
  // Keep directory priority so an older leftover local_storage entry cannot displace it.
  const orderedFiles = [];
  const seenFiles = new Set();
  for (const dir of [...new Set(dirs)]) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const name of entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".info"))
      .map((e) => e.name).sort()) {
      const file = path.join(dir, name);
      if (!seenFiles.has(file)) { seenFiles.add(file); orderedFiles.push(file); }
    }
  }
  const found = new Map();
  for (const file of orderedFiles) {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      const record = parseCodeBuddyInfo(await fs.readFile(file, "utf8"));
      if (record && !found.has(record.identity)) found.set(record.identity, { ...record, file });
    } catch {}
  }
  return [...found.values()];
}

// Backward-compatible single-login accessor.
export async function codeBuddyLogin(home, env = {}) {
  return (await codeBuddyLogins(home, env))[0] || null;
}

export async function readCodeBuddyQuota({ home, env, fetchJson, buddyIdentity }) {
  const logins = await codeBuddyLogins(home, env);
  const login = buddyIdentity ? logins.find((item) => item.identity === buddyIdentity) : logins[0];
  if (!login) return { status: "unauthenticated", error: "not_configured" };
  const { auth } = login;
  const { response, json } = await fetchJson("https://" + auth.domain + "/billing/meter/get-user-resource-summary", {
    method: "POST", body: "{}", headers: {
      Accept: "application/json", "Content-Type": "application/json", "X-Product": "SaaS", "X-IDE-Type": "CodeBuddy",
      "X-User-Id": auth.uid, "X-Domain": auth.domain, Authorization: "Bearer " + auth.accessToken,
      ...(auth.enterpriseId ? { "X-Enterprise-Id": String(auth.enterpriseId) } : {}),
    },
  });
  const failed = quotaHttpStatus(response);
  if (failed) return failed;
  if (Number(json?.code)) return { status: "error", error: "request_failed" };
  return parseCodeBuddySummary(json);
}

export function parseCodeBuddySummary(json) {
  const summary = json?.data;
  const pools = summary?.CreditGroups?.length ? summary.CreditGroups : summary?.Packages;
  if (!Array.isArray(pools) || !pools.length) return { status: "unknown", error: "unrecognized_response" };
  let limit = 0, remaining = 0;
  for (const pool of pools) {
    const total = quantity(pool?.CycleTotalCapacity);
    const left = quantity(pool?.CycleRemainCapacity);
    const used = quantity(pool?.CycleUsedCapacity);
    if (total === null || (left === null && used === null)) return { status: "unknown", error: "unrecognized_response" };
    limit += total;
    remaining += left ?? Math.max(0, total - used);
  }
  return { windows: [{ label: "Total credits", unit: "credits", limit, remaining }] };
}
