import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanField, hasCredential, hasOAuthTokens } from "./shared.mjs";

function decodeJwtPayload(token) {
  if (typeof token !== "string" || token.split(".").length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Read every non-secret identity field Codex writes to `auth.json`: the JWT payload plus the
 * free `auth_mode` / `last_refresh` / `oauth_provenance` keys that need no token decoding.
 */
export function parseCodexAuthIdentity(authPath) {
  const out = {
    username: "",
    email: "",
    planType: "",
    accountId: "",
    loginOwnerId: "",
    lastRefresh: "",
    authMode: "",
    hasAuth: false,
  };
  try {
    if (!authPath || !fs.existsSync(authPath)) return out;
    const parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
    out.hasAuth = hasCredential(parsed?.OPENAI_API_KEY) || hasOAuthTokens(parsed?.tokens) ||
      Boolean(decodeJwtPayload(parsed?.tokens?.id_token));
    out.authMode = cleanField(parsed?.auth_mode, 40);
    out.lastRefresh = cleanField(parsed?.last_refresh, 64);
    out.accountId = cleanField(parsed?.oauth_provenance?.account_id || parsed?.tokens?.account_id || parsed?.account_id);
    out.loginOwnerId = cleanField(parsed?.oauth_provenance?.login_owner_id || parsed?.login_owner_id);
    const payload = decodeJwtPayload(parsed?.tokens?.id_token);
    if (payload) {
      out.email = cleanField(payload?.email);
      const rawName = payload?.name || payload?.preferred_username || payload?.nickname || "";
      out.username = cleanField(rawName, 120);
      const claims = payload["https://api.openai.com/auth"];
      out.planType = cleanField(claims?.chatgpt_plan_type, 40);
      out.accountId ||= cleanField(claims?.chatgpt_account_id);
      out.loginOwnerId ||= cleanField(claims?.chatgpt_user_id);
    }
  } catch {}
  return out;
}

function readCodexDefaultModel(profileDir) {
  try {
    const configPath = path.join(profileDir, "config.toml");
    if (!fs.existsSync(configPath)) return "";
    const match = fs.readFileSync(configPath, "utf8").match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    return match ? match[1] : "";
  } catch {
    return "";
  }
}

function identityFields(ident) {
  return {
    username: ident.username,
    email: ident.email,
    planType: ident.planType,
    accountId: ident.accountId,
    userId: ident.loginOwnerId,
    loginOwnerId: ident.loginOwnerId,
    lastRefresh: ident.lastRefresh,
    authMode: ident.authMode,
  };
}

export function probeCodexConfig(profileDir) {
  const home = profileDir || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const ident = parseCodexAuthIdentity(path.join(home, "auth.json"));
  const defaultModel = readCodexDefaultModel(home);
  return {
    ...identityFields(ident),
    loginMethod: ident.authMode || "codex",
    loggedIn: ident.hasAuth || hasCredential(process.env.OPENAI_API_KEY),
    detail: defaultModel ? `model: ${defaultModel}` : "",
  };
}
