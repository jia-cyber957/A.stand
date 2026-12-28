import fs from "node:fs";
import path from "node:path";
import {
  canonicalPath,
  identityMatches,
  linkIdentity,
  readLinkManifest as readRegisteredManifest,
  sameCanonicalPath,
  toPosixRel,
  writeLinkManifest,
} from "../worktree-links.mjs";
import { isInsideDir } from "../worktree-identity.mjs";
import { isGitIgnored } from "./git.mjs";

/**
 * Local dependency/config hydration for a dedicated checkout.
 *
 * A fresh `git worktree add` has no `node_modules`, `.venv` or local `.env`. This module links
 * (or copies) only git-ignored, provably-owned paths and records the manifest that later lets a
 * teardown prove which entries are ours and which are user data.
 */

const LINKABLE_DEP_DIRS = [
  { name: "node_modules" },
  { name: ".venv" },
  { name: "venv" },
  { name: "env", requireChild: "pyvenv.cfg" },
  { name: "vendor" },
  { name: ".bundle" },
  { name: ".pnpm-store" },
];

const COPYABLE_LOCAL_FILES = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.test",
  ".env.test.local",
  "config.local.json",
  "settings.local.json",
  ".npmrc",
];

const MAX_COPY_BYTES = 256 * 1024;
const MAX_INCLUDE_COPY_BYTES = 2 * 1024 * 1024;

// Tracks exact relative paths symlinked/junctioned by hydrateWorktree per worktreeRoot
// (kept off the returned wt object to preserve its plain shape).
const HYDRATED_LINKS = new Map(); // worktreeRoot -> Set<string> (POSIX-normalized rel paths)

export function safeRelPath(raw) {
  const norm = path.normalize(String(raw || "").trim().replace(/^[/\\]+/, ""));
  if (!norm || norm === "." || norm === ".." || norm.startsWith(`..${path.sep}`) || path.isAbsolute(norm)) {
    return "";
  }
  const first = norm.split(path.sep)[0];
  if (first === ".git") return "";
  return norm;
}

function readWorktreeInclude(repoRoot) {
  const fp = path.join(repoRoot, ".worktreeinclude");
  if (!fs.existsSync(fp)) return [];
  try {
    return fs
      .readFileSync(fp, "utf8")
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, "").trim())
      .map(safeRelPath)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function linkDirSafe(src, dst) {
  if (fs.lstatSync(dst, { throwIfNoEntry: false })) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const type = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(src, dst, type);
  return true;
}

function copyFileSafe(src, dst, maxBytes) {
  if (fs.lstatSync(dst, { throwIfNoEntry: false })) return false;
  const st = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size > maxBytes) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

export function readLinkManifest(worktreeRoot, { dataDir, jobId } = {}) {
  const links = HYDRATED_LINKS.get(worktreeRoot);
  return readRegisteredManifest(worktreeRoot, {
    dataDir, jobId, fallback: links ? [...links.values()] : [],
  });
}

function removeRegisteredLinks(worktreeRoot, { dataDir, jobId } = {}) {
  const root = path.resolve(worktreeRoot);
  const rootReal = fs.existsSync(root) ? fs.realpathSync(root) : "";
  if (!rootReal) return { removed: [], skipped: [] };
  const manifest = readLinkManifest(root, { dataDir, jobId });
  const removed = [];
  const skipped = [];
  for (const entry of manifest.links) {
    const rel = safeRelPath(entry?.rel);
    if (!rel) {
      skipped.push({ rel: String(entry?.rel || ""), reason: "invalid_rel" });
      continue;
    }
    const target = path.join(root, ...rel.split("/"));
    const relative = path.relative(root, target);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      skipped.push({ rel, reason: "escaped_worktree" });
      continue;
    }
    const stat = fs.lstatSync(target, { throwIfNoEntry: false, bigint: true });
    if (!stat) continue; // already gone
    if (entry.kind === "copy") {
      // A copied config file is ours only while it still matches the recorded identity AND the
      // content the repository holds. A writer-modified copy is user data and is never removed.
      if (!stat.isFile()) {
        skipped.push({ rel, reason: "not_a_file" });
        continue;
      }
      if (!identityMatches(stat, entry)) {
        skipped.push({ rel, reason: "identity_mismatch" });
        continue;
      }
      if (entry.source) {
        let same = false;
        try { same = fs.readFileSync(target).equals(fs.readFileSync(entry.source)); } catch {}
        if (!same) {
          skipped.push({ rel, reason: "content_changed" });
          continue;
        }
      }
      try {
        fs.unlinkSync(target);
      } catch {
        skipped.push({ rel, reason: "unlink_failed" });
        continue;
      }
      removed.push(rel);
      continue;
    }
    if (!stat.isSymbolicLink()) {
      // A real file/directory the user (or a tool) replaced the link with must never be deleted.
      skipped.push({ rel, reason: "not_a_link" });
      continue;
    }
    if (!identityMatches(stat, entry)) {
      skipped.push({ rel, reason: "identity_mismatch",
        expected: { dev: entry?.dev, ino: entry?.ino, birthtimeMs: entry?.birthtimeMs, ctimeMs: entry?.ctimeMs },
        current: linkIdentity(stat) });
      continue;
    }
    let actualTarget = "";
    try { actualTarget = fs.readlinkSync(target); } catch {
      skipped.push({ rel, reason: "unreadable_link" });
      continue;
    }
    const resolvedTarget = path.isAbsolute(actualTarget) ? actualTarget : path.resolve(path.dirname(target), actualTarget);
    if (entry.target && !sameCanonicalPath(resolvedTarget, entry.target)) {
      skipped.push({ rel, reason: "target_changed" });
      continue;
    }
    const parentReal = fs.realpathSync(path.dirname(target));
    if (!isInsideDir(rootReal, parentReal)) {
      skipped.push({ rel, reason: "escaped_worktree" });
      continue;
    }
    try {
      fs.unlinkSync(target);
    } catch {
      try { fs.rmdirSync(target); } catch {
        skipped.push({ rel, reason: "unlink_failed" });
        continue;
      }
    }
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      skipped.push({ rel, reason: "unlink_failed" });
      continue;
    }
    removed.push(rel);
  }
  // The in-memory set is a compatibility fallback only; a persisted manifest is authoritative.
  HYDRATED_LINKS.delete(root);
  return { removed, skipped, manifest };
}

