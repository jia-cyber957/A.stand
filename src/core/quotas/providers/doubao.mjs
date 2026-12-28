import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { quantity, quotaHttpStatus } from "../schema.mjs";

export const DOUBAO_QUOTA_URL = "https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/";
const COOKIE_NAMES = new Set(["sessionid", "sessionid_ss", "sid_tt", "sid_guard", "uid_tt", "uid_tt_ss", "ttwid",
  "passport_csrf_token", "s_v_web_id"]);
const NAME = /^[A-Za-z0-9_.-]{1,80}$/;
const MAX_SCAN_NODES = 20_000;

export function doubaoLoginRoot({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(local, "doubao_cli", "doubao-cli-pc-login");
  }
  return path.join(home, ".doubao", "doubao-cli-pc-login");
}

/** A profile id becomes a vault directory name, so it must never escape the vault root. */
const VAULT_PROFILE_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The per-profile snapshot of the shared Doubao login tree (same layout as the account vault). */
export function doubaoVaultRoot(dataDir, profileId = "default") {
  const id = String(profileId || "default").trim() || "default";
  if (!dataDir || !VAULT_PROFILE_ID.test(id) || id === "." || id === "..") return "";
  return path.join(path.resolve(dataDir), "cli-profiles", "doubao", id, "doubao-cli-pc-login");
}

/** The profile whose credentials currently occupy the shared live Doubao login directory. */
export async function readDoubaoActiveProfileId(dataDir) {
  if (!dataDir) return "default";
  try {
    const raw = await fs.readFile(path.join(path.resolve(dataDir), "cli-profiles", "doubao", "active.json"), "utf8");
    return String(JSON.parse(raw)?.activeProfileId || "default") || "default";
  } catch {
    return "default";
  }
}

/**
 * The login tree a Doubao account really owns: the active profile reads the shared live
 * directory, every other profile (including #1) reads its own vault snapshot. The live tree
 * always belongs to the ACTIVE account, so a quota row must never point at it for another
 * profile — that would show #2's live quota on the #1 row. Mirrors the account probe.
 */
export async function resolveDoubaoLoginRoot({
  dataDir, profileId = "default", env = process.env, home = os.homedir(), platform = process.platform,
} = {}) {
  const id = String(profileId || "default").trim() || "default";
  const active = await readDoubaoActiveProfileId(dataDir);
  if (id === active) return doubaoLoginRoot({ env, home, platform });
  return doubaoVaultRoot(dataDir, id);
}

function cookieFromPairs(value) {
  const text = String(value || "");
  if (!text || text.length > 8192 || /[\r\n\u0000]/.test(text)) return "";
  const pairs = [];
  for (const part of text.split(/;\s*/)) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    const cookieValue = part.slice(at + 1).trim();
    if (!COOKIE_NAMES.has(name) || !cookieValue || cookieValue.length > 4096 || /[;\u0000-\u001f\u007f]/.test(cookieValue)) continue;
    pairs.push(`${name}=${cookieValue}`);
  }
  return pairs.join("; ");
}

function addCookie(found, name, value) {
  const key = String(name || "").trim();
  if (!COOKIE_NAMES.has(key) || typeof value !== "string") return;
  const safe = cookieFromPairs(`${key}=${value}`);
  if (!safe) return;
  for (const pair of safe.split("; ")) found.set(pair.slice(0, pair.indexOf("=")), pair);
}

