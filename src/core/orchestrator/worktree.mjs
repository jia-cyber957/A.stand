import { finalizeJobWorktree } from "../worktree.mjs";
import { normalizeWorkspaceKey } from "../paths.mjs";

export function formatMappedDriveSandboxHint({ platform, role, engine, cwd, activities, errorText, resultText }) {
  if (platform !== "win32" || engine !== "codex" || !/^[a-bd-z]:\\/i.test(cwd)) {
    return "";
  }
  const directoryError = /\b(?:CreateProcessWithLogonW failed:\s*267|ERROR_DIRECTORY)\b/i;
  if (!directoryError.test(errorText || "") && !directoryError.test(resultText || "") &&
      !activities?.some((step) => (step.kind || step.type) === "cmd" && step.exitCode === -1)) {
    return "";
  }
  return "[Hint] Codex Windows sandbox cannot access this mapped network drive (error 267). Try a local checkout.";
}

export function createWorktreeMethods(ops) {
  return {
    async runManagedAcpTurn({ job, wt, wsKey, repoKey }, engine, base, options) {
      const turn = job.turnSeq;
      job.writerKeys = job.sandbox !== "read-only" && !wt ? [...new Set([wsKey, repoKey])] : [];
      const onAfterglow = (event) => {
        if (this.jobs.get(job.jobId) === job && job.turnSeq === turn) ops(this).receiveAcpOutput(job, event);
      };
      try {
        const result = await ops(this).runProfiledAcpTurn(engine, base, { ...options, onAfterglow });
        job.acpInitialOutput = (result.text || "").slice(-4000);
        return result;
      } finally {
        if (wt) {
          const cwdKey = normalizeWorkspaceKey(job.cwd);
          const busy = ops(this).runningJobs().some((other) => other !== job && normalizeWorkspaceKey(other.cwd) === cwdKey);
          try {
            if (busy || (await base.releaseCwd(job.cwd)).verified !== true) job.teardownUnverified = true;
          } catch {
            job.teardownUnverified = true;
          }
        }
      }
    },

    finalizeWorktree(job, wt) {
      let notice;
      try {
        const finalizationWorktree = job.teardownUnverified ? { ...wt, teardownUnverified: true } : wt;
        // The current finalizer can prune a clean checkout even when teardown is unverified.
        // Git can report an extended-length drive path while the checkout
        // and its common-dir are reported in the normal drive namespace.
        const repoRoot = process.platform === "win32" && /^\\\\\?\\[a-z]:\\/i.test(wt.repoRoot)
          ? wt.repoRoot.slice(4) : wt.repoRoot;
        const finalization = finalizationWorktree.teardownUnverified
          ? { kept: true, pruned: false, reason: "teardown_unverified" }
          : finalizeJobWorktree({ ...finalizationWorktree, repoRoot }, { autoWip: job.sandbox !== "read-only" });
        job.worktree = { ...finalizationWorktree, ...finalization };
        if (job.worktree.pruned) return;
        const wip = job.worktree.wipCommit ? ` WIP commit ${job.worktree.wipCommit.slice(0, 12)}.` : "";
        const warning = {
          teardown_unverified: "Engine teardown could not be verified.",
          dirty_worktree: "Git refused automatic worktree removal after the clean check.",
          identity_mismatch: "The worktree identity no longer matches the job.",
          branch_tip_changed: "The job branch tip changed during cleanup.",
          links_unverified: `Some hydration links no longer matched their registration; retained for manual review. ${JSON.stringify(job.worktree.skippedLinks || [])}`,
          wip_commit_failed: `Automatic WIP commit failed: ${job.worktree.error || "unknown error"}.`,
          unregistered_files: `Unregistered ignored/untracked files were found and kept: ${JSON.stringify(job.worktree.unregisteredFiles || [])}. ` +
            `Move or commit them yourself, then remove the worktree manually.`,
          branch_not_owned: "The recorded branch is not this job's dedicated astand/<jobId> branch; it was kept untouched.",
          branch_mismatch: "The checkout is no longer on this job's registered astand/<jobId> branch; it was kept untouched.",
          cwd_mismatch: "The recorded execution cwd no longer matches the dedicated checkout; it was kept untouched.",
        }[job.worktree.reason];
        if (job.worktree.removed) {
          notice =
            `[Git Worktree] Auto-saved${wip} Branch: ${wt.branch}. The isolated worktree at ${wt.worktreeRoot} was removed after the clean WIP commit.\n` +
            `Review the saved work and merge it from the source checkout: \`git merge ${wt.branch}\`.`;
        } else if (warning) {
          notice = `[Git Worktree] Warning: ${warning}${wip} Retained ${wt.branch} at ${wt.worktreeRoot}. Verify the worktree and branch before cleanup.`;
        } else {
          notice =
            `[Git Worktree] Branch: ${wt.branch} · Path: ${wt.worktreeRoot} · changedFiles: ${job.worktree.changedFilesCount} · commits: ${job.worktree.commitsCount}${wip}\n` +
            `Review and commit any pending changes, then run from the source checkout: \`git merge ${wt.branch}\` and \`git worktree remove "${wt.worktreeRoot}"\`.`;
        }
      } catch (err) {
        job.worktree = { ...wt, pruned: false, error: err?.message || String(err) };
        notice = `[Git Worktree] Automatic cleanup failed for ${wt.branch} at ${wt.worktreeRoot}. Inspect the worktree and branch before cleanup.`;
      }
      job.worktreeNotice = `\n\n${notice}`;
      if (job.result) job.result.text += job.worktreeNotice;
      if (job.finalText || !job.result) job.finalText = (job.finalText || "") + job.worktreeNotice;
    },
  };
}
