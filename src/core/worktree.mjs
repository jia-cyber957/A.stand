import fs from "node:fs";
import path from "node:path";
import {
  canonicalPath,
  removeLinkManifest,
  sameCanonicalPath,
  toPosixRel,
} from "./worktree-links.mjs";
import {
  hasCheckoutIdentity,
  isInsideDir,
  parseWorktreeRecords,
  realpathSameNamespace,
  retentionReasonFor,
  worktreeIdentityIssue,
} from "./worktree-identity.mjs";
import { git, hasGitMarker } from "./worktree/git.mjs";
import {
  hydrateWorktree,
  readLinkManifest,
  restoreCwdDirs,
  unlinkWorktreeLinks,
} from "./worktree/hydration.mjs";
import { commitWorktreeWip, worktreeStatusEntries } from "./worktree/wip.mjs";

export { isWorktreeUsable, parseWorktreeRecords } from "./worktree-identity.mjs";

const activeWorktreeLeases = new Map();

function worktreeLeaseKey(worktreeRoot) {
  const canonical = canonicalPath(worktreeRoot);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/** Mark a worktree as actively in use by an in-flight operation; cleanup skips leased paths. */
export function acquireWorktreeLease(worktreeRoot, token = Symbol("worktree-lease")) {
  const raw = String(worktreeRoot || "").trim();
  if (!raw) throw new Error("worktreeRoot is required for a worktree lease.");
  const key = worktreeLeaseKey(raw);
  const root = canonicalPath(raw);
  let entry = activeWorktreeLeases.get(key);
  if (!entry) {
    entry = { worktreeRoot: root, tokens: new Set() };
    activeWorktreeLeases.set(key, entry);
  }
  entry.tokens.add(token);
  let released = false;
  return {
    worktreeRoot: entry.worktreeRoot,
    token,
    release() {
      if (released) return false;
      released = true;
      return releaseWorktreeLease(token);
    },
  };
}

export function releaseWorktreeLease(leaseOrToken) {
  const token = leaseOrToken && typeof leaseOrToken === "object" && "token" in leaseOrToken
    ? leaseOrToken.token
    : leaseOrToken;
  if (token === undefined || token === null) return false;
  for (const [key, entry] of activeWorktreeLeases) {
    if (!entry.tokens.has(token)) continue;
    entry.tokens.delete(token);
    if (!entry.tokens.size) activeWorktreeLeases.delete(key);
    return true;
  }
  return false;
}

export function isWorktreeLeased(worktreeRoot) {
  const raw = String(worktreeRoot || "").trim();
  if (!raw) return false;
  return Boolean(activeWorktreeLeases.get(worktreeLeaseKey(raw))?.tokens.size);
}

export function listWorktreeLeases() {
  return [...activeWorktreeLeases.values()].map((entry) => entry.worktreeRoot);
}

/** Normalize `git rev-parse --show-prefix` output to a native relative path ("" at repo root). */
export function relSubdirFromPrefix(prefix) {
  return String(prefix || "")
    .replace(/\r?\n$/, "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean)
    .join(path.sep);
}

/**
 * Derive the repository root on the SAME path namespace as `dir` by walking `relSubdir`'s
 * segment count upwards. This avoids `path.relative()` returning an absolute path when Git
 * reports a UNC toplevel for a mapped drive (Z:\share\repo vs \\host\share\repo).
 */
export function resolveRepoRootFromPrefix(dir, relSubdir = "") {
  let root = path.resolve(dir);
  const segments = String(relSubdir || "").split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length; i++) root = path.dirname(root);
  return path.normalize(root);
}

export function detectGitRepo(cwd) {
  try {
    let dir = path.resolve(cwd);
    const realDir = realpathSameNamespace(dir);
    if (realDir) dir = realDir;

    // `--show-prefix` is relative to the repository root and always uses `/`, so it stays
    // reliable across drive-vs-UNC aliases (unlike path.relative between two namespaces).
    const relSubdir = relSubdirFromPrefix(git(dir, ["rev-parse", "--show-prefix"]));
    const headSha = git(dir, ["rev-parse", "HEAD"]).trim();

    let repoRoot = relSubdir ? "" : dir;
    if (!repoRoot || !hasGitMarker(repoRoot)) {
      const candidates = [];
      if (relSubdir) candidates.push(resolveRepoRootFromPrefix(dir, relSubdir));
      try {
        const top = path.normalize(git(dir, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, ""));
        if (top) candidates.push(top);
      } catch {}
      candidates.push(dir);
      repoRoot = candidates.find(hasGitMarker) || candidates[0] || dir;
    }
    return { isGit: true, repoRoot, headSha, relSubdir };
  } catch {
    return { isGit: false };
  }
}

/**
 * Rebuild a missing/removed dedicated worktree from its recorded branch. Identity is checked
 * before touching the filesystem: same job branch, same repository, branch not checked out,
 * and the target path is absent or empty. Unknown non-empty state is never cleared.
 */
export function rebuildJobWorktree({ dataDir, worktreeRoot: recordedRoot, repoRoot, branch, baseHead, relSubdir = "", jobId }) {
  const recovery = {
    ...(jobId && { jobId }), ...(branch && { branch }), ...(recordedRoot && { worktreeRoot: recordedRoot }),
    ...(repoRoot && { repoRoot }), ...(baseHead && { baseHead }),
  };
  const fail = (error) => ({
    ok: false, status: "worktree_rebuild_failed", error, recovery,
    text: `[WORKTREE_REBUILD_FAILED] ${error} Recovery point: ${JSON.stringify(recovery)}`,
  });
  try {
    const cleanJobId = String(jobId || "").trim();
    if (!/^[a-zA-Z0-9_-]{3,48}$/.test(cleanJobId)) return fail("Invalid job id for worktree recovery.");
    if (!dataDir || !repoRoot) return fail("Missing dataDir/repoRoot for worktree recovery.");
    if (!branch || branch !== `astand/${cleanJobId}`) return fail("The recorded branch does not belong to this job.");
    const expectedRoot = path.resolve(dataDir, "worktrees", cleanJobId);
    if (recordedRoot && !sameCanonicalPath(recordedRoot, expectedRoot)) {
      return fail("The recorded worktree path is not this job's dedicated checkout.");
    }
    if (!hasGitMarker(repoRoot) || !fs.lstatSync(repoRoot, { throwIfNoEntry: false })?.isDirectory()) {
      return fail("The original repository is no longer available.");
    }
    // Repo identity, not just "some .git exists": the recorded root must still be the toplevel of
    // the repository so a tampered/renamed record cannot rebuild into an unrelated repository.
    let repoTop = "";
    try { repoTop = git(repoRoot, ["rev-parse", "--show-toplevel"], 10_000).trim(); } catch {}
    if (!repoTop || !sameCanonicalPath(repoTop, repoRoot)) {
      return fail("The recorded repository root no longer matches the Git repository identity.");
    }
    // The branch must never be checked out in another live worktree of the same repository.
    // A stale registration whose directory is gone (or whose `.git` marker is broken) is not a
    // live checkout: it is this job's own leftover. It is re-used by the targeted
    // `git worktree add --force` below — no global prune, no other worktree or branch is touched.
    const branchRef = `refs/heads/${branch}`;
    let checkedOut = null;
    for (const record of parseWorktreeRecords(repoRoot)) {
      if (record.branch !== branchRef) continue;
      const live = fs.existsSync(path.join(record.dir, ".git"));
      if (live && !record.prunable) {
        checkedOut = { dir: record.dir, branch: record.branch };
        break;
      }
      if (!sameCanonicalPath(record.dir, expectedRoot)) {
        // A stale registration of THIS branch in a different directory is not ours to touch.
        checkedOut = { dir: record.dir, branch: record.branch };
        break;
      }
    }
    if (checkedOut) return fail(`The job branch is already checked out at ${checkedOut.dir}.`);
    if (expectedRoot && !sameCanonicalPath(path.resolve(repoRoot), expectedRoot) && isInsideDir(path.resolve(dataDir, "worktrees"), expectedRoot)) {
      // expected
    } else {
      return fail("The worktree path escapes the dedicated worktrees directory.");
    }
    const existing = fs.lstatSync(expectedRoot, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) return fail("The recovery path exists and is not a directory.");
      if (fs.readdirSync(expectedRoot).length > 0) {
        return fail("The recovery path already contains unregistered files; refusing to clear unknown state.");
      }
      // An empty directory is explicitly allowed by the contract; Git still requires the path
      // to be absent, so remove only that provably empty placeholder.
      fs.rmdirSync(expectedRoot);
    }
    let branchExists = false;
    try {
      git(repoRoot, ["rev-parse", "--verify", "--quiet", branchRef], 10_000);
      branchExists = true;
    } catch {}
    if (!branchExists) {
      if (!baseHead) return fail("The job branch and its base commit are both gone.");
      let baseExists = false;
      try { git(repoRoot, ["cat-file", "-e", `${baseHead}^{commit}`], 10_000); baseExists = true; } catch {}
      if (!baseExists) {
        return fail("The recorded base commit is not in the recorded repository; refusing to rebuild from a different repository.");
      }
    }
    if (branchExists && baseHead) {
      try {
        git(repoRoot, ["merge-base", "--is-ancestor", baseHead, branchRef], 10_000);
      } catch (error) {
        if (error?.status === 1) {
          return fail("The recorded base commit is not an ancestor of the recorded job branch; refusing to rebuild from a different repository.");
        }
        return fail(`The recorded base commit cannot be verified in the recorded repository (${error?.message || error}).`);
      }
    }
    fs.mkdirSync(path.dirname(expectedRoot), { recursive: true });
    // `--force` re-uses this job's own stale registration (the directory is proven empty or
    // absent) instead of failing with "missing but already registered worktree".
    if (branchExists) git(repoRoot, ["worktree", "add", "--force", expectedRoot, branch], 60_000);
    else git(repoRoot, ["worktree", "add", "-b", branch, expectedRoot, baseHead], 60_000);
    const wt = {
      worktreeRoot: expectedRoot,
      effectiveCwd: path.join(expectedRoot, relSubdir),
      branch,
      repoRoot,
      baseHead: baseHead || git(repoRoot, ["rev-parse", `${branchRef}^`]).trim(),
      dataDir: path.resolve(dataDir),
      jobId: cleanJobId,
      relSubdir,
      rebuilt: true,
    };
    restoreCwdDirs(expectedRoot, relSubdir);
    hydrateWorktree({ repoRoot, worktreeRoot: expectedRoot, relSubdir, dataDir: wt.dataDir, jobId: cleanJobId });
    // Postcondition: the freshly added checkout must prove the same identity the rebuild was
    // authorised for (registration, actual astand/<jobId> branch, repo and working cwd).
    const rebuiltIssue = worktreeIdentityIssue(wt, { requireWorkingCwd: true });
    if (rebuiltIssue) {
      return fail(`The rebuilt checkout did not verify as this job's registered worktree (${rebuiltIssue}).`);
    }
    return { ok: true, wt };
  } catch (error) {
    return fail(error?.message || String(error));
  }
}

