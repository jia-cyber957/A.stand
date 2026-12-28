import path from "node:path";
import { parseDshAccountGrantFingerprint, resolveDshCredentialHome } from "../../cli-profiles/dsh-credentials.mjs";
import { quotaHttpStatus } from "../schema.mjs";

export function parseDeepSeekApiKey(yaml) {
  // A device or platform OAuth grant is a separate credential type from a billing API key.
  const match = /^[ \t]*(?:api_key|apiKey|deepseek_api_key|DEEPSEEK_API_KEY):[ \t]*['"]?(sk-[A-Za-z0-9_-]+)['"]?(?:[ \t]+#.*)?[ \t]*$/m.exec(yaml);
  return match?.[1] || "";
}

export function parseDeepSeekBalance(json) {
  if (!Array.isArray(json?.balance_infos)) return { status: "unknown", error: "unrecognized_response" };
  return { windows: json.balance_infos.map((entry) => ({
    label: "Balance", remaining: entry.total_balance, unit: entry.currency,
  })) };
}

export function deepSeekConfiguredKey(store, profileId) {
  if (profileId === "default") return "";
  const channel = store?.getChannelById(profileId);
  if (!channel) return "";
  try {
    const url = new URL(channel.baseUrl);
    if (url.origin === "https://api.deepseek.com" && !url.username && !url.password) return channel.apiKey;
  } catch {}
  return "";
}

export async function findDeepSeekKey({ env, home, readText, store, profileId, isolated }) {
  if (profileId !== "default" && !isolated) return deepSeekConfiguredKey(store, profileId);
  if (env.DEEPSEEK_API_KEY) return env.DEEPSEEK_API_KEY;
  const credentials = await readText(path.join(resolveDshCredentialHome("", env, home), ".credentials.yaml"));
  return parseDeepSeekApiKey(credentials);
}

export async function readDeepSeekQuota(context) {
  const token = context.apiKey || await findDeepSeekKey(context);
  if (!token) {
    const { env, home, readText, profileId } = context;
    const account = (profileId === "default" || context.isolated) && (context.deepSeekAccount || parseDshAccountGrantFingerprint(
      await readText(path.join(resolveDshCredentialHome("", env, home), ".credentials.yaml"))));
    return account ? { status: "unknown", error: "account_balance_unavailable" }
      : { status: "unauthenticated", error: "not_configured" };
  }
  const result = await context.fetchJson("https://api.deepseek.com/user/balance", { headers: { Authorization: `Bearer ${token}` } });
  return quotaHttpStatus(result.response) || parseDeepSeekBalance(result.json);
}
