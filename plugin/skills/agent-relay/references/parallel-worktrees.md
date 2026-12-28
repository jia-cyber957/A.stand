# Parallel Worktree Writers

Read this reference when `limits.allowWorktreeParallelWrite` is `true` and a Git-repo task decomposes into 2–3 non-overlapping file sets. The Layer-2 guardrails live in [../SKILL.md](../SKILL.md).

## 1. Preconditions & Concurrency

Call `agent_relay_session(action="status")` before fanning out and respect the live configuration:

- `limits.maxConcurrency` (default `3`, configurable `1–6`) caps total active jobs across roles and slots.
- `limits.allowWorktreeParallelWrite` (default `false`) is the gate for multiple simultaneous `hephaestus` writers on one repository.
- `limits.waitJobScript` is the absolute path of the zero-token doorbell script; `activeJobs` and `interruptedJobs` show what is already in flight.
- Read-only `oracle` supports parallel subtasks by passing distinct `slot` names (e.g. `slot="backend"`, `slot="frontend"`, `slot="security"`), keeping total active jobs within `limits.maxConcurrency`.

**True parallel launch pattern (CRITICAL for stdio MCP hosts)**: host MCP clients often serialize blocking calls to the same stdio server. Whenever launching 2+ parallel `oracle` slots — or 2+ parallel `hephaestus` worktree writers — pass **`waitSec: 0`** on each `agent_relay_ask` (returns `jobId` in ~10ms so all subagents start simultaneously!), then collect all of them together via **`agent_relay_poll(jobIds=["job_...", "job_..."])`** (or one multi-job `wait-job.mjs` doorbell on a wake-capable host in `terminal_doorbell` mode).

## 2. When to Split Across Worktrees

- By default (`allowWorktreeParallelWrite: false`) and in non-Git directories, `hephaestus` uses a per-workspace write mutex (1 writer per workspace).
- When `limits.allowWorktreeParallelWrite` is `true` on a Git repo and a large feature cleanly decomposes into **2–3 non-overlapping file sets** (e.g. backend API vs. frontend UI, or independent modules), **proactively split** the work into parallel `hephaestus` jobs (`waitSec: 0`, `worktree: true`, within `limits.maxConcurrency`). Spell out each job's exact owned files and "do not touch files owned by other parallel jobs" in the prompt so merges stay conflict-free.
- Keep tightly coupled changes that edit the same files/interfaces in a **single** `hephaestus` job.

## 3. Review, Merge & Cleanup

After parallel worktree jobs finish:

1. Inspect each worktree's `git diff` (optionally delegate review to `oracle` / `agent_relay_ask(mode="review")` so a stronger reviewer checks a faster coder's diff).
2. Commit changes in each retained worktree.
3. Merge each `astand/<jobId>` branch into your current branch.
4. Run host tests (with explicit timeouts) after the merge.
5. Clean up with `git worktree remove`, then prune stale worktree metadata.

## 4. Role, Model & Reasoning Effort

Choose `oracle` for independent investigation or review and `hephaestus` for implementation. In `smart` selection mode, select a model from that role's queue. For a normal dispatch, choose the reasoning effort per task when helpful, with enough depth to meet the acceptance criteria. Dispatch review after major edits or parallel merges, and use the 2-strike rule: after 2 failed fix attempts on a stubborn bug, stop guessing and send the symptom, ruled-out hypotheses, and exact `file:line` pointers to `oracle`.
