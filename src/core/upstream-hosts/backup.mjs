import fs from "node:fs";
import path from "node:path";

/**
 * Write-before-mutation safety net for the upstream-host adapter.
 *
 * Every configure/remove run first copies the existing targets into
 * `<dataDir>/upstream-backups/<timestamp>-<hostId>-<action>/` together with a `manifest.json`,
 * then replaces each file through a validated temp file + atomic rename. A half-written MCP
 * config or rules file must never be observable, and a failed validation must leave the original
 * bytes in place.
 */

export const BACKUP_DIR_NAME = "upstream-backups";
export const MAX_BACKUPS = 30;

function statOrNull(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

/**
 * Backups hold whole MCP configs, rules and Skills — including tokens — so they are created
 * owner-only. Windows ignores most of the POSIX bits, hence the best-effort try/catch.
 */
function harden(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {}
}

export function backupRoot(dataDir) {
  return path.join(path.resolve(dataDir || process.cwd()), BACKUP_DIR_NAME);
}

/** Keep only the newest `keep` backup directories (names sort chronologically). */
export function pruneBackups(root, keep = MAX_BACKUPS) {
  let names;
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return;
  }
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {}
  }
}

export function listBackups(dataDir) {
  try {
    return fs.readdirSync(backupRoot(dataDir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Copy every existing target into a fresh backup directory.
 * Missing targets are simply absent from the manifest — a first-time configure has nothing to keep.
 */
export function createBackup({ dataDir, hostId, action, targets = [], now = new Date() }) {
  const root = backupRoot(dataDir);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const dir = path.join(root, `${stamp}-${hostId}-${action}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  harden(dir, 0o700);

  const entries = [];
  for (const target of targets) {
    const source = path.resolve(target);
    const stat = statOrNull(source);
    if (!stat) continue;
    const name = `${String(entries.length).padStart(2, "0")}-${path.basename(source)}`;
    const destination = path.join(dir, name);
    if (stat.isDirectory()) fs.cpSync(source, destination, { recursive: true });
    else fs.copyFileSync(source, destination);
    harden(destination, stat.isDirectory() ? 0o700 : 0o600);
    entries.push({ source, backup: name, kind: stat.isDirectory() ? "dir" : "file", bytes: stat.size });
  }

  const manifest = {
    version: 1,
    hostId,
    action,
    createdAt: now.toISOString(),
    entries,
  };
  const manifestPath = path.join(dir, "manifest.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  harden(manifestPath, 0o600);
  pruneBackups(root);
  return { dir, entries, manifest };
}

function runValidation(validateFn, text, label) {
  if (typeof validateFn !== "function") return;
  const result = validateFn(text);
  if (result === false || (result && typeof result === "object" && result.ok === false)) {
    throw Object.assign(
      new Error(result?.reason || `${label} failed validation`),
      { code: result?.code || "WRITE_VALIDATION_FAILED" }
    );
  }
}

/**
 * Validate, write a temp sibling, re-read and re-validate it, then atomically rename it into place.
 * The target is never opened for writing; any failure removes the temp file and rethrows.
 */
export function atomicWriteFileValidated(targetPath, content, validateFn, { mode } = {}) {
  const target = path.resolve(targetPath);
  const text = String(content ?? "");
  runValidation(validateFn, text, "content");

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", ...(mode ? { mode } : {}) });
    runValidation(validateFn, fs.readFileSync(tmp, "utf8"), "temporary file");
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
  return target;
}
