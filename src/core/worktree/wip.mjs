import path from "node:path";
import { toPosixRel } from "../worktree-links.mjs";
import { worktreeIdentityIssue } from "../worktree-identity.mjs";
import { git } from "./git.mjs";
import { safeRelPath } from "./hydration.mjs";

/**
 * Auto-WIP safety net for a dedicated checkout: collect Git's own status view and commit only
 * what Git already tracks (or the writer created inside the repository).
 */

/**
 * Collect the paths Git reports as changed, including ignored ones.
 *
 * `--ignored=matching` also lists ignored files, so a writer's own ignored artefact (a local
 * `.env`, a build directory) can never hide from the teardown check.
 */
export function worktreeStatusEntries(worktreeRoot, { includeIgnored = false } = {}) {
  const args = ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"];
  if (includeIgnored) args.push("--ignored=matching");
  const status = git(worktreeRoot, args, 60_000);
  const entries = status.split("\0");
  const rows = [];
  for (let i = 0; i < entries.length - 1; i++) {
    const line = entries[i];
    const code = line.slice(0, 2);
    const relPath = toPosixRel(line.slice(3));
    // In porcelain -z, renames and copies have a second, NUL-delimited path.
    if (/[RC]/.test(code)) {
      rows.push({ code, relPath });
      i++;
      continue;
    }
    rows.push({ code, relPath });
  }
  return rows;
}

/**
 * The auto-WIP commit only stages files Git already tracks or that the writer created inside the
 * repository. `git add -A` is never used: ignored files (secrets, local configs) must not enter
 * a commit, and an ignored artefact must keep the worktree alive instead of being swept away.
 */
function stageWipFiles(worktreeRoot) {
  const tracked = git(worktreeRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], 60_000)
    .split("\0")
    .filter(Boolean);
  if (!tracked.length) return { ok: true, staged: [] };
  const staged = [];
  for (const rel of tracked) {
    if (!safeRelPath(rel)) continue;
    try {
      git(worktreeRoot, ["add", "--", rel], 60_000);
      staged.push(toPosixRel(rel));
    } catch {}
  }
  return { ok: true, staged };
}

export function commitWorktreeWip(wt) {
  const jobId = wt.jobId || path.basename(wt.worktreeRoot);
  if (!wt.worktreeRoot || !wt.branch || wt.branch !== `astand/${jobId}`) {
    return { ok: false, error: "Refusing auto-WIP outside this job's dedicated branch." };
  }
  const issue = worktreeIdentityIssue(wt);
  if (issue) {
    return { ok: false, error: `Refusing auto-WIP: the checkout no longer verifies (${issue}).` };
  }
  try {
    const staged = stageWipFiles(wt.worktreeRoot);
    if (!staged.staged.length) return { ok: true, commit: "" };
    let hasStaged = true;
    try {
      git(wt.worktreeRoot, ["diff", "--cached", "--quiet"], 10_000);
      hasStaged = false;
    } catch (error) {
      if (error?.status !== 1) throw error;
    }
    if (!hasStaged) return { ok: true, commit: "" };
    git(wt.worktreeRoot, [
      "-c", "user.name=A.stand WIP", "-c", "user.email=wip@a-stand.invalid",
      "commit", "--no-verify", "-m", `wip: A.stand ${jobId} auto-save`,
    ], 60_000);
    return { ok: true, commit: git(wt.worktreeRoot, ["rev-parse", "HEAD"]).trim(), staged: staged.staged };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}
