import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCliPresetBinary } from "../../paths/binary.mjs";
import { withSqliteSnapshot } from "../../sqlite-snapshot.mjs";
import { explicitlyLoggedOut, parseKiroWhoami } from "../parsers.mjs";
import { ensureProfileDirReady } from "../overlay.mjs";
import { ACCOUNT_PROBE_TIMEOUT_MS, runCli } from "../run-cli.mjs";
import { hasCredential, hasOAuthTokens } from "./shared.mjs";

const ODIC_TOKEN_KEY = "kirocli:odic:token";
const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

function validToken(value) {
  const text = value instanceof Uint8Array ? Buffer.from(value).toString("utf8").trim() : String(value ?? "").trim();
  if (!/^[{["]/.test(text)) return hasCredential(text);
  try {
    const token = JSON.parse(text);
    return hasOAuthTokens(token) || hasCredential(token);
  } catch {
    return false;
  }
}

function kiroDataDb(home, profileDir) {
  const localAppData = profileDir
    ? path.join(home, "AppData", "Local")
    : process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return path.join(localAppData, "kiro-cli", "data.sqlite3");
}

/**
 * kiro-cli keeps its OIDC token in a local sqlite key/value store. That store runs in WAL mode,
 * so it is never opened in place: a stats-verified copy is read from a temp directory (which is
 * always removed) and only token presence leaves this function.
 */
async function hasOdicToken(dbFile) {
  if (!dbFile || !fs.existsSync(dbFile)) return false;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return false;
  }
  try {
    return await withSqliteSnapshot(dbFile, {
      DatabaseSync,
      reader(db) {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
        for (const { name } of tables) {
          const columns = db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all();
          const hasKey = columns.some((column) => column.name === "key");
          const hasValue = columns.some((column) => column.name === "value");
          if (!hasKey || !hasValue) continue;
          const row = db.prepare(`SELECT value FROM ${quoteIdent(name)} WHERE key = ?`).get(ODIC_TOKEN_KEY);
          if (validToken(row?.value)) return true;
        }
        return false;
      },
    });
  } catch {
    return false;
  }
}

export async function probeKiroAccount(def, profileDir, overlay) {
  const base = { username: "", email: "", loginMethod: "kiro", loggedIn: false, detail: "" };
  const bin = resolveCliPresetBinary(def || { command: "kiro-cli" });
  if (!bin) return { ...base, detail: "CLI not installed" };
  const home = profileDir ? path.resolve(profileDir) : os.homedir();
  if (profileDir && !fs.existsSync(kiroDataDb(home, profileDir)) && !fs.existsSync(profileDir)) return base;
  if (profileDir) ensureProfileDirReady("kiro", profileDir);
  for (const args of [["whoami", "--format", "json"], ["whoami"]]) {
    const result = await runCli(bin, args, ACCOUNT_PROBE_TIMEOUT_MS / 2, overlay?.env);
    const output = `${result.stdout}\n${result.stderr}`;
    if (explicitlyLoggedOut(output) || /"account"\s*:\s*null/i.test(output)) return base;
    const parsed = parseKiroWhoami(output);
    if (result.ok && parsed.loggedIn) return parsed;
  }
  if (await hasOdicToken(kiroDataDb(home, profileDir))) {
    return { ...base, loggedIn: true, detail: "kiro-cli/data.sqlite3" };
  }
  return base;
}
