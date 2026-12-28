import path from "node:path";
import { readJson } from "../credential-files.mjs";
import { quotaDate, quotaScope } from "../schema.mjs";

// Claude's documented statusLine stdin is a *passive* source, available only
// after a real response. Do not send a prompt or inspect the OAuth token store.
// https://code.claude.com/docs/en/statusline#rate-limit-usage
const buckets = { five_hour: "5h", seven_day: "7d" };
const validNumber = n => Number.isFinite(n) && n >= 0 && n <= 100;

export function parseClaudeStatusLine(payload) {
  const result = {};
  for (const name of Object.keys(buckets)) {
    const entry = payload?.rate_limits?.[name];
    if (!entry || !validNumber(entry.used_percentage)) continue;
    const reset = entry.resets_at;
    if (reset != null && (!Number.isSafeInteger(reset) || reset <= 0 || reset >= 1e11)) continue;
    result[name] = { used_percentage: entry.used_percentage, ...(reset != null && { resets_at: reset }) };
  }
  return result; // never pass through workspace, session id, context, spend or arbitrary JSON
}

export async function claudeScope(home, env) {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL || env.CLAUDE_CODE_OAUTH_TOKEN ||
      env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY) return null;
  const root = env.CLAUDE_CONFIG_DIR || home;
  if (!path.isAbsolute(root)) return null;
  const account = (await readJson(path.join(root, ".claude.json")))?.oauthAccount;
  if (!account || typeof account.accountUuid !== "string" || !account.accountUuid.trim()) return null;
  return quotaScope(JSON.stringify(["claude-status", root, account.accountUuid, account.organizationUuid || ""]));
}

export function claudeStatusPath(dataDir) {
  return path.join(dataDir, "claude-statusline.json");
}

export async function claudeStatusData(dataDir, home, env, now = Date.now()) {
  if (!dataDir) return null;
  const cached = await readJson(claudeStatusPath(dataDir));
  if (cached?.v !== 1 || !cached.scope || !Number.isSafeInteger(cached.at) || cached.at > now ||
      now - cached.at > 24 * 3600_000 || cached.scope !== await claudeScope(home, env)) return null;
  const windows = Object.entries(parseClaudeStatusLine(cached)).flatMap(([name, entry]) => {
    const resetsAt = quotaDate(entry.resets_at);
    if (resetsAt && Date.parse(resetsAt) <= now) return [];
    return [{ label: buckets[name], usedPercent: entry.used_percentage, resetsAt }];
  });
  return windows.length ? { scope: cached.scope, windows, observedAt: cached.at, stale: now - cached.at >= 20 * 60_000 } : null;
}
