import path from "node:path";
import { unwrapNpmCmdShim } from "../../core/paths.mjs";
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
/**
 * Windows `.cmd`/`.bat` launchers normally need cmd.exe. A standard npm shim is unwrapped to a
 * direct `node <entry.js>` spawn instead (no cmd.exe layer, no quoting of `&`/spaces/CJK paths);
 * any non-standard wrapper keeps the cmd.exe path unchanged.
 */
export function launchForShell(command, args, useShell) {
  if (!useShell || process.platform !== "win32") return { command, args, windowsVerbatimArguments: false };
  const direct = unwrapNpmCmdShim(command);
  if (direct) {
    return { command: direct.command, args: [...direct.prefixArgs, ...args], windowsVerbatimArguments: false, shim: direct.shim };
  }
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const inner = [quote(command), ...args.map(quote)].join(" ");
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${inner}"`],
    windowsVerbatimArguments: true,
  };
}
