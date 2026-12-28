import os from "node:os";
import path from "node:path";
import { resolveCliPresetBinary } from "../../paths/binary.mjs";
import { parseMiniMaxProviderList } from "../parsers.mjs";
import { buildProfileLaunchOverlay } from "../overlay.mjs";
import { ACCOUNT_PROBE_TIMEOUT_MS, runCli } from "../run-cli.mjs";
import { cleanField, hasOAuthTokens, readJsonQuiet } from "./shared.mjs";

const base = { loginMethod: "minimax_oauth", loggedIn: false };

/**
 * `mcode login` writes a records map (`{ records: { "com.minimax.mcode.oauth...": { accessToken } } }`)
 * while older builds/tests used a flat token object. Accept both shapes; a missing/renamed top-level
 * token key must not turn a signed-in machine into "pending login".
 */
function hasMiniMaxTokens(auth) {
  if (!auth || typeof auth !== "object") return false;
  if (hasOAuthTokens(auth) || hasOAuthTokens(auth.tokens)) return true;
  const records = auth.records && typeof auth.records === "object" ? auth.records : null;
  if (!records) return false;
  return Object.values(records).some((record) => hasOAuthTokens(record) || hasOAuthTokens(record?.tokens));
}

function firstRecordIdentity(auth) {
  const records = auth?.records && typeof auth.records === "object" ? Object.values(auth.records) : [];
  return records.find((record) => record && typeof record === "object") || {};
}

function staticIdentity(auth, detail) {
  const record = firstRecordIdentity(auth);
  const user = auth?.user || auth?.account || record?.user || record?.account || {};
  return {
    ...base,
    email: cleanField(auth?.email || user.email || record?.email),
    username: cleanField(auth?.username || auth?.nickname || user.name || user.nickname || record?.username),
    planType: cleanField(auth?.planType || user.planType || record?.planType),
    loggedIn: true,
    detail,
  };
}

function tokenExpiryMs(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      const number = Number(value);
      return number < 1e11 ? number * 1000 : number;
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

const accessTokenOf = (entry) =>
  entry?.accessToken ?? entry?.access_token ?? entry?.tokens?.accessToken ?? entry?.tokens?.access_token;

/**
 * "Has tokens" is not the same as "signed in": a record whose access token carries a known
 * expiry in the past is a dead session (the quota provider reports it as `mmx_token_expired`
 * and never replays it). Refresh-only records and records without a known expiry keep the
 * historical signed-in verdict; a refreshable mmx session may still be rotated by its CLI.
 * Returns true only when at least one access token is known-expired and none is usable.
 */
function expiredOnly(entries) {
  let sawAccessToken = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const token = accessTokenOf(entry);
    if (typeof token !== "string" || !token.trim()) continue;
    sawAccessToken = true;
    const expiresAt = tokenExpiryMs(entry.expiresAtMs, entry.expiresAt, entry.expires_at,
      entry.tokens?.expiresAtMs, entry.tokens?.expiresAt, entry.tokens?.expires_at);
    if (!expiresAt || expiresAt > Date.now()) return false;
  }
  return sawAccessToken;
}

function authEntries(auth) {
  if (!auth || typeof auth !== "object") return [];
  const records = auth.records && typeof auth.records === "object" ? Object.values(auth.records) : [];
  return [auth, ...records];
}

export function readMiniMaxStaticAuth(profileDir = "") {
  const home = profileDir || os.homedir();
  let expiredDetail = "";
  for (const region of ["cn", "en"]) {
    const auth = readJsonQuiet(path.join(home, ".minimax", "auth", "prod", region, "mcode-public", "auth.json"));
    if (!hasMiniMaxTokens(auth)) continue;
    if (expiredOnly(authEntries(auth))) { expiredDetail ||= region === "cn" ? "cn" : "global"; continue; }
    return staticIdentity(auth, region === "cn" ? "cn" : "global");
  }
  // `mmx quota` keeps its OAuth session under ~/.mmx/config.json, separate from mcode's records.
  // A live mmx session is still proof that this machine is signed into MiniMax; a refreshable
  // one stays signed in because the mmx CLI itself rotates it.
  const mmx = readJsonQuiet(path.join(home, ".mmx", "config.json"));
  if (hasOAuthTokens(mmx?.oauth) || hasOAuthTokens(mmx?.tokens) || hasOAuthTokens(mmx)) {
    const refreshable = Boolean(mmx?.oauth?.refresh_token || mmx?.oauth?.refreshToken ||
      mmx?.tokens?.refresh_token || mmx?.tokens?.refreshToken || mmx?.refresh_token || mmx?.refreshToken);
    if (!refreshable && expiredOnly([mmx?.oauth, mmx?.tokens, mmx])) expiredDetail ||= "mmx";
    else return { ...base, loggedIn: true, detail: "mmx", planType: cleanField(mmx?.planType || mmx?.oauth?.planType) };
  }
  // Tokens exist but every known session is dead: a distinct expired state, never the
  // never-configured verdict and never a fake signed-in one.
  if (expiredDetail) return { ...base, loggedIn: false, tokenExpired: true, detail: expiredDetail };
  return base;
}

export async function probeMiniMaxAccount(def, profileDir = "") {
  // Static evidence wins even when the mcode executable cannot be resolved: the old order returned
  // "CLI not installed" before ever looking at the already-present login records.
  const staticHit = readMiniMaxStaticAuth(profileDir);
  if (staticHit.loggedIn) return staticHit;
  const bin = resolveCliPresetBinary(def || { command: "mcode" });
  if (!bin) return { ...base, detail: "CLI not installed" };
  const overlay = buildProfileLaunchOverlay("minimax", profileDir);
  const result = await runCli(bin, ["provider", "list"], ACCOUNT_PROBE_TIMEOUT_MS, overlay.env);
  const parsed = result.ok ? parseMiniMaxProviderList(result.stdout + "\n" + result.stderr) : base;
  // A CLI answer that proves nothing live must not erase the known-expired static verdict.
  return parsed.loggedIn ? parsed : (staticHit.tokenExpired ? staticHit : parsed);
}
