/**
 * Temp-directory fixtures shared by every A.stand test suite.
 *
 * The suites used to each hand-roll `fs.mkdtempSync` + `fs.rmSync`, which left
 * orphaned directories behind whenever a scenario threw mid-way. Every temp
 * directory created through this module is registered and removed by
 * `cleanupTempDirs()` in the suite's `finally` block — including the ones a
 * failing scenario leaked.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tracked = new Set();

/** Create a temp directory and register it for automatic cleanup. */
export function createTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tracked.add(dir);
  return dir;
}

/** Register an externally created directory (e.g. one produced by a fixture). */
export function trackTempDir(dir) {
  if (dir) tracked.add(dir);
  return dir;
}

/** Remove one directory and stop tracking it. */
export function removeTempDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  tracked.delete(dir);
}

/** Remove every registered directory. Safe to call twice. */
export function cleanupTempDirs() {
  for (const dir of [...tracked]) removeTempDir(dir);
  tracked.clear();
}

/**
 * Run `fn(dir)` with a fresh temp directory and always remove it afterwards.
 * Async callbacks are awaited before the cleanup runs.
 */
export async function withTempDir(prefix, fn) {
  const dir = createTempDir(prefix);
  try {
    return await fn(dir);
  } finally {
    removeTempDir(dir);
  }
}
