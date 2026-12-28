import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Zero-write SQLite snapshotting for third-party CLI state.
 *
 * A WAL-mode database must never be opened in place: even `{ readOnly: true }` can create or
 * touch `-wal` / `-shm` sidecars in the CLI's real directory. Instead the database and its
 * sidecars are copied into a private temp directory, the source stats are re-read to prove the
 * snapshot is a consistent point-in-time copy, and only the copy is opened.
 */
const SIDECARS = ["-wal", "-shm"];
const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
const SNAPSHOT_ATTEMPTS = 2;

function snapshotBusy(message) {
  return Object.assign(new Error(message || "database changed while snapshotting"), { quotaCode: "sqlite_busy" });
}

function snapshotUnavailable(message) {
  return Object.assign(new Error(message || "database is unavailable"), { quotaCode: "sqlite_unavailable" });
}

async function statOf(file) {
  try {
    const stat = await fs.stat(file);
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

async function statMap(file) {
  const map = Object.create(null);
  for (const suffix of ["", ...SIDECARS]) {
    const stat = await statOf(file + suffix);
    if (stat) map[suffix] = stat;
  }
  return map;
}

function sameStats(left, right) {
  const names = Object.keys(left);
  if (names.length !== Object.keys(right).length) return false;
  return names.every((name) => right[name] && left[name].size === right[name].size &&
    left[name].mtimeMs === right[name].mtimeMs);
}

/**
 * Copy `file` (plus any WAL sidecars) into a private temp snapshot.
 * Returns `{ directory, database }`; the caller MUST remove `directory` in a `finally` block.
 */
export async function copySqliteSnapshot(file) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "astand-sqlite-"));
  try {
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
      const before = await statMap(file);
      if (!before[""]) throw snapshotUnavailable("database file is missing");
      if (before[""].size > MAX_DATABASE_BYTES) throw snapshotUnavailable("database is too large to snapshot");
      const database = path.join(directory, "snapshot.sqlite3");
      await fs.copyFile(file, database);
      for (const suffix of SIDECARS) {
        if (before[suffix]) await fs.copyFile(file + suffix, database + suffix);
      }
      // A pre/post stat of the source proves the copy is a consistent point-in-time read.
      if (sameStats(before, await statMap(file))) return { directory, database };
      // The live CLI moved the database (checkpoint / new frames); discard and retry once.
      for (const suffix of ["", ...SIDECARS]) await fs.rm(database + suffix, { force: true });
    }
    throw snapshotBusy("Kiro database is being written; retry later");
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

const READ_ONLY_WAL_FAILURE = /read.?only|wal|shm|recover|busy|locked|disk i\/o/i;
const READ_ONLY_WAL_CODES = new Set([5, 6, 8, 264, 520, 776, 517, 773]);

function isReadOnlyWalFailure(error) {
  return READ_ONLY_WAL_CODES.has(error?.errcode) || READ_ONLY_WAL_FAILURE.test(String(error?.message || ""));
}

/**
 * Run `reader(database)` against a read-only snapshot copy.
 *
 * WAL recovery may still need a private write (the copied `-shm` can be stale), so a read-only
 * open/read that reports a recovery or read-only failure is retried once inside the SAME temp
 * copy. The live CLI directory is never opened, written, or locked.
 */
export async function withSqliteSnapshot(file, { DatabaseSync, reader }) {
  const snapshot = await copySqliteSnapshot(file);
  const open = (readOnly) => new DatabaseSync(snapshot.database, readOnly ? { readOnly: true } : {});
  let database;
  try {
    for (const readOnly of [true, false]) {
      try {
        database = open(readOnly);
        return await reader(database);
      } catch (error) {
        try {
          database?.close();
        } catch {}
        database = undefined;
        if (!readOnly || !isReadOnlyWalFailure(error)) throw error;
      }
    }
    throw snapshotBusy();
  } finally {
    try {
      database?.close();
    } catch {}
    await fs.rm(snapshot.directory, { recursive: true, force: true });
  }
}

export async function removeSqliteSnapshot(directory) {
  if (!directory) return;
  await fs.rm(directory, { recursive: true, force: true });
}
