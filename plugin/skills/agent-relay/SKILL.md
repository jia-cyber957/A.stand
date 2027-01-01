---
name: agent-relay
description: A.stand's zero-mutation relay for delegating work to workspace-write Oracle or workspace-write Hephaestus; read this before any delegation, parallel fan-out, async job, or engine setup question.
---

# A.stand Agent Relay

A.stand is a **zero-mutation broker** connecting the Lead Agent to persistent external AI harnesses (`codex`, `claude-code`, `antigravity`, `deepseek-harness` via ACP). It never edits external CLI configs: runtime scoping uses ephemeral launch arguments and per-process environment variables.

## Tool Set (exactly 7 MCP tools)

`agent_relay_ask` (delegate; `mode: "review"` is the former review tool — Codex keeps native `review/start`, never degrades across models) · `agent_relay_poll` · `agent_relay_session` (`status`/`doctor`/`recover`/`ack`/`compact`/`fork`/`steer`/`interrupt`/`reset`/`suspend_wait`; steer is attributed to this client) · `agent_relay_providers_and_queue` (installed CLIs, accounts, live quota, **only user-checked models**; queue/tier/`profileId` writes need `expectedStrategyRevision`) · `agent_relay_pricing` (all discovered models, batch write) · `agent_relay_extensions` (Skills/MCP/templates; field-whitelisted + token-redacted; disable, never hard delete) · `agent_relay_plugins` (list/enable/self-test/refresh only; no install, uninstall, or credential reads).
## Daily Workflow — Mandatory on Every Delegation

1. **Check live settings first.** Call `agent_relay_session(action="status")` and read
   `limits.maxConcurrency`, `silentCheckinMin` / `longRunCheckinMin`,
   per-role `queue` / `selectionMode`, cooldowns, and queue-scoped `strategySync.quotas`,
   `allowHephaestusFullAccess`, `allowWorktreeParallelWrite`, `asyncBackgroundMode`, `wakeMode`,
   `inspectorEnabled`, `waitJobScript`, plus `activeJobs` and `interruptedJobs`.
   Keep within `limits.maxConcurrency`. On `[STRATEGY_CHANGED]`, apply the delta, reselect the model, and retry the new ask.
2. **Divide roles.** `oracle` can modify the workspace; use it for independent review, triggered by event and token cost:
   unfamiliar large-module mapping, complex error/log audits, 2-failed-fix escalation, high-risk
   design critiques, and fresh-context `git diff` + test anti-cheat reviews (parallel `slot`
   names allowed). `hephaestus` is **workspace-write**: vertical feature slices, backend/test/
   refactor loops, and **all frontend pages/UI** built strictly from `docs/design/` or Lead-
   translated screenshot specs (never code 0→1 UI on Lead). Always put explicit test timeouts in
   the brief (e.g. `go test -timeout 30s ./...`, `npm test -- --testTimeout=20000`, `pytest --timeout=30`)
   and say "never start a foreground dev server or watcher". A hung test is the #1 stall cause.
3. **Launch true parallels correctly.** With separate workspaces or isolated worktrees for either role,
   pass `waitSec: 0` on every `agent_relay_ask` (returns `jobId` in ~10ms), then collect them
   together with `agent_relay_poll(jobIds=["job_...", "job_..."])` (or one `wait-job.mjs` doorbell
   on a wake-capable host in `terminal_doorbell` mode). Host MCP clients often serialize blocking calls to the same
   stdio server, so omitting `waitSec: 0` silently serializes the launch.
4. **Gate the sandbox in two layers.** Neither role guarantees read-only access. Both default to
   `sandbox="workspace-write"`; pass `sandbox="danger-full-access"` only for `hephaestus` when
   `limits.allowHephaestusFullAccess` is `true` AND host builds/browsers truly require it (A.stand hard-blocks escalation otherwise).
   If full access is disabled and Hephaestus hits a Windows sandbox wall, `action="steer"` it
   to finish code + `node --check`; run the build/browser test yourself and add one brief
   closing note that the user can enable "Allow Hephaestus Full Access" in Settings.
5. **Isolate sessions.** Always **omit `sessionId`** for a new or unrelated task, module,
   problem type, or independent review — A.stand guarantees a fresh, uncontaminated session
   (never auto-reuses old ones). Send goals, constraints, and file pointers on Turn 1, not raw
   dumps. Pass `sessionId` **only** for a same-task delta follow-up (new errors, answers, or
   next instruction; never re-summarize or re-paste earlier turns).
