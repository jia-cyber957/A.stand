/**
 * Ownership registry for the links and copied config files A.stand creates inside a dedicated
 * worktree.
 *
 * The manifest lives OUTSIDE the checkout (`<dataDir>/worktree-links/<jobId>.json`) so it can
 * never make the worktree dirty. Every entry records the relative path, the kind (a directory
 * link or a copied file), the stable file identity and the original source, so a later teardown can
 * tell "our own artefact" from a file the writer created.
 */

import fs from "node:fs";
import path from "node:path";

export function toPosixRel(rel) {
  return String(rel || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

export function canonicalPath(value) {
  const raw = String(value || "").replace(/^\\\\\?\\/, "");
  const resolved = path.resolve(raw);
  try {
    return path.normalize(fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved));
  } catch {
    return path.normalize(resolved);
  }
}

export function sameCanonicalPath(left, right) {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Stable identity of a file/directory: device + inode, with the timestamps as a fallback. */
export function linkIdentity(stat) {
  return {
    dev: stat?.dev == null ? "" : String(stat.dev),
    ino: stat?.ino == null ? "" : String(stat.ino),
    birthtimeMs: Number(stat?.birthtimeMs) || 0,
    ctimeMs: Number(stat?.ctimeMs) || 0,
  };
}

export function identityMatches(stat, expected) {
  if (!stat || !expected || typeof expected !== "object") return false;
  const current = linkIdentity(stat);
  if (expected.dev || expected.ino) {
    return current.dev === String(expected.dev || "") && current.ino === String(expected.ino || "");
  }
  return Boolean(expected.birthtimeMs || expected.ctimeMs) &&
    current.birthtimeMs === expected.birthtimeMs && current.ctimeMs === expected.ctimeMs;
}

export function linkManifestPath(dataDir, jobId) {
  if (!dataDir || !jobId) return "";
  return path.join(path.resolve(dataDir), "worktree-links", `${jobId}.json`);
}

/** Persist the registered artefacts of one worktree. */
export function writeLinkManifest(dataDir, jobId, worktreeRoot, entries) {
  const target = linkManifestPath(dataDir, jobId);
  if (!target) return "";
  const payload = {
    version: 1,
    jobId,
    worktreeRoot: canonicalPath(worktreeRoot),
    links: [...entries.values()],
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
    return target;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

export function removeLinkManifest(dataDir, jobId) {
  const target = linkManifestPath(dataDir, jobId);
  if (!target) return;
  try { fs.rmSync(target, { force: true }); } catch {}
}

/** Read the registered artefacts; an unreadable or foreign manifest yields no entries. */
export function readLinkManifest(worktreeRoot, { dataDir, jobId, fallback = [] } = {}) {
  const target = linkManifestPath(dataDir, jobId);
  if (!target) return { source: "memory", links: fallback };
  let record;
  try {
    record = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    return { source: "missing", links: [] };
  }
  if (!record || record.version !== 1 || !Array.isArray(record.links) ||
      (record.worktreeRoot && !sameCanonicalPath(record.worktreeRoot, worktreeRoot))) {
    return { source: "invalid", links: [] };
  }
  return { source: "manifest", path: target, links: record.links };
}
