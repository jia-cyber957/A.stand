/**
 * Scenario: the git worktree lifecycle.
 *
 * A job worktree must be created, hydrated (including the ignored dependency
 * folders), pruned or kept according to the retention contract, and it must
 * never mutate the main repository.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJobWorktree, detectGitRepo, finalizeJobWorktree, rebuildJobWorktree } from "../../../src/core/worktree.mjs";
import { RelayStore } from "../../../src/core/store.mjs";
import { git, gitCommit } from "../../fixtures/git.mjs";
import { createTempDir, removeTempDir } from "../../fixtures/temp-dirs.mjs";

export function runWorktreeScenario() {
  const dir = createTempDir("ar-worktree-");
  try {
    const repo = path.join(dir, "source repo");
    const dataDir = path.join(dir, "plugin data");
    const subdir = path.join(repo, "src");
    fs.mkdirSync(subdir, { recursive: true });
    assert.deepEqual(detectGitRepo(dir), { isGit: false });
    git(repo, "init", "--quiet");
    git(repo, "config", "core.hooksPath", path.join(dir, "no-hooks"));
    assert.deepEqual(detectGitRepo(subdir), { isGit: false });
    fs.writeFileSync(path.join(subdir, "tracked.txt"), "fixture\n");
    git(repo, "add", "src/tracked.txt");
    gitCommit(repo, "Base");
    const detected = detectGitRepo(subdir);
    assert.deepEqual(detected, {
      isGit: true, repoRoot: fs.realpathSync(repo), headSha: git(repo, "rev-parse", "HEAD"), relSubdir: "src",
    });

    const create = (jobId) => createJobWorktree({ ...detected, dataDir, jobId });
    const clean = create("job_clean");
    assert.deepEqual(clean, {
      worktreeRoot: path.join(dataDir, "worktrees", "job_clean"),
      effectiveCwd: path.join(dataDir, "worktrees", "job_clean", "src"),
      branch: "astand/job_clean",
      repoRoot: detected.repoRoot,
      baseHead: detected.headSha,
      // #45 rebuild contract: the returned record carries everything rebuildJobWorktree needs.
      dataDir: path.resolve(dataDir),
      jobId: "job_clean",
      relSubdir: "src",
    });
    assert.equal(git(clean.effectiveCwd, "branch", "--show-current"), clean.branch);
    assert.equal(fs.readFileSync(path.join(clean.effectiveCwd, "tracked.txt"), "utf8").trim(), "fixture");
    assert.deepEqual(finalizeJobWorktree(clean), { kept: false, pruned: true });
    assert.equal(fs.existsSync(clean.worktreeRoot), false);
    assert.equal(git(repo, "branch", "--list", clean.branch), "");
    // The pruned record alone must be sufficient to rebuild the same checkout (#45 contract).
    const rebuilt = rebuildJobWorktree(clean);
    assert.equal(rebuilt.ok, true, `rebuild from pruned record failed: ${rebuilt.text || rebuilt.error}`);
    assert.deepEqual({ ...rebuilt.wt, rebuilt: undefined }, { ...clean, rebuilt: undefined });
    assert.equal(rebuilt.wt.rebuilt, true);
    assert.deepEqual(finalizeJobWorktree(rebuilt.wt), { kept: false, pruned: true });

    const localDir = path.join(subdir, "local");
    fs.mkdirSync(localDir);
    const emptyCwd = createJobWorktree({ ...detectGitRepo(localDir), dataDir, jobId: "job_empty_cwd" });
    assert.ok(fs.statSync(emptyCwd.effectiveCwd).isDirectory());
    assert.deepEqual(finalizeJobWorktree(emptyCwd), { kept: false, pruned: true });

    const dirty = create("job_dirty");
    git(dirty.effectiveCwd, "mv", "tracked.txt", "renamed.txt");
    fs.writeFileSync(path.join(dirty.effectiveCwd, "untracked.txt"), "isolated\n");
    assert.deepEqual(finalizeJobWorktree(dirty), {
      kept: true, pruned: false, branch: dirty.branch, worktreeRoot: dirty.worktreeRoot,
      changedFilesCount: 2, commitsCount: 0,
    });
    assert.equal(git(repo, "status", "--porcelain"), "");
    git(dirty.effectiveCwd, "add", "untracked.txt");
    gitCommit(dirty.effectiveCwd, "Isolated work");
    assert.deepEqual(finalizeJobWorktree(dirty), {
      kept: true, pruned: false, branch: dirty.branch, worktreeRoot: dirty.worktreeRoot,
      changedFilesCount: 0, commitsCount: 1,
    });
    assert.ok(fs.existsSync(dirty.worktreeRoot));
    assert.equal(git(repo, "rev-parse", "refs/heads/" + dirty.branch), git(dirty.effectiveCwd, "rev-parse", "HEAD"));

    // Verify worktree dependency/config hydration & safe junction cleanup (never deletes main repo deps!)
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.venv/\n.env\nlocal_assets/\n");
    fs.writeFileSync(path.join(repo, ".worktreeinclude"), "# custom ignored dir\nlocal_assets\n");
    git(repo, "add", ".gitignore", ".worktreeinclude");
    gitCommit(repo, "Add gitignore and worktreeinclude");
    fs.mkdirSync(path.join(repo, "node_modules", "demo-pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "demo-pkg", "index.js"), "module.exports = 42;\n");
    fs.mkdirSync(path.join(repo, ".venv"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
    fs.writeFileSync(path.join(repo, ".env"), "DEMO_PORT=3000\n");
    fs.mkdirSync(path.join(repo, "local_assets"), { recursive: true });
    fs.writeFileSync(path.join(repo, "local_assets", "seed.txt"), "seed-ok\n");

    const hydrated = createJobWorktree({ ...detectGitRepo(subdir), dataDir, jobId: "job_hydrated" });
    assert.equal(fs.readFileSync(path.join(hydrated.worktreeRoot, "node_modules", "demo-pkg", "index.js"), "utf8").trim(), "module.exports = 42;");
    assert.equal(fs.readFileSync(path.join(hydrated.worktreeRoot, ".venv", "pyvenv.cfg"), "utf8").trim(), "home = /usr/bin");
    assert.equal(fs.readFileSync(path.join(hydrated.worktreeRoot, ".env"), "utf8").trim(), "DEMO_PORT=3000");
    assert.equal(fs.readFileSync(path.join(hydrated.worktreeRoot, "local_assets", "seed.txt"), "utf8").trim(), "seed-ok");
    // .env must be an independent copy so modifying it in worktree does not mutate main repo
    fs.writeFileSync(path.join(hydrated.worktreeRoot, ".env"), "DEMO_PORT=3099\n");
    assert.equal(fs.readFileSync(path.join(repo, ".env"), "utf8").trim(), "DEMO_PORT=3000");
    // #45 retention contract: a writer-modified registered copy is user data, so finalize must
    // retain the worktree (links_unverified) instead of deleting the edited copy — and must
    // still leave the main repo 100% untouched.
    assert.deepEqual(finalizeJobWorktree(hydrated), {
      kept: true, pruned: false, reason: "links_unverified",
      branch: hydrated.branch, worktreeRoot: hydrated.worktreeRoot,
      changedFilesCount: 0, commitsCount: 0,
      skippedLinks: [{ rel: ".env", reason: "content_changed" }],
    });
    assert.equal(fs.existsSync(hydrated.worktreeRoot), true);
    assert.equal(fs.readFileSync(path.join(hydrated.worktreeRoot, ".env"), "utf8").trim(), "DEMO_PORT=3099");
    assert.equal(fs.readFileSync(path.join(repo, ".env"), "utf8").trim(), "DEMO_PORT=3000");
    // Restoring the registered content makes the copy verifiably ours again: prune proceeds and
    // still leaves main repo dependencies 100% untouched.
    fs.writeFileSync(path.join(hydrated.worktreeRoot, ".env"), "DEMO_PORT=3000\n");
    assert.deepEqual(finalizeJobWorktree(hydrated), { kept: false, pruned: true });
    assert.equal(fs.existsSync(hydrated.worktreeRoot), false);
    assert.equal(fs.readFileSync(path.join(repo, "node_modules", "demo-pkg", "index.js"), "utf8").trim(), "module.exports = 42;");
    assert.equal(fs.readFileSync(path.join(repo, ".venv", "pyvenv.cfg"), "utf8").trim(), "home = /usr/bin");
    assert.equal(fs.readFileSync(path.join(repo, "local_assets", "seed.txt"), "utf8").trim(), "seed-ok");

    const settings = new RelayStore(dataDir);
    assert.equal(settings.settings.allowWorktreeParallelWrite, false);
    settings.updateTopSettings({ allowWorktreeParallelWrite: true });
    assert.equal(new RelayStore(dataDir).settings.allowWorktreeParallelWrite, true);
    settings.updateTopSettings({ allowWorktreeParallelWrite: false });
    assert.equal(new RelayStore(dataDir).settings.allowWorktreeParallelWrite, false);
  } finally {
    removeTempDir(dir);
  }
  console.log("Git worktree lifecycle and Settings persistence PASSED.");
}
