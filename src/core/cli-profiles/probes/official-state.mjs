import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readCopilotLocalAccount } from "./copilot.mjs";
import { normalizeAccountFields } from "../account-fields.mjs";
import { cleanField, hasCredential, hasOAuthTokens } from "./shared.mjs";

const MAX_STATE_BYTES = 512 * 1024;

function localJson(file) {
  let fd;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    return JSON.parse(buffer.toString("utf8", 0, fs.readSync(fd, buffer)));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function mimoAuthPaths(home, env) {
  return [...new Set([env.APPDATA, env.XDG_DATA_HOME || path.join(home, ".local", "share")]
    .filter(Boolean).map((dir) => path.join(dir, "mimocode", "auth.json")))];
}

export function mimoAuthEntry(auth) {
  return auth?.["mimo-token-plan"] ?? auth?.["xiaomi-token-plan"] ?? auth?.mimocode ?? auth?.mimo ?? auth?.xiaomi ?? auth;
}

export function mimoToken(entry) {
  const type = String(entry?.type || "").toLowerCase();
  const plan = /^(?:token[-_ ]?plan|coding[-_ ]?plan)$/i.test(
    entry?.metadata?.planType ?? entry?.metadata?.type ?? entry?.metadata?.plan ?? "",
  );
  const explicit = entry?.tokenPlanKey ?? entry?.token_plan_key;
  if (explicit) return explicit;
  if (type === "api" && !plan) return undefined;
  const access = entry?.access_token ?? entry?.accessToken ?? entry?.access;
  if (type === "oauth" || plan || /^(?:token[-_ ]?plan|coding[-_ ]?plan)$/.test(type)) {
    return access ?? entry?.apiKey ?? entry?.api_key ?? entry?.key;
  }
  return access;
}

export function agyAuthPaths(home, env) {
  return [
    path.join(home, ".agy", "auth.json"),
    ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "agy", "auth.json")] : []),
    ...["auth.json", "oauth_creds.json"].map((file) => path.join(home, ".gemini", "antigravity-cli", file)),
  ];
}

export function ampStateDirs(home, env) {
  return [...new Set([path.join(home, ".local", "share"), env.XDG_DATA_HOME, env.APPDATA]
    .filter(Boolean).map((dir) => path.join(dir, "amp")))];
}

function authToken(entry) {
  return hasOAuthTokens(entry?.tokens ?? entry) || hasCredential(entry?.token) || hasCredential(entry?.apiKey);
}

export function readAmp(home, env) {
  for (const dir of ampStateDirs(home, env)) {
    const state = localJson(path.join(dir, "accounts.json"));
    const records = state?.accounts ?? state;
    const rows = Array.isArray(records) ? records : Object.values(records ?? {});
    const active = state?.activeAccountId ?? state?.currentAccountId ?? state?.active;
    const signedIn = rows.filter((row) => row && typeof row === "object" && row.loggedIn !== false &&
      (row.id || row.userId || row.userID || row.accountId || row.email || row.user?.email));
    const keyed = active && records && !Array.isArray(records) && Object.hasOwn(records, active) ? records[active] : null;
    const selected = active ? keyed ?? signedIn.find((row) =>
      [row.id, row.userId, row.userID, row.accountId, row.email].includes(active)) : signedIn.length === 1 ? signedIn[0] : null;
    const account = selected ?? signedIn[0];
    const secrets = localJson(path.join(dir, "secrets.json"));
    const hasKey = Object.entries(secrets ?? {}).some(([key, value]) =>
      /(?:api.?key|token)/i.test(key) && (hasCredential(value) || [...Object.values(value ?? {})].some(hasCredential)));
    if (account?.loggedIn !== false && (account || hasKey || authToken(secrets))) {
      const email = cleanField(account?.email ?? account?.user?.email);
      const stable = selected || account;
      return { loggedIn: true, email,
        stableAccount: stable && { email, accountId: stable.accountId ?? stable.id ?? stable.userId ?? stable.userID ?? active } };
    }
  }
  return { loggedIn: hasCredential(env.AMP_API_KEY) };
}

export function probeOfficialAccount(engineId, { agyQuotaAvailable = false, env = process.env, home = os.homedir() } = {}) {
  let account;
  if (engineId === "amp") account = readAmp(home, env);
  if (engineId === "copilot") account = readCopilotLocalAccount(home, env);
  if (engineId === "kimi") {
    const auth = localJson(path.join(env.KIMI_CODE_HOME || path.join(home, ".kimi-code"), "credentials", "kimi-code.json"));
    account = { loggedIn: hasOAuthTokens(auth) || [auth?.apiKey, auth?.api_key, auth?.key].some(hasCredential) };
  }
  if (engineId === "grok") {
    const auth = [".grok/auth.json", ".grok/credentials.json"].map((file) => localJson(path.join(home, file)));
    account = { loggedIn: auth.some((row) => authToken(row?.auth ?? row)) };
  }
  if (engineId === "mimo") {
    const entry = mimoAuthPaths(home, env).map((file) => mimoAuthEntry(localJson(file)))
      .find((value) => hasCredential(mimoToken(value)) || hasOAuthTokens(value) ||
        hasCredential(value?.apiKey ?? value?.api_key ?? value?.key));
    account = { loggedIn: Boolean(entry), email: cleanField(entry?.email ?? entry?.user?.email) };
  }
  if (engineId === "agy") {
    const entry = agyAuthPaths(home, env).map(localJson).find((item) => authToken(item?.auth ?? item));
    account = { loggedIn: Boolean(entry || agyQuotaAvailable), email: cleanField(entry?.email ?? entry?.user?.email) };
  }
  if (!account) return null;
  const { loggedIn, email = "" } = account;
  return { ...normalizeAccountFields(account), engineId, status: loggedIn ? "ready" : "logged_out", loginMethod: engineId,
    accountLabel: email || (loggedIn ? "已登录" : "未登录") };
}
