import path from "node:path";
import { hashCredential, readJson } from "../credential-files.mjs";
import { quotaDate } from "../schema.mjs";

// https://opencode.ai/docs/console/go/ — Go only. Not Zen, Free, or any provider
// merely routed by the OpenCode CLI. Never send a key from a neighboring entry.
const endpoint = "https://opencode.ai/inference/go/v1/usage";
const meters = [["rolling", "5h"], ["weekly", "Weekly"], ["monthly", "Monthly"]];

export function goAuthFile(home, env) {
  const root = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  if (!path.isAbsolute(root) || env.OPENCODE_AUTH_CONTENT || env.OPENCODE_CONFIG_CONTENT) return null;
  return path.join(root, "opencode", "auth.json");
}

async function goKey(file) {
  const entry = file && (await readJson(file))?.["opencode-go"];
  return entry?.type === "api" && typeof entry.key === "string" && /^[!-~]{8,1024}$/.test(entry.key)
    ? entry.key : "";
}

export async function goIdentity(file) {
  return hashCredential(await goKey(file));
}

export function parseOpenCodeGo(json) {
  const windows = [];
  for (const [id, label] of meters) {
    const meter = json?.usage?.[id];
    if (meter == null) continue;
    const { percent, status, resetsAt } = meter;
    if (!Number.isInteger(percent) || percent < 0 || percent > 100 ||
        !["ok", "rate-limited"].includes(status) || (status === "rate-limited" && percent !== 100) ||
        typeof resetsAt !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/i.test(resetsAt) || !quotaDate(resetsAt)) {
      return { status: "unknown", error: "unrecognized_response" };
    }
    windows.push({ label, usedPercent: percent, resetsAt });
  }
  return windows.length ? { plan: "OpenCode Go", windows } : { status: "unknown", error: "unrecognized_response" };
}

export async function readOpenCodeQuota({ goFile, goAccount, profileId, fetchJson }) {
  if (!goFile || !goAccount || profileId !== "default") return { status: "unsupported", error: "not_configured" };
  const key = await goKey(goFile);
  if (!key || hashCredential(key) !== goAccount) return { status: "unknown", error: "not_configured" };
  const { response, json } = await fetchJson(endpoint, { headers: { Authorization: "Bearer " + key } });
  if (response.status === 401) return { status: "unauthenticated" };
  if (response.status === 403) return { status: "not_subscribed" };
  return response.ok ? parseOpenCodeGo(json) : { status: "error", error: "request_failed" };
}