/** Finds only the sign-in cookie names inside a db_storage snapshot; never returns the raw blob. */
export function extractDoubaoCookie(storage) {
  const found = new Map();
  let visited = 0;
  const walk = (value, depth) => {
    if (visited++ > MAX_SCAN_NODES || depth > 8 || value === null || value === undefined) return;
    if (typeof value === "string") {
      if (value.length > 512 * 1024) return;
      if (value.includes("sessionid") || value.includes("sid_tt") || value.includes("ttwid")) {
        const cookie = cookieFromPairs(value);
        if (cookie) for (const pair of cookie.split("; ")) found.set(pair.slice(0, pair.indexOf("=")), pair);
      }
      if (value[0] === "{" || value[0] === "[") {
        try { walk(JSON.parse(value), depth + 1); } catch {}
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, depth + 1);
      return;
    }
    if (typeof value === "object") {
      if (typeof value.name === "string" && typeof value.value === "string" && COOKIE_NAMES.has(value.name.trim())) {
        addCookie(found, value.name, value.value);
      }
      if (typeof value.cookie === "string") {
        const cookie = cookieFromPairs(value.cookie);
        if (cookie) for (const pair of cookie.split("; ")) found.set(pair.slice(0, pair.indexOf("=")), pair);
      }
      for (const [key, entry] of Object.entries(value)) {
        if (COOKIE_NAMES.has(key) && typeof entry === "string") addCookie(found, key, entry);
        else walk(entry, depth + 1);
      }
    }
  };
  walk(storage, 0);
  return [...found.values()].join("; ");
}

async function readJsonQuiet(file, readJson) {
  if (readJson) return readJson(file).catch(() => null);
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; }
}

/**
 * Enumerates the uid directories instead of hard-coding one machine's ID. The live login root
 * holds one active uid; an isolated vault is the same shape. A stale `account` file may name a
 * uid that is missing, so the directories are the source of truth.
 */
