import fs from "node:fs/promises";
import path from "node:path";
import { parseWorkBuddyCredential } from "../../plugins/http-toolbox.mjs";
import { quantity, quotaHttpStatus, quotaScope } from "../schema.mjs";

const sites = new Map([["www.codebuddy.cn", "cn"], ["www.codebuddy.ai", "global"]]);

// Restrict automatic access to CodeBuddy's own login and exact origin. WorkBuddy
// desktop envelopes belong to a separate product and require browser OAuth.
export async function codeBuddyLogin(home) {
  const dir = path.join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth");
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const found = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".info")) continue;
    const file = path.join(dir, entry.name);
    try {
      if ((await fs.stat(file)).size > 512 * 1024) continue;
      const raw = (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "");
      const blob = JSON.parse(raw);
      const auth = parseWorkBuddyCredential(raw);
      if (!auth?.uid || !sites.has(auth.domain) || blob.account?.lastLogin === false ||
          blob.account?.loggedIn === false || blob.lastLogin === false || blob.loggedIn === false ||
          !auth.expiresAt || auth.expiresAt <= Date.now()) continue;
      found.push({ file, auth, identity: quotaScope(JSON.stringify([auth.domain, auth.uid, auth.enterpriseId])) });
    } catch {}
  }
  return found.length === 1 ? found[0] : null;
}

export async function readCodeBuddyQuota({ home, fetchJson, buddyIdentity }) {
  const login = await codeBuddyLogin(home);
  if (!login || login.identity !== buddyIdentity) return { status: "unauthenticated", error: "not_configured" };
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
