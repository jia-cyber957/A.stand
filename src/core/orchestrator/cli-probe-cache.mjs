import fs from "node:fs";
import path from "node:path";
import { normalizeAccountFields } from "../cli-profiles/account-fields.mjs";

const caches = new Map();
function read(dataDir) {
  if (!dataDir) return { accounts: {}, versions: {} };
  if (caches.has(dataDir)) return caches.get(dataDir);
  let value = { accounts: {}, versions: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "cli-probe-cache.json"), "utf8"));
    value = { accounts: raw.accounts || {}, versions: raw.versions || {} };
  } catch {}
  caches.set(dataDir, value);
  return value;
}
function save(dataDir, update) {
  if (!dataDir) return;
  const data = read(dataDir);
  update(data);
  const file = path.join(dataDir, "cli-probe-cache.json");
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {} finally { try { fs.unlinkSync(tmp); } catch {} }
}
export function cachedProbeAccount(dataDir, engineId, profileId) {
  return read(dataDir).accounts[`${engineId}::${profileId}`] || null;
}
export function saveProbeAccount(dataDir, engineId, profileId, account) {
  // Explicit allowlist: raw probe diagnostics and credentials never reach disk.
  const row = { ...normalizeAccountFields(account), status: account.status,
    checkedAt: account.checkedAt, noAuthRequired: account.noAuthRequired === true };
  save(dataDir, (data) => { data.accounts[`${engineId}::${profileId}`] = row; });
}
export function cachedProbeVersions(dataDir) { return read(dataDir).versions; }
export function saveProbeVersions(dataDir, detected) {
  save(dataDir, (data) => {
    for (const [id, info] of Object.entries(detected)) {
      if (info.version) data.versions[id] = { version: info.version, binaryPath: info.binaryPath };
    }
  });
}
