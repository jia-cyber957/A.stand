/**
 * Git fixture helpers.
 *
 * The worktree / handoff scenarios need a real repository with a real commit,
 * so they shell out to `git` with a hard timeout and a detached hooks path.
 */
import { execFileSync } from "node:child_process";

/** Run a git command in `cwd` and return its trimmed stdout. */
export function git(cwd, ...args) {
  return execFileSync("git", ["-c", "safe.directory=*", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Commit everything staged in `cwd` with a deterministic fixture identity. */
export function gitCommit(cwd, message, { name = "Worktree Fixture", email = "fixture@example.test" } = {}) {
  return git(cwd, "-c", `user.name=${name}`, "-c", `user.email=${email}`,
    "commit", "--quiet", "--no-gpg-sign", "-m", message);
}