export function hydrateWorktree({ repoRoot, worktreeRoot, relSubdir = "", dataDir = "", jobId = "" }) {
  const bases = relSubdir ? ["", relSubdir] : [""];
  const seen = new Set();
  const createdLinks = new Map();
  const createdCopies = new Map();

  const recordLink = (rel, src, dst) => {
    const posixRel = toPosixRel(rel);
    const stat = fs.lstatSync(dst, { throwIfNoEntry: false, bigint: true });
    if (!stat?.isSymbolicLink()) return;
    createdLinks.set(posixRel, {
      rel: posixRel,
      kind: "link",
      target: canonicalPath(src),
      ...linkIdentity(stat),
    });
  };

  // A copied local config file is A.stand's own copy of a repo file. It is registered too, so a
  // later teardown can tell "our copy" from a file the writer created on its own.
  const recordCopy = (rel, src, dst) => {
    const posixRel = toPosixRel(rel);
    const stat = fs.lstatSync(dst, { throwIfNoEntry: false, bigint: true });
    if (!stat?.isFile()) return;
    createdCopies.set(posixRel, {
      rel: posixRel,
      kind: "copy",
      source: canonicalPath(src),
      ...linkIdentity(stat),
    });
  };

  for (const base of bases) {
    for (const dep of LINKABLE_DEP_DIRS) {
      const rel = base ? path.join(base, dep.name) : dep.name;
      if (seen.has(rel)) continue;
      seen.add(rel);
      const src = path.join(repoRoot, rel);
      const st = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!st || !st.isDirectory()) continue;
      if (dep.requireChild && !fs.existsSync(path.join(src, dep.requireChild))) continue;
      if (!isGitIgnored(repoRoot, rel)) continue;
      try {
        const dst = path.join(worktreeRoot, rel);
        if (linkDirSafe(src, dst)) recordLink(rel, src, dst);
      } catch {}
    }

    for (const fname of COPYABLE_LOCAL_FILES) {
      const rel = base ? path.join(base, fname) : fname;
      if (seen.has(rel)) continue;
      seen.add(rel);
      const src = path.join(repoRoot, rel);
      const st = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      if (!isGitIgnored(repoRoot, rel)) continue;
      try {
        const dst = path.join(worktreeRoot, rel);
        if (copyFileSafe(src, dst, MAX_COPY_BYTES)) recordCopy(rel, src, dst);
      } catch {}
    }
  }

  // Optional .worktreeinclude (Cursor / Claude Code convention) for extra ignored local deps/configs.
  for (const rel of readWorktreeInclude(repoRoot)) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const src = path.join(repoRoot, rel);
    const st = fs.lstatSync(src, { throwIfNoEntry: false });
    if (!st) continue;
    if (!isGitIgnored(repoRoot, rel)) continue;
    try {
      if (st.isDirectory()) {
        const dst = path.join(worktreeRoot, rel);
        if (linkDirSafe(src, dst)) recordLink(rel, src, dst);
      } else if (st.isFile()) {
        const dst = path.join(worktreeRoot, rel);
        if (copyFileSafe(src, dst, MAX_INCLUDE_COPY_BYTES)) recordCopy(rel, src, dst);
      }
    } catch {}
  }

  const registered = new Map([...createdLinks, ...createdCopies]);
  if (registered.size > 0) {
    HYDRATED_LINKS.set(worktreeRoot, createdLinks);
    // A dedicated checkout must be able to prove which links it owns later, after this process
    // is gone. Refuse to keep unregistered links rather than risk deleting user files later.
    if (dataDir && jobId) writeLinkManifest(dataDir, jobId, worktreeRoot, registered);
  }
}

export function unlinkWorktreeLinks(worktreeRoot, wt = {}) {
  return removeRegisteredLinks(worktreeRoot, wt);
}

export function restoreCwdDirs(worktreeRoot, relSubdir) {
  let dir = worktreeRoot;
  for (const component of String(relSubdir || "").split(path.sep).filter(Boolean)) {
    dir = path.join(dir, component);
    const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) fs.mkdirSync(dir);
    else if (!entry.isDirectory()) throw new Error(`Worktree cwd is not a directory: ${dir}`);
  }
}
