import fs from "node:fs";
import path from "node:path";
import { doubaoLoginRoot, doubaoVaultRoot, extractDoubaoCookie } from "../quotas/providers/doubao.mjs";

const MAX_STATE = 512 * 1024;
const UID = /^[a-z0-9._-]{1,80}$/i;
const absent = { loggedIn: false, loginMethod: "doubao", status: "logged_out" };

function safeFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size > 0 ? stat : null;
}

function json(file) {
  try {
    const stat = safeFile(file);
    if (stat && stat.size <= MAX_STATE) return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  return null;
}

function credentials(root, uid, active) {
  if (!UID.test(uid) || uid === "." || uid === ".." || uid === "local-tools") return false;
  const dir = path.join(root, uid);
  try {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    // v2.38+ uses an opaque session file. Its existence proves local sign-in, not
    // that a web cookie is available or that an entitlement can be read.
    if (active && safeFile(path.join(dir, "session"))) return true;
    return !!extractDoubaoCookie(json(path.join(dir, "db_storage.json")));
  } catch { return false; }
}

export function doubaoLocalAccount({ dataDir = "", profileId = "default", env = process.env, home, platform } = {}) {
  const activeFile = dataDir && path.join(dataDir, "cli-profiles", "doubao", "active.json");
  const active = (activeFile && json(activeFile)?.activeProfileId) || "default";
  const root = profileId === active ? doubaoLoginRoot({ env, home, platform }) : doubaoVaultRoot(dataDir, profileId);
  if (!root) return absent;
  const marker = json(path.join(root, "account"));
  const uid = String(marker?.user_id ?? marker?.userId ?? marker?.uid ?? "").trim();
  if (uid) return credentials(root, uid, true) ? { ...absent, userId: uid, loggedIn: true, status: "ready" } : absent;

  // A single legacy cookie-backed row can still be identified; never guess among
  // several historical logins or reuse an unrelated old opaque session.
  try {
    const rows = fs.readdirSync(root, { withFileTypes: true })
      .filter((item) => item.isDirectory() && credentials(root, item.name, false));
    if (rows.length === 1) return { ...absent, userId: rows[0].name, loggedIn: true, status: "ready" };
  } catch {}
  return absent;
}