export async function listDoubaoAccounts({ root, readJson, readdir = fs.readdir, stat = fs.stat } = {}) {
  if (!root) return [];
  const account = await readJsonQuiet(path.join(root, "account"), readJson);
  const accountUid = String(account?.user_id ?? account?.userId ?? account?.uid ?? "").trim();
  let names = [];
  try {
    names = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const uids = [...new Set([
    ...(NAME.test(accountUid) && accountUid !== "." && accountUid !== ".." ? [accountUid] : []),
    ...names.filter((entry) => entry?.isDirectory?.() && NAME.test(entry.name) && entry.name !== "local-tools")
      .map((entry) => entry.name),
  ])];
  const accounts = [];
  for (const uid of uids) {
    const database = path.join(root, uid, "db_storage.json");
    // CLI 2.38+ stores an opaque session separately. A new login can have no db_storage at all.
    const session = uid === accountUid && await stat(path.join(root, uid, "session")).catch(() => null);
    const hasSession = Boolean(session && session.isFile() && session.size > 0);
    let stats;
    try { stats = await stat(database); } catch {
      if (hasSession) accounts.push({ uid, active: true, hasSession, cookie: "", mtimeMs: session.mtimeMs });
      continue;
    }
    if (!stats.isFile() || stats.size <= 0 || stats.size > 512 * 1024) continue;
    const storage = await readJsonQuiet(database, readJson);
    accounts.push({ uid, hasSession, database, mtimeMs: stats.mtimeMs, active: uid === accountUid,
      cookie: extractDoubaoCookie(storage) });
  }
  // Do not silently select an old uid with cookies over the active CLI identity.
  const current = accounts.find(account => account.active);
  if (current) return [current, ...accounts.filter(account => account !== current)];
  const rank = (account) => /(?:^|;\s*)sessionid=/.test(account.cookie) ? 2 : account.cookie ? 1 : 0;
  return accounts.sort((a, b) => rank(b) - rank(a) || Number(b.active) - Number(a.active) || b.mtimeMs - a.mtimeMs);
}

export async function resolveDoubaoAccount({ root, readJson, readdir, stat } = {}) {
  const accounts = await listDoubaoAccounts({ root, readJson, readdir, stat });
  return accounts.find(account => account.active) ?? (accounts.length === 1 ? accounts[0] : null);
}

/**
 * Re-resolve the uid a quota reading belongs to from the SAME login tree. The registry uses this
 * to verify that a mid-refresh account switch did not hand back another account's quota. Doubao
 * has no live identity RPC, so the uid directory is the identity source of truth.
 */
export async function readDoubaoQuotaIdentity({ root, readJson, readdir, stat } = {}) {
  const account = await resolveDoubaoAccount({ root, readJson, readdir, stat });
  return account?.uid ? String(account.uid) : "";
}

function amount(value) {
  const number = quantity(value);
  return number === null ? 0 : number;
}

function windowName(group, start, span) {
  const hour = 60 * 60 * 1000;
  if (start > 0 && span > 0) return span <= 6 * hour ? "5 小时" : span <= 8 * 24 * hour ? "每周" : "本月";
  return group || "额度";
}

/** Parses the app's own subscription quota payload (see the upstream response shape). */
export function parseDoubaoQuota(json) {
  if (Number(json?.code) === 710012001) return { status: "unauthenticated" };
  if (json?.code !== undefined && Number(json.code) !== 0) return { status: "error", error: "request_failed" };
  const data = json?.data;
  if (!data || typeof data !== "object") return { status: "unknown", error: "unrecognized_response" };
  const sections = Object.keys(data).filter((key) => Array.isArray(data[key]?.window_limit_groups));
  sections.sort((a, b) => (a === "window_limit_section" ? -1 : b === "window_limit_section" ? 1 : 0));
  const windows = [];
  const seenIdentities = new Set();
  const usedLabels = new Set();
  for (const key of sections) {
    const section = data[key] ?? {};
    for (const group of Array.isArray(section.window_limit_groups) ? section.window_limit_groups : []) {
      const feature = typeof group?.feature_group_name === "string" ? group.feature_group_name.trim() : "";
      for (const entry of Array.isArray(group?.window_limits) ? group.window_limits : []) {
        if (!entry || typeof entry !== "object") continue;
        const percent = quantity(entry.used_percent);
        if (percent === null) continue;
        const start = Number(entry.start_time) || 0;
        const end = Number(entry.end_time) || 0;
        const usedPercent = section.usage_exhausted === true ? 100 : Math.max(0, Math.min(100, percent));
        const used = amount(entry.used_amount);
        const limit = amount(entry.total_amount);
        // One upstream payload may repeat the very same window (same section, feature group,
        // span and reading). Drop only those exact repeats: a different section, feature
        // group, reset time or reading is a genuinely independent allowance and must stay.
        const identity = JSON.stringify([key, feature, usedPercent, used, limit, start, end]);
        if (seenIdentities.has(identity)) continue;
        seenIdentities.add(identity);
        // Distinct feature groups often share one span-driven name ("5 小时"). Keep every
        // window, but disambiguate colliding labels with the feature group (never merge
        // different quotas into one row, and never show two indistinguishable rows).
        const baseLabel = windowName(feature, start, end - start);
        let label = baseLabel;
        if (usedLabels.has(label) && feature && feature !== baseLabel) label = `${baseLabel} · ${feature}`;
        for (let suffix = 2; usedLabels.has(label); suffix += 1) {
          label = `${baseLabel}${feature && feature !== baseLabel ? ` · ${feature}` : ""} (${suffix})`;
        }
        usedLabels.add(label);
        windows.push({
          label,
          ...(limit > 0 ? { used, limit, unit: "额度", remaining: Math.max(0, limit - used) } : { usedPercent }),
          ...(end > 0 ? { resetsAt: end } : {}),
        });
      }
    }
  }
  const subscription = data.current_subscription?.display;
  const plan = typeof subscription?.short_name === "string" ? subscription.short_name :
    typeof subscription?.product_name === "string" ? subscription.product_name : undefined;
  return { plan, windows };
}

export async function readDoubaoQuota(context) {
  const { fetchJson, readJson, root, env, home } = context;
  const loginRoot = root || doubaoLoginRoot({ env, home });
  const account = await resolveDoubaoAccount({ root: loginRoot, readJson });
  if (context.doubaoUid && context.doubaoUid !== account?.uid) return { status: "unknown", error: "not_configured" };
  if (!account?.cookie) return { status: account?.hasSession ? "unsupported" : "unauthenticated", error: "not_configured" };
  const { response, json } = await fetchJson(DOUBAO_QUOTA_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0",
      Cookie: account.cookie,
    },
    body: JSON.stringify({ product_line: "membership" }),
  });
  return quotaHttpStatus(response) || parseDoubaoQuota(json);
}
