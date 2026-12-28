import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanField, hasCredential, hasOAuthTokens, readJsonQuiet } from "./shared.mjs";

const CREDENTIAL_FILES = ["credentials.json", "auth.json", "oauth.json", "account.json", "settings.json"];

function readCredentials(root) {
  for (const name of CREDENTIAL_FILES) {
    const record = readJsonQuiet(path.join(root, name));
    const auth = record?.auth || record?.credentials || record;
    if (!auth || auth.loggedIn === false) continue;
    if (hasOAuthTokens(auth) || [auth.token, auth.apiKey, auth.authToken].some(hasCredential)) {
      return { email: cleanField(auth.email), username: cleanField(auth.username || auth.displayName) };
    }
  }
  return null;
}

function markerExists(root) {
  try {
    return fs.statSync(path.join(root, ".secure_storage_available")).isFile();
  } catch {
    return false;
  }
}

function hasEncryptedCredentials(root) {
  try {
    const dir = path.join(root, "dpapi_credentials");
    return fs.readdirSync(dir, { withFileTypes: true }).some((entry) =>
      entry.isFile() && fs.statSync(path.join(dir, entry.name)).size > 10);
  } catch {
    return false;
  }
}

export function probeJunieAccount(profileDir = "", hints = {}) {
  const base = { loginMethod: "jetbrains-account", loggedIn: false };
  if (hasCredential(process.env.JUNIE_API_KEY) || hasCredential(process.env.JUNIE_AUTH_TOKEN)) {
    return { ...base, loggedIn: true, loginMethod: "JetBrains API key" };
  }
  const root = path.join(profileDir || os.homedir(), ".junie");
  const identity = readCredentials(root);
  if (identity) return { ...base, ...identity, loggedIn: true };
  if (!markerExists(root)) return base;
  const live = Number(hints.dynamicModelCount) > 0 || hints.probeAlive === true;
  if (live || hasEncryptedCredentials(root)) return { ...base, loggedIn: true };
  return base;
}
