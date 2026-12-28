/**
 * #45: real-Git identity of a dedicated worktree.
 *
 * Kept separate from worktree.mjs (which owns creation/teardown) so the line-budget ratchet on the
 * historic 800-line module is not pushed over. It owns the Git registration/actual-branch checks
 * and the path-namespace helpers they need.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sameCanonicalPath } from "./worktree-links.mjs";

/**
 * Plain Git invocation: this module deliberately does NOT pass `-c safe.directory=*`. Ownership
 * verification is Git's own trust check, so a repository that Git refuses must be reported as an
 * identity failure (reject) instead of being silently trusted.
 */
function git(cwd, args, timeout = 5000) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout,
  });
}

/** Windows path namespace: `drive` (Z:\...), `unc` (\\host\share\...) or `posix`. */
function pathNamespace(value) {
  const raw = String(value || "");
  if (/^[\\/]{2}[^\\/]/.test(raw)) return "unc";
  if (/^[A-Za-z]:[\\/]/.test(raw) || /^[A-Za-z]:$/.test(raw)) return "drive";
  return "posix";
}

export function realpathSameNamespace(cwd) {
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(cwd) : fs.realpathSync(cwd);
    return real && pathNamespace(real) === pathNamespace(cwd) ? real : "";
  } catch {
    return "";
  }
}

export function isInsideDir(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function worktreeFields(repoRoot) {
  return git(repoRoot, ["worktree", "list", "--porcelain", "-z"]).split("\0");
}

/**
 * Parse `git worktree list --porcelain -z` into one record per registered worktree.
 * Each record carries the directory and the branch that is checked out there (if any).
 */
export function parseWorktreeRecords(repoRoot) {
  const records = [];
  let current = null;
  for (const field of worktreeFields(repoRoot)) {
    if (!field) continue;
    if (field.startsWith("worktree ")) {
      current = { dir: field.slice("worktree ".length), branch: "", head: "", prunable: false };
      records.push(current);
      continue;
    }
    if (!current) continue;
    if (field.startsWith("branch ")) current.branch = field.slice("branch ".length);
    else if (field.startsWith("HEAD ")) current.head = field.slice("HEAD ".length);
    else if (field.startsWith("prunable ")) current.prunable = true;
  }
  return records;
}

export function hasCheckoutIdentity(repoRoot, worktreeRoot) {
  try {
    const canonical = (dir) => realpathSameNamespace(dir) || path.resolve(dir);
    const samePath = (a, b) => path.relative(a, b) === "";
    const root = canonical(worktreeRoot);
    if (samePath(root, canonical(repoRoot)) || !fs.lstatSync(worktreeRoot).isDirectory() ||
        !fs.lstatSync(path.join(worktreeRoot, ".git")).isFile()) return false;

    const [main, ...linked] = parseWorktreeRecords(repoRoot)
      .map((record) => record.dir);
    if (!main || samePath(root, canonical(main)) || !linked.some((dir) => samePath(root, canonical(dir)))) return false;
    if ([main, ...linked].some((dir) => {
      const target = canonical(dir);
      return (!samePath(root, target) && isInsideDir(root, target)) ||
        (!samePath(worktreeRoot, dir) && isInsideDir(worktreeRoot, dir));
    })) return false;

    const commonDir = (cwd) => canonical(path.resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"]).replace(/\r?\n$/, "")));
    return samePath(commonDir(repoRoot), commonDir(worktreeRoot));
  } catch {
    return false;
  }
}

/** The job id a record claims, falling back to the `astand/<jobId>` branch it names. */
export function worktreeJobId(wt) {
  const explicit = String(wt?.jobId || "").trim();
  if (explicit) return explicit;
  const branch = String(wt?.branch || "");
  return branch.startsWith("astand/") ? branch.slice("astand/".length).trim() : "";
}

function actualCheckoutBranch(worktreeRoot) {
  try {
    return git(worktreeRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  } catch {
    return "";
  }
}

function registeredCheckoutBranch(repoRoot, worktreeRoot) {
  try {
    const record = parseWorktreeRecords(repoRoot).find(({ dir }) => sameCanonicalPath(dir, worktreeRoot));
    return record?.branch || "";
  } catch {
    return "";
  }
}

/** Map an identity issue to the teardown retention reason the caller reports. */
export function retentionReasonFor(issue) {
  if (issue.startsWith("branch")) return "branch_mismatch";
  if (issue.startsWith("cwd")) return "cwd_mismatch";
  return "identity_mismatch";
}

/**
 * Verify the REAL Git identity of a dedicated checkout before anything reads, writes, commits or
 * deletes: the registration must point at this directory, the branch actually checked out (and
 * registered) must be this job's `astand/<jobId>`, the common repository must match, and the
 * planned execution cwd must stay inside the checkout. A junction/symlink cwd is re-resolved so it
 * cannot redirect the turn outside the tree.
 */
export function worktreeIdentityIssue(wt, { requireWorkingCwd = false } = {}) {
  const root = wt?.worktreeRoot;
  const repoRoot = wt?.repoRoot;
  const branch = String(wt?.branch || "");
  const jobId = worktreeJobId(wt);
  if (!root || !repoRoot || !branch) return "missing_identity";
  if (!jobId || branch !== `astand/${jobId}`) return "branch_not_owned";
  if (!hasCheckoutIdentity(repoRoot, root)) return "repo_identity_mismatch";
  if (registeredCheckoutBranch(repoRoot, root) !== `refs/heads/${branch}`) return "branch_not_registered";
  if (actualCheckoutBranch(root) !== branch) return "branch_mismatch";
  const cwd = String(wt?.effectiveCwd || "");
  if (!cwd) return "cwd_missing";
  const rootAbs = path.resolve(root);
  const cwdAbs = path.resolve(cwd);
  if (!isInsideDir(rootAbs, cwdAbs)) return "cwd_escaped";
  const realRoot = realpathSameNamespace(rootAbs);
  const realCwd = realpathSameNamespace(cwdAbs);
  if (realRoot && realCwd && !isInsideDir(realRoot, realCwd)) return "cwd_escaped";
  if (requireWorkingCwd && !fs.lstatSync(cwdAbs, { throwIfNoEntry: false })?.isDirectory()) return "cwd_missing";
  return "";
}

/** A checkout is resumable only when it is still the same registered worktree of this repo. */
export function isWorktreeUsable(wt) {
  return Boolean(wt?.worktreeRoot && fs.existsSync(wt.worktreeRoot) &&
    fs.lstatSync(wt.worktreeRoot, { throwIfNoEntry: false })?.isDirectory() &&
    fs.lstatSync(path.join(wt.worktreeRoot, ".git"), { throwIfNoEntry: false })?.isFile() &&
    worktreeIdentityIssue(wt, { requireWorkingCwd: true }) === "");
}