export function finalizeJobWorktree(wt, { autoWip = false } = {}) {
  const { worktreeRoot, repoRoot, branch, baseHead } = wt || {};
  const dataDir = wt?.dataDir || "";
  const jobId = wt?.jobId || (String(branch || "").startsWith("astand/") ? String(branch).slice(7) : "");
  const retain = (reason, extra = {}) => ({
    kept: true, pruned: false, reason, branch, worktreeRoot, changedFilesCount: 0, commitsCount: 0, ...extra,
  });
  if (wt?.teardownUnverified) return retain("teardown_unverified");
  // #45: nothing is committed, unlinked or removed until the real checkout is proven to be this
  // job's registered astand/<jobId> branch inside the recorded repository and cwd.
  const initialIssue = worktreeIdentityIssue(wt);
  if (initialIssue) return retain(retentionReasonFor(initialIssue));
  if (!hasCheckoutIdentity(repoRoot, worktreeRoot)) return retain("identity_mismatch");

  const manifest = readLinkManifest(worktreeRoot, { dataDir, jobId });
  const registeredRels = new Set(manifest.links.map((entry) => toPosixRel(entry?.rel)).filter(Boolean));
  const linkRels = new Set(manifest.links
    .filter((entry) => entry?.kind !== "copy")
    .map((entry) => toPosixRel(entry?.rel)).filter(Boolean));
  const readStatus = () => {
    const rows = worktreeStatusEntries(worktreeRoot);
    let count = 0;
    const unregistered = [];
    for (const { code, relPath } of rows) {
      // In porcelain -z, renames and copies have a second, NUL-delimited path.
      if (/[RC]/.test(code)) {
        count++;
        continue;
      }
      // On POSIX, Git's directory-only ignore patterns (e.g. `node_modules/`) do not ignore a symlink.
      // Skip verified hydration symlinks we created so clean worktrees still prune cleanly.
      if (code === "??" && linkRels.has(relPath)) {
        const p = path.join(worktreeRoot, ...relPath.split("/"));
        const st = fs.lstatSync(p, { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) continue;
      }
      if (!registeredRels.has(relPath)) unregistered.push(relPath);
      count++;
    }
    return { count, unregistered };
  };
  /**
   * Unregistered ignored/untracked files are user data. They are detected with `--ignored=matching`
   * and keep the worktree alive; only registered hydration links/copies may be removed.
   */
  const readUnregisteredIgnored = () => {
    const rows = worktreeStatusEntries(worktreeRoot, { includeIgnored: true });
    const unregistered = [];
    for (const { code, relPath } of rows) {
      if (registeredRels.has(relPath)) continue;
      if (code === "!!") { unregistered.push(relPath); continue; }
      if (code === "??") {
        const p = path.join(worktreeRoot, ...relPath.split("/"));
        const st = fs.lstatSync(p, { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) continue;
        unregistered.push(relPath);
      }
    }
    return [...new Set(unregistered)];
  };  const branchRef = `refs/heads/${branch}`;
  const atBaseTip = () => {
    try {
      return git(repoRoot, ["rev-parse", "--verify", branchRef]).trim() === baseHead;
    } catch {
      return false;
    }
  };
  const commitsSinceBase = () => Number(git(worktreeRoot, ["rev-list", "--count", `${baseHead}..HEAD`]).trim());

  let changedFilesCount = readStatus().count;
  let commitsCount = commitsSinceBase();
  let wipCommit = "";
  if (autoWip && changedFilesCount > 0) {
    const saved = commitWorktreeWip(wt);
    if (!saved.ok) {
      return {
        kept: true, pruned: false, reason: "wip_commit_failed", branch, worktreeRoot,
        changedFilesCount, commitsCount, error: saved.error,
      };
    }
    wipCommit = saved.commit;
    changedFilesCount = readStatus().count;
    commitsCount = commitsSinceBase();
  }
  if (changedFilesCount === 0 && commitsCount === 0) {
    // HEAD may have moved to a different branch. Check the job branch before deleting it.
    try {
      commitsCount = Number(git(repoRoot, ["rev-list", "--count", `${baseHead}..${branchRef}`]).trim());
    } catch (error) {
      if (!atBaseTip()) return retain("branch_tip_changed");
      throw error;
    }
  }
  const cleanButCommitted = autoWip && changedFilesCount === 0 && commitsCount > 0;
  if ((changedFilesCount || commitsCount) && !cleanButCommitted) {
    return { kept: true, pruned: false, branch, worktreeRoot, changedFilesCount, commitsCount, ...(wipCommit && { wipCommit }) };
  }
  // An unregistered ignored/untracked file is user data: the worktree, its branch and the file
  // are all kept, and the caller reports a readable recovery instruction.
  const unregistered = readUnregisteredIgnored();
  if (unregistered.length) {
    return retain("unregistered_files", {
      changedFilesCount, commitsCount, unregisteredFiles: unregistered, ...(wipCommit && { wipCommit }),
    });
  }
  if (!atBaseTip() && !cleanButCommitted) return retain("branch_tip_changed");
  if (!hasCheckoutIdentity(repoRoot, worktreeRoot)) return retain("identity_mismatch");
  const preUnlinkIssue = worktreeIdentityIssue(wt);
  if (preUnlinkIssue) return retain(retentionReasonFor(preUnlinkIssue));
  const unlink = unlinkWorktreeLinks(worktreeRoot, { dataDir, jobId });
  if (unlink.skipped.length) {
    return retain("links_unverified", { changedFilesCount, commitsCount, skippedLinks: unlink.skipped, ...(wipCommit && { wipCommit }) });
  }
  // Last hop, before anything is deleted: this record must point at this job's own dedicated
  // branch and checkout inside the same repository. A tampered record never deletes anything.
  if (!jobId || branch !== `astand/${jobId}`) {
    return retain("branch_not_owned", { changedFilesCount, commitsCount, ...(wipCommit && { wipCommit }) });
  }
  if (!hasCheckoutIdentity(repoRoot, worktreeRoot)) return retain("identity_mismatch");
  const preRemoveIssue = worktreeIdentityIssue(wt);
  if (preRemoveIssue) return retain(retentionReasonFor(preRemoveIssue));
  // The branch must not be checked out in ANOTHER worktree of this repository.
  const branchCheckedOutElsewhere = parseWorktreeRecords(repoRoot).some((record) =>
    record.branch === branchRef && !sameCanonicalPath(record.dir, worktreeRoot));
  if (branchCheckedOutElsewhere) return retain("branch_checked_out");
  try {
    git(repoRoot, ["worktree", "remove", worktreeRoot], 60_000);
  } catch {
    return retain("dirty_worktree", { changedFilesCount, commitsCount, ...(wipCommit && { wipCommit }) });
  }
  if (cleanButCommitted) {
    removeLinkManifest(dataDir, jobId);
    return {
      kept: true, pruned: false, removed: true, branch, worktreeRoot,
      changedFilesCount: 0, commitsCount, ...(wipCommit && { wipCommit }),
    };
  }
  if (!atBaseTip()) return retain("branch_tip_changed");
  try {
    // Enforce the expected tip inside Git's ref transaction as well as at the precheck.
    git(repoRoot, ["update-ref", "--no-deref", "-d", branchRef, baseHead]);
  } catch (error) {
    if (!atBaseTip()) return retain("branch_tip_changed");
    throw error;
  }
  removeLinkManifest(dataDir, jobId);
  return { kept: false, pruned: true };
}

export function createJobWorktree({ dataDir, repoRoot, relSubdir = "", jobId }) {
  const worktreeRoot = path.resolve(dataDir, "worktrees", jobId);
  const branch = `astand/${jobId}`;
  fs.mkdirSync(path.dirname(worktreeRoot), { recursive: true });
  git(repoRoot, ["worktree", "add", "-b", branch, worktreeRoot, "HEAD"], 60_000);
  const baseHead = git(worktreeRoot, ["rev-parse", "HEAD"]).trim();
  const wt = {
    worktreeRoot,
    effectiveCwd: path.join(worktreeRoot, relSubdir),
    branch,
    repoRoot,
    baseHead,
    dataDir: path.resolve(dataDir),
    jobId,
    relSubdir,
  };
  try {
    // Git omits empty and untracked directories. Recreate only the cwd's directory path.
    restoreCwdDirs(worktreeRoot, relSubdir);
    hydrateWorktree({ repoRoot, worktreeRoot, relSubdir, dataDir: wt.dataDir, jobId });
    return wt;
  } catch (err) {
    try { finalizeJobWorktree(wt); } catch {}
    throw err;
  }
}
