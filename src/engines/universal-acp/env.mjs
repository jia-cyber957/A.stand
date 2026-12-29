import path from "node:path";
export { launchForShell } from "../../core/downstream/execution.mjs";
import { utf8EnvChecked } from "../base.mjs";

export { markRateLimitError } from "../../core/error-classify.mjs";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
/**
 * Dead loopback proxies (e.g. a stopped 127.0.0.1:10808 left over from a TUN/VPN
 * tool) are dropped for every engine by utf8EnvChecked(). Only Doubao clears the
 * proxy variables unconditionally, mirroring the login path in cli-login.mjs:
 * other engines must keep a *live* local proxy, otherwise MiniMax Global breaks
 * while the user is outside a VPN.
 */
export async function buildAcpEnv(engineId) {
  const env = await utf8EnvChecked();
  if (engineId !== "doubao") return env;
  for (const key of PROXY_ENV_KEYS) {
    if (env[key]) env[key] = "";
  }
  return env;
}
/**
 * Normalize a working directory into a stable map key plus the absolute path
 * used to spawn the child process. Windows paths are case-insensitive, so the
 * key is lowercased there to avoid two clients for the same directory.
 */
export function normalizeCwd(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  return { key: process.platform === "win32" ? resolved.toLowerCase() : resolved, resolved };
}
