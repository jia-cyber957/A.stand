import path from "node:path";
import { quotaCredentialIdentity } from "../credential-identity.mjs";
import { quotaHttpStatus, quotaStatus } from "../schema.mjs";

export const MINIMAX_UNSUBSCRIBED = /no\s+(?:active\s+)?(?:token[- ]plan\s+)?subscription|not\s+subscribed/i;
const MINIMAX_UNAUTHENTICATED = /login fail|not logged in|not signed in|invalid (?:access )?token|token (?:expired|invalid)|unauthorized|unauthenticated/i;
// "No credential at all" and "the credential was rejected/expired" are two different states:
// only the first is `mmx_not_configured`, the second must send the user back to sign in again.
const MINIMAX_NO_CREDENTIAL = /no credentials found|not logged in|not signed in|no active session/i;
// The mmx CLI is the only writer of its own OAuth session; A.stand reports a dead token instead
// of replaying it (and never refreshes or rewrites auth.json itself).
const MINIMAX_TOKEN_EXPIRED = "mmx_token_expired";
/** Public code for "the recorded session expired and nobody can refresh it here". */
export const MINIMAX_TOKEN_EXPIRED_ERROR = MINIMAX_TOKEN_EXPIRED;
const REGIONS = ["cn", "en"];
// MiniMax Code (`mcode`) and the `mmx` CLI are two different MiniMax clients with two different
// OAuth sessions: `mcode` (client `mcode-public`, audience `agent-backend`) and `mmx` (client
// `659cf4c1-…`, scope `coding_plan`). The agent API's `token_plan/remains` only accepts the
// `mmx` session — a `mcode` token is answered with `login fail: Please carry the API secret key`.
// The MiniMax Code session is served by the Open Platform coding-plan endpoint instead.
const CODING_PLAN_HOSTS = { cn: "https://www.minimaxi.com", en: "https://platform.minimax.io" };
const CODING_PLAN_PATH = "/v1/api/openplatform/coding_plan/remains";
/**
 * The Open Platform coding-plan contract, confirmed by a read-only probe of the live endpoint
 * (local mcode session, no token refresh, no config write) on 2026-12-10:
 *
 *   HTTP 200 → { "model_remains": null,
 *                "base_resp": { "status_code": number, "status_msg": string } }
 *
 * `model_remains` is null for an account without a coding-plan subscription, and the body's
 * `base_resp` then carries the numeric code 2062. A SUBSCRIBED response could not be captured
 * on this machine (no local MiniMax account has a plan), so the per-model field names below
 * remain the historical `model_remains` shape and an unknown shape must fail loudly.
 */
const CODING_PLAN_NO_SUBSCRIPTION_CODE = 2062;

export function miniMaxAuthPath(home, region) {
  return path.join(home, ".minimax", "auth", "prod", region, "mcode-public", "auth.json");
}

export function miniMaxConfigPath(home, env) {
  return path.join(env?.MMX_CONFIG_DIR || path.join(home, ".mmx"), "config.json");
}

const accessToken = (entry) => entry?.accessToken ?? entry?.access_token ?? entry?.tokens?.accessToken ?? entry?.tokens?.access_token;

function regionOf(...values) {
  for (const value of values) {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (/^(?:cn|china|mainland|minimaxi)$/.test(text)) return "cn";
    if (/^(?:en|global|intl|international|minimax\.io)$/.test(text)) return "en";
  }
  return "cn";
}

