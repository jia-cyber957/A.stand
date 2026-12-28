import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const MAX_AUTH_BYTES = 128 * 1024;
const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,79})$/i;
const TOKEN = /^(?:github_pat_|gh[osu]_|ghr_)[a-z0-9_]{8,}$/i;
const out = { loggedIn: false };

function readLocal(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_AUTH_BYTES) return "";
    return fs.readFileSync(file, "utf8");
  } catch { return ""; }
}

function normalizedAccount(user) {
  if (!LOGIN.test(user?.login || "")) return "";
  let url;
  try { url = new URL(user.host); } catch { return ""; }
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      url.pathname !== "/" || url.search || url.hash) return "";
  return url.hostname.toLowerCase() + ":" + user.login.toLowerCase();
}

function evidence(proof) {
  return { loggedIn: true, stableAccount: {
    accountId: createHash("sha256").update("copilot:" + proof).digest("hex"),
  } };
}

export function parseCopilotLocalAccount(config, ghHosts = "", env = {}) {
  const token = String(env.COPILOT_GITHUB_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
  // A configured environment token overrides the saved account; never fall back to it
  // when the higher-priority token is an invalid placeholder.
  if (token) return TOKEN.test(token) ? evidence("token:" + token) : out;
  const active = config?.last_logged_in_user ?? config?.lastLoggedInUser;
  const selected = normalizedAccount(active);
  const list = config?.logged_in_users ?? config?.loggedInUsers;
  if (selected && Array.isArray(list) && list.some((row) => normalizedAccount(row) === selected)) {
    // The CLI's exact selected login + host is stable across rewrites. The token may
    // live in the OS keychain. The runtime RPC still determines service auth/availability.
    return evidence("user:" + selected);
  }

  // GitHub CLI fallback: only the explicitly active github.com account; random text,
  // history under users:, and another host are not evidence for that account.
  const block = /^github\.com:[ \t]*\r?\n((?:[ \t]+[^\n]*\n?)*)/m.exec(ghHosts)?.[1] || "";
  const login = /^([ \t]+)user:[ \t]+([a-z0-9-]+)[ \t]*\r?$/im.exec(block);
  if (!login || !LOGIN.test(login[2])) return out;
  const direct = block.split(/\r?\n/).filter((line) =>
    line.startsWith(login[1]) && !/^\s/.test(line.slice(login[1].length)));
  const hasActive = direct.some((line) => /^users:[ \t]*$/.test(line.trim())) &&
    block.split(/\r?\n/).some((line) => line.startsWith(login[1] + " ") && line.trim() === login[2] + ":");
  const topToken = direct.find((line) => /^oauth_token:/.test(line.trim()))?.trim().split(/:\s+/, 2)[1];
  return (hasActive || TOKEN.test(topToken || "")) ? evidence("user:github.com:" + login[2].toLowerCase()) : out;
}

export function readCopilotLocalAccount(home = os.homedir(), env = process.env) {
  const configPath = path.join(env.COPILOT_HOME || path.join(home, ".copilot"), "config.json");
  const ghDir = env.GH_CONFIG_DIR || (env.APPDATA ? path.join(env.APPDATA, "GitHub CLI") : path.join(home, ".config", "gh"));
  let config;
  try { config = JSON.parse(readLocal(configPath)); } catch {}
  return parseCopilotLocalAccount(config, readLocal(path.join(ghDir, "hosts.yml")), env);
}
