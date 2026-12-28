import fs from "node:fs/promises";
import path from "node:path";
import { withSqliteSnapshot } from "../../sqlite-snapshot.mjs";
import { quotaCredentialIdentity } from "../credential-identity.mjs";
import { quantity, quotaHttpStatus } from "../schema.mjs";

/**
 * Read the kiro-cli OIDC token from `auth_kv`.
 *
 * The real `data.sqlite3` is NEVER opened: Kiro runs in WAL mode, so even a read-only open can
 * create or modify `-wal`/`-shm` files in Kiro's own directory. A stats-verified copy is read
 * from a private temp directory that is always removed afterwards.
 */
export async function readKiroCredentials(file, { loadSqlite = () => import("node:sqlite") } = {}) {
  let sqlite;
  try {
    sqlite = await loadSqlite();
  } catch (error) {
    if (["ERR_UNKNOWN_BUILTIN_MODULE", "ERR_MODULE_NOT_FOUND", "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING"].includes(error.code)) {
      return { status: "unknown", error: "sqlite_unavailable" };
    }
    throw error;
  }
  if (!sqlite.DatabaseSync) return { status: "unknown", error: "sqlite_unavailable" };
  try {
    return await withSqliteSnapshot(file, {
      DatabaseSync: sqlite.DatabaseSync,
      reader: (database) => {
        database.exec("PRAGMA busy_timeout=200");
        const row = database.prepare("SELECT value FROM auth_kv WHERE key = ?").get("kirocli:odic:token");
        const token = row && JSON.parse(Buffer.isBuffer(row.value) || row.value instanceof Uint8Array
          ? Buffer.from(row.value).toString("utf8") : row.value);
        const accessToken = token?.access_token ?? token?.accessToken;
        return typeof accessToken === "string" && accessToken
          ? { accessToken, accountIdentity: quotaCredentialIdentity([token], accessToken) }
          : { status: "unauthenticated" };
      },
    });
  } catch (error) {
    if (error?.quotaCode === "sqlite_busy") return { status: "unknown", error: "sqlite_busy" };
    if (error?.quotaCode === "sqlite_unavailable") return { status: "unknown", error: "sqlite_unavailable" };
    if ([5, 6, 261, 262, 517, 773].includes(error.errcode) || /locked|busy|wal.*(?:open|read)|read.?only/i.test(error.message)) {
      return { status: "unknown", error: "sqlite_busy" };
    }
    if (error.errcode === 14 || error instanceof SyntaxError) return { status: "unauthenticated" };
    throw error;
  }
}

export function parseKiroUsage(json) {
  const info = json?.subscriptionInfo;
  const windows = (Array.isArray(json?.usageBreakdownList) ? json.usageBreakdownList : []).flatMap((item) => {
    const used = quantity(item.currentUsageWithPrecision ?? item.currentUsage);
    const limit = quantity(item.usageLimitWithPrecision ?? item.usageLimit);
    const overage = quantity(item.currentOveragesWithPrecision) ?? 0;
    if (used === null || limit === null || used < overage) return [];
    const resetsAt = item.nextDateReset ?? json.nextDateReset;
    const label = item.displayName || item.resourceType || "Credits";
    const result = [{ label, used: used - overage, limit, unit: item.unit || "credits", resetsAt }];
    const trial = item.freeTrialInfo;
    if (trial && trial.freeTrialStatus === "ACTIVE") result.push({
      label: "Free trial", used: trial.currentUsageWithPrecision ?? trial.currentUsage,
      limit: trial.usageLimitWithPrecision ?? trial.usageLimit, unit: "credits", resetsAt: trial.freeTrialExpiry,
    });
    return result;
  });
  return { plan: info?.subscriptionTitle || info?.subscriptionType,
    status: !windows.length && info?.subscriptionType === "NONE" ? "unsubscribed" : undefined, windows };
}

export async function readKiroQuota({ env, localAppData, region, fetchJson, signal, loadSqlite, kiroDatabase }) {
  const base = localAppData ?? env.LOCALAPPDATA;
  const file = kiroDatabase || (base && path.join(base, "kiro-cli", "data.sqlite3"));
  if (!file) return { status: "unauthenticated", error: "not_configured" };
  try { await fs.access(file); } catch { return { status: "unauthenticated", error: "not_configured" }; }
  signal?.throwIfAborted();
  const credential = await readKiroCredentials(file, { loadSqlite });
  if (!credential.accessToken) return credential;
  const awsRegion = region === "default" ? "us-east-1" : region;
  if (!/^[a-z]{2}(?:-[a-z]+){1,2}-\d$/.test(awsRegion)) return { status: "unknown", error: "not_configured" };
  const result = await fetchJson(`https://q.${awsRegion}.amazonaws.com/getUsageLimits?origin=AI_EDITOR&resourceType=AGENTIC_REQUEST`, {
    headers: { Authorization: `Bearer ${credential.accessToken}` },
  });
  return quotaHttpStatus(result.response) || parseKiroUsage(result.json);
}
