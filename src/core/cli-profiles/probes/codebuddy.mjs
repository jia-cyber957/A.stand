import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanField, cleanId, hasOAuthTokens, readJsonQuiet } from "./shared.mjs";

const CRED_FILE_RE = /^(?:auth|credentials?|tokens?|account)\.json$/i;

/** Only the four identity fields are ever read; tokens stay inside the file. */
function readIdentityInfo(dir, legacy = false) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const ent of entries) {
    if (!ent.isFile() || !/\.info$/i.test(ent.name)) continue;
    const blob = readJsonQuiet(path.join(dir, ent.name));
    if (!blob || (!legacy && blob.auth?.domain && !["www.codebuddy.cn", "www.codebuddy.ai", "www.workbuddy.cn", "www.workbuddy.ai"].includes(blob.auth.domain)) || blob.lastLogin === false || blob.loggedIn === false) continue;
    const accounts = [blob.account, ...(Array.isArray(blob.accounts) ? blob.accounts : []), blob];
    for (const account of accounts) {
      if (!account || account.lastLogin === false || account.loggedIn === false) continue;
      const nickname = cleanField(account.nickname ?? blob.auth?.nickname, 80);
      const uid = cleanId(account.uid);
      const uin = cleanId(account.uin);
      const userId = cleanId(account.userId);
      if (!(uid || uin || userId || (nickname && !legacy))) continue;
      return {
        nickname, uid, uin, userId,
        email: cleanField(account.email || blob.auth?.email, 160),
        enterpriseId: cleanId(account.enterpriseId ?? blob.auth?.enterpriseId),
        domain: cleanField(account.domain || blob.auth?.domain, 120),
        planType: cleanField(account.type, 40),
      };
    }
  }
  return null;
}

function hasLegacyState(root) {
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    return entries.some((ent) => {
      if (!ent.isFile() || !CRED_FILE_RE.test(ent.name)) return false;
      const blob = readJsonQuiet(path.join(root, ent.name));
      return blob?.loggedIn !== false && (hasOAuthTokens(blob) || hasOAuthTokens(blob?.tokens));
    });
  } catch {
    return false;
  }
}

/**
 * CodeBuddy keeps its real login state under an Electron userData tree, not only under `~/.codebuddy`.
 * The isolated profile never gets that tree through HOME alone, so it is scanned explicitly.
 */
export function probeCodebuddyAccount(profileDir = "") {
  const home = profileDir ? path.resolve(profileDir) : os.homedir();
  const base = { username: "", email: "", loginMethod: "codebuddy", loggedIn: false, detail: "" };
  const legacyHome = path.join(home, ".codebuddy");
  const local = (!profileDir && process.env.LOCALAPPDATA) || path.join(home, "AppData", "Local");
  const info = readIdentityInfo(path.join(local, "CodeBuddyExtension", "Data", "Public", "auth")) ||
    readIdentityInfo(path.join(legacyHome, "local_storage"), true);
  if (info) {
    return {
      ...base,
      ...info,
      loggedIn: true,
      detail: "CodeBuddy account metadata",
    };
  }
  if (hasLegacyState(legacyHome)) {
    return { ...base, loggedIn: true, detail: "~/.codebuddy" };
  }
  return base;
}