function expiryOf(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
    if (typeof value === "string" && value.trim()) {
      if (/^\d+$/.test(value.trim())) {
        const number = Number(value);
        return number < 1e11 ? number * 1000 : number;
      }
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

function authEntries(auth) {
  const records = Object.values(auth?.records ?? {}).filter((entry) => entry && typeof entry === "object");
  return [auth, ...records, ...records.map((entry) => entry?.tokens).filter(Boolean)];
}

function tokenFromAuth(auth) {
  for (const entry of authEntries(auth)) {
    const token = accessToken(entry);
    if (typeof token === "string" && token.trim()) return {
      token: token.trim(),
      // The identity must travel under the same field name the mmx branch uses, otherwise a
      // signed-in mcode account silently loses its account scope.
      accountIdentity: quotaCredentialIdentity([entry], token),
      expiresAt: expiryOf(entry.expiresAtMs, entry.expiresAt, entry.expires_at),
    };
  }
  return null;
}

/**
 * A credential with a known expiry is unusable once that expiry has passed.
 */
function expired(credential, now = Date.now()) {
  return miniMaxCredentialVerdict(credential, now).expired;
}

/**
 * ONE expiry verdict for both MiniMax sessions.
 *
 * The parent (`mmx`) and child (`mcode`) logins each keep their own OAuth session, but only the
 * `mmx` CLI can rotate its own token. A.stand therefore never replays an expired bearer token
 * itself: an expired-but-refreshable parent delegates to its CLI (`refreshViaCli`), while any
 * expired session without a refresh path is the same terminal "sign in again" state. Both code
 * paths read this single verdict, so the two files can never drift into two opinions again.
 */
export function miniMaxCredentialVerdict(credential, now = Date.now()) {
  const token = typeof credential?.token === "string" ? credential.token.trim() : "";
  const expiresAt = Number(credential?.expiresAt) > 0 ? Number(credential.expiresAt) : 0;
  const expiredToken = Boolean(token) && Boolean(expiresAt) && expiresAt <= now;
  const refreshable = credential?.refreshable === true;
  const deadEnd = expiredToken && !refreshable;
  return {
    hasToken: Boolean(token),
    expiresAt,
    expired: expiredToken,
    refreshable,
    // Only a live token may be sent upstream by A.stand itself.
    replayable: Boolean(token) && !expiredToken,
    // A refreshable parent keeps its own CLI as the only writer of its OAuth session.
    refreshViaCli: expiredToken && refreshable,
    deadEnd,
    error: deadEnd ? MINIMAX_TOKEN_EXPIRED : "",
  };
}

/**
 * One credential resolver for both MiniMax logins:
 *   · `mmx` keeps its OAuth session in ~/.mmx/config.json (honouring MMX_CONFIG_DIR);
 *   · `mcode` keeps per-region records in ~/.minimax/auth/prod/{cn,en}/mcode-public/auth.json.
 *
 * A profile redirects HOME/MMX_CONFIG_DIR into its own directory, so each account resolves
 * only its own files. A stale/empty mmx config must never hide a valid mcode record (the old
 * `findMiniMaxBackupToken` returned null as soon as any config file existed).
 *
 * A refreshable `mmx` session stays the preferred source because only its CLI can rotate the
 * token; a `mcode` record is the fallback and is the only session MiniMax Code itself uses.
 */
export async function resolveMiniMaxCredential({ home, env, readJson, now = Date.now(), prefer = "", mcodeRegion }) {
  const config = mcodeRegion || prefer === "mcode" ? null : await readJson(miniMaxConfigPath(home, env));
  const configToken = accessToken(config?.oauth) ?? accessToken(config?.tokens) ?? accessToken(config);
  const configIdentity = config ? quotaCredentialIdentity([config?.oauth, config], configToken) : "";
  const configExpiresAt = expiryOf(config?.oauth?.expires_at, config?.oauth?.expiresAt, config?.expires_at);
  const refreshToken = config?.oauth?.refresh_token ?? config?.oauth?.refreshToken;
  const refreshable = typeof refreshToken === "string" && refreshToken.trim() !== "";
  const configExpired = miniMaxCredentialVerdict(
    { token: configToken, expiresAt: configExpiresAt, refreshable }, now).expired;
  const configUsable = Boolean(config) && (refreshable ||
    (Boolean(configToken) && (!configExpiresAt || configExpiresAt > now)));
  if (configUsable) {
    return {
      source: "mmx",
      apiRegion: regionOf(config?.region, config?.oauth?.region),
      token: typeof configToken === "string" ? configToken.trim() : "",
      accountIdentity: configIdentity,
      expiresAt: configExpiresAt,
      expired: configExpired,
      refreshable,
    };
  }
  let best = null;
  for (const region of mcodeRegion ? [mcodeRegion] : REGIONS) {
    const auth = await readJson(miniMaxAuthPath(home, region));
    const found = auth ? tokenFromAuth(auth) : null;
    if (!found) continue;
    const candidate = { source: "mcode", apiRegion: region, ...found, expired: expired(found, now) };
    // A usable session always beats an expired one. Between two usable sessions the CLI's
    // default region (`cn`) wins, so the reading never flips between two accounts of the same
    // home just because one of them was refreshed a second earlier.
    if (!best) { best = candidate; continue; }
    if (!candidate.expired && best.expired) best = candidate;
  }
  if (best) return best;
  // An expired-only mmx login is still a real (dead) session: report it as expired instead of
  // pretending this account was never configured at all.
  if (config && Boolean(configToken) && configExpired) {
    return {
      source: "mmx",
      apiRegion: regionOf(config?.region, config?.oauth?.region),
      token: String(configToken).trim(),
      accountIdentity: configIdentity,
      expiresAt: configExpiresAt,
      expired: true,
      refreshable,
    };
  }
  return null;
}

export async function findMiniMaxBackupToken(context) {
  const resolved = await resolveMiniMaxCredential(context);
  return resolved?.source === "mcode" && resolved.token ? resolved : null;
}

export async function readMiniMaxQuotaIdentity(context) {
  const resolved = await resolveMiniMaxCredential(context);
  // Opaque OAuth tokens only identify a credential revision, never an account. Returning a
  // synthetic "token" identity here would make two unrelated logins share one stable scope.
  return resolved?.accountIdentity || "";
}

export function parseMiniMaxUsage(json) {
  const statusValues = [json?.status, json?.message, json?.error?.message, json?.base_resp?.status_msg, json?.base_resp?.status_code];
  // The live coding-plan endpoint answers HTTP 200 with `base_resp.status_code = 2062` when the
  // account has no coding-plan subscription: the number is the contract, the message is prose.
  if (Number(json?.base_resp?.status_code) === CODING_PLAN_NO_SUBSCRIPTION_CODE) {
    return { status: "not_subscribed" };
  }
  if (statusValues.some((value) => MINIMAX_UNSUBSCRIBED.test(String(value || "")) || quotaStatus(value) === "unsubscribed")) {
    return { status: "not_subscribed" };
  }
  const statusText = statusValues.map((value) => String(value || "")).join(" ");
  // Truly missing credentials stay "not configured"; a rejected/expired session is a different,
  // actionable state and must not be reported with the same code.
  if (MINIMAX_NO_CREDENTIAL.test(statusText) || /no credentials found/i.test(json?.error?.message || "")) {
    return { status: "unauthenticated", error: "mmx_not_configured" };
  }
  if (statusValues.some((value) => MINIMAX_UNAUTHENTICATED.test(String(value || ""))) ||
      Number(json?.error?.code) === 3) {
    return { status: "unauthenticated", error: MINIMAX_TOKEN_EXPIRED };
  }
  const status = quotaStatus(json?.status) || quotaStatus(json?.base_resp?.status_msg);
  if (status) return { status };
  return { plan: json?.plan, windows: (Array.isArray(json?.model_remains) ? json.model_remains : []).flatMap((model) => [
    { label: `${model?.model_name || model?.model || "MiniMax"} · interval`,
      remainingPercent: model?.current_interval_remaining_percent, resetsAt: model?.end_time },
    { label: `${model?.model_name || model?.model || "MiniMax"} · weekly`,
      remainingPercent: model?.current_weekly_remaining_percent, resetsAt: model?.weekly_end_time },
  ]) };
}

/**
 * A reading is only usable when at least one window carries a real percentage. An empty list
 * (or a list whose entries carry no percentage at all) means "the shape is not understood",
 * which must surface as an error instead of a silent "unknown" / empty widget.
 */
function hasUsableWindow(parsed) {
  return Array.isArray(parsed?.windows) && parsed.windows.some((window) => {
    const value = window?.remainingPercent;
    if (value === null || value === undefined || value === "") return false;
    const number = Number(value);
    return Number.isFinite(number);
  });
}

export async function readMiniMaxQuota(context) {
  const { parseJson } = context;
  // A legacy caller may only pass `run`: keep the original CLI fallback so provider
  // contract tests (and an environment with an unreadable home) still work.
  if (!context.readJson || !context.home) return runMiniMaxCli(context);
  const resolved = await resolveMiniMaxCredential(context);
  if (!resolved) return { status: "unauthenticated", error: "mmx_not_configured" };
  // A dead session A.stand cannot rotate (auth.json is read-only) is "expired", not "unconfigured".
  // The single verdict decides this for the parent and the child alike — an expired token is never
  // replayed, and a refreshable parent hands off to its own CLI instead of reporting it dead.
  const verdict = miniMaxCredentialVerdict(resolved, Number.isFinite(context.now) ? context.now : Date.now());
  if (verdict.deadEnd) {
    return { status: "unauthenticated", error: MINIMAX_TOKEN_EXPIRED };
  }
  if (resolved.source === "mcode" && resolved.token) return readMiniMaxTokenQuota(context, resolved);
  try {
    const cli = await runMiniMaxCli(context);
    if (cli.status !== "unauthenticated") return cli;
    const backup = await resolveMiniMaxCredential({ ...context, prefer: "mcode" });
    return backup?.token ? readMiniMaxTokenQuota(context, backup) : cli;
  } catch (error) {
    // The mmx session is the preferred source, but an install without the `mmx` shim can still
    // read the mcode OAuth record from the same account-isolated home.
    const backup = ["unavailable", "unauthenticated"].includes(error?.quotaCode) ||
      error?.quotaStatus === "unauthenticated"
      ? await resolveMiniMaxCredential({ ...context, prefer: "mcode" }) : null;
    if (!backup?.token) {
      // The CLI rejected the only session this account has: that is a dead login, not an
      // unconfigured account and not an opaque probe failure.
      if (error?.quotaStatus === "unauthenticated") {
        return { status: "unauthenticated", error: MINIMAX_TOKEN_EXPIRED };
      }
      throw error;
    }
    return readMiniMaxTokenQuota(context, backup);
  }
}

async function readMiniMaxTokenQuota(context, credential) {
  // An expired MiniMax Code token must never be replayed: the CLI owns the refresh of its own
  // session, so A.stand reports the account as signed out until the refreshed token lands on
  // disk instead of asking the API with a dead credential.
  if (!miniMaxCredentialVerdict(credential, Number.isFinite(context.now) ? context.now : Date.now()).replayable) {
    return { status: "unauthenticated", error: MINIMAX_TOKEN_EXPIRED };
  }
  const host = CODING_PLAN_HOSTS[credential.apiRegion] || CODING_PLAN_HOSTS.cn;
  const { response, json } = await context.fetchJson(`${host}${CODING_PLAN_PATH}?business=Agent&device_platform=mcode`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${credential.token}` },
  });
  // Only 402 (and the body's 2062) mean "no coding-plan subscription". A 404 is an endpoint
  // drift: it must surface as a request failure instead of silently claiming "not subscribed".
  if (response.status === 402) return { status: "not_subscribed" };
  const http = quotaHttpStatus(response);
  if (http) return http;
  const parsed = parseMiniMaxUsage(json);
  if (parsed.status) return parsed;
  // A 200 we cannot read is NOT "no quota": it must surface as an error, never as a silent
  // "unknown" / empty widget that hides a subscribed account.
  if (!hasUsableWindow(parsed)) return { status: "error", error: "unrecognized_response" };
  return parsed;
}

async function runMiniMaxCli({ run, parseJson }) {
  const output = await run("mmx", ["quota"], {
    acceptFailure: (text) => {
      if (MINIMAX_UNSUBSCRIBED.test(text)) return true;
      const { error, status } = parseMiniMaxUsage(parseJson(text));
      return error === "mmx_not_configured" || error === MINIMAX_TOKEN_EXPIRED || status === "not_subscribed";
    },
  });
  if (MINIMAX_UNSUBSCRIBED.test(output)) return { status: "not_subscribed" };
  const parsed = parseMiniMaxUsage(parseJson(output));
  if (parsed.status) return parsed;
  return hasUsableWindow(parsed) ? parsed : { status: "error", error: "unrecognized_response" };
}
