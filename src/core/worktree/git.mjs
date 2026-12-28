import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Git plumbing shared by the worktree lifecycle, hydration and the auto-WIP commit.
 * Dependency-free on purpose: every worktree submodule may import it without cycles.
 */
export function git(cwd, args, timeout = 5000) {
  // Shared/SMB repositories commonly trip Git's dubious-ownership guard; `safe.directory=*` keeps
  // worktree isolation working without mutating the user's global Git config.
  return execFileSync("git", ["-c", "safe.directory=*", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout,
  });
}

export function hasGitMarker(root) {
  if (!root) return false;
  try {
    return fs.existsSync(path.join(root, ".git"));
  } catch {
    return false;
  }
}

export function isGitIgnored(repoRoot, relPath) {
  try {
    git(repoRoot, ["check-ignore", "-q", "--", relPath.replace(/\\/g, "/")], 3000);
    return true;
  } catch {
    return false;
  }
}