6. **Respect the Skills handoff boundary.** Subagents do not inherit all host Skills. Pass the
   symptoms, file pointers, scope, acceptance criteria, and any remaining investigation in the
   same Turn 1 brief. When a job needs a specific Skill, include its file path (read-only
   reference) or its distilled relevant clauses, and state which wrap-up actions stay with the
   Lead.
7. **Handle account failures.** Only quota depletion, failed account authentication, or confirmed billing stops
   rotate to another account of the same provider, CLI, and model. The new account stays selected after recovery or restart.
   Other failures return redacted diagnostics for the Lead to judge. Three consecutive failures on one model/account
   open its circuit for 15 minutes. If all accounts are unavailable, review the returned snapshots before choosing a model.
   - **Mode B `mcp_long_poll` stays in long-poll (including Codex).** Codex and other Mode B hosts have no background auto-wake. Do not end the turn and ask the user to send a follow-up message for running jobs: stay in the current turn and loop `agent_relay_poll(jobIds=[...])` until completion (omitted `waitSec` defaults to `limits.defaultBlockingWaitSec`, up to 600s, and explicit waits cap at `limits.maxBlockingWaitSec`, 120s–800s; 900s-configured hosts reach 600–800s). Wait on original cell/tool handles instead of re-dispatching duplicates; never use a doorbell or `wait-job.mjs` in Mode B (doorbells are Mode A `terminal_doorbell` only). Use scoped `recover`/`ack` only when the user initiates recovery.
8. **Keep the cheap wins.** Handle simple Q&A, 1–2 file edits, architecture/framing, final
   synthesis, `docs/` updates, and Git/AOCI wrap-up directly. After 2 failed fix attempts on a
   stubborn bug, escalate to `oracle` with symptoms, ruled-out hypotheses, and `file:line`.

## Delegation Rubric (抓大放小 · Protect the Lead Context)

Act as the user's chief assistant and tech lead: hold the main thread, set framing/architecture,
review quality, and keep noisy execution loops out of the main conversation.

- **Track A — universal (research, planning, docs, analysis)**: handle simple lookups, framing,
  final synthesis, and host-native tasks (browser automation, image generation, local host
  skills) yourself; delegate multi-angle research and independent critiques to 2–3 parallel
  `oracle` slots; delegate heavy multi-file workspace drafting or iterative verification to
  `hephaestus`.
- **Track B — coding & 3-tier smart routing**: keep architecture/interface framing, screenshot-to-text
  visual spec translation, slim `docs/` updates, Git/AOCI wrap-up, and trivial single-point edits on
  Lead; delegate vertical feature slices, frontend pages (following `docs/design/`), tests, and
  refactors to `hephaestus`; delegate fresh-context `git diff` + test anti-cheat audits and heavy
  investigation to `oracle` or `agent_relay_ask(mode="review")`. In `smart` mode, pick by 3 tiers (separate from
  reasoning effort): **Tier 1** (top frontier) for hard bugs, core frontend pages & key `oracle`
  reviews; **Tier 2** (primary workhorse) when available for routine modules; **Tier 3** (economical
  baseline executor) for high-volume daily coding and reliable fallback.

## On-Demand Reference Directory (`按需查阅目录`)

| Read this file | When to read it |
| --- | --- |
| [references/async-and-recovery.md](references/async-and-recovery.md) | Check `wakeMode` before dispatch. Omitting `waitSec` starts async in `terminal_doorbell` (Mode A) but long-polls in `mcp_long_poll` (Mode B, dynamic 120s–800s budget via `agent_relay_poll`). See also check-ins, Mode A `wait-job.mjs` exit codes, stall handling, `steer` vs `interrupt`, and `recover` / `resumeJobId` / `ack`. |
| [references/parallel-worktrees.md](references/parallel-worktrees.md) | When `limits.allowWorktreeParallelWrite` is `true` and splitting a multi-module task across 2–3 non-overlapping `hephaestus` `worktree: true` jobs, reviewing diffs, merging `astand/<jobId>` branches, and pruning worktrees. |
| [references/setup-and-models.md](references/setup-and-models.md) | When the user asks how to install/log into `codex`, `claude-code`, `agy`, or `dsh` (`@deepseek-ai/dsh@latest`, `node_too_old` Node >= 24.9.0 options), configure API channels, or choose model pairings. |
